---
"@effect/ui": minor
"@effect/ui-kit": patch
---

`Html.Events` replaces `mouseenter` and `mouseleave` with `pointerenter` and `pointerleave`, which carry `PointerPayload`, and `HoverPayload` is removed. A touch tap no longer counts as hover in ui-kit components.
