# mobile-network-mock

A mobile network mocking and request interception library designed for end-to-end testing (E2E).

Provides a declarative network route API parallel to Playwright / web \`browser.route\`, intercepting and controlling mobile device traffic via an automated \`mitmproxy\` proxy and loopback control plane.

## Features

- **Declarative Route API**: \`network.route(pattern, handler)\` with \`route.fulfill()\`, \`route.continue()\`, \`route.abort()\`, and \`route.fallback()\`.
- **Flexible Pattern Matching**: Supports glob patterns (\`*\`, \`**\`) and regular expressions against full request URLs.
- **Request / Response Waiting**: \`network.waitForResponse(pattern, { timeout })\` to assert API responses.
- **Request Recording**: \`network.getRequestLog()\` returns every request the proxy saw in the attempt, with mock-synthesized responses marked by an \`x-mock: hit\` header.
- **No Root Required**: Works on unrooted devices and production images; certificate trust is a one-time manual install and the library prints the exact steps.
- **Interactive Certificate Assist**: a local run that sees the device reject the proxy certificate pauses the test, opens \`http://mitm.it\` on the device, and waits for you to install the CA and press Enter. CI runs get a plain diagnostic that lists the rejected hosts instead.
- **Device Proxy That Cannot Leak**: the proxy setting and the \`adb reverse\` tunnel live in the device's global state, so they are cleared on \`SIGINT\`, \`SIGTERM\`, \`SIGHUP\` and on a normal exit, and a later run heals a proxy an earlier run left behind.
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

## Request Log

The route table records every request the proxy saw, so the test (or an HTML
report) can read what actually happened once the actions have run:

```ts
const log = network.getRequestLog();
for (const entry of log) {
  console.log(entry.method, entry.url, entry.status, entry.durationMs);
}
```

\`getRequestLog()\` returns a snapshot copy of \`RequestLogEntry\` records,
oldest first, so mutating the result cannot corrupt the log that is still
being filled:

- \`id\` is the mitmproxy flow id, or a fallback \`req-<n>\` counter id.
  \`startedAt\` is the ISO timestamp when the proxy saw the request, and
  \`durationMs\` the request-to-response latency, undefined when no response
  was observed.
- \`method\`, \`url\`, \`requestHeaders\` (lower-case names) and
  \`requestBody\` describe the request. A body over 4 KB is cut to the limit
  and flagged with \`requestBodyTruncated\`; a body that is not UTF-8 is only
  flagged with \`requestBodyIsBinary\`, with no text kept for it.
- A \`multipart/form-data\` request body is additionally parsed into
  \`requestBodyParts\`: one record per part with its \`name\`, \`filename\`,
  \`contentType\`, byte \`size\`, and up to 2048 bytes of UTF-8 \`text\`
  (\`truncated\` when cut) or an \`isBinary\` flag for file payloads. Parts are
  parsed from the full body before the 4 KB cut; the field is absent when the
  body is not multipart or cannot be parsed.
- \`action\` is \`fulfilled\` when a route answered the request, \`continued\`
  when it went to the network, and \`aborted\`. \`mocked\` is true only for
  fulfilled requests, and \`matchedPattern\` names the route that handled them
  (the \`String()\` form of a RegExp); it is undefined for passthrough
  traffic.
- \`status\`, \`responseHeaders\`, \`responseBody\` and the matching binary
  and truncated flags describe the response, under the same body rules as the
  request. A continued request whose response never arrives keeps \`status\`
  undefined.
- The log keeps the most recent 2000 requests and drops the oldest past that.

A synthesized response also carries an \`x-mock: hit\` header down to the
device (an \`x-mock\` header the handler sets itself wins), so a report can
tell mock traffic from real traffic; the app is free to ignore the header.

To keep the raw traffic itself, point \`saveStreamFile\` at a path when
starting a session, and mitmdump writes the full stream to a \`.flow\` file
that replays with \`mitmdump -nr <file>\`:

```ts
const session = await startProxy({ saveStreamFile: ".e2e/logs/traffic.flow" });
```

## Device Proxy Lifecycle

The proxy setting and the \`adb reverse\` tunnel are written to the device's
global state, so they outlive the process that created them. A run that ends
without clearing them leaves the phone pointing at a port nobody listens on:
the WiFi and the signal bars look fine, but every HTTP request goes nowhere.

The session handles that:

- \`SIGINT\`, \`SIGTERM\` and \`SIGHUP\` run the cleanup and wait for it before the
  process dies, so an interrupted run no longer leaves a dead proxy behind.
- A normal exit runs the same cleanup through \`beforeExit\`.
- The next run heals a leftover: a proxy pointing at a loopback port that
  nothing listens on is detected and cleared before the session takes over.
- Reverse tunnels whose host port is dead are removed, so they do not pile up
  over the runs; a tunnel to a port that still answers is left alone.

```ts
import { inspectDeviceProxy, resetDeviceProxy, startProxy } from "mobile-network-mock";

const session = await startProxy();
await session.prepareDevice();

// Read the device state at any time.
const state = await session.deviceProxyState();
// { serial, httpProxy, host, port, exclusionList, reverseTunnels }

// Put the proxy the device had before this session back.
await session.restoreDeviceProxy();

// Or clear the proxy without stopping the proxy.
await session.clearDeviceProxy();
```

The helpers also work without a session:

```ts
await inspectDeviceProxy();   // read only
await resetDeviceProxy();     // clear the device-wide proxy and dead tunnels
```

If a device is already stuck on a dead proxy (for example after a \`SIGKILL\`,
which no process can catch), clear it by hand:

```bash
adb -s <serial> shell settings delete global http_proxy
adb -s <serial> shell settings delete global global_http_proxy_host
adb -s <serial> shell settings delete global global_http_proxy_port
adb -s <serial> shell settings delete global global_http_proxy_exclusion_list
adb -s <serial> reverse --remove-all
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
