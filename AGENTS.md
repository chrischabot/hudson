# Hudson-Hawk: Clean-Room Effect v4 & Effect UI Coding Rules

Hudson-Hawk is the clean-room, greenfield v1 Effect v4 (`effect@4.1.7`) + 100% Effect UI (`Effect-TS/ui@9a74c8278e18`) implementation of Hudson. Read the blueprints in `docs/effect-redesign/` (`03-effect-architecture/` and `05-pi-and-ui-native-ports/`).

## Hard Rules

1. **Zero Legacy Compatibility Tax & Pure `@hudson/*` Naming.** Clean-slate v1 schemas, protocols, and APIs. Zero `pi`, `pi-durable`, `chord`, or `shadcn` names in packages, services, classes, types, or SQLite tables. Every Effect `Context.Service` tag follows `@hudson/<package>/<ServiceName>`.
2. **Effect v4 & Effect UI Only.** Use `effect@4.1.7` (`Context.Service`, `Layer`, `Effect.acquireRelease`, `Scope`, `FiberSet`, `Schema`, `Clock`, `Stream`, `Queue`, `PubSub`, `Ref`, `SynchronizedRef`) and `@effect/ui` / `@effect/ui-kit` / `@effect/ui-opentui`. Never import `react`, `react-dom`, `@base-ui/*`, `@shadcn/*`, `@tanstack/*`, `zod`, `typebox`, `zustand`, `streamdown`, `lucide-react`, `cva`, `react-resizable-panels`, `react-hook-form`, or `@earendil-works/*`.
3. **Strictly Lazy High-Value SDKs & Engines.** `openai`, `@anthropic-ai/sdk`, `@google/genai` (only inside `@hudson/inference` via lazy `import()`), `@pierre/diffs` core, `@xterm/xterm`, `pdfjs-dist`, `shiki`, `katex`, `mermaid`, `@modelcontextprotocol/*`, `quickjs-wasi`, `@silvia-odwyer/photon`, `@anthropic-ai/sandbox-runtime`. Zero ambient API keys or live model calls in tests.
4. **No Comments in Code.** Do NOT write explanatory comments, section banners, JSDoc/TSDoc, TODOs, or commented-out code. Only three comment forms are permitted where a competent reader would otherwise break a hidden invariant:
   - `// workaround(<link>): ...`
   - `// invariant(<spec>): ...`
   - `// external(<source>): ...`
   Plus SPDX/licence/provenance headers, `// @guard:<id>`, lint suppressions, `@ts-expect-error`, and shebangs.
5. **No Unit Tests.** Never write unit tests calling internal helpers, mocking Hudson's own modules, or checking private state. Write ONLY user-facing verification:
   - End-to-end journeys / surface scenarios (CLI, SSP/RP/BP sessions, daemon/runner processes, UI scenes/plays, channels, events)
   - Durability fault injection (real SIGKILL crash matrix, SQLite fencing, Linux `sqlite-reader` locks, move cuts)
   - Properties of protected invariants (fences, redaction, idempotency, unknown-field retention)
   - Protocol wire corpora & decoder fuzzing
   - Repository guard checks & performance measurements (`W1`–`W8`).
6. **Strict Inward DAG.** Follow `docs/effect-redesign/03-effect-architecture/06-state-machines-concurrency-and-parity-matrix.md` §1.1 (`scripts/check.ts` enforces every direct import allowlist).
7. **Full Production Depth.** No stubs, placeholders, `TODO`, or `not implemented`. Every feature, error case, edge case, and cleanup runs end-to-end.

## Verification Tooling

- `scripts/typecheck.ts` (run by check) uses the native TypeScript 7 compiler. TypeScript 7 has no stable syntax-tree API, so scripts that read code import `typescript-ast`, which is TypeScript 6.
- Run tests through `bun scripts/test.ts <paths>`, `bun run affected --run` or `bun run verify`: they spread files over half the cores, start the slowest first, and then run the files that measure speed one at a time (list a new one in `MEASURES_SPEED`). A new test file joins the suite of its `e2e/` folder by itself.
- `scripts/check.ts` enforces Rules 1, 3, 4, 5 (`mock.module` of Hudson modules), 6 and 7 and runs the dead-code ratchet (`scripts/deadcode.ts --check` against `scripts/deadcode-baseline.json`). Delete dead code instead of baselining it; run `bun run deadcode:baseline` only to shrink the baseline.
- `scripts/type-escapes.ts` (run by check) counts explicit `any`, `as unknown as T`, `@ts-expect-error` and non-null `x!` per file against `scripts/type-escapes-baseline.json` and bans `@ts-ignore`; fix the types instead (Schema decode, type guard, annotation), and after removing escapes run `bun run type-escapes --update-baseline`, which only shrinks.
- `scripts/module-size.ts` (run by check) caps first-party modules at 800 lines; files in `scripts/module-size-baseline.json` may only shrink, so put new code in a cohesive sibling module, and lock in a shrink with `bun run module-size --update-baseline`.
- `scripts/test-waits.ts` (run by check) counts fixed waits in tests against `scripts/test-waits-baseline.json`, which only shrinks. Wait for the event with `until()`, move time with `host.advance()` or Playwright's `page.clock`, and hold a double's answer open instead of sleeping.
- `bun run secrets` (run by check) scans every tracked and unignored file for private keys, cloud and SaaS tokens, signed JWTs and high-entropy password, secret or token assignments; remove and rotate a real hit, and give a deliberate test fake an exact path-and-fingerprint entry with a reason in `scripts/secrets-allowlist.json`.
- `bun run licenses` (part of `bun run full`) fails on any installed dependency whose SPDX licence is not permissive or is missing; replace the package, or record a reviewed exception with its declared licence and a reason in `scripts/license-policy.json`.
- `bun run doc-refs` (run by check) verifies that every Markdown link, anchor, backticked repo path, `path:line` and `bun run` script resolves; fix the reference, and allowlist one only in `scripts/doc-refs-allowlist.json` with a reason when the document is protected or historical.
- Use `bun run affected --run` for the fastest relevant test loop; it walks the import graph from your diff to the affected package, app and e2e tests and journeys.
- Use `bun scripts/codemod.ts rename-export|move-export|prune-exports` for mechanical refactors instead of hand or regex edits.
- Prompt or skill edits must pass `bun run eval:prompts`; review the snapshot diffs in `bench/prompt-evals/snapshots/` and refresh with `--update`. Every tool a prompt or skill names must exist.
- State machines carry stateful model tests (`*-model.test.ts`) and differential tests (`*-differential.test.ts`); extend them when you change the machine.
- A failing simulation prints `HUDSON_SIM_SEED=<seed> bun test <file>`; reproduce with it and pin the seed in the suite's `pinnedSeeds`. Re-record SSP replay traces with `bun run replay:record --scenario <name>` only when a response changes on purpose.
- Teleport, SIWC custody and release swap are specified in `specs/tla/`; change the spec with the protocol and keep `bun run tlc` green. `bun run mutate` scores the policy, protocol and redaction suites; `bun run full` requires `--min-score 45`.
- `bun run bench:gate` compares W-series benchmarks against `bench/baselines/<platform>.json`. `bun run dev:shell` opens the pinned Linux environment.
- Every SSP method the daemon serves needs an `sspMethodTable` contract, and every contract needs a handler; wrap new handlers in `contracted()`. `e2e/replay/contract-coverage.test.ts` fails on any served method without a contract or contract without a server.
- Run `bun run ready` before every commit: it works out what changed (or takes `--base <ref>`) and runs check (which includes lint), the affected tests, prompt evals, TLC for the touched models and the SSP contract suites as needed, failing fast with the exact rerun command; `--list` shows the plan and `--bench` adds the bench gate.
- `.githooks/commit-msg` (installed by `bun install` through `scripts/install-hooks.ts`) rejects any message that is not `type(scope,...)!: summary` with a type from feat, fix, perf, refactor, ui, docs, test, build, ci, chore or revert; there is deliberately no pre-commit hook, because several agents commit from one checkout.
- New or changed tests must not flake or depend on order: `bun run ready --repeat 10` reruns them ten times, and `bun run full` runs the package and app suites with `--randomize`; reproduce a failure with the command it prints.
- There is no hosted CI, and nothing may depend on one. `bun run full` runs every gate locally, keeps going past a failure and prints the command that failed; `--only tlc,mutate` picks steps. Run it before a release and at the end of a larger slice, and report what it printed.
