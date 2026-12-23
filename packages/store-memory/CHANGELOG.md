# @http-client-toolkit/store-memory

## 5.2.0

### Minor Changes

- 1d984b4: Add optional `acquireWithWindow` to report the expiry of the actual rate limit charge. Use it to avoid duplicate charges when admission or pacing spans a window boundary. Existing boolean `acquire` calls remain supported.

### Patch Changes

- Updated dependencies [1d984b4]
  - @http-client-toolkit/core@5.2.0

## 5.1.0

### Patch Changes

- 7e598e8: Retain usage for the full rate-limit window and calculate waits independently of the adaptive monitoring interval.
- 7e598e8: Reserve capacity before sending concurrent requests using synchronous in-memory accounting and immediate SQLite transactions.
- 7e598e8: Update the quick starts and option reference for nested cache and rate limit settings and the Node.js 22 runtime minimum.
- 7e598e8: Apply the client default rate limit to unconfigured resources across all backends while retaining explicit overrides.
- 7e598e8: Preserve null values in memory. Return successful empty responses to waiting callers without another upstream fetch.
- 7e598e8: Remove in-memory and SQLite tag associations when reads expire a cached entry.
- 7e598e8: Elect a single new owner when callers retry a failed in-memory job.
- 7e598e8: Count both priority pools against the resource limit. DynamoDB reservations now check recorded events and conditionally advance a shared revision to prevent concurrent oversubscription.
- 7e598e8: Keep one request slot available for returning users after sustained inactivity, bounded by the overall limit.
- 7e598e8: Acquire deduplication ownership before reading results so completed requests cannot bypass cache expiration, invalidation or no-store.
- 7e598e8: Ignore late completion or failure from a previous owner after an in-flight request has been replaced.
- 7e598e8: Enforce memory and item budgets even when a single eviction batch is insufficient.
- 7e598e8: Update in-memory request totals when resetting a resource during configuration changes.
- 7e598e8: Safely settle failed, expired and cleared in-memory jobs even when no callers are waiting.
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

## 4.2.0

### Patch Changes

- Updated dependencies [ae0b417]
  - @http-client-toolkit/core@4.2.0

## 4.1.0

### Patch Changes

- Updated dependencies [306c293]
  - @http-client-toolkit/core@4.1.0

## 4.0.0

### Patch Changes

- Updated dependencies [c94f7c6]
  - @http-client-toolkit/core@4.0.0

## 3.0.0

### Patch Changes

- @http-client-toolkit/core@3.0.0

## 2.0.1

### Patch Changes

- @http-client-toolkit/core@2.0.1

## 2.0.0

### Minor Changes

- 0fc2d9f: Add tag-based cache invalidation. Cache entries can now be labelled with tags via `cache: { tags: ['users'] }` on requests, then selectively invalidated with `client.invalidateByTag()` and `client.invalidateByTags()`.

### Patch Changes

- Updated dependencies [0fc2d9f]
  - @http-client-toolkit/core@2.0.0

## 1.0.1

### Patch Changes

- 9ef43f7: Version alignment across all packages
- Updated dependencies [9ef43f7]
  - @http-client-toolkit/core@1.0.1

## 1.0.0

### Patch Changes

- Updated dependencies
  - @http-client-toolkit/core@1.0.0

## 0.12.1

### Patch Changes

- @http-client-toolkit/core@0.12.1

## 0.12.0

### Patch Changes

- Updated dependencies [52fae0d]
  - @http-client-toolkit/core@0.12.0

## 0.11.0

### Patch Changes

- Updated dependencies [35b888d]
  - @http-client-toolkit/core@0.11.0

## 0.10.0

### Patch Changes

- Updated dependencies [b15eafc]
  - @http-client-toolkit/core@0.10.0

## 0.9.0

### Patch Changes

- Updated dependencies [97853f2]
  - @http-client-toolkit/core@0.9.0

## 0.8.0

### Patch Changes

- Updated dependencies [558361f]
  - @http-client-toolkit/core@0.8.0

## 0.7.0

### Patch Changes

- Updated dependencies [bbf2912]
  - @http-client-toolkit/core@0.7.0

## 0.6.0

### Patch Changes

- Updated dependencies [5265ab6]
  - @http-client-toolkit/core@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies [ecb6c9c]
  - @http-client-toolkit/core@0.5.0

## 0.4.0

### Patch Changes

- Updated dependencies [0586ad7]
  - @http-client-toolkit/core@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [601e241]
  - @http-client-toolkit/core@0.3.0

## 0.2.0

_This version is unavailable on npm. The next published version is 0.3.0._

### Patch Changes

- Updated dependencies [d673265]
  - @http-client-toolkit/core@0.2.0

## 0.1.0

_This version is unavailable on npm. The next published version is 0.3.0._

### Patch Changes

- @http-client-toolkit/core@0.1.0

## 0.0.1

### Patch Changes

- beefad8: Initial release with HTTP client, store interfaces, in-memory and SQLite store implementations.
- Updated dependencies [beefad8]
  - @http-client-toolkit/core@0.0.1
