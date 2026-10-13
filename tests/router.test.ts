import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { AndroidMockError } from '../src/errors.ts';
import { RouteTable } from '../src/router.ts';
import type { ProxyRequest } from '../src/types.ts';

function request(url: string, extra: Partial<ProxyRequest> = {}): ProxyRequest {
  return {
    url,
    method: 'GET',
    headers: { Accept: 'application/json' },
    body: null,
    ...extra,
  };
}

function decoded(body: string): string {
  return Buffer.from(body, 'base64').toString('utf8');
}

test('the newest route runs first and fallback walks to the older one', async () => {
  const table = new RouteTable();
  table.route('**/api/quote', async (route) => {
    await route.fulfill({ json: { cents: 1 } });
  });
  table.route('**/api/quote', async (route) => {
    await route.fallback();
  });

  const decision = await table.intercept(request('https://example.com/api/quote'));
  assert.equal(decision.action, 'fulfill');
  if (decision.action !== 'fulfill') return;
  assert.equal(decoded(decision.body), JSON.stringify({ cents: 1 }));
  assert.equal(decision.headers['content-type'], 'application/json');
});

test('continue skips older routes and can rewrite the request without changing scheme', async () => {
  const table = new RouteTable();
  table.route('**/api/quote', async (route) => {
    await route.fulfill({ json: { cents: 1 } });
  });
  table.route('**/api/quote', async (route) => {
    await route.continue({ url: '/v2/quote', method: 'post', headers: { 'x-test': '1' }, postData: 'a=b' });
  });

  const decision = await table.intercept(request('https://example.com/api/quote'));
  assert.deepEqual(decision, {
    action: 'continue',
    url: 'https://example.com/v2/quote',
    method: 'POST',
    headers: { 'x-test': '1' },
    body: Buffer.from('a=b', 'utf8').toString('base64'),
  });
});

test('continue rejects a scheme change and an unknown option aborts', async () => {
  const table = new RouteTable();
  table.route('**/api/quote', async (route) => {
    await route.continue({ url: 'http://example.com/api/quote' });
  });
  const decision = await table.intercept(request('https://example.com/api/quote'));
  assert.equal(decision.action, 'abort');
  assert.match(table.takeError()?.message ?? '', /scheme/);

  table.route('**/api/quote', async (route) => {
    await route.fulfill({ json: { ok: true }, errorCode: 'failed' } as never);
  });
  const again = await table.intercept(request('https://example.com/api/quote'));
  assert.equal(again.action, 'abort');
  assert.match(table.takeError()?.message ?? '', /errorCode/);
});

test('a handler that does not decide, or decides twice, aborts', async () => {
  const table = new RouteTable();
  table.route('**/api/quote', () => undefined);
  assert.equal((await table.intercept(request('https://example.com/api/quote'))).action, 'abort');
  assert.match(table.takeError()?.message ?? '', /without/);

  table.route('**/api/quote', async (route) => {
    await route.abort();
    await route.fulfill({ body: 'nope' });
  });
  assert.equal((await table.intercept(request('https://example.com/api/quote'))).action, 'abort');
  assert.match(table.takeError()?.message ?? '', /exactly once/);
});

test('fulfill reads a fixture file and a request body is exposed as text', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'e2e-route-'));
  const file = path.join(directory, 'quote.json');
  await writeFile(file, '{"cents":4200}');
  const table = new RouteTable();
  table.route('**/api/quote', async (route) => {
    assert.equal(route.request.postData, '{"ask":true}');
    assert.equal(route.request.headers.accept, 'application/json');
    await route.fulfill({ path: file, status: 201 });
  });
  const decision = await table.intercept(
    request('https://example.com/api/quote', {
      method: 'POST',
      body: Buffer.from('{"ask":true}', 'utf8').toString('base64'),
    }),
  );
  assert.equal(decision.action, 'fulfill');
  if (decision.action !== 'fulfill') return;
  assert.equal(decision.status, 201);
  assert.equal(decoded(decision.body), '{"cents":4200}');
  assert.equal(decision.headers['content-type'], 'application/json');
});

test('waitForResponse resolves a fulfilled response and a reported one', async () => {
  const table = new RouteTable();
  const pending = table.waitForResponse('**/api/quote', 1_000);
  table.route('**/api/quote', async (route) => {
    await route.fulfill({ json: { cents: 4200 } });
  });
  await table.intercept(request('https://example.com/api/quote?x=1'));
  const response = await pending;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { cents: 4200 });

  const next = table.waitForResponse(/\/api\/orders$/, 1_000);
  table.observeResponse({
    url: 'https://example.com/api/orders',
    status: 201,
    headers: { 'Content-Type': 'text/plain' },
    body: Buffer.from('created', 'utf8').toString('base64'),
  });
  const created = await next;
  assert.equal(created.status, 201);
  assert.equal(await created.text(), 'created');
});

test('waitForResponse times out', async () => {
  const table = new RouteTable();
  await assert.rejects(table.waitForResponse('**/missing', 20), AndroidMockError);
});
