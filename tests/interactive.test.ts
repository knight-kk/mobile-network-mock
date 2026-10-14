import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AdbExec } from '../src/android.ts';
import type { ControlServer } from '../src/control.ts';
import { MobileMockError } from '../src/errors.ts';
import { interactiveDefault, promptContinue, withCertAssist } from '../src/interactive.ts';
import { createNetwork } from '../src/network.ts';
import { RouteTable } from '../src/router.ts';

const adb: AdbExec = {
  async run(args, options) {
    ran.push([args, options?.serial]);
    return '';
  },
};
const ran: [string[], string | undefined][] = [];

function controlWithHosts(hosts: string[]): ControlServer {
  return { recentTlsFailures: () => hosts } as unknown as ControlServer;
}

test('interaction defaults to a human terminal without CI', () => {
  const previous = process.env.CI;
  try {
    // The test runner pipes stdio, so this run is not interactive.
    assert.equal(interactiveDefault(), false);
    process.env.CI = '1';
    assert.equal(interactiveDefault(), false);
  } finally {
    if (previous === undefined) delete process.env.CI;
    else process.env.CI = previous;
  }
});

test('promptContinue resolves without a TTY instead of blocking', async () => {
  await promptContinue('press enter');
});

test('withCertAssist passes successful waits through', async () => {
  const table = new RouteTable();
  table.route('**/quote', async (route) => {
    await route.fulfill({ json: { ok: true } });
  });
  const wrapped = withCertAssist(createNetwork(table, 30, controlWithHosts(['api.example.com'])), {
    adb,
    serial: 'pixel',
    certPath: '/tmp/ca.pem',
    control: controlWithHosts(['api.example.com']),
  });
  // Fulfilled responses only reach waiters registered before the request.
  const waited = wrapped.waitForResponse('**/quote');
  await table.intercept({ url: 'https://example.com/api/quote', method: 'GET', headers: {}, body: null });
  const response = await waited;
  assert.equal(response.status, 200);
  assert.equal(ran.length, 0);
});

test('withCertAssist opens mitm.it and rethrows after a TLS timeout', async () => {
  const table = new RouteTable();
  const wrapped = withCertAssist(createNetwork(table, 30, controlWithHosts(['api.example.com'])), {
    adb,
    serial: 'pixel',
    certPath: '/tmp/ca.pem',
    control: controlWithHosts(['api.example.com']),
  });
  await assert.rejects(
    wrapped.waitForResponse('**/quote'),
    (error: unknown) => error instanceof MobileMockError && error.message.includes('timed out'),
  );
  const opened = ran.find(([args]) => args.includes('http://mitm.it'));
  assert.ok(opened, 'expected the assist to open mitm.it on the device');
});

test('withCertAssist ignores timeouts without TLS evidence', async () => {
  const table = new RouteTable();
  const wrapped = withCertAssist(createNetwork(table, 30, controlWithHosts([])), {
    adb,
    serial: 'pixel',
    certPath: '/tmp/ca.pem',
    control: controlWithHosts([]),
  });
  await assert.rejects(wrapped.waitForResponse('**/quote'));
  assert.ok(!ran.some(([args]) => args.includes('mitm.it')));
});
