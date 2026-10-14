import { createInterface } from 'node:readline';

import type { AdbExec } from './android.ts';
import type { ControlServer } from './control.ts';
import { asError, MobileMockError } from './errors.ts';
import type { AndroidNetwork } from './types.ts';

/** Prompts need a human at a terminal; CI and piped runs degrade to plain errors. */
export function interactiveDefault(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY && !process.env.CI);
}

/**
 * Resolves when the user presses Enter, or after `timeoutMs` so an unattended
 * run still finishes. Without a TTY it resolves immediately.
 */
export function promptContinue(message: string, timeoutMs = 120_000): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return Promise.resolve();
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    rl.question(`${message} `, finish);
  });
}

export interface CertAssistDeps {
  readonly adb: AdbExec;
  readonly serial: string;
  readonly certPath: string;
  readonly control: ControlServer;
}

/**
 * Wraps `waitForResponse` with a human in the loop: when the wait times out
 * and the proxy saw the device reject its certificate, open `http://mitm.it`
 * on the device, wait for the user to install the CA and press Enter, then
 * fail the assertion so the test can be rerun with traffic flowing.
 */
export function withCertAssist(network: AndroidNetwork, deps: CertAssistDeps): AndroidNetwork {
  return {
    ...network,
    async waitForResponse(pattern: string | RegExp, options?: { timeout?: number }) {
      try {
        return await network.waitForResponse(pattern, options);
      } catch (error) {
        if (!needsCertAssist(error, deps.control)) throw error;
        console.error(`[mobile-network-mock] ${asError(error).message}`);
        console.error(
          `[mobile-network-mock] opening http://mitm.it on ${deps.serial}. Install the certificate there ` +
            `(CA file: ${deps.certPath}), then press Enter. The test rerun will route through the proxy.`,
        );
        await deps.adb.run(
          ['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', 'http://mitm.it'],
          { serial: deps.serial, allowFail: true },
        );
        await promptContinue('Certificate installed — press Enter to continue:');
        throw error;
      }
    },
  };
}

function needsCertAssist(error: unknown, control: ControlServer): boolean {
  return (
    error instanceof MobileMockError &&
    error.message.includes('waitForResponse timed out') &&
    control.recentTlsFailures().length > 0
  );
}
