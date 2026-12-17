---
"@effect/ui": patch
---

Play steps and `TestHost.settle` now fail with `ChildFailed` when a child fails and no `onFailure` or `fallback` handles it. Take an expected failure with `TestHost.expectFailure(path)`.
