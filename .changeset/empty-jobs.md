---
'@http-client-toolkit/core': patch
'@http-client-toolkit/store-memory': patch
---

Preserve null values in memory. Return successful empty responses to waiting callers without another upstream fetch.
