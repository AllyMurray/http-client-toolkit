# @http-client-toolkit/dashboard

## 5.2.0

### Patch Changes

- Updated dependencies [1d984b4]
  - @http-client-toolkit/core@5.2.0

## 5.1.0

### Patch Changes

- 7e598e8: Return HTTP 400 for malformed rate limit settings and require an integer limit and a positive integer window.
- 7e598e8: Show the number of rate limited SQLite resources and apply the correct warning state in both dashboard views.
- 7e598e8: Restore the selected client and view on hash changes, including browser back and forward navigation.
- 7e598e8: Search every page of memory and SQLite jobs when opening dashboard details.
- 7e598e8: Decode percent-encoded identifiers once for dashboard detail and mutation requests.
- 7e598e8: Load assets and API requests from the configured dashboard mount path with or without a trailing slash.
- 7e598e8: Reset client-specific views on client changes and ignore outdated polling responses after navigation or refresh.
- 7e598e8: Report read-only capabilities so the dashboard hides cache and rate limit mutations.
- 7e598e8: Clear the selected HTTP client’s cache scope from both dashboard handlers, including when a display alias is configured.
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [d30a678]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
- Updated dependencies [7e598e8]
  - @http-client-toolkit/core@5.1.0

## 5.0.3

### Patch Changes

- Updated dependencies [fbac8e4]
  - @http-client-toolkit/core@5.0.3

## 5.0.2

### Patch Changes

- f4c27e4: Build packages and declarations with tsdown 0.23.5 and TypeScript 7.0.2, and update
  Node development tooling to Node 26. Published packages continue to support Node 22
  and later.
- Updated dependencies [f4c27e4]
  - @http-client-toolkit/core@5.0.2

## 5.0.1

### Patch Changes

- Updated dependencies [0fe89d0]
  - @http-client-toolkit/core@5.0.1

## 5.0.0

### Major Changes

- 6fe4902: Update runtime dependencies, including Zod 4, better-sqlite3 13, Drizzle ORM,
  React, and the AWS SDK. Exported validation schemas now use Zod 4 types.

  Require Node.js 22 or newer, dropping the end-of-life Node 20 line. Verify
  installed ESM and CommonJS packages on the supported stable Node 22, 24, and 26
  lines, while keeping builds and releases on Node 24.

  Ship the SQLite type definitions required by its public API.

### Patch Changes

- Updated dependencies [6fe4902]
  - @http-client-toolkit/core@5.0.0
  - @http-client-toolkit/store-memory@5.0.0
  - @http-client-toolkit/store-sqlite@5.0.0
  - @http-client-toolkit/store-dynamodb@5.0.0

## 4.2.0

### Patch Changes

- Updated dependencies [ae0b417]
  - @http-client-toolkit/core@4.2.0
  - @http-client-toolkit/store-dynamodb@4.2.0
  - @http-client-toolkit/store-memory@4.2.0
  - @http-client-toolkit/store-sqlite@4.2.0

## 4.1.0

### Patch Changes

- Updated dependencies [306c293]
  - @http-client-toolkit/core@4.1.0
  - @http-client-toolkit/store-dynamodb@4.1.0
  - @http-client-toolkit/store-memory@4.1.0
  - @http-client-toolkit/store-sqlite@4.1.0

## 4.0.0

### Patch Changes

- Updated dependencies [c94f7c6]
  - @http-client-toolkit/core@4.0.0
  - @http-client-toolkit/store-dynamodb@4.0.0
  - @http-client-toolkit/store-memory@4.0.0
  - @http-client-toolkit/store-sqlite@4.0.0

## 3.0.0

### Patch Changes

- Updated dependencies [b55885b]
  - @http-client-toolkit/store-dynamodb@3.0.0
  - @http-client-toolkit/store-sqlite@3.0.0
  - @http-client-toolkit/core@3.0.0
  - @http-client-toolkit/store-memory@3.0.0

## 2.0.1

### Patch Changes

- 4b88c5e: Fix path traversal vulnerability in dashboard static file serving, add readonly mode for mutation endpoints, add request body size limit, and clean up stale DynamoDB TAG items on delete/clear/update
- Updated dependencies [4b88c5e]
  - @http-client-toolkit/store-dynamodb@2.0.1
  - @http-client-toolkit/core@2.0.1
  - @http-client-toolkit/store-memory@2.0.1
  - @http-client-toolkit/store-sqlite@2.0.1

## 2.0.0

### Patch Changes

- Updated dependencies [0fc2d9f]
  - @http-client-toolkit/core@2.0.0
  - @http-client-toolkit/store-memory@2.0.0
  - @http-client-toolkit/store-sqlite@2.0.0
  - @http-client-toolkit/store-dynamodb@2.0.0

## 1.0.1

### Patch Changes

- 9ef43f7: Version alignment across all packages
- Updated dependencies [9ef43f7]
  - @http-client-toolkit/core@1.0.1
  - @http-client-toolkit/store-memory@1.0.1
  - @http-client-toolkit/store-sqlite@1.0.1
  - @http-client-toolkit/store-dynamodb@1.0.1

## 1.0.0

### Patch Changes

- The dashboard was published as 1.0.0 and later removed from npm. Use 1.0.1 for the aligned release.

## 0.12.1

### Minor Changes

- 52fae0d: Accept `HttpClient` instances in dashboard config.

  The `clients` array now accepts `{ client: HttpClient, name?: string }` instead of raw store objects. The dashboard reads stores directly from the `HttpClient` instance.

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

### Patch Changes

- Updated dependencies
  - @http-client-toolkit/core@0.12.1
  - @http-client-toolkit/store-memory@0.12.1
  - @http-client-toolkit/store-sqlite@0.12.1
  - @http-client-toolkit/store-dynamodb@0.12.1

## 0.12.0

_This version is unavailable on npm. The next published version is 0.12.1._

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

### Patch Changes

- Updated dependencies [52fae0d]
  - @http-client-toolkit/core@0.12.0
  - @http-client-toolkit/store-dynamodb@0.12.0
  - @http-client-toolkit/store-memory@0.12.0
  - @http-client-toolkit/store-sqlite@0.12.0

## 0.11.0

_This version is unavailable on npm. The next published version is 0.12.1._

### Minor Changes

- 35b888d: BREAKING: Add required `name` to `HttpClient` and accept `HttpClient` instances in dashboard config.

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

### Patch Changes

- Updated dependencies [35b888d]
  - @http-client-toolkit/core@0.11.0
  - @http-client-toolkit/store-dynamodb@0.11.0
  - @http-client-toolkit/store-memory@0.11.0
  - @http-client-toolkit/store-sqlite@0.11.0

## 0.1.0

### Minor Changes

- Initial dashboard release with cache, dedup, and rate limit views. Supports Memory, SQLite, and DynamoDB store backends with runtime detection.
