/**
 * Issue #700: the shutdown deadline SIGKILLs receivers through
 * runner.forceKillReceivers(). A receiver detached by a hot-remove or a token
 * reload is no longer on the runner's fields while its stop() is still
 * pending, so it must stay reachable until that stop settles.
 *
 * HistoryDB and knowledge are mocked for the same node:sqlite/fts5 reason as
 * runner-disable-archive.test.ts — unrelated to the change under test.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../src/history/db', () => ({
  HistoryDB: {
    forDir: jest.fn(() => ({ insertMessage: jest.fn() })),
    forAgent: jest.fn(() => ({ insertMessage: jest.fn() })),
  },
}));

jest.mock('../../src/agent/knowledge', () => ({
  resolveSharedConfig: jest.fn(() => ({ enabled: false })),
  sharedVaultDir: jest.fn(() => '/tmp'),
  spawnArchiveReindex: jest.fn(),
}));

import { AgentRunner } from '../../src/agent/runner';
import { AgentConfig, GatewayConfig } from '../../src/types';

interface FakeReceiver {
  stop: jest.Mock<Promise<void>, []>;
  kill: jest.Mock<void, []>;
  release: () => void;
}

function fakeReceiver(): FakeReceiver {
  let release!: () => void;
  const stopped = new Promise<void>((r) => { release = r; });
  return { stop: jest.fn(() => stopped), kill: jest.fn(), release: () => release() };
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-force-kill-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeRunner(): AgentRunner {
  const workspace = path.join(tmpDir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const agent: AgentConfig = {
    id: 'test-agent', description: 'test', workspace, env: '',
    claude: { model: 'claude-opus-4-6', dangerouslySkipPermissions: false, extraFlags: [] },
  };
  const gateway: GatewayConfig = { gateway: { orchestration: false, logDir: path.join(tmpDir, 'logs'), timezone: 'UTC' }, agents: [] };
  return new AgentRunner(agent, gateway);
}

describe('AgentRunner.forceKillReceivers (issue #700)', () => {
  it('kills the attached receivers', () => {
    const runner = makeRunner();
    const telegram = fakeReceiver();
    const discord = fakeReceiver();
    (runner as any).receiver = telegram;
    (runner as any).discordReceiver = discord;

    runner.forceKillReceivers();

    expect(telegram.kill).toHaveBeenCalledTimes(1);
    expect(discord.kill).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['telegram', 'receiver', 'stopTelegramReceiver'],
    ['discord', 'discordReceiver', 'stopDiscordReceiver'],
  ] as const)('still kills a hot-removed %s receiver whose stop() is pending', async (_name, field, method) => {
    const runner = makeRunner();
    const receiver = fakeReceiver();
    (runner as any)[field] = receiver;

    runner[method]();
    expect((runner as any)[field]).toBeNull();
    runner.forceKillReceivers();
    expect(receiver.kill).toHaveBeenCalledTimes(1);

    // Once its own stop() settles it is no longer tracked.
    receiver.release();
    await new Promise((r) => setImmediate(r));
    runner.forceKillReceivers();
    expect(receiver.kill).toHaveBeenCalledTimes(1);
  });
});
