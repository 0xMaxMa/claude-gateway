import { Router, Request, Response } from 'express';
import { ApiKey } from '../types';
import { canAccessAgent, createApiAuthMiddleware, isAdmin } from './auth';
import { redactLine } from '../cli/redact';
import { activitySummary, MaintenanceReader, readMemoryActivity } from './memory-activity';
import { dashboardSince } from '../ui/dashboard-range';
import { apiPrincipal } from '../orchestration/identity';
import type { PendingWork } from '../orchestration/pending-work';

/**
 * `GET /api/v1/agents/:agentId/memory-overview` — the read-only summary behind the
 * GetPod Memory tab (issue #718): recent memory maintenance runs (dreams and
 * session compactions) and the agent's open tasks and questions.
 *
 * The path is `memory-overview`, not `memory/overview`: `/v1/agents/:id/memory/:noteId`
 * is the knowledge note API (#711), where `overview` would read as a note id.
 *
 * - `activity`: the scoped equivalent of the admin `/dashboard/memory-activity`, for
 *   one agent, newest first, paged with an opaque `before` cursor.
 * - `pending`: non-terminal tasks and pending questions. An admin key sees all of
 *   them; any other key only the tasks of conversations its principal owns.
 *   `null` when the agent has no orchestration (unknown, not "none").
 * - `handoff`: always `null` until auto-reset with a handoff summary exists (#688).
 *
 * Summaries, titles and question text pass the secret redaction rules.
 */

export const OVERVIEW_DEFAULT_LIMIT = 20;
export const OVERVIEW_MAX_LIMIT = 100;
const ACTIVITY_CACHE_MS = 5_000;
const RANGES = ['24h', '7d', '30d', '90d', 'all'] as const;
const FREE_TEXT_FIELDS = ['summary', 'outcome', 'error', 'message', 'reason'] as const;

export interface OverviewAgent extends MaintenanceReader {
  getDashboardSource?: () => { filename: string; enabled?: boolean };
}

export interface OverviewReader {
  read(operation: 'compaction' | 'pending', filename: string, options: Record<string, unknown>): Promise<any>;
}

export interface MemoryOverviewDeps {
  apiKeys: ApiKey[];
  agents: () => Map<string, OverviewAgent>;
  agentsRoot: () => string;
  reader: OverviewReader;
  timezone: () => string;
  now?: () => number;
}

interface Cursor { s: number; i: string }

function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

function decodeCursor(raw: unknown): Cursor | null {
  if (typeof raw !== 'string') return null;
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { s?: unknown; i?: unknown };
    if (Number.isFinite(v.s) && typeof v.i === 'string') return { s: v.s as number, i: v.i };
  } catch {
    // fall through
  }
  return null;
}

/** Newest-first order of readMemoryActivity: startedAt desc, then id desc. */
function isAfter(run: { startedAt: number; id: unknown }, c: Cursor): boolean {
  return run.startedAt < c.s || (run.startedAt === c.s && String(run.id).localeCompare(c.i) < 0);
}

function redactPending(p: PendingWork): PendingWork {
  return {
    tasks: p.tasks.map((t) => ({ ...t, title: redactLine(t.title).slice(0, 400) })),
    questions: p.questions.map((q) => ({ ...q, prompt: redactLine(q.prompt).slice(0, 2000) })),
    truncated: p.truncated,
  };
}

export function createMemoryOverviewRouter(deps: MemoryOverviewDeps): Router {
  const router = Router();
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { until: number; value: Promise<Awaited<ReturnType<typeof readMemoryActivity>>> }>();
  const path = '/v1/agents/:agentId/memory-overview';
  router.use(path, createApiAuthMiddleware(deps.apiKeys));

  const activityOf = (agentId: string, agent: OverviewAgent, before: Cursor | null, limit: number) => {
    const key = JSON.stringify([agentId,before,limit]);
    const hit = cache.get(key);
    if (hit && hit.until > now()) return hit.value;
    const value = readMemoryActivity(
      new Map([[agentId, agent]]),
      deps.agentsRoot(),
      (filename, id, page) => deps.reader.read('compaction', filename, { agentId: id, before: page?.before, limit: page?.limit }),
      {before,limit:limit+1},
    );
    if (cache.size >= 64) cache.delete(cache.keys().next().value!);
    cache.set(key, { until: now() + ACTIVITY_CACHE_MS, value });
    value.catch(() => cache.delete(key));
    return value;
  };

  router.get(path, async (req: Request, res: Response) => {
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
    const q = req.query as Record<string, unknown>;
    const range = q.range === undefined ? '7d' : q.range;
    if (typeof range !== 'string' || !(RANGES as readonly string[]).includes(range)) {
      res.status(400).json({ error: 'invalid_range', message: `range must be one of ${RANGES.join(', ')}` });
      return;
    }
    let limit = OVERVIEW_DEFAULT_LIMIT;
    if (q.limit !== undefined) {
      const raw = String(q.limit);
      const n = Number(raw);
      if (!/^\d+$/.test(raw) || n < 1) {
        res.status(400).json({ error: 'invalid_limit', message: `limit must be a positive integer (max ${OVERVIEW_MAX_LIMIT})` });
        return;
      }
      limit = Math.min(n, OVERVIEW_MAX_LIMIT);
    }
    const before = q.before === undefined ? null : decodeCursor(q.before);
    if (q.before !== undefined && !before) {
      res.status(400).json({ error: 'invalid_cursor', message: 'before must be a nextBefore value from an earlier response' });
      return;
    }

    try {
      const since = dashboardSince(range, now(), deps.timezone() || 'UTC');
      const [activity, pending] = await Promise.all([
        activityOf(agentId, agent, before, limit),
        (async (): Promise<PendingWork | null> => {
          const source = agent.getDashboardSource?.();
          if (!source || source.enabled === false) return null;
          const owner = isAdmin(apiKey) ? null : apiPrincipal(apiKey);
          const work = (await deps.reader.read('pending', source.filename, { owner })) as PendingWork | undefined;
          return redactPending(work ?? { tasks: [], questions: [], truncated: false });
        })(),
      ]);
      const inRange = activity.runs.filter((run) => run.startedAt >= since && (!before || isAfter(run, before)));
      const page = inRange.slice(0, limit);
      const last = page[page.length - 1];
      res.set('Cache-Control', 'no-store');
      res.json({
        agentId,
        range,
        activity: {
          runs: page.map((run) => {
            // Redact full values before activitySummary cuts them: a token fragment at
            // the display boundary may be too short for the redaction rules to recognise.
            // Copy the record so cached activity stays unchanged. Ids must survive.
            const safeRun = { ...run };
            for (const key of FREE_TEXT_FIELDS) if (typeof safeRun[key] === 'string') safeRun[key] = redactLine(safeRun[key]);
            return activitySummary(safeRun);
          }),
          nextBefore: inRange.length > limit && last ? encodeCursor({ s: last.startedAt, i: String(last.id) }) : null,
          unavailable: activity.unavailable,
        },
        pending,
        handoff: null,
      });
    } catch {
      res.status(503).json({ error: 'memory_overview_unavailable' });
    }
  });

  return router;
}
