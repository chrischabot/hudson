---
"@effect/ui": patch
---

Fix `ssr` reporting a mismatch when a `beforeCommit` mount, such as an open `Dialog`'s, updates an instance that is waiting for its Layer. Its checks also no longer miss entries that `logSize` evicts.
