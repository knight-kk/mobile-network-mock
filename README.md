# mobile-network-mock

English | [简体中文](https://github.com/knight-kk/mobile-network-mock/blob/main/docs/README.zh-CN.md)

[![CI](https://github.com/knight-kk/mobile-network-mock/actions/workflows/ci.yml/badge.svg)](https://github.com/knight-kk/mobile-network-mock/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/mobile-network-mock.svg)](https://www.npmjs.com/package/mobile-network-mock)
[![license](https://img.shields.io/npm/l/mobile-network-mock.svg)](https://github.com/knight-kk/mobile-network-mock/blob/main/LICENSE)
[![node](https://img.shields.io/node/v/mobile-network-mock.svg)](https://github.com/knight-kk/mobile-network-mock/blob/main/package.json)

Declarative network mocking and request interception for mobile end-to-end (E2E) testing, powered by `mitmproxy` and a loopback HTTP control plane.

> **Platform Status**: **Android-first.** Physical Android devices and emulators are fully supported today without root. iOS Simulator support is on the [Roadmap](#roadmap).

## Features

- **Playwright-style Route API**: `network.route(pattern, handler)` with `route.fulfill()`, `route.continue()`, `route.abort()`, and `route.fallback()`.
- **Dual Entrypoints**:
  - `mobile-network-mock`: Drop-in integration with `@e2e-dev/mobile` (`test`, `createMobileTest`, `onRequestLog`).
  - `mobile-network-mock/standalone`: Zero framework dependency for Node.js, Appium, Maestro, or custom test runners.
- **Request / Response Waiting & Recording**: `network.waitForResponse(pattern, { timeout })` and `network.getRequestLog()` (mock-synthesized responses include `x-mock: hit`).
- **Built-in Request Body Parsers**: `parseMultipart()` (lossless binary `Buffer` parts + RFC 5987 `filename*` + boundary fallback) and `parseFormUrlEncoded()`.
- **No Root Required**: Configures `adb reverse` and global `http_proxy` on unrooted production Android builds.
- **Interactive CA Certificate Assist**: In local TTY runs (without `CI`), TLS handshake rejections pause, open `http://mitm.it` on the device, and guide one-time CA installation.
- **Multi-Device Selection**: Match devices by serial (`serial` / `ANDROID_SERIAL`) or model name (`device` / `E2E_ANDROID_DEVICE`), aligned with `@e2e-dev/mobile`.
- **Leak-Proof Device Proxy Lifecycle**: Automatic cleanup via worker-scoped fixture teardown (runs before `e2e` calls `process.exit()`), signal handlers (`SIGINT`/`SIGTERM`/`SIGHUP`), `beforeExit`, stale-proxy healing, and explicit active-tunnel removal in `resetDeviceProxy()`.

## Architecture

```text
+----------------------+             +---------------------+
|   Mobile Test Run    |             |   Android Device    |
| (mobile-network-mock)|             | (Physical / Emu.)   |
+----------+-----------+             +----------+----------+
           |                                    |
           | HTTP Control Plane (127.0.0.1)     | HTTP/HTTPS Traffic
           v                                    v
+----------+------------------------------------+----------+
|                  mitmproxy (mitmdump)                    |
|                      + addon.py                          |
+----------------------------------------------------------+
```

## Prerequisites

- **Node.js** `>= 20`
- **mitmproxy**: `mitmdump` on `PATH`, or pointed to via `E2E_MITMDUMP`.
- **Android Debug Bridge**: `adb` on `PATH`, or pointed to via `ADB`.
- **Android Device / Emulator**: USB debugging enabled (no root required).
- **CA Certificate (one time)**: This library never installs certificates automatically. It reuses `~/.mitmproxy` by default so trusting the CA once covers every project:
  1. Start the proxy and open `http://mitm.it` on the device to install the Android certificate (or push `~/.mitmproxy/mitmproxy-ca-cert.cer` via `adb push` and install it in Settings).
  2. On Android 7+ (API 24+), apps only trust user CAs when opted in via `networkSecurityConfig` (common in debug builds).
  3. Certificate pinning must be disabled in the build under test.

## Installation

```bash
npm install -D mobile-network-mock
```

When using the `@e2e-dev/mobile` integration, install `@e2e-dev/mobile` and `e2e` as well (they are optional peer dependencies and are **not** required for `mobile-network-mock/standalone`).

## Quick Start

### 1. With `@e2e-dev/mobile`

```ts
import { test } from 'mobile-network-mock';
import { expect } from 'e2e';

test('checkout shows mocked balance', { platforms: ['android'] }, async ({ app, screen, network }) => {
  await network.route('**/api/user/balance', async (route) => {
    await route.fulfill({
      status: 200,
      json: { balance: 999.0, currency: 'USD' },
    });
  });

  // Register routes BEFORE opening or restarting the app
  await app.open();

  await expect(screen.getByText('$999.00')).toBeVisible();
});
```

#### Custom Fixture with Request Log Hook (`createMobileTest`)

```ts
import { createMobileTest } from 'mobile-network-mock';
import { writeFile } from 'node:fs/promises';

export const test = createMobileTest({
  device: process.env.E2E_ANDROID_DEVICE, // match adb devices -l model:
  saveStreamFile: '.e2e/logs/traffic.flow',
  async onRequestLog(entries, { startedAt, finishedAt }) {
    try {
      await writeFile(
        '.e2e/request-log.json',
        JSON.stringify({ startedAt, finishedAt, entries }, null, 2),
      );
    } catch (error) {
      console.warn('failed to write request log:', error);
    }
  },
});

export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
```

### 2. Standalone (Zero `@e2e-dev/mobile` Dependency)

```ts
import { startProxy } from 'mobile-network-mock/standalone';

const session = await startProxy({
  // Optional: select by serial or model name
  device: process.env.E2E_ANDROID_DEVICE,
});

try {
  await session.prepareDevice();
  const network = session.createNetwork();

  try {
    await network.route('**/api/quote', async (route) => {
      await route.fulfill({ status: 200, json: { cents: 4200 } });
    });

    const responsePromise = network.waitForResponse('**/api/quote', { timeout: 15_000 });
    // Trigger your app or test action via Appium, Maestro, adb, etc.
    const response = await responsePromise;
    console.log(response.status, await response.json());
    console.log('Recorded requests:', network.getRequestLog().length);
  } finally {
    await network.close();
  }
} finally {
  await session.stop();
}
```

## API Reference

### Exports

- **Main entry (`mobile-network-mock`)**: everything from `mobile-network-mock/standalone`, plus `test`, `describe`, `beforeEach`, `afterEach`, `beforeAll`, `afterAll`, `createMobileTest`, `mobileNetwork`, `androidNetwork` (alias), and `stopProxy`.
- **Standalone entry (`mobile-network-mock/standalone`)**: `startProxy`, `createNetwork`, `RouteTable`, `parseMultipart`, `parseFormUrlEncoded`, `parseAdbDevices`, `inspectDeviceProxy`, `readDeviceProxyState`, `clearDeviceProxy`, `resetDeviceProxy`, `MobileMockError`, `AndroidMockError` (alias).

### Request Body Parsing

`MobileRequest` exposes `postData` for lossless UTF-8 bodies and `postDataBase64` for binary payloads (such as multipart image uploads).

```ts
import { parseFormUrlEncoded, parseMultipart } from 'mobile-network-mock/standalone';

await network.route('**/upload', async (route) => {
  const parts = parseMultipart(route.request);
  const meta = JSON.parse(parts.find((p) => p.name === 'data')?.text() ?? '{}');
  const photo = parts.find((p) => p.filename !== undefined);
  console.log(meta, photo?.filename, photo?.body.length);
  await route.fulfill({ json: { ok: true } });
});

await network.route('**/submit', async (route) => {
  const form = parseFormUrlEncoded(route.request);
  console.log(form);
  await route.fulfill({ json: { ok: true } });
});
```

### Multi-Device Selection

Device resolution priority:
1. Explicit `serial` option
2. `ANDROID_SERIAL` environment variable
3. Explicit `device` option (matches `model:<name>` from `adb devices -l`)
4. `E2E_ANDROID_DEVICE` environment variable
5. The single connected online device

If multiple devices are connected without a matching filter, the error message lists every device's `serial (model)`.

### Request Log (`getRequestLog()`)

`network.getRequestLog()` returns a detached snapshot copy of `RequestLogEntry[]` (oldest first, capped at 2,000 entries):

- Bodies larger than 4 KB are truncated (`requestBodyTruncated` / `responseBodyTruncated`).
- Non-UTF-8 or non-textual bodies are flagged with `requestBodyIsBinary` / `responseBodyIsBinary`.
- `multipart/form-data` requests additionally expose summarized `requestBodyParts` (parsed from the full body before truncation).
- Fulfilled responses automatically carry `x-mock: hit` unless the handler explicitly sets `x-mock`.
- Pass `saveStreamFile: '.e2e/logs/traffic.flow'` to record raw traffic replayable with `mitmdump -nr <file>`.

### Device Proxy Lifecycle & Helpers

```ts
import {
  inspectDeviceProxy,
  resetDeviceProxy,
  stopProxy,
} from 'mobile-network-mock';

const state = await inspectDeviceProxy();
// { serial, httpProxy, host, port, exclusionList, reverseTunnels }

await resetDeviceProxy(); // clears global proxy, dead tunnels, and the active loopback tunnel
await stopProxy();        // stops the shared @e2e-dev/mobile fixture proxy
```

### Naming Aliases

The library uses platform-neutral `Mobile*` names (`MobileNetwork`, `MobileRequest`, `MobileResponse`, `MobileRoute`, `MobileMockError`, `mobileNetwork`). `Android*` aliases (`AndroidNetwork`, `AndroidRequest`, `AndroidResponse`, `AndroidRoute`, `AndroidMockError`, `androidNetwork`) remain exported for backward compatibility.

## Troubleshooting

- **HTTPS requests are not intercepted / `waitForResponse` times out**: Check that the mitmproxy CA is installed and trusted on the device, and that the build under test accepts user CAs without certificate pinning.
- **No requests arrive at all**: Ensure the device screen is awake (Android Doze pauses background traffic) and register `network.route()` *before* calling `app.open()`.
- **Device lost internet after `SIGKILL`**: A `SIGKILL` cannot be caught by any process. Run `npx` / Node to call `resetDeviceProxy()`, or clear manually:

  ```bash
  adb -s <serial> shell settings delete global http_proxy
  adb -s <serial> shell settings delete global global_http_proxy_host
  adb -s <serial> shell settings delete global global_http_proxy_port
  adb -s <serial> shell settings delete global global_http_proxy_exclusion_list
  adb -s <serial> reverse --remove-all
  ```

- **Note on `mitmdump` / `curl` tests**: Tests that spawn `mitmdump` automatically skip when `mitmdump` is not installed.

## Roadmap

- iOS Simulator proxy automation (`xcrun simctl` / system proxy + CA setup guidance)
- Built-in response delay / latency simulation helper
- CLI helper for `inspect` / `reset` device proxy state

## Examples

- [`examples/e2e-mobile.ts`](https://github.com/knight-kk/mobile-network-mock/blob/main/examples/e2e-mobile.ts) — `@e2e-dev/mobile` with `createMobileTest`, `onRequestLog`, and body parsers
- [`examples/standalone.ts`](https://github.com/knight-kk/mobile-network-mock/blob/main/examples/standalone.ts) — standalone usage without `@e2e-dev/mobile`

## Contributing

See [CONTRIBUTING.md](https://github.com/knight-kk/mobile-network-mock/blob/main/CONTRIBUTING.md).

## Security

See [SECURITY.md](https://github.com/knight-kk/mobile-network-mock/blob/main/SECURITY.md).

## License

[MIT](https://github.com/knight-kk/mobile-network-mock/blob/main/LICENSE) © knight-kk
