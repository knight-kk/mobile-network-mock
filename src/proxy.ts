import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, openSync, writeSync } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAdb, prepareDevice, type PreparedProxy } from './android.ts';
import { ControlServer } from './control.ts';
import { AndroidMockError } from './errors.ts';

const ADDON = fileURLToPath(new URL('./addon.py', import.meta.url));

export interface ProxySession {
  readonly control: ControlServer;
  readonly port: number;
  readonly certPath: string;
  /** Points the device at this proxy once. Later calls reuse the same device setup. */
  prepareDevice(serial?: string): Promise<PreparedProxy>;
  stop(): Promise<void>;
}

export interface ProxyOptions {
  /** mitmdump binary. Default: `E2E_MITMDUMP`, then `mitmdump` on `PATH`. */
  mitmdump?: string;
  /** adb binary. Default: `ADB`, then `adb` on `PATH`. */
  adb?: string;
  /** Device serial. Default: `ANDROID_SERIAL`, or the only connected device. */
  serial?: string;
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
}

/**
 * One mitmdump plus its control plane. The server and the process are
 * unref'd so an e2e worker can exit; `stop` runs on `beforeExit`.
 */
export async function startProxy(options: ProxyOptions = {}): Promise<ProxySession> {
  const cwd = options.cwd ?? process.cwd();
  const confdir = options.confdir ?? path.join(homedir(), '.mitmproxy');
  const logDir = path.join(cwd, '.e2e', 'logs');
  await mkdir(confdir, { recursive: true });
  await mkdir(logDir, { recursive: true });

  const control = new ControlServer();
  const controlPort = await control.listen();
  const port = options.port ?? (await freePort());
  const mitmdump = options.mitmdump ?? process.env.E2E_MITMDUMP ?? 'mitmdump';
  const logPath = path.join(logDir, 'mitmproxy.log');
  const log = openSync(logPath, 'a');
  const writeLog = (chunk: Buffer | string): void => {
    try {
      writeSync(log, chunk);
    } catch {
      // The proxy is already failing; losing a log line is secondary.
    }
  };

  const child = spawn(
    mitmdump,
    [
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
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  child.stdout?.on('data', writeLog);
  child.stderr?.on('data', writeLog);
  // A pipe or the child would keep the e2e worker alive after the last test.
  child.stdout?.unref();
  child.stderr?.unref();
  child.unref();

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await stopChild(child);
    await control.close().catch(() => undefined);
    try {
      closeSync(log);
    } catch {
      // Already closed.
    }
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

  let prepared: PreparedProxy | undefined;
  let preparing: Promise<PreparedProxy> | undefined;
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
      preparing ??= prepareDevice(createAdb(options.adb), {
        serial: wanted,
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
    stop: async () => {
      if (prepared) await prepared.clear().catch(() => undefined);
      prepared = undefined;
      await stop();
    },
  };

  const onExit = () => {
    if (!stopped) child.kill('SIGKILL');
  };
  process.on('exit', onExit);
  process.once('beforeExit', () => {
    void session.stop();
  });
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

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (value: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function fileExists(file: string): Promise<boolean> {
  try {
    const info = await stat(file);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const timer = setTimeout(() => child.kill('SIGKILL'), 1_000);
  await exited;
  clearTimeout(timer);
}
