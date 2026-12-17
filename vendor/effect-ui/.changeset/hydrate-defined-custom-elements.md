---
"@effect/ui": patch
---

Hydration keeps the attributes and children that custom elements defined before it added to the server's HTML, so libraries such as `@ui-sdk/web` can be imported before `HtmlHydrate.hydrate`. Inside a defined custom element, server attributes and trailing nodes the client view doesn't render are no longer removed.
