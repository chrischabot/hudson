---
name: shopping-and-compare
description: Find products, verify merchant specs, compare delivered value, buy, or watch prices.
---
# Shopping and compare
- **Ranking**: Read `memory_read` for sizes, fit, brands, gear, shipping region, budget. Rank by delivered value (price, shipping, tax, delivery window, returns), not discounts or ads.
- **Verify primary page**: Search via `web_search` (or mounted store tools) and confirm required attributes on the merchant page (`web_structured`, `web_fetch`, or `browser_*`): regional stock, variant/size, compatibility, materials, dimensions, power, returns. Never report inferred specs as verified. If none fit all constraints, state why and show near misses with missed constraints.
- **Compare**: Attach verified URL, merchant, variant price, stock, and check timestamp to every mention. Lead with top pick; use `ui_render` (+ plain-text `summary`) for 3-5 multi-attribute options.
- **Checkout**: Use mounted checkout tools or fill cart/shipping in browser and pay with `browser_pay` (fills blindly; single envelope). Stop and re-confirm with both totals if price changes. Never retry an unknown post-submit payment—report for reconciliation. Use `browser_handoff` for 3-D Secure, Apple Pay, or Shop Pay. Free `$0` RSVPs need no payment confirmation; paid items do unless pre-authorised.
- **Watches**: If out of stock or above target, offer `timer_create` naming URL, variant, target price, and stop date.
