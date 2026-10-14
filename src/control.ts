import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { AndroidMockError, asError } from './errors.ts';
import type { RouteTable } from './router.ts';
import type { ProxyDecision, ProxyObservedResponse, ProxyRequest } from './types.ts';

const BODY_LIMIT = 8 * 1024 * 1024;

/**
 * Local control plane the mitmproxy addon calls. One table is active: the
 * test that is running. Requests that arrive with no table, or that no route
 * claims, continue to the network.
 */
export class ControlServer {
  private server: Server | undefined;
  private active: RouteTable | undefined;
  private tlsFailures: string[] = [];

  activate(table: RouteTable): void {
    this.active = table;
  }

  deactivate(table: RouteTable): void {
    if (this.active === table) this.active = undefined;
  }

  async listen(): Promise<number> {
    if (this.server) throw new AndroidMockError('control server is already listening');
    const server = createServer((request, response) => {
      void this.handle(request, response);
    });
    // Accepted sockets must not keep an e2e worker alive after the last test.
    server.on('connection', (socket) => socket.unref());
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    // The test runner exits when its own work is done. The server stays up
    // for the worker and must not hold the process open by itself.
    server.unref();
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new AndroidMockError('control server has no port');
    }
    return address.port;
  }

  url(): string {
    const address = this.server?.address();
    if (address === null || address === undefined || typeof address === 'string') {
      throw new AndroidMockError('control server is not listening');
    }
    return `http://127.0.0.1:${address.port}`;
  }

  /** Hosts whose client TLS handshake failed on this server, deduplicated and bounded. */
  recentTlsFailures(): string[] {
    return [...this.tlsFailures];
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.active = undefined;
    this.tlsFailures = [];
    if (!server) return;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  private recordTlsFailure(host: unknown): void {
    const name = typeof host === 'string' && host.length > 0 ? host : 'unknown';
    if (!this.tlsFailures.includes(name)) this.tlsFailures.push(name);
    if (this.tlsFailures.length > 20) this.tlsFailures.shift();
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const payload = await readBody(request);
      const known =
        request.method === 'POST' &&
        (request.url === '/intercept' || request.url === '/response' || request.url === '/tls-failed');
      if (!known) {
        sendJson(response, 404, { error: 'not found' });
        return;
      }
      if (request.url === '/tls-failed') {
        this.recordTlsFailure((payload as { host?: unknown }).host);
        sendJson(response, 204, {});
        return;
      }
      const table = this.active;
      if (request.url === '/response') {
        if (table) table.observeResponse(payload as ProxyObservedResponse);
        sendJson(response, 204, {});
        return;
      }
      const decision = table ? await table.intercept(payload as ProxyRequest) : ({ action: 'continue' } satisfies ProxyDecision);
      sendJson(response, 200, decision);
    } catch (error) {
      const message = asError(error).message;
      if (!response.headersSent) sendJson(response, 500, { action: 'abort', error: message });
    }
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (status === 204) {
    response.writeHead(204);
    response.end();
    return;
  }
  const encoded = Buffer.from(JSON.stringify(body), 'utf8');
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(encoded.length),
  });
  response.end(encoded);
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > BODY_LIMIT) throw new AndroidMockError('intercept body is larger than 8MB');
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.length === 0) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AndroidMockError('intercept body is not JSON');
  }
}
