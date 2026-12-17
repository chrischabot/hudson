---
"@effect/ui-native": patch
---

Without a native driver, unchanged `Animation.style` targets now preserve values displayed by `Animation.set` across renders. Calling `Animation.set` with a transition also updates the targets, matching the native driver.
