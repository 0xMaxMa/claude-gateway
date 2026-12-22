import { redactLine, redactLines, redactValue, isSecretKeyName } from '../../src/cli/redact';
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

describe('PR #724 review fixes: credential headers in JSON and text, camelCase field names', () => {
  // Real-looking samples: base64 "alice:s3cr3t-pa55", a JWT-ish bearer, a session cookie.
  const BASIC = 'YWxpY2U6czNjcjN0LXBhNTU=';
  const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
  const SESSION = 'gp_session=s%3AQ0hBTkdFTUU.x7Hk2; Path=/; HttpOnly; Secure';

  it('masks Authorization of any scheme and Cookie/Set-Cookie in plain-text lines', () => {
    const lines = [
      `> Authorization: Basic ${BASIC}`,
      `authorization: Bearer ${JWT}`,
      'Authorization: Token tok_live_51HxQ2',
      'Authorization: Digest username="bob", realm="x", response="6629fae49393a05397450978507c4ef1"',
      'Proxy-Authorization: Basic Ym9iOmh1bnRlcjI=',
      `Cookie: ${SESSION}`,
      `Set-Cookie: ${SESSION}`,
    ];
    for (const line of lines) {
      const out = redactLine(line);
      for (const secret of [BASIC, JWT, 'tok_live_51HxQ2', '6629fae4', 'Ym9iOmh1bnRlcjI', 'Q0hBTkdFTUU', 'x7Hk2']) expect(out).not.toContain(secret);
      expect(out).toContain('«redacted»');
    }
    expect(redactLine(`Authorization: Basic ${BASIC}`)).toBe('Authorization: «redacted»');
  });

  it('masks the whole quoted value in raw JSON lines, keeping the surrounding fields', () => {
    const raw = JSON.stringify({ level: 'info', req: { headers: { authorization: `Basic ${BASIC}`, cookie: SESSION, 'set-cookie': SESSION, host: 'pod.example' } } });
    const out = redactLine(raw);
    for (const secret of [BASIC, 'Q0hBTkdFTUU', 'x7Hk2', 'HttpOnly']) expect(out).not.toContain(secret);
    expect(JSON.parse(out)).toEqual({ level: 'info', req: { headers: { authorization: '«redacted»', cookie: '«redacted»', 'set-cookie': '«redacted»', host: 'pod.example' } } });
  });

  it('masks headers inside an escaped JSON string (a JSON log of a JSON payload)', () => {
    const inner = JSON.stringify({ Authorization: `Bearer ${JWT}`, ok: 1 });
    const out = redactLine(JSON.stringify({ message: 'upstream', body: inner }));
    expect(out).not.toContain(JWT);
    expect(JSON.parse(JSON.parse(out).body)).toEqual({ Authorization: '«redacted»', ok: 1 });
  });

  it('handles escaped quotes inside a quoted value', () => {
    const raw = JSON.stringify({ authorization: 'Digest username="bob", response="6629fae49393a05397450978507c4ef1"', next: 'kept' });
    const out = redactLine(raw);
    expect(out).not.toContain('6629fae4');
    expect(JSON.parse(out)).toEqual({ authorization: '«redacted»', next: 'kept' });
  });

  it('matches credential field names across camelCase, snake_case, kebab-case and upper case', () => {
    for (const key of ['privateKey', 'private_key', 'private-key', 'PRIVATE_KEY', 'secretKey', 'SecretKey', 'webhookUrl', 'webhook_url', 'Webhook-URL', 'webhookURL', 'clientSecret', 'accessToken', 'dbPassword', 'apiKey', 'API_KEY', 'x-api-key', 'OPENAI_KEY', 'SERVICE_URL', 'sentryDsn']) {
      expect([key, isSecretKeyName(key)]).toEqual([key, true]);
    }
    for (const key of ['threadKey', 'sessionKey', 'mapKey', 'baseUrl', 'publicUrl', 'key', 'url', 'tokens', 'inputTokens', 'passthrough', 'message']) {
      expect([key, isSecretKeyName(key)]).toEqual([key, false]);
    }
    expect(redactValue({ privateKey: '-----BEGIN', webhookUrl: 'https://hooks.example/T0/B0/xyz', threadKey: 'telegram:1' })).toEqual({ privateKey: '«redacted»', webhookUrl: '«redacted»', threadKey: 'telegram:1' });
  });
});

describe('PR #724 final fixes: lower-case and snake field names (R2), escaped quotes (R3)', () => {
  // The pre-#724 field-name rule. Everything it redacted must still be redacted.
  const LEGACY = /(?:^|[_-])(?:api[_-]?key|token|secret|password|passwd|pass|cookie|authorization|credentials?)$|(?:apikey|token|secret|password|passwd|cookie)$|_(?:url|key)$/i;
  const NAMES = [
    'accesstoken', 'authtoken', 'refreshtoken', 'dbpassword', 'apikey', 'clientsecret', 'sessioncookie', 'passwd', 'pass',
    'slack_url', 'stripe_key', 'db_password', 'database_url', 'thread_key', 'base_url', 'user_pass', 'aws-credentials',
    'my-authorization', 'x_api_key', 'X-Api-Key', 'access_token', 'Secret', 'TOKEN', 'MyPassword', 'appSecret', 'api-key',
    'threadKey', 'baseUrl', 'tokens', 'inputTokens', 'message', 'passthrough', 'key', 'url', 'agentId',
  ];

  it('redacts lower-case one-word and snake_case credential names', () => {
    for (const key of ['accesstoken', 'authtoken', 'dbpassword', 'apikey', 'clientsecret', 'slack_url', 'stripe_key', 'db_password', 'stripekey', 'slackurl', 'webhookurl', 'apikeyid', 'tokenCount', 'db_pass', 'secretValue', 'sessioncookie', 'password_hash']) {
      expect([key, isSecretKeyName(key)]).toEqual([key, true]);
    }
    expect(redactValue({ accesstoken: 'a1', dbpassword: 'p1', slack_url: 'https://hooks.slack.com/services/T/B/x', stripe_key: 'rk_live_x', tokens: 12 }))
      .toEqual({ accesstoken: '«redacted»', dbpassword: '«redacted»', slack_url: '«redacted»', stripe_key: '«redacted»', tokens: 12 });
  });

  it('never redacts less than the pre-#724 name rule', () => {
    for (const key of NAMES) if (LEGACY.test(key)) expect([key, isSecretKeyName(key)]).toEqual([key, true]);
  });

  it('masks the whole value when it contains escaped quotes', () => {
    // "…" with \" inside, in a header and in assignments.
    expect(redactLine('{"authorization":"Basic a\\"b-SECRET1","next":"kept"}')).toBe('{"authorization":"«redacted»","next":"kept"}');
    expect(redactLine('password="ab\\"cd-SECRET2" next=1')).not.toContain('SECRET2');
    expect(redactLine('{"token":"x\\"SECRET3"}')).not.toContain('SECRET3');
    expect(redactLine('DB_PASSWORD="a\\"SECRET4"')).not.toContain('SECRET4');
    expect(redactLine('run --password "a\\"SECRET5" --verbose')).toBe('run --password «redacted» --verbose');
    // '…' with \' inside.
    expect(redactLine("cookie: 'sid\\'SECRET6'; next")).toBe("cookie: '«redacted»'; next");
    // A JSON string inside a JSON string: the inner value holds an escaped quote and a backslash.
    const inner = JSON.stringify({ Authorization: 'Digest response="SECRET7", x="a\\\\" SECRET8', ok: 1 });
    const out = redactLine(JSON.stringify({ body: inner }));
    expect(out).not.toContain('SECRET7');
    expect(out).not.toContain('SECRET8');
    expect(JSON.parse(JSON.parse(out).body)).toEqual({ Authorization: '«redacted»', ok: 1 });
    // An inner value ending in a literal backslash still closes at the real quote.
    const trailing = JSON.stringify({ body: JSON.stringify({ cookie: 'sid\\', ok: 2 }) });
    expect(JSON.parse(JSON.parse(redactLine(trailing)).body)).toEqual({ cookie: '«redacted»', ok: 2 });
  });
});

describe('PR #724 review fixes: credential field names past the depth limit', () => {
  it('drops credential fields that sit at or below REDACT_MAX_DEPTH', () => {
    const leaf = { clientSecret: 'CS-leak-1', accessToken: 'AT-leak-2', privateKey: 'PK-leak-3', list: [{ client_secret: 'CS-leak-4' }], keep: 'visible' };
    const out = redactValue({ a: { b: { c: { d: leaf, e: { f: { g: leaf } } } } } });
    const json = JSON.stringify(out);
    for (const secret of ['CS-leak-1', 'AT-leak-2', 'PK-leak-3', 'CS-leak-4']) expect(json).not.toContain(secret);
    expect(json).toContain('visible');
    // The flattened subtree is still valid JSON with the field names in place.
    const flat = (out as { a: { b: { c: { d: string } } } }).a.b.c.d;
    expect(JSON.parse(flat)).toEqual({ clientSecret: '«redacted»', accessToken: '«redacted»', privateKey: '«redacted»', list: [{ client_secret: '«redacted»' }], keep: 'visible' });
  });

  it('keeps array items past the depth limit (indices are not field names)', () => {
    const out = redactValue({ a: { b: { c: { d: ['one', 'two'] } } } }) as { a: { b: { c: { d: string } } } };
    expect(JSON.parse(out.a.b.c.d)).toEqual(['one', 'two']);
  });
});


describe('multi-line credential values (#726)', () => {
  it.each(['Authorization', 'Proxy-Authorization', 'Cookie', 'Set-Cookie'])('masks all lines of a quoted %s value', (header) => {
    const input = `${header}: "first-part\r\nsecond-part\nthird-part"\nnext: visible`;
    const result = redactLine(input);
    for (const secret of ['first-part', 'second-part', 'third-part']) expect(result).not.toContain(secret);
    expect(result).toContain('next: visible');
    expect(result.split('\n')).toHaveLength(input.split('\n').length);
    expect(redactLines(input.split('\n')).join('\n')).toBe(result);
  });

  it('masks unterminated quoted values through the end of the supplied batch', () => {
    expect(redactLines(['Cookie: "first-part', 'second-part', 'third-part']).join('\n'))
      .not.toMatch(/first-part|second-part|third-part/);
    expect(redactLines([])).toEqual([]);
  });

  it('masks concatenated quoted strings from util.inspect', () => {
    const input = "{ authorization: 'Basic first-part' +\n  'second-part' +\n  \"third-part\", host: 'visible' }";
    const result = redactLine(input);
    for (const secret of ['first-part', 'second-part', 'third-part']) expect(result).not.toContain(secret);
    expect(result).toContain("host: 'visible'");
  });

  it('masks folded plain HTTP headers but preserves the next header', () => {
    const result = redactLine('Authorization: Basic first-part\r\n second-part\r\n\tthird-part\r\nHost: visible');
    for (const secret of ['first-part', 'second-part', 'third-part']) expect(result).not.toContain(secret);
    expect(result).toContain('Host: visible');
  });

  it('redacts before diagnostic line selection can remove the opening header', () => {
    expect(selectDiagnosticLines('Cookie: "first-part\nERROR second-part\nthird-part"').join('\n')).not.toContain('second-part');
  });
});


it('keeps batch entry boundaries when entries contain newlines or CLI options', () => {
  const result = redactLines(['Cookie: "first-part\nsecond-part', 'third-part"', '--token', 'visible']);
  expect(result).toHaveLength(4);
  expect(result[0].split('\n')).toHaveLength(2);
  expect(result[1]).not.toContain('third-part');
  expect(result[3]).toBe('visible');
});

it('handles an actual util.inspect wrapped header value', () => {
  const { inspect } = require('util') as typeof import('util');
  const input = inspect({ cookie: 'sid=first-part\nsecond-part\nthird-part', host: 'visible' }, { breakLength: 10 });
  const result = redactLine(input);
  for (const secret of ['first-part', 'second-part', 'third-part']) expect(result).not.toContain(secret);
  expect(result).toContain('visible');
});
