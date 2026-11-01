import assert from 'node:assert/strict';
import { test } from 'node:test';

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

test('a fulfilled request is recorded as mocked with the pattern, status, body, and mock header', async () => {
  const table = new RouteTable();
  table.route('**/api/quote', async (route) => {
    await route.fulfill({ status: 201, json: { cents: 4200 } });
  });
  const decision = await table.intercept(request('https://example.com/api/quote', { flowId: 'flow-1' }));
  assert.equal(decision.action, 'fulfill');
  if (decision.action !== 'fulfill') return;
  // The mock header reaches the device response too.
  assert.equal(decision.headers['x-mock'], 'hit');

  const log = table.getRequestLog();
  assert.equal(log.length, 1);
  const entry = log[0]!;
  assert.equal(entry.id, 'flow-1');
  assert.ok(!Number.isNaN(Date.parse(entry.startedAt)));
  assert.equal(entry.method, 'GET');
  assert.equal(entry.url, 'https://example.com/api/quote');
  assert.deepEqual(entry.requestHeaders, { accept: 'application/json' });
  assert.equal(entry.mocked, true);
  assert.equal(entry.action, 'fulfilled');
  assert.equal(entry.matchedPattern, '**/api/quote');
  assert.equal(entry.status, 201);
  assert.equal(entry.responseHeaders?.['x-mock'], 'hit');
  assert.equal(entry.responseHeaders?.['content-type'], 'application/json');
  assert.equal(entry.responseBody, JSON.stringify({ cents: 4200 }));
  assert.ok(typeof entry.durationMs === 'number' && entry.durationMs >= 0);
  assert.equal(entry.requestBody, undefined);
  assert.equal(entry.responseBodyIsBinary, undefined);
  assert.equal(entry.responseBodyTruncated, undefined);
});

test('an explicit x-mock header wins over the default hit marker', async () => {
  const table = new RouteTable();
  table.route('**/api/quote', async (route) => {
    await route.fulfill({ json: { ok: true }, headers: { 'x-mock': 'custom' } });
  });
  const decision = await table.intercept(request('https://example.com/api/quote'));
  assert.equal(decision.action, 'fulfill');
  if (decision.action !== 'fulfill') return;
  assert.equal(decision.headers['x-mock'], 'custom');
  assert.equal(table.getRequestLog()[0]!.responseHeaders?.['x-mock'], 'custom');
});

test('a continued request is completed by its observed response through the flow id', async () => {
  const table = new RouteTable();
  table.route('**/api/orders', async (route) => {
    await route.continue();
  });
  const decision = await table.intercept(request('https://example.com/api/orders', { flowId: 'flow-2' }));
  assert.equal(decision.action, 'continue');

  const pending = table.getRequestLog();
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.action, 'continued');
  assert.equal(pending[0]!.mocked, false);
  assert.equal(pending[0]!.matchedPattern, '**/api/orders');
  assert.equal(pending[0]!.status, undefined);
  assert.equal(pending[0]!.durationMs, undefined);

  table.observeResponse({
    url: 'https://example.com/api/orders',
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    body: Buffer.from('{"ok":true}', 'utf8').toString('base64'),
    flowId: 'flow-2',
  });
  const log = table.getRequestLog();
  assert.equal(log.length, 1);
  const entry = log[0]!;
  assert.equal(entry.status, 200);
  assert.equal(entry.responseHeaders?.['content-type'], 'application/json');
  assert.equal(entry.responseBody, '{"ok":true}');
  assert.equal(entry.mocked, false);
  assert.ok(typeof entry.durationMs === 'number' && entry.durationMs >= 0);
});

test('without a flow id a response pairs with the earliest pending request for its url', async () => {
  const table = new RouteTable();
  table.route('**/api/orders', async (route) => {
    await route.continue();
  });
  await table.intercept(request('https://example.com/api/orders?x=1'));
  await table.intercept(request('https://example.com/api/orders?x=2'));

  table.observeResponse({
    url: 'https://example.com/api/orders?x=2',
    status: 404,
    headers: {},
    body: '',
  });
  const log = table.getRequestLog();
  assert.equal(log.length, 2);
  assert.equal(log[0]!.status, undefined);
  assert.equal(log[1]!.status, 404);
});

test('a request no route claims is recorded as continued passthrough', async () => {
  const table = new RouteTable();
  const decision = await table.intercept(request('https://example.com/api/other', { flowId: 'flow-3' }));
  assert.equal(decision.action, 'continue');

  const log = table.getRequestLog();
  assert.equal(log.length, 1);
  const entry = log[0]!;
  assert.equal(entry.id, 'flow-3');
  assert.equal(entry.action, 'continued');
  assert.equal(entry.mocked, false);
  assert.equal(entry.matchedPattern, undefined);
  assert.equal(entry.status, undefined);
});

test('an aborted request is recorded with the described pattern', async () => {
  const table = new RouteTable();
  table.route(/\/api\/locked$/, async (route) => {
    await route.abort();
  });
  const decision = await table.intercept(request('https://example.com/api/locked'));
  assert.equal(decision.action, 'abort');

  const log = table.getRequestLog();
  assert.equal(log.length, 1);
  const entry = log[0]!;
  assert.equal(entry.action, 'aborted');
  assert.equal(entry.mocked, false);
  assert.equal(entry.matchedPattern, '/\\/api\\/locked$/');
  assert.equal(entry.status, undefined);
  assert.equal(entry.durationMs, undefined);
});

test('request bodies are kept as text, cut past 4KB, or flagged binary', async () => {
  const table = new RouteTable();
  const send = (url: string, body: string | null) =>
    table.intercept(request(url, { method: 'POST', body }));

  await send('https://example.com/long', Buffer.from('a'.repeat(5000), 'utf8').toString('base64'));
  await send('https://example.com/exact', Buffer.from('b'.repeat(4096), 'utf8').toString('base64'));
  // 2047 two-byte characters plus one three-byte one: the 4096-byte cut lands
  // inside the last character and must back off to a complete UTF-8 boundary.
  await send('https://example.com/utf8', Buffer.from('é'.repeat(2047) + '€', 'utf8').toString('base64'));
  await send('https://example.com/binary', Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64'));
  await send('https://example.com/big-binary', Buffer.alloc(5000, 0xff).toString('base64'));
  await send('https://example.com/empty', null);

  const log = table.getRequestLog();
  assert.equal(log.length, 6);

  const long = log[0]!;
  assert.equal(long.requestBody, 'a'.repeat(4096));
  assert.equal(long.requestBodyTruncated, true);
  assert.equal(long.requestBodyIsBinary, undefined);

  const exact = log[1]!;
  assert.equal(exact.requestBody, 'b'.repeat(4096));
  assert.equal(exact.requestBodyTruncated, undefined);

  const boundary = log[2]!;
  assert.equal(boundary.requestBody, 'é'.repeat(2047));
  assert.equal(boundary.requestBodyTruncated, true);

  const binary = log[3]!;
  assert.equal(binary.requestBodyIsBinary, true);
  assert.equal(binary.requestBody, undefined);

  // Binary bodies are only flagged, whatever their size.
  const bigBinary = log[4]!;
  assert.equal(bigBinary.requestBodyIsBinary, true);
  assert.equal(bigBinary.requestBody, undefined);
  assert.equal(bigBinary.requestBodyTruncated, undefined);

  const empty = log[5]!;
  assert.equal(empty.requestBody, undefined);
  assert.equal(empty.requestBodyIsBinary, undefined);
});

test('response bodies are flagged binary or truncated like request bodies', async () => {
  const table = new RouteTable();
  table.route('**/binary', async (route) => {
    await route.fulfill({ body: 'x', contentType: 'application/octet-stream' });
  });
  table.route('**/huge', async (route) => {
    await route.fulfill({ body: 'y'.repeat(5000), contentType: 'text/plain; charset=utf-8' });
  });
  await table.intercept(request('https://example.com/binary'));
  await table.intercept(request('https://example.com/huge'));

  const log = table.getRequestLog();
  assert.equal(log[0]!.responseBodyIsBinary, true);
  assert.equal(log[0]!.responseBody, undefined);
  assert.equal(log[1]!.responseBody, 'y'.repeat(4096));
  assert.equal(log[1]!.responseBodyTruncated, true);
});

test('getRequestLog returns a snapshot the caller cannot corrupt', async () => {
  const table = new RouteTable();
  table.route('**/api/quote', async (route) => {
    await route.fulfill({ json: { ok: true } });
  });
  await table.intercept(request('https://example.com/api/quote'));

  const snapshot = table.getRequestLog();
  assert.equal(snapshot.length, 1);
  snapshot.splice(0);
  const entry = table.getRequestLog()[0]!;
  (entry as { mocked: boolean }).mocked = false;
  (entry.requestHeaders as Record<string, string>)['x-injected'] = '1';
  if (entry.responseHeaders) (entry.responseHeaders as Record<string, string>)['x-injected'] = '1';

  const fresh = table.getRequestLog();
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0]!.mocked, true);
  assert.equal('x-injected' in fresh[0]!.requestHeaders, false);
  assert.equal(fresh[0]!.responseHeaders?.['x-injected'], undefined);
});

test('the log keeps at most 2000 entries, drops the oldest, and warns once', async () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...data: unknown[]) => warnings.push(data.join(' '));
  try {
    const table = new RouteTable();
    for (let i = 0; i <= 2000; i++) {
      await table.intercept(request(`https://example.com/api/${i}`));
    }
    const log = table.getRequestLog();
    assert.equal(log.length, 2000);
    assert.equal(log[0]!.url, 'https://example.com/api/1');
    assert.equal(log[1999]!.url, 'https://example.com/api/2000');
    assert.equal(warnings.length, 1);
  } finally {
    console.warn = originalWarn;
  }
});
