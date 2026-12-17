---
"@effect/ui": minor
"@effect/ui-native": minor
---

`Router.blocked(key, f)` reports each navigation it stops as `f(attempt)`, and `Router.Retry` runs that attempt. Together they let an app show its own "Leave without saving?" dialog.
