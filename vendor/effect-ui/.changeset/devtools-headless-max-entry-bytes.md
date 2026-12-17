---
"@effect/ui-devtools": patch
---

`DevToolsHeadless.layer` accepts `maxEntryBytes`, which sends any Model or message over that size as `{ "~truncated": bytes }`.
