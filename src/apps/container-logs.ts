import { redactLine } from '../cli/redact';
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
 * Nothing is cached or persisted; every line passes {@link redactLine} before it
 * leaves this module.
 */

export const LOGS_DEFAULT_TAIL = 200;
export const LOGS_MAX_TAIL = 1000;
/** Response cap; older lines are dropped first and `truncated` is set. */
export const LOGS_MAX_RESPONSE_BYTES = 256 * 1024;
/** Per-line cap, applied before redaction so a huge line cannot blow the budget. */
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
  /** Pass back as `since` to read only newer lines (follow mode). */
  nextSince: string | null;
  redacted: true;
}

export interface ContainerLogsQuery {
  service?: string;
  tail: number;
  since?: string;
  stream?: LogStream;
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
    const ms = Date.parse(raw);
    if (!raw || Number.isNaN(ms)) throw new ContainerLogsError(400, 'invalid_since', 'since must be an RFC 3339 timestamp');
    out.since = new Date(ms).toISOString();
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

/** Split `docker logs --timestamps` output into lines tagged with `stream`. */
export function parseDockerLogLines(text: string, stream: LogStream): Array<ContainerLogLine & { order: number }> {
  const out: Array<ContainerLogLine & { order: number }> = [];
  const rows = text.split('\n');
  if (rows.length > 0 && rows[rows.length - 1] === '') rows.pop();
  rows.forEach((raw, order) => {
    const row = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const space = row.indexOf(' ');
    const head = space > 0 ? row.slice(0, space) : row;
    const ms = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(head) ? Date.parse(head) : NaN;
    if (Number.isNaN(ms)) {
      out.push({ ts: null, stream, text: capLine(row), order });
    } else {
      out.push({ ts: new Date(ms).toISOString(), stream, text: capLine(space > 0 ? row.slice(space + 1) : ''), order });
    }
  });
  return out;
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

    const args = ['logs', '--timestamps', '--tail', String(query.tail)];
    if (query.since) args.push('--since', query.since);
    args.push(target.id);
    let res: DockerRunResult;
    try {
      res = await this.run(args, { timeoutMs: DOCKER_TIMEOUT_MS, maxBytes: DOCKER_LOGS_MAX_BYTES });
    } catch {
      throw new ContainerLogsError(503, 'logs_unavailable', 'Reading the container log timed out or failed');
    }
    if (res.status !== 0 && !res.truncated) {
      // Raw stderr can echo daemon internals; it never reaches the client.
      throw new ContainerLogsError(503, 'logs_unavailable', 'Reading the container log failed');
    }

    let lines = [
      ...parseDockerLogLines(res.stdout, 'stdout'),
      ...parseDockerLogLines(res.stderr, 'stderr'),
    ];
    if (query.stream) lines = lines.filter((l) => l.stream === query.stream);
    // Interleave the two streams by time; within one stream keep docker's order.
    lines.sort((a, b) => {
      if (a.ts && b.ts && a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
      if (a.stream !== b.stream) return a.stream === 'stdout' ? -1 : 1;
      return a.order - b.order;
    });

    let truncated = res.truncated;
    if (lines.length > query.tail) {
      lines = lines.slice(lines.length - query.tail);
    }
    const kept: ContainerLogLine[] = [];
    let bytes = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line: ContainerLogLine = { ts: lines[i].ts, stream: lines[i].stream, text: redactLine(lines[i].text) };
      const size = Buffer.byteLength(line.text, 'utf8') + 64;
      if (bytes + size > LOGS_MAX_RESPONSE_BYTES) {
        truncated = true;
        break;
      }
      bytes += size;
      kept.push(line);
    }
    kept.reverse();

    const newest = [...kept].reverse().find((l) => l.ts !== null)?.ts ?? null;
    const nextSince = newest ? new Date(Date.parse(newest) + 1).toISOString() : (query.since ?? null);
    return { name: app, service: target.service, lines: kept, truncated, nextSince, redacted: true };
  }
}
