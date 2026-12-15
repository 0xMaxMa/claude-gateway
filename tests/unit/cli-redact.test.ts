import { redactLine, redactValue, isSecretKeyName } from '../../src/cli/redact';
import { selectDiagnosticLines } from '../../src/cli/commands/debug-bundle';

describe('cli redact redactLine', () => {
  it('masks a bearer token', () => {
    const out = redactLine('headers Authorization: Bearer abc123def456ghi.jkl-mno');
    expect(out).toContain('«redacted»');
    expect(out).not.toContain('abc123def456ghi');
  });

  it('masks api-key/secret/password assignments', () => {
    expect(redactLine('api_key="supersecretvalue123"')).not.toContain('supersecretvalue123');
    expect(redactLine('password=hunter2hunter2')).not.toContain('hunter2hunter2');
    expect(redactLine('token: myopaquetoken98765')).not.toContain('myopaquetoken98765');
  });

  it('masks separated CLI options and environment suffixes', () => {
    const input = '--password fake-pass --token fake-token --secret "fake secret" --api-key=fake-key PGPASSWORD=fake-pg DB_PASS=fake-db ACCESS_TOKEN=fake-access CLIENT_SECRET=fake-client PRIVATE_KEY=fake-private --password --token fake-last';
    const output = redactLine(input);
    for (const value of ['fake-pass', 'fake-token', 'fake secret', 'fake-key', 'fake-pg', 'fake-db', 'fake-access', 'fake-client', 'fake-private', 'fake-last']) {
      expect(output).not.toContain(value);
    }
  });

  it('masks provider-style keys and long opaque tokens', () => {
    expect(redactLine('using sk-abcdefgh12345678')).not.toContain('sk-abcdefgh12345678');
    const longTok = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';
    expect(redactLine(`ticket ${longTok}`)).not.toContain(longTok);
  });

  it('leaves ordinary text untouched', () => {
    expect(redactLine('session went idle after end_turn')).toBe('session went idle after end_turn');
  });
});

describe('cli debug-bundle selectDiagnosticLines', () => {
  const sample = [
    '2026-08-24 INFO normal chatter that should be dropped',
    '2026-08-24 WARN [pty-shell] submit-diag {"event":"giveup","likelyCause":"cause1-swallowed"}',
    '2026-08-24 ERROR something failed with token abcdefghijklmnopqrstuvwxyz012345',
    '2026-08-24 DEBUG verbose trace dropped',
    'plain submit-diag line kept too',
  ].join('\n');

  it('keeps only warn/error/submit-diag lines', () => {
    const lines = selectDiagnosticLines(sample);
    expect(lines.some((l) => l.includes('submit-diag'))).toBe(true);
    expect(lines.some((l) => l.includes('ERROR'))).toBe(true);
    expect(lines.some((l) => l.includes('normal chatter'))).toBe(false);
    expect(lines.some((l) => l.includes('verbose trace'))).toBe(false);
  });

  it('redacts secrets in the kept lines', () => {
    const lines = selectDiagnosticLines(sample);
    expect(lines.join('\n')).not.toContain('abcdefghijklmnopqrstuvwxyz012345');
  });

  it('caps the number of lines to the tail', () => {
    const many = Array.from({ length: 100 }, (_, i) => `WARN line ${i}`).join('\n');
    const lines = selectDiagnosticLines(many, 10);
    expect(lines).toHaveLength(10);
    expect(lines[lines.length - 1]).toBe('WARN line 99');
  });

  it('caps an individual line length, marking how much was truncated', () => {
    const huge = `WARN ${'lorem ipsum dolor sit amet '.repeat(200)}`; // spaced words, nothing token-like to redact
    const lines = selectDiagnosticLines(huge, 4000, 200);
    expect(lines).toHaveLength(1);
    expect(lines[0].length).toBeLessThan(300);
    expect(lines[0]).toMatch(/…\[truncated, \d+ more chars\]$/);
  });

  it('leaves lines under the length cap untouched', () => {
    const lines = selectDiagnosticLines('WARN short line', 4000, 200);
    expect(lines).toEqual(['WARN short line']);
  });
});

describe('HTTP credential headers and structured values (#717)', () => {
  it('masks Authorization whatever the scheme, and Cookie / Set-Cookie values', () => {
    for (const line of [
      'Authorization: Basic dXNlcjpwYXNz',
      'proxy-authorization: Digest abcdef',
      'Cookie: gp_session=abc123; theme=dark',
      'Set-Cookie: sid=abc123; Path=/; HttpOnly',
      'X-Api-Key: shortkey1',
    ]) {
      const out = redactLine(line);
      for (const secret of ['dXNlcjpwYXNz', 'abcdef', 'abc123', 'shortkey1']) expect(out).not.toContain(secret);
      expect(out).toContain('«redacted»');
    }
  });

  it('names credential fields, including camelCase and header names', () => {
    for (const key of ['token', 'botToken', 'apiKey', 'api_key', 'x-api-key', 'CLIENT_SECRET', 'password', 'cookie', 'Set-Cookie', 'authorization', 'DATABASE_URL', 'credentials']) {
      expect(isSecretKeyName(key)).toBe(true);
    }
    for (const key of ['tokens', 'inputTokens', 'message', 'agentId', 'url', 'status']) expect(isSecretKeyName(key)).toBe(false);
  });

  it('redacts structured values: credential fields wholesale, strings by rule, deep values flattened', () => {
    const out = redactValue({ apiKey: { nested: 'x' }, note: 'Bearer abcdefghijkl', n: 3, ok: true, none: null, list: [{ token: 't' }], deep: { a: { b: { c: { d: 'password=hunter2' } } } } });
    expect(out).toEqual({
      apiKey: '«redacted»', note: 'Bearer «redacted»', n: 3, ok: true, none: null, list: [{ token: '«redacted»' }],
      deep: { a: { b: { c: expect.any(String) } } },
    });
    expect(JSON.stringify(out)).not.toContain('hunter2');
  });
});
