---
"@effect/ui-kit": patch
---

A modal `Dialog`, `AlertDialog` or `Drawer` now takes back focus moved by a script from a popup iframe into a background iframe. For a cross-origin popup iframe, focus returns on the next animation frame; keys pressed before then still reach the background iframe.
