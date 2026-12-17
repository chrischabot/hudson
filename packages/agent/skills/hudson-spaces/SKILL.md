---
name: hudson-spaces
description: Build and maintain persistent SQLite-backed living boards (Hudson Spaces) for ongoing trackers and dashboards.
---
# Hudson Spaces

Use a Space (SQLite + `ui_spec` or `html`) when structured data outlives one turn (trackers, multi-option comparisons, itineraries, reading lists, dashboards); keep one-off views in `ui_render`. Find `space_*` tools via `tool_search` when mounted.

1. **Dedup**: Call `space_list` first to update an existing Space instead of duplicating.
2. **Create (`space_create`)**: Pick lowercase slug, plain title, and template (`tracker`, `comparison`, `itinerary`, `blank`) or `STRICT` SQLite `schemaSql`. Seed verified rows (`seedSql`), render `spec` (JSON string) with Hudson UI components, and set `pinned: true` only for active high-priority boards.
3. **Query & mutate**: Keep SQLite authoritative—parameterized writes via `space_mutate`, read-only `SELECT`/`WITH` via `space_query` before regenerating `spec`.
4. **Sync (`space_update`)**: Rebuild `spec` from live query results with current `asOf` (epoch ms), `ProvenanceFooter`, and `sendMessage` buttons for follow-ups. Attach `timer_create` ID via `refreshScheduleId` for recurring refreshes.
5. **Delete (`space_delete`)**: Only on explicit owner request (permanently removes SQLite file).
