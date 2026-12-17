# Prompt changes

2026-12-14. Give the PM and Chief room to explain changes against project decisions and dated sources. Keep delegated work with Ops. Let mission and coding agents choose how to plan and verify the outcome within their authority. Expose time bounds for history search.

2026-12-09. Unhobbling pass: trimmed `ui_render` schema bloat (`hudsonUiCatalogSummary()` + on-demand error guide), deferred `view_image`, scoped `codeModeSection` to mounted tools, added `errand` mount, added `context_checkpoint` and `report_problem` deferred tools, relaxed mandatory Ops delegation in `chief`/`manager`, generalized `quarantined_reader` topics/references, and removed rigid output templates in `helper.md` and bundled skills.

2026-12-07. Deep brevity and accuracy pass across standing prompts (`base.md`, `thread.md`, `helper.md`, `reviewer.md`, `skills.md`, `reasoning.md`, `utility.md`, `vision.md`), runtime kind templates, bundled skills, tool descriptions, `ui_render` catalog guide (removing 3x repetition and adding required nested item shapes), `GUARD_BRIEF`, compaction checkpoints, authored roles, and steers/nudges. Removed unreferenced `assets/agent/` mirror, phantom `image()` / `listNamespaces()` / `searchTools()` / stale `hudson memory` references, and over-eager unsolicited skill install rule.

2026-11-28. Tightened standing developer prompts (`base.md`, `thread.md`, `skills.md`, `helper.md`, `reviewer.md`, `manager`, `staff`, `chief`, `errand`), capability header, `codemode` declarations (compact single-line return types with deduplicated shared output aliases and `ToolFn`), and core/role tool descriptions and parameter schemas (`exec`, `request_user_input`, `exec_command`, `write_stdin`, `read`, `grep`, `tool_search`, `load_skill`, `update_plan`, `await`, `spawn_agent`, `send_input`, `close_agent`, `view_image`, `publish`, `watch_change_request`) to reduce per-request standing context size by ~38–42% with zero loss of parameters, rules, or capabilities.

2026-11-27. Full prompt overhaul and prompt-caching alignment across modern reasoning and Claude models: cut `base.md` by >55%, stripped redundant base duplication from `reasoning.md`, removed the conflicting "codebase is yours / fix nearby problems" ownership instruction and unqualified `spawn_agent` invitation from `thread.md`, unified `base.md` and `chief` commentary/cadence rules, deduplicated `chief-of-staff` role handbook vs `chief` kind layer and `exec` tutorials across layers, refined `helper`, `reviewer`, `skills`, `utility`, `vision`, `manager`, `staff`, `errand`, `GUARD_BRIEF`, compaction checkpoints, and bundled/external skills, and fixed `prompt_cache_breakpoint` wire placement, mixed 12h/30m multi-turn cache lifetimes, real checkpoint suffix layout detection, and untrusted evidence role placement in `decisions`.

2026-11-25. Nuanced anti-handoff completion guidance in `base.md` and `reasoning.md` to forbid stopping instead of acting while allowing role prompts to offer one brief optional follow-up after requested work is complete, and upgraded the Chief of Staff kind layer (`chief`) for a warm personal-assistant voice, universal start-beat cadence, standing communication preferences, and scannable `ui_render` / `suggest_replies` presentation.

2026-11-24. Added helper follow-up tools (`send_input`, `await`, `close_agent`) to thread prompt, added `{{#tool errand_finish}}` and `project_apply` `schedule.result` guidance to chief/errand prompts, and aligned orchestration messages with `<hudson_message>` envelopes.

2026-11-23. Updated memory guidance in base, manager and chief prompts to apply the two-filter durable memory rule (long-term value only, excluding facts derivable from repository code or docs) and proactive search/maintenance.

2026-11-23. Added code mode (`exec`) batching, filtering and progressive-disclosure guidance across base, thread, helper, utility, vision, manager, staff, chief and errand prompt layers.

2026-11-23. Added deep-reasoning steering overlay (reasoning.md) and updated base, thread, chief and manager prompts with task-completion anti-handoff rules, anti-self-imposed-blockers and anti-sticky-refusal guidance, correction-means-fix, reasoning-leakage and contrastive-framing prevention, external-audience and edit-preservation guidance, anti-code-golfing, test restraint and frontend visual hygiene.

2026-11-18. Adopted the base, thread and helper layers from design 07, including its single confirmation sentence, conditional publishing instructions and reviewer brief. The optional utility and vision overlays default to off.
