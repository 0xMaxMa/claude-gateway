import express from 'express';
import request from 'supertest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { readPendingWork } from '../../../src/orchestration/pending-work';
import { createMemoryOverviewRouter, OverviewAgent } from '../../../src/api/memory-overview-router';
import { createWorkspaceRouter, workspaceFileEtag } from '../../../src/api/workspace-router';
import { contentHash } from '../../../src/api/content-hash';
import { apiPrincipal } from '../../../src/orchestration/identity';
import type { AgentConfig, ApiKey } from '../../../src/types';

const keys: ApiKey[] = [
  { key: 'admin-key', agents: '*', admin: true },
  { key: 'scoped-key', id: 'scoped', agents: ['alpha'], write: true },
  { key: 'read-key', agents: ['alpha'] },
];
const NOW = Date.parse('2026-12-15T09:00:00Z');

function tasksDb(rows: Array<{ id: string; state: string; owner: string; session: string; title: string; updated: number; question?: { questionId: string; text: string; revision: number } }>): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE tasks(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, state TEXT NOT NULL, state_version INTEGER NOT NULL, revision INTEGER NOT NULL, active_attempt_id TEXT, snapshot_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)');
  for (const r of rows) {
    const snapshot = { taskId: r.id, agentSessionId: r.session, ownerPrincipalId: r.owner, title: r.title, state: r.state, ...(r.question ? { pendingQuestion: r.question } : {}) };
    db.prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?,?)').run(r.id, 'c1', r.state, 1, 1, null, JSON.stringify(snapshot), r.updated, r.updated);
  }
  return db;
}

describe('readPendingWork', () => {
  const rows = [
    { id: 't1', state: 'running', owner: 'telegram:1', session: 's1', title: 'deploy', updated: NOW - 3000 },
    { id: 't2', state: 'waiting_input', owner: 'api:scoped', session: 's2', title: 'ask', updated: NOW - 2000, question: { questionId: 'q1', text: 'Which branch?', revision: 1 } },
    { id: 't3', state: 'completed', owner: 'api:scoped', session: 's2', title: 'done', updated: NOW - 1000 },
    { id: 't4', state: 'queued', owner: 'api:scoped', session: 's3', title: 'later', updated: NOW },
  ];

  it('lists open tasks newest first with their questions, for every owner in the admin view', () => {
    const work = readPendingWork(tasksDb(rows), null);
    expect(work.tasks.map((t) => t.taskId)).toEqual(['t4', 't2', 't1']);
    expect(work.tasks[1]).toEqual({ taskId: 't2', sessionId: 's2', title: 'ask', state: 'waiting_input', updatedAt: new Date(NOW - 2000).toISOString() });
    expect(work.questions).toEqual([{ taskId: 't2', sessionId: 's2', questionId: 'q1', prompt: 'Which branch?', askedAt: new Date(NOW - 2000).toISOString() }]);
    expect(work.truncated).toBe(false);
  });

  it('limits a principal to the tasks it owns, and caps the list', () => {
    expect(readPendingWork(tasksDb(rows), 'api:scoped').tasks.map((t) => t.taskId)).toEqual(['t4', 't2']);
    const capped = readPendingWork(tasksDb(rows), null, 2);
    expect(capped.tasks).toHaveLength(2);
    expect(capped.truncated).toBe(true);
  });

  it('is empty before the tasks table exists', () => {
    expect(readPendingWork(new DatabaseSync(':memory:'), null)).toEqual({ tasks: [], questions: [], truncated: false });
  });
});

describe('GET /api/v1/agents/:agentId/memory-overview', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-overview-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const runs = [
    { id: uuid(1), startedAt: NOW - 1000, endedAt: NOW - 500, status: 'completed', summary: 'compacted; DB_PASSWORD=hunter2hunter2', items: [] },
    { id: uuid(2), startedAt: NOW - 1000, endedAt: NOW - 400, status: 'completed', summary: 'second', items: [] },
    { id: uuid(3), startedAt: NOW - 5000, endedAt: NOW - 4000, status: 'failed', summary: 'third', items: [] },
    { id: uuid(4), startedAt: NOW - 30 * 86_400_000, endedAt: null, status: 'completed', summary: 'old', items: [] },
  ];

  function setup(opts: { pendingThrows?: boolean; disabled?: boolean; activityRuns?: typeof runs } = {}) {
    const reads: Array<{ op: string; options: Record<string, unknown> }> = [];
    const agents = new Map<string, OverviewAgent>([
      ['alpha', { workspacePath: path.join(root, 'alpha'), getDashboardSource: () => ({ filename: '/agents/alpha/orchestration.db', enabled: !opts.disabled }) }],
      ['beta', { workspacePath: path.join(root, 'beta'), getDashboardSource: () => ({ filename: '/agents/beta/orchestration.db', enabled: true }) }],
    ]);
    const reader = {
      read: async (op: 'compaction' | 'pending', _filename: string, options: Record<string, unknown>) => {
        reads.push({ op, options });
        if (op === 'compaction') return opts.activityRuns ?? runs;
        if (opts.pendingThrows) throw new Error('Dashboard reader unavailable');
        return { tasks: [{ taskId: 't1', sessionId: 's1', title: 'rotate token=abcdef123456', state: 'running', updatedAt: new Date(NOW).toISOString() }], questions: [{ taskId: 't1', sessionId: 's1', questionId: 'q', prompt: 'paste Authorization: Basic dXNlcjpwYXNz?', askedAt: new Date(NOW).toISOString() }], truncated: false };
      },
    };
    const app = express();
    app.use('/api', createMemoryOverviewRouter({ apiKeys: keys, agents: () => agents, agentsRoot: () => root, reader, timezone: () => 'UTC', now: () => NOW }));
    app.get('/api/other', (_req, res) => { res.json({ ok: true }); });
    return { app, reads };
  }

  it('requires a key with access to the agent', async () => {
    const { app } = setup();
    expect((await request(app).get('/api/v1/agents/alpha/memory-overview')).status).toBe(401);
    expect((await request(app).get('/api/v1/agents/beta/memory-overview').set('X-Api-Key', 'scoped-key')).status).toBe(403);
    expect((await request(app).get('/api/v1/agents/ghost/memory-overview').set('X-Api-Key', 'admin-key')).status).toBe(404);
    expect((await request(app).get('/api/other')).status).toBe(200);
  });

  it('returns redacted activity in range, newest first, with ids intact, plus pending work and handoff null', async () => {
    const { app, reads } = setup();
    const res = await request(app).get('/api/v1/agents/alpha/memory-overview').set('X-Api-Key', 'admin-key');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.activity.runs.map((r: { id: string }) => r.id)).toEqual([uuid(2), uuid(1), uuid(3)]);
    expect(res.body.activity.runs[0]).toMatchObject({ kind: 'session_compaction', agent: 'alpha' });
    expect(JSON.stringify(res.body)).not.toContain('hunter2hunter2');
    expect(res.body.activity.nextBefore).toBeNull();
    expect(res.body.pending.tasks[0].title).toBe('rotate token=«redacted»');
    expect(res.body.pending.questions[0].prompt).not.toContain('dXNlcjpwYXNz');
    expect(res.body.handoff).toBeNull();
    expect(reads.find((r) => r.op === 'pending')!.options).toEqual({ owner: null });
  });

  it('redacts full dream and compaction summaries before applying the display limit', async () => {
    const token = 'T0k3nAbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
    const summary = 'x '.repeat(190) + token;
    const dir = path.join(root, 'alpha', '.dreaming');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'DREAMS.md'), `## ${new Date(NOW).toISOString()} — completed (auto)\n\n${summary}\n`);
    const compaction = { ...runs[0], summary };
    const { app } = setup({ activityRuns: [compaction] });
    const res = await request(app).get('/api/v1/agents/alpha/memory-overview').set('X-Api-Key', 'scoped-key');
    expect(res.status).toBe(200);
    expect(res.body.activity.runs).toHaveLength(2);
    for (const run of res.body.activity.runs) {
      expect(run.summary).not.toContain(token.slice(0, 20));
      expect(run.summary).toContain('«redacted-token»');
      expect(run.summary.length).toBeLessThanOrEqual(400);
    }
    // Redaction must not mutate the cached source records.
    expect(compaction.summary).toBe(summary);
  });

  it('pages with an opaque cursor that handles equal start times', async () => {
    const { app } = setup();
    const first = await request(app).get('/api/v1/agents/alpha/memory-overview?limit=1&range=all').set('X-Api-Key', 'admin-key');
    const seen = [...first.body.activity.runs.map((r: { id: string }) => r.id)];
    let cursor = first.body.activity.nextBefore;
    while (cursor) {
      const page = await request(app).get(`/api/v1/agents/alpha/memory-overview?limit=1&range=all&before=${cursor}`).set('X-Api-Key', 'admin-key');
      seen.push(...page.body.activity.runs.map((r: { id: string }) => r.id));
      cursor = page.body.activity.nextBefore;
    }
    expect(seen).toEqual([uuid(2), uuid(1), uuid(3), uuid(4)]);
  });

  it('pages beyond a hundred compactions without gaps', async () => {
    const activityRuns=Array.from({length:105},(_,i)=>({id:uuid(i+10),startedAt:NOW-i*1000,endedAt:NOW-i*1000,status:'completed',summary:'ok',items:[]}));
    const {app}=setup({activityRuns});
    const seen:string[]=[];
    let before:string|null=null;
    do {
      const pageUrl: string=`/api/v1/agents/alpha/memory-overview?range=all&limit=20${before?`&before=${before}`:''}`;
      const res=await request(app).get(pageUrl).set('X-Api-Key','admin-key');
      expect(res.status).toBe(200);
      seen.push(...res.body.activity.runs.map((r:{id:string})=>r.id));
      before=res.body.activity.nextBefore;
    } while(before);
    expect(seen).toEqual(activityRuns.map(r=>r.id));
  });

  it('scopes pending work to the principal of a non-admin key', async () => {
    const { app, reads } = setup();
    await request(app).get('/api/v1/agents/alpha/memory-overview').set('X-Api-Key', 'scoped-key');
    expect(reads.find((r) => r.op === 'pending')!.options).toEqual({ owner: apiPrincipal(keys[1]) });
  });

  it('reports pending as null (unknown) for an agent without orchestration', async () => {
    const { app, reads } = setup({ disabled: true });
    const res = await request(app).get('/api/v1/agents/alpha/memory-overview').set('X-Api-Key', 'read-key');
    expect(res.body.pending).toBeNull();
    expect(reads.some((r) => r.op === 'pending')).toBe(false);
  });

  it('400s bad input and 503s when the reader fails', async () => {
    const { app } = setup();
    for (const q of ['range=1y', 'limit=0', 'limit=abc', 'before=garbage']) {
      expect((await request(app).get(`/api/v1/agents/alpha/memory-overview?${q}`).set('X-Api-Key', 'admin-key')).status).toBe(400);
    }
    const down = setup({ pendingThrows: true });
    expect((await request(down.app).get('/api/v1/agents/alpha/memory-overview').set('X-Api-Key', 'admin-key')).status).toBe(503);
  });
});

describe('workspace file ETag / If-Match', () => {
  let workspace: string;
  beforeEach(() => { workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-etag-')); });
  afterEach(() => { fs.rmSync(workspace, { recursive: true, force: true }); });

  function app() {
    const a = express();
    a.use(express.json());
    a.use('/api', createWorkspaceRouter(new Map([['alpha', { id: 'alpha', workspace } as AgentConfig]]), keys));
    return a;
  }
  const url = '/api/v1/agents/alpha/files/MEMORY.md';

  it('returns an ETag for the current content, including a file that does not exist yet', async () => {
    const empty = await request(app()).get(url).set('X-Api-Key', 'scoped-key');
    expect(empty.body).toMatchObject({ content: '', etag: workspaceFileEtag('') });
    expect(empty.headers.etag).toBe(workspaceFileEtag(''));
    fs.writeFileSync(path.join(workspace, 'MEMORY.md'), '# memory\n');
    const res = await request(app()).get(url).set('X-Api-Key', 'scoped-key');
    expect(res.headers.etag).toBe(workspaceFileEtag('# memory\n'));
  });

  it('writes when If-Match is current, refuses with 412 when stale, and stays unconditional without it', async () => {
    fs.writeFileSync(path.join(workspace, 'MEMORY.md'), 'v1');
    const v1 = workspaceFileEtag('v1');
    const ok = await request(app()).put(url).set('X-Api-Key', 'scoped-key').set('If-Match', v1).send({ content: 'v2' });
    expect(ok.status).toBe(200);
    expect(ok.body.etag).toBe(workspaceFileEtag('v2'));
    const stale = await request(app()).put(url).set('X-Api-Key', 'scoped-key').set('If-Match', v1).send({ content: 'v3' });
    expect(stale.status).toBe(412);
    expect(stale.body).toEqual({ error: 'etag_mismatch', message: 'MEMORY.md changed since it was read', etag: workspaceFileEtag('v2') });
    expect(fs.readFileSync(path.join(workspace, 'MEMORY.md'), 'utf8')).toBe('v2');
    expect((await request(app()).put(url).set('X-Api-Key', 'scoped-key').set('If-Match', `"nope", ${workspaceFileEtag('v2')}`).send({ content: 'v4' })).status).toBe(200);
    expect((await request(app()).put(url).set('X-Api-Key', 'scoped-key').set('If-Match', '*').send({ content: 'v5' })).status).toBe(200);
    expect((await request(app()).put(url).set('X-Api-Key', 'scoped-key').send({ content: 'v6' })).status).toBe(200);
    expect(fs.readFileSync(path.join(workspace, 'MEMORY.md'), 'utf8')).toBe('v6');
  });

  it('refuses a weak tag: If-Match uses strong comparison (#724 review)', async () => {
    fs.writeFileSync(path.join(workspace, 'MEMORY.md'), 'v1');
    const weak = await request(app()).put(url).set('X-Api-Key', 'scoped-key').set('If-Match', `W/${workspaceFileEtag('v1')}`).send({ content: 'v2' });
    expect(weak.status).toBe(412);
    expect(fs.readFileSync(path.join(workspace, 'MEMORY.md'), 'utf8')).toBe('v1');
  });

  it('fails If-Match: * when the file does not exist, and creates it with the tag GET served (#724 review)', async () => {
    const star = await request(app()).put(url).set('X-Api-Key', 'scoped-key').set('If-Match', '*').send({ content: 'new' });
    expect(star.status).toBe(412);
    expect(star.body).toMatchObject({ error: 'etag_mismatch', message: 'MEMORY.md does not exist' });
    expect(fs.existsSync(path.join(workspace, 'MEMORY.md'))).toBe(false);
    // GET of a missing file tags empty content; writing with that tag creates the file.
    const empty = await request(app()).get(url).set('X-Api-Key', 'scoped-key');
    const created = await request(app()).put(url).set('X-Api-Key', 'scoped-key').set('If-Match', empty.headers.etag).send({ content: 'new' });
    expect(created.status).toBe(200);
    expect(fs.readFileSync(path.join(workspace, 'MEMORY.md'), 'utf8')).toBe('new');
  });

  it('uses the knowledge note API content tag, quoted, and accepts it bare', async () => {
    fs.writeFileSync(path.join(workspace, 'MEMORY.md'), 'v1');
    expect(workspaceFileEtag('v1')).toBe(`"${contentHash('v1')}"`);
    expect(contentHash('v1')).toMatch(/^[0-9a-f]{16}$/);
    const bare = await request(app()).put(url).set('X-Api-Key', 'scoped-key').set('If-Match', contentHash('v1')).send({ content: 'v2' });
    expect(bare.status).toBe(200);
  });

  it('keeps the write permission check ahead of the ETag check', async () => {
    const res = await request(app()).put(url).set('X-Api-Key', 'read-key').set('If-Match', '"x"').send({ content: 'nope' });
    expect(res.status).toBe(403);
  });
});
