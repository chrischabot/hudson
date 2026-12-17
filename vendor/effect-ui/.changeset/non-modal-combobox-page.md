---
"@effect/ui-kit": patch
---

Non-modal `Combobox` and `Autocomplete` popups no longer hide the rest of the page from assistive technology. `Combobox` chips keep `role="toolbar"` when nothing is selected, allowing an `aria-label` on empty chips.
