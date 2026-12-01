/**
 * Signal wiring for the gateway's graceful shutdown.
 *
 * Extracted from index.ts so the two properties that actually matter can be
 * tested without booting a gateway:
 *
 *   1. Which signals run `shutdown()` at all. SIGHUP was missing, and Node's
 *      default disposition for it is to terminate the process WITHOUT running
 *      any handler — so a closed tmux pane, `tmux kill-session`, or a dropped
 *      SSH connection killed the gateway while every spawned receiver child was
 *      reparented to init and kept running. See issue #405.
 *
 *   2. That a second signal joins the in-flight shutdown instead of racing it.
 *      Previously the guard returned `undefined` immediately, so the second
 *      handler's `.then(() => process.exit(0))` fired at once and terminated the
 *      process partway through the first shutdown — the exact outcome the
 *      graceful path exists to avoid.
 */

import { SESSION_STOP_GRACE_MS, STOP_GRACE_MS } from './utils/stop-child';

/**
 * Every signal that means "wind down cleanly".
 *
 * SIGHUP belongs here for the same reason it does in
 * `src/shell/claude-pty-shell.ts:407` (issue #371): it is the ordinary way a
 * hand-run process is stopped, and its default action skips handlers entirely.
 */
export const SHUTDOWN_SIGNALS: readonly NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];

/**
 * sysexits.h `EX_TEMPFAIL` — "temporary failure, user is invited to retry".
 * Used by callers that trigger their own shutdown (see `requestExitCode`) but
 * need `Restart=on-failure` systemd units to treat the exit as failure-worth-
 * restarting, rather than the default clean-shutdown code 0. See issue #450:
 * an API-triggered update SIGTERMs the gateway itself expecting the
 * supervisor to bring it back, but `on-failure` only restarts on a non-zero
 * exit or a signal kill, not on a graceful `exit(0)`.
 */
export const EX_TEMPFAIL = 75;

let pendingExitCode = 0;

/**
 * Overrides the exit code the *next* signal-driven shutdown uses, then resets
 * to 0 (the default clean-exit code) once consumed — so a caller that
 * triggers its own shutdown (e.g. the package updater sending itself
 * SIGTERM) can request `on-failure` supervisors restart it, without pinning
 * every future shutdown to the same code.
 */
export function requestExitCode(code: number): void {
  pendingExitCode = code;
}

/** Default shutdown deadline: below systemd's 90 s `TimeoutStopSec`, above the 5 s receiver grace. */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 60_000;
/**
 * Floor for a configured deadline: room for every child to reach its own
 * SIGKILL escalation before the deadline force-kills it. A session CLI is
 * SIGKILLed SESSION_STOP_GRACE_MS after its SIGTERM, which runner.stop() only
 * sends after orchestration and the callback server close; a receiver
 * detached by a hot reload needs STOP_GRACE_MS. 20 s with today's values.
 */
export const MIN_SHUTDOWN_TIMEOUT_MS = SESSION_STOP_GRACE_MS + 2 * STOP_GRACE_MS;
/** Largest delay `setTimeout` honours; anything above it fires after ~1 ms. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/**
 * Parse `GATEWAY_SHUTDOWN_TIMEOUT_MS`. Must never yield a delay that fires
 * early: `Number('')` is 0 and an over-max delay overflows to ~1 ms, either of
 * which would kill every graceful shutdown. Anything that is not a plain
 * integer >= MIN_SHUTDOWN_TIMEOUT_MS falls back to the default; huge values are
 * clamped. `warn` hears about every value that is not used as written.
 */
export function resolveShutdownTimeoutMs(raw: string | undefined, warn?: (message: string) => void): number {
  if (raw === undefined) return DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const value = raw.trim();
  const ms = /^\d+$/.test(value) ? Number(value) : NaN;
  const resolved = !(ms >= MIN_SHUTDOWN_TIMEOUT_MS) ? DEFAULT_SHUTDOWN_TIMEOUT_MS : Math.min(ms, MAX_TIMER_DELAY_MS);
  if (resolved !== ms) {
    warn?.(
      `[gateway] GATEWAY_SHUTDOWN_TIMEOUT_MS=${JSON.stringify(raw)} is not an integer ` +
        `>= ${MIN_SHUTDOWN_TIMEOUT_MS} ms (or exceeds the timer maximum); using ${resolved} ms.`,
    );
  }
  return resolved;
}

/**
 * Runs named shutdown steps and remembers which are still pending, so a
 * deadline can name the step that hung (issue #700). `run` never rejects — it
 * logs the step's outcome — so one failing step cannot skip the ones after it
 * and turn into an exit that orphans receiver children.
 */
export function createShutdownSteps(log: Pick<Console, 'log' | 'error'> = console) {
  // Value: optional probe for where inside the step it is stuck.
  const pending = new Map<string, (() => string | null) | undefined>();
  return {
    async run(label: string, step: () => unknown, phase?: () => string | null): Promise<void> {
      pending.set(label, phase);
      const startedAt = Date.now();
      try {
        await step();
        log.log(`[gateway] Shutdown step done: ${label} (${Date.now() - startedAt}ms)`);
      } catch (err) {
        log.error(`[gateway] Shutdown step failed: ${label} (${Date.now() - startedAt}ms)`, err);
      } finally {
        pending.delete(label);
      }
    },
    /** Labels of unsettled steps, each with its current phase when known. */
    pending(): string[] {
      return [...pending].map(([label, phase]) => {
        const at = phase?.();
        return at ? `${label} (at ${at})` : label;
      });
    },
  };
}

export interface ShutdownSignalOptions {
  /** The teardown itself. Invoked at most once, no matter how many signals arrive. */
  run: (signal: string) => Promise<void>;
  /** Called synchronously when the first shutdown begins (before `run`). */
  onBegin?: (signal: string) => void;
  /** Overridable for tests. Defaults to terminating the process. */
  exit?: (code: number) => void;
  /** Reports a teardown that threw. Defaults to stderr. */
  onError?: (err: unknown) => void;
  /** Overridable for tests. Defaults to the real `process`. */
  target?: { on(event: string, listener: () => void): unknown };
  /**
   * Deadline for `run`. If it has not settled by then the process exits anyway
   * (the requested code, else 1) so a supervisor can restart it. Without this a
   * single never-settling teardown step kept the gateway alive but deaf
   * forever — `Restart=always` only fires on exit (issue #700).
   */
  timeoutMs?: number;
  /**
   * Called synchronously when the deadline fires, just before exiting. Must
   * kill whatever children are alive *now* (not a snapshot) so none outlive
   * the forced exit.
   */
  onTimeout?: () => void;
}

/**
 * Register a handler for every shutdown signal and return the deduplicated
 * shutdown function, so callers (e.g. the crash handlers) can trigger the same
 * single teardown.
 */
export function registerShutdownSignals(
  opts: ShutdownSignalOptions,
): (signal: string) => Promise<void> {
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const onError =
    opts.onError ?? ((err: unknown) => console.error('[gateway] Shutdown failed:', err));
  const target = opts.target ?? process;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;

  let inFlight: Promise<void> | null = null;
  // Captured once, by whichever signal actually starts the teardown — not
  // re-read when it resolves. A second signal that merely joins an
  // already-in-flight shutdown (e.g. an operator's own `kill <pid>` landing
  // while an update-triggered self-restart is still draining connections)
  // must not let an unrelated `requestExitCode()` call made in that window
  // change the exit code of a shutdown it didn't start.
  let exitCode = 0;
  // Once the deadline has exited the process, a teardown that settles late
  // must not call exit() a second time with a different code.
  let forcedExit = false;

  const shutdown = (signal: string): Promise<void> => {
    if (inFlight) return inFlight;
    exitCode = pendingExitCode;
    pendingExitCode = 0;
    opts.onBegin?.(signal);
    const deadline = setTimeout(() => {
      forcedExit = true;
      try {
        opts.onTimeout?.();
      } catch (err) {
        onError(err);
      }
      exit(exitCode !== 0 ? exitCode : 1);
    }, timeoutMs);
    // Deliberately not unref'd: a teardown stuck on a promise with no live
    // handle would otherwise let Node exit 0 on its own, skipping onTimeout and
    // dropping a requested exit code. A clean teardown clears it in finally.
    inFlight = opts.run(signal).finally(() => clearTimeout(deadline));
    return inFlight;
  };

  for (const signal of SHUTDOWN_SIGNALS) {
    target.on(signal, () => {
      // A teardown that throws must still terminate the process. Previously the
      // rejection skipped `.then(exit)` entirely and the gateway hung on the
      // signal — holding its port and its children — which is a worse outcome
      // than an unclean exit. Exit non-zero so the failure stays visible.
      void shutdown(signal).then(
        () => {
          if (!forcedExit) exit(exitCode);
        },
        (err) => {
          onError(err);
          if (!forcedExit) exit(1);
        },
      );
    });
  }

  return shutdown;
}
