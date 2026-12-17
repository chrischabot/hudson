# Executive stack decision amendments

Design baseline `cad5db1e`. These amendments specify the implementation of the [ratified blueprint](01-blueprint.md). They take precedence over the cited paragraphs for executive and mission-bound seats. The paragraphs in the source maps describe the earlier design. Adoption order is Phase 0 design, Phase 1 mission mechanics, Phase 2 enforcement, Phase 3 owner-facing routing. Each decision below has an observable acceptance condition.

## 1. AD-34 · Tool authority follows the principal

**Supersedes the universal core requirement.** AD-34 specifies thirteen resident tools in every kind. Three are shell or patch tools and four control helpers. A Chief who cannot see these names in the prompt could still execute them through discovery or a proxy if the registry retains authority. [AD-34](../effect-redesign/01-current-map/26-user-journeys-and-parity-baseline.md#L226) · [CORE_TOOL_NAMES and ToolRegistry](../../packages/agent/src/types.ts) · [registry construction and parent intersection](../../packages/agent/src/tools.ts)

**Decision.** The verified seat, scope, grant generation, workspace and effective parent ceiling determine the allowed set. Apply it before building the immutable registry snapshot, ranking discoveries, counting results or compiling code-mode declarations. Filter subsequent loads and revalidate the canonical target at invocation and at the effect executor. A restored pin, namespace alias, MCP capability, a model-supplied `kind`, or a generic `call_tool` cannot confer authority. Invalidate the mount epoch on revocation/rebind, including an already-open Code Mode session. Keep the existing resident count, declaration size and discovery budgets as ceilings. A seat may have zero tools.

| Seat | Permitted surface |
| --- | --- |
| Chief / PM | `account_snapshot` (Chief), `project_snapshot` in scope, `memory_read`, audience-scoped `history_search` / `history_read`, `inspect_backstage` for bounded summaries, `prd_update`, `checklist_update`, `goal_update`, Home-backed `memory_write`, `decision_propose`, `mission_dispatch`, `staff_hire`, `staff_charter_update`, `schedule_set`, `ui_render`, `html_render`, `suggest_replies`. Discovery may enumerate only authorized members. Charter, staffing and schedule requests go through Home authorization. Presentation is inert. |
| Ops / Mission / staff | Explicit scoped role mounts. Each external effect requires its own applicable capability and policy check. Mission controls granted children. Staff may submit fact candidates. |
| Leaf / quarantined reader | Each leaf receives the intersection of contract, grant and parent's effective mount. A quarantined reader receives zero callable tools. Its serving host fetches authorized input and schema-validates bounded, cited output. |

Frontstage has no shell, raw workspace/file access, browser/computer control, unrestricted script/MCP proxy, raw transcript access or direct leaf spawning. A human opening a log in the Drawer does not grant the executive model access. Test every registry ingress with forbidden and permitted target names and a revocation between discovery and dispatch. J19 must show zero denied-tool effects in the external ledger and no forbidden declaration on the provider wire.

## 2. Doc 04:69 · Chief authority and the independent Ops seat

The conflicting sentence is on **line 68** of this checkout under “People, work, roles and model inputs.” It gives Chief full core access and permits direct execution and forwarding exact owner words. [Architecture Doc 04](../effect-redesign/03-effect-architecture/04-project-chief-memory-events-and-channels.md#L68) · [project grant validation](../../packages/project/src/home.ts) · [account service](../../packages/project/src/account.ts)

**Decision.** Chief conducts the account conversation. PM conducts the project conversation. Each Home provisions one persistent Ops principal per account or project, with its own stable seat, thread, workspace, allowed operations, revocation generation and budget. Home issues renewable, audience-bound credentials. Verify signature, issuer, target Home, epoch, expiry, thread, active seat and generation on admission and again before executing a parked effect. Missing/revoked seats fail closed. Dispatch by Chief/PM conveys a bounded objective and an authenticated owner reference or standing authorization. It cannot mint a credential or delegate the owner's blanket authority.

Home resolves `owner_submission_ref(threadId, entryId, submissionDigest)` against authenticated immutable input. Compute effective audience before projecting any quote or summary. Omit unavailable material or use a separately published, owner-attributed artifact. Ordinary helper-parent tool intersection remains mandatory. Ops is independently provisioned and ends its dispatch turn. A Mission owns waits. Fast-path work enforces 120 seconds, eight calls and 8,192 returned bytes across restart, handing completed and uncertain effect receipts to the mission before more work starts. J11/J19 establish principal separation. J04/J21 establish that concurrent missions can progress under one Ops seat.

## 3. Doc 04:111 · Coordinator sweep ownership

**Decision.** Keep the five-minute Home sweep, one probe after 45 minutes' confirmed silence, 15-minute question recheck, ten-minute missing-proof interval, deduplication and closure rules. Check membership and generation atomically with incident admission. A current mission member's terminal failure, stalled proof, silence or question goes to its Mission through Home. If the mission thread is unavailable, Ops owns recovery and the pending incident. Offline observations retain unknown status. Superseded-generation observations are audit-only. Preserve the existing route for ordinary non-mission workers. [Sweep specification](../effect-redesign/03-effect-architecture/04-project-chief-memory-events-and-channels.md#L111) · [runCoordinatorSweep](../../packages/project/src/plans.ts)

An incident may cause a separate, deduplicated escalation when it meets a signal rule. Only settlement publishes the generation's terminal briefing. Neither a probe nor a routine receipt independently wakes PM. A verified emergency can reach the human while a question remains open. J16, J18, J22–J24 and J26 must show recipient, cause, generation, visible count and recovery across a moved or disconnected parent.

## 4. M06:118 and AD-10 · Delegation depth and compaction profiles

**Decision.** Depth is a remaining allowance in the signed mission contract. Proposed v1 maximum is two helper edges for a mission that commissions a specialist and a specialist's burst leaf. A mission may issue a smaller allowance. Each child receives at most parent remainder minus one. Direct burst workers, independent reviewers and quarantined readers always receive zero. Dispatch to an already-standing specialist binds this work assignment to the mission allowance. Re-entering a standing seat, steering, retrying or moving host cannot reset it. Provisioning Ops and creating the mission are Home lifecycle operations outside helper recursion. Enforce ancestry, generation, depth, disjoint normalized write paths and seat limits at reservation and target-host admission. [M06 settings](../effect-redesign/01-current-map/06-agent-prompts-context-compaction.md#L118) · [AD-10 runtime table](../../packages/protocol/src/harness-models.ts) · [project projection table](../../packages/project/src/plans.ts)

| Effective role | Target tokens | Soft | Hard | Retained tail |
| --- | ---: | ---: | ---: | ---: |
| Chief / Mission | 15,000 | 45,000 | 80,000 | 6,000 |
| PM / Ops | 20,000 | 60,000 | 100,000 | 8,000 |
| Staff | 35,000 | 115,000 | 180,000 | 15,000 |
| Burst leaf / quarantined reader | 10,000 | 30,000 | 60,000 | 4,000 |

Make `COMPACTION_ROLE_BUDGETS` the single value source. Map explicit ops/mission roles during boot, grant binding and compaction. Preserve the ordinary reader profile for other uses and the existing model-window clamps and hard-threshold comparison. J04 rejects overlapping workers and a leaf grandchild. J28 crosses both role limits, then restarts and checks the effective request bytes and preserved mission state.

## 5. Requested executive briefing length

**Decision.** Keep `MAX_OWNER_UPDATE_WORDS = 120` for unsolicited periodic prose and the one-line headline check. Admit a distinct `requested_briefing` operation only for a resolved owner request for a briefing on that subject. Persist the request reference and generation beside its idempotency key. Derive the delivery class at Home. An unsolicited alert, scheduled digest or general instruction cannot select this exemption by supplying a flag. [validateOwnerStatusUpdate](../../packages/project/src/work.ts#L431) · [Home catalogue](../../packages/project/src/home.ts)

A requested briefing may exceed 120 words while retaining the transport's byte limit, audience filter, evidence references and at-most-one settlement per generation. J01 exercises a requested 121-word briefing and a 121-word periodic update from the same seat. The first arrives intact. The second returns `update_too_long`. A forged or unrelated request reference cannot change the outcome.
