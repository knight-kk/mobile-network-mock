# mobile-network-mock

A mobile network mocking and request interception library designed for end-to-end testing (E2E).

Provides a declarative network route API parallel to Playwright / web \`browser.route\`, intercepting and controlling mobile device traffic via an automated \`mitmproxy\` proxy and loopback control plane.

## Features

- **Declarative Route API**: \`network.route(pattern, handler)\` with \`route.fulfill()\`, \`route.continue()\`, \`route.abort()\`, and \`route.fallback()\`.
- **Flexible Pattern Matching**: Supports glob patterns (\`*\`, \`**\`) and regular expressions against full request URLs.
- **Request / Response Waiting**: \`network.waitForResponse(pattern, { timeout })\` to assert API responses.
- **No Root Required**: Works on unrooted devices and production images; certificate trust is a one-time manual install and the library prints the exact steps.
- **Interactive Certificate Assist**: a local run that sees the device reject the proxy certificate pauses the test, opens \`http://mitm.it\` on the device, and waits for you to install the CA and press Enter. CI runs get a plain diagnostic that lists the rejected hosts instead.
- **Non-blocking Proxy Lifecycle**: Isolated process lifecycle management with automatic cleanup on exit.
- **Extensible Architecture**: Core routing and proxy layers are platform-agnostic, ready for both Android and iOS simulator setups.

## Architecture

```
+---------------------+             +--------------------+
|   Mobile Test Run   |             |   Android Device   |
| (mobile-network-mock)|             |  (or iOS Simulator)|
+----------+----------+             +---------+----------+
           |                                  |
           | HTTP Control Plane               | Device HTTP/S Traffic
           v                                  v
+----------+----------------------------------+----------+
|                  mitmproxy (mitmdump)                   |
|                      + addon.py                         |
+---------------------------------------------------------+
```

1. **Proxy Process (\`proxy.ts\`)**: Spawns an ephemeral \`mitmdump\` instance on \`127.0.0.1\`.
2. **Control Plane (\`control.ts\`)**: Lightweight HTTP server communicating with \`addon.py\`.
3. **Route Table (\`router.ts\`)**: Matches inbound requests against registered routes, queuing decisions.
4. **Platform Setup (\`android.ts\`)**: Handles reverse tunneling and proxy settings (no root), and prints CA certificate guidance.

## Quick Start

### Installation

```bash
npm install mobile-network-mock
```

### Example (with @e2e-dev/mobile or e2e)

```ts
import { test, expect } from "mobile-network-mock";

test("checkout shows mocked balance", { platforms: ["android"] }, async ({ app, screen, network }) => {
  // 1. Register route before app makes the request
  await network.route("**/api/user/balance", async (route) => {
    await route.fulfill({
      status: 200,
      json: { balance: 999.0, currency: "USD" },
    });
  });

  // 2. Open or restart the app to route traffic through proxy
  await app.open();

  // 3. Verify UI reflects mocked data
  await expect(screen.getByText("$999.00")).toBeVisible();
});
```

### Standalone Proxy Usage

```ts
import { startProxy } from "mobile-network-mock";

const session = await startProxy();
await session.prepareDevice(); // configures adb reverse & proxy settings

// ... run your tests ...

await session.stop();
```

## Prerequisites

- **mitmproxy**: \`mitmdump\` available on \`PATH\` or specified via \`E2E_MITMDUMP\`.
- **Android Device / Emulator**: USB debugging enabled. No root required.
- **CA certificate (one time)**: the library only mocks traffic, it does not install certificates. The proxy reuses the machine-wide mitmproxy CA (\`~/.mitmproxy\`), so installing it once on a device covers every project. With the proxy running, open \`http://mitm.it\` on the device and install the Android certificate (or push \`~/.mitmproxy/mitmproxy-ca-cert.cer\` and install it as a CA certificate in Settings). \`prepareDevice\` prints these steps.
  - Android 7+ (API 24+) apps only trust user CAs if the app opts in (\`networkSecurityConfig\`, usual in debug builds).
  - Certificate pinning must be disabled in the build under test.
  - If mock routes are not being applied, check this certificate first.

## Running Tests

```bash
npm test
```

## License

[MIT](LICENSE)
