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
  [/(^|\s)((?:--|—)(?:password|token|secret|api-key))(=|\s+)(?:"[^"]*"|'[^']*'|(?!(?:--|—)(?:password|token|secret|api-key)(?:\s|=|$))[^\s"']+)/gi, '$1$2$3«redacted»'],
  // Environment-style assignments, including DATABASE_URL and SECRET_TOKEN.
  [/\b([A-Za-z_][A-Za-z0-9_]*(?:_URL|_TOKEN|_SECRET|PASSWORD|_PASS|_PASSWD|_API_KEY|_KEY))(["']?\s*[:=]\s*["']?)([^\s"',}]+)/gi, '$1$2«redacted»'],
  // Authorization: Bearer <token>  /  "Bearer xxxxx"
  [/\bBearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer «redacted»'],
  // key/token/secret/password : "value"  or  = value  (json/env/prose)
  [/\b(api[_-]?key|apikey|token|secret|password|passwd|authorization)\b(["']?\s*[:=]\s*["']?)([^\s"',}]+)/gi, '$1$2«redacted»'],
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

/** End of a value that opened with `quote`: the matching unescaped quote, or the end of the line. */
function quotedValueEnd(line: string, from: number, quote: string): number {
  for (let j = from; j < line.length; j++) {
    const ch = line[j];
    if (ch === '\n' || ch === '\r') return j;
    if (quote === '\\"') {
      if (line.startsWith('\\"', j)) return j;
      continue;
    }
    if (ch === '\\' && quote === '"') {
      j++;
      continue;
    }
    if (ch === quote) return j;
  }
  return line.length;
}

/** End of an unquoted value: the end of the line. */
function lineEnd(line: string, from: number): number {
  for (let j = from; j < line.length; j++) if (line[j] === '\n' || line[j] === '\r') return j;
  return line.length;
}

/**
 * Mask the whole value of Authorization / Proxy-Authorization / Cookie / Set-Cookie, whatever
 * the scheme (Basic, Bearer, Digest, Token…) and whether it appears as a plain header line
 * (`Authorization: Basic …` — masked to the end of the line) or as a quoted JSON / quoted
 * value (`"authorization":"Basic …"` — masked to the closing quote, escapes honoured).
 */
export function redactCredentialHeaders(line: string): string {
  let out = '';
  let last = 0;
  CREDENTIAL_HEADER.lastIndex = 0;
  for (let m = CREDENTIAL_HEADER.exec(line); m; m = CREDENTIAL_HEADER.exec(line)) {
    let start = m.index + m[0].length;
    const open = ['\\"', '"', "'"].find((q) => line.startsWith(q, start)) ?? '';
    start += open.length;
    const end = open ? quotedValueEnd(line, start, open) : lineEnd(line, start);
    out += line.slice(last, start) + '«redacted»';
    last = end;
    CREDENTIAL_HEADER.lastIndex = Math.max(end, start);
  }
  return out + line.slice(last);
}

export function redactLine(line: string): string {
  let out = redactCredentialHeaders(line);
  for (const [re, repl] of RULES) out = out.replace(re, repl);
  return out;
}

export function redactLines(lines: string[]): string[] {
  return lines.map(redactLine);
}

/** Last words of a field name that always name a credential, in any case style. */
const SECRET_LAST_WORDS = new Set([
  'token', 'secret', 'password', 'passwd', 'pass', 'passphrase', 'cookie', 'authorization',
  'credential', 'credentials', 'apikey', 'dsn',
]);
/**
 * `…Key` / `…Url` names a credential only after one of these words (`privateKey`, `secret_key`,
 * `webhook-url`). Routing and display names such as `threadKey`, `sessionKey` or `baseUrl` stay
 * readable in the log viewer.
 */
const QUALIFIED_SECRETS: Readonly<Record<string, ReadonlySet<string>>> = {
  key: new Set(['api', 'private', 'secret', 'access', 'signing', 'encryption', 'aes', 'hmac', 'admin', 'recovery', 'master', 'client', 'auth', 'ssh', 'managed', 'license']),
  url: new Set(['webhook', 'database', 'db', 'redis', 'mongo', 'mongodb', 'postgres', 'connection']),
};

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
 * `CLIENT_SECRET`, `privateKey`, `webhookUrl`, `cookie`, `authorization`…), whatever its case
 * style. Used to drop a whole value from a JSON log record rather than trusting the line rules
 * to spot it inside an object. This matches field names, never free text.
 */
export function isSecretKeyName(key: string): boolean {
  const words = fieldNameWords(key);
  if (words.length === 0) return false;
  const last = words[words.length - 1];
  const prev = words.length >= 2 ? words[words.length - 2] : undefined;
  if (SECRET_LAST_WORDS.has(last)) return true;
  if (prev !== undefined && SECRET_LAST_WORDS.has(prev + last)) return true;
  const qualifiers = QUALIFIED_SECRETS[last];
  if (!qualifiers || prev === undefined) return false;
  // An upper-case environment name (`OPENAI_KEY`, `SERVICE_URL`) is a secret by convention.
  return qualifiers.has(prev) || !/[a-z]/.test(key);
}

/** Depth past which nested values are flattened to a redacted JSON string. */
const REDACT_MAX_DEPTH = 4;

/**
 * Redact a structured log value: every string passes {@link redactLine}, every field whose
 * name {@link isSecretKeyName} is replaced wholesale, and anything nested deeper than
 * {@link REDACT_MAX_DEPTH} is serialised and redacted as one line.
 */
export function redactValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactLine(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= REDACT_MAX_DEPTH) {
    try {
      return redactLine(JSON.stringify(value));
    } catch {
      return '«unserialisable»';
    }
  }
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = isSecretKeyName(key) ? '«redacted»' : redactValue(item, depth + 1);
  }
  return out;
}
