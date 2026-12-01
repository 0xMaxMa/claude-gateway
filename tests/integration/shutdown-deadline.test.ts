import { spawn, ChildProcess } from 'child_process';
import * as path from 'path';

/**
 * End-to-end proof for issue #700: a teardown step that never settles used to
 * keep the gateway alive (and deaf) forever, so systemd's `Restart=always`
 * never fired. With the deadline the real process exits non-zero and its
 * SIGTERM-ignoring child is SIGKILLed instead of orphaned.
 */

const HARNESS = path.join(__dirname, '..', 'fixtures', 'shutdown-hang-harness.ts');
const TS_NODE = require.resolve('ts-node/register');

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(label: string, predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for: ${label}`);
}

describe('shutdown deadline (issue #700)', () => {
  let harness: ChildProcess | null = null;
  let childPid: number | null = null;

  afterEach(() => {
    for (const pid of [childPid, harness?.pid]) {
      if (pid && isAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
    harness = null;
    childPid = null;
  });

  it('I-DL-700: a hung teardown still exits 1 and SIGKILLs the child', async () => {
    let stdout = '';
    let exitCode: number | null | undefined;

    harness = spawn(process.execPath, ['-r', TS_NODE, HARNESS], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TS_NODE_TRANSPILE_ONLY: 'true', HARNESS_SHUTDOWN_TIMEOUT_MS: '1000' },
    });
    harness.stdout!.on('data', (d: Buffer) => { stdout += d.toString(); });
    harness.on('exit', (code) => { exitCode = code; });

    await waitUntil('harness to report its child pid', () => /CHILD \d+/.test(stdout));
    childPid = Number(/CHILD (\d+)/.exec(stdout)![1]);

    const signalledAt = Date.now();
    process.kill(harness.pid!, 'SIGTERM');

    await waitUntil('harness to exit', () => exitCode !== undefined, 10_000);
    expect(Date.now() - signalledAt).toBeGreaterThanOrEqual(900);
    expect(exitCode).toBe(1);
    expect(stdout).toContain('SHUTDOWN SIGTERM');
    expect(stdout).toContain('DEADLINE');
    await waitUntil('child to be reaped', () => !isAlive(childPid!));
  }, 40_000);
});
