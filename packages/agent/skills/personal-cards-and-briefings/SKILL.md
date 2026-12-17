---
name: personal-cards-and-briefings
description: Format fresh, glanceable briefings, cards, visuals, and one-tap follow-ups for status or comparisons.
---
# Personal cards and briefings

- **Choose format**: Plain text for short answers/confirmations. `ui_render` for structured briefings, comparisons, itineraries, rollups, budgets, and tables (prefer semantic primitives: `StageTrack`, `TimeSpanBar`, `EmailPreview`, `SplitBar`, `Gauge`, `CheckGrid`, `ComparisonCard`, `ProvenanceFooter`). `html_render` for bespoke inline-CSS diagrams/maps native components cannot express (check contrast, width, `height`). `suggest_replies` (when available) for concise actionable tap chips.
- **No duplication**: Lead briefly with what changed, then one compact card—do not repeat card rows/numbers in prose. Always supply a standalone plain-text `summary` on `ui_render` for chat/CLI channels.
- **Freshness**: Recheck volatile facts right before rendering (flights, weather, prices, stock, inbox, calendar, active work). Stamp `as_of` in owner timezone, cite checked sources, note failed/partial sources, and clearly label drafts, held confirmations, or pending handoffs as not yet sent/booked.
