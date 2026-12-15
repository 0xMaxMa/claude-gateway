import { spawn } from 'child_process';

/**
 * Bounded, read-only `docker` CLI runner for the polled `/control` read routes
 * (container stats and container logs).
 *
 * The installer's own async spawn buffers everything a child prints, which is
 * fine for `compose up` but not for a route the web polls: `docker logs` of a
 * chatty container, or `docker inspect` of many containers, has no natural size
 * bound. This runner adds the two limits those routes need:
 *
 * - `timeoutMs`: the child is SIGKILLed and the promise rejects, so a hung
 *   daemon degrades to "unknown" instead of holding the request open.
 * - `maxBytes`: once stdout plus stderr exceed the cap the child is killed and
 *   the result resolves with what was read so far and `truncated: true`.
 *
 * Arguments are always passed as argv (never through a shell), so a value from
 * a request can never become a second command.
 */
export interface DockerRunResult {
  stdout: string;
  stderr: string;
  status: number | null;
  /** True when the output cap was hit and the child was killed. */
  truncated: boolean;
}

export interface DockerRunOptions {
  timeoutMs: number;
  /** Cap on stdout + stderr in bytes; default 8 MiB. */
  maxBytes?: number;
}

export type DockerRun = (args: string[], opts: DockerRunOptions) => Promise<DockerRunResult>;

export const DEFAULT_DOCKER_MAX_BYTES = 8 * 1024 * 1024;

/** A bounded runner for `bin`; exported so tests can drive the limits with a real child process. */
export function createBoundedRun(bin: string): DockerRun {
  return (args, opts) => new Promise((resolve, reject) => {
    const maxBytes = opts.maxBytes ?? DEFAULT_DOCKER_MAX_BYTES;
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    let settled = false;
    const finish = (status: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), status, truncated });
    };
    const fail = (e: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      fail(new Error(`${bin} ${args[0] ?? ''} timed out after ${opts.timeoutMs}ms`));
    }, opts.timeoutMs);
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      if (truncated) return;
      const room = maxBytes - bytes;
      if (chunk.length > room) {
        into.push(chunk.subarray(0, Math.max(0, room)));
        bytes = maxBytes;
        truncated = true;
        child.kill('SIGKILL');
        return;
      }
      into.push(chunk);
      bytes += chunk.length;
    };
    child.stdout?.on('data', collect(out));
    child.stderr?.on('data', collect(err));
    child.stdout?.on('error', fail);
    child.stderr?.on('error', fail);
    child.on('error', fail);
    child.on('close', (code) => finish(truncated ? null : code));
  });
}

export const defaultDockerRun: DockerRun = createBoundedRun('docker');
