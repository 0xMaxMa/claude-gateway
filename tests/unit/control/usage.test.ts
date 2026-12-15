import express from 'express';
import request from 'supertest';
import { DatabaseSync } from 'node:sqlite';
import { readAgentUsage, usageBuckets, AgentUsage } from '../../../src/orchestration/agent-usage';
import { createUsageRouter, parseUsageQuery, agentActivity, UsageAgent } from '../../../src/api/usage-router';
import { dashboardSince } from '../../../src/ui/dashboard-range';
import type { ApiKey } from '../../../src/types';

const NOW = Date.parse('2026-12-15T09:00:00Z');
const H = 3_600_000;
const D = 86_400_000;

function ledger(rows: Array<{ id: string; session: string; role: 'agent' | 'worker'; at: number; model?: string; usage?: Partial<Record<string, number>> | null }>, projected = true): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE token_turns(id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, task_id TEXT, started_at INTEGER NOT NULL, payload_json TEXT NOT NULL)');
  if (projected) db.exec('CREATE TABLE token_turn_metrics(id TEXT PRIMARY KEY, session_id TEXT NOT NULL, started_at INTEGER NOT NULL, payload_json TEXT NOT NULL)');
  for (const r of rows) {
    const payload = JSON.stringify({ id: r.id, sessionId: r.session, role: r.role, startedAt: r.at, model: r.model, usage: r.usage === undefined ? { inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheCreationTokens: 20, totalTokens: 135 } : r.usage });
    db.prepare('INSERT INTO token_turns VALUES(?,?,?,?,?,?)').run(r.id, r.session, r.role, null, r.at, payload);
    if (projected) db.prepare('INSERT INTO token_turn_metrics VALUES(?,?,?,?)').run(r.id, r.session, r.at, payload);
  }
  return db;
}

describe('readAgentUsage', () => {
  const rows = [
    { id: 't1', session: 's1', role: 'agent' as const, at: NOW - 2 * H, model: 'claude-opus-5-5' },
    { id: 't2', session: 's1', role: 'worker' as const, at: NOW - 1 * H, model: 'claude-sonnet-5-5' },
    { id: 't3', session: 's2', role: 'agent' as const, at: NOW - 3 * D, model: 'claude-opus-5-5' },
    { id: 't4', session: 's3', role: 'agent' as const, at: NOW - 40 * D, model: 'claude-opus-5-5' },
    { id: 't5', session: 's2', role: 'agent' as const, at: NOW - 30 * 60_000, usage: null },
  ];

  it('totals, sessions, models, roles and day series for 7d', () => {
    const u = readAgentUsage(ledger(rows), '7d', 'day', 'UTC', NOW);
    expect(u.from).toBe(new Date(dashboardSince('7d', NOW, 'UTC')).toISOString());
    expect(u.to).toBe(new Date(NOW).toISOString());
    expect(u.totals).toEqual({ turns: 4, sessions: 2, inputTokens: 30, outputTokens: 15, cacheReadTokens: 300, cacheCreationTokens: 60, totalTokens: 405 });
    expect(u.byModel).toEqual([
      { model: 'claude-opus-5-5', turns: 2, totalTokens: 270 },
      { model: 'claude-sonnet-5-5', turns: 1, totalTokens: 135 },
      { model: 'unknown', turns: 1, totalTokens: 0 },
    ]);
    expect(u.byRole).toEqual([{ role: 'agent', turns: 3, totalTokens: 270 }, { role: 'worker', turns: 1, totalTokens: 135 }]);
    expect(u.series).toHaveLength(7);
    expect(u.series[6]).toEqual({ t: '2026-12-15T00:00:00.000Z', turns: 3, totalTokens: 270 });
    expect(u.series[3]).toEqual({ t: '2026-12-12T00:00:00.000Z', turns: 1, totalTokens: 135 });
  });

  it('hour buckets for 24h (today from midnight), excluding older turns', () => {
    const u = readAgentUsage(ledger(rows), '24h', 'hour', 'UTC', NOW);
    expect(u.series).toHaveLength(10); // 00:00 … 09:00
    expect(u.totals.turns).toBe(3);
    expect(u.series[7]).toMatchObject({ t: '2026-12-15T07:00:00.000Z', turns: 1 });
    expect(u.series[8]).toMatchObject({ t: '2026-12-15T08:00:00.000Z', turns: 2 });
  });

  it('includes 90d history and falls back to token_turns without the projection', () => {
    const u = readAgentUsage(ledger(rows, false), '90d', 'day', 'UTC', NOW);
    expect(u.totals.turns).toBe(5);
    expect(u.totals.sessions).toBe(3);
    expect(u.series).toHaveLength(90);
  });

  it('reports real zeros for a ledger with no turns in range, and for a ledger with no table', () => {
    expect(readAgentUsage(ledger([]), '7d', 'day', 'UTC', NOW).totals.turns).toBe(0);
    const empty = readAgentUsage(new DatabaseSync(':memory:'), '7d', 'day', 'UTC', NOW);
    expect(empty.totals).toEqual({ turns: 0, sessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0 });
    expect(empty.series).toHaveLength(7);
  });

  it('day buckets follow the configured timezone across a DST change', () => {
    const now = Date.parse('2026-03-10T12:00:00Z');
    const from = dashboardSince('7d', now, 'America/New_York');
    const starts = usageBuckets(from, now, 'day', 'America/New_York');
    expect(starts).toHaveLength(7);
    const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    for (const t of starts) expect(fmt.format(t)).toBe('00:00');
  });
});

describe('parseUsageQuery', () => {
  it('defaults and validates range and bucket', () => {
    expect(parseUsageQuery({})).toEqual({ range: '7d', bucket: 'day' });
    expect(parseUsageQuery({ range: '24h' })).toEqual({ range: '24h', bucket: 'hour' });
    expect(parseUsageQuery({ range: '24h', bucket: 'day' })).toEqual({ range: '24h', bucket: 'day' });
    for (const q of [{ range: '1y' }, { range: 'all' }, { bucket: 'week' }, { range: '7d', bucket: 'hour' }]) {
      expect(() => parseUsageQuery(q)).toThrow();
    }
  });
});

describe('usage routes', () => {
  const keys: ApiKey[] = [
    { key: 'admin-key', agents: '*', admin: true },
    { key: 'scoped-key', agents: ['alpha'], write: true },
  ];
  const sample: AgentUsage = {
    from: '2026-12-09T00:00:00.000Z', to: '2026-12-15T09:00:00.000Z',
    totals: { turns: 4, sessions: 2, inputTokens: 30, outputTokens: 15, cacheReadTokens: 300, cacheCreationTokens: 60, totalTokens: 405 },
    byModel: [{ model: 'claude-opus-5-5', turns: 4, totalTokens: 405 }], byRole: [{ role: 'agent', turns: 4, totalTokens: 405 }],
    series: [{ t: '2026-12-15T00:00:00.000Z', turns: 4, totalTokens: 405 }],
  };
  function setup(opts: { fail?: boolean } = {}) {
    const calls: Array<{ filename: string; options: Record<string, unknown> }> = [];
    const agents = new Map<string, UsageAgent>([
      ['alpha', { getDashboardSource: () => ({ filename: '/agents/alpha/orchestration.db', enabled: true }), liveSessionIds: () => ['s1'], agentSessionLiveStatus: () => 'running' }],
      ['beta', { getDashboardSource: () => ({ filename: '/agents/beta/orchestration.db', enabled: true }), liveSessionIds: () => ['s9'], agentSessionLiveStatus: () => 'idle' }],
      ['legacy', { getDashboardSource: () => ({ filename: '/agents/legacy/orchestration.db', enabled: false }) }],
    ]);
    const reader = {
      read: async (_op: 'usage', filename: string, options: Record<string, unknown>) => {
        calls.push({ filename, options });
        if (opts.fail) throw new Error('Dashboard reader is busy');
        return filename.includes('beta') ? undefined : sample;
      },
    };
    const app = express();
    app.use('/api', createUsageRouter({ apiKeys: keys, agents: () => agents, reader, timezone: () => 'Asia/Bangkok', now: () => NOW + 12_345 }));
    app.get('/api/other', (_req, res) => { res.json({ ok: true }); });
    return { app, calls };
  }

  it('requires a key, and scoped keys only see their own agents', async () => {
    const { app } = setup();
    expect((await request(app).get('/api/v1/agents/alpha/usage')).status).toBe(401);
    expect((await request(app).get('/api/v1/usage')).status).toBe(401);
    expect((await request(app).get('/api/v1/agents/beta/usage').set('X-Api-Key', 'scoped-key')).status).toBe(403);
    const list = await request(app).get('/api/v1/usage').set('X-Api-Key', 'scoped-key');
    expect(list.body.agents.map((a: { agentId: string }) => a.agentId)).toEqual(['alpha']);
  });

  it('serves one agent with cost null, reading through the worker with a minute clock and the gateway timezone', async () => {
    const { app, calls } = setup();
    const res = await request(app).get('/api/v1/agents/alpha/usage?range=7d').set('X-Api-Key', 'scoped-key');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ agentId: 'alpha', range: '7d', bucket: 'day', ...sample, cost: null, source: 'token_ledger' });
    expect(calls[0]).toEqual({ filename: '/agents/alpha/orchestration.db', options: { range: '7d', bucket: 'day', timezone: 'Asia/Bangkok', now: Math.floor((NOW + 12_345) / 60_000) * 60_000 } });
  });

  it('reports unknown (null), not zero, for an agent without a ledger', async () => {
    const { app, calls } = setup();
    const res = await request(app).get('/api/v1/agents/legacy/usage').set('X-Api-Key', 'admin-key');
    expect(res.body).toMatchObject({ totals: null, source: 'none', cost: null, series: [] });
    expect(calls).toHaveLength(0);
    const beta = await request(app).get('/api/v1/agents/beta/usage').set('X-Api-Key', 'admin-key');
    expect(beta.body).toMatchObject({ totals: null, source: 'none' });
  });

  it('404s an unknown agent and 400s a bad range', async () => {
    const { app } = setup();
    expect((await request(app).get('/api/v1/agents/ghost/usage').set('X-Api-Key', 'admin-key')).status).toBe(404);
    const bad = await request(app).get('/api/v1/agents/alpha/usage?range=1y').set('X-Api-Key', 'admin-key');
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('invalid_range');
    expect((await request(app).get('/api/v1/usage?range=7d&bucket=hour').set('X-Api-Key', 'admin-key')).status).toBe(200);
  });

  it('lists every accessible agent with totals and busy/idle activity', async () => {
    const { app } = setup();
    const res = await request(app).get('/api/v1/usage').set('X-Api-Key', 'admin-key');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ range: '24h', from: sample.from, to: sample.to, cost: null });
    expect(res.body.agents).toEqual([
      { agentId: 'alpha', activity: 'busy', totals: sample.totals, source: 'token_ledger' },
      { agentId: 'beta', activity: 'idle', totals: null, source: 'none' },
      { agentId: 'legacy', activity: 'idle', totals: null, source: 'none' },
    ]);
  });

  it('answers 503 when the reader is unavailable', async () => {
    const { app } = setup({ fail: true });
    expect((await request(app).get('/api/v1/agents/alpha/usage').set('X-Api-Key', 'admin-key')).status).toBe(503);
    expect((await request(app).get('/api/v1/usage').set('X-Api-Key', 'admin-key')).status).toBe(503);
  });

  it('only guards its own paths', async () => {
    expect((await request(setup().app).get('/api/other')).status).toBe(200);
  });

  it('agentActivity is idle without live sessions', () => {
    expect(agentActivity({})).toBe('idle');
  });
});
