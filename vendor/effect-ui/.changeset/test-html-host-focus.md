---
"@effect/ui": patch
---

Add `TestHtmlHost` to track focus and send focus events on `TestHost`, including focus changes from `HtmlCommand.focus`. `HtmlPlay` uses it by default and adds `expect(locator).toBeFocused()` to check focus after interactions.
