import { createBrowserBindingsRouter } from './browser-bindings-router';
import { gatewayJev, jevAllowed } from '../orchestration/jev-gateway';
import { createJevRouter, jsonExceptJevEvaluate } from './jev-router';
import { collectDashboardProcesses, ProcessOwner } from './dashboard-processes';
import { DashboardSessions } from './dashboard-sessions';
import { readMemoryActivity, activitySummary, MaintenanceReader } from './memory-activity';
import { dashboardRange, dashboardSince } from '../ui/dashboard-range';
import { DashboardReader } from '../orchestration/dashboard-reader';
import express, { Request, Response } from 'express';
import * as http from 'node:http';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Server } from 'http';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { AgentRunner } from '../agent/runner';
import { AgentConfig, AgentStats, ApiKey, GatewayConfig, HeartbeatResult, Logger } from '../types';
import { agentsDirForConfig } from '../config/agent-env';
import { ptyStreamRegistry } from '../shell/pty-stream-registry';
import { shouldRoutePtyInput, MAX_PTY_INPUT_BYTES } from '../shell/control-channel';
import { getWatcherHealth } from '../watch/factory';
import { CronScheduler } from '../cron/scheduler';
import { CronManager } from '../cron/manager';
import { generateDashboardHtml, generateLoginHtml } from '../ui/web-ui';
import { generateTokenReportHtml } from '../ui/token-report';
import { resolveSharedConfig, sharedVaultDir, buildGraphModel, demoGraphModel, demoGraphModelSized, readVaultPages, makeSharedPromoter } from '../agent/knowledge';
import { createLogger } from '../logger';
import { parseDreamReport } from '../agent/dreaming/report';
import { acceptDreamProposals } from '../agent/dreaming/accept';
import { agentMemoryBudget, resolveMemoryBudget } from '../agent/workspace-loader';
import { DREAMING_DIR } from '../agent/dreaming/audit';
import {
  generateCliDevicePage,
  generateCliViewerPage,
  generateCliMessagePage,
} from '../ui/cli-viewer-ui';
import { cliPairingStore, type CliPairing } from '../cli-viewer/pairing-store';
import { verifyTelegramInitData } from '../cli-viewer/telegram-initdata';
import { normalizePublicUrl } from '../cli-viewer/url';
import { createApiRouter } from './router';
import { createPstackRouter } from './pstack-router';
import { VoiceApi } from './voice-router';
import { createVoiceCallRouter } from './voice-call-router';
import { voiceCallPairings } from '../voice/call-pairing';
import { telegramStateDir } from '../telegram/access';
import { createCronRouter } from './cron-router';
import { createMetaRouter } from './meta-router';
import { createCapabilitiesRouter } from './capabilities';
import { createSystemRouter } from './system-router';
import { createLogsRouter, GatewayLogReader } from './logs-router';
import { createUsageRouter, UsageAgent } from './usage-router';
import { createMemoryOverviewRouter, OverviewAgent } from './memory-overview-router';
import { GATEWAY_VERSION } from './gateway-version';
import { createWorkspaceRouter } from './workspace-router';
import { createKnowledgeRouter } from './knowledge-router';
import { createFilesRouter } from './files-router';
import { createGitRouter } from './git-router';
import { createProcessesRouter } from './processes-router';
import { filesEnabled, resolveFilesRoot } from '../files/config';
import { createSkillsRouter } from './skills-router';
import { createPackagesRouter } from './packages';
import { createWebhooksRouter } from './webhooks-router';
import { createConnectorsRouter } from './connectors-router';
import { createConnectorProxyRouter, handleConnectorUpgrade, setConnectorProxyOrigin } from '../connectors/proxy';
import { createOauthConnectorsRouter, createOauthCallbackRouter } from './oauth-connectors-router';
import { createCustomConnectorsStore, type CustomConnectorsStore } from '../connectors/custom-connectors-store';
import { pendingOAuthStore } from '../connectors/pending-oauth-store';
import { refreshExpiringOAuthConnectors } from '../connectors/oauth-refresh-sweep';
import { AppsRegistry } from '../apps/registry';
import { AppInstaller } from '../apps/installer';
import { RegistryClient } from '../apps/registry-client';
import { createAppsRouter } from './apps-router';
import {
  createSharesPublicRouter,
  createSharesPrivateRouter,
} from './share-router';
import { ShareStore, shareEnv } from '../share/share-store';

const APP_NAME_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;

/** Name of the HttpOnly cookie carrying a dashboard session token. */
const DASH_SESSION_COOKIE = 'dash_session';
/** Dashboard session lifetime — long enough to avoid re-login mid-work. */
const DASH_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

/** `/cli` device-flow cookies (scoped to a single pairing's path, never `/`). */
const CLI_PAIR_COOKIE = 'cli_pair';       // binds the browser that opened the link
const CLI_SESSION_COOKIE = 'cli_session'; // agent-scoped viewer access session
const CLI_PAIR_TTL_MS = 5 * 60 * 1000;
const CLI_SESSION_TTL_MS = 30 * 60 * 1000;

/**
 * Parse a Cookie request header into a name→value map. Manual parser so we take
 * no new dependency (cookie-parser) just for a single cookie. Values are
 * URL-decoded; malformed segments are skipped.
 */
function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      out[name] = part.slice(eq + 1).trim();
    }
  }
  return out;
}

/**
 * Timing-safe comparison of a presented token against the configured API keys.
 * Mirrors createApiAuthMiddleware (auth.ts) so the inline auth on the
 * dashboard-adjacent endpoints is not weaker than the /api middleware.
 */
function timingSafeKeyMatch(apiKeys: ApiKey[], token: string): boolean {
  if (!token) return false;
  const tokenBuf = Buffer.from(token);
  return apiKeys.some((k) => {
    try {
      const keyBuf = Buffer.from(k.key);
      if (keyBuf.length !== tokenBuf.length) return false;
      return crypto.timingSafeEqual(keyBuf, tokenBuf);
    } catch {
      return false;
    }
  });
}

/**
 * Timing-safe match restricted to admin keys (`admin: true`). The dashboard and
 * monitoring surface (session list, process tree, screen, and PTY keystroke
 * injection) grants cross-agent, host-wide power that intentionally transcends a
 * key's `agents` scope — so it requires an admin key, not merely any configured
 * key. A scoped or write-only key must not reach it. Pre-filters to admin keys,
 * then reuses the same timing-safe comparison.
 */
function timingSafeAdminKeyMatch(apiKeys: ApiKey[], token: string): boolean {
  return timingSafeKeyMatch(
    apiKeys.filter((k) => k.admin === true),
    token,
  );
}

/**
 * Resolve the network interface the server binds to (Issue #201). Precedence:
 * GATEWAY_BIND env → gateway.bind config → localhost-only default. Empty/blank
 * values fall through, so an unset or whitespace override never accidentally
 * binds all interfaces. The localhost default keeps the dashboard/API off the
 * local network out of the box.
 */
export function resolveBindHost(
  envBind: string | undefined,
  configuredBind: string | undefined,
): string {
  const env = envBind?.trim();
  const configured = configuredBind?.trim();
  return env || configured || '127.0.0.1';
}

/**
 * True when a bind host refers to the local loopback interface only. Handles the
 * common spellings: `localhost`, IPv4 loopback (`127.0.0.0/8`), IPv6 loopback
 * (`::1`, its fully-expanded `0:0:...:1`), IPv4-mapped loopback (`::ffff:127.x`),
 * and bracketed / zone-suffixed IPv6 forms. Anything else (`0.0.0.0`, `::`, a
 * real IP, a hostname) is treated as non-loopback = potentially exposed.
 */
function isLoopbackHost(bind: string | undefined): boolean {
  let host = (bind ?? '').trim().toLowerCase();
  if (!host) return true; // empty resolves to the 127.0.0.1 default upstream
  host = host.replace(/^\[/, '').replace(/\]$/, ''); // strip IPv6 brackets
  host = host.split('%')[0]; // strip IPv6 zone id (fe80::1%eth0)
  if (host.startsWith('::ffff:')) host = host.slice(7); // IPv4-mapped IPv6
  if (host === 'localhost') return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true; // 127.0.0.0/8
  return false;
}

// ─── Proxy types ──────────────────────────────────────────────────────────────

interface ProxyRoute {
  port: number;
  type: 'api' | 'web';
  rateLimit: number;
}

/** Extract hostname from DOCKER_HOST (tcp://host:port) for app container proxy. */
function resolveAppProxyHost(): string {
  const dockerHost = process.env.DOCKER_HOST;
  if (dockerHost?.startsWith('tcp://')) {
    const url = new URL(dockerHost);
    return url.hostname;
  }
  return '127.0.0.1';
}

const APP_PROXY_HOST = resolveAppProxyHost();

interface RateBucket {
  tokens: number;
  lastRefill: number;
}

/** Simple token-bucket rate limiter keyed by "appName:portName". */
class RateLimiter {
  private readonly buckets = new Map<string, RateBucket>();

  allow(key: string, maxPerSecond: number): boolean {
    const now = Date.now();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: maxPerSecond, lastRefill: now };
    }
    const elapsed = (now - bucket.lastRefill) / 1000;
    bucket.tokens = Math.min(maxPerSecond, bucket.tokens + elapsed * maxPerSecond);
    bucket.lastRefill = now;
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      this.buckets.set(key, bucket);
      return true;
    }
    this.buckets.set(key, bucket);
    return false;
  }

  delete(key: string): void {
    this.buckets.delete(key);
  }
}

export class GatewayRouter {
  private readonly dashboardReader = new DashboardReader();
  private readonly dashboardStreams = new Set<Response>();
  private readonly agents: Map<string, AgentRunner>;

  // ─── App proxy ──────────────────────────────────────────────────────────
  /** "appName:portName" → ProxyRoute */
  private readonly routeMap = new Map<string, ProxyRoute>();
  private readonly rateLimiter = new RateLimiter();
  private readonly configs: Map<string, AgentConfig>;
  private readonly app: express.Application;
  private server: Server | null = null;
  private wss: WebSocketServer | null = null;
  private voiceApi?: VoiceApi;

  /** Cached /processes result (3s TTL, avoids blocking execSync on every poll). */
  private processesCache: { data: Awaited<ReturnType<typeof collectDashboardProcesses>>; ts: number } | null = null;
  private processesPending?: Promise<Awaited<ReturnType<typeof collectDashboardProcesses>>>;
  private static readonly PROCESSES_CACHE_TTL_MS = 3_000;

  /** Core count is constant for the process lifetime — read once instead of
   *  calling os.cpus() (a syscall) on every /processes poll. Used to normalize
   *  ps per-core %CPU into a 0–100% figure on the dashboard. */
  private static readonly NUM_CPUS = Math.max(1, os.cpus().length);

  /** Short-lived WS auth tickets: ticket → { agentId, sessionId, expiresAt }. One-time use. */
  private readonly ptyStreamTickets = new Map<string, { agentId: string; sessionId: string; expiresAt: number }>();
  private ticketPruner: ReturnType<typeof setInterval> | null = null;

  /** Persistent, hashed login sessions; embedded routers without a config path use memory. */
  private readonly dashboardSessions: DashboardSessions;

  /** Failed-login throttle for /dashboard/login, keyed by client IP.
   *  ip → { count, resetAt }. Blocks brute-forcing configured API keys. */
  private readonly loginAttempts = new Map<string, { count: number; resetAt: number }>();
  private static readonly LOGIN_MAX_ATTEMPTS = 10;
  private static readonly LOGIN_WINDOW_MS = 5 * 60 * 1000;

  /** Per-agent message counters (output lines from subprocess) */
  private readonly messagesReceived: Map<string, number> = new Map();
  private readonly messagesSent: Map<string, number> = new Map();

  /** Per-agent last activity timestamps */
  private readonly lastActivityAt: Map<string, Date> = new Map();

  /** Per-agent recent sessions (last 5): Map<agentId, Array<sessionInfo>> */
  private readonly recentSessions: Map<string, Array<{ chatId: string; messageCount: number; lastActivity: Date }>> = new Map();

  /** Optional per-agent cron schedulers (for /status endpoint) */
  private readonly schedulers: Map<string, CronScheduler> = new Map();

  /** Gateway start time */
  private readonly startedAt = new Date();

  /** Optional gateway config (used to mount API router) */
  private readonly gatewayConfig?: GatewayConfig;

  /** Optional persistent cron manager */
  private readonly cronManager?: CronManager;

  /** Path to config.json for agent CRUD operations */
  private readonly configPath?: string;

  /** Optional app store components */
  private readonly appsRegistry?: AppsRegistry;
  private readonly appInstaller?: AppInstaller;
  private readonly appRegistryClient?: RegistryClient;

  /** Shared with oauth-connectors-router.ts so a custom-connector add/delete
   *  and an OAuth-flow completion can't race each other's read-modify-write
   *  of gateway.customConnectors — see custom-connectors-store.ts. */
  private readonly customConnectorsStore: CustomConnectorsStore;
  /** The gateway-wide logger (logs/gateway.log); console when a test builds the router without one. */
  private readonly logger: Logger;

  constructor(
    agents: Map<string, AgentRunner>,
    configs: Map<string, AgentConfig>,
    schedulers?: Map<string, CronScheduler>,
    gatewayConfig?: GatewayConfig,
    cronManager?: CronManager,
    configPath?: string,
    appsRegistry?: AppsRegistry,
    appInstaller?: AppInstaller,
    appRegistryClient?: RegistryClient,
    logger?: Logger,
  ) {
    this.agents = agents;
    this.configs = configs;
    this.gatewayConfig = gatewayConfig;
    if(gatewayConfig){gatewayConfig.gateway.api ??= {keys:[]};gatewayConfig.gateway.api.keys ??= [];}
    this.cronManager = cronManager;
    this.configPath = configPath;
    this.dashboardSessions = new DashboardSessions(configPath ? path.join(path.dirname(configPath), 'dashboard-sessions.db') : undefined);
    this.appsRegistry = appsRegistry;
    this.appInstaller = appInstaller;
    this.appRegistryClient = appRegistryClient;
    this.logger = logger ?? console;
    this.customConnectorsStore = createCustomConnectorsStore(configPath);
    this.app = express();

    // Initialise counters for all known agents
    for (const [id, runner] of agents) {
      this.messagesReceived.set(id, 0);
      this.messagesSent.set(id, 0);
      this.recentSessions.set(id, []);

      // Track output lines from subprocess as messagesSent (guard for test mocks)
      if (typeof (runner as unknown as { on?: unknown }).on === 'function') {
        runner.on('output', () => {
          this.messagesSent.set(id, (this.messagesSent.get(id) ?? 0) + 1);
          this.lastActivityAt.set(id, new Date());
        });
      }
    }

    if (schedulers) {
      for (const [id, scheduler] of schedulers) {
        this.schedulers.set(id, scheduler);
      }
    }

    this.setupRoutes();
  }

  /** Configured API keys ([] when none set — auth is then disabled/open). */
  private get apiKeys(): ApiKey[] {
    return this.gatewayConfig?.gateway?.api?.keys ?? [];
  }

  /** Extract a Bearer / X-Api-Key token from request headers. */
  private extractApiToken(req: Request): string {
    const authHeader = (req.headers['authorization'] as string | undefined) ?? '';
    const xApiKey = (req.headers['x-api-key'] as string | undefined) ?? '';
    return authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : xApiKey.trim();
  }

  /**
   * True when the resolved bind interface is NOT loopback — i.e. the gateway is
   * reachable from beyond the local host. Used to fail closed: a keyless install
   * is safe on localhost but must not expose the dashboard/monitoring surface
   * unauthenticated on a non-loopback bind. Normalizes IPv6 brackets/zone,
   * v4-mapped addresses, and the fully-expanded IPv6 loopback so an unusual but
   * legitimate loopback bind is not mistaken for an exposed one.
   */
  private isNonLoopbackBind(): boolean {
    return !isLoopbackHost(
      resolveBindHost(process.env.GATEWAY_BIND, this.gatewayConfig?.gateway?.bind),
    );
  }

  /** True when the request carries a live (unexpired) dashboard session cookie. */
  private hasValidDashSession(req: Request): boolean {
    const token = parseCookies(req.headers['cookie'])[DASH_SESSION_COOKIE];
    if (!token) return false;
    try { return this.dashboardSessions.valid(token, this.apiKeys); }
    catch { return false; } // Unreadable/corrupt auth storage must never grant access.
  }

  /**
   * Gate a dashboard-adjacent endpoint: accept an admin API key OR a live
   * dashboard session cookie (which is itself only issued to an admin key). The
   * dashboard grants cross-agent, host-wide power, so a non-admin (scoped or
   * write-only) key is rejected. When no API keys are configured, auth is
   * disabled (open) — a keyless install has no credential to check and must not
   * lock itself out. Writes 401 and returns false when unauthorized.
   */
  /** Filesystem root holding per-agent workspaces: <config-dir>/agents (or ~/.claude-gateway/agents). */
  private agentsRoot(): string {
    return agentsDirForConfig(this.configPath);
  }

  private requireDashOrApiKey(req: Request, res: Response): boolean {
    const keys = this.apiKeys;
    if (keys.length === 0) {
      // No auth configured. Safe on loopback; on a non-loopback bind, refuse
      // rather than expose the monitoring surface unauthenticated (fail closed).
      if (this.isNonLoopbackBind()) {
        res.status(503).json({
          error: 'Dashboard/monitoring disabled: configure gateway.api.keys to expose it on a non-loopback bind (gateway.bind)',
        });
        return false;
      }
      return true; // keyless + loopback → open, as before
    }
    if (timingSafeAdminKeyMatch(keys, this.extractApiToken(req))) return true;
    if (this.hasValidDashSession(req)) return true;
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }

  /** Client IP for throttling. Uses req.ip (Express; the socket peer unless
   *  `trust proxy` is set) with a socket fallback. Behind an untrusted proxy all
   *  clients share the proxy IP → a shared throttle, which fails safe. */
  private clientIp(req: Request): string {
    return req.ip || req.socket?.remoteAddress || 'unknown';
  }

  /** True when this IP has exceeded the failed-login budget for the window. */
  private isLoginThrottled(req: Request): boolean {
    const rec = this.loginAttempts.get(this.clientIp(req));
    if (!rec || rec.resetAt < Date.now()) return false;
    return rec.count >= GatewayRouter.LOGIN_MAX_ATTEMPTS;
  }

  /** Record a failed login for this IP (starts/extends the current window). */
  private recordLoginFailure(req: Request): void {
    const ip = this.clientIp(req);
    const now = Date.now();
    const rec = this.loginAttempts.get(ip);
    if (!rec || rec.resetAt < now) {
      this.loginAttempts.set(ip, { count: 1, resetAt: now + GatewayRouter.LOGIN_WINDOW_MS });
    } else {
      rec.count += 1;
    }
  }

  /**
   * Build the Set-Cookie value for the dashboard session (Secure when TLS).
   * SameSite=Lax: the cookie is not sent on cross-site subresource requests
   * (fetch/XHR/img) or cross-site POST — so it stays CSRF-safe for the
   * state-changing POST routes (login/logout/pty-ticket) and the read endpoints'
   * cross-site fetches — while still being sent on a top-level navigation to
   * /dashboard, so opening the dashboard from a bookmark or link does not force
   * a re-login (Strict would drop the cookie there).
   */
  private buildSessionCookie(req: Request, token: string, ttlMs: number): string {
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    const maxAge = Math.max(0, Math.floor(ttlMs / 1000));
    return `${DASH_SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
  }


  // ─── /cli webview terminal viewer ──────────────────────────────────────────

  /** Path portion of the configured public URL (e.g. "/gateway" behind an
   *  ingress prefix, or "" at the origin root). Injected into the viewer so its
   *  API/WS URLs resolve regardless of where the gateway is mounted. */
  private cliBasePath(): string {
    const base = normalizePublicUrl(this.gatewayConfig?.gateway?.publicUrl);
    if (!base) return '';
    try {
      return new URL(base).pathname.replace(/\/+$/, '');
    } catch {
      return '';
    }
  }

  /**
   * Build a `/cli` cookie scoped to a SINGLE pairing's path — never `/`. This
   * keeps the browser-binding and access tokens off every other route (including
   * the admin dashboard) and prevents two concurrent `/cli` links from clobbering
   * each other's cookies.
   */
  private buildCliCookie(req: Request, name: string, pairingId: string, value: string, ttlMs: number): string {
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    const maxAge = Math.max(0, Math.floor(ttlMs / 1000));
    const scope = `${this.cliBasePath()}/cli/${encodeURIComponent(pairingId)}`;
    return `${name}=${value}; HttpOnly; SameSite=Lax; Path=${scope}; Max-Age=${maxAge}${secure}`;
  }

  /**
   * Resolve the `cli_session` cookie to its agent-scoped pairing, verifying it
   * belongs to THIS pairing id. Returns null (caller 401s) when the access
   * session is missing, expired, or points at a different pairing — so a viewer
   * cookie can only ever reach the one agent it was issued for.
   */
  private resolveCliAccess(req: Request, pairingId: string): CliPairing | null {
    const token = parseCookies(req.headers['cookie'])[CLI_SESSION_COOKIE] ?? '';
    const p = cliPairingStore.resolveAccess(token);
    if (!p || p.pairingId !== pairingId) return null;
    return p;
  }

  /** Register the `/cli/*` routes (device flow + agent-scoped viewer). */
  private setupCliRoutes(): void {
    // Device page — the browser lands here from the chat link. Binds the first
    // browser (first-writer-wins) and shows the waiting/verify UI.
    this.app.get('/cli/:pairingId', (req: Request, res: Response) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      const pairingId = req.params['pairingId'] ?? '';
      const p = cliPairingStore.get(pairingId);
      if (!p) {
        res.status(404).send(generateCliMessagePage('Link not found', 'This viewer link is invalid or has expired. Send /cli again.', 'err'));
        return;
      }
      // If this browser already holds a live access session, go straight in.
      if (this.resolveCliAccess(req, pairingId)) {
        res.redirect(302, `${this.cliBasePath()}/cli/${encodeURIComponent(pairingId)}/view`);
        return;
      }
      let browserToken = parseCookies(req.headers['cookie'])[CLI_PAIR_COOKIE] ?? '';
      const fresh = !browserToken;
      if (fresh) browserToken = crypto.randomBytes(24).toString('hex');
      const bind = cliPairingStore.bindBrowser(pairingId, browserToken);
      if (bind === 'gone') {
        res.status(410).send(generateCliMessagePage('Link expired', 'This viewer link has expired. Send /cli again.', 'err'));
        return;
      }
      if (bind === 'already') {
        res.status(409).send(generateCliMessagePage('Opened elsewhere', 'This link was already opened in another browser. Send /cli again to get a fresh one.', 'err'));
        return;
      }
      if (fresh) {
        res.setHeader('Set-Cookie', this.buildCliCookie(req, CLI_PAIR_COOKIE, pairingId, browserToken, CLI_PAIR_TTL_MS));
      }
      res.send(generateCliDevicePage({
        pairingId,
        agentId: p.agentId,
        code: p.code,
        channel: p.channel,
        basePath: this.cliBasePath(),
      }));
    });

    // Poll endpoint (Discord/LINE). Issues the access session once approved.
    this.app.get('/cli/:pairingId/status', (req: Request, res: Response) => {
      const pairingId = req.params['pairingId'] ?? '';
      const p = cliPairingStore.get(pairingId);
      if (!p) { res.json({ status: 'gone' }); return; }
      const browserToken = parseCookies(req.headers['cookie'])[CLI_PAIR_COOKIE] ?? '';
      if (!browserToken || p.browserToken !== browserToken) { res.json({ status: 'foreign' }); return; }
      if (p.status === 'denied') { res.json({ status: 'denied' }); return; }
      if (p.status === 'approved' || p.status === 'consumed') {
        const consumed = cliPairingStore.consume(pairingId, browserToken);
        if (consumed) {
          res.setHeader('Set-Cookie', this.buildCliCookie(req, CLI_SESSION_COOKIE, pairingId, consumed.accessToken, CLI_SESSION_TTL_MS));
          res.json({ status: 'ready' });
          return;
        }
        res.json({ status: 'gone' });
        return;
      }
      res.json({ status: 'pending' });
    });

    // Telegram initData fast-path — verify the signed payload and unlock.
    this.app.post('/cli/:pairingId/tg-init', (req: Request, res: Response) => {
      const pairingId = req.params['pairingId'] ?? '';
      const p = cliPairingStore.get(pairingId);
      if (!p || p.channel !== 'telegram') { res.status(404).json({ error: 'not found' }); return; }
      const botToken = this.configs.get(p.agentId)?.telegram?.botToken ?? '';
      if (!botToken) { res.status(400).json({ error: 'telegram not configured for this agent' }); return; }
      const initData = ((req.body as { initData?: unknown })?.initData ?? '').toString();
      const verified = verifyTelegramInitData(initData, botToken);
      if (!verified) { res.status(401).json({ error: 'invalid initData' }); return; }
      if (verified.userId !== p.userId) { res.status(403).json({ error: 'user mismatch' }); return; }
      cliPairingStore.approve(pairingId, 'telegram', p.userId);
      // initData already proves identity, so bind THIS browser and issue —
      // without depending on the cli_pair cookie from the page load, which a
      // Telegram Mini App webview may not replay.
      let browserToken = parseCookies(req.headers['cookie'])[CLI_PAIR_COOKIE] ?? '';
      const fresh = !browserToken;
      if (fresh) browserToken = crypto.randomBytes(24).toString('hex');
      const consumed = cliPairingStore.issueAccessForVerifiedUser(pairingId, browserToken);
      if (!consumed) { res.status(409).json({ error: 'pairing no longer available' }); return; }
      const cookies = [this.buildCliCookie(req, CLI_SESSION_COOKIE, pairingId, consumed.accessToken, CLI_SESSION_TTL_MS)];
      if (fresh) cookies.push(this.buildCliCookie(req, CLI_PAIR_COOKIE, pairingId, browserToken, CLI_PAIR_TTL_MS));
      res.setHeader('Set-Cookie', cookies);
      res.json({ status: 'ready' });
    });

    // Agent-scoped viewer page.
    this.app.get('/cli/:pairingId/view', (req: Request, res: Response) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      const pairingId = req.params['pairingId'] ?? '';
      const p = this.resolveCliAccess(req, pairingId);
      if (!p) {
        res.status(401).send(generateCliMessagePage('Session expired', 'Your viewer session has ended. Send /cli again to reconnect.', 'err'));
        return;
      }
      res.send(generateCliViewerPage({ pairingId, agentId: p.agentId, basePath: this.cliBasePath() }));
    });

    // Agent-scoped list of live pty-shell sessions to attach to.
    this.app.get('/cli/:pairingId/sessions', (req: Request, res: Response) => {
      const pairingId = req.params['pairingId'] ?? '';
      const p = this.resolveCliAccess(req, pairingId);
      if (!p) { res.status(401).json({ error: 'Unauthorized' }); return; }
      const runner = this.agents.get(p.agentId);
      const sessions = (runner?.getSessionsSummary() ?? [])
        .filter((s) => s.mode === 'pty-shell' && s.isRunning && ptyStreamRegistry.hasSockets(s.sessionId))
        .map((s) => ({ sessionId: s.sessionId, source: s.source, model: s.model, uptimeSec: s.uptimeSec }));
      res.json({ agentId: p.agentId, sessions });
    });

    // Agent-scoped PTY ticket — mints into the same one-time ticket map the
    // dashboard uses, but gated by the cli_session cookie and pinned to this
    // pairing's agent. Reuses the existing pty-stream WebSocket auth path.
    this.app.post('/cli/:pairingId/pty-ticket', (req: Request, res: Response) => {
      const pairingId = req.params['pairingId'] ?? '';
      const p = this.resolveCliAccess(req, pairingId);
      if (!p) { res.status(401).json({ error: 'Unauthorized' }); return; }
      const sessionId = ((req.body as { sessionId?: unknown })?.sessionId ?? '').toString();
      const runner = this.agents.get(p.agentId);
      const belongs = (runner?.getSessionsSummary() ?? []).some((s) => s.sessionId === sessionId);
      if (!sessionId || !belongs) { res.status(404).json({ error: 'Session not found' }); return; }
      const ticket = crypto.randomBytes(16).toString('hex');
      const expiresAt = Date.now() + 30_000;
      this.ptyStreamTickets.set(ticket, { agentId: p.agentId, sessionId, expiresAt });
      res.json({ ticket, expiresAt: new Date(expiresAt).toISOString() });
    });
  }

  private setupRoutes(): void {
    if (process.env.DEV_MODE) {
      process.stderr.write('[gateway] DEV_MODE=1 active — module cache busted on every /dashboard request. Never enable in production.\n');
    }
    // Public webhook ingress (LINE + future apps) MUST be mounted before
    // express.json() — each app handler needs the raw request bytes for its own
    // signature validation. This whole /webhooks zone bypasses API-key auth;
    // every app authenticates itself (see webhooks-router.ts).
    this.app.use(
      '/webhooks',
      createWebhooksRouter(this.agents, this.gatewayConfig?.gateway?.logDir ?? '/tmp'),
    );

    // Loopback MCP proxy for connector credentials (#635). Before the JSON parser:
    // it forwards the agent's request body as raw bytes. Authenticated by the
    // per-spawn grant in its own handler, not by an API key.
    this.app.use(createConnectorProxyRouter());

    // Jev evaluation parses its own body after authentication, against a limit
    // that fits the configurable maxInputBytes (see jev-router.ts).
    this.app.use(jsonExceptJevEvaluate());

    // `/cli` webview terminal viewer routes (device flow + agent-scoped viewer).
    // Registered here (after the body parser, before the /api auth router) so it
    // owns its own cookie/approval auth without the API-key gate intercepting.
    this.setupCliRoutes();

    // Telegram `/call` voice Mini App. Its tickets are proven by Telegram
    // initData, so voice calls work even on a gateway without API keys.
    this.voiceApi = new VoiceApi(this.agents, this.configs, this.gatewayConfig?.gateway?.api?.keys ?? []);
    this.app.use('/voice-call', createVoiceCallRouter({
      agents: this.agents, configs: this.configs, voiceApi: this.voiceApi,
      basePath: () => this.cliBasePath(),
      telegramStateDir: agentId => telegramStateDir(this.configs.get(agentId)?.workspace, agentsDirForConfig(this.configPath), agentId),
    }));

    // Share bridge (#70): a single reusable /shared/:token primitive. The store +
    // public fetch route mount UNCONDITIONALLY — the public route only serves tokens
    // that were actually minted (else a uniform 404), so it is safe to always mount.
    // The private mint/revoke endpoint mounts when API keys exist (it is API-key
    // gated). `gateway.publicUrl` is NO LONGER an enable switch: it is only the
    // default base for the `url` convenience field in mint responses. Callers
    // without it — e.g. LINE, which derives its host from the inbound webhook —
    // build the URL from the returned `token` (host-agnostic). Normalize so a
    // trailing slash can't produce "//shared/<token>" in mint URLs.
    try {
      const dbPath =
        shareEnv('DB_PATH') ||
        path.join(os.homedir(), '.claude-gateway', 'shares.db');
      const store = new ShareStore(dbPath);
      this.app.use(createSharesPublicRouter(store, this.agentsRoot()));
      if (this.gatewayConfig?.gateway?.api?.keys) {
        const publicUrl = () => normalizePublicUrl(this.gatewayConfig?.gateway?.publicUrl) ?? undefined;
        this.app.use(
          '/api',
          createSharesPrivateRouter(
            store,
            this.gatewayConfig.gateway.api.keys,
            this.agentsRoot(),
            publicUrl,
            undefined,
            agentId => this.configs.get(agentId)?.isolateMemory === true,
          ),
        );
      }
    } catch (err) {
      console.error(`[share] failed to initialise share store: ${(err as Error).message}`);
    }

    // Ephemeral WS ticket — exchange a short-lived token for PTY stream access.
    // MUST be registered before the apiRouter middleware so it handles its own auth
    // without the apiRouter's auth gate intercepting first.
    // The ticket is one-time-use with a 30s TTL so neither the API key nor the
    // dashboard session appears in WS URLs (server access logs / browser history).
    // Accepts two credential types (via requireDashOrApiKey):
    //   • X-Api-Key / Bearer — full API key (programmatic clients)
    //   • dash_session cookie — dashboard session (browser, issued at /dashboard/login)
    this.app.post('/api/v1/pty-stream-ticket', (req: Request, res: Response) => {
      if (!this.requireDashOrApiKey(req, res)) return;
      const body = (req.body as { agentId?: string; sessionId?: string }) ?? {};
      const agentId = body.agentId ?? '';
      const sessionId = body.sessionId ?? '';
      if (!agentId || !this.agents.has(agentId)) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      // Bind the ticket to a specific session. Validate the session actually
      // belongs to this agent so a ticket can't be minted for an arbitrary
      // stream key. hasSockets() at WS time is the final gate on liveness.
      const sessionExists = (this.agents.get(agentId)?.getSessionsSummary() ?? [])
        .some((s) => s.sessionId === sessionId);
      if (!sessionId || !sessionExists) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      const ticket = crypto.randomBytes(16).toString('hex');
      const expiresAt = Date.now() + 30_000;
      this.ptyStreamTickets.set(ticket, { agentId, sessionId, expiresAt });
      res.json({ ticket, expiresAt: new Date(expiresAt).toISOString() });
    });

    // Mount API router after body parser so req.body is populated
    if (this.gatewayConfig?.gateway?.api?.keys) {
      const apiRouter = createApiRouter(
        this.agents,
        this.configs,
        this.gatewayConfig.gateway.api.keys,
        this.configPath,
        () => this.gatewayConfig?.gateway.models,
      );
      this.app.use('/api', createBrowserBindingsRouter(this.gatewayConfig,this.agents,this.configPath));
      this.app.use('/api', createJevRouter(this.gatewayConfig, this.configs));
      this.app.use('/api', apiRouter);
      this.app.use('/api', this.voiceApi.router);
    }

    // Mount workspace file routes
    if (this.gatewayConfig?.gateway?.api?.keys) {
      const workspaceRouter = createWorkspaceRouter(
        this.configs,
        this.gatewayConfig.gateway.api.keys,
      );
      this.app.use('/api', workspaceRouter);
      // Scoped (canAccessAgent/canWriteAgent) memory + shared-KB note API for the
      // GetPod Knowledge menu — distinct from the admin-only /knowledge/* dashboard routes.
      this.app.use('/api', createKnowledgeRouter(
        this.configs,
        this.gatewayConfig.gateway.api.keys,
        () => this.gatewayConfig?.gateway?.knowledge,
      ));
    }

    // Mount the pod-wide files and git API (gateway.files.root, default ~/projects)
    if (this.gatewayConfig?.gateway?.api?.keys && filesEnabled(this.gatewayConfig)) {
      const root = resolveFilesRoot(this.gatewayConfig);
      this.app.use('/api', createFilesRouter(this.gatewayConfig.gateway.api.keys, resolveFilesRoot(this.gatewayConfig), {
        logger: this.logger,
        inUse: async (dir) => {
          await Promise.all([...this.agents.values()].map((runner) => runner.prepareWorkCheck()));
          return [...this.agents.values()].some((runner) => [...runner.workIn(dir)].some((reason) => reason !== 'session'));
        },
      }));
      this.app.use('/api', createGitRouter(this.gatewayConfig.gateway.api.keys, root, this.logger));
      this.app.use('/api', createProcessesRouter(this.gatewayConfig.gateway.api.keys, root, { logger: this.logger }));
    }

    // Mount skills routes
    if (this.gatewayConfig?.gateway?.api?.keys) {
      const skillsRouter = createSkillsRouter(
        this.configs,
        this.gatewayConfig.gateway.api.keys,
        this.agents,
        this.gatewayConfig,
      );
      this.app.use('/api', skillsRouter);
    }

    // Mount package update routes (admin-only)
    if (this.gatewayConfig?.gateway?.api?.keys) {
      const packagesRouter = createPackagesRouter(this.gatewayConfig.gateway.api.keys);
      this.app.use('/api', packagesRouter);
    }

    // Mount connector management routes (connector definitions + secret store + config wiring)
    if (this.gatewayConfig?.gateway?.api?.keys) {
      const connectorsRouter = createConnectorsRouter(
        this.gatewayConfig.gateway.api.keys,
        this.configPath,
        this.agents,
        this.customConnectorsStore,
      );
      this.app.use('/api', connectorsRouter);

      // Admin-gated "start an OAuth sign-in" endpoint for gateway-owned
      // connectors (Firecrawl etc.) — see oauth-connectors-router.ts's doc
      // comment for why this is split from the public callback route below.
      const oauthConnectorsRouter = createOauthConnectorsRouter(
        this.gatewayConfig.gateway.api.keys,
        this.gatewayConfig,
        this.customConnectorsStore,
      );
      this.app.use('/api', oauthConnectorsRouter);
    }

    // Public (no auth) — this is what the OAuth provider redirects the end
    // user's own browser to after they sign in. Mounted at the app root, not
    // under /api, mirroring the /app/:name/:portName proxy below.
    this.app.use(
      createOauthCallbackRouter(
        this.customConnectorsStore,
        undefined,
        () => this.gatewayConfig?.gateway.oauthReturnUrl,
        this.agents,
      ),
    );

    // Mount cron manager routes with same API key auth as agent router
    if (this.cronManager) {
      const cronRouter = createCronRouter(
        this.cronManager,
        this.gatewayConfig?.gateway?.api?.keys,
        () => new Set(this.configs.keys()),
      );
      this.app.use('/api', cronRouter);
    }

    if (this.gatewayConfig?.gateway?.api?.keys) {
      this.app.use('/api', createPstackRouter(this.gatewayConfig.gateway.api.keys, this.configs, this.configPath, () => this.gatewayConfig?.gateway.models));
    }

    // Mount the route manifest endpoint (GET /api/v1/_meta/routes) — serves the
    // registry populated by the converted routers above, for CLI cross-checking.
    if (this.gatewayConfig?.gateway?.api?.keys) {
      const metaRouter = createMetaRouter(this.gatewayConfig.gateway.api.keys);
      this.app.use('/api', metaRouter);
    }

    // Mount the capability manifest (GET /api/v1/capabilities) so clients can
    // feature-detect this build instead of pinning to a version number.
    if (this.gatewayConfig?.gateway?.api?.keys?.length) {
      const appsMounted = !!(this.appsRegistry && this.appInstaller && this.appRegistryClient);
      const logDir = this.gatewayConfig.gateway.logDir;
      this.app.use('/api', createCapabilitiesRouter(this.gatewayConfig.gateway.api.keys, this.gatewayConfig, { apps: appsMounted, logs: !!logDir }));
      // GET /api/v1/system — pod OS, boot uptime, gateway runtime (admin key; GetPod /control).
      this.app.use('/api', createSystemRouter(this.gatewayConfig.gateway.api.keys));
      // GET /api/v1/logs — redacted gateway/agent log pages (admin key; GetPod /control).
      if (logDir) {
        this.app.use('/api', createLogsRouter(this.gatewayConfig.gateway.api.keys, new GatewayLogReader(logDir), () => [...this.agents.keys()]));
      }
      // GET /api/v1/agents/:agentId/usage and /api/v1/usage — token usage per agent (GetPod /control).
      this.app.use('/api', createUsageRouter({
        apiKeys: this.gatewayConfig.gateway.api.keys,
        agents: () => this.agents as unknown as Map<string, UsageAgent>,
        reader: this.dashboardReader,
        timezone: () => this.gatewayConfig?.gateway?.timezone || 'UTC',
      }));
      // GET /api/v1/agents/:agentId/memory-overview — memory runs + open tasks (GetPod Memory tab).
      this.app.use('/api', createMemoryOverviewRouter({
        apiKeys: this.gatewayConfig.gateway.api.keys,
        agents: () => this.agents as unknown as Map<string, OverviewAgent>,
        agentsRoot: () => this.agentsRoot(),
        reader: this.dashboardReader,
        timezone: () => this.gatewayConfig?.gateway?.timezone || 'UTC',
      }));
    }

    // Mount apps router (admin routes for installing/managing apps)
    if (
      this.appsRegistry &&
      this.appInstaller &&
      this.appRegistryClient &&
      this.gatewayConfig?.gateway?.api?.keys
    ) {
      const appsRouter = createAppsRouter(
        this.appsRegistry,
        this.appInstaller,
        this.appRegistryClient,
        this.gatewayConfig.gateway.api.keys,
      );
      this.app.use('/api', appsRouter);
    }

    // Reverse proxy: /app/:name/:portName/* → http://127.0.0.1:<port>/*
    // This must be registered AFTER API routes to avoid conflicts.
    this.app.use('/app/:name/:portName', (req: Request, res: Response) => {
      if (!APP_NAME_RE.test(req.params.name) || !APP_NAME_RE.test(req.params.portName)) {
        res.status(400).json({ error: 'Invalid app or port name' });
        return;
      }
      const key = `${req.params.name}:${req.params.portName}`;
      const route = this.routeMap.get(key);
      if (!route) {
        res.status(404).json({ error: 'App or port not found' });
        return;
      }

      // Rate limiting
      if (!this.rateLimiter.allow(key, route.rateLimit)) {
        res.status(429).json({ error: 'Rate limit exceeded' });
        return;
      }

      // Path forwarding: api strips /app/:name/:portName prefix; web keeps full path
      // because web apps are built with basePath=/app/:name/:portName and handle it themselves.
      const targetPath = route.type === 'api'
        ? (req.path || '/')
        : (req.originalUrl || '/');

      const options: http.RequestOptions = {
        hostname: APP_PROXY_HOST,
        port: route.port,
        path: targetPath,
        method: req.method,
        headers: { ...req.headers, host: `${APP_PROXY_HOST}:${route.port}` },
      };

      // express.json() drains req stream; re-serialize parsed body so proxy gets correct bytes.
      let proxyBody: Buffer | undefined;
      if (req.body !== undefined && req.method !== 'GET' && req.method !== 'HEAD') {
        proxyBody = Buffer.from(JSON.stringify(req.body), 'utf-8');
        options.headers = {
          ...options.headers,
          'content-type': 'application/json',
          'content-length': proxyBody.length.toString(),
        };
      }

      const proxy = http.request(options, (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 200, proxyRes.headers);
        proxyRes.pipe(res, { end: true });
      });
      proxy.on('error', (err: Error) => {
        if (!res.headersSent) {
          res.status(502).json({ error: `App unavailable: ${err.message}` });
        }
      });
      if (proxyBody) {
        proxy.end(proxyBody);
      } else {
        proxy.end();
      }
    });

    // Health check — intentionally minimal. Public (no auth) so external liveness
    // probes work when bound to a non-loopback interface, but it leaks nothing:
    // no agent ids, no version, just liveness.
    this.app.get('/health', (_req: Request, res: Response) => {
      res.json({ status: 'ok' });
    });

    // Public static typeface assets contain no gateway data.
    this.app.get('/dashboard/fonts.css', (_req: Request, res: Response) => {
      res.setHeader('Cache-Control','public, max-age=86400');
      res.type('css').send([300,400,500,600].map(weight=>`@font-face{font-family:Poppins;font-style:normal;font-weight:${weight};font-display:swap;src:url(fonts/poppins-${weight}.woff2) format('woff2')}`).join('\n'));
    });
    this.app.get('/dashboard/fonts/:font', (req: Request,res: Response) => {
      if(!/^poppins-(300|400|500|600)\.woff2$/.test(req.params.font)){res.sendStatus(404);return;}
      res.setHeader('Cache-Control','public, max-age=86400');
      res.sendFile(path.resolve(__dirname,'../../resource/dashboard',req.params.font));
    });

    // Web dashboard. When API keys are configured, require a live dashboard
    // session cookie; otherwise serve the login page (API-key form). Keyless
    // installs have no credential to check, so the dashboard stays open there —
    // matching how the /api routers are only mounted when keys exist.
    this.app.get('/dashboard', (req: Request, res: Response) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (this.apiKeys.length === 0) {
        // Keyless: open on loopback, but fail closed on a non-loopback bind.
        if (this.isNonLoopbackBind()) {
          res.status(503).send(generateLoginHtml(
            'Dashboard disabled. Configure gateway.api.keys to enable access on a non-loopback bind (gateway.bind).',
          ));
          return;
        }
      } else if (!this.hasValidDashSession(req)) {
        res.send(generateLoginHtml());
        return;
      }
      if (process.env.DEV_MODE) {
        // Hot-reload: bust module cache so each browser refresh picks up the latest compiled web-ui.js
        const webUiPath = require.resolve('../ui/web-ui');
        delete require.cache[webUiPath];
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { generateDashboardHtml: fresh } = require('../ui/web-ui') as typeof import('../ui/web-ui');
        res.send(fresh(this.gatewayConfig?.gateway?.timezone));
      } else {
        res.send(generateDashboardHtml(this.gatewayConfig?.gateway?.timezone));
      }
    });

    // Reports expose cross-agent usage/tool inventories: the same admin gate as status.
    for (const reportPath of ['/dashboard/token-report', '/token-report']) {
      this.app.get(reportPath, async (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        // The HTML page requires an explicit dashboard login, just like /dashboard.
        // Reverse proxies may inject an admin API key: that must not log a browser in.
        // The JSON /token-report endpoint retains API-key access for API clients.
        if (reportPath === '/dashboard/token-report' && this.apiKeys.length > 0 && !this.hasValidDashSession(req)) {
          // Relative redirect preserves deployment prefixes (e.g. /gateway) without
          // trusting forwarded headers. Also handle Express's optional trailing slash.
          const query = new URLSearchParams();
          for (const key of ['agentId','sessionId','scope','offset']) if (typeof req.query[key] === 'string') query.set(key, req.query[key] as string);
          res.redirect(303, (req.path.endsWith('/') ? '../' : './') + '?returnTo=' + encodeURIComponent('token-report?' + query.toString()));
          return;
        }
        if (!this.requireDashOrApiKey(req, res)) return;
        const { agentId, sessionId } = req.query;
        const offset = Number(req.query.offset ?? 0);
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {res.status(400).json({error:'Invalid offset'});return;}
        if (typeof agentId !== 'string' || typeof sessionId !== 'string' || !sessionId || sessionId.length > 256) {
          res.status(400).json({ error: 'agentId and sessionId are required' }); return;
        }
        const runner = this.agents.get(agentId);
        if (!runner) { res.status(404).json({ error: 'Unknown agent' }); return; }
        try {
          const source = runner.getDashboardSource?.();
          // Isolate mode (#601): the footprint measures the conversation memory appended at spawn.
          const agentConfig = this.configs.get(agentId);
          const isolatedBudget = agentConfig?.isolateMemory && this.gatewayConfig ? agentMemoryBudget(this.gatewayConfig, agentConfig) : undefined;
          let report = source ? await this.dashboardReader.read('report', source.filename, {workspace:source.workspace, jevEnabled:Boolean(this.gatewayConfig && this.configs.get(agentId) && jevAllowed(this.gatewayConfig,this.configs.get(agentId)!)), chatMemoryBudget:isolatedBudget, sessionId, offset, since:dashboardSince(req.query.scope ?? (reportPath==='/token-report'?'all':'24h'),Date.now(),this.gatewayConfig?.gateway?.timezone), historyFilename:source.historyFilename}) : await runner.getTokenReport(sessionId);
          if (!report) { res.status(404).json({ error: 'No recorded session token report' }); return; }
          if (runner.isSessionCompacting?.(sessionId)) report = {...report, activityStatus:'compacting'};
          if (report.contextWindow) report.contextWindow.total = report.contextWindow.model ? runner.dashboardContextWindow?.(report.contextWindow.model, report.contextWindow.configuredModel) ?? null : null;
          if (reportPath === '/token-report') res.json(report);
          else res.type('html').send(generateTokenReportHtml(agentId, {...report, timezone:this.gatewayConfig?.gateway?.timezone, scope:dashboardRange(req.query.scope), sessionStatus: runner.agentSessionLiveStatus?.(sessionId) ?? 'stopped'}));
        } catch {
          res.status(500).json({ error: 'Unable to load session token report' });
        }
      });
    }

    this.app.get('/dashboard/session',async(req:Request,res:Response)=>{
      if(!this.requireDashOrApiKey(req,res))return;
      res.setHeader('Cache-Control','no-store');
      const {agentId,sessionId}=req.query,offset=Number(req.query.offset??0);
      if([agentId,sessionId].some(v=>typeof v!=='string'||!v||v.length>256)||!Number.isSafeInteger(offset)||offset<0||offset>1000000){res.status(400).json({error:'Invalid session query'});return;}
      const detailRunner=this.agents.get(String(agentId));
      const source=detailRunner?.getDashboardSource?.();
      if(!source){res.status(404).json({error:'Unknown agent'});return;}
      try{const detail=await this.dashboardReader.read('session',source.filename,{sessionId,offset,since:dashboardSince(req.query.scope,Date.now(),this.gatewayConfig?.gateway?.timezone),historyFilename:source.historyFilename});if(!detail){res.status(404).json({error:'Session not found'});return;}if(detailRunner?.isSessionCompacting?.(String(sessionId)))detail.activityStatus='compacting';if(detail.contextWindow)detail.contextWindow.total=detail.contextWindow.model?detailRunner?.dashboardContextWindow?.(detail.contextWindow.model,detail.contextWindow.configuredModel)??null:null;res.json({...detail,sessionStatus:detailRunner?.agentSessionLiveStatus?.(String(sessionId))??'stopped'});}
      catch{res.status(503).json({error:'Dashboard data temporarily unavailable'});}
    });

    this.app.get('/dashboard/task', async (req: Request, res: Response) => {
      if (!this.requireDashOrApiKey(req, res)) return;
      res.setHeader('Cache-Control', 'no-store');
      const {agentId,sessionId,taskId} = req.query;
      const offset = Number(req.query.offset ?? 0);
      if ([agentId,sessionId,taskId].some(v=>typeof v !== 'string' || !v || v.length>256) || !Number.isSafeInteger(offset) || offset<0 || offset>1000000) {
        res.status(400).json({error:'Valid agentId, sessionId, taskId and offset are required'}); return;
      }
      const source = this.agents.get(String(agentId))?.getDashboardSource?.();
      if (!source) {res.status(404).json({error:'Unknown agent'});return;}
      try {
        const task = await this.dashboardReader.read('task',source.filename,{sessionId,taskId,offset,since:dashboardSince(req.query.scope,Date.now(),this.gatewayConfig?.gateway?.timezone)});
        if (!task) {res.status(404).json({error:'Task not found in this session'});return;}
        res.json(task);
      } catch {res.status(503).json({error:'Dashboard data temporarily unavailable'});}
    });

    // Dashboard login — exchange a configured API key for an HttpOnly session
    // cookie (multi-use, 8h). The cookie is never readable by page JS / view-source,
    // so it can safely gate the dashboard reads and the PTY-ticket exchange.
    this.app.post('/dashboard/login', (req: Request, res: Response) => {
      const keys = this.apiKeys;
      if (keys.length === 0) {
        res.status(404).json({ error: 'Auth not configured' });
        return;
      }
      // Throttle brute-force attempts per client IP.
      if (this.isLoginThrottled(req)) {
        res.status(429).json({ error: 'Too many login attempts. Try again later.' });
        return;
      }
      const key = ((req.body as { key?: string })?.key ?? '').toString();
      // Admin only: the session cookie this issues unlocks cross-agent, host-wide
      // dashboard power, so a valid-but-non-admin key must not obtain one. The 401
      // body stays generic (does not confirm the key exists but lacks admin).
      if (!timingSafeAdminKeyMatch(keys, key)) {
        this.recordLoginFailure(req);
        res.status(401).json({ error: 'Invalid API key' });
        return;
      }
      // Success: clear this IP's failure window.
      this.loginAttempts.delete(this.clientIp(req));
      let token: string;
      try { token = this.dashboardSessions.issue(key, DASH_SESSION_TTL_MS); }
      catch { res.status(503).json({error:'Dashboard session storage is unavailable.'}); return; }
      res.setHeader('Set-Cookie', this.buildSessionCookie(req, token, DASH_SESSION_TTL_MS));
      res.json({ ok: true });
    });

    // Dashboard logout — revoke the session token and clear the cookie.
    this.app.post('/dashboard/logout', (req: Request, res: Response) => {
      const token = parseCookies(req.headers['cookie'])[DASH_SESSION_COOKIE];
      try { if (token) this.dashboardSessions.revoke(token); }
      catch { res.status(503).json({error:'Could not revoke the dashboard session. Please try again.'}); return; }
      res.setHeader('Set-Cookie', this.buildSessionCookie(req, '', 0));
      res.json({ ok: true });
    });

    // Authenticated, cached, single-flight process inventory. No raw command lines.
    this.app.get('/processes', async (req: Request, res: Response) => {
      if (!this.requireDashOrApiKey(req, res)) return;
      try {
        if (!this.processesCache || Date.now()-this.processesCache.ts >= GatewayRouter.PROCESSES_CACHE_TTL_MS) {
          if (!this.processesPending) {
            const owners: ProcessOwner[] = [{pid:process.pid,group:'gateway'}];
            for (const runner of this.agents.values()) owners.push(...(runner.getProcessOwners?.() ?? []));
            const apps = new Map<string,string[]>();
            for (const [id,config] of this.configs) if (config.type === 'app-agent' && config.container) {
              apps.set(config.container,[...(apps.get(config.container) ?? []),id]);
            }
            this.processesPending = collectDashboardProcesses(owners,[...apps].map(([name,agentIds])=>({name,agentIds})))
              .then(data => { this.processesCache = {data,ts:Date.now()}; return data; })
              .finally(()=>{this.processesPending=undefined;});
          }
          await this.processesPending;
        }
        res.json({...this.processesCache!.data,numCpus:GatewayRouter.NUM_CPUS});
      } catch { res.status(503).json({error:'Process inspection unavailable'}); }
    });

    // Knowledge Base graph — a memory-wiki as a {nodes, edges} model for the
    // dashboard's "Knowledge base" tab. Computed ON DEMAND from *.md notes (does
    // NOT depend on gateway.knowledge.shared.graph or the nightly reindex).
    // Auth: dashboard session cookie OR API key.
    //   ?scope=shared      (default) cross-agent Shared KB vault
    //   ?scope=agent:<id>  that agent's Lane-2 memory graph (workspace/memory/*.md)
    // Shared scope serves a labelled demo (demo:true) when the vault is empty
    // (unless ?demo=off); ?demo=<N> stress-tests with N synthetic nodes.
    this.app.get('/knowledge/graph', (req: Request, res: Response) => {
      if (!this.requireDashOrApiKey(req, res)) return;
      try {
        const now = Date.now();
        const scopeQ = req.query.scope;
        const scope = String((Array.isArray(scopeQ) ? scopeQ[scopeQ.length - 1] : scopeQ) || 'shared');

        // Per-agent Lane-2 memory graph. The agent id is validated against the
        // known-agents map (allowlist) BEFORE building any path — never trust the
        // raw query value for filesystem access (no traversal).
        if (scope.startsWith('agent:')) {
          const id = scope.slice('agent:'.length);
          if (!this.agents.has(id)) {
            res.status(404).json({ error: 'Unknown agent' });
            return;
          }
          const memDir = path.join(this.agentsRoot(), id, 'workspace', 'memory');
          res.json({ ...buildGraphModel(memDir, now), demo: false, scope });
          return;
        }

        // Shared KB vault (default).
        const shared = resolveSharedConfig(undefined, this.gatewayConfig?.gateway?.knowledge?.shared);
        const model = buildGraphModel(sharedVaultDir(shared), now);
        // Normalize to a scalar first: Express parses a repeated/array query param
        // (?demo=off&demo=off, ?demo[]=off) into an array, which a strict comparison
        // would treat as "not off" and wrongly keep the demo on.
        const demoQ = req.query.demo;
        const demoRaw = Array.isArray(demoQ) ? demoQ[demoQ.length - 1] : demoQ;
        const demoOff = demoRaw === 'off';
        // ?demo=<N> renders a synthetic clustered graph of N nodes for stress-
        // testing the viewer at scale (dashboard size selector). Only honoured when
        // the real vault is empty — real notes always take precedence.
        const demoSize = typeof demoRaw === 'string' && /^\d+$/.test(demoRaw) ? Number(demoRaw) : 0;
        if (model.nodes.length === 0 && !demoOff) {
          const demo = demoSize > 0 ? demoGraphModelSized(now, demoSize) : demoGraphModel(now);
          res.json({ ...demo, demo: true, scope: 'shared' });
          return;
        }
        res.json({ ...model, demo: false, scope: 'shared' });
      } catch (err) {
        process.stderr.write(`[knowledge/graph] ${(err as Error).message}\n`);
        res.status(500).json({ error: 'Failed to build knowledge graph' });
      }
    });

    // Full markdown body of a single note, for the KB tab's detail section (which
    // renders the WHOLE file, not the truncated graph excerpt). Auth as above.
    //   ?scope=shared | agent:<id>   (same allowlist guard as /knowledge/graph)
    //   ?id=<relPath>.md             the note file, resolved INSIDE the vault only
    // The id is never trusted for filesystem access: it must be a `.md` path that
    // resolves within the scope's vault dir (no traversal, no absolute path).
    this.app.get('/knowledge/note', (req: Request, res: Response) => {
      if (!this.requireDashOrApiKey(req, res)) return;
      try {
        const scopeQ = req.query.scope;
        const scope = String((Array.isArray(scopeQ) ? scopeQ[scopeQ.length - 1] : scopeQ) || 'shared');
        const idQ = req.query.id;
        const id = String((Array.isArray(idQ) ? idQ[idQ.length - 1] : idQ) || '');

        // Resolve the vault dir for the scope (agent id gated by the allowlist).
        let vaultDir: string;
        if (scope.startsWith('agent:')) {
          const agentId = scope.slice('agent:'.length);
          if (!this.agents.has(agentId)) {
            res.status(404).json({ error: 'Unknown agent' });
            return;
          }
          vaultDir = path.join(this.agentsRoot(), agentId, 'workspace', 'memory');
        } else {
          const shared = resolveSharedConfig(undefined, this.gatewayConfig?.gateway?.knowledge?.shared);
          vaultDir = sharedVaultDir(shared);
        }

        // Validate the note id: a `.md` file that stays inside the vault. Reject
        // NUL, non-.md, and any path that escapes the vault root (traversal).
        if (!id || id.includes('\0') || !/\.md$/i.test(id)) {
          res.status(400).json({ error: 'Invalid note id' });
          return;
        }
        const root = path.resolve(vaultDir);
        const abs = path.resolve(root, id);
        if (abs !== root && !abs.startsWith(root + path.sep)) {
          res.status(400).json({ error: 'Invalid note id' });
          return;
        }

        let raw: string;
        try {
          raw = fs.readFileSync(abs, 'utf8');
        } catch {
          res.status(404).json({ error: 'Note not found' });
          return;
        }
        // Strip the YAML frontmatter block so the client renders just the body.
        const m = /^---\n[\s\S]*?\n---\n?([\s\S]*)$/.exec(raw);
        const body = (m ? m[1] : raw).slice(0, 20000); // bound the payload
        // Last-modified time (from the file itself — notes carry no reliable date
        // in frontmatter) and a readable path relative to the gateway root, so the
        // note header can show WHERE the note lives and WHEN it last changed.
        let updated: string | null = null;
        let displayPath = id;
        try {
          updated = fs.statSync(abs).mtime.toISOString();
        } catch {
          /* stat may race a delete — leave updated null */
        }
        try {
          const rel = path.relative(path.dirname(this.agentsRoot()), abs);
          if (rel && !rel.startsWith('..')) displayPath = rel;
        } catch {
          /* keep the bare id as the fallback path */
        }
        res.json({ id, scope, path: displayPath, updated, body });
      } catch (err) {
        process.stderr.write(`[knowledge/note] ${(err as Error).message}\n`);
        res.status(500).json({ error: 'Failed to read note' });
      }
    });

    // Available graph sources for the KB tab's source selector: the Shared KB
    // plus every agent that has at least one Lane-2 memory note. Auth as above.
    this.app.get('/knowledge/sources', (req: Request, res: Response) => {
      if (!this.requireDashOrApiKey(req, res)) return;
      try {
        const sources: Array<{ id: string; label: string; count: number }> = [];
        const shared = resolveSharedConfig(undefined, this.gatewayConfig?.gateway?.knowledge?.shared);
        sources.push({ id: 'shared', label: 'Shared Knowledge Base', count: readVaultPages(sharedVaultDir(shared)).length });
        const root = this.agentsRoot();
        for (const id of this.agents.keys()) {
          let count = 0;
          try {
            count = readVaultPages(path.join(root, id, 'workspace', 'memory')).length;
          } catch {
            count = 0; // missing/unreadable memory dir → just skip this agent
          }
          if (count > 0) sources.push({ id: `agent:${id}`, label: id, count });
        }
        res.json({ sources });
      } catch (err) {
        process.stderr.write(`[knowledge/sources] ${(err as Error).message}\n`);
        res.status(500).json({ error: 'Failed to list knowledge sources' });
      }
    });

    let memorySnapshot: Promise<Awaited<ReturnType<typeof readMemoryActivity>>> | undefined;
    let memorySnapshotUntil = 0;
    this.app.get('/dashboard/memory-activity', async (req: Request, res: Response) => {
      if (!this.requireDashOrApiKey(req,res)) return;
      res.setHeader('Cache-Control','no-store');
      const {agentId,kind,status,id,scope,completedOnly}=req.query, page=Number(req.query.page??0);
      if (!Number.isSafeInteger(page)||page<0||page>1000000 ||
        [agentId,kind,status,id,scope].some(v=>v!==undefined&&(typeof v!=='string'||v.length>256)) ||
        (completedOnly!==undefined&&completedOnly!=='true'&&completedOnly!=='false') ||
        (kind!==undefined&&!['all','memory_dream','session_compaction'].includes(String(kind))) ||
        (status!==undefined&&!String(status).split(',').every(s=>['all','none','pending','running','completed','failed','partial_failure','interrupted','skipped'].includes(s))) ||
        (scope!==undefined&&!['24h','7d','30d','90d','all'].includes(String(scope)))) {
        res.status(400).json({error:'Invalid activity filters'});return;
      }
      if(agentId&&!this.agents.has(String(agentId))){res.status(404).json({error:'Unknown agent'});return;}
      try {
        if(!memorySnapshot||Date.now()>=memorySnapshotUntil){
          memorySnapshotUntil=Infinity;
          const snapshot=readMemoryActivity(this.agents as unknown as Map<string,MaintenanceReader>,this.agentsRoot(),(filename,agentId)=>this.dashboardReader.read('compaction',filename,{agentId})).then(data=>{if(memorySnapshot===snapshot)memorySnapshotUntil=Date.now()+5000;return data;},error=>{if(memorySnapshot===snapshot)memorySnapshot=undefined;throw error;});
          memorySnapshot=snapshot;
        }
        const data=await memorySnapshot;
        if(id){let run=data.runs.find(r=>r.id===id&&r.agent===agentId);if(!run){res.status(404).json({error:'Activity not found'});return;}
          const source=this.agents.get(String(agentId))?.getDashboardSource?.();
          if(run.kind==='session_compaction'&&source)run=await this.dashboardReader.read('compaction',source.filename,{agentId,runId:id});
          if(!run){res.status(404).json({error:'Activity not found'});return;}if(completedOnly==='true'&&run.kind==='session_compaction'){run={...run,items:(run.items??[]).filter((item:any)=>item.status==='completed'),itemCount:run.completedSessions};}
          res.json({run});return;}
        const timezone=this.gatewayConfig?.gateway?.timezone || 'UTC';
        const since=dashboardSince(scope,Date.now(),timezone);
        const runs=data.runs.filter(r=>(completedOnly!=='true'||r.kind!=='session_compaction'||r.completedSessions>0||(r.items??[]).some((i:any)=>i.status==='completed'))&&(!agentId||r.agent===agentId)&&(!kind||kind==='all'||r.kind===kind)&&(!status||status==='all'||String(status).split(',').includes(r.status))&&r.startedAt>=since);
        res.json({timezone,since,runs:runs.slice(page*25,page*25+25).map(activitySummary),total:runs.length,page,pageSize:25,
          agents:data.agents,schedules:data.schedules.filter(s=>!agentId||s.agent===agentId),unavailable:data.unavailable,
          counts:{compactedSessions:runs.reduce((n,r)=>n+(r.completedSessions??r.items?.filter((i:any)=>i.status==='completed').length??0),0),measuredReduction:runs.reduce((n,r)=>n+(activitySummary(r).measuredReduction??0),0),measuredSessions:runs.reduce((n,r)=>n+(activitySummary(r).measuredSessions??0),0),runs:runs.length,pendingProposals:runs.reduce((n,r)=>n+(r.pendingProposals??0),0),failed:runs.filter(r=>['failed','partial_failure','interrupted'].includes(r.status)).length},
          historyLimit:100});
      }catch{res.status(503).json({error:'Memory activity temporarily unavailable'});}
    });

    // Nightly dreaming report — parses every agent's `.dreaming/` audit trail
    // (DREAMS.md + promotions.jsonl) into newest-first runs for the dashboard's
    // "Nightly dreaming" tab. Auth: dashboard session cookie OR API key. Payload is
    // bounded (newest runs; proposal `content` truncated) to stay small.
    this.app.get('/knowledge/dreams', (req: Request, res: Response) => {
      if (!this.requireDashOrApiKey(req, res)) return;
      try {
        const MAX_RUNS = 200;
        const MAX_CONTENT = 2000;
        const root = this.agentsRoot();
        const runs: Array<Record<string, unknown>> = [];
        const agents: string[] = [];
        for (const id of this.agents.keys()) {
          const dir = path.join(this.agents.get(id)?.workspacePath ?? path.join(root,id,'workspace'), DREAMING_DIR);
          let dreams: string;
          try {
            dreams = fs.readFileSync(path.join(dir, 'DREAMS.md'), 'utf8');
          } catch {
            continue; // agent has never dreamed
          }
          let promos = '';
          try {
            promos = fs.readFileSync(path.join(dir, 'promotions.jsonl'), 'utf8');
          } catch {
            promos = '';
          }
          let accepted = '';
          try {
            accepted = fs.readFileSync(path.join(dir, 'accepted.jsonl'), 'utf8');
          } catch {
            accepted = '';
          }
          const parsed = parseDreamReport(dreams, promos, accepted);
          if (!parsed.length) continue;
          agents.push(id);
          for (const r of parsed) {
            runs.push({
              agent: id,
              ...r,
              proposals: r.proposals.map((p) => ({
                ...p,
                content: typeof p.content === 'string' && p.content.length > MAX_CONTENT ? p.content.slice(0, MAX_CONTENT) + '…' : p.content,
              })),
            });
          }
        }
        runs.sort((a, b) => (b.ts as number) - (a.ts as number));
        res.json({ runs: runs.slice(0, MAX_RUNS), agents: agents.sort() });
      } catch (err) {
        process.stderr.write(`[knowledge/dreams] ${(err as Error).message}\n`);
        res.status(500).json({ error: 'Failed to build dreaming report' });
      }
    });

    // Accept (apply) one or more dreaming proposals from a `propose`-mode run.
    // Applies the selected proposals to the agent's MEMORY.md/USER.md through the
    // SAME K4 safe applier the nightly auto mode uses (backup + bounded-loss +
    // net-negative + CAS + never-empty; memory-only ⇒ no session restart), records
    // them to `.dreaming/accepted.jsonl` for idempotency, and — when the shared KB
    // is `auto` — promotes each applied `add` to the shared vault.
    // Auth: dashboard session cookie OR API key (never public).
    // Body: { agentId: string, ts: number, indexes?: number[] } (omit indexes ⇒ whole run).
    this.app.post('/knowledge/dreams/apply', (req: Request, res: Response) => {
      if (!this.requireDashOrApiKey(req, res)) return;
      memorySnapshot=undefined;
      try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const agentId = typeof body.agentId === 'string' ? body.agentId : '';
        const ts = Number(body.ts);

        // agentId must be a known agent — this both authorizes the target and
        // guards the workspace path from traversal (id is never joined raw).
        if (!agentId || !this.agents.has(agentId)) {
          res.status(404).json({ error: 'Unknown agent' });
          return;
        }
        // Isolate mode (#601): the root MEMORY.md/USER.md are no longer composed, and a
        // promotion would copy what several conversations said into the shared KB.
        if (this.configs.get(agentId)?.isolateMemory) {
          res.status(409).json({ error: 'Dreaming proposals cannot be applied to an agent in isolated memory mode' });
          return;
        }
        if (!Number.isFinite(ts)) {
          res.status(400).json({ error: 'ts must be a finite number' });
          return;
        }
        let indexes: number[] | null = null;
        if (body.indexes !== undefined) {
          if (
            !Array.isArray(body.indexes) ||
            !body.indexes.every((n) => Number.isInteger(n) && (n as number) >= 0)
          ) {
            res.status(400).json({ error: 'indexes must be an array of non-negative integers' });
            return;
          }
          indexes = body.indexes as number[];
        }

        const workspaceDir = this.agents.get(agentId)?.workspacePath ?? path.join(this.agentsRoot(), agentId, 'workspace');
        const budget = resolveMemoryBudget({
          ...this.gatewayConfig?.gateway?.memory,
          ...this.configs.get(agentId)?.memory,
        });
        const sharedPromote = makeSharedPromoter(
          agentId,
          this.configs.get(agentId)?.knowledge?.shared,
          this.gatewayConfig?.gateway?.knowledge?.shared,
          createLogger(agentId, this.gatewayConfig?.gateway?.logDir ?? '/tmp'),
        );

        const result = acceptDreamProposals(workspaceDir, ts, indexes, {
          memoryBudgetChars: budget.memoryBudgetChars,
          userBudgetChars: budget.userBudgetChars,
          sharedPromote,
        });

        if (result.requested === 0) {
          res.status(404).json({ error: 'No matching proposals for that run' });
          return;
        }
        res.json({
          applied: result.applied,
          skipped: result.skipped,
          alreadyAccepted: result.alreadyAccepted,
          requested: result.requested,
          backups: result.backups,
        });
      } catch (err) {
        process.stderr.write(`[knowledge/dreams/apply] ${(err as Error).message}\n`);
        res.status(500).json({ error: 'Failed to apply dreaming proposals' });
      }
    });

    // PTY screen snapshot — plain text, ANSI stripped. For agents that need to
    // observe what is currently displayed in the PTY shell to detect hangs, menu
    // states, or unexpected output without parsing escape codes.
    // Auth: X-Api-Key / Bearer (programmatic) OR dashboard session cookie (browser).
    this.app.get('/api/v1/sessions/:sessionId/screen', (req: Request, res: Response) => {
      if (!this.requireDashOrApiKey(req, res)) return;

      const sessionId = req.params['sessionId'] ?? '';
      if (!sessionId) {
        res.status(400).json({ error: 'sessionId is required' });
        return;
      }

      if (!ptyStreamRegistry.hasSockets(sessionId)) {
        res.status(404).json({ error: 'Session not found or not running in PTY mode' });
        return;
      }

      ptyStreamRegistry.screenText(sessionId).then((snapshot) => {
        if (!snapshot) {
          res.status(404).json({ error: 'No screen data available for this session' });
          return;
        }
        res.json(snapshot);
      }).catch(() => {
        res.status(500).json({ error: 'Failed to read screen state' });
      });
    });

    const dashboardSnapshot = async (offset: number, scope: unknown = 'all') => {
      const uptimeMs = Date.now() - this.startedAt.getTime();
      const agentsStatus = await Promise.all([...this.agents.entries()].map(async ([id, runner]) => {
        const scheduler = this.schedulers.get(id);
        const history = scheduler?.getHistory();
        const agentConfig = this.configs.get(id);
        const taskDefs = (agentConfig?.heartbeat as unknown as undefined) ?? undefined;
        void taskDefs; // not used directly; task names come from history

        // Collect unique task names from history
        const allResults: HeartbeatResult[] = history ? history.getHistory(id) : [];
        const taskNames = [...new Set(allResults.map((r) => r.taskName))];

        // Get the most recent result for each known task
        const lastResults = taskNames.map((taskName) => {
          const last = history?.getLastResult(id, taskName);
          if (!last) return null;
          return {
            taskName: last.taskName,
            suppressed: last.suppressed,
            rateLimited: last.rateLimited,
            durationMs: last.durationMs,
            ts: last.ts,
          };
        }).filter(Boolean);

        const lastActivity = this.lastActivityAt.get(id);
        // PTY streams are keyed per session, so liveness is per session too.
        const source = runner.getDashboardSource?.();
        const legacySessions = runner.getSessionsSummary();
        const liveSessionIds = new Set(runner.liveSessionIds?.() ?? []);
        const orchestration = source ? (source.enabled ? await this.dashboardReader.read('summary',source.filename,{...source,timezone:this.gatewayConfig?.gateway?.timezone,offset,since:dashboardSince(scope,Date.now(),this.gatewayConfig?.gateway?.timezone),legacyIds:legacySessions.map(s=>s.sessionId)}) : undefined) : runner.getOrchestrationSummary?.();
        const managedSessions = (orchestration?.sessions ?? []).map((s: { sessionId: string }) => ({
          ...s,
          // Live liveness from the runner's in-memory map: the DB-derived status
          // reports 'idle' for both a kept-alive session and one already killed by
          // the idle cleaner; sessionAlive disambiguates them for the dashboard.
          sessionAlive: liveSessionIds.has(s.sessionId),
          ...(runner.isSessionCompacting?.(s.sessionId) ? {status:'compacting',isRunning:true} : {}),
        }));
        const managedIds = new Set([...managedSessions.map((s: {sessionId:string}) => s.sessionId),...(orchestration?.managedLegacyIds??[])]);
        const sessions = [...legacySessions.filter(s => !managedIds.has(s.sessionId) && (!dashboardSince(scope,Date.now(),this.gatewayConfig?.gateway?.timezone) || Number((s as any).updatedAt || s.spawnedAt || 0) >= dashboardSince(scope,Date.now(),this.gatewayConfig?.gateway?.timezone))), ...managedSessions].map((s) => ({
          ...s,
          hasPtyStream: ptyStreamRegistry.hasSockets(s.sessionId),
        }));
        const hasPtyStream = sessions.some((s) => s.hasPtyStream);

        // An agent with a channel receiver configured (telegram/discord) has a
        // meaningful running/stopped state. API-only agents have no receiver — they
        // are always available as long as the gateway has them loaded.
        const hasChannel = !!(agentConfig?.telegram?.botToken || agentConfig?.discord?.botToken);

        return {
          id,
          isRunning: runner.isRunning(),
          hasChannel,
          orchestration,
          agentType: agentConfig?.type ?? 'host-agent',
          container: agentConfig?.container,
          messagesReceived: this.messagesReceived.get(id) ?? 0,
          messagesSent: this.messagesSent.get(id) ?? 0,
          lastActivityAt: lastActivity ? lastActivity.toISOString() : null,
          hasPtyStream,
          heartbeat: {
            tasks: taskNames,
            lastResults,
          },
          sessions,
        };
      }));

      return {
        agents: agentsStatus,
        uptime: Math.floor(uptimeMs / 1000),
        startedAt: this.startedAt.toISOString(),
        version: GATEWAY_VERSION,
        // Degraded file watchers (e.g. inotify ENOSPC). Empty array when healthy.
        watchers: getWatcherHealth(),
      };
    };
    this.app.get('/dashboard/jev', (req: Request,res: Response) => {
      if(!this.requireDashOrApiKey(req,res))return;
      res.setHeader('Cache-Control','no-store');
      const scope=req.query.scope??'24h',agentId=req.query.agentId,offset=req.query.offset===undefined?0:Number(req.query.offset);
      if(typeof scope!=='string'||!['24h','7d','30d','90d','all'].includes(scope)||(agentId!==undefined&&typeof agentId!=='string')||!Number.isSafeInteger(offset)||offset<0||offset>10000){res.status(400).json({error:'Invalid query'});return;}
      if(!this.gatewayConfig){res.json({records:[],total:0});return;}
      const ids=agentId?[agentId as string].filter(id=>this.configs.has(id)):[...this.configs.keys()];
      try {res.json(gatewayJev(this.gatewayConfig).dashboardHistory(ids,dashboardSince(scope,Date.now(),this.gatewayConfig.gateway.timezone),25,offset));}
      catch {res.status(503).json({error:'Jev history unavailable'});}
    });
    this.app.get('/dashboard/charts', async (req: Request, res: Response) => {
      if (!this.requireDashOrApiKey(req, res)) return;
      res.setHeader('Cache-Control', 'no-store');
      const scope = req.query.scope ?? '24h';
      if (typeof scope !== 'string' || !['24h','7d','30d','90d'].includes(scope)) {
        res.status(400).json({error:'Invalid chart range'}); return;
      }
      const timezone = this.gatewayConfig?.gateway?.timezone || 'UTC';
      // Stable snapshot timestamp coalesces all four cards and concurrent browsers.
      const now = Math.floor(Date.now()/10000)*10000;
      try {
        const agents = [];
        for (const [id, runner] of this.agents) {
          const source = runner.getDashboardSource?.();
          if (!source?.enabled) continue;
          const usage = await this.dashboardReader.read('charts', source.filename, {scope,timezone,now});
          if (usage) agents.push({id,...usage});
        }
        res.json({scope,timezone,asOf:now,since:dashboardSince(scope,now,timezone),agents});
      } catch { res.status(503).json({error:'Chart data temporarily unavailable'}); }
    });
    this.app.get('/status', async (req: Request,res: Response) => {
      if(!this.requireDashOrApiKey(req,res))return;
      res.setHeader('Cache-Control','no-store');
      const offset=Number(req.query.offset??0);
      if(!Number.isSafeInteger(offset)||offset<0||offset>1000000){res.status(400).json({error:'Invalid offset'});return;}
      try {res.json(await dashboardSnapshot(offset,req.query.scope ?? 'all'));}
      catch {res.status(503).json({error:'Dashboard data temporarily unavailable'});}
    });
    this.app.get('/dashboard/events', async (req: Request,res: Response) => {
      if(!this.requireDashOrApiKey(req,res))return;
      const offset=Number(req.query.offset??0);
      if(!Number.isSafeInteger(offset)||offset<0||offset>1000000){res.status(400).json({error:'Invalid offset'});return;}
      if(this.dashboardStreams.size>=32){res.status(503).json({error:'Too many dashboard streams'});return;}
      res.setHeader('Content-Type','text/event-stream');res.setHeader('Cache-Control','no-store');res.setHeader('X-Accel-Buffering','no');res.flushHeaders();
      this.dashboardStreams.add(res);
      let closed=false,busy=false,last=String(req.headers['last-event-id']??'');
      const stop=()=>{closed=true;clearInterval(timer);this.dashboardStreams.delete(res);res.end();};
      const tick=async()=>{
        if(closed||busy)return;
        // Recheck cookie expiration/revocation without writing HTTP errors into SSE.
        if(this.apiKeys.length && !this.hasValidDashSession(req) && !timingSafeAdminKeyMatch(this.apiKeys,this.extractApiToken(req))){res.write('event: unauthorized\ndata: {}\n\n');stop();return;}
        // Never queue snapshots behind a slow browser.
        if(res.writableLength>256*1024){stop();return;}
        busy=true;
        try {
          const data=await dashboardSnapshot(offset,req.query.scope ?? 'all');
          if(closed)return;
          const payload=JSON.stringify(data),id=crypto.createHash('sha256').update(JSON.stringify({agents:data.agents,watchers:data.watchers,version:data.version})).digest('hex').slice(0,24);
          if(id!==last){res.write('id: '+id+'\nevent: snapshot\ndata: '+payload+'\n\n');last=id;}
          else res.write(': heartbeat\n\n');
        }catch{if(!closed)res.write('event: unavailable\ndata: {}\n\n');}
        finally{busy=false;}
      };
      const timer=setInterval(()=>void tick(),5000);timer.unref();req.on('close',stop);void tick();
    });
  }

  /** The port the HTTP server is actually listening on, or null when it is not
   *  listening. Differs from the requested port when 0 was passed (the OS picks
   *  a free one), which is what the pidfile must record. */
  listeningPort(): number | null {
    const addr = this.server?.address();
    return addr && typeof addr === 'object' ? addr.port : null;
  }

  async start(port: number): Promise<void> {
    // Bind resolution precedence: GATEWAY_BIND env → gateway.bind config →
    // localhost-only default. The default is "127.0.0.1" so the dashboard/API
    // are not exposed to the local network out of the box; operators opt into
    // wider exposure via config or the env var (e.g. "0.0.0.0" behind a proxy).
    const host = resolveBindHost(process.env.GATEWAY_BIND, this.gatewayConfig?.gateway?.bind);
    // Fail-closed heads-up: a non-loopback bind with no API keys means the
    // dashboard/monitoring endpoints refuse access (503) until keys are set.
    if (this.isNonLoopbackBind() && this.apiKeys.length === 0) {
      process.stderr.write(
        `[gateway] WARNING: bound to ${host} with no gateway.api.keys — dashboard/status/processes are DISABLED (503) until you configure API keys. Set gateway.api.keys to enable access.\n`,
      );
    } else if (this.isNonLoopbackBind() && !this.apiKeys.some((k) => k.admin === true)) {
      // Keys exist but none is admin: the dashboard requires an admin key, so
      // login/status/processes will reject every configured key (401). Warn so
      // the operator knows why access is refused and marks a key `admin: true`.
      process.stderr.write(
        `[gateway] WARNING: bound to ${host} with API keys but none is admin — dashboard/status/processes require an admin key, so login will be refused (401). Mark a key "admin": true in gateway.api.keys to enable dashboard access.\n`,
      );
    }
    return new Promise((resolve, reject) => {
      this.server = this.app.listen(port, host, () => {
        setConnectorProxyOrigin(this.server?.address());
        resolve();
      });
      this.server.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') {
          reject(new Error(`Port ${port} is already in use. Stop the existing process or set a different PORT env var.`));
        } else {
          reject(err);
        }
      });

      // Cap inbound frame size at the WS layer so oversized frames are rejected
      // before we ever allocate a string from them (Issue #201). The only inbound
      // frames on this socket are interactive keystrokes, already bounded to
      // MAX_PTY_INPUT_BYTES; the headroom (8×) tolerates paste bursts while still
      // refusing abusive payloads. maxPayload only limits frames the server
      // *receives* — server → client PTY output is unaffected.
      this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PTY_INPUT_BYTES * 8 });
      const apiKeys = this.gatewayConfig?.gateway?.api?.keys ?? [];

      // Prune expired tickets, dashboard tokens, and login-throttle windows every 60s.
      this.ticketPruner = setInterval(() => {
        const now = Date.now();
        for (const [k, v] of this.ptyStreamTickets) {
          if (v.expiresAt < now) this.ptyStreamTickets.delete(k);
        }
        try { this.dashboardSessions.prune(); } catch { /* Login reports unavailable storage; auth fails closed. */ }
        for (const [ip, rec] of this.loginAttempts) {
          if (rec.resetAt < now) this.loginAttempts.delete(ip);
        }
        cliPairingStore.prune();
        const liveVoice = this.voiceApi?.liveSessionIds() ?? new Set<string>();
        voiceCallPairings.prune(id => liveVoice.has(id));
        pendingOAuthStore.prune();
        refreshExpiringOAuthConnectors(this.customConnectorsStore, this.agents).catch((err) => {
          console.error(`oauth-refresh-sweep: ${(err as Error).message}`);
        });
      }, 60_000);
      this.ticketPruner.unref();

      this.server.on('upgrade', (req: http.IncomingMessage, socket, head) => {
        if (this.voiceApi?.upgrade(req, socket, head)) return;
        if (handleConnectorUpgrade(req, socket, head)) return;
        const url = req.url ?? '';
        const match = url.match(/\/api\/v1\/agents\/([^/?]+)\/pty-stream(?:\?.*)?$/);
        if (!match) {
          socket.destroy();
          return;
        }

        const params = new URL(url, 'http://localhost').searchParams;

        // Auth path 1: ephemeral ticket (?ticket=<hex>) — one-time-use, 30s TTL.
        // The dashboard obtains a ticket via POST /api/v1/pty-stream-ticket before
        // opening the WebSocket so the API key never appears in the WS URL.
        const ticketParam = params.get('ticket') ?? '';
        if (ticketParam) {
          const entry = this.ptyStreamTickets.get(ticketParam);
          if (!entry || entry.expiresAt < Date.now()) {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
          }
          this.ptyStreamTickets.delete(ticketParam); // one-time use
          const agentId = entry.agentId;
          const sessionId = entry.sessionId;
          if (!this.agents.has(agentId)) {
            socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
            socket.destroy();
            return;
          }
          this.wss!.handleUpgrade(req, socket, head, (ws: WebSocket) => {
            this.attachPtyStreamSocket(ws, agentId, sessionId);
          });
          return;
        }

        // Auth path 2: Bearer token or X-Api-Key header (for non-browser clients).
        // Admin only — this path grants direct PTY keystroke injection into the
        // agent's session, so a non-admin key must not pass.
        const authHeader = (req.headers['authorization'] as string | undefined) ?? '';
        const xApiKey = (req.headers['x-api-key'] as string | undefined) ?? '';
        const token = authHeader.startsWith('Bearer ')
          ? authHeader.slice(7).trim()
          : xApiKey.trim();
        if (!timingSafeAdminKeyMatch(apiKeys, token)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }

        const agentId = decodeURIComponent(match[1]!);
        if (!this.agents.has(agentId)) {
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
          socket.destroy();
          return;
        }
        // Streams are per-session; programmatic clients pass ?session=<sessionId>.
        const sessionId = params.get('session') ?? '';
        if (!sessionId) {
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }

        this.wss!.handleUpgrade(req, socket, head, (ws: WebSocket) => {
          this.attachPtyStreamSocket(ws, agentId, sessionId);
        });
      });
    });
  }

  /**
   * Subscribe an authenticated WebSocket to a session's PTY output stream and
   * route inbound frames back into the live PTY (Issue #201). Output is one-way
   * (server → browser); inbound keystrokes are opt-in per browser via the Shell
   * Process Viewer's mode toggle (client-side UX), so a viewer only sends bytes
   * while in input mode. Access to this socket is protected upstream: the caller
   * has already authenticated (one-time ticket or API key), and the ticket itself
   * is only mintable with an API key or a valid dashboard session — so on a
   * non-loopback `gateway.bind` an unauthenticated caller cannot reach this stream
   * (provided `gateway.api.keys` is configured). Bytes are bounded (text-only,
   * size-capped) and routed to the owning session; a headless session (no PTY)
   * silently drops them (sendInputToSession → false).
   */
  private attachPtyStreamSocket(ws: WebSocket, agentId: string, sessionId: string): void {
    if (!ptyStreamRegistry.hasSockets(sessionId)) {
      ws.close(4404, 'session not running in PTY mode');
      return;
    }
    ptyStreamRegistry.subscribe(sessionId, ws);
    ws.on('close', () => ptyStreamRegistry.unsubscribe(sessionId, ws));
    ws.on('error', () => ptyStreamRegistry.unsubscribe(sessionId, ws));

    ws.on('message', (data: RawData, isBinary: boolean) => {
      // Text frames carry raw keystroke bytes from xterm's onData; binary frames
      // and oversized/empty payloads are dropped rather than routed into the PTY
      // (shared gate with the wrapper).
      const text = isBinary ? '' : data.toString('utf8');
      if (!shouldRoutePtyInput(isBinary, text)) return;
      this.agents.get(agentId)?.sendInputToSession(sessionId, text);
    });
  }

  // ─── Proxy route management ──────────────────────────────────────────────

  /** Register a proxy route for an installed app port. Hot-takes effect immediately. */
  registerProxyRoute(
    appName: string,
    portName: string,
    port: number,
    type: 'api' | 'web',
    rateLimit: number,
  ): void {
    this.routeMap.set(`${appName}:${portName}`, { port, type, rateLimit });
  }

  /** Remove all proxy routes for an app (called on uninstall). */
  deregisterProxyRoutes(appName: string): void {
    // Snapshot keys first — mutating a Map while iterating its live iterator is unsafe
    const toDelete = [...this.routeMap.keys()].filter((k) => k.startsWith(`${appName}:`));
    for (const key of toDelete) {
      this.routeMap.delete(key);
      this.rateLimiter.delete(key);
    }
  }

  /** Re-register proxy routes from apps.json on gateway startup (crash-safe). */
  async loadProxyRoutes(registry: AppsRegistry): Promise<void> {
    const apps = await registry.list();
    for (const app of apps) {
      if (app.status !== 'running') continue;
      for (const port of app.ports) {
        this.registerProxyRoute(app.name, port.name, port.hostPort, port.type, port.rateLimit);
      }
    }
  }

  async stop(): Promise<void> {
    for(const response of this.dashboardStreams)response.end();
    this.dashboardStreams.clear();
    await this.dashboardReader.close();
    await this.voiceApi?.close();
    if (this.ticketPruner) clearInterval(this.ticketPruner);
    this.dashboardSessions.close();
    // Terminate live WebSocket clients first. The dashboard PTY viewer holds these
    // open indefinitely; without an explicit terminate, server.close() below would
    // wait forever for them to drain (the "Ctrl+C twice" hang).
    if (this.wss) {
      for (const client of this.wss.clients) {
        client.terminate();
      }
      this.wss.close();
    }
    return new Promise((resolve, reject) => {
      if (!this.server) {
        resolve();
        return;
      }
      // Force-close idle and active keep-alive HTTP connections. The dashboard's
      // 3s/6s polling keeps connections alive, so server.close() — which only stops
      // accepting new connections and waits for existing ones — would otherwise hang.
      // closeAllConnections() is available on Node 18.2+.
      this.server.closeAllConnections?.();
      this.server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  getApp(): express.Application {
    return this.app;
  }

  // ─── Lookup / stats API ─────────────────────────────────────────────────

  /**
   * Find agent config by bot token.
   */
  getAgentByToken(token: string): AgentConfig | undefined {
    for (const [, config] of this.configs) {
      if (config.telegram?.botToken === token) {
        return config;
      }
    }
    return undefined;
  }

  /**
   * List all agent configs.
   */
  listAgents(): AgentConfig[] {
    return [...this.configs.values()];
  }

  /**
   * Hot-reload API keys by mutating the existing array in-place.
   * The auth middleware captures apiKeys by reference, so mutations
   * are picked up automatically without remounting the router.
   */
  updateApiKeys(newKeys: ApiKey[]): void {
    if (!this.gatewayConfig?.gateway?.api?.keys) return;
    const keys = this.gatewayConfig.gateway.api.keys;
    const next=structuredClone(newKeys);
    if(JSON.stringify(keys)===JSON.stringify(next))return;
    keys.splice(0, keys.length, ...next);
    this.ptyStreamTickets.clear();
    for(const client of this.wss?.clients ?? [])client.close(1008,'Authorization changed');
    this.voiceApi?.invalidateAuthorization();
  }

  /**
   * Return per-agent stats.
   */
  getAgentStats(): AgentStats[] {
    const stats: AgentStats[] = [];
    for (const [id, runner] of this.agents) {
      const lastActivity = this.lastActivityAt.get(id);
      stats.push({
        id,
        isRunning: runner.isRunning(),
        messagesReceived: this.messagesReceived.get(id) ?? 0,
        messagesSent: this.messagesSent.get(id) ?? 0,
        lastActivityAt: lastActivity ? lastActivity.toISOString() : null,
      });
    }
    return stats;
  }

}
