import { EventEmitter } from 'events';
import {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  EX_TEMPFAIL,
  MIN_SHUTDOWN_TIMEOUT_MS,
  createShutdownSteps,
  SHUTDOWN_SIGNALS,
  registerShutdownSignals,
  requestExitCode,
  resolveShutdownTimeoutMs,
} from '../../src/shutdown-signals';
import { SESSION_STOP_GRACE_MS, STOP_GRACE_MS } from '../../src/utils/stop-child';

describe('shutdown signal wiring (issue #405)', () => {
  // ── U-SD-405a: the defect itself ───────────────────────────────────────────
  it('U-SD-405a: SIGHUP runs the same graceful shutdown as SIGTERM', async () => {
    const target = new EventEmitter();
    const signalled: string[] = [];

    registerShutdownSignals({
      run: async (signal) => { signalled.push(signal); },
      exit: () => {},
      target,
    });

    target.emit('SIGHUP');
    await new Promise((r) => setImmediate(r));

    expect(signalled).toEqual(['SIGHUP']);
  });

  it('U-SD-405b: every shutdown signal is wired, and SIGHUP is one of them', () => {
    const target = new EventEmitter();
    registerShutdownSignals({ run: async () => {}, exit: () => {}, target });

    expect([...SHUTDOWN_SIGNALS]).toEqual(expect.arrayContaining(['SIGTERM', 'SIGINT', 'SIGHUP']));
    for (const signal of SHUTDOWN_SIGNALS) {
      expect(target.listenerCount(signal)).toBe(1);
    }
  });

  // ── U-SD-405c: a second signal must not exit mid-teardown ──────────────────
  it('U-SD-405c: a signal during an in-flight shutdown joins it instead of exiting early', async () => {
    const target = new EventEmitter();
    let releaseShutdown!: () => void;
    const teardownDone = new Promise<void>((resolve) => { releaseShutdown = resolve; });

    const runs: string[] = [];
    const exits: number[] = [];

    registerShutdownSignals({
      run: async (signal) => { runs.push(signal); await teardownDone; },
      exit: (code) => exits.push(code),
      target,
    });

    target.emit('SIGTERM');
    await new Promise((r) => setImmediate(r));
    // Teardown is deliberately still running here.
    expect(runs).toEqual(['SIGTERM']);
    expect(exits).toEqual([]);

    // The hangup arrives mid-shutdown. It must NOT start a second teardown, and
    // must NOT reach exit() while the first is still unfinished.
    target.emit('SIGHUP');
    await new Promise((r) => setImmediate(r));
    expect(runs).toEqual(['SIGTERM']);
    expect(exits).toEqual([]);

    releaseShutdown();
    await new Promise((r) => setImmediate(r));

    // Both handlers exit only now, and only one teardown ever ran.
    expect(runs).toEqual(['SIGTERM']);
    expect(exits).toEqual([0, 0]);
  });

  it('U-SD-405d: onBegin fires once, for the first signal only', async () => {
    const target = new EventEmitter();
    const began: string[] = [];

    registerShutdownSignals({
      run: async () => {},
      onBegin: (signal) => began.push(signal),
      exit: () => {},
      target,
    });

    target.emit('SIGHUP');
    target.emit('SIGTERM');
    await new Promise((r) => setImmediate(r));

    expect(began).toEqual(['SIGHUP']);
  });

  it('U-SD-405e: the returned shutdown shares the in-flight run with the handlers', async () => {
    const target = new EventEmitter();
    let runs = 0;

    const shutdown = registerShutdownSignals({
      run: async () => { runs++; },
      exit: () => {},
      target,
    });

    // The crash handlers call this directly; it must not duplicate a
    // signal-initiated teardown.
    target.emit('SIGTERM');
    await shutdown('uncaughtException');
    await new Promise((r) => setImmediate(r));

    expect(runs).toBe(1);
  });

  // ── U-SD-405f: a failed teardown must not hang the gateway ─────────────────
  it('U-SD-405f: exits non-zero when shutdown throws instead of hanging on the signal', async () => {
    const target = new EventEmitter();
    const exits: number[] = [];
    const errors: unknown[] = [];

    registerShutdownSignals({
      run: async () => { throw new Error('router.stop() blew up'); },
      exit: (code) => exits.push(code),
      onError: (err) => errors.push(err),
      target,
    });

    target.emit('SIGHUP');
    await new Promise((r) => setImmediate(r));

    // A rejection used to skip .then(exit) entirely, leaving the process alive
    // and still holding its port and its children.
    expect(exits).toEqual([1]);
    expect((errors[0] as Error).message).toBe('router.stop() blew up');
  });
});

describe('requestExitCode (issue #450)', () => {
  it('overrides the exit code for the very next signal-driven shutdown', async () => {
    const target = new EventEmitter();
    const exits: number[] = [];

    registerShutdownSignals({ run: async () => {}, exit: (code) => exits.push(code), target });

    requestExitCode(EX_TEMPFAIL);
    target.emit('SIGTERM');
    await new Promise((r) => setImmediate(r));

    expect(exits).toEqual([EX_TEMPFAIL]);
  });

  it('defaults to exit 0 when nothing requested a code', async () => {
    const target = new EventEmitter();
    const exits: number[] = [];

    registerShutdownSignals({ run: async () => {}, exit: (code) => exits.push(code), target });

    target.emit('SIGTERM');
    await new Promise((r) => setImmediate(r));

    expect(exits).toEqual([0]);
  });

  it('is consumed once — a requested code does not leak into a later shutdown', async () => {
    const targetA = new EventEmitter();
    const exitsA: number[] = [];
    requestExitCode(EX_TEMPFAIL);
    registerShutdownSignals({ run: async () => {}, exit: (code) => exitsA.push(code), target: targetA });
    targetA.emit('SIGTERM');
    await new Promise((r) => setImmediate(r));
    expect(exitsA).toEqual([EX_TEMPFAIL]);

    const targetB = new EventEmitter();
    const exitsB: number[] = [];
    registerShutdownSignals({ run: async () => {}, exit: (code) => exitsB.push(code), target: targetB });
    targetB.emit('SIGTERM');
    await new Promise((r) => setImmediate(r));
    expect(exitsB).toEqual([0]);
  });

  it('a shutdown that throws still exits 1, ignoring any requested code', async () => {
    const target = new EventEmitter();
    const exits: number[] = [];
    requestExitCode(EX_TEMPFAIL);

    registerShutdownSignals({
      run: async () => { throw new Error('boom'); },
      exit: (code) => exits.push(code),
      onError: () => {},
      target,
    });

    target.emit('SIGTERM');
    await new Promise((r) => setImmediate(r));

    expect(exits).toEqual([1]);
  });

  // A second, unrelated `requestExitCode()` call landing *after* a teardown
  // has already started (but before it resolves) must not change that
  // teardown's exit code — e.g. an operator's own `kill <pid>` starts the
  // shutdown with nothing pending, and the update endpoint's timer (racing
  // to self-restart) calls `requestExitCode(EX_TEMPFAIL)` while it's still
  // draining. The operator's deliberate stop must still exit 0, not inherit
  // a code requested for a shutdown it didn't start.
  it('a requestExitCode() call made after a shutdown has already started does not affect it', async () => {
    const target = new EventEmitter();
    const exits: number[] = [];
    let releaseShutdown!: () => void;
    const teardownDone = new Promise<void>((resolve) => { releaseShutdown = resolve; });

    registerShutdownSignals({
      run: async () => { await teardownDone; },
      exit: (code) => exits.push(code),
      target,
    });

    // Nothing pending yet — this teardown starts wanting exit 0.
    target.emit('SIGTERM');
    await new Promise((r) => setImmediate(r));
    expect(exits).toEqual([]);

    // A later, unrelated request while the teardown above is still running.
    requestExitCode(EX_TEMPFAIL);

    releaseShutdown();
    await new Promise((r) => setImmediate(r));

    // The already-started teardown must exit with the code it began with (0),
    // not the EX_TEMPFAIL requested after it was already under way.
    expect(exits).toEqual([0]);
  });
});

// ── issue #700: a teardown that never settles must still exit ───────────────
describe('shutdown deadline (issue #700)', () => {
  beforeEach(() => {
    // requestExitCode() is module state; an earlier test may leave one pending.
    requestExitCode(0);
    jest.useFakeTimers();
  });
  afterEach(() => jest.useRealTimers());

  const never = () => new Promise<void>(() => {});

  it('T1: a hung teardown exits 1 once the deadline passes', async () => {
    const target = new EventEmitter();
    const exits: number[] = [];
    registerShutdownSignals({ run: never, exit: (c) => exits.push(c), target, timeoutMs: 5_000 });

    target.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(4_999);
    expect(exits).toEqual([]);
    await jest.advanceTimersByTimeAsync(1);
    expect(exits).toEqual([1]);
  });

  it('T1: a hung updater-triggered teardown keeps the requested exit code', async () => {
    const target = new EventEmitter();
    const exits: number[] = [];
    requestExitCode(EX_TEMPFAIL);
    registerShutdownSignals({ run: never, exit: (c) => exits.push(c), target, timeoutMs: 5_000 });

    target.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(5_000);
    expect(exits).toEqual([EX_TEMPFAIL]);
  });

  it('T1: the default deadline applies when no timeoutMs is passed', async () => {
    const target = new EventEmitter();
    const exits: number[] = [];
    registerShutdownSignals({ run: never, exit: (c) => exits.push(c), target });

    target.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(DEFAULT_SHUTDOWN_TIMEOUT_MS);
    expect(exits).toEqual([1]);
  });

  it('T2: a clean teardown exits once and the cleared deadline never fires', async () => {
    const target = new EventEmitter();
    const exits: number[] = [];
    const timedOut = jest.fn();
    registerShutdownSignals({
      run: async () => {},
      exit: (c) => exits.push(c),
      target,
      timeoutMs: 5_000,
      onTimeout: timedOut,
    });

    target.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(0);
    expect(exits).toEqual([0]);
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(exits).toEqual([0]);
    expect(timedOut).not.toHaveBeenCalled();
  });

  it('T4: onTimeout (straggler kill) runs before exit', async () => {
    const target = new EventEmitter();
    const order: string[] = [];
    registerShutdownSignals({
      run: never,
      exit: () => order.push('exit'),
      onTimeout: () => order.push('kill-stragglers'),
      target,
      timeoutMs: 5_000,
    });

    target.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(5_000);
    expect(order).toEqual(['kill-stragglers', 'exit']);
  });

  it('a throwing onTimeout still exits', async () => {
    const target = new EventEmitter();
    const exits: number[] = [];
    const errors: unknown[] = [];
    registerShutdownSignals({
      run: never,
      exit: (c) => exits.push(c),
      onError: (e) => errors.push(e),
      onTimeout: () => { throw new Error('kill failed'); },
      target,
      timeoutMs: 5_000,
    });

    target.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(5_000);
    expect(exits).toEqual([1]);
    expect((errors[0] as Error).message).toBe('kill failed');
  });

  it('B9: a teardown settling after the deadline does not exit a second time', async () => {
    const target = new EventEmitter();
    const exits: number[] = [];
    let release!: () => void;
    registerShutdownSignals({
      run: () => new Promise<void>((r) => { release = r; }),
      exit: (c) => exits.push(c),
      target,
      timeoutMs: 1_000,
    });

    target.emit('SIGTERM');
    target.emit('SIGHUP');
    await jest.advanceTimersByTimeAsync(1_000);
    release();
    await jest.advanceTimersByTimeAsync(0);
    expect(exits).toEqual([1]);
  });

  it('the pending deadline keeps the loop alive, so a handle-less hang cannot exit 0 early', () => {
    const target = new EventEmitter();
    const real = global.setTimeout;
    const timers: NodeJS.Timeout[] = [];
    const spy = jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      const t = real(fn, ms);
      timers.push(t);
      return t;
    }) as typeof setTimeout);
    try {
      registerShutdownSignals({ run: never, exit: () => {}, target, timeoutMs: 5_000 });
      target.emit('SIGTERM');
    } finally {
      spy.mockRestore();
    }
    expect(timers).toHaveLength(1);
    expect(timers[0].hasRef()).toBe(true);
    clearTimeout(timers[0]);
  });

  it('the shutdown returned to crash handlers is bounded too', async () => {
    const target = new EventEmitter();
    const exits: number[] = [];
    const shutdown = registerShutdownSignals({ run: never, exit: (c) => exits.push(c), target, timeoutMs: 5_000 });

    void shutdown('uncaughtException');
    await jest.advanceTimersByTimeAsync(5_000);
    expect(exits).toEqual([1]);
  });
});

describe('resolveShutdownTimeoutMs (issue #700, T3)', () => {
  it.each<[string | undefined, number]>([
    [undefined, DEFAULT_SHUTDOWN_TIMEOUT_MS],
    ['', DEFAULT_SHUTDOWN_TIMEOUT_MS],
    ['   ', DEFAULT_SHUTDOWN_TIMEOUT_MS],
    ['abc', DEFAULT_SHUTDOWN_TIMEOUT_MS],
    ['0', DEFAULT_SHUTDOWN_TIMEOUT_MS],
    ['-5', DEFAULT_SHUTDOWN_TIMEOUT_MS],
    ['1.5', DEFAULT_SHUTDOWN_TIMEOUT_MS],
    ['999', DEFAULT_SHUTDOWN_TIMEOUT_MS],
    ['9999', DEFAULT_SHUTDOWN_TIMEOUT_MS],
    ['1e5', DEFAULT_SHUTDOWN_TIMEOUT_MS],
    ['10000', DEFAULT_SHUTDOWN_TIMEOUT_MS],
    ['19999', DEFAULT_SHUTDOWN_TIMEOUT_MS],
    ['20000', 20_000],
    [' 30000 ', 30_000],
    ['99999999999', 2 ** 31 - 1],
  ])('%p -> %p', (raw, expected) => {
    expect(resolveShutdownTimeoutMs(raw)).toBe(expected);
  });

  it('never accepts a deadline that pre-empts the receivers\' SIGKILL escalation', () => {
    expect(MIN_SHUTDOWN_TIMEOUT_MS).toBeGreaterThan(STOP_GRACE_MS);
  });

  it('leaves a session CLI time to reach its own SIGKILL escalation before the deadline', () => {
    expect(MIN_SHUTDOWN_TIMEOUT_MS).toBeGreaterThan(SESSION_STOP_GRACE_MS + STOP_GRACE_MS);
    expect(MIN_SHUTDOWN_TIMEOUT_MS).toBe(20_000);
  });

  it.each(['6e4', '60000.0', '+60000', '', 'abc', '10000', '99999999999'])('warns when %p is not used as written', (raw) => {
    const warn = jest.fn();
    resolveShutdownTimeoutMs(raw, warn);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('GATEWAY_SHUTDOWN_TIMEOUT_MS');
  });

  it.each([undefined, '60000', ' 30000 '])('stays quiet for %p', (raw) => {
    const warn = jest.fn();
    resolveShutdownTimeoutMs(raw, warn);
    expect(warn).not.toHaveBeenCalled();
  });

  it('defaults below systemd TimeoutStopSec (90 s)', () => {
    expect(DEFAULT_SHUTDOWN_TIMEOUT_MS).toBe(60_000);
    expect(DEFAULT_SHUTDOWN_TIMEOUT_MS).toBeLessThan(90_000);
  });
});

describe('createShutdownSteps (issue #700)', () => {
  const quietLog = () => ({ log: jest.fn(), error: jest.fn() });

  it('a step that throws synchronously is logged, does not reject, and later steps still run', async () => {
    const log = quietLog();
    const steps = createShutdownSteps(log);
    const ran: string[] = [];

    await steps.run('configWatcher.stop', () => { throw new Error('watcher boom'); });
    await steps.run('runner[a].stop', () => { ran.push('runner'); });

    expect(ran).toEqual(['runner']);
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('Shutdown step failed: configWatcher.stop'),
      expect.objectContaining({ message: 'watcher boom' }),
    );
    expect(steps.pending()).toEqual([]);
  });

  it('a rejecting async step does not reject either', async () => {
    const steps = createShutdownSteps(quietLog());
    await expect(steps.run('router.stop', async () => { throw new Error('nope'); })).resolves.toBeUndefined();
  });

  it('names an unsettled step with its current phase until it settles', async () => {
    const steps = createShutdownSteps(quietLog());
    let release!: () => void;
    let phase: string | null = 'orchestration.close';
    const running = steps.run('runner[a].stop', () => new Promise<void>((r) => { release = r; }), () => phase);

    expect(steps.pending()).toEqual(['runner[a].stop (at orchestration.close)']);
    phase = null;
    expect(steps.pending()).toEqual(['runner[a].stop']);
    release();
    await running;
    expect(steps.pending()).toEqual([]);
  });
});
