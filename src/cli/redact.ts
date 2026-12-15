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
  // HTTP credential headers: the whole value, whatever the scheme (Basic credentials are short base64).
  [/\b(authorization|proxy-authorization)(\s*:\s*)(?:[A-Za-z]+\s+)?[^\s"',}]+/gi, '$1$2«redacted»'],
  // Cookie / Set-Cookie headers carry session ids; mask everything to the end of the header value.
  [/\b((?:set-)?cookie)(\s*:\s*)[^\r\n"]+/gi, '$1$2«redacted»'],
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

export function redactLine(line: string): string {
  let out = line;
  for (const [re, repl] of RULES) out = out.replace(re, repl);
  return out;
}

export function redactLines(lines: string[]): string[] {
  return lines.map(redactLine);
}

/**
 * True when a structured field name holds a credential (`token`, `apiKey`, `x-api-key`,
 * `CLIENT_SECRET`, `cookie`, `authorization`…). Used to drop a whole value from a
 * JSON log record rather than trusting the line rules to spot it inside an object.
 */
const SECRET_KEY_NAME = /(?:^|[_-])(?:api[_-]?key|token|secret|password|passwd|pass|cookie|authorization|credentials?)$|(?:apikey|token|secret|password|passwd|cookie)$|_(?:url|key)$/i;

export function isSecretKeyName(key: string): boolean {
  return SECRET_KEY_NAME.test(key);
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
