---
"@effect/ui": patch
---

A controlled `details` no longer loses the user's toggle when the view updates before the browser sends `toggle`, as with two quick presses on its summary.
