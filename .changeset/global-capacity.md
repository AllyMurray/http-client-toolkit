---
'@http-client-toolkit/store-dynamodb': patch
'@http-client-toolkit/store-memory': patch
'@http-client-toolkit/store-sqlite': patch
---

Count both priority pools against the resource limit. DynamoDB reservations now check recorded events and conditionally advance a shared revision to prevent concurrent oversubscription.
