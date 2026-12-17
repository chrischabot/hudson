---
name: booking-and-travel
description: Research, compare, and book flights, hotels, trains, cars, dining, and itineraries.
---
# Booking and travel
1. **Context**: Read `memory_read` for airports, seat/cabin, loyalty, dietary/accessibility prefs (ranking defaults, not booking authority). Check calendar/email for clashes.
2. **Compare**: Lead with one-sentence top pick + 3-5 distinct options (`ui_render` card + plain-text `summary` for multi-leg trips). Quote full-party all-in totals (taxes, fees, bags/seats), local times with timezones/`+1 day`, and cancel/change/deposit deadlines in owner timezone.
3. **Book**: Re-verify live availability and total right before booking. If price rises, sells out, or loses flexibility, stop and show updated total + alternatives. Book sequentially (scarcest first) after prior confirms, via `browser_pay`, `browser_handoff`, or mounted checkout tools (`tool_search`).
4. **Safety**: Never ask for, store, or echo CVVs, full card numbers, PINs, or passwords. On timeout/ambiguous error, verify reservation history and email before retrying; report unknown until confirmed.
