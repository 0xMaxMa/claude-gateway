/**
 * Stand-in for the gateway entry point used by
 * tests/integration/shutdown-deadline.test.ts (issue #700).
 *
 * Its teardown never settles — like the runner whose stop() hung in production —
 * so only the shutdown deadline can end the process. The deadline's onTimeout
 * must SIGKILL the supervised child so it does not outlive the forced exit.
 */
import { spawn } from 'child_process';
import { registerShutdownSignals } from '../../src/shutdown-signals';

const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], {
  stdio: 'ignore',
});

registerShutdownSignals({
  run: (signal) => {
    process.stdout.write(`SHUTDOWN ${signal}\n`);
    return new Promise<void>(() => {});
  },
  // Passed directly (not via the env resolver) so the pre-fix module, which
  // ignores the option, fails this test by hanging rather than by crashing.
  timeoutMs: Number(process.env.HARNESS_SHUTDOWN_TIMEOUT_MS),
  onTimeout: () => {
    process.stdout.write('DEADLINE\n');
    child.kill('SIGKILL');
  },
});

// Only after the handler is installed: the test sends SIGTERM as soon as it sees this.
process.stdout.write(`CHILD ${child.pid}\n`);

setInterval(() => {}, 1000);
