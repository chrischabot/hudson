---
name: wide-research
description: Run parallel bulk research, screening, or lookup across many independent items with a locked schema.
---
# Wide research

1. **Normalize & lock schema**: Deduplicate/normalize inputs (canonical URLs, trimmed names, stable keys) and lock a compact output schema (`null`/`"unknown"` for missing data, evidence URL/ref, `status` with failure reason).
2. **Parallel fan-out**: Batch reads (`web_search`, `web_fetch`, `web_structured`, workspace/MCP reads) in `exec` with bounded concurrency and `Promise.allSettled`, returning compact normalized rows; checkpoint large sweeps via `store()`/`load()`. For multi-step browsing or judgment per item, split strictly disjoint chunks across parallel `spawn_agent` helpers or mounted errands (no overlapping writes).
3. **Retries & coverage**: Retry transient errors (timeout, rate limit, network) at most once; never retry 404s or auth blocks. Join against the normalized list and report exact coverage (`N/M`), ranked findings or compact `ui_render` table (with plain-text `summary`), and every failed target + reason—never drop failures silently or extrapolate missing rows.
