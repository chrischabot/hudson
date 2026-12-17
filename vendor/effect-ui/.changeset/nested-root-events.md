---
"@effect/ui": patch
---

Fix duplicate delivery of events to handlers in nested roots, such as a `BrowserHost.defineElement` element inside another root.
