---
'@http-client-toolkit/core': minor
'@http-client-toolkit/store-memory': minor
'@http-client-toolkit/store-sqlite': minor
'@http-client-toolkit/store-dynamodb': minor
---

Add optional `acquireWithWindow` to report the expiry of the actual rate limit charge. Use it to avoid duplicate charges when admission or pacing spans a window boundary. Existing boolean `acquire` calls remain supported.
