---
"@effect/ui-kit": patch
---

`ToastProvider` timers now pause while the page is hidden, and a closing toast no longer hangs on an infinite animation. A height-only resize no longer re-measures a toast and cuts its height transition short, and high-priority toasts are announced through an always-present assertive live region.
