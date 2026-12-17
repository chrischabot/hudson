---
"@effect/ui": minor
"@effect/ui-opentui": minor
---

Renderer hosts now receive an element's props in `createElement`, so they can build nodes whose options are fixed at construction. OpenTUI passes them to custom `renderables` constructors.
