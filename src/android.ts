import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { AndroidMockError } from './errors.ts';
import { canConnect } from './net.ts';

const exec = promisify(execFile);

/** Cleanup calls talk to a device that may be gone; they must not hang. */
const CLEANUP_TIMEOUT_MS = 3_000;

export interface AdbExec {
  /** Runs adb. `serial` adds `-s` for device commands; listing devices omits it. */
  run(
    args: string[],
    options?: { serial?: string; allowFail?: boolean; timeoutMs?: number },
  ): Promise<string>;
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
          timeout: options?.timeoutMs ?? 30_000,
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

/** Online device entry parsed from `adb devices` or `adb devices -l`. */
export interface AdbDeviceInfo {
  /** adb serial (USB serial, `ip:port`, or wireless TLS serial). */
  readonly serial: string;
  /** Device model name from `model:<name>`, when present in `adb devices -l`. */
  readonly model?: string;
}

/** Parses online rows (`device` state only) from `adb devices` or `adb devices -l`. */
export function parseAdbDevices(adbDevicesOutput: string): AdbDeviceInfo[] {
  const devices: AdbDeviceInfo[] = [];
  for (const rawLine of adbDevicesOutput.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('List of devices')) continue;
    const match = /^(\S+)\s+device(?:\s+(.*))?$/.exec(line);
    if (!match) continue;
    const serial = match[1]!;
    const attrs = match[2] ?? '';
    const model = /\bmodel:(\S+)/.exec(attrs)?.[1];
    devices.push(model ? { serial, model } : { serial });
  }
  return devices;
}

/** Serials in the `device` state. Offline and unauthorized rows are left out. */
export function deviceSerials(adbDevicesOutput: string): string[] {
  return parseAdbDevices(adbDevicesOutput).map((device) => device.serial);
}

function formatDeviceList(devices: readonly AdbDeviceInfo[]): string {
  return devices.map((device) => (device.model ? `${device.serial} (${device.model})` : device.serial)).join(', ');
}

export async function resolveSerial(adb: AdbExec, explicit?: string, device?: string): Promise<string> {
  const wantedSerial = explicit?.trim() || process.env.ANDROID_SERIAL?.trim();
  if (wantedSerial) return wantedSerial;

  const listed = parseAdbDevices(await adb.run(['devices', '-l']));
  const wantedDevice = device?.trim() || process.env.E2E_ANDROID_DEVICE?.trim();
  if (wantedDevice) {
    const matched = listed.filter((entry) => entry.model === wantedDevice);
    if (matched.length === 1) return matched[0]!.serial;
    if (matched.length > 1) {
      throw new AndroidMockError(
        `more than one Android device matches model "${wantedDevice}" (${matched.map((entry) => entry.serial).join(', ')}). ` +
          'Set ANDROID_SERIAL or pass serial.',
      );
    }
    const available = listed.length > 0 ? ` Connected: ${formatDeviceList(listed)}.` : ' No Android device is connected.';
    throw new AndroidMockError(
      `no Android device matches model "${wantedDevice}". Check \`adb devices -l\` for the model field.${available}`,
    );
  }

  if (listed.length === 1) return listed[0]!.serial;
  if (listed.length === 0) {
    throw new AndroidMockError('no Android device is connected. Boot an emulator, or pass a serial.');
  }
  throw new AndroidMockError(
    `more than one Android device is connected (${formatDeviceList(listed)}). ` +
      'Set ANDROID_SERIAL or E2E_ANDROID_DEVICE, or pass serial/device.',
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

/** One `adb reverse` tunnel: the port the device listens on and the host port it reaches. */
export interface ReverseTunnel {
  readonly devicePort: number;
  readonly hostPort: number;
}

/** The device's global proxy settings, read back from the device. */
export interface DeviceProxyState {
  readonly serial: string;
  /** Raw `http_proxy` value, `null` when the device has no proxy. */
  readonly httpProxy: string | null;
  readonly host: string | null;
  readonly port: number | null;
  readonly exclusionList: string | null;
  readonly reverseTunnels: readonly ReverseTunnel[];
}

/** The part of the state that can be written back to the device. */
export interface DeviceProxySettings {
  readonly httpProxy: string | null;
  readonly host: string | null;
  readonly port: number | null;
  readonly exclusionList: string | null;
}

const UNSET_VALUES = new Set(['', 'null', ':0', 'undefined', 'none']);

function normalizeSetting(raw: string | undefined): string | null {
  const value = (raw ?? '').trim();
  if (!value || UNSET_VALUES.has(value.toLowerCase())) return null;
  return value;
}

/** Splits `host:port`, including bracketed IPv6 hosts. */
export function parseProxyEndpoint(value: string | null): { host: string; port: number } | null {
  if (!value) return null;
  const match = /^(.*):(\d+)$/.exec(value.trim());
  if (!match) return null;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port <= 0) return null;
  return { host: match[1]!, port };
}

export function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return value === 'localhost' || value === '::1' || value.startsWith('127.');
}

/** Reads the `adb reverse` tunnels of a device. */
export function parseReverseTunnels(output: string): ReverseTunnel[] {
  const tunnels: ReverseTunnel[] = [];
  for (const line of output.split('\n')) {
    const ports = [...line.matchAll(/tcp:(\d+)/g)].map((match) => Number(match[1]));
    if (ports.length >= 2) tunnels.push({ devicePort: ports[0]!, hostPort: ports[1]! });
  }
  return tunnels;
}

/**
 * The device's proxy state, so a caller can check it instead of assuming the
 * process that installed it is still alive.
 */
export async function readDeviceProxyState(adb: AdbExec, serial: string): Promise<DeviceProxyState> {
  const [proxy, host, port, exclusion, reverse] = await Promise.all([
    adb.run(['shell', 'settings', 'get', 'global', 'http_proxy'], { serial, allowFail: true }),
    adb.run(['shell', 'settings', 'get', 'global', 'global_http_proxy_host'], { serial, allowFail: true }),
    adb.run(['shell', 'settings', 'get', 'global', 'global_http_proxy_port'], { serial, allowFail: true }),
    adb.run(['shell', 'settings', 'get', 'global', 'global_http_proxy_exclusion_list'], {
      serial,
      allowFail: true,
    }),
    adb.run(['reverse', '--list'], { serial, allowFail: true }),
  ]);

  const httpProxy = normalizeSetting(proxy);
  const endpoint = parseProxyEndpoint(httpProxy);
  const parsedPort = Number(normalizeSetting(port) ?? '');
  return {
    serial,
    httpProxy,
    host: normalizeSetting(host) ?? endpoint?.host ?? null,
    port: Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : endpoint?.port ?? null,
    exclusionList: normalizeSetting(exclusion),
    reverseTunnels: parseReverseTunnels(reverse),
  };
}

/** True when something listens on the port the device would reach. */
export type HostPortProbe = (port: number) => Promise<boolean>;

const defaultProbe: HostPortProbe = (port) => canConnect(port);

export interface ProxyHealth {
  /** The proxy the device points at, `null` when it has none. */
  readonly endpoint: { host: string; port: number } | null;
  /** True when the device points at a loopback proxy nobody listens on. */
  readonly stale: boolean;
  /** Why the proxy is or is not stale. */
  readonly reason: string;
}

/**
 * Decides whether the proxy the device carries is a leftover.
 *
 * The check that matters is connectivity: a device pointing at a loopback
 * port that nobody listens on sends every request into a black hole. A port
 * that answers means a proxy is still running, so the setting is not stale
 * and is left alone.
 */
export async function inspectProxyHealth(
  state: DeviceProxyState,
  probe: HostPortProbe = defaultProbe,
): Promise<ProxyHealth> {
  const endpoint = parseProxyEndpoint(state.httpProxy);
  if (!endpoint) {
    return { endpoint: null, stale: false, reason: 'the device has no global proxy set' };
  }
  if (!isLoopbackHost(endpoint.host)) {
    return {
      endpoint,
      stale: false,
      reason: `the device points at ${endpoint.host}:${endpoint.port}, outside this machine`,
    };
  }
  const alive = await probe(endpoint.port);
  return alive
    ? {
        endpoint,
        stale: false,
        reason: `the device points at ${endpoint.host}:${endpoint.port} and something is listening there`,
      }
    : {
        endpoint,
        stale: true,
        reason:
          `the device points at ${endpoint.host}:${endpoint.port} but nothing listens there, ` +
          'so its traffic goes nowhere',
      };
}

export interface ClearDeviceProxyOptions {
  /** The proxy port this session created; its tunnel is removed explicitly. */
  readonly port?: number;
  /** Also drop reverse tunnels that point at a dead host port. Default: true. */
  readonly sweepDeadTunnels?: boolean;
  /** Liveness probe, injected by tests. */
  readonly probe?: HostPortProbe;
}

/**
 * Removes the device-wide proxy and the tunnels this library created.
 *
 * The settings live in the device's global state, so they survive the
 * process. Clearing them is the difference between a phone that is online
 * and one that points at a dead port.
 */
export async function clearDeviceProxy(
  adb: AdbExec,
  serial: string,
  options: ClearDeviceProxyOptions = {},
): Promise<void> {
  for (const args of clearProxySettingArgs()) {
    await adb.run(['shell', ...args], { serial, allowFail: true, timeoutMs: CLEANUP_TIMEOUT_MS });
  }
  if (options.port !== undefined) {
    await adb.run(['reverse', '--remove', `tcp:${options.port}`], {
      serial,
      allowFail: true,
      timeoutMs: CLEANUP_TIMEOUT_MS,
    });
  }
  if (options.sweepDeadTunnels !== false) {
    await sweepDeadTunnels(adb, serial, options.probe ?? defaultProbe, options.port);
  }
}

/**
 * Drops the tunnels left behind by earlier runs.
 *
 * Only tunnels whose host port is dead go: a tunnel to a port nobody listens
 * on cannot forward anything, while a live tunnel may belong to another tool
 * and is left untouched.
 */
async function sweepDeadTunnels(
  adb: AdbExec,
  serial: string,
  probe: HostPortProbe,
  skipPort?: number,
): Promise<void> {
  const listed = await adb.run(['reverse', '--list'], { serial, allowFail: true, timeoutMs: CLEANUP_TIMEOUT_MS });
  for (const tunnel of parseReverseTunnels(listed)) {
    if (tunnel.devicePort !== tunnel.hostPort) continue;
    if (tunnel.devicePort === skipPort) continue;
    if (await probe(tunnel.hostPort)) continue;
    await adb.run(['reverse', '--remove', `tcp:${tunnel.devicePort}`], {
      serial,
      allowFail: true,
      timeoutMs: CLEANUP_TIMEOUT_MS,
    });
  }
}

/** Writes a previously read proxy configuration back to the device. */
export async function restoreDeviceProxy(
  adb: AdbExec,
  serial: string,
  previous: DeviceProxySettings,
): Promise<void> {
  if (!previous.httpProxy) {
    await clearDeviceProxy(adb, serial, { sweepDeadTunnels: false });
    return;
  }
  const put = async (key: string, value: string): Promise<void> => {
    await adb.run(['shell', 'settings', 'put', 'global', key, value], {
      serial,
      timeoutMs: CLEANUP_TIMEOUT_MS,
    });
  };
  const drop = async (key: string): Promise<void> => {
    await adb.run(['shell', 'settings', 'delete', 'global', key], {
      serial,
      allowFail: true,
      timeoutMs: CLEANUP_TIMEOUT_MS,
    });
  };
  await put('http_proxy', previous.httpProxy);
  if (previous.host) await put('global_http_proxy_host', previous.host);
  else await drop('global_http_proxy_host');
  if (previous.port) await put('global_http_proxy_port', String(previous.port));
  else await drop('global_http_proxy_port');
  if (previous.exclusionList) await put('global_http_proxy_exclusion_list', previous.exclusionList);
  else await drop('global_http_proxy_exclusion_list');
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
  /** The proxy the device carried before this session took over. */
  readonly previousProxy: DeviceProxySettings | null;
  /** Removes the proxy this session installed. */
  clear(): Promise<void>;
  /** Puts the device back to the proxy it had before this session. */
  restore(): Promise<void>;
}

export interface PrepareDeviceOptions {
  readonly serial?: string;
  /** Device model name (from `adb devices -l` `model:`). Default: `E2E_ANDROID_DEVICE`. */
  readonly device?: string;
  readonly certPath: string;
  readonly port: number;
  /**
   * Clear a proxy left behind by an earlier run before taking over.
   * Default: true.
   */
  readonly healStaleProxy?: boolean;
  /** Liveness probe, injected by tests. */
  readonly probe?: HostPortProbe;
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
  options: PrepareDeviceOptions,
): Promise<PreparedProxy> {
  const serial = await resolveSerial(adb, options.serial, options.device);
  const qemu = await adb.run(['shell', 'getprop', 'ro.kernel.qemu'], { serial, allowFail: true });
  const boot = await adb.run(['shell', 'getprop', 'ro.boot.qemu'], { serial, allowFail: true });
  const emulator = isEmulator(serial, `${qemu}${boot}`);
  const { host, reverse } = proxyHost(emulator);

  const before = await readDeviceProxyState(adb, serial);
  const probe = options.probe ?? defaultProbe;
  const health = await inspectProxyHealth(before, probe);
  const ours = { host, port: options.port };
  const alreadyOurs =
    health.endpoint?.host === ours.host && health.endpoint?.port === ours.port;
  if (health.stale) {
    if (options.healStaleProxy !== false) {
      console.warn(
        `[mobile-network-mock] ${serial} still points at ${health.endpoint?.host}:${health.endpoint?.port} ` +
          'from an earlier run and nothing listens there. Clearing it so the device is online again.',
      );
      await clearDeviceProxy(adb, serial, { probe });
    }
  } else if (health.endpoint && !alreadyOurs) {
    console.warn(
      `[mobile-network-mock] ${serial} already uses the proxy ${health.endpoint.host}:${health.endpoint.port}. ` +
        'This session replaces it; call restoreDeviceProxy() to put the old one back.',
    );
  }

  const clear = () => clearDeviceProxy(adb, serial, { port: options.port });
  const restore = () => restoreDeviceProxy(adb, serial, before);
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

  return {
    serial,
    host,
    port: options.port,
    reverse,
    certPath: options.certPath,
    certHelp,
    previousProxy: {
      httpProxy: before.httpProxy,
      host: before.host,
      port: before.port,
      exclusionList: before.exclusionList,
    },
    clear,
    restore,
  };
}

/** Reads the proxy state of a device without changing anything. */
export async function inspectDeviceProxy(
  serial?: string,
  adb: AdbExec = createAdb(),
  device?: string,
): Promise<DeviceProxyState> {
  const target = await resolveSerial(adb, serial, device);
  return readDeviceProxyState(adb, target);
}

/**
 * Removes a device-wide proxy and the tunnels this library created.
 *
 * Also removes the active loopback reverse tunnel referenced by the device's
 * current `http_proxy` setting, even if the proxy process is still listening.
 */
export async function resetDeviceProxy(
  serial?: string,
  adb: AdbExec = createAdb(),
  device?: string,
): Promise<void> {
  const target = await resolveSerial(adb, serial, device);
  const state = await readDeviceProxyState(adb, target);
  const endpoint = parseProxyEndpoint(state.httpProxy);
  const port = endpoint && isLoopbackHost(endpoint.host) ? endpoint.port : undefined;
  await clearDeviceProxy(adb, target, { port });
}
