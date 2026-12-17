---
"@effect/ui": patch
---

Preserve `causedBy` through query-driven renders so `Unmounted` and `CommandInterrupted` link back to the issuing update. Model and prop changes take precedence; distinct query origins sharing a render leave it unattributed.
