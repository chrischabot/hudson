---
"@effect/ui-native": patch
---

`TestDevice.layer` now provides `Native.Host` so Play tests can run Commands that measure, scroll or focus a view. Use `setMeasure` to stub measurements and `log()` to inspect view commands and accessibility events.
