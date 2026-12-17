---
"@effect/ui-kit": patch
---

Modal `Dialog` and `AlertDialog` now set `aria-modal="true"`, make background content inert while preserving live regions, and prevent touch drags outside the popup from scrolling the page on iOS. Opening a modal no longer runs a separate scrollbar-gutter layout probe.
