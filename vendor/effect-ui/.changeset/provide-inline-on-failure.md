---
"@effect/ui": patch
---

`Component.provide(component, layer, { onFailure })` now infers an inline `onFailure` parameter when the Layer can fail.
