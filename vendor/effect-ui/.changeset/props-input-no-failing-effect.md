---
"@effect/ui": patch
"@effect/ui-native": patch
"@effect/ui-opentui": patch
---

Mount entry points that require infallible props Effects now reject failing Effects at compile time even when the component's props type is `{}`, `object`, `any` or `unknown`. Previously, these Effects could pass as plain props and fail at runtime outside the declared error channel.
