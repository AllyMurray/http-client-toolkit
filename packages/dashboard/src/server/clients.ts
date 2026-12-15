import {
  detectCacheAdapter,
  detectDedupeAdapter,
  detectRateLimitAdapter,
} from '../adapters/detect.js';
import { normalizeClient, type validateDashboardOptions } from '../config.js';
import type { ClientContext, MultiClientContext } from './handlers/health.js';
export function createContext(
  opts: ReturnType<typeof validateDashboardOptions>,
): MultiClientContext {
  const clients = new Map<string, ClientContext>();
  for (const clientConfig of opts.clients) {
    const normalized = normalizeClient(clientConfig);
    const client: ClientContext = {
      name: normalized.name,
      cache: normalized.cacheStore
        ? {
            ...detectCacheAdapter(normalized.cacheStore),
            clearAll: () => clientConfig.client.clearCache(),
          }
        : undefined,
      dedup: normalized.dedupeStore
        ? detectDedupeAdapter(normalized.dedupeStore)
        : undefined,
      rateLimit: normalized.rateLimitStore
        ? detectRateLimitAdapter(normalized.rateLimitStore)
        : undefined,
    };
    if (opts.readonly) {
      if (client.cache) {
        client.cache.capabilities.canDelete = false;
        client.cache.capabilities.canClear = false;
      }
      if (client.rateLimit) {
        client.rateLimit.capabilities.canReset = false;
        client.rateLimit.capabilities.canUpdateConfig = false;
      }
    }
    clients.set(normalized.name, client);
  }

  return {
    clients,
    pollIntervalMs: opts.pollIntervalMs,
    readonly: opts.readonly,
  };
}
