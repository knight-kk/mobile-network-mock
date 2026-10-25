import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { startProxy } from '../src/proxy.ts';
import { RouteTable } from '../src/router.ts';

const exec = promisify(execFile);

test('mitmdump fulfills a route and continues the rest', async (t) => {
  const mitmdump = process.env.E2E_MITMDUMP ?? 'mitmdump';
  try {
    await exec(mitmdump, ['--version'], { timeout: 10_000 });
  } catch {
    t.skip(`mitmdump is not installed (${mitmdump})`);
    return;
  }

  const upstream = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('from-upstream');
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const session = await startProxy({ mitmdump, cwd: process.cwd() });
  const routes = new RouteTable();
  routes.route('https://127.0.0.1/api/quote', async (route) => {
    await route.fulfill({ json: { cents: 4200 }, status: 201 });
  });
  session.control.activate(routes);
  try {
    const fulfilled = await exec(
      'curl',
      [
        '--silent',
        '--show-error',
        '--proxy',
        `http://127.0.0.1:${session.port}`,
        // The machine's own NO_PROXY would make curl skip the proxy.
        '--noproxy',
        '',
        '--cacert',
        session.certPath,
        '--max-time',
        '15',
        'https://127.0.0.1/api/quote',
      ],
      { encoding: 'utf8', timeout: 20_000 },
    );
    assert.equal(fulfilled.stdout, '{"cents":4200}');

    const continued = await exec(
      'curl',
      [
        '--silent',
        '--show-error',
        '--proxy',
        `http://127.0.0.1:${session.port}`,
        // The machine's own NO_PROXY would make curl skip the proxy.
        '--noproxy',
        '',
        '--max-time',
        '15',
        `http://127.0.0.1:${upstreamPort}/health`,
      ],
      { encoding: 'utf8', timeout: 20_000 },
    );
    assert.equal(continued.stdout, 'from-upstream');
  } finally {
    session.control.deactivate(routes);
    await session.stop();
    await new Promise<void>((resolve, reject) => upstream.close((error) => (error ? reject(error) : resolve())));
  }
});
