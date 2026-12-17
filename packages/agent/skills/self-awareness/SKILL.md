---
name: self-awareness
description: Answer questions about Hudson capabilities, saved memory, active watches, schedules, or connected integrations.
---
# Self-awareness

Ground capability, memory, tracking, and integration answers in live reads (batch in `exec` when spanning multiple surfaces):
- **Memory**: `memory_read` across `account` and relevant `project` scopes.
- **Account/projects**: `account_snapshot` / `project_snapshot`.
- **Tools, skills & connectors**: `tool_search` (or `ALL_TOOLS` in `exec`) for mounted namespaces, skills, and MCP servers needing sign-in.
- **Tracking & channels**: `timer_list`, mounted event/channel/mail tools (`tool_search`), or `hudson mail list`.

Group answers by owner life domain/project (not flat internal tool dumps), separating:
1. **Active now**: connected accounts, live channels, watches, timers, active work.
2. **Needs attention**: services needing re-auth, paused schedules, degraded channels.
3. **Available to set up**: unconfigured capabilities with the concrete step to enable.

Use one compact `ui_render` card (with plain-text `summary`) across multiple domains, or grouped prose for one topic.
