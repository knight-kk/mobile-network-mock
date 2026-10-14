import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ControlServer } from '../src/control.ts';
import { MobileMockError } from '../src/errors.ts';
import { createNetwork } from '../src/network.ts';
import { RouteTable } from '../src/router.ts';

function controlWithHosts(hosts: string[]): ControlServer {
  return { recentTlsFailures: () => hosts } as unknown as ControlServer;
}

test('a wait timeout lists TLS failures the proxy observed', async () => {
  const table = new RouteTable();
  const network = createNetwork(table, 30, controlWithHosts(['api.example.com', 'cdn.example.com']));
  await assert.rejects(
    network.waitForResponse('**/quote'),
    (error: unknown) =>
      error instanceof MobileMockError &&
      error.message.includes('waitForResponse timed out') &&
      error.message.includes('api.example.com, cdn.example.com') &&
      error.message.includes('reject its certificate'),
  );
});

test('a wait timeout without TLS evidence keeps the plain message', async () => {
  const table = new RouteTable();
  const network = createNetwork(table, 30, controlWithHosts([]));
  await assert.rejects(
    network.waitForResponse('**/quote'),
    (error: unknown) =>
      error instanceof MobileMockError && !error.message.includes('does not trust'),
  );
});

test('a passing wait is not touched by TLS diagnostics', async () => {
  const table = new RouteTable();
  table.route('**/quote', async (route) => {
    await route.fulfill({ json: { ok: true } });
  });
  const network = createNetwork(table, 30, controlWithHosts(['api.example.com']));
  // Fulfilled responses only reach waiters registered before the request.
  const waited = network.waitForResponse('**/quote');
  await table.intercept({
    url: 'https://example.com/api/quote',
    method: 'GET',
    headers: {},
    body: null,
  });
  const response = await waited;
  assert.equal(response.status, 200);
});
