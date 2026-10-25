import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import { installExitHandlers, type ExitSignal, type SignalProcess } from '../src/lifecycle.ts';

class FakeProcess extends EventEmitter implements SignalProcess {
  pid = 4242;
  readonly signals: ExitSignal[] = [];
  /** What the cleanup flag was when the signal was re-raised. */
  cleanedWhenSignalled: boolean | undefined;
  cleanupRan = false;

  kill(_pid: number, signal: ExitSignal): boolean {
    this.signals.push(signal);
    this.cleanedWhenSignalled = this.cleanupRan;
    return true;
  }
}

/** Records the signal instead of killing the test runner. */
function recorder(target: FakeProcess): (signal: ExitSignal) => void {
  return (signal) => {
    target.signals.push(signal);
    target.cleanedWhenSignalled = target.cleanupRan;
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition was not met in time');
}

test('SIGINT runs the cleanup and then re-raises the signal', async () => {
  const target = new FakeProcess();
  const handlers = installExitHandlers({
    cleanup: async () => {
      target.cleanupRan = true;
    },
    target,
    terminate: recorder(target),
  });

  target.emit('SIGINT');
  await waitFor(() => target.signals.length > 0);

  assert.deepEqual(target.signals, ['SIGINT']);
  assert.equal(target.cleanedWhenSignalled, true, 'the cleanup must finish before the process dies');
  handlers.dispose();
});

test('SIGTERM and SIGHUP are handled the same way', async () => {
  const target = new FakeProcess();
  const handlers = installExitHandlers({ cleanup: async () => {}, target, terminate: recorder(target) });

  target.emit('SIGTERM');
  target.emit('SIGHUP');
  await waitFor(() => target.signals.length === 2);

  assert.deepEqual(target.signals, ['SIGTERM', 'SIGHUP']);
  handlers.dispose();
});

test('the cleanup runs when the event loop drains', async () => {
  const target = new FakeProcess();
  let cleaned = 0;
  const handlers = installExitHandlers({
    cleanup: async () => {
      cleaned += 1;
    },
    target,
    terminate: recorder(target),
  });

  target.emit('beforeExit');
  await waitFor(() => cleaned > 0);

  assert.equal(cleaned, 1);
  handlers.dispose();
});

test('the cleanup runs once even when a signal follows beforeExit', async () => {
  const target = new FakeProcess();
  let cleaned = 0;
  const handlers = installExitHandlers({
    cleanup: async () => {
      cleaned += 1;
    },
    target,
    terminate: recorder(target),
  });

  target.emit('beforeExit');
  target.emit('SIGINT');
  await waitFor(() => target.signals.length > 0);

  assert.equal(cleaned, 1);
  handlers.dispose();
});

test('a failing cleanup is reported but still lets the process die', async () => {
  const target = new FakeProcess();
  const errors: unknown[] = [];
  const handlers = installExitHandlers({
    cleanup: async () => {
      throw new Error('adb is gone');
    },
    onError: (error) => errors.push(error),
    target,
    terminate: recorder(target),
  });

  target.emit('SIGTERM');
  await waitFor(() => target.signals.length > 0);

  assert.equal(errors.length, 1);
  assert.match(String((errors[0] as Error).message), /adb is gone/);
  assert.deepEqual(target.signals, ['SIGTERM']);
  handlers.dispose();
});

test('a cleanup that hangs is abandoned so the process still dies', async () => {
  const target = new FakeProcess();
  const errors: unknown[] = [];
  const handlers = installExitHandlers({
    cleanup: () => new Promise<void>(() => {}),
    timeoutMs: 50,
    onError: (error) => errors.push(error),
    target,
    terminate: recorder(target),
  });

  target.emit('SIGINT');
  await waitFor(() => target.signals.length > 0);

  assert.equal(errors.length, 1);
  assert.match(String((errors[0] as Error).message), /did not finish within 50ms/);
  assert.deepEqual(target.signals, ['SIGINT']);
  handlers.dispose();
});

test('disposing removes the handlers', async () => {
  const target = new FakeProcess();
  let cleaned = 0;
  const handlers = installExitHandlers({
    cleanup: async () => {
      cleaned += 1;
    },
    target,
    terminate: recorder(target),
  });

  handlers.dispose();
  target.emit('SIGINT');
  target.emit('beforeExit');
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(cleaned, 0);
  assert.deepEqual(target.signals, []);
});
