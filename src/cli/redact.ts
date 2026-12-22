/**
 * Redaction for the debug bundle. A gateway session log can contain arbitrary
 * text; before any of it is put into a shareable bundle, mask the things that
 * must never leave the machine — bearer tokens, API-key/secret assignments, and
 * long opaque token-like strings. submit-diag lines are already redacted at the
 * source (length + hash), so this is defense in depth.
 *
 * Pure and deterministic so it can be unit-tested.
 */
const RULES: Array<[RegExp, string]> = [
  // URI userinfo is a credential even when its variable name is generic.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1«redacted»@'],
  // CLI options can pass the value as the next argument or after '='.
  [/(^|\s)((?:--|—)(?:password|token|secret|api-key))(=|\s+)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(?!(?:--|—)(?:password|token|secret|api-key)(?:\s|=|$))[^\s"']+)/gi, '$1$2$3«redacted»'],
  // Environment-style assignments, including DATABASE_URL and SECRET_TOKEN.
  [/\b([A-Za-z_][A-Za-z0-9_]*(?:_URL|_TOKEN|_SECRET|PASSWORD|_PASS|_PASSWD|_API_KEY|_KEY))(["']?\s*[:=]\s*["']?)((?:\\.|[^\s"',}\\])+)/gi, '$1$2«redacted»'],
  // Authorization: Bearer <token>  /  "Bearer xxxxx"
  [/\bBearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer «redacted»'],
  // key/token/secret/password : "value"  or  = value  (json/env/prose)
  [/\b(api[_-]?key|apikey|token|secret|password|passwd|authorization)\b(["']?\s*[:=]\s*["']?)((?:\\.|[^\s"',}\\])+)/gi, '$1$2«redacted»'],
  // OpenAI/Anthropic-style keys
  [/\b(sk|pk|ak)-[A-Za-z0-9]{8,}/g, '«redacted-key»'],
  // Long opaque tokens (>=32 chars of key-ish alphabet) not already handled
  [/\b[A-Za-z0-9_\-]{32,}\b/g, '«redacted-token»'],
];

/** A process log or argv item may contain malformed quoting, so discard its whole item on a secret assignment. */
const SECRET_ASSIGNMENT = /\b(?:[A-Za-z_][A-Za-z0-9_]*(?:_URL|_TOKEN|_SECRET|PASSWORD|_PASS|_PASSWD|_API_KEY|_KEY)|api[_-]?key|apikey|token|secret|password|passwd|authorization)["']?\s*[:=]/i;

export function redactUntrustedItem(item: string): string {
  return SECRET_ASSIGNMENT.test(item) ? '«redacted»' : redactLine(item);
}

/**
 * HTTP credential header names, matched as a name followed by `:` or `=`, with the name
 * optionally quoted (`"cookie":`, `\"authorization\":`). The value is found by
 * {@link redactCredentialHeaders}, not by this pattern.
 */
const CREDENTIAL_HEADER = /\b(proxy-authorization|authorization|set-cookie|cookie)(\\?["'])?(\s*[:=]\s*)/gi;

/**
 * End of a value that opened with `quote`: the matching unescaped quote, or the end of the supplied text.
 * Escapes are parsed, so an escaped quote inside the value never ends it early:
 * - `"…"` and `'…'`: a backslash escapes the next character (`"a\"b"`, `'a\'b'`).
 * - `\"…\"` (a JSON string inside a JSON string): each outer escape pair decodes to one inner
 *   character, and the inner value ends at a `\"` that is not itself escaped at the inner level,
 *   so `\\\"` (an inner escaped quote) stays inside and `\\\\\"` (an inner backslash, then the
 *   closing quote) ends it.
 */
function quotedValueEnd(line: string, from: number, quote: string): number {
  if (quote === '\\"') {
    let innerEscape = false;
    for (let j = from; j < line.length; j++) {
      const ch = line[j];
      if (ch !== '\\') {
        innerEscape = false;
        continue;
      }
      const next = line[j + 1];
      if (next === undefined) return line.length;
      if (next === '"' && !innerEscape) return j;
      // `\\` decodes to an inner backslash, which escapes the next inner character.
      innerEscape = next === '\\' ? !innerEscape : false;
      j++;
    }
    return line.length;
  }
  for (let j = from; j < line.length; j++) {
    const ch = line[j];
    if (ch === '\\') {
      j++;
      continue;
    }
    if (ch === quote) return j;
  }
  return line.length;
}

/** Consume the quoted string concatenations emitted by util.inspect, using only string syntax. */
function quotedHeaderEnd(text: string, from: number, quote: string): number {
  let end = quotedValueEnd(text, from, quote);
  while (end < text.length) {
    let next = end + quote.length;
    while (next < text.length && /\s/.test(text[next])) next++;
    if (text[next] !== '+') break;
    next++;
    while (next < text.length && /\s/.test(text[next])) next++;
    const open = ['\\"', '"', "'"].find((q) => text.startsWith(q, next));
    if (!open) break;
    quote = open;
    end = quotedValueEnd(text, next + open.length, open);
  }
  return end;
}

/** End of a plain HTTP header, including obsolete folded lines beginning with SP or HTAB. */
function plainHeaderEnd(text: string, from: number): number {
  let end = lineEnd(text, from);
  while (end < text.length) {
    const next = end + (text.startsWith('\r\n', end) ? 2 : 1);
    if (text[next] !== ' ' && text[next] !== '\t') break;
    end = lineEnd(text, next);
  }
  return end;
}

/** Keep line boundaries so a batch can still be mapped back to its original log entries. */
function maskedValue(value: string): string {
  return '«redacted»' + (value.match(/\r\n|\r|\n/g) ?? []).map((nl) => nl + '«redacted»').join('');
}

/** End of an unquoted value: the end of the line. */
function lineEnd(line: string, from: number): number {
  for (let j = from; j < line.length; j++) if (line[j] === '\n' || line[j] === '\r') return j;
  return line.length;
}

/**
 * Mask the whole value of Authorization / Proxy-Authorization / Cookie / Set-Cookie, whatever
 * the scheme (Basic, Bearer, Digest, Token…) and whether it appears as a plain header line
 * (`Authorization: Basic …` — including folded continuation lines) or as a quoted JSON / quoted
 * value (`"authorization":"Basic …"` — masked across newlines to the closing quote, escapes honoured).
 */
export function redactCredentialHeaders(line: string): string {
  let out = '';
  let last = 0;
  CREDENTIAL_HEADER.lastIndex = 0;
  for (let m = CREDENTIAL_HEADER.exec(line); m; m = CREDENTIAL_HEADER.exec(line)) {
    let start = m.index + m[0].length;
    const open = ['\\"', '"', "'"].find((q) => line.startsWith(q, start)) ?? '';
    start += open.length;
    const end = open ? quotedHeaderEnd(line, start, open) : plainHeaderEnd(line, start);
    out += line.slice(last, start) + maskedValue(line.slice(start, end));
    last = end;
    CREDENTIAL_HEADER.lastIndex = Math.max(end, start);
  }
  return out + line.slice(last);
}

function redactTokens(text: string): string {
  let out = text;
  for (const [re, repl] of RULES) out = out.replace(re, repl);
  return out;
}

export function redactLine(line: string): string {
  return redactTokens(redactCredentialHeaders(line));
}

/** Redact a complete batch while preserving entry count, including entries containing newlines. */
export function redactLines(lines: string[]): string[] {
  if (lines.length === 0) return [];
  // Header parsing spans entries; the remaining rules run per entry so they
  // cannot consume a separator and shift Docker timestamps or job-log indices.
  const safe = redactCredentialHeaders(lines.join('\n')).split('\n');
  let offset = 0;
  return lines.map((line) => {
    const count = line.split('\n').length;
    const value = safe.slice(offset, offset + count).join('\n');
    offset += count;
    return redactTokens(value);
  });
}

/** Words that name a credential wherever they appear in a field name, in any case style. */
const SECRET_WORDS = new Set([
  'token', 'secret', 'password', 'passwd', 'passphrase', 'cookie', 'authorization',
  'credential', 'credentials', 'apikey', 'dsn',
]);
/** Words that name a credential only as the last word (`db_pass`, but not `passthrough` or `passCount`). */
const SECRET_LAST_WORDS = new Set(['pass']);
/**
 * Substrings of the normalised name (lower case, separators removed) that always name a credential,
 * so one-token lower-case names (`dbpassword`, `clientsecret`, `apikeyid`) are caught too.
 */
const SECRET_SUBSTRINGS = ['secret', 'password', 'passwd', 'passphrase', 'apikey', 'credential', 'privatekey', 'webhook'];
/** Endings of the normalised name that name a credential (`accesstoken`, `authtoken`, `sessioncookie`). */
const SECRET_SUFFIXES = ['token', 'cookie', 'authorization', 'dsn'];
/**
 * `…Key` / `…Url` names a credential after one of these words (`privateKey`, `secret_key`,
 * `webhook-url`). Routing and display names such as `threadKey`, `sessionKey` or `baseUrl` stay
 * readable in the log viewer when their words can be told apart (camelCase, kebab-case, spaces).
 */
const QUALIFIED_SECRETS: Readonly<Record<string, ReadonlySet<string>>> = {
  key: new Set(['api', 'private', 'secret', 'access', 'signing', 'encryption', 'aes', 'hmac', 'admin', 'recovery', 'master', 'client', 'auth', 'ssh', 'managed', 'license', 'stripe', 'openai', 'anthropic', 'service']),
  url: new Set(['webhook', 'hook', 'slack', 'discord', 'database', 'db', 'redis', 'mongo', 'mongodb', 'postgres', 'postgresql', 'mysql', 'amqp', 'connection', 'dsn']),
};
/**
 * The pre-#724 name rule, kept as a floor so nothing it redacted is shown now: a name ending in
 * `apikey`/`token`/`secret`/`password`/`passwd`/`cookie`; a name that is, or ends in `_`/`-` plus,
 * `api_key`/`pass`/`authorization`/`credential(s)`; or a name ending in `_url`/`_key`.
 */
const LEGACY_SUFFIXES = ['apikey', 'token', 'secret', 'password', 'passwd', 'cookie', '_url', '_key'];
const LEGACY_SEPARATED_WORDS = ['api_key', 'api-key', 'pass', 'authorization', 'credential', 'credentials'];

function legacySecretKeyName(lower: string): boolean {
  if (LEGACY_SUFFIXES.some((s) => lower.endsWith(s))) return true;
  return LEGACY_SEPARATED_WORDS.some((w) => lower === w || lower.endsWith(`_${w}`) || lower.endsWith(`-${w}`));
}

/**
 * Split a field name into lower-case words across camelCase, PascalCase, snake_case,
 * kebab-case, dotted and spaced forms: `webhookURL`, `webhook_url`, `Webhook-Url` → `webhook url`.
 */
export function fieldNameWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * True when a structured field name holds a credential (`token`, `apiKey`, `x-api-key`,
 * `CLIENT_SECRET`, `privateKey`, `webhookUrl`, `accesstoken`, `db_password`, `slack_url`…),
 * whatever its case style. Used to drop a whole value from a JSON log record rather than
 * trusting the line rules to spot it inside an object. This matches field names, never free
 * text. When in doubt it redacts: a hidden value costs less than a leaked one.
 */
export function isSecretKeyName(key: string): boolean {
  const lower = key.toLowerCase();
  if (legacySecretKeyName(lower)) return true;
  const words = fieldNameWords(key);
  if (words.length === 0) return false;
  const flat = words.join('');
  if (SECRET_SUBSTRINGS.some((s) => flat.includes(s))) return true;
  if (SECRET_SUFFIXES.some((s) => flat.endsWith(s))) return true;
  const last = words[words.length - 1];
  if (SECRET_LAST_WORDS.has(last)) return true;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (SECRET_WORDS.has(word)) return true;
    const prev = i > 0 ? words[i - 1] : undefined;
    if (prev === undefined) continue;
    if (SECRET_WORDS.has(prev + word)) return true;
    if (QUALIFIED_SECRETS[word]?.has(prev)) return true;
  }
  if (last !== 'key' && last !== 'url') {
    // One lower-case token cannot be split into words: `stripekey`, `slackurl` end in key/url.
    return words.length === 1 && flat.length > 3 && (flat.endsWith('key') || flat.endsWith('url')) && /^[a-z0-9]+$/.test(key);
  }
  // An upper-case environment name (`OPENAI_KEY`, `SERVICE_URL`) is a secret by convention.
  return words.length >= 2 && !/[a-z]/.test(key);
}

/** Depth past which nested values are flattened to a redacted JSON string. */
const REDACT_MAX_DEPTH = 4;

/**
 * Serialise a value nested past {@link REDACT_MAX_DEPTH}. The key-name rule still applies at
 * every level (the replacer sees each key, however deep), so a `clientSecret` the line rules
 * would not recognise is dropped before the line rules run over the result.
 */
function redactFlattened(value: unknown): string {
  try {
    const json = JSON.stringify(value, function (this: unknown, key: string, item: unknown) {
      // Array indices are keys too; only object field names can name a credential.
      return key !== '' && !Array.isArray(this) && isSecretKeyName(key) ? '«redacted»' : item;
    });
    return redactLine(json ?? '');
  } catch {
    return '«unserialisable»';
  }
}

/**
 * Redact a structured log value: every string passes {@link redactLine}, every field whose
 * name {@link isSecretKeyName} is replaced wholesale, and anything nested deeper than
 * {@link REDACT_MAX_DEPTH} is serialised (with the same key rule) and redacted as one line.
 */
export function redactValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactLine(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= REDACT_MAX_DEPTH) return redactFlattened(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = isSecretKeyName(key) ? '«redacted»' : redactValue(item, depth + 1);
  }
  return out;
}
