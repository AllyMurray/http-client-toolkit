import type { ResponsePacer, ResponseBudget } from './response-pacer.js';
import {
  createCacheEntry,
  refreshCacheEntry,
  isCacheEntry,
  getFreshnessStatus,
  calculateStoreTTL,
  parseVaryHeader,
  captureVaryValues,
  varyMatches,
  type CacheEntry,
} from '../cache/index.js';
import { HttpClientError } from '../errors/http-client-error.js';
import {
  CacheStore,
  DedupeStore,
  RateLimitStore,
  type RateLimitGrant,
  AdaptiveRateLimitStore,
  RequestPriority,
  hashRequest,
  type RateLimitConfig,
  type RateLimitConfigMap,
} from '../stores/index.js';
import {
  HttpClientContract,
  type CacheOverrideOptions,
  type HttpClientEvent,
  type HttpClientObservabilityOptions,
  type HttpErrorContext,
  type PerRequestCacheOptions,
  type RetryContext,
  type RetryOptions,
} from '../types/index.js';

const DEFAULT_RATE_LIMIT_HEADER_NAMES = {
  retryAfter: ['retry-after'],
  limit: ['ratelimit-limit', 'x-ratelimit-limit', 'rate-limit-limit'],
  remaining: [
    'ratelimit-remaining',
    'x-ratelimit-remaining',
    'rate-limit-remaining',
  ],
  reset: ['ratelimit-reset', 'x-ratelimit-reset', 'rate-limit-reset'],
  combined: ['ratelimit'],
} as const;

/**
 * Wait for a specified period while supporting cancellation via AbortSignal.
 *
 * If the signal is aborted before the timeout completes the promise rejects
 * with an `Error` whose name is set to `AbortError`, mimicking DOMException in
 * browser environments without depending on it. This allows callers to use a
 * single `AbortController` for both the rate-limit wait *and* the subsequent
 * HTTP request.
 */
function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);

    function onAbort() {
      clearTimeout(timer);
      const err = new Error('Aborted');
      err.name = 'AbortError';
      reject(err);
    }

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
  });
}

// A successful empty response must survive JSON-backed stores and remain
// distinguishable from a failed wait. Bind the marker to this job only.
function completeJob(
  store: DedupeStore,
  key: string,
  jobId: string,
  result: unknown,
): Promise<void> {
  const value =
    result === undefined && store.registerOrJoin
      ? { __emptyJob: jobId }
      : result;
  return store.complete(key, value, jobId);
}
function unpackJobResult(value: unknown, jobId: string): unknown {
  return (value as { __emptyJob?: string } | null)?.__emptyJob === jobId
    ? undefined
    : value;
}

async function waitForJob<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export interface HttpClientStores {
  cache?: CacheStore;
  dedupe?: DedupeStore;
  rateLimit?: RateLimitStore | AdaptiveRateLimitStore;
}

export interface HttpClientCacheOptions {
  /** Cache store instance for HTTP response caching. */
  store: CacheStore;
  /**
   * When `true`, cache keys are not prefixed with the client name.
   * By default (`false`), each client's cache entries are isolated
   * by prefixing keys with `name:`, preventing cross-client conflicts
   * when sharing a store and scoping `clearCache()` to this client.
   */
  globalScope?: boolean;
  /**
   * Cache TTL in seconds. Used when the response has no cache headers
   * (`Cache-Control`, `Expires`, `Last-Modified`). When headers are
   * present, the server-specified freshness takes precedence.
   */
  ttl?: number;
  /** Override specific cache header behaviors. */
  overrides?: CacheOverrideOptions;
}

/** Custom names are checked in order before built-in names, case-insensitively. */
export interface RateLimitHeaderConfig {
  /** Cooldown duration in seconds or HTTP date. Default: Retry-After. */
  retryAfter?: Array<string>;
  /** Total requests per window, used for headroom. Includes X-RateLimit-Limit. */
  limit?: Array<string>;
  /** Requests left in the window. Includes X-RateLimit-Remaining. */
  remaining?: Array<string>;
  /** Window reset time, interpreted using resetFormat. Includes X-RateLimit-Reset. */
  reset?: Array<string>;
  /** Combined remaining (r) and delay in seconds (t). Default: RateLimit. */
  combined?: Array<string>;
}

/** Server cooldowns work automatically. Local limits and response pacing are independent. */
export interface HttpClientRateLimitOptions {
  /** Local sliding window or adaptive user/background priority allocation. */
  store?: RateLimitStore | AdaptiveRateLimitStore;
  /** Throw when blocked (default true). Set false to wait for the next slot. */
  throw?: boolean;
  /** Wait budget in milliseconds per limit check. Defaults to 60,000. */
  maxWaitTime?: number;
  /**
   * Space attempts using remaining capacity and reset headers. Off by default.
   * @example new InMemoryResponsePacer({ headroom: 0.1 })
   */
  pacer?: ResponsePacer;
  /** Individual reset units. Default auto treats values >= 1e9 as epoch seconds.
   * Combined t values always represent a delay in seconds. */
  resetFormat?:
    'auto' | 'epoch-seconds' | 'epoch-milliseconds' | 'delay-seconds';
  /** Optional aliases for cooldown and pacing headers. Built-in names remain fallbacks. */
  headers?: RateLimitHeaderConfig;
  /**
   * Extract a rate-limit resource key from a URL.
   * Defaults to returning the origin (e.g. "https://api.github.com").
   */
  /** @deprecated Prefer HttpClientOptions.resourceKeyResolver. */
  resourceExtractor?: (url: string) => string;
  /**
   * Per-resource rate limit configs.
   * Keys should match `HttpClientOptions.resourceKeyResolver` output, or
   * `resourceExtractor` output when using the legacy rate-limit option.
   */
  configs?: RateLimitConfigMap;
  /** Default rate limit config for resources not in configs. */
  defaultConfig?: RateLimitConfig;
}

export interface HttpClientOptions {
  /**
   * Name for this client instance. Used to identify the client
   * in logging, debugging, and the dashboard.
   */
  name: string;
  /** Cache configuration and store. */
  cache?: HttpClientCacheOptions;
  /** Deduplication store instance for in-flight request deduplication. */
  dedupe?: DedupeStore;
  /** Rate limiting configuration and optional store. */
  rateLimit?: HttpClientRateLimitOptions;
  /**
   * Resolve the logical rate-limit resource key for a URL.
   * Defaults to returning the URL origin (e.g. "https://api.github.com").
   */
  resourceKeyResolver?: (url: string) => string;
  /**
   * Custom fetch implementation. Defaults to `globalThis.fetch`.
   * Use this to intercept/transform at the fetch level — e.g., resolving
   * pre-signed URLs or following redirects before the response enters
   * the caching layer.
   */
  fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
  /**
   * Pre-request hook. Runs before every outbound request, allowing
   * modification of the request init (e.g., injecting auth headers,
   * adding tracing headers). Called with the URL and current RequestInit;
   * must return a (possibly modified) RequestInit.
   */
  requestInterceptor?: (
    url: string,
    init: RequestInit,
  ) => Promise<RequestInit> | RequestInit;
  /**
   * Post-response hook. Runs after receiving the raw Response but before
   * response body parsing, transformation, and caching. Use this for
   * logging, modifying headers, or replacing the Response entirely.
   * Distinct from `responseTransformer` which operates on parsed data.
   */
  responseInterceptor?: (
    response: Response,
    url: string,
  ) => Promise<Response> | Response;
  /**
   * Transforms parsed response data before caching and further processing.
   * Runs on every response (cache miss or revalidation). Use this for
   * structural mapping like converting snake_case keys to camelCase.
   */
  responseTransformer?: (data: unknown) => unknown;
  /**
   * Optional error handler to convert HTTP errors into domain-specific error types.
   * Only called for HTTP errors (non-2xx responses), not for network failures.
   * If not provided, a generic HttpClientError is thrown.
   */
  errorHandler?: (context: HttpErrorContext) => Error;
  /**
   * Post-transformation hook for validation or domain-level error detection.
   * Runs after `responseTransformer` on the final data. Throw to reject
   * responses that are technically 2xx but contain application-level errors
   * (e.g. `{ error_code: 404 }` inside a 200 response). The return value
   * replaces the response data.
   */
  responseHandler?: (data: unknown) => unknown;
  /**
   * Automatic retry configuration. Pass `false` to disable retries globally.
   * Pass an options object to enable retries with custom settings.
   */
  retry?: RetryOptions | false;
  /** Structured lifecycle events for metrics, logs, and tracing. */
  observability?: HttpClientObservabilityOptions;
}

interface ParsedResponseBody {
  data: unknown;
}

interface RequestEventContext {
  requestId: string;
  url: string;
  method: string;
  resourceKey: string;
  cacheKey?: string;
  startedAt: number;
}

interface EventBaseFields {
  clientName: string;
  requestId: string;
  url: string;
  method: string;
  resourceKey: string;
  timestamp: number;
}

export {
  type CacheOverrideOptions,
  type HttpClientEvent,
  type HttpClientObservabilityOptions,
  type HttpErrorContext,
  type PerRequestCacheOptions,
  type RetryContext,
  type RetryOptions,
};

class NetworkFailure extends TypeError {}

// A shared store may publish a cooldown while a sibling client awaits admission.
// Weak keys tie the synchronous guard's lifetime to the backing store.
const storeCooldowns = new WeakMap<RateLimitStore, Map<string, number>>();

export class HttpClient implements HttpClientContract {
  public readonly name: string;
  public readonly stores: HttpClientStores;
  private serverCooldowns = new Map<string, number>();
  private readonly activeRefreshes = new Map<string, symbol>();
  private pendingRevalidations: Array<Promise<void>> = [];
  private requestSequence = 0;
  private pendingRequestCounts = new Map<string, number>();
  private options: {
    cacheTTL: number;
    throwOnRateLimit: boolean;
    maxWaitTime: number;
    fetchFn?: HttpClientOptions['fetchFn'];
    requestInterceptor?: HttpClientOptions['requestInterceptor'];
    responseInterceptor?: HttpClientOptions['responseInterceptor'];
    responseTransformer?: HttpClientOptions['responseTransformer'];
    errorHandler?: HttpClientOptions['errorHandler'];
    responseHandler?: HttpClientOptions['responseHandler'];
    retry?: HttpClientOptions['retry'];
    cacheOverrides?: CacheOverrideOptions;
    cacheScope?: string;
    resourceKeyResolver?: (url: string) => string;
    resourceExtractor?: (url: string) => string;
    rateLimitConfigs?: RateLimitConfigMap;
    defaultRateLimitConfig?: RateLimitConfig;
    pacer?: ResponsePacer;
    resetFormat?: HttpClientRateLimitOptions['resetFormat'];
    rateLimitHeaders: Required<RateLimitHeaderConfig>;
    observability?: HttpClientOptions['observability'];
  };

  constructor(options: HttpClientOptions) {
    this.name = options.name;
    this.stores = {
      cache: options.cache?.store,
      dedupe: options.dedupe,
      rateLimit: options.rateLimit?.store,
    };
    const rateStore = this.stores.rateLimit;
    if (
      rateStore &&
      (options.rateLimit?.pacer || rateStore.acquireWithWindow)
    ) {
      this.serverCooldowns =
        storeCooldowns.get(rateStore) ?? this.serverCooldowns;
      storeCooldowns.set(rateStore, this.serverCooldowns);
    }
    this.options = {
      fetchFn: options.fetchFn,
      requestInterceptor: options.requestInterceptor,
      responseInterceptor: options.responseInterceptor,
      cacheTTL: options.cache?.ttl ?? 3600,
      throwOnRateLimit: options.rateLimit?.throw ?? true,
      maxWaitTime: options.rateLimit?.maxWaitTime ?? 60000,
      responseTransformer: options.responseTransformer,
      errorHandler: options.errorHandler,
      responseHandler: options.responseHandler,
      retry: options.retry,
      cacheOverrides: options.cache?.overrides,
      cacheScope:
        options.cache && !options.cache.globalScope ? options.name : undefined,
      resourceKeyResolver: options.resourceKeyResolver,
      resourceExtractor: options.rateLimit?.resourceExtractor,
      rateLimitConfigs: options.rateLimit?.configs,
      defaultRateLimitConfig: options.rateLimit?.defaultConfig,
      pacer: options.rateLimit?.pacer,
      resetFormat: options.rateLimit?.resetFormat,
      rateLimitHeaders: this.normalizeRateLimitHeaders(
        options.rateLimit?.headers,
      ),
      observability: options.observability,
    };

    if (
      this.stores.rateLimit?.setResourceConfig &&
      options.rateLimit?.configs
    ) {
      for (const [resource, config] of options.rateLimit.configs) {
        this.stores.rateLimit.setResourceConfig(resource, config);
      }
    }

    if (
      this.stores.rateLimit?.setResourceConfig &&
      options.rateLimit?.defaultConfig
    ) {
      this.stores.rateLimit.setResourceConfig(
        '__default__',
        options.rateLimit.defaultConfig,
      );
    }
  }

  private nextRequestId(): string {
    this.requestSequence += 1;
    return `${this.name}-${this.requestSequence}`;
  }

  private eventBase(context: RequestEventContext): EventBaseFields {
    return {
      clientName: this.name,
      requestId: context.requestId,
      url: context.url,
      method: context.method,
      resourceKey: context.resourceKey,
      timestamp: Date.now(),
    };
  }

  private emitEvent(event: HttpClientEvent): void {
    const onEvent = this.options.observability?.onEvent;
    if (!onEvent) {
      return;
    }

    try {
      const result = onEvent(event);
      if (result && typeof result.then === 'function') {
        void result.catch(() => {});
      }
    } catch {
      // Observability callbacks must never affect request behavior.
    }
  }

  private toError(error: unknown): Error {
    if (error instanceof Error) {
      return error;
    }
    return new Error(String(error));
  }

  private statusFromError(error: unknown): number | undefined {
    if (this.isHttpErrorContext(error)) {
      return error.response.status;
    }
    if (error instanceof HttpClientError) {
      return error.statusCode;
    }
    return undefined;
  }

  private emitRequestSuccess(
    context: RequestEventContext,
    status?: number,
  ): void {
    this.emitEvent({
      ...this.eventBase(context),
      type: 'request:success',
      durationMs: Date.now() - context.startedAt,
      cacheKey: context.cacheKey,
      status,
    });
  }

  private emitRequestError(
    context: RequestEventContext,
    error: Error,
    status?: number,
  ): void {
    this.emitEvent({
      ...this.eventBase(context),
      type: 'request:error',
      durationMs: Date.now() - context.startedAt,
      cacheKey: context.cacheKey,
      status,
      error,
    });
  }

  private normalizeRateLimitHeaders(
    customHeaders?: HttpClientRateLimitOptions['headers'],
  ): Required<RateLimitHeaderConfig> {
    return {
      retryAfter: this.normalizeHeaderNames(
        customHeaders?.retryAfter,
        DEFAULT_RATE_LIMIT_HEADER_NAMES.retryAfter,
      ),
      limit: this.normalizeHeaderNames(
        customHeaders?.limit,
        DEFAULT_RATE_LIMIT_HEADER_NAMES.limit,
      ),
      remaining: this.normalizeHeaderNames(
        customHeaders?.remaining,
        DEFAULT_RATE_LIMIT_HEADER_NAMES.remaining,
      ),
      reset: this.normalizeHeaderNames(
        customHeaders?.reset,
        DEFAULT_RATE_LIMIT_HEADER_NAMES.reset,
      ),
      combined: this.normalizeHeaderNames(
        customHeaders?.combined,
        DEFAULT_RATE_LIMIT_HEADER_NAMES.combined,
      ),
    };
  }

  private normalizeHeaderNames(
    providedNames: Array<string> | undefined,
    defaultNames: ReadonlyArray<string>,
  ): Array<string> {
    if (!providedNames || providedNames.length === 0) {
      return [...defaultNames];
    }

    const customNames = providedNames
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean);

    if (customNames.length === 0) {
      return [...defaultNames];
    }

    return [...new Set([...customNames, ...defaultNames])];
  }

  /**
   * Derive the rate-limit key for a URL.
   * Uses `resourceKeyResolver` when provided, then the legacy
   * `rateLimit.resourceExtractor`, otherwise defaults to the URL origin.
   */
  private resolveRateLimitKey(url: string): string {
    if (this.options.resourceKeyResolver) {
      return this.options.resourceKeyResolver(url);
    }

    if (this.options.resourceExtractor) {
      return this.options.resourceExtractor(url);
    }

    try {
      return new URL(url).origin;
    } catch {
      return 'unknown';
    }
  }

  /**
   * Prefix a cache hash with the cache scope when configured.
   */
  private scopeKey(hash: string): string {
    return this.options.cacheScope
      ? `${this.options.cacheScope}:${hash}`
      : hash;
  }

  /**
   * Prefix a tag with the cache scope when configured.
   */
  private scopeTag(tag: string): string {
    return this.options.cacheScope ? `${this.options.cacheScope}:${tag}` : tag;
  }

  /**
   * Prefix multiple tags with the cache scope when configured.
   */
  private scopeTags(tags: Array<string>): Array<string> {
    return this.options.cacheScope
      ? tags.map((tag) => `${this.options.cacheScope}:${tag}`)
      : tags;
  }

  /**
   * Write a cache entry, associating tags when provided.
   */
  private async cacheSet(
    hash: string,
    value: CacheEntry,
    fallbackTTL: number,
    tags?: Array<string>,
    overrides?: CacheOverrideOptions,
  ): Promise<void> {
    /* v8 ignore next -- callers always gate on this.stores.cache */
    if (!this.stores.cache) return;
    this.activeRefreshes.delete(hash);
    const metadata = value.metadata;
    if (metadata.cacheControl.noStore && !overrides?.ignoreNoStore) {
      await this.stores.cache.delete(hash);
      return;
    }
    if (
      metadata.cacheControl.maxAge === undefined &&
      metadata.expires === undefined &&
      !metadata.lastModified
    ) {
      metadata.fallbackTTL = this.clampTTL(fallbackTTL, overrides);
    }
    const ttl = this.clampTTL(
      calculateStoreTTL(metadata, fallbackTTL),
      overrides,
    );
    if (tags && tags.length > 0) {
      await this.stores.cache.setWithTags(
        hash,
        value,
        ttl,
        this.scopeTags(tags),
      );
    } else {
      await this.stores.cache.set(hash, value, ttl);
    }
  }

  /**
   * Extract endpoint and params from URL for request hashing
   * @param url The full URL
   * @returns Object with endpoint and params for hashing
   */
  private parseUrlForHashing(url: string): {
    endpoint: string;
    params: Record<string, unknown>;
  } {
    const urlObj = new URL(url);
    const endpoint = `${urlObj.origin}${urlObj.pathname}`;
    const params: Record<string, unknown> = Object.create(null);

    urlObj.searchParams.forEach((value, key) => {
      const existing = params[key];

      // Keep repeated query keys as arrays so semantically distinct URLs like
      // `?tag=a&tag=b` and `?tag=b` do not hash to the same cache/dedupe key.
      if (existing === undefined) {
        params[key] = value;
        return;
      }

      if (Array.isArray(existing)) {
        existing.push(value);
        return;
      }

      params[key] = [existing, value];
    });

    return { endpoint, params };
  }

  private getHeaderValue(
    headers: Headers | Record<string, unknown> | undefined,
    names: Array<string>,
  ): string | undefined {
    if (!headers) {
      return undefined;
    }

    if (headers instanceof Headers) {
      for (const rawName of names) {
        const value = headers.get(rawName);
        if (value !== null) {
          return value;
        }
      }
      return undefined;
    }

    for (const rawName of names) {
      const name = rawName.toLowerCase();
      const value = headers[name] ?? headers[rawName];

      if (typeof value === 'string') {
        return value;
      }

      if (Array.isArray(value) && value.length > 0) {
        const first = value.find((entry) => typeof entry === 'string');
        if (typeof first === 'string') {
          return first;
        }
      }
    }

    return undefined;
  }

  private parseIntegerHeader(value: string | undefined): number | undefined {
    if (!value) {
      return undefined;
    }

    const parsed = Number.parseInt(value.trim(), 10);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return undefined;
    }

    return parsed;
  }

  private parseRetryAfterMs(value: string | undefined): number | undefined {
    if (!value) {
      return undefined;
    }

    const numeric = Number.parseInt(value.trim(), 10);
    if (Number.isFinite(numeric) && numeric >= 0) {
      return Number.isSafeInteger(numeric * 1000) ? numeric * 1000 : undefined;
    }

    const dateMs = Date.parse(value);
    if (!Number.isFinite(dateMs)) {
      return undefined;
    }

    return Math.max(0, dateMs - Date.now());
  }

  private parseResetMs(value: string | undefined): number | undefined {
    const parsed = this.parseIntegerHeader(value);
    if (parsed === undefined) {
      return undefined;
    }

    if (parsed === 0) {
      return 0;
    }

    if (
      this.options.resetFormat !== 'epoch-milliseconds' &&
      !Number.isSafeInteger(parsed * 1000)
    )
      return undefined;
    switch (this.options.resetFormat) {
      case 'epoch-milliseconds':
        return Math.max(0, parsed - Date.now());
      case 'epoch-seconds':
        return Math.max(0, parsed * 1000 - Date.now());
      case 'delay-seconds':
        return parsed * 1000;
    }
    const nowSeconds = Math.floor(Date.now() / 1000);

    if (parsed >= 1_000_000_000) {
      return Math.max(0, (parsed - nowSeconds) * 1000);
    }

    return parsed * 1000;
  }

  private parseCombinedRateLimitHeader(value: string | undefined): {
    remaining?: number;
    resetMs?: number;
  } {
    if (!value) {
      return {};
    }

    // Parameter-looking text and commas inside quoted policy names are data.
    const members = value.replace(/"(?:[^"\\]|\\.)*"/g, '""').split(',');
    let selected: { remaining?: number; resetMs?: number } = {};
    let longestInterval = -1;
    for (const member of members) {
      const remaining = this.parseIntegerHeader(
        member.match(/(?:^|;)\s*r\s*=\s*(\d+)\s*(?:;|$)/i)?.[1],
      );
      const seconds = this.parseIntegerHeader(
        member.match(/(?:^|;)\s*t\s*=\s*(\d+)\s*(?:;|$)/i)?.[1],
      );
      const resetMs =
        seconds !== undefined && Number.isSafeInteger(seconds * 1000)
          ? seconds * 1000
          : undefined;
      if (members.length === 1) return { remaining, resetMs };
      if (remaining === undefined || !resetMs) continue;
      // Prefer exhausted policies, then the most restrictive complete pair.
      const interval = resetMs / (remaining + 1);
      if (
        remaining === 0
          ? selected.remaining !== 0 || interval > longestInterval
          : selected.remaining !== 0 && interval > longestInterval
      ) {
        selected = { remaining, resetMs };
        longestInterval = interval;
      }
    }
    return selected;
  }

  private readRateLimitHints(headers: Headers | Record<string, unknown>) {
    const config = this.options.rateLimitHeaders;
    const retryAfterRaw = this.getHeaderValue(headers, config.retryAfter);
    const resetRaw = this.getHeaderValue(headers, config.reset);
    const remainingRaw = this.getHeaderValue(headers, config.remaining);
    const combinedRaw = this.getHeaderValue(headers, config.combined);

    const retryAfterMs = this.parseRetryAfterMs(retryAfterRaw);
    const resetMs = this.parseResetMs(resetRaw);
    const remaining = this.parseIntegerHeader(remainingRaw);
    const combined = this.parseCombinedRateLimitHeader(combinedRaw);

    const effectiveRemaining = remaining ?? combined.remaining;
    const effectiveResetMs = resetMs ?? combined.resetMs;
    return { effectiveRemaining, effectiveResetMs, retryAfterMs };
  }

  /** Bound each remote admission step, including store calls holding a pacing slot. */
  private async awaitAdmission<T>(
    pending: Promise<T>,
    scope: string,
    signal?: AbortSignal,
    remainingMs = this.options.maxWaitTime,
  ): Promise<T> {
    if (!this.options.pacer) return pending;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `Rate limit wait exceeded maxWaitTime (${this.options.maxWaitTime}ms) for resource '${scope}'.`,
            ),
          ),
        Math.max(0, remainingMs),
      );
    });
    try {
      return await waitForJob(Promise.race([pending, deadline]), signal);
    } finally {
      clearTimeout(timer);
    }
  }

  /** A slow external pacer must not keep an aborted request alive. */
  private async awaitReservation(
    pending: Promise<number>,
    pacer: ResponsePacer,
    scope: string,
    remainingMs: number,
    signal?: AbortSignal,
  ): Promise<number> {
    try {
      return await this.awaitAdmission(pending, scope, signal, remainingMs);
    } catch (error) {
      // A remote reservation may still succeed after the caller has left.
      void pending
        .then((delay) =>
          delay === 0 ? this.cancelPacer(pacer, scope) : undefined,
        )
        .catch(() => undefined);
      throw error;
    }
  }

  private cancelPacer(pacer: ResponsePacer, key: string) {
    return pacer.cancel ? pacer.cancel(key) : pacer.complete(key);
  }

  /** Cleanup runs once. Its failure must never replace the transport result. */
  private async finishPacer(
    pacer: ResponsePacer,
    key: string,
    sent: boolean,
    budget: ResponseBudget | undefined,
    signal: AbortSignal | undefined,
    succeeded: boolean,
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = sent
        ? pacer.complete(key, budget)
        : this.cancelPacer(pacer, key);
      if (pending) {
        if (!succeeded) {
          void pending.catch(() => undefined);
          return;
        }
        const timeout = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.options.maxWaitTime);
        });
        await waitForJob(Promise.race([pending, timeout]), signal);
      }
    } catch {
      // Preserve the original result even if a custom backend fails to release.
    } finally {
      clearTimeout(timer);
    }
    if (succeeded) signal?.throwIfAborted();
  }

  private async fetchAttempt(
    url: string,
    context: RequestEventContext,
    signal: AbortSignal | undefined,
    attempt: number,
    priority: RequestPriority,
    send: () => Promise<Response>,
  ): Promise<Response> {
    const pacer = this.options.pacer;
    const store = this.stores.rateLimit;
    const preview = !!(pacer?.checkSlot && store);
    const retry = attempt > 1;
    let reserved = false;
    let sent = false;
    let succeeded = false;
    let budget: ResponseBudget | undefined;
    try {
      if (pacer || store?.acquireWithWindow) {
        // Preview without spending quota while a local admission may still block.
        await this.enforceServerCooldown(
          url,
          signal,
          retry,
          context,
          pacer,
          preview,
        );
        reserved = !preview;
        const startedAt = Date.now();
        let grant: RateLimitGrant | undefined;
        let renewedAtDispatch = false;
        for (;;) {
          grant = await this.reserveRequest(
            url,
            priority,
            context,
            signal,
            retry,
            grant,
          );
          if (!store) break;
          // Store admission may have raced another dispatch or a new cooldown.
          // Only reuse a charge when the store confirms its window is still open.
          const decision = await this.enforceServerCooldown(
            url,
            signal,
            retry,
            context,
            preview ? pacer : undefined,
            false,
            startedAt,
          );
          if (decision === 'retry') continue;
          reserved = true;
          if (grant && grant.resetTime.getTime() <= Date.now()) {
            if (renewedAtDispatch)
              throw new Error('Rate limit store grant expired before dispatch');
            renewedAtDispatch = true;
            if (preview && pacer) {
              reserved = false;
              await this.finishPacer(
                pacer,
                context.resourceKey,
                false,
                undefined,
                signal,
                true,
              );
            }
            continue;
          }
          break;
        }
        signal?.throwIfAborted();
      }
      sent = true;
      let response = await send();
      if (this.options.responseInterceptor) {
        response = await this.options.responseInterceptor(response, url);
      }
      budget = await this.applyServerRateLimitHints(
        url,
        response.headers,
        response.status,
        context,
        attempt,
      );
      succeeded = response.ok;
      return response;
    } finally {
      if (pacer && reserved)
        await this.finishPacer(
          pacer,
          context.resourceKey,
          sent,
          budget,
          signal,
          succeeded,
        );
    }
  }

  private async applyServerRateLimitHints(
    url: string,
    headers: Headers | Record<string, unknown> | undefined,
    statusCode?: number,
    eventContext?: RequestEventContext,
    attempt?: number,
  ): Promise<ResponseBudget | undefined> {
    if (!headers) {
      return;
    }

    const { effectiveRemaining, effectiveResetMs, retryAfterMs } =
      this.readRateLimitHints(headers);
    const now = Date.now();
    const budget =
      this.options.pacer &&
      effectiveRemaining !== undefined &&
      effectiveResetMs !== undefined &&
      Number.isSafeInteger(effectiveResetMs)
        ? {
            remaining: effectiveRemaining,
            resetAt: now + effectiveResetMs,
            limit: this.parseIntegerHeader(
              this.getHeaderValue(headers, this.options.rateLimitHeaders.limit),
            ),
          }
        : undefined;
    const hasRateLimitErrorStatus = statusCode === 429 || statusCode === 503;

    let waitMs: number | undefined;

    if (retryAfterMs !== undefined) {
      waitMs = retryAfterMs;
    } else if (
      effectiveResetMs !== undefined &&
      (hasRateLimitErrorStatus ||
        (effectiveRemaining !== undefined && effectiveRemaining <= 0))
    ) {
      waitMs = effectiveResetMs;
    }

    if (waitMs === undefined || waitMs <= 0) {
      return budget;
    }

    const scope = this.resolveRateLimitKey(url);
    const cooldownUntilMs = now + waitMs;

    // Keep a synchronous dispatch guard even when a remote store persists
    // cooldowns. A second network read after admission could age the local slot.
    const store = this.stores.rateLimit;
    const guard = store?.setCooldown
      ? storeCooldowns.get(store)
      : this.serverCooldowns;
    guard?.set(scope, Math.max(guard.get(scope) ?? 0, cooldownUntilMs));
    await this.stores.rateLimit?.setCooldown?.(scope, cooldownUntilMs);

    if (eventContext) {
      this.emitEvent({
        ...this.eventBase(eventContext),
        type: 'serverCooldown:set',
        resourceKey: scope,
        waitMs,
        status: statusCode,
        attempt,
      });
    }
    return budget;
  }

  private async readCooldown(scope: string): Promise<number | undefined> {
    if (this.stores.rateLimit?.getCooldown) {
      return this.stores.rateLimit.getCooldown(scope);
    }
    return this.serverCooldowns.get(scope);
  }

  private async removeCooldown(scope: string): Promise<void> {
    if (this.stores.rateLimit?.clearCooldown) {
      await this.stores.rateLimit.clearCooldown(scope);
    } else {
      this.serverCooldowns.delete(scope);
    }
  }

  private async enforceServerCooldown(
    url: string,
    signal?: AbortSignal,
    forceWait = false,
    eventContext?: RequestEventContext,
    pacer?: ResponsePacer,
    preview = false,
    dispatchStartedAt?: number,
  ): Promise<void | 'retry'> {
    const scope = eventContext?.resourceKey ?? this.resolveRateLimitKey(url);
    const startedAt = dispatchStartedAt ?? Date.now();

    // Re-check cooldown after each sleep so we never proceed while a server
    // cooldown is still active. This avoids bypassing limits when cooldown
    // duration is longer than maxWaitTime.
    while (true) {
      const dispatch = dispatchStartedAt !== undefined;
      const external = dispatch
        ? undefined
        : await this.awaitAdmission(this.readCooldown(scope), scope, signal);
      const local = this.serverCooldowns.get(scope);
      let waitMs = Math.max(external ?? 0, local ?? 0) - Date.now();
      let paced = false;
      if (waitMs <= 0) {
        if (local) this.serverCooldowns.delete(scope);
        if (external)
          await this.awaitAdmission(this.removeCooldown(scope), scope, signal);
        if (!pacer) return;
        signal?.throwIfAborted();
        const slot =
          dispatch || preview
            ? pacer.checkSlot!(scope, dispatch ? 'reserve' : 'preview')
            : pacer.acquire(scope);
        if (typeof slot === 'number') {
          if (slot === 0) return;
          waitMs = slot;
        } else {
          waitMs = await this.awaitReservation(
            slot,
            pacer,
            scope,
            this.options.maxWaitTime - (Date.now() - startedAt),
            signal,
          );
          if (waitMs === 0) return;
        }
        if (!Number.isFinite(waitMs) || waitMs < 0)
          throw new RangeError('Invalid response pacer delay');
        paced = true;
      }

      if (this.options.throwOnRateLimit && !forceWait) {
        const error = new Error(
          `Rate limit exceeded for resource '${scope}'. Wait ${waitMs}ms before retrying.`,
        );
        if (eventContext) {
          this.emitEvent({
            ...this.eventBase(eventContext),
            type: 'rateLimit:throw',
            resourceKey: scope,
            source: 'serverCooldown',
            ...(paced && { paced }),
            waitMs,
            error,
          });
        }
        throw error;
      }

      const elapsedMs = Date.now() - startedAt;
      const remainingWaitBudgetMs = this.options.maxWaitTime - elapsedMs;

      if (remainingWaitBudgetMs <= 0) {
        const error = new Error(
          `Rate limit wait exceeded maxWaitTime (${this.options.maxWaitTime}ms) for resource '${scope}'.`,
        );
        if (eventContext) {
          this.emitEvent({
            ...this.eventBase(eventContext),
            type: 'rateLimit:throw',
            resourceKey: scope,
            source: 'serverCooldown',
            ...(paced && { paced }),
            waitMs,
            error,
          });
        }
        throw error;
      }

      const waitDurationMs = Math.min(waitMs, remainingWaitBudgetMs);
      if (eventContext) {
        this.emitEvent({
          ...this.eventBase(eventContext),
          type: 'rateLimit:wait',
          resourceKey: scope,
          source: 'serverCooldown',
          ...(paced && { paced }),
          waitMs: waitDurationMs,
        });
      }
      await wait(waitDurationMs, signal);
      if (dispatchStartedAt !== undefined) return 'retry';
    }
  }

  private async reserveRequest(
    url: string,
    priority: RequestPriority,
    context: RequestEventContext,
    signal?: AbortSignal,
    retry = false,
    previous?: RateLimitGrant,
  ): Promise<RateLimitGrant | undefined> {
    await this.enforceServerCooldown(url, signal, retry, context);
    if (this.options.pacer) signal?.throwIfAborted();
    const store = this.stores.rateLimit as AdaptiveRateLimitStore | undefined;
    if (!store) return;
    if (previous && previous.resetTime.getTime() > Date.now()) return previous;
    const result = await this.enforceStoreRateLimit(
      context.resourceKey,
      priority,
      signal,
      context,
    );
    if (typeof result !== 'boolean') return result;
    if (!result) {
      if (this.options.pacer) signal?.throwIfAborted();
      await this.awaitAdmission(
        store.record(context.resourceKey, priority),
        context.resourceKey,
        signal,
      );
    }
    return undefined;
  }

  private async enforceStoreRateLimit(
    resource: string,
    priority: RequestPriority,
    signal?: AbortSignal,
    eventContext?: RequestEventContext,
  ): Promise<boolean | RateLimitGrant> {
    const rateLimit = this.stores.rateLimit as AdaptiveRateLimitStore;
    const startedAt = Date.now();
    const hasAtomicAcquire = typeof rateLimit.acquire === 'function';

    let grant: RateLimitGrant | undefined;
    const canProceedNow = async (): Promise<boolean> => {
      if (rateLimit.acquireWithWindow) {
        // An expired acknowledgement is not a refusal. Try the current
        // window once, without polling a broken store indefinitely.
        for (let attempt = 0; attempt < 2; attempt++) {
          const result = await this.awaitAdmission(
            rateLimit.acquireWithWindow(resource, priority),
            resource,
            signal,
          );
          if (!result) return false;
          const until = result.resetTime.getTime();
          if (!Number.isFinite(until))
            throw new Error('Rate limit store returned an invalid reset time');
          if (until <= Date.now()) continue;
          grant = result;
          return true;
        }
        throw new Error('Rate limit store returned an expired reset time');
      }
      if (hasAtomicAcquire) {
        return this.awaitAdmission(
          rateLimit.acquire!(resource, priority),
          resource,
          signal,
        );
      }
      return this.awaitAdmission(
        rateLimit.canProceed(resource, priority),
        resource,
        signal,
      );
    };

    if (this.options.throwOnRateLimit) {
      const canProceed = await canProceedNow();
      if (!canProceed) {
        const waitTime = await this.awaitAdmission(
          rateLimit.getWaitTime(resource, priority),
          resource,
          signal,
        );
        const error = new Error(
          `Rate limit exceeded for resource '${resource}'. Wait ${waitTime}ms before retrying.`,
        );
        if (eventContext) {
          this.emitEvent({
            ...this.eventBase(eventContext),
            type: 'rateLimit:throw',
            resourceKey: resource,
            source: 'store',
            waitMs: waitTime,
            error,
          });
        }
        throw error;
      }
      return grant ?? hasAtomicAcquire;
    }

    // Keep polling + waiting until the store explicitly allows the request or
    // we exhaust maxWaitTime. A single one-off sleep can otherwise let a request
    // through while still over limit.
    while (!(await canProceedNow())) {
      const suggestedWaitMs = await this.awaitAdmission(
        rateLimit.getWaitTime(resource, priority),
        resource,
        signal,
      );
      const elapsedMs = Date.now() - startedAt;
      const remainingWaitBudgetMs = this.options.maxWaitTime - elapsedMs;

      if (remainingWaitBudgetMs <= 0) {
        const error = new Error(
          `Rate limit wait exceeded maxWaitTime (${this.options.maxWaitTime}ms) for resource '${resource}'.`,
        );
        if (eventContext) {
          this.emitEvent({
            ...this.eventBase(eventContext),
            type: 'rateLimit:throw',
            resourceKey: resource,
            source: 'store',
            waitMs: suggestedWaitMs,
            error,
          });
        }
        throw error;
      }

      // If a store reports "blocked" but no wait time, use a tiny backoff to
      // avoid a tight CPU loop while still converging quickly.
      const waitTime =
        suggestedWaitMs > 0
          ? Math.min(suggestedWaitMs, remainingWaitBudgetMs)
          : Math.min(25, remainingWaitBudgetMs);

      if (eventContext) {
        this.emitEvent({
          ...this.eventBase(eventContext),
          type: 'rateLimit:wait',
          resourceKey: resource,
          source: 'store',
          waitMs: waitTime,
        });
      }
      await wait(waitTime, signal);
    }

    return grant ?? hasAtomicAcquire;
  }

  /**
   * Wait for all pending background revalidations to complete.
   * Primarily useful in tests to avoid dangling promises.
   */
  async flushRevalidations(): Promise<void> {
    await Promise.allSettled(this.pendingRevalidations);
    this.pendingRevalidations = [];
  }

  /**
   * Synchronous count of `get()` calls currently in-flight on this client.
   *
   * Includes requests being executed by this client as well as requests
   * waiting on an in-flight deduplicated request. This is the basis for a
   * synchronous queue-depth probe, complementing the asynchronous
   * `dedupe:owner` / `dedupe:join` observability events.
   *
   * Pass a `resourceKey` to scope the count to a single rate-limit bucket
   * (as produced by `resourceKeyResolver`, or the URL origin by default).
   * Omit it for the total across all resources.
   *
   * @param resourceKey Optional rate-limit resource key to scope the count.
   * @returns The number of in-flight requests (for the given resource, or total).
   */
  getPendingRequestCount(resourceKey?: string): number {
    if (resourceKey !== undefined) {
      return this.pendingRequestCounts.get(resourceKey) ?? 0;
    }

    let total = 0;
    for (const count of this.pendingRequestCounts.values()) {
      total += count;
    }
    return total;
  }

  private async backgroundRevalidate(
    token: symbol,
    url: string,
    hash: string,
    entry: CacheEntry<unknown>,
    eventContext: RequestEventContext,
    requestHeaders?: Record<string, string>,
    cacheConfig?: {
      cacheTTL: number;
      cacheOverrides?: CacheOverrideOptions;
    },
    tags?: Array<string>,
    prepared?: RequestInit,
  ): Promise<void> {
    const fetchHeaders = new Headers(requestHeaders);
    if (entry.metadata.etag) {
      fetchHeaders.set('If-None-Match', entry.metadata.etag);
    }
    if (entry.metadata.lastModified) {
      fetchHeaders.set('If-Modified-Since', entry.metadata.lastModified);
    }

    const revalidationStartedAt = Date.now();

    try {
      if (!this.options.pacer && !this.stores.rateLimit?.acquireWithWindow)
        await this.reserveRequest(url, 'background', eventContext);
      let revalInit: RequestInit = { ...prepared, headers: fetchHeaders };
      if (!prepared && this.options.requestInterceptor) {
        revalInit = await this.options.requestInterceptor(url, revalInit);
      }

      const revalFetchFn = this.options.fetchFn ?? globalThis.fetch;
      const response = await this.fetchAttempt(
        url,
        eventContext,
        undefined,
        1,
        'background',
        () => revalFetchFn(url, revalInit),
      );

      /* v8 ignore next -- cacheConfig is always provided by resolveCacheConfig() */
      const resolvedTTL = cacheConfig?.cacheTTL ?? this.options.cacheTTL;
      const resolvedOverrides =
        cacheConfig?.cacheOverrides ?? this.options.cacheOverrides;

      if (response.status === 304) {
        const refreshed = refreshCacheEntry(entry, response.headers);
        if (this.activeRefreshes.get(hash) !== token) return;
        await this.cacheSet(
          hash,
          refreshed,
          resolvedTTL,
          tags,
          resolvedOverrides,
        );
        this.emitEvent({
          ...this.eventBase(eventContext),
          type: 'cache:revalidate',
          cacheKey: hash,
          phase: 'notModified',
          status: response.status,
          durationMs: Date.now() - revalidationStartedAt,
        });
        return;
      }

      if (response.ok) {
        const parsedBody = await this.parseResponseBody(response);
        let data: unknown = parsedBody.data;
        if (this.options.responseTransformer && data !== undefined) {
          data = this.options.responseTransformer(data);
        }
        if (this.options.responseHandler) {
          data = this.options.responseHandler(data);
        }
        const newEntry = createCacheEntry(
          data,
          response.headers,
          response.status,
        );
        if (newEntry.metadata.varyHeaders) {
          const varyFields = parseVaryHeader(newEntry.metadata.varyHeaders);
          newEntry.metadata.varyValues = captureVaryValues(
            varyFields,
            Object.fromEntries(new Headers(revalInit.headers)),
          );
        }
        if (this.activeRefreshes.get(hash) !== token) return;
        await this.cacheSet(
          hash,
          newEntry,
          resolvedTTL,
          tags,
          resolvedOverrides,
        );
        this.emitEvent({
          ...this.eventBase(eventContext),
          type: 'cache:revalidate',
          cacheKey: hash,
          phase: 'success',
          status: response.status,
          durationMs: Date.now() - revalidationStartedAt,
        });
        return;
      }

      this.emitEvent({
        ...this.eventBase(eventContext),
        type: 'cache:revalidate',
        cacheKey: hash,
        phase: 'error',
        status: response.status,
        error: new Error(
          `Background revalidation failed with status ${response.status}`,
        ),
        durationMs: Date.now() - revalidationStartedAt,
      });
    } catch (error) {
      this.emitEvent({
        ...this.eventBase(eventContext),
        type: 'cache:revalidate',
        cacheKey: hash,
        phase: 'error',
        error: this.toError(error),
        durationMs: Date.now() - revalidationStartedAt,
      });
      // Background revalidation failures are silently ignored.
      // The stale entry remains in the cache and will be served until
      // it falls out of the stale-while-revalidate window.
    }
  }

  private clampTTL(ttl: number, overrides?: CacheOverrideOptions): number {
    if (!overrides) return ttl;
    let clamped = ttl;
    if (overrides.minimumTTL !== undefined) {
      clamped = Math.max(clamped, overrides.minimumTTL);
    }
    if (overrides.maximumTTL !== undefined) {
      clamped = Math.min(clamped, overrides.maximumTTL);
    }
    return clamped;
  }

  private resolveCacheConfig(
    perRequestTTL?: number,
    perRequestOverrides?: CacheOverrideOptions,
  ): { cacheTTL: number; cacheOverrides?: CacheOverrideOptions } {
    const cacheTTL = perRequestTTL ?? this.options.cacheTTL;

    if (!perRequestOverrides) {
      return { cacheTTL, cacheOverrides: this.options.cacheOverrides };
    }

    const base = this.options.cacheOverrides ?? {};
    return {
      cacheTTL,
      cacheOverrides: {
        ...base,
        ...perRequestOverrides,
      },
    };
  }

  private isServerErrorOrNetworkFailure(error: unknown): boolean {
    if (this.isHttpErrorContext(error)) {
      if (error.response.status >= 500) return true;
    }
    if (error instanceof NetworkFailure) return true;
    return false;
  }

  private generateClientError(err: unknown): Error {
    // HTTP errors: the consumer classifies these
    if (this.isHttpErrorContext(err)) {
      if (this.options.errorHandler) {
        return this.options.errorHandler(err);
      }
      return this.defaultHttpError(err);
    }

    // Non-HTTP errors (network failures, unexpected throws): toolkit owns these
    if (err instanceof Error) {
      return new HttpClientError(err.message);
    }
    return new HttpClientError(String(err));
  }

  private isHttpErrorContext(err: unknown): err is HttpErrorContext {
    return (
      err != null &&
      typeof err === 'object' &&
      'url' in err &&
      'response' in err &&
      typeof (err as HttpErrorContext).response?.status === 'number'
    );
  }

  private defaultHttpError(ctx: HttpErrorContext): HttpClientError {
    const bodyMessage =
      typeof ctx.response.data === 'object' && ctx.response.data !== null
        ? (ctx.response.data as { message?: string }).message
        : undefined;
    const message = bodyMessage
      ? `${ctx.message}, ${bodyMessage}`
      : ctx.message;
    return new HttpClientError(message, ctx.response.status, {
      data: ctx.response.data,
      headers: ctx.response.headers,
    });
  }

  private static RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);

  private resolveRetryConfig(
    perRequest?: RetryOptions | false,
  ):
    | (Required<
        Pick<RetryOptions, 'baseDelay' | 'jitter' | 'maxDelay' | 'maxRetries'>
      > &
        Pick<RetryOptions, 'onRetry' | 'retryCondition'>)
    | null {
    // Per-request `false` disables retries for this call
    if (perRequest === false) return null;
    // Constructor `false` disables retries globally
    if (this.options.retry === false) return null;

    const base = (
      typeof this.options.retry === 'object' ? this.options.retry : {}
    ) as RetryOptions;
    const override = (
      typeof perRequest === 'object' ? perRequest : {}
    ) as RetryOptions;

    // No retry config provided at all → retries disabled
    if (this.options.retry === undefined && perRequest === undefined)
      return null;

    return {
      baseDelay: override.baseDelay ?? base.baseDelay ?? 1000,
      jitter: override.jitter ?? base.jitter ?? 'full',
      maxDelay: override.maxDelay ?? base.maxDelay ?? 30000,
      maxRetries: override.maxRetries ?? base.maxRetries ?? 3,
      onRetry: override.onRetry ?? base.onRetry,
      retryCondition: override.retryCondition ?? base.retryCondition,
    };
  }

  private calculateRetryDelay(
    attempt: number,
    baseDelay: number,
    maxDelay: number,
    jitter: 'full' | 'none',
    retryAfterMs?: number,
  ): number {
    const exponentialDelay = baseDelay * Math.pow(2, attempt - 1);
    const cappedDelay = Math.min(exponentialDelay, maxDelay);
    const jitteredDelay =
      jitter === 'full' ? Math.floor(Math.random() * cappedDelay) : cappedDelay;
    // Retry-After from server takes precedence when larger
    if (retryAfterMs !== undefined && retryAfterMs > jitteredDelay) {
      return retryAfterMs;
    }
    return jitteredDelay;
  }

  private createRetryContext(
    error: Error | HttpErrorContext,
    url: string,
  ): RetryContext {
    let statusCode: number | undefined;
    let retryAfterMs: number | undefined;

    if (this.isHttpErrorContext(error)) {
      statusCode = error.response.status;
      const retryAfterRaw = this.getHeaderValue(
        error.response.headers,
        this.options.rateLimitHeaders.retryAfter,
      );
      retryAfterMs = this.parseRetryAfterMs(retryAfterRaw);
    }

    return { error, retryAfterMs, statusCode, url };
  }

  private isDefaultRetryableRequest(
    error: Error | HttpErrorContext,
    statusCode?: number,
  ): boolean {
    if (statusCode !== undefined) {
      return HttpClient.RETRYABLE_STATUS_CODES.has(statusCode);
    }

    return error instanceof TypeError;
  }

  private emitRetryExhausted(
    error: Error | HttpErrorContext,
    retryConfig: NonNullable<ReturnType<HttpClient['resolveRetryConfig']>>,
    attempt: number,
    url: string,
    eventContext: RequestEventContext,
    hasScheduledRetry: boolean,
  ): void {
    const context = this.createRetryContext(error, url);
    const shouldEmit = retryConfig.retryCondition
      ? hasScheduledRetry
      : this.isDefaultRetryableRequest(error, context.statusCode);

    if (!shouldEmit) {
      return;
    }

    this.emitEvent({
      ...this.eventBase(eventContext),
      type: 'retry:exhausted',
      attempt,
      status: context.statusCode,
      error: context.error,
    });
  }

  private isRetryableRequest(
    error: Error | HttpErrorContext,
    retryConfig: NonNullable<ReturnType<HttpClient['resolveRetryConfig']>>,
    attempt: number,
    url: string,
  ): { shouldRetry: boolean; context: RetryContext } {
    const context = this.createRetryContext(error, url);

    // Custom condition overrides default logic
    if (retryConfig.retryCondition) {
      return {
        shouldRetry: retryConfig.retryCondition(context, attempt),
        context,
      };
    }

    return {
      shouldRetry: this.isDefaultRetryableRequest(error, context.statusCode),
      context,
    };
  }

  private async parseResponseBody(
    response: Response,
  ): Promise<ParsedResponseBody> {
    if (response.status === 204 || response.status === 205) {
      return { data: undefined };
    }

    const rawBody = await response.text();
    if (!rawBody) {
      return { data: undefined };
    }

    const contentType =
      response.headers.get('content-type')?.toLowerCase() ?? '';
    const shouldAttemptJsonParsing =
      contentType.includes('application/json') ||
      contentType.includes('+json') ||
      rawBody.trimStart().startsWith('{') ||
      rawBody.trimStart().startsWith('[');

    if (!shouldAttemptJsonParsing) {
      return { data: rawBody };
    }

    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (typeof parsed === 'object' && parsed !== null) {
        return { data: parsed };
      }

      return { data: parsed };
    } catch {
      return { data: rawBody };
    }
  }

  private async executeFetch(
    url: string,
    fetchHeaders: Headers,
    signal: AbortSignal | undefined,
    retryConfig: NonNullable<
      ReturnType<HttpClient['resolveRetryConfig']>
    > | null,
    staleEntry: CacheEntry<unknown> | undefined,
    eventContext: RequestEventContext,
    priority: RequestPriority,
    prepared?: RequestInit,
  ): Promise<
    | { notModified: true; refreshedEntry: CacheEntry<unknown> }
    | {
        notModified: false;
        response: Response;
        parsedBody: ParsedResponseBody;
        sentHeaders?: HeadersInit;
      }
  > {
    const maxAttempts = retryConfig ? retryConfig.maxRetries + 1 : 1;
    let hasScheduledRetry = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      // Re-check server cooldown between retries — the previous attempt may
      // have set a cooldown via applyServerRateLimitHints. Always wait (never
      // throw) since the retry mechanism is handling recovery.
      if (attempt > 1) {
        await this.enforceServerCooldown(url, signal, true, eventContext);
      }

      let readingNetwork = false;
      try {
        let fetchInit: RequestInit = { signal };
        if ([...fetchHeaders].length > 0) {
          fetchInit.headers = new Headers(fetchHeaders);
        }

        // Re-run interceptor each attempt (auth tokens may refresh)
        if (prepared && attempt === 1) {
          const effective = new Headers(prepared.headers);
          for (const key of ['if-none-match', 'if-modified-since']) {
            const validator = fetchHeaders.get(key);
            if (validator && staleEntry) effective.set(key, validator);
          }
          fetchInit = { ...prepared, headers: effective };
        } else if (this.options.requestInterceptor) {
          fetchInit = await this.options.requestInterceptor(url, fetchInit);
        }

        const fetchFn = this.options.fetchFn ?? globalThis.fetch;
        const response = await this.fetchAttempt(
          url,
          eventContext,
          signal,
          attempt,
          priority,
          async () => {
            readingNetwork = true;
            const result = await fetchFn(url, fetchInit);
            readingNetwork = false;
            return result;
          },
        );

        // Handle 304 Not Modified — must be checked BEFORE !response.ok
        if (response.status === 304 && staleEntry) {
          return {
            notModified: true,
            refreshedEntry: refreshCacheEntry(staleEntry, response.headers),
          };
        }

        readingNetwork = true;
        const parsedBody = await this.parseResponseBody(response);
        readingNetwork = false;

        if (!response.ok) {
          const httpError: HttpErrorContext = {
            message: `Request failed with status ${response.status}`,
            url,
            response: {
              status: response.status,
              data: parsedBody.data,
              headers: response.headers,
            },
          };

          // Check if we should retry this error
          if (retryConfig && attempt < maxAttempts) {
            const { shouldRetry, context } = this.isRetryableRequest(
              httpError,
              retryConfig,
              attempt,
              url,
            );
            if (shouldRetry) {
              const delay = this.calculateRetryDelay(
                attempt,
                retryConfig.baseDelay,
                retryConfig.maxDelay,
                retryConfig.jitter,
                context.retryAfterMs,
              );
              if (retryConfig.onRetry?.(context, attempt, delay) === false)
                throw httpError;
              hasScheduledRetry = true;
              this.emitEvent({
                ...this.eventBase(eventContext),
                type: 'retry:scheduled',
                attempt,
                waitMs: delay,
                status: context.statusCode,
                error: context.error,
              });

              await wait(delay, signal);
              continue;
            }
          }

          if (retryConfig && attempt >= maxAttempts) {
            this.emitRetryExhausted(
              httpError,
              retryConfig,
              attempt,
              url,
              eventContext,
              hasScheduledRetry,
            );
          }

          throw httpError;
        }

        return {
          notModified: false,
          response,
          parsedBody,
          sentHeaders: fetchInit.headers,
        };
      } catch (fetchError) {
        // AbortError always propagates immediately — no retry
        if (fetchError instanceof Error && fetchError.name === 'AbortError') {
          throw fetchError;
        }

        if (!readingNetwork) throw fetchError;
        // Network errors (TypeError) — may be retryable
        if (
          fetchError instanceof TypeError &&
          retryConfig &&
          attempt < maxAttempts
        ) {
          const { shouldRetry, context } = this.isRetryableRequest(
            fetchError,
            retryConfig,
            attempt,
            url,
          );
          if (shouldRetry) {
            const delay = this.calculateRetryDelay(
              attempt,
              retryConfig.baseDelay,
              retryConfig.maxDelay,
              retryConfig.jitter,
              context.retryAfterMs,
            );
            if (retryConfig.onRetry?.(context, attempt, delay) === false)
              throw fetchError;
            hasScheduledRetry = true;
            this.emitEvent({
              ...this.eventBase(eventContext),
              type: 'retry:scheduled',
              attempt,
              waitMs: delay,
              status: context.statusCode,
              error: context.error,
            });

            await wait(delay, signal);
            continue;
          }
        }

        if (
          fetchError instanceof TypeError &&
          retryConfig &&
          attempt >= maxAttempts
        ) {
          this.emitRetryExhausted(
            fetchError,
            retryConfig,
            attempt,
            url,
            eventContext,
            hasScheduledRetry,
          );
        }

        if (fetchError instanceof TypeError)
          throw new NetworkFailure(fetchError.message, { cause: fetchError });
        throw fetchError;
      }
      /* v8 ignore next */
    }

    /* v8 ignore next 2 -- unreachable: the loop always returns or throws */
    throw new Error('Unexpected end of retry loop');
  }

  /**
   * Clear this client's cached entries. By default only entries belonging to
   * this client are removed (keys prefixed with `name:`). When
   * `cache.globalScope` is `true` the entire cache is cleared.
   */
  async clearCache(): Promise<void> {
    if (!this.stores.cache) return;
    this.activeRefreshes.clear();
    await this.stores.cache.clear(
      this.options.cacheScope ? `${this.options.cacheScope}:` : undefined,
    );
  }

  /**
   * Invalidate all cache entries associated with the given tag.
   * Tags are scoped to this client unless `cache.globalScope` is `true`.
   * @returns The number of cache entries that were deleted, or 0 if no cache store is configured.
   */
  async invalidateByTag(tag: string): Promise<number> {
    if (!this.stores.cache) return 0;
    this.activeRefreshes.clear();
    return this.stores.cache.invalidateByTag(this.scopeTag(tag));
  }

  /**
   * Invalidate all cache entries associated with any of the given tags.
   * Tags are scoped to this client unless `cache.globalScope` is `true`.
   * @returns The number of cache entries that were deleted, or 0 if no cache store is configured.
   */
  async invalidateByTags(tags: Array<string>): Promise<number> {
    if (!this.stores.cache) return 0;
    this.activeRefreshes.clear();
    return this.stores.cache.invalidateByTags(this.scopeTags(tags));
  }

  async get<Result>(
    url: string,
    options: {
      signal?: AbortSignal;
      priority?: RequestPriority;
      headers?: Record<string, string>;
      retry?: RetryOptions | false;
      cache?: PerRequestCacheOptions;
    } = {},
  ): Promise<Result> {
    const { signal, priority = 'background' } = options;
    let headers =
      options.headers && Object.fromEntries(new Headers(options.headers));
    const { endpoint, params } = this.parseUrlForHashing(url);
    const rawHash = hashRequest(endpoint, params);
    let prepared: RequestInit | undefined;
    let dedupeKey = rawHash;
    const cacheHash = this.scopeKey(rawHash);
    const resource = this.resolveRateLimitKey(url);
    const cacheConfig = this.resolveCacheConfig(
      options.cache?.ttl,
      options.cache?.overrides,
    );
    const requestContext: RequestEventContext = {
      requestId: this.nextRequestId(),
      url,
      method: 'GET',
      resourceKey: resource,
      cacheKey: cacheHash,
      startedAt: Date.now(),
    };
    let cacheRevalidationStartedAt: number | undefined;

    const emitCacheRevalidationScheduled = (
      entry: CacheEntry<unknown>,
    ): void => {
      cacheRevalidationStartedAt = Date.now();
      this.emitEvent({
        ...this.eventBase(requestContext),
        type: 'cache:revalidate',
        cacheKey: cacheHash,
        phase: 'scheduled',
        status: entry.metadata.statusCode,
      });
    };

    const emitCacheRevalidationOutcome = (
      phase: 'success' | 'error' | 'notModified',
      details: {
        status?: number;
        error?: Error;
      } = {},
    ): void => {
      if (cacheRevalidationStartedAt === undefined) {
        return;
      }

      this.emitEvent({
        ...this.eventBase(requestContext),
        type: 'cache:revalidate',
        cacheKey: cacheHash,
        phase,
        status: details.status,
        error: details.error,
        durationMs: Date.now() - cacheRevalidationStartedAt,
      });
      cacheRevalidationStartedAt = undefined;
    };

    // Track stale entry for conditional requests and stale-if-error fallback
    let staleEntry: CacheEntry<unknown> | undefined;
    let ownedJobId: string | undefined;
    let staleCandidate: CacheEntry<unknown> | undefined;

    this.pendingRequestCounts.set(
      resource,
      (this.pendingRequestCounts.get(resource) ?? 0) + 1,
    );

    this.emitEvent({
      ...this.eventBase(requestContext),
      type: 'request:start',
    });
    try {
      const cachedResult = this.stores.cache
        ? await this.stores.cache.get(cacheHash)
        : undefined;
      // Reuse the intercepted init for the first attempt when request identity depends on it.
      if (
        this.options.requestInterceptor &&
        (this.stores.dedupe ||
          (isCacheEntry(cachedResult) && cachedResult.metadata.varyHeaders))
      ) {
        prepared = await this.options.requestInterceptor(url, {
          signal,
          ...(headers && { headers: new Headers(headers) }),
        });
        headers = Object.fromEntries(new Headers(prepared.headers));
      }
      if (this.stores.dedupe && headers && Object.keys(headers).length)
        dedupeKey = hashRequest(rawHash, headers);
      if (this.stores.cache) {
        if (cachedResult === undefined) {
          this.emitEvent({
            ...this.eventBase(requestContext),
            type: 'cache:miss',
            cacheKey: cacheHash,
            cacheStatus: 'miss',
          });
        } else if (!isCacheEntry(cachedResult)) {
          this.emitEvent({
            ...this.eventBase(requestContext),
            type: 'cache:miss',
            cacheKey: cacheHash,
            cacheStatus: 'unusable',
          });
        } else {
          const entry = cachedResult as CacheEntry<unknown>;

          // Vary mismatch → treat as cache miss
          if (
            !varyMatches(
              entry.metadata.varyValues,
              entry.metadata.varyHeaders,
              headers ?? {},
            )
          ) {
            this.emitEvent({
              ...this.eventBase(requestContext),
              type: 'cache:miss',
              cacheKey: cacheHash,
              cacheStatus: 'vary-mismatch',
            });
            // fall through to fetch
          } else {
            const status = getFreshnessStatus(entry.metadata);

            switch (status) {
              case 'fresh':
                this.emitEvent({
                  ...this.eventBase(requestContext),
                  type: 'cache:hit',
                  cacheKey: cacheHash,
                  cacheStatus: 'fresh',
                  status: entry.metadata.statusCode,
                });
                this.emitRequestSuccess(
                  requestContext,
                  entry.metadata.statusCode,
                );
                return entry.value as Result;

              case 'no-cache':
                if (cacheConfig.cacheOverrides?.ignoreNoCache) {
                  this.emitEvent({
                    ...this.eventBase(requestContext),
                    type: 'cache:hit',
                    cacheKey: cacheHash,
                    cacheStatus: 'no-cache',
                    status: entry.metadata.statusCode,
                  });
                  this.emitRequestSuccess(
                    requestContext,
                    entry.metadata.statusCode,
                  );
                  return entry.value as Result;
                }
                this.emitEvent({
                  ...this.eventBase(requestContext),
                  type: 'cache:stale',
                  cacheKey: cacheHash,
                  cacheStatus: 'no-cache',
                  status: entry.metadata.statusCode,
                });
                staleEntry = entry;
                emitCacheRevalidationScheduled(entry);
                break;

              case 'must-revalidate':
                this.emitEvent({
                  ...this.eventBase(requestContext),
                  type: 'cache:stale',
                  cacheKey: cacheHash,
                  cacheStatus: 'must-revalidate',
                  status: entry.metadata.statusCode,
                });
                staleEntry = entry;
                emitCacheRevalidationScheduled(entry);
                break;

              case 'stale-while-revalidate': {
                this.emitEvent({
                  ...this.eventBase(requestContext),
                  type: 'cache:stale',
                  cacheKey: cacheHash,
                  cacheStatus: 'stale-while-revalidate',
                  status: entry.metadata.statusCode,
                });
                if (!this.activeRefreshes.has(cacheHash)) {
                  const token = Symbol();
                  this.activeRefreshes.set(cacheHash, token);
                  this.emitEvent({
                    ...this.eventBase(requestContext),
                    type: 'cache:revalidate',
                    cacheKey: cacheHash,
                    phase: 'scheduled',
                    status: entry.metadata.statusCode,
                  });
                  // Serve stale immediately, revalidate in background
                  const revalidation = this.backgroundRevalidate(
                    token,
                    url,
                    cacheHash,
                    entry,
                    requestContext,
                    headers,
                    cacheConfig,
                    options.cache?.tags,
                    prepared,
                  );
                  this.pendingRevalidations.push(revalidation);
                  // Cleanup resolved promises periodically
                  revalidation.finally(() => {
                    if (this.activeRefreshes.get(cacheHash) === token)
                      this.activeRefreshes.delete(cacheHash);
                    this.pendingRevalidations =
                      this.pendingRevalidations.filter(
                        (p) => p !== revalidation,
                      );
                  });
                }
                this.emitEvent({
                  ...this.eventBase(requestContext),
                  type: 'cache:hit',
                  cacheKey: cacheHash,
                  cacheStatus: 'stale-while-revalidate',
                  status: entry.metadata.statusCode,
                });
                this.emitRequestSuccess(
                  requestContext,
                  entry.metadata.statusCode,
                );
                return entry.value as Result;
              }

              case 'stale-if-error':
                this.emitEvent({
                  ...this.eventBase(requestContext),
                  type: 'cache:stale',
                  cacheKey: cacheHash,
                  cacheStatus: 'stale-if-error',
                  status: entry.metadata.statusCode,
                });
                // Attempt fresh fetch, fall back to stale on error
                staleCandidate = entry;
                staleEntry = entry; // Also use for conditional request
                emitCacheRevalidationScheduled(entry);
                break;

              case 'stale':
                this.emitEvent({
                  ...this.eventBase(requestContext),
                  type: 'cache:stale',
                  cacheKey: cacheHash,
                  cacheStatus: 'stale',
                  status: entry.metadata.statusCode,
                });
                staleEntry = entry;
                emitCacheRevalidationScheduled(entry);
                break;
            }
          }
        }
      }

      // 2. Deduplication — check for in-progress request
      if (this.stores.dedupe) {
        const dedupeStartedAt = Date.now();
        const existingResult =
          !this.stores.dedupe.registerOrJoin &&
          (await this.stores.dedupe.isInProgress(dedupeKey))
            ? await waitForJob(this.stores.dedupe.waitFor(dedupeKey), signal)
            : undefined;
        if (existingResult !== undefined) {
          this.emitEvent({
            ...this.eventBase(requestContext),
            type: 'dedupe:join',
            dedupeKey,
            durationMs: Date.now() - dedupeStartedAt,
          });
          this.emitRequestSuccess(requestContext);
          return existingResult as Result;
        }

        if (this.stores.dedupe.registerOrJoin) {
          const registration =
            await this.stores.dedupe.registerOrJoin(dedupeKey);

          if (registration.isOwner) ownedJobId = registration.jobId;
          if (!registration.isOwner) {
            this.emitEvent({
              ...this.eventBase(requestContext),
              type: 'dedupe:join',
              dedupeKey,
            });
            const joinedResult = await waitForJob(
              this.stores.dedupe.waitFor(dedupeKey),
              signal,
            );
            if (joinedResult !== undefined) {
              this.emitRequestSuccess(requestContext);
              return unpackJobResult(
                joinedResult,
                registration.jobId,
              ) as Result;
            }
          } else {
            this.emitEvent({
              ...this.eventBase(requestContext),
              type: 'dedupe:owner',
              dedupeKey,
            });
          }
        } else {
          ownedJobId = await this.stores.dedupe.register(dedupeKey);
          this.emitEvent({
            ...this.eventBase(requestContext),
            type: 'dedupe:owner',
            dedupeKey,
          });
        }
      }

      if (!this.options.pacer && !this.stores.rateLimit?.acquireWithWindow)
        await this.reserveRequest(url, priority, requestContext, signal);
      // 4. Execute the actual HTTP request (with optional retry)
      // Build base headers once — conditional headers on top of user headers
      const fetchHeaders = new Headers(options.headers);
      if (staleEntry) {
        if (staleEntry.metadata.etag) {
          fetchHeaders.set('If-None-Match', staleEntry.metadata.etag);
        }
        if (staleEntry.metadata.lastModified) {
          fetchHeaders.set(
            'If-Modified-Since',
            staleEntry.metadata.lastModified,
          );
        }
      }

      const retryConfig = this.resolveRetryConfig(options.retry);
      const fetchResult = await this.executeFetch(
        url,
        fetchHeaders,
        signal,
        retryConfig,
        staleEntry,
        requestContext,
        priority,
        prepared,
      );

      // Handle 304 Not Modified
      if (fetchResult.notModified) {
        const { refreshedEntry } = fetchResult;

        await this.cacheSet(
          cacheHash,
          refreshedEntry,
          cacheConfig.cacheTTL,
          options.cache?.tags,
          cacheConfig.cacheOverrides,
        );
        emitCacheRevalidationOutcome('notModified', { status: 304 });

        const result = refreshedEntry.value as Result;

        if (ownedJobId !== undefined && this.stores.dedupe) {
          await completeJob(this.stores.dedupe, dedupeKey, ownedJobId, result);
        }

        this.emitRequestSuccess(
          requestContext,
          refreshedEntry.metadata.statusCode,
        );
        return result;
      }

      const { response, parsedBody } = fetchResult;

      // 5. Apply response transformer if provided
      let data: unknown = parsedBody.data;
      if (this.options.responseTransformer && data !== undefined) {
        data = this.options.responseTransformer(data);
      }

      // 6. Apply response handler if provided (for domain-specific validation)
      if (this.options.responseHandler) {
        data = this.options.responseHandler(data);
      }

      const result = data as Result;

      // 8. Cache the result
      if (this.stores.cache) {
        const entry = createCacheEntry(
          result,
          response.headers,
          response.status,
        );
        if (entry.metadata.varyHeaders) {
          const varyFields = parseVaryHeader(entry.metadata.varyHeaders);
          entry.metadata.varyValues = captureVaryValues(
            varyFields,
            Object.fromEntries(new Headers(fetchResult.sentHeaders)),
          );
        }
        await this.cacheSet(
          cacheHash,
          entry,
          cacheConfig.cacheTTL,
          options.cache?.tags,
          cacheConfig.cacheOverrides,
        );
      }

      if (staleEntry) {
        emitCacheRevalidationOutcome('success', { status: response.status });
      }

      // 9. Mark deduplication as complete
      if (ownedJobId !== undefined && this.stores.dedupe) {
        await completeJob(this.stores.dedupe, dedupeKey, ownedJobId, result);
      }

      this.emitRequestSuccess(requestContext, response.status);
      return result;
    } catch (error) {
      // stale-if-error fallback: serve stale entry when origin fails
      if (staleCandidate && this.isServerErrorOrNetworkFailure(error)) {
        const result = staleCandidate.value as Result;
        emitCacheRevalidationOutcome('error', {
          status: this.statusFromError(error),
          error: this.toError(error),
        });
        this.emitEvent({
          ...this.eventBase(requestContext),
          type: 'cache:hit',
          cacheKey: cacheHash,
          cacheStatus: 'stale-if-error',
          status: staleCandidate.metadata.statusCode,
        });

        if (ownedJobId !== undefined && this.stores.dedupe) {
          await completeJob(this.stores.dedupe, dedupeKey, ownedJobId, result);
        }

        this.emitRequestSuccess(
          requestContext,
          staleCandidate.metadata.statusCode,
        );
        return result;
      }

      emitCacheRevalidationOutcome('error', {
        status: this.statusFromError(error),
        error: this.toError(error),
      });

      // Mark deduplication as failed
      if (ownedJobId !== undefined && this.stores.dedupe) {
        await this.stores.dedupe.fail(dedupeKey, error as Error, ownedJobId);
      }

      // Allow callers to detect aborts distinctly – do not wrap AbortError.
      if (error instanceof Error && error.name === 'AbortError') {
        this.emitRequestError(requestContext, error);
        throw error;
      }

      // Already a processed error from the !response.ok branch above
      if (error instanceof HttpClientError) {
        this.emitRequestError(requestContext, error, error.statusCode);
        throw error;
      }

      let clientError: Error;
      try {
        clientError = this.generateClientError(error);
      } catch (generatedError) {
        const emittedError = this.toError(generatedError);
        this.emitRequestError(
          requestContext,
          emittedError,
          this.statusFromError(error) ?? this.statusFromError(emittedError),
        );
        throw generatedError;
      }
      this.emitRequestError(
        requestContext,
        clientError,
        this.statusFromError(error) ?? this.statusFromError(clientError),
      );
      throw clientError;
    } finally {
      const next = (this.pendingRequestCounts.get(resource) ?? 1) - 1;
      if (next > 0) {
        this.pendingRequestCounts.set(resource, next);
      } else {
        this.pendingRequestCounts.delete(resource);
      }
    }
  }
}
