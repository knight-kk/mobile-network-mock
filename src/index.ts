import { test as base } from '@e2e-dev/mobile';

import { createAdb } from './android.ts';
import { AndroidMockError, MobileMockError, asError } from './errors.ts';
import { interactiveDefault, withCertAssist } from './interactive.ts';
import { createNetwork } from './network.ts';
import { startProxy, type ProxyOptions, type ProxySession } from './proxy.ts';
import { RouteTable } from './router.ts';
import type { AndroidNetwork } from './types.ts';

export { startProxy } from './proxy.ts';
export type { ProxyOptions as MobileMockOptions, ProxyOptions as AndroidMockOptions, ProxySession } from './proxy.ts';
export type {
  AdbExec,
  DeviceProxySettings,
  DeviceProxyState,
  PreparedProxy,
  ReverseTunnel,
} from './android.ts';
export {
  clearDeviceProxy,
  inspectDeviceProxy,
  readDeviceProxyState,
  resetDeviceProxy,
} from './android.ts';
export type {
  MobileNetwork,
  MobileRequest,
  MobileResponse,
  MobileRoute,
  AndroidNetwork,
  AndroidRequest,
  AndroidResponse,
  AndroidRoute,
  RequestLogEntry,
  RequestBodyPart,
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
 * The device does not need to be rooted. `prepareDevice` points the device
 * at the proxy and prints how to trust the mitmproxy CA once; this library
 * only mocks traffic, it does not install certificates. Apps on Android 7+
 * ignore user CAs unless the build under test opts in, and pinned
 * certificates bypass the CA. Call `app.open()` or `app.restart()` after
 * registering routes so the process picks up the proxy. If mocks do not
 * apply, check that the certificate is installed correctly; interactive runs
 * (a terminal without `CI` set) detect this failure, open `http://mitm.it`
 * on the device, and wait for Enter so the test can be rerun.
 *
 * The proxy setting and the `adb reverse` tunnel live in the device's global
 * state, so they outlive the run that created them. The session therefore
 * clears them on `SIGINT`, `SIGTERM`, `SIGHUP` and when the event loop
 * drains, a later run heals a proxy an earlier run left behind, and
 * `session.deviceProxyState()` lets a caller check the device at any time.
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
  const prepared = await session.prepareDevice(options?.serial);
  const table = new RouteTable();
  session.control.activate(table);
  const plain = createNetwork(table, options?.responseTimeout ?? 30_000, session.control);
  const network =
    options?.interactive ?? interactiveDefault()
      ? withCertAssist(plain, {
          adb: createAdb(),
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
