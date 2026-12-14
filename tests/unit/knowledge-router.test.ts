/**
 * Scoped knowledge REST API (Crown-Labs/getpod#2439): agent memory notes and the
 * shared KB under /api/v1/agents/:agentId/{memory,shared-kb}. Verifies note-id
 * traversal/symlink guards, read vs write key scoping, a CRUD round trip on a
 * temp dir for both scopes, and graph / search / similar smoke tests.
 */
import express from 'express';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import supertest from 'supertest';
import { createKnowledgeRouter, validateNoteId, resolveNotePath } from '../../src/api/knowledge-router';
import { ArchiveDB, archiveDbPath, indexAgentArchive, indexSharedArchive, sharedDbPath, resolveSharedConfig } from '../../src/agent/knowledge';
import { AgentConfig, ApiKey } from '../../src/types';

const AGENT = 'kb-agent';
const READ_KEY: ApiKey = { key: 'sk-read-000000', agents: [AGENT] };
const WRITE_KEY: ApiKey = { key: 'sk-write-00000', agents: [AGENT], write: true };
const OTHER_WRITE_KEY: ApiKey = { key: 'sk-other-0000', agents: ['other-agent'], write: true };
const ADMIN_KEY: ApiKey = { key: 'sk-admin-00000', agents: '*', admin: true };
const KEYS = [READ_KEY, WRITE_KEY, OTHER_WRITE_KEY, ADMIN_KEY];

const bearer = (k: ApiKey) => ({ Authorization: `Bearer ${k.key}` });

let tmp: string;
let workspace: string;
let sharedRoot: string;
let memDir: string;
let sharedNotes: string;

function agentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: AGENT,
    description: 'test',
    workspace,
    env: '',
    telegram: { botToken: 'tok' },
    claude: { model: 'claude-sonnet-4-6', dangerouslySkipPermissions: true, extraFlags: [] },
    ...overrides,
  } as AgentConfig;
}

function buildApp(overrides: Partial<AgentConfig> = {}, sharedEnabled = true) {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use(
    '/api',
    createKnowledgeRouter(new Map([[AGENT, agentConfig(overrides)]]), KEYS, () => ({
      shared: { enabled: sharedEnabled, project: 'test', root: sharedRoot },
    })),
  );
  return supertest(app);
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-router-')));
  workspace = path.join(tmp, 'agents', AGENT, 'workspace');
  memDir = path.join(workspace, 'memory');
  sharedRoot = path.join(tmp, 'shared');
  sharedNotes = path.join(sharedRoot, 'test', 'notes');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(sharedNotes, { recursive: true });
});

afterEach(() => {
  ArchiveDB.evict(archiveDbPath(workspace));
  ArchiveDB.evict(sharedDbPath(resolveSharedConfig({ project: 'test', root: sharedRoot })));
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('validateNoteId / resolveNotePath', () => {
  it.each(['a.md', 'My_note-1.md', 'v1.2.md'])('accepts %s', (id) => {
    expect(validateNoteId(id)).toBeNull();
  });

  it.each(['../x.md', 'a/b.md', 'a\\b.md', '..md', 'x..y.md', '.hidden.md', 'x.txt', 'x', '', 'a b.md', 'x.md\0', '/etc/passwd.md'])(
    'rejects %j',
    (id) => {
      expect(validateNoteId(id)).not.toBeNull();
    },
  );

  it('refuses a symlinked note even when its target is outside the dir', () => {
    const outside = path.join(tmp, 'secret.md');
    fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(memDir, 'link.md'));
    const r = resolveNotePath(memDir, 'link.md');
    expect(r.ok).toBe(false);
  });

  it('resolves inside a symlinked notes dir (the dir itself is canonicalized)', () => {
    const real = path.join(tmp, 'real-notes');
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, 'n.md'), 'x');
    const linkDir = path.join(tmp, 'linked-notes');
    fs.symlinkSync(real, linkDir);
    const r = resolveNotePath(linkDir, 'n.md');
    expect(r).toEqual({ ok: true, abs: path.join(real, 'n.md'), exists: true });
  });
});

describe('traversal over HTTP', () => {
  const evil = ['..%2Fsecret.md', '%2e%2e%2fsecret.md', '..%5Csecret.md', '.hidden.md', 'secret.txt'];

  it.each(evil)('memory GET/PUT/DELETE %s → 400 and never touches files outside', async (id) => {
    const outside = path.join(workspace, 'secret.md');
    fs.writeFileSync(outside, 'keep');
    const api = buildApp();
    const g = await api.get(`/api/v1/agents/${AGENT}/memory/${id}`).set(bearer(ADMIN_KEY));
    expect(g.status).toBe(400);
    expect(g.body.content).toBeUndefined();
    const p = await api.put(`/api/v1/agents/${AGENT}/memory/${id}`).set(bearer(ADMIN_KEY)).send({ content: 'pwned' });
    expect(p.status).toBe(400);
    const d = await api.delete(`/api/v1/agents/${AGENT}/memory/${id}`).set(bearer(ADMIN_KEY));
    expect(d.status).toBe(400);
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep');
  });

  it('decoded ../ in the note id is rejected with 400', async () => {
    const res = await buildApp().get(`/api/v1/agents/${AGENT}/shared-kb/..%2F..%2Fconfig.md`).set(bearer(ADMIN_KEY));
    expect(res.status).toBe(400);
  });

  it('symlinked note is refused for read and write, and hidden from the list', async () => {
    const outside = path.join(tmp, 'outside.md');
    fs.writeFileSync(outside, 'outside');
    fs.symlinkSync(outside, path.join(memDir, 'escape.md'));
    const api = buildApp();
    const g = await api.get(`/api/v1/agents/${AGENT}/memory/escape.md`).set(bearer(WRITE_KEY));
    expect(g.status).toBe(400);
    const p = await api.put(`/api/v1/agents/${AGENT}/memory/escape.md`).set(bearer(WRITE_KEY)).send({ content: 'x' });
    expect(p.status).toBe(400);
    expect(fs.readFileSync(outside, 'utf8')).toBe('outside');
    const list = await api.get(`/api/v1/agents/${AGENT}/memory`).set(bearer(WRITE_KEY));
    expect(list.body.notes.map((n: { id: string }) => n.id)).not.toContain('escape.md');
  });
});

describe('read vs write permission', () => {
  beforeEach(() => {
    fs.writeFileSync(path.join(memDir, 'a.md'), '# A\nhello');
    fs.writeFileSync(path.join(sharedNotes, 's.md'), '# S\nshared');
  });

  for (const scope of ['memory', 'shared-kb']) {
    const id = scope === 'memory' ? 'a.md' : 's.md';
    const base = `/api/v1/agents/${AGENT}/${scope}`;

    it(`${scope}: read key can list/get/search/graph but not write or delete`, async () => {
      const api = buildApp();
      expect((await api.get(base).set(bearer(READ_KEY))).status).toBe(200);
      expect((await api.get(`${base}/${id}`).set(bearer(READ_KEY))).status).toBe(200);
      expect((await api.get(`${base}/search?q=hello`).set(bearer(READ_KEY))).status).toBe(200);
      expect((await api.get(`${base}/graph`).set(bearer(READ_KEY))).status).toBe(200);
      expect((await api.post(`${base}/similar`).set(bearer(READ_KEY)).send({ content: 'x' })).status).toBe(200);
      const put = await api.put(`${base}/${id}`).set(bearer(READ_KEY)).send({ content: 'x' });
      expect(put.status).toBe(403);
      expect(put.body.error).toMatch(/write permission required/i);
      expect((await api.delete(`${base}/${id}`).set(bearer(READ_KEY))).status).toBe(403);
    });

    it(`${scope}: a write key for another agent gets 403 on read and write`, async () => {
      const api = buildApp();
      expect((await api.get(base).set(bearer(OTHER_WRITE_KEY))).status).toBe(403);
      expect((await api.get(`${base}/${id}`).set(bearer(OTHER_WRITE_KEY))).status).toBe(403);
      expect((await api.put(`${base}/${id}`).set(bearer(OTHER_WRITE_KEY)).send({ content: 'x' })).status).toBe(403);
      expect((await api.delete(`${base}/${id}`).set(bearer(OTHER_WRITE_KEY))).status).toBe(403);
    });

    it(`${scope}: missing key → 401, unknown key → 403`, async () => {
      const api = buildApp();
      expect((await api.get(base)).status).toBe(401);
      expect((await api.get(base).set({ Authorization: 'Bearer nope' })).status).toBe(403);
    });

    it(`${scope}: write key and admin key can write`, async () => {
      const api = buildApp();
      expect((await api.put(`${base}/${id}`).set(bearer(WRITE_KEY)).send({ content: 'w' })).status).toBe(200);
      expect((await api.put(`${base}/${id}`).set(bearer(ADMIN_KEY)).send({ content: 'a' })).status).toBe(200);
    });
  }

  it('unknown agent → 404 even for admin', async () => {
    const res = await buildApp().get('/api/v1/agents/nobody/memory').set(bearer(ADMIN_KEY));
    expect(res.status).toBe(404);
  });

  it('shared KB is 404 when disabled, or when the agent isolates memory / disables the archive', async () => {
    expect((await buildApp({}, false).get(`/api/v1/agents/${AGENT}/shared-kb`).set(bearer(ADMIN_KEY))).status).toBe(404);
    expect(
      (await buildApp({ isolateMemory: true }).get(`/api/v1/agents/${AGENT}/shared-kb`).set(bearer(ADMIN_KEY))).status,
    ).toBe(404);
    expect(
      (await buildApp({ disableArchive: true }).get(`/api/v1/agents/${AGENT}/shared-kb`).set(bearer(ADMIN_KEY))).status,
    ).toBe(404);
    // ...while the agent's own memory notes stay reachable.
    expect((await buildApp({ isolateMemory: true }).get(`/api/v1/agents/${AGENT}/memory`).set(bearer(ADMIN_KEY))).status).toBe(200);
  });
});

describe('CRUD round trip', () => {
  for (const [scope, dirOf] of [
    ['memory', () => memDir],
    ['shared-kb', () => sharedNotes],
  ] as const) {
    const base = `/api/v1/agents/${AGENT}/${scope}`;

    it(`${scope}: create → list → get → edit (loss warning) → conflict → delete`, async () => {
      const api = buildApp();
      const original = '# Deploy notes\nline one\nline two\nline three\nline four\n';

      const created = await api.put(`${base}/deploy.md`).set(bearer(WRITE_KEY)).send({ content: original, create_only: true });
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({ id: 'deploy.md', created: true, content_loss_percent: null });
      expect(fs.readFileSync(path.join(dirOf(), 'deploy.md'), 'utf8')).toBe(original);
      // No temp file left behind.
      expect(fs.readdirSync(dirOf()).filter((f) => f.startsWith('.tmp-'))).toEqual([]);

      const again = await api.put(`${base}/deploy.md`).set(bearer(WRITE_KEY)).send({ content: 'x', create_only: true });
      expect(again.status).toBe(409);

      const list = await api.get(base).set(bearer(READ_KEY));
      expect(list.body.notes).toEqual([expect.objectContaining({ id: 'deploy.md', title: 'Deploy notes' })]);

      const got = await api.get(`${base}/deploy.md`).set(bearer(READ_KEY));
      expect(got.status).toBe(200);
      expect(got.body.content).toBe(original);
      const etag = got.body.etag as string;

      // Small edit: low loss, no warning.
      const appended = original + 'line five\n';
      const edit = await api.put(`${base}/deploy.md`).set(bearer(WRITE_KEY)).send({ content: appended, base_etag: etag });
      expect(edit.status).toBe(200);
      expect(edit.body.content_loss_percent).toBe(0);
      expect(edit.body.warning).toBeUndefined();

      // Stale etag → 409, file unchanged.
      const stale = await api.put(`${base}/deploy.md`).set(bearer(WRITE_KEY)).send({ content: 'zzz', base_etag: etag });
      expect(stale.status).toBe(409);
      expect(stale.body.code).toBe('conflict');
      expect(fs.readFileSync(path.join(dirOf(), 'deploy.md'), 'utf8')).toBe(appended);

      // Destructive edit: saved, but warns (non-blocking).
      const clobber = await api.put(`${base}/deploy.md`).set(bearer(WRITE_KEY)).send({ content: 'replaced' });
      expect(clobber.status).toBe(200);
      expect(clobber.body.content_loss_percent).toBe(100);
      expect(clobber.body.warning).toMatch(/100%/);
      expect(fs.readFileSync(path.join(dirOf(), 'deploy.md'), 'utf8')).toBe('replaced');

      const del = await api.delete(`${base}/deploy.md`).set(bearer(WRITE_KEY));
      expect(del.status).toBe(200);
      expect(fs.existsSync(path.join(dirOf(), 'deploy.md'))).toBe(false);
      expect((await api.get(`${base}/deploy.md`).set(bearer(READ_KEY))).status).toBe(404);
      expect((await api.delete(`${base}/deploy.md`).set(bearer(WRITE_KEY))).status).toBe(404);
    });

    it(`${scope}: rejects non-string content`, async () => {
      const res = await buildApp().put(`${base}/n.md`).set(bearer(WRITE_KEY)).send({ content: 42 });
      expect(res.status).toBe(400);
    });
  }

  it('memory: creates the memory dir on first write', async () => {
    fs.rmSync(memDir, { recursive: true });
    const res = await buildApp().put(`/api/v1/agents/${AGENT}/memory/first.md`).set(bearer(WRITE_KEY)).send({ content: 'hi' });
    expect(res.status).toBe(201);
    expect(fs.readFileSync(path.join(memDir, 'first.md'), 'utf8')).toBe('hi');
  });

  it('shared-kb: new notes must use the canonical slug the MCP tools address', async () => {
    const res = await buildApp().put(`/api/v1/agents/${AGENT}/shared-kb/My_Note.md`).set(bearer(WRITE_KEY)).send({ content: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.canonical_id).toBe('my_note.md');
  });

  it('shared-kb: enforces the shared note size cap', async () => {
    const res = await buildApp()
      .put(`/api/v1/agents/${AGENT}/shared-kb/big.md`)
      .set(bearer(WRITE_KEY))
      .send({ content: 'x'.repeat(100 * 1024 + 1) });
    expect(res.status).toBe(400);
  });
});

describe('graph / search / similar', () => {
  it('graph: notes become nodes, resolved [[wikilinks]] become edges (both scopes)', async () => {
    fs.writeFileSync(path.join(memDir, 'alpha.md'), '# Alpha\nsee [[beta]]');
    fs.writeFileSync(path.join(memDir, 'beta.md'), '# Beta\nback to [[alpha]] and [[missing]]');
    fs.mkdirSync(path.join(memDir, 'sub'));
    fs.writeFileSync(path.join(memDir, 'sub', 'nested.md'), '[[alpha]]');
    fs.writeFileSync(path.join(sharedNotes, 'one.md'), 'links [[two]]');
    fs.writeFileSync(path.join(sharedNotes, 'two.md'), 'leaf');
    const api = buildApp();

    const mem = await api.get(`/api/v1/agents/${AGENT}/memory/graph`).set(bearer(READ_KEY));
    expect(mem.status).toBe(200);
    expect(mem.body.nodes.map((n: { id: string }) => n.id).sort()).toEqual(['alpha.md', 'beta.md']);
    expect(mem.body.edges).toEqual(
      expect.arrayContaining([
        { source: 'alpha.md', target: 'beta.md' },
        { source: 'beta.md', target: 'alpha.md' },
      ]),
    );
    expect(mem.body.edges).toHaveLength(2);

    const shared = await api.get(`/api/v1/agents/${AGENT}/shared-kb/graph`).set(bearer(READ_KEY));
    expect(shared.body.edges).toEqual([{ source: 'one.md', target: 'two.md' }]);
  });

  it('graph: node titles match the list (frontmatter title, else first heading, else stem)', async () => {
    fs.writeFileSync(path.join(memDir, 'deploy-checklist.md'), '# Deploy checklist\n\nRun the gate. See [[fm-note]]');
    fs.writeFileSync(path.join(memDir, 'fm-note.md'), '---\ntitle: From frontmatter\n---\n# Ignored heading\nbody');
    fs.writeFileSync(path.join(memDir, 'plain.md'), 'no heading at all');
    const api = buildApp();

    const list = await api.get(`/api/v1/agents/${AGENT}/memory`).set(bearer(READ_KEY));
    const graph = await api.get(`/api/v1/agents/${AGENT}/memory/graph`).set(bearer(READ_KEY));
    expect(graph.status).toBe(200);
    const listTitles = Object.fromEntries(list.body.notes.map((n: { id: string; title: string }) => [n.id, n.title]));
    const nodes = Object.fromEntries(
      graph.body.nodes.map((n: { id: string; title: string; excerpt: string | null }) => [n.id, n]),
    );
    expect(listTitles).toEqual({
      'deploy-checklist.md': 'Deploy checklist',
      'fm-note.md': 'From frontmatter',
      'plain.md': 'plain',
    });
    for (const id of Object.keys(listTitles)) expect(nodes[id].title).toBe(listTitles[id]);
    // The heading the title came from isn't repeated at the head of the excerpt.
    expect(nodes['deploy-checklist.md'].excerpt).toBe('Run the gate. See fm-note');
    expect(nodes['plain.md'].excerpt).toBe('no heading at all');
    expect(graph.body.edges).toEqual([{ source: 'deploy-checklist.md', target: 'fm-note.md' }]);
  });

  it('search: finds unindexed notes by file scan', async () => {
    fs.writeFileSync(path.join(memDir, 'cloudflare.md'), '# DNS\nThe Cloudflare zone audit found stale records');
    fs.writeFileSync(path.join(memDir, 'other.md'), '# Other\nnothing here');
    const res = await buildApp().get(`/api/v1/agents/${AGENT}/memory/search?q=cloudflare%20stale`).set(bearer(READ_KEY));
    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([expect.objectContaining({ id: 'cloudflare.md', title: 'DNS', match: 'scan' })]);
    expect(res.body.results[0].snippet).toMatch(/Cloudflare/);
  });

  it('search: uses the FTS archive index when present (memory + shared)', async () => {
    fs.writeFileSync(path.join(memDir, 'indexed.md'), '# Indexed\nzebra migration runbook');
    indexAgentArchive(workspace);
    ArchiveDB.evict(archiveDbPath(workspace));
    fs.writeFileSync(path.join(sharedNotes, 'kb-note.md'), '# Shared\nzebra rollout checklist');
    indexSharedArchive(undefined, { project: 'test', root: sharedRoot });
    ArchiveDB.evict(sharedDbPath(resolveSharedConfig({ project: 'test', root: sharedRoot })));
    const api = buildApp();

    const mem = await api.get(`/api/v1/agents/${AGENT}/memory/search?q=zebra`).set(bearer(READ_KEY));
    expect(mem.body.results).toEqual([expect.objectContaining({ id: 'indexed.md', match: 'index' })]);
    const shared = await api.get(`/api/v1/agents/${AGENT}/shared-kb/search?q=zebra`).set(bearer(READ_KEY));
    expect(shared.body.results).toEqual([expect.objectContaining({ id: 'kb-note.md', match: 'index' })]);

    // A deleted note's stale index rows are not returned.
    fs.rmSync(path.join(memDir, 'indexed.md'));
    const gone = await api.get(`/api/v1/agents/${AGENT}/memory/search?q=zebra`).set(bearer(READ_KEY));
    expect(gone.body.results).toEqual([]);
  });

  it('search: q is required', async () => {
    const res = await buildApp().get(`/api/v1/agents/${AGENT}/memory/search`).set(bearer(READ_KEY));
    expect(res.status).toBe(400);
  });

  it('similar: surfaces a note covering the draft and honours exclude', async () => {
    fs.writeFileSync(
      path.join(sharedNotes, 'postgres-backups.md'),
      '# Postgres backups\nNightly pg_dump runs at 03:00 and uploads to object storage with 14 day retention.',
    );
    fs.writeFileSync(path.join(sharedNotes, 'unrelated.md'), '# Coffee\nThe office espresso machine needs descaling.');
    const api = buildApp();
    const draft = { title: 'Postgres backup schedule', content: 'pg_dump nightly 03:00, uploads to object storage, retention 14 days' };

    const res = await api.post(`/api/v1/agents/${AGENT}/shared-kb/similar`).set(bearer(READ_KEY)).send(draft);
    expect(res.status).toBe(200);
    expect(res.body.results.map((r: { id: string }) => r.id)).toEqual(['postgres-backups.md']);
    expect(res.body.results[0].score).toBeGreaterThan(0.25);

    const excluded = await api
      .post(`/api/v1/agents/${AGENT}/shared-kb/similar`)
      .set(bearer(READ_KEY))
      .send({ ...draft, exclude: 'postgres-backups.md' });
    expect(excluded.body.results).toEqual([]);
  });
});
