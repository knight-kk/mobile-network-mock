import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ControlServer } from '../src/control.ts';
import { RouteTable } from '../src/router.ts';

test('the control plane fulfills a matching route and continues the rest', async () => {
  const control = new ControlServer();
  const port = await control.listen();
  const table = new RouteTable();
  table.route('**/api/quote', async (route) => {
    await route.fulfill({ json: { cents: 4200 } });
  });
  control.activate(table);
  try {
    const fulfilled = await post(port, '/intercept', {
      url: 'https://example.com/api/quote',
      method: 'GET',
      headers: {},
      body: null,
    });
    assert.equal(fulfilled.status, 200);
    const decision = fulfilled.json as { action: string; body: string };
    assert.equal(decision.action, 'fulfill');
    assert.equal(Buffer.from(decision.body, 'base64').toString('utf8'), '{"cents":4200}');

    const passed = await post(port, '/intercept', {
      url: 'https://example.com/other',
      method: 'GET',
      headers: {},
      body: null,
    });
    assert.deepEqual(passed.json, { action: 'continue' });

    control.deactivate(table);
    const inactive = await post(port, '/intercept', {
      url: 'https://example.com/api/quote',
      method: 'GET',
      headers: {},
      body: null,
    });
    assert.deepEqual(inactive.json, { action: 'continue' });
  } finally {
    await control.close();
  }
});

async function post(port: number, pathname: string, body: unknown): Promise<{ status: number; json: unknown }> {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, json: text.length === 0 ? null : JSON.parse(text) };
}
