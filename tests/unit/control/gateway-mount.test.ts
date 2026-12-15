/**
 * The /control read routes as mounted by the real GatewayRouter: every route is
 * reachable (not shadowed by an earlier router or the app proxy), answers JSON,
 * and keeps its auth rule. Unit tests cover each route's behaviour.
 */
import supertest from 'supertest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GatewayRouter } from '../../../src/api/gateway-router';
import { AgentConfig, GatewayConfig, ApiKey } from '../../../src/types';

const ADMIN = 'sk-control-admin-0000000';
const SCOPED = 'sk-control-scoped-000000';
const KEYS: ApiKey[] = [
  { key: ADMIN, description: 'admin', agents: '*', admin: true },
  { key: SCOPED, description: 'scoped', agents: ['some-agent'] },
];

let logDir: string;
let router: GatewayRouter;
beforeAll(() => {
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'control-mount-'));
  fs.writeFileSync(path.join(logDir, 'gateway.log'), `${JSON.stringify({ ts: '2026-12-15T08:00:00.000Z', agentId: 'gateway', level: 'info', message: 'started' })}\n`);
  const gatewayConfig: GatewayConfig = { gateway: { logDir, timezone: 'UTC', api: { keys: KEYS } }, agents: [] };
  router = new GatewayRouter(new Map(), new Map<string, AgentConfig>(), undefined, gatewayConfig);
});
afterAll(() => { fs.rmSync(logDir, { recursive: true, force: true }); });

const get = (url: string, key?: string) => {
  const req = supertest(router.getApp()).get(url);
  return key ? req.set('X-Api-Key', key) : req;
};

describe('/control routes on the real gateway app', () => {
  it('advertises the /control capabilities', async () => {
    const res = await get('/api/v1/capabilities', ADMIN);
    expect(res.status).toBe(200);
    expect(res.body.capabilities).toMatchObject({ system: ['info'], logs: ['gateway', 'agent'], usage: ['agent'], memory_overview: ['activity', 'pending', 'etag'] });
  });

  it('serves system info and gateway logs to the admin key only', async () => {
    expect((await get('/api/v1/system')).status).toBe(401);
    expect((await get('/api/v1/system', SCOPED)).status).toBe(403);
    const sys = await get('/api/v1/system', ADMIN);
    expect(sys.status).toBe(200);
    expect(sys.body.gateway.version).toEqual(expect.any(String));
    expect((await get('/api/v1/logs', SCOPED)).status).toBe(403);
    const logs = await get('/api/v1/logs', ADMIN);
    expect(logs.status).toBe(200);
    expect(logs.body.entries).toEqual([{ ts: '2026-12-15T08:00:00.000Z', level: 'info', message: 'started' }]);
  });

  it('reaches the usage and memory-overview handlers (JSON answers, not the default 404)', async () => {
    const list = await get('/api/v1/usage', SCOPED);
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ range: '24h', agents: [], cost: null });
    const usage = await get('/api/v1/agents/some-agent/usage', SCOPED);
    expect(usage.status).toBe(404);
    expect(usage.body.error).toBe('Agent "some-agent" not found');
    expect((await get('/api/v1/agents/other/usage', SCOPED)).status).toBe(403);
    const overview = await get('/api/v1/agents/some-agent/memory-overview', SCOPED);
    expect(overview.status).toBe(404);
    expect(overview.body.error).toBe('Agent "some-agent" not found');
    expect((await get('/api/v1/agents/other/memory-overview', SCOPED)).status).toBe(403);
  });
});
