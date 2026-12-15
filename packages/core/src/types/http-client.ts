import type { HttpClientStores } from '../http-client/http-client.js';
import { RequestPriority } from '../stores/rate-limit-store.js';

export interface HttpErrorContext {
  /** Human-readable description, e.g. `"Request failed with status 404"`. */
  message: string;
  /** The URL that was requested. */
  url: string;
  response: {
    /** HTTP status code (e.g. 404, 500). */
    status: number;
    /**
     * Parsed response body. `undefined` for empty bodies and 204/205 responses.
     * JSON responses are parsed into objects/arrays; non-JSON bodies are returned
     * as raw strings.
     */
    data: unknown;
    /** Response headers. */
    headers: Headers;
  };
}

export interface RetryContext {
  error: Error | HttpErrorContext;
  retryAfterMs?: number;
  statusCode?: number;
  url: string;
}

export interface RetryOptions {
  /** Base delay in milliseconds between retries. Default: 1000 */
  baseDelay?: number;
  /** Jitter strategy. `'full'` adds random jitter, `'none'` uses exact backoff. Default: `'full'` */
  jitter?: 'full' | 'none';
  /** Maximum delay in milliseconds between retries. Default: 30000 */
  maxDelay?: number;
  /** Maximum number of retry attempts. Default: 3 */
  maxRetries?: number;
  /** Called before each retry. Return `false` to stop retrying. */
  onRetry?: (context: RetryContext, attempt: number, delay: number) => unknown;
  /** Custom condition to determine if a request should be retried. */
  retryCondition?: (context: RetryContext, attempt: number) => boolean;
}

export interface CacheOverrideOptions {
  /** Cache responses even when Cache-Control: no-store is set */
  ignoreNoStore?: boolean;
  /** Skip revalidation even when Cache-Control: no-cache is set */
  ignoreNoCache?: boolean;
  /** Minimum TTL in seconds — floor on header-derived freshness */
  minimumTTL?: number;
  /** Maximum TTL in seconds — cap on header-derived freshness */
  maximumTTL?: number;
}

/**
 * Per-request cache configuration passed to `HttpClient.get()`.
 *
 * - `ttl` overrides the constructor-level TTL for this request only.
 * - `overrides` is shallow-merged with constructor-level cache overrides.
 * - `tags` associates the resulting cache entry with tags for selective
 *   invalidation via `invalidateByTag()` / `invalidateByTags()`.
 */
export interface PerRequestCacheOptions {
  /** TTL in seconds — overrides the constructor-level TTL for this request. */
  ttl?: number;
  /** Cache overrides shallow-merged with constructor-level overrides. */
  overrides?: CacheOverrideOptions;
  /** Tags associated with the cache entry for selective invalidation. */
  tags?: Array<string>;
}

export interface HttpClientContract {
  /** Name identifying this client instance. */
  readonly name: string;
  /** The store instances backing this client. */
  readonly stores: HttpClientStores;
  /**
   * Invalidate all cache entries associated with the given tag.
   * @returns The number of cache entries that were deleted, or 0 if no cache store is configured.
   */
  invalidateByTag(tag: string): Promise<number>;
  /**
   * Invalidate all cache entries associated with any of the given tags.
   * @returns The number of cache entries that were deleted, or 0 if no cache store is configured.
   */
  invalidateByTags(tags: Array<string>): Promise<number>;
  /**
   * Synchronous count of `get()` calls currently in-flight on this client.
   *
   * Includes requests being executed by this client as well as requests
   * joined onto an in-flight deduplicated request. Useful as a queue-depth
   * probe for backpressure decisions, complementing the asynchronous
   * `dedupe:owner` / `dedupe:join` observability events.
   *
   * Pass a `resourceKey` (as produced by `resourceKeyResolver`, or the URL
   * origin by default) to scope the count to a single rate-limit bucket.
   * Omit it for the total across all resources.
   *
   * @param resourceKey Optional rate-limit resource key to scope the count.
   * @returns The number of in-flight requests (for the given resource, or total).
   */
  getPendingRequestCount(resourceKey?: string): number;
  /**
   * Perform a GET request.
   *
   * @param url     Full request URL
   * @param options Optional configuration – primarily an AbortSignal so
   *                callers can cancel long-running or rate-limited waits.
   */
  get<Result>(
    url: string,
    options?: {
      /**
       * AbortSignal that allows the caller to cancel the request, including any
       * internal rate-limit wait. If the signal is aborted while waiting the
       * promise rejects with an `AbortError`-like `Error` instance.
       */
      signal?: AbortSignal;
      /**
       * Priority level for the request (affects rate limiting behavior)
       */
      priority?: RequestPriority;
      /**
       * Custom headers to send with the request. Also used for Vary-based
       * cache matching — the client captures header values listed in the
       * response's Vary header and checks them on subsequent lookups.
       */
      headers?: Record<string, string>;
      /**
       * Per-request retry configuration. Pass `false` to disable retries for
       * this specific request even if retries are enabled at the constructor level.
       */
      retry?: RetryOptions | false;
      /**
       * Per-request cache options. `ttl` overrides constructor-level TTL;
       * `overrides` are shallow-merged with constructor-level cache overrides.
       */
      cache?: PerRequestCacheOptions;
    },
  ): Promise<Result>;
}
