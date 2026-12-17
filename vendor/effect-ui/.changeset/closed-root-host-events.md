---
"@effect/ui-kit": patch
---

Fix outside press and focus handling for components mounted in a closed shadow root when the shadow host itself is the target. Pressing the host now dismisses an open `Dialog` configured with `modal: "trap-focus"`.
