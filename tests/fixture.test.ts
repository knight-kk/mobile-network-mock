import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createMobileTest, mobileNetwork, stopProxy } from '../src/index.ts';

test('mobileNetwork rejects non-android platforms with roadmap note', async () => {
  await assert.rejects(
    () => mobileNetwork({ platform: 'ios' }, async () => undefined),
    /currently supports Android only.*roadmap.*ios/,
  );
});

test('stopProxy is safe when no session is active', async () => {
  await stopProxy();
  await stopProxy();
});

test('createMobileTest returns an extendable test object', () => {
  const customTest = createMobileTest({ responseTimeout: 5_000 });
  assert.equal(typeof customTest, 'function');
  assert.equal(typeof customTest.extend, 'function');
  assert.equal(typeof customTest.describe, 'function');
});
