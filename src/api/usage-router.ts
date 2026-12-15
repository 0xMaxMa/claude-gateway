import { Router, Request, Response } from 'express';
import { ApiKey } from '../types';
import { canAccessAgent, createApiAuthMiddleware } from './auth';
import { AgentUsage, emptyTotals, UsageBucket, UsageRange, UsageTotals, USAGE_RANGES } from '../orchestration/agent-usage';

/**
 * Per-agent token usage for the GetPod `/control` page (issue #719):
 *
 * - `GET /api/v1/agents/:agentId/usage?range=24h|7d|30d|90d&bucket=hour|day`
 * - `GET /api/v1/usage?range=…` — totals and busy/idle for every agent the key may access.
 *
 * Read from each agent's token ledger through the dashboard reader worker (never on
 * the event loop), cached for a minute. Token volume only: `cost` is always `null`,
 * because the gateway does not record money; GetPod billing stays the source of truth.
 * An agent without a ledger reports `source: "none"` and `totals: null` (unknown),
 * which is not the same as a ledger with zero turns.
 */

export interface UsageAgent {
  getDashboardSource?(): { filename: string; enabled: boolean } | undefined;
  liveSessionIds?(): string[];
  agentSessionLiveStatus?(sessionId: string): 'running' | 'idle' | 'stopped';
}

export interface UsageReader {
  read(operation: 'usage', filename: string, options: Record<string, unknown>): Promise<AgentUsage | undefined>;
}

export interface UsageRouterDeps {
  apiKeys: ApiKey[];
  agents: () => Map<string, UsageAgent>;
  reader: UsageReader;
  timezone: () => string;
  now?: () => number;
}

type Activity = 'busy' | 'idle';

export class UsageQueryError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export function parseUsageQuery(q: Record<string, unknown>, defaultRange: UsageRange = '7d'): { range: UsageRange; bucket: UsageBucket } {
  const range = q.range === undefined ? defaultRange : q.range;
  if (typeof range !== 'string' || !(USAGE_RANGES as readonly string[]).includes(range)) {
    throw new UsageQueryError('invalid_range', `range must be one of ${USAGE_RANGES.join(', ')}`);
  }
  const bucket = q.bucket === undefined ? (range === '24h' ? 'hour' : 'day') : q.bucket;
  if (bucket !== 'hour' && bucket !== 'day') throw new UsageQueryError('invalid_bucket', 'bucket must be hour or day');
  if (bucket === 'hour' && range !== '24h') throw new UsageQueryError('invalid_bucket', 'bucket=hour is only available for range=24h');
  return { range: range as UsageRange, bucket };
}

/** `busy` when one of the agent's sessions is processing a turn right now. */
export function agentActivity(agent: UsageAgent): Activity {
  const ids = agent.liveSessionIds?.() ?? [];
  return ids.some((id) => agent.agentSessionLiveStatus?.(id) === 'running') ? 'busy' : 'idle';
}

export function createUsageRouter(deps: UsageRouterDeps): Router {
  const router = Router();
  const now = deps.now ?? Date.now;
  router.use(['/v1/usage', '/v1/agents/:agentId/usage'], createApiAuthMiddleware(deps.apiKeys));

  /** Ledger usage for one agent, or undefined when it has none. A one-minute snapshot clock keeps the reader cache warm. */
  const usageOf = async (agent: UsageAgent, range: UsageRange, bucket: UsageBucket): Promise<AgentUsage | undefined> => {
    const source = agent.getDashboardSource?.();
    if (!source?.enabled) return undefined;
    const at = Math.floor(now() / 60_000) * 60_000;
    return deps.reader.read('usage', source.filename, { range, bucket, timezone: deps.timezone() || 'UTC', now: at });
  };

  router.get('/v1/agents/:agentId/usage', async (req: Request, res: Response) => {
    const apiKey = (req as Request & { apiKey: ApiKey }).apiKey;
    const { agentId } = req.params;
    if (!canAccessAgent(apiKey, agentId)) {
      res.status(403).json({ error: `API key does not have access to agent "${agentId}"` });
      return;
    }
    const agent = deps.agents().get(agentId);
    if (!agent) {
      res.status(404).json({ error: `Agent "${agentId}" not found` });
      return;
    }
    let query;
    try {
      query = parseUsageQuery(req.query as Record<string, unknown>);
    } catch (err) {
      res.status(400).json({ error: (err as UsageQueryError).code, message: (err as Error).message });
      return;
    }
    try {
      const usage = await usageOf(agent, query.range, query.bucket);
      res.set('Cache-Control', 'no-store');
      res.json({
        agentId,
        range: query.range,
        bucket: query.bucket,
        ...(usage ?? { from: null, to: null, totals: null, byModel: [], byRole: [], series: [] }),
        cost: null,
        source: usage ? 'token_ledger' : 'none',
      });
    } catch {
      res.status(503).json({ error: 'usage_unavailable' });
    }
  });

  router.get('/v1/usage', async (req: Request, res: Response) => {
    const apiKey = (req as Request & { apiKey: ApiKey }).apiKey;
    let query;
    try {
      query = parseUsageQuery({ range: (req.query as Record<string, unknown>).range }, '24h');
    } catch (err) {
      res.status(400).json({ error: (err as UsageQueryError).code, message: (err as Error).message });
      return;
    }
    try {
      const agents: Array<{ agentId: string; activity: Activity; totals: UsageTotals | null; source: 'token_ledger' | 'none' }> = [];
      let from: string | null = null;
      let to: string | null = null;
      for (const [agentId, agent] of deps.agents()) {
        if (!canAccessAgent(apiKey, agentId)) continue;
        // Sequential on purpose: the reader worker is single-threaded and bounds its own queue.
        const usage = await usageOf(agent, query.range, query.bucket);
        if (usage) { from = usage.from; to = usage.to; }
        agents.push({ agentId, activity: agentActivity(agent), totals: usage ? { ...emptyTotals(), ...usage.totals } : null, source: usage ? 'token_ledger' : 'none' });
      }
      res.set('Cache-Control', 'no-store');
      res.json({ range: query.range, from, to, agents, cost: null });
    } catch {
      res.status(503).json({ error: 'usage_unavailable' });
    }
  });

  return router;
}
