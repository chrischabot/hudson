# Streaming `ui_render` views

Status: built, 2026-12-23. This page describes how it works and why. §9 lists what is left out.

A `ui_render` view appears piece by piece while the model writes it, keeps what the owner does with it while the rest arrives, and ends up exactly as it would have rendered if it had arrived whole.

## 1. Where it applies

**Native calls.** Native `ui_render` exists only in chief and manager threads (`packages/runner/src/boot.ts`), and their views show in the room card (`packages/app/src/frontstage-view.ts`). Those views stream.

**Claude, Codex and Antigravity.** They reach `ui_render` through the MCP bridge, which receives the arguments only when they are complete (`packages/runner/src/external-drivers/helpers.ts`). Their views show in the thread transcript when the call has finished, through a stored `specRef` (`packages/client/src/tool-call-rows.ts`).

**Code mode.** A call made from code runs whole, so its view shows when it has finished.

The flat element map suits streaming. An element is a closed object that names its children by key, so a finished element can be shown before its children exist.

## 2. Goals and non-goals

Goals:

- A finished element shows a moment after its closing brace arrives at the runner.
- A control that has arrived can be used while later elements stream. Its value survives every later update and the switch to the finished view.
- The finished view renders exactly like a spec that was never streamed.
- Nothing is shown that the final validator would reject for a reason local to that element. No outward action runs from a spec that has not passed final validation.
- Partial views are temporary. The tool result stays the only durable record.

Non-goals:

- Code written by the model. OpenAI's Intelligent UI has the model write JavaScript and runs it in a sandbox. Hudson keeps a declarative spec and a fixed set of five actions, and that fixed set is the sandbox.
- Streaming inside an element, such as a `Text` or `CodeBlock` that grows character by character (§9).
- `html_render`, and the paths for external drivers.

## 3. One identity for both states

The room keys each presentation, and the view inside it, by call id (`ui-spec:<callId>`), so a streamed view and its finished form are the same component instance. The room card carries `data-call-id`.

## 4. Argument format

`ui_render.spec` is a JSON object, `{ root, state?, elements }`. It used to be a string of JSON inside the JSON arguments, which made the arguments of the 37-element corpus spec (`packages/elements/test/ui-spec-corpus.ts`) 19.6% larger and could be read only after its escaping was removed.

- **Strict mode.** Hudson sends every tool with `strict: false` unless it says otherwise (`packages/agent/src/tools/registry.ts`). A map with open keys could not be strict, and Hudson validates the whole spec itself.
- **Order rule.** The tool description (`hudsonUiCatalogSummary`) names `root`, `state` and `elements` in that order and asks for parents first. The rule only changes how soon things show. Elements written out of order still render once their parent arrives.
- **Size.** The tool stays within the byte ceilings of `scripts/eval-unhobbling.ts`.

Rejected alternative: a free-text custom tool that streams JSON Patch lines. Only the OpenAI request path supports custom tools (`packages/inference/src/providers/openai-request.ts`), and Hudson needs one format for every provider.

## 5. Incremental parser and partial validation (`@hudson/shared`)

**`UiSpecStreamParser`** (`packages/shared/src/ui-spec-stream.ts`) takes argument deltas. It is a tolerant, bounded JSON tokenizer that tracks the current path. It produces a record only when one of these finishes:

- `title` or `summary`.
- `spec.root`.
- One top-level key of `spec.state`.
- One `spec.elements.<key>`, the whole element.

It never exposes an element that is half written. A half-written `props` object would fail its component schema or flicker, and elements are small. The corpus averages 135 bytes per element.

Limits match the final validator. Input stops at `MAX_UI_SPEC_BYTES`, nesting at `MAX_UI_SPEC_DEPTH` plus a fixed margin, and element keys at `MAX_UI_SPEC_ELEMENTS`. A `__proto__`, `constructor` or `prototype` key is dropped before anything is built. A part that is written twice ends the stream, because JSON keeps the last copy and the first was already shown. Once the parser has stopped, only the final validation speaks.

**`checkUiSpecPrefix`** works on the parts so far, through the same code as `validateHudsonUiSpec` (`packages/shared/src/ui-spec-validation.ts`):

- Each finished element is decoded against its component schema and its `on`, `visible` and `repeat` rules, once.
- A child key that has not arrived is allowed and renders as a placeholder.
- Limits are checked on the graph so far. Element count, depth and rendered nodes only grow as elements arrive, so a prefix that exceeds a limit means the whole spec will too.
- Cycle detection runs on the edges known so far.

If an element fails, the stream stops at the last good prefix and the view keeps saying "This view is still being written." The final result still comes only from `validateHudsonUiSpec`.

## 6. Runner and wire

**Parsing.** `packages/runner/src/scheduler/stream-execution.ts` feeds the deltas of a call named `ui_render` into one parser per `callId` (`packages/runner/src/scheduler/partial-views.ts`).

**Part of the live view.** The live state that already carries `partialText` also carries `partialViews`: for each open call its id, title, summary, root, state and the elements so far. It takes the same way out: `runner.update` on `conversation:<thread>:<conversation>`, `GET /room/live` (`apps/web/src/room-live.ts`), and the page.

- The runner sends the whole live state each time, but only when a part has finished, never for the characters in between. It waits longer after a larger message, up to 80 ms.
- The room sends the page only the new parts (`packages/client/src/room-live.ts`).
- The daemon keeps the last live state of a conversation, so a page that opens late has the view at once.
- `redactor.thread` runs over every string and key of a view before it leaves the runner (`apps/cli/src/runner-live.ts`).

Rejected alternative: a separate stream with one record per part. It sends less between the runner and the daemon: about 5 KB instead of 95 KB for the corpus spec, and 0.5 MB instead of 64 MB for a 250-element spec near the 512 KiB cap. Both processes are on one machine, and a model needs more than ten minutes to write that largest spec. In return it needs ordinals, a gap rule, a read method for late pages with its own contract, and a second lifetime rule.

**Lifetime.**

- A view stays in the live state after the model's answer has finished, until its call has a saved result. `partialText` is emptied earlier, before tools run.
- A retry of the request, or the end of the turn, empties it.
- Partial views are never written to `hudson.live`. A crash or rewind during the stream drops them, and the retried or abandoned call behaves as it did before.

## 7. Page and elements

**One renderer for both states.** `followPresentations` (`packages/app/src/room-presentations.ts`) turns the live views into room cards marked `partial`. A saved result with the same call id replaces the card in place. A result that is an error removes it. If the runner lets go of a view and no result arrives, the card stays for five seconds and goes.

**State that arrives late.** The model of `HudsonUiSpecView` keeps only what the owner changed, as a list of paths and values in the order written, and computes the state by applying them to `spec.state`. Later state shows without a message, the owner's values win, and the finished view computes the same state as a spec that arrived whole.

**Placeholders.** A child that has not arrived renders an empty `data-slot="ui-spec-pending-element"`. Inside a `repeat` it renders once, not once per item.

**Actions while streaming.** `setState` and `copyText` work immediately, because they only affect the view or the owner's clipboard. A button that would run `sendMessage`, `openUrl` or `openFile` is disabled and says "Available when the view is finished". The same actions are dropped when another control triggers them.

**Accessibility.** The view carries `aria-busy="true"` while partial, and one status line says that it is still being written.

## 8. Verification

| Check | Kind | Where |
| --- | --- | --- |
| In any order and split anywhere, every prefix of the corpus spec passes the prefix check, and the assembled spec equals the validated whole. | Protected-invariant property | `packages/elements/test/ui-spec-stream.test.ts` |
| Random and damaged JSON, `__proto__` and `constructor` keys, nesting past the limit and a 10 MB string produce only finished parts of the real arguments, and the parser stops. | Decoder fuzzing | `packages/elements/test/ui-spec-stream.test.ts` |
| A secret anywhere in a partial view never leaves the runner. | Redaction property | `apps/cli/test/live-view-redaction.test.ts` |
| The view is on the page before the call finishes. The owner flips a switch, the call finishes, and the switch keeps its value in the same element. The button that sends a message works only afterwards. A page opened in between has the view too. | Journey | `e2e/executive/p5/ui-spec-live.test.ts` |
| A view that turns out invalid leaves the page, and the agent gets the error. | Journey | `e2e/executive/p5/ui-spec-live.test.ts` |
| SIGKILL of the runner in the middle of a view leaves no partial card, and the repeated call shows whole. | Crash | `e2e/executive/p5/ui-spec-live.test.ts` |
| A view watched while it was written and a page opened when it was done have the same DOM, after the same changes by the owner. | Differential | `e2e/executive/p5/ui-spec-live.test.ts` |
| Time from writing a part to seeing it, for a view with 96 parts. | Performance | `e2e/mission-control/view-pace.test.ts` |

## 9. Left out

- Streaming text inside `Text` and `CodeBlock`. Worth another look if long text blocks feel stalled.
- Streaming `html_render` into its isolated iframe. That would be a separate design.
- Views from Claude, Codex and Antigravity (§1).
