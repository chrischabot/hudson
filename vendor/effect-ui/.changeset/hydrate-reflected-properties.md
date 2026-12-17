---
"@effect/ui": patch
---

Hydration now gives an element the attributes a mount gives it: `className` and `htmlFor` keep the attribute they write, and a property equal to its getter, such as `tabIndex: -1` on a `div`, is still written. The server renders only attributes and controlled properties, so use `attr` for what the served HTML needs, such as `hidden`.
