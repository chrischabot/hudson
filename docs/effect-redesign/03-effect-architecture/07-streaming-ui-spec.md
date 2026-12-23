# Streaming `ui_render` views

Status: draft for review, 2026-12-19. Every claim about current behaviour below was checked against the code on that date, and the parts about the live view again on 2026-12-23.

A `ui_render` view should appear piece by piece while the model writes it, keep what the owner does with it while the rest arrives, and end up exactly as it would have rendered if it had arrived whole. Today the owner sees nothing until the tool call has run.

## 1. What happens today

**The model's output.** The model calls `ui_render(title, summary, spec)` and writes `spec` as a JSON string inside the JSON arguments (`packages/agent/src/tools/catalogue-core.ts:763`). For the 37-element corpus spec (`packages/elements/test/ui-spec-corpus.ts`), that escaping makes the arguments 19.6% larger: 5,966 bytes instead of 4,988. A partial spec can also be read only after that escaping is removed.

**The runner.**
- Providers stream the arguments as `ToolCallArgumentsDelta` events. The runner adds them to `streamedToolCalls` (`packages/runner/src/scheduler/stream-execution.ts:117`) and does nothing else with them.
- The live view (`TurnLiveDeltaUpdate`, `packages/runner/src/scheduler/types.ts:103`) carries only `partialText` and `partialThinking`. The runner sends the whole live state, redacted (`apps/cli/src/runner-live.ts`), on `conversation:<thread>:<conversation>`: the first change at once, then at most once every 16 ms, and less often as the text grows (at most 80 ms apart). Claude, Codex and Antigravity runs send the same live state (`apps/cli/src/external-live.ts`).
- `partialText` is cleared as soon as the model's response finishes (`packages/runner/src/scheduler/stream-execution.ts:336`). That happens before any tool runs.

**Who reads the live view.** The TUI (`packages/ui-tui/src/daemon-link.ts`) and, since 2026-12-23, the web and desktop app. The room follows the active conversation and sends the page only what was added, over `GET /room/live` (`apps/web/src/room-live.ts`). The page shows it as the live tail until the saved entry replaces it (`packages/app/src/room-live-tail.ts`).

**Running the call.** When the call runs, `validateHudsonUiSpec` checks the whole spec (`apps/cli/src/runner-ports/presentation.ts`, `packages/shared/src/ui-catalog.ts:1662`). The tool result then carries `structured: { presentation: "ui_render", title, summary, spec }`, with `spec` still a string.

**Where the view appears.**
- **Executive room.** It renders in an executive room's frontstage. `roomPresentations` decodes it from tool-result rows and keys it by call id (`packages/app/src/frontstage-view.ts:45`, `packages/app/src/owner-surface.ts:1214`).
- **Native calls in other threads.** Native `ui_render` exists only in chief and manager threads (`packages/runner/src/boot.ts:1122`), and those are the executive rooms above.
- **Thread transcript.** In an ordinary thread, `ui_render` comes from an external driver (Claude, Codex or Antigravity) through the MCP bridge. The projector stores the spec as a blob, `details.uiSpec = { spec: "blob:<sha>" }` (`packages/runner/src/external-runtime/transcript-projector.ts:343`). The transcript adds a `ui-spec` block when the result carries a `specRef` (`packages/client/src/tool-call-rows.ts:45`). `room-transcript.ts` turns `uiSpec` into `specRef` (`packages/client/src/room-transcript.ts:230`), as it does `htmlRender` into `htmlRef`.
  
  Until 2026-12-19 it turned only `htmlRender` into a ref, so an external driver's view never showed in the thread. UJ-28 now checks that it does (`e2e/journeys/UJ-28-browser-harness.test.ts`).

**The renderer.** `HudsonUiSpecView` copies `spec.state` into its model once, in `init` (`packages/elements/src/ui-spec-view.ts:820`).

The flat element map already suits streaming. An element is a closed object that names its children by key, so a finished element can be shown before its children exist.

## 2. Goals and non-goals

Goals:

- The first finished element shows within one live flush (40 ms) of its closing brace arriving at the runner, in both the room and the thread.
- A control that has arrived can be used while later elements stream. Its value survives every later update and the switch to the finished view.
- The finished view renders exactly like a spec that was never streamed.
- Nothing is shown that the final validator would reject for a reason local to that element. No outward action runs from a spec that has not passed final validation.
- Partial views are temporary. The tool result stays the only durable record.

Non-goals:

- Code written by the model. OpenAI's Intelligent UI has the model write JavaScript and runs it in a sandbox. Hudson keeps a declarative spec and a fixed set of five actions, and that fixed set is the sandbox.
- Streaming inside an element, such as a `Text` or `CodeBlock` that grows character by character (§9).
- `html_render`, and the paths for external drivers. Claude, Codex and Antigravity reach `ui_render` through the MCP bridge, which receives the arguments only when they are complete (`packages/runner/src/external-drivers/helpers.ts:72`). They keep the path that waits for the finished call.

## 3. Phase 0: finished views in every surface

Streaming into a surface is pointless while finished views do not render there.

- Done on 2026-12-19: external drivers' views render in the thread (§1).
- Done on 2026-12-19: the room keys each presentation, and the view inside it, by call id (`ui-spec:<callId>`), so a streamed view and its finished form can share one identity. The room card carries `data-call-id`.

## 4. Argument format

`ui_render.spec` becomes a JSON object, `{ root, state?, elements }`, instead of a string. The string form is removed outright, as Rule 1 requires.

- **Strict mode.** If a request omits `strict`, the OpenAI Responses API turns the tool into strict mode when the schema allows it, and otherwise falls back to non-strict calling ([function calling, "Strict mode"](https://developers.openai.com/api/docs/guides/function-calling#strict-mode)). Today's `ui_render` schema is a closed object with three required strings, so it is probably strict now. Strict mode adds nothing for a free-form string. A map with open keys under `elements` cannot be strict, so `ui_render` declares `strict: false` explicitly. Nothing is lost, because Hudson validates the whole spec itself. Anthropic and Gemini receive the schema unchanged (`packages/inference/src/providers/anthropic.ts:221`, `packages/inference/src/providers/gemini.ts:202`).
- **Order rule.** The model sees `hudsonUiCatalogSummary` in the tool description (`packages/agent/src/tools/catalogue-core.ts:758`). It sees `hudsonUiModelGuide` only after an invalid call (`packages/agent/src/tools/presentation.ts`). So the order rule goes into the summary: write `root`, then `state`, then `elements` with each parent before its children. The rule only changes how soon things show. Elements written out of order still render once their parent arrives.
- **Prompt check.** The change passes `bun run eval:prompts` with refreshed snapshots.

Rejected alternative: a free-text custom tool that streams JSON Patch lines. Only the OpenAI request path supports custom tools (`packages/inference/src/providers/openai-request.ts:66`), and Hudson needs one format for every provider.

## 5. Incremental parser and partial validation (`@hudson/shared`)

These are two pure functions in a new module beside `ui-catalog.ts`.

**`UiSpecStreamParser`** takes argument deltas. It is a tolerant, bounded JSON tokenizer that tracks the current path. It produces a record only when one of these finishes:

- `title` or `summary`.
- `spec.root`.
- One top-level key of `spec.state`.
- One `spec.elements.<key>`, the whole element.

It never exposes an element that is half written. This differs from OpenAI's compiler, which closes JSX tags itself. A half-written `props` object would fail its component schema or flicker, and elements are small. The corpus averages 135 bytes per element.

Limits match the final validator. Input stops at `MAX_UI_SPEC_BYTES`, nesting at `MAX_UI_SPEC_DEPTH` plus a fixed margin, and element keys at `MAX_UI_SPEC_ELEMENTS`. A `__proto__`, `constructor` or `prototype` key is dropped before anything is built. Once a limit is crossed, the parser stops producing records and the final validation reports the error.

**`validateHudsonUiSpecPrefix(prefix)`** works on a subset of the spec:

- Each finished element is decoded against its component schema and its `on`, `visible` and `repeat` rules, the same checks `validateHudsonUiSpec` runs.
- A child key that has not arrived is allowed and renders as a placeholder.
- Limits are checked on the graph so far. Element count, depth and rendered nodes only grow as elements arrive, so a prefix that exceeds a limit means the whole spec will too.
- Cycle detection runs on the edges known so far.

If an element fails, the stream stops at the last good prefix and the view shows "This view is still being written". The final result still comes only from `validateHudsonUiSpec`.

## 6. Runner and wire

**Parsing.** `stream-execution.ts` already sees every delta. For a call named `ui_render`, it feeds them into one parser per `callId`.

**A record stream, not snapshots.** The live view is resent whole each time, so a growing spec in it would be resent once per element. For the 37-element corpus that is about 95 KB of live traffic for a 5 KB spec. For a 250-element spec near the 512 KiB cap it is about 64 MB. So views go on their own stream:

- `runner.update` with `class: "live"` and `stream: "presentation"` carries records of the form `{ callId, ordinal, part, key?, value }`, where `part` is `title`, `summary`, `root`, `state` or `element`.
- The record body passes through the same `redact` as `partialText`, applied to every string it contains.
- Each record is sent once. A client that joins late asks for the call's records from ordinal 0 with a new read, `runner.presentation`, which has its own `sspMethodTable` contract and wire corpus (`e2e/replay/contract-coverage.test.ts`).

**Lifetime.**
- Records are kept in memory per call until the call's tool result is committed. This is not when `partialText` clears, which happens before tools run.
- A final `{ callId, ordinal, part: "settled" }` record tells clients to switch to the committed result.
- Records are never written to `hudson.live`. A crash or rewind during the stream drops them, and the retried or abandoned call behaves as it does today.

**Client subscription.** `@hudson/client` gains a stream of `presentation` records for a thread. The room already follows `conversation:<thread>:<conversation>` for live text, so the records can travel with it.

## 7. Client and elements

**One renderer for both states.**
- **Blocks.** While a call is open, `projectToolCall` (`packages/client/src/tool-call-rows.ts`) builds a `ui-spec` block from that call's records, with `partial: true` and an inline `spec` decoded by the prefix validator. The block key is `ui-spec:<callId>`. After the result is committed, the same key carries the finished spec.
- **Same position in the tree.** Both states render `HudsonUiSpecView` with the key `ui-spec:<callId>` at the same place in the tree, so Effect UI keeps the instance and its model. The finished block uses the spec the client already assembled from the stream. It loads the `specRef` body only when the client joined after the call settled, or when the canonical hash of its assembled spec differs from `specRef.hash`. Inside the existing ref path, the inner view keeps the same key.
- **Schema change.** The `Block` schema (`packages/shared/src/conversation.ts:470`) gains the optional `partial` flag.

**State that arrives late.**
- In `@effect/ui`, `init` runs once, and later updates and views see the current props through `$.props` (`vendor/effect-ui/packages/ui/src/Component.ts:998`). There is no message for a props change.
- So `HudsonUiSpecView` stops copying `spec.state` at `init`. Its model keeps only what the owner wrote, as a map from JSON pointer to value in the order written. The view computes state by applying those writes over `props.spec.state`.
- State keys that arrive later then show without a message. Values the owner set win, and the finished view computes the same state as a spec that arrived whole and received the same writes.
- UI-only keys, such as table sort and page, stay in the model by element key as they do today.

**Placeholders.**
- A child that has not arrived renders `data-slot="ui-spec-pending-element"`, with a minimum height that depends on the parent's layout (Stack, Grid, Tabs). This keeps the page from jumping when the element lands.
- Placeholders inside a `repeat` template render once, not once per item.

**Actions while streaming.**
- `setState` and `copyText` work immediately. They only affect the view or the owner's clipboard.
- `sendMessage`, `openUrl` and `openFile` render but stay disabled with "Available when the view is finished" until the committed result passes `validateHudsonUiSpec`.
- If the final validation fails, the partial view is replaced by the tool error, as a rejected call is today.

**Accessibility.** The view carries `aria-busy="true"` while partial. It announces once, when the view completes, so a screen reader does not read each element as it arrives.

## 8. Verification

These follow Rule 5, so there are no unit tests of the parser's internals.

| Check | Kind | Where |
| --- | --- | --- |
| For every byte prefix of every corpus spec, the parser's records pass the prefix validator, and the assembled spec equals `validateHudsonUiSpec` of the full spec. | Protected-invariant property | New shared property suite |
| A streamed spec and the same spec rendered whole produce identical DOM, including after the same owner writes. | Differential | Beside `packages/elements/test/ui-spec-scene.test.ts` |
| Random chunking, `__proto__` and `constructor` keys, nesting past the limit, and a 10 MB string all keep memory within its cap and add no prototype properties. | Decoder fuzzing | Shared fuzz suite |
| A secret placed in a `Text` prop never reaches the presentation stream unredacted. | Redaction property | Runner live suite (`e2e/runner/live.test.ts`) |
| A scripted provider holds the stream open. The first element is visible in both the room and the thread before the call settles. The owner flips a `Switch`, the call settles, and the switch keeps its value. `sendMessage` stays disabled until settle. A client that joins mid-stream catches up from ordinal 0. | Journey | `e2e/executive/p5/ui-spec-room.test.ts` |
| SIGKILL during a `ui_render` stream leaves no orphaned partial view after restart, and the retried call renders fresh. | Crash matrix | Runner durability suite |
| Presentation-stream bytes and time to first element for a 250-element spec, and parser CPU per delta against a turn with text only. | Performance (W-series, listed in `MEASURES_SPEED` in `scripts/test.ts`) | `bench/` with baselines |

OpenAI reported that its first build more than doubled server CPU. The CPU measurement is a gate before release, not a later task.

## 9. Phases and open questions

Phases:

1. Object arguments with `strict: false`, the order rule in the summary, the parser and the prefix validator, with the corpus property and fuzz suites.
2. The runner's presentation stream, redaction, the `runner.presentation` contract and corpus, and the crash case.
3. Client subscription, blocks, placeholders, state computed from owner writes over the spec, action gating, and the journeys.
4. Measurement and bench baselines.

Open:

- Streaming text inside `Text` and `CodeBlock`. Revisit after phase 4, if time to first element is good but long text blocks still feel stalled.
- Streaming `html_render` into its isolated iframe. That would be a separate design.
