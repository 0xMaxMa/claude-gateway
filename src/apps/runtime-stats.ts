import type { AppEntry } from './registry';
import { DockerRun, defaultDockerRun } from './docker-run';

/**
 * Per-container runtime stats, health and uptime for installed apps, for the
 * GetPod `/control` apps table (issue #683).
 *
 * One refresh costs at most four docker calls for ALL apps, no matter how many
 * are installed:
 *   1. `docker ps -aq --filter label=com.docker.compose.project` (container ids)
 *   2. `docker inspect <ids…>`       (labels, state, health, StartedAt, restarts)
 *   3. `docker stats --no-stream <running ids…>`  (CPU, memory, network)
 *   4. `docker image inspect <image ids…>`  (image count/size of installed apps; every 60 s only)
 * Each call has a timeout and a byte cap. A refresh is shared by concurrent
 * callers (single-flight) and cached for {@link STATS_TTL_MS}, so the web's
 * 15 s poll never fans out into a docker storm, and `GET /v1/apps` is never
 * touched.
 *
 * Only `docker ps` and `docker inspect` are required: when `docker stats` or
 * `docker image inspect` fails, the sample keeps what the other calls returned
 * and names the failed call in `degraded`.
 *
 * Unknown is `null`, never 0: a stopped, building or restoring app reports null
 * stats (and no `docker stats` call is made for it), and a container without a
 * healthcheck reports `health: "none"`, never "healthy".
 */

export type ContainerHealth = 'healthy' | 'unhealthy' | 'starting' | 'none';

export interface ContainerStats {
  service: string | null;
  container: string;
  image: string | null;
  state: string;
  health: ContainerHealth;
  startedAt: string | null;
  uptimeSec: number | null;
  restartCount: number | null;
  cpuPercent: number | null;
  memoryBytes: number | null;
  memoryLimitBytes: number | null;
  netRxBytes: number | null;
  netTxBytes: number | null;
}

export interface AppStatsEntry {
  name: string;
  status: AppEntry['status'];
  restoring?: true;
  containers: ContainerStats[];
  /** Live stats are missing for at least one measurable container in this app. */
  degraded?: Array<'stats'>;
}

export interface AppsStatsResponse {
  sampledAt: string;
  stale: boolean;
  engine: 'ok' | 'unreachable';
  apps: AppStatsEntry[];
  images?: { count: number; sizeBytes: number };
  /**
   * Docker calls that failed in this sample while the others succeeded. `stats`: the
   * live CPU/memory/network fields are null for some or all running containers (the call
   * timed out, or exited non-zero without a row for them); `images`: the image
   * summary is the last good one, or absent. Absent when nothing degraded.
   */
  degraded?: Array<'stats' | 'images'>;
}

export interface AppStatsSource {
  list(): Promise<AppEntry[]>;
  isRestoring(name: string): boolean;
}

export const STATS_TTL_MS = 5_000;
/** A failed refresh keeps serving the last good sample (marked stale) for this long. */
export const STATS_STALE_MAX_MS = 60_000;
export const IMAGES_TTL_MS = 60_000;
const DOCKER_TIMEOUT_MS = 5_000;
const PROJECT_LABEL = 'com.docker.compose.project';
const SERVICE_LABEL = 'com.docker.compose.service';
const NEVER_STARTED = '0001-01-01T00:00:00Z';

const UNIT_FACTORS: Record<string, number> = {
  b: 1,
  kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, pb: 1e15,
  kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4, pib: 1024 ** 5,
};

/** Parse a docker size such as `70.1MiB`, `1.05MB`, `524kB` or `0B` to bytes; null when unparseable. */
export function parseDockerSize(text: string | undefined): number | null {
  if (!text) return null;
  const m = /^\s*([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z]+)\s*$/.exec(text);
  if (!m) return null;
  const factor = UNIT_FACTORS[m[2].toLowerCase()];
  return factor === undefined ? null : Math.round(Number(m[1]) * factor);
}

/** Split a docker `a / b` pair (MemUsage, NetIO) into two parsed sizes. */
export function parseDockerPair(text: string | undefined): [number | null, number | null] {
  if (!text) return [null, null];
  const [a, b] = text.split('/');
  return [parseDockerSize(a), parseDockerSize(b)];
}

export function parseDockerPercent(text: string | undefined): number | null {
  if (!text) return null;
  const m = /^\s*([0-9]+(?:\.[0-9]+)?)\s*%\s*$/.exec(text);
  return m ? Number(m[1]) : null;
}

interface InspectedContainer {
  id: string;
  project: string;
  service: string | null;
  name: string;
  image: string | null;
  imageId: string | null;
  state: string;
  running: boolean;
  health: ContainerHealth;
  startedAt: string | null;
  restartCount: number | null;
}

/** Map one element of `docker inspect` output; null when it is not a compose container. */
export function mapInspect(raw: unknown): InspectedContainer | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, any>;
  const labels = (c.Config?.Labels ?? {}) as Record<string, string>;
  const project = labels[PROJECT_LABEL];
  if (typeof c.Id !== 'string' || typeof project !== 'string') return null;
  const state = c.State ?? {};
  const healthStatus = state.Health?.Status;
  const health: ContainerHealth = healthStatus === 'healthy' || healthStatus === 'unhealthy' || healthStatus === 'starting' ? healthStatus : 'none';
  const running = state.Running === true;
  const startedAt = running && typeof state.StartedAt === 'string' && state.StartedAt !== NEVER_STARTED ? state.StartedAt : null;
  return {
    id: c.Id,
    project,
    service: typeof labels[SERVICE_LABEL] === 'string' ? labels[SERVICE_LABEL] : null,
    name: typeof c.Name === 'string' ? c.Name.replace(/^\//, '') : c.Id.slice(0, 12),
    image: typeof c.Config?.Image === 'string' ? c.Config.Image : null,
    imageId: typeof c.Image === 'string' ? c.Image : null,
    state: typeof state.Status === 'string' ? state.Status : 'unknown',
    running,
    health,
    startedAt,
    restartCount: Number.isInteger(c.RestartCount) ? c.RestartCount : null,
  };
}

interface LiveStats { cpuPercent: number | null; memoryBytes: number | null; memoryLimitBytes: number | null; netRxBytes: number | null; netTxBytes: number | null }

/** Parse `docker stats --no-stream --no-trunc --format '{{json .}}'` output, keyed by container id. */
export function parseDockerStats(stdout: string): Map<string, LiveStats> {
  const out = new Map<string, LiveStats>();
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let row: Record<string, string>;
    try { row = JSON.parse(line); } catch { continue; }
    if (typeof row.ID !== 'string') continue;
    const [memoryBytes, memoryLimitBytes] = parseDockerPair(row.MemUsage);
    const [netRxBytes, netTxBytes] = parseDockerPair(row.NetIO);
    out.set(row.ID, { cpuPercent: parseDockerPercent(row.CPUPerc), memoryBytes, memoryLimitBytes, netRxBytes, netTxBytes });
  }
  return out;
}

/** `docker stats --no-trunc` prints the full id; tolerate a short id by prefix match. */
function statsFor(stats: Map<string, LiveStats>, id: string): LiveStats | undefined {
  const exact = stats.get(id);
  if (exact) return exact;
  for (const [key, value] of stats) if (key.length >= 12 && id.startsWith(key)) return value;
  return undefined;
}

const NULL_STATS: LiveStats = { cpuPercent: null, memoryBytes: null, memoryLimitBytes: null, netRxBytes: null, netTxBytes: null };

export class AppRuntimeStats {
  private cached?: { at: number; value: AppsStatsResponse };
  private lastGood?: { at: number; value: AppsStatsResponse };
  private inflight?: Promise<AppsStatsResponse>;
  private images?: { at: number; key: string; value: { count: number; sizeBytes: number } };

  constructor(
    private readonly source: AppStatsSource,
    private readonly run: DockerRun = defaultDockerRun,
    private readonly now: () => number = Date.now,
  ) {}

  /** All installed apps, from cache when fresh; concurrent callers share one refresh. */
  async all(): Promise<AppsStatsResponse> {
    const now = this.now();
    if (this.cached && now - this.cached.at < STATS_TTL_MS) return this.cached.value;
    if (!this.inflight) {
      this.inflight = this.refresh().finally(() => { this.inflight = undefined; });
    }
    return this.inflight;
  }

  /** One app's entry, or undefined when the app is not installed. */
  async one(name: string): Promise<{ sampledAt: string; stale: boolean; engine: 'ok' | 'unreachable' } & AppStatsEntry | undefined> {
    const all = await this.all();
    const entry = all.apps.find((a) => a.name === name);
    return entry ? { sampledAt: all.sampledAt, stale: all.stale, engine: all.engine, ...entry } : undefined;
  }

  private async refresh(): Promise<AppsStatsResponse> {
    const apps = await this.source.list();
    const at = this.now();
    let value: AppsStatsResponse;
    try {
      value = await this.sample(apps, at);
      this.lastGood = { at, value };
    } catch {
      value = this.lastGood && at - this.lastGood.at < STATS_STALE_MAX_MS
        ? { ...this.lastGood.value, stale: true }
        : this.unreachable(apps, at);
    }
    this.cached = { at, value };
    return value;
  }

  private entryBase(app: AppEntry): Omit<AppStatsEntry, 'containers'> {
    return this.source.isRestoring(app.name) ? { name: app.name, status: app.status, restoring: true } : { name: app.name, status: app.status };
  }

  private unreachable(apps: AppEntry[], at: number): AppsStatsResponse {
    return {
      sampledAt: new Date(at).toISOString(),
      stale: false,
      engine: 'unreachable',
      apps: apps.map((app) => ({ ...this.entryBase(app), containers: [] })),
    };
  }

  /** Throws when docker is missing, fails or times out; the caller maps that to stale/unreachable. */
  private async sample(apps: AppEntry[], at: number): Promise<AppsStatsResponse> {
    const ps = await this.run(['ps', '-aq', '--no-trunc', '--filter', `label=${PROJECT_LABEL}`], { timeoutMs: DOCKER_TIMEOUT_MS, maxBytes: 1024 * 1024 });
    if (ps.status !== 0) throw new Error('docker ps failed');
    const ids = ps.stdout.split('\n').map((s) => s.trim()).filter(Boolean);

    let containers: InspectedContainer[] = [];
    if (ids.length > 0) {
      const inspect = await this.run(['inspect', ...ids], { timeoutMs: DOCKER_TIMEOUT_MS });
      if (inspect.truncated) throw new Error('docker inspect output cut off');
      // A container removed between ps and inspect makes inspect exit 1 but still print the rest.
      let parsed: unknown;
      try { parsed = JSON.parse(inspect.stdout || '[]'); } catch { throw new Error('docker inspect output unreadable'); }
      if (!Array.isArray(parsed)) throw new Error('docker inspect output unreadable');
      // A non-zero exit that printed nothing is the engine failing (daemon gone between ps and
      // inspect), not a container removed mid-call: never report that as `engine: "ok"`.
      if (inspect.status !== 0 && parsed.length === 0) throw new Error('docker inspect failed');
      containers = parsed.map(mapInspect).filter((c): c is InspectedContainer => c !== null);
    }

    const byApp = new Map(apps.map((a) => [a.name, a]));
    const measurable = (c: InspectedContainer) => {
      const app = byApp.get(c.project);
      return !!app && c.running && app.status !== 'building' && !this.source.isRestoring(app.name);
    };
    const runningIds = containers.filter(measurable).map((c) => c.id);
    const degraded: Array<'stats' | 'images'> = [];
    let live = new Map<string, LiveStats>();
    if (runningIds.length > 0) {
      try {
        const stats = await this.run(['stats', '--no-stream', '--no-trunc', '--format', '{{json .}}', ...runningIds], { timeoutMs: DOCKER_TIMEOUT_MS });
        // A container that stopped mid-call fails only its own row; keep the others.
        live = parseDockerStats(stats.stdout);
        // A non-zero exit (or a cut-off output) that left a measured container without a row
        // means its live fields are null for a reason other than "not running": say so.
        if (runningIds.some((id) => !statsFor(live, id))) degraded.push('stats');
      } catch {
        // `docker stats` is the slowest call; when it times out, ps and inspect still
        // answered, so state, health and uptime stay real and only the live fields are null.
        degraded.push('stats');
      }
    }

    // Images of installed apps only: other compose stacks on the host are not apps.
    const { summary: images, failed: imagesFailed } = await this.imageSummary(containers.filter((c) => byApp.has(c.project)), at);
    if (imagesFailed) degraded.push('images');
    return {
      sampledAt: new Date(at).toISOString(),
      stale: false,
      engine: 'ok',
      apps: apps.map((app) => ({
        ...this.entryBase(app),
        ...(containers.some((c) => c.project === app.name && measurable(c) && !statsFor(live, c.id)) ? { degraded: ['stats' as const] } : {}),
        containers: containers
          .filter((c) => c.project === app.name)
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((c) => {
            const s = measurable(c) ? (statsFor(live, c.id) ?? NULL_STATS) : NULL_STATS;
            return {
              service: c.service,
              container: c.name,
              image: c.image,
              state: c.state,
              health: c.health,
              startedAt: c.startedAt,
              uptimeSec: c.startedAt ? Math.max(0, Math.floor((at - Date.parse(c.startedAt)) / 1000)) : null,
              restartCount: c.restartCount,
              ...s,
            };
          }),
      })),
      ...(images ? { images } : {}),
      ...(degraded.length > 0 ? { degraded } : {}),
    };
  }

  /**
   * Count and total size of the images the given (installed-app) containers use; cached for
   * {@link IMAGES_TTL_MS}. Never throws: a failed call returns the last good summary and `failed`.
   */
  private async imageSummary(containers: InspectedContainer[], at: number): Promise<{ summary?: { count: number; sizeBytes: number }; failed: boolean }> {
    const imageIds = [...new Set(containers.map((c) => c.imageId).filter((id): id is string => !!id))].sort();
    const key = imageIds.join(',');
    if (this.images && this.images.key === key && at - this.images.at < IMAGES_TTL_MS) return { summary: this.images.value, failed: false };
    if (imageIds.length === 0) return { summary: { count: 0, sizeBytes: 0 }, failed: false };
    try {
      const res = await this.run(['image', 'inspect', '--format', '{{.Id}} {{.Size}}', ...imageIds], { timeoutMs: DOCKER_TIMEOUT_MS, maxBytes: 1024 * 1024 });
      // A non-zero exit or a cut-off output is a partial answer: keep the last good summary.
      if (res.status !== 0 || res.truncated) return { summary: this.images?.value, failed: true };
      let count = 0;
      let sizeBytes = 0;
      for (const line of res.stdout.split('\n')) {
        const [id, size] = line.trim().split(' ');
        const n = Number(size);
        if (!id || !Number.isFinite(n)) continue;
        count++;
        sizeBytes += n;
      }
      const value = { count, sizeBytes };
      this.images = { at, key, value };
      return { summary: value, failed: false };
    } catch {
      return { summary: this.images?.value, failed: true };
    }
  }
}
