---
"@effect/ui-native": patch
---

`Pan` now reports zero velocity in `onEnd` when the finger rests over 100 ms before lifting, so a paused release no longer counts as a flick.
