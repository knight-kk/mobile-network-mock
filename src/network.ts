import type { RouteTable } from './router.ts';
import type { AndroidNetwork, RouteHandler } from './types.ts';

/** The `network` methods tests call. A handler error fails the next call. */
export function createNetwork(table: RouteTable, responseTimeout: number): AndroidNetwork {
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
      return table.waitForResponse(pattern, options?.timeout ?? responseTimeout);
    },
  };
}

function rethrow(table: RouteTable): void {
  const error = table.takeError();
  if (error) throw error;
}
