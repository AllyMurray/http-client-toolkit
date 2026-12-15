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
    clients.set(normalized.name, {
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
    });
  }

  return {
    clients,
    pollIntervalMs: opts.pollIntervalMs,
    readonly: opts.readonly,
  };
}
