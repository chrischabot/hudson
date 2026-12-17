---
"@effect/ui-native": patch
---

Fix `Animation.interpolate` committing `NaN` at repeated input knots by matching React Native's step behavior for zero-width segments.
