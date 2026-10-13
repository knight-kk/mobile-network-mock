import { test as base } from '@e2e-dev/mobile';

import { AndroidMockError, MobileMockError, asError } from './errors.ts';
import { createNetwork } from './network.ts';
import { startProxy, type ProxyOptions, type ProxySession } from './proxy.ts';
import { RouteTable } from './router.ts';
import type { AndroidNetwork } from './types.ts';

export type { ProxyOptions as MobileMockOptions, ProxyOptions as AndroidMockOptions, ProxySession } from './proxy.ts';
export type {
  MobileNetwork,
  MobileRequest,
  MobileResponse,
  MobileRoute,
  AndroidNetwork,
  AndroidRequest,
  AndroidResponse,
  AndroidRoute,
  RouteContinueOverrides,
  RouteFulfillResponse,
  RouteHandler,
} from './types.ts';
export { AndroidMockError, MobileMockError } from './errors.ts';

/**
 * Android stand-in for the web `browser.route` fixture.
 *
 * The device's HTTP(S) traffic goes through mitmproxy. Register a handler
 * with `network.route` the same way a browser test uses `browser.route`:
 * the newest route runs first, and the handler calls exactly one of
 * `fulfill`, `continue`, `fallback`, or `abort`. A string pattern is a glob
 * (`*` stays in one path segment, `**` crosses segments). A RegExp is tested
 * against the full URL as well.
 *
 * ```ts
 * import { test } from '../android-mock/index.ts';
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
 *
 * The device has to allow `adb root` (a userdebug / Google APIs emulator, not
 * a Google Play image). Apps that pin certificates ignore the installed CA.
 * Call `app.open()` or `app.restart()` after registering routes so the
 * process picks up the proxy. The CA mount lasts until the emulator reboots.
 */
export interface NetworkFixtureOptions extends ProxyOptions {
  /** How long `waitForResponse` waits when the call sets no timeout. Default 30 seconds. */
  responseTimeout?: number;
}

let singleton: Promise<ProxySession> | undefined;

function sessionFor(options?: NetworkFixtureOptions): Promise<ProxySession> {
  singleton ??= startProxy(options).catch((error: unknown) => {
    singleton = undefined;
    throw error;
  });
  return singleton;
}

/** Fixture body. Pass it to `test.extend`, or use the `test` exported here. */
export async function androidNetwork(
  fixtures: { platform: string },
  use: (network: AndroidNetwork) => Promise<void>,
  options?: NetworkFixtureOptions,
): Promise<void> {
  if (fixtures.platform !== 'android') {
    throw new AndroidMockError(
      `the network fixture drives an Android device. This target's platform is ${fixtures.platform}.`,
    );
  }
  const session = await sessionFor(options);
  await session.prepareDevice(options?.serial);
  const table = new RouteTable();
  session.control.activate(table);
  const network = createNetwork(table, options?.responseTimeout ?? 30_000);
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
    if (useError === undefined) {
      if (handlerError) throw handlerError;
      if (drainError) throw drainError;
    }
  }
}

export const test = base.extend<{ network: AndroidNetwork }>({
  network: async ({ platform }, use) => {
    await androidNetwork({ platform }, use);
  },
});

export const describe = test.describe;
export const beforeEach = test.beforeEach;
export const afterEach = test.afterEach;
export const beforeAll = test.beforeAll;
export const afterAll = test.afterAll;

export const mobileNetwork = androidNetwork;
