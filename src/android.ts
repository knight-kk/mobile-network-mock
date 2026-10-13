import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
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
 * Installs the mitmproxy CA into the system trust store of a rooted device.
 *
 * Android 7+ apps ignore user CAs. Android 14 keeps the store in an APEX
 * mount that is private to each process, so a tmpfs copy is bind-mounted
 * into zygote (new apps inherit it) and into apps that are already running.
 * The mount is memory-only and disappears on reboot. Google Play images
 * refuse `adb root`; use a userdebug / Google APIs image.
 */
export function certInjectScript(): string {
  return `#!/system/bin/sh
set -eu
CERT_SRC="$1"
CERT_NAME=$(basename "$CERT_SRC")
if [ ! -f "$CERT_SRC" ]; then
  echo "certificate missing: $CERT_SRC" >&2
  exit 1
fi

unmount_all() {
  for _ in 1 2 3 4 5 6 7 8; do
    umount -l "$1" 2>/dev/null || return 0
  done
}

unmount_all /apex/com.android.conscrypt/cacerts || true
unmount_all /system/etc/security/cacerts || true

COPY=/data/local/tmp/e2e-ca-copy
mkdir -p "$COPY"
chmod 700 "$COPY"
rm -rf "$COPY"/*

if [ -d /apex/com.android.conscrypt/cacerts ]; then
  cp /apex/com.android.conscrypt/cacerts/* "$COPY"/
else
  cp /system/etc/security/cacerts/* "$COPY"/
fi

mount -t tmpfs tmpfs /system/etc/security/cacerts
cp "$COPY"/* /system/etc/security/cacerts/
cp "$CERT_SRC" "/system/etc/security/cacerts/$CERT_NAME"
chown root:root /system/etc/security/cacerts/*
chmod 644 /system/etc/security/cacerts/*
chcon u:object_r:system_file:s0 /system/etc/security/cacerts/ || true
chcon u:object_r:system_file:s0 /system/etc/security/cacerts/* || true

if [ -d /apex/com.android.conscrypt/cacerts ]; then
  if ! command -v nsenter >/dev/null 2>&1; then
    echo E2E_CA_NO_NSENTER >&2
    exit 1
  fi
  # toybox nsenter takes -t pid -m. util-linux accepts the same flags.
  REBIND='for _ in 1 2 3 4 5 6 7 8; do umount -l /apex/com.android.conscrypt/cacerts 2>/dev/null || break; done; mount --bind /system/etc/security/cacerts /apex/com.android.conscrypt/cacerts'
  sh -c "$REBIND"
  ZYGOTE_PID=$(pidof zygote || true)
  ZYGOTE64_PID=$(pidof zygote64 || true)
  for Z_PID in $ZYGOTE_PID $ZYGOTE64_PID; do
    if [ -n "$Z_PID" ]; then
      nsenter -t "$Z_PID" -m sh -c "$REBIND"
    fi
  done
  APP_PIDS=$(echo $ZYGOTE_PID $ZYGOTE64_PID | xargs -n1 ps -o PID -P 2>/dev/null | grep -v PID || true)
  for PID in $APP_PIDS; do
    nsenter -t "$PID" -m sh -c "$REBIND" || true
  done
fi

rm -rf "$COPY"
if [ -f "/apex/com.android.conscrypt/cacerts/$CERT_NAME" ] || [ -f "/system/etc/security/cacerts/$CERT_NAME" ]; then
  echo E2E_CA_VISIBLE
else
  echo E2E_CA_MISSING >&2
  exit 1
fi
`;
}

export async function androidCertFile(certPath: string): Promise<{ hash: string; bytes: Buffer }> {
  let stdout: string;
  try {
    const result = await exec('openssl', ['x509', '-inform', 'PEM', '-subject_hash_old', '-in', certPath], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    stdout = result.stdout;
  } catch (error) {
    throw new AndroidMockError(`could not hash the mitmproxy CA: ${(error as Error).message}`);
  }
  const hash = stdout.split('\n')[0]?.trim() ?? '';
  if (!/^[0-9a-f]+$/.test(hash)) throw new AndroidMockError(`openssl subject hash was ${JSON.stringify(hash)}`);
  return { hash, bytes: await readFile(certPath) };
}

export interface PreparedProxy {
  readonly serial: string;
  readonly host: string;
  readonly port: number;
  readonly reverse: boolean;
  clear(): Promise<void>;
}

/**
 * Trusts `certPath` as a system CA and points the device at `127.0.0.1:port`
 * on the host. Safe to call again: a CA that is already visible is not
 * re-injected, and the proxy settings are rewritten.
 */
export async function prepareDevice(
  adb: AdbExec,
  options: { serial?: string; certPath: string; port: number },
): Promise<PreparedProxy> {
  const serial = await resolveSerial(adb, options.serial);
  await adbRoot(adb, serial);
  const qemu = await adb.run(['shell', 'getprop', 'ro.kernel.qemu'], { serial, allowFail: true });
  const boot = await adb.run(['shell', 'getprop', 'ro.boot.qemu'], { serial, allowFail: true });
  const emulator = isEmulator(serial, `${qemu}${boot}`);
  const { host, reverse } = proxyHost(emulator);
  const clear = () => clearDevice(adb, serial, options.port, reverse);
  try {
    if (reverse) await adb.run(['reverse', `tcp:${options.port}`, `tcp:${options.port}`], { serial });

    const { hash, bytes } = await androidCertFile(options.certPath);
    // A missing file still prints its path, so look for our marker.
    const visible = await adb.run(
      [
        'shell',
        `[ -f /apex/com.android.conscrypt/cacerts/${hash}.0 ] || [ -f /system/etc/security/cacerts/${hash}.0 ] && echo E2E_CA_VISIBLE`,
      ],
      { serial, allowFail: true },
    );
    if (!visible.includes('E2E_CA_VISIBLE')) await injectCert(adb, serial, hash, bytes);

    for (const args of proxySettingArgs(host, options.port)) {
      await adb.run(['shell', ...args], { serial });
    }
  } catch (error) {
    await clear().catch(() => undefined);
    throw error;
  }

  return { serial, host, port: options.port, reverse, clear };
}

async function clearDevice(adb: AdbExec, serial: string, port: number, reverse: boolean): Promise<void> {
  for (const args of clearProxySettingArgs()) {
    await adb.run(['shell', ...args], { serial, allowFail: true });
  }
  if (reverse) await adb.run(['reverse', '--remove', `tcp:${port}`], { serial, allowFail: true });
}

async function adbRoot(adb: AdbExec, serial: string): Promise<void> {
  let output = '';
  try {
    output = await adb.run(['root'], { serial });
  } catch (error) {
    throw new AndroidMockError(
      `${(error as Error).message}. Android mock needs adb root so the mitmproxy CA can be a system certificate. Use a userdebug emulator image (Google APIs), not a Google Play image.`,
    );
  }
  if (/cannot run as root|production builds/i.test(output)) {
    throw new AndroidMockError(
      'adb root is not available on this device. Use a userdebug emulator image (Google APIs), not a Google Play image.',
    );
  }
  const deadline = Date.now() + 10_000;
  let last = output;
  while (Date.now() < deadline) {
    try {
      const id = await adb.run(['shell', 'id'], { serial });
      if (id.includes('uid=0')) return;
      last = id;
    } catch (error) {
      last = (error as Error).message;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new AndroidMockError(`adb root did not yield a root shell: ${last.trim()}`);
}

async function injectCert(adb: AdbExec, serial: string, hash: string, bytes: Buffer): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), 'e2e-android-ca-'));
  const certLocal = path.join(directory, `${hash}.0`);
  const scriptLocal = path.join(directory, 'inject-ca.sh');
  try {
    await writeFile(certLocal, bytes);
    await writeFile(scriptLocal, certInjectScript());
    const remoteDir = '/data/local/tmp/e2e-android-mock';
    await adb.run(['shell', 'mkdir', '-p', remoteDir], { serial });
    await adb.run(['push', certLocal, `${remoteDir}/${hash}.0`], { serial });
    await adb.run(['push', scriptLocal, `${remoteDir}/inject-ca.sh`], { serial });
    const output = await adb.run(['shell', 'sh', `${remoteDir}/inject-ca.sh`, `${remoteDir}/${hash}.0`], { serial });
    if (/E2E_CA_NO_NSENTER/.test(output)) {
      throw new AndroidMockError(
        'this Android image has no nsenter, so the system CA cannot be injected into app processes. Use a current Google APIs emulator image.',
      );
    }
    if (!output.includes('E2E_CA_VISIBLE')) {
      throw new AndroidMockError(`system CA injection did not report the certificate: ${output.trim()}`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
