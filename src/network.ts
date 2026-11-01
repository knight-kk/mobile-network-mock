import type { ControlServer } from './control.ts';
import { MobileMockError } from './errors.ts';
import type { RouteTable } from './router.ts';
import type { AndroidNetwork, RequestLogEntry, RouteHandler } from './types.ts';

/** The `network` methods tests call. A handler error fails the next call. */
export function createNetwork(table: RouteTable, responseTimeout: number, control?: ControlServer): AndroidNetwork {
  return {
    async route(pattern: string | RegExp, handler: RouteHandler) {
      rethrow(table);
      table.route(pattern, handler);
    },
    async unroute(pattern: string | RegExp) {
      rethrow(table);
      table.unroute(pattern);
    },
    async waitForResponse(pattern: string | RegExp, options?: { timeout?: number }) {
      rethrow(table);
      try {
        return await table.waitForResponse(pattern, options?.timeout ?? responseTimeout);
      } catch (error) {
        throw withTlsEvidence(error, control);
      }
    },
    getRequestLog(): RequestLogEntry[] {
      rethrow(table);
      return table.getRequestLog();
    },
  };
}

function rethrow(table: RouteTable): void {
  const error = table.takeError();
  if (error) throw error;
}

/**
 * A wait timeout with observed client TLS failures almost always means the
 * device does not trust the proxy CA, so say so instead of a bare timeout.
 */
function withTlsEvidence(error: unknown, control?: ControlServer): unknown {
  if (!control || !(error instanceof MobileMockError)) return error;
  if (!error.message.includes('waitForResponse timed out')) return error;
  const hosts = control.recentTlsFailures();
  if (hosts.length === 0) return error;
  return new MobileMockError(
    `${error.message}\n` +
      `The proxy saw the device reject its certificate for: ${hosts.join(', ')}. ` +
      'Install (or reinstall) the mitmproxy CA on the device — prepareDevice prints how.',
  );
}
