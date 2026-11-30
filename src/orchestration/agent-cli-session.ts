import { randomUUID } from 'crypto';
import { OrchestrationStore } from './store';
import { transcriptPath } from '../config/claude-settings';
import { containerNode, validateContainer } from './container';
import type { AgentConfig } from '../types';
import { homedir } from 'os';
import { OrchestrationError } from './types';
import { checkpointTranscript, rollbackUnansweredTranscript, TranscriptCheckpoint } from './transcript-checkpoint';

/** Why a decision turn could not continue the previous CLI session. Absent on the
 * first turn of a session, which is an ordinary cold start rather than a fallback. */
export type CliSessionFallback = 'TRANSCRIPT_UNAVAILABLE' | 'WORKSPACE_CHANGED' | 'TRANSCRIPT_TOO_LARGE';

/** The context-size ladder for a resumed turn. One mechanism, two triggers, one last resort:
 *
 *  1. Trigger. Claude Code's own auto-compact fires on tokens. Images are ~640 KB of base64
 *     but few tokens, so bytes need their own trigger: once what `--resume` would re-send
 *     plus this turn's new images passes COMPACT_TRANSCRIPT_BYTES, the turn compacts first.
 *  2. Compact. The same Claude Code native `/compact` that `/compact` and nightly compaction
 *     run. After its compact_boundary nothing before it is re-sent, images included, so the
 *     transcript drops back to a summary. The compact request still carries the transcript,
 *     which is why the trigger sits well below the limit.
 *  3. Reset. Only when compaction cannot run because the transcript alone is over
 *     MAX_RESUMABLE_TRANSCRIPT_BYTES (or it ran and the turn still does not fit): start a
 *     fresh session seeded with recent history as text, and tell the user.
 *
 * provider.getpod.ai rejects request bodies over 10 MiB, misleadingly as "400 missing or
 * invalid model field". The 2 MiB margin covers the system prompt, tools and the prompt. */
export const MAX_RESUMABLE_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
export const COMPACT_TRANSCRIPT_BYTES = 6 * 1024 * 1024;
/** Compaction replaces the transcript with a summary, so it only makes room when the
 * transcript holds more than this; below it a turn's own images are what fills the request.
 * A failed compaction is not retried until the transcript has grown by this much again. */
const MIN_COMPACTABLE_BYTES = 1024 * 1024;

/** Bytes `--resume` would re-send: the `message` (or `attachment`) of each main-chain message
 * line after the last compact_boundary, or -1 when there is no usable transcript (missing or
 * empty). Line metadata, the duplicated `toolUseResult` copy and sidechains are not sent, so
 * the file overstates the request. A file no larger than `fastBelow` returns its size without
 * parsing. Lines are scanned backwards in chunks and the scan stops at the boundary or once
 * past `cap`. A probe error other than ENOENT throws. Self-contained so it runs in a container. */
export function resumableTranscriptBytes(file: string, fastBelow: number, cap: number): number {
  const fs = require('fs');
  // Only message lines are re-sent. api-request-blob request logs hold a second copy of
  // each image, and cost/mode records are local bookkeeping.
  const resent = ['user', 'assistant', 'attachment'];
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return -1;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) return -1;
    if (stat.size <= fastBelow) return stat.size;
    let sent = 0;
    /** True once the scan can stop: a boundary, or already past the cap. */
    const stop = (line: Buffer): boolean => {
      if (!line.length) return false;
      let row: { type?: unknown; subtype?: unknown; isSidechain?: unknown; message?: unknown; attachment?: unknown };
      try { row = JSON.parse(line.toString('utf8')); } catch { sent += line.length; return sent > cap; }
      if (row.type === 'system' && row.subtype === 'compact_boundary') return true;
      const payload = row.message ?? row.attachment;
      if (!row.isSidechain && resent.includes(row.type as string) && payload !== undefined) sent += Buffer.byteLength(JSON.stringify(payload));
      return sent > cap;
    };
    let position = stat.size, carry = Buffer.alloc(0);
    while (position > 0) {
      const length = Math.min(1024 * 1024, position);
      position -= length;
      const chunk = Buffer.allocUnsafe(length);
      fs.readSync(fd, chunk, 0, length, position);
      const data = Buffer.concat([chunk, carry]);
      let end = data.length;
      for (let i = end - 1; i >= 0; i--) {
        if (data[i] !== 10) continue;
        if (stop(data.subarray(i + 1, end))) return sent;
        end = i;
      }
      carry = data.subarray(0, end);
    }
    stop(carry);
    return sent;
  } finally { fs.closeSync(fd); }
}

export interface CliSessionDecision {
  /** Session id handed to `--resume` or `--session-id`. */
  id: string;
  /** True to pass `--resume`; the transcript already carries the conversation. */
  resume: boolean;
  /** Set only when a session we had previously started could not be continued. */
  fallback?: CliSessionFallback;
  /** Resume only after native compaction: what this turn would send passed the byte trigger. */
  compact?: true;
}

/** Durable CLI session for an agent's decision turns.
 *
 * Decision turns keep the per-turn spawn/kill lifecycle, so without a stable id every
 * turn got a fresh random session from the CLI, re-sent a flattened copy of the recent
 * history, and paid a full cache write. Reusing one id lets each turn resume the
 * transcript Claude Code already persisted on disk, which the cache matches as a prefix.
 *
 * The transcript file is the authority, not this table: `--resume` and `--session-id` are
 * mutually exclusive (the CLI rejects a missing transcript and rejects reusing a live id),
 * so the decision is re-derived from disk on every turn. This table only records which id
 * belongs to which session, which is what makes a vanished transcript distinguishable from
 * an ordinary first turn.
 */
export class AgentCliSessions {
  /** Per CLI id: the size the byte trigger last asked to compact at, and the size at which
   * that compaction failed. In memory: a restart retries once, which is harmless. Entries
   * live only while their id is the session's mapped one (see `start`/`forget`). */
  private readonly compactRequested = new Map<string, number>();
  private readonly compactFailed = new Map<string, number>();
  constructor(private readonly store: OrchestrationStore) {
    store.run(`CREATE TABLE IF NOT EXISTS agent_cli_sessions (
      session_id TEXT PRIMARY KEY, cli_session_id TEXT NOT NULL, cwd TEXT NOT NULL,
      updated_at INTEGER NOT NULL)`);
  }

  /** Decide the CLI session for the next decision turn of `sessionId`, running in `cwd`.
   * `reserveBytes` is what this turn adds on top of the transcript (its new images);
   * `compacted` is set on the re-check after the ladder's compaction step. */
  resolve(sessionId: string, cwd: string, requireExisting = false, reserveBytes = 0, compacted = false): CliSessionDecision {
    const start = (fallback?: CliSessionFallback) => {
      if (requireExisting) throw new OrchestrationError('NO_CLI_SESSION', 'No existing Claude Code transcript to compact. Chat history was not changed.');
      return this.start(sessionId, cwd, fallback);
    };
    const row = this.store.get('SELECT cli_session_id,cwd FROM agent_cli_sessions WHERE session_id=?', sessionId);
    if (row) {
      const previous = String(row.cli_session_id);
      // A different working directory means a different project slug, so the stored id
      // names a transcript this process would not be resuming into.
      if (String(row.cwd) !== cwd) return start('WORKSPACE_CHANGED');
      return this.decide(hostResumableBytes(cwd, previous, reserveBytes), reserveBytes, compacted, previous, start, requireExisting);
    }
    return start();
  }

  /** Probe in the exact execution boundary; a Docker failure is not a missing
   * transcript and must never trigger host execution or silently discard history. */
  async resolveContainer(sessionId: string, agent: AgentConfig, requireExisting = false, reserveBytes = 0, compacted = false): Promise<CliSessionDecision> {
    await validateContainer(agent);
    const cwd = `container:${agent.container}:/workspace`;
    const start = (fallback?: CliSessionFallback) => {
      if (requireExisting) throw new OrchestrationError('NO_CLI_SESSION', 'No existing container Claude Code transcript to compact. Chat history was not changed.');
      return this.start(sessionId, cwd, fallback);
    };
    const row = this.store.get('SELECT cli_session_id,cwd FROM agent_cli_sessions WHERE session_id=?', sessionId);
    if (!row) return start();
    if (row.cwd !== cwd) return start('WORKSPACE_CHANGED');
    const id = String(row.cli_session_id);
    return this.decide(await containerResumableBytes(agent.container!, id, reserveBytes), reserveBytes, compacted, id, start, requireExisting);
  }

  /** The byte-triggered compaction of `cliSessionId` did not complete. Without a fence every
   * later turn would pay for the same failing compaction before its own request. */
  compactionFailed(cliSessionId: string): void {
    const bytes = this.compactRequested.get(cliSessionId);
    this.compactRequested.delete(cliSessionId);
    if (bytes !== undefined) this.compactFailed.set(cliSessionId, bytes);
  }

  /** A turn observed the CLI refusing the stored id; the next turn must start fresh. */
  forget(sessionId: string): void {
    this.dropCompactionState(sessionId);
    this.store.run('DELETE FROM agent_cli_sessions WHERE session_id=?', sessionId);
  }

  /** The session's mapped CLI id is being replaced: its compaction bookkeeping goes with it. */
  private dropCompactionState(sessionId: string): void {
    const row = this.store.get('SELECT cli_session_id FROM agent_cli_sessions WHERE session_id=?', sessionId);
    if (!row) return;
    this.compactRequested.delete(String(row.cli_session_id));
    this.compactFailed.delete(String(row.cli_session_id));
  }

  private start(sessionId: string, cwd: string, fallback?: CliSessionFallback): CliSessionDecision {
    this.dropCompactionState(sessionId);
    const id = randomUUID();
    this.store.run(`INSERT INTO agent_cli_sessions(session_id,cli_session_id,cwd,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET cli_session_id=excluded.cli_session_id,cwd=excluded.cwd,updated_at=excluded.updated_at`,
      sessionId, id, cwd, Date.now());
    return { id, resume: false, ...(fallback ? { fallback } : {}) };
  }

  /** The ladder (see MAX_RESUMABLE_TRANSCRIPT_BYTES). /compact (`requireExisting`) never
   * asks for compaction itself; it is the compaction. */
  private decide(bytes: number, reserveBytes: number, compacted: boolean, id: string, start: (fallback: CliSessionFallback) => CliSessionDecision, requireExisting: boolean): CliSessionDecision {
    if (bytes < 0) return start('TRANSCRIPT_UNAVAILABLE');
    if (bytes > MAX_RESUMABLE_TRANSCRIPT_BYTES) {
      // Compaction would send the same oversized body. /compact keeps the mapping and says why.
      if (requireExisting) throw new OrchestrationError('CLI_TRANSCRIPT_TOO_LARGE', TRANSCRIPT_TOO_LARGE_TO_COMPACT);
      return start('TRANSCRIPT_TOO_LARGE');
    }
    if (requireExisting) return { id, resume: true };
    // The re-check after this turn's compaction: the request it recorded is settled.
    if (compacted) this.compactRequested.delete(id);
    // A turn whose images alone fill the limit would not fit a fresh session either, so they
    // decide neither a compaction nor a reset.
    const reserve = reserveBytes < MAX_RESUMABLE_TRANSCRIPT_BYTES ? reserveBytes : 0;
    let failed = this.compactFailed.get(id);
    // Smaller than when it failed: a compaction (this ladder's, /compact or nightly) has since run.
    if (failed !== undefined && bytes < failed) { this.compactFailed.delete(id); failed = undefined; }
    if (!compacted && bytes > MIN_COMPACTABLE_BYTES && bytes + reserve > COMPACT_TRANSCRIPT_BYTES &&
        (failed === undefined || bytes >= failed + MIN_COMPACTABLE_BYTES)) {
      this.compactRequested.set(id, bytes);
      return { id, resume: true, compact: true };
    }
    // Past the trigger without compacting (already tried, or nothing to remove): reset only
    // once the request cannot fit.
    return bytes + reserve > MAX_RESUMABLE_TRANSCRIPT_BYTES ? start('TRANSCRIPT_TOO_LARGE') : { id, resume: true };
  }
}

const TRANSCRIPT_TOO_LARGE_TO_COMPACT = 'The Claude Code context is too large to compact within the provider request size limit. Send a message to continue in a fresh session, or use /clear. Chat history was not changed.';

/** Shown to the user when a turn could not resume because the transcript is too large. */
export const TRANSCRIPT_TOO_LARGE_NOTICE = 'This conversation\'s working context grew too large for the provider (over its 10 MiB request limit, usually from many images), so it was reset to a fresh session. Recent messages were reloaded as text; earlier images and tool output are no longer in context. Your chat history is unchanged.';

/** Below this file size no line needs parsing: the turn fits without compaction. */
function fastBelow(reserveBytes: number): number {
  return Math.max(0, COMPACT_TRANSCRIPT_BYTES - reserveBytes);
}

/** An unreadable host transcript is treated as missing, so the turn starts fresh, as before. */
function hostResumableBytes(cwd: string, cliSessionId: string, reserveBytes = 0): number {
  try { return resumableTranscriptBytes(transcriptPath(cwd, cliSessionId), fastBelow(reserveBytes), MAX_RESUMABLE_TRANSCRIPT_BYTES); } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    console.warn('[orchestration] CLI transcript probe failed; treating it as unavailable', { cliSessionId, code: typeof code === 'string' && /^[A-Za-z0-9_]{1,80}$/.test(code) ? code : 'ERROR' });
    return -1;
  }
}

/** The same probe inside the container (cwd /workspace). A Docker failure is not a
 * missing transcript, so it throws instead of guessing. */
export async function containerResumableBytes(container: string, cliSessionId: string, reserveBytes = 0): Promise<number> {
  const result = await containerNode(container, `
      const path=require('path');
      const root=process.env.CLAUDE_CONFIG_DIR||path.join(process.argv[2],'.claude');
      const file=path.join(root,'projects','-workspace',process.argv[1]+'.jsonl');
      process.stdout.write(String((${resumableTranscriptBytes.toString()})(file,${fastBelow(reserveBytes)},${MAX_RESUMABLE_TRANSCRIPT_BYTES})));
    `, [cliSessionId, homedir()]);
  if (!/^(?:-1|\d{1,12})$/.test(result)) throw new OrchestrationError('CONTAINER_TRANSCRIPT_CHECK_FAILED');
  return Number(result);
}

/** Worker CLIs resume a pooled transcript for their next task. Past the limit they start
 * fresh instead of compacting: the task brief carries the whole assignment, so a fresh
 * session loses nothing a summary would keep. */
export function workerTranscriptTooLarge(cwd: string, cliSessionId: string): boolean {
  return hostResumableBytes(cwd, cliSessionId) > MAX_RESUMABLE_TRANSCRIPT_BYTES;
}

/** The container worker's probe. Unlike a decision turn no history is at stake (the brief
 * carries the task), so a failed probe keeps the pre-probe behaviour and resumes; if Docker
 * is really down the spawn reports that itself. */
export async function workerContainerTranscriptTooLarge(container: string, cliSessionId: string): Promise<boolean> {
  try { return await containerResumableBytes(container, cliSessionId) > MAX_RESUMABLE_TRANSCRIPT_BYTES; } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    console.warn('[orchestration] worker container transcript probe failed; resuming', { cliSessionId, code: typeof code === 'string' && /^[A-Za-z0-9_]{1,80}$/.test(code) ? code : 'ERROR' });
    return false;
  }
}

/** The CLI prints this and exits non-zero when `--resume` names a transcript it cannot read. */
export function resumeRejected(stderr: string | null | undefined): boolean {
  return typeof stderr === 'string' && /No conversation found with session ID/i.test(stderr);
}

/** Execute identical checkpoint/rollback logic inside the app, returning only
 * metadata. The transcript and diagnostic archive never cross the boundary. */
export async function containerTranscriptCheckpoint(container: string, id: string): Promise<(() => Promise<boolean>) | undefined> {
  const script = `const path=require('path');const file=path.join(process.env.CLAUDE_CONFIG_DIR||path.join(process.argv[2],'.claude'),'projects','-workspace',process.argv[1]+'.jsonl');
    (${checkpointTranscript.toString()})(file).then(value=>process.stdout.write(JSON.stringify(value||null))).catch(()=>process.exit(1));`;
  const value = JSON.parse(await containerNode(container,script,[id,homedir()])) as TranscriptCheckpoint | null;
  if (!value) return;
  return async () => {
    const result = await containerNode(container,`(${rollbackUnansweredTranscript.toString()})(JSON.parse(process.argv[1])).then(value=>process.stdout.write(JSON.stringify(value))).catch(()=>process.exit(1));`,[JSON.stringify(value)]);
    return result === 'true';
  };
}
