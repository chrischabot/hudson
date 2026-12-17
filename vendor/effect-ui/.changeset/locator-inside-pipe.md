---
"@effect/ui": patch
---

Locators are now `Pipeable`, and `Locator.inside(container)` and `Locator.and(that)` return pipe steps, so `button.pipe(Locator.inside(form))` is `Locator.inside(form, button)` and a lone `Locator.and(x)` is no longer a locator equivalent to `x` (use `x` directly). Build custom locators with the new `Locator.make(description, all)`, since a plain `{ description, all }` object no longer has `pipe`.
