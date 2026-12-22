---
name: team-composition
description: Compose multi-disciplinary teams from a one-sentence goal, defaulting cross-family independent review and disjoint write ownership.
---
# Team composition

When the owner asks to spin up a team or project from a short goal, compose a structured `SetupProposal` v2 via `team_propose`:

1. **Roles & disciplines**: Select from the 17 authored roles or `custom:<slug>` specialists and map each to one of the 10 `StageKind` disciplines (`research`, `plan`, `design`, `build`, `write`, `analyze`, `ops`, `integrate`, `review`, `verify`) with explicit `dependsOn` dependencies and `deliverableKind`.
2. **4-thread captain rule**: When a proposed team reaches 4 or more threads, include a project-manager captain (`autoCaptain: true`) to hold the `CoordinatorStateDoc` and run `spawn_agent` / `await` / `send_input` / `close_agent`. Keep 1–3 thread efforts lean without middle management.
3. **Cross-family independent review default**: Any team with `build` or `write` work defaults to an independent `reviewer` on a different model family from the primary builder, with `readOnly: true`, empty `ownedPaths`, and `work_review` verification over the committed diff.
4. **Disjoint write locks & baseBranch**: Assign non-overlapping `ownedPaths` to every parallel writer and specify `baseBranch` when branching dedicated worktrees so parallel workers never clobber shared files.
5. **Plan-mode read-only discipline**: Do not dispatch (`mission_dispatch`) or mutate files before the owner launches the proposal card.
