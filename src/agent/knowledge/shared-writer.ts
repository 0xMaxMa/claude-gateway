/**
 * Atomic writer for the shared KB notes dir (planning-64 K3).
 *
 * Multiple agents (each in its own gateway subprocess) may contribute to the same
 * shared vault. Two safety properties make that correct WITHOUT an in-process lock
 * (an in-process mutex wouldn't coordinate across separate processes anyway):
 *   1. Note files are written **write-temp + atomic rename**, so a concurrent
 *      reader/indexer never observes a partially-written note (same-file races
 *      resolve to last-write-wins, never corruption).
 *   2. The shared SQLite index is guarded by `PRAGMA busy_timeout` (archive-db),
 *      which serializes concurrent writers ACROSS processes.
 *
 * Note names are slugified to a single safe path segment — a caller can never
 * escape the notes dir.
 */

import * as fs from 'fs';
import * as path from 'path';
import { sharedNotesDir } from './config';
import type { ResolvedKnowledgeSharedCfg } from './types';

/**
 * Same cap the Bun-side MCP tools enforce on `memory_shared_create`/`_update`
 * (`MAX_SHARED_NOTE_SIZE` in `mcp/tools/memory/module.ts`) — kept as an
 * independent constant here since the two processes don't share imports
 * (see the cross-runtime note in `shared-dedup.ts`). Keep both values in sync.
 */
export const MAX_SHARED_NOTE_SIZE = 100 * 1024;

/** Whether a note already exists at this name (post-`sharedNoteFilename` slugification). */
export function sharedNoteExists(cfg: ResolvedKnowledgeSharedCfg, name: string): boolean {
  return fs.existsSync(path.join(sharedNotesDir(cfg), sharedNoteFilename(name)));
}

/** Full content of a shared note, or null if it does not exist / is unreadable. */
export function readSharedNote(cfg: ResolvedKnowledgeSharedCfg, name: string): string | null {
  const target = path.join(sharedNotesDir(cfg), sharedNoteFilename(name));
  try {
    return fs.readFileSync(target, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Delete a shared note's file (issue #392 part D — the staleness GC moves a
 * note's content elsewhere, then removes the original). Returns true if a file
 * was actually removed, false if it didn't exist. Best-effort: any other error
 * (permissions, race) is swallowed and reported as false, mirroring the rest of
 * this module's "never throws into the caller's control flow" stance.
 */
export function deleteSharedNoteFile(cfg: ResolvedKnowledgeSharedCfg, name: string): boolean {
  const target = path.join(sharedNotesDir(cfg), sharedNoteFilename(name));
  try {
    fs.unlinkSync(target);
    return true;
  } catch {
    return false;
  }
}

// Monotonic per-process counter so concurrent writes within one process still get
// distinct temp names (combined with pid for cross-process uniqueness).
let tmpCounter = 0;

/** Reduce an arbitrary name to one safe `*.md` path segment (no traversal). */
export function sharedNoteFilename(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/\.md$/i, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 120);
  return `${base || 'note'}.md`;
}

/**
 * Write a note into the shared vault's notes dir atomically. Returns the absolute
 * path written. Creates the notes dir if missing.
 */
export function writeSharedNote(cfg: ResolvedKnowledgeSharedCfg, name: string, content: string): string {
  const dir = sharedNotesDir(cfg);
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, sharedNoteFilename(name));
  // Unique temp in the SAME dir so the rename is atomic (same filesystem). The
  // suffix is `.part` (NOT `.md`) and dot-prefixed so that if the process crashes
  // between write and rename, the orphan is NOT picked up by the `*.md` indexer as
  // a permanent junk note (walkMarkdown also skips dotfiles as a second guard).
  const tmp = path.join(dir, `.tmp-${process.pid}-${(tmpCounter += 1)}-${process.hrtime.bigint().toString(36)}.part`);
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, target); // atomic replace
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best-effort cleanup */
    }
    throw err;
  }
  return target;
}

/**
 * Percentage (0-100) of `oldContent`'s non-blank lines that do NOT appear
 * verbatim anywhere in `newContent` — `memory_shared_update`'s guard against
 * an agent blindly clobbering a note instead of editing it, also surfaced as a
 * non-blocking warning by the REST note editor (api/knowledge-router.ts). The
 * Bun-side MCP tools re-export this from dist (archive-writer.ts), so both
 * runtimes share one implementation. Deliberately a
 * blunt line-membership check (not a real diff/LCS): cheap, deterministic,
 * and good enough to flag "this update discards most of what was here",
 * which is all the guard needs to do. 0 old lines counts as 0% lost (nothing
 * to lose) rather than dividing by zero.
 */
export function contentLossPercent(oldContent: string, newContent: string): number {
  const oldLines = oldContent.split('\n').map((l) => l.trim()).filter(Boolean);
  if (oldLines.length === 0) return 0;
  const newLineSet = new Set(newContent.split('\n').map((l) => l.trim()));
  const lost = oldLines.filter((l) => !newLineSet.has(l)).length;
  return Math.round((lost / oldLines.length) * 100);
}
