import type { DatabaseSync } from 'node:sqlite';
import { dashboardSince } from '../ui/dashboard-range';

/**
 * Per-agent token usage for one range, aggregated from the agent's token ledger
 * (`token_turns` in its orchestration.db) for the GetPod `/control` page
 * (issue #719). Runs inside the dashboard reader worker, never on the event loop.
 *
 * Token volume only: the ledger records model usage, not money, so cost is not
 * computed here (the API reports `cost: null`).
 */

export const USAGE_RANGES = ['24h', '7d', '30d', '90d'] as const;
export type UsageRange = (typeof USAGE_RANGES)[number];
export type UsageBucket = 'hour' | 'day';

export interface UsageTotals {
  turns: number;
  sessions: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
}

export interface AgentUsage {
  from: string;
  to: string;
  totals: UsageTotals;
  byModel: Array<{ model: string; turns: number; totalTokens: number }>;
  byRole: Array<{ role: 'agent' | 'worker'; turns: number; totalTokens: number }>;
  series: Array<{ t: string; turns: number; totalTokens: number }>;
}

const HOUR = 3_600_000;
const DAY = 86_400_000;

/**
 * Bucket start instants from `from` (local midnight) up to `now`. Days follow the
 * configured timezone, including DST days of 23 or 25 hours; hours are fixed steps.
 */
export function usageBuckets(from: number, now: number, bucket: UsageBucket, timezone: string): number[] {
  const out: number[] = [];
  if (bucket === 'hour') {
    for (let t = from; t <= now; t += HOUR) out.push(t);
    return out;
  }
  for (let i = 0; ; i++) {
    // Noon of the i-th calendar day is never on the wrong side of a DST shift.
    const t = i === 0 ? from : dashboardSince('24h', from + i * DAY + DAY / 2, timezone);
    if (t > now) break;
    if (out.length === 0 || t > out[out.length - 1]) out.push(t);
    if (i > 400) break;
  }
  return out;
}

function bucketIndex(starts: number[], at: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= at) lo = mid; else hi = mid - 1;
  }
  return lo;
}

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

export function emptyTotals(): UsageTotals {
  return { turns: 0, sessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0 };
}

export function readAgentUsage(db: DatabaseSync, range: UsageRange, bucket: UsageBucket, timezone: string, now: number): AgentUsage {
  const from = dashboardSince(range, now, timezone);
  const starts = usageBuckets(from, now, bucket, timezone);
  const result: AgentUsage = {
    from: new Date(from).toISOString(),
    to: new Date(now).toISOString(),
    totals: emptyTotals(),
    byModel: [],
    byRole: [],
    series: starts.map((t) => ({ t: new Date(t).toISOString(), turns: 0, totalTokens: 0 })),
  };
  const exists = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  if (!exists('token_turns')) return result;
  // Older ledgers may lack the lightweight projection; fall back per row, as the dashboard charts do.
  const projected = exists('token_turn_metrics');
  const payload = projected ? 'COALESCE(m.payload_json,t.payload_json)' : 't.payload_json';
  const join = projected ? 'LEFT JOIN token_turn_metrics m ON m.id=t.id' : '';
  db.function('agent_usage_bucket', (at) => bucketIndex(starts, Number(at)));
  const rows = db.prepare(`WITH turns AS (
      SELECT t.role role, agent_usage_bucket(t.started_at) b, json_extract(${payload},'$.model') model, json_extract(${payload},'$.usage') usage
      FROM token_turns t ${join} WHERE t.started_at>=? AND t.started_at<=?
    ) SELECT role, b, model, COUNT(*) turns,
      SUM(json_extract(usage,'$.inputTokens')) input, SUM(json_extract(usage,'$.outputTokens')) output,
      SUM(json_extract(usage,'$.cacheReadTokens')) cache_read, SUM(json_extract(usage,'$.cacheCreationTokens')) cache_write,
      SUM(json_extract(usage,'$.totalTokens')) total
    FROM turns GROUP BY role, b, model`).all(from, now) as Array<Record<string, unknown>>;
  const sessions = db.prepare('SELECT COUNT(DISTINCT session_id) n FROM token_turns WHERE started_at>=? AND started_at<=?').get(from, now) as { n?: unknown } | undefined;

  const models = new Map<string, { turns: number; totalTokens: number }>();
  const roles = new Map<'agent' | 'worker', { turns: number; totalTokens: number }>();
  for (const row of rows) {
    const turns = num(row.turns);
    const total = num(row.total);
    const t = result.totals;
    t.turns += turns;
    t.inputTokens += num(row.input);
    t.outputTokens += num(row.output);
    t.cacheReadTokens += num(row.cache_read);
    t.cacheCreationTokens += num(row.cache_write);
    t.totalTokens += total;
    const point = result.series[Number(row.b)];
    if (point) { point.turns += turns; point.totalTokens += total; }
    const model = typeof row.model === 'string' && row.model ? row.model : 'unknown';
    const m = models.get(model) ?? { turns: 0, totalTokens: 0 };
    m.turns += turns; m.totalTokens += total; models.set(model, m);
    if (row.role === 'agent' || row.role === 'worker') {
      const r = roles.get(row.role) ?? { turns: 0, totalTokens: 0 };
      r.turns += turns; r.totalTokens += total; roles.set(row.role, r);
    }
  }
  result.totals.sessions = num(sessions?.n);
  result.byModel = [...models].map(([model, v]) => ({ model, ...v })).sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model));
  result.byRole = [...roles].map(([role, v]) => ({ role, ...v })).sort((a, b) => a.role.localeCompare(b.role));
  return result;
}
