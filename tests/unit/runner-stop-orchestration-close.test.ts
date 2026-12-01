/**
 * Issue #700: a throw from orchestration.close() inside runner.stop() used to
 * skip the receiver and session teardown, so the gateway exited 0 with their
 * children still running.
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

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-stop-orch-'));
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

describe('AgentRunner.stop() when orchestration.close() throws (issue #700)', () => {
  it('still stops the receivers and sessions, and resolves', async () => {
    const runner = makeRunner();
    const receiver = { stop: jest.fn(async () => {}) };
    const discord = { stop: jest.fn(async () => {}) };
    const session = { stop: jest.fn(async () => {}) };
    (runner as any).orchestrationStarting = Promise.resolve({ close: () => Promise.reject(new Error('close failed')) });
    (runner as any).receiver = receiver;
    (runner as any).discordReceiver = discord;
    (runner as any).sessions.set('chat', session);

    await expect(runner.stop()).resolves.toBeUndefined();

    expect(receiver.stop).toHaveBeenCalledTimes(1);
    expect(discord.stop).toHaveBeenCalledTimes(1);
    expect(session.stop).toHaveBeenCalledTimes(1);
    expect(runner.stopPhase).toBeNull();
  });
});
