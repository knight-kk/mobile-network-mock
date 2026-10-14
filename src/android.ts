import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { AndroidMockError } from './errors.ts';

const exec = promisify(execFile);

export interface AdbExec {
  /** Runs adb. `serial` adds `-s` for device commands; listing devices omits it. */
  run(args: string[], options?: { serial?: string; allowFail?: boolean }): Promise<string>;
}

export function resolveAdbBin(explicit?: string): string {
  if (explicit) return explicit;
  if (process.env.ADB) return process.env.ADB;
  return 'adb';
}

export function createAdb(bin = resolveAdbBin()): AdbExec {
  return {
    async run(args, options) {
      const full = options?.serial ? ['-s', options.serial, ...args] : args;
      try {
        const { stdout } = await exec(bin, full, {
          encoding: 'utf8',
          timeout: 30_000,
          maxBuffer: 4 * 1024 * 1024,
        });
        return stdout;
      } catch (error) {
        const failed = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: string | number };
        if (options?.allowFail) return `${failed.stdout ?? ''}${failed.stderr ?? ''}`;
        const detail = (failed.stderr || failed.stdout || failed.message || 'adb failed').trim();
        throw new AndroidMockError(`adb ${full.join(' ')} failed: ${detail}`);
      }
    },
  };
}

/** Serials in the `device` state. Offline and unauthorized rows are left out. */
export function deviceSerials(adbDevicesOutput: string): string[] {
  const serials: string[] = [];
  for (const line of adbDevicesOutput.split('\n')) {
    const match = /^(\S+)\s+device(?:\s|$)/.exec(line.trim());
    if (match) serials.push(match[1]!);
  }
  return serials;
}

export async function resolveSerial(adb: AdbExec, explicit?: string): Promise<string> {
  if (explicit) return explicit;
  if (process.env.ANDROID_SERIAL) return process.env.ANDROID_SERIAL;
  const listed = deviceSerials(await adb.run(['devices']));
  if (listed.length === 1) return listed[0]!;
  if (listed.length === 0) {
    throw new AndroidMockError('no Android device is connected. Boot an emulator, or pass a serial.');
  }
  throw new AndroidMockError(
    `more than one Android device is connected (${listed.join(', ')}). Set ANDROID_SERIAL or pass serial.`,
  );
}

export function isEmulator(serial: string, qemuProps: string): boolean {
  return qemuProps.split(/\s+/).includes('1') || serial.startsWith('emulator-');
}

/**
 * Emulators reach the host loopback as 10.0.2.2. A physical device uses
 * `adb reverse`, so its proxy host is its own loopback.
 */
export function proxyHost(emulator: boolean): { host: string; reverse: boolean } {
  return emulator ? { host: '10.0.2.2', reverse: false } : { host: '127.0.0.1', reverse: true };
}

/** `settings` arguments that point the device at the proxy, excluding loopback targets. */
export function proxySettingArgs(host: string, port: number): string[][] {
  const endpoint = `${host}:${port}`;
  return [
    ['settings', 'put', 'global', 'http_proxy', endpoint],
    ['settings', 'put', 'global', 'global_http_proxy_host', host],
    ['settings', 'put', 'global', 'global_http_proxy_port', String(port)],
    ['settings', 'put', 'global', 'global_http_proxy_exclusion_list', 'localhost,127.0.0.1'],
  ];
}

export function clearProxySettingArgs(): string[][] {
  return [
    ['settings', 'put', 'global', 'http_proxy', ':0'],
    ['settings', 'delete', 'global', 'http_proxy'],
    ['settings', 'delete', 'global', 'global_http_proxy_host'],
    ['settings', 'delete', 'global', 'global_http_proxy_port'],
    ['settings', 'delete', 'global', 'global_http_proxy_exclusion_list'],
  ];
}

/**
 * The library only mocks traffic; it never installs certificates. This is the
 * one-time guidance `prepareDevice` prints so the device trusts the proxy.
 */
export function certInstallGuide(certPath: string, serial?: string): string {
  const push = serial ? `adb -s ${serial} push` : 'adb push';
  return [
    'mobile-network-mock does not install certificates. Trust the mitmproxy CA once:',
    `  1. With the proxy running, open http://mitm.it on the device and install the Android certificate; or`,
    `     ${push} ${certPath} /sdcard/mitmproxy-ca.crt, then Settings > Security > Install a certificate > CA certificate.`,
    '  2. Android 7+ (API 24+) apps ignore user CAs unless the app opts in (networkSecurityConfig, usual in debug builds);',
    '     certificate pinning must be off in the build under test.',
    'If mock routes are not being applied, check that this certificate is installed and trusted.',
  ].join('\n');
}

export interface PreparedProxy {
  readonly serial: string;
  readonly host: string;
  readonly port: number;
  readonly reverse: boolean;
  /** Path of the mitmproxy CA the device has to trust. */
  readonly certPath: string;
  /** One-time certificate install steps. Also printed by `prepareDevice`. */
  readonly certHelp: string;
  clear(): Promise<void>;
}

/**
 * Points the device at `127.0.0.1:port` on the host. No root needed:
 * `settings put global http_proxy` and `adb reverse` work on production
 * images. The mitmproxy CA is not installed here — trusting it is a one-time
 * manual step described by the printed guidance and `certHelp`.
 *
 * Safe to call again: the proxy settings are rewritten.
 */
export async function prepareDevice(
  adb: AdbExec,
  options: { serial?: string; certPath: string; port: number },
): Promise<PreparedProxy> {
  const serial = await resolveSerial(adb, options.serial);
  const qemu = await adb.run(['shell', 'getprop', 'ro.kernel.qemu'], { serial, allowFail: true });
  const boot = await adb.run(['shell', 'getprop', 'ro.boot.qemu'], { serial, allowFail: true });
  const emulator = isEmulator(serial, `${qemu}${boot}`);
  const { host, reverse } = proxyHost(emulator);
  const clear = () => clearDevice(adb, serial, options.port, reverse);
  try {
    if (reverse) await adb.run(['reverse', `tcp:${options.port}`, `tcp:${options.port}`], { serial });

    for (const args of proxySettingArgs(host, options.port)) {
      await adb.run(['shell', ...args], { serial });
    }
  } catch (error) {
    await clear().catch(() => undefined);
    throw error;
  }

  const certHelp = certInstallGuide(options.certPath, serial);
  console.warn(`[mobile-network-mock] certificate guidance for ${serial}:\n${certHelp}\n`);

  return { serial, host, port: options.port, reverse, certPath: options.certPath, certHelp, clear };
}

async function clearDevice(adb: AdbExec, serial: string, port: number, reverse: boolean): Promise<void> {
  for (const args of clearProxySettingArgs()) {
    await adb.run(['shell', ...args], { serial, allowFail: true });
  }
  if (reverse) await adb.run(['reverse', '--remove', `tcp:${port}`], { serial, allowFail: true });
}
