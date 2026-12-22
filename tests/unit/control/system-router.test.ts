import express from 'express';
import request from 'supertest';
import { createSystemRouter, parseOsRelease, SystemInfoReader, SystemInfoSources } from '../../../src/api/system-router';
import { GATEWAY_VERSION } from '../../../src/api/gateway-version';
import type { ApiKey } from '../../../src/types';

const keys: ApiKey[] = [
  { key: 'admin-key', agents: '*', admin: true },
  { key: 'read-key', agents: '*' },
  { key: 'scoped-key', agents: ['a1'], write: true },
];
const NOW = Date.parse('2026-12-15T09:00:00Z');

function sources(files: Record<string, string>, over: Partial<SystemInfoSources> = {}): SystemInfoSources {
  return {
    readFile: async (p) => { if (p in files) return files[p]; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    now: () => NOW,
    processStartedAt: NOW - 111_600_000,
    kernel: () => '6.8.0-49-generic',
    arch: 'x64',
    env: { CLAUDE_GATEWAY_SUPERVISOR: 'systemd' },
    ...over,
  };
}

const OS_RELEASE = 'PRETTY_NAME="Ubuntu 24.04.1 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\n# comment\n';

function app(reader: SystemInfoReader) {
  const a = express();
  a.use('/api', createSystemRouter(keys, reader));
  return a;
}

describe('GET /api/v1/system', () => {
  const full = new SystemInfoReader(sources({ '/etc/os-release': OS_RELEASE, '/proc/uptime': '1551000.42 3000000.00\n' }));

  it('requires an API key', async () => {
    expect((await request(app(full)).get('/api/v1/system')).status).toBe(401);
    expect((await request(app(full)).get('/api/v1/system').set('X-Api-Key', 'wrong')).status).toBe(403);
  });

  it.each(['read-key', 'scoped-key'])('refuses the non-admin key %s', async (key) => {
    const res = await request(app(full)).get('/api/v1/system').set('Authorization', `Bearer ${key}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('forbidden_key');
  });

  it('reports the OS, boot uptime and gateway runtime to an admin key', async () => {
    const res = await request(app(full)).get('/api/v1/system').set('X-Api-Key', 'admin-key');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      os: { prettyName: 'Ubuntu 24.04.1 LTS', id: 'ubuntu', versionId: '24.04', kernel: '6.8.0-49-generic', arch: 'x64' },
      host: { bootedAt: new Date(NOW - 1_551_000_420).toISOString(), uptimeSec: 1_551_000 },
      gateway: { version: GATEWAY_VERSION, startedAt: new Date(NOW - 111_600_000).toISOString(), uptimeSec: 111_600, serviceManager: 'systemd' },
    });
  });

  it('returns null fields, not guesses, when the files are missing', async () => {
    const bare = new SystemInfoReader(sources({}, { env: {}, kernel: () => { throw new Error('no'); } }));
    const res = await request(app(bare)).get('/api/v1/system').set('X-Api-Key', 'admin-key');
    expect(res.status).toBe(200);
    expect(res.body.os).toEqual({ prettyName: null, id: null, versionId: null, kernel: null, arch: 'x64' });
    expect(res.body.host).toEqual({ bootedAt: null, uptimeSec: null });
    expect(res.body.gateway.serviceManager).toBe('unknown');
  });

  it('falls back to /usr/lib/os-release and reads pm2 as the service manager', async () => {
    const r = new SystemInfoReader(sources({ '/usr/lib/os-release': 'ID=debian\nVERSION_ID=12\n' }, { env: { CLAUDE_GATEWAY_SUPERVISOR: 'pm2' } }));
    const info = await r.read();
    expect(info.os.id).toBe('debian');
    expect(info.gateway.serviceManager).toBe('pm2');
  });

  it('ignores an unexpected supervisor value', async () => {
    const r = new SystemInfoReader(sources({}, { env: { CLAUDE_GATEWAY_SUPERVISOR: 'launchd' } }));
    expect((await r.read()).gateway.serviceManager).toBe('unknown');
  });

  it('caches the OS for 60 s but recomputes uptimes per call', async () => {
    let now = NOW;
    let reads = 0;
    const r = new SystemInfoReader(sources({}, {
      now: () => now,
      readFile: async (p) => { if (p === '/etc/os-release') { reads++; return OS_RELEASE; } return '100.0 1.0'; },
    }));
    await r.read();
    now += 30_000;
    const second = await r.read();
    expect(reads).toBe(1);
    expect(second.gateway.uptimeSec).toBe(111_630);
    now += 31_000;
    await r.read();
    expect(reads).toBe(2);
  });

  it('only mounts its auth on /v1/system, so it never answers for other /api routes', async () => {
    const a = express();
    a.use('/api', createSystemRouter(keys, full));
    a.get('/api/other', (_req, res) => { res.json({ ok: true }); });
    expect((await request(a).get('/api/other')).status).toBe(200);
  });
});

describe('parseOsRelease', () => {
  it('handles quotes, escapes, comments and blank lines', () => {
    expect(parseOsRelease('A="x \\"y\\""\nB=\'z\'\n\n#C=1\nD=plain\nbroken\n')).toEqual({ A: 'x "y"', B: 'z', D: 'plain' });
  });
});
