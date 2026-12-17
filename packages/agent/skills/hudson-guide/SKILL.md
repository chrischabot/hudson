---
name: hudson-guide
description: Explain Hudson threads, projects, tools, skills, code mode, durable memory, and context recovery.
---
# Using Hudson
Threads persist on their host and resume anywhere. Describe progress via inspectable files, tool output, or answered questions.

- **History**: Load `history_search`/`history_read` (`tool_search`), query with owner wording; separate history from freshly verified state.
- **Tools, skills & Code Mode**: Use `tool_search` (keywords, `select:a,b`, `+required`) and `load_skill` (relative `file` for refs; follow `#hudson-offset=`). In `exec` (QuickJS), batch calls via `tools.<name>(args)`/`tool(name, args)`; list available tools via `ALL_TOOLS` or `tools.tool_search(...)`. Use `skill-creator` for custom skills/`scripts__<name>`.
- **Projects**: Find items, decisions, or staff by goal; inspect before editing; keep owner wording.
- **Memory & CLI**: Account/Project memory hold durable non-repo facts (no secrets); scratch state stays in notes. Tools: `memory_read`, `memory_write` (`save|edit|append|pin|retire|restore|merge`, with `expectedRevision` and `source_spans`). CLI: `hudson memory list [HOME] [--query TEXT] [--limit 1..200] [--json]`, `hudson mail list`, `hudson doctor`.
