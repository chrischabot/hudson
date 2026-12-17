---
"@effect/ui": patch
---

Navigating or calling `patchSearch` no longer restores a `#hash` that was cleared with `history.replaceState` outside the Router.
