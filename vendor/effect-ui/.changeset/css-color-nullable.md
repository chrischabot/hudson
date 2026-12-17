---
"@effect/ui-native": minor
---

`Css.color` now returns an `Option`, which is `None` for a colour React Native can't process, such as `oklch()`.
