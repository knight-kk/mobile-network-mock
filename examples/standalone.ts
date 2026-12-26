/**
 * Example: standalone usage with zero `@e2e-dev/mobile` dependency.
 * Works with Appium, Maestro, adb scripts, or any Node.js test runner.
 */
import { startProxy } from 'mobile-network-mock/standalone';

const session = await startProxy({
  device: process.env.E2E_ANDROID_DEVICE,
  saveStreamFile: '.e2e/logs/standalone.flow',
});

try {
  const prepared = await session.prepareDevice();
  console.log(`Proxy listening on 127.0.0.1:${session.port} for ${prepared.serial}`);

  const network = session.createNetwork({ interactive: false });
  try {
    await network.route('**/api/quote', async (route) => {
      await route.fulfill({ status: 200, json: { cents: 4200 } });
    });

    const response = await network.waitForResponse('**/api/quote', { timeout: 15_000 });
    console.log('Observed response:', response.status, await response.json());
    console.log('Request log count:', network.getRequestLog().length);
  } finally {
    await network.close();
  }
} finally {
  await session.stop();
}
