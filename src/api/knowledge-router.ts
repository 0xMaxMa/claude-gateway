/**
 * Scoped REST API for the GetPod "Knowledge" menu (Crown-Labs/getpod#2439).
 *
 * Search, read, create, edit, delete and graph an agent's own memory notes
 * (`<workspace>/memory/*.md`) and the shared, cross-agent knowledge base
 * (`<shared vault>/notes/*.md`).
 *
 * Authorization mirrors workspace-router.ts, NOT the admin-only `/knowledge/*`
 * dashboard routes: every route is under `/api/v1/agents/:agentId/...`, reads
 * need `canAccessAgent` and writes need `canWriteAgent` on THAT agent.
 *
 * Shared-KB rule: the shared vault is addressed THROUGH an agent
 * (`/api/v1/agents/:agentId/shared-kb/...`) and resolves to the vault that agent
 * itself uses (its `knowledge.shared` override over the gateway default), so a
 * key can only reach a shared vault one of its agents already reads and writes
 * through the memory_shared_* MCP tools. Reading needs canAccessAgent, writing
 * needs canWriteAgent on that agent. Agents that cannot use the shared KB
 * themselves (shared KB disabled, isolateMemory, disableArchive) get 404 here.
 *
 * Note ids are a single flat filename (`[A-Za-z0-9._-]+.md`, no `/`, no `..`,
 * no leading dot) that must resolve directly inside the scope's notes dir;
 * symlinked notes are refused. Writes are atomic (dot-prefixed temp + rename,
 * same scheme as shared-writer.ts, so a crashed write never leaves a `*.md`
 * orphan for the indexer).
 */

import { Router, Request, Response } from 'express';
import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { AgentConfig, ApiKey, GatewayConfig } from '../types';
import { createApiAuthMiddleware, canAccessAgent, canWriteAgent } from './auth';
import {
  ArchiveDB,
  archiveDbPath,
  buildGraphModel,
  buildSeedText,
  containmentScore,
  contentLossPercent,
  MAX_SHARED_NOTE_SIZE,
  MIN_RELATED_CONTAINMENT,
  parseWikiPage,
  resolveSharedConfig,
  sharedDbPath,
  sharedNoteFilename,
  sharedNotesDir,
  spawnArchiveReindex,
} from '../agent/knowledge';
import type { GraphModel } from '../agent/knowledge';

type AuthedRequest = Request & { apiKey: ApiKey };
type KnowledgeBlock = NonNullable<GatewayConfig['gateway']['knowledge']>;

/** Agent memory notes share the workspace-file cap (workspace-router.ts). */
export const MAX_MEMORY_NOTE_SIZE = 1024 * 1024;
/** Notes above this are skipped by list titles / search / similar (wiki.ts uses the same bound). */
const MAX_SCAN_BYTES = 512 * 1024;
/** Upper bound on notes scanned per search/similar request (DoS guard). */
const MAX_SCAN_NOTES = 5000;
/** An edit that drops at least this % of the prior lines gets a warning (memory_shared_update's bar). */
export const CONTENT_LOSS_WARN_PERCENT = 50;

const NOTE_ID_RE = /^[A-Za-z0-9._-]{1,128}\.md$/;

/** Validate a note id: one flat `.md` filename. Returns an error message or null. */
export function validateNoteId(id: unknown): string | null {
  if (typeof id !== 'string' || !id) return 'Invalid note id';
  if (id.includes('/') || id.includes('\\') || id.includes('\0') || id.includes('..')) {
    return 'Path traversal not allowed';
  }
  if (id.startsWith('.')) return 'Invalid note id';
  if (!NOTE_ID_RE.test(id)) return 'Invalid note id (expected [A-Za-z0-9._-]+.md)';
  return null;
}

type Resolved = { ok: true; abs: string; exists: boolean } | { ok: false; status: number; error: string };

/**
 * Resolve a note id to an absolute path strictly inside `dir`. The directory is
 * canonicalized (realpath) when it exists; the note itself must be its direct
 * child, and an existing note must be a regular file — a symlink (which could
 * point anywhere) is refused for reads and writes alike.
 */
export function resolveNotePath(dir: string, id: string): Resolved {
  const err = validateNoteId(id);
  if (err) return { ok: false, status: 400, error: err };
  let root = path.resolve(dir);
  try {
    root = fs.realpathSync(root);
  } catch {
    /* dir not created yet — the lexical path is the root */
  }
  const abs = path.resolve(root, id);
  if (path.dirname(abs) !== root) return { ok: false, status: 400, error: 'Path traversal not allowed' };
  let st: fs.Stats;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return { ok: true, abs, exists: false };
  }
  if (st.isSymbolicLink()) return { ok: false, status: 400, error: 'Symlinked notes are not allowed' };
  if (!st.isFile()) return { ok: false, status: 400, error: 'Not a note file' };
  return { ok: true, abs, exists: true };
}

/** Write a file atomically: dot-prefixed temp in the same dir, then rename over the target. */
function atomicWrite(dir: string, abs: string, content: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(path.dirname(abs), `.tmp-${process.pid}-${randomUUID()}.part`);
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, abs);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best-effort cleanup */
    }
    throw e;
  }
}

function etagOf(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

interface NoteMeta {
  id: string;
  title: string;
  size: number;
  updated: string;
}

interface LoadedNote extends NoteMeta {
  content: string;
}

/** Regular `*.md` files directly in `dir` with a valid id (symlinks / dotfiles / subdirs skipped). */
function listNoteFiles(dir: string): Array<{ id: string; abs: string; stat: fs.Stats }> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Array<{ id: string; abs: string; stat: fs.Stats }> = [];
  for (const e of entries) {
    if (!e.isFile() || validateNoteId(e.name)) continue; // Dirent.isFile() is false for symlinks
    const abs = path.join(dir, e.name);
    try {
      out.push({ id: e.name, abs, stat: fs.statSync(abs) });
    } catch {
      /* raced a delete */
    }
  }
  return out;
}

function titleOf(id: string, content: string): string {
  const fmTitle = parseWikiPage(id, content).title;
  if (fmTitle !== id.replace(/\.md$/i, '')) return fmTitle; // explicit frontmatter title
  const h1 = /^#\s+(.+)$/m.exec(content);
  return h1 ? h1[1].trim() : fmTitle;
}

function loadNotes(dir: string, limit = MAX_SCAN_NOTES): LoadedNote[] {
  const notes: LoadedNote[] = [];
  for (const f of listNoteFiles(dir).slice(0, limit)) {
    let content = '';
    if (f.stat.size <= MAX_SCAN_BYTES) {
      try {
        content = fs.readFileSync(f.abs, 'utf8');
      } catch {
        continue;
      }
    }
    notes.push({
      id: f.id,
      title: titleOf(f.id, content),
      size: f.stat.size,
      updated: f.stat.mtime.toISOString(),
      content,
    });
  }
  return notes;
}

function snippetAround(text: string, terms: string[], width = 200): string {
  const lower = text.toLowerCase();
  let at = -1;
  for (const t of terms) {
    const i = lower.indexOf(t);
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  const start = Math.max(0, at - Math.floor(width / 4));
  const s = text.slice(start, start + width).replace(/\s+/g, ' ').trim();
  return (start > 0 ? '…' : '') + s + (start + width < text.length ? '…' : '');
}

export interface SearchHit {
  id: string;
  title: string;
  snippet: string;
  /** 'index' = FTS5/BM25 hit from the kb.sqlite archive; 'scan' = direct file match (fresh, unindexed). */
  match: 'index' | 'scan';
}

/**
 * Full-text search over one scope. Ranked FTS5/BM25 hits from the archive index
 * first (same query shape as memory_search), then a direct case-insensitive
 * scan of the note files for anything the index missed — the index is rebuilt
 * asynchronously, so a note just saved from the editor (or text the unicode61
 * tokenizer splits poorly, e.g. Thai) is still found.
 */
export function searchNotes(
  dir: string,
  dbPath: string,
  pathPrefix: string,
  query: string,
  limit: number,
): SearchHit[] {
  const notes = loadNotes(dir);
  const byId = new Map(notes.map((n) => [n.id, n]));
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  for (const row of ArchiveDB.searchReadOnly(dbPath, query, limit * 4)) {
    if (!row.path.startsWith(pathPrefix)) continue;
    const id = row.path.slice(pathPrefix.length);
    const note = byId.get(id); // must still exist as a valid flat note
    if (!note || seen.has(id)) continue;
    seen.add(id);
    hits.push({ id, title: note.title, snippet: row.text.replace(/\s+/g, ' ').trim().slice(0, 240), match: 'index' });
    if (hits.length >= limit) return hits;
  }
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return hits;
  const scored: Array<{ n: LoadedNote; score: number }> = [];
  for (const n of notes) {
    if (seen.has(n.id)) continue;
    const hay = `${n.id}\n${n.title}\n${n.content}`.toLowerCase();
    if (!terms.every((t) => hay.includes(t))) continue;
    const score = terms.reduce((s, t) => s + hay.split(t).length - 1, 0);
    scored.push({ n, score });
  }
  scored.sort((a, b) => b.score - a.score || a.n.id.localeCompare(b.n.id));
  for (const { n } of scored) {
    if (hits.length >= limit) break;
    hits.push({ id: n.id, title: n.title, snippet: snippetAround(n.content, terms), match: 'scan' });
  }
  return hits;
}

export interface SimilarNote {
  id: string;
  title: string;
  score: number;
  snippet: string;
}

/**
 * Notes that already cover most of a draft — the "possible duplicate" panel on
 * create/edit. Uses the shared-dedup containment measure (`buildSeedText` +
 * `containmentScore`, the same scoring the nightly promoter uses) against each
 * note's FULL body, with the looser "related" bar since a human decides whether
 * to merge. Scored over the files rather than the FTS index so a note saved a
 * moment ago is considered.
 */
export function findSimilarNotes(
  dir: string,
  draft: { title?: string; content: string },
  exclude: string | undefined,
  limit: number,
): SimilarNote[] {
  const seed = buildSeedText(draft.title ?? '', draft.content);
  if (!seed) return [];
  const out: SimilarNote[] = [];
  for (const n of loadNotes(dir)) {
    if (n.id === exclude || !n.content) continue;
    const score = containmentScore(seed, `${n.title}\n${n.content}`);
    if (score < MIN_RELATED_CONTAINMENT) continue;
    out.push({ id: n.id, title: n.title, score: Math.round(score * 100) / 100, snippet: n.content.replace(/\s+/g, ' ').trim().slice(0, 240) });
  }
  out.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return out.slice(0, limit);
}

/** Graph limited to the flat notes this API can open (ids == node ids). */
function noteGraph(dir: string, now: number): GraphModel {
  const model = buildGraphModel(dir, now);
  // buildGraphModel titles a page by its frontmatter title, else its file stem. The
  // list/get/search routes fall back to the first `# ` heading instead (titleOf), so
  // the same note read "Deploy checklist" in the list and "deploy-checklist" in the
  // graph. Use the route title here too; drop it from the head of the excerpt so a
  // node tooltip ("title\n\nexcerpt") doesn't repeat it.
  const titles = new Map(loadNotes(dir).map((n) => [n.id, n.title]));
  const nodes = model.nodes
    .filter((n) => !validateNoteId(n.id))
    .map((n) => {
      const title = titles.get(n.id);
      if (title === undefined || title === n.title) return n;
      let excerpt = n.excerpt;
      if (excerpt?.startsWith(title)) excerpt = excerpt.slice(title.length).trimStart() || null;
      return { ...n, title, excerpt };
    });
  const ids = new Set(nodes.map((n) => n.id));
  return { nodes, edges: model.edges.filter((e) => ids.has(e.source) && ids.has(e.target)) };
}

function queryString(v: unknown): string {
  const s = Array.isArray(v) ? v[v.length - 1] : v;
  return typeof s === 'string' ? s : '';
}

function queryLimit(v: unknown, dflt: number, max: number): number {
  const n = Number(queryString(v));
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : dflt;
}

interface Scope {
  /** Directory holding the scope's flat `*.md` notes. */
  dir: string;
  /** The scope's kb.sqlite index. */
  dbPath: string;
  /** Prefix of an indexed note's path in that index (`memory/` or ''). */
  indexPrefix: string;
  maxSize: number;
  /** Shared notes must use the canonical slug so memory_shared_* tools can address them. */
  canonicalIds: boolean;
}

export function createKnowledgeRouter(
  agentConfigs: Map<string, AgentConfig>,
  apiKeys: ApiKey[],
  getGlobalKnowledge: () => KnowledgeBlock | undefined = () => undefined,
  now: () => number = Date.now,
): Router {
  const router = Router();
  const auth = createApiAuthMiddleware(apiKeys);

  const reindex = (config: AgentConfig): void => {
    if (config.isolateMemory || config.disableArchive) return;
    spawnArchiveReindex(config.workspace, config.knowledge, getGlobalKnowledge());
  };

  /**
   * Common guard: auth scope, agent lookup, scope dir. Sends the error response
   * and returns null on failure.
   */
  function resolveScope(
    req: Request,
    res: Response,
    kind: 'memory' | 'shared',
    write: boolean,
  ): { config: AgentConfig; scope: Scope } | null {
    const agentId = req.params.agentId as string;
    const apiKey = (req as AuthedRequest).apiKey;
    if (write ? !canWriteAgent(apiKey, agentId) : !canAccessAgent(apiKey, agentId)) {
      res.status(403).json({ error: write ? 'Write permission required' : `API key has no access to agent '${agentId}'` });
      return null;
    }
    const config = agentConfigs.get(agentId);
    if (!config) {
      res.status(404).json({ error: `Agent '${agentId}' not found` });
      return null;
    }
    if (kind === 'memory') {
      return {
        config,
        scope: {
          dir: path.join(config.workspace, 'memory'),
          dbPath: archiveDbPath(config.workspace),
          indexPrefix: 'memory/',
          maxSize: MAX_MEMORY_NOTE_SIZE,
          canonicalIds: false,
        },
      };
    }
    const shared = resolveSharedConfig(config.knowledge?.shared, getGlobalKnowledge()?.shared);
    if (!shared.enabled || config.isolateMemory || config.disableArchive) {
      res.status(404).json({ error: 'Shared knowledge base is not available for this agent', code: 'shared_kb_unavailable' });
      return null;
    }
    return {
      config,
      scope: {
        dir: sharedNotesDir(shared),
        dbPath: sharedDbPath(shared),
        indexPrefix: '',
        maxSize: MAX_SHARED_NOTE_SIZE,
        canonicalIds: true,
      },
    };
  }

  const mount = (kind: 'memory' | 'shared'): void => {
    const base = `/v1/agents/:agentId/${kind === 'memory' ? 'memory' : 'shared-kb'}`;
    const tag = `knowledge-router:${kind}`;
    const fail = (res: Response, err: unknown, what: string) => {
      process.stderr.write(`[${tag}] ${what}: ${(err as Error).message}\n`);
      res.status(500).json({ error: `Failed to ${what}` });
    };

    // List notes (metadata only), newest first.
    router.get(base, auth, (req, res) => {
      const r = resolveScope(req, res, kind, false);
      if (!r) return;
      try {
        const notes: NoteMeta[] = loadNotes(r.scope.dir).map(({ content: _c, ...meta }) => meta);
        notes.sort((a, b) => b.updated.localeCompare(a.updated) || a.id.localeCompare(b.id));
        res.json({ notes });
      } catch (err) {
        fail(res, err, 'list notes');
      }
    });

    // {nodes, edges} graph of [[wikilinks]] between the scope's notes.
    router.get(`${base}/graph`, auth, (req, res) => {
      const r = resolveScope(req, res, kind, false);
      if (!r) return;
      try {
        res.json(noteGraph(r.scope.dir, now()));
      } catch (err) {
        fail(res, err, 'build graph');
      }
    });

    // Full-text search: ?q=<text>&limit=<n>.
    router.get(`${base}/search`, auth, (req, res) => {
      const r = resolveScope(req, res, kind, false);
      if (!r) return;
      const q = queryString(req.query.q).trim().slice(0, 500);
      if (!q) {
        res.status(400).json({ error: 'q is required' });
        return;
      }
      try {
        const results = searchNotes(r.scope.dir, r.scope.dbPath, r.scope.indexPrefix, q, queryLimit(req.query.limit, 20, 100));
        res.json({ query: q, results });
      } catch (err) {
        fail(res, err, 'search notes');
      }
    });

    // Near-duplicate suggestions for a draft: body {content, title?, exclude?, limit?}.
    // POST because the draft can be large; it never writes. Read access suffices.
    router.post(`${base}/similar`, auth, (req, res) => {
      const r = resolveScope(req, res, kind, false);
      if (!r) return;
      const body = (req.body ?? {}) as { content?: unknown; title?: unknown; exclude?: unknown; limit?: unknown };
      if (typeof body.content !== 'string') {
        res.status(400).json({ error: 'content must be a string' });
        return;
      }
      if (body.content.length > r.scope.maxSize) {
        res.status(400).json({ error: 'Content exceeds the note size limit' });
        return;
      }
      try {
        const results = findSimilarNotes(
          r.scope.dir,
          { content: body.content, title: typeof body.title === 'string' ? body.title : undefined },
          typeof body.exclude === 'string' ? body.exclude : undefined,
          queryLimit(body.limit, 5, 20),
        );
        res.json({ results });
      } catch (err) {
        fail(res, err, 'find similar notes');
      }
    });

    router.get(`${base}/:noteId`, auth, (req, res) => {
      const r = resolveScope(req, res, kind, false);
      if (!r) return;
      const p = resolveNotePath(r.scope.dir, req.params.noteId as string);
      if (!p.ok) {
        res.status(p.status).json({ error: p.error });
        return;
      }
      if (!p.exists) {
        res.status(404).json({ error: 'Note not found' });
        return;
      }
      try {
        const content = fs.readFileSync(p.abs, 'utf8');
        const st = fs.statSync(p.abs);
        res.json({
          id: req.params.noteId,
          title: titleOf(req.params.noteId as string, content),
          content,
          size: st.size,
          updated: st.mtime.toISOString(),
          etag: etagOf(content),
        });
      } catch (err) {
        fail(res, err, 'read note');
      }
    });

    /**
     * Create or replace a note. Body: {content, create_only?, base_etag?}.
     *  - create_only: 409 if the note already exists (the "New note" flow).
     *  - base_etag:   409 if the note changed since it was read (an agent may
     *                 edit its memory concurrently).
     * Returns content_loss_percent for an edit, plus a non-blocking `warning`
     * when the edit dropped most of the previous lines.
     */
    router.put(`${base}/:noteId`, auth, (req, res) => {
      const r = resolveScope(req, res, kind, true);
      if (!r) return;
      const id = req.params.noteId as string;
      const p = resolveNotePath(r.scope.dir, id);
      if (!p.ok) {
        res.status(p.status).json({ error: p.error });
        return;
      }
      if (r.scope.canonicalIds && !p.exists && sharedNoteFilename(id) !== id) {
        res.status(400).json({ error: 'Shared note ids must be lowercase slugs', canonical_id: sharedNoteFilename(id) });
        return;
      }
      const body = (req.body ?? {}) as { content?: unknown; create_only?: unknown; base_etag?: unknown };
      if (typeof body.content !== 'string') {
        res.status(400).json({ error: 'content must be a string' });
        return;
      }
      if (Buffer.byteLength(body.content, 'utf8') > r.scope.maxSize) {
        res.status(400).json({ error: `Content exceeds ${Math.round(r.scope.maxSize / 1024)}KB limit` });
        return;
      }
      try {
        let previous: string | null = null;
        if (p.exists) {
          if (body.create_only === true) {
            res.status(409).json({ error: 'Note already exists', code: 'exists' });
            return;
          }
          previous = fs.readFileSync(p.abs, 'utf8');
          if (typeof body.base_etag === 'string' && body.base_etag !== etagOf(previous)) {
            res.status(409).json({ error: 'Note changed since it was loaded', code: 'conflict', etag: etagOf(previous) });
            return;
          }
        }
        atomicWrite(r.scope.dir, p.abs, body.content);
        reindex(r.config);
        const loss = previous === null ? null : contentLossPercent(previous, body.content);
        res.status(previous === null ? 201 : 200).json({
          id,
          created: previous === null,
          etag: etagOf(body.content),
          content_loss_percent: loss,
          ...(loss !== null && loss >= CONTENT_LOSS_WARN_PERCENT
            ? { warning: `This edit removed ~${loss}% of the note's previous lines.` }
            : {}),
        });
      } catch (err) {
        fail(res, err, 'write note');
      }
    });

    router.delete(`${base}/:noteId`, auth, (req, res) => {
      const r = resolveScope(req, res, kind, true);
      if (!r) return;
      const p = resolveNotePath(r.scope.dir, req.params.noteId as string);
      if (!p.ok) {
        res.status(p.status).json({ error: p.error });
        return;
      }
      if (!p.exists) {
        res.status(404).json({ error: 'Note not found' });
        return;
      }
      try {
        fs.unlinkSync(p.abs);
        reindex(r.config);
        res.json({ id: req.params.noteId, deleted: true });
      } catch (err) {
        fail(res, err, 'delete note');
      }
    });
  };

  mount('memory');
  mount('shared');
  return router;
}
