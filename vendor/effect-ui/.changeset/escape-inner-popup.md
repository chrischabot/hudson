---
"@effect/ui-kit": patch
---

Escape now closes an open `Tooltip`, `PreviewCard`, `NavigationMenu` or root `Menu` first, leaving the `Dialog`, `Drawer` or other dismissal layer around it open until the next Escape.
