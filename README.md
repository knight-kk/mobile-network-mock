# mobile-network-mock

A mobile network mocking and request interception library designed for end-to-end testing (E2E).

Provides a declarative network route API parallel to Playwright / web \`browser.route\`, intercepting and controlling mobile device traffic via an automated \`mitmproxy\` proxy and loopback control plane.

## Features

- **Declarative Route API**: \`network.route(pattern, handler)\` with \`route.fulfill()\`, \`route.continue()\`, \`route.abort()\`, and \`route.fallback()\`.
- **Flexible Pattern Matching**: Supports glob patterns (\`*\`, \`**\`) and regular expressions against full request URLs.
- **Request / Response Waiting**: \`network.waitForResponse(pattern, { timeout })\` to assert API responses.
- **Automated Android System CA Injection**: Injects CA certificates into Android system store via RAM-only tmpfs bind-mount (supports Android 7+ and Android 14+ without modifying system partition or requiring \`-writable-system\`).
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
4. **Platform Setup (\`android.ts\`)**: Handles adb root, certificate installation, reverse tunneling, and proxy configuration.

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
- **Android Device / Emulator**:
  - Requires \`adb root\` capability (userdebug or Google APIs system images, not Google Play store images).
  - Certificate pinning must be disabled in debug builds under test.

## Running Tests

```bash
npm test
```

## License

[MIT](LICENSE)
