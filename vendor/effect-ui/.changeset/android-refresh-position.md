---
"@effect/ui-native": patch
---

Fix clearing an Android scroll view's `position` so its `RefreshControl` wrapper stays in normal flex layout instead of becoming `absolute`. Forwarded props now use the wrapped view's defaults.
