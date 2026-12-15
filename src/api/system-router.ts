import { Router, Request, Response } from 'express';
import { promises as fs } from 'fs';
import * as os from 'os';
import { ApiKey } from '../types';
import { ADMIN_KEY_REQUIRED, createApiAuthMiddleware, isAdmin } from './auth';
import { GATEWAY_VERSION } from './gateway-version';
import { SUPERVISOR_MARKER } from '../cli/command-names';

/**
 * `GET /api/v1/system` — the pod's OS, boot uptime and the gateway's own
 * runtime, for the GetPod `/control` page (issue #716).
 *
 * The gateway runs on the VM itself (systemd or pm2), so `/etc/os-release` and
 * `/proc/uptime` describe the real pod, not a container image. Any value that
 * cannot be read is `null`; nothing is guessed.
 *
 * Admin key only: in a GetPod pod the browser reaches this through Traefik
 * ForwardAuth, which checks pod ownership and injects the pod's admin key.
 */

export interface SystemInfo {
  os: { prettyName: string | null; id: string | null; versionId: string | null; kernel: string | null; arch: string };
  host: { bootedAt: string | null; uptimeSec: number | null };
  gateway: { version: string; startedAt: string; uptimeSec: number; serviceManager: 'systemd' | 'pm2' | 'unknown' };
}

export interface SystemInfoSources {
  readFile: (path: string) => Promise<string>;
  now: () => number;
  /** Process start, epoch ms. */
  processStartedAt: number;
  kernel: () => string;
  arch: string;
  env: NodeJS.ProcessEnv;
}

const PROCESS_STARTED_AT = Date.now() - Math.round(process.uptime() * 1000);

export const defaultSystemInfoSources: SystemInfoSources = {
  readFile: (p) => fs.readFile(p, 'utf8'),
  now: Date.now,
  processStartedAt: PROCESS_STARTED_AT,
  kernel: () => os.release(),
  arch: process.arch,
  env: process.env,
};

/** Parse os-release(5): `KEY=value`, value optionally single/double quoted. */
export function parseOsRelease(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value[value.length - 1] === value[0]) {
      value = value.slice(1, -1).replace(/\\(["'\\$`])/g, '$1');
    }
    out[line.slice(0, eq)] = value;
  }
  return out;
}

const OS_CACHE_MS = 60_000;

export class SystemInfoReader {
  private osCache?: { at: number; value: Pick<SystemInfo['os'], 'prettyName' | 'id' | 'versionId' | 'kernel'> };

  constructor(private readonly src: SystemInfoSources = defaultSystemInfoSources) {}

  private async readOs(now: number): Promise<Pick<SystemInfo['os'], 'prettyName' | 'id' | 'versionId' | 'kernel'>> {
    if (this.osCache && now - this.osCache.at < OS_CACHE_MS) return this.osCache.value;
    let fields: Record<string, string> = {};
    for (const file of ['/etc/os-release', '/usr/lib/os-release']) {
      try {
        fields = parseOsRelease(await this.src.readFile(file));
        break;
      } catch {
        // try the next location; both missing leaves every field null
      }
    }
    let kernel: string | null = null;
    try { kernel = this.src.kernel() || null; } catch { kernel = null; }
    const value = { prettyName: fields.PRETTY_NAME || null, id: fields.ID || null, versionId: fields.VERSION_ID || null, kernel };
    this.osCache = { at: now, value };
    return value;
  }

  private async readHostUptime(now: number): Promise<SystemInfo['host']> {
    try {
      const seconds = Number((await this.src.readFile('/proc/uptime')).trim().split(/\s+/)[0]);
      if (!Number.isFinite(seconds) || seconds < 0) return { bootedAt: null, uptimeSec: null };
      return { bootedAt: new Date(now - Math.round(seconds * 1000)).toISOString(), uptimeSec: Math.floor(seconds) };
    } catch {
      return { bootedAt: null, uptimeSec: null };
    }
  }

  async read(): Promise<SystemInfo> {
    const now = this.src.now();
    const [osInfo, host] = await Promise.all([this.readOs(now), this.readHostUptime(now)]);
    const marker = this.src.env[SUPERVISOR_MARKER];
    return {
      os: { ...osInfo, arch: this.src.arch },
      host,
      gateway: {
        version: GATEWAY_VERSION,
        startedAt: new Date(this.src.processStartedAt).toISOString(),
        uptimeSec: Math.max(0, Math.floor((now - this.src.processStartedAt) / 1000)),
        serviceManager: marker === 'systemd' || marker === 'pm2' ? marker : 'unknown',
      },
    };
  }
}

export function createSystemRouter(apiKeys: ApiKey[], reader: SystemInfoReader = new SystemInfoReader()): Router {
  const router = Router();
  router.use('/v1/system', createApiAuthMiddleware(apiKeys));
  router.get('/v1/system', async (req: Request, res: Response) => {
    if (!isAdmin((req as Request & { apiKey: ApiKey }).apiKey)) {
      res.status(403).json(ADMIN_KEY_REQUIRED);
      return;
    }
    try {
      res.json(await reader.read());
    } catch (err) {
      res.status(500).json({ error: 'system_info_unavailable', message: (err as Error).message });
    }
  });
  return router;
}
