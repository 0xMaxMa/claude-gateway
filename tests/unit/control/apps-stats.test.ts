import express from 'express';
import request from 'supertest';
import { createAppsRouter } from '../../../src/api/apps-router';
import {
  AppRuntimeStats, parseDockerSize, parseDockerPair, parseDockerPercent, parseDockerStats, mapInspect, STATS_TTL_MS, STATS_STALE_MAX_MS,
} from '../../../src/apps/runtime-stats';
import type { DockerRun, DockerRunResult } from '../../../src/apps/docker-run';
import type { AppEntry } from '../../../src/apps/registry';
import type { ApiKey } from '../../../src/types';

const NOW = Date.parse('2026-12-15T09:00:00Z');
const keys: ApiKey[] = [{ key: 'admin-key', agents: '*', admin: true }, { key: 'read-key', agents: '*' }];

const entry = (name: string, status: AppEntry['status'] = 'running'): AppEntry => ({
  name, version: '1.0.0', commit: 'a'.repeat(40), githubUrl: `https://github.com/example/${name}`, installPath: `/apps/${name}`,
  ports: [], sockets: {}, status, source: 'registry', installedAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
});

function inspectRow(id: string, project: string, service: string, opts: { running?: boolean; health?: string; startedAt?: string; image?: string; restarts?: number } = {}) {
  const running = opts.running ?? true;
  return {
    Id: id, Name: `/${project}-${service}`, Image: `sha256:img-${service}`, RestartCount: opts.restarts ?? 0,
    Config: { Image: opts.image ?? `${project}/${service}:1`, Labels: { 'com.docker.compose.project': project, 'com.docker.compose.service': service } },
    State: { Status: running ? 'running' : 'exited', Running: running, StartedAt: opts.startedAt ?? '2026-12-10T03:11:00Z', ...(opts.health ? { Health: { Status: opts.health } } : {}) },
  };
}

const ok = (stdout: string): DockerRunResult => ({ stdout, stderr: '', status: 0, truncated: false });

interface FakeDocker { run: DockerRun; calls: string[][] }
function fakeDocker(rows: ReturnType<typeof inspectRow>[], statsLines: object[], opts: { failPs?: boolean; hangPs?: boolean; hangStats?: boolean; hangImages?: boolean } = {}): FakeDocker {
  const calls: string[][] = [];
  const run: DockerRun = async (args) => {
    calls.push(args);
    if (args[0] === 'ps') {
      if (opts.hangPs) throw new Error('docker ps timed out after 5000ms');
      if (opts.failPs) return { stdout: '', stderr: 'Cannot connect to the Docker daemon', status: 1, truncated: false };
      return ok(rows.map((r) => r.Id).join('\n') + '\n');
    }
    if (args[0] === 'inspect') return ok(JSON.stringify(rows.filter((r) => args.includes(r.Id))));
    if (args[0] === 'stats' && opts.hangStats) throw new Error('docker stats timed out after 5000ms');
    if (args[0] === 'image' && opts.hangImages) throw new Error('docker image timed out after 5000ms');
    if (args[0] === 'stats') return ok(statsLines.map((l) => JSON.stringify(l)).join('\n'));
    if (args[0] === 'image') return ok('sha256:img-web 1000\nsha256:img-db 2500\n');
    throw new Error(`unexpected docker ${args.join(' ')}`);
  };
  return { run, calls };
}

const ROWS = [
  inspectRow('aaa111aaa111aaa1', 'n8n', 'web', { health: 'healthy' }),
  inspectRow('bbb222bbb222bbb2', 'n8n', 'db'),
  inspectRow('ccc333ccc333ccc3', 'stopped-app', 'web', { running: false }),
  inspectRow('ddd444ddd444ddd4', 'not-installed', 'web'),
];
const STATS = [
  { ID: 'aaa111aaa111aaa1', CPUPerc: '1.80%', MemUsage: '70MiB / 512MiB', NetIO: '1.05MB / 524kB' },
  { ID: 'bbb222bbb222bbb2', CPUPerc: '0.00%', MemUsage: '20MiB / 7.6GiB', NetIO: '0B / 0B' },
];

function source(apps: AppEntry[], restoring: string[] = []) {
  return { list: async () => apps, isRestoring: (n: string) => restoring.includes(n) };
}

describe('AppRuntimeStats', () => {
  const apps = [entry('n8n'), entry('stopped-app', 'stopped'), entry('empty-app')];

  it('maps every app to its containers with stats, health and uptime', async () => {
    const d = fakeDocker(ROWS, STATS);
    const res = await new AppRuntimeStats(source(apps), d.run, () => NOW).all();
    expect(res.engine).toBe('ok');
    expect(res.stale).toBe(false);
    expect(res.sampledAt).toBe('2026-12-15T09:00:00.000Z');
    expect(res.apps.map((a) => a.name)).toEqual(['n8n', 'stopped-app', 'empty-app']);
    const [n8n, stopped, empty] = res.apps;
    expect(n8n.containers.map((c) => c.container)).toEqual(['n8n-db', 'n8n-web']);
    expect(n8n.containers[1]).toEqual({
      service: 'web', container: 'n8n-web', image: 'n8n/web:1', state: 'running', health: 'healthy',
      startedAt: '2026-12-10T03:11:00Z', uptimeSec: 452_940, restartCount: 0,
      cpuPercent: 1.8, memoryBytes: 70 * 1024 ** 2, memoryLimitBytes: 512 * 1024 ** 2, netRxBytes: 1_050_000, netTxBytes: 524_000,
    });
    // No healthcheck is "none", never "healthy".
    expect(n8n.containers[0].health).toBe('none');
    // A stopped container: null stats and null uptime, never zeros.
    expect(stopped.containers[0]).toMatchObject({ state: 'exited', startedAt: null, uptimeSec: null, cpuPercent: null, memoryBytes: null, netRxBytes: null });
    expect(empty.containers).toEqual([]);
    expect(res.images).toEqual({ count: 2, sizeBytes: 3500 });
    // Containers of a project that is not an installed app are not reported.
    expect(JSON.stringify(res)).not.toContain('not-installed');
  });

  it('makes one docker stats call, only for running containers of installed, settled apps', async () => {
    const d = fakeDocker(ROWS, STATS);
    await new AppRuntimeStats(source(apps), d.run, () => NOW).all();
    const statsCalls = d.calls.filter((c) => c[0] === 'stats');
    expect(statsCalls).toHaveLength(1);
    expect(statsCalls[0]).toEqual(expect.arrayContaining(['aaa111aaa111aaa1', 'bbb222bbb222bbb2']));
    expect(statsCalls[0]).not.toContain('ccc333ccc333ccc3');
    expect(statsCalls[0]).not.toContain('ddd444ddd444ddd4');
  });

  it('gives a building or restoring app null stats and skips docker stats for it', async () => {
    const d = fakeDocker(ROWS, STATS);
    const res = await new AppRuntimeStats(source([entry('n8n', 'building')]), d.run, () => NOW).all();
    expect(res.apps[0].containers.every((c) => c.cpuPercent === null && c.memoryBytes === null)).toBe(true);
    expect(d.calls.some((c) => c[0] === 'stats')).toBe(false);

    const d2 = fakeDocker(ROWS, STATS);
    const res2 = await new AppRuntimeStats(source([entry('n8n')], ['n8n']), d2.run, () => NOW).all();
    expect(res2.apps[0].restoring).toBe(true);
    expect(res2.apps[0].containers.every((c) => c.cpuPercent === null)).toBe(true);
    expect(d2.calls.some((c) => c[0] === 'stats')).toBe(false);
  });

  it('caches for the TTL and shares one refresh between concurrent callers', async () => {
    let now = NOW;
    const d = fakeDocker(ROWS, STATS);
    const s = new AppRuntimeStats(source(apps), d.run, () => now);
    await Promise.all([s.all(), s.all(), s.all()]);
    expect(d.calls.filter((c) => c[0] === 'ps')).toHaveLength(1);
    now += STATS_TTL_MS - 1;
    await s.all();
    expect(d.calls.filter((c) => c[0] === 'ps')).toHaveLength(1);
    now += 2;
    await s.all();
    expect(d.calls.filter((c) => c[0] === 'ps')).toHaveLength(2);
    // Image sizes are cached longer than the stats.
    expect(d.calls.filter((c) => c[0] === 'image')).toHaveLength(1);
  });

  it('reports the engine unreachable with null stats when docker is missing or fails', async () => {
    for (const opts of [{ failPs: true }, { hangPs: true }]) {
      const d = fakeDocker(ROWS, STATS, opts);
      const res = await new AppRuntimeStats(source(apps), d.run, () => NOW).all();
      expect(res.engine).toBe('unreachable');
      expect(res.apps.map((a) => a.name)).toEqual(['n8n', 'stopped-app', 'empty-app']);
      expect(res.apps.every((a) => a.containers.length === 0)).toBe(true);
    }
  });

  it('does not report engine ok when docker inspect fails after ps answered (#724 review)', async () => {
    let now = NOW;
    let inspectDown = false;
    const good = fakeDocker(ROWS, STATS);
    const run: DockerRun = async (args, o) => {
      // The daemon goes away between `docker ps` and `docker inspect`: inspect exits 1 and prints `[]`.
      if (inspectDown && args[0] === 'inspect') return { stdout: '[]\n', stderr: 'Cannot connect to the Docker daemon', status: 1, truncated: false };
      return good.run(args, o);
    };
    inspectDown = true;
    const fresh = new AppRuntimeStats(source(apps), run, () => now);
    const res = await fresh.all();
    expect(res.engine).toBe('unreachable');
    // With a good sample in hand, the failure serves it as stale instead of empty containers.
    inspectDown = false;
    const s = new AppRuntimeStats(source(apps), run, () => now);
    await s.all();
    inspectDown = true;
    now += STATS_TTL_MS + 1;
    const stale = await s.all();
    expect(stale.stale).toBe(true);
    expect(stale.apps[0].containers).toHaveLength(2);
  });

  it('keeps the containers inspect did print when one was removed between ps and inspect', async () => {
    const good = fakeDocker(ROWS, STATS);
    const run: DockerRun = async (args, o) => {
      if (args[0] !== 'inspect') return good.run(args, o);
      const rows = ROWS.filter((r) => args.includes(r.Id) && r.Id !== 'bbb222bbb222bbb2');
      return { stdout: JSON.stringify(rows), stderr: 'Error: No such object: bbb222bbb222bbb2', status: 1, truncated: false };
    };
    const res = await new AppRuntimeStats(source(apps), run, () => NOW).all();
    expect(res.engine).toBe('ok');
    expect(res.apps[0].containers.map((c) => c.service)).toEqual(['web']);
  });

  it('serves the last good sample marked stale when a later refresh fails, then gives up after a minute', async () => {
    let now = NOW;
    let broken = false;
    const good = fakeDocker(ROWS, STATS);
    const run: DockerRun = (args, o) => (broken ? Promise.reject(new Error('timed out')) : good.run(args, o));
    const s = new AppRuntimeStats(source(apps), run, () => now);
    await s.all();
    broken = true;
    now += STATS_TTL_MS + 1;
    const stale = await s.all();
    expect(stale.stale).toBe(true);
    expect(stale.engine).toBe('ok');
    expect(stale.apps[0].containers[1].cpuPercent).toBe(1.8);
    now += STATS_STALE_MAX_MS;
    const gone = await s.all();
    expect(gone.engine).toBe('unreachable');
    expect(gone.stale).toBe(false);
  });

  it('keeps ps/inspect results with null live stats when docker stats times out (#724 review)', async () => {
    const d = fakeDocker(ROWS, STATS, { hangStats: true });
    const res = await new AppRuntimeStats(source([entry('n8n'), entry('stopped-app', 'stopped')]), d.run, () => NOW).all();
    expect(res.engine).toBe('ok');
    expect(res.stale).toBe(false);
    expect(res.degraded).toEqual(['stats']);
    const web = res.apps[0].containers.find((c) => c.service === 'web')!;
    expect(web).toMatchObject({ state: 'running', health: 'healthy', restartCount: 0, cpuPercent: null, memoryBytes: null, netRxBytes: null });
    expect(web.uptimeSec).toBeGreaterThan(0);
    expect(res.images).toEqual({ count: 2, sizeBytes: 3500 });
  });

  it('names a failed image summary in degraded and keeps everything else', async () => {
    const res = await new AppRuntimeStats(source([entry('n8n')]), fakeDocker(ROWS, STATS, { hangImages: true }).run, () => NOW).all();
    expect(res.engine).toBe('ok');
    expect(res.degraded).toEqual(['images']);
    expect(res.images).toBeUndefined();
    expect(res.apps[0].containers.find((c) => c.service === 'web')!.cpuPercent).toBe(1.8);
  });

  it('marks stats and images degraded when docker exits non-zero without timing out (#724 R5)', async () => {
    const base = fakeDocker(ROWS, STATS);
    const run: DockerRun = async (args, opts) => {
      if (args[0] === 'stats') return { stdout: '', stderr: 'Error response from daemon', status: 1, truncated: false };
      if (args[0] === 'image') return { stdout: '', stderr: 'Error: No such image', status: 1, truncated: false };
      return base.run(args, opts);
    };
    const res = await new AppRuntimeStats(source([entry('n8n')]), run, () => NOW).all();
    expect(res.engine).toBe('ok');
    expect(res.degraded).toEqual(['stats', 'images']);
    expect(res.images).toBeUndefined();
    const web = res.apps[0].containers.find((c) => c.service === 'web')!;
    expect(web).toMatchObject({ state: 'running', cpuPercent: null, memoryBytes: null });
  });

  it('keeps stats undegraded when a non-zero docker stats exit still returned every running container', async () => {
    const base = fakeDocker(ROWS, STATS);
    const run: DockerRun = async (args, opts) => {
      if (args[0] === 'stats') return { ...(await base.run(args, opts)), status: 1 };
      return base.run(args, opts);
    };
    const res = await new AppRuntimeStats(source([entry('n8n')]), run, () => NOW).all();
    expect(res.degraded).toBeUndefined();
    expect(res.apps[0].containers.find((c) => c.service === 'web')!.cpuPercent).toBe(1.8);
  });

  it('marks only the app whose running container has no stats row', async () => {
    const rows = [inspectRow('aaa111aaa111aaa1', 'n8n', 'web'), inspectRow('bbb222bbb222bbb2', 'other', 'web')];
    const d = fakeDocker(rows, [STATS[0]]);
    const stats = new AppRuntimeStats(source([entry('n8n'), entry('other')]), d.run, () => NOW);
    const res = await stats.all();
    expect(res.degraded).toEqual(['stats']);
    expect(res.apps.find((a) => a.name === 'n8n')?.degraded).toBeUndefined();
    expect(res.apps.find((a) => a.name === 'other')?.degraded).toEqual(['stats']);
    expect((await stats.one('other'))?.degraded).toEqual(['stats']);
  });

  it('counts only the images of installed apps, not other compose stacks (#724 review)', async () => {
    const rows = [...ROWS.slice(0, 3), { ...inspectRow('eee555eee555eee5', 'other-stack', 'cache'), Image: 'sha256:img-foreign' }];
    const d = fakeDocker(rows, STATS);
    const res = await new AppRuntimeStats(source([entry('n8n'), entry('stopped-app', 'stopped')]), d.run, () => NOW).all();
    const imageCall = d.calls.find((c) => c[0] === 'image')!;
    expect(imageCall).not.toContain('sha256:img-foreign');
    expect(imageCall.filter((a) => a.startsWith('sha256:')).sort()).toEqual(['sha256:img-db', 'sha256:img-web']);
    expect(res.degraded).toBeUndefined();
  });

  it('makes no inspect or stats call when there are no compose containers', async () => {
    const d = fakeDocker([], []);
    const res = await new AppRuntimeStats(source([entry('n8n')]), d.run, () => NOW).all();
    expect(res.apps[0].containers).toEqual([]);
    expect(d.calls.map((c) => c[0])).toEqual(['ps']);
    expect(res.images).toEqual({ count: 0, sizeBytes: 0 });
  });
});

describe('docker output parsing', () => {
  it('parses binary and decimal sizes', () => {
    expect(parseDockerSize('0B')).toBe(0);
    expect(parseDockerSize('524kB')).toBe(524_000);
    expect(parseDockerSize('1.5GiB')).toBe(1.5 * 1024 ** 3);
    expect(parseDockerSize('--')).toBeNull();
    expect(parseDockerSize(undefined)).toBeNull();
    expect(parseDockerSize('12 parsecs')).toBeNull();
    expect(parseDockerPair('70MiB / 512MiB')).toEqual([70 * 1024 ** 2, 512 * 1024 ** 2]);
    expect(parseDockerPair(undefined)).toEqual([null, null]);
    expect(parseDockerPercent('12.5%')).toBe(12.5);
    expect(parseDockerPercent('--')).toBeNull();
  });

  it('skips unreadable stats rows', () => {
    const m = parseDockerStats('not json\n{"ID":"x","CPUPerc":"2%","MemUsage":"1MiB / 2MiB","NetIO":"1kB / 2kB"}\n{}\n');
    expect([...m.keys()]).toEqual(['x']);
  });

  it('ignores inspect rows without a compose project and treats a never-started time as null', () => {
    expect(mapInspect({ Id: 'x', Config: { Labels: {} }, State: {} })).toBeNull();
    expect(mapInspect(null)).toBeNull();
    const row = mapInspect({ Id: 'x', Config: { Labels: { 'com.docker.compose.project': 'p' } }, State: { Running: true, StartedAt: '0001-01-01T00:00:00Z', Health: { Status: 'weird' } } });
    expect(row).toMatchObject({ startedAt: null, health: 'none', service: null });
  });
});

describe('GET /api/v1/apps/stats and /api/v1/apps/:name/stats', () => {
  function router(stats: AppRuntimeStats) {
    const registry = { list: async () => [entry('n8n')], get: async (n: string) => (n === 'n8n' ? entry('n8n') : undefined) };
    const installer = { isRestoring: () => false, getRestoreFailure: () => undefined, reconcileStatus: async (e: AppEntry) => e };
    const app = express();
    app.use(express.json());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use('/api', createAppsRouter(registry as any, installer as any, {} as any, keys, stats));
    return app;
  }
  const stats = () => new AppRuntimeStats(source([entry('n8n')]), fakeDocker(ROWS, STATS).run, () => NOW);

  it('requires an API key', async () => {
    expect((await request(router(stats())).get('/api/v1/apps/stats')).status).toBe(401);
    expect((await request(router(stats())).get('/api/v1/apps/n8n/stats')).status).toBe(401);
  });

  it('serves every app to any valid key, and is not shadowed by GET /apps/:name', async () => {
    const res = await request(router(stats())).get('/api/v1/apps/stats').set('X-Api-Key', 'read-key');
    expect(res.status).toBe(200);
    expect(res.body.engine).toBe('ok');
    expect(res.body.apps[0].name).toBe('n8n');
    expect(res.body.apps[0].containers).toHaveLength(2);
  });

  it('serves one app, and 404 for an app that is not installed', async () => {
    const one = await request(router(stats())).get('/api/v1/apps/n8n/stats').set('X-Api-Key', 'read-key');
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ name: 'n8n', engine: 'ok', stale: false, sampledAt: '2026-12-15T09:00:00.000Z' });
    expect(one.body.containers).toHaveLength(2);
    const missing = await request(router(stats())).get('/api/v1/apps/nope/stats').set('X-Api-Key', 'read-key');
    expect(missing.status).toBe(404);
  });

  it('leaves GET /apps/:name serving the app entry', async () => {
    const res = await request(router(stats())).get('/api/v1/apps/n8n').set('X-Api-Key', 'read-key');
    expect(res.status).toBe(200);
    expect(res.body.name).toBe('n8n');
    expect(res.body).not.toHaveProperty('containers');
  });
});
