# @http-client-toolkit/core

Core HTTP client with pluggable caching, deduplication, and rate limiting. Part of the [http-client-toolkit](https://github.com/AllyMurray/http-client-toolkit) monorepo.

## Installation

```bash
npm install @http-client-toolkit/core
```

Requires Node.js >= 22.

You'll also need at least one store backend:

```bash
npm install @http-client-toolkit/store-memory
# or
npm install @http-client-toolkit/store-sqlite
```

## Quick Start

```typescript
import { HttpClient } from '@http-client-toolkit/core';
import {
  InMemoryCacheStore,
  InMemoryDedupeStore,
  InMemoryRateLimitStore,
} from '@http-client-toolkit/store-memory';

const client = new HttpClient({
  name: 'example-api',
  cache: { store: new InMemoryCacheStore(), ttl: 300 },
  dedupe: new InMemoryDedupeStore(),
  rateLimit: { store: new InMemoryRateLimitStore() },
});

const data = await client.get<{ name: string }>(
  'https://api.example.com/user/1',
);
```

Every store is optional. Use only what you need:

```typescript
// Cache-only client
const cachedClient = new HttpClient({
  name: 'cached',
  cache: { store: new InMemoryCacheStore(), ttl: 300 },
});

// Rate-limited client with no caching
const limitedClient = new HttpClient({
  name: 'rate-limited',
  rateLimit: {
    store: new InMemoryRateLimitStore(),
    defaultConfig: { limit: 100, windowMs: 60_000 },
  },
});
```

## Recommended Usage

Create a thin wrapper module per third-party API so callers don't configure anything and per-request tuning lives in one place. See the [Recommended Usage guide](https://allymurray.github.io/http-client-toolkit/guides/recommended-usage/) for a full walkthrough.

## API

### `new HttpClient(options)`

`HttpClient` exposes a single request method: `get(url, options?)`. The `url` must be an absolute URL.

**Request options (`client.get`)**

| Property          | Type                     | Default        | Description                                                         |
| ----------------- | ------------------------ | -------------- | ------------------------------------------------------------------- |
| `signal`          | `AbortSignal`            | -              | Cancels wait + request when aborted                                 |
| `priority`        | `'user' \| 'background'` | `'background'` | Used by adaptive rate-limit stores                                  |
| `headers`         | `Record<string, string>` | -              | Custom request headers (also used for Vary-based cache matching)    |
| `retry`           | `RetryOptions \| false`  | -              | Per-request retry config; `false` disables retries for this call    |
| `cache.ttl`       | `number`                 | -              | Per-request cache TTL in seconds (overrides constructor)            |
| `cache.overrides` | `CacheOverrideOptions`   | -              | Per-request cache overrides (shallow-merged with constructor-level) |

**Constructor options:**

| Property                | Type                                       | Default    | Description                                        |
| ----------------------- | ------------------------------------------ | ---------- | -------------------------------------------------- |
| `name`                  | `string`                                   | required   | Name for the client instance                       |
| `cache.store`           | `CacheStore`                               | -          | Response caching                                   |
| `dedupe`                | `DedupeStore`                              | -          | Request deduplication                              |
| `rateLimit.store`       | `RateLimitStore \| AdaptiveRateLimitStore` | -          | Rate limiting                                      |
| `cache.ttl`             | `number`                                   | `3600`     | Cache TTL when response has no headers             |
| `rateLimit.throw`       | `boolean`                                  | `true`     | Throw when rate limited vs. wait                   |
| `rateLimit.maxWaitTime` | `number`                                   | `60000`    | Max wait time (ms) before throwing                 |
| `responseTransformer`   | `(data: unknown) => unknown`               | -          | Transform raw response data                        |
| `responseHandler`       | `(data: unknown) => unknown`               | -          | Validate/process transformed data                  |
| `errorHandler`          | `(error: unknown) => Error`                | -          | Convert errors to domain-specific types            |
| `cache.overrides`       | `CacheOverrideOptions`                     | -          | Override cache header behaviors                    |
| `retry`                 | `RetryOptions \| false`                    | -          | Retry config; `false` disables globally            |
| `rateLimit.headers`     | `HttpClientRateLimitOptions['headers']`    | defaults   | Configure standard/custom header names             |
| `resourceKeyResolver`   | `(url: string) => string`                  | URL origin | Customize how rate-limit resource keys are derived |
| `observability`         | `HttpClientObservabilityOptions`           | -          | Subscribe to structured lifecycle events           |

### Request Flow

1. **Cache** - Return cached response if available
2. **Dedupe** - If an identical request is already in-flight, wait for its result
3. **Rate Limit** - Reserve quota or wait or throw when the limit is reached
4. **Fetch** - Execute the HTTP request
5. **Transform & Validate** - Apply `responseTransformer` then `responseHandler`
6. **Store** - Cache the result and resolve any deduplicated waiters

### Observability

Use `observability.onEvent` to collect structured lifecycle events without wrapping internal stores or fetch calls:

```typescript
import { HttpClient, type HttpClientEvent } from '@http-client-toolkit/core';

const client = new HttpClient({
  name: 'catalog-api',
  observability: {
    onEvent(event: HttpClientEvent) {
      logger.info({ event }, event.type);

      if (event.type === 'request:success') {
        metrics.histogram('http_client_duration_ms', event.durationMs, {
          clientName: event.clientName,
          status: String(event.status ?? 'unknown'),
        });
      }
    },
  },
});
```

Events cover request start/success/error, cache hits/misses/stale/revalidation,
dedupe ownership and joins, rate-limit waits/throws, server cooldown updates,
and retry scheduling/exhaustion. Payloads include stable public fields such as
`clientName`, `requestId`, `url`, `method`, `resourceKey`, `timestamp`,
`attempt`, `durationMs`, `status`, `error`, `cacheKey`, and `waitMs` where they
apply.

Attempt numbers are emitted on retry events (`retry:scheduled` and
`retry:exhausted`). Final `request:success` and `request:error` events describe
the logical request outcome and do not include a fetch attempt count.

Bridge `onEvent` to your logger, metrics client, or OpenTelemetry instrumentation
by translating these events into log records, counters, histograms, span events,
or attributes. OpenTelemetry is intentionally not a dependency of core.

Observer return values are ignored, observer errors are swallowed, and returned
promises are not awaited; observers cannot change the request result or thrown
error. Keep synchronous observer work lightweight because it runs inline.

### Error Handling

All HTTP errors are wrapped in `HttpClientError`:

```typescript
import { HttpClientError } from '@http-client-toolkit/core';

try {
  await client.get(url);
} catch (error) {
  if (error instanceof HttpClientError) {
    console.log(error.message);
    console.log(error.statusCode);
  }
}
```

### Cancellation

Pass an `AbortSignal` to cancel a request, including while waiting for a rate limit window:

```typescript
const controller = new AbortController();
const data = await client.get(url, { signal: controller.signal });
controller.abort();
```

### Header-Based Rate Limiting

`HttpClient` respects server-provided rate-limit headers out of the box:

- `Retry-After`
- `RateLimit-Remaining` / `RateLimit-Reset`
- `X-RateLimit-Remaining` / `X-RateLimit-Reset`

Map non-standard header names per API:

```typescript
const client = new HttpClient({
  name: 'custom-api',
  rateLimit: {
    headers: {
      retryAfter: ['RetryAfterSeconds'],
      remaining: ['Remaining-Requests'],
      reset: ['Window-Reset-Seconds'],
    },
  },
});
```

### Custom Rate-Limit Buckets

Use `resourceKeyResolver` when REST routes should map to endpoint-level
rate-limit buckets instead of the default origin-level bucket:

```typescript
const client = new HttpClient({
  name: 'issues-api',
  resourceKeyResolver: (url) => {
    const path = new URL(url).pathname;
    if (path === '/api/issues' || path.startsWith('/api/issue/')) {
      return 'issues';
    }
    if (path.startsWith('/api/users')) {
      return 'users';
    }
    return new URL(url).origin;
  },
  rateLimit: {
    store: rateLimitStore,
  },
});
```

`rateLimit.resourceExtractor` is deprecated and kept temporarily for backward
compatibility.

### Exports

- `HttpClient` - Main client class
- `HttpClientError` - Error class with `statusCode`
- `HttpClientEvent` - Stable structured lifecycle event union
- `HttpClientObservabilityOptions` - Named type for `HttpClientOptions.observability`
- `PerRequestCacheOptions` - Named type for `get()` `cache` option shape
- `hashRequest` - Deterministic SHA-256 request hashing
- Store interfaces: `CacheStore`, `DedupeStore`, `RateLimitStore`, `AdaptiveRateLimitStore`

`HttpClient` exposes a synchronous `getPendingRequestCount(resourceKey?)`
accessor that returns the number of `get()` calls currently in-flight on the
client. This includes both requests being executed and requests joined onto an
in-flight deduplicated request.

Pass a `resourceKey` as produced by `resourceKeyResolver` to scope the count to
a single rate-limit bucket. `HttpClient` is not bound to a base URL, so with the
default resolver that key is derived from each request URL's origin and all
paths on the same origin share one bucket; omit the key for the total across
all resources on the client. For per-endpoint REST backpressure, configure
`resourceKeyResolver` to return finer-grained keys for those routes. Use this
accessor as a synchronous queue-depth probe complementing the asynchronous
`dedupe:owner` / `dedupe:join` observability events.

```typescript
// With the resolver above, these are separate endpoint-level buckets.
const pendingIssues = client.getPendingRequestCount('issues');
const pendingUsers = client.getPendingRequestCount('users');
const pendingTotal = client.getPendingRequestCount();
```

## License

ISC
