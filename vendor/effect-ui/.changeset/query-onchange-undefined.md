---
"@effect/ui": patch
---

Allow query and shared-read `onChange` handlers to return `undefined` to skip message dispatch without calling `update` or logging an `Update`.
