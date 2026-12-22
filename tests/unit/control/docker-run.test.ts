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

  it("keep: 'tail' keeps the newest whole lines of each stream when over the cap (#724 review)", async () => {
    const script = 'for (let i = 0; i < 5000; i++) { process.stdout.write(`line-${i}\\n`); process.stderr.write(`err-${i}\\n`); }';
    const res = await run(['-e', script], { timeoutMs: 10_000, maxBytes: 1000, keep: 'tail' });
    expect(res.truncated).toBe(true);
    expect(res.status).toBe(0);
    const out = res.stdout.trimEnd().split('\n');
    expect(out[out.length - 1]).toBe('line-4999');
    expect(out.every((l) => /^line-\d+$/.test(l))).toBe(true);
    expect(Buffer.byteLength(res.stdout)).toBeLessThanOrEqual(1000);
    expect(res.stderr.trimEnd().split('\n').pop()).toBe('err-4999');
  });

  it("keep: 'tail' under the cap returns everything untruncated", async () => {
    const res = await run(['-e', 'process.stdout.write("a\\nb\\n")'], { timeoutMs: 10_000, maxBytes: 1000, keep: 'tail' });
    expect(res).toEqual({ stdout: 'a\nb\n', stderr: '', status: 0, truncated: false });
  });
});


describe('tail buffer line boundaries (#727)', () => {
  it.each([['old\nkeep\n', 5, 'keep\n'], ['old\nkeep\n', 4, ''], ['old\nkeep\n', 6, 'keep\n']])(
    'retains only whole lines for %s with a %i-byte cap', async (input, maxBytes, expected) => {
      const script = 'process.stdout.write(process.argv[1]); process.stderr.write(process.argv[1])';
      const result = await run(['-e', script, String(input)], { timeoutMs: 10_000, maxBytes: Number(maxBytes), keep: 'tail' });
      expect(result).toEqual({ stdout: expected, stderr: expected, status: 0, truncated: true });
    },
  );

  it('tracks boundaries across successive chunks and UTF-8 byte cuts', async () => {
    const script = 'process.stdout.write("old\\n"); setTimeout(() => { process.stdout.write("ก\\n"); setTimeout(() => process.stdout.write("keep\\n"), 20); }, 20)';
    const result = await run(['-e', script], { timeoutMs: 10_000, maxBytes: 5, keep: 'tail' });
    expect(result.stdout).toBe('keep\n');
    expect(result.truncated).toBe(true);
  });
});
