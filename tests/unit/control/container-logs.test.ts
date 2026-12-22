import express from 'express';
import request from 'supertest';
import { createAppsRouter } from '../../../src/api/apps-router';
import {
  ContainerLogs, ContainerLogsError, parseContainerLogsQuery, parseDockerLogLines, LOGS_MAX_LINE_BYTES, LOGS_MAX_TAIL, LOGS_MAX_RESPONSE_BYTES,
} from '../../../src/apps/container-logs';
import { AppRuntimeStats } from '../../../src/apps/runtime-stats';
import type { DockerRun, DockerRunResult } from '../../../src/apps/docker-run';
import type { AppEntry } from '../../../src/apps/registry';
import type { ApiKey } from '../../../src/types';

const keys: ApiKey[] = [{ key: 'admin-key', agents: '*', admin: true }, { key: 'read-key', agents: '*' }];

const ok = (stdout: string, stderr = ''): DockerRunResult => ({ stdout, stderr, status: 0, truncated: false });

interface Fake { run: DockerRun; calls: string[][] }
function fakeDocker(opts: {
  containers?: Array<[string, string]>;
  stdout?: string;
  stderr?: string;
  psFails?: boolean;
  logsThrows?: boolean;
  logsStatus?: number;
} = {}): Fake {
  const calls: string[][] = [];
  const run: DockerRun = async (args) => {
    calls.push(args);
    if (args[0] === 'ps') {
      if (opts.psFails) throw new Error('docker ps timed out after 5000ms');
      return ok((opts.containers ?? [['c-web', 'web']]).map(([id, svc]) => `${id}\t${svc}`).join('\n') + '\n');
    }
    if (args[0] === 'logs') {
      if (opts.logsThrows) throw new Error('docker logs timed out');
      if (opts.logsStatus) return { stdout: '', stderr: 'Error response from daemon: secret internals', status: opts.logsStatus, truncated: false };
      return ok(opts.stdout ?? '', opts.stderr ?? '');
    }
    throw new Error(`unexpected docker ${args.join(' ')}`);
  };
  return { run, calls };
}

const STDOUT = [
  '2026-12-15T08:59:50.100000000Z server listening on :5678',
  '2026-12-15T08:59:58.123456789Z request ok Authorization: Bearer abcdefghijklmnop',
  '',
].join('\n');
const STDERR = '2026-12-15T08:59:55.000000000Z warning: DB_PASSWORD=hunter2hunter2 is weak\n';

describe('parseContainerLogsQuery', () => {
  it('defaults and clamps tail, normalises since', () => {
    expect(parseContainerLogsQuery({})).toEqual({ tail: 200 });
    expect(parseContainerLogsQuery({ tail: '5000' }).tail).toBe(LOGS_MAX_TAIL);
    expect(parseContainerLogsQuery({ since: '2026-12-15T08:59:58.124Z' }).since).toBe('2026-12-15T08:59:58.124Z');
  });

  it.each([
    [{ tail: '0' }, 'invalid_tail'],
    [{ tail: '-1' }, 'invalid_tail'],
    [{ tail: '1e3' }, 'invalid_tail'],
    [{ since: 'yesterday' }, 'invalid_since'],
    [{ since: Buffer.from('{"t":"x","h":[]}').toString('base64url') }, 'invalid_since'],
    [{ stream: 'both' }, 'invalid_stream'],
    [{ level: 'error' }, 'unsupported_filter'],
  ])('rejects %j with %s', (q, code) => {
    expect(() => parseContainerLogsQuery(q)).toThrow(ContainerLogsError);
    try { parseContainerLogsQuery(q); } catch (e) { expect((e as ContainerLogsError).code).toBe(code); }
  });
});

describe('parseDockerLogLines', () => {
  it('splits the timestamp, keeps untimestamped lines, and caps long lines', () => {
    // Words, not one long token: a 4 KiB run of one character would be redacted as a token.
    const long = 'x '.repeat(LOGS_MAX_LINE_BYTES);
    const lines = parseDockerLogLines(`2026-12-15T08:59:50.1Z hello\nno timestamp here\n2026-12-15T08:59:51Z ${long}\n`, 'stdout');
    expect(lines[0]).toMatchObject({ ts: '2026-12-15T08:59:50.100Z', text: 'hello', stream: 'stdout' });
    expect(lines[1]).toMatchObject({ ts: null, text: 'no timestamp here' });
    expect(Buffer.byteLength(lines[2].text)).toBeLessThanOrEqual(LOGS_MAX_LINE_BYTES + 3);
    expect(lines[2].text.endsWith('…')).toBe(true);
  });

  it('never splits a multi-byte character when capping', () => {
    const thai = 'ก'.repeat(LOGS_MAX_LINE_BYTES);
    const [line] = parseDockerLogLines(`2026-12-15T08:59:50Z ${thai}\n`, 'stdout');
    expect(line.text).not.toContain('�');
  });
});

describe('ContainerLogs.tail', () => {
  it('merges stdout and stderr by time, tags the stream, redacts, and gives a follow cursor', async () => {
    const fake = fakeDocker({ stdout: STDOUT, stderr: STDERR });
    const res = await new ContainerLogs(fake.run).tail('n8n', { tail: 200 });
    expect(res.service).toBe('web');
    expect(res.redacted).toBe(true);
    expect(res.lines.map((l) => l.stream)).toEqual(['stdout', 'stderr', 'stdout']);
    const text = res.lines.map((l) => l.text).join('\n');
    expect(text).not.toContain('abcdefghijklmnop');
    expect(text).not.toContain('hunter2hunter2');
    expect(typeof res.nextSince).toBe('string');
    expect(parseContainerLogsQuery({ since: res.nextSince }).since).toBe(res.nextSince);
    expect(res.truncated).toBe(false);
    // argv only, label filter for the app, container id last
    expect(fake.calls[0]).toEqual(expect.arrayContaining(['--filter', 'label=com.docker.compose.project=n8n']));
    expect(fake.calls[1]).toEqual(['logs', '--timestamps', '--tail', '200', 'c-web']);
  });

  it('passes since through and filters by stream', async () => {
    const fake = fakeDocker({ stdout: STDOUT, stderr: STDERR });
    const res = await new ContainerLogs(fake.run).tail('n8n', { tail: 10, since: '2026-12-15T08:59:00.000Z', stream: 'stderr' });
    // Following asks for one line more than fits, to see an overflow.
    expect(fake.calls[1]).toEqual(['logs', '--timestamps', '--tail', '11', '--since', `${Date.parse('2026-12-15T08:59:00Z') / 1000}.000000000`, 'c-web']);
    expect(res.lines).toHaveLength(1);
    expect(res.lines[0].stream).toBe('stderr');
  });

  it('keeps only the newest tail lines', async () => {
    const res = await new ContainerLogs(fakeDocker({ stdout: STDOUT, stderr: STDERR }).run).tail('n8n', { tail: 1 });
    expect(res.lines).toHaveLength(1);
    expect(res.lines[0].ts).toBe('2026-12-15T08:59:58.123Z');
  });

  it('requires service when the app has several, and 404s an unknown service', async () => {
    const containers: Array<[string, string]> = [['c-web', 'web'], ['c-db', 'db']];
    await expect(new ContainerLogs(fakeDocker({ containers }).run).tail('n8n', { tail: 5 }))
      .rejects.toMatchObject({ status: 400, code: 'service_required', extra: { services: ['db', 'web'] } });
    await expect(new ContainerLogs(fakeDocker({ containers }).run).tail('n8n', { tail: 5, service: 'cache' }))
      .rejects.toMatchObject({ status: 404, code: 'service_not_found' });
    const fake = fakeDocker({ containers, stdout: STDOUT });
    const res = await new ContainerLogs(fake.run).tail('n8n', { tail: 5, service: 'db' });
    expect(res.service).toBe('db');
    expect(fake.calls[1][fake.calls[1].length - 1]).toBe('c-db');
  });

  it('answers an app with no containers with no lines and no logs call', async () => {
    const fake = fakeDocker({ containers: [] });
    const res = await new ContainerLogs(fake.run).tail('n8n', { tail: 5 });
    expect(res.lines).toEqual([]);
    expect(fake.calls).toHaveLength(1);
  });

  it('maps a missing or failing engine to 503 without echoing stderr', async () => {
    await expect(new ContainerLogs(fakeDocker({ psFails: true }).run).tail('n8n', { tail: 5 })).rejects.toMatchObject({ status: 503, code: 'logs_unavailable' });
    await expect(new ContainerLogs(fakeDocker({ logsThrows: true }).run).tail('n8n', { tail: 5 })).rejects.toMatchObject({ status: 503 });
    const err = await new ContainerLogs(fakeDocker({ logsStatus: 1 }).run).tail('n8n', { tail: 5 }).catch((e) => e);
    expect(err).toMatchObject({ status: 503 });
    expect(err.message).not.toContain('secret internals');
  });

  it('asks the runner to keep the newest output over the read cap (#724 review)', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const run: DockerRun = async (args, opts) => {
      if (args[0] === 'ps') return ok('c-web\tweb\n');
      seen.push({ ...opts });
      // What a tail-keeping runner returns when over the cap: the newest lines, truncated.
      return { stdout: '2026-12-15T08:59:59.000000000Z newest\n', stderr: '', status: 0, truncated: true };
    };
    const res = await new ContainerLogs(run).tail('n8n', { tail: 1000 });
    expect(seen[0]).toMatchObject({ keep: 'tail' });
    expect(res.truncated).toBe(true);
    expect(res.lines.map((l) => l.text)).toEqual(['newest']);
  });

  it('fails a truncated read when docker logs exits non-zero, never passing daemon text as log lines (#724 R4)', async () => {
    const run: DockerRun = async (args) => {
      if (args[0] === 'ps') return ok('c-web\tweb\n');
      return { stdout: '2026-12-15T08:59:59.000000000Z newest\n', stderr: 'Error response from daemon: secret internals\n', status: 1, truncated: true };
    };
    const err = await new ContainerLogs(run).tail('n8n', { tail: 1000 }).catch((e) => e);
    expect(err).toMatchObject({ status: 503, code: 'logs_unavailable' });
    expect(JSON.stringify(err)).not.toContain('secret internals');
    expect(err.message).not.toContain('secret internals');
  });

  it('follows without losing or repeating lines stamped in the same instant (#724 review)', async () => {
    const t = '2026-12-15T08:59:58.123456789Z';
    // Poll 1 sees two lines of instant t; poll 2 sees those again (inclusive --since) plus a third line of t and a newer one.
    const first = fakeDocker({ stdout: `${t} a\n${t} b\n` });
    const p1 = await new ContainerLogs(first.run).tail('n8n', { tail: 100 });
    expect(p1.lines.map((l) => l.text)).toEqual(['a', 'b']);
    const since = parseContainerLogsQuery({ since: p1.nextSince }).since!;
    const second = fakeDocker({ stdout: `${t} a\n${t} b\n${t} c\n2026-12-15T08:59:58.123456790Z d\n` });
    const p2 = await new ContainerLogs(second.run).tail('n8n', { tail: 100, since });
    // 100 + the 2 seen lines that come back again + 1 to see an overflow.
    expect(second.calls[1]).toEqual(['logs', '--timestamps', '--tail', '103', '--since', `${Date.parse('2026-12-15T08:59:58Z') / 1000}.123456789`, 'c-web']);
    expect(p2.lines.map((l) => l.text)).toEqual(['c', 'd']);
    // Poll 3: nothing new; the cursor is echoed.
    const third = fakeDocker({ stdout: '2026-12-15T08:59:58.123456790Z d\n' });
    const p3 = await new ContainerLogs(third.run).tail('n8n', { tail: 100, since: p2.nextSince! });
    expect(p3.lines).toEqual([]);
    expect(p3.nextSince).toBe(p2.nextSince);
  });

  it('keeps the earlier seen lines in the cursor when a poll adds another line to the same instant', async () => {
    const t = '2026-12-15T08:59:58.000000001Z';
    const p1 = await new ContainerLogs(fakeDocker({ stdout: `${t} a\n` }).run).tail('n8n', { tail: 100 });
    const p2 = await new ContainerLogs(fakeDocker({ stdout: `${t} a\n${t} b\n` }).run).tail('n8n', { tail: 100, since: p1.nextSince! });
    expect(p2.lines.map((l) => l.text)).toEqual(['b']);
    const p3 = await new ContainerLogs(fakeDocker({ stdout: `${t} a\n${t} b\n` }).run).tail('n8n', { tail: 100, since: p2.nextSince! });
    expect(p3.lines).toEqual([]);
  });

  it('keeps following beyond 64 same-instant entries, including identical redacted text', async () => {
    const t = '2026-12-15T08:59:58.000000001Z';
    const first = `${Array.from({ length: 65 }, () => `${t} token=abcdef123456\n`).join('')}`;
    const p1 = await new ContainerLogs(fakeDocker({ stdout: first }).run).tail('n8n', { tail: 100 });
    const p2 = await new ContainerLogs(fakeDocker({ stdout: `${first}${t} token=abcdef123456\n` }).run)
      .tail('n8n', { tail: 100, since: p1.nextSince! });
    expect(p2.lines.map((l) => l.text)).toEqual(['token=«redacted»']);
    const p3 = await new ContainerLogs(fakeDocker({ stdout: `${first}${t} token=abcdef123456\n` }).run)
      .tail('n8n', { tail: 100, since: p2.nextSince! });
    expect(p3.lines).toEqual([]);
  });

  it('does not replay lines when same-instant follow history exceeds the cursor cap', async () => {
    const t = '2026-12-15T08:59:58.000000001Z';
    const initial = Array.from({ length: LOGS_MAX_TAIL }, (_, i) => `${t} line ${i}\n`).join('');
    const p1 = await new ContainerLogs(fakeDocker({ stdout: initial }).run).tail('n8n', { tail: LOGS_MAX_TAIL });
    const next = `${initial}${t} overflow a\n${t} overflow b\n`;
    const p2 = await new ContainerLogs(fakeDocker({ stdout: next }).run).tail('n8n', { tail: LOGS_MAX_TAIL, since: p1.nextSince! });
    expect(p2.lines.map((l) => l.text)).toEqual(['overflow a', 'overflow b']);
    expect(p2.truncated).toBe(false);
    expect(p2.nextSince).not.toBe(p1.nextSince);
    const p3 = await new ContainerLogs(fakeDocker({ stdout: next }).run).tail('n8n', { tail: LOGS_MAX_TAIL, since: p2.nextSince! });
    expect(p3.lines).toEqual([]);
    const later = `${next}${t} overflow b\n${t} later arrival\n`;
    const p4 = await new ContainerLogs(fakeDocker({ stdout: later }).run).tail('n8n', { tail: LOGS_MAX_TAIL, since: p3.nextSince! });
    expect(p4.lines.map((l) => l.text)).toEqual(['overflow b', 'later arrival']);
    const p5 = await new ContainerLogs(fakeDocker({ stdout: later }).run).tail('n8n', { tail: LOGS_MAX_TAIL, since: p4.nextSince! });
    expect(p5.lines).toEqual([]);
  });

  it('keeps duplicate messages distinct after offset conversion and detects a missing boundary', async () => {
    const t = '2026-12-15T08:59:58.000000001Z';
    const history = Array.from({ length: LOGS_MAX_TAIL }, (_, i) => `${t} line ${i}\n`).join('');
    const first = await new ContainerLogs(fakeDocker({ stdout: history }).run).tail('n8n', { tail: LOGS_MAX_TAIL });
    const second = await new ContainerLogs(fakeDocker({ stdout: `${history}${t} duplicate\n${t} duplicate\n` }).run)
      .tail('n8n', { tail: LOGS_MAX_TAIL, since: first.nextSince! });
    expect(second.lines.map((l) => l.text)).toEqual(['duplicate', 'duplicate']);
    const third = await new ContainerLogs(fakeDocker({ stdout: `${history}${t} duplicate\n${t} duplicate\n${t} duplicate\n` }).run)
      .tail('n8n', { tail: LOGS_MAX_TAIL, since: second.nextSince! });
    expect(third.lines.map((l) => l.text)).toEqual(['duplicate']);
    await expect(new ContainerLogs(fakeDocker({ stdout: `${t} replacement\n` }).run)
      .tail('n8n', { tail: LOGS_MAX_TAIL, since: third.nextSince! }))
      .rejects.toMatchObject({ status: 503, code: 'logs_cursor_unavailable' });
    await expect(new ContainerLogs(fakeDocker({ stdout: `${history}${t} duplicate\n${t} duplicate\n${t} replacement\n` }).run)
      .tail('n8n', { tail: LOGS_MAX_TAIL, since: third.nextSince! }))
      .rejects.toMatchObject({ status: 503, code: 'logs_cursor_unavailable' });
    const capped: DockerRun = async (args) => args[0] === 'ps'
      ? ok('c-web\tweb\n')
      : { ...ok(`${history}${t} duplicate\n${t} duplicate\n${t} duplicate\n`), truncated: true };
    await expect(new ContainerLogs(capped).tail('n8n', { tail: LOGS_MAX_TAIL, since: third.nextSince! }))
      .rejects.toMatchObject({ status: 503, code: 'logs_cursor_unavailable' });
  });

  it('binds an offset cursor to its stream filter', async () => {
    const t = '2026-12-15T08:59:58.000000001Z';
    const history = Array.from({ length: LOGS_MAX_TAIL }, (_, i) => `${t} out ${i}\n`).join('');
    const first = await new ContainerLogs(fakeDocker({ stdout: history }).run)
      .tail('n8n', { tail: LOGS_MAX_TAIL, stream: 'stdout' });
    const second = await new ContainerLogs(fakeDocker({ stdout: `${history}${t} out new 1\n${t} out new 2\n` }).run)
      .tail('n8n', { tail: LOGS_MAX_TAIL, stream: 'stdout', since: first.nextSince! });
    await expect(new ContainerLogs(fakeDocker({ stdout: history }).run)
      .tail('n8n', { tail: LOGS_MAX_TAIL, stream: 'stderr', since: second.nextSince! }))
      .rejects.toMatchObject({ status: 400, code: 'invalid_since' });
  });

  it('redacts a whole line before cutting it, so the head of a token at the cut is not shown (#724 review)', async () => {
    const token = 'T0k3nAbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
    // The token starts 19 bytes before the per-line cap: cut first, only 19 chars would remain, under the 32-char rule.
    const prefix = `${'x '.repeat((LOGS_MAX_LINE_BYTES - 20) / 2)} `;
    expect(prefix.length).toBe(LOGS_MAX_LINE_BYTES - 19);
    const res = await new ContainerLogs(fakeDocker({ stdout: `2026-12-15T08:59:50.000000000Z ${prefix}${token} tail\n` }).run).tail('n8n', { tail: 10 });
    expect(res.lines).toHaveLength(1);
    expect(res.lines[0].text).not.toContain(token.slice(0, 12));
    expect(Buffer.byteLength(res.lines[0].text)).toBeLessThanOrEqual(LOGS_MAX_LINE_BYTES + 3);
    // Same through the parser used by every read.
    expect(parseDockerLogLines(`${prefix}${token}\n`, 'stdout')[0].text).not.toContain(token.slice(0, 12));
  });

  it('sets truncated when more lines than tail arrived since the follow cursor (#724 review)', async () => {
    const since = '2026-12-15T08:59:00.000Z';
    const three = ['50.1', '51.1', '52.1'].map((s, i) => `2026-12-15T08:59:${s}00000000Z line${i}`).join('\n') + '\n';
    // tail 2: docker is asked for 3 and fills it, so older lines may have been cut.
    const over = fakeDocker({ stdout: three });
    const r1 = await new ContainerLogs(over.run).tail('n8n', { tail: 2, since });
    expect(over.calls[1]).toContain('3');
    expect(r1.lines.map((l) => l.text)).toEqual(['line1', 'line2']);
    expect(r1.truncated).toBe(true);
    // tail 3: everything since the cursor fits.
    const r2 = await new ContainerLogs(fakeDocker({ stdout: three }).run).tail('n8n', { tail: 3, since });
    expect(r2.lines).toHaveLength(3);
    expect(r2.truncated).toBe(false);
    // A cursor with seen lines: those come back and are not counted as new.
    const t = '2026-12-15T08:59:52.100000000Z';
    const p1 = await new ContainerLogs(fakeDocker({ stdout: `${t} line2\n` }).run).tail('n8n', { tail: 1 });
    const r3 = await new ContainerLogs(fakeDocker({ stdout: `${t} line2\n2026-12-15T08:59:53Z line3\n` }).run).tail('n8n', { tail: 1, since: p1.nextSince! });
    expect(r3.lines.map((l) => l.text)).toEqual(['line3']);
    expect(r3.truncated).toBe(false);
    // The initial (non-follow) tail is a window, not a gap.
    const r4 = await new ContainerLogs(fakeDocker({ stdout: three }).run).tail('n8n', { tail: 3 });
    expect(r4.truncated).toBe(false);
  });

  it('flags a follow gap for one stream when the other stream filled docker\'s tail', async () => {
    // docker --tail counts both streams: newer stdout lines can push an older stderr line out.
    const stdout = '2026-12-15T08:59:51Z o1\n2026-12-15T08:59:52Z o2\n';
    const stderr = '2026-12-15T08:59:53Z e1\n';
    const res = await new ContainerLogs(fakeDocker({ stdout, stderr }).run).tail('n8n', { tail: 2, since: '2026-12-15T08:59:00.000Z', stream: 'stderr' });
    expect(res.lines.map((l) => l.text)).toEqual(['e1']);
    expect(res.truncated).toBe(true);
  });

  it('caps the response size, dropping the oldest lines first', async () => {
    const big = Array.from({ length: 200 }, (_, i) => `2026-12-15T08:59:${String(i % 60).padStart(2, '0')}.${String(i).padStart(3, '0')}Z ${'yo '.repeat(1000)}`).join('\n');
    const res = await new ContainerLogs(fakeDocker({ stdout: big }).run).tail('n8n', { tail: 1000 });
    expect(res.truncated).toBe(true);
    expect(JSON.stringify(res).length).toBeLessThanOrEqual(LOGS_MAX_RESPONSE_BYTES + 1024);
    expect(res.lines.length).toBeLessThan(200);
  });
});

describe('GET /api/v1/apps/:name/logs', () => {
  const entry = (name: string): AppEntry => ({
    name, version: '1.0.0', commit: 'a'.repeat(40), githubUrl: `https://github.com/example/${name}`, installPath: `/apps/${name}`,
    ports: [], sockets: {}, status: 'running', source: 'registry', installedAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  });
  function router(logs: ContainerLogs) {
    const registry = { list: async () => [entry('n8n')], get: async (n: string) => (n === 'n8n' ? entry('n8n') : undefined) };
    const installer = { isRestoring: () => false, getRestoreFailure: () => undefined, reconcileStatus: async (e: AppEntry) => e };
    const stats = new AppRuntimeStats({ list: async () => [], isRestoring: () => false }, async () => ok(''));
    const app = express();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use('/api', createAppsRouter(registry as any, installer as any, {} as any, keys, stats, logs));
    return app;
  }

  it('is admin only: 401 without a key, 403 for a non-admin key', async () => {
    const app = router(new ContainerLogs(fakeDocker({ stdout: STDOUT }).run));
    expect((await request(app).get('/api/v1/apps/n8n/logs')).status).toBe(401);
    expect((await request(app).get('/api/v1/apps/n8n/logs').set('X-Api-Key', 'read-key')).status).toBe(403);
  });

  it('serves redacted lines to the admin key without caching', async () => {
    const res = await request(router(new ContainerLogs(fakeDocker({ stdout: STDOUT, stderr: STDERR }).run)))
      .get('/api/v1/apps/n8n/logs?tail=50').set('X-Api-Key', 'admin-key');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({ name: 'n8n', service: 'web', redacted: true, truncated: false });
    expect(JSON.stringify(res.body)).not.toContain('hunter2hunter2');
  });

  it('404s an app that is not installed without calling docker', async () => {
    const fake = fakeDocker();
    const res = await request(router(new ContainerLogs(fake.run))).get('/api/v1/apps/nope/logs').set('X-Api-Key', 'admin-key');
    expect(res.status).toBe(404);
    expect(fake.calls).toHaveLength(0);
  });

  it('maps query and engine errors to 400/404/503 JSON', async () => {
    const two = fakeDocker({ containers: [['c-web', 'web'], ['c-db', 'db']] });
    const app = router(new ContainerLogs(two.run));
    const bad = await request(app).get('/api/v1/apps/n8n/logs?tail=abc').set('X-Api-Key', 'admin-key');
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('invalid_tail');
    const level = await request(app).get('/api/v1/apps/n8n/logs?level=error').set('X-Api-Key', 'admin-key');
    expect(level.body.error).toBe('unsupported_filter');
    const needSvc = await request(app).get('/api/v1/apps/n8n/logs').set('X-Api-Key', 'admin-key');
    expect(needSvc.status).toBe(400);
    expect(needSvc.body).toMatchObject({ error: 'service_required', services: ['db', 'web'] });
    const down = await request(router(new ContainerLogs(fakeDocker({ psFails: true }).run))).get('/api/v1/apps/n8n/logs').set('X-Api-Key', 'admin-key');
    expect(down.status).toBe(503);
    expect(down.body.error).toBe('logs_unavailable');
  });
});


it('redacts a multi-line credential before capping container lines, preserving timestamps (#726)', () => {
  const t = '2026-12-15T08:59:58.000000001Z';
  const lines = parseDockerLogLines(`${t} Cookie: "first-part\n${t} second-part"\n${t} visible\n`, 'stdout');
  expect(lines).toHaveLength(3);
  expect(lines.every(line => line.ts === '2026-12-15T08:59:58.000Z')).toBe(true);
  expect(JSON.stringify(lines.map(line => line.text))).not.toContain('second-part');
  expect(lines[2].text).toBe('visible');
});
