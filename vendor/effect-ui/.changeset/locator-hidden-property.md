---
"@effect/ui": patch
---

`HtmlLocator` now excludes content hidden by the `hidden` property from default role queries and accessible names on `TestHost` and scene trees, matching browser behavior.
