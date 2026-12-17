---
"@effect/ui-kit": patch
---

Reduce style recalculation during `Drawer` swipes by making movement and progress CSS variables non-inheriting where `CSS.registerProperty` is available. To use these variables in descendants, define an alias on the popup, backdrop or indent.
