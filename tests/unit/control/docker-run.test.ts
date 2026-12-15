import { createBoundedRun } from '../../../src/apps/docker-run';

// Drive the limits with a real child (node) instead of docker, which CI does not have.
const run = createBoundedRun(process.execPath);

describe('createBoundedRun', () => {
  it('returns stdout, stderr and the exit status', async () => {
    const res = await run(['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exit(3)'], { timeoutMs: 10_000 });
    expect(res).toEqual({ stdout: 'out', stderr: 'err', status: 3, truncated: false });
  });

  it('kills the child and flags truncation once the byte cap is hit', async () => {
    const res = await run(['-e', 'setInterval(() => process.stdout.write("x".repeat(4096)), 1)'], { timeoutMs: 10_000, maxBytes: 10_000 });
    expect(res.truncated).toBe(true);
    expect(res.stdout.length).toBe(10_000);
    expect(res.status).toBeNull();
  });

  it('rejects when the timeout expires', async () => {
    await expect(run(['-e', 'setTimeout(() => {}, 60_000)'], { timeoutMs: 200 })).rejects.toThrow(/timed out after 200ms/);
  });

  it('rejects when the binary does not exist', async () => {
    await expect(createBoundedRun('/nonexistent/docker-binary')([], { timeoutMs: 1000 })).rejects.toThrow();
  });

  it('passes arguments as argv, never through a shell', async () => {
    const res = await run(['-e', 'process.stdout.write(process.argv[1])', '$(echo injected); ls'], { timeoutMs: 10_000 });
    expect(res.stdout).toBe('$(echo injected); ls');
  });
});
