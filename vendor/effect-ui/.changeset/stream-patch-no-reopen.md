---
"@effect/ui": minor
---

Keep an open `Query.StreamService` stream subscribed when a run only patches its entry. Failure drops the patch; success holds it until the next stream element.
