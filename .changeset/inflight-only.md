---
'@http-client-toolkit/core': patch
'@http-client-toolkit/store-memory': patch
---

Acquire deduplication ownership before reading results so completed requests cannot bypass cache expiration, invalidation or no-store.
