/**
 * Exit handling that cannot be skipped.
 *
 * The proxy installs a device-wide proxy setting and an `adb reverse` tunnel.
 * Both live in the device's global settings, so they outlive the process: if
 * the run is interrupted (Ctrl-C, SIGTERM, a tool timeout, a killed worker)
 * and the cleanup never runs, the phone keeps pointing at a port nobody
 * listens on and every HTTP request goes nowhere.
 *
 * These handlers therefore run the cleanup on the signals a runner actually
 * uses, await it, and only then let the process die.
 */

/** Signals that mean "stop now". */
export type ExitSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP';

const DEFAULT_SIGNALS: readonly ExitSignal[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/** 128 + the signal number, the convention shells use. */
const EXIT_CODES: Record<ExitSignal, number> = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
};

/** The part of `process` these handlers need, so tests can supply their own. */
export interface SignalProcess {
  pid: number;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
  kill(pid: number, signal: ExitSignal): unknown;
}

export interface ExitHandlersOptions {
  /** Runs before the process dies. Must be safe to run more than once. */
  cleanup: () => Promise<void>;
  /** How long the cleanup may take before the process dies anyway. Default 10s. */
  timeoutMs?: number;
  /** Which signals trigger the cleanup. Default: SIGINT, SIGTERM, SIGHUP. */
  signals?: readonly ExitSignal[];
  /** Called when the cleanup fails or times out. */
  onError?: (error: unknown) => void;
  /** The process to hook. Default: the real `process`. */
  target?: SignalProcess;
  /** Ends the process after the cleanup. Default: re-raise the signal. */
  terminate?: (signal: ExitSignal, target: SignalProcess) => void;
}

export interface ExitHandlers {
  /** Runs the cleanup once; later calls share the same promise. */
  cleanup(): Promise<void>;
  /** Removes the handlers. The cleanup still runs if it is called directly. */
  dispose(): void;
}

/**
 * Installs the signal and `beforeExit` handlers.
 *
 * On a signal the cleanup is awaited and the signal is then re-raised, so the
 * process still dies *by* the signal and the runner sees the interruption it
 * expects. `beforeExit` covers the normal end of a run; the promise it starts
 * keeps the event loop alive through the pending adb calls, so the cleanup
 * completes before Node exits.
 */
export function installExitHandlers(options: ExitHandlersOptions): ExitHandlers {
  const target = options.target ?? (process as unknown as SignalProcess);
  const signals = options.signals ?? DEFAULT_SIGNALS;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const onError =
    options.onError ??
    ((error: unknown) => {
      console.error('[mobile-network-mock] cleanup failed:', error);
    });
  const terminate = options.terminate ?? defaultTerminate;

  let pending: Promise<void> | undefined;
  let disposed = false;
  const signalHandlers = new Map<ExitSignal, () => void>();

  const cleanup = (): Promise<void> => {
    pending ??= runBounded(options.cleanup, timeoutMs, onError);
    return pending;
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    target.off('beforeExit', onBeforeExit);
    for (const [signal, handler] of signalHandlers) target.off(signal, handler);
    signalHandlers.clear();
  };

  const onSignal = (signal: ExitSignal): void => {
    void cleanup().then(() => {
      // Drop our own listeners first so the re-raised signal keeps the
      // default disposition and kills the process instead of looping here.
      dispose();
      terminate(signal, target);
    });
  };

  const onBeforeExit = (): void => {
    // The pending adb calls keep the event loop alive, so this promise
    // settles before Node leaves. A second `beforeExit` reuses it.
    void cleanup();
  };

  target.on('beforeExit', onBeforeExit);
  for (const signal of signals) {
    const handler = (): void => onSignal(signal);
    signalHandlers.set(signal, handler);
    target.on(signal, handler);
  }

  return { cleanup, dispose };
}

async function runBounded(
  task: () => Promise<void>,
  timeoutMs: number,
  onError: (error: unknown) => void,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      onError(new Error(`cleanup did not finish within ${timeoutMs}ms`));
      resolve();
    }, timeoutMs);
  });
  try {
    await Promise.race([task().catch((error: unknown) => onError(error)), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Dies by the original signal, so the parent sees `SIGTERM` rather than a
 * plain exit code. The fallback covers a process that ignores the re-raise.
 */
function defaultTerminate(signal: ExitSignal, target: SignalProcess): void {
  try {
    target.kill(target.pid, signal);
  } catch {
    // Fall through to the explicit exit below.
  }
  setTimeout(() => {
    process.exit(EXIT_CODES[signal]);
  }, 2_000);
}
