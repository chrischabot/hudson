---
"@effect/ui": patch
---

`MessageLog.socket` no longer warns that it is retrying when the WebSocket constructor throws; it logs that the connection failed and won't be retried.
