import { test as base } from '@e2e-dev/mobile';

import { createAdb } from './android.ts';
import { MobileMockError, asError } from './errors.ts';
import { interactiveDefault, withCertAssist } from './interactive.ts';
import { createNetwork } from './network.ts';
import { startProxy, type ProxyOptions, type ProxySession } from './proxy.ts';
import { RouteTable } from './router.ts';
import type { MobileNetwork, RequestLogEntry } from './types.ts';

export * from './standalone.ts';

/** Timing metadata passed to `onRequestLog`. */
export interface RequestLogContext {
  readonly startedAt: string;
  readonly finishedAt: string;
}

/**
 * Options for `mobileNetwork` / `androidNetwork` / `createMobileTest`.
 *
 * Currently Android-first: physical Android devices and emulators are
 * supported without root. iOS Simulator support is on the roadmap.
 *
 * ```ts
 * import { test } from 'mobile-network-mock';
 * import { expect } from 'e2e';
 *
 * test('checkout shows the mocked quote', { platforms: ['android'] }, async ({ app, screen, network }) => {
 *   await network.route('https://api.example.com/quote', async (route) => {
 *     await route.fulfill({ json: { cents: 4200 } });
 *   });
 *   await app.open();
 *   await expect(screen.getByText('$42.00')).toBeVisible();
 * });
 * ```
 */
export interface NetworkFixtureOptions extends ProxyOptions {
  /** How long `waitForResponse` waits when the call sets no timeout. Default 30 seconds. */
  responseTimeout?: number;
  /**
   * Pause for a human when the device rejects the proxy certificate: the
   * fixture opens `http://mitm.it` on the device and waits for Enter.
   * Default: enabled only when stdin and stdout are TTYs and `CI` is unset.
   */
  interactive?: boolean;
  /**
   * Called after each test's network fixture finishes with a snapshot copy of
   * every request recorded during that attempt.
   *
   * Wrap your callback in `try/catch` if logging errors should not fail a
   * passing test.
   */
  onRequestLog?: (entries: RequestLogEntry[], context: RequestLogContext) => void | Promise<void>;
}

let singleton: Promise<ProxySession> | undefined;

function sessionFor(options?: NetworkFixtureOptions): Promise<ProxySession> {
  singleton ??= startProxy(options).catch((error: unknown) => {
    singleton = undefined;
    throw error;
  });
  return singleton;
}

/**
 * Stops the shared proxy session managed by the `@e2e-dev/mobile` fixture and
 * clears the device's global proxy and reverse tunnel. Safe to call when no
 * proxy session is running or multiple times.
 */
export async function stopProxy(): Promise<void> {
  const current = singleton;
  singleton = undefined;
  if (!current) return;
  const session = await current.catch(() => undefined);
  if (!session) return;
  await session.stop();
}

/**
 * Fixture body for `test.extend`. Prefer `createMobileTest(options)` when you
 * also want automatic worker teardown before `e2e` calls `process.exit()`.
 */
export async function mobileNetwork(
  fixtures: { platform: string },
  use: (network: MobileNetwork) => Promise<void>,
  options?: NetworkFixtureOptions,
): Promise<void> {
  if (fixtures.platform !== 'android') {
    throw new MobileMockError(
      `the network fixture currently supports Android only (iOS is on the roadmap). This target's platform is ${fixtures.platform}.`,
    );
  }
  const startedAt = new Date().toISOString();
  const session = await sessionFor(options);
  const prepared = await session.prepareDevice(options?.serial);
  const table = new RouteTable();
  session.control.activate(table);
  const plain = createNetwork(table, options?.responseTimeout ?? 30_000, session.control);
  const network =
    options?.interactive ?? interactiveDefault()
      ? withCertAssist(plain, {
          adb: createAdb(options?.adb),
          serial: prepared.serial,
          certPath: session.certPath,
          control: session.control,
        })
      : plain;
  let useError: unknown;
  try {
    await use(network);
  } catch (error) {
    useError = error;
    throw error;
  } finally {
    session.control.deactivate(table);
    let drainError: Error | undefined;
    try {
      await table.drain(5_000);
    } catch (error) {
      drainError = asError(error);
    }
    table.close();
    const handlerError = table.takeError();
    let logError: unknown;
    if (options?.onRequestLog) {
      try {
        await options.onRequestLog(table.getRequestLog(), {
          startedAt,
          finishedAt: new Date().toISOString(),
        });
      } catch (error) {
        logError = error;
      }
    }
    if (useError === undefined) {
      if (handlerError) throw handlerError;
      if (drainError) throw drainError;
      if (logError !== undefined) throw logError;
    }
  }
}

/** Backward-compatible alias for `mobileNetwork`. */
export const androidNetwork = mobileNetwork;

/**
 * Builds an `@e2e-dev/mobile` `test` object with the `network` fixture and a
 * worker-scoped auto-teardown that runs `stopProxy()` before the `e2e` worker
 * calls `process.exit()`, preventing leaked device proxies.
 */
export function createMobileTest(options?: NetworkFixtureOptions) {
  return base.extend<{ network: MobileNetwork }, { _mobileProxyLifecycle: void }>({
    _mobileProxyLifecycle: [
      async ({}, use) => {
        try {
          await use();
        } finally {
          await stopProxy();
        }
      },
      { scope: 'worker', auto: true },
    ],
    network: async ({ platform }, use) => {
      await mobileNetwork({ platform }, use, options);
    },
  });
}

export const test = createMobileTest();

export const describe = test.describe;
export const beforeEach = test.beforeEach;
export const afterEach = test.afterEach;
export const beforeAll = test.beforeAll;
export const afterAll = test.afterAll;
