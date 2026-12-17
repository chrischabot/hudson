---
"@effect/ui-native": patch
---

Support React Native 0.83 and later, including react-native-macos 0.83, and add `NativeVitest.plugin({ platform: "macos" })`. `withEffectUi` now also pre-bundles the `--entry-file` of `react-native bundle --dev false`.
