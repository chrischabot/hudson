---
"@effect/ui": minor
---

Add `failures` to `HtmlServer.Rendered` and `Renderer.Prerendered` to distinguish failures from intentional deferrals, and pass the render result instead of the model to `HtmlServerHttp.layerHttp`'s `status` callback. Replace the unused `MessageLog.FailedIn` values `"content"` and `"domEvent"` with `"event"` for handler failures.
