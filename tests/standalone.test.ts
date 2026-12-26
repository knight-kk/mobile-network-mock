import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { startProxy } from '../src/standalone.ts';

const exec = promisify(execFile);

test('standalone session.createNetwork routes requests, records logs, and closes cleanly', async (t) => {
  const mitmdump = process.env.E2E_MITMDUMP ?? 'mitmdump';
  try {
    await exec(mitmdump, ['--version'], { timeout: 10_000 });
  } catch {
    t.skip(`mitmdump is not installed (${mitmdump})`);
    return;
  }

  const session = await startProxy({ mitmdump, cwd: process.cwd() });
  const network = session.createNetwork({ interactive: false });
  try {
    await network.route('https://127.0.0.1/api/standalone', async (route) => {
      await route.fulfill({ json: { ok: true } });
    });

    const result = await exec(
      'curl',
      [
        '--silent',
        '--show-error',
        '--proxy',
        `http://127.0.0.1:${session.port}`,
        '--noproxy',
        '',
        '--cacert',
        session.certPath,
        '--max-time',
        '15',
        'https://127.0.0.1/api/standalone',
      ],
      { encoding: 'utf8', timeout: 20_000 },
    );
    assert.equal(result.stdout, '{"ok":true}');

    const log = network.getRequestLog();
    assert.equal(log.length, 1);
    assert.equal(log[0]!.mocked, true);
    assert.equal(log[0]!.status, 200);

    await network.close();
    // Idempotent second close.
    await network.close();
  } finally {
    await network.close().catch(() => undefined);
    await session.stop();
  }
});
