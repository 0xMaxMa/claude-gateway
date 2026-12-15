import type { DatabaseSync } from 'node:sqlite';

/**
 * Open orchestration work of one agent, for the GetPod Memory tab's "pending"
 * block (issue #718): tasks that have not reached a terminal state, and the
 * questions workers are waiting on. Read inside the dashboard reader worker from
 * the agent's orchestration.db.
 *
 * `owner` limits the result to tasks whose conversation that principal owns (a
 * scoped API key sees only its own work); `null` is the admin view, every task.
 * Text is returned raw here; the HTTP layer redacts it.
 */

export const PENDING_LIMIT = 50;

export interface PendingTask { taskId: string; sessionId: string; title: string; state: string; updatedAt: string }
export interface PendingQuestion { taskId: string; sessionId: string; questionId: string; prompt: string; askedAt: string }
export interface PendingWork { tasks: PendingTask[]; questions: PendingQuestion[]; truncated: boolean }

export function readPendingWork(db: DatabaseSync, owner: string | null, limit = PENDING_LIMIT): PendingWork {
  const empty: PendingWork = { tasks: [], questions: [], truncated: false };
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'").get()) return empty;
  const ownerClause = owner === null ? '' : "AND json_extract(snapshot_json,'$.ownerPrincipalId')=?";
  const params: Array<string | number> = owner === null ? [limit + 1] : [owner, limit + 1];
  const rows = db.prepare(`SELECT id, state, updated_at,
      json_extract(snapshot_json,'$.title') title,
      json_extract(snapshot_json,'$.agentSessionId') session_id,
      json_extract(snapshot_json,'$.pendingQuestion') question
    FROM tasks WHERE state NOT IN ('completed','failed','cancelled') ${ownerClause}
    ORDER BY updated_at DESC, id DESC LIMIT ?`).all(...params) as Array<Record<string, unknown>>;
  const out: PendingWork = { tasks: [], questions: [], truncated: rows.length > limit };
  for (const row of rows.slice(0, limit)) {
    const updatedAt = new Date(Number(row.updated_at)).toISOString();
    const sessionId = typeof row.session_id === 'string' ? row.session_id : '';
    out.tasks.push({ taskId: String(row.id), sessionId, title: typeof row.title === 'string' ? row.title : '', state: String(row.state), updatedAt });
    if (row.state === 'waiting_input' && typeof row.question === 'string') {
      let q: { questionId?: unknown; text?: unknown } | null = null;
      try { q = JSON.parse(row.question) as { questionId?: unknown; text?: unknown }; } catch { q = null; }
      if (q && typeof q.questionId === 'string' && typeof q.text === 'string') {
        out.questions.push({ taskId: String(row.id), sessionId, questionId: q.questionId, prompt: q.text, askedAt: updatedAt });
      }
    }
  }
  return out;
}
