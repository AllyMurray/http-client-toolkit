# @http-client-toolkit/core

## 5.2.0

### Minor Changes

- 1d984b4: Add optional `acquireWithWindow` to report the expiry of the actual rate limit charge. Use it to avoid duplicate charges when admission or pacing spans a window boundary. Existing boolean `acquire` calls remain supported.

## 5.1.0

### Minor Changes

- d30a678: Add opt-in response pacing with configurable quota headroom, a shareable in-memory pacer and a custom pacer interface. Support explicit reset time formats and report pacing waits through rate-limit events.

### Patch Changes

- 7e598e8: Reject aborted joiners promptly while allowing the owning request to complete.
- 7e598e8: Prevent adaptive user reservations from exceeding the resource limit or producing negative background capacity.
- 7e598e8: Apply server cooldowns only to callers that need an upstream request.
- 7e598e8: Update the quick starts and option reference for nested cache and rate limit settings and the Node.js 22 runtime minimum.
- 7e598e8: Count conditional requests and unsuccessful HTTP responses toward store limits.
- 7e598e8: Separate requests with different credentials or representation headers while preserving headerless request keys.
- 7e598e8: Preserve null values in memory. Return successful empty responses to waiting callers without another upstream fetch.
- 7e598e8: Prevent stale fallback to an obsolete response after a successful no-store replacement.
- 7e598e8: Serve responses without freshness headers from cache for their configured lifetime.
- 7e598e8: Keep one request slot available for returning users after sustained inactivity, bounded by the overall limit.
- 7e598e8: Acquire deduplication ownership before reading results so completed requests cannot bypass cache expiration, invalidation or no-store.
- 7e598e8: Round dynamically scaled user capacity down to whole requests and assign the remaining slots to background traffic.
- 7e598e8: Match Vary and deduplication keys against intercepted headers and capture the headers sent by the successful attempt.
- 7e598e8: Ignore late completion or failure from a previous owner after an in-flight request has been replaced.
- 7e598e8: Propagate application TypeErrors from interceptors and response handlers instead of silently returning stale data.
- 7e598e8: Leave an existing job intact when another request fails before acquiring ownership.
- 7e598e8: Wait for cooldown persistence and propagate storage errors through the request promise.
- 7e598e8: Keep distinct query parameters such as `__proto__` separate in cache and deduplication keys.
- 7e598e8: Apply cooldowns and reserve background quota before revalidating stale entries.
- 7e598e8: Share concurrent background refreshes per cache key and discard late responses after a client clears, invalidates or replaces cached data.
- 7e598e8: Avoid multi-year cooldowns from reset timestamps close to or before the current time.
- 7e598e8: Stop retries when the onRetry callback returns false for an HTTP or network failure.
- 7e598e8: Evict entries when a background refresh or conditional 304 response prohibits storage.
- 7e598e8: Apply response transformers to false, zero, empty strings and null, including background refreshes.
- 7e598e8: Keep ETag and Last-Modified validators available for a minute beyond freshness, subject to the configured maximum TTL.
- 7e598e8: Match Vary fields case-insensitively on both lookup and cache writes.

## 5.0.3

### Patch Changes

- fbac8e4: Fix browser builds by removing the Node.js crypto dependency from GET request hashing. Existing cache and deduplication keys remain unchanged.

## 5.0.2

### Patch Changes

- f4c27e4: Build packages and declarations with tsdown 0.23.5 and TypeScript 7.0.2, and update
  Node development tooling to Node 26. Published packages continue to support Node 22
  and later.

## 5.0.1

### Patch Changes

- 0fe89d0: Build ESM and CommonJS libraries and bundled declarations with standalone tsdown, preserving existing exports and Node.js compatibility. Migrate contributor tooling and unit tests to the pinned Bun build.

## 5.0.0

### Major Changes

- 6fe4902: Update runtime dependencies, including Zod 4, better-sqlite3 13, Drizzle ORM,
  React, and the AWS SDK. Exported validation schemas now use Zod 4 types.

  Require Node.js 22 or newer, dropping the end-of-life Node 20 line. Verify
  installed ESM and CommonJS packages on the supported stable Node 22, 24, and 26
  lines, while keeping builds and releases on Node 24.

  Ship the SQLite type definitions required by its public API.

## 4.2.0

### Minor Changes

- ae0b417: Export `HttpClientObservabilityOptions` and `PerRequestCacheOptions` as named types so consuming SDKs can reference them directly instead of re-deriving inline shapes. `HttpClientOptions.observability` and the per-request `get()` `cache` option now use these named types.

  Add a synchronous `getPendingRequestCount(resourceKey?)` accessor on
  `HttpClient` (and `HttpClientContract`) returning the number of in-flight
  `get()` calls. Includes both executing requests and joiners waiting on a
  deduplicated request. Pass a `resourceKey` (as produced by
  `resourceKeyResolver`, or the URL origin by default) to scope the count to a
  single rate-limit bucket; omit it for the total across all resources.
  Complements the asynchronous `dedupe:owner` / `dedupe:join` observability
  events as a synchronous queue-depth probe.

## 4.1.0

### Minor Changes

- 306c293: Add structured observability lifecycle events for requests, cache, dedupe, rate limiting, server cooldowns, and retries via `HttpClientOptions.observability.onEvent`.

## 4.0.0

### Minor Changes

- c94f7c6: Add a top-level `resourceKeyResolver` option for rate-limit bucketing, deprecate legacy `rateLimit.resourceExtractor`, and preserve backward-compatible fallback behavior.

## 3.0.0

## 2.0.1

## 2.0.0

### Minor Changes

- 0fc2d9f: Add tag-based cache invalidation. Cache entries can now be labelled with tags via `cache: { tags: ['users'] }` on requests, then selectively invalidated with `client.invalidateByTag()` and `client.invalidateByTags()`.

## 1.0.1

### Patch Changes

- 9ef43f7: Version alignment across all packages

## 1.0.0

### Minor Changes

- Restructure HttpClientOptions and add multi-client store sharing

  **BREAKING:** `HttpClientOptions` constructor and per-request `get()` options now use nested objects grouped by concern instead of flat properties.

  ### Constructor options
  - **Cache**: `cache: store` → `cache: { store, globalScope?, ttl?, overrides? }`
    - Cache keys are automatically scoped (prefixed) with the client `name` by default, isolating each client's cache entries
    - Set `globalScope: true` to share cache keys across clients (previous unscoped behaviour)
  - **Rate limit**: `rateLimit: store, throwOnRateLimit, maxWaitTime, rateLimitHeaders` → `rateLimit: { store?, throw?, maxWaitTime?, headers?, resourceExtractor?, configs?, defaultConfig? }`
    - `store` is now optional — server cooldown logic (429/Retry-After headers) works without a store
    - New: `resourceExtractor` for per-resource rate limiting, `configs`/`defaultConfig` for rate limit configuration
  - **Dedup**: `dedupe: store` stays flat (no config to group)
  - **Removed**: flat `cacheTTL`, `cacheOverrides`, `throwOnRateLimit`, `maxWaitTime`, `rateLimitHeaders`

  ### Per-request `get()` options
  - `cacheTTL` and `cacheOverrides` → `cache: { ttl?, overrides? }`

  ### Multi-client store sharing
  - Multiple `HttpClient` instances can share the same store instances safely
  - Cache keys are scoped by client name by default, preventing cross-client cache collisions
  - Dedup uses raw (unscoped) hashes, enabling cross-client request deduplication
  - Server cooldowns (429/Retry-After) are shared across clients hitting the same origin

## 0.12.1

### Patch Changes

- Version alignment for dashboard package release

## 0.12.0

### Minor Changes

- 52fae0d: BREAKING: Add required `name` to `HttpClient` and accept `HttpClient` instances in dashboard config.

  **Core**: `HttpClient` now requires a `name` string in its constructor options. The `stores` property is publicly accessible as `readonly`.

  **Dashboard**: The `clients` array now accepts `{ client: HttpClient, name?: string }` instead of raw store objects. The dashboard reads stores directly from the `HttpClient` instance.

  Before:

  ```ts
  createDashboard({
    clients: [{ name: 'user-api', cacheStore, dedupeStore, rateLimitStore }],
  });
  ```

  After:

  ```ts
  const client = new HttpClient({
    name: 'user-api',
    cache: cacheStore,
    dedupe: dedupeStore,
    rateLimit: rateLimitStore,
  });

  createDashboard({
    clients: [{ client }],
  });
  ```

## 0.11.0

### Minor Changes

- 35b888d: Require a client name and expose stores for dashboard integration. See 0.12.0 for migration examples.

## 0.10.0

### Minor Changes

- b15eafc: Merge `HttpClient` constructor into a single options object — stores (`cache`, `dedupe`, `rateLimit`) and behavioral options are now passed together instead of as two separate arguments. Also rename `defaultCacheTTL` to `cacheTTL` for clarity.

## 0.9.0

### Minor Changes

- 97853f2: Add per-request `cacheTTL` and `cacheOverrides` options to `get()` for overriding constructor-level cache configuration on individual requests

## 0.8.0

### Minor Changes

- 558361f: Add automatic retry with exponential backoff for transient failures (network errors, 429, 5xx)

## 0.7.0

### Minor Changes

- bbf2912: Improve public error handling API:
  - **`HttpErrorContext.url`**: Error handlers now receive the requested URL, enabling logging and error reporting without extra bookkeeping.
  - **`HttpClientError.data` / `HttpClientError.headers`**: The default error path (when no `errorHandler` is provided) now includes the parsed response body and headers on the thrown error.
  - **JSDoc**: Added documentation to all `HttpErrorContext` fields and clarified the distinction between `responseTransformer` and `responseHandler`.

## 0.6.0

### Minor Changes

- 5265ab6: Separate HTTP error handling into detection, enrichment, and classification stages. `errorHandler` now receives a typed `HttpErrorContext` instead of `unknown` and is only called for HTTP errors (non-2xx responses), not network failures. Network errors are always wrapped in `HttpClientError` by the toolkit.

## 0.5.0

### Minor Changes

- ecb6c9c: Add `fetchFn`, `requestInterceptor`, and `responseInterceptor` options to HttpClient for customising the HTTP lifecycle

## 0.4.0

### Minor Changes

- 0586ad7: Add Vary header support to HttpClient. Cached responses with a Vary header are now only served when the current request's headers match the stored values. A new `headers` option on `get()` lets callers send custom request headers, which are also used for Vary-based cache matching.

## 0.3.0

### Minor Changes

- 601e241: Respect RFC 9111 HTTP cache headers by default. The client now always uses `Cache-Control`, `ETag`, `Last-Modified`, and `Expires` headers for freshness-based caching, conditional requests (304 Not Modified), `stale-while-revalidate`, and `stale-if-error`. The `defaultCacheTTL` is used as a fallback when response headers don't specify freshness. Store backends require no changes. The `cacheOverrides` option allows selectively bypassing specific cache directives.

## 0.2.0

### Minor Changes

- d673265: Add opt-in RFC 9111 HTTP cache header support. When `respectCacheHeaders: true` is set, the client respects `Cache-Control`, `ETag`, `Last-Modified`, and `Expires` headers for freshness-based caching, conditional requests (304 Not Modified), `stale-while-revalidate`, and `stale-if-error`. All new options default to off, preserving full backward compatibility. Store backends require no changes.

## 0.1.0

### Minor Changes

- 0d2e538: Support atomic rate-limit acquisition.

### Patch Changes

- b4d2a88: Preserve response and error handling without Axios.

## 0.0.1

### Patch Changes

- beefad8: Initial release with HTTP client, store interfaces, in-memory and SQLite store implementations.
