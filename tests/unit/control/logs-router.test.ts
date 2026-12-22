import express from 'express';
import request from 'supertest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  createLogsRouter, GatewayLogReader, parseLogQuery, LogQueryError, toEntry, LOG_QUERY_MAX_TAIL, LOG_QUERY_MAX_RESPONSE_BYTES,
} from '../../../src/api/logs-router';
import type { ApiKey } from '../../../src/types';

const keys: ApiKey[] = [
  { key: 'admin-key', agents: '*', admin: true },
  { key: 'read-key', agents: '*' },
  { key: 'scoped-key', agents: ['alpha'], write: true },
];

function rec(i: number, level = 'info', extra: Record<string, unknown> = {}): string {
  const ts = new Date(Date.parse('2026-12-15T08:00:00Z') + i * 1000).toISOString();
  return JSON.stringify({ ts, agentId: 'gateway', level, message: `event ${i}`, ...extra });
}

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-logs-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function write(name: string, lines: string[]): void {
  fs.writeFileSync(path.join(dir, name), lines.map((l) => `${l}\n`).join(''));
}
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, k) => from + k);

describe('parseLogQuery', () => {
  it('defaults to the gateway stream and resolves configured agents only', () => {
    expect(parseLogQuery({}, [])).toMatchObject({ source: 'gateway', stream: 'gateway', tail: 200 });
    expect(parseLogQuery({ source: 'agent:alpha' }, ['alpha'])).toMatchObject({ stream: 'alpha' });
    expect(() => parseLogQuery({ source: 'agent:../../etc/passwd' }, ['alpha'])).toThrow(LogQueryError);
    expect(() => parseLogQuery({ source: 'agent:beta' }, ['alpha'])).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => parseLogQuery({ source: 'alpha:session:123' }, ['alpha'])).toThrow(expect.objectContaining({ status: 400 }));
  });

  it('validates and clamps the other parameters', () => {
    expect(parseLogQuery({ tail: '99999' }, []).tail).toBe(LOG_QUERY_MAX_TAIL);
    for (const q of [{ tail: '0' }, { level: 'verbose' }, { since: 'later' }, { before: 'not-a-cursor' }, { q: 'x'.repeat(201) }]) {
      expect(() => parseLogQuery(q, [])).toThrow(expect.objectContaining({ status: 400 }));
    }
  });
});

describe('toEntry', () => {
  it('redacts the message and credential-named fields at any depth', () => {
    const e = toEntry(JSON.stringify({
      ts: '2026-12-15T08:00:00Z', level: 'warn', message: 'auth failed Authorization: Basic dXNlcjpwYXNz',
      data: { botToken: '123:abc', nested: { apiKey: 'k', url: 'https://user:pw@example.com/x', 'Set-Cookie': 's=1' }, list: ['Bearer abcdefghij'] },
    }));
    expect(e).toMatchObject({ ts: '2026-12-15T08:00:00.000Z', level: 'warn' });
    const s = JSON.stringify(e);
    for (const secret of ['dXNlcjpwYXNz', '123:abc', '"k"', 'user:pw', 's=1', 'abcdefghij']) expect(s).not.toContain(secret);
  });

  it('keeps a line that is not a record as a redacted message', () => {
    expect(toEntry('plain text token=abcdef123456')).toEqual({ ts: null, level: null, message: 'plain text token=«redacted»' });
  });
});

describe('GatewayLogReader', () => {
  it('returns the newest tail entries oldest first, with a cursor that pages back to the start', async () => {
    write('gateway.log', range(0, 10).map((i) => rec(i)));
    const reader = new GatewayLogReader(dir, () => 3);
    const first = await reader.read(parseLogQuery({ tail: '4' }, []));
    expect(first.entries.map((e) => e.message)).toEqual(['event 6', 'event 7', 'event 8', 'event 9']);
    expect(parseLogQuery({ since: first.nextSince }, []).after).toMatchObject({ ino: fs.statSync(path.join(dir, 'gateway.log')).ino, offset: fs.statSync(path.join(dir, 'gateway.log')).size });
    expect(first.nextBefore).toBeTruthy();
    const seen = [...first.entries];
    let cursor = first.nextBefore;
    while (cursor) {
      const page = await reader.read(parseLogQuery({ tail: '4', before: cursor }, []));
      seen.unshift(...page.entries);
      cursor = page.nextBefore;
    }
    expect(seen.map((e) => e.message)).toEqual(range(0, 10).map((i) => `event ${i}`));
  });

  it('reads across rotated generations, and a cursor survives a rotation', async () => {
    write('gateway.log.2', range(0, 3).map((i) => rec(i)));
    write('gateway.log.1', range(3, 6).map((i) => rec(i)));
    write('gateway.log', range(6, 9).map((i) => rec(i)));
    const reader = new GatewayLogReader(dir, () => 3);
    const all = await reader.read(parseLogQuery({ tail: '100' }, []));
    expect(all.entries.map((e) => e.message)).toEqual(range(0, 9).map((i) => `event ${i}`));
    expect(all.nextBefore).toBeNull();

    const page = await reader.read(parseLogQuery({ tail: '4' }, []));
    expect(page.entries.map((e) => e.message)).toEqual(['event 5', 'event 6', 'event 7', 'event 8']);
    // Rotate by rename, as src/logger.ts does, then continue from the cursor.
    fs.renameSync(path.join(dir, 'gateway.log.2'), path.join(dir, 'gateway.log.3'));
    fs.renameSync(path.join(dir, 'gateway.log.1'), path.join(dir, 'gateway.log.2'));
    fs.renameSync(path.join(dir, 'gateway.log'), path.join(dir, 'gateway.log.1'));
    write('gateway.log', [rec(9)]);
    const next = await reader.read(parseLogQuery({ tail: '100', before: page.nextBefore! }, []));
    expect(next.entries.map((e) => e.message)).toEqual(range(0, 5).map((i) => `event ${i}`));
  });

  it('returns nothing older once the cursor generation has been deleted', async () => {
    write('gateway.log', range(0, 5).map((i) => rec(i)));
    const reader = new GatewayLogReader(dir, () => 0);
    const page = await reader.read(parseLogQuery({ tail: '2' }, []));
    fs.rmSync(path.join(dir, 'gateway.log'));
    write('gateway.log', [rec(9)]);
    const next = await reader.read(parseLogQuery({ tail: '2', before: page.nextBefore! }, []));
    expect(next).toMatchObject({ entries: [], nextBefore: null });
  });

  it('filters by minimum level and by text after redaction', async () => {
    write('gateway.log', [rec(0, 'debug'), rec(1, 'warn'), rec(2, 'error', { data: { password: 'needle' } }), rec(3, 'info', { message: 'needle here' })]);
    const reader = new GatewayLogReader(dir, () => 0);
    expect((await reader.read(parseLogQuery({ level: 'warn' }, []))).entries.map((e) => e.level)).toEqual(['warn', 'error']);
    // The password value is redacted before matching, so it cannot be searched for.
    expect((await reader.read(parseLogQuery({ q: 'NEEDLE' }, []))).entries.map((e) => e.message)).toEqual(['needle here']);
  });

  it('follows with since: only newer entries, and flags a gap when more arrived than fit', async () => {
    write('gateway.log', range(0, 10).map((i) => rec(i)));
    const reader = new GatewayLogReader(dir, () => 0);
    const since = '2026-12-15T08:00:07.000Z';
    const res = await reader.read(parseLogQuery({ since }, []));
    expect(res.entries.map((e) => e.message)).toEqual(['event 7', 'event 8', 'event 9']);
    expect(res.truncated).toBe(false);
    const exact = await reader.read(parseLogQuery({ since, tail: '3' }, []));
    expect(exact.truncated).toBe(false);
    const gap = await reader.read(parseLogQuery({ since, tail: '2' }, []));
    expect(gap.entries.map((e) => e.message)).toEqual(['event 8', 'event 9']);
    expect(gap.truncated).toBe(true);
    const idle = await reader.read(parseLogQuery({ since: '2026-12-16T00:00:00.000Z' }, []));
    expect(idle).toMatchObject({ entries: [], truncated: false });
    expect(idle.nextSince).toBe(res.nextSince);
  });

  it('follows by cursor without losing or repeating lines written in the same millisecond (#724 review)', async () => {
    const same = (n: number) => JSON.stringify({ ts: '2026-12-15T08:00:00.123Z', level: 'info', message: `same-ms ${n}` });
    write('gateway.log', [same(0), same(1)]);
    const reader = new GatewayLogReader(dir, () => 0);
    const first = await reader.read(parseLogQuery({ since: '2026-12-15T08:00:00.123Z' }, []));
    expect(first.entries.map((e) => e.message)).toEqual(['same-ms 0', 'same-ms 1']);
    fs.appendFileSync(path.join(dir, 'gateway.log'), `${same(2)}\n${same(3)}\n`);
    const second = await reader.read(parseLogQuery({ since: first.nextSince! }, []));
    expect(second.entries.map((e) => e.message)).toEqual(['same-ms 2', 'same-ms 3']);
    expect(second.truncated).toBe(false);
    const third = await reader.read(parseLogQuery({ since: second.nextSince! }, []));
    expect(third).toMatchObject({ entries: [], truncated: false, nextSince: second.nextSince });
  });

  it('resumes follow after a tail cap without skipping pending entries', async () => {
    write('gateway.log', [rec(0)]);
    const reader=new GatewayLogReader(dir,()=>0);
    const initial=await reader.read(parseLogQuery({},[]));
    fs.appendFileSync(path.join(dir,'gateway.log'),range(1,6).map(i=>`${rec(i)}\n`).join(''));
    const seen:number[]=[];
    let since=initial.nextSince!;
    for(let i=0;i<3;i++) {
      const page=await reader.read(parseLogQuery({since,tail:'2'},[]));
      seen.push(...page.entries.map(e=>Number(e.message.slice(6))));
      since=page.nextSince!;
    }
    expect(seen).toEqual(range(1,6));
  });

  it('resumes follow after the response byte cap', async () => {
    write('gateway.log',[rec(0)]);
    const reader=new GatewayLogReader(dir,()=>0);
    const initial=await reader.read(parseLogQuery({},[]));
    fs.appendFileSync(path.join(dir,'gateway.log'),range(1,12).map(i=>`${rec(i,'info',{message:`event ${i} ${'x'.repeat(32000)}`})}\n`).join(''));
    const seen:number[]=[];
    let since=initial.nextSince!;
    for(let i=0;i<4;i++) {
      const page=await reader.read(parseLogQuery({since,tail:'1000'},[]));
      seen.push(...page.entries.map(e=>Number(e.message.match(/^event (\d+)/)![1])));
      since=page.nextSince!;
    }
    expect(seen).toEqual(range(1,12));
  });

  it('resumes after the scan cap without losing a later matching line', async () => {
    write('gateway.log',[rec(0)]);
    const reader=new GatewayLogReader(dir,()=>0);
    const initial=await reader.read(parseLogQuery({},[]));
    const pad='x'.repeat(60*1024);
    fs.appendFileSync(path.join(dir,'gateway.log'),range(1,151).map(i=>`${rec(i,'info',{message:i===150?'needle':pad})}\n`).join(''));
    const first=await reader.read(parseLogQuery({since:initial.nextSince!,q:'needle'},[]));
    expect(first.entries).toEqual([]);
    expect(first.truncated).toBe(true);
    const second=await reader.read(parseLogQuery({since:first.nextSince!,q:'needle'},[]));
    expect(second.entries.map(e=>e.message)).toEqual(['needle']);
  });

  it('moves a follow cursor through a single line larger than the scan budget', async () => {
    write('gateway.log', [rec(0)]);
    const reader = new GatewayLogReader(dir, () => 0);
    const initial = await reader.read(parseLogQuery({}, []));
    fs.appendFileSync(path.join(dir, 'gateway.log'), `${'x'.repeat(9 * 1024 * 1024)}\n${rec(1)}\n`);
    const first = await reader.read(parseLogQuery({ since: initial.nextSince! }, []));
    expect(first.truncated).toBe(true);
    expect(first.nextSince).not.toBe(initial.nextSince);
    const second = await reader.read(parseLogQuery({ since: first.nextSince! }, []));
    expect(second.entries.map((e) => e.message)).toEqual(['«line over 65536 bytes omitted»', 'event 1']);
    const idle = await reader.read(parseLogQuery({ since: second.nextSince! }, []));
    expect(idle.entries).toEqual([]);
  });

  it('waits for the newline of an oversized line across polls', async () => {
    write('gateway.log', [rec(0)]);
    const reader = new GatewayLogReader(dir, () => 0);
    const initial = await reader.read(parseLogQuery({}, []));
    fs.appendFileSync(path.join(dir, 'gateway.log'), 'x'.repeat(9 * 1024 * 1024));
    const first = await reader.read(parseLogQuery({ since: initial.nextSince! }, []));
    const pending = await reader.read(parseLogQuery({ since: first.nextSince! }, []));
    expect(pending.entries).toEqual([]);
    fs.appendFileSync(path.join(dir, 'gateway.log'), `\n${rec(1)}\n`);
    const complete = await reader.read(parseLogQuery({ since: pending.nextSince! }, []));
    expect(complete.entries.map((e) => e.message)).toEqual(['«line over 65536 bytes omitted»', 'event 1']);
  });

  it('resumes a capped follow across a rotated generation', async () => {
    write('gateway.log',[rec(0)]);
    const reader=new GatewayLogReader(dir,()=>1);
    const initial=await reader.read(parseLogQuery({},[]));
    fs.appendFileSync(path.join(dir,'gateway.log'),`${rec(1)}\n${rec(2)}\n`);
    fs.renameSync(path.join(dir,'gateway.log'),path.join(dir,'gateway.log.1'));
    write('gateway.log',[rec(3),rec(4)]);
    const first=await reader.read(parseLogQuery({since:initial.nextSince!,tail:'2'},[]));
    const second=await reader.read(parseLogQuery({since:first.nextSince!,tail:'2'},[]));
    expect([...first.entries,...second.entries].map(e=>e.message)).toEqual(range(1,5).map(i=>`event ${i}`));
  });

  it('follows a cursor across a rotation, and flags a gap once its file is gone', async () => {
    write('gateway.log', range(0, 3).map((i) => rec(i)));
    const reader = new GatewayLogReader(dir, () => 1);
    const first = await reader.read(parseLogQuery({}, []));
    fs.appendFileSync(path.join(dir, 'gateway.log'), `${rec(3)}\n`);
    fs.renameSync(path.join(dir, 'gateway.log'), path.join(dir, 'gateway.log.1'));
    write('gateway.log', [rec(4)]);
    const next = await reader.read(parseLogQuery({ since: first.nextSince! }, []));
    expect(next.entries.map((e) => e.message)).toEqual(['event 3', 'event 4']);
    expect(next.truncated).toBe(false);
    // Two more rotations delete the cursor's file (maxFiles 1): what was in between is lost, and said so.
    fs.renameSync(path.join(dir, 'gateway.log'), path.join(dir, 'gateway.log.1'));
    write('gateway.log', [rec(5)]);
    fs.renameSync(path.join(dir, 'gateway.log'), path.join(dir, 'gateway.log.1'));
    write('gateway.log', [rec(6)]);
    const lost = await reader.read(parseLogQuery({ since: next.nextSince! }, []));
    expect(lost.entries.map((e) => e.message)).toEqual(['event 5', 'event 6']);
    expect(lost.truncated).toBe(true);
  });

  it('does not mistake a new file that reused the inode number for the cursor file', async () => {
    write('gateway.log', range(0, 4).map((i) => rec(i)));
    const reader = new GatewayLogReader(dir, () => 0);
    const st = fs.statSync(path.join(dir, 'gateway.log'));
    // A cursor for the same inode but another file (other first bytes), as after delete + recreate.
    const reused = Buffer.from(JSON.stringify({ i: st.ino, h: 'AAAAAAAAAAAAAAAA', n: 64, o: 10 })).toString('base64url');
    const follow = await reader.read(parseLogQuery({ since: reused }, []));
    expect(follow.entries.map((e) => e.message)).toEqual(range(0, 4).map((i) => `event ${i}`));
    expect(follow.truncated).toBe(true);
    // An offset past the end of the file cannot name it either.
    const past = Buffer.from(JSON.stringify({ i: st.ino, o: st.size + 100 })).toString('base64url');
    expect((await reader.read(parseLogQuery({ since: past }, []))).truncated).toBe(true);
    expect(await reader.read(parseLogQuery({ before: reused }, []))).toMatchObject({ entries: [], nextBefore: null });
  });

  it('keeps a follow cursor valid when the reported birth time changes on every write (no statx) (#724 review)', async () => {
    // Without statx, Node reports ctime as birthtimeMs, so it moves with every append.
    write('gateway.log', range(0, 2).map((i) => rec(i)));
    const realOpen = fs.promises.open;
    let tick = 0;
    const spy = jest.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      const realStat = handle.stat.bind(handle);
      handle.stat = (async (opts?: fs.StatOptions) => {
        const st = (await realStat(opts as fs.StatOptions & { bigint?: false })) as fs.Stats;
        st.birthtimeMs = st.ctimeMs + ++tick;
        return st;
      }) as typeof handle.stat;
      return handle;
    });
    try {
      const reader = new GatewayLogReader(dir, () => 0);
      const first = await reader.read(parseLogQuery({}, []));
      fs.appendFileSync(path.join(dir, 'gateway.log'), `${rec(2)}\n`);
      const next = await reader.read(parseLogQuery({ since: first.nextSince! }, []));
      expect(next.entries.map((e) => e.message)).toEqual(['event 2']);
      expect(next.truncated).toBe(false);
      const idle = await reader.read(parseLogQuery({ since: next.nextSince! }, []));
      expect(idle).toMatchObject({ entries: [], truncated: false });
      // Paging back with nextBefore works the same way.
      const page = await reader.read(parseLogQuery({ tail: '1' }, []));
      const older = await reader.read(parseLogQuery({ tail: '1', before: page.nextBefore! }, []));
      expect(older.entries.map((e) => e.message)).toEqual(['event 1']);
    } finally {
      spy.mockRestore();
    }
  });

  it('fails with an error, not an empty page, when a log file cannot be opened for a reason other than ENOENT', async () => {
    write('gateway.log', [rec(0)]);
    const realOpen = fs.promises.open;
    const spy = jest.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof realOpen>) => {
      if (String(args[0]).endsWith('gateway.log')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return realOpen(...args);
    });
    try {
      await expect(new GatewayLogReader(dir, () => 3).read(parseLogQuery({}, []))).rejects.toMatchObject({ code: 'EACCES' });
      const a = express();
      a.use('/api', createLogsRouter(keys, new GatewayLogReader(dir, () => 3), () => []));
      const res = await request(a).get('/api/v1/logs').set('X-Api-Key', 'admin-key');
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'logs_failed' });
    } finally {
      spy.mockRestore();
    }
  });

  it('never returns a half-written last line, and returns it once complete', async () => {
    const full = rec(1);
    fs.writeFileSync(path.join(dir, 'gateway.log'), `${rec(0)}\n${full.slice(0, 20)}`);
    const reader = new GatewayLogReader(dir, () => 0);
    const first = await reader.read(parseLogQuery({}, []));
    expect(first.entries.map((e) => e.message)).toEqual(['event 0']);
    fs.appendFileSync(path.join(dir, 'gateway.log'), `${full.slice(20)}\n`);
    const next = await reader.read(parseLogQuery({ since: first.nextSince! }, []));
    expect(next.entries.map((e) => e.message)).toEqual(['event 1']);
  });

  it('retakes the snapshot when the log rotates mid-request, so no line is from the wrong file or blank (#724 review)', async () => {
    write('gateway.log.1', range(0, 3).map((i) => rec(i)));
    write('gateway.log', range(3, 6).map((i) => rec(i)));
    const reader = new GatewayLogReader(dir, () => 2);
    const realOpen = fs.promises.open;
    let rotated = false;
    const spy = jest.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      if (!rotated && String(args[0]).endsWith('gateway.log')) {
        // Rotate right after the newest file was opened, before the older names are.
        rotated = true;
        fs.renameSync(path.join(dir, 'gateway.log.1'), path.join(dir, 'gateway.log.2'));
        fs.renameSync(path.join(dir, 'gateway.log'), path.join(dir, 'gateway.log.1'));
        write('gateway.log', [rec(6)]);
      }
      return handle;
    });
    try {
      const res = await reader.read(parseLogQuery({ tail: '100' }, []));
      expect(rotated).toBe(true);
      expect(res.entries.map((e) => e.message)).toEqual(range(0, 7).map((i) => `event ${i}`));
    } finally {
      spy.mockRestore();
    }
  });

  it('answers a missing file with an empty page', async () => {
    const res = await new GatewayLogReader(dir, () => 3).read(parseLogQuery({ source: 'agent:alpha' }, ['alpha']));
    expect(res).toMatchObject({ source: 'agent:alpha', entries: [], nextBefore: null, nextSince: null });
  });

  it('caps the response size and leaves a cursor for the rest', async () => {
    write('gateway.log', range(0, 400).map((i) => rec(i, 'info', { message: `event ${i} ${'pad '.repeat(400)}` })));
    const res = await new GatewayLogReader(dir, () => 0).read(parseLogQuery({ tail: '1000' }, []));
    expect(res.truncated).toBe(true);
    expect(res.entries.length).toBeLessThan(400);
    expect(Buffer.byteLength(JSON.stringify(res.entries))).toBeLessThanOrEqual(LOG_QUERY_MAX_RESPONSE_BYTES + 1024);
    expect(res.nextBefore).toBeTruthy();
    expect(res.entries[res.entries.length - 1].message.startsWith('event 399 ')).toBe(true);
  });

  it.each([8 * 1024 * 1024 + 10, 9 * 1024 * 1024, 17 * 1024 * 1024])('pages backwards through a %i-byte line without repeating cursors or exposing fragments', async (bytes) => {
    write('gateway.log', [rec(0), 'x'.repeat(bytes), rec(1)]);
    const reader = new GatewayLogReader(dir, () => 1);
    const seen: string[] = [];
    const cursors = new Set<string>();
    let before: string | null = null;
    for (let page = 0; page < 5; page++) {
      const result = await reader.read(parseLogQuery(before ? { before } : {}, []));
      seen.unshift(...result.entries.map((entry) => entry.message));
      before = result.nextBefore;
      if (!before) break;
      expect(result.truncated).toBe(true);
      expect(cursors.has(before)).toBe(false);
      cursors.add(before);
      // The cursor also survives the generation being renamed between pages.
      if (page === 0) fs.renameSync(path.join(dir, 'gateway.log'), path.join(dir, 'gateway.log.1'));
    }
    expect(before).toBeNull();
    expect(seen).toEqual(['event 0', '«line over 65536 bytes omitted»', 'event 1']);
  });

  it('replaces an oversized line with a placeholder instead of reading it', async () => {
    write('gateway.log', [rec(0), 'z '.repeat(40 * 1024), rec(1)]);
    const res = await new GatewayLogReader(dir, () => 0).read(parseLogQuery({}, []));
    expect(res.entries.map((e) => e.message)).toEqual(['event 0', '«line over 65536 bytes omitted»', 'event 1']);
  });
});

describe('GET /api/v1/logs', () => {
  function app() {
    write('gateway.log', [rec(0), rec(1, 'warn')]);
    write('alpha.log', [JSON.stringify({ ts: '2026-12-15T08:00:00Z', agentId: 'alpha', level: 'info', message: 'hi TELEGRAM_BOT_TOKEN=123:secret' })]);
    const a = express();
    a.use('/api', createLogsRouter(keys, new GatewayLogReader(dir, () => 3), () => ['alpha']));
    a.get('/api/other', (_req, res) => { res.json({ ok: true }); });
    return a;
  }

  it('is admin only', async () => {
    const a = app();
    expect((await request(a).get('/api/v1/logs')).status).toBe(401);
    expect((await request(a).get('/api/v1/logs').set('X-Api-Key', 'read-key')).status).toBe(403);
    expect((await request(a).get('/api/v1/logs?source=agent:alpha').set('X-Api-Key', 'scoped-key')).status).toBe(403);
  });

  it('serves gateway and agent sources, redacted and uncached', async () => {
    const a = app();
    const gw = await request(a).get('/api/v1/logs?level=warn').set('X-Api-Key', 'admin-key');
    expect(gw.status).toBe(200);
    expect(gw.headers['cache-control']).toBe('no-store');
    expect(gw.body).toMatchObject({ source: 'gateway', redacted: true, entries: [{ level: 'warn', message: 'event 1' }] });
    const agent = await request(a).get('/api/v1/logs?source=agent:alpha').set('X-Api-Key', 'admin-key');
    expect(agent.body.entries[0].message).toBe('hi TELEGRAM_BOT_TOKEN=«redacted»');
  });

  it('maps bad input to 400 and unknown agents to 404', async () => {
    const a = app();
    expect((await request(a).get('/api/v1/logs?source=agent:ghost').set('X-Api-Key', 'admin-key')).status).toBe(404);
    expect((await request(a).get('/api/v1/logs?source=../../x').set('X-Api-Key', 'admin-key')).body.error).toBe('invalid_source');
    expect((await request(a).get('/api/v1/logs?tail=-5').set('X-Api-Key', 'admin-key')).body.error).toBe('invalid_tail');
  });

  it('only guards /v1/logs, never other /api routes', async () => {
    expect((await request(app()).get('/api/other')).status).toBe(200);
  });
});


it('redacts multi-line credential values in JSON log messages and data (#726)', () => {
  const value = 'Cookie: "first-part\nsecond-part"\nnext: visible';
  const entry = toEntry(JSON.stringify({ message: value, data: { detail: value } }));
  expect(JSON.stringify(entry)).not.toContain('second-part');
  expect(entry.message).toContain('next: visible');
});
