/**
 * Example: using `mobile-network-mock` with `@e2e-dev/mobile` (`createMobileTest`),
 * request log export (`onRequestLog`), and built-in body parsers.
 */
import { writeFile } from 'node:fs/promises';
import { createMobileTest, parseFormUrlEncoded, parseMultipart } from 'mobile-network-mock';
import { expect } from 'e2e';

export const test = createMobileTest({
  device: process.env.E2E_ANDROID_DEVICE,
  async onRequestLog(entries, { startedAt, finishedAt }) {
    try {
      await writeFile(
        '.e2e/request-log.json',
        JSON.stringify({ startedAt, finishedAt, entries }, null, 2),
      );
    } catch (error) {
      console.warn('failed to save request log:', error);
    }
  },
});

test('checkout shows mocked balance', { platforms: ['android'] }, async ({ app, screen, network }) => {
  await network.route('**/api/user/balance', async (route) => {
    await route.fulfill({ status: 200, json: { balance: 999, currency: 'USD' } });
  });

  await network.route('**/api/upload', async (route) => {
    const parts = parseMultipart(route.request);
    const meta = parts.find((part) => part.name === 'data')?.text();
    console.log('uploaded parts:', parts.length, meta);
    await route.fulfill({ status: 200, json: { ok: true } });
  });

  await network.route('**/api/submit', async (route) => {
    const form = parseFormUrlEncoded(route.request);
    console.log('form payload:', form);
    await route.fulfill({ status: 200, json: { ok: true } });
  });

  await app.open();
  await expect(screen.getByText('$999.00')).toBeVisible();
});
