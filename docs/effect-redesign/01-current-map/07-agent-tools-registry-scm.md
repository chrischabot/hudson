# 07 · Agent tools, registry, SCM and discovery

## 1. Tooling, Registry, SCM & Discovery Overview

Hudson uses a TypeBox-backed `HudsonTool` contract for stock tools and Pi Durable registrations for native, broker and desktop tools. The two paths meet at the Pi tool hook boundary. Model exposure, authorization and the eligibility to finish a saved in-flight operation are separate decisions. Preserve the declaration, ordering, routing, effect, replay and result contracts together.

The fixed names in §3 were enumerated from direct declarations, declaration tables, and constructed names in the assigned files. Dynamic providers can advertise arbitrary names and schemas, so their complete catalogue is the transformation and execution contract in §3. A fixed tool declared by the host, project, broker, or another agent shard enters by one of those interfaces. The inventory file is a release floor. For the surrounding lifecycle, see [runtime.ts](../../../packages/agent/src/runtime.ts) and [workspace/catalogue.ts](../../../packages/agent/src/workspace/catalogue.ts), which restrict workspace-related tools using the binding and review mode.

This atlas uses repository-relative source links as the authority for nested schemas, exact prompt and steer text, and individual edge cases. The tool entry gives the entry point, parameter source, registration and result route. The state machines explain the durable handoffs between those entry points. Read implementation at the linked symbols before changing a contract.

| Boundary | Entry point | Continuation |
| --- | --- | --- |
| Stock Hudson tool | [`defineHudsonTool`](../../../packages/agent/src/registry/definition.ts#L90) → [`toPiTool`](../../../packages/agent/src/registry/compile.ts#L146) | Stock intent and policy, durable locks/effects, result pipeline |
| Native Pi and kind extensions | [`nativeKindTools`](../../../packages/agent/src/registry/native.ts#L65) | Resident, deferred namespace, or conversation-scoped declaration |
| Tool and skill discovery | [`createDiscoveryTools`](../../../packages/agent/src/tools/discovery/index.ts#L631) → [`openBuiltinCatalog`](../../../packages/agent/src/tools/discovery/catalog.ts#L190) or [`openBrokerCatalogue`](../../../packages/agent/src/discovery/catalogue-client.ts#L138) | Search receipt, catalogue/document revision, pinned mount and model exposure |
| Broker call | [`RunnerBrokerClient`](../../../packages/agent/src/discovery/broker-client.ts#L172) | BP/1 params/value validation, reconnect/uncertainty, durable caller result |
| Bound workspace | [`readRepositoryBinding`](../../../packages/agent/src/scm/repository.ts#L198) → [`prepareBoundWorkspace`](../../../packages/agent/src/scm/config/setup.ts#L16) | Inspection, setup/action lifecycle, publication and watch |


## 2. Complete file-by-file index

Paths below are relative to packages/agent. Each TypeScript entry gives public declarations first, then local navigation anchors for implementation. A re-export points to its original module in the same index. Links use line numbers from the surveyed checkout. The release inventory, vendored files and empty directory markers are included.

### src/tools

- [`src/tools/.gitkeep`](../../../packages/agent/src/tools/.gitkeep) — Empty directory marker. <!-- file:src/tools/.gitkeep -->
- [`src/tools/browser-guard.ts`](../../../packages/agent/src/tools/browser-guard.ts) (656 lines) — [`isGuardedBrowserTool`](../../../packages/agent/src/tools/browser-guard.ts#L37), [`BrowserGuardSource`](../../../packages/agent/src/tools/browser-guard.ts#L91) (type), [`checkoutAmount`](../../../packages/agent/src/tools/browser-guard.ts#L147) (fn), [`runBrowserTool`](../../../packages/agent/src/tools/browser-guard.ts#L391) (fn), [`approvedBrowserOperation`](../../../packages/agent/src/tools/browser-guard.ts#L467) (fn). <!-- file:src/tools/browser-guard.ts -->
  - Implementation anchors: [`RunResult`](../../../packages/agent/src/tools/browser-guard.ts#L39), [`CallResult`](../../../packages/agent/src/tools/browser-guard.ts#L40), [`AnyResult`](../../../packages/agent/src/tools/browser-guard.ts#L41), [`GuardResult`](../../../packages/agent/src/tools/browser-guard.ts#L42), [`BrowserMethod`](../../../packages/agent/src/tools/browser-guard.ts#L43), [`attribution`](../../../packages/agent/src/tools/browser-guard.ts#L45), [`runBoundary`](../../../packages/agent/src/tools/browser-guard.ts#L56), [`executeBoundary`](../../../packages/agent/src/tools/browser-guard.ts#L66), [`callBoundary`](../../../packages/agent/src/tools/browser-guard.ts#L77), [`boundary`](../../../packages/agent/src/tools/browser-guard.ts#L88), [`Boundary`](../../../packages/agent/src/tools/browser-guard.ts#L89), [`captured`](../../../packages/agent/src/tools/browser-guard.ts#L97), [`describe`](../../../packages/agent/src/tools/browser-guard.ts#L158), [`formatMinor`](../../../packages/agent/src/tools/browser-guard.ts#L181), [`resume`](../../../packages/agent/src/tools/browser-guard.ts#L188), [`policy`](../../../packages/agent/src/tools/browser-guard.ts#L202), [`show`](../../../packages/agent/src/tools/browser-guard.ts#L275), [`guardScreenshot`](../../../packages/agent/src/tools/browser-guard.ts#L310), [`call`](../../../packages/agent/src/tools/browser-guard.ts#L320), [`Caller`](../../../packages/agent/src/tools/browser-guard.ts#L356), [`checkStep`](../../../packages/agent/src/tools/browser-guard.ts#L358).
- [`src/tools/browser-pay.ts`](../../../packages/agent/src/tools/browser-pay.ts) (503 lines) — [`PaymentScreenshots`](../../../packages/agent/src/tools/browser-pay.ts#L31) (interface), [`browserPayInput`](../../../packages/agent/src/tools/browser-pay.ts#L45) (value), [`browserPayPrepared`](../../../packages/agent/src/tools/browser-pay.ts#L81) (value), [`BrowserPayPrepared`](../../../packages/agent/src/tools/browser-pay.ts#L99) (type), [`browserPayDescriptor`](../../../packages/agent/src/tools/browser-pay.ts#L179) (fn), [`browserPayPolicy`](../../../packages/agent/src/tools/browser-pay.ts#L213) (value), [`prepareBrowserPay`](../../../packages/agent/src/tools/browser-pay.ts#L271) (fn), [`settleBrowserPay`](../../../packages/agent/src/tools/browser-pay.ts#L374) (fn), [`browserPayOperation`](../../../packages/agent/src/tools/browser-pay.ts#L408) (fn), [`browserPayTool`](../../../packages/agent/src/tools/browser-pay.ts#L456) (fn). <!-- file:src/tools/browser-pay.ts -->
  - Implementation anchors: [`Broker`](../../../packages/agent/src/tools/browser-pay.ts#L28), [`Reply`](../../../packages/agent/src/tools/browser-pay.ts#L29), [`Quote`](../../../packages/agent/src/tools/browser-pay.ts#L30), [`Submission`](../../../packages/agent/src/tools/browser-pay.ts#L34), [`railChoice`](../../../packages/agent/src/tools/browser-pay.ts#L36), [`sha256Hex`](../../../packages/agent/src/tools/browser-pay.ts#L79), [`envelopeSchema`](../../../packages/agent/src/tools/browser-pay.ts#L80), [`quoteFrom`](../../../packages/agent/src/tools/browser-pay.ts#L101), [`money`](../../../packages/agent/src/tools/browser-pay.ts#L112), [`envelopeOf`](../../../packages/agent/src/tools/browser-pay.ts#L119), [`summarizeItems`](../../../packages/agent/src/tools/browser-pay.ts#L173), [`view`](../../../packages/agent/src/tools/browser-pay.ts#L198), [`keptScreenshot`](../../../packages/agent/src/tools/browser-pay.ts#L251), [`receipt`](../../../packages/agent/src/tools/browser-pay.ts#L337), [`unknown`](../../../packages/agent/src/tools/browser-pay.ts#L369), [`request`](../../../packages/agent/src/tools/browser-pay.ts#L414), [`run`](../../../packages/agent/src/tools/browser-pay.ts#L432).
- [`src/tools/browser-schemas.ts`](../../../packages/agent/src/tools/browser-schemas.ts) (482 lines) — [`browserTabIdSchema`](../../../packages/agent/src/tools/browser-schemas.ts#L3) (value), [`browserTargetSchema`](../../../packages/agent/src/tools/browser-schemas.ts#L7) (value), [`makeBrowserSchemas`](../../../packages/agent/src/tools/browser-schemas.ts#L13) (fn), [`browserToolSchemas`](../../../packages/agent/src/tools/browser-schemas.ts#L482) (value). <!-- file:src/tools/browser-schemas.ts -->
- [`src/tools/browser-secrets.ts`](../../../packages/agent/src/tools/browser-secrets.ts) (123 lines) — [`browserSecretsLayer`](../../../packages/agent/src/tools/browser-secrets.ts#L27) (fn). <!-- file:src/tools/browser-secrets.ts -->
  - Implementation anchors: [`fields`](../../../packages/agent/src/tools/browser-secrets.ts#L10), [`effect`](../../../packages/agent/src/tools/browser-secrets.ts#L77).
- [`src/tools/browser-sessions.ts`](../../../packages/agent/src/tools/browser-sessions.ts) (107 lines) — [`browserSessionsLayer`](../../../packages/agent/src/tools/browser-sessions.ts#L12) (fn). <!-- file:src/tools/browser-sessions.ts -->
  - Implementation anchors: [`closeFields`](../../../packages/agent/src/tools/browser-sessions.ts#L9), [`effect`](../../../packages/agent/src/tools/browser-sessions.ts#L76).
- [`src/tools/browser-tools.ts`](../../../packages/agent/src/tools/browser-tools.ts) (703 lines) — [`browserToolsLayer`](../../../packages/agent/src/tools/browser-tools.ts#L92) (fn). <!-- file:src/tools/browser-tools.ts -->
  - Implementation anchors: [`JsonValue`](../../../packages/agent/src/tools/browser-tools.ts#L23), [`outcomeToToolResult`](../../../packages/agent/src/tools/browser-tools.ts#L55), [`parseJsonArg`](../../../packages/agent/src/tools/browser-tools.ts#L87), [`addTool`](../../../packages/agent/src/tools/browser-tools.ts#L102), [`effect`](../../../packages/agent/src/tools/browser-tools.ts#L121), [`rememberTab`](../../../packages/agent/src/tools/browser-tools.ts#L180), [`callGuarded`](../../../packages/agent/src/tools/browser-tools.ts#L182), [`callDirect`](../../../packages/agent/src/tools/browser-tools.ts#L214).
- [`src/tools/browser.ts`](../../../packages/agent/src/tools/browser.ts) (753 lines) — [`browserAttachment`](../../../packages/agent/src/tools/browser.ts#L16) (value), [`browserBatchLayer`](../../../packages/agent/src/tools/browser.ts#L327) (fn). <!-- file:src/tools/browser.ts -->
  - Implementation anchors: [`batch`](../../../packages/agent/src/tools/browser.ts#L25), [`handoff`](../../../packages/agent/src/tools/browser.ts#L40), [`extract`](../../../packages/agent/src/tools/browser.ts#L61), [`extractCommands`](../../../packages/agent/src/tools/browser.ts#L99), [`ExtractedLink`](../../../packages/agent/src/tools/browser.ts#L112), [`extractLinksFromSnapshot`](../../../packages/agent/src/tools/browser.ts#L114), [`parseCommandRows`](../../../packages/agent/src/tools/browser.ts#L144), [`attachBrowserSession`](../../../packages/agent/src/tools/browser.ts#L169), [`rememberSession`](../../../packages/agent/src/tools/browser.ts#L183), [`handoffReasonLabels`](../../../packages/agent/src/tools/browser.ts#L201), [`handoffAnswerSchema`](../../../packages/agent/src/tools/browser.ts#L210), [`HandoffOwnerOutcome`](../../../packages/agent/src/tools/browser.ts#L230), [`HandoffOwnerResponse`](../../../packages/agent/src/tools/browser.ts#L232), [`explicitHandoffCancelPattern`](../../../packages/agent/src/tools/browser.ts#L241), [`nonCompletionHandoffGuard`](../../../packages/agent/src/tools/browser.ts#L244), [`explicitHandoffCompletePattern`](../../../packages/agent/src/tools/browser.ts#L247), [`classifyHandoffFreeText`](../../../packages/agent/src/tools/browser.ts#L250), [`interpretHandoffResponse`](../../../packages/agent/src/tools/browser.ts#L265), [`writesPage`](../../../packages/agent/src/tools/browser.ts#L334), [`effect`](../../../packages/agent/src/tools/browser.ts#L340), [`handoffEffect`](../../../packages/agent/src/tools/browser.ts#L421), [`extractEffect`](../../../packages/agent/src/tools/browser.ts#L611).
- [`src/tools/command/effects.ts`](../../../packages/agent/src/tools/command/effects.ts) (20 lines) — [`commandEffects`](../../../packages/agent/src/tools/command/effects.ts#L5) (fn). <!-- file:src/tools/command/effects.ts -->
- [`src/tools/command/environment.ts`](../../../packages/agent/src/tools/command/environment.ts) (52 lines) — [`commandEnvironment`](../../../packages/agent/src/tools/command/environment.ts#L3) (fn). <!-- file:src/tools/command/environment.ts -->
  - Implementation anchors: [`normalise`](../../../packages/agent/src/tools/command/environment.ts#L8), [`pair`](../../../packages/agent/src/tools/command/environment.ts#L39).
- [`src/tools/command/index.ts`](../../../packages/agent/src/tools/command/index.ts) (714 lines) — [`commandEnvironment`](../../../packages/agent/src/tools/command/index.ts#L41) from `./environment.ts`, [`CommandEnd`](../../../packages/agent/src/tools/command/index.ts#L43) from `./journal.ts`, [`CommandHost`](../../../packages/agent/src/tools/command/index.ts#L44) from `./journal.ts`, [`CommandJournal`](../../../packages/agent/src/tools/command/index.ts#L45) from `./journal.ts`, [`CommandLaunch`](../../../packages/agent/src/tools/command/index.ts#L46) from `./journal.ts`, [`CommandLaunchOptions`](../../../packages/agent/src/tools/command/index.ts#L47) from `./journal.ts`, [`CommandInterruption`](../../../packages/agent/src/tools/command/index.ts#L48) from `./journal.ts`, [`CommandOutput`](../../../packages/agent/src/tools/command/index.ts#L49) from `./journal.ts`, [`CommandScope`](../../../packages/agent/src/tools/command/index.ts#L50) from `./journal.ts`, [`CommandSnapshot`](../../../packages/agent/src/tools/command/index.ts#L51) from `./journal.ts`, [`EnvironmentValue`](../../../packages/agent/src/tools/command/index.ts#L52) from `./journal.ts`, [`JournalGrant`](../../../packages/agent/src/tools/command/index.ts#L53) from `./journal.ts`, [`commandExited`](../../../packages/agent/src/tools/command/index.ts#L56) from `./sessions.ts`, [`commandSessionIdentities`](../../../packages/agent/src/tools/command/index.ts#L57) from `./sessions.ts`, [`liveCommandSessions`](../../../packages/agent/src/tools/command/index.ts#L58) from `./sessions.ts`, [`stopCommandTask`](../../../packages/agent/src/tools/command/index.ts#L59) from `./sessions.ts`, [`stopSessions`](../../../packages/agent/src/tools/command/index.ts#L60) from `./sessions.ts`, [`stdinReplay`](../../../packages/agent/src/tools/command/index.ts#L146) (fn), [`createCommandTools`](../../../packages/agent/src/tools/command/index.ts#L291) (fn). <!-- file:src/tools/command/index.ts -->
  - Implementation anchors: [`opts`](../../../packages/agent/src/tools/command/index.ts#L63), [`execParameters`](../../../packages/agent/src/tools/command/index.ts#L64), [`stdinParameters`](../../../packages/agent/src/tools/command/index.ts#L120), [`declaration`](../../../packages/agent/src/tools/command/index.ts#L149), [`signalOf`](../../../packages/agent/src/tools/command/index.ts#L156), [`bad`](../../../packages/agent/src/tools/command/index.ts#L157), [`budget`](../../../packages/agent/src/tools/command/index.ts#L162), [`waitMs`](../../../packages/agent/src/tools/command/index.ts#L179), [`lookup`](../../../packages/agent/src/tools/command/index.ts#L188), [`unknownSession`](../../../packages/agent/src/tools/command/index.ts#L192), [`follow`](../../../packages/agent/src/tools/command/index.ts#L206), [`commandStartSettlement`](../../../packages/agent/src/tools/command/index.ts#L279), [`start`](../../../packages/agent/src/tools/command/index.ts#L460), [`repair`](../../../packages/agent/src/tools/command/index.ts#L311), [`inputArrived`](../../../packages/agent/src/tools/command/index.ts#L681).
- [`src/tools/command/journal.ts`](../../../packages/agent/src/tools/command/journal.ts) (196 lines) — [`CommandContext`](../../../packages/agent/src/tools/command/journal.ts#L12) (type), [`EnvironmentValue`](../../../packages/agent/src/tools/command/journal.ts#L13) (type), [`CommandScope`](../../../packages/agent/src/tools/command/journal.ts#L14) (interface), [`CommandLaunchOptions`](../../../packages/agent/src/tools/command/journal.ts#L32) (type), [`CommandInterruption`](../../../packages/agent/src/tools/command/journal.ts#L33) (type), [`CommandLaunch`](../../../packages/agent/src/tools/command/journal.ts#L37) (interface), [`CommandEnd`](../../../packages/agent/src/tools/command/journal.ts#L52) (type), [`CommandUndo`](../../../packages/agent/src/tools/command/journal.ts#L57) (type), [`CommandSnapshot`](../../../packages/agent/src/tools/command/journal.ts#L62) (interface), [`CommandOutput`](../../../packages/agent/src/tools/command/journal.ts#L73) (interface), [`CommandSandbox`](../../../packages/agent/src/tools/command/journal.ts#L80) (interface), [`JournalGrant`](../../../packages/agent/src/tools/command/journal.ts#L84) (interface), [`CommandJournal`](../../../packages/agent/src/tools/command/journal.ts#L89) (interface), [`CommandHost`](../../../packages/agent/src/tools/command/journal.ts#L120) (interface), [`retainedCommandOutput`](../../../packages/agent/src/tools/command/journal.ts#L186) (fn). <!-- file:src/tools/command/journal.ts -->
- [`src/tools/command/output.ts`](../../../packages/agent/src/tools/command/output.ts) (249 lines) — [`commandOutputSchema`](../../../packages/agent/src/tools/command/output.ts#L7) (value), [`CommandDisplay`](../../../packages/agent/src/tools/command/output.ts#L76) (class), [`interruptionDetails`](../../../packages/agent/src/tools/command/output.ts#L168) (fn), [`commandResult`](../../../packages/agent/src/tools/command/output.ts#L176) (fn). <!-- file:src/tools/command/output.ts -->
  - Implementation anchors: [`Window`](../../../packages/agent/src/tools/command/output.ts#L27), [`TextWindow`](../../../packages/agent/src/tools/command/output.ts#L28), [`excerpt`](../../../packages/agent/src/tools/command/output.ts#L51), [`flush`](../../../packages/agent/src/tools/command/output.ts#L104), [`size`](../../../packages/agent/src/tools/command/output.ts#L161), [`append`](../../../packages/agent/src/tools/command/output.ts#L37), [`join`](../../../packages/agent/src/tools/command/output.ts#L42), [`window`](../../../packages/agent/src/tools/command/output.ts#L47), [`write`](../../../packages/agent/src/tools/command/output.ts#L91), [`flushLine`](../../../packages/agent/src/tools/command/output.ts#L94), [`text`](../../../packages/agent/src/tools/command/output.ts#L102), [`finish`](../../../packages/agent/src/tools/command/output.ts#L155).
- [`src/tools/command/policy.ts`](../../../packages/agent/src/tools/command/policy.ts) (117 lines) — [`shellEffect`](../../../packages/agent/src/tools/command/policy.ts#L12) (fn), [`commandPolicy`](../../../packages/agent/src/tools/command/policy.ts#L22) (fn), [`stdinPolicy`](../../../packages/agent/src/tools/command/policy.ts#L93) (value). <!-- file:src/tools/command/policy.ts -->
  - Implementation anchors: [`fields`](../../../packages/agent/src/tools/command/policy.ts#L7).
- [`src/tools/command/server-intent.ts`](../../../packages/agent/src/tools/command/server-intent.ts) (22 lines) — [`statedServerIntent`](../../../packages/agent/src/tools/command/server-intent.ts#L9) (fn). <!-- file:src/tools/command/server-intent.ts -->
  - Implementation anchors: [`affirmative`](../../../packages/agent/src/tools/command/server-intent.ts#L4), [`launchedServer`](../../../packages/agent/src/tools/command/server-intent.ts#L6).
- [`src/tools/command/sessions.ts`](../../../packages/agent/src/tools/command/sessions.ts) (275 lines) — [`CommandSession`](../../../packages/agent/src/tools/command/sessions.ts#L23) (type), [`sessionsDocument`](../../../packages/agent/src/tools/command/sessions.ts#L44) (value), [`CommandReceipt`](../../../packages/agent/src/tools/command/sessions.ts#L53) (type), [`operationDocument`](../../../packages/agent/src/tools/command/sessions.ts#L61) (value), [`reserveSession`](../../../packages/agent/src/tools/command/sessions.ts#L73) (fn), [`commandSessionIdentities`](../../../packages/agent/src/tools/command/sessions.ts#L104) (fn), [`liveCommandSessions`](../../../packages/agent/src/tools/command/sessions.ts#L114) (fn), [`sessionLine`](../../../packages/agent/src/tools/command/sessions.ts#L129) (fn), [`publishExit`](../../../packages/agent/src/tools/command/sessions.ts#L138) (fn), [`commandExited`](../../../packages/agent/src/tools/command/sessions.ts#L176) (fn), [`stopSessions`](../../../packages/agent/src/tools/command/sessions.ts#L232) (fn), [`stopCommandTask`](../../../packages/agent/src/tools/command/sessions.ts#L251) (fn). <!-- file:src/tools/command/sessions.ts -->
  - Implementation anchors: [`Reader`](../../../packages/agent/src/tools/command/sessions.ts#L102), [`Writer`](../../../packages/agent/src/tools/command/sessions.ts#L103).
- [`src/tools/coordination/await.ts`](../../../packages/agent/src/tools/coordination/await.ts) (309 lines) — [`AwaitReader`](../../../packages/agent/src/tools/coordination/await.ts#L19) (type), [`AwaitTargetState`](../../../packages/agent/src/tools/coordination/await.ts#L23) (type), [`AwaitResolver`](../../../packages/agent/src/tools/coordination/await.ts#L27) (type), [`AwaitServices`](../../../packages/agent/src/tools/coordination/await.ts#L36) (type), [`createAwaitTools`](../../../packages/agent/src/tools/coordination/await.ts#L65) (fn). <!-- file:src/tools/coordination/await.ts -->
  - Implementation anchors: [`HelperState`](../../../packages/agent/src/tools/coordination/await.ts#L32), [`observerKind`](../../../packages/agent/src/tools/coordination/await.ts#L47), [`waitReceipt`](../../../packages/agent/src/tools/coordination/await.ts#L48), [`Request`](../../../packages/agent/src/tools/coordination/await.ts#L56), [`Observation`](../../../packages/agent/src/tools/coordination/await.ts#L64), [`registerAwaitTarget`](../../../packages/agent/src/tools/coordination/await.ts#L67), [`observe`](../../../packages/agent/src/tools/coordination/await.ts#L81), [`notifyHelperWaiters`](../../../packages/agent/src/tools/coordination/await.ts#L189), [`notifyInputWaiters`](../../../packages/agent/src/tools/coordination/await.ts#L196), [`cleanup`](../../../packages/agent/src/tools/coordination/await.ts#L254).
- [`src/tools/coordination/call-point.ts`](../../../packages/agent/src/tools/coordination/call-point.ts) (24 lines) — [`callingAssistant`](../../../packages/agent/src/tools/coordination/call-point.ts#L7) (fn). <!-- file:src/tools/coordination/call-point.ts -->
  - Implementation anchors: [`entryId`](../../../packages/agent/src/tools/coordination/call-point.ts#L3).
- [`src/tools/coordination/index.ts`](../../../packages/agent/src/tools/coordination/index.ts) (46 lines) — [`updatePlan`](../../../packages/agent/src/tools/coordination/index.ts#L6), [`planReceipt`](../../../packages/agent/src/tools/coordination/index.ts#L6), [`submitPlan`](../../../packages/agent/src/tools/coordination/index.ts#L7) from `./submit-plan.ts`, [`planReviewSettlement`](../../../packages/agent/src/tools/coordination/index.ts#L7) from `./submit-plan.ts`, [`PlanReviewPort`](../../../packages/agent/src/tools/coordination/index.ts#L7) from `./submit-plan.ts`, [`AwaitReader`](../../../packages/agent/src/tools/coordination/index.ts#L8) from `./await.ts`, [`AwaitResolver`](../../../packages/agent/src/tools/coordination/index.ts#L8) from `./await.ts`, [`AwaitServices`](../../../packages/agent/src/tools/coordination/index.ts#L8) from `./await.ts`, [`AwaitTargetState`](../../../packages/agent/src/tools/coordination/index.ts#L8) from `./await.ts`, [`QuestionField`](../../../packages/agent/src/tools/coordination/index.ts#L9) from `./question-form.ts`, [`QuestionSpec`](../../../packages/agent/src/tools/coordination/index.ts#L9) from `./question-form.ts`, [`QuestionInteractions`](../../../packages/agent/src/tools/coordination/index.ts#L10) from `./questions.ts`, [`QuestionResolution`](../../../packages/agent/src/tools/coordination/index.ts#L10) from `./questions.ts`, [`QuestionServices`](../../../packages/agent/src/tools/coordination/index.ts#L10) from `./questions.ts`, [`answerResult`](../../../packages/agent/src/tools/coordination/index.ts#L11) from `./questions.ts`, [`questionAnswerNotice`](../../../packages/agent/src/tools/coordination/index.ts#L11) from `./questions.ts`, [`questionInteractionId`](../../../packages/agent/src/tools/coordination/index.ts#L11) from `./questions.ts`, [`bindQuestionRouting`](../../../packages/agent/src/tools/coordination/index.ts#L13) from `./routing.ts`, [`decisionChoiceResolution`](../../../packages/agent/src/tools/coordination/index.ts#L14) from `./routing.ts`, [`QuestionDecision`](../../../packages/agent/src/tools/coordination/index.ts#L15) from `./routing.ts`, [`QuestionDecisions`](../../../packages/agent/src/tools/coordination/index.ts#L16) from `./routing.ts`, [`QuestionRouting`](../../../packages/agent/src/tools/coordination/index.ts#L17) from `./routing.ts`, [`RoutedInteractions`](../../../packages/agent/src/tools/coordination/index.ts#L18) from `./routing.ts`, [`StandingDecisionAnswer`](../../../packages/agent/src/tools/coordination/index.ts#L19) from `./routing.ts`, [`createCoordinationTools`](../../../packages/agent/src/tools/coordination/index.ts#L21) (fn), [`waitsDocument`](../../../packages/agent/src/tools/coordination/index.ts#L44) from `./wake.ts`, [`notifyInputWaiters`](../../../packages/agent/src/tools/coordination/index.ts#L44) from `./wake.ts`, [`requestUserInput`](../../../packages/agent/src/tools/coordination/index.ts#L46) from `./questions.ts`. <!-- file:src/tools/coordination/index.ts -->
- [`src/tools/coordination/plan.ts`](../../../packages/agent/src/tools/coordination/plan.ts) (107 lines) — [`planReceipt`](../../../packages/agent/src/tools/coordination/plan.ts#L30) (value), [`updatePlan`](../../../packages/agent/src/tools/coordination/plan.ts#L42) (value). <!-- file:src/tools/coordination/plan.ts -->
  - Implementation anchors: [`step`](../../../packages/agent/src/tools/coordination/plan.ts#L13).
- [`src/tools/coordination/question-form.ts`](../../../packages/agent/src/tools/coordination/question-form.ts) (129 lines) — [`QuestionField`](../../../packages/agent/src/tools/coordination/question-form.ts#L7) (type), [`QuestionSpec`](../../../packages/agent/src/tools/coordination/question-form.ts#L18) (type), [`questionForm`](../../../packages/agent/src/tools/coordination/question-form.ts#L90) (fn). <!-- file:src/tools/coordination/question-form.ts -->
  - Implementation anchors: [`Question`](../../../packages/agent/src/tools/coordination/question-form.ts#L5), [`Choice`](../../../packages/agent/src/tools/coordination/question-form.ts#L6), [`fold`](../../../packages/agent/src/tools/coordination/question-form.ts#L28), [`recommendedSuffix`](../../../packages/agent/src/tools/coordination/question-form.ts#L29), [`freeChoice`](../../../packages/agent/src/tools/coordination/question-form.ts#L30), [`word`](../../../packages/agent/src/tools/coordination/question-form.ts#L32), [`formField`](../../../packages/agent/src/tools/coordination/question-form.ts#L33).
- [`src/tools/coordination/question-schema.ts`](../../../packages/agent/src/tools/coordination/question-schema.ts) (104 lines) — [`questionSchema`](../../../packages/agent/src/tools/coordination/question-schema.ts#L2) (value), [`Questions`](../../../packages/agent/src/tools/coordination/question-schema.ts#L104) (type). <!-- file:src/tools/coordination/question-schema.ts -->
- [`src/tools/coordination/questions.ts`](../../../packages/agent/src/tools/coordination/questions.ts) (223 lines) — [`QuestionResolution`](../../../packages/agent/src/tools/coordination/questions.ts#L10) (type), [`OpenedQuestion`](../../../packages/agent/src/tools/coordination/questions.ts#L18) (type), [`QuestionInteractions`](../../../packages/agent/src/tools/coordination/questions.ts#L23) (interface), [`QuestionServices`](../../../packages/agent/src/tools/coordination/questions.ts#L36) (type), [`answerResult`](../../../packages/agent/src/tools/coordination/questions.ts#L42) (fn), [`questionAnswerNotice`](../../../packages/agent/src/tools/coordination/questions.ts#L114) (fn), [`questionInteractionId`](../../../packages/agent/src/tools/coordination/questions.ts#L150) (fn), [`requestUserInput`](../../../packages/agent/src/tools/coordination/questions.ts#L174) (fn). <!-- file:src/tools/coordination/questions.ts -->
  - Implementation anchors: [`Answer`](../../../packages/agent/src/tools/coordination/questions.ts#L8), [`Answers`](../../../packages/agent/src/tools/coordination/questions.ts#L9), [`checkpointId`](../../../packages/agent/src/tools/coordination/questions.ts#L140), [`result`](../../../packages/agent/src/tools/coordination/questions.ts#L192).
- [`src/tools/coordination/routing.ts`](../../../packages/agent/src/tools/coordination/routing.ts) (280 lines) — [`QuestionDecision`](../../../packages/agent/src/tools/coordination/routing.ts#L17) (type), [`RoutedInteractions`](../../../packages/agent/src/tools/coordination/routing.ts#L25) (interface), [`DecisionPolicy`](../../../packages/agent/src/tools/coordination/routing.ts#L43) (type), [`QuestionDecisions`](../../../packages/agent/src/tools/coordination/routing.ts#L57) (interface), [`QuestionRouting`](../../../packages/agent/src/tools/coordination/routing.ts#L84) (type), [`bindQuestionRouting`](../../../packages/agent/src/tools/coordination/routing.ts#L158) (fn), [`StandingDecisionAnswer`](../../../packages/agent/src/tools/coordination/routing.ts#L262) (type), [`decisionChoiceResolution`](../../../packages/agent/src/tools/coordination/routing.ts#L266) (fn). <!-- file:src/tools/coordination/routing.ts -->
  - Implementation anchors: [`AgentSeat`](../../../packages/agent/src/tools/coordination/routing.ts#L15), [`Cause`](../../../packages/agent/src/tools/coordination/routing.ts#L16), [`DecisionForm`](../../../packages/agent/src/tools/coordination/routing.ts#L21), [`DecisionDispatch`](../../../packages/agent/src/tools/coordination/routing.ts#L51), [`ProjectReceipt`](../../../packages/agent/src/tools/coordination/routing.ts#L55), [`FieldPolicy`](../../../packages/agent/src/tools/coordination/routing.ts#L56), [`singleDecision`](../../../packages/agent/src/tools/coordination/routing.ts#L88), [`decisionDispatch`](../../../packages/agent/src/tools/coordination/routing.ts#L111), [`open`](../../../packages/agent/src/tools/coordination/routing.ts#L164).
- [`src/tools/coordination/shared.ts`](../../../packages/agent/src/tools/coordination/shared.ts) (25 lines) — [`CallContext`](../../../packages/agent/src/tools/coordination/shared.ts#L6) (type), [`internalTool`](../../../packages/agent/src/tools/coordination/shared.ts#L7) (value), [`invalid`](../../../packages/agent/src/tools/coordination/shared.ts#L17) (fn). <!-- file:src/tools/coordination/shared.ts -->
- [`src/tools/coordination/submit-plan.ts`](../../../packages/agent/src/tools/coordination/submit-plan.ts) (174 lines) — [`SubmittedPlan`](../../../packages/agent/src/tools/coordination/submit-plan.ts#L16) (type), [`PlanReviewPort`](../../../packages/agent/src/tools/coordination/submit-plan.ts#L36) (interface), [`submitPlan`](../../../packages/agent/src/tools/coordination/submit-plan.ts#L47) (fn), [`planReviewSettlement`](../../../packages/agent/src/tools/coordination/submit-plan.ts#L148) (fn). <!-- file:src/tools/coordination/submit-plan.ts -->
  - Implementation anchors: [`ReviewResult`](../../../packages/agent/src/tools/coordination/submit-plan.ts#L25), [`afterTools`](../../../packages/agent/src/tools/coordination/submit-plan.ts#L153).
- [`src/tools/coordination/wake.ts`](../../../packages/agent/src/tools/coordination/wake.ts) (120 lines) — [`waitsDocument`](../../../packages/agent/src/tools/coordination/wake.ts#L19) (value), [`bindWake`](../../../packages/agent/src/tools/coordination/wake.ts#L61) (fn), [`clearWake`](../../../packages/agent/src/tools/coordination/wake.ts#L84) (fn), [`notifyAwaitSignal`](../../../packages/agent/src/tools/coordination/wake.ts#L89) (fn), [`deliverInput`](../../../packages/agent/src/tools/coordination/wake.ts#L101) (fn). <!-- file:src/tools/coordination/wake.ts -->
  - Implementation anchors: [`Subscription`](../../../packages/agent/src/tools/coordination/wake.ts#L12), [`CommittedInput`](../../../packages/agent/src/tools/coordination/wake.ts#L28), [`InputSelection`](../../../packages/agent/src/tools/coordination/wake.ts#L29), [`queuedInputs`](../../../packages/agent/src/tools/coordination/wake.ts#L31).
- [`src/tools/discovery/builtins.ts`](../../../packages/agent/src/tools/discovery/builtins.ts) (454 lines) — [`discoveryToolDefaults`](../../../packages/agent/src/tools/discovery/builtins.ts#L11) (value), [`entryText`](../../../packages/agent/src/tools/discovery/builtins.ts#L20) (fn), [`discoveryNamespaces`](../../../packages/agent/src/tools/discovery/builtins.ts#L439) (value), [`discoveryDeferred`](../../../packages/agent/src/tools/discovery/builtins.ts#L452) (value). <!-- file:src/tools/discovery/builtins.ts -->
  - Implementation anchors: [`deferred`](../../../packages/agent/src/tools/discovery/builtins.ts#L19), [`opts`](../../../packages/agent/src/tools/discovery/builtins.ts#L35), [`invalid`](../../../packages/agent/src/tools/discovery/builtins.ts#L36), [`historySearchOutputSchema`](../../../packages/agent/src/tools/discovery/builtins.ts#L41), [`listFilesOutputSchema`](../../../packages/agent/src/tools/discovery/builtins.ts#L50), [`comparePathsOutputSchema`](../../../packages/agent/src/tools/discovery/builtins.ts#L59), [`historySearch`](../../../packages/agent/src/tools/discovery/builtins.ts#L68), [`historyRead`](../../../packages/agent/src/tools/discovery/builtins.ts#L124), [`checkpoint`](../../../packages/agent/src/tools/discovery/builtins.ts#L179), [`listFiles`](../../../packages/agent/src/tools/discovery/builtins.ts#L203), [`save`](../../../packages/agent/src/tools/discovery/builtins.ts#L252), [`comparePaths`](../../../packages/agent/src/tools/discovery/builtins.ts#L376), [`onOutput`](../../../packages/agent/src/tools/discovery/builtins.ts#L275).
- [`src/tools/discovery/catalog.ts`](../../../packages/agent/src/tools/discovery/catalog.ts) (421 lines) — [`ViewSpec`](../../../packages/agent/src/tools/discovery/catalog.ts#L18) (interface), [`ServerPublisher`](../../../packages/agent/src/tools/discovery/catalog.ts#L34) (interface), [`BuiltinNamespace`](../../../packages/agent/src/tools/discovery/catalog.ts#L38) (interface), [`ToolCard`](../../../packages/agent/src/tools/discovery/catalog.ts#L45) (interface), [`SearchGroups`](../../../packages/agent/src/tools/discovery/catalog.ts#L58) (interface), [`CatalogueMatches`](../../../packages/agent/src/tools/discovery/catalog.ts#L73) (type), [`addSearchGroups`](../../../packages/agent/src/tools/discovery/catalog.ts#L81) (fn), [`CatalogClient`](../../../packages/agent/src/tools/discovery/catalog.ts#L103) (interface), [`permitsComputerSetup`](../../../packages/agent/src/tools/discovery/catalog.ts#L153) (fn), [`permitsSkill`](../../../packages/agent/src/tools/discovery/catalog.ts#L161) (fn), [`openBuiltinCatalog`](../../../packages/agent/src/tools/discovery/catalog.ts#L190) (fn). <!-- file:src/tools/discovery/catalog.ts -->
  - Implementation anchors: [`exclusion`](../../../packages/agent/src/tools/discovery/catalog.ts#L125), [`matches`](../../../packages/agent/src/tools/discovery/catalog.ts#L133), [`toolSelectors`](../../../packages/agent/src/tools/discovery/catalog.ts#L141), [`allowed`](../../../packages/agent/src/tools/discovery/catalog.ts#L150), [`scopedSkill`](../../../packages/agent/src/tools/discovery/catalog.ts#L182), [`priorities`](../../../packages/agent/src/tools/discovery/catalog.ts#L189), [`pins`](../../../packages/agent/src/tools/discovery/catalog.ts#L302), [`unavailableReason`](../../../packages/agent/src/tools/discovery/catalog.ts#L340), [`revision`](../../../packages/agent/src/tools/discovery/catalog.ts#L344), [`skill`](../../../packages/agent/src/tools/discovery/catalog.ts#L352), [`search`](../../../packages/agent/src/tools/discovery/catalog.ts#L356).
- [`src/tools/discovery/fallback.ts`](../../../packages/agent/src/tools/discovery/fallback.ts) (140 lines) — [`discoveryMode`](../../../packages/agent/src/tools/discovery/fallback.ts#L13) (fn), [`schemaSearchResult`](../../../packages/agent/src/tools/discovery/fallback.ts#L19) (fn), [`fallbackCaller`](../../../packages/agent/src/tools/discovery/fallback.ts#L65) (fn). <!-- file:src/tools/discovery/fallback.ts -->
  - Implementation anchors: [`render`](../../../packages/agent/src/tools/discovery/fallback.ts#L23), [`outputPart`](../../../packages/agent/src/tools/discovery/fallback.ts#L45), [`nestedBody`](../../../packages/agent/src/tools/discovery/fallback.ts#L59).
- [`src/tools/discovery/index.ts`](../../../packages/agent/src/tools/discovery/index.ts) (1113 lines) — [`conversationSchemas`](../../../packages/agent/src/tools/discovery/index.ts#L54) from `../../discovery/native-schemas.ts`, [`nativeDiscoveryNamespaces`](../../../packages/agent/src/tools/discovery/index.ts#L55) from `../../registry/native.ts`, [`discoveryDeferred`](../../../packages/agent/src/tools/discovery/index.ts#L56) from `./builtins.ts`, [`discoveryNamespaces`](../../../packages/agent/src/tools/discovery/index.ts#L56) from `./builtins.ts`, [`serviceKey`](../../../packages/agent/src/tools/discovery/index.ts#L57) from `./rank.ts`, [`BuiltinNamespace`](../../../packages/agent/src/tools/discovery/index.ts#L59) from `./catalog.ts`, [`CatalogClient`](../../../packages/agent/src/tools/discovery/index.ts#L60) from `./catalog.ts`, [`openBuiltinCatalog`](../../../packages/agent/src/tools/discovery/index.ts#L61) from `./catalog.ts`, [`permitsComputerSetup`](../../../packages/agent/src/tools/discovery/index.ts#L62) from `./catalog.ts`, [`ToolCard`](../../../packages/agent/src/tools/discovery/index.ts#L63) from `./catalog.ts`, [`ViewSpec`](../../../packages/agent/src/tools/discovery/index.ts#L64) from `./catalog.ts`, [`readSkillTree`](../../../packages/agent/src/tools/discovery/index.ts#L66) from `./skills.ts`, [`SkillOrigin`](../../../packages/agent/src/tools/discovery/index.ts#L66) from `./skills.ts`, [`SkillRevision`](../../../packages/agent/src/tools/discovery/index.ts#L66) from `./skills.ts`, [`SkillScope`](../../../packages/agent/src/tools/discovery/index.ts#L66) from `./skills.ts`, [`preloadRelevantCapabilities`](../../../packages/agent/src/tools/discovery/index.ts#L68), [`PreloadCandidate`](../../../packages/agent/src/tools/discovery/index.ts#L69), [`PreloadedCapability`](../../../packages/agent/src/tools/discovery/index.ts#L70), [`createHeldRunTitleHost`](../../../packages/agent/src/tools/discovery/index.ts#L73) from `./title.ts`, [`createTitleGeneration`](../../../packages/agent/src/tools/discovery/index.ts#L74) from `./title.ts`, [`forgetTitleAttempt`](../../../packages/agent/src/tools/discovery/index.ts#L75) from `./title.ts`, [`TitleHost`](../../../packages/agent/src/tools/discovery/index.ts#L76) from `./title.ts`, [`TitleRouting`](../../../packages/agent/src/tools/discovery/index.ts#L77) from `./title.ts`, [`DiscoveryHost`](../../../packages/agent/src/tools/discovery/index.ts#L93) (interface), [`refreshConversationDiscovery`](../../../packages/agent/src/tools/discovery/index.ts#L179) (fn), [`refreshDiscovery`](../../../packages/agent/src/tools/discovery/index.ts#L352) (fn), [`pinnedDiscoveryTools`](../../../packages/agent/src/tools/discovery/index.ts#L501) (fn), [`createDiscoveryTools`](../../../packages/agent/src/tools/discovery/index.ts#L631) (fn), [`renderOwnerSkill`](../../../packages/agent/src/tools/discovery/index.ts#L1071) (fn). <!-- file:src/tools/discovery/index.ts -->
  - Implementation anchors: [`Context`](../../../packages/agent/src/tools/discovery/index.ts#L82), [`Pin`](../../../packages/agent/src/tools/discovery/index.ts#L83), [`receipt`](../../../packages/agent/src/tools/discovery/index.ts#L114), [`commandPages`](../../../packages/agent/src/tools/discovery/index.ts#L121), [`CatalogueState`](../../../packages/agent/src/tools/discovery/index.ts#L130), [`catalogState`](../../../packages/agent/src/tools/discovery/index.ts#L140), [`opts`](../../../packages/agent/src/tools/discovery/index.ts#L149), [`searchDescription`](../../../packages/agent/src/tools/discovery/index.ts#L150), [`coversBoundary`](../../../packages/agent/src/tools/discovery/index.ts#L152), [`entryUserText`](../../../packages/agent/src/tools/discovery/index.ts#L156), [`local`](../../../packages/agent/src/tools/discovery/index.ts#L362), [`emit`](../../../packages/agent/src/tools/discovery/index.ts#L384), [`groups`](../../../packages/agent/src/tools/discovery/index.ts#L393), [`unavailable`](../../../packages/agent/src/tools/discovery/index.ts#L527), [`compactResponse`](../../../packages/agent/src/tools/discovery/index.ts#L553), [`inContext`](../../../packages/agent/src/tools/discovery/index.ts#L573), [`cappedPublisher`](../../../packages/agent/src/tools/discovery/index.ts#L595), [`schemaPin`](../../../packages/agent/src/tools/discovery/index.ts#L604), [`canReload`](../../../packages/agent/src/tools/discovery/index.ts#L619), [`runSearch`](../../../packages/agent/src/tools/discovery/index.ts#L639), [`installSelected`](../../../packages/agent/src/tools/discovery/index.ts#L679), [`recover`](../../../packages/agent/src/tools/discovery/index.ts#L1022).
- [`src/tools/discovery/names.ts`](../../../packages/agent/src/tools/discovery/names.ts) (79 lines) — [`mcpScopedId`](../../../packages/agent/src/tools/discovery/names.ts#L3) (fn), [`mcpNamespace`](../../../packages/agent/src/tools/discovery/names.ts#L20) (fn), [`mcpToolNames`](../../../packages/agent/src/tools/discovery/names.ts#L30) (fn), [`exposedMcpNames`](../../../packages/agent/src/tools/discovery/names.ts#L40) (fn). <!-- file:src/tools/discovery/names.ts -->
- [`src/tools/discovery/overlay.ts`](../../../packages/agent/src/tools/discovery/overlay.ts) (1075 lines) — [`SearchTerms`](../../../packages/agent/src/tools/discovery/overlay.ts#L3) (interface), [`searchTermsByServer`](../../../packages/agent/src/tools/discovery/overlay.ts#L1046) (value), [`curatedSearchTerms`](../../../packages/agent/src/tools/discovery/overlay.ts#L1051) (fn), [`validateSearchTerms`](../../../packages/agent/src/tools/discovery/overlay.ts#L1057) (fn). <!-- file:src/tools/discovery/overlay.ts -->
  - Implementation anchors: [`terms`](../../../packages/agent/src/tools/discovery/overlay.ts#L8), [`builtins`](../../../packages/agent/src/tools/discovery/overlay.ts#L12), [`services`](../../../packages/agent/src/tools/discovery/overlay.ts#L822).
- [`src/tools/discovery/preload.ts`](../../../packages/agent/src/tools/discovery/preload.ts) (62 lines) — [`PreloadCandidate`](../../../packages/agent/src/tools/discovery/preload.ts#L7) (interface), [`PreloadedCapability`](../../../packages/agent/src/tools/discovery/preload.ts#L14) (interface), [`preloadRelevantCapabilities`](../../../packages/agent/src/tools/discovery/preload.ts#L21) (fn). <!-- file:src/tools/discovery/preload.ts -->
- [`src/tools/discovery/presentation.ts`](../../../packages/agent/src/tools/discovery/presentation.ts) (270 lines) — [`htmlRenderTool`](../../../packages/agent/src/tools/discovery/presentation.ts#L57) (value), [`uiRenderTool`](../../../packages/agent/src/tools/discovery/presentation.ts#L127) (value), [`suggestRepliesTool`](../../../packages/agent/src/tools/discovery/presentation.ts#L211) (value), [`presentationNamespace`](../../../packages/agent/src/tools/discovery/presentation.ts#L265) (value). <!-- file:src/tools/discovery/presentation.ts -->
  - Implementation anchors: [`MAX_HTML_BYTES`](../../../packages/agent/src/tools/discovery/presentation.ts#L18), [`MIN_HTML_HEIGHT`](../../../packages/agent/src/tools/discovery/presentation.ts#L19), [`MAX_HTML_HEIGHT`](../../../packages/agent/src/tools/discovery/presentation.ts#L20), [`DEFAULT_HTML_HEIGHT`](../../../packages/agent/src/tools/discovery/presentation.ts#L21), [`opts`](../../../packages/agent/src/tools/discovery/presentation.ts#L23), [`deferredPresentation`](../../../packages/agent/src/tools/discovery/presentation.ts#L24), [`htmlRenderOutputSchema`](../../../packages/agent/src/tools/discovery/presentation.ts#L35), [`clampHeight`](../../../packages/agent/src/tools/discovery/presentation.ts#L44), [`invalid`](../../../packages/agent/src/tools/discovery/presentation.ts#L49), [`uiRenderOutputSchema`](../../../packages/agent/src/tools/discovery/presentation.ts#L117), [`suggestRepliesOutputSchema`](../../../packages/agent/src/tools/discovery/presentation.ts#L203).
- [`src/tools/discovery/rank.ts`](../../../packages/agent/src/tools/discovery/rank.ts) (179 lines) — [`SearchFields`](../../../packages/agent/src/tools/discovery/rank.ts#L1) (interface), [`indexCard`](../../../packages/agent/src/tools/discovery/rank.ts#L46) (fn), [`searchTerms`](../../../packages/agent/src/tools/discovery/rank.ts#L58) (fn), [`RankCorpus`](../../../packages/agent/src/tools/discovery/rank.ts#L61) (interface), [`rankedCards`](../../../packages/agent/src/tools/discovery/rank.ts#L66) (fn), [`rank`](../../../packages/agent/src/tools/discovery/rank.ts#L138) (fn), [`nearest`](../../../packages/agent/src/tools/discovery/rank.ts#L144) (fn), [`serviceKey`](../../../packages/agent/src/tools/discovery/rank.ts#L168) (fn), [`namesService`](../../../packages/agent/src/tools/discovery/rank.ts#L176) (fn). <!-- file:src/tools/discovery/rank.ts -->
  - Implementation anchors: [`stop`](../../../packages/agent/src/tools/discovery/rank.ts#L10), [`tokens`](../../../packages/agent/src/tools/discovery/rank.ts#L27), [`synonyms`](../../../packages/agent/src/tools/discovery/rank.ts#L35), [`counts`](../../../packages/agent/src/tools/discovery/rank.ts#L41), [`distance`](../../../packages/agent/src/tools/discovery/rank.ts#L145).
- [`src/tools/discovery/server-auth.ts`](../../../packages/agent/src/tools/discovery/server-auth.ts) (97 lines) — [`mcpServerAuthLayer`](../../../packages/agent/src/tools/discovery/server-auth.ts#L14) (fn). <!-- file:src/tools/discovery/server-auth.ts -->
  - Implementation anchors: [`fields`](../../../packages/agent/src/tools/discovery/server-auth.ts#L10), [`effect`](../../../packages/agent/src/tools/discovery/server-auth.ts#L18).
- [`src/tools/discovery/server-config.ts`](../../../packages/agent/src/tools/discovery/server-config.ts) (134 lines) — [`serverConfigTools`](../../../packages/agent/src/tools/discovery/server-config.ts#L20) (fn). <!-- file:src/tools/discovery/server-config.ts -->
  - Implementation anchors: [`server`](../../../packages/agent/src/tools/discovery/server-config.ts#L11), [`add`](../../../packages/agent/src/tools/discovery/server-config.ts#L12), [`remove`](../../../packages/agent/src/tools/discovery/server-config.ts#L19), [`effect`](../../../packages/agent/src/tools/discovery/server-config.ts#L39), [`destination`](../../../packages/agent/src/tools/discovery/server-config.ts#L48).
- [`src/tools/discovery/server-parameters.ts`](../../../packages/agent/src/tools/discovery/server-parameters.ts) (89 lines) — [`serverParameters`](../../../packages/agent/src/tools/discovery/server-parameters.ts#L77) (fn). <!-- file:src/tools/discovery/server-parameters.ts -->
  - Implementation anchors: [`fields`](../../../packages/agent/src/tools/discovery/server-parameters.ts#L3), [`JsonNode`](../../../packages/agent/src/tools/discovery/server-parameters.ts#L53), [`compact`](../../../packages/agent/src/tools/discovery/server-parameters.ts#L55), [`override`](../../../packages/agent/src/tools/discovery/server-parameters.ts#L80).
- [`src/tools/discovery/skills.ts`](../../../packages/agent/src/tools/discovery/skills.ts) (495 lines) — [`validSkillPath`](../../../packages/agent/src/tools/discovery/skills.ts#L3) from `../../skills/path.ts`, [`SkillScope`](../../../packages/agent/src/tools/discovery/skills.ts#L13) (type), [`SkillOrigin`](../../../packages/agent/src/tools/discovery/skills.ts#L14) (type), [`SkillRevision`](../../../packages/agent/src/tools/discovery/skills.ts#L21) (type), [`SkillMetadata`](../../../packages/agent/src/tools/discovery/skills.ts#L38) (type), [`PagedSkill`](../../../packages/agent/src/tools/discovery/skills.ts#L53) (interface), [`CatalogueSkill`](../../../packages/agent/src/tools/discovery/skills.ts#L69) (type), [`order`](../../../packages/agent/src/tools/discovery/skills.ts#L71) (fn), [`readSkillTree`](../../../packages/agent/src/tools/discovery/skills.ts#L101) (fn), [`readStoredSkillTree`](../../../packages/agent/src/tools/discovery/skills.ts#L110) (fn), [`parseSkillFiles`](../../../packages/agent/src/tools/discovery/skills.ts#L221) (fn), [`skillPin`](../../../packages/agent/src/tools/discovery/skills.ts#L312) (fn), [`skillResult`](../../../packages/agent/src/tools/discovery/skills.ts#L336) (fn). <!-- file:src/tools/discovery/skills.ts -->
  - Implementation anchors: [`omitDirs`](../../../packages/agent/src/tools/discovery/skills.ts#L72), [`textDecoder`](../../../packages/agent/src/tools/discovery/skills.ts#L73), [`bytes`](../../../packages/agent/src/tools/discovery/skills.ts#L74), [`object`](../../../packages/agent/src/tools/discovery/skills.ts#L75), [`parseYaml`](../../../packages/agent/src/tools/discovery/skills.ts#L80), [`StoredTree`](../../../packages/agent/src/tools/discovery/skills.ts#L100), [`readTree`](../../../packages/agent/src/tools/discovery/skills.ts#L119), [`walk`](../../../packages/agent/src/tools/discovery/skills.ts#L143), [`skillFrontmatter`](../../../packages/agent/src/tools/discovery/skills.ts#L307), [`skillBodyText`](../../../packages/agent/src/tools/discovery/skills.ts#L308), [`sourceLine`](../../../packages/agent/src/tools/discovery/skills.ts#L315), [`attribute`](../../../packages/agent/src/tools/discovery/skills.ts#L330), [`binary`](../../../packages/agent/src/tools/discovery/skills.ts#L371), [`missing`](../../../packages/agent/src/tools/discovery/skills.ts#L376), [`continuation`](../../../packages/agent/src/tools/discovery/skills.ts#L452).
- [`src/tools/discovery/title.ts`](../../../packages/agent/src/tools/discovery/title.ts) (246 lines) — [`TitleHost`](../../../packages/agent/src/tools/discovery/title.ts#L39) (interface), [`TitleRouting`](../../../packages/agent/src/tools/discovery/title.ts#L52) (interface), [`createHeldRunTitleHost`](../../../packages/agent/src/tools/discovery/title.ts#L71) (fn), [`forgetTitleAttempt`](../../../packages/agent/src/tools/discovery/title.ts#L113) (fn), [`createTitleGeneration`](../../../packages/agent/src/tools/discovery/title.ts#L208) (fn). <!-- file:src/tools/discovery/title.ts -->
  - Implementation anchors: [`Source`](../../../packages/agent/src/tools/discovery/title.ts#L20), [`Input`](../../../packages/agent/src/tools/discovery/title.ts#L21), [`TitleRequest`](../../../packages/agent/src/tools/discovery/title.ts#L22), [`Patch`](../../../packages/agent/src/tools/discovery/title.ts#L33), [`attempted`](../../../packages/agent/src/tools/discovery/title.ts#L104), [`TitleInput`](../../../packages/agent/src/tools/discovery/title.ts#L118), [`Checkpoint`](../../../packages/agent/src/tools/discovery/title.ts#L119), [`Runtime`](../../../packages/agent/src/tools/discovery/title.ts#L120), [`suggestTitle`](../../../packages/agent/src/tools/discovery/title.ts#L121), [`utilityComplete`](../../../packages/agent/src/tools/discovery/title.ts#L74), [`patchIfPlaceholder`](../../../packages/agent/src/tools/discovery/title.ts#L90), [`title`](../../../packages/agent/src/tools/discovery/title.ts#L216), [`afterRun`](../../../packages/agent/src/tools/discovery/title.ts#L236).
- [`src/tools/files/grep.ts`](../../../packages/agent/src/tools/files/grep.ts) (525 lines) — [`createGrepTool`](../../../packages/agent/src/tools/files/grep.ts#L442) (fn). <!-- file:src/tools/files/grep.ts -->
  - Implementation anchors: [`schema`](../../../packages/agent/src/tools/files/grep.ts#L31), [`Args`](../../../packages/agent/src/tools/files/grep.ts#L86), [`Value`](../../../packages/agent/src/tools/files/grep.ts#L87), [`Event`](../../../packages/agent/src/tools/files/grep.ts#L88), [`value`](../../../packages/agent/src/tools/files/grep.ts#L98), [`clipped`](../../../packages/agent/src/tools/files/grep.ts#L101), [`grepOutputSchema`](../../../packages/agent/src/tools/files/grep.ts#L114), [`StructuredMatch`](../../../packages/agent/src/tools/files/grep.ts#L134), [`PatternResult`](../../../packages/agent/src/tools/files/grep.ts#L135), [`search`](../../../packages/agent/src/tools/files/grep.ts#L148), [`write`](../../../packages/agent/src/tools/files/grep.ts#L198), [`present`](../../../packages/agent/src/tools/files/grep.ts#L223), [`consume`](../../../packages/agent/src/tools/files/grep.ts#L286).
- [`src/tools/files/host.ts`](../../../packages/agent/src/tools/files/host.ts) (174 lines) — [`FileSource`](../../../packages/agent/src/tools/files/host.ts#L15) from `../../result/source.ts`, [`sourceBody`](../../../packages/agent/src/tools/files/host.ts#L15) from `../../result/source.ts`, [`CommandOutputRange`](../../../packages/agent/src/tools/files/host.ts#L18) (type), [`AvailableCommandFile`](../../../packages/agent/src/tools/files/host.ts#L22) (type), [`FileHost`](../../../packages/agent/src/tools/files/host.ts#L23) (interface), [`environment`](../../../packages/agent/src/tools/files/host.ts#L43) (fn), [`callSignal`](../../../packages/agent/src/tools/files/host.ts#L47) (fn), [`Source`](../../../packages/agent/src/tools/files/host.ts#L50) (type), [`Resource`](../../../packages/agent/src/tools/files/host.ts#L51) (type), [`resolveFile`](../../../packages/agent/src/tools/files/host.ts#L58) (fn), [`touchFiles`](../../../packages/agent/src/tools/files/host.ts#L103) (fn), [`missingFile`](../../../packages/agent/src/tools/files/host.ts#L119) (fn), [`failure`](../../../packages/agent/src/tools/files/host.ts#L133) (fn), [`commandText`](../../../packages/agent/src/tools/files/host.ts#L156) (fn). <!-- file:src/tools/files/host.ts -->
  - Implementation anchors: [`onOutput`](../../../packages/agent/src/tools/files/host.ts#L164).
- [`src/tools/files/index.ts`](../../../packages/agent/src/tools/files/index.ts) (17 lines) — [`executableRipgrep`](../../../packages/agent/src/tools/files/index.ts#L7) from `./ripgrep.ts`, [`pinnedRipgrep`](../../../packages/agent/src/tools/files/index.ts#L7) from `./ripgrep.ts`, [`observedFiles`](../../../packages/agent/src/tools/files/index.ts#L8), [`FileHost`](../../../packages/agent/src/tools/files/index.ts#L9) from `./host.ts`, [`createFileTools`](../../../packages/agent/src/tools/files/index.ts#L10) (fn). <!-- file:src/tools/files/index.ts -->
- [`src/tools/files/media.ts`](../../../packages/agent/src/tools/files/media.ts) (137 lines) — [`ReadBlock`](../../../packages/agent/src/tools/files/media.ts#L14) (type), [`mediaType`](../../../packages/agent/src/tools/files/media.ts#L22) (fn), [`createImageReader`](../../../packages/agent/src/tools/files/media.ts#L33) (fn), [`readPdf`](../../../packages/agent/src/tools/files/media.ts#L64) (fn). <!-- file:src/tools/files/media.ts -->
- [`src/tools/files/observations.ts`](../../../packages/agent/src/tools/files/observations.ts) (119 lines) — [`observedFiles`](../../../packages/agent/src/tools/files/observations.ts#L10) (value), [`recentCheckpointFiles`](../../../packages/agent/src/tools/files/observations.ts#L19) (fn), [`lastObservedFileHash`](../../../packages/agent/src/tools/files/observations.ts#L26) (fn), [`recordObservedFileHash`](../../../packages/agent/src/tools/files/observations.ts#L38) (fn), [`ObservedFileChanged`](../../../packages/agent/src/tools/files/observations.ts#L71) (class), [`hashObservedRange`](../../../packages/agent/src/tools/files/observations.ts#L76) (fn), [`rememberReader`](../../../packages/agent/src/tools/files/observations.ts#L93) (fn). <!-- file:src/tools/files/observations.ts -->
- [`src/tools/files/read.ts`](../../../packages/agent/src/tools/files/read.ts) (467 lines) — [`defaults`](../../../packages/agent/src/tools/files/read.ts#L39) (value), [`splitResult`](../../../packages/agent/src/tools/files/read.ts#L208) (fn), [`createReadTools`](../../../packages/agent/src/tools/files/read.ts#L374) (fn). <!-- file:src/tools/files/read.ts -->
  - Implementation anchors: [`normalise`](../../../packages/agent/src/tools/files/read.ts#L27), [`preview`](../../../packages/agent/src/tools/files/read.ts#L30), [`range`](../../../packages/agent/src/tools/files/read.ts#L49), [`readSchema`](../../../packages/agent/src/tools/files/read.ts#L61), [`readOutputSchema`](../../../packages/agent/src/tools/files/read.ts#L90), [`unnumberedText`](../../../packages/agent/src/tools/files/read.ts#L113), [`readOne`](../../../packages/agent/src/tools/files/read.ts#L118), [`printable`](../../../packages/agent/src/tools/files/read.ts#L214), [`result`](../../../packages/agent/src/tools/files/read.ts#L225), [`render`](../../../packages/agent/src/tools/files/read.ts#L233), [`cleanContent`](../../../packages/agent/src/tools/files/read.ts#L330).
- [`src/tools/files/ripgrep.ts`](../../../packages/agent/src/tools/files/ripgrep.ts) (77 lines) — [`pinnedRipgrep`](../../../packages/agent/src/tools/files/ripgrep.ts#L25) (fn), [`executableRipgrep`](../../../packages/agent/src/tools/files/ripgrep.ts#L35) (fn). <!-- file:src/tools/files/ripgrep.ts -->
  - Implementation anchors: [`target`](../../../packages/agent/src/tools/files/ripgrep.ts#L19).
- [`src/tools/files/text.ts`](../../../packages/agent/src/tools/files/text.ts) (130 lines) — [`Numbered`](../../../packages/agent/src/tools/files/text.ts#L12) (type), [`readNumbered`](../../../packages/agent/src/tools/files/text.ts#L14) (fn), [`readCommandLines`](../../../packages/agent/src/tools/files/text.ts#L32) (fn), [`renderNumbered`](../../../packages/agent/src/tools/files/text.ts#L103) (fn), [`fairShares`](../../../packages/agent/src/tools/files/text.ts#L120) (fn). <!-- file:src/tools/files/text.ts -->
  - Implementation anchors: [`clip`](../../../packages/agent/src/tools/files/text.ts#L13), [`read`](../../../packages/agent/src/tools/files/text.ts#L39), [`numberLines`](../../../packages/agent/src/tools/files/text.ts#L51), [`consume`](../../../packages/agent/src/tools/files/text.ts#L72), [`line`](../../../packages/agent/src/tools/files/text.ts#L83).
- [`src/tools/files/wire.ts`](../../../packages/agent/src/tools/files/wire.ts) (120 lines) — [`fileAttachmentExtension`](../../../packages/agent/src/tools/files/wire.ts#L10) (fn). <!-- file:src/tools/files/wire.ts -->
  - Implementation anchors: [`object`](../../../packages/agent/src/tools/files/wire.ts#L7), [`beforeProviderRequest`](../../../packages/agent/src/tools/files/wire.ts#L15).
- [`src/tools/helpers/archive.ts`](../../../packages/agent/src/tools/helpers/archive.ts) (51 lines) — [`archiveHelpers`](../../../packages/agent/src/tools/helpers/archive.ts#L6) (fn). <!-- file:src/tools/helpers/archive.ts -->
- [`src/tools/helpers/bootstrap.ts`](../../../packages/agent/src/tools/helpers/bootstrap.ts) (155 lines) — [`helperStarted`](../../../packages/agent/src/tools/helpers/bootstrap.ts#L30) (value), [`HelperBootstrap`](../../../packages/agent/src/tools/helpers/bootstrap.ts#L35) (type), [`helperPrompt`](../../../packages/agent/src/tools/helpers/bootstrap.ts#L48) (fn), [`startChild`](../../../packages/agent/src/tools/helpers/bootstrap.ts#L70) (fn). <!-- file:src/tools/helpers/bootstrap.ts -->
- [`src/tools/helpers/catalog.ts`](../../../packages/agent/src/tools/helpers/catalog.ts) (92 lines) — [`HelperCatalogueScope`](../../../packages/agent/src/tools/helpers/catalog.ts#L13) (interface), [`restrictHelperView`](../../../packages/agent/src/tools/helpers/catalog.ts#L18) (fn), [`conversationCatalogue`](../../../packages/agent/src/tools/helpers/catalog.ts#L31) (fn), [`helperCatalogueView`](../../../packages/agent/src/tools/helpers/catalog.ts#L73) (fn). <!-- file:src/tools/helpers/catalog.ts -->
- [`src/tools/helpers/declarations.ts`](../../../packages/agent/src/tools/helpers/declarations.ts) (30 lines) — [`closed`](../../../packages/agent/src/tools/helpers/declarations.ts#L5) (value), [`strings`](../../../packages/agent/src/tools/helpers/declarations.ts#L6) (fn), [`target`](../../../packages/agent/src/tools/helpers/declarations.ts#L7) (value), [`message`](../../../packages/agent/src/tools/helpers/declarations.ts#L8) (value), [`defaults`](../../../packages/agent/src/tools/helpers/declarations.ts#L9) (value), [`background`](../../../packages/agent/src/tools/helpers/declarations.ts#L19) (value), [`fail`](../../../packages/agent/src/tools/helpers/declarations.ts#L20) (fn), [`operationKey`](../../../packages/agent/src/tools/helpers/declarations.ts#L27) (fn). <!-- file:src/tools/helpers/declarations.ts -->
- [`src/tools/helpers/fanout.ts`](../../../packages/agent/src/tools/helpers/fanout.ts) (103 lines) — [`helperPrefixes`](../../../packages/agent/src/tools/helpers/fanout.ts#L23) (value), [`warmed`](../../../packages/agent/src/tools/helpers/fanout.ts#L27) (value), [`joinPrefix`](../../../packages/agent/src/tools/helpers/fanout.ts#L32) (fn), [`releasePrefix`](../../../packages/agent/src/tools/helpers/fanout.ts#L49) (fn), [`bindHelperRequest`](../../../packages/agent/src/tools/helpers/fanout.ts#L63) (fn). <!-- file:src/tools/helpers/fanout.ts -->
  - Implementation anchors: [`initial`](../../../packages/agent/src/tools/helpers/fanout.ts#L16), [`release`](../../../packages/agent/src/tools/helpers/fanout.ts#L73).
- [`src/tools/helpers/index.ts`](../../../packages/agent/src/tools/helpers/index.ts) (46 lines) — [`helperCatalogueView`](../../../packages/agent/src/tools/helpers/index.ts#L18) from `./catalog.ts`, [`bindHelperRequest`](../../../packages/agent/src/tools/helpers/index.ts#L19) from `./fanout.ts`, [`helperPrefixes`](../../../packages/agent/src/tools/helpers/index.ts#L19) from `./fanout.ts`, [`acquireHelperRun`](../../../packages/agent/src/tools/helpers/index.ts#L20) from `./inference.ts`, [`helperUsageLineage`](../../../packages/agent/src/tools/helpers/index.ts#L20) from `./inference.ts`, [`HelperInferenceHost`](../../../packages/agent/src/tools/helpers/index.ts#L20) from `./inference.ts`, [`createHelperInferenceLifecycle`](../../../packages/agent/src/tools/helpers/index.ts#L21) from `./lifecycle.ts`, [`HelperHost`](../../../packages/agent/src/tools/helpers/index.ts#L23) from `./state.ts`, [`helperPatchConflict`](../../../packages/agent/src/tools/helpers/index.ts#L24) from `./state.ts`, [`resolveHelperTarget`](../../../packages/agent/src/tools/helpers/index.ts#L25) from `./state.ts`, [`HelperFamilyHost`](../../../packages/agent/src/tools/helpers/index.ts#L27) (type), [`createHelperFamily`](../../../packages/agent/src/tools/helpers/index.ts#L30) (fn). <!-- file:src/tools/helpers/index.ts -->
- [`src/tools/helpers/inference.ts`](../../../packages/agent/src/tools/helpers/inference.ts) (144 lines) — [`HelperInferenceHost`](../../../packages/agent/src/tools/helpers/inference.ts#L29) (interface), [`helperUsageLineage`](../../../packages/agent/src/tools/helpers/inference.ts#L50) (fn), [`acquireHelperRun`](../../../packages/agent/src/tools/helpers/inference.ts#L62) (fn). <!-- file:src/tools/helpers/inference.ts -->
  - Implementation anchors: [`Request`](../../../packages/agent/src/tools/helpers/inference.ts#L16), [`Grant`](../../../packages/agent/src/tools/helpers/inference.ts#L26), [`Refusal`](../../../packages/agent/src/tools/helpers/inference.ts#L27), [`Lease`](../../../packages/agent/src/tools/helpers/inference.ts#L28), [`finishPrefix`](../../../packages/agent/src/tools/helpers/inference.ts#L73), [`release`](../../../packages/agent/src/tools/helpers/inference.ts#L117).
- [`src/tools/helpers/input.ts`](../../../packages/agent/src/tools/helpers/input.ts) (141 lines) — [`helperInputs`](../../../packages/agent/src/tools/helpers/input.ts#L16) (fn). <!-- file:src/tools/helpers/input.ts -->
- [`src/tools/helpers/lifecycle.ts`](../../../packages/agent/src/tools/helpers/lifecycle.ts) (107 lines) — [`createHelperInferenceLifecycle`](../../../packages/agent/src/tools/helpers/lifecycle.ts#L22) (fn). <!-- file:src/tools/helpers/lifecycle.ts -->
  - Implementation anchors: [`RequestGrant`](../../../packages/agent/src/tools/helpers/lifecycle.ts#L11), [`Held`](../../../packages/agent/src/tools/helpers/lifecycle.ts#L12), [`Scope`](../../../packages/agent/src/tools/helpers/lifecycle.ts#L13), [`Outcome`](../../../packages/agent/src/tools/helpers/lifecycle.ts#L21), [`finish`](../../../packages/agent/src/tools/helpers/lifecycle.ts#L29), [`hold`](../../../packages/agent/src/tools/helpers/lifecycle.ts#L39), [`beforeRequest`](../../../packages/agent/src/tools/helpers/lifecycle.ts#L62), [`afterResponse`](../../../packages/agent/src/tools/helpers/lifecycle.ts#L77), [`afterRun`](../../../packages/agent/src/tools/helpers/lifecycle.ts#L81), [`forRequest`](../../../packages/agent/src/tools/helpers/lifecycle.ts#L89), [`[Symbol.asyncDispose]`](../../../packages/agent/src/tools/helpers/lifecycle.ts#L99).
- [`src/tools/helpers/reporter.ts`](../../../packages/agent/src/tools/helpers/reporter.ts) (313 lines) — [`helperReporter`](../../../packages/agent/src/tools/helpers/reporter.ts#L61) (fn). <!-- file:src/tools/helpers/reporter.ts -->
  - Implementation anchors: [`State`](../../../packages/agent/src/tools/helpers/reporter.ts#L17), [`Input`](../../../packages/agent/src/tools/helpers/reporter.ts#L30), [`completed`](../../../packages/agent/src/tools/helpers/reporter.ts#L37), [`previousWork`](../../../packages/agent/src/tools/helpers/reporter.ts#L39), [`start`](../../../packages/agent/src/tools/helpers/reporter.ts#L69), [`link`](../../../packages/agent/src/tools/helpers/reporter.ts#L97), [`submit`](../../../packages/agent/src/tools/helpers/reporter.ts#L110), [`report`](../../../packages/agent/src/tools/helpers/reporter.ts#L136), [`deliver`](../../../packages/agent/src/tools/helpers/reporter.ts#L252).
- [`src/tools/helpers/review.ts`](../../../packages/agent/src/tools/helpers/review.ts) (102 lines) — [`repositoryReviewer`](../../../packages/agent/src/tools/helpers/review.ts#L11) (fn). <!-- file:src/tools/helpers/review.ts -->
- [`src/tools/helpers/spawn.ts`](../../../packages/agent/src/tools/helpers/spawn.ts) (214 lines) — [`spawnAgent`](../../../packages/agent/src/tools/helpers/spawn.ts#L56) (fn). <!-- file:src/tools/helpers/spawn.ts -->
  - Implementation anchors: [`parameters`](../../../packages/agent/src/tools/helpers/spawn.ts#L17), [`started`](../../../packages/agent/src/tools/helpers/spawn.ts#L50).
- [`src/tools/helpers/state.ts`](../../../packages/agent/src/tools/helpers/state.ts) (244 lines) — [`HelperHost`](../../../packages/agent/src/tools/helpers/state.ts#L17) (interface), [`helperOwner`](../../../packages/agent/src/tools/helpers/state.ts#L42) (fn), [`resolveHelperTarget`](../../../packages/agent/src/tools/helpers/state.ts#L49) (fn), [`containsPath`](../../../packages/agent/src/tools/helpers/state.ts#L75) (fn), [`workerClaims`](../../../packages/agent/src/tools/helpers/state.ts#L80) (fn), [`overlappingWorker`](../../../packages/agent/src/tools/helpers/state.ts#L93) (fn), [`admitInput`](../../../packages/agent/src/tools/helpers/state.ts#L112) (fn), [`helperPatchConflict`](../../../packages/agent/src/tools/helpers/state.ts#L141) (fn), [`projectSeatTools`](../../../packages/agent/src/tools/helpers/state.ts#L177) (value), [`helperSearchNote`](../../../packages/agent/src/tools/helpers/state.ts#L192) (fn), [`projectHelperNotice`](../../../packages/agent/src/tools/helpers/state.ts#L203) (fn), [`linkSpawn`](../../../packages/agent/src/tools/helpers/state.ts#L213) (fn). <!-- file:src/tools/helpers/state.ts -->
  - Implementation anchors: [`WorkerClaim`](../../../packages/agent/src/tools/helpers/state.ts#L79), [`forbidden`](../../../packages/agent/src/tools/helpers/state.ts#L170).
- [`src/tools/patch/diff.ts`](../../../packages/agent/src/tools/patch/diff.ts) (33 lines) — [`UnifiedPatchSummary`](../../../packages/agent/src/tools/patch/diff.ts#L3) (interface), [`formatUnifiedPatch`](../../../packages/agent/src/tools/patch/diff.ts#L14) (fn). <!-- file:src/tools/patch/diff.ts -->
  - Implementation anchors: [`normalizeRelativeHeader`](../../../packages/agent/src/tools/patch/diff.ts#L10).
- [`src/tools/patch/grammar.ts`](../../../packages/agent/src/tools/patch/grammar.ts) (4 lines) — [`patchGrammar`](../../../packages/agent/src/tools/patch/grammar.ts#L4) (value). <!-- file:src/tools/patch/grammar.ts -->
- [`src/tools/patch/guest.ts`](../../../packages/agent/src/tools/patch/guest.ts) (130 lines) — [`guestPatchPaths`](../../../packages/agent/src/tools/patch/guest.ts#L10) (fn), [`guestPatchWorkspace`](../../../packages/agent/src/tools/patch/guest.ts#L30) (fn). <!-- file:src/tools/patch/guest.ts -->
  - Implementation anchors: [`canonical`](../../../packages/agent/src/tools/patch/guest.ts#L11), [`absolute`](../../../packages/agent/src/tools/patch/guest.ts#L19), [`sync`](../../../packages/agent/src/tools/patch/guest.ts#L36), [`image`](../../../packages/agent/src/tools/patch/guest.ts#L44), [`missingDirectories`](../../../packages/agent/src/tools/patch/guest.ts#L63), [`similar`](../../../packages/agent/src/tools/patch/guest.ts#L76), [`write`](../../../packages/agent/src/tools/patch/guest.ts#L88), [`createDirectory`](../../../packages/agent/src/tools/patch/guest.ts#L120), [`removeDirectory`](../../../packages/agent/src/tools/patch/guest.ts#L124).
- [`src/tools/patch/index.ts`](../../../packages/agent/src/tools/patch/index.ts) (480 lines) — [`localPatchWorkspace`](../../../packages/agent/src/tools/patch/index.ts#L19) from `./workspace.ts`, [`PatchWorkspace`](../../../packages/agent/src/tools/patch/index.ts#L19) from `./workspace.ts`, [`WorkspaceWriter`](../../../packages/agent/src/tools/patch/index.ts#L19) from `./workspace.ts`, [`PatchImages`](../../../packages/agent/src/tools/patch/index.ts#L21) (type), [`PatchHost`](../../../packages/agent/src/tools/patch/index.ts#L27) (interface), [`patchJournal`](../../../packages/agent/src/tools/patch/index.ts#L72) (value), [`checkLocalPatchCoordination`](../../../packages/agent/src/tools/patch/index.ts#L145) (fn), [`createPatchTool`](../../../packages/agent/src/tools/patch/index.ts#L222) (fn). <!-- file:src/tools/patch/index.ts -->
  - Implementation anchors: [`Context`](../../../packages/agent/src/tools/patch/index.ts#L26), [`resultOf`](../../../packages/agent/src/tools/patch/index.ts#L85), [`resolvePatchTargets`](../../../packages/agent/src/tools/patch/index.ts#L100), [`resolvePatch`](../../../packages/agent/src/tools/patch/index.ts#L132), [`rollback`](../../../packages/agent/src/tools/patch/index.ts#L165), [`selected`](../../../packages/agent/src/tools/patch/index.ts#L185), [`argumentText`](../../../packages/agent/src/tools/patch/index.ts#L192), [`patchEffect`](../../../packages/agent/src/tools/patch/index.ts#L198), [`patchOutputSchema`](../../../packages/agent/src/tools/patch/index.ts#L210).
- [`src/tools/patch/match.ts`](../../../packages/agent/src/tools/patch/match.ts) (129 lines) — [`splitLines`](../../../packages/agent/src/tools/patch/match.ts#L17) (fn), [`applyHunks`](../../../packages/agent/src/tools/patch/match.ts#L60) (fn). <!-- file:src/tools/patch/match.ts -->
  - Implementation anchors: [`Line`](../../../packages/agent/src/tools/patch/match.ts#L4), [`comparisons`](../../../packages/agent/src/tools/patch/match.ts#L5), [`missing`](../../../packages/agent/src/tools/patch/match.ts#L30).
- [`src/tools/patch/parse.ts`](../../../packages/agent/src/tools/patch/parse.ts) (101 lines) — [`PatchProblem`](../../../packages/agent/src/tools/patch/parse.ts#L3) (class), [`Hunk`](../../../packages/agent/src/tools/patch/parse.ts#L14) (type), [`Operation`](../../../packages/agent/src/tools/patch/parse.ts#L15) (type), [`parsePatch`](../../../packages/agent/src/tools/patch/parse.ts#L34) (fn), [`patchPaths`](../../../packages/agent/src/tools/patch/parse.ts#L93) (fn). <!-- file:src/tools/patch/parse.ts -->
  - Implementation anchors: [`envelope`](../../../packages/agent/src/tools/patch/parse.ts#L19), [`syntax`](../../../packages/agent/src/tools/patch/parse.ts#L20), [`pathOf`](../../../packages/agent/src/tools/patch/parse.ts#L27), [`marker`](../../../packages/agent/src/tools/patch/parse.ts#L31), [`omission`](../../../packages/agent/src/tools/patch/parse.ts#L32).
- [`src/tools/patch/plan.ts`](../../../packages/agent/src/tools/patch/plan.ts) (154 lines) — [`FileChange`](../../../packages/agent/src/tools/patch/plan.ts#L13) (type), [`PatchPlan`](../../../packages/agent/src/tools/patch/plan.ts#L21) (type), [`planPatch`](../../../packages/agent/src/tools/patch/plan.ts#L37) (fn). <!-- file:src/tools/patch/plan.ts -->
  - Implementation anchors: [`textOf`](../../../packages/agent/src/tools/patch/plan.ts#L27), [`diffText`](../../../packages/agent/src/tools/patch/plan.ts#L34).
- [`src/tools/patch/workspace.ts`](../../../packages/agent/src/tools/patch/workspace.ts) (204 lines) — [`ImageRef`](../../../packages/agent/src/tools/patch/workspace.ts#L24) (type), [`FileImage`](../../../packages/agent/src/tools/patch/workspace.ts#L25) (type), [`WorkspaceWriter`](../../../packages/agent/src/tools/patch/workspace.ts#L26) (type), [`patchPath`](../../../packages/agent/src/tools/patch/workspace.ts#L66) (fn), [`imageRef`](../../../packages/agent/src/tools/patch/workspace.ts#L70) (fn), [`localPatchPaths`](../../../packages/agent/src/tools/patch/workspace.ts#L73) (fn), [`PatchWorkspace`](../../../packages/agent/src/tools/patch/workspace.ts#L84) (type), [`localPatchWorkspace`](../../../packages/agent/src/tools/patch/workspace.ts#L85) (fn), [`sameImage`](../../../packages/agent/src/tools/patch/workspace.ts#L202) (fn). <!-- file:src/tools/patch/workspace.ts -->
  - Implementation anchors: [`hasCode`](../../../packages/agent/src/tools/patch/workspace.ts#L31), [`syncDir`](../../../packages/agent/src/tools/patch/workspace.ts#L34), [`siblingTemporary`](../../../packages/agent/src/tools/patch/workspace.ts#L42), [`writeWorkspaceFile`](../../../packages/agent/src/tools/patch/workspace.ts#L45), [`savedBytes`](../../../packages/agent/src/tools/patch/workspace.ts#L93), [`referent`](../../../packages/agent/src/tools/patch/workspace.ts#L79), [`image`](../../../packages/agent/src/tools/patch/workspace.ts#L116), [`missingDirectories`](../../../packages/agent/src/tools/patch/workspace.ts#L132), [`similar`](../../../packages/agent/src/tools/patch/workspace.ts#L147), [`savedText`](../../../packages/agent/src/tools/patch/workspace.ts#L157), [`save`](../../../packages/agent/src/tools/patch/workspace.ts#L160), [`write`](../../../packages/agent/src/tools/patch/workspace.ts#L164), [`createDirectory`](../../../packages/agent/src/tools/patch/workspace.ts#L184), [`removeDirectory`](../../../packages/agent/src/tools/patch/workspace.ts#L192).
- [`src/tools/secrets-request.ts`](../../../packages/agent/src/tools/secrets-request.ts) (142 lines) — [`secretsRequestLayer`](../../../packages/agent/src/tools/secrets-request.ts#L27) (fn). <!-- file:src/tools/secrets-request.ts -->
  - Implementation anchors: [`requestFields`](../../../packages/agent/src/tools/secrets-request.ts#L7), [`effect`](../../../packages/agent/src/tools/secrets-request.ts#L31).
- [`src/tools/secrets.ts`](../../../packages/agent/src/tools/secrets.ts) (120 lines) — [`secretsLayer`](../../../packages/agent/src/tools/secrets.ts#L36) (fn). <!-- file:src/tools/secrets.ts -->
  - Implementation anchors: [`fields`](../../../packages/agent/src/tools/secrets.ts#L8), [`effect`](../../../packages/agent/src/tools/secrets.ts#L40).
- [`src/tools/web-fetch.ts`](../../../packages/agent/src/tools/web-fetch.ts) (119 lines) — [`webFetchLayer`](../../../packages/agent/src/tools/web-fetch.ts#L26) (fn). <!-- file:src/tools/web-fetch.ts -->
  - Implementation anchors: [`pageDetails`](../../../packages/agent/src/tools/web-fetch.ts#L10), [`fields`](../../../packages/agent/src/tools/web-fetch.ts#L12), [`effect`](../../../packages/agent/src/tools/web-fetch.ts#L30).
- [`src/tools/web-search.ts`](../../../packages/agent/src/tools/web-search.ts) (110 lines) — [`webSearchLayer`](../../../packages/agent/src/tools/web-search.ts#L30) (fn). <!-- file:src/tools/web-search.ts -->
  - Implementation anchors: [`input`](../../../packages/agent/src/tools/web-search.ts#L9), [`searchSources`](../../../packages/agent/src/tools/web-search.ts#L18), [`effect`](../../../packages/agent/src/tools/web-search.ts#L34).
- [`src/tools/web.ts`](../../../packages/agent/src/tools/web.ts) (83 lines) — [`structuredWebLayer`](../../../packages/agent/src/tools/web.ts#L18) (fn). <!-- file:src/tools/web.ts -->
  - Implementation anchors: [`input`](../../../packages/agent/src/tools/web.ts#L8), [`ReadPage`](../../../packages/agent/src/tools/web.ts#L13), [`effect`](../../../packages/agent/src/tools/web.ts#L19).
- [`src/tools/website-operations.ts`](../../../packages/agent/src/tools/website-operations.ts) (261 lines) — [`websiteOperationsLayer`](../../../packages/agent/src/tools/website-operations.ts#L170) (fn). <!-- file:src/tools/website-operations.ts -->
  - Implementation anchors: [`Schema`](../../../packages/agent/src/tools/website-operations.ts#L16), [`Effect`](../../../packages/agent/src/tools/website-operations.ts#L17), [`WebsiteToolSpec`](../../../packages/agent/src/tools/website-operations.ts#L28), [`base`](../../../packages/agent/src/tools/website-operations.ts#L43), [`runEffect`](../../../packages/agent/src/tools/website-operations.ts#L45), [`specs`](../../../packages/agent/src/tools/website-operations.ts#L70), [`withSignatureReferences`](../../../packages/agent/src/tools/website-operations.ts#L164), [`effect`](../../../packages/agent/src/tools/website-operations.ts#L226).
- [`src/tools/website-search.ts`](../../../packages/agent/src/tools/website-search.ts) (80 lines) — [`websiteSearchLayer`](../../../packages/agent/src/tools/website-search.ts#L9) (fn). <!-- file:src/tools/website-search.ts -->
  - Implementation anchors: [`effect`](../../../packages/agent/src/tools/website-search.ts#L13).

### src/registry

- [`src/registry/approved-command.ts`](../../../packages/agent/src/registry/approved-command.ts) (119 lines) — [`approvedCommandOperation`](../../../packages/agent/src/registry/approved-command.ts#L14) (fn). <!-- file:src/registry/approved-command.ts -->
  - Implementation anchors: [`execCommandArgsSchema`](../../../packages/agent/src/registry/approved-command.ts#L11), [`stdinArgsSchema`](../../../packages/agent/src/registry/approved-command.ts#L12), [`settleResult`](../../../packages/agent/src/registry/approved-command.ts#L51), [`execute`](../../../packages/agent/src/registry/approved-command.ts#L80).
- [`src/registry/approved-patch.ts`](../../../packages/agent/src/registry/approved-patch.ts) (92 lines) — [`ApprovedPatchApi`](../../../packages/agent/src/registry/approved-patch.ts#L11) (interface), [`approvedPatchOperation`](../../../packages/agent/src/registry/approved-patch.ts#L19) (fn). <!-- file:src/registry/approved-patch.ts -->
  - Implementation anchors: [`patchInput`](../../../packages/agent/src/registry/approved-patch.ts#L17).
- [`src/registry/arguments.ts`](../../../packages/agent/src/registry/arguments.ts) (103 lines) — [`resolveArgumentSchema`](../../../packages/agent/src/registry/arguments.ts#L7) (fn), [`repairArguments`](../../../packages/agent/src/registry/arguments.ts#L34) (fn). <!-- file:src/registry/arguments.ts -->
  - Implementation anchors: [`RecordValue`](../../../packages/agent/src/registry/arguments.ts#L3), [`object`](../../../packages/agent/src/registry/arguments.ts#L4), [`visit`](../../../packages/agent/src/registry/arguments.ts#L39).
- [`src/registry/budgets.ts`](../../../packages/agent/src/registry/budgets.ts) (80 lines) — [`ResidentRoute`](../../../packages/agent/src/registry/budgets.ts#L9) (type), [`residentFunctionLimit`](../../../packages/agent/src/registry/budgets.ts#L11) (fn), [`checkResidentBudget`](../../../packages/agent/src/registry/budgets.ts#L21) (fn), [`checkModelBudget`](../../../packages/agent/src/registry/budgets.ts#L30) (fn). <!-- file:src/registry/budgets.ts -->
- [`src/registry/compile.ts`](../../../packages/agent/src/registry/compile.ts) (231 lines) — [`ToolRuntime`](../../../packages/agent/src/registry/compile.ts#L14) (type), [`withToolOrigins`](../../../packages/agent/src/registry/compile.ts#L31) (fn), [`ModelToolDefinition`](../../../packages/agent/src/registry/compile.ts#L51) (type), [`renderTool`](../../../packages/agent/src/registry/compile.ts#L56) (fn), [`renderModelDefinition`](../../../packages/agent/src/registry/compile.ts#L61) (fn), [`renderResult`](../../../packages/agent/src/registry/compile.ts#L105) (fn), [`runWithApprovalCheck`](../../../packages/agent/src/registry/compile.ts#L127) (fn), [`sourceOfPiTool`](../../../packages/agent/src/registry/compile.ts#L143) (fn), [`toPiTool`](../../../packages/agent/src/registry/compile.ts#L146) (fn). <!-- file:src/registry/compile.ts -->
  - Implementation anchors: [`prepareEffectKey`](../../../packages/agent/src/registry/compile.ts#L39), [`approvedChecks`](../../../packages/agent/src/registry/compile.ts#L125), [`compiledTools`](../../../packages/agent/src/registry/compile.ts#L142), [`run`](../../../packages/agent/src/registry/compile.ts#L201), [`prepareArguments`](../../../packages/agent/src/registry/compile.ts#L176), [`barrier`](../../../packages/agent/src/registry/compile.ts#L186).
- [`src/registry/conversation-settings.ts`](../../../packages/agent/src/registry/conversation-settings.ts) (64 lines) — [`conversationSettings`](../../../packages/agent/src/registry/conversation-settings.ts#L14) (value), [`writeConversationSettings`](../../../packages/agent/src/registry/conversation-settings.ts#L24) (fn). <!-- file:src/registry/conversation-settings.ts -->
  - Implementation anchors: [`ActivePin`](../../../packages/agent/src/registry/conversation-settings.ts#L5), [`OutputBudgets`](../../../packages/agent/src/registry/conversation-settings.ts#L6), [`ConversationSettings`](../../../packages/agent/src/registry/conversation-settings.ts#L7), [`toggle`](../../../packages/agent/src/registry/conversation-settings.ts#L43).
- [`src/registry/cutoff.ts`](../../../packages/agent/src/registry/cutoff.ts) (54 lines) — [`cutoffExtension`](../../../packages/agent/src/registry/cutoff.ts#L21) (value). <!-- file:src/registry/cutoff.ts -->
  - Implementation anchors: [`retry`](../../../packages/agent/src/registry/cutoff.ts#L11), [`stopped`](../../../packages/agent/src/registry/cutoff.ts#L13), [`interruptedCall`](../../../packages/agent/src/registry/cutoff.ts#L15), [`afterResponse`](../../../packages/agent/src/registry/cutoff.ts#L25), [`onYield`](../../../packages/agent/src/registry/cutoff.ts#L49).
- [`src/registry/definition.ts`](../../../packages/agent/src/registry/definition.ts) (93 lines) — [`checkToolDeclaration`](../../../packages/agent/src/registry/definition.ts#L57) (fn), [`defineHudsonTool`](../../../packages/agent/src/registry/definition.ts#L90) (fn). <!-- file:src/registry/definition.ts -->
  - Implementation anchors: [`replayNames`](../../../packages/agent/src/registry/definition.ts#L4), [`serialTools`](../../../packages/agent/src/registry/definition.ts#L5), [`isObject`](../../../packages/agent/src/registry/definition.ts#L7), [`checkObjects`](../../../packages/agent/src/registry/definition.ts#L11).
- [`src/registry/documents.ts`](../../../packages/agent/src/registry/documents.ts) (296 lines) — [`conversationSettings`](../../../packages/agent/src/registry/documents.ts#L2) from `./conversation-settings.ts`, [`writeConversationSettings`](../../../packages/agent/src/registry/documents.ts#L2) from `./conversation-settings.ts`, [`codemodePrivacyDocument`](../../../packages/agent/src/registry/documents.ts#L4) from `../codemode/privacy.ts`, [`PlanStep`](../../../packages/agent/src/registry/documents.ts#L18) (type), [`StoredPlan`](../../../packages/agent/src/registry/documents.ts#L22) (type), [`planDocument`](../../../packages/agent/src/registry/documents.ts#L36) (value), [`todosDocument`](../../../packages/agent/src/registry/documents.ts#L46) (value), [`projectPlanTodos`](../../../packages/agent/src/registry/documents.ts#L61) (fn), [`PromptPin`](../../../packages/agent/src/registry/documents.ts#L87) (type), [`CoordinatorRefresh`](../../../packages/agent/src/registry/documents.ts#L96) (type), [`PromptDocument`](../../../packages/agent/src/registry/documents.ts#L109) (value), [`contextDocument`](../../../packages/agent/src/registry/documents.ts#L118) (value), [`PublisherLoad`](../../../packages/agent/src/registry/documents.ts#L129) (type), [`toolsDocument`](../../../packages/agent/src/registry/documents.ts#L130) (value), [`scriptInMount`](../../../packages/agent/src/registry/documents.ts#L146) (fn), [`applyScriptMount`](../../../packages/agent/src/registry/documents.ts#L152) (fn), [`skillsDocument`](../../../packages/agent/src/registry/documents.ts#L197) (value), [`HelperShape`](../../../packages/agent/src/registry/documents.ts#L207) (type), [`HelperRecord`](../../../packages/agent/src/registry/documents.ts#L220) (type), [`helpersDocument`](../../../packages/agent/src/registry/documents.ts#L225) (value), [`execDocument`](../../../packages/agent/src/registry/documents.ts#L248) (value), [`agentDocuments`](../../../packages/agent/src/registry/documents.ts#L255) (value), [`removeLiveHelpersFromFork`](../../../packages/agent/src/registry/documents.ts#L268) (fn), [`initialiseAgentDocuments`](../../../packages/agent/src/registry/documents.ts#L278) (fn). <!-- file:src/registry/documents.ts -->
  - Implementation anchors: [`latest`](../../../packages/agent/src/registry/documents.ts#L79), [`project`](../../../packages/agent/src/registry/documents.ts#L174), [`HelperIdentity`](../../../packages/agent/src/registry/documents.ts#L208).
- [`src/registry/errand-owner.ts`](../../../packages/agent/src/registry/errand-owner.ts) (50 lines) — [`readErrandOwnerRequest`](../../../packages/agent/src/registry/errand-owner.ts#L15) (fn). <!-- file:src/registry/errand-owner.ts -->
  - Implementation anchors: [`recordInput`](../../../packages/agent/src/registry/errand-owner.ts#L6).
- [`src/registry/extensions.ts`](../../../packages/agent/src/registry/extensions.ts) (53 lines) — [`agentKinds`](../../../packages/agent/src/registry/extensions.ts#L9) (value), [`AgentKind`](../../../packages/agent/src/registry/extensions.ts#L10) (type), [`ToolMount`](../../../packages/agent/src/registry/extensions.ts#L11) (type), [`createAgentExtensions`](../../../packages/agent/src/registry/extensions.ts#L17) (fn), [`installAgentExtensions`](../../../packages/agent/src/registry/extensions.ts#L28) (fn), [`extensionsForKind`](../../../packages/agent/src/registry/extensions.ts#L48) (fn). <!-- file:src/registry/extensions.ts -->
- [`src/registry/fixtures.ts`](../../../packages/agent/src/registry/fixtures.ts) (50 lines) — [`fixtureEcho`](../../../packages/agent/src/registry/fixtures.ts#L13) (value), [`fixtureRevision`](../../../packages/agent/src/registry/fixtures.ts#L30) (value), [`registryFixtures`](../../../packages/agent/src/registry/fixtures.ts#L50) (value). <!-- file:src/registry/fixtures.ts -->
  - Implementation anchors: [`echoParams`](../../../packages/agent/src/registry/fixtures.ts#L7), [`revisionParams`](../../../packages/agent/src/registry/fixtures.ts#L11).
- [`src/registry/grammar.ts`](../../../packages/agent/src/registry/grammar.ts) (8 lines) — [`vendoredGrammar`](../../../packages/agent/src/registry/grammar.ts#L1) (fn). <!-- file:src/registry/grammar.ts -->
- [`src/registry/internal-policy.ts`](../../../packages/agent/src/registry/internal-policy.ts) (8 lines) — [`internalPolicy`](../../../packages/agent/src/registry/internal-policy.ts#L3) (value). <!-- file:src/registry/internal-policy.ts -->
- [`src/registry/inventory.release.json`](../../../packages/agent/src/registry/inventory.release.json) — Versioned stock inventory for common and kind-specific documents, extensions, tasks and tools. The mounted-registry check is inventory.ts. <!-- file:src/registry/inventory.release.json -->
- [`src/registry/inventory.ts`](../../../packages/agent/src/registry/inventory.ts) (60 lines) — [`mountedAgentRegistryInventory`](../../../packages/agent/src/registry/inventory.ts#L14) (fn), [`stockAgentRegistryInventory`](../../../packages/agent/src/registry/inventory.ts#L39) (fn). <!-- file:src/registry/inventory.ts -->
  - Implementation anchors: [`StockKind`](../../../packages/agent/src/registry/inventory.ts#L5), [`Registrations`](../../../packages/agent/src/registry/inventory.ts#L6), [`Provides`](../../../packages/agent/src/registry/inventory.ts#L12), [`add`](../../../packages/agent/src/registry/inventory.ts#L16), [`withMount`](../../../packages/agent/src/registry/inventory.ts#L48).
- [`src/registry/names.ts`](../../../packages/agent/src/registry/names.ts) (15 lines) — [`coreNames`](../../../packages/agent/src/registry/names.ts#L1) (value). <!-- file:src/registry/names.ts -->
- [`src/registry/native.ts`](../../../packages/agent/src/registry/native.ts) (137 lines) — [`pinnedToolParameters`](../../../packages/agent/src/registry/native.ts#L9) (fn), [`withSignatureReferences`](../../../packages/agent/src/registry/native.ts#L23) (fn), [`nativeModelDefinition`](../../../packages/agent/src/registry/native.ts#L40) (fn), [`NativeKindExtension`](../../../packages/agent/src/registry/native.ts#L52) (interface), [`nativeKindTools`](../../../packages/agent/src/registry/native.ts#L65) (fn), [`nativeDiscoveryNamespaces`](../../../packages/agent/src/registry/native.ts#L131) (fn). <!-- file:src/registry/native.ts -->
  - Implementation anchors: [`NativeDeclaration`](../../../packages/agent/src/registry/native.ts#L15), [`ParameterName`](../../../packages/agent/src/registry/native.ts#L17), [`NativePolicy`](../../../packages/agent/src/registry/native.ts#L50), [`namespaceDescriptions`](../../../packages/agent/src/registry/native.ts#L60), [`movedNamespace`](../../../packages/agent/src/registry/native.ts#L70).
- [`src/registry/nested-result.ts`](../../../packages/agent/src/registry/nested-result.ts) (100 lines) — [`toolIntentRequest`](../../../packages/agent/src/registry/nested-result.ts#L13) (fn), [`settledScriptCalls`](../../../packages/agent/src/registry/nested-result.ts#L24) (fn). <!-- file:src/registry/nested-result.ts -->
  - Implementation anchors: [`record`](../../../packages/agent/src/registry/nested-result.ts#L21).
- [`src/registry/paths.ts`](../../../packages/agent/src/registry/paths.ts) (33 lines) — [`ToolPath`](../../../packages/agent/src/registry/paths.ts#L4) (type), [`readDisplayPathMemo`](../../../packages/agent/src/registry/paths.ts#L8) (value), [`resolveToolPath`](../../../packages/agent/src/registry/paths.ts#L9) (fn). <!-- file:src/registry/paths.ts -->
- [`src/registry/prepared-effect.ts`](../../../packages/agent/src/registry/prepared-effect.ts) (344 lines) — [`PreparedEffectPorts`](../../../packages/agent/src/registry/prepared-effect.ts#L27) (interface), [`readPreparedEffect`](../../../packages/agent/src/registry/prepared-effect.ts#L42) (fn), [`preparedCaller`](../../../packages/agent/src/registry/prepared-effect.ts#L50) (fn), [`rememberPreparedCaller`](../../../packages/agent/src/registry/prepared-effect.ts#L58) (fn), [`isPreparedExecutor`](../../../packages/agent/src/registry/prepared-effect.ts#L68) (fn), [`discoveredExecutor`](../../../packages/agent/src/registry/prepared-effect.ts#L76) (fn), [`readCommittedPreparedEffect`](../../../packages/agent/src/registry/prepared-effect.ts#L121) (fn), [`approvedPreparedOperation`](../../../packages/agent/src/registry/prepared-effect.ts#L134) (fn), [`preparedExecutor`](../../../packages/agent/src/registry/prepared-effect.ts#L206) (fn). <!-- file:src/registry/prepared-effect.ts -->
  - Implementation anchors: [`Identity`](../../../packages/agent/src/registry/prepared-effect.ts#L35), [`Operation`](../../../packages/agent/src/registry/prepared-effect.ts#L36), [`registered`](../../../packages/agent/src/registry/prepared-effect.ts#L37), [`originalMemo`](../../../packages/agent/src/registry/prepared-effect.ts#L38), [`argumentMemo`](../../../packages/agent/src/registry/prepared-effect.ts#L39), [`decisionMemo`](../../../packages/agent/src/registry/prepared-effect.ts#L40), [`execute`](../../../packages/agent/src/registry/prepared-effect.ts#L84), [`freeze`](../../../packages/agent/src/registry/prepared-effect.ts#L100), [`PreparedAudit`](../../../packages/agent/src/registry/prepared-effect.ts#L108), [`preparedProof`](../../../packages/agent/src/registry/prepared-effect.ts#L109), [`proofId`](../../../packages/agent/src/registry/prepared-effect.ts#L110), [`proof`](../../../packages/agent/src/registry/prepared-effect.ts#L113), [`withApproval`](../../../packages/agent/src/registry/prepared-effect.ts#L165), [`checkKey`](../../../packages/agent/src/registry/prepared-effect.ts#L188), [`replay`](../../../packages/agent/src/registry/prepared-effect.ts#L192).
- [`src/registry/resident.ts`](../../../packages/agent/src/registry/resident.ts) (70 lines) — [`workspaceResidentTools`](../../../packages/agent/src/registry/resident.ts#L6) (value), [`deferredAddition`](../../../packages/agent/src/registry/resident.ts#L20) (fn), [`residentNames`](../../../packages/agent/src/registry/resident.ts#L60) (fn). <!-- file:src/registry/resident.ts -->
  - Implementation anchors: [`workspace`](../../../packages/agent/src/registry/resident.ts#L5), [`deferredAdditions`](../../../packages/agent/src/registry/resident.ts#L10), [`additions`](../../../packages/agent/src/registry/resident.ts#L23), [`exploring`](../../../packages/agent/src/registry/resident.ts#L45), [`helperMount`](../../../packages/agent/src/registry/resident.ts#L54).
- [`src/registry/resources.ts`](../../../packages/agent/src/registry/resources.ts) (49 lines) — [`ResourceLocks`](../../../packages/agent/src/registry/resources.ts#L1) (class). <!-- file:src/registry/resources.ts -->
  - Implementation anchors: [`abort`](../../../packages/agent/src/registry/resources.ts#L35), [`#runLocked`](../../../packages/agent/src/registry/resources.ts#L22).
- [`src/registry/result-observer.ts`](../../../packages/agent/src/registry/result-observer.ts) (17 lines) — [`observeToolResult`](../../../packages/agent/src/registry/result-observer.ts#L5) (fn), [`isToolResultObserver`](../../../packages/agent/src/registry/result-observer.ts#L15) (fn). <!-- file:src/registry/result-observer.ts -->
  - Implementation anchors: [`observers`](../../../packages/agent/src/registry/result-observer.ts#L3), [`handler`](../../../packages/agent/src/registry/result-observer.ts#L8).
- [`src/registry/settings/index.ts`](../../../packages/agent/src/registry/settings/index.ts) (272 lines) — [`AccessProposal`](../../../packages/agent/src/registry/settings/index.ts#L28) from `./parameters.ts`, [`PreauthProposal`](../../../packages/agent/src/registry/settings/index.ts#L28) from `./parameters.ts`, [`SettingsInvocation`](../../../packages/agent/src/registry/settings/index.ts#L30) (type), [`AgentSettingsPorts`](../../../packages/agent/src/registry/settings/index.ts#L35) (interface), [`AgentSettingsMount`](../../../packages/agent/src/registry/settings/index.ts#L46) (type), [`createAgentSettingsTools`](../../../packages/agent/src/registry/settings/index.ts#L145) (fn). <!-- file:src/registry/settings/index.ts -->
  - Implementation anchors: [`Context`](../../../packages/agent/src/registry/settings/index.ts#L29), [`invocation`](../../../packages/agent/src/registry/settings/index.ts#L54), [`refusal`](../../../packages/agent/src/registry/settings/index.ts#L71), [`accessEffect`](../../../packages/agent/src/registry/settings/index.ts#L82), [`accessPolicy`](../../../packages/agent/src/registry/settings/index.ts#L92), [`ruleEffect`](../../../packages/agent/src/registry/settings/index.ts#L107), [`rulePolicy`](../../../packages/agent/src/registry/settings/index.ts#L116), [`common`](../../../packages/agent/src/registry/settings/index.ts#L135), [`exposure`](../../../packages/agent/src/registry/settings/index.ts#L147).
- [`src/registry/settings/parameters.ts`](../../../packages/agent/src/registry/settings/parameters.ts) (221 lines) — [`accessParameters`](../../../packages/agent/src/registry/settings/parameters.ts#L46) (value), [`preauthParameters`](../../../packages/agent/src/registry/settings/parameters.ts#L87) (value), [`AccessProposal`](../../../packages/agent/src/registry/settings/parameters.ts#L130) (type), [`PreauthProposal`](../../../packages/agent/src/registry/settings/parameters.ts#L136) (type), [`matchesPreauthKind`](../../../packages/agent/src/registry/settings/parameters.ts#L141) (fn), [`RuleEdit`](../../../packages/agent/src/registry/settings/parameters.ts#L156) (type), [`ruleParameters`](../../../packages/agent/src/registry/settings/parameters.ts#L169) (value). <!-- file:src/registry/settings/parameters.ts -->
  - Implementation anchors: [`closed`](../../../packages/agent/src/registry/settings/parameters.ts#L5), [`text`](../../../packages/agent/src/registry/settings/parameters.ts#L6), [`amount`](../../../packages/agent/src/registry/settings/parameters.ts#L8), [`scope`](../../../packages/agent/src/registry/settings/parameters.ts#L12), [`ParsedPreauth`](../../../packages/agent/src/registry/settings/parameters.ts#L131), [`ProposalFields`](../../../packages/agent/src/registry/settings/parameters.ts#L132), [`RuleDraft`](../../../packages/agent/src/registry/settings/parameters.ts#L155), [`ruleMatchPatterns`](../../../packages/agent/src/registry/settings/parameters.ts#L158), [`patterns`](../../../packages/agent/src/registry/settings/parameters.ts#L162), [`rulePattern`](../../../packages/agent/src/registry/settings/parameters.ts#L166), [`ruleId`](../../../packages/agent/src/registry/settings/parameters.ts#L168).
- [`src/registry/shipped.ts`](../../../packages/agent/src/registry/shipped.ts) (213 lines) — [`declarationHost`](../../../packages/agent/src/registry/shipped.ts#L35) (fn), [`shippedTools`](../../../packages/agent/src/registry/shipped.ts#L47) (fn), [`addKindResident`](../../../packages/agent/src/registry/shipped.ts#L66) (fn), [`residentBudgetCases`](../../../packages/agent/src/registry/shipped.ts#L85) (fn), [`checkRegisteredFactories`](../../../packages/agent/src/registry/shipped.ts#L137) (fn). <!-- file:src/registry/shipped.ts -->
  - Implementation anchors: [`visit`](../../../packages/agent/src/registry/shipped.ts#L172), [`get`](../../../packages/agent/src/registry/shipped.ts#L37).
- [`src/registry/signature.ts`](../../../packages/agent/src/registry/signature.ts) (102 lines) — [`signatureSchema`](../../../packages/agent/src/registry/signature.ts#L14) (fn), [`searchToolSignature`](../../../packages/agent/src/registry/signature.ts#L52) (fn). <!-- file:src/registry/signature.ts -->
  - Implementation anchors: [`record`](../../../packages/agent/src/registry/signature.ts#L11), [`child`](../../../packages/agent/src/registry/signature.ts#L19), [`inlineType`](../../../packages/agent/src/registry/signature.ts#L44).
- [`src/registry/tool-hooks.ts`](../../../packages/agent/src/registry/tool-hooks.ts) (505 lines) — [`isGuardedBrowserTool`](../../../packages/agent/src/registry/tool-hooks.ts#L50) (fn), [`CallBoundary`](../../../packages/agent/src/registry/tool-hooks.ts#L63) (type), [`AgentPolicyCall`](../../../packages/agent/src/registry/tool-hooks.ts#L78) (type), [`verifiedOwnerEntry`](../../../packages/agent/src/registry/tool-hooks.ts#L82) (fn), [`AgentPolicyHost`](../../../packages/agent/src/registry/tool-hooks.ts#L102) (interface), [`stockToolIntent`](../../../packages/agent/src/registry/tool-hooks.ts#L113) (fn), [`registryPolicyHook`](../../../packages/agent/src/registry/tool-hooks.ts#L155) (fn), [`registryCallBoundary`](../../../packages/agent/src/registry/tool-hooks.ts#L158) (fn), [`beforeToolChain`](../../../packages/agent/src/registry/tool-hooks.ts#L263) (fn), [`ResultBoundary`](../../../packages/agent/src/registry/tool-hooks.ts#L321) (type), [`afterToolChain`](../../../packages/agent/src/registry/tool-hooks.ts#L345) (fn), [`withRepairNotice`](../../../packages/agent/src/registry/tool-hooks.ts#L490) (fn). <!-- file:src/registry/tool-hooks.ts -->
  - Implementation anchors: [`HookArguments`](../../../packages/agent/src/registry/tool-hooks.ts#L25), [`GUARDED_BROWSER_TOOLS`](../../../packages/agent/src/registry/tool-hooks.ts#L27), [`HookScope`](../../../packages/agent/src/registry/tool-hooks.ts#L53), [`Awaitable`](../../../packages/agent/src/registry/tool-hooks.ts#L54), [`CoordinationRefusal`](../../../packages/agent/src/registry/tool-hooks.ts#L55), [`CheckAnswer`](../../../packages/agent/src/registry/tool-hooks.ts#L56), [`Origin`](../../../packages/agent/src/registry/tool-hooks.ts#L71), [`OwnerRequest`](../../../packages/agent/src/registry/tool-hooks.ts#L72), [`Evidence`](../../../packages/agent/src/registry/tool-hooks.ts#L73), [`object`](../../../packages/agent/src/registry/tool-hooks.ts#L79), [`runOwnerInput`](../../../packages/agent/src/registry/tool-hooks.ts#L164), [`startMemo`](../../../packages/agent/src/registry/tool-hooks.ts#L221), [`verdictMemo`](../../../packages/agent/src/registry/tool-hooks.ts#L222), [`policyMemo`](../../../packages/agent/src/registry/tool-hooks.ts#L223), [`heldMemo`](../../../packages/agent/src/registry/tool-hooks.ts#L224), [`Held`](../../../packages/agent/src/registry/tool-hooks.ts#L225), [`BlockedResult`](../../../packages/agent/src/registry/tool-hooks.ts#L226), [`RecordedVerdict`](../../../packages/agent/src/registry/tool-hooks.ts#L232), [`policyBlock`](../../../packages/agent/src/registry/tool-hooks.ts#L235), [`readBlock`](../../../packages/agent/src/registry/tool-hooks.ts#L256), [`ResultStep`](../../../packages/agent/src/registry/tool-hooks.ts#L313), [`recordFailure`](../../../packages/agent/src/registry/tool-hooks.ts#L348), [`observe`](../../../packages/agent/src/registry/tool-hooks.ts#L356), [`describe`](../../../packages/agent/src/registry/tool-hooks.ts#L193).
- [`src/registry/types.ts`](../../../packages/agent/src/registry/types.ts) (95 lines) — [`replayClasses`](../../../packages/agent/src/registry/types.ts#L14) (value), [`ReplayClass`](../../../packages/agent/src/registry/types.ts#L21) (type), [`Exposure`](../../../packages/agent/src/registry/types.ts#L22) (type), [`EffectDescriptor`](../../../packages/agent/src/registry/types.ts#L23) (type), [`ToolCtx`](../../../packages/agent/src/registry/types.ts#L24) (type), [`ToolApi`](../../../packages/agent/src/registry/types.ts#L25) (type), [`ErrorClass`](../../../packages/agent/src/registry/types.ts#L49) (type), [`toolErrorCodes`](../../../packages/agent/src/registry/types.ts#L50) (value), [`ToolResult`](../../../packages/agent/src/registry/types.ts#L58) (interface), [`HudsonTool`](../../../packages/agent/src/registry/types.ts#L70) (interface). <!-- file:src/registry/types.ts -->
  - Implementation anchors: [`Context`](../../../packages/agent/src/registry/types.ts#L34), [`ContentPart`](../../../packages/agent/src/registry/types.ts#L35), [`behaviours`](../../../packages/agent/src/registry/types.ts#L37).

### src/scm

- [`src/scm/.gitkeep`](../../../packages/agent/src/scm/.gitkeep) — Empty directory marker. <!-- file:src/scm/.gitkeep -->
- [`src/scm/actions.ts`](../../../packages/agent/src/scm/actions.ts) (120 lines) — [`workspaceActionTools`](../../../packages/agent/src/scm/actions.ts#L37) (fn). <!-- file:src/scm/actions.ts -->
  - Implementation anchors: [`ActionResult`](../../../packages/agent/src/scm/actions.ts#L10), [`Host`](../../../packages/agent/src/scm/actions.ts#L17), [`name`](../../../packages/agent/src/scm/actions.ts#L27), [`handle`](../../../packages/agent/src/scm/actions.ts#L31), [`actionNames`](../../../packages/agent/src/scm/actions.ts#L35), [`actionHandle`](../../../packages/agent/src/scm/actions.ts#L36), [`describe`](../../../packages/agent/src/scm/actions.ts#L38), [`apply`](../../../packages/agent/src/scm/actions.ts#L58).
- [`src/scm/code-intel.ts`](../../../packages/agent/src/scm/code-intel.ts) (41 lines) — [`CodeQuery`](../../../packages/agent/src/scm/code-intel.ts#L25) (type), [`codeIntelTool`](../../../packages/agent/src/scm/code-intel.ts#L26) (fn). <!-- file:src/scm/code-intel.ts -->
  - Implementation anchors: [`parameters`](../../../packages/agent/src/scm/code-intel.ts#L5).
- [`src/scm/config/index.ts`](../../../packages/agent/src/scm/config/index.ts) (264 lines) — [`workspaceConfigSchema`](../../../packages/agent/src/scm/config/index.ts#L14) from `./schema.ts`, [`WorkspaceConfig`](../../../packages/agent/src/scm/config/index.ts#L15) from `./schema.ts`, [`WorkspaceCommand`](../../../packages/agent/src/scm/config/index.ts#L26) (type), [`WorkspaceSetup`](../../../packages/agent/src/scm/config/index.ts#L29) (interface), [`WorkspaceAction`](../../../packages/agent/src/scm/config/index.ts#L35) (type), [`WorkspacePreparation`](../../../packages/agent/src/scm/config/index.ts#L44) (interface), [`readWorkspaceConfigSource`](../../../packages/agent/src/scm/config/index.ts#L215) (fn), [`readWorkspacePreparation`](../../../packages/agent/src/scm/config/index.ts#L252) (fn). <!-- file:src/scm/config/index.ts -->
  - Implementation anchors: [`sources`](../../../packages/agent/src/scm/config/index.ts#L17), [`Source`](../../../packages/agent/src/scm/config/index.ts#L24), [`Platform`](../../../packages/agent/src/scm/config/index.ts#L25), [`NativeAction`](../../../packages/agent/src/scm/config/index.ts#L34), [`empty`](../../../packages/agent/src/scm/config/index.ts#L57), [`list`](../../../packages/agent/src/scm/config/index.ts#L70), [`steps`](../../../packages/agent/src/scm/config/index.ts#L73), [`unsupported`](../../../packages/agent/src/scm/config/index.ts#L81), [`decode`](../../../packages/agent/src/scm/config/index.ts#L101), [`convert`](../../../packages/agent/src/scm/config/index.ts#L116).
- [`src/scm/config/schema.ts`](../../../packages/agent/src/scm/config/schema.ts) (134 lines) — [`workspaceConfigSchema`](../../../packages/agent/src/scm/config/schema.ts#L41) (value), [`codexConfig`](../../../packages/agent/src/scm/config/schema.ts#L72) (value), [`cursorConfig`](../../../packages/agent/src/scm/config/schema.ts#L88) (value), [`launchConfig`](../../../packages/agent/src/scm/config/schema.ts#L93) (value), [`t3Config`](../../../packages/agent/src/scm/config/schema.ts#L111) (value), [`WorkspaceConfig`](../../../packages/agent/src/scm/config/schema.ts#L134) (type). <!-- file:src/scm/config/schema.ts -->
  - Implementation anchors: [`text`](../../../packages/agent/src/scm/config/schema.ts#L2), [`strings`](../../../packages/agent/src/scm/config/schema.ts#L3), [`commands`](../../../packages/agent/src/scm/config/schema.ts#L4), [`opt`](../../../packages/agent/src/scm/config/schema.ts#L5), [`platform`](../../../packages/agent/src/scm/config/schema.ts#L6), [`script`](../../../packages/agent/src/scm/config/schema.ts#L7), [`defaults`](../../../packages/agent/src/scm/config/schema.ts#L15), [`action`](../../../packages/agent/src/scm/config/schema.ts#L32), [`osScript`](../../../packages/agent/src/scm/config/schema.ts#L65), [`codexScript`](../../../packages/agent/src/scm/config/schema.ts#L66).
- [`src/scm/config/setup.ts`](../../../packages/agent/src/scm/config/setup.ts) (63 lines) — [`WorkspaceSetupJournal`](../../../packages/agent/src/scm/config/setup.ts#L4) (interface), [`prepareBoundWorkspace`](../../../packages/agent/src/scm/config/setup.ts#L16) (fn). <!-- file:src/scm/config/setup.ts -->
  - Implementation anchors: [`source`](../../../packages/agent/src/scm/config/setup.ts#L24).
- [`src/scm/git-output.ts`](../../../packages/agent/src/scm/git-output.ts) (68 lines) — [`captureGit`](../../../packages/agent/src/scm/git-output.ts#L10) (fn). <!-- file:src/scm/git-output.ts -->
  - Implementation anchors: [`GitCapture`](../../../packages/agent/src/scm/git-output.ts#L4), [`maxCaptureBytes`](../../../packages/agent/src/scm/git-output.ts#L8), [`onOutput`](../../../packages/agent/src/scm/git-output.ts#L28).
- [`src/scm/git-publish.ts`](../../../packages/agent/src/scm/git-publish.ts) (1076 lines) — [`publishLockWaitSchedule`](../../../packages/agent/src/scm/git-publish.ts#L21) (value), [`GitPublishBinding`](../../../packages/agent/src/scm/git-publish.ts#L31) (interface), [`GitPublishOptions`](../../../packages/agent/src/scm/git-publish.ts#L58) (interface), [`repositoryGitRead`](../../../packages/agent/src/scm/git-publish.ts#L138) (fn), [`manualReviewTree`](../../../packages/agent/src/scm/git-publish.ts#L272) (fn), [`syncRepository`](../../../packages/agent/src/scm/git-publish.ts#L845) (fn), [`createGitPublishHost`](../../../packages/agent/src/scm/git-publish.ts#L895) (fn). <!-- file:src/scm/git-publish.ts -->
  - Implementation anchors: [`BindingTarget`](../../../packages/agent/src/scm/git-publish.ts#L30), [`StagePort`](../../../packages/agent/src/scm/git-publish.ts#L47), [`Pinned`](../../../packages/agent/src/scm/git-publish.ts#L87), [`Invocation`](../../../packages/agent/src/scm/git-publish.ts#L88), [`GitResult`](../../../packages/agent/src/scm/git-publish.ts#L89), [`oid`](../../../packages/agent/src/scm/git-publish.ts#L90), [`objectId`](../../../packages/agent/src/scm/git-publish.ts#L91), [`hash`](../../../packages/agent/src/scm/git-publish.ts#L95), [`GitProcess`](../../../packages/agent/src/scm/git-publish.ts#L98), [`cmd`](../../../packages/agent/src/scm/git-publish.ts#L99), [`bytes`](../../../packages/agent/src/scm/git-publish.ts#L148), [`git`](../../../packages/agent/src/scm/git-publish.ts#L158), [`directory`](../../../packages/agent/src/scm/git-publish.ts#L166), [`ref`](../../../packages/agent/src/scm/git-publish.ts#L175), [`current`](../../../packages/agent/src/scm/git-publish.ts#L181), [`endpoint`](../../../packages/agent/src/scm/git-publish.ts#L187), [`remoteTip`](../../../packages/agent/src/scm/git-publish.ts#L197), [`splitNul`](../../../packages/agent/src/scm/git-publish.ts#L214), [`changeRequestTemplate`](../../../packages/agent/src/scm/git-publish.ts#L224), [`workspaceTree`](../../../packages/agent/src/scm/git-publish.ts#L257), [`prepare`](../../../packages/agent/src/scm/git-publish.ts#L287), [`fact`](../../../packages/agent/src/scm/git-publish.ts#L390), [`commitTree`](../../../packages/agent/src/scm/git-publish.ts#L398), [`ancestor`](../../../packages/agent/src/scm/git-publish.ts#L432), [`synchronizeIndex`](../../../packages/agent/src/scm/git-publish.ts#L442), [`gitAtLeast`](../../../packages/agent/src/scm/git-publish.ts#L485), [`rebaseCommits`](../../../packages/agent/src/scm/git-publish.ts#L491), [`moveLocal`](../../../packages/agent/src/scm/git-publish.ts#L562), [`expectReply`](../../../packages/agent/src/scm/git-publish.ts#L594), [`picked`](../../../packages/agent/src/scm/git-publish.ts#L612), [`runStep`](../../../packages/agent/src/scm/git-publish.ts#L615), [`treeOf`](../../../packages/agent/src/scm/git-publish.ts#L638), [`inspect`](../../../packages/agent/src/scm/git-publish.ts#L773), [`failed`](../../../packages/agent/src/scm/git-publish.ts#L850), [`conflicts`](../../../packages/agent/src/scm/git-publish.ts#L855), [`decodeReceipt`](../../../packages/agent/src/scm/git-publish.ts#L944), [`write`](../../../packages/agent/src/scm/git-publish.ts#L964), [`receipt`](../../../packages/agent/src/scm/git-publish.ts#L978), [`repositoryBound`](../../../packages/agent/src/scm/git-publish.ts#L899), [`repositoryView`](../../../packages/agent/src/scm/git-publish.ts#L902), [`cleanup`](../../../packages/agent/src/scm/git-publish.ts#L1033).
- [`src/scm/github-watch-pages.ts`](../../../packages/agent/src/scm/github-watch-pages.ts) (140 lines) — [`githubActorId`](../../../packages/agent/src/scm/github-watch-pages.ts#L6) (value), [`githubLogin`](../../../packages/agent/src/scm/github-watch-pages.ts#L10) (value), [`githubRemark`](../../../packages/agent/src/scm/github-watch-pages.ts#L15) (value), [`remarkPage`](../../../packages/agent/src/scm/github-watch-pages.ts#L26) (value), [`threadPage`](../../../packages/agent/src/scm/github-watch-pages.ts#L33) (value), [`firstGithubWatchPages`](../../../packages/agent/src/scm/github-watch-pages.ts#L36) (value), [`githubWatchHistory`](../../../packages/agent/src/scm/github-watch-pages.ts#L63) (fn). <!-- file:src/scm/github-watch-pages.ts -->
  - Implementation anchors: [`Binding`](../../../packages/agent/src/scm/github-watch-pages.ts#L5), [`pageInfo`](../../../packages/agent/src/scm/github-watch-pages.ts#L23), [`page`](../../../packages/agent/src/scm/github-watch-pages.ts#L24), [`actor`](../../../packages/agent/src/scm/github-watch-pages.ts#L27), [`remarkFields`](../../../packages/agent/src/scm/github-watch-pages.ts#L29), [`paging`](../../../packages/agent/src/scm/github-watch-pages.ts#L30), [`remarks`](../../../packages/agent/src/scm/github-watch-pages.ts#L31), [`threadFields`](../../../packages/agent/src/scm/github-watch-pages.ts#L32), [`Page`](../../../packages/agent/src/scm/github-watch-pages.ts#L38), [`remaining`](../../../packages/agent/src/scm/github-watch-pages.ts#L39), [`Start`](../../../packages/agent/src/scm/github-watch-pages.ts#L57), [`follow`](../../../packages/agent/src/scm/github-watch-pages.ts#L69), [`loadRemarks`](../../../packages/agent/src/scm/github-watch-pages.ts#L97).
- [`src/scm/handoff.ts`](../../../packages/agent/src/scm/handoff.ts) (116 lines) — [`workspaceHandoffTool`](../../../packages/agent/src/scm/handoff.ts#L25) (fn). <!-- file:src/scm/handoff.ts -->
  - Implementation anchors: [`prepared`](../../../packages/agent/src/scm/handoff.ts#L10), [`messages`](../../../packages/agent/src/scm/handoff.ts#L15), [`Target`](../../../packages/agent/src/scm/handoff.ts#L24), [`operation`](../../../packages/agent/src/scm/handoff.ts#L70).
- [`src/scm/index.ts`](../../../packages/agent/src/scm/index.ts) (64 lines) — [`createWorkspaceInspectionTools`](../../../packages/agent/src/scm/index.ts#L1) from `./inspection.ts`, [`workspaceHandoffTool`](../../../packages/agent/src/scm/index.ts#L2) from `./handoff.ts`, [`workspaceActionTools`](../../../packages/agent/src/scm/index.ts#L3) from `./actions.ts`, [`readRequestTool`](../../../packages/agent/src/scm/index.ts#L4) from `./request-read.ts`, [`scrubRepositoryText`](../../../packages/agent/src/scm/index.ts#L4) from `./request-read.ts`, [`workspaceSyncTool`](../../../packages/agent/src/scm/index.ts#L5) from `./sync.ts`, [`changeRequestWriters`](../../../packages/agent/src/scm/index.ts#L6) from `./request-writers.ts`, [`codeIntelTool`](../../../packages/agent/src/scm/index.ts#L7) from `./code-intel.ts`, [`CodeQuery`](../../../packages/agent/src/scm/index.ts#L7) from `./code-intel.ts`, [`createWatchTool`](../../../packages/agent/src/scm/index.ts#L8) from `./watch-tool.ts`, [`WatchToolHost`](../../../packages/agent/src/scm/index.ts#L8) from `./watch-tool.ts`, [`changeRequestPublisher`](../../../packages/agent/src/scm/index.ts#L9) from `./provider.ts`, [`ForgeRepository`](../../../packages/agent/src/scm/index.ts#L9) from `./provider.ts`, [`ChangeRequest`](../../../packages/agent/src/scm/index.ts#L9) from `./provider.ts`, [`changeWatchDocument`](../../../packages/agent/src/scm/index.ts#L11) from `./watch-delivery.ts`, [`setChangeWatch`](../../../packages/agent/src/scm/index.ts#L12) from `./watch-delivery.ts`, [`sweepChangeWatch`](../../../packages/agent/src/scm/index.ts#L13) from `./watch-delivery.ts`, [`ChangeBinding`](../../../packages/agent/src/scm/index.ts#L14) from `./watch-delivery.ts`, [`WatchHost`](../../../packages/agent/src/scm/index.ts#L15) from `./watch-delivery.ts`, [`ChangeSnapshot`](../../../packages/agent/src/scm/index.ts#L17) from `./watch.ts`, [`CheckRun`](../../../packages/agent/src/scm/index.ts#L17) from `./watch.ts`, [`Remark`](../../../packages/agent/src/scm/index.ts#L17) from `./watch.ts`, [`createPublishTool`](../../../packages/agent/src/scm/index.ts#L19) from `./publish.ts`, [`runPublish`](../../../packages/agent/src/scm/index.ts#L20) from `./publish.ts`, [`PublishHost`](../../../packages/agent/src/scm/index.ts#L21) from `./publish.ts`, [`PublishTarget`](../../../packages/agent/src/scm/index.ts#L22) from `./publish.ts`, [`PublishPlan`](../../../packages/agent/src/scm/index.ts#L23) from `./publish.ts`, [`PublishStage`](../../../packages/agent/src/scm/index.ts#L24) from `./publish.ts`, [`PublishFact`](../../../packages/agent/src/scm/index.ts#L25) from `./publish.ts`, [`PublishInput`](../../../packages/agent/src/scm/index.ts#L26) from `./publish.ts`, [`repositoryGitRead`](../../../packages/agent/src/scm/index.ts#L29) from `./git-publish.ts`, [`manualReviewTree`](../../../packages/agent/src/scm/index.ts#L30) from `./git-publish.ts`, [`createGitPublishHost`](../../../packages/agent/src/scm/index.ts#L31) from `./git-publish.ts`, [`GitPublishOptions`](../../../packages/agent/src/scm/index.ts#L32) from `./git-publish.ts`, [`GitPublishBinding`](../../../packages/agent/src/scm/index.ts#L33) from `./git-publish.ts`, [`createPublishReviews`](../../../packages/agent/src/scm/index.ts#L36) from `./review.ts`, [`readReviewFindings`](../../../packages/agent/src/scm/index.ts#L37) from `./review.ts`, [`requestTreeReview`](../../../packages/agent/src/scm/index.ts#L38) from `./review.ts`, [`ReviewThreads`](../../../packages/agent/src/scm/index.ts#L39) from `./review.ts`, [`PublishReviews`](../../../packages/agent/src/scm/index.ts#L40) from `./review.ts`, [`RepositoryReview`](../../../packages/agent/src/scm/index.ts#L41) from `./review.ts`, [`readWorkspacePreparation`](../../../packages/agent/src/scm/index.ts#L45) from `./config/index.ts`, [`readWorkspaceConfigSource`](../../../packages/agent/src/scm/index.ts#L46) from `./config/index.ts`, [`workspaceConfigSchema`](../../../packages/agent/src/scm/index.ts#L47) from `./config/index.ts`, [`WorkspacePreparation`](../../../packages/agent/src/scm/index.ts#L48) from `./config/index.ts`, [`WorkspaceSetup`](../../../packages/agent/src/scm/index.ts#L49) from `./config/index.ts`, [`WorkspaceAction`](../../../packages/agent/src/scm/index.ts#L50) from `./config/index.ts`, [`WorkspaceCommand`](../../../packages/agent/src/scm/index.ts#L51) from `./config/index.ts`, [`prepareBoundWorkspace`](../../../packages/agent/src/scm/index.ts#L53) from `./config/setup.ts`, [`WorkspaceSetupJournal`](../../../packages/agent/src/scm/index.ts#L53) from `./config/setup.ts`, [`readRepositoryBinding`](../../../packages/agent/src/scm/index.ts#L56) from `./repository.ts`, [`resolveRepositoryRef`](../../../packages/agent/src/scm/index.ts#L57) from `./repository.ts`, [`resolveRepositoryPolicy`](../../../packages/agent/src/scm/index.ts#L58) from `./repository.ts`, [`RepositoryRef`](../../../packages/agent/src/scm/index.ts#L59) from `./repository.ts`, [`RepositoryPolicy`](../../../packages/agent/src/scm/index.ts#L60) from `./repository.ts`, [`RepositoryLocation`](../../../packages/agent/src/scm/index.ts#L61) from `./repository.ts`, [`readChangeWatch`](../../../packages/agent/src/scm/index.ts#L64) from `./watch-provider.ts`. <!-- file:src/scm/index.ts -->
- [`src/scm/inspection.ts`](../../../packages/agent/src/scm/inspection.ts) (364 lines) — [`InspectionBinding`](../../../packages/agent/src/scm/inspection.ts#L40) (interface), [`WorkspaceInspectionHost`](../../../packages/agent/src/scm/inspection.ts#L61) (interface), [`createWorkspaceInspectionTools`](../../../packages/agent/src/scm/inspection.ts#L310) (fn). <!-- file:src/scm/inspection.ts -->
  - Implementation anchors: [`options`](../../../packages/agent/src/scm/inspection.ts#L10), [`diffScope`](../../../packages/agent/src/scm/inspection.ts#L11), [`diffArgs`](../../../packages/agent/src/scm/inspection.ts#L28), [`failed`](../../../packages/agent/src/scm/inspection.ts#L79), [`missingBinding`](../../../packages/agent/src/scm/inspection.ts#L88), [`status`](../../../packages/agent/src/scm/inspection.ts#L96), [`GitResult`](../../../packages/agent/src/scm/inspection.ts#L119), [`git`](../../../packages/agent/src/scm/inspection.ts#L120), [`format`](../../../packages/agent/src/scm/inspection.ts#L166), [`workspaceDiff`](../../../packages/agent/src/scm/inspection.ts#L172).
- [`src/scm/provider.ts`](../../../packages/agent/src/scm/provider.ts) (300 lines) — [`ForgeRepository`](../../../packages/agent/src/scm/provider.ts#L6) (type), [`ChangeRequest`](../../../packages/agent/src/scm/provider.ts#L12) (type), [`ForgeFailure`](../../../packages/agent/src/scm/provider.ts#L41) (class), [`forgeLog`](../../../packages/agent/src/scm/provider.ts#L48) (fn), [`forgeApi`](../../../packages/agent/src/scm/provider.ts#L88) (fn), [`changeRequestPublisher`](../../../packages/agent/src/scm/provider.ts#L199) (fn). <!-- file:src/scm/provider.ts -->
  - Implementation anchors: [`githubPull`](../../../packages/agent/src/scm/provider.ts#L13), [`gitlabMerge`](../../../packages/agent/src/scm/provider.ts#L22), [`ForgeFailureReason`](../../../packages/agent/src/scm/provider.ts#L33), [`changeRequest`](../../../packages/agent/src/scm/provider.ts#L156), [`Stage`](../../../packages/agent/src/scm/provider.ts#L198).
- [`src/scm/publish.ts`](../../../packages/agent/src/scm/publish.ts) (491 lines) — [`PublishInput`](../../../packages/agent/src/scm/publish.ts#L74) (type), [`PublishTarget`](../../../packages/agent/src/scm/publish.ts#L119) (type), [`PublishStage`](../../../packages/agent/src/scm/publish.ts#L132) (type), [`publishReceiptSchema`](../../../packages/agent/src/scm/publish.ts#L133) (value), [`PublishFact`](../../../packages/agent/src/scm/publish.ts#L168) (type), [`PublishPlan`](../../../packages/agent/src/scm/publish.ts#L189) (type), [`PublishHost`](../../../packages/agent/src/scm/publish.ts#L190) (interface), [`runPublish`](../../../packages/agent/src/scm/publish.ts#L244) (fn), [`createPublishTool`](../../../packages/agent/src/scm/publish.ts#L402) (fn). <!-- file:src/scm/publish.ts -->
  - Implementation anchors: [`objectIdPattern`](../../../packages/agent/src/scm/publish.ts#L12), [`objectId`](../../../packages/agent/src/scm/publish.ts#L13), [`parameters`](../../../packages/agent/src/scm/publish.ts#L14), [`name`](../../../packages/agent/src/scm/publish.ts#L75), [`targetSchema`](../../../packages/agent/src/scm/publish.ts#L76), [`stageSchema`](../../../packages/agent/src/scm/publish.ts#L120), [`planSchema`](../../../packages/agent/src/scm/publish.ts#L169), [`descriptor`](../../../packages/agent/src/scm/publish.ts#L212), [`finish`](../../../packages/agent/src/scm/publish.ts#L232), [`fail`](../../../packages/agent/src/scm/publish.ts#L253), [`reviewed`](../../../packages/agent/src/scm/publish.ts#L266), [`perform`](../../../packages/agent/src/scm/publish.ts#L281), [`absent`](../../../packages/agent/src/scm/publish.ts#L372), [`present`](../../../packages/agent/src/scm/publish.ts#L373), [`effect`](../../../packages/agent/src/scm/publish.ts#L465), [`operation`](../../../packages/agent/src/scm/publish.ts#L464).
- [`src/scm/repository.ts`](../../../packages/agent/src/scm/repository.ts) (249 lines) — [`RepositoryRef`](../../../packages/agent/src/scm/repository.ts#L11) (interface), [`RepositoryPolicy`](../../../packages/agent/src/scm/repository.ts#L21) (interface), [`RepositoryLocation`](../../../packages/agent/src/scm/repository.ts#L37) (interface), [`resolveRepositoryRef`](../../../packages/agent/src/scm/repository.ts#L79) (fn), [`resolveRepositoryPolicy`](../../../packages/agent/src/scm/repository.ts#L133) (fn), [`readRepositoryBinding`](../../../packages/agent/src/scm/repository.ts#L198) (fn). <!-- file:src/scm/repository.ts -->
  - Implementation anchors: [`Provider`](../../../packages/agent/src/scm/repository.ts#L10), [`gitUrl`](../../../packages/agent/src/scm/repository.ts#L45), [`invalid`](../../../packages/agent/src/scm/repository.ts#L46), [`hash`](../../../packages/agent/src/scm/repository.ts#L83), [`Defaults`](../../../packages/agent/src/scm/repository.ts#L132), [`gitConfig`](../../../packages/agent/src/scm/repository.ts#L167), [`readGitConfig`](../../../packages/agent/src/scm/repository.ts#L168).
- [`src/scm/request-read.ts`](../../../packages/agent/src/scm/request-read.ts) (319 lines) — [`gitlabDiscussions`](../../../packages/agent/src/scm/request-read.ts#L173) (fn), [`scrubRepositoryText`](../../../packages/agent/src/scm/request-read.ts#L251) (fn), [`readRequestTool`](../../../packages/agent/src/scm/request-read.ts#L259) (fn). <!-- file:src/scm/request-read.ts -->
  - Implementation anchors: [`Bound`](../../../packages/agent/src/scm/request-read.ts#L10), [`message`](../../../packages/agent/src/scm/request-read.ts#L11), [`ghThreads`](../../../packages/agent/src/scm/request-read.ts#L12), [`ghCheck`](../../../packages/agent/src/scm/request-read.ts#L27), [`glNote`](../../../packages/agent/src/scm/request-read.ts#L35), [`Detail`](../../../packages/agent/src/scm/request-read.ts#L50), [`tail`](../../../packages/agent/src/scm/request-read.ts#L66), [`pages`](../../../packages/agent/src/scm/request-read.ts#L69), [`github`](../../../packages/agent/src/scm/request-read.ts#L78), [`read`](../../../packages/agent/src/scm/request-read.ts#L81), [`gitlab`](../../../packages/agent/src/scm/request-read.ts#L186), [`fail`](../../../packages/agent/src/scm/request-read.ts#L286).
- [`src/scm/request-writers.ts`](../../../packages/agent/src/scm/request-writers.ts) (446 lines) — [`changeRequestWriters`](../../../packages/agent/src/scm/request-writers.ts#L277) (fn). <!-- file:src/scm/request-writers.ts -->
  - Implementation anchors: [`Locate`](../../../packages/agent/src/scm/request-writers.ts#L13), [`text`](../../../packages/agent/src/scm/request-writers.ts#L14), [`url`](../../../packages/agent/src/scm/request-writers.ts#L15), [`comment`](../../../packages/agent/src/scm/request-writers.ts#L16), [`update`](../../../packages/agent/src/scm/request-writers.ts#L26), [`merge`](../../../packages/agent/src/scm/request-writers.ts#L37), [`key`](../../../packages/agent/src/scm/request-writers.ts#L47), [`Key`](../../../packages/agent/src/scm/request-writers.ts#L57), [`Target`](../../../packages/agent/src/scm/request-writers.ts#L58), [`result`](../../../packages/agent/src/scm/request-writers.ts#L59), [`paths`](../../../packages/agent/src/scm/request-writers.ts#L64), [`graph`](../../../packages/agent/src/scm/request-writers.ts#L76), [`ghNode`](../../../packages/agent/src/scm/request-writers.ts#L83), [`postComment`](../../../packages/agent/src/scm/request-writers.ts#L89), [`send`](../../../packages/agent/src/scm/request-writers.ts#L121), [`updateRequest`](../../../packages/agent/src/scm/request-writers.ts#L163), [`mergeRequest`](../../../packages/agent/src/scm/request-writers.ts#L230), [`writer`](../../../packages/agent/src/scm/request-writers.ts#L278), [`isPlan`](../../../packages/agent/src/scm/request-writers.ts#L290), [`descriptor`](../../../packages/agent/src/scm/request-writers.ts#L293), [`reject`](../../../packages/agent/src/scm/request-writers.ts#L340), [`operation`](../../../packages/agent/src/scm/request-writers.ts#L377).
- [`src/scm/review.ts`](../../../packages/agent/src/scm/review.ts) (171 lines) — [`RepositoryReview`](../../../packages/agent/src/scm/review.ts#L6) (interface), [`PublishReviews`](../../../packages/agent/src/scm/review.ts#L13) (interface), [`ReviewThreads`](../../../packages/agent/src/scm/review.ts#L22) (interface), [`requestTreeReview`](../../../packages/agent/src/scm/review.ts#L43) (fn), [`createPublishReviews`](../../../packages/agent/src/scm/review.ts#L76) (fn), [`readReviewFindings`](../../../packages/agent/src/scm/review.ts#L102) (fn), [`reviewPublication`](../../../packages/agent/src/scm/review.ts#L124) (fn). <!-- file:src/scm/review.ts -->
  - Implementation anchors: [`forTree`](../../../packages/agent/src/scm/review.ts#L78).
- [`src/scm/sync.ts`](../../../packages/agent/src/scm/sync.ts) (150 lines) — [`workspaceSyncTool`](../../../packages/agent/src/scm/sync.ts#L34) (fn). <!-- file:src/scm/sync.ts -->
  - Implementation anchors: [`strategy`](../../../packages/agent/src/scm/sync.ts#L12), [`parameters`](../../../packages/agent/src/scm/sync.ts#L13), [`target`](../../../packages/agent/src/scm/sync.ts#L23), [`missing`](../../../packages/agent/src/scm/sync.ts#L33), [`failure`](../../../packages/agent/src/scm/sync.ts#L88), [`operation`](../../../packages/agent/src/scm/sync.ts#L86).
- [`src/scm/watch-delivery.ts`](../../../packages/agent/src/scm/watch-delivery.ts) (231 lines) — [`ChangeBinding`](../../../packages/agent/src/scm/watch-delivery.ts#L12) (type), [`changeWatchDocument`](../../../packages/agent/src/scm/watch-delivery.ts#L23) (value), [`watchToggleReceipt`](../../../packages/agent/src/scm/watch-delivery.ts#L50) (value), [`WatchHost`](../../../packages/agent/src/scm/watch-delivery.ts#L59) (interface), [`setChangeWatch`](../../../packages/agent/src/scm/watch-delivery.ts#L67) (fn), [`sweepChangeWatch`](../../../packages/agent/src/scm/watch-delivery.ts#L115) (fn). <!-- file:src/scm/watch-delivery.ts -->
  - Implementation anchors: [`Input`](../../../packages/agent/src/scm/watch-delivery.ts#L13), [`Held`](../../../packages/agent/src/scm/watch-delivery.ts#L14), [`same`](../../../packages/agent/src/scm/watch-delivery.ts#L65).
- [`src/scm/watch-provider.ts`](../../../packages/agent/src/scm/watch-provider.ts) (366 lines) — [`readChangeWatch`](../../../packages/agent/src/scm/watch-provider.ts#L349) (fn). <!-- file:src/scm/watch-provider.ts -->
  - Implementation anchors: [`Bound`](../../../packages/agent/src/scm/watch-provider.ts#L16), [`stamp`](../../../packages/agent/src/scm/watch-provider.ts#L17), [`githubCheck`](../../../packages/agent/src/scm/watch-provider.ts#L21), [`nodes`](../../../packages/agent/src/scm/watch-provider.ts#L32), [`github`](../../../packages/agent/src/scm/watch-provider.ts#L33), [`githubQuery`](../../../packages/agent/src/scm/watch-provider.ts#L63), [`status`](../../../packages/agent/src/scm/watch-provider.ts#L82), [`githubRemarks`](../../../packages/agent/src/scm/watch-provider.ts#L107), [`Observation`](../../../packages/agent/src/scm/watch-provider.ts#L128), [`failedExcerpt`](../../../packages/agent/src/scm/watch-provider.ts#L129), [`needsLogs`](../../../packages/agent/src/scm/watch-provider.ts#L135), [`readGithub`](../../../packages/agent/src/scm/watch-provider.ts#L139), [`gitlabUser`](../../../packages/agent/src/scm/watch-provider.ts#L235), [`gitlabRequest`](../../../packages/agent/src/scm/watch-provider.ts#L236), [`gitlabJobs`](../../../packages/agent/src/scm/watch-provider.ts#L247), [`gitlabNotes`](../../../packages/agent/src/scm/watch-provider.ts#L255), [`gitlabMembers`](../../../packages/agent/src/scm/watch-provider.ts#L264), [`readGitlab`](../../../packages/agent/src/scm/watch-provider.ts#L265), [`read`](../../../packages/agent/src/scm/watch-provider.ts#L274).
- [`src/scm/watch-tool.ts`](../../../packages/agent/src/scm/watch-tool.ts) (64 lines) — [`WatchToolHost`](../../../packages/agent/src/scm/watch-tool.ts#L7) (interface), [`createWatchTool`](../../../packages/agent/src/scm/watch-tool.ts#L17) (fn). <!-- file:src/scm/watch-tool.ts -->
- [`src/scm/watch.ts`](../../../packages/agent/src/scm/watch.ts) (202 lines) — [`CheckRun`](../../../packages/agent/src/scm/watch.ts#L5) (type), [`Remark`](../../../packages/agent/src/scm/watch.ts#L12) (type), [`ChangeSnapshot`](../../../packages/agent/src/scm/watch.ts#L25) (type), [`WatchCursor`](../../../packages/agent/src/scm/watch.ts#L40) (type), [`initialWatchCursor`](../../../packages/agent/src/scm/watch.ts#L55) (fn), [`evaluateChangeWatch`](../../../packages/agent/src/scm/watch.ts#L79) (fn). <!-- file:src/scm/watch.ts -->
  - Implementation anchors: [`order`](../../../packages/agent/src/scm/watch.ts#L70), [`named`](../../../packages/agent/src/scm/watch.ts#L71), [`snippet`](../../../packages/agent/src/scm/watch.ts#L73), [`display`](../../../packages/agent/src/scm/watch.ts#L76).

### src/discovery

- [`src/discovery/.gitkeep`](../../../packages/agent/src/discovery/.gitkeep) — Empty directory marker. <!-- file:src/discovery/.gitkeep -->
- [`src/discovery/broker-client.ts`](../../../packages/agent/src/discovery/broker-client.ts) (487 lines) — [`RunnerBrokerOptions`](../../../packages/agent/src/discovery/broker-client.ts#L136) (interface), [`RunnerBrokerClient`](../../../packages/agent/src/discovery/broker-client.ts#L172) (class), [`createMcpProxy`](../../../packages/agent/src/discovery/broker-client.ts#L461) from `./mcp-proxy.ts`, [`mcpAnnotationPolicy`](../../../packages/agent/src/discovery/broker-client.ts#L462) from `./mcp-proxy.ts`, [`matchesMcpDeclaration`](../../../packages/agent/src/discovery/broker-client.ts#L463) from `./mcp-proxy.ts`, [`McpToolSource`](../../../packages/agent/src/discovery/broker-client.ts#L464) from `./mcp-proxy.ts`, [`McpProxyPorts`](../../../packages/agent/src/discovery/broker-client.ts#L465) from `./mcp-proxy.ts`, [`findMcpFileParams`](../../../packages/agent/src/discovery/broker-client.ts#L469) from `./mcp-files.ts`, [`describeMcpFileParams`](../../../packages/agent/src/discovery/broker-client.ts#L470) from `./mcp-files.ts`, [`prepareMcpFileArguments`](../../../packages/agent/src/discovery/broker-client.ts#L471) from `./mcp-files.ts`, [`McpFileParamSpec`](../../../packages/agent/src/discovery/broker-client.ts#L472) from `./mcp-files.ts`, [`StagedMcpFile`](../../../packages/agent/src/discovery/broker-client.ts#L473) from `./mcp-files.ts`, [`compileMcpOutputSchema`](../../../packages/agent/src/discovery/broker-client.ts#L476) from `./mcp-schema.ts`, [`withinMcpDepth`](../../../packages/agent/src/discovery/broker-client.ts#L476) from `./mcp-schema.ts`, [`mcpScopedId`](../../../packages/agent/src/discovery/broker-client.ts#L478) from `../tools/discovery/names.ts`, [`vendorReplay`](../../../packages/agent/src/discovery/broker-client.ts#L480) from `./vendor-operations.ts`, [`approvedMcpOperation`](../../../packages/agent/src/discovery/broker-client.ts#L483) from `./mcp-effects.ts`, [`isMcpEffectPolicy`](../../../packages/agent/src/discovery/broker-client.ts#L484) from `./mcp-effects.ts`, [`isMcpEffectRegistration`](../../../packages/agent/src/discovery/broker-client.ts#L485) from `./mcp-effects.ts`, [`mcpEffectReplay`](../../../packages/agent/src/discovery/broker-client.ts#L486) from `./mcp-effects.ts`. <!-- file:src/discovery/broker-client.ts -->
  - Implementation anchors: [`BrokerConnection`](../../../packages/agent/src/discovery/broker-client.ts#L28), [`unavailable`](../../../packages/agent/src/discovery/broker-client.ts#L145), [`uncertainTool`](../../../packages/agent/src/discovery/broker-client.ts#L155), [`failureReason`](../../../packages/agent/src/discovery/broker-client.ts#L165), [`request`](../../../packages/agent/src/discovery/broker-client.ts#L53), [`[Symbol.dispose]`](../../../packages/agent/src/discovery/broker-client.ts#L127), [`updateTicket`](../../../packages/agent/src/discovery/broker-client.ts#L183), [`#open`](../../../packages/agent/src/discovery/broker-client.ts#L191), [`call`](../../../packages/agent/src/discovery/broker-client.ts#L263), [`callForTask`](../../../packages/agent/src/discovery/broker-client.ts#L266), [`#call`](../../../packages/agent/src/discovery/broker-client.ts#L276).
- [`src/discovery/catalogue-client.ts`](../../../packages/agent/src/discovery/catalogue-client.ts) (516 lines) — [`WorkspaceBrokerCatalogue`](../../../packages/agent/src/discovery/catalogue-client.ts#L56) (interface), [`openBrokerCatalogue`](../../../packages/agent/src/discovery/catalogue-client.ts#L138) (fn). <!-- file:src/discovery/catalogue-client.ts -->
  - Implementation anchors: [`computerNamespaceSummary`](../../../packages/agent/src/discovery/catalogue-client.ts#L30), [`desktopTerms`](../../../packages/agent/src/discovery/catalogue-client.ts#L32), [`Method`](../../../packages/agent/src/discovery/catalogue-client.ts#L50), [`unavailable`](../../../packages/agent/src/discovery/catalogue-client.ts#L67), [`read`](../../../packages/agent/src/discovery/catalogue-client.ts#L75), [`Card`](../../../packages/agent/src/discovery/catalogue-client.ts#L95), [`toolCard`](../../../packages/agent/src/discovery/catalogue-client.ts#L96), [`actions`](../../../packages/agent/src/discovery/catalogue-client.ts#L132), [`offline`](../../../packages/agent/src/discovery/catalogue-client.ts#L173), [`add`](../../../packages/agent/src/discovery/catalogue-client.ts#L302), [`listing`](../../../packages/agent/src/discovery/catalogue-client.ts#L430), [`unavailableReason`](../../../packages/agent/src/discovery/catalogue-client.ts#L175), [`changedDescriptions`](../../../packages/agent/src/discovery/catalogue-client.ts#L227), [`forHelper`](../../../packages/agent/src/discovery/catalogue-client.ts#L264), [`search`](../../../packages/agent/src/discovery/catalogue-client.ts#L267), [`computerTools`](../../../packages/agent/src/discovery/catalogue-client.ts#L453).
- [`src/discovery/computer-proxy.ts`](../../../packages/agent/src/discovery/computer-proxy.ts) (235 lines) — [`computerToolCards`](../../../packages/agent/src/discovery/computer-proxy.ts#L14) (fn), [`computerProxy`](../../../packages/agent/src/discovery/computer-proxy.ts#L64) (fn). <!-- file:src/discovery/computer-proxy.ts -->
  - Implementation anchors: [`effect`](../../../packages/agent/src/discovery/computer-proxy.ts#L86).
- [`src/discovery/dynamic.ts`](../../../packages/agent/src/discovery/dynamic.ts) (224 lines) — [`ProxyPin`](../../../packages/agent/src/discovery/dynamic.ts#L40) (interface), [`mcpPinMetadata`](../../../packages/agent/src/discovery/dynamic.ts#L50) (fn), [`createDynamicMcpTools`](../../../packages/agent/src/discovery/dynamic.ts#L140) (fn). <!-- file:src/discovery/dynamic.ts -->
  - Implementation anchors: [`mcpRoute`](../../../packages/agent/src/discovery/dynamic.ts#L10), [`annotation`](../../../packages/agent/src/discovery/dynamic.ts#L11), [`wireAdvertisement`](../../../packages/agent/src/discovery/dynamic.ts#L17), [`metadata`](../../../packages/agent/src/discovery/dynamic.ts#L25), [`Card`](../../../packages/agent/src/discovery/dynamic.ts#L37), [`Data`](../../../packages/agent/src/discovery/dynamic.ts#L38), [`Proxy`](../../../packages/agent/src/discovery/dynamic.ts#L39), [`proxyForPin`](../../../packages/agent/src/discovery/dynamic.ts#L67), [`publishLegacy`](../../../packages/agent/src/discovery/dynamic.ts#L152), [`install`](../../../packages/agent/src/discovery/dynamic.ts#L161), [`bind`](../../../packages/agent/src/discovery/dynamic.ts#L207), [`lookup`](../../../packages/agent/src/discovery/dynamic.ts#L218).
- [`src/discovery/epoch.ts`](../../../packages/agent/src/discovery/epoch.ts) (113 lines) — [`prepareEpochDescriptions`](../../../packages/agent/src/discovery/epoch.ts#L46) (fn), [`applyEpochDescriptions`](../../../packages/agent/src/discovery/epoch.ts#L83) (fn). <!-- file:src/discovery/epoch.ts -->
  - Implementation anchors: [`Mounts`](../../../packages/agent/src/discovery/epoch.ts#L10), [`Pin`](../../../packages/agent/src/discovery/epoch.ts#L11), [`Update`](../../../packages/agent/src/discovery/epoch.ts#L12), [`descriptionChange`](../../../packages/agent/src/discovery/epoch.ts#L14), [`collect`](../../../packages/agent/src/discovery/epoch.ts#L54).
- [`src/discovery/mcp-effects.ts`](../../../packages/agent/src/discovery/mcp-effects.ts) (145 lines) — [`McpEffectWriter`](../../../packages/agent/src/discovery/mcp-effects.ts#L32) (type), [`isMcpEffectPolicy`](../../../packages/agent/src/discovery/mcp-effects.ts#L34) (fn), [`isMcpEffectRegistration`](../../../packages/agent/src/discovery/mcp-effects.ts#L37) (fn), [`mcpEffectReplay`](../../../packages/agent/src/discovery/mcp-effects.ts#L40) (fn), [`bindMcpEffect`](../../../packages/agent/src/discovery/mcp-effects.ts#L44) (fn), [`mcpEffectIdentity`](../../../packages/agent/src/discovery/mcp-effects.ts#L48) (fn), [`approvedMcpOperation`](../../../packages/agent/src/discovery/mcp-effects.ts#L67) (fn). <!-- file:src/discovery/mcp-effects.ts -->
  - Implementation anchors: [`Terminal`](../../../packages/agent/src/discovery/mcp-effects.ts#L22), [`Execution`](../../../packages/agent/src/discovery/mcp-effects.ts#L23), [`Source`](../../../packages/agent/src/discovery/mcp-effects.ts#L29), [`sources`](../../../packages/agent/src/discovery/mcp-effects.ts#L30), [`policies`](../../../packages/agent/src/discovery/mcp-effects.ts#L31), [`invoke`](../../../packages/agent/src/discovery/mcp-effects.ts#L88), [`operation`](../../../packages/agent/src/discovery/mcp-effects.ts#L142), [`terminal`](../../../packages/agent/src/discovery/mcp-effects.ts#L110).
- [`src/discovery/mcp-files.ts`](../../../packages/agent/src/discovery/mcp-files.ts) (413 lines) — [`McpFileParamSpec`](../../../packages/agent/src/discovery/mcp-files.ts#L11) (type), [`StagedMcpFile`](../../../packages/agent/src/discovery/mcp-files.ts#L18) (type), [`findMcpFileParams`](../../../packages/agent/src/discovery/mcp-files.ts#L51) (fn), [`describeMcpFileParams`](../../../packages/agent/src/discovery/mcp-files.ts#L82) (fn), [`prepareMcpFileArguments`](../../../packages/agent/src/discovery/mcp-files.ts#L370) (fn). <!-- file:src/discovery/mcp-files.ts -->
  - Implementation anchors: [`MAX_UPLOAD_BYTES`](../../../packages/agent/src/discovery/mcp-files.ts#L20), [`DENIED_SEGMENTS`](../../../packages/agent/src/discovery/mcp-files.ts#L21), [`isRecord`](../../../packages/agent/src/discovery/mcp-files.ts#L31), [`parseFileDirective`](../../../packages/agent/src/discovery/mcp-files.ts#L35), [`walk`](../../../packages/agent/src/discovery/mcp-files.ts#L55), [`mimeTypeFromExtension`](../../../packages/agent/src/discovery/mcp-files.ts#L89), [`matchesAccept`](../../../packages/agent/src/discovery/mcp-files.ts#L132), [`hasDeniedSegment`](../../../packages/agent/src/discovery/mcp-files.ts#L144), [`escapesRoot`](../../../packages/agent/src/discovery/mcp-files.ts#L150), [`readWorkspaceFileSafely`](../../../packages/agent/src/discovery/mcp-files.ts#L154), [`readGuestWorkspaceFileSafely`](../../../packages/agent/src/discovery/mcp-files.ts#L216), [`resolveSingleFileArg`](../../../packages/agent/src/discovery/mcp-files.ts#L271).
- [`src/discovery/mcp-proxy.ts`](../../../packages/agent/src/discovery/mcp-proxy.ts) (919 lines) — [`mcpAnnotationPolicy`](../../../packages/agent/src/discovery/mcp-proxy.ts#L51) (fn), [`matchesMcpDeclaration`](../../../packages/agent/src/discovery/mcp-proxy.ts#L69) (fn), [`McpToolSource`](../../../packages/agent/src/discovery/mcp-proxy.ts#L99) (interface), [`McpProxyPorts`](../../../packages/agent/src/discovery/mcp-proxy.ts#L110) (interface), [`createMcpProxy`](../../../packages/agent/src/discovery/mcp-proxy.ts#L304) (fn). <!-- file:src/discovery/mcp-proxy.ts -->
  - Implementation anchors: [`Annotation`](../../../packages/agent/src/discovery/mcp-proxy.ts#L45), [`Card`](../../../packages/agent/src/discovery/mcp-proxy.ts#L68), [`Outcome`](../../../packages/agent/src/discovery/mcp-proxy.ts#L98), [`unconfirmed`](../../../packages/agent/src/discovery/mcp-proxy.ts#L129), [`inspectState`](../../../packages/agent/src/discovery/mcp-proxy.ts#L130), [`failure`](../../../packages/agent/src/discovery/mcp-proxy.ts#L132), [`unknown`](../../../packages/agent/src/discovery/mcp-proxy.ts#L148), [`completed`](../../../packages/agent/src/discovery/mcp-proxy.ts#L154), [`chunks`](../../../packages/agent/src/discovery/mcp-proxy.ts#L180), [`MemoStagedFile`](../../../packages/agent/src/discovery/mcp-proxy.ts#L259), [`Call`](../../../packages/agent/src/discovery/mcp-proxy.ts#L267), [`Task`](../../../packages/agent/src/discovery/mcp-proxy.ts#L285), [`bound`](../../../packages/agent/src/discovery/mcp-proxy.ts#L292), [`vendorAct`](../../../packages/agent/src/discovery/mcp-proxy.ts#L356), [`observe`](../../../packages/agent/src/discovery/mcp-proxy.ts#L367), [`effect`](../../../packages/agent/src/discovery/mcp-proxy.ts#L370), [`compatible`](../../../packages/agent/src/discovery/mcp-proxy.ts#L393), [`visible`](../../../packages/agent/src/discovery/mcp-proxy.ts#L425), [`execute`](../../../packages/agent/src/discovery/mcp-proxy.ts#L506), [`resumePending`](../../../packages/agent/src/discovery/mcp-proxy.ts#L630).
- [`src/discovery/mcp-result.ts`](../../../packages/agent/src/discovery/mcp-result.ts) (243 lines) — [`unpackMcpResult`](../../../packages/agent/src/discovery/mcp-result.ts#L19) (fn). <!-- file:src/discovery/mcp-result.ts -->
  - Implementation anchors: [`Value`](../../../packages/agent/src/discovery/mcp-result.ts#L8), [`Completed`](../../../packages/agent/src/discovery/mcp-result.ts#L9), [`Record`](../../../packages/agent/src/discovery/mcp-result.ts#L10), [`fields`](../../../packages/agent/src/discovery/mcp-result.ts#L12), [`strings`](../../../packages/agent/src/discovery/mcp-result.ts#L15), [`put`](../../../packages/agent/src/discovery/mcp-result.ts#L39), [`chunks`](../../../packages/agent/src/discovery/mcp-result.ts#L40).
- [`src/discovery/mcp-schema.ts`](../../../packages/agent/src/discovery/mcp-schema.ts) (30 lines) — [`withinMcpDepth`](../../../packages/agent/src/discovery/mcp-schema.ts#L5) (fn), [`compileMcpOutputSchema`](../../../packages/agent/src/discovery/mcp-schema.ts#L22) (fn). <!-- file:src/discovery/mcp-schema.ts -->
  - Implementation anchors: [`maxDepth`](../../../packages/agent/src/discovery/mcp-schema.ts#L4).
- [`src/discovery/native-schemas.ts`](../../../packages/agent/src/discovery/native-schemas.ts) (83 lines) — [`conversationSchemas`](../../../packages/agent/src/discovery/native-schemas.ts#L9) (fn). <!-- file:src/discovery/native-schemas.ts -->
  - Implementation anchors: [`mount`](../../../packages/agent/src/discovery/native-schemas.ts#L16), [`accepts`](../../../packages/agent/src/discovery/native-schemas.ts#L48), [`bind`](../../../packages/agent/src/discovery/native-schemas.ts#L58).
- [`src/discovery/saved.ts`](../../../packages/agent/src/discovery/saved.ts) (110 lines) — [`storedSchemaPins`](../../../packages/agent/src/discovery/saved.ts#L24) (fn), [`qualifySavedSchemas`](../../../packages/agent/src/discovery/saved.ts#L58) (fn). <!-- file:src/discovery/saved.ts -->
  - Implementation anchors: [`storedPin`](../../../packages/agent/src/discovery/saved.ts#L14), [`extensionList`](../../../packages/agent/src/discovery/saved.ts#L52).
- [`src/discovery/search-events.ts`](../../../packages/agent/src/discovery/search-events.ts) (57 lines) — [`appendSearchEvent`](../../../packages/agent/src/discovery/search-events.ts#L4) (fn). <!-- file:src/discovery/search-events.ts -->
  - Implementation anchors: [`names`](../../../packages/agent/src/discovery/search-events.ts#L17).
- [`src/discovery/shopify-operation.ts`](../../../packages/agent/src/discovery/shopify-operation.ts) (274 lines) — [`shopifyOperation`](../../../packages/agent/src/discovery/shopify-operation.ts#L214) (fn). <!-- file:src/discovery/shopify-operation.ts -->
  - Implementation anchors: [`record`](../../../packages/agent/src/discovery/shopify-operation.ts#L3), [`name`](../../../packages/agent/src/discovery/shopify-operation.ts#L4), [`tokens`](../../../packages/agent/src/discovery/shopify-operation.ts#L5), [`Field`](../../../packages/agent/src/discovery/shopify-operation.ts#L7), [`Selection`](../../../packages/agent/src/discovery/shopify-operation.ts#L8), [`Operation`](../../../packages/agent/src/discovery/shopify-operation.ts#L9), [`Variable`](../../../packages/agent/src/discovery/shopify-operation.ts#L15), [`selectedShopifyFields`](../../../packages/agent/src/discovery/shopify-operation.ts#L17), [`peek`](../../../packages/agent/src/discovery/shopify-operation.ts#L26), [`take`](../../../packages/agent/src/discovery/shopify-operation.ts#L27), [`identifier`](../../../packages/agent/src/discovery/shopify-operation.ts#L33), [`value`](../../../packages/agent/src/discovery/shopify-operation.ts#L38), [`properties`](../../../packages/agent/src/discovery/shopify-operation.ts#L60), [`directives`](../../../packages/agent/src/discovery/shopify-operation.ts#L71), [`selections`](../../../packages/agent/src/discovery/shopify-operation.ts#L81), [`typeReference`](../../../packages/agent/src/discovery/shopify-operation.ts#L113), [`expand`](../../../packages/agent/src/discovery/shopify-operation.ts#L161), [`resolve`](../../../packages/agent/src/discovery/shopify-operation.ts#L175), [`decimals`](../../../packages/agent/src/discovery/shopify-operation.ts#L200), [`minorUnits`](../../../packages/agent/src/discovery/shopify-operation.ts#L201).
- [`src/discovery/vendor-operations.ts`](../../../packages/agent/src/discovery/vendor-operations.ts) (215 lines) — [`VendorReceipts`](../../../packages/agent/src/discovery/vendor-operations.ts#L18) (type), [`arbitraryVendorExecute`](../../../packages/agent/src/discovery/vendor-operations.ts#L20) (fn), [`vendorReplay`](../../../packages/agent/src/discovery/vendor-operations.ts#L28) (fn), [`observeVendorReceipt`](../../../packages/agent/src/discovery/vendor-operations.ts#L83) (fn), [`vendorOperation`](../../../packages/agent/src/discovery/vendor-operations.ts#L128) (fn), [`vendorPreview`](../../../packages/agent/src/discovery/vendor-operations.ts#L196) (fn). <!-- file:src/discovery/vendor-operations.ts -->
  - Implementation anchors: [`Vendor`](../../../packages/agent/src/discovery/vendor-operations.ts#L7), [`Completed`](../../../packages/agent/src/discovery/vendor-operations.ts#L8), [`fields`](../../../packages/agent/src/discovery/vendor-operations.ts#L9), [`object`](../../../packages/agent/src/discovery/vendor-operations.ts#L10), [`paymentId`](../../../packages/agent/src/discovery/vendor-operations.ts#L11), [`paymentPath`](../../../packages/agent/src/discovery/vendor-operations.ts#L12), [`methodId`](../../../packages/agent/src/discovery/vendor-operations.ts#L13), [`minor`](../../../packages/agent/src/discovery/vendor-operations.ts#L14), [`currencyCode`](../../../packages/agent/src/discovery/vendor-operations.ts#L15), [`amountUnknown`](../../../packages/agent/src/discovery/vendor-operations.ts#L16), [`StripeReceipt`](../../../packages/agent/src/discovery/vendor-operations.ts#L17), [`stripeRequest`](../../../packages/agent/src/discovery/vendor-operations.ts#L41), [`receiptKey`](../../../packages/agent/src/discovery/vendor-operations.ts#L80), [`refundTarget`](../../../packages/agent/src/discovery/vendor-operations.ts#L122).
- [`src/discovery/versions.ts`](../../../packages/agent/src/discovery/versions.ts) (70 lines) — [`schemaExtension`](../../../packages/agent/src/discovery/versions.ts#L10) (fn), [`sameRegistration`](../../../packages/agent/src/discovery/versions.ts#L31) (fn), [`selectSchema`](../../../packages/agent/src/discovery/versions.ts#L36) (fn), [`scopedSchemas`](../../../packages/agent/src/discovery/versions.ts#L50) (fn). <!-- file:src/discovery/versions.ts -->
  - Implementation anchors: [`prefix`](../../../packages/agent/src/discovery/versions.ts#L6), [`nativePrefix`](../../../packages/agent/src/discovery/versions.ts#L7), [`privateExtension`](../../../packages/agent/src/discovery/versions.ts#L8), [`registration`](../../../packages/agent/src/discovery/versions.ts#L16), [`retain`](../../../packages/agent/src/discovery/versions.ts#L39), [`snapshot`](../../../packages/agent/src/discovery/versions.ts#L54).
- [`src/discovery/web-search-catalogue.ts`](../../../packages/agent/src/discovery/web-search-catalogue.ts) (49 lines) — [`configuredSearchCatalogue`](../../../packages/agent/src/discovery/web-search-catalogue.ts#L3) (fn). <!-- file:src/discovery/web-search-catalogue.ts -->
  - Implementation anchors: [`search`](../../../packages/agent/src/discovery/web-search-catalogue.ts#L19).

### vendor

- [`vendor/codex/LICENSE`](../../../packages/agent/vendor/codex/LICENSE) — Upstream Apache-2.0 license accompanying the copied grammar and tool profile. <!-- file:vendor/codex/LICENSE -->
- [`vendor/codex/NOTICE`](../../../packages/agent/vendor/codex/NOTICE) — Upstream attribution for the copied Codex artifacts. <!-- file:vendor/codex/NOTICE -->
- [`vendor/codex/SOURCE.md`](../../../packages/agent/vendor/codex/SOURCE.md) — Pins the Codex patch grammar to commit 0122b120cd7d8375676ea2e72e113c2f892343b0 and records its unmodified byte length and SHA-256. <!-- file:vendor/codex/SOURCE.md -->
- [`vendor/codex/apply_patch.lark`](../../../packages/agent/vendor/codex/apply_patch.lark) — Upstream Lark grammar after attribution. Begin/end patch; add/delete/update hunks; update may move; context markers, signed lines and optional EOF marker. The runtime parser lives in tools/patch/parse.ts. <!-- file:vendor/codex/apply_patch.lark -->
- [`vendor/codex/apply_patch.lark.d.ts`](../../../packages/agent/vendor/codex/apply_patch.lark.d.ts) (2 lines) — Default string declaration for the Bun text import. <!-- file:vendor/codex/apply_patch.lark.d.ts -->
  - Implementation anchors: [`grammar`](../../../packages/agent/vendor/codex/apply_patch.lark.d.ts#L1).
- [`vendor/codex/exec.lark`](../../../packages/agent/vendor/codex/exec.lark) — Code-mode grammar, distinct from exec_command: optional first-line // @exec: pragma plus a newline, or plain nonempty JavaScript source. <!-- file:vendor/codex/exec.lark -->
- [`vendor/codex/exec.lark.d.ts`](../../../packages/agent/vendor/codex/exec.lark.d.ts) (2 lines) — Default string declaration for the Bun text import. <!-- file:vendor/codex/exec.lark.d.ts -->
  - Implementation anchors: [`grammar`](../../../packages/agent/vendor/codex/exec.lark.d.ts#L1).
- [`vendor/codex/tools.json`](../../../packages/agent/vendor/codex/tools.json) — Reference fixture consumed by packages/agent/scripts/codex-tool-drift.ts for patch description, command chunk/session output headers and per-model Codex tool and truncation settings. Model keys: `codex-auto-review`, `prior-generation model`, `prior-generation model`, `prior-generation model`, `prior-generation model`, `the primary reasoning model`, `the utility model`, `the standard model`, `the standard model`, `the visual browser model`, and internal test profiles. <!-- file:vendor/codex/tools.json -->
- [`vendor/ripgrep/COPYING`](../../../packages/agent/vendor/ripgrep/COPYING) — Upstream dual-license choice. <!-- file:vendor/ripgrep/COPYING -->
- [`vendor/ripgrep/LICENSE-MIT`](../../../packages/agent/vendor/ripgrep/LICENSE-MIT) — Upstream MIT license. <!-- file:vendor/ripgrep/LICENSE-MIT -->
- [`vendor/ripgrep/UNLICENSE`](../../../packages/agent/vendor/ripgrep/UNLICENSE) — Upstream Unlicense terms. <!-- file:vendor/ripgrep/UNLICENSE -->
- [`vendor/ripgrep/darwin-arm64/rg`](../../../packages/agent/vendor/ripgrep/darwin-arm64/rg) — Pinned Mach-O arm64 executable. <!-- file:vendor/ripgrep/darwin-arm64/rg -->
- [`vendor/ripgrep/darwin-x64/rg`](../../../packages/agent/vendor/ripgrep/darwin-x64/rg) — Pinned Mach-O x86_64 executable. <!-- file:vendor/ripgrep/darwin-x64/rg -->
- [`vendor/ripgrep/linux-arm64/rg`](../../../packages/agent/vendor/ripgrep/linux-arm64/rg) — Pinned aarch64 ELF executable (dynamic GNU loader). <!-- file:vendor/ripgrep/linux-arm64/rg -->
- [`vendor/ripgrep/linux-x64/rg`](../../../packages/agent/vendor/ripgrep/linux-x64/rg) — Pinned x86_64 ELF executable (static PIE). <!-- file:vendor/ripgrep/linux-x64/rg -->
- [`vendor/ripgrep/sources.json`](../../../packages/agent/vendor/ripgrep/sources.json) — For each supported target, pins ripgrep 15.2.0, upstream archive URL, archive SHA-256 and binary SHA-256. <!-- file:vendor/ripgrep/sources.json -->
- [`vendor/t3code/LICENSE`](../../../packages/agent/vendor/t3code/LICENSE) — License text for the vendored T3 Code material. <!-- file:vendor/t3code/LICENSE -->

## 3. Complete tool catalogue

93 fixed names are listed, including two fixtures. Runtime-advertised tools are described separately. The compiled Hudson and MCP proxy paths cap Pi output at 1,048,576 bytes and 20,000 lines, in addition to per-tool presentation bounds and saved-output handling. Command and file operations can emit progress while the tool runs. Await, helper start, owner interaction and broker reattachment expose durable waiting/control states. Unless an entry or its caller exposes progress or a continuation, its wrapper returns one terminal result.

The names below are the literal model-facing names declared in this slice. Each entry links the authoritative input and model wording. Keep schema descriptions, required and optional properties, defaults, closed-object behavior, and provider declaration shapes when porting. Native registrations map into Pi directly, Hudson declarations pass through the compiler, and advertised tools use the dynamic binding rules below.

### Basic execution and files

#### `exec_command`

[src/tools/command/index.ts · exec](../../../packages/agent/src/tools/command/index.ts#L296) · [Model description](../../../packages/agent/src/tools/command/index.ts#L299) · [Declared input](../../../packages/agent/src/tools/command/index.ts#L64) · [Execution entry](../../../packages/agent/src/tools/command/index.ts#L318) · [Structured output schema](../../../packages/agent/src/tools/command/index.ts#L302) · [Policy](../../../packages/agent/src/tools/command/index.ts#L304) · [Effect](../../../packages/agent/src/tools/command/index.ts#L310)

> Runs a shell command, returning combined output (capped at max_output_tokens; full output saved) or a session ID if still running. Use write_stdin for running sessions (exit notifies automatically; do not poll); prefer read/grep for files. Reports launch or access errors.

Input — Schema `execParameters` · fields `cmd`, `workdir`, `yield_time_ms`, `max_output_tokens`, `tty`, `sandbox_permissions`, `needs`, `justification`, `env`.

Registration — replay `reattachable` · [Signature references](../../../packages/agent/src/tools/command/index.ts#L303).

Reserve a human-numbered session and persist its ID against the task before launch. Stable request ID is exec:<thread>:<task>:<call>; the journal inspects and attaches before requesting fresh authorization. Legacy prefix_rule is removed by repair. Per-call needs can change level or add absolute roots only with a reason and when self-change allows it. require_escalated outside seatbelt requires justification; inconsistent grant and fixed-access cases return denied. Resolve cwd using the platform path implementation and run PowerShell -NoProfile -Command on Windows or shell -c elsewhere. Environment values can resolve secret handles; the launch activity omits the environment. First wait defaults to 10 s, range 250–30,000 ms; host launch options can persist background and a positive TTL. Background following is registered and receipted in a transaction. Output is cursor-based and streams redacted combined text through api.output, with save notice, session or command reference and structured state; 8,000 tokens normally, calibration and a larger code-mode byte budget apply. Exit notification, cancel process group, unknown launch settlement and missing-secret error must survive replay.

#### `write_stdin`

[src/tools/command/index.ts · stdin](../../../packages/agent/src/tools/command/index.ts#L554) · [Model description](../../../packages/agent/src/tools/command/index.ts#L556) · [Declared input](../../../packages/agent/src/tools/command/index.ts#L120) · [Execution entry](../../../packages/agent/src/tools/command/index.ts#L563) · [Structured output schema](../../../packages/agent/src/tools/command/index.ts#L559) · [Policy](../../../packages/agent/src/tools/command/index.ts#L560) · [Effect](../../../packages/agent/src/tools/command/index.ts#L562)

> Writes stdin to a running exec_command session and returns recent output, or errors if no session matches. Empty chars waits for output (use only when needed); set terminate to stop.

Input — Schema `stdinParameters` · fields `session_id`, `chars`, `yield_time_ms`, `max_output_tokens`, `terminate`.

Registration — replay `read`.

Positive integer session and optional positive integer token cap; reject unknown or consumed sessions. Empty chars reads only, wakes on output or new input and unregisters its abort controller in finally. Nonempty chars (including Ctrl-C) use writeOnce with a task/call key and unrepeatable replay. Terminate takes precedence, stops the group with a 5 s grace and uses an idempotent stop key. Writes default to 250 ms with 30 s maximum, empty polls default to 5 s with 300 s maximum. Lost write outcome returns a bounded tail (at most 51,200 bytes), partial details and reconciliation guidance. Shares commandResult, cursor and full-output retention with exec_command.

#### `grep`

[src/tools/files/grep.ts · createGrepTool](../../../packages/agent/src/tools/files/grep.ts#L445) · [Model description](../../../packages/agent/src/tools/files/grep.ts#L446) · [Declared input](../../../packages/agent/src/tools/files/grep.ts#L31) · [Execution entry](../../../packages/agent/src/tools/files/grep.ts#L452) · [Structured output schema](../../../packages/agent/src/tools/files/grep.ts#L114)

> Searches files with ripgrep (respecting .gitignore) and returns path:line:text matches. Use to locate definitions, call sites, or errors before reading; supports multiple patterns. Narrow path/glob or set fixed_strings if capped; invalid regex returns an error.

Input — Schema `schema` · fields `pattern`, `patterns`, `path`, `offset`, `glob`, `fixed_strings`, `ignore_case`, `context`, `files_with_matches`, `max_count`, `hidden`.

Registration — bound `{ inlineTokens: agentDefaults.outputTokens.inline, shape: "matches" }` · untrusted `({ path }) => !!path?.startsWith("blob:") && !!host.blobSource(path.slice(5))`.

Run one ripgrep invocation per independent pattern (up to eight), honoring .gitignore unless hidden; use --glob, literal, ignore case, file-only, offsets or context (0–10). Parse the ripgrep JSON event stream, deliver source-labeled api.output progress, convert path/text bytes and center oversized lines on the match (500 characters). Default 100 matches per pattern. Successful structured output preserves per-pattern matches, file list and totals. Overflow can save full redacted output and origin; report each pattern separately, with invalid regex errors and partial success text. Pinned binary selection and streamed result assembly are in files/ripgrep.ts and grep.ts:search.

#### `read`

[src/tools/files/read.ts · read](../../../packages/agent/src/tools/files/read.ts#L378) · [Model description](../../../packages/agent/src/tools/files/read.ts#L379) · [Declared input](../../../packages/agent/src/tools/files/read.ts#L61) · [Execution entry](../../../packages/agent/src/tools/files/read.ts#L387) · [Structured output schema](../../../packages/agent/src/tools/files/read.ts#L90)

> Reads text files (cat -n line numbers, up to 2000 lines/range), directories, images, and PDFs; use ranges for batch reads or grep first on large files. Returns content or a missing-file error with similar paths.

Input — Schema `readSchema` · fields `path`, `offset`, `limit`, `ranges`.

Registration — untrusted `({ path, ranges }) => (ranges ?? [{ path }]).some( (r) => r.path?.startsWith("blob:") && !!host.blobSource(r.path.slice(5)), )`.

Exactly one of path or ranges; lines use 1-based nonzero offsets, negatives from end, up to 2,000 per range and 12 ranges. Supports local/guest files, directories, command output and source-labelled blobs. Emits Reading … progress per path, records observed hashes and checkpoint paths, and remembers canonical display for absolute/home single reads. Text lines ≤2,000 characters; directory limit 500; media paths and limits in readOne/readPdf. Full rendered text larger than calibrated budget is redacted and saved as a source-labelled blob; fairShares limits each displayed range. Mixed successes retain individual texts and report failure count and first error class; structuredOutput is success-only.

#### `view_image`

[src/tools/files/read.ts · view](../../../packages/agent/src/tools/files/read.ts#L437) · [Model description](../../../packages/agent/src/tools/files/read.ts#L439) · [Declared input](../../../packages/agent/src/tools/files/read.ts#L441) · [Execution entry](../../../packages/agent/src/tools/files/read.ts#L452)

> Views a local image file on disk when visual inspection is needed; returns the image or a missing-file error.

Input — fields `path`, `detail`.

Registration — exposure `resident`.

Uses the same file resolution and image reader as read, high or original detail. Returns text plus image content or a file/media error. The common result path marks image detail and the outer result boundary applies attachment/image limits.

#### `apply_patch`

[src/tools/patch/index.ts · createPatchTool](../../../packages/agent/src/tools/patch/index.ts#L226) · [Model description](../../../packages/agent/src/tools/patch/index.ts#L231) · [Declared input](../../../packages/agent/src/tools/patch/index.ts#L233) · [Execution entry](../../../packages/agent/src/tools/patch/index.ts#L294) · [Structured output schema](../../../packages/agent/src/tools/patch/index.ts#L210) · [Policy](../../../packages/agent/src/tools/patch/index.ts#L255) · [Effect](../../../packages/agent/src/tools/patch/index.ts#L198)

> The `apply_patch` tool can be used to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.

Input — fields `input`.

Registration — exposure `core` · declaration `customGrammar ? "custom" : "function"` · concurrency `sequential` · replay `idempotent` · bound `{ inlineTokens: agentDefaults.outputTokens.inline, shape: "none" }` · untrusted `false` · [Interrupted guidance](../../../packages/agent/src/tools/patch/index.ts#L227).

Freeform Lark or closed function input, same patch parser and execution. Parse add/update/delete/move and EOF/context, resolve canonical keys before acquiring locks and detect path changes after acquisition. Check worker claims and prior read hashes; plan against before/after images, persist plan immediately, checkpoint destructive changes and apply only if each path is at before or after. A partial failure writes rollback intent immediately without the cancelled signal, reverses eligible images/directories and refuses to overwrite an unrelated later edit. Report file summaries, diagnostics/checks and changed paths. Inline budget 8,000 tokens; recovery guidance asks the model to read affected paths before retrying.

### Coordination and helper lifecycle

#### `await`

[src/tools/coordination/await.ts · awaitTool](../../../packages/agent/src/tools/coordination/await.ts#L205) · [Model description](../../../packages/agent/src/tools/coordination/await.ts#L208) · [Declared input](../../../packages/agent/src/tools/coordination/await.ts#L210) · [Execution entry](../../../packages/agent/src/tools/coordination/await.ts#L232)

> Sleeps without using resources until started targets (exec sessions, helpers, wait:false questions) finish, timeout passes, or a new message arrives. Use only when blocked on the result; returns outcomes or an invalid-target error.

Input — fields `targets`, `mode`, `timeout_s`.

Registration — replay `read`.

Deduplicate target IDs and memoize an absolute deadline, default 600 s and max 86,400 s. Resolve exec, agent, question and registered types with any/all semantics; empty waits are timers/messages. Check queued input when binding signals to avoid losing a wake. Helper waits use a durable observer task with allSettled; other waits sleep with signals and deadline checkpoint. Clear binding on terminal wake or cancellation. Invalid/missing/interrupted paths have explicit distinct replies.

#### `update_plan`

[src/tools/coordination/plan.ts · updatePlan](../../../packages/agent/src/tools/coordination/plan.ts#L44) · [Model description](../../../packages/agent/src/tools/coordination/plan.ts#L46) · [Declared input](../../../packages/agent/src/tools/coordination/plan.ts#L48) · [Execution entry](../../../packages/agent/src/tools/coordination/plan.ts#L57)

> Replaces the owner-visible task plan when tracking 3+ step work; send all steps each time with at most one in_progress and reconcile before finishing. Returns the updated summary or an invalid-plan error.

Input — fields `explanation`, `plan`.

Registration — replay `idempotent`.

Replaces the ordered plan (up to 50 steps), with a maximum of one in_progress. Uses a task receipt, validates status/step content, updates the plan and todos through the transactional conversation path, and reports validation failures as invalid_arguments.

#### `request_user_input`

[src/tools/coordination/questions.ts · requestUserInput](../../../packages/agent/src/tools/coordination/questions.ts#L177) · [Model description](../../../packages/agent/src/tools/coordination/questions.ts#L179) · [Declared input](../../../packages/agent/src/tools/coordination/questions.ts#L182) · [Execution entry](../../../packages/agent/src/tools/coordination/questions.ts#L183)

> Asks 1-4 questions when owner input is needed and returns answers; use wait: false to continue. Invalid forms return an error without sending.

Input — Schema `questionSchema` · [`questionSchema`](../../../packages/agent/src/tools/coordination/question-schema.ts#L2).

Registration — replay `keyed` · [Signature references](../../../packages/agent/src/tools/coordination/questions.ts#L178).

Requires a memoized effect key before opening a typed interaction. Normalize and validate one to four questions, unique choices, custom/free choice and defaults against audience. Top-level questions (required), context ≤600, wait defaults true and urgency blocking/soon/whenever. The nested id is snake_case ≤40, header ≤12, question ≤400, 2–4 choices (labels ≤48, descriptions ≤200), preview content ≤6,000 and placeholder ≤80. Keep all schema versus runtime-validation differences. Invalid forms send nothing. Reuse checkpointed or resolved interactions; blocking waits return a park, wait:false returns an accepted question ID, and cancellation closes the recovered interaction ID. Answer result/notice preserve accepted, answered and terminal outcomes, selected labels and optional text. Interaction conflict keeps refusal code and next instruction. Routing can use standing decisions or surface/channel delivery.

#### `submit_plan`

[src/tools/coordination/submit-plan.ts · submitPlan](../../../packages/agent/src/tools/coordination/submit-plan.ts#L50) · [Model description](../../../packages/agent/src/tools/coordination/submit-plan.ts#L53) · [Declared input](../../../packages/agent/src/tools/coordination/submit-plan.ts#L55) · [Execution entry](../../../packages/agent/src/tools/coordination/submit-plan.ts#L76)

> Submits a proposal for owner review in plan mode. Include the complete Markdown proposal and the steps that will become todos when the owner starts work. It returns the reviewed revision, the owner's decision and any feedback. Invalid proposals return an error before review.

Input — fields `title`, `markdown`, `summary`, `assumptions`, `steps`.

Registration — exposure `deferred` · replay `keyed`.

Reject whitespace-only proposal values. Plan mode is required; assign the next revision and record the full proposal once per task, remembering a superseded interaction. Review may park. Translate approved, returned-for-changes, discarded, dismissed, superseded, withdrawn and cancelled separately; preserve Markdown, revision and feedback. Settlement owns activation of proposed steps and cancellation closes the interaction.

#### `send_input`

[src/tools/helpers/input.ts · send](../../../packages/agent/src/tools/helpers/input.ts#L19) · [Model description](../../../packages/agent/src/tools/helpers/input.ts#L21) · [Declared input](../../../packages/agent/src/tools/helpers/input.ts#L23) · [Execution entry](../../../packages/agent/src/tools/helpers/input.ts#L34)

> Sends a message to a helper when steering or continuing it (queued unless interrupt is true). Returns status or a missing-helper error.

Input — fields `target`, `message`, `interrupt`.

Resolve helper target and enforce parent ownership, record a stable operation, admit a message to the child, and distinguish normal continuation from interrupt. Send results and recovery use the helper operation record; archived, unknown or unavailable targets return helper failure shapes. See helperInputs and state.ts:admitInput for exact fencing.

#### `close_agent`

[src/tools/helpers/input.ts · close](../../../packages/agent/src/tools/helpers/input.ts#L110) · [Model description](../../../packages/agent/src/tools/helpers/input.ts#L111) · [Declared input](../../../packages/agent/src/tools/helpers/input.ts#L113) · [Execution entry](../../../packages/agent/src/tools/helpers/input.ts#L115)

> Stops and closes an open or finished helper when no longer needed. Returns confirmation or a missing-helper error.

Input — fields `target`.

Resolve helper handle, record close operation, interrupt/archive the child and update the parent relationship/waiters using the helper journal. Preserve the user-visible distinction between missing target, already closed and interruption. See helperInputs:close and archiveHelpers.

#### `spawn_agent`

[src/tools/helpers/spawn.ts · spawnAgent](../../../packages/agent/src/tools/helpers/spawn.ts#L59) · [Model description](../../../packages/agent/src/tools/helpers/spawn.ts#L62) · [Declared input](../../../packages/agent/src/tools/helpers/spawn.ts#L17) · [Execution entry](../../../packages/agent/src/tools/helpers/spawn.ts#L64)

> Starts a short-lived helper for one bounded assignment when parallel work, explicit delegation, or wide reading is needed. Include goal, exclusions, scope, verification, and expected output; results arrive automatically, so continue working. Reports invalid path or naming errors.

Input — Schema `parameters` · fields `message`, `task_name`, `agent_type`, `write_paths`, `fork_context`, `model_class`.

Default explorer with stable task/call-derived name. Workers require write_paths; only workers can supply them. Reject recursion, archived parent, duplicate name and overlapping worker ownership. Child only gets its shape-specific resident set, optionally exec if the parent has it; utility parent remains utility. Freeze prompt/model/thinking and child mount, use a durable started signal and reporter, and fork at the calling assistant only where requested and permitted (reviewer/verifier excluded). Completion arrives automatically, with lineage, report cap and usage aggregation.

### Settings and source control

#### `access_set`

[src/registry/settings/index.ts · access](../../../packages/agent/src/registry/settings/index.ts#L151) · [Model description](../../../packages/agent/src/registry/settings/index.ts#L153) · [Declared input](../../../packages/agent/src/registry/settings/index.ts#L155) · [Execution entry](../../../packages/agent/src/registry/settings/index.ts#L158) · [Policy](../../../packages/agent/src/registry/settings/index.ts#L92) · [Effect](../../../packages/agent/src/registry/settings/index.ts#L82)

> Changes working access when a command, run or thread needs a different environment. Returns the applied level or an error if the owner fixed it.

Input — Schema `accessParameters` · [`accessParameters`](../../../packages/agent/src/registry/settings/parameters.ts#L46).

Registration — exposure `exposure("access_set")`.

Require active run and nonblank reason plus level/additions; added root paths must be absolute. This tool applies run/thread scope. A command scope fails with guidance to pass needs to exec_command. Barrier before invoking changeAccess, returns applied setting or refusal code. Preserve next instructions when the call cannot change access.

#### `preauth_set`

[src/registry/settings/index.ts · preauth](../../../packages/agent/src/registry/settings/index.ts#L206) · [Model description](../../../packages/agent/src/registry/settings/index.ts#L208) · [Declared input](../../../packages/agent/src/registry/settings/index.ts#L210) · [Execution entry](../../../packages/agent/src/registry/settings/index.ts#L213) · [Policy](../../../packages/agent/src/registry/settings/index.ts#L211) · [Effect](../../../packages/agent/src/registry/settings/index.ts#L212)

> Records a preauthorisation when the owner requests it. Cite their entry and terms. Returns its revision or an authorisation error.

Input — Schema `preauthParameters` · [`preauthParameters`](../../../packages/agent/src/registry/settings/parameters.ts#L87).

Registration — exposure `exposure("preauth_set")`.

Records owner-requested preauthorization through the optional settings port, with kind-specific shape and a verified owner run-start entry. Keep route/effect classification, authority and exact handling of each preapproval field in createAgentSettingsTools and parameters.ts.

#### `rules_set`

[src/registry/settings/index.ts · rule](../../../packages/agent/src/registry/settings/index.ts#L241) · [Model description](../../../packages/agent/src/registry/settings/index.ts#L243) · [Declared input](../../../packages/agent/src/registry/settings/index.ts#L245) · [Execution entry](../../../packages/agent/src/registry/settings/index.ts#L248) · [Policy](../../../packages/agent/src/registry/settings/index.ts#L116) · [Effect](../../../packages/agent/src/registry/settings/index.ts#L107)

> Edits a rule when the owner requests a change. Returns the change or a refusal reason.

Input — Schema `ruleParameters` · [`ruleParameters`](../../../packages/agent/src/registry/settings/parameters.ts#L169).

Registration — exposure `exposure("rules_set")`.

Updates thread rule selection through the settings port. Preserve request identity, fallback/error wording and owner-configured boundaries.

#### `action_run`

[src/scm/actions.ts · workspaceActionTools](../../../packages/agent/src/scm/actions.ts#L93) · [Model description](../../../packages/agent/src/scm/actions.ts#L94) · [Declared input](../../../packages/agent/src/scm/actions.ts#L35) · [Execution entry](../../../packages/agent/src/scm/actions.ts#L97)

> Starts a configured workspace task or service. Use it to run a named action from the workspace configuration. Returns a durable handle for its status and logs; an unknown action name fails.

Input — Schema `actionNames` · fields `name`.

Launch only a name configured in the resolved workspace setup, returning the action handle/state. Idempotent shell effect: stable key from effectKey or workspace.action/conversation/task/call, with explicit interruption error and guidance to read journal.

#### `action_stop`

[src/scm/actions.ts · workspaceActionTools](../../../packages/agent/src/scm/actions.ts#L101) · [Model description](../../../packages/agent/src/scm/actions.ts#L102) · [Declared input](../../../packages/agent/src/scm/actions.ts#L36) · [Execution entry](../../../packages/agent/src/scm/actions.ts#L105)

> Stops the process group of a workspace action by its handle. Use it when a running action is no longer needed. Returns its final state; an unknown handle fails.

Input — Schema `actionHandle` · fields `handle`.

Stop the action process group by handle through the same idempotent journalled effect as action_run. Return final state or unknown-handle failure.

#### `action_logs`

[src/scm/actions.ts · workspaceActionTools](../../../packages/agent/src/scm/actions.ts#L113) · [Model description](../../../packages/agent/src/scm/actions.ts#L114) · [Declared input](../../../packages/agent/src/scm/actions.ts#L36) · [Execution entry](../../../packages/agent/src/scm/actions.ts#L117)

> Reads the current state and recent output of a workspace action. Use it after action_run to follow a task or service. Returns the state and output; an unknown handle fails.

Input — Schema `actionHandle` · fields `handle`.

Registration — namespace `source_control` · exposure `deferred` · replay `read` · untrusted `true`.

Read output with the supplied action handle through the same bound host; preserve log receipt, truncation and error mapping.

#### `code_intel`

[src/scm/code-intel.ts · codeIntelTool](../../../packages/agent/src/scm/code-intel.ts#L31) · [Model description](../../../packages/agent/src/scm/code-intel.ts#L36) · [Declared input](../../../packages/agent/src/scm/code-intel.ts#L5) · [Execution entry](../../../packages/agent/src/scm/code-intel.ts#L39)

> Queries the configured language server for definitions, references, document symbols, or a rename edit across the checkout. Positions use one-based lines and columns. Returns the locations, symbols or edit; a missing language server or invalid position fails.

Input — Schema `parameters` · fields `operation`, `path`, `line`, `column`, `new_name`.

Registration — namespace `source_control` · exposure `deferred` · replay `read` · untrusted `true`.

Uses a configured language-server port for definition, references, symbols and rename with repository-relative path, optional 1-based line and UTF-16 column, and optional new_name. Preserve bound checkout requirement, server unavailability and result shape from codeIntelTool.

#### `workspace_handoff`

[src/scm/handoff.ts · workspaceHandoffTool](../../../packages/agent/src/scm/handoff.ts#L35) · [Model description](../../../packages/agent/src/scm/handoff.ts#L39) · [Declared input](../../../packages/agent/src/scm/handoff.ts#L45) · [Execution entry](../../../packages/agent/src/scm/handoff.ts#L54) · [Policy](../../../packages/agent/src/scm/handoff.ts#L48) · [Effect](../../../packages/agent/src/scm/handoff.ts#L47)

> Moves this thread and its current edits from a shared checkout to a private worktree. Use it last in your turn so the next turn opens the new checkout. Returns the new checkout; a thread without a shared checkout fails.

Registration — namespace `source_control` · exposure `deferred` · declaration `function` · concurrency `sequential` · replay `keyed` · bound `{ inlineTokens: 512, shape: "head" }` · untrusted `true` · prepared `true`.

Moves a shared checkout and defined edits into a private worktree through a keyed prepared handoff port. Empty input. Binds conversation, binding and predecessor root; translates not_shared, binding_changed, unborn, unmerged_index, incomplete_snapshot, dirty_submodules and unavailable into conflict output. Success returns redacted checkout, binding and head; use it last so the next turn opens the new checkout.

#### `workspace_status`

[src/scm/inspection.ts · createWorkspaceInspectionTools](../../../packages/agent/src/scm/inspection.ts#L322) · [Model description](../../../packages/agent/src/scm/inspection.ts#L323) · [Declared input](../../../packages/agent/src/scm/inspection.ts#L325) · [Execution entry](../../../packages/agent/src/scm/inspection.ts#L336)

> Checks repository status before publishing. Returns branch, files, reviews, setup and services or a binding error.

Input — fields `binding`.

Read bound (optional binding override) status: branch/head/base, ahead/behind, tracked and untracked change counts, setup and linked change requests. Keeps missing binding and host failure shapes distinct.

#### `workspace_diff`

[src/scm/inspection.ts · createWorkspaceInspectionTools](../../../packages/agent/src/scm/inspection.ts#L347) · [Model description](../../../packages/agent/src/scm/inspection.ts#L348) · [Declared input](../../../packages/agent/src/scm/inspection.ts#L28) · [Execution entry](../../../packages/agent/src/scm/inspection.ts#L352)

> Inspects changes before publishing. Returns a patch, statistics, or a binding or revision error.

Input — Schema `diffArgs` · fields `scope`, `paths`, `stat_only`.

Registration — bound `{ ...common.bound, shape: "head_tail" }`.

Closed diffArgs chooses comparison, paths and stat against the current binding. Canonicalize and validate path selectors, pass literal paths after --, support untracked files in working-tree comparison and branch, last-run or explicit-commit comparisons, preserve base/head selection, cap output and report no output/missing binding appropriately.

#### `publish`

[src/scm/publish.ts · createPublishTool](../../../packages/agent/src/scm/publish.ts#L404) · [Model description](../../../packages/agent/src/scm/publish.ts#L413) · [Declared input](../../../packages/agent/src/scm/publish.ts#L14) · [Execution entry](../../../packages/agent/src/scm/publish.ts#L437) · [Policy](../../../packages/agent/src/scm/publish.ts#L417) · [Effect](../../../packages/agent/src/scm/publish.ts#L416)

> Commits and publishes changes per workspace context (use instead of git push) with a reviewer-ready commit message. Returns per-step status and PR URL, or stops on error reporting branch state.

Input — Schema `parameters` · fields `step`, `message`, `paths`, `title`, `body`, `draft`, `review_response`, `skip_checks`.

Registration — namespace `source_control` · exposure `resident ? "resident" : "deferred"` · declaration `function` · concurrency `sequential` · replay `keyed` · bound `{ inlineTokens: 2000, shape: "head_tail" }` · untrusted `true` · prepared `true`.

Prepare immutable target/tree and publication fact plan, then run stages through keyed/reconciled effects. Target visibility and direct default policies drive effect/hold decisions. Return every stage fact and keep interrupted/unknown/base-moved outcomes distinct from proved failure and success. Refer to publication state machine below.

#### `change_request_read`

[src/scm/request-read.ts · readRequestTool](../../../packages/agent/src/scm/request-read.ts#L266) · [Model description](../../../packages/agent/src/scm/request-read.ts#L271) · [Declared input](../../../packages/agent/src/scm/request-read.ts#L273) · [Execution entry](../../../packages/agent/src/scm/request-read.ts#L284)

> Read the linked change request, its failing check output and review discussions. Use it when a check fails or a review asks for changes, and supply a URL to read a different request in the same repository. A thread without a linked request fails.

Input — fields `url`.

Registration — namespace `source_control` · exposure `deferred` · replay `read` · untrusted `true`.

Resolve linked or explicitly provided URL against bound repository. Read PR/MR state, revisions, check/review facts, unresolved remarks and linked context through the configured forge; paginate GitHub GraphQL review threads with the head/revision checks and keep failures separate from unavailable binding.

#### `change_request_comment`

[src/scm/request-writers.ts · writer](../../../packages/agent/src/scm/request-writers.ts#L427) · [`changeRequestWriters`](../../../packages/agent/src/scm/request-writers.ts#L277) · [Model description](../../../packages/agent/src/scm/request-writers.ts#L429) · [Declared input](../../../packages/agent/src/scm/request-writers.ts#L16) · [Execution entry](../../../packages/agent/src/scm/request-writers.ts#L431)

> Post a comment via Hudson, reply to a review, or resolve a discussion.

Input — Schema `comment` · fields `url`, `body`, `thread`, `reply_to`, `resolve`.

Registration — deferred, sequential, unrepeatable, prepared source_control via [`changeRequestWriters`](../../../packages/agent/src/scm/request-writers.ts#L277).

Prepared unrepeatable C1 private/C2 public operation. Can append a via Hudson comment, reply to an inline review or resolve/unresolve a discussion. Reject invalid argument combinations and out-of-request GitHub review thread IDs. Revalidate binding/repository/mode/visibility before sending. Forge errors that may have written settle unknown; output bound 2,000 head tokens.

#### `change_request_update`

[src/scm/request-writers.ts · writer](../../../packages/agent/src/scm/request-writers.ts#L433) · [`changeRequestWriters`](../../../packages/agent/src/scm/request-writers.ts#L277) · [Model description](../../../packages/agent/src/scm/request-writers.ts#L435) · [Declared input](../../../packages/agent/src/scm/request-writers.ts#L26) · [Execution entry](../../../packages/agent/src/scm/request-writers.ts#L437)

> Update the title, body, labels, requested reviewers or readiness.

Input — Schema `update` · fields `url`, `title`, `body`, `ready`, `reviewers`, `labels`.

Registration — deferred, sequential, unrepeatable, prepared source_control via [`changeRequestWriters`](../../../packages/agent/src/scm/request-writers.ts#L277).

Same prepared effect, revalidation and cap as comment. GitHub title/body mutation, labels replacement, nonempty reviewer request and GraphQL ready/draft toggle; GitLab resolves usernames and updates MR fields. Reject no-op input; mixed provider writes can settle unknown rather than silently retry.

#### `change_request_merge`

[src/scm/request-writers.ts · writer](../../../packages/agent/src/scm/request-writers.ts#L439) · [`changeRequestWriters`](../../../packages/agent/src/scm/request-writers.ts#L277) · [Model description](../../../packages/agent/src/scm/request-writers.ts#L441) · [Declared input](../../../packages/agent/src/scm/request-writers.ts#L37) · [Execution entry](../../../packages/agent/src/scm/request-writers.ts#L443)

> Enable auto-merge or merge the specified change request immediately.

Input — Schema `merge` · fields `url`, `method`, `auto`.

Registration — deferred, sequential, unrepeatable, prepared source_control via [`changeRequestWriters`](../../../packages/agent/src/scm/request-writers.ts#L277).

Same prepared effect, revalidation and cap as comment. Merge methods squash/merge/rebase and optional auto-merge map to provider capabilities; use current provider request facts and head binding. Preserve provider refusal versus reconciliation-required outcomes.

#### `workspace_sync`

[src/scm/sync.ts · workspaceSyncTool](../../../packages/agent/src/scm/sync.ts#L39) · [Model description](../../../packages/agent/src/scm/sync.ts#L43) · [Declared input](../../../packages/agent/src/scm/sync.ts#L13) · [Execution entry](../../../packages/agent/src/scm/sync.ts#L68) · [Policy](../../../packages/agent/src/scm/sync.ts#L52) · [Effect](../../../packages/agent/src/scm/sync.ts#L51)

> Fetches the configured base branch and rebases or merges it into this checkout. Use it before publishing when the base has moved. Returns the new head and names files with unresolved conflicts; a checkout with no repository binding fails.

Input — Schema `parameters` · fields `strategy`.

Registration — namespace `source_control` · exposure `deferred` · declaration `function` · concurrency `sequential` · replay `unrepeatable` · bound `{ inlineTokens: 2000, shape: "head" }` · untrusted `true` · prepared `true`.

Prepared unrepeatable shell effect fetches the configured base and applies rebase or merge through the bound checkout. Returns new head/base or unresolved conflicts. The prepared target is checked again before mutation; unknown outcomes require reconciliation.

#### `watch_change_request`

[src/scm/watch-tool.ts · createWatchTool](../../../packages/agent/src/scm/watch-tool.ts#L22) · [Model description](../../../packages/agent/src/scm/watch-tool.ts#L24) · [Declared input](../../../packages/agent/src/scm/watch-tool.ts#L26) · [Execution entry](../../../packages/agent/src/scm/watch-tool.ts#L37)

> Toggles change-request watching (wakes once on check failure, conflict, or review comment). End your run after enabling; returns watch state or a missing-PR error.

Input — fields `url`, `on`.

Registration — namespace `source_control` · exposure `resident ? "resident" : "deferred"` · replay `idempotent`.

Resolve explicit URL or latest linked request, then durably toggle watching using an operation key. Distinguish missing/foreign target from a disabled or enabled watch; no provider write. The owner sees aggregated review/check updates from watch delivery, not from polling this tool.

### Search, history and presentation

#### `history_search`

[src/tools/discovery/builtins.ts · historySearch](../../../packages/agent/src/tools/discovery/builtins.ts#L70) · [Model description](../../../packages/agent/src/tools/discovery/builtins.ts#L72) · [Declared input](../../../packages/agent/src/tools/discovery/builtins.ts#L74) · [Execution entry](../../../packages/agent/src/tools/discovery/builtins.ts#L89) · [Structured output schema](../../../packages/agent/src/tools/discovery/builtins.ts#L41)

> Searches this conversation's recorded history for text. Use it to recover earlier details after compaction. Returns entry numbers and matching excerpts, or an empty result for no matches. An empty query returns an error.

Input — fields `query`, `limit`.

Registration — namespace `history`.

Read current conversation history and return entry references and excerpts, with an optional match count default 20, range 1–100. Its body, structuredOutput and traversal are the historySearch executable.

#### `history_read`

[src/tools/discovery/builtins.ts · historyRead](../../../packages/agent/src/tools/discovery/builtins.ts#L126) · [Model description](../../../packages/agent/src/tools/discovery/builtins.ts#L128) · [Declared input](../../../packages/agent/src/tools/discovery/builtins.ts#L130) · [Execution entry](../../../packages/agent/src/tools/discovery/builtins.ts#L150)

> Reads a numbered entry from this conversation's recorded history. Use it to inspect a match from history_search. Returns that entry and the requested neighbours, or an error if the entry is missing.

Input — fields `entry`, `before`, `after`.

Registration — namespace `history`.

Return an exact entry and optional prior/following windows of 0–100, retaining durable entry identifiers and role-specific formatting. Missing entries use the tool's own unavailable/not-found response.

#### `context_checkpoint`

[src/tools/discovery/builtins.ts · checkpoint](../../../packages/agent/src/tools/discovery/builtins.ts#L182) · [Model description](../../../packages/agent/src/tools/discovery/builtins.ts#L184) · [Declared input](../../../packages/agent/src/tools/discovery/builtins.ts#L186) · [Execution entry](../../../packages/agent/src/tools/discovery/builtins.ts#L192)

> Hands off the conversation to fresh context with your summary. Use this after completing one assignment and before starting the next. Returns a handoff confirmation or an error if the summary is empty.

Input — fields `summary`.

Registration — namespace `history` · replay `idempotent`.

Write the caller's nonempty handoff summary into the context checkpoint mechanism and request compaction. Preserve the checkpoint label and control output used by the next epoch.

#### `list_files`

[src/tools/discovery/builtins.ts · listFiles](../../../packages/agent/src/tools/discovery/builtins.ts#L205) · [Model description](../../../packages/agent/src/tools/discovery/builtins.ts#L207) · [Declared input](../../../packages/agent/src/tools/discovery/builtins.ts#L209) · [Execution entry](../../../packages/agent/src/tools/discovery/builtins.ts#L231) · [Structured output schema](../../../packages/agent/src/tools/discovery/builtins.ts#L50)

> Lists files under a directory as relative paths, respecting .gitignore, like rg --files. Use it to see a project's layout or to find files by name with a glob. Returns at most 500 paths with a count of the rest, and says what it skipped.

Input — fields `path`, `glob`, `max_depth`, `hidden`, `limit`.

Registration — namespace `files` · untrusted `true`.

List paths from thread working directory or explicit path with glob, depth, hidden and count controls (default 500). Preserve host/guest file handling and ignore behavior, limit and structured result flags.

#### `compare_paths`

[src/tools/discovery/builtins.ts · comparePaths](../../../packages/agent/src/tools/discovery/builtins.ts#L378) · [Model description](../../../packages/agent/src/tools/discovery/builtins.ts#L380) · [Declared input](../../../packages/agent/src/tools/discovery/builtins.ts#L382) · [Execution entry](../../../packages/agent/src/tools/discovery/builtins.ts#L397) · [Structured output schema](../../../packages/agent/src/tools/discovery/builtins.ts#L59)

> Compares two files or directory trees when you need to inspect differences. Returns a unified diff or reports that the paths are identical. An unavailable environment or unreadable path returns an error.

Input — fields `left`, `right`.

Registration — namespace `files` · untrusted `true`.

Compare files or directories, with separate type/missing checks and local/guest behavior. Preserve relative labels and comparison output caps in comparePaths.

#### `call_tool`

[src/tools/discovery/fallback.ts · fallbackCaller](../../../packages/agent/src/tools/discovery/fallback.ts#L68) · [Model description](../../../packages/agent/src/tools/discovery/fallback.ts#L71) · [Declared input](../../../packages/agent/src/tools/discovery/fallback.ts#L72) · [Execution entry](../../../packages/agent/src/tools/discovery/fallback.ts#L85)

> Calls a tool after tool_search. Returns its result or an error.

Input — fields `name`, `arguments`.

Registration — exposure `resident` · replay `idempotent`.

Broker fallback only. Reject names outside the selected catalogue, require the current catalogue visibility, and run the actual named tool through nested Pi execution with its pinned schema and policy. Preserve multi-part content, errors, diagnostics and details via nestedBody/nested-result. No bypass of held effects.

#### `tool_search`

[src/tools/discovery/index.ts · search](../../../packages/agent/src/tools/discovery/index.ts#L879) · [Model description](../../../packages/agent/src/tools/discovery/index.ts#L150) · [Declared input](../../../packages/agent/src/tools/discovery/index.ts#L883) · [Execution entry](../../../packages/agent/src/tools/discovery/index.ts#L900)

> Finds and loads unloaded tools, skills, team members, and services for the rest of this conversation when a needed capability is not mounted. Query one capability with keywords (service action object), "select:a,b" for exact names, or "+word" for required name matches. Returns loaded tools, skills, team, or setup steps; if no match exists, report the capability as unavailable.

Input — fields `query`, `limit`.

Registration — exposure `core` · replay `idempotent`.

Keywords, exact select: list or +required terms. Default 8, max 20. Native route persists and exposes only actually added declarations; outputs existing names and capped previews separately and requests compaction on epoch quota (64 functions/40,000 tokens; 4,000 result characters). Broker route writes a schema receipt and only pins cards whose schema fits. Both preserve publisher instructions once, append a redacted search event and mount selected native/script/MCP bindings on replay.

#### `load_skill`

[src/tools/discovery/index.ts · load](../../../packages/agent/src/tools/discovery/index.ts#L909) · [Model description](../../../packages/agent/src/tools/discovery/index.ts#L913) · [Declared input](../../../packages/agent/src/tools/discovery/index.ts#L915) · [Execution entry](../../../packages/agent/src/tools/discovery/index.ts#L933)

> Loads a skill's instructions or a supporting relative file when a skill applies, using its exact name from Available skills or tool_search. Returns the skill text or a missing-skill error.

Input — fields `name`, `file`, `args`.

Registration — exposure `core` · replay `read` · bound `{ shape: "head", inlineTokens: agentDefaults.skills.maxTokens }`.

Uses exact scoped visible name and pinned revision; optional relative file and $ARGUMENTS, with source boundaries and asset references. Skill commands, script declarations, durable load receipts, missing/read/unavailable branches and redo semantics are in tools/discovery/index.ts and skills.ts:skillResult.

#### `html_render`

[src/tools/discovery/presentation.ts · htmlRenderTool](../../../packages/agent/src/tools/discovery/presentation.ts#L59) · [Model description](../../../packages/agent/src/tools/discovery/presentation.ts#L61) · [Declared input](../../../packages/agent/src/tools/discovery/presentation.ts#L63) · [Execution entry](../../../packages/agent/src/tools/discovery/presentation.ts#L86) · [Structured output schema](../../../packages/agent/src/tools/discovery/presentation.ts#L35)

> Renders a self-contained HTML diagram, chart, or visual preview inline inside a sandboxed conversation frame. Use this for bespoke SVG diagrams, Canvas plots, or custom HTML visual mockups. Returns the rendered title and clamped height. Fails with invalid_arguments if title or html is empty, or with limit if html exceeds 2 MiB.

Input — fields `title`, `html`, `height`.

Registration — namespace `presentation`.

Self-contained document/fragment up to 2 MiB, title ≤160, clamped height 80–2,000 px default 360. Returns details.htmlRender with title/HTML/height and structured rendered/title/height fields, plus a text header. Invalid contents have explicit diagnostics.

#### `ui_render`

[src/tools/discovery/presentation.ts · uiRenderTool](../../../packages/agent/src/tools/discovery/presentation.ts#L129) · [Model description](../../../packages/agent/src/tools/discovery/presentation.ts#L131) · [Declared input](../../../packages/agent/src/tools/discovery/presentation.ts#L133) · [Execution entry](../../../packages/agent/src/tools/discovery/presentation.ts#L153) · [Structured output schema](../../../packages/agent/src/tools/discovery/presentation.ts#L117)

> Renders a declarative rich UI view inline using Hudson's native theme-synced design-system components. Use this when presenting KPI metrics, sortable tables, charts, cards, tabs, accordions, alerts, code snippets, or interactive forms with a plain-text summary for channels and CLI fallbacks. Returns the rendered title, summary, and element count. Fails with invalid_arguments if the spec JSON, component names, or actions are invalid, or with limit if the spec exceeds 512 KiB.

Input — fields `title`, `summary`, `spec`.

Registration — namespace `presentation`.

Validates the Hudson UI spec JSON (up to 512 KiB) and returns a structured UI view with the plain-text fallback summary (up to 4,000 chars) and accessible title (up to 160). Exact declarative schema and error mapping are in uiRenderTool.

#### `suggest_replies`

[src/tools/discovery/presentation.ts · suggestRepliesTool](../../../packages/agent/src/tools/discovery/presentation.ts#L213) · [Model description](../../../packages/agent/src/tools/discovery/presentation.ts#L215) · [Declared input](../../../packages/agent/src/tools/discovery/presentation.ts#L217) · [Execution entry](../../../packages/agent/src/tools/discovery/presentation.ts#L242) · [Structured output schema](../../../packages/agent/src/tools/discovery/presentation.ts#L203)

> Presents one to three lightweight tap-to-reply option chips beneath the response. Use this when a reply naturally invites quick follow-up choices without blocking the conversation. Returns the rendered reply options. Fails with invalid_arguments if options are empty, duplicated, over 80 characters, or generic catchall filler.

Input — fields `options`, `prompt`.

Registration — namespace `presentation`.

Emit the validated one-to-three distinct labels and optional accessible prompt as suggestion metadata, with the protocol constants and normalization preserving exact accept/reject behavior.

### Connectors, secrets, web and browser

The browser operation table in [`browserToolsLayer`](../../../packages/agent/src/tools/browser-tools.ts#L92) is deferred, sequential, untrusted and uses references for the whole argument. The adapter declares C1/owner/named/browser for writes and A2 for reads. Safe/unsafe replay is per operation and independent of that write flag. Writes persist effect evidence only on success outside a hold; all use a thread/conversation/task/call-derived ID except the read-only status request. Broker failure becomes error text, noncompleted state is an error payload, completed state preserves text, structured details and image bytes. Guarded calls preserve partial content and approval cues through [`runBrowserTool`](../../../packages/agent/src/tools/browser-guard.ts#L391). Caps and timeout fields come from the operation schema and broker result contract, with any outer bounding applied by the result hook. Execution links below identify direct versus guarded operations. Browser batch, session, credential, payment, and website wrappers each have separate registration and policy.

#### `browser_pay`

[src/tools/browser-pay.ts · browserPayTool](../../../packages/agent/src/tools/browser-pay.ts#L458) · [Model description](../../../packages/agent/src/tools/browser-pay.ts#L462) · [Declared input](../../../packages/agent/src/tools/browser-pay.ts#L45) · [Execution entry](../../../packages/agent/src/tools/browser-pay.ts#L474) · [Policy](../../../packages/agent/src/tools/browser-pay.ts#L213) · [Effect](../../../packages/agent/src/tools/browser-pay.ts#L470)

> Pays for the checkout open in a browser tab under the owner's payment rule: it reads the merchant, items and total from the page, confirms with the owner unless a standing pre-authorisation covers it, re-checks the total, then pays with a Stripe Link virtual card, the card saved with the merchant, a 1Password or vault card filled without revealing it, or hands 3-D Secure and Apple Pay steps to the owner. Use it on the final review page of a purchase or a paid booking. Returns the order receipt with the card brand and last four digits, a held confirmation, or why nothing was charged.

Input — Schema `Unsafe<z.input<typeof browserPayInput>>({ ...browserPayInput.toJSONSchema({ io: "input" }), } as TSchema)` · fields `tab`, `target`, `session`, `rail`, `card`, `identity`, `expected_total_minor`, `expected_currency`.

Registration — namespace `browser` · exposure `deferred` · declaration `function` · concurrency `sequential` · replay `keyed` · bound `{ inlineTokens: 512, shape: "head" }` · untrusted `true` · prepared `true`.

Prepared keyed payment effect. Inspect checkout and capture expected merchant/amount/currency and evidence before presenting a policy hold; use immutable quote and selectors, derive submit/reconcile keys, parse completed/changed/failed/unknown outcomes and retain only reconciled evidence. Changed totals must not charge; uncertain outcomes are checked without a second submission. Exact receipt/recovery and screenshots are in browser-pay.ts.

#### `browser_login`

[src/tools/browser-secrets.ts · tool](../../../packages/agent/src/tools/browser-secrets.ts#L37) · [Model description](../../../packages/agent/src/tools/browser-secrets.ts#L38) · [Declared input](../../../packages/agent/src/tools/browser-secrets.ts#L10) · [Execution entry](../../../packages/agent/src/tools/browser-secrets.ts#L45)

Description expression `see linked model description`.

Input — Schema `fields.toJSONSchema({ io: "input" })` · fields `session`, `tab`, `target`, `origin`, `handle`.

Registration — deferred `true` · mode `sequential` · replay `unsafe`.

Fills a password from a stored handle into the owner-shared session through the credential broker path; the model sees only outcome. Owner/named browser effect and unsafe replay; exact origin/handle inputs in fields.

#### `browser_code`

[src/tools/browser-secrets.ts · tool](../../../packages/agent/src/tools/browser-secrets.ts#L37) · [Model description](../../../packages/agent/src/tools/browser-secrets.ts#L38) · [Declared input](../../../packages/agent/src/tools/browser-secrets.ts#L10) · [Execution entry](../../../packages/agent/src/tools/browser-secrets.ts#L45)

Description expression `see linked model description`.

Input — Schema `fields.toJSONSchema({ io: "input" })` · fields `session`, `tab`, `target`, `origin`, `handle`.

Registration — deferred `true` · mode `sequential` · replay `unsafe`.

Uses the same strict schema and broker wrapper for a one-time code, with the code-specific operation discriminant, effect wording and error handling.

#### `browser_sessions`

[src/tools/browser-sessions.ts · sessions](../../../packages/agent/src/tools/browser-sessions.ts#L17) · [Model description](../../../packages/agent/src/tools/browser-sessions.ts#L18) · [Declared input](../../../packages/agent/src/tools/browser-sessions.ts#L20) · [Execution entry](../../../packages/agent/src/tools/browser-sessions.ts#L24)

> Lists the open browser sessions shared with this thread. Use it before inspecting a named site. Returns the session name, profile and current page for each open session, or an error if the browser is unavailable.

Input — Schema `z.strictObject({}).toJSONSchema({ io: "input" })`.

Registration — deferred `true` · mode `parallel` · replay `safe`.

Reads thread-visible sessions through browser.sessions, returning JSON text or “No open browser sessions.” Empty strict input, safe/parallel replay. Session identity remains separate from individual browser tab IDs.

#### `browser_close`

[src/tools/browser-sessions.ts · close](../../../packages/agent/src/tools/browser-sessions.ts#L43) · [Model description](../../../packages/agent/src/tools/browser-sessions.ts#L44) · [Declared input](../../../packages/agent/src/tools/browser-sessions.ts#L9) · [Execution entry](../../../packages/agent/src/tools/browser-sessions.ts#L50)

> Closes a named browser session. Use it after finishing work on a site. Returns a confirmation if the session is closed and reports errors from the browser.

Input — Schema `closeFields.toJSONSchema({ io: "input" })` · fields `session`.

Registration — deferred `true` · mode `sequential` · replay `safe`.

Closes a named session through browser.close with stable call identity. Success is a text confirmation, failure is the broker error header.

#### `browser_execute`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L247) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L248) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L250) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L253)

> Executes multi-step Playwright-style JavaScript inside the browser QuickJS sandbox. Use it when chaining inspect, interact, and verify steps in one turn. Returns the script value, console logs, tab identifier, and screenshots, or reports runtime errors and pre-submit guard holds.

Input — Schema `executeSchema` · [Browser input `execute`](../../../packages/agent/src/tools/browser-schemas.ts#L82) · fields `code`, `tab`, `target`, `timeout_ms`.

Registration — replay `unsafe` · writes `true`.

Guarded browser dispatch and its held/failed/completed result path. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_navigate`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L279) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L280) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L282) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L285)

> Navigates an existing browser tab or opens a new tab at a URL. Use it when starting a browsing flow or moving back, forward, or reloading. Returns tab metadata, resolved URL, and title, or reports navigation and origin errors.

Input — Schema `navigateSchema` · [Browser input `navigate`](../../../packages/agent/src/tools/browser-schemas.ts#L93) · fields `url`, `action`, `waitUntil`, `timeout`, `referrer`, `ignoreCache`, `tab`, `group`, `allowedOrigins`, `readOnly`, `keepVisible`, `keepOpen`, `browser`, `newWindow`, `windowOf`, `target`.

Registration — replay `unsafe` · writes `true`.

Guarded browser dispatch and its held/failed/completed result path. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_snapshot`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L292) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L293) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L295) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L298)

> Captures a compact interactive accessibility outline of the current page with element references. Use it before clicking or filling controls to inspect labels and refs. Returns the snapshot tree text, or reports an error if the tab is unavailable.

Input — Schema `snapshotSchema` · [Browser input `snapshot`](../../../packages/agent/src/tools/browser-schemas.ts#L120) · fields `tab`, `within`, `interactive`, `compact`, `find`, `context`, `diff`, `delta`, `depth`, `maxItems`, `frames`, `mode`, `timeout`, `target`.

Registration — replay `safe` · writes `false`.

Direct browser.call dispatch with the named browser operation. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_click`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L305) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L306) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L308) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L311)

> Clicks an element by reference, selector, or viewport coordinates. Use it when activating links, buttons, or controls after inspecting a snapshot. Returns click aftermath and URL updates, or reports occlusion, guard holds, and missing-element errors.

Input — Schema `clickSchema` · [Browser input `click`](../../../packages/agent/src/tools/browser-schemas.ts#L136) · fields `tab`, `ref`, `selector`, `x`, `y`, `button`, `clickCount`, `modifiers`, `position`, `force`, `timeout`, `target`.

Registration — replay `unsafe` · writes `true`.

Guarded browser dispatch and its held/failed/completed result path. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_fill`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L318) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L319) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L321) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L324)

> Fills text fields, selects, or checkboxes in a browser tab with trusted input. Use it when entering form values or toggling controls in one call. Returns per-field confirmation and page changes, or reports actionability, guard holds, and validation errors.

Input — Schema `fillSchema` · [Browser input `fill`](../../../packages/agent/src/tools/browser-schemas.ts#L153) · fields `tab`, `ref`, `selector`, `value`, `checked`, `fields`, `submit`, `force`, `timeout`, `target`.

Registration — replay `unsafe` · writes `true`.

Guarded browser dispatch and its held/failed/completed result path. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_type`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L331) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L332) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L334) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L337)

> Types text character by character into the focused or targeted element. Use it when autocomplete widgets or key handlers require live key events. Returns character count and aftermath, or reports focus, guard holds, and missing-target errors.

Input — Schema `typeSchema` · [Browser input `type`](../../../packages/agent/src/tools/browser-schemas.ts#L168) · fields `tab`, `text`, `ref`, `selector`, `delay`, `submit`, `timeout`, `target`.

Registration — replay `unsafe` · writes `true`.

Guarded browser dispatch and its held/failed/completed result path. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_press`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L344) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L345) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L347) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L350)

> Presses a key or keyboard shortcut on the focused or targeted element. Use it to submit forms, navigate focus, or dismiss overlays. Returns pressed keys and page changes, or reports focus, guard holds, and invalid-key errors.

Input — Schema `pressSchema` · [Browser input `press`](../../../packages/agent/src/tools/browser-schemas.ts#L178) · fields `tab`, `key`, `ref`, `selector`, `count`, `timeout`, `target`.

Registration — replay `unsafe` · writes `true`.

Guarded browser dispatch and its held/failed/completed result path. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_select`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L357) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L358) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L360) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L363)

> Selects one or more options on a native select element by value, label, or index. Use it when choosing dropdown options on standard HTML forms. Returns selected options and page changes, or reports missing-option and element errors.

Input — Schema `selectSchema` · [Browser input `select`](../../../packages/agent/src/tools/browser-schemas.ts#L189) · fields `tab`, `values`, `ref`, `selector`, `by`, `timeout`, `target`.

Registration — replay `unsafe` · writes `true`.

Guarded browser dispatch and its held/failed/completed result path. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_hover`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L370) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L371) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L373) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L376)

> Moves the pointer over an element or coordinates to trigger hover menus or tooltips. Use it before taking a fresh snapshot of revealed controls. Returns hover target confirmation, or reports missing-element and timeout errors.

Input — Schema `hoverSchema` · [Browser input `hover`](../../../packages/agent/src/tools/browser-schemas.ts#L206) · fields `tab`, `ref`, `selector`, `x`, `y`, `position`, `force`, `timeout`, `target`.

Registration — replay `unsafe` · writes `true`.

Guarded browser dispatch and its held/failed/completed result path. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_drag`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L383) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L384) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L386) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L389)

> Drags from a source element or point to a destination element or point. Use it when reordering lists, moving sliders, or triggering HTML5 drag targets. Returns drag outcome and page changes, or reports missing-target and timeout errors.

Input — Schema `dragSchema` · [Browser input `drag`](../../../packages/agent/src/tools/browser-schemas.ts#L217) · fields `tab`, `from`, `to`, `steps`, `force`, `timeout`, `target`.

Registration — replay `unsafe` · writes `true`.

Guarded browser dispatch and its held/failed/completed result path. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_scroll`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L396) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L397) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L399) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L402)

> Scrolls the page or a scrollable container by pixel deltas, edge jump, or element alignment. Use it when revealing off-screen content or infinite lists. Returns updated scroll metrics, or reports missing-target and tab errors.

Input — Schema `scrollSchema` · [Browser input `scroll`](../../../packages/agent/src/tools/browser-schemas.ts#L226) · fields `tab`, `ref`, `selector`, `deltaX`, `deltaY`, `to`, `timeout`, `target`.

Registration — replay `unsafe` · writes `true`.

Guarded browser dispatch and its held/failed/completed result path. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_wait_for`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L409) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L410) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L412) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L415)

> Waits until text, URL, element state, or page load conditions are satisfied. Use it after actions that trigger asynchronous transitions or network updates. Returns wait status and elapsed milliseconds, or reports timeout errors.

Input — Schema `waitForSchema` · [Browser input `wait_for`](../../../packages/agent/src/tools/browser-schemas.ts#L239) · fields `tab`, `ref`, `selector`, `text`, `textGone`, `exact`, `url`, `urlRegex`, `state`, `load`, `ms`, `timeout`, `target`.

Registration — replay `unsafe` · writes `true`.

Guarded browser dispatch and its held/failed/completed result path. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_dialog`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L422) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L423) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L425) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L428)

> Inspects or answers an open JavaScript alert, confirm, or prompt dialog. Use it when a page action pauses on a browser dialog. Returns dialog state and handling outcome, or reports invalid action errors.

Input — Schema `dialogSchema` · [Browser input `dialog`](../../../packages/agent/src/tools/browser-schemas.ts#L260) · fields `tab`, `action`, `promptText`, `auto`, `target`.

Registration — replay `unsafe` · writes `true`.

Guarded browser dispatch and its held/failed/completed result path. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_upload`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L435) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L436) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L438) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L441)

> Attaches local or inline files to a file input or file chooser trigger without opening OS dialogs. Use it when submitting documents or images to web forms. Returns uploaded file details, or reports path, size limit, and element errors.

Input — Schema `uploadSchema` · [Browser input `upload`](../../../packages/agent/src/tools/browser-schemas.ts#L270) · fields `tab`, `files`, `ref`, `selector`, `timeout`, `target`.

Registration — replay `unsafe` · writes `true`.

Guarded browser dispatch and its held/failed/completed result path. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_eval`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L448) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L449) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L451) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L454)

> Evaluates JavaScript inside the browser page isolated or main world. Use it when reading DOM properties or computing values not exposed in snapshots. Returns the serialized result value, or reports script, guard hold, and timeout errors.

Input — Schema `evalSchema` · [Browser input `eval`](../../../packages/agent/src/tools/browser-schemas.ts#L284) · fields `tab`, `expression`, `ref`, `selector`, `argJson`, `world`, `frame`, `timeout`, `target`.

Registration — replay `unsafe` · writes `true`.

Guarded browser dispatch and its held/failed/completed result path. JSON string inputs are decoded by the wrapper and validated in the browser operation. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_screenshot`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L465) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L466) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L468) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L471)

> Captures a screenshot of the viewport, full page, element, or rectangle, optionally with interactive labels. Use it to inspect visual layout or save baseline PNGs. Returns the image or saved path metadata, or reports capture and path errors.

Input — Schema `screenshotSchema` · [Browser input `screenshot`](../../../packages/agent/src/tools/browser-schemas.ts#L295) · fields `tab`, `format`, `quality`, `fullPage`, `ref`, `selector`, `timeoutMs`, `clip`, `scale`, `labels`, `maxLabels`, `path`, `target`.

Registration — replay `safe` · writes `false`.

Direct browser.call dispatch with the named browser operation. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_screenshot_diff`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L478) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L479) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L481) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L484)

> Compares a fresh PNG screenshot of the tab against a saved baseline PNG image. Use it when verifying UI visual regressions or layout changes. Returns pixel difference counts and optional diff image, or reports baseline and dimension errors.

Input — Schema `screenshotDiffSchema` · [Browser input `screenshot_diff`](../../../packages/agent/src/tools/browser-schemas.ts#L310) · fields `tab`, `baseline`, `fullPage`, `ref`, `selector`, `timeoutMs`, `clip`, `scale`, `threshold`, `diffPath`, `currentPath`, `target`.

Registration — replay `safe` · writes `false`.

Direct browser.call dispatch with the named browser operation. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_pdf`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L491) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L492) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L494) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L497)

> Prints the current browser tab to a PDF file using browser print layout rules. Use it when exporting formatted web documents or receipts. Returns output path and byte count, or reports labs-gate and path errors.

Input — Schema `pdfSchema` · [Browser input `pdf`](../../../packages/agent/src/tools/browser-schemas.ts#L324) · fields `tab`, `path`, `format`, `width`, `height`, `landscape`, `margin`, `scale`, `printBackground`, `pageRanges`, `preferCSSPageSize`, `target`.

Registration — replay `safe` · writes `false`.

Direct browser.call dispatch with the named browser operation. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_network`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L504) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L505) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L507) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L510)

> Captures and retrieves redacted HTTP network requests and responses on a tab. Use it when debugging API calls, status codes, or failed fetches. Returns capture status or recorded exchanges, or reports invalid state and tab errors.

Input — Schema `networkSchema` · [Browser input `network`](../../../packages/agent/src/tools/browser-schemas.ts#L341) · fields `tab`, `action`, `urlFilter`, `resourceTypes`, `methods`, `bodies`, `maxDurationMs`, `target`.

Registration — replay `unsafe` · writes `false`.

Direct browser.call dispatch with the named browser operation. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_console`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L517) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L518) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L520) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L523)

> Captures and reads console logs and uncaught exceptions on a browser tab. Use it when diagnosing frontend runtime errors or warnings. Returns buffered console entries and sequence cursor, or reports invalid state and tab errors.

Input — Schema `consoleSchema` · [Browser input `console`](../../../packages/agent/src/tools/browser-schemas.ts#L362) · fields `tab`, `action`, `errorsOnly`, `filter`, `since`, `limit`, `clear`, `target`.

Registration — replay `safe` · writes `false`.

Direct browser.call dispatch with the named browser operation. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_recording`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L530) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L531) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L533) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L536)

> Records a browser tab screencast to a video file in mkv, webm, or mp4 format. Use it when capturing multi-step UI behavior for review. Returns recording status or finished file metadata, or reports path and state errors.

Input — Schema `recordingSchema` · [Browser input `recording`](../../../packages/agent/src/tools/browser-schemas.ts#L372) · fields `tab`, `action`, `path`, `frameRate`, `quality`, `maxDurationMs`, `target`.

Registration — replay `unsafe` · writes `true`.

Guarded browser dispatch and its held/failed/completed result path. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_emulate`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L543) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L544) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L546) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L549)

> Configures device viewport, media features, user agent, geolocation, touch, or offline state on a tab. Use it when testing responsive layouts or dark mode. Returns applied overrides, or reports errors when settings are rejected.

Input — Schema `emulateSchema` · [Browser input `emulate`](../../../packages/agent/src/tools/browser-schemas.ts#L386) · fields `tab`, `viewport`, `colorScheme`, `reducedMotion`, `forcedColors`, `contrast`, `media`, `userAgent`, `geolocation`, `touch`, `offline`, `target`.

Registration — replay `unsafe` · writes `true`.

Guarded browser dispatch and its held/failed/completed result path. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_webmcp`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L556) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L557) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L559) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L562)

> Lists or invokes structured tools advertised by a page via WebMCP modelContext. Use it when a website offers native structured actions instead of DOM clicks. Returns discovered tools or invocation results, or reports missing-tool and guard hold errors.

Input — Schema `webmcpSchema` · [Browser input `webmcp`](../../../packages/agent/src/tools/browser-schemas.ts#L433) · fields `tab`, `action`, `name`, `inputJson`, `frame`, `timeout`, `target`.

Registration — replay `unsafe` · writes `true`.

Guarded browser dispatch and its held/failed/completed result path. JSON string inputs are decoded by the wrapper and validated in the browser operation. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_tabs`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L573) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L574) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L576) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L579)

> Lists, opens, or closes browser tabs across connected targets with optional naming and origin constraints. Use it when managing concurrent tabs or closing finished tabs. Returns tab summaries or closure counts, or reports invalid tab errors.

Input — Schema `tabsSchema` · [Browser input `tabs`](../../../packages/agent/src/tools/browser-schemas.ts#L442) · fields `action`, `id`, `url`, `tab`, `tabs`, `group`, `idleMinutes`, `allowedOrigins`, `readOnly`, `keepVisible`, `keepOpen`, `browser`, `newWindow`, `windowOf`, `target`.

Registration — replay `unsafe` · writes `true`.

Direct `browser.tabs` dispatch with its method-specific result decoder. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_status`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L599) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L600) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L602) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L605)

> Reports connected browsers, Chrome extension pairing state, active tabs, and profile leases. Use it before opening tabs when checking available targets. Returns connection and tab status JSON, or reports broker availability errors.

Input — Schema `statusSchema` · [Browser input `status`](../../../packages/agent/src/tools/browser-schemas.ts#L466) · fields `target`.

Registration — replay `safe` · writes `false`.

Direct `browser.status` dispatch with its method-specific result decoder. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_settings`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L623) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L624) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L626) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L629)

> Reads or updates Hudson Browse Chrome extension options such as tab grouping, window placement, and idle cleanup. Use it when the owner asks to adjust extension behavior. Returns current or updated settings, or reports disconnected-extension errors.

Input — Schema `settingsSchema` · [Browser input `settings`](../../../packages/agent/src/tools/browser-schemas.ts#L469) · fields `set`, `target`.

Registration — replay `unsafe` · writes `true`.

Direct `browser.settings` dispatch with its method-specific result decoder. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser_demonstrate`

[src/tools/browser-tools.ts · browserToolsLayer](../../../packages/agent/src/tools/browser-tools.ts#L654) · [Model description](../../../packages/agent/src/tools/browser-tools.ts#L655) · [Declared input](../../../packages/agent/src/tools/browser-tools.ts#L657) · [Execution entry](../../../packages/agent/src/tools/browser-tools.ts#L660)

> Asks the owner to demonstrate a multi-step flow in a tab while recording selectors and actions without passwords. Use it when capturing a repeatable website workflow. Returns recorded steps and summary lines, or reports timeout and cancellation errors.

Input — Schema `demonstrateSchema` · [Browser input `demonstrate`](../../../packages/agent/src/tools/browser-schemas.ts#L473) · fields `tab`, `message`, `timeoutSeconds`, `target`.

Registration — replay `unsafe` · writes `false`.

Direct `browser.demonstrate` dispatch with its method-specific result decoder. See the shared browser contract above for effect classification, receipt, caps and failure paths.

#### `browser`

[src/tools/browser.ts · tool](../../../packages/agent/src/tools/browser.ts#L365) · [Model description](../../../packages/agent/src/tools/browser.ts#L366) · [Declared input](../../../packages/agent/src/tools/browser.ts#L25) · [Execution entry](../../../packages/agent/src/tools/browser.ts#L372)

> Runs ordered commands in a browser shared with this thread. Use it when a task needs the current page or its accessible controls. Returns each command’s result and stops at the first error. After an interruption, inspect the page before repeating the command.

Input — Schema `batch.toJSONSchema({ io: "input" })` · fields `commands`, `session`, `timeout_ms`.

Registration — deferred `true` · mode `sequential` · replay `unsafe`.

Runs ordered nonempty commands with optional session and full-batch timeout. Attachment remembers expected session identity per conversation and requested name. Browser policy classifies commands, runBrowserTool handles pre-submit holds and calls the guarded route; successful writes record effect receipt, held or error outcomes do not. Results retain command order, first-error stop and partial/attachment state.

#### `browser_handoff`

[src/tools/browser.ts · handoffTool](../../../packages/agent/src/tools/browser.ts#L451) · [Model description](../../../packages/agent/src/tools/browser.ts#L452) · [Declared input](../../../packages/agent/src/tools/browser.ts#L40) · [Execution entry](../../../packages/agent/src/tools/browser.ts#L458)

> Hands the shared browser session over to the owner when a page needs human input such as a CAPTCHA, verification challenge, sign-in, two-factor prompt, or payment step. Never attempt to solve or bypass a CAPTCHA yourself; call browser_handoff instead and wait for the owner to confirm they have finished. Returns the handoff details and current page URL when available, or reports an error if the request arguments are invalid.

Input — Schema `handoff.toJSONSchema({ io: "input" })` · fields `reason`, `instructions`, `url`, `session`.

Registration — deferred `true` · mode `sequential` · replay `safe`.

Resolve URL/title from the shared page when absent, then run request_user_input with a stable nested key, blocking wait, exact question and Done/Stop labels. Context capped at 600 characters, instructions at 500. Preserve completed, cancelled, pending and awaiting_owner plus owner selection/note and page facts. Each outcome has distinct model guidance.

#### `browser_extract`

[src/tools/browser.ts · extractTool](../../../packages/agent/src/tools/browser.ts#L640) · [Model description](../../../packages/agent/src/tools/browser.ts#L641) · [Declared input](../../../packages/agent/src/tools/browser.ts#L61) · [Execution entry](../../../packages/agent/src/tools/browser.ts#L647)

> Extracts structured read-only data (page summary, visible text, links, or selected element text) from the open shared browser session in one call. Use it when you need structured content from a logged-in or JavaScript-rendered page without mutating page state. Returns the extracted page content and current URL, or reports an error when the session is unavailable or the selector cannot be read.

Input — Schema `extract.toJSONSchema({ io: "input" })` · fields `mode`, `selector`, `session`, `timeout_ms`.

Registration — deferred `true` · mode `sequential` · replay `safe`.

Read-only batch encodes snapshot/text/links/selector into the shared session. Selector is limited to 256 characters and required for selector mode. Timeout capped at 60 s. Links parse successful snapshot rows into URL/title/links and fall back to the original result on a parse failure.

#### `server_auth`

[src/tools/discovery/server-auth.ts · tool](../../../packages/agent/src/tools/discovery/server-auth.ts#L28) · [Model description](../../../packages/agent/src/tools/discovery/server-auth.ts#L29) · [Declared input](../../../packages/agent/src/tools/discovery/server-auth.ts#L10) · [Execution entry](../../../packages/agent/src/tools/discovery/server-auth.ts#L34)

> Start OAuth sign-in for an MCP server in this thread. Returns the sign-in state or the owner's consent link when a bound browser session is unavailable. A missing server or an invalid sign-in request returns an error.

Input — Schema `fields.toJSONSchema({ io: "input" })` · fields `server`, `session`.

Registration — deferred `true` · replay `safe`.

Delegates OAuth to servers.auth with stable call ID, required server and optional session. C1 owner/named connector effect. signed_in, opened or consent URL produce distinct output and details. Broker refusal returns error header.

#### `server_add`

[src/tools/discovery/server-config.ts · tools](../../../packages/agent/src/tools/discovery/server-config.ts#L27) · [`serverConfigTools`](../../../packages/agent/src/tools/discovery/server-config.ts#L20) · [Model description](../../../packages/agent/src/tools/discovery/server-config.ts#L28) · [Declared input](../../../packages/agent/src/tools/discovery/server-config.ts#L12)

> Connect an MCP server when a task needs its tools. Supply its entry or configured service name and optionally choose a wider scope. Returns the connection state and published tool names, with a reason if the server is unavailable.

Input — Schema `add` · fields `entry`, `service`, `scope` · [`serverParameters`](../../../packages/agent/src/tools/discovery/server-parameters.ts#L77).

Registration — deferred, safe, connector via [`serverConfigTools`](../../../packages/agent/src/tools/discovery/server-config.ts#L20).

Choose exactly one raw McpServerEntry or service; optional thread/role/project/owner scope. Connector route is declared as class B, native safe replay. Calls servers.add with a stable call ID and returns the connection record and tool names. Runtime refinement is retained even though the model schema is compacted.

#### `server_remove`

[src/tools/discovery/server-config.ts · tools](../../../packages/agent/src/tools/discovery/server-config.ts#L33) · [`serverConfigTools`](../../../packages/agent/src/tools/discovery/server-config.ts#L20) · [Model description](../../../packages/agent/src/tools/discovery/server-config.ts#L34) · [Declared input](../../../packages/agent/src/tools/discovery/server-config.ts#L19)

> Remove an agent-installed MCP server when its work is finished. An owner-installed server is switched off for this thread. Returns the configuration record or an error if the scope is unavailable.

Input — Schema `remove` · fields `server` · [`serverParameters`](../../../packages/agent/src/tools/discovery/server-parameters.ts#L77).

Registration — deferred, safe, connector via [`serverConfigTools`](../../../packages/agent/src/tools/discovery/server-config.ts#L20).

Named server, same connector class and stable call identity. Agent installation removal and owner installation thread-local switch-off are broker outcomes surfaced by this wrapper.

#### `secrets_request`

[src/tools/secrets-request.ts · tool](../../../packages/agent/src/tools/secrets-request.ts#L44) · [Model description](../../../packages/agent/src/tools/secrets-request.ts#L45) · [Declared input](../../../packages/agent/src/tools/secrets-request.ts#L7) · [Execution entry](../../../packages/agent/src/tools/secrets-request.ts#L51)

> Resolves a named owner credential into a vault handle without revealing raw secret material. Use it when a task needs a stored API key or token before calling a tool or command that accepts a secret handle. Returns a secret handle reference when the credential is saved, or returns missing status with settings guidance when it is absent or unavailable.

Input — Schema `requestFields.toJSONSchema({ io: "input" })` · fields `name`, `purpose`, `service`.

Registration — deferred `true` · mode `sequential` · replay `safe`.

Queries secrets.handleForName for name, then validates a sh_ handle and returns status, name, handle and secret: reference. A missing or unavailable handle returns status missing plus purpose, optional service and /settings/tools guidance; it does not create an owner interaction here.

#### `secrets_list`

[src/tools/secrets.ts · tool](../../../packages/agent/src/tools/secrets.ts#L53) · [Model description](../../../packages/agent/src/tools/secrets.ts#L54) · [Declared input](../../../packages/agent/src/tools/secrets.ts#L8) · [Execution entry](../../../packages/agent/src/tools/secrets.ts#L60)

> Lists metadata for stored vault and 1Password secrets without revealing raw secret values. Use it to discover handles, vault labels, origins, or categories before filling credentials or referencing secret handles. Returns matching metadata items with opaque handles; returns a tool error when the secret provider is unavailable or locked.

Input — Schema `fields.toJSONSchema({ io: "input" })` · fields `query`, `category`, `origin`, `vault`.

Registration — deferred `true` · mode `parallel` · replay `safe`.

Lists owner-visible handle metadata based on the strict query/filter schema. Outputs handle labels and allowed uses without secret values, preserves unavailability and result schema.

#### `web_fetch`

[src/tools/web-fetch.ts · tool](../../../packages/agent/src/tools/web-fetch.ts#L40) · [Model description](../../../packages/agent/src/tools/web-fetch.ts#L41) · [Declared input](../../../packages/agent/src/tools/web-fetch.ts#L12) · [Execution entry](../../../packages/agent/src/tools/web-fetch.ts#L47)

> Reads a published document as Markdown, text, raw source or JSON-LD. For Eventbrite, read the listing URL in jsonld format. For Ticketmaster Discovery, read https://app.ticketmaster.com/discovery/v2/events.json with discovery query parameters in jsonld format; the broker supplies the configured Ticketmaster API key. Use it when a page address is known. Returns its title, final URL and up to 40,000 characters, and reports an error when the site is unavailable or the document exceeds the size limit.

Input — Schema `fields.toJSONSchema({ io: "input" })` · fields `url`, `format`, `offset`.

Registration — deferred `true` · mode `parallel` · replay `safe`.

Fetches published page/document in markdown/text/raw/jsonld with strict URL/options and route metadata. Use source evidence and broker output/error mapping. Eventbrite/Ticketmaster routing guidance is part of model wording.

#### `web_search`

[src/tools/web-search.ts · tool](../../../packages/agent/src/tools/web-search.ts#L43) · [Model description](../../../packages/agent/src/tools/web-search.ts#L44) · [Declared input](../../../packages/agent/src/tools/web-search.ts#L9) · [Execution entry](../../../packages/agent/src/tools/web-search.ts#L50)

> Searches the web through the configured provider. Use it to find pages relevant to a question. Returns numbered titles, URLs and snippets, or a connection prompt when no provider is available. An unavailable provider reports an error.

Input — Schema `input.toJSONSchema({ io: "input" })` · fields `query`, `max_results`.

Registration — deferred `true` · mode `parallel` · replay `safe`.

Provider-backed search via broker with configuration-aware catalogue visibility. Strict trimmed query and max_results 1–10, defaults to 5. Returns text parts; valid structured provider/source data becomes provenance details. Preserve connection prompt, unsuccessful state and error handling.

#### `web_structured`

[src/tools/web.ts · tool](../../../packages/agent/src/tools/web.ts#L29) · [Model description](../../../packages/agent/src/tools/web.ts#L30) · [Declared input](../../../packages/agent/src/tools/web.ts#L8) · [Execution entry](../../../packages/agent/src/tools/web.ts#L36)

> Extracts published metadata from a web page. Use it to find product variants, feed links, Open Graph fields or JSON-LD. Returns the available fields as compact JSON and reports an error if the page cannot be read.

Input — Schema `input.toJSONSchema({ io: "input" })` · fields `url`.

Registration — deferred `true` · mode `parallel` · replay `safe`.

Read structured metadata from published content through injected ReadPage; preserve accepted normalized URL, format/result and unavailable mapping.

#### `website_build`

[src/tools/website-operations.ts · specs](../../../packages/agent/src/tools/website-operations.ts#L72) · [`websiteOperationsLayer`](../../../packages/agent/src/tools/website-operations.ts#L170) · [Model description](../../../packages/agent/src/tools/website-operations.ts#L73) · [Declared input](../../../packages/agent/src/tools/website-operations.ts#L75) · [Effect](../../../packages/agent/src/tools/website-operations.ts#L76)

> Compiles a browser_demonstrate recording into a deterministic website operation draft: passwords, one-time codes and cards become vault fills for their origin, chosen recorded values become inputs, and the submit step and confirmation text make runs journalled and reconcilable. Use it after the owner demonstrates a repeatable flow. Returns a draft id, input schema, the replayed steps and a validation report, or says which designation is wrong.

Input — Schema `websiteBuildParameters as unknown as Schema` · [Shared protocol definition](../../../packages/protocol/src/website.ts#L74) · fields `site`, `goal`, `name`, `demonstration`, `slots`, `submit_step`, `hold_before_step`, `confirmation`, `payment`, `outputs`, `input_schema`, `output_schema`, `effect`, `validate`.

Registration — [Signature references](../../../packages/agent/src/tools/website-operations.ts#L84) · deferred, safe, sequential, untrusted, browser route via [`websiteOperationsLayer`](../../../packages/agent/src/tools/website-operations.ts#L170).

Build from a human demonstration with the protocol's validation/slot/output/confirmation settings. A1 when purely local draft creation, A2 when validating; returns draft plus validation state through website.call.

#### `website_publish`

[src/tools/website-operations.ts · specs](../../../packages/agent/src/tools/website-operations.ts#L99) · [`websiteOperationsLayer`](../../../packages/agent/src/tools/website-operations.ts#L170) · [Model description](../../../packages/agent/src/tools/website-operations.ts#L100) · [Declared input](../../../packages/agent/src/tools/website-operations.ts#L102) · [Effect](../../../packages/agent/src/tools/website-operations.ts#L103)

> Publishes a website_build draft as a signed, versioned operation that every host can run without a model. Use it once the draft's validation report is good. Returns the operation name, version and digest, or reports a missing draft or scope.

Input — Schema `websitePublishParameters as unknown as Schema` · [Shared protocol definition](../../../packages/protocol/src/website.ts#L144) · fields `draft_id`, `summary`, `scope`.

Registration — deferred, safe, sequential, untrusted, browser route via [`websiteOperationsLayer`](../../../packages/agent/src/tools/website-operations.ts#L170).

C1 self/browser effect signs and versions a draft; returns completed body, structured metadata or explicit unsuccessful state. Safe replay uses the wrapper call identity.

#### `website_run`

[src/tools/website-operations.ts · specs](../../../packages/agent/src/tools/website-operations.ts#L113) · [`websiteOperationsLayer`](../../../packages/agent/src/tools/website-operations.ts#L170) · [Model description](../../../packages/agent/src/tools/website-operations.ts#L114) · [Declared input](../../../packages/agent/src/tools/website-operations.ts#L116) · [Effect](../../../packages/agent/src/tools/website-operations.ts#L45)

> Runs a published website operation by code with no model turns: admits a job, writes its receipt, journals the submit before sending it and checks the confirmation. Use it for the repeated task, with payment set to the most a paying run may spend. Returns the job id, job state, effect state and outputs; a long job is backgrounded and read with website_jobs.

Input — Schema `websiteRunParameters as unknown as Schema` · [Shared protocol definition](../../../packages/protocol/src/website.ts#L157) · fields `operation`, `version`, `input`, `account`, `target`, `payment`, `release_at`.

Registration — deferred, safe, sequential, untrusted, browser route via [`websiteOperationsLayer`](../../../packages/agent/src/tools/website-operations.ts#L170).

Run versioned operation. C1 absent payment or D with exact merchant/minor units/currency when payment specified. Same call receipt as other website tools, job ID/state/effect/outputs in response, including background continuation.

#### `website_jobs`

[src/tools/website-operations.ts · specs](../../../packages/agent/src/tools/website-operations.ts#L121) · [`websiteOperationsLayer`](../../../packages/agent/src/tools/website-operations.ts#L170) · [Model description](../../../packages/agent/src/tools/website-operations.ts#L122) · [Declared input](../../../packages/agent/src/tools/website-operations.ts#L124) · [Effect](../../../packages/agent/src/tools/website-operations.ts#L125)

> Lists this thread's website operation jobs with job state, effect state, attempts, outputs and evidence. Use it to follow a backgrounded or recovering run. Returns the jobs, newest first.

Input — Schema `websiteJobsParameters as unknown as Schema` · [Shared protocol definition](../../../packages/protocol/src/website.ts#L175) · fields `job_id`, `state`.

Registration — deferred, safe, sequential, untrusted, browser route via [`websiteOperationsLayer`](../../../packages/agent/src/tools/website-operations.ts#L170).

A1 self/browser read of jobs, newest first. Preserve job/effect state, output and evidence fields.

#### `website_cancel`

[src/tools/website-operations.ts · specs](../../../packages/agent/src/tools/website-operations.ts#L135) · [`websiteOperationsLayer`](../../../packages/agent/src/tools/website-operations.ts#L170) · [Model description](../../../packages/agent/src/tools/website-operations.ts#L136) · [Declared input](../../../packages/agent/src/tools/website-operations.ts#L138) · [Effect](../../../packages/agent/src/tools/website-operations.ts#L139)

> Requests cancellation of a website operation job. Use it to stop a queued or running job. Returns the job with its effect state, because a cancelled job may already have written.

Input — Schema `websiteJobParameters as unknown as Schema` · [Shared protocol definition](../../../packages/protocol/src/website.ts#L192) · fields `job_id`.

Registration — deferred, safe, sequential, untrusted, browser route via [`websiteOperationsLayer`](../../../packages/agent/src/tools/website-operations.ts#L170).

C1 requests cancellation; retain job/effect state even when a side effect already settled. Uses websiteJobParameters and website.call identity.

#### `website_reconcile`

[src/tools/website-operations.ts · specs](../../../packages/agent/src/tools/website-operations.ts#L149) · [`websiteOperationsLayer`](../../../packages/agent/src/tools/website-operations.ts#L170) · [Model description](../../../packages/agent/src/tools/website-operations.ts#L150) · [Declared input](../../../packages/agent/src/tools/website-operations.ts#L152) · [Effect](../../../packages/agent/src/tools/website-operations.ts#L153)

> Runs a job's reconciler, which signs in if needed and looks for the confirmation on the site, settling an unknown effect as confirmed or not applied without submitting again. Use it after a crash or a lost response. Returns the job with its settled effect state.

Input — Schema `websiteJobParameters as unknown as Schema` · [Shared protocol definition](../../../packages/protocol/src/website.ts#L192) · fields `job_id`.

Registration — deferred, safe, sequential, untrusted, browser route via [`websiteOperationsLayer`](../../../packages/agent/src/tools/website-operations.ts#L170).

A2 validates effect status via confirmation without another submit. Shares websiteJobParameters, call identity and wrapper result/error formatting.

#### `website_search`

[src/tools/website-search.ts · tool](../../../packages/agent/src/tools/website-search.ts#L22) · [Model description](../../../packages/agent/src/tools/website-search.ts#L23) · [Declared input](../../../packages/agent/src/tools/website-search.ts#L25) · [Execution entry](../../../packages/agent/src/tools/website-search.ts#L29)

> Lists published website operations available to this thread. Use it to find a saved workflow by name or site. Returns versions, input schemas, descriptions, account labels and local availability, or an error if the catalogue is unavailable.

Input — Schema `websiteSearchParameters.toJSONSchema({ io: "input" })` · [Shared protocol definition](../../../packages/protocol/src/website.ts#L3) · fields `query`, `site`.

Registration — deferred `true` · mode `parallel` · replay `safe`.

Looks up published operations through the broker, preserving search parameter limits and result/availability body.

### Fixture-only registration

#### `fixture_echo`

[src/registry/fixtures.ts · fixtureEcho](../../../packages/agent/src/registry/fixtures.ts#L14) · [Model description](../../../packages/agent/src/registry/fixtures.ts#L17) · [Declared input](../../../packages/agent/src/registry/fixtures.ts#L7) · [Execution entry](../../../packages/agent/src/registry/fixtures.ts#L26) · [Policy](../../../packages/agent/src/registry/fixtures.ts#L22) · [Effect](../../../packages/agent/src/registry/fixtures.ts#L23)

> Returns the supplied text. Use it to inspect replayed output. It returns the text verbatim. Invalid arguments are reported.

Input — Schema `echoParams` · fields `text`.

Registration — exposure `resident` · declaration `function` · concurrency `parallel` · replay `read` · bound `{ inlineTokens: agentDefaults.outputTokens.inline, shape: "head" }` · untrusted `false`.

Fixture-only registration used by replay/registry scenarios. Retain echoed parameters and result structure in tooling used to verify parity.

#### `fixture_revision`

[src/registry/fixtures.ts · fixtureRevision](../../../packages/agent/src/registry/fixtures.ts#L31) · [Model description](../../../packages/agent/src/registry/fixtures.ts#L34) · [Declared input](../../../packages/agent/src/registry/fixtures.ts#L11) · [Execution entry](../../../packages/agent/src/registry/fixtures.ts#L43) · [Policy](../../../packages/agent/src/registry/fixtures.ts#L39) · [Effect](../../../packages/agent/src/registry/fixtures.ts#L40)

> Reads the pinned prompt revision of this conversation. Use it when comparing replayed requests. It returns the epoch. An unpinned conversation reports a missing revision.

Input — Schema `revisionParams`.

Registration — exposure `deferred` · declaration `function` · concurrency `parallel` · replay `read` · bound `{ inlineTokens: agentDefaults.outputTokens.inline, shape: "head" }` · untrusted `false`.

Fixture-only registration for revision behavior, excluded from registered factory closure checks and resident release inventory.

### Runtime-advertised tool families

| Family / model name | Schema and model wording | Invocation and outcome |
| --- | --- | --- |
| MCP `mcp__<server>__<tool>` or hashed collision form | Broker advertisement and canonical declaration pin, including output schema and MCP hints. [`exposedMcpNames`](../../../packages/agent/src/tools/discovery/names.ts#L40), [`mcpPinMetadata`](../../../packages/agent/src/discovery/dynamic.ts#L50), [`createMcpProxy`](../../../packages/agent/src/discovery/mcp-proxy.ts#L304). | Bind server/tool/source/revision/digest. Recheck the current scoped view before each dispatch or resume, then validate and settle through the MCP state machine below. No finite set of server/tool pairs is compiled into this package. |
| Native desktop cards from runtime `definitions` | One card per desktop definition, with exactly the advertised name/docs/schema/structured output and route identity. [`computerToolCards`](../../../packages/agent/src/discovery/computer-proxy.ts#L14), [`computerProxy`](../../../packages/agent/src/discovery/computer-proxy.ts#L64). | Pin transport `local_computer`. The actual tool is a sequential Pi registration, executed by the desktop port. Preserve unavailable state, text, attachment transfer, diagnostics and script nested-call accounting. |
| Native kind deferred names | [`nativeModelDefinition`](../../../packages/agent/src/registry/native.ts#L40) and [`conversationSchemas`](../../../packages/agent/src/discovery/native-schemas.ts#L9) preserve the predeclared implementation with its saved model description/parameters. | Implements pinned declaration shape with current native handler. Retains extension policy, execution control and signature references. |
| Skill-declared script tools | [`openBuiltinCatalog`](../../../packages/agent/src/tools/discovery/catalog.ts#L190) assembles cards via `skillScriptNamespaces` and `skillScriptPinMap`, then [`createDiscoveryTools`](../../../packages/agent/src/tools/discovery/index.ts#L631) pins and installs script tools. | Schema and instructions depend on the visible skill revision. Execution belongs to the code-mode/skills shard. An installed skill may be omitted from implicit matches and still be discoverable by exact name. |
| Deferred Hudson fallback wrapper | [`pinnedDiscoveryTools`](../../../packages/agent/src/tools/discovery/index.ts#L501). | Same tool name, saved description/parameters, original policy and implementation; checks live revision availability and executes only within the visible catalogue. |
| Vendor-specialized MCP | [`vendorOperation`](../../../packages/agent/src/discovery/vendor-operations.ts#L128) and [`shopifyOperation`](../../../packages/agent/src/discovery/shopify-operation.ts#L214). | Vendor effect classification, preview and replay override of the advertised invocation, with source identity and observed receipt facts. This path does not create extra fixed tool names. |


## 4. Registry, discovery and SCM flows/state machines

### Registry construction, model exposure and call boundary

1. [`coreNames`](../../../packages/agent/src/registry/names.ts#L1) supplies the base 13. [`residentNames`](../../../packages/agent/src/registry/resident.ts#L60) adds kind-specific declarations, three workspace residents for bound thread/staff and watch for a bound thread. `deferredAddition` moves selected settings/project/team tools and staff publish out of resident presentation. Helpers use shape-specific mounts, and their actual availability is intersected with the parent. The foreground script surface can move additional names to code mode. [`residentBudgetCases`](../../../packages/agent/src/registry/shipped.ts#L85).
2. [`installAgentExtensions`](../../../packages/agent/src/registry/extensions.ts#L28) installs stock, kind, dynamic and prompt extensions with snapshot-based rollback if a later installation throws. [`nativeKindTools`](../../../packages/agent/src/registry/native.ts#L65) detects duplicate declarations, missing policies and orphan policy entries. It preserves declared namespaces or assigns known namespace for moved residents. [`mountedAgentRegistryInventory`](../../../packages/agent/src/registry/inventory.ts#L14) records extension/tool/task/document versions, checks duplicate versions, sorts keys and compares the mandatory release floor. Base declarations and compiled/mounted optional capabilities are separate. [`checkRegisteredFactories`](../../../packages/agent/src/registry/shipped.ts#L137) checks literal factories (including renamed imports) against the shipped registration set, skipping fixture files.
3. [`checkToolDeclaration`](../../../packages/agent/src/registry/definition.ts#L57) enforces lowercase stock name syntax, closed nested object input, replay/effect declarations, child-spawn safety, serial shell/patch and stock browser/computer declarations, prepared-executor identity and custom-grammar validity at rendering. [`renderModelDefinition`](../../../packages/agent/src/registry/compile.ts#L61) emits canonical wire JSON, function `strict:false` or custom Lark, search signature and lazily generated full declaration. [`searchToolSignature`](../../../packages/agent/src/registry/signature.ts#L52) shortens model search snippets while exposing references at declared fields or whole argument. [`checkModelBudget`](../../../packages/agent/src/registry/budgets.ts#L30) counts up to 20 resident functions (+1 broker fallback), excludes custom `exec`, rejects duplicates, counts both input and converted schema against 5,000 bytes, checks 300-char signature and exclusive 6,500 calibrated tokens.
4. [`toPiTool`](../../../packages/agent/src/registry/compile.ts#L146) applies reference and validation/repair rules and scoped effect key, origin and prepared ports. Argument repair accepts valid encoded integers/numbers, JSON strings for object/array fields, and an unambiguous file_path/filepath alias; references resolve only within the declaration. The compiled Pi output cap is 1,048,576 bytes and 20,000 lines; canonical tool/path keys enter [`ResourceLocks`](../../../packages/agent/src/registry/resources.ts#L1). Read [`repairArguments`](../../../packages/agent/src/registry/arguments.ts#L34) and [code-mode reference expansion](../../../packages/agent/src/codemode/privacy.ts#L164), [`stockToolIntent`](../../../packages/agent/src/registry/tool-hooks.ts#L113), [`registryPolicyHook`](../../../packages/agent/src/registry/tool-hooks.ts#L155) and [`beforeToolChain`](../../../packages/agent/src/registry/tool-hooks.ts#L263) for the actual matching of stock, native, prepared, nested, browser and MCP paths. Availability/coordination precede intent and policy. Recorded block details survive restarts; prior approval does not bypass a fresh availability or coordination block. Plan-mode, helper claims and host access are evaluated for the relevant route and tool, and not interchangeable with the model's visible tool list.
5. [`preparedExecutor`](../../../packages/agent/src/registry/prepared-effect.ts#L206) freezes/memoizes prepared args, writes durable proof and submission before the boundary, checks policy on the prepared immutable facts, normalizes final args into effect identity, commits a pre-dispatch proof/barrier and uses effect journal on send/reconcile. [`approvedPreparedOperation`](../../../packages/agent/src/registry/prepared-effect.ts#L134), [`approvedCommandOperation`](../../../packages/agent/src/registry/approved-command.ts#L14) and [`approvedPatchOperation`](../../../packages/agent/src/registry/approved-patch.ts#L19) are owner-approved re-entry paths. Keep raw vs final digest, evidence, tool route, replay class and nested lineage binding. [`renderResult`](../../../packages/agent/src/registry/compile.ts#L105) emits Pi content, control, diagnostic/error classification and structured payload. [`afterToolChain`](../../../packages/agent/src/registry/tool-hooks.ts#L345) handles interruption, evidence, redaction, origin labeling, bounding, errors and best-effort measurement/activity in order. Use a saved schema for invalid-argument formatting after reload. [`settledScriptCalls`](../../../packages/agent/src/registry/nested-result.ts#L24) and result observers preserve nested details. Output truncation is separate from [`cutoffExtension`](../../../packages/agent/src/registry/cutoff.ts#L21), which prompts retry after a length-limited incomplete tool response and turns a second consecutive incomplete response into an error before any tool runs.

### Catalogue, enable/disable and schema epochs

- [`openBuiltinCatalog`](../../../packages/agent/src/tools/discovery/catalog.ts#L190) takes kind, access, project, role, helper, owner off, host availability and policy selectors. The effective visible set is built before rank; [`exclusion`](../../../packages/agent/src/tools/discovery/catalog.ts#L125), `toolSelectors`, `permitsSkill` and [`restrictHelperView`](../../../packages/agent/src/tools/helpers/catalog.ts#L18) are the exclusion sources. Skill precedence is thread, role, project, owner, bundled, workspace, MCP. Workspace gets @workspace, MCP gets @server or @source, already qualified names are retained. Skills need an allowed role and matching platform/toolchain requirement metadata. Most built-in namespaces are capped at ten functions with declared exceptions. Duplicate visible names throw. View ID is a canonical spec hash, each card a declaration hash. Store IDs, tags, descriptions, search examples, signature and parameter descriptions separately. [`curatedSearchTerms`](../../../packages/agent/src/tools/discovery/overlay.ts#L1051).
- §3's local tools can be paired with [`openBrokerCatalogue`](../../../packages/agent/src/discovery/catalogue-client.ts#L138). It combines local view with broker catalog.view and catalog.summary, suppresses unsupported local browser capabilities, then uses catalog.search and catalog.card to add authorized advertisements and available small-group siblings. Retain native fallback if the broker disconnects or an unavailable reply is recognized, including setup/auth/switch-off reasons and configured web search status. `rankedCards` and `searchTerms` preserve exact select, required terms, normalization, aliases, nearest-name suggestions, result order and small namespace expansion. [`rankedCards`](../../../packages/agent/src/tools/discovery/rank.ts#L66), [`configuredSearchCatalogue`](../../../packages/agent/src/discovery/web-search-catalogue.ts#L3).
- MCP naming [`mcpToolNames`](../../../packages/agent/src/tools/discovery/names.ts#L30): lowercase server, normalize nonascii/punctuation to underscores and collapse repetitions; preserve case for tool identifiers while replacing unsupported name characters. Truncate base to 64, collision form 55-char stem + underscore + eight SHA-256 hex of server NUL tool. Iterate collision groups until fixed; throw if distinct identities still collide. Same server/tool identity may recur across scopes. `mcpScopedId` adds a 16-hex SHA-256 suffix for thread/role/project/repository source IDs. [`createDynamicMcpTools`](../../../packages/agent/src/discovery/dynamic.ts#L140) validates MCP advertisement against definition, retains metadata and tool lookup. Install prebuilds unique version proxies, checks against stock name owners and prior distinct registrations, rejects conflicting legacy schemas, and separates legacy tools on hudson-dynamic from private versions, and [`schemaExtension`](../../../packages/agent/src/discovery/versions.ts#L10) hashes card ID/name/digest/scoped-normalized binding into private extension name. Registry views hide private extensions from enumeration while allowing exact resolution. [`scopedSchemas`](../../../packages/agent/src/discovery/versions.ts#L50).
- [`discoveryMode`](../../../packages/agent/src/tools/discovery/fallback.ts#L13) chooses ordinary changes, Responses additions, or schema-in-text broker fallback. [`createDiscoveryTools`](../../../packages/agent/src/tools/discovery/index.ts#L631) pins stable identities and selects corresponding extensions transactionally with search receipt. Native mode adds only names that were admitted within 64 functions and 40,000 estimated tokens; trimmed result and previews have distinct semantics. Broker mode persists the shown runtime schemas within the 4,000-char result budget, and nested call_tool checks visibility/allowlist again. Persistent publisher guidance is recorded once per server, capped at 4,096 chars; [`appendSearchEvent`](../../../packages/agent/src/discovery/search-events.ts#L4) writes search evidence. `pinnedDiscoveryTools` preserves executable and model-visible saved shape, including unavailable declarations. [`pinnedToolParameters`](../../../packages/agent/src/registry/native.ts#L9).
- Refresh at run boundaries via [`refreshConversationDiscovery`](../../../packages/agent/src/tools/discovery/index.ts#L179). Re-read changed publisher descriptions, qualify preloading once against initial user text (2,000 chars), scoring at most 64 candidate IDs with the per-capability predicate, default threshold 0.72 and three chosen capabilities, then load up to eight admitted model declarations, commit only if epoch and run boundary still match. New schema mounts and first-add exposure occur through selected extensions and modelTools. [`preloadRelevantCapabilities`](../../../packages/agent/src/tools/discovery/preload.ts#L21). [`prepareEpochDescriptions`](../../../packages/agent/src/discovery/epoch.ts#L46) groups exact selects by 20 names/500 chars, permits description-only replacement for the same registration or accepted native pin at an advanced epoch. [`applyEpochDescriptions`](../../../packages/agent/src/discovery/epoch.ts#L83) compares full old identity and loadedAt under transaction and preserves epoch budget. [`storedSchemaPins`](../../../packages/agent/src/discovery/saved.ts#L24) scans persisted conversations in pages of 128; [`qualifySavedSchemas`](../../../packages/agent/src/discovery/saved.ts#L58) updates only compatible AgentDoc version and preserves explicit add/remove selection and unknown fields.
- [`readSkillTree`](../../../packages/agent/src/tools/discovery/skills.ts#L101) and `readStoredSkillTree` parse the tree, front matter and revisions with separate live/stored constraints; gate file access and preserve exact XML-like model envelopes and tool output in [`skillResult`](../../../packages/agent/src/tools/discovery/skills.ts#L336). [`renderOwnerSkill`](../../../packages/agent/src/tools/discovery/index.ts#L1071) owns owner-side commands and argument delivery. [`createTitleGeneration`](../../../packages/agent/src/tools/discovery/title.ts#L208) creates one post-run utility task per eligible conversation/answer, skips helpers and owner titles, and uses unrepeatable request `title:<conversation>:<answer>`; ask for just a title of at most 60 characters, collapse whitespace and cap at 60 Unicode code points, patch only placeholder. Preserve utility instruction and route in [`suggestTitle`](../../../packages/agent/src/tools/discovery/title.ts#L121) and held-run routing in `createHeldRunTitleHost`.

### BP/1, MCP executions, desktop/browser and effects

1. [`RunnerBrokerClient`](../../../packages/agent/src/discovery/broker-client.ts#L172) opens one reusable broker connection with handshake/generation tracking and a bounded connect lifecycle. Each request has an incrementing response ID, bound request and result codecs, optional task ID/traceparent, framed body and cancellation. Stage binary responses; distinguish transport disconnect/unknown for effectful calls from mapped RPC errors, private/auth/grant/permission cases. [`BrokerConnection`](../../../packages/agent/src/discovery/broker-client.ts#L28).
2. [`createMcpProxy`](../../../packages/agent/src/discovery/mcp-proxy.ts#L304) validates source and definition digest, derives replay from annotations and vendor policy, compiles optional output schema, and revalidates current card identity/visibility/definition/effect/route for dispatch and resume. Cache identity includes thread, conversation, task, call, declaration and argument digests as applicable; follow the exact `visible`/compatibility and `execute` guards. Detokenize argument indirections against the conversation, normalize workspace paths only for advertised file input, expand handles at dispatch and clean them after use. [`prepareMcpFileArguments`](../../../packages/agent/src/discovery/mcp-files.ts#L370) handles file/array directives, MIME acceptance, traversal and symlink/identity checks for local and guest reads, and 50 MiB cap; [`withinMcpDepth`](../../../packages/agent/src/discovery/mcp-schema.ts#L5) limits depth to 64.
3. Save `hudson.mcp-call` and optional task identity/checkpoints. Completed validates structured output and unpacks text, app/resource, blob, image and provenance evidence. Failed, cancelled, unknown and conflicting/missing responses have different severity/reconciliation cues; prior dispatch changes whether absence proves no effect. Input-required checkpoints may carry a verified blob, task-pending binds broker task/call IDs and durable wake signals, backgrounded reattaches with absolute ceiling and verifies wake identity; do not resume stale or different task. Cancellation uses broker cancel with task/call routing. Defaults live in agentDefaults.mcp: startup 30 s, background 120 s, ceiling 1 h, stdio idle 30 min, max rounds 10. [`unpackMcpResult`](../../../packages/agent/src/discovery/mcp-result.ts#L19), [`approvedMcpOperation`](../../../packages/agent/src/discovery/mcp-effects.ts#L67). Vendor identity and derived amounts/receipts can change effect descriptor and replay policy (Stripe, Shopify); unknown receipt is a distinct settlement, never silently a repeat.
4. [`runBrowserTool`](../../../packages/agent/src/tools/browser-guard.ts#L391) handles three record shapes for browser.run, browser.execute and browser.call. Parse broker guard fact and attachment evidence, carry stable owner/workspace/project/event attribution, bind comparison and previous fact in the confirmation checkpoint, memoize by guard digest and either proceed, park/hold or stop. [`approvedBrowserOperation`](../../../packages/agent/src/tools/browser-guard.ts#L467) proves the held input still matches, recovers original request, handles repeated guards and fails safely when the next guard or state regresses. Tab operations use [`browserToolsLayer`](../../../packages/agent/src/tools/browser-tools.ts#L92); session-name attachment, handoff wording and extract stay in [`browserBatchLayer`](../../../packages/agent/src/tools/browser.ts#L327). Payments have their own prepared payload, quote and submit/reconcile settlement in [`prepareBrowserPay`](../../../packages/agent/src/tools/browser-pay.ts#L271) and `browserPayOperation`. This distinction matters for which state proves an action was applied.
5. [`computerProxy`](../../../packages/agent/src/discovery/computer-proxy.ts#L64) translates desktop definitions into native local registration and uses the host desktop result, including connection requirements, privacy-grant outcomes and transferred images. Catalogue opt-out and desktop permissions affect discoverability before execution. [`permitsComputerSetup`](../../../packages/agent/src/tools/discovery/catalog.ts#L153) and [`openBrokerCatalogue`](../../../packages/agent/src/discovery/catalogue-client.ts#L138) own this search-facing path.

### Command, edit and coordination journals

- [`createCommandTools`](../../../packages/agent/src/tools/command/index.ts#L291) combines shell effect descriptors, execution grant, stable journal key, visible session and output cursor persisted in two task/conversation docs. [`retainedCommandOutput`](../../../packages/agent/src/tools/command/journal.ts#L186) and [`commandResult`](../../../packages/agent/src/tools/command/output.ts#L176) expose retained output independent of the live process. [`commandExited`](../../../packages/agent/src/tools/command/sessions.ts#L176) and `publishExit` deliver only a durable exit, with wake/park and archive/stop behavior. [`statedServerIntent`](../../../packages/agent/src/tools/command/server-intent.ts#L9) preserves configured pattern or explicitly stated server-intent handling and its impact on lifecycle. [`commandPolicy`](../../../packages/agent/src/tools/command/policy.ts#L22) and [`commandEnvironment`](../../../packages/agent/src/tools/command/environment.ts#L3) own authorization and handles, separately from sandbox runtime. Output formatting includes four decimal wall-time seconds, running/exit/signal/interrupted lines, full-output references, exit notification, denial, turnover and password notices.
- [`parsePatch`](../../../packages/agent/src/tools/patch/parse.ts#L34) → [`applyHunks`](../../../packages/agent/src/tools/patch/match.ts#L60) → [`planPatch`](../../../packages/agent/src/tools/patch/plan.ts#L37) → [`createPatchTool`](../../../packages/agent/src/tools/patch/index.ts#L222). Matching tries exact and progressively normalized text variants and preserves ordering, context and EOF semantics. Keep symlink/alias and before-image capture through host/guest paths, worker-write claim checks, observed hashes, atomic file replacement/directory sync and checkpoint for deletion/move. [`localPatchWorkspace`](../../../packages/agent/src/tools/patch/workspace.ts#L85), [`guestPatchWorkspace`](../../../packages/agent/src/tools/patch/guest.ts#L30), [`lastObservedFileHash`](../../../packages/agent/src/tools/files/observations.ts#L26). Full rollback intent is written before retries reconcile filesystem images. Tool grammar and runtime parser are separately pinned.
- [`createAwaitTools`](../../../packages/agent/src/tools/coordination/await.ts#L65) and [`bindWake`](../../../packages/agent/src/tools/coordination/wake.ts#L61) own queued-input check, one registration per task/call, wake-signal consumption, and cleanup. [`bindQuestionRouting`](../../../packages/agent/src/tools/coordination/routing.ts#L158) tries standing decision or owner route using durable interaction ID, preserving conflict/scope and notification behavior. [`planReviewSettlement`](../../../packages/agent/src/tools/coordination/submit-plan.ts#L148) is the state transition after owner review. Input tool/result paths carry parked, immediate and recovered resolution without a duplicate question.
- [`spawnAgent`](../../../packages/agent/src/tools/helpers/spawn.ts#L56) records operation before child creation; [`startChild`](../../../packages/agent/src/tools/helpers/bootstrap.ts#L70) constructs and starts from frozen prompt, model, snapshot and lineage, then signals linked parent. [`helperPrompt`](../../../packages/agent/src/tools/helpers/bootstrap.ts#L48) owns prompt/role and code-mode split. [`overlappingWorker`](../../../packages/agent/src/tools/helpers/state.ts#L93) and `helperPatchConflict` enforce disjoint writes for live and pending workers. Parent must receive the terminal report once, including prefix participant release and scoped wake. [`helperReporter`](../../../packages/agent/src/tools/helpers/reporter.ts#L61), [`bindHelperRequest`](../../../packages/agent/src/tools/helpers/fanout.ts#L63), [`createHelperInferenceLifecycle`](../../../packages/agent/src/tools/helpers/lifecycle.ts#L22), [`acquireHelperRun`](../../../packages/agent/src/tools/helpers/inference.ts#L62). [`repositoryReviewer`](../../../packages/agent/src/tools/helpers/review.ts#L11) specializes review tools/mount without widening ordinary helper access.

### Repository, environment, actions and source control

- [`readRepositoryBinding`](../../../packages/agent/src/scm/repository.ts#L198) requires an absolute checkout and stable local identity; reads local-only Git config without includes/global/system/terminal interactions. Prefer origin, sole remote otherwise, error on several without origin. [`resolveRepositoryRef`](../../../packages/agent/src/scm/repository.ts#L79) strips remote auth, query/fragment and default SSH/Git ports, handles supported URL, SCP and local paths, rejects ambiguous/unsafe forms. GitHub ID lowercases identity, GitLab preserves case, generic Git hashes remote identity or stable local ID. Explicit host provider mapping precedes the default github.com/gitlab.com choice.
- [`resolveRepositoryPolicy`](../../../packages/agent/src/scm/repository.ts#L133) resolves thread over project over repository configuration over built-ins. Remote defaults to worktree and local defaults to shared. Default thread-branch prefix hudson/, fresh base, draft change requests, squash, own-branch force-with-lease, recursive submodules, watch enabled, auto-merge off; generic provider direct versus forge pull_request, and direct default-branch policy defaults to allow for projects/ask otherwise. Worktree, clone/sandbox, sparse checkout and worktree provision are binding inputs interpreted by host mounts outside this slice. Use [`workspaceConfigSchema`](../../../packages/agent/src/scm/config/schema.ts#L41) for native config schema.
- [`readWorkspacePreparation`](../../../packages/agent/src/scm/config/index.ts#L252) selects first existing config in order: .hudson/workspace.toml, .codex/environments/environment.toml, .cursor/worktrees.json, .claude/launch.json, t3.json. Normalizes OS-specific setup/cleanup, actions, language servers, checks, includes, port count, settle, preview and workspace defaults according to source. Validation surfaces unsupported field warnings and syntax/shape errors. Read handle is verified against realpath and device/inode, requires regular file and stays in the bound root. [`prepareBoundWorkspace`](../../../packages/agent/src/scm/config/setup.ts#L16) runs ordered stages through journal; blocking must settle, nonblocking returns handles, first failure stops setup and returns redacted escaped tails (40 lines/32,000 bytes) and warnings as workspace_setup source text. [`workspaceActionTools`](../../../packages/agent/src/scm/actions.ts#L37) binds startup/listed names, stop and logs to the host; [`codeIntelTool`](../../../packages/agent/src/scm/code-intel.ts#L26) exposes configured LSP definitions/references/symbols/rename (one-based UTF-16 positions).
- [`createWorkspaceInspectionTools`](../../../packages/agent/src/scm/inspection.ts#L310) selects current or explicit binding for status, current binding for diffs. `workspaceDiff` supports working, branch, last_run and verified commit. Working diffs include untracked path no-index diffs; unborn heads use the correct empty-tree hash. Prior result labels and status metadata are model-visible. [`captureGit`](../../../packages/agent/src/scm/git-output.ts#L10) carries local/guest command output and error path with streaming and cancellation. [`workspaceSyncTool`](../../../packages/agent/src/scm/sync.ts#L34), [`syncRepository`](../../../packages/agent/src/scm/git-publish.ts#L845) resolve current binding, pin default ref, fetch exact base and rebase/merge, surface conflicts without claiming a successful result. [`workspaceHandoffTool`](../../../packages/agent/src/scm/handoff.ts#L25) prepares a bound transfer checkpoint.
- [`createPublishTool`](../../../packages/agent/src/scm/publish.ts#L402) prepares a normalized plan with target binding, visibility, branch/base, mode and immutable Git pin in scratch. [`prepare`](../../../packages/agent/src/scm/git-publish.ts#L287) snapshots HEAD, ref, index tree, worktree tree, selected paths, config/identity and remote lease; reads committed PR template and pins objects using refs. Never mix unrelated staged paths into a selected publication. [`synchronizeIndex`](../../../packages/agent/src/scm/git-publish.ts#L442) and `moveLocal` compare old/new identities and reconcile index/working tree rather than blindly resetting. [`reviewPublication`](../../../packages/agent/src/scm/review.ts#L124) checks the tree and consumes exact tree-bound finding exceptions, including owner-required review behavior.
- [`runPublish`](../../../packages/agent/src/scm/publish.ts#L244): review tree → optional branch (detached thread branch) → commit → direct fetch/rebase and review rebased tree → checks or explicit skip fact → push → PR/MR create/update → link → optional watch. Individual commit/push/change_request steps have their own branched entry/exit. Check each receipt against stage and allowed state, validated URL, and change-request success must have a receipt. Per-stage effector is keyed by stage and attempt. Direct base_moved retries fetch/rebase/check/push once; direct push requires fast-forward, non-direct force allowed only with expected lease for a permitted thread branch. Push re-read proves done, definite rejection or unknown; recovery checks remote identity/ancestry and can never treat missing proof as authorization to push again. [`runStep`](../../../packages/agent/src/scm/git-publish.ts#L615), [`createGitPublishHost`](../../../packages/agent/src/scm/git-publish.ts#L895), [`forgeApi`](../../../packages/agent/src/scm/provider.ts#L88). Provider and lock contention use their existing normalized service, version/fact and bounded retry semantics.
- [`readRequestTool`](../../../packages/agent/src/scm/request-read.ts#L259), [`changeRequestWriters`](../../../packages/agent/src/scm/request-writers.ts#L277) and [`forgeApi`](../../../packages/agent/src/scm/provider.ts#L88) implement native GitHub/GitLab routes. Read paginates threaded comments, uses provider state/head checks and carries unresolved author/review/check facts. Writers bind mutable arguments to exact request number and repository; distinct direct-mode/missing-binding/unsupported-provider/changed-binding errors. Writes return known failure or unknown, based on what could have been applied.
- [`createWatchTool`](../../../packages/agent/src/scm/watch-tool.ts#L17) → [`setChangeWatch`](../../../packages/agent/src/scm/watch-delivery.ts#L67) → [`readChangeWatch`](../../../packages/agent/src/scm/watch-provider.ts#L349) → [`evaluateChangeWatch`](../../../packages/agent/src/scm/watch.ts#L79) → [`sweepChangeWatch`](../../../packages/agent/src/scm/watch-delivery.ts#L115). Provider paging is in github-watch-pages.ts; compare fresh remarks by time and ID, store what was observed, feed only authorized participants' remarks (exclude self) into grouped wake. Show failed/cancelled check changes with up to 60 log lines, maintainer approval, required green, absent checks after 15 minutes, rebase/conflict and merge-queue removal. Different head resets per-head check state; head/new substantive event resets comment-only counters. Ten visible remarks, five repeated identical observation wakes and ten comment-only wakes per cycle. Closed/merged is terminal and stores merged head where known. Persist cursor, remarks and pending inbox key under generation/revision fence before delivery; stable pending request survives crash, clears only when same ID completes. Optional manager digest shares the identity. Watch cadence default 120 s.


## 5. Parity-critical inventory and optimization findings

### Parity-critical inventory

- **Declaration and prompt fixtures.** Snapshot exact resident/deferred/custom registrations by agent kind, helper shape, bound/unbound repository, route and model. Preserve canonical declaration digests; shared/dynamic input JSON, parameter descriptions, defaults, output schema, unknown-field acceptance, search result ranking/ties, group expansion, truncation and hidden/available outputs. Copy bytes of Freeform Lark after attribution; patch runtime parser is a separate acceptance surface. Reproduce exact captured guidance from cutoff, helper bootstrap/reporter, preload, title, browser handoff/payment and watch sources. Avoid regenerating prompt or model descriptions by paraphrasing the atlas.
- **Run, tool and storage boundary.** Preserve relative hook order, policy class/route/intent, owner run-start verification, prepared proofs and barriers, snapshot version, key derivation, unknown-state wording and abort behavior. Preserve Pi's returned content/error/notice/details/structured/control records and tool-output transport, including pending UI answers, camera/file artifacts, untrusted origins, source/reference tokens and nested execution diagnostics.
- **Resource and recovery matrix.** Verify new/running/exited/unknown command sessions, exact stdin write vs empty read, interruption and reattach; checkpointed patches, stale reads, symlink/rename, cancellation between each write and reversible rollback; helper fork and context eligibility, access and write ownership; await lost-wake/timeout; MCP changed card, broker restart, continuation/blob/task and unknown dispatch; website/browser quote changes and reconciliation; publication with checks, dirty indexes, changed remote tip, stopped network and partially completed provider mutations; watch duplicate remarks, new head, pending inbox and settlement. These are compatibility vectors for the rewrite.
- **Output budgets.** Freeze agentDefaults and per-tool overrides at measurement time. Inline normally 8,000, round 30,000, helper final 2,000, page 6,000 tokens, four images and 20,000 Pi lines. Treat display truncation, full saved output/hash/reference, nested structured data and progress as separate evidence. Preserve distinct character, byte, line and calibrated estimated-token measurements.

### Architectural smells, duplication, god files & hot-path allocations

| Candidate and evidence | Where to measure | Migration constraint |
| --- | --- | --- |
| search orchestration combines run refresh, schema installation, pinning, compaction, reporting, loading and nested wrapping. tools/discovery/index.ts is over 1,100 lines. Native and broker modes duplicate scans and response construction. | [`createDiscoveryTools`](../../../packages/agent/src/tools/discovery/index.ts#L631): repeated find/findIndex across doc.loaded, re-stringifying definitions for token deltas, and rebuilding response on each candidate. [`openBuiltinCatalog`](../../../packages/agent/src/tools/discovery/catalog.ts#L190): per-tool linear duplicate lookup and namespace filter for each hit. | Cache canonical encodings/digests and use indexed lookup only if insertion/order, clipping boundary, preview-only semantics, schema pin, fallback and same-transaction receipts stay byte-for-byte. |
| MCP proxy has overloaded construction, schema validation, provider-specific policy, transport, upload and settlement responsibilities, around 900 lines. | [`createMcpProxy`](../../../packages/agent/src/discovery/mcp-proxy.ts#L304): canonical JSON comparison and digest work before/after file and secret expansion, repeated schema traversal, spreads copying payloads and mapping large result bodies. [`prepareMcpFileArguments`](../../../packages/agent/src/discovery/mcp-files.ts#L370) and [`unpackMcpResult`](../../../packages/agent/src/discovery/mcp-result.ts#L19): file/base64/blob copies. | Reuse immutable data only inside the same canonical comparison and identity scope; preserve verification on resume and never retain raw secrets or mutable evidence. |
| Browser, web, secrets and website layers repeat native registration construction, derived call IDs, strict decode/schema generation, broker error conversion and prepared/guard handling. | [`browserToolsLayer`](../../../packages/agent/src/tools/browser-tools.ts#L92), [`browserBatchLayer`](../../../packages/agent/src/tools/browser.ts#L327), [`websiteOperationsLayer`](../../../packages/agent/src/tools/website-operations.ts#L170), [`runBrowserTool`](../../../packages/agent/src/tools/browser-guard.ts#L391). Measure repeated Zod parsing in tool normalization, descriptor, preview and execute, and binary body → Base64 conversion. | A shared adapter must retain native name/schema, per-tool classification and binding, Pi error-vs-body treatment, approval proof and ordered output. Architecture alone is not grounds to coalesce route distinctions. |
| TypeBox, Zod, Pi JSON wrappers, signature expansion and canonical rendering can encode the same logical schema several times. | [`renderModelDefinition`](../../../packages/agent/src/registry/compile.ts#L61), [`pinnedToolParameters`](../../../packages/agent/src/registry/native.ts#L9), [`checkModelBudget`](../../../packages/agent/src/registry/budgets.ts#L30), [`prepareEpochDescriptions`](../../../packages/agent/src/discovery/epoch.ts#L46), [`serverParameters`](../../../packages/agent/src/tools/discovery/server-parameters.ts#L77). Track conversions and retained per-view bytes. | Cache by immutable version/reference. Some “duplicate” schemas intentionally differ (wire vs runtime refinement vs human signature); audit identity and digest semantics first. |
| Per-command output/text has multiple products with different limits. | [`commandResult`](../../../packages/agent/src/tools/command/output.ts#L176), [`follow`](../../../packages/agent/src/tools/command/index.ts#L206), [`result`](../../../packages/agent/src/tools/files/read.ts#L225), [`search`](../../../packages/agent/src/tools/files/grep.ts#L148). Read maps, joins, redacts, byte-counts, renders partials during binary search, then constructs structured copies. Grep accumulates per-pattern matches, clips code-points with Array.from and decodes buffers. | Instrument count of encoded bytes, temporary buffers/text, peak memory and first progress. Keep per-range or per-pattern quotas, source labeling, token calibration and saved copy identical. |
| SCM publication and watch adapters use multiple subprocess and provider pipelines. git-publish.ts is over 1,000 lines, with target preparation, staging, Git subprocess handling, branch/current/index movement, retry and receipt generation. | [`cmd`](../../../packages/agent/src/scm/git-publish.ts#L99), [`prepare`](../../../packages/agent/src/scm/git-publish.ts#L287), [`runStep`](../../../packages/agent/src/scm/git-publish.ts#L615), [`readGitConfig`](../../../packages/agent/src/scm/repository.ts#L168), [`workspaceDiff`](../../../packages/agent/src/scm/inspection.ts#L172). Count Git child startups, NUL/UTF-8 and Buffer conversions, per-untracked-path Git diff, duplicate forge reads and page aggregates. | Separate infrastructure cost from effects. Never combine steps whose prior snapshots, error exits, ordering, cancellation or version fences are observable. Parallel status reads already exist in prepare. |
| Several places rebuild capability maps and helper snapshots when only a view discriminator changed. | [`conversationCatalogue`](../../../packages/agent/src/tools/helpers/catalog.ts#L31), [`startChild`](../../../packages/agent/src/tools/helpers/bootstrap.ts#L70), [`refreshConversationDiscovery`](../../../packages/agent/src/tools/discovery/index.ts#L179), [`openBrokerCatalogue`](../../../packages/agent/src/discovery/catalogue-client.ts#L138). Measure view regeneration, frozen prompt/definition copies and roster lifetime. | Cache on all scope inputs and invalidate on visible tool, access, skill, thread/project/role/binding or stored schema change. Preserve exact context and child lineage. |
| Durable boundary glue spans generic Hudson executor, native extensions, script and nested tools, MCP, browser-guard and owner-approved resumption. | [`beforeToolChain`](../../../packages/agent/src/registry/tool-hooks.ts#L263), [`afterToolChain`](../../../packages/agent/src/registry/tool-hooks.ts#L345), [`preparedExecutor`](../../../packages/agent/src/registry/prepared-effect.ts#L206), [`approvedMcpOperation`](../../../packages/agent/src/discovery/mcp-effects.ts#L67). Measure closure/memo/DTO overhead separately from journal latency. | Establish byte-for-byte replay and crash equivalence before deduplicating. The same effect identity can be represented in different receipts to prove different state transitions. |

These are source-based allocation candidates. This shard contains no benchmark result, so it supplies no evidence yet for the Phase 4 speed or memory targets.


## Coverage

166 files inventoried, including 147 TypeScript files, 4 vendored executables, and 15 JSON, grammar, license, Markdown or empty files. TypeScript was parsed from the full contents, including local declarations, and vendored artifacts were inspected as shipped. This is a static map of the current checkout.
