---
"@effect/ui-kit": patch
---

On hosts that don't run mounts, such as `TestHost`, a click on a `Dialog` or `Drawer` backdrop now emits `RequestedClose` with reason `outside-press`, unless `disablePointerDismissal` is set.
