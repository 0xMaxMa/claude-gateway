import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { OrchestrationStore } from '../../../src/orchestration/store';
import { recordTokenTurn } from '../../../src/orchestration/token-ledger';
import { DashboardReader } from '../../../src/orchestration/dashboard-reader';

// The `usage` operation through the real isolated reader worker (built by `npm run build`).
const usage = (n: number) => ({ inputTokens: n, cacheCreationTokens: 0, cacheReadTokens: 0, outputTokens: 1, totalTokens: n + 1 });

test('the reader worker aggregates an agent ledger for GET /v1/agents/:id/usage', async () => {
  const root = mkdtempSync(join(tmpdir(), 'usage-worker-'));
  const file = join(root, 'orchestration.db');
  const store = new OrchestrationStore(file, 'a');
  const reader = new DashboardReader(join(process.cwd(), 'dist/orchestration/dashboard-reader-worker.js'));
  try {
    store.acceptInput({ scope: { agentId: 'a', agentSessionId: 'session', source: 'api', accountId: 'owner', chatId: 'chat', threadKey: '', principalId: 'owner' }, text: 'work' });
    const now = Date.parse('2026-12-15T09:00:00Z');
    recordTokenTurn(store, { id: 't1', sessionId: 'session', role: 'agent', category: 'input', startedAt: now - 3_600_000, toolIds: [], inputTokens: 10, totalTokens: 11, usage: usage(10), model: 'claude-opus-5-5' } as never);
    recordTokenTurn(store, { id: 't2', sessionId: 'session', role: 'worker', category: 'worker', startedAt: now - 60_000, toolIds: [], inputTokens: 20, totalTokens: 21, usage: usage(20) } as never);
    const result = await reader.read('usage', file, { range: '24h', bucket: 'hour', timezone: 'UTC', now });
    expect(result.totals).toEqual({ turns: 2, sessions: 1, inputTokens: 30, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 32 });
    expect(result.byRole).toEqual([{ role: 'agent', turns: 1, totalTokens: 11 }, { role: 'worker', turns: 1, totalTokens: 21 }]);
    expect(result.series).toHaveLength(10);
    expect(result.series[8]).toEqual({ t: '2026-12-15T08:00:00.000Z', turns: 2, totalTokens: 32 });
  } finally {
    await reader.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
