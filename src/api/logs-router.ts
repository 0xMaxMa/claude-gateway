import { Router, Request, Response } from 'express';
import { promises as fs } from 'fs';
import type { FileHandle } from 'fs/promises';
import * as path from 'path';
import { ApiKey } from '../types';
import { ADMIN_KEY_REQUIRED, createApiAuthMiddleware, isAdmin } from './auth';
import { redactLine, redactValue } from '../cli/redact';
import { isLogLevel, LogLevel, loggingConfig } from '../logger';

/**
 * `GET /api/v1/logs` — a bounded, redacted page of the gateway's own JSONL logs
 * (`gateway.log`) or one configured agent's (`<agentId>.log`), for the GetPod
 * `/control` page (issue #717).
 *
 * The files are the ones `src/logger.ts` writes and rotates by rename
 * (`x.log` → `x.log.1` → …). Reading is backwards from the newest line, across
 * the rotated generations, and is bounded three ways: at most
 * {@link LOG_QUERY_MAX_SCAN_BYTES} read per request, {@link LOG_QUERY_MAX_TAIL}
 * entries, and {@link LOG_QUERY_MAX_RESPONSE_BYTES} of output.
 *
 * Paging: `nextBefore` is an opaque cursor naming a byte offset in a file by its
 * inode. A rename keeps the inode, so the cursor stays valid when the file
 * rotates between two requests; it only expires when that generation is deleted.
 * Follow: `nextSince` (newest returned time + 1 ms) passed back as `since`.
 *
 * Only `gateway` and `agent:<configured id>` are readable. The file name is
 * built from that allow-list, never from the URL as a path. Session logs are
 * not exposed. Every message and every string in `data` passes the secret
 * redaction rules, and fields named like credentials are dropped wholesale.
 */

export const LOG_QUERY_DEFAULT_TAIL = 200;
export const LOG_QUERY_MAX_TAIL = 1000;
export const LOG_QUERY_MAX_SCAN_BYTES = 8 * 1024 * 1024;
export const LOG_QUERY_MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_Q_LENGTH = 200;
const CHUNK = 64 * 1024;
/** A single line longer than this is reported as a placeholder instead of being parsed. */
const MAX_LINE_BYTES = 64 * 1024;

const LEVEL_RANK: Readonly<Record<LogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogEntryOut {
  ts: string | null;
  level: LogLevel | null;
  message: string;
  data?: unknown;
}

export interface LogQueryResponse {
  source: string;
  entries: LogEntryOut[];
  nextBefore: string | null;
  nextSince: string | null;
  truncated: boolean;
  redacted: true;
}

export interface LogQuery {
  source: string;
  stream: string;
  tail: number;
  before?: { ino: number; offset: number };
  since?: number;
  level?: LogLevel;
  q?: string;
}

export class LogQueryError extends Error {
  constructor(readonly status: 400 | 404, readonly code: string, message: string) {
    super(message);
  }
}

function encodeCursor(ino: number, offset: number): string {
  return Buffer.from(JSON.stringify({ i: ino, o: offset })).toString('base64url');
}

function decodeCursor(raw: string): { ino: number; offset: number } | null {
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { i?: unknown; o?: unknown };
    if (Number.isSafeInteger(v.i) && Number.isSafeInteger(v.o) && (v.o as number) >= 0) return { ino: v.i as number, offset: v.o as number };
  } catch {
    // fall through
  }
  return null;
}

/** Validate the query; `agentIds` is the live list of configured agents. */
export function parseLogQuery(q: Record<string, unknown>, agentIds: string[]): LogQuery {
  const source = typeof q.source === 'string' && q.source ? q.source : 'gateway';
  let stream: string;
  if (source === 'gateway') {
    stream = 'gateway';
  } else if (source.startsWith('agent:')) {
    const id = source.slice('agent:'.length);
    if (!agentIds.includes(id)) throw new LogQueryError(404, 'source_not_found', `No configured agent "${id}"`);
    stream = id;
  } else {
    throw new LogQueryError(400, 'invalid_source', 'source must be "gateway" or "agent:<agentId>"');
  }
  const out: LogQuery = { source, stream, tail: LOG_QUERY_DEFAULT_TAIL };
  if (q.tail !== undefined) {
    const raw = String(q.tail);
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1) throw new LogQueryError(400, 'invalid_tail', `tail must be a positive integer (max ${LOG_QUERY_MAX_TAIL})`);
    out.tail = Math.min(n, LOG_QUERY_MAX_TAIL);
  }
  if (q.before !== undefined) {
    const cursor = typeof q.before === 'string' ? decodeCursor(q.before) : null;
    if (!cursor) throw new LogQueryError(400, 'invalid_cursor', 'before must be a nextBefore value from an earlier response');
    out.before = cursor;
  }
  if (q.since !== undefined) {
    const ms = Date.parse(String(q.since));
    if (Number.isNaN(ms)) throw new LogQueryError(400, 'invalid_since', 'since must be an RFC 3339 timestamp');
    out.since = ms;
  }
  if (q.level !== undefined) {
    if (!isLogLevel(q.level)) throw new LogQueryError(400, 'invalid_level', 'level must be debug, info, warn or error');
    out.level = q.level;
  }
  if (q.q !== undefined) {
    if (typeof q.q !== 'string' || q.q.length > MAX_Q_LENGTH) throw new LogQueryError(400, 'invalid_q', `q must be a string of at most ${MAX_Q_LENGTH} characters`);
    if (q.q) out.q = q.q.toLowerCase();
  }
  return out;
}

/** Turn one stored line into a redacted entry. A line that is not a log record is kept as a message. */
export function toEntry(line: string): LogEntryOut {
  let rec: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) rec = parsed as Record<string, unknown>;
  } catch {
    rec = null;
  }
  if (!rec || typeof rec.message !== 'string') return { ts: null, level: null, message: redactLine(line) };
  const ms = typeof rec.ts === 'string' ? Date.parse(rec.ts) : NaN;
  const entry: LogEntryOut = {
    ts: Number.isNaN(ms) ? null : new Date(ms).toISOString(),
    level: isLogLevel(rec.level) ? rec.level : null,
    message: redactLine(rec.message),
  };
  if (rec.data !== undefined) entry.data = redactValue(rec.data);
  return entry;
}

interface Generation { file: string; ino: number; size: number }

/** One line read backwards, with the byte offset where it starts. */
interface BackLine { text: string; start: number; tooLong: boolean }

/**
 * Yield the complete lines of `fd` that end at or before `end`, newest first, until
 * `budget.left` bytes have been read. Stops early (leaving `budget.left` at 0) when
 * the budget runs out; the last yielded `start` is then where the next read resumes.
 */
async function* readBackwards(fd: FileHandle, end: number, budget: { left: number }): AsyncGenerator<BackLine> {
  let pos = end;
  let carry: Buffer = Buffer.alloc(0);
  let carryTooLong = false;
  while (pos > 0 && budget.left > 0) {
    const len = Math.min(CHUNK, pos, budget.left);
    pos -= len;
    budget.left -= len;
    const buf = Buffer.alloc(len);
    await fd.read(buf, 0, len, pos);
    let tail = carry;
    let idx = buf.length;
    for (let i = buf.length - 1; i >= 0; i--) {
      if (buf[i] !== 10) continue;
      const piece = Buffer.concat([buf.subarray(i + 1, idx), tail]);
      tail = Buffer.alloc(0);
      idx = i;
      const start = pos + i + 1;
      if (piece.length > 0 || carryTooLong) {
        const tooLong = carryTooLong || piece.length > MAX_LINE_BYTES;
        yield { text: tooLong ? '' : piece.toString('utf8'), start, tooLong };
      }
      carryTooLong = false;
    }
    carry = Buffer.concat([buf.subarray(0, idx), tail]);
    if (carry.length > MAX_LINE_BYTES) {
      // Keep only the fact that the line is too long, not its bytes.
      carry = Buffer.alloc(0);
      carryTooLong = true;
    }
  }
  if (pos === 0 && (carry.length > 0 || carryTooLong)) {
    const tooLong = carryTooLong || carry.length > MAX_LINE_BYTES;
    yield { text: tooLong ? '' : carry.toString('utf8'), start: 0, tooLong };
  }
}

export class GatewayLogReader {
  constructor(
    private readonly logDir: string,
    private readonly maxFiles: () => number = () => loggingConfig().maxFiles,
  ) {}

  private async generations(stream: string): Promise<Generation[]> {
    const out: Generation[] = [];
    const names = [`${stream}.log`];
    for (let n = 1; n <= Math.max(0, this.maxFiles()); n++) names.push(`${stream}.log.${n}`);
    for (const name of names) {
      const file = path.join(this.logDir, name);
      try {
        const st = await fs.stat(file);
        if (st.isFile()) out.push({ file, ino: st.ino, size: st.size });
      } catch {
        // missing generation
      }
    }
    return out;
  }

  async read(query: LogQuery): Promise<LogQueryResponse> {
    const gens = await this.generations(query.stream);
    let startGen = 0;
    let startOffset = gens[0]?.size ?? 0;
    if (query.before) {
      startGen = gens.findIndex((g) => g.ino === query.before!.ino && query.before!.offset <= g.size);
      if (startGen < 0) {
        // The generation the cursor named has been deleted by rotation: nothing older is left to read.
        return { source: query.source, entries: [], nextBefore: null, nextSince: null, truncated: false, redacted: true };
      }
      startOffset = query.before.offset;
    }

    const collected: LogEntryOut[] = [];
    const budget = { left: LOG_QUERY_MAX_SCAN_BYTES };
    let bytes = 0;
    let truncated = false;
    let cursor: { ino: number; offset: number } | null = null;
    let exhausted = true;

    outer:
    for (let g = startGen; g < gens.length; g++) {
      const gen = gens[g];
      const end = g === startGen ? startOffset : gen.size;
      const fd = await fs.open(gen.file, 'r');
      try {
        cursor = { ino: gen.ino, offset: end };
        for await (const line of readBackwards(fd, end, budget)) {
          const entry: LogEntryOut = line.tooLong
            ? { ts: null, level: null, message: `«line over ${MAX_LINE_BYTES} bytes omitted»` }
            : toEntry(line.text);
          const olderThanSince = query.since !== undefined && entry.ts !== null && Date.parse(entry.ts) < query.since;
          if (collected.length >= query.tail) {
            // The page is full; this line only tells whether anything older is left.
            // In follow mode, a line newer than `since` that did not fit is a gap.
            exhausted = olderThanSince;
            if (query.since !== undefined) truncated = !olderThanSince;
            break outer;
          }
          if (olderThanSince) {
            exhausted = true;
            break outer;
          }
          const matches =
            (!query.level || (entry.level !== null && LEVEL_RANK[entry.level] >= LEVEL_RANK[query.level])) &&
            (!query.q || `${entry.message} ${entry.data === undefined ? '' : JSON.stringify(entry.data)}`.toLowerCase().includes(query.q));
          if (matches) {
            const size = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;
            if (bytes + size > LOG_QUERY_MAX_RESPONSE_BYTES) {
              truncated = true;
              exhausted = false;
              break outer;
            }
            bytes += size;
            collected.push(entry);
          }
          cursor = { ino: gen.ino, offset: line.start };
        }
        if (budget.left <= 0 && cursor.offset > 0) {
          // Scan cap hit mid-file: more may be older; the cursor resumes there.
          truncated = true;
          exhausted = false;
          break outer;
        }
      } finally {
        await fd.close();
      }
      if (budget.left <= 0 && g < gens.length - 1) {
        truncated = true;
        exhausted = false;
        cursor = { ino: gens[g + 1].ino, offset: gens[g + 1].size };
        break;
      }
    }

    collected.reverse();
    const newest = [...collected].reverse().find((e) => e.ts !== null)?.ts ?? null;
    const sinceIso = query.since !== undefined ? new Date(query.since).toISOString() : null;
    return {
      source: query.source,
      entries: collected,
      nextBefore: !exhausted && cursor ? encodeCursor(cursor.ino, cursor.offset) : null,
      nextSince: newest ? new Date(Date.parse(newest) + 1).toISOString() : sinceIso,
      truncated,
      redacted: true,
    };
  }
}

/**
 * Mount `GET /api/v1/logs`. Admin key only: in a GetPod pod only ForwardAuth (the
 * pod owner) injects the admin key.
 */
export function createLogsRouter(apiKeys: ApiKey[], reader: GatewayLogReader, agentIds: () => string[]): Router {
  const router = Router();
  router.use('/v1/logs', createApiAuthMiddleware(apiKeys));
  router.get('/v1/logs', async (req: Request, res: Response) => {
    if (!isAdmin((req as Request & { apiKey: ApiKey }).apiKey)) {
      res.status(403).json(ADMIN_KEY_REQUIRED);
      return;
    }
    try {
      const query = parseLogQuery(req.query as Record<string, unknown>, agentIds());
      res.set('Cache-Control', 'no-store');
      res.json(await reader.read(query));
    } catch (err) {
      if (err instanceof LogQueryError) {
        res.status(err.status).json({ error: err.code, message: err.message });
        return;
      }
      res.status(500).json({ error: 'logs_failed' });
    }
  });
  return router;
}
