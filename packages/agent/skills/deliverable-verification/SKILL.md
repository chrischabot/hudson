---
name: deliverable-verification
description: Verify generated docs, reports, PDFs, decks, spreadsheets, CSVs, Markdown, or HTML before delivery.
---
# Deliverable verification
- **Grounding**: Compute totals, deltas, ratios, and percentages from source data via `exec`/`exec_command`—never estimate or invent rows. Keep units, currencies, dates, and denominators consistent.
- **Format gates** (after last edit):
  - **XLSX/ODS**: Recalculate formulas; zero `#REF!`/`#DIV/0!`/`#VALUE!`/`#NAME?`/`#N/A`; no clipped columns; match source totals.
  - **CSV/TSV/JSON**: Strictly re-parse headers, column counts, quoting, UTF-8, row totals.
  - **Markdown**: Check headings, table alignment, closed fences, links, numeric parity.
  - **PDF/PPTX**: Rasterize and inspect with `view_image` (or screenshot) for overflow, overlap, contrast, broken charts, orphans, clipped tables.
  - **HTML/`html_render`**: Check light/dark contrast, overflow, console errors, responsive wrap.
- **Scaffolding**: Remove `TODO`, `TBD`, `FIXME`, `lorem`, `placeholder`, `example.com`, `[insert ...]`, `NaN`, `undefined`, raw `null`.
- **Repairs**: Edit source/generator, regenerate, and re-check rather than hand-patching exports. If a gate still fails after retries, keep the best verified output and report the blocker.
