import type { ChatChannelOrApi } from '../history/types';

export type SessionRole = 'legacy' | 'agent' | 'worker';
export type InputModality = 'text' | 'voice_note' | 'live_voice';
export type TaskState = 'queued' | 'starting' | 'running' | 'waiting_input' |
  'interrupting' | 'cancel_requested' | 'recovering' | 'needs_reconciliation' |
  'completed' | 'failed' | 'cancelled';
export const TERMINAL_TASK_STATES: ReadonlySet<TaskState> = new Set(['completed', 'failed', 'cancelled']);
export type ChangeMode = 'when_ready' | 'interrupt_and_resume';

/** Resolved by authenticated ingress, never copied from model arguments. */
export interface ConversationScope {
  agentId: string;
  agentSessionId: string;
  source: ChatChannelOrApi;
  accountId: string;
  chatId: string;
  threadKey: string;
  principalId: string;
}
export interface ExecutionCapabilities {
  execute: boolean;
  writeMemory: boolean;
}
export interface CommandContext extends ExecutionCapabilities {
  /** Server-selected pending questions for an internal review; never tool arguments. */
  questionReviewIds?: string[];
  model?: string;
  conversationId: string;
  principalId: string;
  inputId: string;
  decisionId: string;
  epoch: number;
  actionId: string;
}
/** Bounded, sanitized startup inventory-rejection evidence retained for PROFILE_INVENTORY_MISMATCH.
 * `kind` distinguishes a missing inventory (no init tool list), a malformed one (present but not a
 * list), and an unexpected one (a valid list carrying tools outside the resolved profile). */
export interface InventoryRejection { kind: 'missing' | 'malformed' | 'unexpected'; rejectedTools: string[]; }
export interface TaskFailure { code: string; message: string; observedAt: number; provider?: import('./provider-admission').ProviderFailure; inventory?: InventoryRejection; providerRefusals?: import('../session/provider-refusal').ProviderRefusal[]; }
export interface ComputerTaskReport {status:string;reason:string;steps:number;evaluations?:number;phase?:string;trace?:import('../automation/computer-use').ComputerProgress[];fieldRequest?:{label:string;application?:string;windowTitle?:string;role?:string;reason:'missing'};stepRun?:import('../automation/computer-steps').ComputerStepRun;lastAction?:import('../automation/computer-use').ComputerLastAction;
 /** The relay confirmed the device session ended with this round (a reached goal). */
 accessReleased?:boolean;
 /** The round's last observation was withheld: a protected app (such as GetPod) was frontmost. */
 screenWithheld?:boolean;
 /** The last approved application the task worked in: the next round opens it again if a protected app is in front. */
 targetApp?:{id:string;name:string};
 /** How long the round ran, for "Paused after N minutes of work". */
 durationMs?:number}
export type WorkerOutcome = ({type: 'completed'; result: TaskResult} | {type: 'paused' | 'stopped' | 'failed' | 'unknown'; failure?: TaskFailure; providerRefusals?: import('../session/provider-refusal').ProviderRefusal[]}) & {computerReport?:ComputerTaskReport;browserReport?: import('../jev/browser-contract').BrowserTaskReport};
export interface TaskResult {
  summary: string;
  artifactIds: string[];
  diff?: { text: string; truncated: boolean };
  /** The worker's final result was accepted after native background work stayed silent past the grace period. */
  unresolvedBackground?: import('./process-turn').UnresolvedBackground;
  /** Provider refusals in the worker turn; a completed report does not mean the refused step ran. */
  providerRefusals?: import('../session/provider-refusal').ProviderRefusal[];
}
/** A fixed gateway adapter, never an arbitrary command or another model worker. */
export interface GatewayTaskTarget {
  startUrl?: string;
  adapter: string;
  sessionId: string;
  name: string;
  takeover?: boolean;
  noBootstrap?: boolean;
}
export type ComputerConnectionStatus = 'connected' | 'disconnected' | 'waiting_access' | 'unknown';
export interface TaskSnapshot {
  computerConnection?: ComputerConnectionStatus;
  automationController?: "agent" | "user";
  automationSession?: import("./tasks/automation-session").AutomationSession;
  /** agentHandoff: the agent's one command for a handed-off utterance (TaskRevision.agentHandoffInputId). */
  executionControl?: {id:string;action:'pause'|'revise'|'resume';revision:number;phase:'pending'|'applied'|'paused'|'blocked';requestedAt:number;agentHandoff?:true};
  /** The agent's commands on this user-controlled run since the user's own last command or answer (agentHandoff
   *  revisions); it caps the parked-round wakes (PARKED_WAKE_LIMIT). */
  agentCommands?: number;
  /** Direct user commands typed while a user-controlled computer/browser round is busy; delivered verbatim, FIFO. */
  queuedCommands?: Array<{id:string;text:string;at:number}>;
  /** What each Browser/Computer round actually did, newest last; bounded for later summaries. */
  actionLog?: Array<{revision:number;command:string;result:string}>;
  computerReport?:ComputerTaskReport;
  gatewayTarget?: GatewayTaskTarget;
  browserReport?: import('../jev/browser-contract').BrowserTaskReport;
  gatewayDispatch?: { requestId: string; submittedAt: number };
  /** End session on a settled computer round: device access still to revoke. The round's outcome stays as reported. */
  computerRevocation?: { requestId: string; requestedAt: number };
  /** The idle settled round whose device session the gateway ended; the task stays open (GatewayTaskController). */
  computerAccessReleased?: { requestId: string; releasedAt: number };
  /** The spawning agent declared (task_spawn run_as_goal) that this revision needs judgment, such as
   * a choice or answer from the screen: it runs as one goal on the agent's text, never as user steps. */
  runAsGoal?: { revision: number };

  continueTaskId?: string;
  continuationPolicy?: 'after_success' | 'after_terminal';
  workstreamId?: string;
  workerId?: string;
  skill?: import('./skills').TaskSkill;
  model?: string;
  /** What task_spawn asked for (an id or alias) when it named a model; `model` is the resolved id. */
  requestedModel?: string;
  effort?: import('../agent/model-registry').Effort;
  /** pstack subagent linkage: set on a child spawned by a worker with subagent_spawn. */
  parentTaskId?: string;
  rootTaskId?: string;
  /** 1 for a root worker's child, up to SUBAGENT_MAX_DEPTH. */
  depth?: number;
  subagentType?: string;
  readonly?: boolean;
  resourceProfile?: { projectRoot: string; mode: 'isolated-worktree' | 'shared-lock' | 'host' | 'container' };
  /** The stored folder of the folder-bound chat that queued this task; resourceProfile.projectRoot is inside it. */
  cwd?: string;
  taskId: string;
  conversationId: string;
  agentId: string;
  agentSessionId: string;
  ownerPrincipalId: string;
  initiatingInputId: string;
  title: string;
  targetProfile: string;
  state: TaskState;
  stateVersion: number;
  /** Admission annotation, never a task lifecycle transition. */
  providerWaiting?: import('./provider-admission').ProviderWaiting;
  revision: number;
  appliedRevision: number;
  activeAttemptId?: string;
  replacedByTaskId?: string;
  workspaceEvidence?: { registered: Array<{ mode: string; path: string; lifecycleState: string }>; observedFilePaths: string[]; currentFilesystemVerified: false };
  supervision?: { id: string; reason: 'stale_progress' | 'repeated_tools' | 'result_seen_not_terminal'; observedAt: number; message: string; deliveredAt?: number };
  /** Measured lifecycle categories, not CPU time or inferred CI progress. */
  timing?: import('./tasks/timing').TaskTiming;
  execution?: import('./execution-observation').ExecutionObservation;
  recentTools?: Array<{name: string; description?: string; type: string; isError?: boolean; occurredAt: number}>;
  workflow?: import("./workflow").TaskWorkflow;
  latestProgress?: { text: string; observedAt: number; source: 'worker' | 'runtime' };
  /** `supervisor` is the runtime's stale-progress limit; its stop ends the task as failed, not cancelled. */
  cancellation?: { requestedBy: 'user' | 'agent' | 'supervisor'; requestedAt: number; reason?: string };
  pendingQuestion?: { questionId: string; text: string; revision: number };
  result?: TaskResult;
  failure?: TaskFailure;
  /** Automatic resumes after gateway restarts interrupted this task (#603). `count` is per revision;
   * `pending` lasts until the resumed attempt starts; `lastProgress` is the last worker progress. */
  restartResume?: { count: number; revision: number; pending: boolean; lastProgress?: string };
  /** Set on a running task whose worker may have outlived the previous gateway; the scheduler
   * stops that worker, then resumes the task. Keeps the last worker progress for the brief. */
  restartRecovery?: { lastProgress?: string };
  capabilities: ExecutionCapabilities;
  createdAt: number;
  updatedAt: number;
}
/** A task's skill as everything outside its worker sees it. */
export type PublicTaskSkill = Pick<import('./skills').TaskSkill, 'name' | 'args' | 'invocation'>;
/** The one projection for every copy of a task that leaves the worker: tool results (replayed
 * receipts included), task_status and state events. The body and host paths are worker-only
 * execution context; a pstack playbook is ~25 KB, and a tool result stays in the agent's
 * context for the rest of its session, so only the name, args and invocation are kept. */
export function publicTask<T extends { skill?: import('./skills').TaskSkill | PublicTaskSkill }>(task: T): Omit<T, 'skill'> & { skill?: PublicTaskSkill } {
  if (!task.skill) return task;
  const { name, args, invocation } = task.skill;
  return { ...task, skill: { name, args, ...(invocation ? { invocation } : {}) } };
}
export type PublicTaskSnapshot = Omit<TaskSnapshot, 'skill'> & { skill?: PublicTaskSkill };
export interface TaskRevision {
  /** Explicit navigation belongs to one revision; never replay it on an answer/recovery. */
  browserNavigation?: {url:string;revision:number};
  computerInputs?: Array<{application:string;label:string;text:string;role?:string;windowTitle?:string}>;
  /** A new explicit user instruction can request browser consent before dispatch. */
  requestBrowserConsent?: boolean;
  /** Bounded autonomous browser replans since the latest user update. */
  browserRecoveryCount?: number;
  /** Bounded supervision advice; never replaces user authorization or the assigned goal. */
  guidance?: string;
  guidanceBasis?: { attemptId?: string; workflowVersion: number; progressAt: number };
  /** Created from the user's own typed control text, not an agent goal. */
  directCommand?: boolean;
  /** The agent's one command for this handed-off utterance (input ID); it never hands off again. */
  agentHandoffInputId?: string;
  answers?: Array<{ questionId: string; text: string; inputId: string; browserFieldLabel?: string; computerFieldLabel?:string; computerApplication?:string;computerWindowTitle?:string;computerFieldRole?:string }>;
  taskId: string;
  revision: number;
  instructions: string;
  contextRefs: string[];
  mode: ChangeMode;
  originatingInputId: string;
}
export interface TaskAttempt {
  executionType?: 'gateway-managed';
  createdAt?: number;
  /** Immutable execution choice for this attempt; never infer it from today's agent model. */
  harness?: 'claude' | 'codex';
  harnessModel?: string;
  effort?: import('../agent/model-registry').Effort;
  startedAt?: number;
  workerId?: string;
  resumeSession?: boolean;
  attemptId: string;
  taskId: string;
  generation: number;
  revision: number;
  sessionId: string;
  state: 'starting' | 'running' | 'ended' | 'unknown';
  processIdentity?: { pid: number; startedAt: number; instanceId: string; bootId?: string; startTicks?: string };
  /** Persisted before the worker process is spawned (#666). `not_requested` proves no process ever
   * existed for this attempt; `requested` without a processIdentity means one may be running unrecorded.
   * Absent on attempts claimed before this was tracked, which prove nothing. */
  processSpawn?: 'not_requested' | 'requested';
  result?: TaskResult;
  failure?: TaskFailure;
}
export interface OrchestrationEvent<T = unknown> {
  schema_version: 1;
  event_id: string;
  conversation_id: string;
  stream_id: string;
  seq: number;
  type: string;
  occurred_at: number;
  task_id?: string;
  payload: T;
}
export class OrchestrationError extends Error {
  constructor(readonly code: string, message = code) {
    super(message);
    this.name = 'OrchestrationError';
  }
}
