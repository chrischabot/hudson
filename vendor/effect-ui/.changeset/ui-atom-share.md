---
"@effect/ui": minor
---

Add `UiAtom.share`, which lets components read an effect Atom through `reads` and write it with silent `set` and `refresh` Commands, using the reader's `AtomRegistry`.
