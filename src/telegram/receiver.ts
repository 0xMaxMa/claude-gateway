import { spawn, ChildProcess } from 'child_process';
import * as path from 'path';
import { AgentConfig } from '../types';
import { createLogger } from '../logger';
import { stopChildProcess, STOP_GRACE_MS, trackForceKill } from '../utils/stop-child';

const AUTO_RESTART_DELAY_MS = 5_000;
const MAX_RESTARTS = 3;
// After MAX_RESTARTS fast attempts, fall back to a slow indefinite retry
// instead of giving up permanently — mirrors discord/receiver.ts.
const SLOW_RESTART_DELAY_MS = 5 * 60_000;

export class TelegramReceiver {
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
    this.logger = createLogger(`${agentConfig.id}:receiver`, logDir);
  }

  start(): void {
    this.stopping = false;
    this.restartCount = 0;
    this.slowPhaseAnnounced = false;
    this.untrackForceKill ??= trackForceKill(() => this.kill());
    this.spawnProcess();
  }

  private spawnProcess(): void {
    const receiverPath = path.resolve(__dirname, '..', '..', 'mcp', 'tools', 'telegram', 'receiver-server.ts');
    const stateDir = path.join(this.agentConfig.workspace, '.telegram-state');

    this.process = spawn('bun', [receiverPath], {
      env: {
        ...process.env,
        TELEGRAM_RECEIVER_MODE: 'true',
        GATEWAY_MEDIA_GROUP_WAIT_MS: String(this.agentConfig.orchestration?.conversation?.intakeWaitMs ?? 2000),
        GATEWAY_INTERACTIVE_CLI_ENABLED: String(!this.headless && this.agentConfig.type !== 'app-agent' && !this.agentConfig.orchestration?.enabled),
        GATEWAY_ORCHESTRATION_ENABLED: String(Boolean(this.agentConfig.orchestration?.enabled && (this.agentConfig.orchestration.channels ?? ['api']).includes('telegram'))),
        TELEGRAM_BOT_TOKEN: this.agentConfig.telegram?.botToken ?? '',
        TELEGRAM_STATE_DIR: stateDir,
        CLAUDE_CHANNEL_CALLBACK: `http://127.0.0.1:${this.callbackPort}/channel`,
        GATEWAY_ORCHESTRATION_INGRESS_DIR: this.agentConfig.orchestration?.enabled && (this.agentConfig.orchestration.channels ?? ['api']).includes('telegram') ? path.join(stateDir, 'orchestration-ingress') : '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    this.process.stdout?.on('data', (d: Buffer) =>
      this.logger.debug('receiver stdout', { data: d.toString().trim() }),
    );
    this.process.stderr?.on('data', (d: Buffer) =>
      this.logger.info('receiver', { data: d.toString().trim() }),
    );
    this.process.on('exit', (code, signal) => {
      this.logger.info('TelegramReceiver exited', { code, signal });
      this.process = null;
      if (!this.stopping) this.scheduleRestart();
    });
    this.process.on('error', (err) =>
      this.logger.error('TelegramReceiver error', { error: err.message }),
    );
    this.logger.info('TelegramReceiver started');
  }

  private scheduleRestart(): void {
    const slowPhase = this.restartCount >= MAX_RESTARTS;
    const delay = slowPhase ? SLOW_RESTART_DELAY_MS : AUTO_RESTART_DELAY_MS;
    if (!slowPhase) this.restartCount++;
    // Surface the transition into indefinite slow-retry once at error level so a
    // permanently-broken config (bad/revoked token) is visible instead of hiding
    // behind a steady stream of warn-level retry lines.
    if (slowPhase && !this.slowPhaseAnnounced) {
      this.slowPhaseAnnounced = true;
      this.logger.error(
        `TelegramReceiver failed ${MAX_RESTARTS} fast restarts; switching to slow retry every ${SLOW_RESTART_DELAY_MS}ms — check the bot token`,
      );
    }
    this.logger.warn(`Restarting TelegramReceiver in ${delay}ms`, {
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
          `TelegramReceiver did not exit within ${STOP_GRACE_MS}ms of SIGTERM; sending SIGKILL`,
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
    this.logger.warn('TelegramReceiver force-killed by the shutdown deadline', { pid: proc.pid });
    try { proc.kill('SIGKILL'); } catch { /* already gone */ }
  }

  isRunning(): boolean {
    return this.process !== null && !this.process.killed;
  }
}
