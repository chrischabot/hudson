---
"@effect/ui-opentui": minor
---

Add `OpenTuiCommand.writeClipboardText`, `readClipboardText` and `clearClipboard`, which report a status instead of failing. `OpenTuiTest` uses an in-memory clipboard, exposed as `app.clipboard`.
