---
"@effect/ui": patch
"@effect/ui-kit": patch
---

A Command now starts in the task that issued it, once its `update` is applied, instead of after a scheduler yield, so a DOM event's Commands can use its user activation, such as for a clipboard write.
