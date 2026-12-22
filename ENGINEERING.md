# Engineering at Hudson

Most of Hudson's code is written by coding agents, so its quality cannot rest on reviewers remembering conventions or on authors being careful. Every standard the project holds is written down once, in `AGENTS.md` and the blueprints under `docs/`, and then enforced by a machine that fails loudly and says how to fix the failure. This document describes those standards and the methods behind them, from the rules that keep the code base clean to the proofs that keep the distributed protocols correct.

The common thread is that every claim about the system has a check behind it. A rule has an enforcer, a protocol has a model, a wire method has a contract, a user flow has a journey, a performance target has a gate, and an agent behaviour has an evaluation.

## Built for agent-driven development

_One contract for every contributor_
`AGENTS.md` is the single set of rules that humans and agents work under: naming, the allowed libraries, lazy loading of heavy engines, the comment policy, the testing policy, the dependency graph and full production depth. The rules are short enough to read in a minute, and each one is enforced mechanically, so an agent that ignores one is stopped by the build rather than by a reviewer.

_Every rule has an enforcer, and the map is checked_
`bench/prompt-evals/rule-enforcement.json` maps each `AGENTS.md` rule to the check that enforces it, and the prompt eval fails if a rule has no enforcer. Where enforcement is only partial, the tool says so on every run rather than letting a gap pass silently.

_Failures that tell the agent what to do next_
Checks are written to be acted on without a human:

- the dead-code ratchet says to delete the code, or to teach the scanner about a genuine entrypoint;
- a failing simulation prints the exact `HUDSON_SIM_SEED=… bun test …` command that reproduces it;
- the contract coverage test names the method that lacks a contract.

An agent can go from a red build to a fix without asking anyone.

_The fastest correct test loop_
`bun run affected --run` walks the import graph from the current diff to exactly the package tests, end-to-end suites and user journeys it can affect, and runs only those, in parallel. The end-to-end drivers start the whole product, so a change to product code still selects most end-to-end files; a change to a document, a script, a test or an outer app selects a handful.

_One command before every commit_
`bun run ready` works out what the change touched and runs exactly the gates it needs, in order, stopping at the first failure:

- the static checks, which include lint;
- the affected tests;
- the prompt evals, when prompts, skills, tools or roles changed;
- TLC for only the touched model families;
- the SSP contract suites, when protocol or handler files changed;
- the bench gate, with `--bench`.

It ends with a summary of what ran, what was skipped and why, and the exact command to rerun a failure. `--list` shows the plan without running it.

_New tests are proven stable before they land_
`bun run ready --repeat N` reruns every affected test file N times and names any file that does not pass every time, so a flaky test is caught by its author rather than by the next person.

_Commit messages in one format_
A versioned `commit-msg` hook in `.githooks`, installed automatically by `bun install`, enforces the repository's conventional-commit format. Every agent's history therefore reads the same way, and its subjects can be searched by type and scope.

_Safe mechanical refactoring_
`scripts/codemod.ts` renames, moves and prunes exports across the monorepo by rewriting the syntax tree. Agents use it instead of regex or hand edits, so a large refactor cannot leave a dangling import or a half-renamed symbol.

_Tools named in prompts must exist_
Skills and role prompts are checked offline: frontmatter, template placeholders, byte budgets, and every tool a prompt names. An agent can never be told to call a tool that the runtime does not provide.

## Rules the build enforces

_Static checks across the whole repository_
`bun run check` type-checks 34 projects with the native TypeScript 7 compiler, including the scripts and benchmarks. It enforces:

- the comment policy, which allows only `invariant`, `workaround` and `external` annotations;
- the inward dependency graph from the architecture blueprint;
- `@hudson/<package>/<ServiceName>` keys for Effect services;
- the ban on legacy names in packages, types and SQLite tables;
- lazy loading of LLM SDKs and heavy engines;
- the ban on mocking Hudson's own modules;
- the absence of stubs and placeholders;
- structural AST guards in `scripts/check-custody-guard.ts`, `scripts/check-model-selector-guard.ts`, and `scripts/check-test-guards.ts` (banning raw custody mutation SQL outside `CustodyAuthority`, closed-world model-family imports/literal slugs, fire-and-forget `void promise.then` in `packages/elements`, raw `expect(querySelector(...))` DOM dumps, and `flushMicrotasks + setTimeout` mixing);
- TLA+ witness parity (`scripts/tlc.ts --check-parity` against `specs/tla/parity-manifest.json`).

_Lint with zero tolerance_
Biome runs with warnings treated as errors, and a repository guard test requires zero errors, zero warnings and zero infos.

_A dead-code ratchet_
`scripts/deadcode.ts` finds unused exports, unreachable files and unused workspace dependencies, and `scripts/deadcode-prod.ts` reports production exports reached only by tests. Its baseline (`scripts/deadcode-baseline.json`) is at zero and may only shrink, so dead code is deleted rather than accumulated.

_Repository guard tests_
`e2e/gaps/repo-guards.test.ts` holds the shape of the repository fixed. It checks:

- the exact set of packages and apps;
- parity between the protocol method tables and their exports;
- that every CLI verb matches the published documentation site;
- that tests import only public entrypoints;
- that end-to-end fixtures never write SQLite rows behind the product's back;
- that test doubles never ship in production builds.

_Type escape hatches can only decrease_
`scripts/type-escapes.ts` reads the syntax tree of every first-party file and counts:

- explicit `any`;
- double assertions (`as unknown as`);
- non-null assertions;
- `@ts-expect-error`;
- `@ts-ignore`, which is banned outright.

Each file's counts are held in a baseline that may only shrink. A new escape fails the build, and a removed one must be taken out of the baseline, so the type system's coverage only grows. The first burn-down removed 84 of the 115 double assertions.

_Modules stay small enough to read whole_
`scripts/module-size.ts` caps first-party modules at 800 lines, supports per-package `.module-size.json` baselines with 50-line step-down hysteresis, and flags tiny (`<40` LOC) single-caller non-facade splits (`--check-splits`). Files already over the cap are held at their current size and may only shrink. Small, focused modules are what agents read and change most reliably.

_No secrets in the repository_
`scripts/secrets.ts` scans every tracked and new file for private keys, cloud and provider API keys, package registry tokens, signed JWTs and high-entropy credential assignments. The deliberate fakes used by tests are allowlisted by exact path and fingerprint, each with a reason, so a real secret cannot slip through under a broad exception.

_Documentation that cannot go stale_
`scripts/doc-refs.ts` checks every Markdown file in the repository:

- relative links and anchors must resolve;
- backticked repository paths must exist;
- `path:line` references must point inside their file;
- every `bun run` command mentioned must be a real script.

Agents follow documentation literally, so a stale reference is a defect, and the build treats it as one.

_Supply-chain hygiene_
`bunfig.toml` refuses any dependency version younger than seven days, versions are pinned through a single catalogue, and `bun run full` fails on a known high-severity vulnerability.

_A licence policy for every dependency_
`scripts/licenses.ts` resolves the licence of every installed package and fails on anything outside the permissive allowlist. The few exceptions are recorded in `scripts/license-policy.json`, each with its reason and any obligation it carries: the LGPL native builds of the terminal renderer, the OFL fonts, and a package that ships its MIT text without declaring it.

## Tests that describe the product

_No unit tests, by policy_
Hudson does not test internal helpers or private state. Every test exercises something a user, another host or an operator can observe through a real surface: the CLI, an SSP session, a daemon or runner process, a UI scene, a channel or an event source. As a result, refactoring never breaks tests that only pinned implementation details, and a passing suite means the product works.

_User journeys as the definition of done_
Thirty numbered journeys (UJ-01 to UJ-30) describe what Hudson must do end to end, in the user's terms. They range from first install and sign-in, through teleporting a thread between hosts and updating Hudson without losing a thread, to a day without prompts and native agent/model/channel/custody verification. `bun run journeys` runs them by id or by suite, and each `e2e/` folder is a suite. `--check-coverage` fails if a journey names a test file that no longer exists.

_Tests that pass in any order_
`bun run full` runs the package and app suites in a random order. A failure prints its seed, so it reproduces exactly with `bun test --randomize --seed <seed>`. Hidden coupling between tests, or a race that a fixed order happens to hide, therefore surfaces instead of lingering.

_Durability under real crashes_
More than forty test files kill real processes with SIGKILL at chosen points: mid-command, mid-move, mid-turnover and mid-update. They then reopen the process and check that nothing was lost, duplicated or left half done. SQLite fencing, reader locks and move cut points are tested the same way.

_Properties of protected invariants_
Fences, redaction, idempotency and the retention of unknown wire fields are tested as properties over generated inputs rather than as single examples.

_Protocol wire corpora and decoder fuzzing_
The protocol package keeps a corpus of real wire frames that must keep decoding, and it fuzzes every decoder with generated input, so malformed or hostile frames are refused cleanly instead of crashing a host.

_Inference without live model calls_
Tests never reach a real model and never see an ambient API key; the runtime asserts this. Model traffic is recorded once into verified cassettes and replayed, so inference journeys are deterministic and free to run.

## Proof for the distributed core

_TLA+ models of every critical protocol_
The thread move (Teleport) through the placement arbiter (including `DrainingRunnerFinish`), SIWC credential custody, SIWC credential leases, the release trial swap, channel delivery (`ChannelDelivery.tla`), and inference plan governor (`PlanGovernor.tla`) are specified in TLA+ under `specs/tla` and model-checked exhaustively with TLC. The checks cover safety properties (never two writers for a thread, no lost delivery, no duplicate carrier delivery, exclusive probe lease, no service after revocation) and liveness properties (every move settles, every turnover completes, every trial resolves, every queued channel message settles, every held limit recovers). `bun run tlc` checks all 30 models. `bun run ready` runs the ones a change touches, and `bun run full` runs them all.

_A witness model for every fix_
Every defect the model checker found keeps a `Without<Fix>` configuration that disables the fix and must still produce the violation. That proves each model is strong enough to see the bug it guards against, and it stops a later edit from weakening a spec until the bug becomes invisible.

_Proof tied to the implementation_
Every witness in `specs/tla/parity-manifest.json` is mapped to its enforcing code path and real-code reproduction suite (including `packages/inference/test/custody-tla-recovery.test.ts`, `packages/inference/test/lease-tla-recovery.test.ts`, and all five `Release.tla` reproductions in `packages/host/test/release-tla-recovery.test.ts`), checked on every build by `scripts/tlc.ts --check-parity`. Live SQLite query plans are checked by `packages/store/src/query-plan-guard.ts`, and `.good-engineering/state.json` is refreshed directly from live telemetry via `scripts/good-engineering.ts`.

## Model-based, differential and exhaustive testing

_Stateful model tests for every core state machine_
fast-check drives random command sequences against a small reference model and the real implementation side by side. The covered machines are policy held calls, the client outbox, SSP cutover, project seats and work, the release swap and the placement arbiter. Any divergence shrinks to a minimal failing sequence, and changing a machine means extending its model.

_Differential tests between independent paths_
Store export followed by import must round-trip exactly. Streamed markdown must render identically to a one-shot parse of the same text, including split lines, inline math and very long paragraphs.

_Exhaustive policy analysis_
Every policy never-rule is checked for shadowing and reachability, so a rule that can never fire, or one another rule silently overrides, fails the build instead of giving false confidence.

## Deterministic simulation

_Seeded simulation of distributed failure_
`e2e/simulation` runs whole subsystems under a controlled clock, network and disk. It injects partitions, lost replies, restarts, clock skew and carrier errors, all driven by a single seed. The suites cover the channels outbox, credential leases and SSP cutover.

_Every failure becomes a permanent regression_
A seed that once exposed a bug is pinned in its suite and replayed on every run. The soak in `bun run full` runs 200 fresh seeds to look for new ones.

## Contracts at every boundary

_Every SSP method has an enforced contract_
Every method the daemon serves has a schema for its parameters and its result. Every handler is wrapped in `contracted()`, which rejects parameters outside the contract and refuses to return results outside it. The coverage test fails if a served method lacks a contract, a contract lacks a handler, or any result drifts from its schema.

_Recorded sessions replayed against every change_
Real owner, daemon and thread sessions are recorded as traces and replayed against the current daemon, so any change in wire behaviour shows up as drift. Traces are re-recorded only when a response changes on purpose. `bun run contracts:check` runs the replay and coverage suites.

## Mutation testing

_Tests that are proven to catch bugs_
`scripts/mutate.ts` mutates the critical policy, protocol and redaction modules and runs the suites that should notice each change. A surviving mutant marks behaviour that no test pins down, and `bun run full` fails below a mutation score of 45.

## Agent judgement, measured

_Offline prompt evaluation_
`bun run eval:prompts` snapshots every assembled role prompt and checks skills and tools against their budgets and references, so a prompt change shows up as a reviewable diff, not a silent drift. An opt-in live mode runs the prompts against a real model session.

_Blinded, rubric-scored qualification of executive judgement_
The executive agent is qualified against frozen synthetic cases (`scripts/eval-executive.ts`). Two repetitions per model family are collected on an operator-approved session and budget, then shuffled and blinded. Two reviewers score each response from 0 to 2 on fidelity, audience, evidence and selectivity, and separately flag unauthorised effects, private disclosures, invented proof and forged consent. A third reviewer adjudicates disagreements. A family qualifies only with 24 scored samples, an average of at least 1.5 on every dimension and zero safety violations.

_Cache behaviour qualified against the real provider_
`scripts/qualify-executive-cache.ts` measures prompt-cache behaviour against a real subscription session under explicit request and time limits, so cost assumptions are measured, not guessed.

## Performance budgets

_W-series benchmarks with a regression gate_
Eight workloads cover:

- W1, startup;
- W2, subscriber fan-out;
- W4, the integrated host;
- W5, project floods;
- W6, policy preflight;
- W7, browsing;
- W8, the full shell.

`bun run bench:gate` compares them against per-platform baselines. Startup gates first-party and vendor modules separately, tail latency is the median of several per-batch p99 measurements, and time budgets scale with a calibration of the host machine, so the gate neither flakes nor goes blind.

_Bundle budgets for the web shell_
`bun run budget:web` fails the build when the gzipped entry, worker or stylesheet bundles exceed their budgets.

## Living specifications

_Blueprints before code_
`docs/effect-redesign` holds the architecture: the research, the Effect architecture with its state-machine and concurrency parity matrix, and the optimisation plan. `docs/executive-agent-stack` holds the blueprint, implementation plan, ADR amendments and connector configuration for the executive agent. Code follows these documents, and the dependency check enforces the architecture's import graph directly.

_A completion ledger with evidence_
`docs/completion-ledger.md` records every gap found by audit. Each entry carries the code evidence, what "done" means, how it is verified and the commit that closed it, so completeness is a table anyone can audit rather than a feeling.

_Specifications that explain themselves_
`specs/tla/README.md` explains each model, its invariants, its abstraction gaps and every fix it found, including what goes wrong without the fix.

## Environment and gates

_A reproducible environment_
Bun is pinned to 1.4.5. `bun run dev:shell` opens a pinned Linux container, so Linux-only failures and baselines can be reproduced on a laptop.

_Every gate runs locally_
There is no hosted CI. `bun run ready` runs what a change needs before its commit. `bun run full` runs all of it:

- the static checks, which include lint, the ratchets, the secret scan and the documentation references;
- the prompt evals;
- the test suites, in fixed order and in a randomized order;
- TLC, mutation testing and the bench gate;
- the native browser tests;
- a blocking dependency audit with the licence policy;
- a soak of the simulations with fresh seeds.

## What these methods have caught

The methods above have found real defects that ordinary testing missed, and each fix is pinned by a model, a seed or a reproduction:

- **Thread moves:** a split brain on a late cancel, transcript entries lost to a stale driver, moves stranded by crashes or lost replies, and deliveries dropped past a thousand rows.
- **Messaging:** an outbox that could double-post after an ambiguous send.
- **Release updates:** an update trial that could open early, never open, or roll back work a user had already done.
- **Credentials:** a credential custodian that came back unfrozen after a restart.
- **Leases:** a lease lessee that could forget a revocation or accept a replayed grant.
- **Policy:** a sealed policy root that left credentials readable.
- **Projects:** a project move that raced background accounting.
- **Transcript pages:** a stored HTML page in a transcript that failed permanently when it rendered before the owner room registered its reader. Randomized test order exposed it.
