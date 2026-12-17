---
"@effect/ui-kit": patch
---

Fix `VirtualList` jumping back after a scroll when layout updates before the scroll event fires. Keep held `scrollTo` requests active when shrinking content clamps the scroll position to a fractional value or the list is temporarily hidden.
