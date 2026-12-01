/**
 * Issue #700: when the shutdown deadline fires, every session CLI must die and
 * its secret-bearing session directory must go, whether the session is idle
 * (some earlier shutdown step hung, so runner.stop() never ran) or its own
 * stop() is still inside the SIGTERM grace.
 */
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../src/session/claude-bin', () => ({
  ...jest.requireActual('../../src/session/claude-bin'),
  resolveClaudeBin: () => ({ bin: 'claude', source: 'PATH', searched: [] }),
}));

const children: any[] = [];
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  spawn: jest.fn(() => {
    const proc = new EventEmitter() as any;
    proc.stdin = { writable: true, write: jest.fn(), end: jest.fn() };
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.pid = 54321;
    proc.exitCode = null;
    proc.signalCode = null;
    // Ignores SIGTERM like a wedged CLI; only SIGKILL ends it.
    proc.kill = jest.fn((signal?: string) => {
      if (signal === 'SIGKILL') process.nextTick(() => { proc.signalCode = 'SIGKILL'; proc.emit('exit', null, 'SIGKILL'); });
      return true;
    });
    children.push(proc);
    return proc;
  }),
}));

import { SessionProcess } from '../../src/session/process';
import { SessionStore } from '../../src/session/store';
import { forceKillTracked } from '../../src/utils/stop-child';
import { AgentConfig, GatewayConfig } from '../../src/types';

let tmpDir: string;
let workspace: string;
const sessions: SessionProcess[] = [];
const gateway: GatewayConfig = { gateway: { logDir: '/tmp/logs', timezone: 'UTC' }, agents: [] };

function session(id: string): SessionProcess {
  const agent: AgentConfig = {
    id: 'force-kill-bot', description: 'test', workspace, env: '',
    telegram: { botToken: 'secret-bot-token' },
    claude: { model: 'claude-opus-4-6', dangerouslySkipPermissions: false, extraFlags: [] },
  };
  const sp = new SessionProcess(id, 'telegram', agent, gateway, new SessionStore(path.join(tmpDir, 'logs')), '111');
  sessions.push(sp);
  return sp;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-force-kill-'));
  workspace = path.join(tmpDir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  children.length = 0;
});

afterEach(async () => {
  forceKillTracked(() => {});
  await Promise.all(sessions.splice(0).map((sp) => sp.stop()));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const sessionDir = (id: string) => path.join(workspace, '.sessions', id);

describe('session force-kill on the shutdown deadline (issue #700)', () => {
  it('SIGKILLs an idle session whose runner never reached stop(), and wipes its secrets', async () => {
    const sp = session('s-idle');
    await sp.start();
    expect(fs.existsSync(sessionDir('s-idle'))).toBe(true);

    forceKillTracked();

    expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');
    expect(fs.existsSync(sessionDir('s-idle'))).toBe(false);
  });

  it('SIGKILLs a session still inside its stop() grace, and wipes its secrets', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const sp = session('s-stopping');
      await sp.start();
      const stopped = sp.stop();
      await jest.advanceTimersByTimeAsync(0);
      expect(children[0].kill).toHaveBeenCalledWith('SIGTERM');
      expect(children[0].kill).not.toHaveBeenCalledWith('SIGKILL');

      forceKillTracked();

      expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');
      expect(fs.existsSync(sessionDir('s-stopping'))).toBe(false);
      await stopped;
    } finally {
      jest.useRealTimers();
    }
  });

  it('a session whose stop() finished is no longer tracked', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const sp = session('s-done');
      await sp.start();
      const stopped = sp.stop();
      await jest.advanceTimersByTimeAsync(10_000);
      await stopped;
    } finally {
      jest.useRealTimers();
    }
    children[0].kill.mockClear();
    expect(forceKillTracked()).toBe(0);
    expect(children[0].kill).not.toHaveBeenCalled();
  });
});

describe('forceKillTracked', () => {
  it('one failing kill does not skip the rest', () => {
    const { trackForceKill } = jest.requireActual('../../src/utils/stop-child');
    const ran: string[] = [];
    const errors: unknown[] = [];
    const a = trackForceKill(() => { ran.push('a'); throw new Error('boom'); });
    const b = trackForceKill(() => { ran.push('b'); });
    forceKillTracked((err) => errors.push(err));
    a(); b();
    expect(ran).toEqual(['a', 'b']);
    expect(errors).toHaveLength(1);
  });
});
