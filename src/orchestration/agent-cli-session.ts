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

/** provider.getpod.ai rejects request bodies over 10 MiB, misleadingly as
 * "400 missing or invalid model field". A resumed turn re-sends the transcript since its
 * last compaction plus the system prompt, tools and the new input, and Claude Code's
 * auto-compact counts tokens, not bytes (one image is ~640 KB of base64 but few tokens).
 * Stop resuming with margin for everything the request adds on top of the transcript. */
export const MAX_RESUMABLE_TRANSCRIPT_BYTES = 8 * 1024 * 1024;

export type TranscriptState = 'missing' | 'present' | 'too_large';

/** Classify a transcript for `--resume` by the bytes the CLI would re-send: the `message`
 * (or `attachment`) of each main-chain line after the last compact_boundary. Line metadata,
 * the duplicated `toolUseResult` copy and sidechain lines are not sent, so the file itself
 * overstates the request. Lines are scanned backwards in chunks and the scan stops at the
 * boundary or once the limit is passed. An empty file is as unresumable as a missing one;
 * a probe error other than ENOENT throws. Self-contained so it also runs in a container. */
export function transcriptState(file: string, maxBytes: number): TranscriptState {
  const fs = require('fs');
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return 'missing';
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) return 'missing';
    if (stat.size <= maxBytes) return 'present';
    let sent = 0;
    /** True once the scan can stop: a boundary, or already over the limit. */
    const stop = (line: Buffer): boolean => {
      if (!line.length) return false;
      let row: { type?: unknown; subtype?: unknown; isSidechain?: unknown; message?: unknown; attachment?: unknown };
      try { row = JSON.parse(line.toString('utf8')); } catch { sent += line.length; return sent > maxBytes; }
      if (row.type === 'system' && row.subtype === 'compact_boundary') return true;
      const payload = row.message ?? row.attachment;
      if (!row.isSidechain && payload !== undefined) sent += Buffer.byteLength(JSON.stringify(payload));
      return sent > maxBytes;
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
        if (stop(data.subarray(i + 1, end))) return sent > maxBytes ? 'too_large' : 'present';
        end = i;
      }
      carry = data.subarray(0, end);
    }
    stop(carry);
    return sent > maxBytes ? 'too_large' : 'present';
  } finally { fs.closeSync(fd); }
}

export interface CliSessionDecision {
  /** Session id handed to `--resume` or `--session-id`. */
  id: string;
  /** True to pass `--resume`; the transcript already carries the conversation. */
  resume: boolean;
  /** Set only when a session we had previously started could not be continued. */
  fallback?: CliSessionFallback;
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
  constructor(private readonly store: OrchestrationStore) {
    store.run(`CREATE TABLE IF NOT EXISTS agent_cli_sessions (
      session_id TEXT PRIMARY KEY, cli_session_id TEXT NOT NULL, cwd TEXT NOT NULL,
      updated_at INTEGER NOT NULL)`);
  }

  /** Decide the CLI session for the next decision turn of `sessionId`, running in `cwd`.
   * `reserveBytes` is what this turn adds on top of the transcript (its new images). */
  resolve(sessionId: string, cwd: string, requireExisting = false, reserveBytes = 0): CliSessionDecision {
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
      return this.decide(hostTranscriptState(cwd, previous, reserveBytes), previous, start, requireExisting);
    }
    return start();
  }

  /** Probe in the exact execution boundary; a Docker failure is not a missing
   * transcript and must never trigger host execution or silently discard history. */
  async resolveContainer(sessionId: string, agent: AgentConfig, requireExisting = false, reserveBytes = 0): Promise<CliSessionDecision> {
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
    return this.decide(await containerTranscriptState(agent.container!, id, reserveBytes), id, start, requireExisting);
  }

  /** A turn observed the CLI refusing the stored id; the next turn must start fresh. */
  forget(sessionId: string): void {
    this.store.run('DELETE FROM agent_cli_sessions WHERE session_id=?', sessionId);
  }

  private start(sessionId: string, cwd: string, fallback?: CliSessionFallback): CliSessionDecision {
    const id = randomUUID();
    this.store.run(`INSERT INTO agent_cli_sessions(session_id,cli_session_id,cwd,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET cli_session_id=excluded.cli_session_id,cwd=excluded.cwd,updated_at=excluded.updated_at`,
      sessionId, id, cwd, Date.now());
    return { id, resume: false, ...(fallback ? { fallback } : {}) };
  }

  private decide(state: TranscriptState, id: string, start: (fallback: CliSessionFallback) => CliSessionDecision, requireExisting: boolean): CliSessionDecision {
    if (state === 'present') return { id, resume: true };
    if (state === 'missing') return start('TRANSCRIPT_UNAVAILABLE');
    // /compact would send the same oversized body; keep the mapping and say why.
    if (requireExisting) throw new OrchestrationError('CLI_TRANSCRIPT_TOO_LARGE', TRANSCRIPT_TOO_LARGE_TO_COMPACT);
    return start('TRANSCRIPT_TOO_LARGE');
  }
}

const TRANSCRIPT_TOO_LARGE_TO_COMPACT = 'The Claude Code context is too large to compact within the provider request size limit. Send a message to continue in a fresh session, or use /clear. Chat history was not changed.';

/** Shown to the user when a turn could not resume because the transcript is too large. */
export const TRANSCRIPT_TOO_LARGE_NOTICE = 'This conversation\'s working context grew too large for the provider (over its 10 MiB request limit, usually from many images), so it was reset to a fresh session. Recent messages were reloaded as text; earlier images and tool output are no longer in context. Your chat history is unchanged.';

/** The transcript's share of the request limit. When this turn's images alone use it up, a
 * fresh session cannot make the request fit either, so they do not decide the reset. */
function transcriptBudget(reserveBytes: number): number {
  return reserveBytes < MAX_RESUMABLE_TRANSCRIPT_BYTES ? MAX_RESUMABLE_TRANSCRIPT_BYTES - reserveBytes : MAX_RESUMABLE_TRANSCRIPT_BYTES;
}

/** An unreadable host transcript is treated as missing, so the turn starts fresh, as before. */
function hostTranscriptState(cwd: string, cliSessionId: string, reserveBytes = 0): TranscriptState {
  try { return transcriptState(transcriptPath(cwd, cliSessionId), transcriptBudget(reserveBytes)); } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    console.warn('[orchestration] CLI transcript probe failed; treating it as unavailable', { cliSessionId, code: typeof code === 'string' && /^[A-Za-z0-9_]{1,80}$/.test(code) ? code : 'ERROR' });
    return 'missing';
  }
}

/** The same probe inside the container (cwd /workspace). A Docker failure is not a
 * missing transcript, so it throws instead of guessing. */
export async function containerTranscriptState(container: string, cliSessionId: string, reserveBytes = 0): Promise<TranscriptState> {
  const result = await containerNode(container, `
      const path=require('path');
      const root=process.env.CLAUDE_CONFIG_DIR||path.join(process.argv[2],'.claude');
      const file=path.join(root,'projects','-workspace',process.argv[1]+'.jsonl');
      process.stdout.write((${transcriptState.toString()})(file,${transcriptBudget(reserveBytes)}));
    `, [cliSessionId, homedir()]);
  if (result !== 'present' && result !== 'missing' && result !== 'too_large') throw new OrchestrationError('CONTAINER_TRANSCRIPT_CHECK_FAILED');
  return result;
}

/** Worker CLIs resume a pooled transcript; the same size limit applies to them. */
export function workerTranscriptTooLarge(cwd: string, cliSessionId: string): boolean {
  return hostTranscriptState(cwd, cliSessionId) === 'too_large';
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
