import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, openSync, writeSync } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  clearDeviceProxy as clearProxyOnDevice,
  createAdb,
  prepareDevice,
  readDeviceProxyState,
  resolveSerial,
  type DeviceProxyState,
  type PreparedProxy,
} from './android.ts';
import { ControlServer } from './control.ts';
import { AndroidMockError, asError } from './errors.ts';
import { interactiveDefault, withCertAssist } from './interactive.ts';
import { installExitHandlers } from './lifecycle.ts';
import { canConnect, freePort } from './net.ts';
import { createNetwork } from './network.ts';
import { RouteTable } from './router.ts';
import type { StandaloneNetwork, StandaloneNetworkOptions } from './types.ts';

const ADDON = fileURLToPath(new URL('./addon.py', import.meta.url));

export interface ProxySession {
  readonly control: ControlServer;
  readonly port: number;
  readonly certPath: string;
  /** Points the device at this proxy once. Later calls reuse the same device setup. */
  prepareDevice(serial?: string): Promise<PreparedProxy>;
  /** Creates a standalone high-level route session wired to this proxy's control plane. */
  createNetwork(options?: StandaloneNetworkOptions): StandaloneNetwork;
  /** The device's current proxy settings and reverse tunnels. */
  deviceProxyState(): Promise<DeviceProxyState>;
  /** Removes the proxy this session installed, without stopping mitmdump. */
  clearDeviceProxy(): Promise<void>;
  /** Puts the device back to the proxy it had before `prepareDevice`. */
  restoreDeviceProxy(): Promise<void>;
  stop(): Promise<void>;
}

export interface ProxyOptions {
  /** mitmdump binary. Default: `E2E_MITMDUMP`, then `mitmdump` on `PATH`. */
  mitmdump?: string;
  /** adb binary. Default: `ADB`, then `adb` on `PATH`. */
  adb?: string;
  /** Device serial. Default: `ANDROID_SERIAL`, or the only connected device. */
  serial?: string;
  /** Device model name (from `adb devices -l` `model:`). Default: `E2E_ANDROID_DEVICE`. */
  device?: string;
  /** Listen port. Default: an ephemeral port. */
  port?: number;
  /** Directory for the `.e2e` log folder. Default: the working directory. */
  cwd?: string;
  /**
   * mitmproxy confdir, which holds the CA. Default: `~/.mitmproxy`, shared
   * with every mitmproxy run on the machine, so a device that installed that
   * CA once trusts every project's proxy. Set a project-local directory to
   * keep a per-project CA instead.
   */
  confdir?: string;
  /**
   * Writes the full traffic to a mitmproxy `.flow` file at this path
   * (`--save-stream-file`), so a run can be replayed or inspected later with
   * `mitmdump -nr <file>`. Default: disabled.
   */
  saveStreamFile?: string;
}

/**
 * One mitmdump plus its control plane. The server and the process are
 * unref'd so an e2e worker can exit.
 *
 * The device-side settings (`http_proxy` and the `adb reverse` tunnel) live
 * in the device's global state and outlive this process, so the session
 * installs exit handlers that always clear them: on `SIGINT`, `SIGTERM` and
 * `SIGHUP`, and when the event loop drains on its own.
 */
export async function startProxy(options: ProxyOptions = {}): Promise<ProxySession> {
  const cwd = options.cwd ?? process.cwd();
  const confdir = options.confdir ?? path.join(homedir(), '.mitmproxy');
  const logDir = path.join(cwd, '.e2e', 'logs');
  await mkdir(confdir, { recursive: true });
  await mkdir(logDir, { recursive: true });
  // mitmdump does not create missing directories for the flow file.
  const saveStreamFile = options.saveStreamFile ? path.resolve(options.saveStreamFile) : undefined;
  if (saveStreamFile) await mkdir(path.dirname(saveStreamFile), { recursive: true });

  const control = new ControlServer();
  const controlPort = await control.listen();
  const port = options.port ?? (await freePort());
  const mitmdump = options.mitmdump ?? process.env.E2E_MITMDUMP ?? 'mitmdump';
  const logPath = path.join(logDir, 'mitmproxy.log');
  const log = openSync(logPath, 'a');
  const writeLog = (chunk: Buffer | string): void => {
    try {
      if (typeof chunk === 'string') writeSync(log, chunk);
      else writeSync(log, chunk);
    } catch {
      // The proxy is already failing; losing a log line is secondary.
    }
  };

  const args = [
    '--listen-host',
    '127.0.0.1',
    '--listen-port',
    String(port),
    '--set',
    `confdir=${confdir}`,
    '--set',
    'block_global=false',
    '--set',
    'connection_strategy=lazy',
    '-s',
    ADDON,
    '--set',
    `control_url=http://127.0.0.1:${controlPort}`,
  ];
  if (saveStreamFile) args.push('--save-stream-file', saveStreamFile);
  const child = spawn(mitmdump, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.on('data', writeLog);
  child.stderr?.on('data', writeLog);
  // A pipe or the child would keep the e2e worker alive after the last test.
  (child.stdout as Socket | null)?.unref();
  (child.stderr as Socket | null)?.unref();
  child.unref();

  let stopped = false;
  let prepared: PreparedProxy | undefined;
  let preparing: Promise<PreparedProxy> | undefined;
  let stopPromise: Promise<void> | undefined;
  let disposeHandlers: () => void = () => {};

  const onExit = () => {
    if (!stopped) child.kill('SIGKILL');
  };
  process.on('exit', onExit);

  /**
   * Removes the proxy this session installed from the device. Without this
   * the phone keeps pointing at a port that stops listening when the run
   * ends, and every request goes nowhere.
   */
  const clearPreparedDevice = async (): Promise<void> => {
    if (preparing) await preparing.catch(() => undefined);
    if (!prepared) return;
    const current = prepared;
    prepared = undefined;
    try {
      await current.clear();
    } catch (error) {
      console.error(
        `[mobile-network-mock] could not clear the proxy on ${current.serial}. ` +
          'Run "adb -s ' +
          current.serial +
          ' shell settings delete global http_proxy" to put the device back online.',
        error,
      );
    }
  };

  /**
   * Drops the cached device setup, so the next `prepareDevice` sets the proxy
   * up again instead of returning a setup that is no longer on the device.
   */
  const forgetPrepared = (): void => {
    prepared = undefined;
    preparing = undefined;
  };

  const stop = async (): Promise<void> => {
    stopPromise ??= (async () => {
      stopped = true;
      await clearPreparedDevice();
      await stopChild(child);
      await control.close().catch(() => undefined);
      try {
        closeSync(log);
      } catch {
        // Already closed.
      }
      disposeHandlers();
      process.off('exit', onExit);
    })();
    return stopPromise;
  };

  const failed = new Promise<never>((_, reject) => {
    child.once('error', (error) => {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      reject(
        new AndroidMockError(
          missing
            ? `mitmdump was not found (${mitmdump}). Install mitmproxy and put mitmdump on PATH, or set E2E_MITMDUMP.`
            : `mitmdump failed to start: ${error.message}`,
        ),
      );
    });
    child.once('exit', (code, signal) => {
      if (stopped) return;
      reject(new AndroidMockError(`mitmdump exited (${signal ?? code}) before it was ready. See ${logPath}`));
    });
  });

  try {
    await Promise.race([waitForReady(port, path.join(confdir, 'mitmproxy-ca-cert.cer')), failed]);
  } catch (error) {
    await stop();
    throw error;
  }

  const adb = createAdb(options.adb);
  const session: ProxySession = {
    control,
    port,
    certPath: path.join(confdir, 'mitmproxy-ca-cert.cer'),
    prepareDevice(serial) {
      const wanted = serial ?? options.serial;
      if (prepared && wanted && prepared.serial !== wanted) {
        return Promise.reject(new AndroidMockError(`this worker already prepared ${prepared.serial}`));
      }
      if (prepared) return Promise.resolve(prepared);
      preparing ??= prepareDevice(adb, {
        serial: wanted,
        device: wanted ? undefined : options.device,
        certPath: session.certPath,
        port,
      }).then(
        (value) => {
          prepared = value;
          return value;
        },
        (error: unknown) => {
          // A failed setup must not stick, or the next test skips straight to the same error.
          preparing = undefined;
          throw error;
        },
      );
      return preparing;
    },
    createNetwork(networkOptions) {
      const table = new RouteTable();
      control.activate(table);
      const plain = createNetwork(table, networkOptions?.responseTimeout ?? 30_000, control);
      const active =
        (networkOptions?.interactive ?? interactiveDefault()) && prepared
          ? withCertAssist(plain, {
              adb,
              serial: prepared.serial,
              certPath: session.certPath,
              control,
            })
          : plain;
      let closePromise: Promise<void> | undefined;
      const close = (): Promise<void> => {
        closePromise ??= (async () => {
          control.deactivate(table);
          let drainError: Error | undefined;
          try {
            await table.drain(5_000);
          } catch (error) {
            drainError = asError(error);
          }
          table.close();
          const handlerError = table.takeError();
          if (handlerError) throw handlerError;
          if (drainError) throw drainError;
        })();
        return closePromise;
      };
      return {
        ...active,
        close,
        [Symbol.asyncDispose]: close,
      };
    },
    async deviceProxyState() {
      const serial = prepared?.serial ?? (await resolveSerial(adb, options.serial, options.device));
      return readDeviceProxyState(adb, serial);
    },
    async clearDeviceProxy() {
      const serial = prepared?.serial ?? (await resolveSerial(adb, options.serial, options.device));
      await clearProxyOnDevice(adb, serial, { port });
      // The device no longer points at this proxy, so the next
      // `prepareDevice` has to set it up again.
      forgetPrepared();
    },
    async restoreDeviceProxy() {
      if (!prepared) return;
      await prepared.restore();
      forgetPrepared();
    },
    stop,
  };

  // The signal handlers are the only path that survives an interrupted run:
  // `beforeExit` never fires when the process is killed.
  const handlers = installExitHandlers({
    cleanup: stop,
    timeoutMs: 15_000,
    onError: (error) => {
      console.error('[mobile-network-mock] cleanup did not finish cleanly:', error);
    },
  });
  disposeHandlers = handlers.dispose;
  return session;
}

async function waitForReady(port: number, certPath: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  let last = 'proxy did not accept connections';
  while (Date.now() < deadline) {
    const [listening, cert] = await Promise.all([canConnect(port), fileExists(certPath)]);
    if (listening && cert) return;
    if (!listening) last = `nothing is listening on 127.0.0.1:${port}`;
    else last = `mitmproxy CA was not written to ${certPath}`;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new AndroidMockError(`${last}. mitmdump did not become ready`);
}

async function fileExists(file: string): Promise<boolean> {
  try {
    const info = await stat(file);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const timer = setTimeout(() => child.kill('SIGKILL'), 1_000);
  await exited;
  clearTimeout(timer);
}
