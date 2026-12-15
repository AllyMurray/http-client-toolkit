---
'@http-client-toolkit/core': patch
---

Fix browser builds by removing the Node.js crypto dependency from GET request hashing. Existing cache and deduplication keys remain unchanged.
