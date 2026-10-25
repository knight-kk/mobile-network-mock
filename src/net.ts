import net from 'node:net';

/** How long a liveness probe waits before it calls the port dead. */
const PROBE_TIMEOUT_MS = 1_000;

/**
 * True when something accepts a TCP connection on `host:port`.
 *
 * This is the "is it connected?" check the proxy cleanup relies on: a device
 * left pointing at a port nobody listens on sends every request into a black
 * hole, while a port that answers means the proxy is still up.
 */
export function canConnect(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (value: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(PROBE_TIMEOUT_MS, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** An ephemeral port that is free right now. */
export function freePort(): Promise<number> {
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
