import { Router, Request, Response } from 'express';
import { createHash } from 'crypto';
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
 * inode and a hash of its first bytes. A rename keeps both, so the cursor stays
 * valid when the file rotates between two requests; it only expires when that
 * generation is deleted.
 * Follow: `nextSince` is the same kind of cursor naming the end of the last
 * processed complete line. A capped follow resumes from that line on the next
 * request, without skipping pending entries. `since` also
 * accepts an RFC 3339 time (inclusive).
 *
 * Rotation during a request: every generation is opened first and the names are
 * stat'ed again; if any name now points at another inode the snapshot is retaken.
 * Reads then go through the open handles, which a rename does not affect, and a
 * short read (a file truncated in place) retakes the snapshot too.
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
  before?: FilePos;
  /** Follow from a time (inclusive). */
  since?: number;
  /** Follow from a `nextSince` cursor: only lines starting at or after this offset of this inode, and newer files. */
  after?: FilePos;
  /** The `since` value as given, echoed when there is nothing to read. */
  sinceRaw?: string;
  level?: LogLevel;
  q?: string;
}

export class LogQueryError extends Error {
  constructor(readonly status: 400 | 404 | 503, readonly code: string, message: string) {
    super(message);
  }
}

/** The files changed under the read (rotation, truncation); the read is retried on a fresh snapshot. */
class LogChangedError extends Error {}

/** Snapshot attempts before answering 503. */
const READ_ATTEMPTS = 3;

/** Bytes at the start of a log file that, hashed, tell two files with the same inode number apart. */
const HEAD_BYTES = 256;

/**
 * A position in one log file. The file is named by inode plus a hash of its first
 * `headLen` bytes: a deleted file's inode number can be handed to the next file created
 * (ext4 does this), so the inode alone would let a cursor match a different, newer file.
 * The logger only appends, so the bytes a file starts with never change, and they differ
 * between files (the first record's timestamp). Birth time is not used: without statx Node
 * reports the change time there, which moves on every write and would expire every cursor.
 */
interface FilePos { ino: number; head?: string; headLen?: number; offset: number; skip?: boolean }

function headHash(head: Buffer): string {
  return createHash('sha256').update(head).digest('base64url').slice(0, 16);
}

/** A cursor position at `offset` of generation `g`. */
function posIn(g: Generation, offset: number, skip = false): FilePos {
  return { ino: g.ino, head: g.headId, headLen: g.head.length, offset, ...(skip ? { skip } : {}) };
}

function encodeCursor(pos: FilePos): string {
  return Buffer.from(JSON.stringify({ i: pos.ino, h: pos.head, n: pos.headLen, o: pos.offset, ...(pos.skip ? { s: true } : {}) })).toString('base64url');
}

/** True when `pos` names generation `g`: same inode, same first bytes, offset inside it. */
function names(pos: FilePos, g: Generation): boolean {
  if (pos.ino !== g.ino || pos.offset > g.size) return false;
  if (pos.head === undefined || pos.headLen === undefined) return true;
  if (pos.headLen === g.head.length) return pos.head === g.headId;
  return pos.headLen < g.head.length && headHash(g.head.subarray(0, pos.headLen)) === pos.head;
}

function decodeCursor(raw: string): FilePos | null {
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { i?: unknown; h?: unknown; n?: unknown; o?: unknown; s?: unknown };
    if (!Number.isSafeInteger(v.i) || !Number.isSafeInteger(v.o) || (v.o as number) < 0) return null;
    if (v.s !== undefined && v.s !== true) return null;
    const pos: FilePos = { ino: v.i as number, offset: v.o as number, ...(v.s ? { skip: true } : {}) };
    if (v.h === undefined && v.n === undefined) return pos;
    if (typeof v.h !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(v.h)) return null;
    if (!Number.isSafeInteger(v.n) || (v.n as number) < 0 || (v.n as number) > HEAD_BYTES) return null;
    return { ...pos, head: v.h, headLen: v.n as number };
  } catch {
    return null;
  }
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
    const raw = String(q.since);
    const cursor = raw ? decodeCursor(raw) : null;
    if (cursor) {
      out.after = cursor;
    } else {
      const ms = Date.parse(raw);
      if (Number.isNaN(ms)) throw new LogQueryError(400, 'invalid_since', 'since must be an RFC 3339 timestamp or a nextSince value');
      out.since = ms;
    }
    out.sinceRaw = raw;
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

/** One open log file; `head` is its first {@link HEAD_BYTES} bytes and `headId` their hash. */
interface Generation { file: string; ino: number; head: Buffer; headId: string; size: number; fd: FileHandle }

/** One line read backwards, with the byte offset where it starts. */
interface BackLine { text: string; start: number; tooLong: boolean; partial?: boolean }

/** Complete newline-terminated lines in file order, stopping at the shared byte budget. */
async function* readForwards(fd: FileHandle, start: number, end: number, budget: { left: number }, skip = false): AsyncGenerator<{ text: string; end: number; tooLong: boolean; partial?: boolean }> {
  let pos = start;
  let carry = Buffer.alloc(0);
  let tooLong = skip;
  while (pos < end && budget.left > 0) {
    const len = Math.min(CHUNK, end - pos, budget.left);
    const buf = Buffer.alloc(len);
    if ((await fd.read(buf, 0, len, pos)).bytesRead !== len) throw new LogChangedError();
    budget.left -= len;
    let from = 0;
    for (let i = 0; i < len; i++) {
      if (buf[i] !== 10) continue;
      const piece = buf.subarray(from, i);
      const long = tooLong || carry.length + piece.length > MAX_LINE_BYTES;
      const text = long ? '' : Buffer.concat([carry, piece]).toString('utf8');
      yield { text, end: pos + i + 1, tooLong: long };
      carry = Buffer.alloc(0);
      tooLong = false;
      from = i + 1;
    }
    const rest = buf.subarray(from);
    if (carry.length + rest.length > MAX_LINE_BYTES) {
      carry = Buffer.alloc(0);
      tooLong = true;
    } else if (!tooLong) carry = Buffer.concat([carry, rest]);
    pos += len;
  }
  // Resume inside an oversized line on the next poll, without rereading its bytes.
  // Keep the placeholder pending until a newline arrives.
  if (tooLong && (budget.left === 0 || pos === end) && end > start) {
    yield { text: '', end: pos, tooLong: true, partial: true };
  }
}

/**
 * Yield the complete lines of `fd` that end at or before `end`, newest first, until
 * `budget.left` bytes have been read. Stops early (leaving `budget.left` at 0) when
 * the budget runs out; the last yielded `start` is then where the next read resumes.
 */
async function* readBackwards(fd: FileHandle, end: number, budget: { left: number }, skip = false): AsyncGenerator<BackLine> {
  let pos = end;
  let carry: Buffer = Buffer.alloc(0);
  let carryTooLong = skip;
  while (pos > 0 && budget.left > 0) {
    const len = Math.min(CHUNK, pos, budget.left);
    pos -= len;
    budget.left -= len;
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fd.read(buf, 0, len, pos);
    // Fewer bytes than the snapshot's size promised: the file was truncated in place.
    if (bytesRead !== len) throw new LogChangedError();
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
  } else if (pos > 0 && budget.left === 0 && carryTooLong) {
    // Save progress through an oversized line without returning a fragment. The
    // next page emits its placeholder only after reaching the start of the line.
    yield { text: '', start: pos, tooLong: true, partial: true };
  }
}

/**
 * End of the last complete (newline-terminated) line at or before `size`, so a line the
 * logger is still writing is neither shown half-written nor skipped by a follow cursor.
 * A tail longer than {@link MAX_LINE_BYTES} without a newline counts as one long line.
 */
async function completeEnd(fd: FileHandle, size: number): Promise<number> {
  const len = Math.min(size, MAX_LINE_BYTES + 1);
  if (len === 0) return 0;
  const buf = Buffer.alloc(len);
  const { bytesRead } = await fd.read(buf, 0, len, size - len);
  if (bytesRead !== len) throw new LogChangedError();
  const nl = buf.lastIndexOf(10);
  if (nl >= 0) return size - len + nl + 1;
  return len < size || len > MAX_LINE_BYTES ? size : 0;
}

export class GatewayLogReader {
  constructor(
    private readonly logDir: string,
    private readonly maxFiles: () => number = () => loggingConfig().maxFiles,
  ) {}

  private names(stream: string): string[] {
    const names = [`${stream}.log`];
    for (let n = 1; n <= Math.max(0, this.maxFiles()); n++) names.push(`${stream}.log.${n}`);
    return names.map((name) => path.join(this.logDir, name));
  }

  /**
   * Open every generation, newest first, then stat the names again: if rotation moved any
   * name to another inode in between, the set is inconsistent and {@link LogChangedError}
   * is thrown. The returned handles are immune to later renames.
   */
  private async openGenerations(stream: string): Promise<Generation[]> {
    const out: Generation[] = [];
    try {
      for (const file of this.names(stream)) {
        let fd: FileHandle;
        try {
          fd = await fs.open(file, 'r');
        } catch (err) {
          // Only a missing generation is skipped; EACCES, EMFILE, EIO… are real failures (5xx).
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw err;
        }
        const st = await fd.stat().catch(() => null);
        if (!st || !st.isFile()) {
          await fd.close();
          continue;
        }
        const head = Buffer.alloc(Math.min(st.size, HEAD_BYTES));
        out.push({ file, ino: st.ino, head, headId: '', size: st.size, fd });
        // Shorter than the size promised: the file was truncated in place.
        if (head.length > 0 && (await fd.read(head, 0, head.length, 0)).bytesRead !== head.length) throw new LogChangedError();
        out[out.length - 1].headId = headHash(head);
      }
      for (const gen of out) {
        const now = await fs.stat(gen.file).catch(() => null);
        if (!now || now.ino !== gen.ino) throw new LogChangedError();
      }
      if (new Set(out.map((g) => g.ino)).size !== out.length) throw new LogChangedError();
      return out;
    } catch (err) {
      await Promise.all(out.map((g) => g.fd.close().catch(() => undefined)));
      throw err;
    }
  }

  async read(query: LogQuery): Promise<LogQueryResponse> {
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
      let gens: Generation[];
      try {
        gens = await this.openGenerations(query.stream);
      } catch (err) {
        if (err instanceof LogChangedError) continue;
        throw err;
      }
      try {
        return await this.readSnapshot(query, gens);
      } catch (err) {
        if (!(err instanceof LogChangedError)) throw err;
      } finally {
        await Promise.all(gens.map((g) => g.fd.close().catch(() => undefined)));
      }
    }
    throw new LogQueryError(503, 'logs_busy', 'The log file changed during every read attempt; try again');
  }

  private async readSnapshot(query: LogQuery, gens: Generation[]): Promise<LogQueryResponse> {
    const headEnd = gens.length > 0 ? await completeEnd(gens[0].fd, gens[0].size) : 0;
    const nextSince = gens.length > 0 ? encodeCursor(posIn(gens[0], headEnd)) : (query.sinceRaw ?? null);
    if (query.after) return this.readFollow(query, gens);
    const following = query.since !== undefined;
    let startGen = 0;
    let startOffset = headEnd;
    if (query.before) {
      startGen = gens.findIndex((g) => names(query.before!, g));
      if (startGen < 0) {
        // The generation the cursor named has been deleted by rotation: nothing older is left to read.
        return { source: query.source, entries: [], nextBefore: null, nextSince, truncated: false, redacted: true };
      }
      startOffset = Math.min(query.before.offset, startGen === 0 ? headEnd : gens[startGen].size);
    }

    const collected: LogEntryOut[] = [];
    const budget = { left: LOG_QUERY_MAX_SCAN_BYTES };
    let bytes = 0;
    let truncated = false;
    let cursor: FilePos | null = null;
    let exhausted = true;

    outer:
    for (let g = startGen; g < gens.length; g++) {
      const gen = gens[g];
      const end = g === startGen ? startOffset : gen.size;
      const skip = g === startGen && !!query.before?.skip;
      cursor = posIn(gen, end, skip);
      for await (const line of readBackwards(gen.fd, end, budget, skip)) {
        if (line.partial) {
          cursor = posIn(gen, line.start, true);
          truncated = true;
          exhausted = false;
          break outer;
        }
        const entry: LogEntryOut = line.tooLong
          ? { ts: null, level: null, message: `«line over ${MAX_LINE_BYTES} bytes omitted»` }
          : toEntry(line.text);
        const older = query.since !== undefined && entry.ts !== null && Date.parse(entry.ts) < query.since;
        if (collected.length >= query.tail) {
          // The page is full; this line only tells whether anything older is left.
          // In follow mode, a line newer than the cursor that did not fit is a gap.
          exhausted = older;
          if (following) truncated = !older;
          break outer;
        }
        if (older) {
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
        cursor = posIn(gen, line.start);
      }
      if (budget.left <= 0 && cursor.offset > 0) {
        // Scan cap hit mid-file: more may be older; the cursor resumes there.
        truncated = true;
        exhausted = false;
        break outer;
      }
      if (budget.left <= 0 && g < gens.length - 1) {
        truncated = true;
        exhausted = false;
        cursor = posIn(gens[g + 1], gens[g + 1].size);
        break;
      }
    }

    collected.reverse();
    return {
      source: query.source,
      entries: collected,
      nextBefore: !exhausted && cursor ? encodeCursor(cursor) : null,
      nextSince,
      truncated,
      redacted: true,
    };
  }

  private async readFollow(query: LogQuery, gens: Generation[]): Promise<LogQueryResponse> {
    if (gens.length === 0) return {source:query.source,entries:[],nextBefore:null,nextSince:query.sinceRaw??null,truncated:true,redacted:true};
    const named=gens.findIndex(g=>names(query.after!,g));
    const startGen=named<0 ? gens.length-1 : named;
    let truncated=named<0;
    let cursor=named<0 ? posIn(gens[startGen],0) : query.after!;
    const entries:LogEntryOut[]=[];
    const budget={left:LOG_QUERY_MAX_SCAN_BYTES};
    let bytes=0;
    for(let g=startGen;g>=0;g--) {
      const gen=gens[g];
      const end=await completeEnd(gen.fd,gen.size);
      let start=g===startGen && named>=0 ? query.after!.offset : 0;
      if(start>end) {start=0;truncated=true;}
      cursor=posIn(gen,start,g===startGen && named>=0 && !!query.after!.skip);
      for await(const line of readForwards(gen.fd,start,end,budget,g===startGen && named>=0 && !!query.after!.skip)) {
        if(line.partial) {
          cursor=posIn(gen,line.end,true);
          truncated=true;
          break;
        }
        const entry=line.tooLong ? {ts:null,level:null,message:`«line over ${MAX_LINE_BYTES} bytes omitted»`} as LogEntryOut : toEntry(line.text);
        const matches=(!query.level || (entry.level!==null && LEVEL_RANK[entry.level]>=LEVEL_RANK[query.level])) &&
          (!query.q || `${entry.message} ${entry.data===undefined?'':JSON.stringify(entry.data)}`.toLowerCase().includes(query.q));
        if(matches) {
          const size=Buffer.byteLength(JSON.stringify(entry),'utf8')+1;
          if(entries.length>=query.tail || bytes+size>LOG_QUERY_MAX_RESPONSE_BYTES) {
            truncated=true;
            return {source:query.source,entries,nextBefore:null,nextSince:encodeCursor(cursor),truncated,redacted:true};
          }
          entries.push(entry);
          bytes+=size;
        }
        cursor=posIn(gen,line.end);
      }
      if(budget.left<=0 && cursor.offset<end) {
        truncated=true;
        break;
      }
      if(budget.left<=0 && g>0) {truncated=true;break;}
    }
    return {source:query.source,entries,nextBefore:null,nextSince:encodeCursor(cursor),truncated,redacted:true};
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
