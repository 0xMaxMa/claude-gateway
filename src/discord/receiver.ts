import { spawn, ChildProcess } from 'child_process';
import * as path from 'path';
import { AgentConfig } from '../types';
import { createLogger } from '../logger';
import { stopChildProcess, STOP_GRACE_MS, trackForceKill } from '../utils/stop-child';

const AUTO_RESTART_DELAY_MS = 5_000;
const MAX_RESTARTS = 3;
// After MAX_RESTARTS fast attempts, fall back to a slow indefinite retry
// instead of giving up permanently — self-heals if the admin fixes the
// underlying cause later (e.g. a Discord Developer Portal intent toggle)
// without needing to notice and manually reconnect.
const SLOW_RESTART_DELAY_MS = 5 * 60_000;

export class DiscordReceiver {
  private process: ChildProcess | null = null;
  private stopping = false;
  private restartCount = 0;
  private slowPhaseAnnounced = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set from start() until stop() settles, so the shutdown deadline can reach this child (#700). */
  private untrackForceKill: (() => void) | null = null;
  private readonly logger: ReturnType<typeof createLogger>;

  constructor(
    private readonly agentConfig: AgentConfig,
    private readonly callbackPort: number,
    private readonly logDir: string,
    private readonly headless = true,
  ) {
    this.logger = createLogger(`${agentConfig.id}:discord-receiver`, logDir);
  }

  start(): void {
    this.stopping = false;
    this.restartCount = 0;
    this.slowPhaseAnnounced = false;
    this.untrackForceKill ??= trackForceKill(() => this.kill());
    this.spawnProcess();
  }

  private spawnProcess(): void {
    const receiverPath = path.resolve(__dirname, '..', '..', 'mcp', 'tools', 'discord', 'receiver-server.ts');
    const stateDir = path.join(this.agentConfig.workspace, '.discord-state');

    this.process = spawn('bun', [receiverPath], {
      env: {
        ...process.env,
        DISCORD_BOT_TOKEN: this.agentConfig.discord?.botToken ?? '',
        DISCORD_STATE_DIR: stateDir,
        // Legacy seed value: when no explicit dmPolicy is configured (the common
        // token-only case), 'pairing' flows through access.ts:migrateAccess to
        // { dmPolicy:'allowlist', pairing:true } — i.e. a new agent comes up with
        // pairing ON so the owner can DM the bot and self-approve via a code.
        DISCORD_DM_POLICY: this.agentConfig.discord?.dmPolicy ?? 'pairing',
        DISCORD_DM_ALLOWLIST: (this.agentConfig.discord?.dmAllowlist ?? []).join(','),
        DISCORD_GUILD_ALLOWLIST: (this.agentConfig.discord?.guildAllowlist ?? []).join(','),
        DISCORD_CHANNEL_ALLOWLIST: (this.agentConfig.discord?.channelAllowlist ?? []).join(','),
        GATEWAY_ORCHESTRATION_ENABLED: String(!!(this.agentConfig.orchestration?.enabled&&(this.agentConfig.orchestration.channels??['api']).includes('discord'))),
        GATEWAY_INTERACTIVE_CLI_ENABLED: String(!this.headless&&this.agentConfig.type!=='app-agent'&&!this.agentConfig.orchestration?.enabled),
        GATEWAY_AGENT_ID: this.agentConfig.id,
        CLAUDE_CHANNEL_CALLBACK: `http://127.0.0.1:${this.callbackPort}/channel`,
        GATEWAY_ORCHESTRATION_INGRESS_DIR: this.agentConfig.orchestration?.enabled && (this.agentConfig.orchestration.channels ?? ['api']).includes('discord') ? path.join(stateDir, 'orchestration-ingress') : '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    this.process.stdout?.on('data', (d: Buffer) =>
      this.logger.debug('discord receiver stdout', { data: d.toString().trim() }),
    );
    this.process.stderr?.on('data', (d: Buffer) =>
      this.logger.info('discord receiver', { data: d.toString().trim() }),
    );
    this.process.on('exit', (code, signal) => {
      this.logger.info('DiscordReceiver exited', { code, signal });
      this.process = null;
      if (!this.stopping) this.scheduleRestart();
    });
    this.process.on('error', (err) =>
      this.logger.error('DiscordReceiver error', { error: err.message }),
    );
    this.logger.info('DiscordReceiver started');
  }

  private scheduleRestart(): void {
    const slowPhase = this.restartCount >= MAX_RESTARTS;
    const delay = slowPhase ? SLOW_RESTART_DELAY_MS : AUTO_RESTART_DELAY_MS;
    if (!slowPhase) this.restartCount++;
    // Surface the transition into indefinite slow-retry once at error level so a
    // permanently-broken config (bad token, missing intent) is visible instead
    // of hiding behind a steady stream of warn-level retry lines.
    if (slowPhase && !this.slowPhaseAnnounced) {
      this.slowPhaseAnnounced = true;
      this.logger.error(
        `DiscordReceiver failed ${MAX_RESTARTS} fast restarts; switching to slow retry every ${SLOW_RESTART_DELAY_MS}ms — check the bot token and Developer Portal intents`,
      );
    }
    this.logger.warn(`Restarting DiscordReceiver in ${delay}ms`, {
      attempt: this.restartCount,
      slowPhase,
    });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.stopping) this.spawnProcess();
    }, delay);
  }

  /**
   * Stop the receiver and resolve only once the child has actually exited.
   * Escalates SIGTERM → SIGKILL so a wedged child cannot outlive the gateway's
   * shutdown. See issue #405.
   */
  stop(): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    // Stays reachable by the shutdown deadline until the child has really exited.
    const untrack = this.untrackForceKill;
    this.untrackForceKill = null;

    return stopChildProcess(this.process, {
      onEscalate: (pid) =>
        this.logger.warn(
          `DiscordReceiver did not exit within ${STOP_GRACE_MS}ms of SIGTERM; sending SIGKILL`,
          { pid },
        ),
    }).finally(() => untrack?.());
  }

  /**
   * Last-resort teardown for the shutdown deadline: SIGKILL the child that is
   * alive right now and stop any pending respawn. Synchronous because the
   * process exits immediately afterwards (issue #700).
   */
  kill(): void {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const proc = this.process;
    if (!proc || proc.exitCode != null || proc.signalCode != null) return;
    this.logger.warn('DiscordReceiver force-killed by the shutdown deadline', { pid: proc.pid });
    try { proc.kill('SIGKILL'); } catch { /* already gone */ }
  }

  isRunning(): boolean {
    return this.process !== null && !this.process.killed;
  }
}
