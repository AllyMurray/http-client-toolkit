---
'@http-client-toolkit/core': patch
'@http-client-toolkit/store-memory': patch
'@http-client-toolkit/store-sqlite': patch
'@http-client-toolkit/store-dynamodb': patch
---

Keep one request slot available for returning users after sustained inactivity, bounded by the overall limit.
