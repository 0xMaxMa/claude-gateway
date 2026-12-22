import { createHash } from 'crypto';
import { redactLines } from '../cli/redact';
import { DockerRun, DockerRunResult, defaultDockerRun } from './docker-run';

/**
 * Bounded, redacted tail of one installed app's container log, for the GetPod
 * `/control` log modal (issue #684).
 *
 * Two docker calls per request, both argv-only with a timeout and a byte cap:
 *   1. `docker ps -a --filter label=com.docker.compose.project=<app>` to find the
 *      app's containers and their compose service names;
 *   2. `docker logs --timestamps --tail N [--since T] <container id>`.
 * `docker logs` keeps stdout and stderr apart, so every line carries its real
 * `stream`. The stream is the only filter: picking "warnings" out of free-form
 * text would be a keyword heuristic, which this repository does not use
 * (AGENTS.md, issue #629).
 *
 * Nothing is cached or persisted; every line passes {@link redactLines}, whole,
 * before it is cut to {@link LOGS_MAX_LINE_BYTES} and leaves this module.
 *
 * Over the read cap, the newest lines are kept (`docker logs` prints oldest first,
 * so the runner keeps the tail of its output).
 *
 * Follow: `nextSince` is an opaque cursor naming the newest returned line's exact
 * docker timestamp (nanoseconds) and fingerprints of the lines already returned
 * at that instant. Passed back as `since`, docker is asked for lines at or after
 * that instant (inclusive) and the fingerprinted ones are dropped, so lines
 * docker stamped in the same instant across two polls are neither lost nor
 * repeated. Large same-instant groups use per-stream offsets and boundary
 * fingerprints. If the boundary cannot be read, follow fails explicitly.
 * `since` also accepts an RFC 3339 time
 * (inclusive). When more than
 * `tail` lines arrived since the cursor, the oldest are dropped and `truncated`
 * is set, as `GET /v1/logs` does for a follow gap.
 */

export const LOGS_DEFAULT_TAIL = 200;
export const LOGS_MAX_TAIL = 1000;
/** Response cap; older lines are dropped first and `truncated` is set. */
export const LOGS_MAX_RESPONSE_BYTES = 256 * 1024;
/**
 * Per-line cap, applied after redaction: cutting first could leave the head of a secret
 * too short for the rules to recognise, and show it.
 */
export const LOGS_MAX_LINE_BYTES = 4 * 1024;
const DOCKER_TIMEOUT_MS = 5_000;
/** Raw read cap: enough for {@link LOGS_MAX_TAIL} full-size lines. */
const DOCKER_LOGS_MAX_BYTES = LOGS_MAX_TAIL * LOGS_MAX_LINE_BYTES + 64 * 1024;
const PROJECT_LABEL = 'com.docker.compose.project';
const SERVICE_LABEL = 'com.docker.compose.service';

export type LogStream = 'stdout' | 'stderr';

export interface ContainerLogLine {
  /** Docker's receive time, ISO-8601 with millisecond precision; null when docker printed none. */
  ts: string | null;
  stream: LogStream;
  text: string;
}

export interface ContainerLogsResponse {
  name: string;
  service: string;
  lines: ContainerLogLine[];
  truncated: boolean;
  /** Opaque follow cursor: pass back as `since` to read only lines after these (follow mode). */
  nextSince: string | null;
  redacted: true;
}

export interface ContainerLogsQuery {
  service?: string;
  tail: number;
  /** An RFC 3339 time (normalised to ISO-8601) or a `nextSince` cursor. */
  since?: string;
  stream?: LogStream;
}

/** Bound cursor size while allowing a full maximum-tail poll at one instant. */
const MAX_CURSOR_SEEN = LOGS_MAX_TAIL + 1;
/** Limit the amount of history a follow read may need to replay. */
const MAX_CURSOR_OFFSET = LOGS_MAX_TAIL * 10;
const NS_PER_MS = 1_000_000n;
const NS_PER_S = 1_000_000_000n;

interface FollowCursor {
  ns: bigint;
  seen?: string[]; // Legacy cursor, retained for existing clients.
  offsets?: [number, number];
  anchors?: [string | null, string | null];
  stream?: LogStream;
}

function encodeFollowCursor(c: FollowCursor): string {
  return Buffer.from(JSON.stringify(c.offsets
    ? { t: c.ns.toString(), o: c.offsets, a: c.anchors, s: c.stream ?? null }
    : { t: c.ns.toString(), h: c.seen ?? [] })).toString('base64url');
}

function decodeFollowCursor(raw: string): FollowCursor | null {
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { t?: unknown; h?: unknown; o?: unknown; a?: unknown; s?: unknown };
    if (typeof v.t !== 'string' || !/^\d{1,25}$/.test(v.t)) return null;
    if (Array.isArray(v.o) && Array.isArray(v.a) && v.o.length === 2 && v.a.length === 2
      && v.o.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= MAX_CURSOR_OFFSET)
      && v.a.every((h) => h === null || (typeof h === 'string' && h.length === 16))
      && (v.s === undefined || v.s === null || v.s === 'stdout' || v.s === 'stderr')) {
      if (v.o.some((n, i) => (n === 0) !== ((v.a as Array<string | null>)[i] === null))) return null;
      return { ns: BigInt(v.t), offsets: v.o as [number, number], anchors: v.a as [string | null, string | null], stream: v.s === null ? undefined : v.s as LogStream | undefined };
    }
    if (!Array.isArray(v.h) || v.h.length > MAX_CURSOR_SEEN || !v.h.every((h) => typeof h === 'string' && h.length <= 32)) return null;
    return { ns: BigInt(v.t), seen: v.h as string[] };
  } catch {
    return null;
  }
}

/** The `since` value as a follow cursor: an RFC 3339 time is a cursor with nothing seen yet. */
function sinceCursor(since: string): FollowCursor {
  const cursor = decodeFollowCursor(since);
  if (cursor) return cursor;
  return { ns: BigInt(Date.parse(since)) * NS_PER_MS, seen: [] };
}

/** Docker's `--since` accepts a Unix time with nanoseconds: `<seconds>.<9 digits>`. */
function dockerSince(ns: bigint): string {
  return `${ns / NS_PER_S}.${(ns % NS_PER_S).toString().padStart(9, '0')}`;
}

/** Identity of one line within an instant, for follow dedupe. */
function fingerprint(line: { stream: LogStream; text: string }): string {
  return createHash('sha256').update(`${line.stream}\0${line.text}`).digest('base64url').slice(0, 16);
}

/** Request errors the router maps to HTTP statuses. */
export class ContainerLogsError extends Error {
  constructor(
    readonly status: 400 | 404 | 503,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** Parse and bound the query string; throws {@link ContainerLogsError} (400) on a bad value. */
export function parseContainerLogsQuery(q: Record<string, unknown>): ContainerLogsQuery {
  if (q.level !== undefined) {
    throw new ContainerLogsError(400, 'unsupported_filter', 'level is not supported for container logs: container output has no level field. Filter by stream=stdout|stderr instead.');
  }
  const out: ContainerLogsQuery = { tail: LOGS_DEFAULT_TAIL };
  if (q.tail !== undefined) {
    const raw = String(q.tail);
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1) {
      throw new ContainerLogsError(400, 'invalid_tail', `tail must be a positive integer (max ${LOGS_MAX_TAIL})`);
    }
    out.tail = Math.min(n, LOGS_MAX_TAIL);
  }
  if (q.since !== undefined) {
    const raw = String(q.since);
    if (raw && decodeFollowCursor(raw)) {
      out.since = raw;
    } else {
      const ms = Date.parse(raw);
      if (!raw || Number.isNaN(ms) || ms < 0) throw new ContainerLogsError(400, 'invalid_since', 'since must be an RFC 3339 timestamp or a nextSince value');
      out.since = new Date(ms).toISOString();
    }
  }
  if (q.stream !== undefined) {
    if (q.stream !== 'stdout' && q.stream !== 'stderr') throw new ContainerLogsError(400, 'invalid_stream', 'stream must be stdout or stderr');
    out.stream = q.stream;
  }
  if (q.service !== undefined) {
    if (typeof q.service !== 'string' || !q.service) throw new ContainerLogsError(400, 'invalid_service', 'service must be a non-empty string');
    out.service = q.service;
  }
  return out;
}

/** Cut a line to {@link LOGS_MAX_LINE_BYTES} UTF-8 bytes without splitting a character. */
function capLine(text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= LOGS_MAX_LINE_BYTES) return text;
  const cut = Buffer.from(text, 'utf8').subarray(0, LOGS_MAX_LINE_BYTES).toString('utf8');
  // A split multi-byte sequence decodes to U+FFFD at the end; drop it.
  return `${cut.replace(/�+$/, '')}…`;
}

/** Docker's RFC 3339 timestamp (up to nanoseconds) as epoch nanoseconds. */
function timestampNs(head: string): bigint {
  const dot = head.indexOf('.');
  if (dot < 0) return BigInt(Date.parse(head)) * NS_PER_MS;
  let end = dot + 1;
  while (end < head.length && head[end] >= '0' && head[end] <= '9') end++;
  const fraction = head.slice(dot + 1, end).padEnd(9, '0').slice(0, 9);
  return BigInt(Date.parse(head.slice(0, dot) + head.slice(end))) * NS_PER_MS + BigInt(fraction);
}

type ParsedLine = ContainerLogLine & { order: number; ns: bigint | null };

/** Split `docker logs --timestamps` output into redacted, capped lines tagged with `stream`. */
export function parseDockerLogLines(text: string, stream: LogStream): ParsedLine[] {
  const out: ParsedLine[] = [];
  const rows = text.split('\n');
  if (rows.length > 0 && rows[rows.length - 1] === '') rows.pop();
  rows.forEach((raw, order) => {
    const row = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const space = row.indexOf(' ');
    const head = space > 0 ? row.slice(0, space) : row;
    const ms = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(head) ? Date.parse(head) : NaN;
    if (Number.isNaN(ms)) {
      out.push({ ts: null, stream, text: row, order, ns: null });
    } else {
      out.push({ ts: new Date(ms).toISOString(), stream, text: space > 0 ? row.slice(space + 1) : '', order, ns: timestampNs(head) });
    }
  });
  // Parse timestamps first so multi-line credential values cannot consume them.
  // Redact the whole stream batch before applying the per-line display cap.
  const safe = redactLines(out.map((line) => line.text));
  return out.map((line, i) => ({ ...line, text: capLine(safe[i] ?? '«redacted»') }));
}

interface AppContainer { id: string; service: string }

export class ContainerLogs {
  constructor(private readonly run: DockerRun = defaultDockerRun) {}

  private async containers(app: string): Promise<AppContainer[]> {
    let res: DockerRunResult;
    try {
      res = await this.run(
        ['ps', '-a', '--no-trunc', '--filter', `label=${PROJECT_LABEL}=${app}`, '--format', `{{.ID}}\t{{.Label "${SERVICE_LABEL}"}}`],
        { timeoutMs: DOCKER_TIMEOUT_MS, maxBytes: 256 * 1024 },
      );
    } catch {
      throw new ContainerLogsError(503, 'logs_unavailable', 'The container engine did not answer');
    }
    if (res.status !== 0) throw new ContainerLogsError(503, 'logs_unavailable', 'The container engine did not answer');
    const out: AppContainer[] = [];
    for (const line of res.stdout.split('\n')) {
      const [id, service] = line.trim().split('\t');
      if (id && service) out.push({ id, service });
    }
    return out.sort((a, b) => a.service.localeCompare(b.service));
  }

  /**
   * Tail one service of `app`. `app` must already be validated against the apps
   * registry by the caller; it is only ever used as a label filter value.
   */
  async tail(app: string, query: ContainerLogsQuery): Promise<ContainerLogsResponse> {
    const containers = await this.containers(app);
    if (containers.length === 0) {
      // Not created yet, or removed: nothing to read is not an error.
      return { name: app, service: query.service ?? '', lines: [], truncated: false, nextSince: query.since ?? null, redacted: true };
    }
    let target: AppContainer | undefined;
    if (query.service !== undefined) {
      target = containers.find((c) => c.service === query.service);
      if (!target) {
        throw new ContainerLogsError(404, 'service_not_found', `App "${app}" has no service "${query.service}"`, { services: [...new Set(containers.map((c) => c.service))] });
      }
    } else {
      const services = [...new Set(containers.map((c) => c.service))];
      if (services.length > 1) {
        throw new ContainerLogsError(400, 'service_required', `App "${app}" has ${services.length} services; pass service=<name>`, { services });
      }
      target = containers[0];
    }

    const since = query.since ? sinceCursor(query.since) : undefined;
    if (since?.offsets && since.stream !== query.stream) {
      throw new ContainerLogsError(400, 'invalid_since', 'The log cursor belongs to a different stream filter');
    }
    // Following: ask for one line more than fits, plus the cursor's already-seen lines that come
    // back again, so more new lines than `tail` shows up as an overflow instead of a silent cut.
    const alreadySeen = since ? (since.offsets ? since.offsets[0] + since.offsets[1] : since.seen!.length) : 0;
    if (alreadySeen > MAX_CURSOR_OFFSET - query.tail - 1) {
      throw new ContainerLogsError(503, 'logs_cursor_unavailable', 'The log cursor exceeds the bounded follow window');
    }
    const dockerTail = since ? query.tail + alreadySeen + 1 : query.tail;
    const args = ['logs', '--timestamps', '--tail', String(dockerTail)];
    // Inclusive: lines stamped exactly at the cursor come back and are deduped below.
    if (since) args.push('--since', dockerSince(since.ns));
    args.push(target.id);
    let res: DockerRunResult;
    try {
      res = await this.run(args, { timeoutMs: DOCKER_TIMEOUT_MS, maxBytes: DOCKER_LOGS_MAX_BYTES, keep: 'tail' });
    } catch {
      throw new ContainerLogsError(503, 'logs_unavailable', 'Reading the container log timed out or failed');
    }
    if (res.status !== 0) {
      // `keep: 'tail'` runs docker to the end, so a non-zero exit is docker's own failure even when
      // the output was over the cap. Its error text goes to the same stderr as the container's, so
      // no line of this read can be trusted as container output, and raw stderr can echo daemon
      // internals: fail the whole read, never pass it on as log lines.
      throw new ContainerLogsError(503, 'logs_unavailable', 'Reading the container log failed');
    }

    let lines = [
      ...parseDockerLogLines(res.stdout, 'stdout'),
      ...parseDockerLogLines(res.stderr, 'stderr'),
    ];
    const rawCount = lines.length;
    // Interleave the two streams by time; within one stream keep docker's order.
    lines.sort((a, b) => {
      if (a.ns !== null && b.ns !== null && a.ns !== b.ns) return a.ns < b.ns ? -1 : 1;
      if (a.stream !== b.stream) return a.stream === 'stdout' ? -1 : 1;
      return a.order - b.order;
    });

    // Keep the unfiltered read to build the next offset cursor. The boundary
    // fingerprint also detects rotation or a shortened Docker read.
    const rawLines = lines;

    if (since) {
      const seen = [...(since.seen ?? [])];
      const offsets: [number, number] = [0, 0];
      const boundaries: [string | null, string | null] = [null, null];
      lines = lines.filter((l) => {
        if (l.ns === null || l.ns > since.ns) return true;
        if (l.ns < since.ns) return false;
        if (since.offsets) {
          if (query.stream && l.stream !== query.stream) return false;
          const streamIndex = l.stream === 'stdout' ? 0 : 1;
          offsets[streamIndex]++;
          if (offsets[streamIndex] === since.offsets[streamIndex]) boundaries[streamIndex] = fingerprint(l);
          return offsets[streamIndex] > since.offsets[streamIndex];
        }
        const i = seen.indexOf(fingerprint(l));
        if (i < 0) return true;
        seen.splice(i, 1);
        return false;
      });
      if (since.offsets && (res.truncated || offsets.some((n, i) => n < since.offsets![i]
        || boundaries[i] !== since.anchors![i]))) {
        throw new ContainerLogsError(503, 'logs_cursor_unavailable', 'The log cursor boundary is no longer available');
      }
    }

    let truncated = res.truncated;
    // Docker filled the whole `--tail` it was asked for: older lines after the cursor may be cut
    // (`--tail` counts both streams, so this is judged before the stream filter).
    if (since && rawCount >= dockerTail) truncated = true;
    if (query.stream) lines = lines.filter((l) => l.stream === query.stream);
    // More new lines than fit: the oldest are dropped below.
    if (since && lines.length > query.tail) truncated = true;
    if (lines.length > query.tail) {
      lines = lines.slice(lines.length - query.tail);
    }
    const kept: ContainerLogLine[] = [];
    let newest: bigint | null = null;
    let newestSeen: string[] = [];
    let bytes = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line: ContainerLogLine = { ts: lines[i].ts, stream: lines[i].stream, text: lines[i].text };
      const size = Buffer.byteLength(line.text, 'utf8') + 64;
      if (bytes + size > LOGS_MAX_RESPONSE_BYTES) {
        truncated = true;
        break;
      }
      bytes += size;
      kept.push(line);
      const ns = lines[i].ns;
      if (ns !== null && (newest === null || ns === newest)) {
        newest = ns;
        newestSeen.push(fingerprint(lines[i]));
      }
    }
    kept.reverse();

    let nextSince: string | null = query.since ?? null;
    if (newest !== null) {
      // Lines of the same instant returned by earlier polls stay seen.
      if (since && since.ns === newest && since.seen) newestSeen = [...since.seen, ...newestSeen];
      if (newestSeen.length <= MAX_CURSOR_SEEN && !since?.offsets) {
        nextSince = encodeFollowCursor({ ns: newest, seen: newestSeen });
      } else {
        const sameInstant = rawLines.filter((l) => l.ns === newest && (!query.stream || l.stream === query.stream));
        const offsets: [number, number] = [0, 0];
        const anchors: [string | null, string | null] = [null, null];
        for (const line of sameInstant) {
          const index = line.stream === 'stdout' ? 0 : 1;
          offsets[index]++;
          anchors[index] = fingerprint(line);
        }
        if (offsets[0] + offsets[1] > MAX_CURSOR_OFFSET - query.tail - 1
          || res.truncated || (since && rawCount >= dockerTail)) {
          throw new ContainerLogsError(503, 'logs_cursor_unavailable', 'The same-timestamp log group exceeds the bounded follow window');
        }
        nextSince = encodeFollowCursor({ ns: newest, offsets, anchors, stream: query.stream });
      }
    }
    return { name: app, service: target.service, lines: kept, truncated, nextSince, redacted: true };
  }
}
