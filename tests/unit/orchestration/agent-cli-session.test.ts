import { EventEmitter } from 'events';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync, appendFileSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { AgentOrchestrationRuntime } from '../../../src/orchestration/runtime';
import { AgentCliSessions, resumeRejected } from '../../../src/orchestration/agent-cli-session';
import { OrchestrationStore } from '../../../src/orchestration/store';
import { transcriptPath } from '../../../src/config/claude-settings';
import { SessionStore } from '../../../src/session/store';
import { HistoryDB } from '../../../src/history/db';
import type { RuntimeProfile } from '../../../src/session/runtime-profile';
import type { SessionProcess } from '../../../src/session/process';
import type { AgentConfig, GatewayConfig } from '../../../src/types';

/** Stand in for the transcript Claude Code writes, which is what `--resume` reads. */
function writeTranscript(cwd: string, cliSessionId: string): string {
  const file = transcriptPath(cwd, cliSessionId);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: 'seeded' } }) + '\n');
  return file;
}

describe('AgentCliSessions', () => {
  let store: OrchestrationStore, cwd: string, written: string[];
  beforeEach(() => {
    store = new OrchestrationStore(':memory:', 'agent');
    cwd = mkdtempSync(join(tmpdir(), 'cli-session-'));
    written = [];
  });
  afterEach(() => {
    for (const file of written) { try { unlinkSync(file); } catch { /* already gone */ } }
    store.close();
    rmSync(cwd, { recursive: true, force: true });
  });

  it('starts a session, resumes the same id once its transcript exists, and keeps it stable', () => {
    const sessions = new AgentCliSessions(store);
    const first = sessions.resolve('session-a', cwd);
    expect(first).toMatchObject({ resume: false });
    expect(first.fallback).toBeUndefined(); // an ordinary cold start is not a fallback
    written.push(writeTranscript(cwd, first.id));
    expect(sessions.resolve('session-a', cwd)).toEqual({ id: first.id, resume: true });
    expect(sessions.resolve('session-a', cwd)).toEqual({ id: first.id, resume: true });
  });

  it('reports a fallback and mints a new id when the transcript is gone', () => {
    const sessions = new AgentCliSessions(store);
    const first = sessions.resolve('session-a', cwd);
    const file = writeTranscript(cwd, first.id);
    expect(sessions.resolve('session-a', cwd).resume).toBe(true);
    unlinkSync(file);
    const recovered = sessions.resolve('session-a', cwd);
    expect(recovered).toMatchObject({ resume: false, fallback: 'TRANSCRIPT_UNAVAILABLE' });
    expect(recovered.id).not.toBe(first.id);
  });

  it('treats an empty transcript as unresumable rather than resuming a truncated file', () => {
    const sessions = new AgentCliSessions(store);
    const first = sessions.resolve('session-a', cwd);
    const file = transcriptPath(cwd, first.id);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, '');
    written.push(file);
    expect(sessions.resolve('session-a', cwd)).toMatchObject({ resume: false, fallback: 'TRANSCRIPT_UNAVAILABLE' });
  });

  it('never resumes a transcript recorded under a different working directory', () => {
    const sessions = new AgentCliSessions(store);
    const first = sessions.resolve('session-a', cwd);
    written.push(writeTranscript(cwd, first.id));
    const moved = mkdtempSync(join(tmpdir(), 'cli-session-moved-'));
    try {
      expect(sessions.resolve('session-a', moved)).toMatchObject({ resume: false, fallback: 'WORKSPACE_CHANGED' });
    } finally { rmSync(moved, { recursive: true, force: true }); }
  });

  it('keeps separate agent sessions on separate CLI sessions', () => {
    const sessions = new AgentCliSessions(store);
    expect(sessions.resolve('session-a', cwd).id).not.toBe(sessions.resolve('session-b', cwd).id);
  });

  it('survives a gateway restart: a new instance over the same store still resumes', () => {
    const before = new AgentCliSessions(store);
    const first = before.resolve('session-a', cwd);
    written.push(writeTranscript(cwd, first.id));
    // The table lives in the orchestration database, so a fresh process reads the same row.
    const after = new AgentCliSessions(store);
    expect(after.resolve('session-a', cwd)).toEqual({ id: first.id, resume: true });
  });

  it('forgets a session so the next turn starts fresh', () => {
    const sessions = new AgentCliSessions(store);
    const first = sessions.resolve('session-a', cwd);
    written.push(writeTranscript(cwd, first.id));
    expect(sessions.resolve('session-a', cwd).resume).toBe(true);
    sessions.forget('session-a');
    const restarted = sessions.resolve('session-a', cwd);
    expect(restarted.resume).toBe(false);
    // Forgetting is a deliberate reset, so the restart is a cold start, not a reported fallback.
    expect(restarted.fallback).toBeUndefined();
  });

  // provider.getpod.ai rejects request bodies over 10 MiB with a misleading
  // "400 missing or invalid model field"; resuming such a transcript fails every turn.
  it('does not resume a transcript whose resumed context exceeds the request size limit', () => {
    const sessions = new AgentCliSessions(store);
    const first = sessions.resolve('session-a', cwd);
    const file = writeTranscript(cwd, first.id);
    written.push(file);
    // One ~11 MiB line stands in for a turn that carried several large images.
    appendFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: 'x'.repeat(11 * 1024 * 1024) } }) + '\n');
    expect(statSync(file).size).toBeGreaterThan(10 * 1024 * 1024);
    const recovered = sessions.resolve('session-a', cwd);
    expect(recovered).toMatchObject({ resume: false, fallback: 'TRANSCRIPT_TOO_LARGE' });
    expect(recovered.id).not.toBe(first.id);
    written.push(transcriptPath(cwd, recovered.id));
    // The fresh id is stored, so its own (small) transcript resumes normally.
    writeTranscript(cwd, recovered.id);
    expect(sessions.resolve('session-a', cwd)).toEqual({ id: recovered.id, resume: true });
  });

  it('measures only what --resume re-sends: context before the last compaction does not count', () => {
    const sessions = new AgentCliSessions(store);
    const first = sessions.resolve('session-a', cwd);
    const file = writeTranscript(cwd, first.id);
    written.push(file);
    appendFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: 'x'.repeat(11 * 1024 * 1024) } }) + '\n');
    appendFileSync(file, JSON.stringify({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted' }) + '\n');
    appendFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: 'after compaction' } }) + '\n');
    expect(sessions.resolve('session-a', cwd)).toEqual({ id: first.id, resume: true });
    // Growth after that compaction counts again once it alone passes the limit.
    appendFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: 'z'.repeat(9 * 1024 * 1024) } }) + '\n');
    const reset = sessions.resolve('session-a', cwd);
    expect(reset).toMatchObject({ resume: false, fallback: 'TRANSCRIPT_TOO_LARGE' });
    written.push(transcriptPath(cwd, reset.id));
  });

  it('never mistakes a message that quotes the boundary marker for a compaction', () => {
    const sessions = new AgentCliSessions(store);
    const first = sessions.resolve('session-a', cwd);
    const file = writeTranscript(cwd, first.id);
    written.push(file);
    // A string that merely mentions the marker is escaped JSON, never a boundary.
    appendFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: 'y'.repeat(11 * 1024 * 1024) + '"subtype":"compact_boundary"' } }) + '\n');
    expect(sessions.resolve('session-a', cwd)).toMatchObject({ resume: false, fallback: 'TRANSCRIPT_TOO_LARGE' });
  });

  it('counts only what --resume re-sends, not line metadata, toolUseResult copies or sidechains', () => {
    const sessions = new AgentCliSessions(store);
    const first = sessions.resolve('session-a', cwd);
    const file = writeTranscript(cwd, first.id);
    written.push(file);
    const big = 'b'.repeat(5 * 1024 * 1024);
    // ~5 MiB sent, but ~10 MiB on disk: the tool output is stored twice on the line.
    appendFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] }, toolUseResult: { stdout: big } }) + '\n');
    appendFileSync(file, JSON.stringify({ type: 'assistant', isSidechain: true, message: { role: 'assistant', content: big } }) + '\n');
    appendFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: big } }) + '\n');
    expect(statSync(file).size).toBeGreaterThan(15 * 1024 * 1024);
    expect(sessions.resolve('session-a', cwd)).toEqual({ id: first.id, resume: true });
    // This turn's own images ride in the same request and count against the limit.
    // Images that alone fill the limit would not fit a fresh session either: they do not reset it.
    expect(sessions.resolve('session-a', cwd, false, 9 * 1024 * 1024)).toEqual({ id: first.id, resume: true });
    expect(sessions.resolve('session-a', cwd, false, 4 * 1024 * 1024)).toMatchObject({ resume: false, fallback: 'TRANSCRIPT_TOO_LARGE' });
  });

  it('only a top-level compact_boundary record ends the scan, not one nested in tool output', () => {
    const sessions = new AgentCliSessions(store);
    const first = sessions.resolve('session-a', cwd);
    const file = writeTranscript(cwd, first.id);
    written.push(file);
    appendFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: 'x'.repeat(11 * 1024 * 1024) } }) + '\n');
    appendFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'parsed' }] }, toolUseResult: { records: [{ type: 'system', subtype: 'compact_boundary' }] } }) + '\n');
    expect(sessions.resolve('session-a', cwd)).toMatchObject({ resume: false, fallback: 'TRANSCRIPT_TOO_LARGE' });
  });

  it('recognises only Claude Code\'s own refusal to resume', () => {
    expect(resumeRejected('No conversation found with session ID: 123')).toBe(true);
    expect(resumeRejected('Error: Session ID 123 is already in use.')).toBe(false);
    expect(resumeRejected(null)).toBe(false);
    expect(resumeRejected(undefined)).toBe(false);
  });
});

describe('agent decision turns over one CLI session', () => {
  it('starts a fresh CLI session, reseeds history and tells the user when the transcript is too large to resume', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cli-turn-large-')), dir = join(root, 'a'), workspace = join(dir, 'workspace');
    mkdirSync(workspace, { recursive: true }); writeFileSync(join(workspace, 'CLAUDE.md'), 'Identity');
    const agent = { id: 'a', description: 'fixture', env: '', workspace, claude: { model: 'fixture', extraFlags: [] } } as AgentConfig;
    const gateway = { gateway: { orchestration: true, headless: true }, agents: [agent] } as GatewayConfig;
    const sessions = new SessionStore(root), history = HistoryDB.forAgent(root, 'a'), sid = randomUUID();
    await sessions.ensureApiSession('a', 'chat', sid);
    const observed: Array<RuntimeProfile['cliSession']> = [], excluded: string[][] = [];
    const runtime = await AgentOrchestrationRuntime.open(agent, gateway, dir, sessions, history, {
      createAgentSession: async (_id, profile) => {
        observed.push(profile.cliSession); excluded.push(profile.excludedHistoryOperationIds ?? []);
        return Object.assign(new EventEmitter(), {
          start: async () => {}, stop: async () => {},
          sendMessage: function (this: EventEmitter) { this.emit('output', JSON.stringify({ type: 'result', result: 'Done.' })); },
        }) as unknown as SessionProcess;
      }, releaseAgentSession: async () => {},
    });
    const scope = { agentId: 'a', agentSessionId: sid, source: 'api' as const, accountId: 'owner', chatId: 'chat', threadKey: '', principalId: 'owner' };
    const send = () => runtime.send({ scope, text: 'do the work' }, { execute: true, writeMemory: false }, { timeoutMs: 2000 });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await send();
      const oversized = writeTranscript(workspace, observed[0]!.id);
      appendFileSync(oversized, JSON.stringify({ type: 'user', message: { role: 'user', content: 'x'.repeat(11 * 1024 * 1024) } }) + '\n');
      // /compact would send the same oversized body, so it is refused with the real reason.
      await expect(runtime.compactSession(sid)).rejects.toMatchObject({ code: 'CLI_TRANSCRIPT_TOO_LARGE' });
      await send();
      // Never --resume: a fresh id means SessionProcess seeds the recent history instead.
      expect(observed[1]).toMatchObject({ resume: false });
      expect(observed[1]!.id).not.toBe(observed[0]!.id);
      const events = runtime.store.all("SELECT payload_json FROM conversation_events WHERE type='session.transcript_unavailable'");
      expect(events.map(row => JSON.parse(String(row.payload_json)).payload.reason)).toEqual(['TRANSCRIPT_TOO_LARGE']);
      const notices = runtime.store.all("SELECT r.id,r.generated_text FROM assistant_responses r JOIN conversation_decisions d ON d.id=r.decision_id WHERE d.kind='notice'");
      expect(notices.map(row => String(row.generated_text))).toEqual([expect.stringContaining('too large')]);
      // The notice is for the user; the reseeded context must not read it as the agent's own reply.
      expect(excluded[1]).toContain(`response:${notices[0].id}`);
    } finally {
      warn.mockRestore();
      for (const id of observed) { if (id) { try { unlinkSync(transcriptPath(workspace, id.id)); } catch { /* not written */ } } }
      await runtime.close(); (history as never as {db:{close():void}}).db.close(); HistoryDB.evict(root, 'a');
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('resumes the same CLI session on the next turn and records an explicit fallback when the transcript vanishes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cli-turn-')), dir = join(root, 'a'), workspace = join(dir, 'workspace');
    mkdirSync(workspace, { recursive: true }); writeFileSync(join(workspace, 'CLAUDE.md'), 'Identity');
    const agent = { id: 'a', description: 'fixture', env: '', workspace, claude: { model: 'fixture', extraFlags: [] } } as AgentConfig;
    const gateway = { gateway: { orchestration: true, headless: true }, agents: [agent] } as GatewayConfig;
    const sessions = new SessionStore(root), history = HistoryDB.forAgent(root, 'a'), sid = randomUUID();
    await sessions.ensureApiSession('a', 'chat', sid);
    const observed: Array<RuntimeProfile['cliSession']> = [];
    const runtime = await AgentOrchestrationRuntime.open(agent, gateway, dir, sessions, history, {
      createAgentSession: async (_id, profile) => {
        observed.push(profile.cliSession);
        return Object.assign(new EventEmitter(), {
          start: async () => {}, stop: async () => {},
          sendMessage: function (this: EventEmitter, text: string) { if(text==='/compact') this.emit('output',JSON.stringify({type:'system',subtype:'compact_boundary'})); this.emit('output', JSON.stringify({ type: 'result', result: 'Done.' })); },
        }) as unknown as SessionProcess;
      }, releaseAgentSession: async () => {},
    });
    const scope = { agentId: 'a', agentSessionId: sid, source: 'api' as const, accountId: 'owner', chatId: 'chat', threadKey: '', principalId: 'owner' };
    const send = () => runtime.send({ scope, text: 'do the work' }, { execute: true, writeMemory: false }, { timeoutMs: 2000 });
    const transcripts: string[] = [];
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await send();
      expect(observed[0]).toMatchObject({ resume: false });
      const cliSessionId = observed[0]!.id;
      // Claude Code writes the transcript during the turn; stand in for it here.
      transcripts.push(writeTranscript(workspace, cliSessionId));

      await send();
      // Same id, now resumed: that is what lets the second turn reuse the first turn's prefix.
      expect(observed[1]).toEqual({ id: cliSessionId, resume: true });
      expect(runtime.store.all("SELECT type FROM conversation_events WHERE type='session.transcript_unavailable'")).toHaveLength(0);
      expect(warn).not.toHaveBeenCalled();

      const historyBefore = await sessions.loadSession('a',sid);
      const decisionsBefore = runtime.store.get('SELECT COUNT(*) n FROM conversation_decisions')!.n;
      const compact = runtime.compactSession(sid);
      expect(runtime.isCompacting(sid)).toBe(true);
      await expect(runtime.compactSession(sid)).rejects.toMatchObject({code:'AGENT_BUSY'});
      await compact;
      expect(runtime.isCompacting(sid)).toBe(false);
      expect(observed[2]).toEqual({id:cliSessionId,resume:true});
      expect(await sessions.loadSession('a',sid)).toEqual(historyBefore);
      expect(runtime.store.get('SELECT COUNT(*) n FROM conversation_decisions')!.n).toBe(decisionsBefore);
      observed.pop();
      unlinkSync(transcripts.pop()!);
      await send();
      expect(observed[2]).toMatchObject({ resume: false });
      expect(observed[2]!.id).not.toBe(cliSessionId);
      const events = runtime.store.all("SELECT payload_json FROM conversation_events WHERE type='session.transcript_unavailable'");
      expect(events).toHaveLength(1);
      expect(JSON.parse(String(events[0].payload_json)).payload).toMatchObject({ sessionId: sid, reason: 'TRANSCRIPT_UNAVAILABLE' });
      // Fail loud, not silent: the fallback is logged as well as recorded.
      const logged = warn.mock.calls.map(call => String(call[0])).find(line => line.includes('could not be resumed'));
      expect(logged).toBeDefined();
      expect(JSON.parse(logged!)).toMatchObject({ level: 'warn', sessionId: sid, reason: 'TRANSCRIPT_UNAVAILABLE' });
      const beforeReset = await sessions.loadSession('a',sid);
      const previousId = observed[2]!.id;
      transcripts.push(writeTranscript(workspace,previousId));
      runtime.resetSessionContext(sid);
      expect(await sessions.loadSession('a',sid)).toEqual(beforeReset);
      await send();
      expect(observed[3]!.resume).toBe(false);
      expect(observed[3]!.id).not.toBe(previousId);
      transcripts.push(writeTranscript(workspace,observed[3]!.id));
      await send();
      expect(observed[4]).toEqual({id:observed[3]!.id,resume:true});
    } finally {
      warn.mockRestore();
      for (const file of transcripts) { try { unlinkSync(file); } catch { /* already gone */ } }
      for (const id of observed) { if (id) { try { unlinkSync(transcriptPath(workspace, id.id)); } catch { /* not written */ } } }
      await runtime.close(); (history as never as {db:{close():void}}).db.close(); HistoryDB.evict(root, 'a');
      rmSync(root, { recursive: true, force: true });
    }
  });
});
