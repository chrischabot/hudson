---
"@effect/ui": patch
---

`MessageLog.socket` no longer warns that it is retrying when a failure comes with a defect, since `Effect.retry` stops on it.
