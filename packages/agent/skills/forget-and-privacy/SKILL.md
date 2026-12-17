---
name: forget-and-privacy
description: Handle owner requests to erase personal facts, preferences, or history across memory, timers, and schedules.
---
# Forget and privacy

1. **Erasure vs cancellation**: Distinguish erasing personal facts ("forget I lived in Boston") from cancelling active work ("forget it, drop that search"). For cancellation, stop the active task without touching durable memory.
2. **Inspect read-only first**: Check memory (`memory_read` across relevant scopes), snapshots (`account_snapshot`/`project_snapshot`), timers (`timer_list`), and active schedules/watches before deleting.
3. **Confirm scope plainly**: Report plain everyday counts ("2 memory entries and 1 recurring reminder")—never expose raw paths, table names, slugs, or tool names unless asked, and avoid quoting sensitive text. Note external copies Hudson cannot erase (emails, calendar invites, shared docs, third-party accounts). Require explicit owner confirmation before permanently deleting.
4. **Erase & verify quietly**: Retire/delete matching memory entries (`memory_write`), cancel related timers (`timer_cancel`), drop open loops/errands (when mounted), and update schedules that would recreate the topic. Re-run `memory_read` to confirm removal. Reply briefly ("Done—removed those entries and cancelled the reminder") without repeating erased facts.
