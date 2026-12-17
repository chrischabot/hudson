---
"@effect/ui-native": patch
---

`AccessibilityInfo.onChange` reads the setting once the Subscription has started, so a first answer that ends it no longer leaves its native listener behind.
