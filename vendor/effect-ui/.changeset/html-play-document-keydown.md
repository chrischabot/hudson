---
"@effect/ui": patch
---

Replace `HtmlPlay.keydown("document", key)` with `HtmlPlay.press(key)`, which sends `keydown` to document capture listeners, the focused element, then document bubble listeners. The step settles UI work without advancing `TestClock`; roots sharing `TestGlobalEvents.layer` receive the document event.
