---
"@effect/ui-kit": patch
---

Move dialog roles, `aria-modal` and accessible labels to the popup in `Dialog`, `AlertDialog`, `Drawer` and `Popover`, so Playwright recognizes an open, unstyled popup as visible. The portal uses `portal(h.div)` and has zero height in the top layer to preserve click-through outside the popup.
