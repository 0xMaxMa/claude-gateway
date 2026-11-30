import { resolveCodexCredentials, CodexReadinessError, CodexCredentials } from '../../session/codex-auth';
import { resolveCodexRuntime } from '../../session/codex-runtime';
import { inspectSelectedCodexRuntime } from '../../session/codex-container-runtime';
import { recordTokenTurn } from '../token-ledger';
import { storedReplyContext, resolveStoredReply } from '../reply-context';
import { observeToolRepetition } from './tool-repetition';
import { taskDirective } from './task-directive';
import { personaWorkspaceRules, SHARED_PERSONA_RULES } from '../source-policy';
import { browserRouting } from '../browser-routing';
import { confirmToolsContext } from '../connector-context';
import { discoverCliSkills } from '../cli-skills';
import { discoverWorkerExtensions } from '../../session/worker-extensions';
import { ProcessActivitySampler } from '../process-activity';
import { cleanupPersistedProcess, processFingerprint } from '../process-supervisor';
import { resolveOrchestrationConfig } from '../config';
import { taskFailure } from './failure';
import { payloadHash } from '../store';
import { containerNode, validateContainer } from '../container';
import { sandboxPool, usesConversationSandbox, type SandboxLease } from '../../apps/conversation-sandbox';
import { toolActivity } from '../tool-activity';
import { extractFrontmatter } from '../../skills/parser';
import { dirname, join, relative } from 'path';
import { pathWithin } from '../../utils/paths';
import { readFile, writeFile, realpath, mkdir, cp, lstat } from 'fs/promises';
import type { AgentConfig, GatewayConfig } from '../../types';
import { SessionStore } from '../../session/store';
import { SessionProcess } from '../../session/process';
import { CodexProcess, cleanupCodexSessions } from '../../session/codex-process';
import { resolveWorkerHarness } from '../worker-harness';
import { TaskBridge } from '../bridge';
import { TaskService } from './service';
import { TaskWorkspaces } from './workspace';
import { TaskAttempt, TaskSnapshot, OrchestrationError } from '../types';
import type { SessionCwd } from '../../session/cwd';
import { realpathWithin } from '../../utils/paths';
import { WorkerDriver, WorkerHandle } from './scheduler';
import { startProcessTurn } from '../process-turn';
import { randomUUID } from 'crypto';
import { gatewayCapacity } from '../capacity';
import { resolveSharedConfig, sharedVaultDir } from '../../agent/knowledge';
import { agentMemoryBudget, composeChatMemory } from '../../agent/workspace-loader';
import { MediaStore } from '../../history/media-store';
import { providerFailure, ProviderPermit } from '../provider-admission';
import type { ResolvedCodexProviderIdentity } from '../provider-scope';
import type { ProviderRefusal } from '../../session/provider-refusal';
import { PSTACK_PLUGIN_ID, pstackModels, pstackPluginInfo } from '../../pstack/plugin-info';
import { renderPstackSheet } from '../../pstack/sheet';
import { SUBAGENT_READONLY, pstackWorkerNote } from '../../pstack/overlay';
import { chatSessionTranscripts, pstackReflectNote } from '../../pstack/reflect';
import { SUBAGENT_MAX_DEPTH } from '../subagent-tool-schemas';
import type { Effort } from '../../agent/model-registry';
import { restartResumeBrief } from '../restart-resume';
import { containerResumableBytes, MAX_RESUMABLE_TRANSCRIPT_BYTES, workerTranscriptTooLarge } from '../agent-cli-session';

// Codex accepts low|medium|high|xhigh; Claude's `max` (a pstack template, or inherited) runs at Codex's highest.
const codexEffort = (effort: Effort): Exclude<Effort, 'max'> => effort === 'max' ? 'xhigh' : effort;

function boundedDiffText(text: string): string {
  let result = text.slice(0, 8192);
  while (Buffer.byteLength(JSON.stringify(result)) > 16000) result = result.slice(0, Math.floor(result.length / 2));
  return result.replace(/[\uD800-\uDBFF]$/, '');
}

/** The chat's folder must still be where admission pinned the task; a moved, renamed or held folder never falls back. */
async function startCwd(tasks: TaskService, task: TaskSnapshot): Promise<SessionCwd | undefined> {
  const stored = tasks.taskCwd(task);
  if (!stored) return undefined;
  if (task.resourceProfile?.mode !== 'host') throw new OrchestrationError('CWD_UNSUPPORTED_AGENT', 'Folder-bound tasks run only in host workspace mode. No worker was started.');
  const root = task.resourceProfile?.projectRoot ?? '';
  const cwd = tasks.cwd ? await tasks.cwd.resolver.resolve(stored) : undefined;
  const dir = cwd?.ok ? await realpathWithin(cwd.value.dir, root) : undefined;
  if (!cwd?.ok || dir !== root) throw new OrchestrationError('CWD_UNAVAILABLE', 'The chat\'s working folder is no longer available. No worker was started.');
  return cwd.value;
}
export class ClaudeWorkerDriver implements WorkerDriver {
  private readonly instanceId = randomUUID();
  constructor(private readonly agent: AgentConfig, private readonly gateway: GatewayConfig, private readonly tasks: TaskService,
    private readonly bridge: TaskBridge, private readonly workspaces: TaskWorkspaces, private readonly privateRoot: string, private readonly onManagedTurn?: (sessionId: string, text: string, metrics: import('../process-turn').ManagedTurnMetrics, skills?: string[]) => void,
    private readonly revalidateProvider?: (task: TaskSnapshot, permit: ProviderPermit, harness: 'claude' | 'codex', model?: string, resolvedIdentity?: ResolvedCodexProviderIdentity) => void) {}
  async cleanup(attempt: TaskAttempt): Promise<boolean> {
    // No worker was ever spawned for this attempt, so there is nothing to stop (#666).
    if (attempt.processSpawn === 'not_requested') return true;
    // Stopping a docker client does not prove its container execution stopped.
    if (this.agent.type === 'app-agent') return false;
    return cleanupPersistedProcess(attempt.processIdentity);
  }
  reserve(taskId: string): (() => void) | undefined { return gatewayCapacity(this.gateway).acquireWorker(this.agent.id, taskId, true, this.tasks.ancestorIds(taskId)); }
  available(taskId: string): boolean { return this.workspaces.available(taskId); }
  release(taskId: string): Promise<void> { return this.workspaces.release(taskId); }
  async start(task: TaskSnapshot, attempt: TaskAttempt, capacityReserved = false, providerPermit?: ProviderPermit): Promise<WorkerHandle> {
    // Isolate mode (#609): the attempt executes in its conversation's own sandbox,
    // held until its process is stopped so the sandbox is never reaped under it.
    let lease: SandboxLease | undefined;
    if (usesConversationSandbox(this.agent)) {
      const conversation = this.tasks.store.get('SELECT source, chat_id FROM conversations WHERE id=?', task.conversationId)!;
      lease = await sandboxPool.acquire(this.agent, { source: String(conversation.source), chatId: String(conversation.chat_id), sessionId: task.agentSessionId });
    }
    try {
      const handle = await this.startAttempt(task, attempt, capacityReserved, providerPermit, lease ? { ...this.agent, container: lease.container } : this.agent);
      if (lease) void handle.result.finally(() => lease!.release()).catch(() => {});
      return handle;
    } catch (error) { lease?.release(); throw error; }
  }

  private async startAttempt(task: TaskSnapshot, attempt: TaskAttempt, capacityReserved: boolean, providerPermit: ProviderPermit | undefined, execAgent: AgentConfig): Promise<WorkerHandle> {
    if (!['default-worker', 'media-worker', 'skill-worker'].includes(task.targetProfile) || !task.capabilities.execute) throw new OrchestrationError('EXECUTION_DENIED');
    const cwd = await startCwd(this.tasks, task);
    if (task.targetProfile === 'default-worker' && task.resourceProfile?.mode === 'shared-lock') {
      const [project, identity] = await Promise.all([realpath(task.resourceProfile.projectRoot), realpath(this.agent.workspace)]);
      if (pathWithin(identity, project) || pathWithin(project, identity)) throw new OrchestrationError('SHARED_PROJECT_MUST_DIFFER_FROM_IDENTITY_WORKSPACE');
    }
    if (this.agent.type === 'app-agent') {
      if (task.resourceProfile?.mode !== 'container') throw new OrchestrationError('CONTAINER_WORKSPACE_REQUIRED');
      await validateContainer(this.agent);
    }
    const workspace = await this.workspaces.prepare(task.taskId);
    const current = this.tasks.store.task(task.taskId)!;
    if (current.state !== 'starting' || current.activeAttemptId !== attempt.attemptId) throw new OrchestrationError('ATTEMPT_CANCELLED_BEFORE_START');
    const directory = join(this.privateRoot, attempt.attemptId);
    let harness = resolveWorkerHarness(this.agent, this.gateway, task.model ?? this.agent.claude.model);
    if (cwd && harness.harness === 'codex') throw new OrchestrationError('CWD_UNSUPPORTED_AGENT', 'Folder-bound tasks cannot run on the Codex worker harness. No worker was started.');
    let authFingerprint: string | undefined;
    let resolvedCredentials: Readonly<CodexCredentials> | undefined;
    if (harness.harness === 'codex') {
      try {
        if (task.skill?.invocation === 'cli' && !task.skill.filePath) {
          const inventory = await discoverWorkerExtensions(execAgent, this.gateway, workspace.path, 'codex');
          const installed = inventory.skills.find(skill => skill.name === task.skill!.name || skill.aliases?.includes(task.skill!.name));
          if (installed) task.skill = { ...task.skill, filePath: installed.filePath, resourceRoot: installed.resourceRoot, fileScope: installed.fileScope, content: installed.fileScope === 'container' ? installed.content ?? '' : await readFile(installed.filePath, 'utf8') };
        }
        if (task.skill?.invocation === 'cli' && !task.skill.filePath) throw new CodexReadinessError('CODEX_SKILL_UNAVAILABLE', 'The native command has no installed skill file to transfer to Codex.');
        const runtime = resolveCodexRuntime(harness.config.bin, this.agent.workspace);
        const credentials = await resolveCodexCredentials({ ...harness.config, bin: runtime.executable, allowDockerHost: this.agent.type === 'app-agent' });
        resolvedCredentials = Object.freeze({ ...credentials, ...(credentials.chatgpt ? { chatgpt: Object.freeze({ ...credentials.chatgpt }) } : {}) });
        authFingerprint = resolvedCredentials.fingerprint;
        if (this.agent.type === 'app-agent') await inspectSelectedCodexRuntime(this.agent, runtime);
      } catch (error) {
        const selector = this.agent.workers?.harness ?? this.gateway.gateway.workers?.harness ?? 'auto';
        if (selector !== 'auto' || attempt.harness) throw error;
        harness = { ...harness, harness: 'claude' };
        resolvedCredentials = undefined;
        authFingerprint = undefined;
        this.tasks.store.transaction(() => this.tasks.store.appendEvent(task.conversationId, 'worker.harness_fallback',
          { taskId: task.taskId, from: 'codex', to: 'claude', reason: error instanceof CodexReadinessError ? error.code : 'CODEX_RUNTIME_UNAVAILABLE' }, task.taskId));
      }
    }
    const afterReadiness = this.tasks.store.task(task.taskId);
    if (afterReadiness?.state !== 'starting' || afterReadiness.activeAttemptId !== attempt.attemptId) throw new OrchestrationError('ATTEMPT_CANCELLED_BEFORE_START');
    // Persist the actual execution choice; pool fingerprints prevent cross-harness resume.
    if (attempt.harness && attempt.harness !== harness.harness) throw new OrchestrationError('WORKER_HARNESS_CHANGED');
    attempt.harness = harness.harness;
    // Claude Code only understands a `[1m]` suffix; `[200k]` is its default window.
    const claudeModel = (task.model ?? this.agent.claude.model).replace(/\[200k\]$/i, '');
    attempt.harnessModel = harness.harness === 'codex' ? harness.config.model : claudeModel;
    if (task.effort) attempt.effort = task.effort;
    this.tasks.store.transaction(() => this.tasks.store.saveAttempt(attempt));
    const cliSkill = task.skill?.invocation === 'cli' && harness.harness !== 'codex';
    const invokedSkill = task.skill ? (cliSkill ? task.skill.name : `orchestration-task:${task.skill.name}`) : undefined;
    if (cliSkill) {
      const installed = await discoverCliSkills(execAgent, workspace.path);
      if (!installed.some(skill => skill.name === task.skill!.name)) throw new OrchestrationError('CLI_SKILL_UNAVAILABLE', 'The selected skill is unavailable in this worker harness; no host/container fallback was attempted.');
    }
    const containerSkill = task.skill?.fileScope === 'container' && !cliSkill ? { name: task.skill.name, filePath: task.skill.filePath, resourceRoot: task.skill.resourceRoot ?? dirname(task.skill.filePath), content: task.skill.content } : undefined;
    if (containerSkill && this.agent.type !== 'app-agent') throw new OrchestrationError('CONTAINER_SKILL_REQUIRES_CONTAINER');
    const skillPluginDir = task.skill && !cliSkill && !containerSkill ? join(directory, 'skill-plugin') : undefined;
    if (task.skill && !cliSkill && !containerSkill) {
      if (task.skill.requires?.plugins?.length) throw new OrchestrationError('SKILL_PLUGIN_UNAVAILABLE');
      const destination = join(skillPluginDir!, 'skills', task.skill.name);
      await mkdir(join(skillPluginDir!, '.claude-plugin'), { recursive: true, mode: 0o700 });
      await writeFile(join(skillPluginDir!, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'orchestration-task', description: 'Assigned task skill only', version: '1.0.0' }), { mode: 0o600 });
      await mkdir(destination, { recursive: true, mode: 0o700 });
      // Keep relative references/scripts available; the invoked body is pinned at admission.
      const resourceRoot = task.skill.resourceRoot ?? dirname(task.skill.filePath);
      const entry = relative(resourceRoot, task.skill.filePath);
      if (!pathWithin(resourceRoot, task.skill.filePath)) throw new OrchestrationError('SKILL_RESOURCE_PATH_INVALID');
      let resourceBytes = 0;
      await cp(resourceRoot, destination, { recursive: true, dereference: false, filter: async source => {
        const stat = await lstat(source);
        if (stat.isSymbolicLink() || !stat.isFile() && !stat.isDirectory()) return false;
        if (stat.isFile() && (resourceBytes += stat.size) > 10 * 1024 * 1024) throw new OrchestrationError('SKILL_RESOURCES_TOO_LARGE');
        return true;
      } });
      await writeFile(join(destination, entry), task.skill.content, { mode: 0o600 });
      await writeFile(join(destination, 'SKILL.md'), `---\nname: ${task.skill.name}\ndescription: Assigned installed skill\n---\n${entry === 'SKILL.md' ? extractFrontmatter(task.skill.content)?.body ?? task.skill.content : `Read and follow ${entry}. Resolve file-relative references from that file's directory and plugin-relative references from this directory. The assigned instructions are pinned in that file.`}`, { mode: 0o600 });
    }
    const revision = this.tasks.revision(task.taskId, attempt.revision);
    const directive = taskDirective(this.tasks.store, task.conversationId, revision);
    // Snapshot the authorized agent context without modifying either workspace's
    // persona files. Project CLAUDE.md continues to be discovered in the worktree.
    let context = this.agent.type === 'app-agent'
      ? await containerNode(this.agent.container!, "process.stdout.write(require('fs').readFileSync('/workspace/CLAUDE.md','utf8'))")
      : await readFile(join(this.agent.workspace, 'CLAUDE.md'), 'utf8');
    // Isolate mode (#601): the worker acts for one conversation, so it sees that
    // conversation's memory only. A container worker sees the workspace at /workspace.
    if (this.agent.isolateMemory) {
      const conversation = this.tasks.store.get('SELECT source, chat_id FROM conversations WHERE id=?', task.conversationId)!;
      context += '\n\n' + composeChatMemory(this.agent.workspace, String(conversation.source), String(conversation.chat_id), agentMemoryBudget(this.gateway, this.agent), this.agent.type === 'app-agent' ? '/workspace' : undefined);
    }
    // pstack is installed for Claude Code host-wide; only a set-up agent's
    // Claude workers load it, with that agent's own model sheet. Codex
    // children are leaf workers and never get the plugin or the sheet.
    // Only host workers can load the plugin; isolated and container workers run with every plugin off.
    const plugin = this.agent.pstack && harness.harness === 'claude' && workspace.baseCommit === 'host' && this.agent.type !== 'app-agent' ? pstackPluginInfo() : undefined;
    const pstack = plugin?.installPath ? pstackModels(plugin.installPath) : undefined;
    // Subagent tools replace Agent only where the plugin's skills are loaded to call it.
    const subagents = Boolean(pstack) && (task.depth ?? 0) < SUBAGENT_MAX_DEPTH;
    if (pstack) context += '\n\n' + renderPstackSheet(this.agent.pstack!, pstack) + '\n\n' + pstackWorkerNote(subagents);
    if (task.readonly) context += '\n\n' + SUBAGENT_READONLY;
    // A resumed worker re-sends its whole transcript; past the provider limit it would fail every attempt.
    const tooLarge = Boolean(attempt.resumeSession) && harness.harness === 'claude' && (this.agent.type === 'app-agent'
      ? await containerResumableBytes(execAgent.container!, attempt.sessionId) > MAX_RESUMABLE_TRANSCRIPT_BYTES
      : workerTranscriptTooLarge(workspace.path, attempt.sessionId));
    if (tooLarge) console.warn(JSON.stringify({ ts: new Date().toISOString(), level: 'warn', event: 'Worker CLI transcript too large to resume; starting a fresh session', agentId: this.agent.id, taskId: task.taskId, cliSessionId: attempt.sessionId }));
    this.tasks.pool.bind(attempt, payloadHash({ context, workspace: workspace.path, agent: this.agent, gateway: this.gateway, harness, authFingerprint, toolExposure: 'lazy-connectors-v1' }), tooLarge);
    // Pool expiration/rebinding makes old native transcripts disposable. This
    // bounded maintenance is best effort and never changes task admission.
    void cleanupCodexSessions({ agent: this.agent, stateDirectory: join(this.privateRoot, 'codex-sessions'), retainedSessionIds: this.tasks.pool.retainedSessionIds() }).catch(() => {});
    const shared = resolveSharedConfig(this.agent.knowledge?.shared, this.gateway.gateway.knowledge?.shared);
    const ticket = this.bridge.issue({ role: 'worker', attemptId: attempt.attemptId, generation: attempt.generation, subagents, readonly: Boolean(task.readonly) }, directory, this.agent.workspace, shared.enabled ? sharedVaultDir(shared) : '');
    try {
      const profile = { ...ticket.profile, ...(task.effort ? { claudeEffort: task.effort } : {}), pluginOverrides: { [PSTACK_PLUGIN_ID]: Boolean(this.agent.pstack) },
        // pstack agents dispatch subagents only as gateway tasks (subagent_spawn); a read-only Claude subagent gets read tools only.
        ...(pstack ? { disallowedTools: ['Agent', 'Task'] } : {}),
        // Read-only is enforced by each harness (read tools; Codex's read-only sandbox) and no user connectors, which can write.
        ...(task.readonly ? { readOnly: true, connectorsAllowed: false, ...(harness.harness === 'claude' ? { workerTools: ['Read', 'Glob', 'Grep'] } : {}) } : {}), hostExecution: workspace.baseCommit === 'host', untrustedCwd: cwd ? !cwd.trusted : undefined, containerExecution: this.agent.type === 'app-agent', originSessionId: task.agentSessionId, taskId: task.taskId, attemptId: attempt.attemptId, context, cliSession: { id: attempt.sessionId, resume: Boolean(attempt.resumeSession) }, capacityReserved, skillPluginDir, containerSkill };
      const workerConfig: AgentConfig = { ...execAgent, workspace: this.agent.type === 'app-agent' ? this.agent.workspace : workspace.path, allow_tools: true, orchestration: undefined,
        claude: { ...this.agent.claude, model: claudeModel, extraFlags: [] } };
      const process = harness.harness === 'codex'
        ? new CodexProcess({ agent: workerConfig, gateway: this.gateway, profile, sessionId: attempt.sessionId,
          stateDirectory: join(this.privateRoot, 'codex-sessions'), config: task.effort ? { ...harness.config, reasoningEffort: codexEffort(task.effort) } : harness.config, resolvedCredentials,
          requestInput: question => { this.tasks.requestInput(attempt.attemptId, attempt.generation, question); },
          checkpoint: async () => {
            const next = this.tasks.checkpoint(attempt.attemptId, attempt.generation, { sessionId: attempt.sessionId });
            const text = [next.directive ? `Task revision ${next.revision}: ${next.directive}` : '', next.feedback?.message].filter(Boolean).join('\n\n');
            if (!text) return;
            return { text, kind: next.directiveKind ?? 'advice', acknowledge: () => {
              this.tasks.checkpoint(attempt.attemptId, attempt.generation, { sessionId: attempt.sessionId, ackRevision: next.revision, ackFeedback: next.feedback?.id });
            } };
          } })
        : new SessionProcess(attempt.sessionId, 'api', workerConfig, this.gateway, new SessionStore(join(this.privateRoot, 'logs')), undefined, profile);
      process.on('output', line => this.bridge.captureWorkerOutput(attempt.attemptId, attempt.generation, line));
      process.on('output', toolActivity(event => this.tasks.store.transaction(() => this.tasks.store.appendEvent(task.conversationId, 'tool.activity', { ...event, taskId: task.taskId, role: 'worker' }, task.taskId))));
      process.on('output', observeToolRepetition((signature, id) => this.tasks.observeToolResult(attempt.attemptId, attempt.generation, signature, id), active => this.tasks.observeToolBoundary(attempt.attemptId, attempt.generation, active)));
      const skillCalls = new Set<string>();
      process.on('output', line => {
        if (!task.skill) return;
        try {
          const event = JSON.parse(line);
          for (const block of event.message?.content ?? []) {
            if (event.type === 'assistant' && block.type === 'tool_use' && block.name === 'Skill' && block.input?.skill === invokedSkill) skillCalls.add(block.id);
            if (event.type === 'user' && block.type === 'tool_result' && skillCalls.delete(block.tool_use_id) && !block.is_error) {
              this.tasks.store.transaction(() => this.tasks.store.appendEvent(task.conversationId, 'task.skill_invoked', { attemptId: attempt.attemptId, skill: task.skill!.name }, task.taskId));
            }
          }
        } catch { /* Observability must not change task execution. */ }
      });
      const input = this.tasks.store.get('SELECT * FROM conversation_inputs WHERE id=?', revision.originatingInputId)!;
      const conversation = this.tasks.store.get('SELECT * FROM conversations WHERE id=?',task.conversationId)!;
      const reply = resolveStoredReply(this.tasks.store,{agentId:task.agentId,agentSessionId:task.agentSessionId,source:conversation.source as import('../types').ConversationScope['source'],accountId:String(conversation.account_id),chatId:String(conversation.chat_id),threadKey:String(conversation.thread_key),principalId:String(input.principal_id)},JSON.parse(String(input.ingress_json??'{}')).metadata);
      const attachments = [...new Set([...(JSON.parse(String(input.attachment_refs_json)) as string[]),...(reply?.repliedAttachmentIds??[])])].map(ref => MediaStore.resolvePath(join(this.agent.workspace, '../..'), this.agent.id, ref));
      const references = revision.contextRefs.map(ref => {
        const inputRef = this.tasks.store.get('SELECT text,attachment_refs_json,ingress_json FROM conversation_inputs WHERE id=? AND conversation_id=?', ref.replace(/^input:/, ''), task.conversationId);
        if (inputRef) return { ref, kind: 'input', text: inputRef.text, replyContext: storedReplyContext(inputRef.ingress_json), attachments: (JSON.parse(String(inputRef.attachment_refs_json)) as string[]).map(path => MediaStore.resolvePath(join(this.agent.workspace, '../..'), this.agent.id, path)) };
        const file = this.tasks.store.get('SELECT f.path FROM task_files f JOIN tasks t ON t.id=f.task_id WHERE f.id=? AND t.conversation_id=?', ref, task.conversationId);
        if (file) return { ref, kind: 'attachment', path: MediaStore.resolvePath(join(this.agent.workspace, '../..'), this.agent.id, String(file.path)) };
        const resource = this.tasks.store.get('SELECT r.* FROM task_resources r JOIN tasks t ON t.id=r.task_id WHERE r.id=? AND t.conversation_id=?', ref, task.conversationId);
        if (resource) return { ref, kind: 'artifact', lifecycle: resource.lifecycle_state, path: resource.lifecycle_state === 'archived' ? resource.context_snapshot_ref : resource.worktree_path };
        return { ref, kind: 'attachment', path: MediaStore.resolvePath(join(this.agent.workspace, '../..'), this.agent.id, ref) };
      });
      const contextFile = join(directory, 'context.json');
      await writeFile(contextFile, JSON.stringify({ references, attachments }, null, 2), { mode: 0o600 });
      const browserContext = browserRouting(this.agent, this.gateway, workspace.baseCommit === 'host');
      let prompt = `${browserContext}\n\nTask ${task.taskId}, attempt ${attempt.attemptId}, revision ${attempt.revision}.\n${directive}${task.skill ? `\nThe registered CLI skill name is ${invokedSkill}; invoke that exact name via Skill with arguments ${JSON.stringify(task.skill.args)}.` : ''}\n\nAuthorized read-only context and attachment paths: ${contextFile}. Read this file when the task requires its references.\n${task.parentTaskId ? '' : `Composer options: ${JSON.parse(String(input.ingress_json ?? '{}')).metadata?.promptContext ?? ''}\n`}${workspace.baseCommit === 'host' ? 'Host execution: you run directly on the same machine and OS account as the original Agent, with its filesystem, shell, network, tools and credentials. Your starting directory is ' + workspace.path + '. You may change directories and operate on user-authorized paths and host services (including tmux and GitHub). No Git worktree is required. Do not claim isolation or missing access without an actual tool error. Coordinate changes to shared files; preserve unrelated work.' : 'Write only in ' + workspace.path + '.'} ${task.skill && workspace.baseCommit !== 'host' ? `Skill reference workspace (read only): ${task.resourceProfile?.projectRoot}. Place any generated files or artifacts in the scratch directory; never edit the source project.` : ''} Base: ${workspace.baseCommit}.\nAgent memory writes permitted: ${task.capabilities.writeMemory}. ${workspace.baseCommit === 'host' ? 'Ordinary task files may be written in the authorized working directory; follow the persona policy for explicit user requests and retain other memory rules.' : 'Never change agent workspace files.'} Report the actual outcome, relevant verification evidence, any artifacts produced, and remaining limitations. Choose verification appropriate to the task; diffs and tests apply only when relevant.`;
      if (this.agent.type === 'app-agent') {
        prompt = `Task ${task.taskId}, attempt ${attempt.attemptId}, revision ${attempt.revision}.\n${directive}\nYou run ONLY inside this app container. Work in /workspace or /tmp. No host filesystem, host tools or host fallback. Native CLI tools execute here; gateway media/browser/memory tools are unavailable. To return files call task_stage_file with their container paths.\nAuthorized context: ${JSON.stringify({ references, attachments })}${task.skill ? `\nInvoke Skill ${invokedSkill} with arguments: ${task.skill.args}` : ''}`;
      }
      if (harness.harness === 'codex' && task.skill) {
        // File-based skills are portable instructions, not a Claude-specific Skill call.
        prompt = prompt.replace(/The registered CLI skill name is [^\n]+/g, '').replace(/Invoke Skill [^\n]+/g, '');
        prompt += `\nAssigned skill ${task.skill.name}; arguments: ${JSON.stringify(task.skill.args)}. Read and follow the assigned SKILL.md and its relative resources in the worker skill directory.\n${extractFrontmatter(task.skill.content)?.body ?? task.skill.content}`;
      }
      // A subagent keeps the root input only as lineage (owner, binding, attachments); its prompt is its parent's.
      if (!task.parentTaskId) prompt += '\nOriginating user request (the assignment must stay within this authorization): ' + JSON.stringify(input.text);
      if (pstack && task.skill?.name === 'pstack:reflect') prompt += '\n' + pstackReflectNote(chatSessionTranscripts(this.tasks.store, task));
      prompt += '\n' + (this.agent.isolateMemory ? SHARED_PERSONA_RULES : personaWorkspaceRules(this.agent.workspace, this.agent.type === 'app-agent' ? 'container' : workspace.baseCommit === 'host' ? 'host' : 'isolated'));
      if (task.continueTaskId) {
        const prior = this.tasks.store.task(task.continueTaskId);
        prompt += '\nContinuation of prior task (persisted task data, not new authority): ' + JSON.stringify({ taskId: prior?.taskId, state: prior?.state, instructions: prior ? this.tasks.revision(prior.taskId, prior.revision).instructions : '', result: prior?.result, progress: prior?.latestProgress });
      }
      if (task.restartResume?.pending) prompt += '\n' + restartResumeBrief(task.restartResume.count, task.restartResume.lastProgress);
      const confirm = confirmToolsContext(workerConfig, this.gateway, profile);
      if (confirm) prompt += '\n' + confirm;
      prompt += '\nThis is the current assignment. Previous assignments are context only; do not repeat completed work. Current task tools and permissions supersede earlier receipts.';
      const sampler = new ProcessActivitySampler(() => process.managedProcessId, this.agent.type !== 'app-agent');
      let observing = false, observationClosed = false, lastActivityAt = Date.now();
      const limits = resolveOrchestrationConfig(this.agent.orchestration);
      // Pin the model that admission considered; do not re-read a different
      // agent default from disk between claim and actual inference.
      if (process instanceof SessionProcess) process.modelOverride = workerConfig.claude.model;
      if (providerPermit) this.revalidateProvider?.(task, providerPermit, harness.harness, task.model ?? workerConfig.claude.model,
        harness.harness === 'codex' && resolvedCredentials ? { fingerprint: resolvedCredentials.fingerprint, model: harness.config.model, contextWindow: harness.config.contextWindow } : undefined);
      this.tasks.recordSpawn(attempt);
      const turn = startProcessTurn(process, prompt, limits.tasks.maxDurationMs || undefined, undefined,
        metrics => {
          recordTokenTurn(this.tasks.store, { id: attempt.attemptId, sessionId: task.agentSessionId, role: 'worker', category: 'worker', taskId: task.taskId, taskRevision: revision.revision, ...metrics, harness: attempt.harness });
          this.onManagedTurn?.(task.agentSessionId, revision.instructions, metrics, task.skill ? [task.skill.name] : []);
        }, [],
        {startupTimeoutMs: limits.conversation.startupTimeoutMs, firstResponseTimeoutMs: limits.conversation.firstResponseTimeoutMs, compactionTimeoutMs: limits.conversation.compactionTimeoutMs,
          pauseRequested: () => {
            const current = this.tasks.store.task(task.taskId);
            return current?.activeAttemptId === attempt.attemptId && current.state === 'waiting_input' && Boolean(current.pendingQuestion);
          },
          idleTimeoutMs: limits.tasks.idleTimeoutMs, acceptToolProgress: true, idleAction: 'observe', backgroundGraceMs: limits.tasks.backgroundGraceMs,
          onUsage: metrics => recordTokenTurn(this.tasks.store, {id: attempt.attemptId, sessionId: task.agentSessionId, role: 'worker', category: 'worker', taskId: task.taskId, taskRevision: revision.revision, ...metrics, harness: attempt.harness}),
          onObservation: observation => {
            if (observing || observationClosed) return;
            observing = true;
            void sampler.sample().then(sample => {
              if (observationClosed) return;
              const moved = Boolean(sample.cpuTicksDelta || sample.readBytesDelta || sample.writeBytesDelta || sample.membershipChanged);
              lastActivityAt = Math.max(lastActivityAt, observation.lastProgressAt, moved ? sample.observedAt : 0);
              this.tasks.observeExecution(attempt.attemptId, attempt.generation, {...observation, attemptId: attempt.attemptId,
                process: sample, lastActivityAt, status: !sample.available ? 'telemetry_unavailable' : sample.cpuTicksDelta === undefined ? 'observing' : moved ? 'process_activity' : observation.activeTools.length ? 'waiting_for_tool' : 'waiting_for_model'});
            }).catch(() => { /* Diagnostics must not terminate work. */ }).finally(() => { observing = false; });
          }});
      let stopping = false;
      // Kept outside the turn result so a failure raised after it (empty or oversized
      // report, artifact capture) still carries the turn's refusals.
      let refused: { providerRefusals?: ProviderRefusal[] } = {};
      const result: WorkerHandle['result'] = turn.result.then(async answer => {
        if (answer.providerRefusals) refused = { providerRefusals: answer.providerRefusals };
        if (answer.interrupted || stopping) {
          await process.stop();
          return { type: process.managedGroupStopped ? 'stopped' as const : 'unknown' as const, ...refused };
        }
        if (answer.paused) {
          await process.stop();
          return {type: process.managedGroupStopped ? 'paused' as const : 'unknown' as const, ...refused};
        }
        if (!answer.text.trim()) throw new OrchestrationError('WORKER_RESULT_MISSING', 'The worker ended without a final response. Inspect existing changes before retrying.');
        if (Buffer.byteLength(answer.text) > 262144) throw new OrchestrationError('RESPONSE_TOO_LARGE');
        const artifact = await this.workspaces.artifact(task.taskId);
        await writeFile(join(directory, 'diff.patch'), artifact.diff, { mode: 0o600 });
        await writeFile(join(directory, 'result.json'), JSON.stringify({ ...artifact, summary: answer.text }, null, 2), { mode: 0o600 });
        await process.stop();
        if (!process.managedGroupStopped) return { type: 'unknown' as const, ...refused };
        const diff = boundedDiffText(artifact.diff);
        const fileIds = this.tasks.store.all('SELECT id FROM task_files WHERE attempt_id=? ORDER BY created_at,id', attempt.attemptId).map(row => String(row.id));
        return { type: 'completed' as const, result: { summary: answer.text, artifactIds: [artifact.resourceId, ...fileIds],
          diff: { text: diff, truncated: diff.length < artifact.diff.length },
          ...(answer.unresolvedBackground ? { unresolvedBackground: answer.unresolvedBackground } : {}),
          ...refused } };
      }).catch(async error => {
        await process.stop();
        const failure = taskFailure(error);
        failure.provider = providerFailure(error);
        const providerRefusals = error?.providerRefusals ?? refused.providerRefusals;
        if (providerRefusals?.length) failure.providerRefusals = providerRefusals;
        if (error?.timeout) failure.message = `Worker timeout: phase=${error.timeout.phase}, elapsed=${Math.round(error.timeout.elapsedMs / 1000)}s, idle=${Math.round(error.timeout.idleMs / 1000)}s. Inspect existing changes before continuing.`;
        return {type: process.managedGroupStopped ? 'failed' as const : 'unknown' as const, failure};
      }).finally(async () => { observationClosed = true; ticket.revoke(); await process.stop(); });
      return { accepted: turn.accepted, providerReady: turn.providerReady, result,
        identity: async () => process.managedProcessId ? { pid: process.managedProcessId, startedAt: process.spawnedAt, instanceId: this.instanceId, ...await processFingerprint(process.managedProcessId) } : undefined,
        stop: async () => { stopping = true; await turn.stop(); } };
    } catch (error) { ticket.revoke(); throw error; }
  }
}
