---
"@effect/ui-kit": minor
---

`Dialog` and `AlertDialog` now use manual popovers instead of `showModal()`, keeping toasts pressable while the kit handles focus trapping, outside presses, scroll locking and hiding the page from screen readers. Native modal isolation no longer applies: find-in-page and scripted focus can reach the page behind the dialog, and the page becomes interactive when the exit transition starts.
