# M20 · App conversation and shell

Baseline Hudson `ee847b2dd45fa25a217b95d572878b5c93648827`, read from the current checkout. The assigned app paths had no local changes. Flow paths are relative to `packages/app/src` unless otherwise stated. Use the index to jump to declarations and read the exact copy, parameters, fallbacks and conditions.

[Architecture](#1-app-shell-and-conversation-architecture) · [Routes](#route-tree-and-navigation) · [Transcript](#transcript-streaming-and-reading-position) · [Composer](#composer-queue-interactions-and-captures) · [Needs you](#needs-you-device-deferral-and-projectchief-inspection) · [Shortcuts](#keyboard-palette-and-focus) · [Parity](#4-parity-critical-inventory) · [Optimization](#5-architectural-smells-duplication-large-files-and-hot-path-allocation-candidates) · [Source index](#source-index)

## 1. App shell and conversation architecture

`@hudson/app` installs preferences, builds the TanStack route tree, feeds directory and thread replicas to the shell, binds platform capabilities to controls, and routes actions to client controllers or SSP. `@hudson/client` owns directory projections, thread rows, conversation/queue projections, drafts, dispatch, command resolution and preference contracts. `@hudson/elements` renders supplied rows, composers, request cards and viewers. `@hudson/ui` supplies shell styling and widget primitives. Preserve these responsibilities when replacing the binding layer. Agent prompts, pinned context, memory injection, compaction, tools and execution remain in the owning agent, runner, host and project modules mapped in M06–M14. The anchors below identify text that the app constructs or forwards.

- `create-app.tsx:createShell` installs preferences and panel registrations, creates `ShellLaunch`, builds foreground/background routers, binds badges/notifications and owns close. `createDefaultBrowserApp` builds browser platform, device identity and hub transport dependencies. `shell.ts` exposes lazy browser creation alongside explicit and offline factories. `routes/__root.tsx:RootFrame` gates admission and pairing and installs theme, tooltips, toaster, keyboard, shared capture and settings dialog. `Shell` supplies sidebar, skip link, status/connectivity, project/account scope, hidden search launcher, titlebar, panel hosts, outlet and compact tabs.
- `launch.ts:ShellLaunch` owns the view snapshot and lifetime around client persistence, outbox, directory pager, visit sender, thread leases and device session. `window-sessions.ts:WindowSessions` owns per-host SSP sessions and transport choice. Window sessions are connection lifetimes. Restart uses route/preferences and cache. Device preferences retain last route, host/workspace, follow-up, keybindings and panel preference/sizes. Modal and tab identities, search and active DOM focus are local.
- Generic and scoped routes bind `thread-content.tsx:ThreadContent`. It composes a read-only replica or writable `ThreadStore` with `ConversationViewerBinding`, `ActionableConversationPane` and `ThreadConversation`. Structural subscriptions and per-key subscriptions keep token streaming separate from whole-pane changes. `ThreadFooter` composes interaction dock, owner review, queue and composer. Inactive conversation has separate scope and branch controls.
- Sidebar binds client-projected rows and host/project groupings. The panel registry controls inspector/bottom content and shell layout moves those hosts across dock, sheet, drawer and maximised states. Keyboard connects native commands, DOM event dispatch and context supplied by mounted views. Compact touch replaces persistent sidebar with a Threads landing, route back affordance and primary tabs. `ProjectScope` and the project inspector bind project/account records separately from conversation rows.
- Project, handoff, payment, request and work-item forms preserve exact protocol operations, ids, revisions and receipts. The first-draft path, empty-thread suggestions, slash commands, owner review and plan text, and the memory import wizard contain owner/model-facing text or transformations. Read literal copy at the anchors. M21 owns adjacent settings, setup, hosts, hub, events, usage, spaces and other unassigned subdirectories.

## 2. Complete file-by-file index

The [source index](#source-index) inventories **231 files**. It covers 77 direct source/declaration files, 71 files in `conversation/` including CSS and its declaration, 36 in `routes/`, 15 in `sidebar/`, five in `panels/`, three in `layout/`, 13 in `keyboard/`, ten in `project-inspector/` and the package manifest. Direct source patterns include `projects-index.css.d.ts`. Its adjacent top-level CSS lies outside those patterns. The index identifies public and internal symbols. Read inline handlers and effects under the named owning declarations.

## 3. Flows, actions and state machines

### Route tree and navigation

`route-tree.gen.ts` enumerates TanStack paths, IDs and parents. The route branches below are root children except the nested Settings tree. Trailing-slash forms are index routes. `routes.ts:createAppRouter` uses optional supplied history/context, panel error/illustrated 404 defaults and URLSearchParams string parsing/stringification with null/undefined omission.

| Route | Wiring and navigation contract |
| --- | --- |
| `/` | Empty index outlet. Compact touch renders directory here. On bare initial root, `createShell` can replace with the remembered route, then with `/new` (desktop/enrolled) or `/pair` if still untouched when ready. |
| `/new` | `NewPage/NewDraft` validate `host`, `ws`, `project`, derive destinations, workspace, onboarding and Pi/external harness availability and bind shared first draft. New command takes host/workspace from current thread then prefs. Choose location omits both while retaining project. |
| `/t/$threadId` | `ThreadRoute` binds validated `c/e/i/panel/item`. `e` accepts legacy `at`, digits or number, safe integer ≥0. `c` disallows slash. `i` takes jump priority over `e`. |
| `/projects` | List/filter/order and pending setup. `create=true` opens project creation. |
| `/p/$projectId/`, `/p/$projectId/$tab` | `ProjectThreadPage/ScopedThread` mount manager conversation and project workspace. Only entering the literal `events` tab without explicit panel redirects by replace, setting `panel=project&item=events` and preserving decoded search. |
| `/p/$projectId/staff/$staffId/`, `/p/$projectId/staff/$staffId/t/$threadId` | Staff primary and explicit side thread. Shared scoped screen with project/staff breadcrumb and side-thread identity. Lookup against directory can resolve after initial navigation. |
| `/chief` | Chief workspace, scoped account and briefing, shared-capture consumption from nonempty `title/text/url` and normal thread jump/viewer selectors. `directoryThreadAt` resolves Chief primary thread. |
| `/needs-you?item=` | Directory-projected groups with selected detail, notification and thread-jump handoffs. |
| `/archive` | Held archived threads with title/workspace/host filter and direct thread links. |
| `/today` | Chief daily view using account snapshot, briefing, open loops, errands and schedules. `TodayPage` binds capture, local date/cadence labels and account mutations. |
| `/hosts/`, `/hosts/$hostId` | Host list/details. Host detail validates the host id and tab, drops an explicit overview selector on tab change, and delegates to `HostScreen`. |
| `/spaces/`, `/spaces/$slug` | Spaces directory and board. Keep navigation type augmentation, board/service/access states and create/export affordances. |
| `/pair`, `/welcome` | `PairPage` reads invitation and owns focus/resolution and redirects. Pairing allowed on web/mobile or with enrollment port. `WelcomePage` chooses account setup and local/remote onboarding. Device boundary handles active, revoked/signed-out and erase/unsent paths. |
| `/settings`, `/settings/` | Settings frame and index. On non-mobile, projected history can retain prior shell behind a dialog. Close returns route and focus. Compact web and mobile use inline settings. |
| `/settings/{account,advanced,appearance,browser,channels,general,keyboard,models,notifications,payments,preauthorisations,projects,storage,tools,usage}` | Child bindings. Preserve route-specific search in preauthorisations and usage, Apple host status in tools, cache/export/diagnostics in storage and account/device notification controls. |

`launch.ts:threadAt/directoryThreadAt` resolve generic and Chief/project/staff roles. `project-panel-routes.ts:threadCentrePath` chooses role-aware URLs. `launch.navigate` itself creates a generic thread URL with optional `c`. `conversation/search/routes.ts:threadLink` accepts credential-free `hudson://thread/<id>` and same-origin web `/t/` links. Project segments are Overview, Team, Events, Memory, Sources, Files, Usage. Chief segments are Needs you, Projects, Activity, Scheduled, Memory, Channels. `ScopedThread`, `ProjectSegments` and `firstProjectPanel` own the centre/segment/inspector split. Preserve their distinct routes and defaults.

Restore checks same-origin route shape, excludes hash/pair/root and desktop welcome, and only acts on initial bare root. Async fallback checks original router key and admission again. Resolved navigation remembers an eligible href and previous distinct thread/path. Remote archive/delete/removal of the active thread replaces with usable previous route or desktop `/new` / other `/`, with reason and available device name surfaced. Mobile pushes mapped deep links and suppresses repeat pairing. `Shell` retains sidebar width in prefs and narrow offcanvas state transient for widths 768 through `639 + sidebar.width`. Native sidebar value takes precedence when present. `compact-navigation.tsx` requires compact plus coarse pointer, renders directory at root, and hides tabs while a resolved thread or software keyboard is open. Keyboard geometry uses the safe-bottom CSS value and VirtualKeyboard bounding rect, observed through VisualViewport and geometry events. Back uses browser history if available or replaces to root. Tabs are Threads and Needs you, plus Today and Chief when Chief exists and Projects when the merged project list is nonempty. Capture appears with Chief, taps haptics and runs the same command as the shell.

`ScopedThread` uses project name editing, goal, event-health and project actions for manager context. Staff context shows project breadcrumb, staff title and optional side-thread title. The horizontal staff strip links Manager to the project centre. Staff buttons mark the selected staff role, show a bell for an open attention item on that role's thread, and open the staff inspector. Compact manager view adds `ProjectSegments`. Chief Feeds links to `panel=chief&item=channels` and the header renders the latest account briefing if available. Preserve the present search-consumer split: `StartupConnection` reads raw `c` at shell level and layout consumes raw `panel/item`; the scoped workspace passes `search={{}}` into `ThreadContent` while the generic thread route passes its validated search.

### Window lifetime, transport and restart

1. `ShellLaunch.open/#readDirectory` is lazy and admission-gated. Opens persistence with cache preference, lifecycle flush and departure recovery. Loads device attention, wires outbox, draft and directory, resolves cached/enrolled principal and falls back to desktop local author. Writable replicas and capture paths require author plus outbox. DeviceSession owns admission key, cross-store notices, revocation and unsent/erase state.
2. `select` fences stale requests with thread lifetime, handles unknown/deferred host lookups and uses explicit `c` or active conversation. Read cached state before promoting leases. `openChild` separately acquires cold → visible and releases on abort. `presented` starts dispatch, promotes current lease to focused and binds links, presence and directory. Directory patches drive data/announcements, restores, cache writes, remote-delete cleanup and departure. Follow `#resumeLookup/#reachableDirectoryHosts` and `#watchVisits/#flushVisits` for deferred resolution and focus/visibility-dependent visits.
3. `#createReplica` fences entry loader completion by source host **and placement epoch**. On moved signal, request destination carrier and reevaluate leases. Clear provisional destination when directory confirms and update writable composer host with placement. `ShellThreadLeases` keys resident and write chain by id plus conversation. Eviction aborts, saves replica/anchor and closes draft. A new cache read waits prior writes. Forget/erase discards and drains to prevent resurrecting deleted drafts. Preserve restore dedup and `discardAfterRestore`.
4. `WindowSessions.#host/#requestOpen/#hostChanged` constructs one SSP session per host, deduplicates opens, retains a new carrier during attach and checks host identity. Individual waiter abort leaves shared open alive. Disconnect suspends auto connection and clears active port/open; resume permits later reconnect. Direct state excludes blocked/waiting and mailbox requires availability plus hub live/unblocked. Send/reconcile preserve original command carrier, using `sendSessionMutation` for direct and the mailbox port otherwise. Connection test measures ready session or a disposable 15 s probe.
5. `enqueue` validates mutation/client-callable schema then persists to outbox. `settle` examines receipts and retains rejected/restored/conflict rows for submissions, interaction answers, project creation and drafts; other rejected ordinary actions may be removed. `persistForReload` drains first draft, lease/draft writes and outbox/cache, then surfaces volatile storage. Relative thread MRU is window-local with 100-entry cap and frozen cycle until ordinary navigation.

### Panels, resizing and sidebar

- `panels/store.ts` scopes by thread id or route pathname and keys tabs by serialized kind plus item-or-null. Tabs track region, last/active, maximised, owner choice and ten closed entries. Owner/route choices beat proactive opens. Lazy registrations accept duplicate object identity only. Deferred URL/restore intent can resolve on registration. Selection mirrors per-thread prefs and URL with self-write suppression. External search removal clears both regions unless project default rules win. Closing chooses next then previous within region; reopen recovers position; cycling wraps. Hide preserves tabs and removes visibility. Focus version is distinct from the visible tab.
- `shell-layout.tsx` places inspector full drawer in compact, side sheet until main width 900 px, with dock retained to 876 px. Bottom docks outside compact. Compact with both open uses the selected sheet and region tabs and closes both on dismissal/CloseWatcher. Opening a compact thread panel pushes history with `hudsonPanelReturn` and can dismiss via Back; other search changes replace with preserved search/hash and no scroll reset. Only thread routes receive panel search writes. `panels/hosts.tsx:StableHost` owns actual instances/portals; keep-mounted viewers preserve state and have hidden/inactive behavior.
- `layout/panel-axis.ts:usePanelAxis` validates per-panel-composition percentage layout and persists user-requested pixels. Inspector and horizontal centre minima 360 px; bottom minimum 120 and vertical centre 240; both capped at 70%. Capacity excludes separator. Directional arrows step 16 px, Home/End select min/max and Enter collapses/expands. ResizeObserver/RAF refits preferred pixels without persisting programmatic clamps. Layout hides/inerts ordinary tree under maximise, keeps error boundaries and prefers details/terminal for an empty toggle.
- `ShellSidebar` maps directory gestures to route/dialog/actions. `DirectorySidebar` owns roving focus, range selection, expansion, paging and pin drag. Client projections supply accessible names, status, unread, location and ordering. `groups.tsx/sections.tsx` assemble host, pinned, workspace and nested project/staff groups. Preserve loading/reach, collapsed counts, onboarding, desktop account footer and compact root directory.
- `sidebar/menus.tsx`, `shell-dialogs.tsx`, `row-mutations.ts`, `archive.ts` and `shell-actions.ts` hold exact actions, host menu, rename/pin/reorder, mark read/unread, link, bulk archive/unarchive and undo, move, stop and permanent delete. Keep selection/focus after mutation and reversibility conditions. `ShellLaunch.dropFiles` requires saved/enrolled thread, navigates, waits for matching attachment binder with cancellation and 30 s deadline and uses both drop and target lifetimes.
- `menus.tsx:entries` distinguishes bulk Archive/Mark as read/Pin/Move from single-row groups. Single row can have Raise and resume for budget; details include Regenerate title, Stop, Pause/Resume, copy link/id/workspace and desktop-local open workspace. Remaining groups contain Pin/Unpin, Mark as read/unread, Rename, Fork, pin-order up/down, Move, Archive/Unarchive and Delete. Connected-only entries present a disabled reason. `row-mutations.ts:reversibleListChange` snapshots prior pin/title, settles when online, and undo removes unsent queued commands before falling back to inverse mutation. Host menu dispatch covers retry/connect/disconnect, repair/open, settings/usage/inference/pair routes, address copy, app update, container/local service install/start/update and restart/resume routing.
- `archive.ts:archiveRows/reverse` skips already-archived rows in a bulk archive. Single row toggles. Register undo for applied prefix even after a later row fails. Undo in reverse order, removes queued unsent first, checks authoritative lifecycle/freshness and newer revision before recognizing already-restored, and retains remaining changes if undo fails partway.
- `StableHost/Frame` distinguishes a scoped selected tab's visibility from its renderer's `active` state and supplies an action portal. Keep hidden/inert semantics, selected-tab/title focus after version changes, collapsed tab chooser for maximised/diff/browser, Back to split view, maximise/restore and close controls. `project-segments.tsx:ProjectSegments` treats Conversation as inspector hide, Overview/Team as direct tabs and Events in More as the dedicated event panel. A deep link to project Events follows the route's own default above.

### Transcript, streaming and reading position

- `ThreadContent` renders reading/opening/looking/missing/unreachable statuses before binding exact thread and conversation, binds model, host/workspace and access toolbar, and wires port lifetimes and remedies. Same-project manager→primary staff links without explicit target selectors open staff inspector; targeted links use the generic conversation route. `BrowserHandoffFocus` finds matching browser handoff and opens target session unless previously acted on under its scope. A project staff primary conversation, side thread, child tab or historical branch must never acquire the wrong writer.
- `transcript-pane.tsx:ThreadPresentation/SubscribedPane/RecordedPane` accepts live or recorded rows. `layout.ts:useLayout` derives cached structural projection, tracks separate live-turn/streaming and builds grouped turn metadata and entry bounds. `SubscribedRow` uses per-key subscription through `bind.ts:useRow` (whole-replica fallback if unavailable). Preserve stable keys, grouping, child/marker/summary row anchoring, step presentation states, newest eligible suggested replies, and quiet Chief step behavior. `ConversationFrame:item/RowContents` wires block and step rendering, file and viewer edges, footer actions and filter/disclosure. Preserve running/final/failure/pause variants, a live step opened by reading or focus, and forced results on needs-user/error turns.
- `ConversationFrame` chooses virtual via explicit override or `conversation.virtualize` preference. Ordinary window uses 200 rows at ≤639 px and 600 otherwise, half-window steps and 64-row live tail slack. A saved older anchor starts one quarter-window before it. `window.ts:transitionWindow` stages simultaneous removal/addition through shared retained keys and a RAF. Earlier/later range controls preserve first visible nonmarker and offset across prepend or sliding window; sentinels use three viewport heights, stop while pending and respect release. `paging.ts:observeHistory` watches actual earlier/gap mounts, deduplicates in-flight requests, uses separate abort and accommodates resized/materialized controls. Keep window movement separate from network `loadEarlier/fillGap`. Read bounds bound retained history; a live tail clears them. Resume refusal offers explicit Reload; viewing an inactive branch sets row read-only state.
- `virtual.tsx:VirtualConversationContent` uses measured width, size estimates, cached per-width row heights capped at 1,000, first earlier control retention, anchor-to-end, live tail padding, reveal/position ports, turn metadata over visible range, reaction to streaming growth and user interruption. Keep cached fallback estimates and scroll compensation when cells change height before viewport. Measure viewport and footer against existing layout before changing thresholds.
- `scroll-anchor.ts:firstVisibleAnchor/restoreAnchor/observeReadingPosition` identifies first visible key+offset and restores against real geometry. Restore temporarily materializes up to twelve neighbors on each side, maintains placement through resize/mutation and yields to real input. `scroll-release.ts` handles scroll release, focus and selection. `ConversationFrame` restores persisted anchor or first places the virtual key, observes persistence on scroll/visibility/page lifetime, and follows end on request with textarea focus. It also transfers forward Tab from the last footer control back to the last message actions once. `row-entrance.ts` separates eligible live appends from cached/paged rows and honours reduced motion.
- `conversation/search/controller.ts` owns scope-local query-open and jump targets. `search/index.tsx:ThreadSearch` maps entry/interaction and host search results to projected rows with cancellation; the client can materialize a distant match before reveal. `search/highlight.ts:scrollToSearchLocation` locates text range in rendered DOM, scrolls and maintains transient CSS highlight. Preserve prompt traversal, anchor-release and focus restoration; search loading and stale replies cannot scroll a different thread.

### Composer, queue, interactions and captures

1. **Existing thread.** `composer-availability.ts` projects archive, incompatible, suspension and migration with distinct remedy and source-connected status. `composer-remedies.tsx` links host/model/usage and background-consent action. `BoundComposer` subscribes controller and attachment preview snapshots, loads and flushes draft under lifetime, wires run status, supports retained edit, answer and normal message modes and reflects availability. It passes default/opposite routing to `ComposerController.send`; authoritative submit and stop semantics are in `packages/client/src/thread/composer/controller.ts`. Running acceptability and queue state determine steer/current run versus follow-up/after-run. Images, targeting, mailbox/offline and stale run/branch behavior remain client/host decisions. Preserve request IDs, author, text/parts/order, whenBusy, pending/error restore, retry and accepted/consumed state transitions.
2. **Controls and keyboard.** Send and opposite send, newline, stop with keep/drop queue, resume queue, edit/remove/send-now queued item, retry pending/refused/not delivered, edit last via empty Up, cancel queue edit/Escape, answer toggle/Escape, context meter compact, model/effort and access, file picker and voice, suggestions and command/mention menus. `packages/client/src/thread/composer/queue-actions.ts:ComposerQueueActions` is the owner of queue edit, removal, send-now promotion/steer and cancellation/undo semantics. Follow `BoundComposer.execute/submit/command`, `ThreadConversation.handleRowAction`, `ThreadFooter`, `NewThreadComposer` and elements composer handlers together when mapping key to operation. Preserve idempotency and optimistic edit restoration on incomplete delivery.
3. **Text and contextual actions.** Exact pure draft command match `new|model|fork|side|compact|refresh|plan` with slash and trailing whitespace. Refresh is offered to manager/Chief and sends `thread.compact` mode refresh; compact and plan retain their respective SSP params. Draft cleared only if still equal to the command draft. Composer menu distinguishes text triggers and command surface, guards edits against stale text, preserves caret/range/replacement. `thread-composer-replicas.ts` constructs thread/agent/project references and owner/bundled/thread/workspace/project skill choices, includes fork ancestors with cycle guard, filters availability/enabled and preserves workspace suffix. Thread store skills supersede replicated skill suggestions when available. MCP prompts fetch lazily on demand; confirm args in dialog; insert the returned text only against the recorded draft/range. `EmptyThreadSuggestions.starters` provides literal prompts selected by container/workspace. Suggested reply trims selected text and submits with current whenBusy only for active branch. `ReviewDraft/readReviewSource` supplies quoted diff/file text to owner review and preserves revision/source details. Pending external-harness reviews use `harness.review.dispatch/dismiss`, optional whenBusy, and separate reauthentication/resume/switch-to-Pi actions.
4. **Files.** `createComposerAttachments` binds client attachment controller, SSP uploader and worker SHA-256. `dropComposerFiles/localReference` classifies desktop workspace files/folders into in-root references and attaches outside files; prefs/platform determine support. Preserve drag/drop, picker, paste and pasted-text provenance, image dimensions/thumbnails, previews, progress, retry, removal and abort. Desktop image lightbox differs from compact panel; placed downloads and Markdown images resolve through blob history/cache. `queueThreadMessage` stages capture attachments, checks manual disconnect/offline and uses 15 s connect timeout for uploads; emits per-item progress, deduplicates by id/hash, saves cacheable thumbnail and uses followUp if any image, steer otherwise. Queue text can be used while attachments require direct readiness. Preserve distinction between durable stored references and files pending upload.
5. **Voice.** `useLocalVoiceDictation` tracks idle/recording/transcribing, in-flight permission/start, per-host unavailability and per-mount browser consent. Prefer ready host with MediaRecorder; select MIME, collect bounded chunks, auto-stop below protocol clip cap, then `speech.transcribe` with body and normalized MIME. Transient errors keep local retry, unsupported/unavailable register a host reason. Browser recognition starts only with explicit consent and compatible API; declining clears remembered host-unavailable reason for next local retry. Ignore toggle while transcribing/starting, stop current recorder/recognizer when recording, and release media/call/recognizer on abort or unmount. Append trimmed transcript via `appendDictatedText` to current draft without erasing edits.
6. **New thread.** `routes/new.tsx:NewDraft` and `new-thread-composer.tsx` bind first-draft text/edit/save, location chooser, work/access, native Pi profiles and eligible external harness/profile/model/effort/mode, inherited project, keyboard/newline/cancel and foreground/background send. `send-first-thread.ts:sendFirstThread` calls `FirstThreadDrafts.beginSend`, validates text and attachment blobs, schema-checks create; dispatches `thread.create` or `harness.thread.create` with stable creation request, retains confirmed created id, opens at intended point, uploads in draft order with cause-derived IDs, resolves verified active conversation by directory or interactive subscription, submits first message with deterministic canonical draft-based request id and finishes only matching draft/request. Preserve title derivation (first trimmed line ≤120, attachment name, fallback), progress/error stages and create-before-first-message restart recovery. `ChiefCapture`, `ChiefSharedDraft` and `MobileSharedDraft` maintain different capture destination, dedup/consumption and attachment upload paths while preserving user text. Check `FirstDraftText` for coalesced, serialized and failed edits.
7. **Interaction Salver.** `ConversationInteractions` lazily mounts dock and retains it through resolution. It can present the preparing-question state from streaming ask input. `ThreadFooter` chooses oldest answerable blocking question/decision (created time then id) for answer mode, passes expected revision and keeps a recovered receipt when a respond loses a race. `OutboxInteractions` binds `ThreadAnswers`, direct/hub/offline delivery, reading bodies and elicitation actions. Preserve default/manager-derived notice, already-resolved/not-found feedback, focus transfer, numbered choices, answer/dismiss/deny/skip and plan draft editing, with notification answer scope and request revision. `InboxInteraction` uses independent visible thread channel scoped to host/thread and selected id. Its loading, reconnect and no-longer-waiting states differ. Browser, checkout, review, plan and permission interactions route their specific platform operations through the same resolve path.

| Transition | Exact source seam and invariant |
| --- | --- |
| Compose → durable submit | `ComposerController.send/submitDraft` flush the draft and preserve its revision check. Submit derives URI references from owner text, runs `reviewMessage` with associated comments/source reader, validates transformed text, serializes `thread`, `conversationId`, `references`, text `content`, attachment metadata and `whenBusy`. Outbox retains draft and submission metadata (owner author, idle/busy, conversation, references). Only the same unchanged draft is cleared after enqueue. Queued-edit send restores the previous writer. Opposite selection flips steer/followUp only when live and without images. |
| Queue edit, remove, promote, reopen or stale race | `ComposerQueueActions.act/recover/#withdraw/#apply` journals `[thread, conversation, "queue-action"]` with `withdraw` and `submit` request IDs, and resumes stage withdraw → apply. Atomically remove local unsent and advance stage, or withdraw acknowledged item by SSP; another operation must finish first. Distinguish uncertain withdrawal, already placed and confirmed withdrawal. Send-now resubmits original as steer (image forces followUp); edit saves original/mode/restore ID plus previous writer. Cancel edit resubmits original with original mode and retained ID before restoring previous writer. |
| Pause/stop/resume | Composer uses `thread.interrupt` with actual bound run and queue `keep` or `withdraw`, `thread.continue` for resume. Row Pause/Resume invoke `thread.suspend` / `thread.resume`. Row Stop finds live run and opens confirmation when appropriate. Independent `thread.tool.stop` requires active conversation, still-running step/task and positive branch id, with deterministic request using step start, thread, branch, task and call. |
| Interaction press and reply | `OutboxInteractions` keeps tab origin in sessionStorage `hudson.answer-tab`; matches recovered result on host/thread and localId origin/request, skips an in-flight press, acknowledges read. Mailboxed answer offers withdrawal only on live hub and reports race if already left. No transport shows reconnect. Elicitation secrets use `ThreadAnswers.deliverSecrets` when session is present, and owner plan draft remains local to the replica. |
| Text/audio attachment preparation | `attachment-hash.worker.ts` streams four MiB slices. Dictation uses one-second MediaRecorder slices and auto-stop slack 256 KiB below protocol byte limit. Check supported MIME order, transient/unsupported classification, browser recognition callback payload handling and append spacing in `voice-dictation.ts`. |
| First-send navigation and host change | `NewThreadComposer.send` uses the launch draft's send lifetime beyond the route lifetime. Foreground opens only while still mounted on `/new`; on failure returns by replace only if that opened thread is still foreground. Background stays put. `NewDraft` restores host/workspace preference and clears harness/profile/mode/model state when the new host cannot use the saved harness. |

### Branching, moves, thread toolbar and viewers

- `thread-actions/index.tsx:resolveThreadAction/ActiveDialog` maps row target and source conversation to fork/rewind/move. Preview rewind against selected entry and branch; keep file restore option, branch divergence/preview checks, saved prefill and same-request retry. `thread.fork` carries entry, title, host and workspace. `ScopedActionablePane` handles draft fork/side from current head, side opens returned id in conversation panel, ordinary fork opens created thread. A historical rewind adds `conversationId` and `continueFromHere: true`. `ShellLaunch.rewind` replaces same-branch prefill or saves for matching destination branch. Assistant regenerate uses a deterministic request from source thread, branch, owner entry and original timestamp, with `restoreFiles: false, mode: "regenerate"`, then waits for active branch change even on uncertain receipt. Preserve move source/destination, active branch and all ambiguous outcomes.
- Move/teleport uses host reach and migration state, with preview `thread.move.plan` and mutation `thread.move`. `prepareMoveTransfer` provisions disposable direct source/destination sessions for supported unix/ssh topology and owner bridge, validates host/carrier and checks progress; it races bridge failure against call, preserves cause and carries transfer beyond dialog where already accepted/ongoing. Preserve migration id, progress, move-in/out placement restrictions and routing rebind after ownership change. There is no separate teleport mutation in this slice.
- `ThreadHeader:Toolbar/HeaderMenu/ThreadActions` binds native titlebar inset/fullscreen, compact back/sidebar toggle, breadcrumbs/MRU-related history, title rename with focus return, status mark, host reach/location/workspace, usage and sandbox job, primary details/terminal/changes/browser/files toggles and additional applicable panels. Overflow folds usage and controls into the menu and compacts host label; preserve priority and availability. Menu includes usage, Back/Forward where applicable, copy Markdown/link/id/directory, fork, move, native/browser new window, archive/unarchive and permanent delete. `thread-header-access.tsx` binds inherited/current access, platform capability options, `access.get` and durable `access.set` via receipt. Composer access uses the same binding. `thread-header-actions.tsx:transcriptMarkdown` renders copyable ordered transcript markers/blocks/steps across history.
- **Hold everything** is `keyboard/hold-everything.ts:holdEverything`, a palette/native command (`app.hold-everything`) without a default chord, alongside the thread composer and row stop paths. Desktop selects this-device host (waits up to 5 s for discovery), other surfaces choose focused thread/host route/last host or a sole host. Sends `control.halt {scope:"host",set:true}`, coalesces concurrent presses and retains per-host request id on uncertain reply. Retry uses that same id; distinguish applied/already held and unavailable/failed feedback. Row stop uses its own current run logic in `sidebar/shell-dialogs.tsx`. Tool stop/undo/payment/checkout are in `conversation/steps/`.
- **Capability controls.** `ThreadHeaderAccess` spreads the parsed current setting and replaces only level, settles and refetches, then displays ack only for the same thread and summary revision. Sealed is disabled for external harness outside container/sandbox; show host-specific no sandbox/no apps hints and preserve reported access reason and additions. `steps/effects.ts:undoToolEffect` requires saved callable mutation evidence, uses recorded request id or canonical cause, and signs owner skill-install undo with account/device identity. `steps/checkout.ts:openCheckout` validates owner result before platform external open with private-checkout error on failure. `steps/payment.ts:readPayment` reads ledger and original preauthorisation, wired through payment evidence context.
- **Panel catalog.** `details` in `create-app.tsx`; `project`, `staff`, `chief` in `project-panels.ts`; event panels via adjacent registration; transcript viewers in `viewers/commands.ts:viewerSurfaces`: file, diff, output, terminal (bottom), plan, conversation, mcp-app, html-render, ui-spec, browser, artifact, thread-info, trace, preview. Keep stable mounted kinds terminal/diff/preview/mcp-app/html-render/ui-spec/conversation. Preserve target encodings for paths/line refs, blob ids, named attachments, turn/call/thread/uncommitted diff scopes, current conversation and browser session/host. `viewers/surfaces.tsx` dispatches actual implementations and after-turn checks. Keep browser live deltas, screenshot/input and handoff authority/cancellation, terminal resource/session lifetime, preview/native split, tool output and diff revision, child/cache identity, sanitized/download handling and internal app/HTML/UI spec frame action ports. Exact schemas, blob readers and per-panel calls are linked in the index.

### Needs you, device deferral and project/Chief inspection

- `directory-screens.tsx:AttentionPage/SelectedRequest` uses `getAttentionGroups` and renders selected item by URL. Wide list/detail with a ≥900 px placeholder, compact rendering uses the same choice and route. Retain latest selected budget row after it disappears. Up/k and Down/j wrap, s snoozes and d dismisses outside edit fields. Buttons handle direct snooze 1 h, evening 18:00 (next day at/after 17:30), tomorrow 08:00, next Monday 08:00, or dismiss with null expiry. Reset search via replace and toast after persistence. Project/thread budget raise, decision by id, account sign-in, interaction, browser handoff, project and host destinations preserve their exact id selectors and `i/panel/item` or preauthorisation parameters. Blank state is “All clear” / idle cup. `ProjectAttention` provides inline detail and first-three/all variants with remainder route; Chief and Today present account/project activity.
- `personal-attention.ts:PersonalAttention` writes deferral and pending mutation atomically in client user store with monotonic updatedAt and request id, broadcasts cross-window, loads/prunes expired rows and schedules next expiry, then syncs. Flush pending oldest first; retain new mutation when ack is for old ID, skip expired pushes, merge remote clears/timeouts/legacy and revision rules while preserving pending local edits. `AttentionSyncBridge` binds Chief host or local authority with reach/manual disconnect check and syncs on direct/online. Hidden set changes directory presentation, not underlying request resolution.
- `sidebar/arrival.ts`, `announcements.tsx`, `shell-badges.ts` and `shell-notifications.ts` distribute arrivals and count across sidebar/compact bell, accessible live regions, device badge/favicon and host/hub delivery. Notifications retain 500 records, map replacement tags, queue missing mobile actions, and require mobile/account/answer-option match for a verified native approval. Answer press uses notification origin, with fallback navigation when answer fails or is unavailable. Preserve policy, direct/mobile/platform routes, tab focus, replacement and hover pause, bounded history and F6/Undo toast affordance. Host/hub sequence and receipt remain distinct. Preserve states for answered elsewhere, no-longer-waiting, disconnected and repeated presses.
- `project-scope.tsx` binds project/account stores according to route and available authority. `ProjectInspector` chooses project/staff/Chief region, parses record families, uses projected facts and lazy subpanels. Project Overview, Team, Events, Memory, Sources, Files, Usage, staff profile and Chief Needs you, Projects, Activity, Scheduled, Memory, Channels are navigable surfaces. Preserve goal/handbook saves, owner edit and delegate choices, staff hiring/approval and grants, linked roles/work items, pending decisions, report proof/acceptance, waits, billing and event overlays. Project records operations and exact params are located under their component names and `project.op` or `account.op` call sites.
- `conversation/project-presentation.tsx:ProjectRecordDetails` reads revisioned `presentation:<kind>` via project/account authority. Cards for needs_you, project_proposal, role_proposal, setup_plan, work_item_reference, staff_reference, routing_receipt and memory_receipt have distinct links, mutation paths and error/stale behavior. Keep structured reference id/source sequence and body rendered to owner. `project-inspector/memory/import-wizard.tsx:HUDSON_MIGRATION_PROMPT` is the literal owner copy/export prompt, including required Markdown sections, privacy exclusions and restrictions. Preserve separate portable parser, section import/export, preview/edit choices, idempotent submit/receipt counts, revision history/provenance, pages, retire/history/conflict and maintenance interactions. See M14 for underlying projection and prompt memory behavior.

| Inspector seam | Record/action ownership |
| --- | --- |
| Project Overview and header | `ProjectInspector.Overview` reads status updates, pending decisions, report and budget; `ProjectTextField` chooses `project_update` versus `charter_revise`; `ProjectHeaderActions` handles `project_pause/resume/archive/delete` with their controls and destinations. |
| Team and staff | `TeamLedger`, `ProjectTeamAction`, `StaffProfile`, `AddProjectRole` carry role state and topology. Preserve staff charter patches for title/summary/handbook/model class and effort, retire/replace/reinstate/area change/pause/resume, scoped access/duties/reviews, hire receipts and preauthorisations. |
| Work, decisions and report | `WorkItemDetailDialog` reads evidence/review and owns available mutations for current item. `ProjectDecision` picks project/account authority and supplies revision with `decision_answer`. `ReportAcceptance` sends `work_owner_accept`; `ProjectReportProof` supplies captured evidence and `AskForUpdate` sends a distinct request. |
| Memory | `MemoryRecords` selects project/account target. `MemoryEntryActions` distinguishes entry edit/pin/unpin/retire/restore/forget/rule, supports charter revision and `memory_apply`. The portable wizard uses account `memory_apply`; regular Markdown compatibility import uses `memory_import`. Keep conflicts/briefings/retired/history/consolidation/pending forget/stale/promotions and Wiki page disclosures and reads separate. |
| Chief account and Today | `parseTodaySnapshot` and associated schemas, `ChiefActions`, `ChiefScheduleEditor`, `TodayPage.runAccountOp`. Preserve queued/running/waiting_owner/done/failed/expired/cancelled errands, owner loop close/defer/drop, date/time parsing, schedule edit/toggle, activity and briefing. |

### Keyboard, palette and focus

`keyboard/scope.tsx:KeyboardScope/WindowRegistry` installs once per window, derives platform and active DOM context, merges registered context sources and watches device prefs. `keyboard/binding.ts:mountKeyboard` guards IME, composing keycode, AltGraph, native recorder and cancelled events; handles physical punctuation/Alt fallback, window-capture versus local composer keys, two-stroke same-target 500 ms timing, repeat only for list commands, natural @ and / insertion, and 200 ms jump hints while Mod held. F6 yields to actionable toast before normal region cycle. Commands and bindings can differ by surface and availability. `keyboard/regions.ts` queries visible sidebar rows, dedups, numbers viewport-intersecting first nine, cycles sidebar→shell content→composer→inspector→bottom, and observes region disappearance to restore local active row/tab, writer or main. Keep no focus stealing when a valid new focus has already landed. Drawers/dialogs and picker restoration additionally use their own primitives. `keyboard/settings.tsx` retains binding validation, recorder, conflict and preference reset behavior.

`command-palette.tsx:PaletteLauncher/CommandPalette`, `shell-search.tsx`, `directory-palette-data.tsx`, `palette-surface.tsx`, `directory-search-host.ts` join commands/disabled reasons and data search. Preserve command vs directory modes, clear/open/close behavior, source/category identity and local/remote result ordering, cancellation, entry targets and fallback; `app.search` and `app.palette` are distinct. Keep active element on close and shortcut descriptions consistent with effective rules. `ShellCommands` binds native command stream and local commands for settings/window/new, attention, project/Chief, zoom, terminal, pin/unread/archive/link, history, undo, focus, visible/MRU and numbered jumps. `panels/hosts.tsx:usePanelCommands`, `composer.tsx:BoundComposer`, sidebar keyboard handling and elements own contextual commands; registration/availability controls dispatch even where default rule is installed. The default chord table below is derived from the client source in declaration order.

The predicates `thread`, `composer`, `dock`, and `list` expand to their respective focus/open flag plus `!overlayOpen`. “Same” means a shared desktop/web rule. `Mod` resolves by platform. Last applicable resolution and owner overrides are in `packages/client/src/commands/registry.ts`. Browser-owned reservation data lives in `keyboard/availability.ts`.

| Command | Desktop | Web | Predicate |
| --- | --- | --- | --- |
| `app.palette` | `Mod+K`, `Mod+Shift+P` | Same | — |
| `app.keyboard-shortcuts` | `Mod+/` | Same | — |
| `app.settings` | `Mod+,` | — | — |
| `thread.new` | `Mod+N` | `Mod+Shift+O` | — |
| `thread.choose-location` | `Mod+Shift+O` | `Alt+Shift+O` | — |
| `app.new-window` | `Mod+Shift+N` | — | — |
| `chief.open` | `Mod+.` | Same | — |
| `chief.capture` | `Mod+Shift+.` | Same | — |
| `attention.open` | `Mod+Shift+Y` | `Alt+Shift+Y` | — |
| `project.new` | `Mod+Alt+N` | Same | — |
| `list.undo` | `Mod+Z` | Same | `!inputFocus && !overlayOpen` |
| `app.zoom-in` | `Mod+=` | — | — |
| `app.zoom-out` | `Mod+-` | — | — |
| `app.zoom-reset` | `Mod+0` | — | — |
| `sidebar.toggle` | `Mod+B` | Same | `!inputFocus` |
| `list.toggle-order` | `Mod+Alt+U` | Same | — |
| `app.search` | `Mod+Shift+F` | Same | — |
| `thread.previous` | `Mod+Shift+[` | `Alt+Up` | — |
| `thread.next` | `Mod+Shift+]` | `Alt+Down` | — |
| `thread.mru-next` | `Ctrl+Tab` | `Alt+Shift+Down` | — |
| `thread.mru-previous` | `Ctrl+Shift+Tab` | `Alt+Shift+Up` | — |
| `thread.jump.1` | `Mod+1` | `Ctrl+Alt+1` | — |
| `thread.jump.2` | `Mod+2` | `Ctrl+Alt+2` | — |
| `thread.jump.3` | `Mod+3` | `Ctrl+Alt+3` | — |
| `thread.jump.4` | `Mod+4` | `Ctrl+Alt+4` | — |
| `thread.jump.5` | `Mod+5` | `Ctrl+Alt+5` | — |
| `thread.jump.6` | `Mod+6` | `Ctrl+Alt+6` | — |
| `thread.jump.7` | `Mod+7` | `Ctrl+Alt+7` | — |
| `thread.jump.8` | `Mod+8` | `Ctrl+Alt+8` | — |
| `thread.jump.9` | `Mod+9` | `Ctrl+Alt+9` | — |
| `attention.next` | `Mod+Alt+A` | Same | `!dockFocus` |
| `app.back` | `Mod+[` | — | — |
| `app.forward` | `Mod+]` | — | — |
| `focus.next` | `F6` | Same | — |
| `focus.previous` | `Shift+F6` | Same | — |
| `composer.focus` | `Mod+L` | `Shift+Escape` | — |
| `thread.rename` | `Mod+Alt+R` | Same | `thread` |
| `thread.rename` | `F2` | Same | `list` |
| `thread.pin` | `Mod+Alt+P` | Same | `thread` |
| `thread.mark-unread` | `Mod+Shift+U` | Same | `thread` |
| `thread.archive` | `Mod+Shift+A` | `Alt+Shift+A` | `thread` |
| `thread.copy-link` | `Mod+Alt+L` | Same | `thread` |
| `thread.fork` | `Mod+Alt+O` | Same | `thread` |
| `thread.move` | `Mod+Alt+T` | Same | `thread` |
| `thread.find` | `Mod+F` | Same | `thread` |
| `thread.previous-prompt` | `Mod+Alt+Up` | Same | `thread` |
| `thread.next-prompt` | `Mod+Alt+Down` | Same | `thread` |
| `composer.send` | `Enter` | Same | `composer` |
| `composer.newline` | `Shift+Enter` | Same | `composer` |
| `composer.opposite-follow-up` | `Mod+Enter` | Same | `composerFocus && !overlayOpen && threadRunning` |
| `composer.send-background` | `Mod+Enter` | Same | `composerFocus && !overlayOpen && !threadOpen` |
| `composer.send-fork` | `Mod+Alt+Enter` | Same | `composer` |
| `composer.stop` | `Escape` | Same | `composerFocus && !overlayOpen && threadRunning` |
| `composer.rewind` | `Escape Escape` | Same | `composerFocus && !overlayOpen && threadOpen && !threadRunning` |
| `composer.edit-last` | `Up` | Same | `composerFocus && !overlayOpen && composerEmpty` |
| `composer.attach` | `Mod+U` | Same | `composer` |
| `composer.model` | `Mod+Shift+M` | `Alt+Shift+M` | `composer` |
| `composer.access` | `Mod+Alt+Y` | Same | `composer` |
| `composer.next-host` | `Mod+Alt+E` | Same | `composerFocus && !overlayOpen && !threadOpen` |
| `composer.dictate` | `Mod+Shift+Space` | Same | `composer` |
| `composer.mention` | `@` | Same | `composer` |
| `composer.slash` | `/` | Same | `composer` |
| `request.focus` | `Mod+Alt+A` | Same | `thread` |
| `request.choose.1` | `1` | Same | `dock` |
| `request.choose.2` | `2` | Same | `dock` |
| `request.choose.3` | `3` | Same | `dock` |
| `request.choose.4` | `4` | Same | `dock` |
| `request.choose.5` | `5` | Same | `dock` |
| `request.choose.6` | `6` | Same | `dock` |
| `request.choose.7` | `7` | Same | `dock` |
| `request.choose.8` | `8` | Same | `dock` |
| `request.choose.9` | `9` | Same | `dock` |
| `request.submit` | `Enter` | Same | `dock` |
| `request.skip` | `Mod+Backspace` | Same | `dock` |
| `request.deny` | `Escape` | Same | `dock` |
| `panel.toggle` | `Mod+Alt+B` | `Alt+Shift+R` | — |
| `panel.diff.toggle` | `Mod+Shift+D` | `Alt+Shift+D` | `thread` |
| `panel.files.toggle` | `Mod+Shift+E` | Same | `thread` |
| `panel.preview.toggle` | `Mod+Shift+B` | `Alt+Shift+P` | `thread` |
| `panel.plan.toggle` | `Mod+Shift+L` | Same | `thread` |
| `panel.bottom.toggle` | `Mod+J` | `Alt+Shift+J` | — |
| `panel.terminal.toggle` | `` Ctrl+` `` | Same | — |
| `panel.terminal.new` | `` Ctrl+Shift+` `` | Same | — |
| `panel.tab.next` | `Mod+Alt+Right` | `Alt+Shift+Right` | `inspectorOpen` |
| `panel.tab.previous` | `Mod+Alt+Left` | `Alt+Shift+Left` | `inspectorOpen` |
| `panel.tab.close` | `Mod+W` | `Mod+Alt+W` | `inspectorOpen` |
| `panel.tab.reopen` | `Mod+Shift+T` | `Mod+Alt+Shift+T` | — |
| `panel.maximize` | `Mod+Shift+\` | Same | `inspectorOpen` |
| `list.up` | `Up` | Same | `list` |
| `list.down` | `Down` | Same | `list` |
| `list.first` | `Home` | Same | `list` |
| `list.last` | `End` | Same | `list` |
| `list.open` | `Enter`, `Space` | Same | `list` |
| `list.expand` | `Right` | Same | `list` |
| `list.collapse` | `Left` | Same | `list` |
| `list.context` | `Shift+F10`, `ContextMenu` | Same | `list` |
| `list.extend-up` | `Shift+Up` | Same | `list` |
| `list.extend-down` | `Shift+Down` | Same | `list` |
| `thread.cycle-detail` | `Ctrl+O` (Mac) / `Ctrl+Alt+O` | Same | `thread` on Mac, `thread && !listFocus` otherwise |

`packages/client/src/commands/defaults.ts:quickComposerGlobalShortcut` defines `Alt+Space` → `composer.quick`, disabled by default. Keep plain sidebar/tree, separator, Needs you and action-dialog keys alongside registry rules. Owner key settings and native command delivery are separate entry points into the same equivalent operations.

## 4. Parity-critical inventory

Use the explicit route table, keyboard table, panel catalogue, request state machines and symbol index as the compatibility input. The high-risk intersections below need replay or scenario proof during the redo.

| Boundary | Required observation |
| --- | --- |
| Desktop, web, mobile and compact touch | Same initial and restored URL, deep-link query/hash and prefix rules, binding of role primary versus side thread, desktop modal settings projection versus compact inline, sidebar collapse/resize, back/focus/haptics, overlay traversal and software keyboard behavior. |
| Directory and list actions | Same projections, parent/group order, unread and accessible names, reach and arrival, collapse/pin/rename/order, roving focus and range selection. Exercise load/empty/error, pin drag, file drop, bulk mutation/undo, explicit and remote departure, and delete cleanup against saved data. |
| Dock/sheet/drawer/terminal | Same regions, per-thread scope, owner/proactive precedence, lazy pending tab, history/back, hidden/closed/reopened/maximised/tab-cycle state, resize/collapse constraints, persistence and mounted viewer identity. |
| Transcript and history | Same bytes and row/cursor identity through streaming, step grouping and disclosures, markers/branches/attachments, anchor and height restore, bounded ordinary window, virtual/cache layout, prepend/scroll compensation, load gaps, find/jump, suggested reply and footer focus. Compare disconnect, stale projection, archived and read-only historical branches. |
| Send/steer and queue | Same serialized text, review and attachment ordering, author, work/model/access settings and causal request ids; same active-run targeting, follow-up/order, steer interruption and offline/queued semantics. Exercise all send paths, opposite, send-now, stop keep/drop, resume, edit/cancel/retry/remove/undo, restored draft and rejected/uncertain/late receipt. Keep user prompts, tool results, skill invocations and preserved context bytes on the existing client/runner contract. |
| Launch, repair and transfer | First-message transaction resumes without duplicate thread/attachments/message; confirmed move binds target without stale source entries, rewind/regenerate follow actual branch, side-fork same viewer target, handoff/checkout/tool controls preserve scope and consent. Preserve cached read-only fallback and lifecycle drains. |
| Input and help | Same file picker/paste/drop/reference/image provenance and cloud voice consent/fallback; model/harness/access and compact/refresh/plan actions; command registration, exact hotkeys/predicates/effective ARIA, native integration and palette history, available sources and focus fallback. |
| Needs you / Salver | Same grouping/count, selected detail (including retained budget), inline project and thread dock paths, direct/mailbox answer and revision/idempotency, receipt on competing answer, default/manager resolution, body/evidence fetch, plan draft and late arrival. Same snooze/dismiss/expiry sync and notification route/answer replay. |
| Header and host controls | Same title/edit, location/status, budget, host hints, window chrome/overflow, panel toggles, menu exports/navigation/archive/delete, access read–modify–settle–read, distinction between tool/turn stop and host Hold everything plus uncertain recheck. |
| Project/Chief | Same scoped reads and versioned mutation effects, structured cards, action ordering, receipt/errors, report evidence, memory import/export prompts and privacy states, staff/profile/project pills and authorization roles. |

## 5. Architectural smells, duplication, large files and hot-path allocation candidates

These are source observations and testable hypotheses for Phase 4. There are no measured speed or memory results in this shard. Profile replay on the existing path before selecting changes.

| Evidence | Cost or boundary to investigate |
| --- | --- |
| `launch.ts` (1,267 lines), `transcript-pane.tsx` (943), `directory-screens.tsx` (801), `sidebar/index.tsx` (806), `thread.tsx` (757), `thread-header.tsx` (729), `project-inspector.tsx` (722), Chief actions (874) and memory import wizard (914). Generated route tree is 788 lines. | Separate ownership and lifetimes along transport, projection, rendering and action boundaries. Keep launch transitions stable during refactor. Generated route count has a different cost from runtime orchestration. |
| `ShellLaunch.#publish` emits whole launch views for status, draft and transport; `ThreadContent`, `ShellSidebar`, `Root/Shell`, header and project scope subscribe separately to launch and directory. Header/toolbar repeatedly derive host/thread identity. | Coarse root invalidation and duplicated directory selectors. Split stable route/session projections away from event streams and profile fan-out. Keep cache/ready/moved/last-route transitions observable. |
| `ThreadFooter` scans and sorts open interactions, rebuilds choices; `PendingReviewsSection` and `ThreadOutboxInteractions` use `useStoreRows`; dock scans rows for streaming ask and completed decisions; `useComposerReplicas` recreates all directory choices and skill scope membership. | Row-key granular rendering already exists. Measure auxiliary subscriptions during token streaming, use indexed client selectors or stable projections if they preserve order, current run and exact payload. |
| `layout.ts` caches structure, but `ConversationFrame` finds window and anchor, builds turn metadata and tests the tail. `window.ts:transitionWindow` allocates slice + two sets for a transition; virtual pass also groups visible turns. `scroll-anchor.ts` queries DOM, measures rows and uses observers. `RecordedPane` rebuilds a row map. | Inspect CPU/DOM for token-by-token, resize and prepend workloads. Preserve two-phase add/remove and read-position compensation while testing narrower update scopes and reused indexes. |
| `panels/store.ts:snapshot` clones all retained scopes/tabs on publish, `StableHost` maintains portals and some hidden tabs, `viewers/binding.tsx` tracks bindings through a module-level map/listener set, and commands retain diff selection and reveal maps. | Per-scope invalidation and retention accounting may reduce allocations/disposal leaks. Preserve visible versus mounted state, in-progress transfer/browser/terminal lifetime and deep-link URL suppression. |
| `keyboard/scope.tsx:windowCommandContext`, `regions.ts` and sidebar selectors query visible DOM and build arrays per action. The shortcut viewer enumerates commands/rules; `PaletteSurface` merges/reprojects data from independently updating sources. | Measure repeated key events/open palette on large directories. Caching needs invalidation for offcanvas, nested scope, scrolling, IME and portals. |
| `personal-attention.ts` reads all rows for one entry in several transactions and rebuilds maps/sets for sync. `AttentionPage` flattens groups each render. `project-inspector.tsx` and `TodayPage` combine replicated records and local form state/disclosures. | Track full-table clones and redundant refreshes. Index by key and project records only if ack/revision handling, pending conflict semantics and independent owner edits are preserved. |
| `directory-screens.tsx` statically binds thread content and project controls. The route tree statically imports all builders including large route pages. `conversation/pane.tsx` re-exports broad sets; `viewers/register.tsx` lazily loads one `surfaces.tsx` dispatcher that pulls many viewer implementations. Existing lazy boundaries include project usage/team/memory, panel sheet, dialogs and certain viewer features. | Verify actual shell chunk graph and evaluated modules; split per-capability when proven. Import shape gives candidate coupling, not bundle-size or load-time measurements. |
| `ThreadContent` fans props through viewer binding, conversation → actionable pane → transcript/footer/dock → elements. `ViewerThread` and panel/global preference ports offer side paths to similar state. `ThreadHeaderAccess` holds acknowledged level keyed by the exact summary rev; composer availability mirrors directory for a specific branch. | Trace same value through each invalidation before removing apparent duplicates. Some local copies bridge durable receipt versus delayed directory confirmation. Effect UI consolidation must keep that temporal distinction. |

## Source index

Each entry gives the file, its responsibility, and source anchors. Public includes explicit exports and re-exports. Symbols linked under implementation include named types, defaults, state and helpers, plus nested named declarations for large flows.

### Package and direct source modules

- [`packages/app/package.json`](../../../packages/app/package.json). Package entry points: `./announce`, `./browser`, `./web-push`, `./settings/browser`, `./settings/payments`, `./hub`, `./testing/platform-fixture`, `./testing/platform-shell`, `./shell`, `./routes`, `./command-palette`, `./appearance`, `./conversation`, `./conversation/viewers`, `./bind`, `./sidebar`, `./panels`, `./registration-rp`, `./prefs`, `./keyboard`, `./status-time`, `./thread-header`. React, TanStack Router, forms/validation and QR dependencies bind protocol/platform/client/shared/telemetry/UI/elements, with Playwright available for shell verification.

- [`add-project-role.tsx`](../../../packages/app/src/add-project-role.tsx). Project role form with goal/template schemas and project.op, pending local form state and success/error lifecycle.
  - Public: [`default AddProjectRole`](../../../packages/app/src/add-project-role.tsx#L25).
  - Implementation: [`goal`](../../../packages/app/src/add-project-role.tsx#L20), [`template`](../../../packages/app/src/add-project-role.tsx#L21), [`Template`](../../../packages/app/src/add-project-role.tsx#L22), [`Goal`](../../../packages/app/src/add-project-role.tsx#L23).
  - Nested: [`createGoal`](../../../packages/app/src/add-project-role.tsx#L78), [`submit`](../../../packages/app/src/add-project-role.tsx#L109), [`submit.field`](../../../packages/app/src/add-project-role.tsx#L114).
  - Operation and command literals: `project.op`.

- [`announcements.tsx`](../../../packages/app/src/announcements.tsx). Shared announcement bus, shell live-region pacing and directory patch event classification and deduplication.
  - Public: [`announce`](../../../packages/app/src/announcements.tsx#L16), [`ShellAnnouncer`](../../../packages/app/src/announcements.tsx#L21), [`DirectoryAnnouncements`](../../../packages/app/src/announcements.tsx#L105).
  - Implementation: [`AnnouncementOptions`](../../../packages/app/src/announcements.tsx#L6), [`Message`](../../../packages/app/src/announcements.tsx#L11), [`messages`](../../../packages/app/src/announcements.tsx#L14).
  - Nested: [`publish`](../../../packages/app/src/announcements.tsx#L29), [`receive`](../../../packages/app/src/announcements.tsx#L44), [`DirectoryAnnouncements.update`](../../../packages/app/src/announcements.tsx#L108).

- [`appearance.tsx`](../../../packages/app/src/appearance.tsx). Theme, zoom and appearance choices backed by device preferences and native window zoom capability.
  - Public: [`AppearanceSettings`](../../../packages/app/src/appearance.tsx#L66).
  - Implementation: [`Choice`](../../../packages/app/src/appearance.tsx#L9), [`Zoom`](../../../packages/app/src/appearance.tsx#L48).

- [`browser-device-keys.ts`](../../../packages/app/src/browser-device-keys.ts). Browser device-key port adapter for persistence-backed identity keys.
  - Public: [`browserDeviceKeys`](../../../packages/app/src/browser-device-keys.ts#L3).
  - Nested: [`withIdentity`](../../../packages/app/src/browser-device-keys.ts#L4), [`requireActive`](../../../packages/app/src/browser-device-keys.ts#L8).

- [`chief-capture.tsx`](../../../packages/app/src/chief-capture.tsx). Quick capture dialog, destination and attachment staging, hashing, upload-to-Chief and error/progress retention.
  - Public: [`default ChiefCapture`](../../../packages/app/src/chief-capture.tsx#L61).
  - Implementation: [`DraftAttachment`](../../../packages/app/src/chief-capture.tsx#L30), [`destinationToken`](../../../packages/app/src/chief-capture.tsx#L32), [`CaptureAttachment`](../../../packages/app/src/chief-capture.tsx#L34), [`resetAttachmentView`](../../../packages/app/src/chief-capture.tsx#L44), [`clearUploadedHost`](../../../packages/app/src/chief-capture.tsx#L49), [`computeCaptureHash`](../../../packages/app/src/chief-capture.tsx#L54).
  - Nested: [`updateAttachments`](../../../packages/app/src/chief-capture.tsx#L127), [`selectDestination`](../../../packages/app/src/chief-capture.tsx#L131), [`attachFiles`](../../../packages/app/src/chief-capture.tsx#L146), [`removeAttachment`](../../../packages/app/src/chief-capture.tsx#L215), [`applyProgress`](../../../packages/app/src/chief-capture.tsx#L225), [`handleDrop`](../../../packages/app/src/chief-capture.tsx#L246), [`send`](../../../packages/app/src/chief-capture.tsx#L297), [`retryAttachment`](../../../packages/app/src/chief-capture.tsx#L362).

- [`chief-shared-draft.tsx`](../../../packages/app/src/chief-shared-draft.tsx). Consumes the Chief-directed mobile shared draft and bridges it to that conversation.
  - Public: [`default ChiefSharedDraft`](../../../packages/app/src/chief-shared-draft.tsx#L5).

- [`command-palette.tsx`](../../../packages/app/src/command-palette.tsx). Palette props/discoverability facade and shell registry commands for opening command/directory modes.
  - Public: [`PaletteSurface`](../../../packages/app/src/command-palette.tsx#L17), [`CommandPaletteProps`](../../../packages/app/src/command-palette.tsx#L18), [`PaletteControls`](../../../packages/app/src/command-palette.tsx#L26), [`CommandPalette`](../../../packages/app/src/command-palette.tsx#L31), [`PaletteLauncher`](../../../packages/app/src/command-palette.tsx#L40).
  - Nested: [`toggle`](../../../packages/app/src/command-palette.tsx#L52).
  - Operation and command literals: `app.palette`, `app.search`.

- [`compact-navigation.tsx`](../../../packages/app/src/compact-navigation.tsx). Compact coarse-pointer navigation, software keyboard geometry, thread back, conditional tab bar/capture.
  - Public: [`useCompactTouchNavigation`](../../../packages/app/src/compact-navigation.tsx#L31), [`CompactThreadBack`](../../../packages/app/src/compact-navigation.tsx#L77), [`CompactNavigation`](../../../packages/app/src/compact-navigation.tsx#L216).
  - Implementation: [`coarsePointer`](../../../packages/app/src/compact-navigation.tsx#L23), [`subscribePointer`](../../../packages/app/src/compact-navigation.tsx#L25), [`keyboardGeometry`](../../../packages/app/src/compact-navigation.tsx#L41), [`subscribeKeyboard`](../../../packages/app/src/compact-navigation.tsx#L49), [`keyboardOpen`](../../../packages/app/src/compact-navigation.tsx#L62), [`CompactRoute`](../../../packages/app/src/compact-navigation.tsx#L69), [`useOpenThread`](../../../packages/app/src/compact-navigation.tsx#L71), [`tabStyle`](../../../packages/app/src/compact-navigation.tsx#L98), [`CompactTabs`](../../../packages/app/src/compact-navigation.tsx#L101).
  - Nested: [`triggerCapture`](../../../packages/app/src/compact-navigation.tsx#L113).

- [`create-app.tsx`](../../../packages/app/src/create-app.tsx). Explicit/offline/default browser factories, router and settings projection, service/session/transports, last route, close.
  - Public: [`createHudsonApp`](../../../packages/app/src/create-app.tsx#L172), [`createOfflineShell`](../../../packages/app/src/create-app.tsx#L187), [`createDefaultBrowserApp`](../../../packages/app/src/create-app.tsx#L221).
  - Implementation: [`details`](../../../packages/app/src/create-app.tsx#L24), [`createShell`](../../../packages/app/src/create-app.tsx#L34).
  - Nested: [`createShell.close`](../../../packages/app/src/create-app.tsx#L162), [`createDefaultBrowserApp.directory`](../../../packages/app/src/create-app.tsx#L321), [`createDefaultBrowserApp.close`](../../../packages/app/src/create-app.tsx#L338).

- [`create-thread-store.ts`](../../../packages/app/src/create-thread-store.ts). Constructs writable thread replica with composer/outbox, device departure storage and branch callback.
  - Public: [`createThreadStore`](../../../packages/app/src/create-thread-store.ts#L12).

- [`device-session.tsx`](../../../packages/app/src/device-session.tsx). Device admission, unsent records, cross-window sequence, sign-out/revoked session and device data erasure UI.
  - Public: [`DeviceSession`](../../../packages/app/src/device-session.tsx#L55), [`DeviceSessionBoundary`](../../../packages/app/src/device-session.tsx#L212).
  - Implementation: [`EndReason`](../../../packages/app/src/device-session.tsx#L20), [`Unsent`](../../../packages/app/src/device-session.tsx#L21), [`DeviceView`](../../../packages/app/src/device-session.tsx#L22), [`Notice`](../../../packages/app/src/device-session.tsx#L31), [`sessionKey`](../../../packages/app/src/device-session.tsx#L34), [`eraseLock`](../../../packages/app/src/device-session.tsx#L35), [`labelFor`](../../../packages/app/src/device-session.tsx#L37).
  - Nested: [`DeviceSession.bind`](../../../packages/app/src/device-session.tsx#L95), [`DeviceSession.#publish`](../../../packages/app/src/device-session.tsx#L103), [`DeviceSession.storeEnrollment`](../../../packages/app/src/device-session.tsx#L113), [`DeviceSession.restoreEnrollment`](../../../packages/app/src/device-session.tsx#L119), [`DeviceSession.#saveEnrollment`](../../../packages/app/src/device-session.tsx#L122), [`DeviceSession.#receive`](../../../packages/app/src/device-session.tsx#L136), [`DeviceSession.#begin`](../../../packages/app/src/device-session.tsx#L147), [`DeviceSession.#erase`](../../../packages/app/src/device-session.tsx#L156), [`DeviceSession.show`](../../../packages/app/src/device-session.tsx#L167), [`DeviceSession.close`](../../../packages/app/src/device-session.tsx#L205).

- [`directory-palette-data.tsx`](../../../packages/app/src/directory-palette-data.tsx). Adapts directory, reach, role-aware routes and host-wide message sources to palette.
  - Public: [`default DirectoryPaletteData`](../../../packages/app/src/directory-palette-data.tsx#L11).
  - Nested: [`DirectoryPaletteData.message`](../../../packages/app/src/directory-palette-data.tsx#L66), [`DirectoryPaletteData.search`](../../../packages/app/src/directory-palette-data.tsx#L82), [`search`](../../../packages/app/src/directory-palette-data.tsx#L99), [`pick`](../../../packages/app/src/directory-palette-data.tsx#L111).

- [`directory-screens.tsx`](../../../packages/app/src/directory-screens.tsx). Archive, selected request and Needs you split, project request strip, briefing and manager/staff/Chief workspace.
  - Public: [`ArchivePage`](../../../packages/app/src/directory-screens.tsx#L66), [`AttentionPage`](../../../packages/app/src/directory-screens.tsx#L235), [`ProjectAttention`](../../../packages/app/src/directory-screens.tsx#L521), [`ProjectThreadPage`](../../../packages/app/src/directory-screens.tsx#L797).
  - Implementation: [`ProjectTextField`](../../../packages/app/src/directory-screens.tsx#L1), [`ProjectDecision`](../../../packages/app/src/directory-screens.tsx#L4), [`BudgetRaise`](../../../packages/app/src/directory-screens.tsx#L7), [`ProjectSettings`](../../../packages/app/src/directory-screens.tsx#L54), [`formatLabel`](../../../packages/app/src/directory-screens.tsx#L57), [`useShell`](../../../packages/app/src/directory-screens.tsx#L61), [`SelectedRequest`](../../../packages/app/src/directory-screens.tsx#L166), [`ChiefBriefing`](../../../packages/app/src/directory-screens.tsx#L587), [`ScopedThread`](../../../packages/app/src/directory-screens.tsx#L620).
  - Nested: [`AttentionPage.defer`](../../../packages/app/src/directory-screens.tsx#L249).

- [`directory-search-host.ts`](../../../packages/app/src/directory-search-host.ts). Host-wide thread search with budget/limit, scope/result conversion and per-thread fallback.
  - Public: [`DirectoryMessage`](../../../packages/app/src/directory-search-host.ts#L13), [`searchDirectoryHost`](../../../packages/app/src/directory-search-host.ts#L18).
  - Implementation: [`Hit`](../../../packages/app/src/directory-search-host.ts#L7), [`limit`](../../../packages/app/src/directory-search-host.ts#L14), [`hostWide`](../../../packages/app/src/directory-search-host.ts#L15).
  - Operation and command literals: `thread.search`.

- [`directory-search.tsx`](../../../packages/app/src/directory-search.tsx). Convenience shell-search binding for a live launch.
  - Public: [`DirectorySearch`](../../../packages/app/src/directory-search.tsx#L4).

- [`format-bytes.ts`](../../../packages/app/src/format-bytes.ts). Shared human byte formatting used by device and attachment surfaces.
  - Public: [`formatBytes`](../../../packages/app/src/format-bytes.ts#L3).
  - Implementation: [`units`](../../../packages/app/src/format-bytes.ts#L1).

- [`handbook.tsx`](../../../packages/app/src/handbook.tsx). Maps contextual help topics, diagnostics and provider problems into handbook links and error help.
  - Public: [`handbookUrl`](../../../packages/app/src/handbook.tsx#L32), [`HandbookLink`](../../../packages/app/src/handbook.tsx#L77), [`Problem`](../../../packages/app/src/handbook.tsx#L109), [`problem`](../../../packages/app/src/handbook.tsx#L113), [`ErrorHelp`](../../../packages/app/src/handbook.tsx#L117), [`ProblemAlert`](../../../packages/app/src/handbook.tsx#L127), [`ProviderHelp`](../../../packages/app/src/handbook.tsx#L136).
  - Implementation: [`guides`](../../../packages/app/src/handbook.tsx#L9), [`Topic`](../../../packages/app/src/handbook.tsx#L27), [`Reference`](../../../packages/app/src/handbook.tsx#L28).

- [`hire-notices.ts`](../../../packages/app/src/hire-notices.ts). Watches staff hire outcomes and deduplicates/dispatches UI notice by route and result.
  - Public: [`describeHire`](../../../packages/app/src/hire-notices.ts#L23), [`observeStaffHires`](../../../packages/app/src/hire-notices.ts#L48).
  - Implementation: [`area`](../../../packages/app/src/hire-notices.ts#L7), [`notice`](../../../packages/app/src/hire-notices.ts#L8).
  - Nested: [`inspect`](../../../packages/app/src/hire-notices.ts#L57).

- [`hire-preauthorisations.tsx`](../../../packages/app/src/hire-preauthorisations.tsx). Renders scoped hiring authorisations, grant or removal state and amounts/terms.
  - Public: [`HirePreauthorisations`](../../../packages/app/src/hire-preauthorisations.tsx#L50).
  - Implementation: [`amount`](../../../packages/app/src/hire-preauthorisations.tsx#L11), [`terms`](../../../packages/app/src/hire-preauthorisations.tsx#L12), [`ref`](../../../packages/app/src/hire-preauthorisations.tsx#L27), [`notice`](../../../packages/app/src/hire-preauthorisations.tsx#L32), [`describe`](../../../packages/app/src/hire-preauthorisations.tsx#L38).
  - Nested: [`save`](../../../packages/app/src/hire-preauthorisations.tsx#L87).

- [`launch.ts`](../../../packages/app/src/launch.ts). Owner glue for identity, cached directory/leases, navigation, liveness, dispatch, restore, notifications, drafts and cleanup.
  - Public: [`ShellLaunch`](../../../packages/app/src/launch.ts#L92), [`directoryThreadAt`](../../../packages/app/src/launch.ts#L1246), [`threadAt`](../../../packages/app/src/launch.ts#L1263).
  - Implementation: [`disconnectedLink`](../../../packages/app/src/launch.ts#L55), [`idleLink`](../../../packages/app/src/launch.ts#L56), [`departureStorage`](../../../packages/app/src/launch.ts#L58), [`nextFrame`](../../../packages/app/src/launch.ts#L72), [`OpenThread`](../../../packages/app/src/launch.ts#L76), [`LaunchView`](../../../packages/app/src/launch.ts#L84).
  - Nested: [`ShellLaunch.saveNewDraft`](../../../packages/app/src/launch.ts#L96), [`ShellLaunch.run`](../../../packages/app/src/launch.ts#L104), [`ShellLaunch.bindAttachments`](../../../packages/app/src/launch.ts#L120), [`ShellLaunch.dropFiles`](../../../packages/app/src/launch.ts#L139), [`ShellLaunch.update`](../../../packages/app/src/launch.ts#L151), [`ShellLaunch.abort`](../../../packages/app/src/launch.ts#L157), [`ShellLaunch.settle`](../../../packages/app/src/launch.ts#L169), [`ShellLaunch.abort`](../../../packages/app/src/launch.ts#L176), [`ShellLaunch.retryProjectCreation`](../../../packages/app/src/launch.ts#L207), [`ShellLaunch.removeUnsent`](../../../packages/app/src/launch.ts#L211), [`ShellLaunch.#updateReach`](../../../packages/app/src/launch.ts#L223), [`ShellLaunch.updateApplication`](../../../packages/app/src/launch.ts#L247), [`ShellLaunch.sandboxKeeper`](../../../packages/app/src/launch.ts#L269), [`ShellLaunch.retryHost`](../../../packages/app/src/launch.ts#L282), [`ShellLaunch.disconnectHost`](../../../packages/app/src/launch.ts#L288), [`ShellLaunch.forgetHost`](../../../packages/app/src/launch.ts#L292), [`ShellLaunch.enqueue`](../../../packages/app/src/launch.ts#L297), [`ShellLaunch.deleteThread`](../../../packages/app/src/launch.ts#L312), [`ShellLaunch.#eraseDeletedThread`](../../../packages/app/src/launch.ts#L323), [`ShellLaunch.markRead`](../../../packages/app/src/launch.ts#L332), [`ShellLaunch.refreshProjectDirectory`](../../../packages/app/src/launch.ts#L384), [`ShellLaunch.#reachableDirectoryHosts`](../../../packages/app/src/launch.ts#L395), [`ShellLaunch.#awaitingDirectory`](../../../packages/app/src/launch.ts#L405), [`ShellLaunch.#resumeLookup`](../../../packages/app/src/launch.ts#L408), [`ShellLaunch.firstMessageTarget`](../../../packages/app/src/launch.ts#L424), [`ShellLaunch.deviceStorage`](../../../packages/app/src/launch.ts#L429), [`ShellLaunch.enrolBrowser`](../../../packages/app/src/launch.ts#L436), [`ShellLaunch.accountId`](../../../packages/app/src/launch.ts#L448), [`ShellLaunch.directorySource`](../../../packages/app/src/launch.ts#L451), [`ShellLaunch.enrolled`](../../../packages/app/src/launch.ts#L455), [`ShellLaunch.rewind`](../../../packages/app/src/launch.ts#L467), [`ShellLaunch.release`](../../../packages/app/src/launch.ts#L488), [`ShellLaunch.openAttention`](../../../packages/app/src/launch.ts#L508), [`ShellLaunch.openAttention`](../../../packages/app/src/launch.ts#L512), [`ShellLaunch.openAttention`](../../../packages/app/src/launch.ts#L517), [`ShellLaunch.loadBody`](../../../packages/app/src/launch.ts#L536), [`ShellLaunch.deferAttention`](../../../packages/app/src/launch.ts#L546), [`ShellLaunch.receiveHubNotice`](../../../packages/app/src/launch.ts#L552), [`ShellLaunch.bindWebNotifications`](../../../packages/app/src/launch.ts#L555), [`ShellLaunch.hostSnapshot`](../../../packages/app/src/launch.ts#L560), [`ShellLaunch.hostStore`](../../../packages/app/src/launch.ts#L563), [`ShellLaunch.updateVisibility`](../../../packages/app/src/launch.ts#L594), [`ShellLaunch.#publish`](../../../packages/app/src/launch.ts#L648), [`ShellLaunch.persistForReload`](../../../packages/app/src/launch.ts#L652), [`ShellLaunch.open`](../../../packages/app/src/launch.ts#L663), [`ShellLaunch.#report`](../../../packages/app/src/launch.ts#L668), [`ShellLaunch.#readDirectory`](../../../packages/app/src/launch.ts#L675), [`ShellLaunch.#presence`](../../../packages/app/src/launch.ts#L811), [`ShellLaunch.#restore`](../../../packages/app/src/launch.ts#L819), [`ShellLaunch.#flushVisits`](../../../packages/app/src/launch.ts#L827), [`ShellLaunch.#watchVisits`](../../../packages/app/src/launch.ts#L834), [`ShellLaunch.update`](../../../packages/app/src/launch.ts#L840), [`ShellLaunch.#releaseThread`](../../../packages/app/src/launch.ts#L880), [`ShellLaunch.select`](../../../packages/app/src/launch.ts#L892), [`ShellLaunch.#loadThreadComposer`](../../../packages/app/src/launch.ts#L1019), [`ShellLaunch.#createReplica`](../../../packages/app/src/launch.ts#L1022), [`ShellLaunch.stillOwned`](../../../packages/app/src/launch.ts#L1058), [`ShellLaunch.presented`](../../../packages/app/src/launch.ts#L1102), [`ShellLaunch.syncPresence`](../../../packages/app/src/launch.ts#L1121), [`ShellLaunch.hubChanged`](../../../packages/app/src/launch.ts#L1132), [`ShellLaunch.close`](../../../packages/app/src/launch.ts#L1226).
  - Operation and command literals: `thread.delete`.

- [`mobile-shared-draft.tsx`](../../../packages/app/src/mobile-shared-draft.tsx). Receives native shared content, records capture and opens the relevant owner draft route.
  - Public: [`default MobileSharedDraft`](../../../packages/app/src/mobile-shared-draft.tsx#L48).
  - Implementation: [`Capture`](../../../packages/app/src/mobile-shared-draft.tsx#L20), [`saveCapture`](../../../packages/app/src/mobile-shared-draft.tsx#L21).
  - Nested: [`MobileSharedDraft.changed`](../../../packages/app/src/mobile-shared-draft.tsx#L68), [`MobileSharedDraft.resume`](../../../packages/app/src/mobile-shared-draft.tsx#L89), [`keep`](../../../packages/app/src/mobile-shared-draft.tsx#L105).

- [`new-project-dialog.tsx`](../../../packages/app/src/new-project-dialog.tsx). Project setup form, host/location, work/model/cadence/source selections, queued project creation and recovery.
  - Public: [`default NewProjectDialog`](../../../packages/app/src/new-project-dialog.tsx#L55).
  - Implementation: [`sourceKindLabels`](../../../packages/app/src/new-project-dialog.tsx#L25), [`modelClassLabels`](../../../packages/app/src/new-project-dialog.tsx#L31), [`effortLabels`](../../../packages/app/src/new-project-dialog.tsx#L36), [`windowLabels`](../../../packages/app/src/new-project-dialog.tsx#L41), [`workKindLabels`](../../../packages/app/src/new-project-dialog.tsx#L47).
  - Nested: [`submit`](../../../packages/app/src/new-project-dialog.tsx#L110), [`submit.field`](../../../packages/app/src/new-project-dialog.tsx#L116), [`submit.lines`](../../../packages/app/src/new-project-dialog.tsx#L117).
  - Operation and command literals: `account.op`.

- [`palette-surface.tsx`](../../../packages/app/src/palette-surface.tsx). Lazy command dialog/search UI, identity-aware items, incremental sources, cancellation and action navigation.
  - Public: [`default PaletteSurface`](../../../packages/app/src/palette-surface.tsx#L242).
  - Implementation: [`labels`](../../../packages/app/src/palette-surface.tsx#L24), [`itemLabel`](../../../packages/app/src/palette-surface.tsx#L32), [`itemValue`](../../../packages/app/src/palette-surface.tsx#L33), [`equalItems`](../../../packages/app/src/palette-surface.tsx#L34), [`emptySources`](../../../packages/app/src/palette-surface.tsx#L35), [`SourceResult`](../../../packages/app/src/palette-surface.tsx#L36), [`SearchSession`](../../../packages/app/src/palette-surface.tsx#L40), [`PaletteSearch`](../../../packages/app/src/palette-surface.tsx#L48).
  - Nested: [`publish`](../../../packages/app/src/palette-surface.tsx#L64), [`search`](../../../packages/app/src/palette-surface.tsx#L74).

- [`panel-boundary.tsx`](../../../packages/app/src/panel-boundary.tsx). Route/error panel and scoped React error boundary, with retry/reset behavior.
  - Public: [`PanelProblem`](../../../packages/app/src/panel-boundary.tsx#L5), [`PanelBoundary`](../../../packages/app/src/panel-boundary.tsx#L51).
  - Nested: [`copyDetails`](../../../packages/app/src/panel-boundary.tsx#L16), [`PanelBoundary.getDerivedStateFromError`](../../../packages/app/src/panel-boundary.tsx#L56), [`PanelBoundary.render`](../../../packages/app/src/panel-boundary.tsx#L59).

- [`personal-attention.ts`](../../../packages/app/src/personal-attention.ts). Persistent local deferral, cross-window hidden set, expiry scheduling and revisioned host pull/push reconciliation.
  - Public: [`SnoozePreset`](../../../packages/app/src/personal-attention.ts#L10), [`AttentionDeferral`](../../../packages/app/src/personal-attention.ts#L12), [`AttentionPushOptions`](../../../packages/app/src/personal-attention.ts#L19), [`AttentionPushOutcome`](../../../packages/app/src/personal-attention.ts#L24), [`AttentionSync`](../../../packages/app/src/personal-attention.ts#L29), [`SnoozePresetOption`](../../../packages/app/src/personal-attention.ts#L39), [`snoozePresetOptions`](../../../packages/app/src/personal-attention.ts#L46), [`snoozeUntil`](../../../packages/app/src/personal-attention.ts#L68), [`AttentionSyncSessionPool`](../../../packages/app/src/personal-attention.ts#L98), [`createHostAttentionSync`](../../../packages/app/src/personal-attention.ts#L103), [`bindAttentionSync`](../../../packages/app/src/personal-attention.ts#L207), [`syncAttentionNow`](../../../packages/app/src/personal-attention.ts#L225), [`deferAttentionWithPreset`](../../../packages/app/src/personal-attention.ts#L234), [`PersonalAttention`](../../../packages/app/src/personal-attention.ts#L246).
  - Implementation: [`attentionDeferralRow`](../../../packages/app/src/personal-attention.ts#L87), [`attentionPushResult`](../../../packages/app/src/personal-attention.ts#L94), [`PENDING_KEY_PREFIX`](../../../packages/app/src/personal-attention.ts#L165), [`StoredAttentionDeferral`](../../../packages/app/src/personal-attention.ts#L167), [`PendingAttentionMutation`](../../../packages/app/src/personal-attention.ts#L174), [`isPendingAttentionMutation`](../../../packages/app/src/personal-attention.ts#L183), [`isStoredAttentionDeferral`](../../../packages/app/src/personal-attention.ts#L194), [`activeInstances`](../../../packages/app/src/personal-attention.ts#L204), [`syncBindings`](../../../packages/app/src/personal-attention.ts#L205).
  - Nested: [`createHostAttentionSync.pull`](../../../packages/app/src/personal-attention.ts#L108), [`createHostAttentionSync.push`](../../../packages/app/src/personal-attention.ts#L129), [`PersonalAttention.clock`](../../../packages/app/src/personal-attention.ts#L287), [`PersonalAttention.setSync`](../../../packages/app/src/personal-attention.ts#L290), [`PersonalAttention.#refresh`](../../../packages/app/src/personal-attention.ts#L294), [`PersonalAttention.#scheduleSync`](../../../packages/app/src/personal-attention.ts#L299), [`PersonalAttention.#flushPending`](../../../packages/app/src/personal-attention.ts#L302), [`PersonalAttention.#executeSync`](../../../packages/app/src/personal-attention.ts#L382), [`PersonalAttention.syncNow`](../../../packages/app/src/personal-attention.ts#L461), [`PersonalAttention.syncFromHost`](../../../packages/app/src/personal-attention.ts#L479), [`PersonalAttention.load`](../../../packages/app/src/personal-attention.ts#L482), [`PersonalAttention.defer`](../../../packages/app/src/personal-attention.ts#L512), [`PersonalAttention.clear`](../../../packages/app/src/personal-attention.ts#L548).
  - Operation and command literals: `account.op`.

- [`prefs.ts`](../../../packages/app/src/prefs.ts). Bridges storage and platform to installed window device preferences and fallback Web Storage adapter.
  - Public: [`PreferencePort`](../../../packages/app/src/prefs.ts#L11), [`installDevicePrefs`](../../../packages/app/src/prefs.ts#L23), [`browserPreferenceStorage`](../../../packages/app/src/prefs.ts#L99).
  - Implementation: [`PreferenceView`](../../../packages/app/src/prefs.ts#L10), [`global`](../../../packages/app/src/prefs.ts#L17).
  - Nested: [`Window`](../../../packages/app/src/prefs.ts#L18), [`installDevicePrefs.view`](../../../packages/app/src/prefs.ts#L36), [`installDevicePrefs.syncPreview`](../../../packages/app/src/prefs.ts#L42), [`changed`](../../../packages/app/src/prefs.ts#L54), [`installDevicePrefs.subscribe`](../../../packages/app/src/prefs.ts#L75), [`installDevicePrefs.close`](../../../packages/app/src/prefs.ts#L91).

- [`product-consent.ts`](../../../packages/app/src/product-consent.ts). Maps platform to telemetry client and publishes client registration changes.
  - Public: [`telemetryFor`](../../../packages/app/src/product-consent.ts#L9), [`onTelemetry`](../../../packages/app/src/product-consent.ts#L12), [`registerTelemetry`](../../../packages/app/src/product-consent.ts#L20).
  - Implementation: [`clients`](../../../packages/app/src/product-consent.ts#L4), [`listeners`](../../../packages/app/src/product-consent.ts#L5), [`announce`](../../../packages/app/src/product-consent.ts#L6).

- [`product-crash-frames.ts`](../../../packages/app/src/product-crash-frames.ts). Shapes client crash stack frames for product telemetry.
  - Public: [`productCrashFrames`](../../../packages/app/src/product-crash-frames.ts#L3).
  - Nested: [`add`](../../../packages/app/src/product-crash-frames.ts#L25).

- [`product-telemetry-feed.ts`](../../../packages/app/src/product-telemetry-feed.ts). Typed directory/feature observation feeds used by shell and transport telemetry.
  - Public: [`observeProductDirectory`](../../../packages/app/src/product-telemetry-feed.ts#L5), [`bindProductDirectory`](../../../packages/app/src/product-telemetry-feed.ts#L8), [`observeProductFeature`](../../../packages/app/src/product-telemetry-feed.ts#L24), [`bindProductFeatures`](../../../packages/app/src/product-telemetry-feed.ts#L27).
  - Implementation: [`listeners`](../../../packages/app/src/product-telemetry-feed.ts#L4), [`Feature`](../../../packages/app/src/product-telemetry-feed.ts#L18), [`FeatureSource`](../../../packages/app/src/product-telemetry-feed.ts#L22), [`featureListeners`](../../../packages/app/src/product-telemetry-feed.ts#L23).

- [`product-telemetry.ts`](../../../packages/app/src/product-telemetry.ts). Installs telemetry lifecycle/reporting, classification, host facts/crash/feature/update observation.
  - Public: [`installClientTelemetry`](../../../packages/app/src/product-telemetry.ts#L42).
  - Implementation: [`UpdateObservation`](../../../packages/app/src/product-telemetry.ts#L15), [`UpdateFacts`](../../../packages/app/src/product-telemetry.ts#L22), [`BuildInfo`](../../../packages/app/src/product-telemetry.ts#L26), [`failureKind`](../../../packages/app/src/product-telemetry.ts#L399).
  - Nested: [`record`](../../../packages/app/src/product-telemetry.ts#L63), [`recordUpdates`](../../../packages/app/src/product-telemetry.ts#L67), [`desktopUpdates`](../../../packages/app/src/product-telemetry.ts#L85), [`firstUse`](../../../packages/app/src/product-telemetry.ts#L92), [`census`](../../../packages/app/src/product-telemetry.ts#L97), [`add`](../../../packages/app/src/product-telemetry.ts#L142), [`changed`](../../../packages/app/src/product-telemetry.ts#L236), [`feature`](../../../packages/app/src/product-telemetry.ts#L291), [`report`](../../../packages/app/src/product-telemetry.ts#L314), [`sampleActiveHosts`](../../../packages/app/src/product-telemetry.ts#L335), [`resume`](../../../packages/app/src/product-telemetry.ts#L362).
  - Operation and command literals: `host.facts`, `diagnostics.crashes.list`.

- [`project-activity.tsx`](../../../packages/app/src/project-activity.tsx). Project audit/capability timeline, usage amounts, local currency formatting and loaded/error states.
  - Public: [`ProjectActivity`](../../../packages/app/src/project-activity.tsx#L159).
  - Implementation: [`record`](../../../packages/app/src/project-activity.tsx#L11), [`AuditRow`](../../../packages/app/src/project-activity.tsx#L44), [`response`](../../../packages/app/src/project-activity.tsx#L45), [`currencyFormats`](../../../packages/app/src/project-activity.tsx#L46), [`currencyFormat`](../../../packages/app/src/project-activity.tsx#L47), [`amount`](../../../packages/app/src/project-activity.tsx#L55), [`readActivity`](../../../packages/app/src/project-activity.tsx#L70), [`Loaded`](../../../packages/app/src/project-activity.tsx#L158).
  - Nested: [`undo`](../../../packages/app/src/project-activity.tsx#L228).
  - Operation and command literals: `audit.query`, `capability.history`.

- [`project-artifact.tsx`](../../../packages/app/src/project-artifact.tsx). Loads and displays versioned project file/record artifacts and their metadata.
  - Public: [`default ProjectArtifact`](../../../packages/app/src/project-artifact.tsx#L31).
  - Implementation: [`artifact`](../../../packages/app/src/project-artifact.tsx#L11), [`ArtifactProps`](../../../packages/app/src/project-artifact.tsx#L24), [`ArtifactVersion`](../../../packages/app/src/project-artifact.tsx#L78).
  - Nested: [`load`](../../../packages/app/src/project-artifact.tsx#L98).

- [`project-budget.tsx`](../../../packages/app/src/project-budget.tsx). Compact project budget presentation and usage inspector link.
  - Public: [`ProjectBudget`](../../../packages/app/src/project-budget.tsx#L3).

- [`project-decision.tsx`](../../../packages/app/src/project-decision.tsx). Record-backed decision detail and owner resolution with revision and receipt.
  - Public: [`ProjectDecision`](../../../packages/app/src/project-decision.tsx#L35).
  - Implementation: [`decision`](../../../packages/app/src/project-decision.tsx#L10).
  - Nested: [`choose`](../../../packages/app/src/project-decision.tsx#L82).

- [`project-event-overview.tsx`](../../../packages/app/src/project-event-overview.tsx). Projects event source overview from source list/presentation.
  - Public: [`ProjectEventOverview`](../../../packages/app/src/project-event-overview.tsx#L9).
  - Implementation: [`summary`](../../../packages/app/src/project-event-overview.tsx#L8).
  - Operation and command literals: `events.sources.list`.

- [`project-header-actions.tsx`](../../../packages/app/src/project-header-actions.tsx). Project/staff header menus, operation dispatch and device/workspace affordances.
  - Public: [`ProjectHeaderActions`](../../../packages/app/src/project-header-actions.tsx#L27).
  - Nested: [`lifecycle`](../../../packages/app/src/project-header-actions.tsx#L51), [`exportRecords`](../../../packages/app/src/project-header-actions.tsx#L96).
  - Operation and command literals: `project.op`.

- [`project-inspector.tsx`](../../../packages/app/src/project-inspector.tsx). Project/staff/Chief panel controller and all inspector selection/loading/detail composition.
  - Public: [`default ProjectInspector`](../../../packages/app/src/project-inspector.tsx#L244).
  - Implementation: [`TeamLedger`](../../../packages/app/src/project-inspector.tsx#L47), [`TeamActionDialog`](../../../packages/app/src/project-inspector.tsx#L48), [`ProjectUsage`](../../../packages/app/src/project-inspector.tsx#L49), [`ProjectArtifact`](../../../packages/app/src/project-inspector.tsx#L50), [`ProjectTextField`](../../../packages/app/src/project-inspector.tsx#L51), [`Activity`](../../../packages/app/src/project-inspector.tsx#L54), [`OwnerSchedules`](../../../packages/app/src/project-inspector.tsx#L57), [`Feeds`](../../../packages/app/src/project-inspector.tsx#L60), [`HirePreauthorisations`](../../../packages/app/src/project-inspector.tsx#L61), [`AddProjectRole`](../../../packages/app/src/project-inspector.tsx#L64), [`inspect`](../../../packages/app/src/project-inspector.tsx#L66), [`Overview`](../../../packages/app/src/project-inspector.tsx#L69).
  - Nested: [`ProjectInspector.read`](../../../packages/app/src/project-inspector.tsx#L287).

- [`project-memory-deliveries.tsx`](../../../packages/app/src/project-memory-deliveries.tsx). Parses and displays memory delivery facts.
  - Public: [`ProjectMemoryDelivery`](../../../packages/app/src/project-memory-deliveries.tsx#L7).
  - Implementation: [`delivery`](../../../packages/app/src/project-memory-deliveries.tsx#L2).

- [`project-memory-entry.tsx`](../../../packages/app/src/project-memory-entry.tsx). Memory entry details/actions, supersession history, edit/retire and revision-checked operations.
  - Public: [`MemoryEntryActions`](../../../packages/app/src/project-memory-entry.tsx#L72).
  - Implementation: [`entry`](../../../packages/app/src/project-memory-entry.tsx#L31), [`parseSupersessionHistory`](../../../packages/app/src/project-memory-entry.tsx#L51).
  - Nested: [`save`](../../../packages/app/src/project-memory-entry.tsx#L144).
  - Operation and command literals: `project.op`.

- [`project-memory-provenance.tsx`](../../../packages/app/src/project-memory-provenance.tsx). Provenance detail, linked evidence and source display for a memory record.
  - Public: [`MemoryProvenance`](../../../packages/app/src/project-memory-provenance.tsx#L25).
  - Implementation: [`detail`](../../../packages/app/src/project-memory-provenance.tsx#L13).

- [`project-panel-routes.ts`](../../../packages/app/src/project-panel-routes.ts). Project and Chief segments, initial inspector rules and role-aware conversation URL.
  - Public: [`projectTabs`](../../../packages/app/src/project-panel-routes.ts#L4), [`chiefTabs`](../../../packages/app/src/project-panel-routes.ts#L13), [`firstProjectPanel`](../../../packages/app/src/project-panel-routes.ts#L22), [`threadCentrePath`](../../../packages/app/src/project-panel-routes.ts#L32).

- [`project-panels.ts`](../../../packages/app/src/project-panels.ts). Registers applicable project/staff/Chief inspector tabs, item titles and shared lazy loader.
  - Public: [`registerProjectPanels`](../../../packages/app/src/project-panels.ts#L5).
  - Implementation: [`projectPath`](../../../packages/app/src/project-panels.ts#L4), [`projectKinds`](../../../packages/app/src/project-panels.ts#L8).

- [`project-read-pages.ts`](../../../packages/app/src/project-read-pages.ts). Role summary contract and paged project read collector.
  - Public: [`roleSummary`](../../../packages/app/src/project-read-pages.ts#L5), [`readProjectPages`](../../../packages/app/src/project-read-pages.ts#L10).

- [`project-report-proof.tsx`](../../../packages/app/src/project-report-proof.tsx). Parses and renders report proof captures/links.
  - Public: [`ProjectReportProof`](../../../packages/app/src/project-report-proof.tsx#L60).
  - Implementation: [`Proof`](../../../packages/app/src/project-report-proof.tsx#L17), [`Capture`](../../../packages/app/src/project-report-proof.tsx#L19).
  - Nested: [`read`](../../../packages/app/src/project-report-proof.tsx#L76).

- [`project-report.tsx`](../../../packages/app/src/project-report.tsx). Report read/binding, request update and report acceptance with proof and receipt.
  - Public: [`ReportAcceptance`](../../../packages/app/src/project-report.tsx#L20), [`BoundProjectReport`](../../../packages/app/src/project-report.tsx#L111), [`ProjectReport`](../../../packages/app/src/project-report.tsx#L149), [`AskForUpdate`](../../../packages/app/src/project-report.tsx#L154).
  - Implementation: [`Binding`](../../../packages/app/src/project-report.tsx#L16), [`Card`](../../../packages/app/src/project-report.tsx#L17), [`Review`](../../../packages/app/src/project-report.tsx#L18).
  - Nested: [`accept`](../../../packages/app/src/project-report.tsx#L51), [`send`](../../../packages/app/src/project-report.tsx#L163).
  - Operation and command literals: `project.op`.

- [`project-scope.tsx`](../../../packages/app/src/project-scope.tsx). Context for project/Chief account stores with route, carrier availability and lifetime.
  - Public: [`useChiefAccount`](../../../packages/app/src/project-scope.tsx#L15), [`useProjectView`](../../../packages/app/src/project-scope.tsx#L25), [`ProjectScope`](../../../packages/app/src/project-scope.tsx#L36).
  - Implementation: [`ChiefScope`](../../../packages/app/src/project-scope.tsx#L14), [`Scope`](../../../packages/app/src/project-scope.tsx#L19), [`idle`](../../../packages/app/src/project-scope.tsx#L22), [`subscribeIdle`](../../../packages/app/src/project-scope.tsx#L23).

- [`project-segments.tsx`](../../../packages/app/src/project-segments.tsx). Conversation closes inspector, Overview/Team buttons and More menu drive inspector state.
  - Public: [`ProjectSegments`](../../../packages/app/src/project-segments.tsx#L11).

- [`project-team-action.tsx`](../../../packages/app/src/project-team-action.tsx). Role/work-item/claim details and team-operation dialog workflow with revisions.
  - Public: [`TeamAction`](../../../packages/app/src/project-team-action.tsx#L29), [`default ProjectTeamAction`](../../../packages/app/src/project-team-action.tsx#L59).
  - Implementation: [`profile`](../../../packages/app/src/project-team-action.tsx#L38), [`claim`](../../../packages/app/src/project-team-action.tsx#L45), [`item`](../../../packages/app/src/project-team-action.tsx#L52).
  - Nested: [`submit`](../../../packages/app/src/project-team-action.tsx#L149).
  - Operation and command literals: `project.op`.

- [`project-team-ledger.tsx`](../../../packages/app/src/project-team-ledger.tsx). Staff model/member view and team ledger, open/inactive role presentation and actions.
  - Public: [`TeamMemberSummary`](../../../packages/app/src/project-team-ledger.tsx#L10), [`default TeamLedger`](../../../packages/app/src/project-team-ledger.tsx#L17).
  - Implementation: [`staffModel`](../../../packages/app/src/project-team-ledger.tsx#L9).

- [`project-text-field.tsx`](../../../packages/app/src/project-text-field.tsx). Project text edit/save with canonical field operation and lifecycle feedback.
  - Public: [`ProjectTextField`](../../../packages/app/src/project-text-field.tsx#L10).
  - Operation and command literals: `project.op`.

- [`project-thread-waits.tsx`](../../../packages/app/src/project-thread-waits.tsx). Wait and blocking-work detail for scoped project thread.
  - Public: [`ProjectThreadWaits`](../../../packages/app/src/project-thread-waits.tsx#L8).

- [`project-usage.tsx`](../../../packages/app/src/project-usage.tsx). Project usage rollup, per-turn/period breakdown, cache/compaction/tool extras and disclosures.
  - Public: [`default ProjectUsage`](../../../packages/app/src/project-usage.tsx#L158).
  - Implementation: [`rollup`](../../../packages/app/src/project-usage.tsx#L20), [`Rollup`](../../../packages/app/src/project-usage.tsx#L30), [`breakdown`](../../../packages/app/src/project-usage.tsx#L31), [`periodSummary`](../../../packages/app/src/project-usage.tsx#L49), [`usageTurn`](../../../packages/app/src/project-usage.tsx#L55), [`CurrentUsage`](../../../packages/app/src/project-usage.tsx#L61), [`extraRow`](../../../packages/app/src/project-usage.tsx#L318), [`parseExtraRows`](../../../packages/app/src/project-usage.tsx#L319), [`ProjectUsageDisclosure`](../../../packages/app/src/project-usage.tsx#L328), [`currencyFormatters`](../../../packages/app/src/project-usage.tsx#L406), [`formatCurrency`](../../../packages/app/src/project-usage.tsx#L407), [`usageRowKey`](../../../packages/app/src/project-usage.tsx#L415), [`ProjectUsageExtras`](../../../packages/app/src/project-usage.tsx#L424).
  - Nested: [`read`](../../../packages/app/src/project-usage.tsx#L83).

- [`project-work-item.tsx`](../../../packages/app/src/project-work-item.tsx). Work item detail, creation and board/record disclosures; assignment and lifecycle project ops.
  - Public: [`WorkItemDetailDialog`](../../../packages/app/src/project-work-item.tsx#L73), [`CreateWorkItemDialog`](../../../packages/app/src/project-work-item.tsx#L360), [`ProjectBoardSection`](../../../packages/app/src/project-work-item.tsx#L483), [`ProjectRecordsDisclosures`](../../../packages/app/src/project-work-item.tsx#L632).
  - Implementation: [`record`](../../../packages/app/src/project-work-item.tsx#L34), [`Row`](../../../packages/app/src/project-work-item.tsx#L35), [`parseRows`](../../../packages/app/src/project-work-item.tsx#L36), [`text`](../../../packages/app/src/project-work-item.tsx#L45), [`runProjectOp`](../../../packages/app/src/project-work-item.tsx#L50).
  - Nested: [`perform`](../../../packages/app/src/project-work-item.tsx#L152), [`submit`](../../../packages/app/src/project-work-item.tsx#L385), [`post`](../../../packages/app/src/project-work-item.tsx#L530).
  - Operation and command literals: `project.op`.

- [`projects-index.css.d.ts`](../../../packages/app/src/projects-index.css.d.ts). Ambient module declaration for the project-index stylesheet.

- [`projects-index.tsx`](../../../packages/app/src/projects-index.tsx). Directory list, filters, creation modal, pending/offline/retry state and project links.
  - Public: [`ProjectsPage`](../../../packages/app/src/projects-index.tsx#L54).
  - Implementation: [`NewProjectDialog`](../../../packages/app/src/projects-index.tsx#L42), [`orders`](../../../packages/app/src/projects-index.tsx#L44).

- [`queue-thread-message.ts`](../../../packages/app/src/queue-thread-message.ts). Shared capture attachment validation, direct upload, thumbnail cache and draft enqueue to existing thread.
  - Public: [`StagedThreadAttachment`](../../../packages/app/src/queue-thread-message.ts#L20), [`ThreadMessageAttachment`](../../../packages/app/src/queue-thread-message.ts#L35), [`ThreadMessageAttachmentProgress`](../../../packages/app/src/queue-thread-message.ts#L37), [`QueueThreadMessageOptions`](../../../packages/app/src/queue-thread-message.ts#L46), [`queueThreadMessage`](../../../packages/app/src/queue-thread-message.ts#L85).
  - Implementation: [`DraftAttachment`](../../../packages/app/src/queue-thread-message.ts#L15), [`capturePartBytes`](../../../packages/app/src/queue-thread-message.ts#L17), [`connectTimeoutMs`](../../../packages/app/src/queue-thread-message.ts#L18), [`computeAttachmentHash`](../../../packages/app/src/queue-thread-message.ts#L51), [`ensureHostSessionForAttachments`](../../../packages/app/src/queue-thread-message.ts#L58).

- [`route-tree.gen.ts`](../../../packages/app/src/route-tree.gen.ts). Generated route imports, route IDs/full paths/to-path registries, root and settings parent-child wiring and typed augmentation.
  - Public: [`FileRoutesByFullPath`](../../../packages/app/src/route-tree.gen.ts#L227), [`FileRoutesByTo`](../../../packages/app/src/route-tree.gen.ts#L264), [`FileRoutesById`](../../../packages/app/src/route-tree.gen.ts#L300), [`FileRouteTypes`](../../../packages/app/src/route-tree.gen.ts#L338), [`RootRouteChildren`](../../../packages/app/src/route-tree.gen.ts#L451), [`routeTree`](../../../packages/app/src/route-tree.gen.ts#L786).
  - Implementation: [`IndexRoute`](../../../packages/app/src/route-tree.gen.ts#L48), [`ArchiveRoute`](../../../packages/app/src/route-tree.gen.ts#L53), [`ChiefRoute`](../../../packages/app/src/route-tree.gen.ts#L58), [`NeedsYouRoute`](../../../packages/app/src/route-tree.gen.ts#L63), [`NewRoute`](../../../packages/app/src/route-tree.gen.ts#L68), [`PairRoute`](../../../packages/app/src/route-tree.gen.ts#L73), [`ProjectsRoute`](../../../packages/app/src/route-tree.gen.ts#L78), [`SettingsRoute`](../../../packages/app/src/route-tree.gen.ts#L83), [`TodayRoute`](../../../packages/app/src/route-tree.gen.ts#L88), [`WelcomeRoute`](../../../packages/app/src/route-tree.gen.ts#L93), [`HostsIndexRoute`](../../../packages/app/src/route-tree.gen.ts#L98), [`HostsHostIdRoute`](../../../packages/app/src/route-tree.gen.ts#L103), [`SettingsIndexRoute`](../../../packages/app/src/route-tree.gen.ts#L108), [`SettingsAccountRoute`](../../../packages/app/src/route-tree.gen.ts#L113), [`SettingsAdvancedRoute`](../../../packages/app/src/route-tree.gen.ts#L118), [`SettingsAppearanceRoute`](../../../packages/app/src/route-tree.gen.ts#L123), [`SettingsBrowserRoute`](../../../packages/app/src/route-tree.gen.ts#L128), [`SettingsChannelsRoute`](../../../packages/app/src/route-tree.gen.ts#L133), [`SettingsGeneralRoute`](../../../packages/app/src/route-tree.gen.ts#L138), [`SettingsKeyboardRoute`](../../../packages/app/src/route-tree.gen.ts#L143), [`SettingsModelsRoute`](../../../packages/app/src/route-tree.gen.ts#L148), [`SettingsNotificationsRoute`](../../../packages/app/src/route-tree.gen.ts#L153), [`SettingsPaymentsRoute`](../../../packages/app/src/route-tree.gen.ts#L158), [`SettingsPreauthorisationsRoute`](../../../packages/app/src/route-tree.gen.ts#L163), [`SettingsProjectsRoute`](../../../packages/app/src/route-tree.gen.ts#L169), [`SettingsStorageRoute`](../../../packages/app/src/route-tree.gen.ts#L174), [`SettingsToolsRoute`](../../../packages/app/src/route-tree.gen.ts#L179), [`SettingsUsageRoute`](../../../packages/app/src/route-tree.gen.ts#L184), [`SpacesIndexRoute`](../../../packages/app/src/route-tree.gen.ts#L189), [`SpacesSlugRoute`](../../../packages/app/src/route-tree.gen.ts#L194), [`TThreadIdRoute`](../../../packages/app/src/route-tree.gen.ts#L199), [`PProjectIdIndexRoute`](../../../packages/app/src/route-tree.gen.ts#L204), [`PProjectIdTabRoute`](../../../packages/app/src/route-tree.gen.ts#L209), [`PProjectIdStaffStaffIdIndexRoute`](../../../packages/app/src/route-tree.gen.ts#L214), [`PProjectIdStaffStaffIdTThreadIdRoute`](../../../packages/app/src/route-tree.gen.ts#L220), [`'@tanstack/react-router'`](../../../packages/app/src/route-tree.gen.ts#L473), [`SettingsRouteChildren`](../../../packages/app/src/route-tree.gen.ts#L723), [`SettingsRouteChildren`](../../../packages/app/src/route-tree.gen.ts#L742), [`SettingsRouteWithChildren`](../../../packages/app/src/route-tree.gen.ts#L761), [`rootRouteChildren`](../../../packages/app/src/route-tree.gen.ts#L765).
  - Nested: [`FileRoutesByPath`](../../../packages/app/src/route-tree.gen.ts#L474).

- [`routes.ts`](../../../packages/app/src/routes.ts). Router construction, context typing, URLSearchParams parser/stringifier, error and not-found defaults.
  - Public: [`AppRouteContext`](../../../packages/app/src/routes.ts#L9), [`createAppRouter`](../../../packages/app/src/routes.ts#L15).
  - Implementation: [`"@tanstack/react-router"`](../../../packages/app/src/routes.ts#L33).
  - Nested: [`Register`](../../../packages/app/src/routes.ts#L34).

- [`shell-badges.ts`](../../../packages/app/src/shell-badges.ts). Bind Needs you count to platform badge/favicon, including subscription and cleanup.
  - Public: [`bindShellBadges`](../../../packages/app/src/shell-badges.ts#L43).
  - Implementation: [`favicon`](../../../packages/app/src/shell-badges.ts#L3).
  - Nested: [`bindShellBadges.update`](../../../packages/app/src/shell-badges.ts#L55).

- [`shell-connectivity.tsx`](../../../packages/app/src/shell-connectivity.tsx). Project/account and route connectivity messages from launch state.
  - Public: [`ShellConnectivity`](../../../packages/app/src/shell-connectivity.tsx#L7).
  - Nested: [`selectedHost`](../../../packages/app/src/shell-connectivity.tsx#L9).

- [`shell-layout.tsx`](../../../packages/app/src/shell-layout.tsx). Two-axis layout, route/panel binding, dock/compact/maximised host targets and panel-toggle commands.
  - Public: [`ShellLayout`](../../../packages/app/src/shell-layout.tsx#L143).
  - Implementation: [`PanelSheet`](../../../packages/app/src/shell-layout.tsx#L34), [`hitArea`](../../../packages/app/src/shell-layout.tsx#L35), [`noDirectory`](../../../packages/app/src/shell-layout.tsx#L37), [`shellPanelRoute`](../../../packages/app/src/shell-layout.tsx#L39), [`useShellPanelToggles`](../../../packages/app/src/shell-layout.tsx#L52), [`Placement`](../../../packages/app/src/shell-layout.tsx#L93), [`usePanelPresentation`](../../../packages/app/src/shell-layout.tsx#L95), [`OverlayTargets`](../../../packages/app/src/shell-layout.tsx#L126), [`targetForPanel`](../../../packages/app/src/shell-layout.tsx#L132).
  - Nested: [`toggle`](../../../packages/app/src/shell-layout.tsx#L56), [`changeSearch`](../../../packages/app/src/shell-layout.tsx#L181).
  - Operation and command literals: `panel.toggle`, `panel.bottom.toggle`.

- [`shell-notifications.ts`](../../../packages/app/src/shell-notifications.ts). Host/hub records and policy, notification/answer/replay actions, toast/system routing and bounded record state.
  - Public: [`NotificationLocation`](../../../packages/app/src/shell-notifications.ts#L13), [`ShellNotifications`](../../../packages/app/src/shell-notifications.ts#L42).
  - Implementation: [`answerNotice`](../../../packages/app/src/shell-notifications.ts#L18), [`pagePath`](../../../packages/app/src/shell-notifications.ts#L36), [`NotificationAction`](../../../packages/app/src/shell-notifications.ts#L40).
  - Nested: [`ShellNotifications.sync`](../../../packages/app/src/shell-notifications.ts#L52), [`ShellNotifications.open`](../../../packages/app/src/shell-notifications.ts#L165), [`ShellNotifications.inToasts`](../../../packages/app/src/shell-notifications.ts#L191), [`ShellNotifications.#remember`](../../../packages/app/src/shell-notifications.ts#L221), [`ShellNotifications.#replayAction`](../../../packages/app/src/shell-notifications.ts#L229), [`ShellNotifications.hostSnapshot`](../../../packages/app/src/shell-notifications.ts#L235), [`ShellNotifications.receive`](../../../packages/app/src/shell-notifications.ts#L240).

- [`shell-search.tsx`](../../../packages/app/src/shell-search.tsx). Shell launcher and lazy palette results, selecting injected versus directory data.
  - Public: [`ShellSearch`](../../../packages/app/src/shell-search.tsx#L23).
  - Implementation: [`DirectoryPaletteData`](../../../packages/app/src/shell-search.tsx#L16), [`SearchProps`](../../../packages/app/src/shell-search.tsx#L18), [`BoundShellSearch`](../../../packages/app/src/shell-search.tsx#L30), [`ShellPaletteResults`](../../../packages/app/src/shell-search.tsx#L49).
  - Nested: [`ShellPaletteResults.onPick`](../../../packages/app/src/shell-search.tsx#L70).

- [`shell-thread-leases.ts`](../../../packages/app/src/shell-thread-leases.ts). Client lease bridge, carry/prune/read/save resident replica, forget and restore without stale writes.
  - Public: [`ThreadAddress`](../../../packages/app/src/shell-thread-leases.ts#L13), [`ShellThreadLeases`](../../../packages/app/src/shell-thread-leases.ts#L34).
  - Implementation: [`Resident`](../../../packages/app/src/shell-thread-leases.ts#L18), [`PoolOptions`](../../../packages/app/src/shell-thread-leases.ts#L24).
  - Nested: [`ShellThreadLeases.visibility`](../../../packages/app/src/shell-thread-leases.ts#L55), [`ShellThreadLeases.#create`](../../../packages/app/src/shell-thread-leases.ts#L59), [`ShellThreadLeases.#evict`](../../../packages/app/src/shell-thread-leases.ts#L72), [`ShellThreadLeases.acquire`](../../../packages/app/src/shell-thread-leases.ts#L99), [`ShellThreadLeases.restore`](../../../packages/app/src/shell-thread-leases.ts#L103), [`ShellThreadLeases.routeChanged`](../../../packages/app/src/shell-thread-leases.ts#L112), [`ShellThreadLeases.forget`](../../../packages/app/src/shell-thread-leases.ts#L117), [`ShellThreadLeases.pending`](../../../packages/app/src/shell-thread-leases.ts#L119), [`ShellThreadLeases.flushDrafts`](../../../packages/app/src/shell-thread-leases.ts#L134), [`ShellThreadLeases.close`](../../../packages/app/src/shell-thread-leases.ts#L143).

- [`shell.ts`](../../../packages/app/src/shell.ts). Shell facade, admission notice and lazy default browser app factory.
  - Public: [`createHudsonApp`](../../../packages/app/src/shell.ts#L4), [`createOfflineShell`](../../../packages/app/src/shell.ts#L4), [`showAdmissionNotice`](../../../packages/app/src/shell.ts#L5), [`createBrowserApp`](../../../packages/app/src/shell.ts#L7).

- [`startup-view.tsx`](../../../packages/app/src/startup-view.tsx). Opens launch, selects route thread/conversation and triggers presentation after mounting.
  - Public: [`StartupConnection`](../../../packages/app/src/startup-view.tsx#L3).

- [`status-time.tsx`](../../../packages/app/src/status-time.tsx). React timer renderers bound to client status clock and shared elapsed/relative formatting.
  - Public: [`ElapsedTime`](../../../packages/app/src/status-time.tsx#L7), [`RelativeTime`](../../../packages/app/src/status-time.tsx#L11).
  - Implementation: [`useTime`](../../../packages/app/src/status-time.tsx#L5), [`Props`](../../../packages/app/src/status-time.tsx#L6).

- [`theme.tsx`](../../../packages/app/src/theme.tsx). Device preference-backed theme boundary and reader hook.
  - Public: [`ThemeProvider`](../../../packages/app/src/theme.tsx#L6), [`useAppearancePreferences`](../../../packages/app/src/theme.tsx#L10).
  - Implementation: [`ThemePreferences`](../../../packages/app/src/theme.tsx#L4).

- [`thread-composer-replicas.ts`](../../../packages/app/src/thread-composer-replicas.ts). Builds thread/project/agent choices and refreshes host skill catalogue based on authority/config revision.
  - Public: [`useComposerReplicas`](../../../packages/app/src/thread-composer-replicas.ts#L101).
  - Implementation: [`Skill`](../../../packages/app/src/thread-composer-replicas.ts#L10), [`noEvents`](../../../packages/app/src/thread-composer-replicas.ts#L11), [`emptyWorkspaces`](../../../packages/app/src/thread-composer-replicas.ts#L12), [`emptySkills`](../../../packages/app/src/thread-composer-replicas.ts#L13), [`useHostSkills`](../../../packages/app/src/thread-composer-replicas.ts#L15), [`inThread`](../../../packages/app/src/thread-composer-replicas.ts#L67), [`threadFamily`](../../../packages/app/src/thread-composer-replicas.ts#L92).
  - Nested: [`refresh`](../../../packages/app/src/thread-composer-replicas.ts#L26).
  - Operation and command literals: `capability.list`.

- [`thread-content.tsx`](../../../packages/app/src/thread-content.tsx). Thread route content, selection placeholders, scoped write/read split, viewer binding, access/launch tools and deep links.
  - Public: [`BrowserHandoffFocus`](../../../packages/app/src/thread-content.tsx#L77), [`ThreadContent`](../../../packages/app/src/thread-content.tsx#L111).
  - Implementation: [`ComposerPlan`](../../../packages/app/src/thread-content.tsx#L51).
  - Nested: [`ThreadContent.onOpenThreadLink`](../../../packages/app/src/thread-content.tsx#L128), [`ThreadContent.quote`](../../../packages/app/src/thread-content.tsx#L203).

- [`thread-controls.tsx`](../../../packages/app/src/thread-controls.tsx). Lazy exports for access and usage controls shared by titlebar and thread composer.
  - Public: [`ThreadHeaderAccess`](../../../packages/app/src/thread-controls.tsx#L10), [`HeaderUsage`](../../../packages/app/src/thread-controls.tsx#L22).
  - Implementation: [`Control`](../../../packages/app/src/thread-controls.tsx#L6), [`Usage`](../../../packages/app/src/thread-controls.tsx#L18).

- [`thread-details.tsx`](../../../packages/app/src/thread-details.tsx). Details panel with history, checkpoint/branch selection and thread context.
  - Public: [`default ThreadDetails`](../../../packages/app/src/thread-details.tsx#L51).
  - Implementation: [`useRows`](../../../packages/app/src/thread-details.tsx#L11), [`useHistory`](../../../packages/app/src/thread-details.tsx#L12), [`Checkpoints`](../../../packages/app/src/thread-details.tsx#L14), [`Details`](../../../packages/app/src/thread-details.tsx#L57).

- [`thread-header-access.tsx`](../../../packages/app/src/thread-header-access.tsx). Actual access menu, defaults/inheritance and platform hints, fetch and outbox mutation.
  - Public: [`ThreadHeaderAccess`](../../../packages/app/src/thread-header-access.tsx#L73).
  - Implementation: [`desktopParts`](../../../packages/app/src/thread-header-access.tsx#L16), [`describeAccess`](../../../packages/app/src/thread-header-access.tsx#L21), [`readAccess`](../../../packages/app/src/thread-header-access.tsx#L38), [`changeAccess`](../../../packages/app/src/thread-header-access.tsx#L55).
  - Nested: [`select`](../../../packages/app/src/thread-header-access.tsx#L102).
  - Operation and command literals: `access.get`, `access.set`.

- [`thread-header-actions.tsx`](../../../packages/app/src/thread-header-actions.tsx). Host status/popovers, thread usage/budget and ordered Markdown transcript export.
  - Public: [`HeaderHost`](../../../packages/app/src/thread-header-actions.tsx#L22), [`HeaderUsage`](../../../packages/app/src/thread-header-actions.tsx#L167), [`transcriptMarkdown`](../../../packages/app/src/thread-header-actions.tsx#L298).
  - Implementation: [`BudgetControl`](../../../packages/app/src/thread-header-actions.tsx#L18), [`number`](../../../packages/app/src/thread-header-actions.tsx#L101), [`planReading`](../../../packages/app/src/thread-header-actions.tsx#L102), [`UsageReadings`](../../../packages/app/src/thread-header-actions.tsx#L112), [`noEvents`](../../../packages/app/src/thread-header-actions.tsx#L166), [`stepText`](../../../packages/app/src/thread-header-actions.tsx#L212), [`markerText`](../../../packages/app/src/thread-header-actions.tsx#L220), [`blockText`](../../../packages/app/src/thread-header-actions.tsx#L244), [`rowText`](../../../packages/app/src/thread-header-actions.tsx#L262).

- [`thread-header-panels.tsx`](../../../packages/app/src/thread-header-panels.tsx). Resolve panel kinds/command hints for thread toolbar, selected state, icons and responsive buttons.
  - Public: [`useHeaderPanels`](../../../packages/app/src/thread-header-panels.tsx#L40), [`PanelMenuItems`](../../../packages/app/src/thread-header-panels.tsx#L80), [`HeaderPanels`](../../../packages/app/src/thread-header-panels.tsx#L144).
  - Implementation: [`Panels`](../../../packages/app/src/thread-header-panels.tsx#L79), [`PanelListIcon`](../../../packages/app/src/thread-header-panels.tsx#L89), [`ChangesIcon`](../../../packages/app/src/thread-header-panels.tsx#L106), [`icons`](../../../packages/app/src/thread-header-panels.tsx#L121), [`icon`](../../../packages/app/src/thread-header-panels.tsx#L137).
  - Nested: [`useHeaderPanels.toggle`](../../../packages/app/src/thread-header-panels.tsx#L62).

- [`thread-header.tsx`](../../../packages/app/src/thread-header.tsx). Titlebar/breadcrumb/title editing, adaptive overflow, host/panel/usage menus, thread and history actions.
  - Public: [`ThreadHeaderProfiler`](../../../packages/app/src/thread-header.tsx#L57), [`ThreadHeader`](../../../packages/app/src/thread-header.tsx#L198).
  - Implementation: [`loadRowMutations`](../../../packages/app/src/thread-header.tsx#L51), [`loadHeaderActions`](../../../packages/app/src/thread-header.tsx#L52), [`SandboxJob`](../../../packages/app/src/thread-header.tsx#L53), [`useThreadOnRoute`](../../../packages/app/src/thread-header.tsx#L58), [`useMetadata`](../../../packages/app/src/thread-header.tsx#L61), [`useHost`](../../../packages/app/src/thread-header.tsx#L64), [`useReach`](../../../packages/app/src/thread-header.tsx#L67), [`noEvents`](../../../packages/app/src/thread-header.tsx#L70), [`screenNames`](../../../packages/app/src/thread-header.tsx#L71), [`screenTitle`](../../../packages/app/src/thread-header.tsx#L85), [`EditableTitle`](../../../packages/app/src/thread-header.tsx#L89), [`collapseOrder`](../../../packages/app/src/thread-header.tsx#L208), [`measureToolbar`](../../../packages/app/src/thread-header.tsx#L209), [`describeHost`](../../../packages/app/src/thread-header.tsx#L248), [`routeTitle`](../../../packages/app/src/thread-header.tsx#L257), [`useHeaderMetadata`](../../../packages/app/src/thread-header.tsx#L262), [`Metadata`](../../../packages/app/src/thread-header.tsx#L297), [`HeaderBreadcrumb`](../../../packages/app/src/thread-header.tsx#L298), [`useHeaderOverflow`](../../../packages/app/src/thread-header.tsx#L328), [`useActionLifetime`](../../../packages/app/src/thread-header.tsx#L370), [`HistoryMenuItems`](../../../packages/app/src/thread-header.tsx#L379), [`Perform`](../../../packages/app/src/thread-header.tsx#L410), [`OpenDialog`](../../../packages/app/src/thread-header.tsx#L411), [`ThreadActions`](../../../packages/app/src/thread-header.tsx#L412), [`primaryPanels`](../../../packages/app/src/thread-header.tsx#L484), [`HeaderMenu`](../../../packages/app/src/thread-header.tsx#L485), [`useHeaderActions`](../../../packages/app/src/thread-header.tsx#L561), [`Toolbar`](../../../packages/app/src/thread-header.tsx#L583).
  - Nested: [`finish`](../../../packages/app/src/thread-header.tsx#L115), [`save`](../../../packages/app/src/thread-header.tsx#L120), [`useHeaderOverflow.measure`](../../../packages/app/src/thread-header.tsx#L336), [`useHeaderOverflow.schedule`](../../../packages/app/src/thread-header.tsx#L342), [`markdown`](../../../packages/app/src/thread-header.tsx#L427), [`perform`](../../../packages/app/src/thread-header.tsx#L563), [`dialog`](../../../packages/app/src/thread-header.tsx#L577).

- [`window-sessions.ts`](../../../packages/app/src/window-sessions.ts). Window-local keyed SSP sessions, carrier/manual disconnect, measurements and direct/mailbox transport.
  - Public: [`WindowSessions`](../../../packages/app/src/window-sessions.ts#L37).
  - Implementation: [`HostId`](../../../packages/app/src/window-sessions.ts#L11), [`Links`](../../../packages/app/src/window-sessions.ts#L12), [`HostConnection`](../../../packages/app/src/window-sessions.ts#L13), [`waitForOpen`](../../../packages/app/src/window-sessions.ts#L25).
  - Nested: [`waitForOpen.abort`](../../../packages/app/src/window-sessions.ts#L28), [`WindowSessions.#host`](../../../packages/app/src/window-sessions.ts#L60), [`WindowSessions.carrier`](../../../packages/app/src/window-sessions.ts#L76), [`WindowSessions.get`](../../../packages/app/src/window-sessions.ts#L79), [`WindowSessions.#providerForWindow`](../../../packages/app/src/window-sessions.ts#L82), [`WindowSessions.#hostChanged`](../../../packages/app/src/window-sessions.ts#L98), [`WindowSessions.#requestOpen`](../../../packages/app/src/window-sessions.ts#L108), [`WindowSessions.finished`](../../../packages/app/src/window-sessions.ts#L133), [`WindowSessions.testConnection`](../../../packages/app/src/window-sessions.ts#L149), [`WindowSessions.#measure`](../../../packages/app/src/window-sessions.ts#L178), [`WindowSessions.connect`](../../../packages/app/src/window-sessions.ts#L196), [`WindowSessions.isDisconnected`](../../../packages/app/src/window-sessions.ts#L208), [`WindowSessions.disconnect`](../../../packages/app/src/window-sessions.ts#L211), [`WindowSessions.resume`](../../../packages/app/src/window-sessions.ts#L223), [`WindowSessions.#mailboxOnline`](../../../packages/app/src/window-sessions.ts#L231), [`WindowSessions.snapshot`](../../../packages/app/src/window-sessions.ts#L237), [`WindowSessions.connection`](../../../packages/app/src/window-sessions.ts#L249), [`WindowSessions.mailboxBytes`](../../../packages/app/src/window-sessions.ts#L270), [`WindowSessions.send`](../../../packages/app/src/window-sessions.ts#L274), [`WindowSessions.reconcile`](../../../packages/app/src/window-sessions.ts#L282), [`WindowSessions.close`](../../../packages/app/src/window-sessions.ts#L290).
  - Operation and command literals: `host.facts`.

### Conversation

- [`conversation/attachment-hash.ts`](../../../packages/app/src/conversation/attachment-hash.ts). Spawns worker for blob SHA-256 and gates completion/termination by signal.
  - Public: [`AttachmentHashReply`](../../../packages/app/src/conversation/attachment-hash.ts#L1), [`hashAttachment`](../../../packages/app/src/conversation/attachment-hash.ts#L3).
  - Nested: [`hashAttachment.cancel`](../../../packages/app/src/conversation/attachment-hash.ts#L10).

- [`conversation/attachment-hash.worker.ts`](../../../packages/app/src/conversation/attachment-hash.worker.ts). Hashes blob in bounded chunks and returns digest/error.
  - Implementation: [`chunkBytes`](../../../packages/app/src/conversation/attachment-hash.worker.ts#L4).

- [`conversation/bind.ts`](../../../packages/app/src/conversation/bind.ts). Selector hooks for keys, rows, status/refusal, queue, interactions, todos, plan and active conversation.
  - Public: [`useRowKeys`](../../../packages/app/src/conversation/bind.ts#L5), [`useRow`](../../../packages/app/src/conversation/bind.ts#L6), [`useResumeRefusal`](../../../packages/app/src/conversation/bind.ts#L16), [`useThreadStatus`](../../../packages/app/src/conversation/bind.ts#L17), [`useQueue`](../../../packages/app/src/conversation/bind.ts#L18), [`useInteractions`](../../../packages/app/src/conversation/bind.ts#L19), [`useTodos`](../../../packages/app/src/conversation/bind.ts#L20), [`usePlan`](../../../packages/app/src/conversation/bind.ts#L21), [`useActiveConversation`](../../../packages/app/src/conversation/bind.ts#L23).

- [`conversation/composer-availability.ts`](../../../packages/app/src/conversation/composer-availability.ts). Directory summary → composer active/archive/suspension/migration context and exact remedy IDs.
  - Public: [`useComposerAvailability`](../../../packages/app/src/conversation/composer-availability.ts#L22).
  - Implementation: [`suspensions`](../../../packages/app/src/conversation/composer-availability.ts#L5).

- [`conversation/composer-remedies.tsx`](../../../packages/app/src/conversation/composer-remedies.tsx). Handles account/usage/host remedy and explicit background inference consent.
  - Public: [`useComposerRemedies`](../../../packages/app/src/conversation/composer-remedies.tsx#L31).
  - Implementation: [`grantBackgroundConsent`](../../../packages/app/src/conversation/composer-remedies.tsx#L9).
  - Nested: [`handle`](../../../packages/app/src/conversation/composer-remedies.tsx#L34).
  - Operation and command literals: `inference.consent.grant`.

- [`conversation/composer.tsx`](../../../packages/app/src/conversation/composer.tsx). Attachment bridge, workspace drops, writer lifecycle, slash and contextual completion, draft/send/stop/queue and voice.
  - Public: [`createComposerAttachments`](../../../packages/app/src/conversation/composer.tsx#L46), [`ComposerWorkspaceDrop`](../../../packages/app/src/conversation/composer.tsx#L64), [`dropComposerFiles`](../../../packages/app/src/conversation/composer.tsx#L91), [`ComposerAnswerMode`](../../../packages/app/src/conversation/composer.tsx#L129), [`reportComposerAction`](../../../packages/app/src/conversation/composer.tsx#L134), [`ComposerContainerProps`](../../../packages/app/src/conversation/composer.tsx#L144), [`ComposerContainer`](../../../packages/app/src/conversation/composer.tsx#L198).
  - Implementation: [`localReference`](../../../packages/app/src/conversation/composer.tsx#L68), [`conversationCommands`](../../../packages/app/src/conversation/composer.tsx#L165), [`clientCommands`](../../../packages/app/src/conversation/composer.tsx#L174), [`useRunStatus`](../../../packages/app/src/conversation/composer.tsx#L175), [`emptyPreviews`](../../../packages/app/src/conversation/composer.tsx#L205), [`noPreviews`](../../../packages/app/src/conversation/composer.tsx#L206), [`noPreviewChanges`](../../../packages/app/src/conversation/composer.tsx#L207), [`BoundComposer`](../../../packages/app/src/conversation/composer.tsx#L208).
  - Nested: [`localReference.normalize`](../../../packages/app/src/conversation/composer.tsx#L70), [`insertPrompt`](../../../packages/app/src/conversation/composer.tsx#L297), [`refresh`](../../../packages/app/src/conversation/composer.tsx#L364), [`active`](../../../packages/app/src/conversation/composer.tsx#L389), [`perform`](../../../packages/app/src/conversation/composer.tsx#L392), [`command`](../../../packages/app/src/conversation/composer.tsx#L400), [`submit`](../../../packages/app/src/conversation/composer.tsx#L429).
  - Operation and command literals: `thread.new`, `thread.compact`, `thread.configure`.

- [`conversation/context-meter.tsx`](../../../packages/app/src/conversation/context-meter.tsx). Reads context/last request and dispatches compact command.
  - Public: [`ContextMeter`](../../../packages/app/src/conversation/context-meter.tsx#L13).
  - Implementation: [`useContext`](../../../packages/app/src/conversation/context-meter.tsx#L7), [`useLastRequest`](../../../packages/app/src/conversation/context-meter.tsx#L8).
  - Operation and command literals: `thread.compact`.

- [`conversation/empty-thread.tsx`](../../../packages/app/src/conversation/empty-thread.tsx). Literal container/workspace starter prompt suggestions and selection.
  - Public: [`ThreadContainerKind`](../../../packages/app/src/conversation/empty-thread.tsx#L6), [`EmptyThreadSuggestions`](../../../packages/app/src/conversation/empty-thread.tsx#L14).
  - Implementation: [`starters`](../../../packages/app/src/conversation/empty-thread.tsx#L8).

- [`conversation/first-draft-text.ts`](../../../packages/app/src/conversation/first-draft-text.ts). First draft text edit selection, serialized/coalesced drain and recovery.
  - Public: [`FirstDraftText`](../../../packages/app/src/conversation/first-draft-text.ts#L10).
  - Implementation: [`TextEdit`](../../../packages/app/src/conversation/first-draft-text.ts#L5).
  - Nested: [`FirstDraftText.pending`](../../../packages/app/src/conversation/first-draft-text.ts#L81), [`FirstDraftText.set`](../../../packages/app/src/conversation/first-draft-text.ts#L84), [`FirstDraftText.flush`](../../../packages/app/src/conversation/first-draft-text.ts#L93), [`FirstDraftText.close`](../../../packages/app/src/conversation/first-draft-text.ts#L97).

- [`conversation/image-thumbnail.ts`](../../../packages/app/src/conversation/image-thumbnail.ts). Reads image dimensions and scales encoded composer preview thumbnail.
  - Public: [`composerImageThumbnail`](../../../packages/app/src/conversation/image-thumbnail.ts#L25).
  - Implementation: [`chipBitmapEdge`](../../../packages/app/src/conversation/image-thumbnail.ts#L1), [`imageDimensions`](../../../packages/app/src/conversation/image-thumbnail.ts#L3).
  - Nested: [`imageDimensions.abort`](../../../packages/app/src/conversation/image-thumbnail.ts#L7).

- [`conversation/interactions/inbox.tsx`](../../../packages/app/src/conversation/interactions/inbox.tsx). Independent selected-request interaction replica over visible thread channel.
  - Public: [`InboxInteraction`](../../../packages/app/src/conversation/interactions/inbox.tsx#L23).
  - Implementation: [`InboxProps`](../../../packages/app/src/conversation/interactions/inbox.tsx#L7), [`SelectedInteraction`](../../../packages/app/src/conversation/interactions/inbox.tsx#L29).
  - Nested: [`SelectedInteraction.snapshot`](../../../packages/app/src/conversation/interactions/inbox.tsx#L51), [`SelectedInteraction.continued`](../../../packages/app/src/conversation/interactions/inbox.tsx#L56), [`SelectedInteraction.close`](../../../packages/app/src/conversation/interactions/inbox.tsx#L62).

- [`conversation/interactions/index.tsx`](../../../packages/app/src/conversation/interactions/index.tsx). Lazy dock retention, preparing state, default/manager resolution and answer receipts.
  - Public: [`ConversationInteractions`](../../../packages/app/src/conversation/interactions/index.tsx#L79).
  - Implementation: [`InteractionDock`](../../../packages/app/src/conversation/interactions/index.tsx#L11), [`Props`](../../../packages/app/src/conversation/interactions/index.tsx#L17), [`decisionNotice`](../../../packages/app/src/conversation/interactions/index.tsx#L21), [`Notice`](../../../packages/app/src/conversation/interactions/index.tsx#L43), [`nextDecisions`](../../../packages/app/src/conversation/interactions/index.tsx#L44), [`useDecisionChanges`](../../../packages/app/src/conversation/interactions/index.tsx#L62).
  - Nested: [`announce`](../../../packages/app/src/conversation/interactions/index.tsx#L89), [`respond`](../../../packages/app/src/conversation/interactions/index.tsx#L106).

- [`conversation/interactions/outbox.tsx`](../../../packages/app/src/conversation/interactions/outbox.tsx). Wires answer dispatch/observation, direct and hub state, request body and elicitation controls.
  - Public: [`OutboxInteractions`](../../../packages/app/src/conversation/interactions/outbox.tsx#L9).
  - Nested: [`OutboxInteractions.create`](../../../packages/app/src/conversation/interactions/outbox.tsx#L28), [`deliveryFor`](../../../packages/app/src/conversation/interactions/outbox.tsx#L89).

- [`conversation/layout.ts`](../../../packages/app/src/conversation/layout.ts). Stable cache of structural row projection, grouped step metadata and entry window bounds.
  - Public: [`rowLayout`](../../../packages/app/src/conversation/layout.ts#L5), [`LayoutRow`](../../../packages/app/src/conversation/layout.ts#L24), [`TurnMeta`](../../../packages/app/src/conversation/layout.ts#L48), [`buildTurnMeta`](../../../packages/app/src/conversation/layout.ts#L54), [`hasLiveTurn`](../../../packages/app/src/conversation/layout.ts#L87), [`hasStreamingRow`](../../../packages/app/src/conversation/layout.ts#L95), [`entryBoundsForRange`](../../../packages/app/src/conversation/layout.ts#L102), [`useLayout`](../../../packages/app/src/conversation/layout.ts#L124).
  - Implementation: [`rowCache`](../../../packages/app/src/conversation/layout.ts#L25), [`layouts`](../../../packages/app/src/conversation/layout.ts#L26), [`sameLayout`](../../../packages/app/src/conversation/layout.ts#L30).

- [`conversation/mcp-prompt-dialog.tsx`](../../../packages/app/src/conversation/mcp-prompt-dialog.tsx). Prompt argument schema, required/default input, fetched result and insertion/error lifecycle.
  - Public: [`McpPromptDialog`](../../../packages/app/src/conversation/mcp-prompt-dialog.tsx#L87).
  - Implementation: [`PromptRead`](../../../packages/app/src/conversation/mcp-prompt-dialog.tsx#L21), [`PromptArgument`](../../../packages/app/src/conversation/mcp-prompt-dialog.tsx#L27).
  - Nested: [`insert`](../../../packages/app/src/conversation/mcp-prompt-dialog.tsx#L98).

- [`conversation/model-menus.tsx`](../../../packages/app/src/conversation/model-menus.tsx). Existing thread model/effort/harness options, lazy request/listing, configure and pending state.
  - Public: [`ThreadModelSelection`](../../../packages/app/src/conversation/model-menus.tsx#L25), [`ThreadModelMenus`](../../../packages/app/src/conversation/model-menus.tsx#L48), [`ModelMenus`](../../../packages/app/src/conversation/model-menus.tsx#L146).
  - Implementation: [`harnessLabels`](../../../packages/app/src/conversation/model-menus.tsx#L18), [`Menu`](../../../packages/app/src/conversation/model-menus.tsx#L28), [`MenuState`](../../../packages/app/src/conversation/model-menus.tsx#L29), [`ModelMenuProps`](../../../packages/app/src/conversation/model-menus.tsx#L33), [`loadModels`](../../../packages/app/src/conversation/model-menus.tsx#L116), [`loadHarnessModels`](../../../packages/app/src/conversation/model-menus.tsx#L126).
  - Operation and command literals: `thread.configure`, `inference.models.list`, `harness.list`.

- [`conversation/new-thread-composer.tsx`](../../../packages/app/src/conversation/new-thread-composer.tsx). Launch draft editor, harness/profile/config controls, command bindings, attachment/voice and first-send modes.
  - Public: [`NewThreadComposer`](../../../packages/app/src/conversation/new-thread-composer.tsx#L32).
  - Implementation: [`harnessLabels`](../../../packages/app/src/conversation/new-thread-composer.tsx#L23), [`harnessListMethod`](../../../packages/app/src/conversation/new-thread-composer.tsx#L30).
  - Nested: [`report`](../../../packages/app/src/conversation/new-thread-composer.tsx#L180), [`startSignIn`](../../../packages/app/src/conversation/new-thread-composer.tsx#L184), [`send`](../../../packages/app/src/conversation/new-thread-composer.tsx#L204), [`attachFiles`](../../../packages/app/src/conversation/new-thread-composer.tsx#L257).
  - Operation and command literals: `harness.list`.

- [`conversation/paging.ts`](../../../packages/app/src/conversation/paging.ts). Intersection/mutation/resize-driven earlier and gap fetching and duplicate request suppression.
  - Public: [`observeHistory`](../../../packages/app/src/conversation/paging.ts#L4).
  - Nested: [`request`](../../../packages/app/src/conversation/paging.ts#L16), [`load`](../../../packages/app/src/conversation/paging.ts#L32), [`approach`](../../../packages/app/src/conversation/paging.ts#L38), [`watch`](../../../packages/app/src/conversation/paging.ts#L58), [`resize`](../../../packages/app/src/conversation/paging.ts#L79), [`observeHistory.attachContent`](../../../packages/app/src/conversation/paging.ts#L93).

- [`conversation/pane.tsx`](../../../packages/app/src/conversation/pane.tsx). Public conversation facade for renderers, hooks and action ports.
  - Public: [`ConversationPane`](../../../packages/app/src/conversation/pane.tsx#L1), [`type ConversationPaneProps`](../../../packages/app/src/conversation/pane.tsx#L1), [`EmptyThreadSuggestions`](../../../packages/app/src/conversation/pane.tsx#L2), [`type ThreadContainerKind`](../../../packages/app/src/conversation/pane.tsx#L2), [`useInteractions`](../../../packages/app/src/conversation/pane.tsx#L3), [`usePlan`](../../../packages/app/src/conversation/pane.tsx#L3), [`useQueue`](../../../packages/app/src/conversation/pane.tsx#L3), [`useRow`](../../../packages/app/src/conversation/pane.tsx#L3), [`useRowKeys`](../../../packages/app/src/conversation/pane.tsx#L3), [`useThreadStatus`](../../../packages/app/src/conversation/pane.tsx#L3), [`useTodos`](../../../packages/app/src/conversation/pane.tsx#L3), [`ComposerContainer`](../../../packages/app/src/conversation/pane.tsx#L12), [`type ComposerWorkspaceDrop`](../../../packages/app/src/conversation/pane.tsx#L12), [`createComposerAttachments`](../../../packages/app/src/conversation/pane.tsx#L12), [`dropComposerFiles`](../../../packages/app/src/conversation/pane.tsx#L12), [`ConversationInteractions`](../../../packages/app/src/conversation/pane.tsx#L18), [`InboxInteraction`](../../../packages/app/src/conversation/pane.tsx#L19), [`OutboxInteractions`](../../../packages/app/src/conversation/pane.tsx#L20), [`ThreadPlanSurface`](../../../packages/app/src/conversation/pane.tsx#L21), [`ThreadTodoBar`](../../../packages/app/src/conversation/pane.tsx#L21), [`ConversationStructureChecks`](../../../packages/app/src/conversation/pane.tsx#L22), [`loadStepBody`](../../../packages/app/src/conversation/pane.tsx#L23), [`ThreadConversation`](../../../packages/app/src/conversation/pane.tsx#L23), [`type ThreadConversationProps`](../../../packages/app/src/conversation/pane.tsx#L23), [`resolveThreadAction`](../../../packages/app/src/conversation/pane.tsx#L24), [`type ThreadActionDialogProps`](../../../packages/app/src/conversation/pane.tsx#L24), [`ThreadActionDialogs`](../../../packages/app/src/conversation/pane.tsx#L24), [`type ThreadActionTarget`](../../../packages/app/src/conversation/pane.tsx#L24), [`ActionableConversationPane`](../../../packages/app/src/conversation/pane.tsx#L30), [`type ActionableConversationPaneProps`](../../../packages/app/src/conversation/pane.tsx#L30), [`undoToolEffect`](../../../packages/app/src/conversation/pane.tsx#L34), [`openCheckout`](../../../packages/app/src/conversation/pane.tsx#L35), [`ConversationWakeGroups`](../../../packages/app/src/conversation/pane.tsx#L36), [`type WakeEventTarget`](../../../packages/app/src/conversation/pane.tsx#L36).

- [`conversation/plans/drafts.ts`](../../../packages/app/src/conversation/plans/drafts.ts). Replica-keyed change-request draft state shared by plan and answer disclosures.
  - Public: [`planChangeDraft`](../../../packages/app/src/conversation/plans/drafts.ts#L25).
  - Implementation: [`ChangeDraft`](../../../packages/app/src/conversation/plans/drafts.ts#L3), [`byThread`](../../../packages/app/src/conversation/plans/drafts.ts#L24).
  - Nested: [`ChangeDraft.edited`](../../../packages/app/src/conversation/plans/drafts.ts#L7).

- [`conversation/plans/index.tsx`](../../../packages/app/src/conversation/plans/index.tsx). Todo bar, editable plan surface and proposal change editor.
  - Public: [`ThreadTodoBar`](../../../packages/app/src/conversation/plans/index.tsx#L8), [`ThreadPlanSurface`](../../../packages/app/src/conversation/plans/index.tsx#L13).
  - Implementation: [`ProposalEditor`](../../../packages/app/src/conversation/plans/index.tsx#L53).

- [`conversation/project-presentation.tsx`](../../../packages/app/src/conversation/project-presentation.tsx). Revisioned resolution and rendering of eight structured project/Chief card kinds.
  - Public: [`ConversationProjectPresentation`](../../../packages/app/src/conversation/project-presentation.tsx#L676).
  - Implementation: [`NeedsYouPresentationCard`](../../../packages/app/src/conversation/project-presentation.tsx#L32), [`ProjectProposalCard`](../../../packages/app/src/conversation/project-presentation.tsx#L136), [`RoleProposalCard`](../../../packages/app/src/conversation/project-presentation.tsx#L206), [`SetupPlanChecklist`](../../../packages/app/src/conversation/project-presentation.tsx#L260), [`SetupPlanCard`](../../../packages/app/src/conversation/project-presentation.tsx#L308), [`WorkItemReferenceCard`](../../../packages/app/src/conversation/project-presentation.tsx#L388), [`StaffReferenceCard`](../../../packages/app/src/conversation/project-presentation.tsx#L440), [`RoutingReceiptCard`](../../../packages/app/src/conversation/project-presentation.tsx#L489), [`MemoryReceiptCard`](../../../packages/app/src/conversation/project-presentation.tsx#L535), [`PresentationCard`](../../../packages/app/src/conversation/project-presentation.tsx#L584), [`ProjectRecordDetails`](../../../packages/app/src/conversation/project-presentation.tsx#L614).
  - Nested: [`read`](../../../packages/app/src/conversation/project-presentation.tsx#L632).

- [`conversation/review-draft.tsx`](../../../packages/app/src/conversation/review-draft.tsx). Reads source excerpts for review draft and binds remove/edit presentation.
  - Public: [`readReviewSource`](../../../packages/app/src/conversation/review-draft.tsx#L8), [`ReviewDraft`](../../../packages/app/src/conversation/review-draft.tsx#L26).
  - Operation and command literals: `workspace.read`.

- [`conversation/row-entrance.ts`](../../../packages/app/src/conversation/row-entrance.ts). Live append entrance eligibility/timing with local input and reduced-motion handling.
  - Public: [`useRowEntrance`](../../../packages/app/src/conversation/row-entrance.ts#L17).
  - Implementation: [`easings`](../../../packages/app/src/conversation/row-entrance.ts#L4), [`entranceEasing`](../../../packages/app/src/conversation/row-entrance.ts#L5).

- [`conversation/scroll-anchor.ts`](../../../packages/app/src/conversation/scroll-anchor.ts). Leading visible key/offset, viewport read/restore state and geometry observers.
  - Public: [`placeReadingAnchor`](../../../packages/app/src/conversation/scroll-anchor.ts#L6), [`firstVisibleAnchor`](../../../packages/app/src/conversation/scroll-anchor.ts#L11), [`restoreAnchor`](../../../packages/app/src/conversation/scroll-anchor.ts#L32), [`observeReadingPosition`](../../../packages/app/src/conversation/scroll-anchor.ts#L84).
  - Implementation: [`ReadingAnchor`](../../../packages/app/src/conversation/scroll-anchor.ts#L3), [`readers`](../../../packages/app/src/conversation/scroll-anchor.ts#L4), [`restorations`](../../../packages/app/src/conversation/scroll-anchor.ts#L5).
  - Nested: [`restoreAnchor.place`](../../../packages/app/src/conversation/scroll-anchor.ts#L43), [`restoreAnchor.schedule`](../../../packages/app/src/conversation/scroll-anchor.ts#L55), [`restoreAnchor.clear`](../../../packages/app/src/conversation/scroll-anchor.ts#L69), [`intent`](../../../packages/app/src/conversation/scroll-anchor.ts#L110), [`unpin`](../../../packages/app/src/conversation/scroll-anchor.ts#L129), [`position`](../../../packages/app/src/conversation/scroll-anchor.ts#L141), [`place`](../../../packages/app/src/conversation/scroll-anchor.ts#L158), [`rest`](../../../packages/app/src/conversation/scroll-anchor.ts#L183), [`observeReadingPosition.attachContent`](../../../packages/app/src/conversation/scroll-anchor.ts#L259).

- [`conversation/scroll-release.ts`](../../../packages/app/src/conversation/scroll-release.ts). Interprets user scroll, focus and selection as release from follow/restore.
  - Public: [`releaseScroll`](../../../packages/app/src/conversation/scroll-release.ts#L1), [`observeScrollRelease`](../../../packages/app/src/conversation/scroll-release.ts#L5).
  - Nested: [`observeScrollRelease.selection`](../../../packages/app/src/conversation/scroll-release.ts#L11), [`observeScrollRelease.pointer`](../../../packages/app/src/conversation/scroll-release.ts#L24), [`observeScrollRelease.focus`](../../../packages/app/src/conversation/scroll-release.ts#L47).

- [`conversation/search/controller.ts`](../../../packages/app/src/conversation/search/controller.ts). Local thread search and jump atom with subscriber and stable snapshot.
  - Public: [`ConversationJump`](../../../packages/app/src/conversation/search/controller.ts#L3), [`ConversationSearchController`](../../../packages/app/src/conversation/search/controller.ts#L12).
  - Implementation: [`SearchState`](../../../packages/app/src/conversation/search/controller.ts#L7).
  - Nested: [`ConversationSearchController.#set`](../../../packages/app/src/conversation/search/controller.ts#L22).

- [`conversation/search/highlight.css`](../../../packages/app/src/conversation/search/highlight.css). CSS Custom Highlight styling for conversation search match.

- [`conversation/search/highlight.css.d.ts`](../../../packages/app/src/conversation/search/highlight.css.d.ts). CSS module declaration for the highlight stylesheet.

- [`conversation/search/highlight.ts`](../../../packages/app/src/conversation/search/highlight.ts). Visible row text-range mapping, positioning and transient match highlight.
  - Public: [`scrollToSearchLocation`](../../../packages/app/src/conversation/search/highlight.ts#L32).
  - Implementation: [`rangeFor`](../../../packages/app/src/conversation/search/highlight.ts#L5).
  - Nested: [`scrollToSearchLocation.stopFollowing`](../../../packages/app/src/conversation/search/highlight.ts#L58), [`render`](../../../packages/app/src/conversation/search/highlight.ts#L70), [`render.align`](../../../packages/app/src/conversation/search/highlight.ts#L85), [`schedule`](../../../packages/app/src/conversation/search/highlight.ts#L131).

- [`conversation/search/index.tsx`](../../../packages/app/src/conversation/search/index.tsx). Lazy thread find UI and row projection resolver for entry/interaction/host matches.
  - Public: [`ConversationSearchController`](../../../packages/app/src/conversation/search/index.tsx#L18), [`PaneSearchBinding`](../../../packages/app/src/conversation/search/index.tsx#L19), [`ThreadSearch`](../../../packages/app/src/conversation/search/index.tsx#L86).
  - Implementation: [`emptyRows`](../../../packages/app/src/conversation/search/index.tsx#L23), [`waitForProjection`](../../../packages/app/src/conversation/search/index.tsx#L24), [`resolveTarget`](../../../packages/app/src/conversation/search/index.tsx#L45).
  - Nested: [`cleanup`](../../../packages/app/src/conversation/search/index.tsx#L27), [`cancel`](../../../packages/app/src/conversation/search/index.tsx#L31), [`published`](../../../packages/app/src/conversation/search/index.tsx#L35).

- [`conversation/search/routes.ts`](../../../packages/app/src/conversation/search/routes.ts). Thread query validation, legacy entry alias and accepted deep-link forms.
  - Public: [`ThreadSearchParams`](../../../packages/app/src/conversation/search/routes.ts#L3), [`readThreadSearch`](../../../packages/app/src/conversation/search/routes.ts#L10), [`ThreadLinkTarget`](../../../packages/app/src/conversation/search/routes.ts#L33), [`threadLink`](../../../packages/app/src/conversation/search/routes.ts#L40).
  - Nested: [`readThreadSearch.text`](../../../packages/app/src/conversation/search/routes.ts#L11).

- [`conversation/send-first-thread.ts`](../../../packages/app/src/conversation/send-first-thread.ts). Resumable create/upload/resolve-conversation/first-submit sequence and stable request derivations.
  - Public: [`sendFirstThread`](../../../packages/app/src/conversation/send-first-thread.ts#L54).
  - Implementation: [`FirstThreadDestination`](../../../packages/app/src/conversation/send-first-thread.ts#L14), [`firstConversation`](../../../packages/app/src/conversation/send-first-thread.ts#L23).
  - Nested: [`firstConversation.abort`](../../../packages/app/src/conversation/send-first-thread.ts#L25), [`firstConversation.fail`](../../../packages/app/src/conversation/send-first-thread.ts#L26), [`firstConversation.snapshot`](../../../packages/app/src/conversation/send-first-thread.ts#L31), [`firstConversation.update`](../../../packages/app/src/conversation/send-first-thread.ts#L37), [`firstConversation.stale`](../../../packages/app/src/conversation/send-first-thread.ts#L38).

- [`conversation/steps/checkout.ts`](../../../packages/app/src/conversation/steps/checkout.ts). Resolves commerce checkout handoff and delegates allowed external open.
  - Public: [`openCheckout`](../../../packages/app/src/conversation/steps/checkout.ts#L6).
  - Operation and command literals: `commerce.handoff.get`.

- [`conversation/steps/effects.ts`](../../../packages/app/src/conversation/steps/effects.ts). Undo tool effects with tool evidence/context, exact command parameters and failure handling.
  - Public: [`undoToolEffect`](../../../packages/app/src/conversation/steps/effects.ts#L13).

- [`conversation/steps/payment.ts`](../../../packages/app/src/conversation/steps/payment.ts). Reads settlement evidence via ledger and preauthorisation lookup.
  - Public: [`readPayment`](../../../packages/app/src/conversation/steps/payment.ts#L9).
  - Implementation: [`readGrantName`](../../../packages/app/src/conversation/steps/payment.ts#L69).
  - Operation and command literals: `ledger.query`, `preauth.list`.

- [`conversation/steps/stop.ts`](../../../packages/app/src/conversation/steps/stop.ts). Validates tool stop target and sends causal thread.tool.stop.
  - Public: [`stopTool`](../../../packages/app/src/conversation/steps/stop.ts#L9).
  - Implementation: [`ToolStopResult`](../../../packages/app/src/conversation/steps/stop.ts#L7).
  - Operation and command literals: `thread.tool.stop`.

- [`conversation/structure.ts`](../../../packages/app/src/conversation/structure.ts). Optional runtime checks for conversation item parentage and separate add/remove commits.
  - Public: [`ConversationStructureChecks`](../../../packages/app/src/conversation/structure.ts#L4), [`checkRowChange`](../../../packages/app/src/conversation/structure.ts#L6), [`checkItemParents`](../../../packages/app/src/conversation/structure.ts#L17).
  - Implementation: [`environment`](../../../packages/app/src/conversation/structure.ts#L3).

- [`conversation/thread-actions/index.tsx`](../../../packages/app/src/conversation/thread-actions/index.tsx). Row action mapping, preview/mutate dialogs, active-branch bound receipts and move progress.
  - Public: [`ThreadActionTarget`](../../../packages/app/src/conversation/thread-actions/index.tsx#L25), [`resolveThreadAction`](../../../packages/app/src/conversation/thread-actions/index.tsx#L29), [`ThreadActionDialogProps`](../../../packages/app/src/conversation/thread-actions/index.tsx#L51), [`ThreadActionDialogs`](../../../packages/app/src/conversation/thread-actions/index.tsx#L65).
  - Implementation: [`loadMoveTransfer`](../../../packages/app/src/conversation/thread-actions/index.tsx#L23), [`ActiveDialog`](../../../packages/app/src/conversation/thread-actions/index.tsx#L78).
  - Nested: [`load`](../../../packages/app/src/conversation/thread-actions/index.tsx#L124), [`finishRewind`](../../../packages/app/src/conversation/thread-actions/index.tsx#L198), [`finishRewind.stop`](../../../packages/app/src/conversation/thread-actions/index.tsx#L205), [`mutate`](../../../packages/app/src/conversation/thread-actions/index.tsx#L216).
  - Operation and command literals: `thread.move.plan`, `thread.rewind.preview`.

- [`conversation/thread-actions/move-transfer.ts`](../../../packages/app/src/conversation/thread-actions/move-transfer.ts). Direct owner transfer bridge, source/destination identity, persistent cause, progress and failure lifetime.
  - Public: [`prepareMoveTransfer`](../../../packages/app/src/conversation/thread-actions/move-transfer.ts#L10).
  - Implementation: [`direct`](../../../packages/app/src/conversation/thread-actions/move-transfer.ts#L8).
  - Nested: [`prepareMoveTransfer.carrier`](../../../packages/app/src/conversation/thread-actions/move-transfer.ts#L24), [`prepareMoveTransfer.dismiss`](../../../packages/app/src/conversation/thread-actions/move-transfer.ts#L37), [`open`](../../../packages/app/src/conversation/thread-actions/move-transfer.ts#L46), [`prepareMoveTransfer.failure`](../../../packages/app/src/conversation/thread-actions/move-transfer.ts#L66), [`refresh`](../../../packages/app/src/conversation/thread-actions/move-transfer.ts#L75), [`prepareMoveTransfer.observe`](../../../packages/app/src/conversation/thread-actions/move-transfer.ts#L101), [`prepareMoveTransfer.forward`](../../../packages/app/src/conversation/thread-actions/move-transfer.ts#L116), [`prepareMoveTransfer.submit`](../../../packages/app/src/conversation/thread-actions/move-transfer.ts#L127).
  - Operation and command literals: `thread.move.plan`, `thread.move`.

- [`conversation/thread-actions/pane.tsx`](../../../packages/app/src/conversation/thread-actions/pane.tsx). Scoped search, action routing, branch/regenerate, link and dialog ports including side-fork.
  - Public: [`PaneActionPorts`](../../../packages/app/src/conversation/thread-actions/pane.tsx#L23), [`ActionableConversationPaneProps`](../../../packages/app/src/conversation/thread-actions/pane.tsx#L28), [`ActionableConversationPane`](../../../packages/app/src/conversation/thread-actions/pane.tsx#L54).
  - Implementation: [`ScopedActionablePane`](../../../packages/app/src/conversation/thread-actions/pane.tsx#L57).
  - Nested: [`setTarget`](../../../packages/app/src/conversation/thread-actions/pane.tsx#L98), [`send`](../../../packages/app/src/conversation/thread-actions/pane.tsx#L117), [`retryResponse`](../../../packages/app/src/conversation/thread-actions/pane.tsx#L153), [`action`](../../../packages/app/src/conversation/thread-actions/pane.tsx#L173), [`ScopedActionablePane.onComposerAction`](../../../packages/app/src/conversation/thread-actions/pane.tsx#L216).
  - Operation and command literals: `thread.rewind`.

- [`conversation/thread.tsx`](../../../packages/app/src/conversation/thread.tsx). Writable thread composition, attachment resources, external review/error surfaces, row/action/dock glue.
  - Public: [`loadStepBody`](../../../packages/app/src/conversation/thread.tsx#L54), [`ThreadConversationProps`](../../../packages/app/src/conversation/thread.tsx#L80), [`ThreadConversation`](../../../packages/app/src/conversation/thread.tsx#L534).
  - Implementation: [`networkPartBytes`](../../../packages/app/src/conversation/thread.tsx#L52), [`utf8`](../../../packages/app/src/conversation/thread.tsx#L53), [`Dock`](../../../packages/app/src/conversation/thread.tsx#L63), [`Pane`](../../../packages/app/src/conversation/thread.tsx#L64), [`Sources`](../../../packages/app/src/conversation/thread.tsx#L65), [`useSkills`](../../../packages/app/src/conversation/thread.tsx#L105), [`useRowsEmpty`](../../../packages/app/src/conversation/thread.tsx#L106), [`useHasHistory`](../../../packages/app/src/conversation/thread.tsx#L107), [`useQueuePausedAtHead`](../../../packages/app/src/conversation/thread.tsx#L110), [`useStoreRows`](../../../packages/app/src/conversation/thread.tsx#L119), [`ThreadOutboxInteractions`](../../../packages/app/src/conversation/thread.tsx#L121), [`PendingReviewsSection`](../../../packages/app/src/conversation/thread.tsx#L129), [`ThreadFooter`](../../../packages/app/src/conversation/thread.tsx#L207), [`AttachmentResources`](../../../packages/app/src/conversation/thread.tsx#L469), [`attachmentSource`](../../../packages/app/src/conversation/thread.tsx#L474), [`undoToolContext`](../../../packages/app/src/conversation/thread.tsx#L523).
  - Nested: [`ThreadFooter.handleReauthenticate`](../../../packages/app/src/conversation/thread.tsx#L312), [`opening`](../../../packages/app/src/conversation/thread.tsx#L490), [`attachmentSource.subscribe`](../../../packages/app/src/conversation/thread.tsx#L505), [`undoToolContext.keys`](../../../packages/app/src/conversation/thread.tsx#L529), [`drop`](../../../packages/app/src/conversation/thread.tsx#L585), [`ThreadConversation.report`](../../../packages/app/src/conversation/thread.tsx#L624).
  - Operation and command literals: `harness.review.dispatch`, `harness.review.dismiss`, `harness.auth.start`, `thread.configure`.

- [`conversation/transcript-pane.tsx`](../../../packages/app/src/conversation/transcript-pane.tsx). Recorded and live frame, per-row rendering, grouping, history/scroll, keyboard and disclosures.
  - Public: [`ConversationPaneProps`](../../../packages/app/src/conversation/transcript-pane.tsx#L104), [`ConversationPane`](../../../packages/app/src/conversation/transcript-pane.tsx#L941).
  - Implementation: [`SearchSurface`](../../../packages/app/src/conversation/transcript-pane.tsx#L59), [`VirtualConversationContent`](../../../packages/app/src/conversation/transcript-pane.tsx#L62), [`VirtualEndButton`](../../../packages/app/src/conversation/transcript-pane.tsx#L67), [`ActiveSearch`](../../../packages/app/src/conversation/transcript-pane.tsx#L71), [`StepOptions`](../../../packages/app/src/conversation/transcript-pane.tsx#L84), [`FrameProps`](../../../packages/app/src/conversation/transcript-pane.tsx#L85), [`RowDisplay`](../../../packages/app/src/conversation/transcript-pane.tsx#L103), [`LayoutFrameProps`](../../../packages/app/src/conversation/transcript-pane.tsx#L106), [`RowContents`](../../../packages/app/src/conversation/transcript-pane.tsx#L113), [`RowBoundary`](../../../packages/app/src/conversation/transcript-pane.tsx#L125), [`compactQuery`](../../../packages/app/src/conversation/transcript-pane.tsx#L148), [`subscribeCompact`](../../../packages/app/src/conversation/transcript-pane.tsx#L149), [`isCompact`](../../../packages/app/src/conversation/transcript-pane.tsx#L154), [`liveTailSlack`](../../../packages/app/src/conversation/transcript-pane.tsx#L158), [`emptyTurnMeta`](../../../packages/app/src/conversation/transcript-pane.tsx#L159), [`ConversationFrame`](../../../packages/app/src/conversation/transcript-pane.tsx#L165), [`withSuggestedReplyVisibility`](../../../packages/app/src/conversation/transcript-pane.tsx#L821), [`SubscribedRow`](../../../packages/app/src/conversation/transcript-pane.tsx#L832), [`useTranscriptBusy`](../../../packages/app/src/conversation/transcript-pane.tsx#L845), [`SubscribedPane`](../../../packages/app/src/conversation/transcript-pane.tsx#L850), [`RecordedPane`](../../../packages/app/src/conversation/transcript-pane.tsx#L898), [`stepStates`](../../../packages/app/src/conversation/transcript-pane.tsx#L914), [`presentationState`](../../../packages/app/src/conversation/transcript-pane.tsx#L915), [`ThreadPresentation`](../../../packages/app/src/conversation/transcript-pane.tsx#L924).
  - Nested: [`RowBoundary.getDerivedStateFromError`](../../../packages/app/src/conversation/transcript-pane.tsx#L127), [`RowBoundary.render`](../../../packages/app/src/conversation/transcript-pane.tsx#L130), [`ConversationFrame.handle`](../../../packages/app/src/conversation/transcript-pane.tsx#L250), [`loadEarlierWindow`](../../../packages/app/src/conversation/transcript-pane.tsx#L339), [`loadNewerWindow`](../../../packages/app/src/conversation/transcript-pane.tsx#L349), [`preserveTurnReading`](../../../packages/app/src/conversation/transcript-pane.tsx#L409), [`restore`](../../../packages/app/src/conversation/transcript-pane.tsx#L454), [`ConversationFrame.abortReveal`](../../../packages/app/src/conversation/transcript-pane.tsx#L467), [`ConversationFrame.cancelReveal`](../../../packages/app/src/conversation/transcript-pane.tsx#L471), [`followEnd`](../../../packages/app/src/conversation/transcript-pane.tsx#L512), [`action`](../../../packages/app/src/conversation/transcript-pane.tsx#L518), [`item`](../../../packages/app/src/conversation/transcript-pane.tsx#L535).

- [`conversation/use-blob-image-url.ts`](../../../packages/app/src/conversation/use-blob-image-url.ts). Reads image blob URL lifecycle and abort-managed object URLs.
  - Public: [`useBlobImageUrl`](../../../packages/app/src/conversation/use-blob-image-url.ts#L4).

- [`conversation/viewers/attachment-bytes.ts`](../../../packages/app/src/conversation/viewers/attachment-bytes.ts). Finds persisted input/tool images and reads or recovers their bytes.
  - Public: [`attachmentBytes`](../../../packages/app/src/conversation/viewers/attachment-bytes.ts#L69).
  - Implementation: [`toolResult`](../../../packages/app/src/conversation/viewers/attachment-bytes.ts#L7), [`toolMessage`](../../../packages/app/src/conversation/viewers/attachment-bytes.ts#L12), [`inlineImage`](../../../packages/app/src/conversation/viewers/attachment-bytes.ts#L17), [`savedImage`](../../../packages/app/src/conversation/viewers/attachment-bytes.ts#L23).
  - Nested: [`attachmentBytes.readBlob`](../../../packages/app/src/conversation/viewers/attachment-bytes.ts#L74), [`attachmentBytes.readEntry`](../../../packages/app/src/conversation/viewers/attachment-bytes.ts#L77).
  - Operation and command literals: `thread.entries`.

- [`conversation/viewers/binding.tsx`](../../../packages/app/src/conversation/viewers/binding.tsx). Per-thread binding map for panel access to live store/session/render ports.
  - Public: [`ViewerThread`](../../../packages/app/src/conversation/viewers/binding.tsx#L12), [`ConversationViewerBinding`](../../../packages/app/src/conversation/viewers/binding.tsx#L46), [`viewerThreadFor`](../../../packages/app/src/conversation/viewers/binding.tsx#L61), [`useViewerThread`](../../../packages/app/src/conversation/viewers/binding.tsx#L64).
  - Implementation: [`threads`](../../../packages/app/src/conversation/viewers/binding.tsx#L34), [`listeners`](../../../packages/app/src/conversation/viewers/binding.tsx#L35), [`renderMarkdown`](../../../packages/app/src/conversation/viewers/binding.tsx#L36), [`changed`](../../../packages/app/src/conversation/viewers/binding.tsx#L37), [`subscribe`](../../../packages/app/src/conversation/viewers/binding.tsx#L40).

- [`conversation/viewers/browser.tsx`](../../../packages/app/src/conversation/viewers/browser.tsx). Browser session view, live snapshot/delta/screenshot, input dispatch, handoff and thread authority.
  - Public: [`isBrowserHandoffInteraction`](../../../packages/app/src/conversation/viewers/browser.tsx#L70), [`browserHandoffSessionTarget`](../../../packages/app/src/conversation/viewers/browser.tsx#L77), [`BrowserSurface`](../../../packages/app/src/conversation/viewers/browser.tsx#L304).
  - Implementation: [`schemas`](../../../packages/app/src/conversation/viewers/browser.tsx#L17), [`Snapshot`](../../../packages/app/src/conversation/viewers/browser.tsx#L18), [`BrowserViewerComponent`](../../../packages/app/src/conversation/viewers/browser.tsx#L19), [`BrowserViewerProps`](../../../packages/app/src/conversation/viewers/browser.tsx#L20), [`BrowserInputPayload`](../../../packages/app/src/conversation/viewers/browser.tsx#L21), [`useStep`](../../../packages/app/src/conversation/viewers/browser.tsx#L23), [`readSessionId`](../../../packages/app/src/conversation/viewers/browser.tsx#L25), [`readHostId`](../../../packages/app/src/conversation/viewers/browser.tsx#L49), [`decodeBase64Bytes`](../../../packages/app/src/conversation/viewers/browser.tsx#L61), [`mergeSnapshotDelta`](../../../packages/app/src/conversation/viewers/browser.tsx#L117), [`tabHostSession`](../../../packages/app/src/conversation/viewers/browser.tsx#L140), [`useTabHostConnection`](../../../packages/app/src/conversation/viewers/browser.tsx#L145), [`useBrowserLiveStream`](../../../packages/app/src/conversation/viewers/browser.tsx#L166), [`useBrowserFrameUrl`](../../../packages/app/src/conversation/viewers/browser.tsx#L234), [`dispatchBrowserInput`](../../../packages/app/src/conversation/viewers/browser.tsx#L335), [`completeBrowserHandoff`](../../../packages/app/src/conversation/viewers/browser.tsx#L386), [`deriveSessionView`](../../../packages/app/src/conversation/viewers/browser.tsx#L442), [`buildBrowserViewerProps`](../../../packages/app/src/conversation/viewers/browser.tsx#L496), [`BrowserSession`](../../../packages/app/src/conversation/viewers/browser.tsx#L531).
  - Nested: [`useBrowserLiveStream.write`](../../../packages/app/src/conversation/viewers/browser.tsx#L191), [`useBrowserLiveStream.snapshot`](../../../packages/app/src/conversation/viewers/browser.tsx#L200), [`useBrowserLiveStream.update`](../../../packages/app/src/conversation/viewers/browser.tsx#L207), [`useBrowserLiveStream.stale`](../../../packages/app/src/conversation/viewers/browser.tsx#L214), [`useBrowserLiveStream.closed`](../../../packages/app/src/conversation/viewers/browser.tsx#L219), [`operationSignal`](../../../packages/app/src/conversation/viewers/browser.tsx#L595), [`applyOutcome`](../../../packages/app/src/conversation/viewers/browser.tsx#L601), [`sendInput`](../../../packages/app/src/conversation/viewers/browser.tsx#L617), [`handleContinue`](../../../packages/app/src/conversation/viewers/browser.tsx#L627).
  - Operation and command literals: `browser.input`.

- [`conversation/viewers/commands.ts`](../../../packages/app/src/conversation/viewers/commands.ts). Viewer catalogue, target codecs, preserve diff scope/file selection and proactive/open routing.
  - Public: [`viewerSurfaces`](../../../packages/app/src/conversation/viewers/commands.ts#L7), [`ViewerKind`](../../../packages/app/src/conversation/viewers/commands.ts#L23), [`useRevealLine`](../../../packages/app/src/conversation/viewers/commands.ts#L33), [`useDiffSelection`](../../../packages/app/src/conversation/viewers/commands.ts#L36), [`diffPanelTarget`](../../../packages/app/src/conversation/viewers/commands.ts#L42), [`openConversationViewer`](../../../packages/app/src/conversation/viewers/commands.ts#L52), [`openConversationViewerAction`](../../../packages/app/src/conversation/viewers/commands.ts#L84).
  - Implementation: [`reveal`](../../../packages/app/src/conversation/viewers/commands.ts#L24), [`diffSelections`](../../../packages/app/src/conversation/viewers/commands.ts#L25), [`observers`](../../../packages/app/src/conversation/viewers/commands.ts#L26), [`subscribe`](../../../packages/app/src/conversation/viewers/commands.ts#L27), [`isDiffScope`](../../../packages/app/src/conversation/viewers/commands.ts#L39).

- [`conversation/viewers/download-attachment.ts`](../../../packages/app/src/conversation/viewers/download-attachment.ts). Reads resolved attachment and saves through platform files port.
  - Public: [`downloadAttachment`](../../../packages/app/src/conversation/viewers/download-attachment.ts#L7).

- [`conversation/viewers/draft-files.ts`](../../../packages/app/src/conversation/viewers/draft-files.ts). Draft attachment target map, panel registration input and local/remote fallback reader.
  - Public: [`DraftFile`](../../../packages/app/src/conversation/viewers/draft-files.ts#L9), [`openDraftFile`](../../../packages/app/src/conversation/viewers/draft-files.ts#L15), [`draftFileFor`](../../../packages/app/src/conversation/viewers/draft-files.ts#L41), [`readDraftFile`](../../../packages/app/src/conversation/viewers/draft-files.ts#L51).
  - Implementation: [`opened`](../../../packages/app/src/conversation/viewers/draft-files.ts#L13).

- [`conversation/viewers/draft-image.tsx`](../../../packages/app/src/conversation/viewers/draft-image.tsx). Image lightbox and draft/placed image preview, pan/zoom and save behavior.
  - Public: [`PlacedImageDialog`](../../../packages/app/src/conversation/viewers/draft-image.tsx#L165), [`DraftImageDialog`](../../../packages/app/src/conversation/viewers/draft-image.tsx#L228).
  - Implementation: [`LightboxDrag`](../../../packages/app/src/conversation/viewers/draft-image.tsx#L15), [`PendingLightboxDrag`](../../../packages/app/src/conversation/viewers/draft-image.tsx#L25), [`LightboxStage`](../../../packages/app/src/conversation/viewers/draft-image.tsx#L31).
  - Nested: [`apply`](../../../packages/app/src/conversation/viewers/draft-image.tsx#L35), [`begin`](../../../packages/app/src/conversation/viewers/draft-image.tsx#L47), [`onPointerDown`](../../../packages/app/src/conversation/viewers/draft-image.tsx#L74), [`onPointerMove`](../../../packages/app/src/conversation/viewers/draft-image.tsx#L89), [`finish`](../../../packages/app/src/conversation/viewers/draft-image.tsx#L107).

- [`conversation/viewers/file-target.ts`](../../../packages/app/src/conversation/viewers/file-target.ts). Attachment target decoding, blob/file metadata lookup and tool image resolution.
  - Public: [`attachmentItem`](../../../packages/app/src/conversation/viewers/file-target.ts#L2), [`namedAttachment`](../../../packages/app/src/conversation/viewers/file-target.ts#L2), [`blobHash`](../../../packages/app/src/conversation/viewers/file-target.ts#L4), [`FileContentsRef`](../../../packages/app/src/conversation/viewers/file-target.ts#L8), [`fileRef`](../../../packages/app/src/conversation/viewers/file-target.ts#L34).
  - Implementation: [`toolImage`](../../../packages/app/src/conversation/viewers/file-target.ts#L14).

- [`conversation/viewers/file-workspace.tsx`](../../../packages/app/src/conversation/viewers/file-workspace.tsx). Workspace navigator and rail, folder expansion, file reveal and review bindings.
  - Public: [`FileWorkspace`](../../../packages/app/src/conversation/viewers/file-workspace.tsx#L125).
  - Implementation: [`FilesRail`](../../../packages/app/src/conversation/viewers/file-workspace.tsx#L18).

- [`conversation/viewers/html.tsx`](../../../packages/app/src/conversation/viewers/html.tsx). HTML preview frame, theme snapshot, blob/resource acquisition and inline/panel renderers.
  - Public: [`ConversationHtmlRender`](../../../packages/app/src/conversation/viewers/html.tsx#L213), [`HtmlRenderPanel`](../../../packages/app/src/conversation/viewers/html.tsx#L237).
  - Implementation: [`utf8`](../../../packages/app/src/conversation/viewers/html.tsx#L11), [`THEME_TOKENS`](../../../packages/app/src/conversation/viewers/html.tsx#L13), [`readHudsonThemeTokens`](../../../packages/app/src/conversation/viewers/html.tsx#L44), [`themeSubscribers`](../../../packages/app/src/conversation/viewers/html.tsx#L55), [`cachedThemeJson`](../../../packages/app/src/conversation/viewers/html.tsx#L56), [`cachedTheme`](../../../packages/app/src/conversation/viewers/html.tsx#L57), [`themeObserver`](../../../packages/app/src/conversation/viewers/html.tsx#L58), [`themeMedia`](../../../packages/app/src/conversation/viewers/html.tsx#L59), [`refreshThemeSnapshot`](../../../packages/app/src/conversation/viewers/html.tsx#L61), [`handleThemeMutation`](../../../packages/app/src/conversation/viewers/html.tsx#L70), [`subscribeHtmlTheme`](../../../packages/app/src/conversation/viewers/html.tsx#L75), [`getHtmlThemeSnapshot`](../../../packages/app/src/conversation/viewers/html.tsx#L99), [`getHtmlThemeServerSnapshot`](../../../packages/app/src/conversation/viewers/html.tsx#L106), [`useLiveHtmlTheme`](../../../packages/app/src/conversation/viewers/html.tsx#L110), [`resolveHtmlFrameOrigin`](../../../packages/app/src/conversation/viewers/html.tsx#L114), [`useHtmlBlock`](../../../packages/app/src/conversation/viewers/html.tsx#L119), [`HtmlBlockFrame`](../../../packages/app/src/conversation/viewers/html.tsx#L128).

- [`conversation/viewers/index.ts`](../../../packages/app/src/conversation/viewers/index.ts). Public conversation-viewer exports shared by shells and workbench.
  - Public: [`planChangeDraft`](../../../packages/app/src/conversation/viewers/index.ts#L1), [`ConversationViewerBinding`](../../../packages/app/src/conversation/viewers/index.ts#L2), [`type ViewerThread`](../../../packages/app/src/conversation/viewers/index.ts#L2), [`ConversationMcpApp`](../../../packages/app/src/conversation/viewers/index.ts#L3), [`downloadAttachment`](../../../packages/app/src/conversation/viewers/index.ts#L4), [`readFile as readViewerFile`](../../../packages/app/src/conversation/viewers/index.ts#L5), [`openConversationViewer`](../../../packages/app/src/conversation/viewers/index.ts#L6), [`openConversationViewerAction`](../../../packages/app/src/conversation/viewers/index.ts#L6), [`type ViewerKind`](../../../packages/app/src/conversation/viewers/index.ts#L6), [`registerConversationViewers`](../../../packages/app/src/conversation/viewers/index.ts#L11), [`terminalTransport`](../../../packages/app/src/conversation/viewers/index.ts#L12).

- [`conversation/viewers/markdown-attachment-image.tsx`](../../../packages/app/src/conversation/viewers/markdown-attachment-image.tsx). Resolves inline Markdown attachment, image bytes and lifetime/object URL.
  - Public: [`MarkdownAttachmentImage`](../../../packages/app/src/conversation/viewers/markdown-attachment-image.tsx#L29).
  - Implementation: [`readImage`](../../../packages/app/src/conversation/viewers/markdown-attachment-image.tsx#L9).

- [`conversation/viewers/mcp.tsx`](../../../packages/app/src/conversation/viewers/mcp.tsx). MCP app frames, per-app log retention, downloads and tool/resource bridge.
  - Public: [`McpAppLogEntry`](../../../packages/app/src/conversation/viewers/mcp.tsx#L10), [`recentMcpAppLogs`](../../../packages/app/src/conversation/viewers/mcp.tsx#L22), [`ConversationMcpApp`](../../../packages/app/src/conversation/viewers/mcp.tsx#L237), [`McpPanel`](../../../packages/app/src/conversation/viewers/mcp.tsx#L249).
  - Implementation: [`MAX_APP_LOGS`](../../../packages/app/src/conversation/viewers/mcp.tsx#L19), [`appLogs`](../../../packages/app/src/conversation/viewers/mcp.tsx#L20), [`recordAppLog`](../../../packages/app/src/conversation/viewers/mcp.tsx#L26), [`useView`](../../../packages/app/src/conversation/viewers/mcp.tsx#L33), [`useStep`](../../../packages/app/src/conversation/viewers/mcp.tsx#L41), [`decodeBase64`](../../../packages/app/src/conversation/viewers/mcp.tsx#L43), [`safeDownloadFilename`](../../../packages/app/src/conversation/viewers/mcp.tsx#L50), [`Frame`](../../../packages/app/src/conversation/viewers/mcp.tsx#L77).
  - Nested: [`Frame.call`](../../../packages/app/src/conversation/viewers/mcp.tsx#L91), [`Frame.saved`](../../../packages/app/src/conversation/viewers/mcp.tsx#L125).

- [`conversation/viewers/preview.tsx`](../../../packages/app/src/conversation/viewers/preview.tsx). Chooses native preview/open or local available preview based on carrier/capabilities.
  - Public: [`PreviewSurface`](../../../packages/app/src/conversation/viewers/preview.tsx#L78).
  - Implementation: [`hasViews`](../../../packages/app/src/conversation/viewers/preview.tsx#L6), [`NativePreview`](../../../packages/app/src/conversation/viewers/preview.tsx#L11).
  - Nested: [`NativePreview.update`](../../../packages/app/src/conversation/viewers/preview.tsx#L50).

- [`conversation/viewers/read.ts`](../../../packages/app/src/conversation/viewers/read.ts). Reads step/file/diff/output, workspace route, source/placement and patch revision.
  - Public: [`stepIn`](../../../packages/app/src/conversation/viewers/read.ts#L11), [`viewerRequest`](../../../packages/app/src/conversation/viewers/read.ts#L21), [`connectFileHost`](../../../packages/app/src/conversation/viewers/read.ts#L31), [`readFile`](../../../packages/app/src/conversation/viewers/read.ts#L38), [`readDiff`](../../../packages/app/src/conversation/viewers/read.ts#L67), [`readOutput`](../../../packages/app/src/conversation/viewers/read.ts#L92), [`patchRevision`](../../../packages/app/src/conversation/viewers/read.ts#L102).
  - Implementation: [`Ref`](../../../packages/app/src/conversation/viewers/read.ts#L10).

- [`conversation/viewers/register.tsx`](../../../packages/app/src/conversation/viewers/register.tsx). Registers lazy viewers, applies by thread and defines kept-alive panel classes.
  - Public: [`registerConversationViewers`](../../../packages/app/src/conversation/viewers/register.tsx#L39).
  - Implementation: [`load`](../../../packages/app/src/conversation/viewers/register.tsx#L6), [`ViewerPanel`](../../../packages/app/src/conversation/viewers/register.tsx#L8), [`panelModule`](../../../packages/app/src/conversation/viewers/register.tsx#L11), [`panelCommands`](../../../packages/app/src/conversation/viewers/register.tsx#L12), [`kinds`](../../../packages/app/src/conversation/viewers/register.tsx#L19).

- [`conversation/viewers/resource.tsx`](../../../packages/app/src/conversation/viewers/resource.tsx). Shared asynchronous viewer resource state, decode and cancellation.
  - Public: [`ViewerResource`](../../../packages/app/src/conversation/viewers/resource.tsx#L4).

- [`conversation/viewers/surfaces.tsx`](../../../packages/app/src/conversation/viewers/surfaces.tsx). Routes viewer tabs, child/thread bindings and workspace diff/check/output/terminal action wiring.
  - Public: [`ConversationSurface`](../../../packages/app/src/conversation/viewers/surfaces.tsx#L392).
  - Implementation: [`useDiffConnection`](../../../packages/app/src/conversation/viewers/surfaces.tsx#L44), [`useAfterTurnChecks`](../../../packages/app/src/conversation/viewers/surfaces.tsx#L47), [`usePatchRevision`](../../../packages/app/src/conversation/viewers/surfaces.tsx#L58), [`useTool`](../../../packages/app/src/conversation/viewers/surfaces.tsx#L59), [`text`](../../../packages/app/src/conversation/viewers/surfaces.tsx#L60), [`FileSurface`](../../../packages/app/src/conversation/viewers/surfaces.tsx#L62), [`AfterTurnChecks`](../../../packages/app/src/conversation/viewers/surfaces.tsx#L168), [`DiffSurface`](../../../packages/app/src/conversation/viewers/surfaces.tsx#L184), [`OutputSurface`](../../../packages/app/src/conversation/viewers/surfaces.tsx#L244), [`ChildSurface`](../../../packages/app/src/conversation/viewers/surfaces.tsx#L256), [`TerminalSurface`](../../../packages/app/src/conversation/viewers/surfaces.tsx#L314), [`SurfaceProps`](../../../packages/app/src/conversation/viewers/surfaces.tsx#L331), [`surfaceRenderers`](../../../packages/app/src/conversation/viewers/surfaces.tsx#L338), [`Surface`](../../../packages/app/src/conversation/viewers/surfaces.tsx#L378).
  - Nested: [`FileSurface.download`](../../../packages/app/src/conversation/viewers/surfaces.tsx#L74).

- [`conversation/viewers/terminal.ts`](../../../packages/app/src/conversation/viewers/terminal.ts). Maps terminal SSP lifecycle, stream, input and resize to viewer transport.
  - Public: [`terminalTransport`](../../../packages/app/src/conversation/viewers/terminal.ts#L5).
  - Nested: [`terminalTransport.connect`](../../../packages/app/src/conversation/viewers/terminal.ts#L11), [`terminalTransport.snapshot`](../../../packages/app/src/conversation/viewers/terminal.ts#L27), [`terminalTransport.update`](../../../packages/app/src/conversation/viewers/terminal.ts#L31), [`terminalTransport.stale`](../../../packages/app/src/conversation/viewers/terminal.ts#L35), [`terminalTransport.dispose`](../../../packages/app/src/conversation/viewers/terminal.ts#L41), [`terminalTransport.write`](../../../packages/app/src/conversation/viewers/terminal.ts#L47), [`terminalTransport.resize`](../../../packages/app/src/conversation/viewers/terminal.ts#L50).

- [`conversation/viewers/thread-info.tsx`](../../../packages/app/src/conversation/viewers/thread-info.tsx). Context usage, thread activity and timer view bindings.
  - Public: [`ThreadInfoSurface`](../../../packages/app/src/conversation/viewers/thread-info.tsx#L23).
  - Implementation: [`loadTimers`](../../../packages/app/src/conversation/viewers/thread-info.tsx#L16), [`loadActivity`](../../../packages/app/src/conversation/viewers/thread-info.tsx#L18), [`useContextUsage`](../../../packages/app/src/conversation/viewers/thread-info.tsx#L20), [`integer`](../../../packages/app/src/conversation/viewers/thread-info.tsx#L21).

- [`conversation/viewers/timeline.tsx`](../../../packages/app/src/conversation/viewers/timeline.tsx). Trace timeline with live/recorded cases, visibility and parsed timing.
  - Public: [`TimelineSurface`](../../../packages/app/src/conversation/viewers/timeline.tsx#L86).
  - Implementation: [`parseTimelineDurationMs`](../../../packages/app/src/conversation/viewers/timeline.tsx#L24), [`TimelineEntry`](../../../packages/app/src/conversation/viewers/timeline.tsx#L33), [`TraceChoice`](../../../packages/app/src/conversation/viewers/timeline.tsx#L79), [`observeVisibility`](../../../packages/app/src/conversation/viewers/timeline.tsx#L81), [`isPageVisible`](../../../packages/app/src/conversation/viewers/timeline.tsx#L85), [`Lookup`](../../../packages/app/src/conversation/viewers/timeline.tsx#L90), [`LiveTimeline`](../../../packages/app/src/conversation/viewers/timeline.tsx#L91), [`RecordedTimeline`](../../../packages/app/src/conversation/viewers/timeline.tsx#L204).
  - Nested: [`refresh`](../../../packages/app/src/conversation/viewers/timeline.tsx#L115), [`replace`](../../../packages/app/src/conversation/viewers/timeline.tsx#L144), [`unavailable`](../../../packages/app/src/conversation/viewers/timeline.tsx#L166).

- [`conversation/viewers/ui-spec.tsx`](../../../packages/app/src/conversation/viewers/ui-spec.tsx). UI spec frame/runtime, payload validation, active-thread action and callback bridge.
  - Public: [`ConversationUiSpec`](../../../packages/app/src/conversation/viewers/ui-spec.tsx#L184), [`UiSpecPanel`](../../../packages/app/src/conversation/viewers/ui-spec.tsx#L223).
  - Implementation: [`utf8`](../../../packages/app/src/conversation/viewers/ui-spec.tsx#L14), [`useUiSpecBlock`](../../../packages/app/src/conversation/viewers/ui-spec.tsx#L16), [`useThreadActive`](../../../packages/app/src/conversation/viewers/ui-spec.tsx#L25), [`buildUiSpecActions`](../../../packages/app/src/conversation/viewers/ui-spec.tsx#L27), [`UiSpecBlockFrame`](../../../packages/app/src/conversation/viewers/ui-spec.tsx#L61), [`BoundUiSpecBlock`](../../../packages/app/src/conversation/viewers/ui-spec.tsx#L155).

- [`conversation/viewers/usage.ts`](../../../packages/app/src/conversation/viewers/usage.ts). Request/token/cache-break rows and paged thread usage lookup.
  - Public: [`readThreadUsage`](../../../packages/app/src/conversation/viewers/usage.ts#L72).
  - Implementation: [`tokens`](../../../packages/app/src/conversation/viewers/usage.ts#L8), [`requestRows`](../../../packages/app/src/conversation/viewers/usage.ts#L9), [`cacheBreak`](../../../packages/app/src/conversation/viewers/usage.ts#L20), [`historyPage`](../../../packages/app/src/conversation/viewers/usage.ts#L28), [`readCacheBreaks`](../../../packages/app/src/conversation/viewers/usage.ts#L34).

- [`conversation/virtual.tsx`](../../../packages/app/src/conversation/virtual.tsx). Virtual row size/estimate, width-keyed bounded cache, viewport range, live follow and reveal.
  - Public: [`VirtualRowPlacement`](../../../packages/app/src/conversation/virtual.tsx#L47), [`VirtualNavigation`](../../../packages/app/src/conversation/virtual.tsx#L52), [`VirtualConversationContent`](../../../packages/app/src/conversation/virtual.tsx#L78), [`VirtualEndButton`](../../../packages/app/src/conversation/virtual.tsx#L331).
  - Implementation: [`maxPersistedHeights`](../../../packages/app/src/conversation/virtual.tsx#L22), [`BoundedHeights`](../../../packages/app/src/conversation/virtual.tsx#L24), [`createBoundedHeights`](../../../packages/app/src/conversation/virtual.tsx#L29), [`recordBoundedHeight`](../../../packages/app/src/conversation/virtual.tsx#L33), [`spacing`](../../../packages/app/src/conversation/virtual.tsx#L57), [`estimate`](../../../packages/app/src/conversation/virtual.tsx#L60).
  - Nested: [`update`](../../../packages/app/src/conversation/virtual.tsx#L108), [`VirtualConversationContent.stop`](../../../packages/app/src/conversation/virtual.tsx#L185), [`VirtualConversationContent.place`](../../../packages/app/src/conversation/virtual.tsx#L220), [`VirtualConversationContent.cancel`](../../../packages/app/src/conversation/virtual.tsx#L237), [`VirtualConversationContent.reveal`](../../../packages/app/src/conversation/virtual.tsx#L274), [`VirtualConversationContent.position`](../../../packages/app/src/conversation/virtual.tsx#L278), [`VirtualConversationContent.end`](../../../packages/app/src/conversation/virtual.tsx#L286), [`VirtualEndButton.update`](../../../packages/app/src/conversation/virtual.tsx#L342).

- [`conversation/voice-dictation.ts`](../../../packages/app/src/conversation/voice-dictation.ts). Recorder + host speech SSP with clip limits, consented browser fallback, transcript insertion and cleanup.
  - Public: [`LocalVoiceDictationOptions`](../../../packages/app/src/conversation/voice-dictation.ts#L73), [`appendDictatedText`](../../../packages/app/src/conversation/voice-dictation.ts#L84), [`useLocalVoiceDictation`](../../../packages/app/src/conversation/voice-dictation.ts#L510).
  - Implementation: [`ComposerVoiceProps`](../../../packages/app/src/conversation/voice-dictation.ts#L11), [`DictationState`](../../../packages/app/src/conversation/voice-dictation.ts#L12), [`SpeechRecognitionAlternativeLike`](../../../packages/app/src/conversation/voice-dictation.ts#L14), [`SpeechRecognitionResultLike`](../../../packages/app/src/conversation/voice-dictation.ts#L18), [`SpeechRecognitionEventLike`](../../../packages/app/src/conversation/voice-dictation.ts#L24), [`SpeechRecognitionErrorEventLike`](../../../packages/app/src/conversation/voice-dictation.ts#L32), [`SpeechRecognitionLike`](../../../packages/app/src/conversation/voice-dictation.ts#L37), [`SpeechRecognitionConstructor`](../../../packages/app/src/conversation/voice-dictation.ts#L49), [`ActiveDictation`](../../../packages/app/src/conversation/voice-dictation.ts#L51), [`DictationCallbacks`](../../../packages/app/src/conversation/voice-dictation.ts#L59), [`DictationRuntime`](../../../packages/app/src/conversation/voice-dictation.ts#L64), [`preferredAudioMimeTypes`](../../../packages/app/src/conversation/voice-dictation.ts#L80), [`RECORDING_TIMESLICE_MS`](../../../packages/app/src/conversation/voice-dictation.ts#L81), [`RECORDING_AUTO_STOP_BYTES`](../../../packages/app/src/conversation/voice-dictation.ts#L82), [`speechRecognitionConstructor`](../../../packages/app/src/conversation/voice-dictation.ts#L91), [`supportsMediaRecorder`](../../../packages/app/src/conversation/voice-dictation.ts#L100), [`pickAudioMimeType`](../../../packages/app/src/conversation/voice-dictation.ts#L109), [`stopMediaStream`](../../../packages/app/src/conversation/voice-dictation.ts#L118), [`abortActiveDictation`](../../../packages/app/src/conversation/voice-dictation.ts#L123), [`errorMessage`](../../../packages/app/src/conversation/voice-dictation.ts#L153), [`microphoneErrorMessage`](../../../packages/app/src/conversation/voice-dictation.ts#L157), [`speechRecognitionErrorMessage`](../../../packages/app/src/conversation/voice-dictation.ts#L167), [`isHostMethodUnsupported`](../../../packages/app/src/conversation/voice-dictation.ts#L175), [`isMethodUnsupportedError`](../../../packages/app/src/conversation/voice-dictation.ts#L183), [`isTransientErrorCode`](../../../packages/app/src/conversation/voice-dictation.ts#L190), [`extractSpeechErrorDetails`](../../../packages/app/src/conversation/voice-dictation.ts#L200), [`hostUnavailableMessage`](../../../packages/app/src/conversation/voice-dictation.ts#L219), [`confirmCloudBrowserDictation`](../../../packages/app/src/conversation/voice-dictation.ts#L249), [`transcribeRecordedChunks`](../../../packages/app/src/conversation/voice-dictation.ts#L256), [`startHostRecording`](../../../packages/app/src/conversation/voice-dictation.ts#L352), [`startBrowserDictation`](../../../packages/app/src/conversation/voice-dictation.ts#L459).
  - Nested: [`useLocalVoiceDictation.onAbort`](../../../packages/app/src/conversation/voice-dictation.ts#L543), [`toggle`](../../../packages/app/src/conversation/voice-dictation.ts#L561), [`toggle.setPhase`](../../../packages/app/src/conversation/voice-dictation.ts#L564), [`toggle.reportError`](../../../packages/app/src/conversation/voice-dictation.ts#L568).
  - Operation and command literals: `speech.transcribe`.

- [`conversation/wake-groups.tsx`](../../../packages/app/src/conversation/wake-groups.tsx). Wake-group event reader and bound disclosure for owner-watched thread.
  - Public: [`WakeEventTarget`](../../../packages/app/src/conversation/wake-groups.tsx#L8), [`ConversationWakeGroups`](../../../packages/app/src/conversation/wake-groups.tsx#L140).
  - Implementation: [`groupReader`](../../../packages/app/src/conversation/wake-groups.tsx#L12), [`BoundWakeGroups`](../../../packages/app/src/conversation/wake-groups.tsx#L106).
  - Nested: [`readSources`](../../../packages/app/src/conversation/wake-groups.tsx#L15), [`groupReader.rendered`](../../../packages/app/src/conversation/wake-groups.tsx#L34), [`groupReader.receipt`](../../../packages/app/src/conversation/wake-groups.tsx#L57), [`groupReader.read`](../../../packages/app/src/conversation/wake-groups.tsx#L83).

- [`conversation/window.ts`](../../../packages/app/src/conversation/window.ts). Retained-intersection frame for simultaneous remove/insert and bounded mounted row window.
  - Public: [`useConversationWindow`](../../../packages/app/src/conversation/window.ts#L44).
  - Implementation: [`mounted`](../../../packages/app/src/conversation/window.ts#L4), [`MountedWindow`](../../../packages/app/src/conversation/window.ts#L16), [`transitionWindow`](../../../packages/app/src/conversation/window.ts#L18).

### Routes

- [`routes/__root.tsx`](../../../packages/app/src/routes/__root.tsx). Root providers, device/pairing/settings gates, responsive shell and personal-attention authority bridge.
  - Public: [`Route`](../../../packages/app/src/routes/__root.tsx#L276).
  - Implementation: [`MobileSharedDraft`](../../../packages/app/src/routes/__root.tsx#L58), [`AttentionSyncBridge`](../../../packages/app/src/routes/__root.tsx#L60), [`SidebarCommand`](../../../packages/app/src/routes/__root.tsx#L106), [`Shell`](../../../packages/app/src/routes/__root.tsx#L130), [`DesktopSettingsDialog`](../../../packages/app/src/routes/__root.tsx#L275), [`RootFrame`](../../../packages/app/src/routes/__root.tsx#L277).
  - Nested: [`AttentionSyncBridge.onOnline`](../../../packages/app/src/routes/__root.tsx#L91), [`SidebarCommand.show`](../../../packages/app/src/routes/__root.tsx#L110).
  - Operation and command literals: `sidebar.toggle`.

- [`routes/archive.tsx`](../../../packages/app/src/routes/archive.tsx). ArchivePage route binding.
  - Public: [`Route`](../../../packages/app/src/routes/archive.tsx#L3).

- [`routes/chief.tsx`](../../../packages/app/src/routes/chief.tsx). Chief thread/project view, query selectors and shared draft consumption.
  - Public: [`Route`](../../../packages/app/src/routes/chief.tsx#L6).
  - Implementation: [`ChiefSharedDraft`](../../../packages/app/src/routes/chief.tsx#L5), [`ChiefPage`](../../../packages/app/src/routes/chief.tsx#L17).

- [`routes/hosts/$hostId.tsx`](../../../packages/app/src/routes/hosts/$hostId.tsx). Host detail route, tab normalization and scoped launch/host binding.
  - Public: [`Route`](../../../packages/app/src/routes/hosts/$hostId.tsx#L6).
  - Implementation: [`HostRoute`](../../../packages/app/src/routes/hosts/$hostId.tsx#L12).

- [`routes/hosts/index.tsx`](../../../packages/app/src/routes/hosts/index.tsx). Host list route with launch context.
  - Public: [`Route`](../../../packages/app/src/routes/hosts/index.tsx#L4).
  - Implementation: [`HostsRoute`](../../../packages/app/src/routes/hosts/index.tsx#L8).

- [`routes/index.tsx`](../../../packages/app/src/routes/index.tsx). Empty root/index outlet used for shell landing and startup routing.
  - Public: [`Route`](../../../packages/app/src/routes/index.tsx#L3).

- [`routes/needs-you.tsx`](../../../packages/app/src/routes/needs-you.tsx). URL item normalization and AttentionPage binding.
  - Public: [`Route`](../../../packages/app/src/routes/needs-you.tsx#L8).
  - Implementation: [`NeedsYouPage`](../../../packages/app/src/routes/needs-you.tsx#L4).

- [`routes/new.tsx`](../../../packages/app/src/routes/new.tsx). First-draft and location/model/harness route, host-service onboarding and send progress.
  - Public: [`Route`](../../../packages/app/src/routes/new.tsx#L333).
  - Implementation: [`noService`](../../../packages/app/src/routes/new.tsx#L27), [`emptyServiceSnapshot`](../../../packages/app/src/routes/new.tsx#L28), [`emptyService`](../../../packages/app/src/routes/new.tsx#L29), [`isExternalHarnessReady`](../../../packages/app/src/routes/new.tsx#L31), [`isHarnessAvailableOnHost`](../../../packages/app/src/routes/new.tsx#L43), [`NewDraft`](../../../packages/app/src/routes/new.tsx#L55), [`NewPage`](../../../packages/app/src/routes/new.tsx#L324).
  - Nested: [`NewDraft.report`](../../../packages/app/src/routes/new.tsx#L68), [`NewDraft.canHostStartThread`](../../../packages/app/src/routes/new.tsx#L76).

- [`routes/p/$projectId/$tab.tsx`](../../../packages/app/src/routes/p/$projectId/$tab.tsx). ProjectThreadPage with thread search and Events-enter inspector redirect.
  - Public: [`Route`](../../../packages/app/src/routes/p/$projectId/$tab.tsx#L5).

- [`routes/p/$projectId/index.tsx`](../../../packages/app/src/routes/p/$projectId/index.tsx). Manager/project workspace index binding.
  - Public: [`Route`](../../../packages/app/src/routes/p/$projectId/index.tsx#L3).

- [`routes/p/$projectId/staff/$staffId/index.tsx`](../../../packages/app/src/routes/p/$projectId/staff/$staffId/index.tsx). Staff primary workspace binding.
  - Public: [`Route`](../../../packages/app/src/routes/p/$projectId/staff/$staffId/index.tsx#L3).

- [`routes/p/$projectId/staff/$staffId/t/$threadId.tsx`](../../../packages/app/src/routes/p/$projectId/staff/$staffId/t/$threadId.tsx). Staff side-thread workspace binding.
  - Public: [`Route`](../../../packages/app/src/routes/p/$projectId/staff/$staffId/t/$threadId.tsx#L3).

- [`routes/pair.tsx`](../../../packages/app/src/routes/pair.tsx). Invitation parsing, pairing options/session, selection focus and post-pair navigation.
  - Public: [`Route`](../../../packages/app/src/routes/pair.tsx#L234).
  - Implementation: [`Invitation`](../../../packages/app/src/routes/pair.tsx#L20), [`invitation`](../../../packages/app/src/routes/pair.tsx#L21), [`PairPage`](../../../packages/app/src/routes/pair.tsx#L41), [`PairingOptions`](../../../packages/app/src/routes/pair.tsx#L51).
  - Nested: [`accept`](../../../packages/app/src/routes/pair.tsx#L97), [`read`](../../../packages/app/src/routes/pair.tsx#L105).

- [`routes/projects.tsx`](../../../packages/app/src/routes/projects.tsx). ProjectsPage route and create flag.
  - Public: [`Route`](../../../packages/app/src/routes/projects.tsx#L3).

- [`routes/settings.tsx`](../../../packages/app/src/routes/settings.tsx). SettingsFrame parent route.
  - Public: [`Route`](../../../packages/app/src/routes/settings.tsx#L4).

- [`routes/settings/account.tsx`](../../../packages/app/src/routes/settings/account.tsx). Account settings sections.
  - Public: [`Route`](../../../packages/app/src/routes/settings/account.tsx#L8).
  - Implementation: [`SettingsPage`](../../../packages/app/src/routes/settings/account.tsx#L4).

- [`routes/settings/advanced.tsx`](../../../packages/app/src/routes/settings/advanced.tsx). Advanced settings with shell and diagnostic context.
  - Public: [`Route`](../../../packages/app/src/routes/settings/advanced.tsx#L12).
  - Implementation: [`AdvancedPage`](../../../packages/app/src/routes/settings/advanced.tsx#L4).

- [`routes/settings/appearance.tsx`](../../../packages/app/src/routes/settings/appearance.tsx). AppearanceSettings on scoped platform.
  - Public: [`Route`](../../../packages/app/src/routes/settings/appearance.tsx#L9).
  - Implementation: [`AppearancePage`](../../../packages/app/src/routes/settings/appearance.tsx#L4).

- [`routes/settings/browser.tsx`](../../../packages/app/src/routes/settings/browser.tsx). Browser settings route screen.
  - Public: [`Route`](../../../packages/app/src/routes/settings/browser.tsx#L8).
  - Implementation: [`SettingsPage`](../../../packages/app/src/routes/settings/browser.tsx#L4).

- [`routes/settings/channels.tsx`](../../../packages/app/src/routes/settings/channels.tsx). Lazy owner channel controls with active settings launch.
  - Public: [`Route`](../../../packages/app/src/routes/settings/channels.tsx#L17).
  - Implementation: [`Channels`](../../../packages/app/src/routes/settings/channels.tsx#L3), [`SettingsPage`](../../../packages/app/src/routes/settings/channels.tsx#L6).

- [`routes/settings/general.tsx`](../../../packages/app/src/routes/settings/general.tsx). General preference settings route.
  - Public: [`Route`](../../../packages/app/src/routes/settings/general.tsx#L8).
  - Implementation: [`GeneralPage`](../../../packages/app/src/routes/settings/general.tsx#L4).

- [`routes/settings/index.tsx`](../../../packages/app/src/routes/settings/index.tsx). Settings index landing content.
  - Public: [`Route`](../../../packages/app/src/routes/settings/index.tsx#L8).
  - Implementation: [`SettingsIndex`](../../../packages/app/src/routes/settings/index.tsx#L4).

- [`routes/settings/keyboard.tsx`](../../../packages/app/src/routes/settings/keyboard.tsx). Route view for keyboard binding preferences.
  - Public: [`Route`](../../../packages/app/src/routes/settings/keyboard.tsx#L20).
  - Implementation: [`KeyboardPage`](../../../packages/app/src/routes/settings/keyboard.tsx#L9).

- [`routes/settings/models.tsx`](../../../packages/app/src/routes/settings/models.tsx). Models/subscription profile settings.
  - Public: [`Route`](../../../packages/app/src/routes/settings/models.tsx#L8).
  - Implementation: [`SettingsPage`](../../../packages/app/src/routes/settings/models.tsx#L4).

- [`routes/settings/notifications.tsx`](../../../packages/app/src/routes/settings/notifications.tsx). Notification kind/device policies, overrides, push/proactive and account notices.
  - Public: [`Route`](../../../packages/app/src/routes/settings/notifications.tsx#L295).
  - Implementation: [`AccountNotices`](../../../packages/app/src/routes/settings/notifications.tsx#L2), [`ProactiveDialSettings`](../../../packages/app/src/routes/settings/notifications.tsx#L5), [`DevicePush`](../../../packages/app/src/routes/settings/notifications.tsx#L18), [`delivery`](../../../packages/app/src/routes/settings/notifications.tsx#L25), [`kinds`](../../../packages/app/src/routes/settings/notifications.tsx#L30), [`override`](../../../packages/app/src/routes/settings/notifications.tsx#L39), [`toggle`](../../../packages/app/src/routes/settings/notifications.tsx#L40), [`DeviceDelivery`](../../../packages/app/src/routes/settings/notifications.tsx#L42), [`NotificationSettings`](../../../packages/app/src/routes/settings/notifications.tsx#L157).
  - Nested: [`read`](../../../packages/app/src/routes/settings/notifications.tsx#L51), [`refresh`](../../../packages/app/src/routes/settings/notifications.tsx#L61), [`onVisibility`](../../../packages/app/src/routes/settings/notifications.tsx#L78), [`sendTest`](../../../packages/app/src/routes/settings/notifications.tsx#L89).

- [`routes/settings/payments.tsx`](../../../packages/app/src/routes/settings/payments.tsx). Payment settings route screen.
  - Public: [`Route`](../../../packages/app/src/routes/settings/payments.tsx#L8).
  - Implementation: [`SettingsPage`](../../../packages/app/src/routes/settings/payments.tsx#L4).

- [`routes/settings/preauthorisations.tsx`](../../../packages/app/src/routes/settings/preauthorisations.tsx). Preauthorisation settings; normalize thread and rule selectors.
  - Public: [`Route`](../../../packages/app/src/routes/settings/preauthorisations.tsx#L14).
  - Implementation: [`PolicyPage`](../../../packages/app/src/routes/settings/preauthorisations.tsx#L5).

- [`routes/settings/projects.tsx`](../../../packages/app/src/routes/settings/projects.tsx). Project preference and limits settings.
  - Public: [`Route`](../../../packages/app/src/routes/settings/projects.tsx#L8).
  - Implementation: [`SettingsPage`](../../../packages/app/src/routes/settings/projects.tsx#L4).

- [`routes/settings/storage.tsx`](../../../packages/app/src/routes/settings/storage.tsx). Device cache, export, attachment recovery and host storage/diagnostic sections.
  - Public: [`Route`](../../../packages/app/src/routes/settings/storage.tsx#L163).
  - Implementation: [`HostStorage`](../../../packages/app/src/routes/settings/storage.tsx#L20), [`cacheMode`](../../../packages/app/src/routes/settings/storage.tsx#L21), [`StorageControls`](../../../packages/app/src/routes/settings/storage.tsx#L23), [`StoragePage`](../../../packages/app/src/routes/settings/storage.tsx#L147).
  - Nested: [`read`](../../../packages/app/src/routes/settings/storage.tsx#L35), [`clearCache`](../../../packages/app/src/routes/settings/storage.tsx#L56), [`saveMode`](../../../packages/app/src/routes/settings/storage.tsx#L69).

- [`routes/settings/tools.tsx`](../../../packages/app/src/routes/settings/tools.tsx). Tool delivery/catalog/history and platform/account setup; Mac Apple status probes.
  - Public: [`Route`](../../../packages/app/src/routes/settings/tools.tsx#L216).
  - Implementation: [`PersonalMailSetup`](../../../packages/app/src/routes/settings/tools.tsx#L23), [`ToolCatalog`](../../../packages/app/src/routes/settings/tools.tsx#L28), [`ToolHistory`](../../../packages/app/src/routes/settings/tools.tsx#L31), [`AppleStatus`](../../../packages/app/src/routes/settings/tools.tsx#L33), [`HostAppleStatus`](../../../packages/app/src/routes/settings/tools.tsx#L35), [`isMacHost`](../../../packages/app/src/routes/settings/tools.tsx#L39), [`readAppleStatus`](../../../packages/app/src/routes/settings/tools.tsx#L45), [`probeAppleHosts`](../../../packages/app/src/routes/settings/tools.tsx#L58), [`AppleMacAppsStatus`](../../../packages/app/src/routes/settings/tools.tsx#L85), [`SettingsPage`](../../../packages/app/src/routes/settings/tools.tsx#L199).
  - Operation and command literals: `apple.status`.

- [`routes/settings/usage.tsx`](../../../packages/app/src/routes/settings/usage.tsx). Usage screen and scoped query normalization.
  - Public: [`Route`](../../../packages/app/src/routes/settings/usage.tsx#L20).
  - Implementation: [`UsagePage`](../../../packages/app/src/routes/settings/usage.tsx#L5).

- [`routes/spaces/$slug.tsx`](../../../packages/app/src/routes/spaces/$slug.tsx). Space board slug resolution, platform/runtime wiring and return navigation.
  - Public: [`Route`](../../../packages/app/src/routes/spaces/$slug.tsx#L16).
  - Implementation: [`"@tanstack/react-router"`](../../../packages/app/src/routes/spaces/$slug.tsx#L20), [`SpaceDetailRoute`](../../../packages/app/src/routes/spaces/$slug.tsx#L32).
  - Nested: [`FileRoutesByPath`](../../../packages/app/src/routes/spaces/$slug.tsx#L21).

- [`routes/spaces/index.tsx`](../../../packages/app/src/routes/spaces/index.tsx). Space listing, access states, filtering and creation/export UI.
  - Public: [`Route`](../../../packages/app/src/routes/spaces/index.tsx#L32).
  - Implementation: [`"@tanstack/react-router"`](../../../packages/app/src/routes/spaces/index.tsx#L36), [`SpacesHeader`](../../../packages/app/src/routes/spaces/index.tsx#L48), [`SpacesListSection`](../../../packages/app/src/routes/spaces/index.tsx#L110), [`SpacesIndexPage`](../../../packages/app/src/routes/spaces/index.tsx#L245).
  - Nested: [`FileRoutesByPath`](../../../packages/app/src/routes/spaces/index.tsx#L37), [`openSpace`](../../../packages/app/src/routes/spaces/index.tsx#L307), [`openTemplateCreate`](../../../packages/app/src/routes/spaces/index.tsx#L311), [`togglePin`](../../../packages/app/src/routes/spaces/index.tsx#L316).

- [`routes/t/$threadId.tsx`](../../../packages/app/src/routes/t/$threadId.tsx). Generic thread with normalized query and ThreadContent.
  - Public: [`Route`](../../../packages/app/src/routes/t/$threadId.tsx#L15).
  - Implementation: [`ThreadRoute`](../../../packages/app/src/routes/t/$threadId.tsx#L5).

- [`routes/today.tsx`](../../../packages/app/src/routes/today.tsx). Today dashboard reads Chief account schedules/errands/open loops/briefing and drives account actions.
  - Public: [`Route`](../../../packages/app/src/routes/today.tsx#L40).
  - Implementation: [`greetingForTime`](../../../packages/app/src/routes/today.tsx#L44), [`describeScheduleCadence`](../../../packages/app/src/routes/today.tsx#L51), [`BriefingSection`](../../../packages/app/src/routes/today.tsx#L94), [`TodayPage`](../../../packages/app/src/routes/today.tsx#L116).
  - Nested: [`runAccountOp`](../../../packages/app/src/routes/today.tsx#L187), [`closeLoop`](../../../packages/app/src/routes/today.tsx#L239), [`deferLoop`](../../../packages/app/src/routes/today.tsx#L248), [`dropLoop`](../../../packages/app/src/routes/today.tsx#L261), [`toggleSchedule`](../../../packages/app/src/routes/today.tsx#L270).

- [`routes/welcome.tsx`](../../../packages/app/src/routes/welcome.tsx). Account/local/remote first connection and setup state.
  - Public: [`Route`](../../../packages/app/src/routes/welcome.tsx#L366).
  - Implementation: [`AccountStep`](../../../packages/app/src/routes/welcome.tsx#L20), [`LocalConnection`](../../../packages/app/src/routes/welcome.tsx#L277), [`LocalSetup`](../../../packages/app/src/routes/welcome.tsx#L332), [`WelcomePage`](../../../packages/app/src/routes/welcome.tsx#L342).
  - Nested: [`recordDisclosure`](../../../packages/app/src/routes/welcome.tsx#L36).

### Sidebar

- [`sidebar/archive.ts`](../../../packages/app/src/sidebar/archive.ts). Bulk archive/unarchive mutation and reversible undo from captured prior lifecycle; routes departure.
  - Public: [`archiveRows`](../../../packages/app/src/sidebar/archive.ts#L39).
  - Implementation: [`ArchiveChange`](../../../packages/app/src/sidebar/archive.ts#L5), [`write`](../../../packages/app/src/sidebar/archive.ts#L13), [`reverse`](../../../packages/app/src/sidebar/archive.ts#L20).

- [`sidebar/arrival.ts`](../../../packages/app/src/sidebar/arrival.ts). Bell count and arrival state tied to directory projection changes.
  - Public: [`useBellArrival`](../../../packages/app/src/sidebar/arrival.ts#L6), [`useDirectoryBell`](../../../packages/app/src/sidebar/arrival.ts#L18).

- [`sidebar/groups.tsx`](../../../packages/app/src/sidebar/groups.tsx). Group/window/paging for hosts, workspaces, collapsed disclosure and host menu.
  - Public: [`HostGroup`](../../../packages/app/src/sidebar/groups.tsx#L34), [`GroupRows`](../../../packages/app/src/sidebar/groups.tsx#L172).
  - Implementation: [`idle`](../../../packages/app/src/sidebar/groups.tsx#L18), [`unused`](../../../packages/app/src/sidebar/groups.tsx#L19), [`labels`](../../../packages/app/src/sidebar/groups.tsx#L20), [`pageRows`](../../../packages/app/src/sidebar/groups.tsx#L138), [`workspaceGroups`](../../../packages/app/src/sidebar/groups.tsx#L152), [`HostOptions`](../../../packages/app/src/sidebar/groups.tsx#L253), [`CollapsedStatus`](../../../packages/app/src/sidebar/groups.tsx#L298), [`HostDisclosure`](../../../packages/app/src/sidebar/groups.tsx#L320).
  - Nested: [`HostGroup.act`](../../../packages/app/src/sidebar/groups.tsx#L68), [`more`](../../../packages/app/src/sidebar/groups.tsx#L196).

- [`sidebar/index.tsx`](../../../packages/app/src/sidebar/index.tsx). DirectorySidebar orchestration for order, selection, pin drag, expand/roving focus, loading/rail and local interactions.
  - Public: [`DirectorySidebarProps`](../../../packages/app/src/sidebar/index.tsx#L55), [`SidebarActions`](../../../packages/app/src/sidebar/index.tsx#L55), [`SidebarConnection`](../../../packages/app/src/sidebar/index.tsx#L55), [`SidebarIntent`](../../../packages/app/src/sidebar/index.tsx#L55), [`DirectorySidebar`](../../../packages/app/src/sidebar/index.tsx#L62).
  - Implementation: [`RowMenu`](../../../packages/app/src/sidebar/index.tsx#L53), [`LoadingThreads`](../../../packages/app/src/sidebar/index.tsx#L508), [`ThreadGroups`](../../../packages/app/src/sidebar/index.tsx#L526), [`CollapsedRail`](../../../packages/app/src/sidebar/index.tsx#L681), [`updateOrder`](../../../packages/app/src/sidebar/index.tsx#L732), [`useSidebarFocus`](../../../packages/app/src/sidebar/index.tsx#L742), [`useDirectoryList`](../../../packages/app/src/sidebar/index.tsx#L785).
  - Nested: [`newThread`](../../../packages/app/src/sidebar/index.tsx#L129), [`open`](../../../packages/app/src/sidebar/index.tsx#L143), [`rename`](../../../packages/app/src/sidebar/index.tsx#L147), [`finish`](../../../packages/app/src/sidebar/index.tsx#L152), [`toggleProject`](../../../packages/app/src/sidebar/index.tsx#L158), [`rows`](../../../packages/app/src/sidebar/index.tsx#L181), [`clearPinDragTarget`](../../../packages/app/src/sidebar/index.tsx#L209), [`clearPinDrag`](../../../packages/app/src/sidebar/index.tsx#L215), [`followPin`](../../../packages/app/src/sidebar/index.tsx#L222), [`DirectorySidebar.run`](../../../packages/app/src/sidebar/index.tsx#L237), [`idsFor`](../../../packages/app/src/sidebar/index.tsx#L248), [`range`](../../../packages/app/src/sidebar/index.tsx#L251).
  - Operation and command literals: `list.toggle-order`.

- [`sidebar/lazy-thread-dialog.tsx`](../../../packages/app/src/sidebar/lazy-thread-dialog.tsx). Lazy public wrapper for destructive/branch/stop/move row dialogs.
  - Public: [`SidebarDialogAction`](../../../packages/app/src/sidebar/lazy-thread-dialog.tsx#L4), [`SidebarThreadDialog`](../../../packages/app/src/sidebar/lazy-thread-dialog.tsx#L10).
  - Implementation: [`Dialog`](../../../packages/app/src/sidebar/lazy-thread-dialog.tsx#L6).

- [`sidebar/menus.tsx`](../../../packages/app/src/sidebar/menus.tsx). Builds row context menu entries, availability, selection/bulk actions and keyboard anchoring.
  - Public: [`RowMenu`](../../../packages/app/src/sidebar/menus.tsx#L96).
  - Implementation: [`entries`](../../../packages/app/src/sidebar/menus.tsx#L31).
  - Nested: [`entries.make`](../../../packages/app/src/sidebar/menus.tsx#L37), [`menuItem`](../../../packages/app/src/sidebar/menus.tsx#L132).

- [`sidebar/navigation.ts`](../../../packages/app/src/sidebar/navigation.ts). Discovers visible actionable DOM rows, focus movement and range/keyboard outcomes.
  - Public: [`sidebarRows`](../../../packages/app/src/sidebar/navigation.ts#L7), [`focusSidebarRow`](../../../packages/app/src/sidebar/navigation.ts#L10), [`threadFrom`](../../../packages/app/src/sidebar/navigation.ts#L18), [`selectRange`](../../../packages/app/src/sidebar/navigation.ts#L26), [`sidebarKey`](../../../packages/app/src/sidebar/navigation.ts#L32).
  - Implementation: [`rowSelector`](../../../packages/app/src/sidebar/navigation.ts#L6).

- [`sidebar/onboarding.tsx`](../../../packages/app/src/sidebar/onboarding.tsx). Sidebar onboarding steps and visibility/skip controls.
  - Public: [`SidebarOnboarding`](../../../packages/app/src/sidebar/onboarding.tsx#L6).
  - Nested: [`enableNotifications`](../../../packages/app/src/sidebar/onboarding.tsx#L54).

- [`sidebar/row-mutations.ts`](../../../packages/app/src/sidebar/row-mutations.ts). Durable rename, pin/reorder, unread and other row actions with optimistic/reversible effects.
  - Public: [`writeThread`](../../../packages/app/src/sidebar/row-mutations.ts#L6), [`renameThread`](../../../packages/app/src/sidebar/row-mutations.ts#L56), [`reorderPin`](../../../packages/app/src/sidebar/row-mutations.ts#L75), [`mutateRows`](../../../packages/app/src/sidebar/row-mutations.ts#L102).
  - Implementation: [`reversibleListChange`](../../../packages/app/src/sidebar/row-mutations.ts#L18).
  - Nested: [`reversibleListChange.online`](../../../packages/app/src/sidebar/row-mutations.ts#L28).

- [`sidebar/rows.tsx`](../../../packages/app/src/sidebar/rows.tsx). Visibility-aware directory rows, inline rename, location/status/mark projection and accessible bindings.
  - Public: [`RowVisibility`](../../../packages/app/src/sidebar/rows.tsx#L18), [`RowMenuHandle`](../../../packages/app/src/sidebar/rows.tsx#L37), [`DirectoryRow`](../../../packages/app/src/sidebar/rows.tsx#L200).
  - Implementation: [`RowProps`](../../../packages/app/src/sidebar/rows.tsx#L38), [`RenameField`](../../../packages/app/src/sidebar/rows.tsx#L56), [`VisibleRow`](../../../packages/app/src/sidebar/rows.tsx#L116), [`rowLocationLine`](../../../packages/app/src/sidebar/rows.tsx#L244), [`useRowStatus`](../../../packages/app/src/sidebar/rows.tsx#L281), [`describeRow`](../../../packages/app/src/sidebar/rows.tsx#L313).
  - Nested: [`RowVisibility.watch`](../../../packages/app/src/sidebar/rows.tsx#L21).

- [`sidebar/sections.tsx`](../../../packages/app/src/sidebar/sections.tsx). Header/search/new/account, attention shortcut, host links and project/staff tree.
  - Public: [`DirectoryHeader`](../../../packages/app/src/sidebar/sections.tsx#L34), [`DirectoryAccount`](../../../packages/app/src/sidebar/sections.tsx#L165), [`DirectoryFooter`](../../../packages/app/src/sidebar/sections.tsx#L250), [`AttentionShortcut`](../../../packages/app/src/sidebar/sections.tsx#L318), [`ProjectSections`](../../../packages/app/src/sidebar/sections.tsx#L345).
  - Implementation: [`HostLink`](../../../packages/app/src/sidebar/sections.tsx#L287), [`RenderRows`](../../../packages/app/src/sidebar/sections.tsx#L344), [`ProjectTree`](../../../packages/app/src/sidebar/sections.tsx#L385).
  - Nested: [`ProjectTree.unpinned`](../../../packages/app/src/sidebar/sections.tsx#L414).

- [`sidebar/shell-actions.ts`](../../../packages/app/src/sidebar/shell-actions.ts). Shell action wrappers and host commands including host address read/copy.
  - Public: [`mutateRows`](../../../packages/app/src/sidebar/shell-actions.ts#L6), [`hostAction`](../../../packages/app/src/sidebar/shell-actions.ts#L40).
  - Operation and command literals: `host.addresses`.

- [`sidebar/shell-dialogs.tsx`](../../../packages/app/src/sidebar/shell-dialogs.tsx). Fork/move/delete and current-run stop confirmation, runtime state and route/lifetime bridge.
  - Public: [`SidebarDialogAction`](../../../packages/app/src/sidebar/shell-dialogs.tsx#L34), [`SidebarThreadDialog`](../../../packages/app/src/sidebar/shell-dialogs.tsx#L80).
  - Implementation: [`liveRun`](../../../packages/app/src/sidebar/shell-dialogs.tsx#L35), [`stopThread`](../../../packages/app/src/sidebar/shell-dialogs.tsx#L57).
  - Nested: [`liveRun.observe`](../../../packages/app/src/sidebar/shell-dialogs.tsx#L37), [`liveRun.abort`](../../../packages/app/src/sidebar/shell-dialogs.tsx#L46).

- [`sidebar/shell.tsx`](../../../packages/app/src/sidebar/shell.tsx). Platform sidebar shell with navigation intents, readiness, onboarding and dialog dispatch.
  - Public: [`ShellSidebar`](../../../packages/app/src/sidebar/shell.tsx#L18).
  - Implementation: [`unsubscribed`](../../../packages/app/src/sidebar/shell.tsx#L16), [`loadRowMutations`](../../../packages/app/src/sidebar/shell.tsx#L17).
  - Nested: [`hide`](../../../packages/app/src/sidebar/shell.tsx#L61), [`navigate`](../../../packages/app/src/sidebar/shell.tsx#L64), [`ShellSidebar.run`](../../../packages/app/src/sidebar/shell.tsx#L165).

- [`sidebar/types.ts`](../../../packages/app/src/sidebar/types.ts). Sidebar intent/action/connection and props types.
  - Public: [`SidebarIntent`](../../../packages/app/src/sidebar/types.ts#L9), [`SidebarActions`](../../../packages/app/src/sidebar/types.ts#L28), [`SidebarConnection`](../../../packages/app/src/sidebar/types.ts#L33), [`DirectorySidebarProps`](../../../packages/app/src/sidebar/types.ts#L37).

### Panel registry and hosts

- [`panels/hosts.tsx`](../../../packages/app/src/panels/hosts.tsx). Registry subscriptions and route/command binding; stable viewer frame/tab portals and focus.
  - Public: [`usePanelState`](../../../packages/app/src/panels/hosts.tsx#L28), [`PanelRouteBinding`](../../../packages/app/src/panels/hosts.tsx#L31), [`usePanelCommands`](../../../packages/app/src/panels/hosts.tsx#L46), [`InspectorHost`](../../../packages/app/src/panels/hosts.tsx#L311), [`BottomHost`](../../../packages/app/src/panels/hosts.tsx#L314).
  - Implementation: [`PanelTabPicker`](../../../packages/app/src/panels/hosts.tsx#L26), [`panelContext`](../../../packages/app/src/panels/hosts.tsx#L41), [`readPanelKinds`](../../../packages/app/src/panels/hosts.tsx#L45), [`ScopeView`](../../../packages/app/src/panels/hosts.tsx#L85), [`Frame`](../../../packages/app/src/panels/hosts.tsx#L86), [`HostProps`](../../../packages/app/src/panels/hosts.tsx#L264), [`StableHost`](../../../packages/app/src/panels/hosts.tsx#L269).

- [`panels/index.ts`](../../../packages/app/src/panels/index.ts). Public panel hosts, store exports and surface contracts.
  - Public: [`BottomHost`](../../../packages/app/src/panels/index.ts#L1), [`InspectorHost`](../../../packages/app/src/panels/index.ts#L1), [`PanelRouteBinding`](../../../packages/app/src/panels/index.ts#L1), [`usePanelCommands`](../../../packages/app/src/panels/index.ts#L1), [`usePanelState`](../../../packages/app/src/panels/index.ts#L1), [`closePanel`](../../../packages/app/src/panels/index.ts#L8), [`cyclePanel`](../../../packages/app/src/panels/index.ts#L8), [`focusPanelRegion`](../../../packages/app/src/panels/index.ts#L8), [`hidePanelRegion`](../../../packages/app/src/panels/index.ts#L8), [`maximisePanel`](../../../packages/app/src/panels/index.ts#L8), [`openPanel`](../../../packages/app/src/panels/index.ts#L8), [`openProactive`](../../../packages/app/src/panels/index.ts#L8), [`type PanelSearch`](../../../packages/app/src/panels/index.ts#L8), [`registerPanel`](../../../packages/app/src/panels/index.ts#L8), [`reopenPanel`](../../../packages/app/src/panels/index.ts#L8), [`showPanelRegion`](../../../packages/app/src/panels/index.ts#L8), [`PanelKind`](../../../packages/app/src/panels/index.ts#L21), [`PanelProps`](../../../packages/app/src/panels/index.ts#L21), [`PanelRegion`](../../../packages/app/src/panels/index.ts#L21), [`PanelRequest`](../../../packages/app/src/panels/index.ts#L21), [`PanelRoute`](../../../packages/app/src/panels/index.ts#L21).

- [`panels/store.ts`](../../../packages/app/src/panels/store.ts). Module-level region registry, scope, open/close/visibility/restore/focus/max state and route/prefs writeback.
  - Public: [`PanelTab`](../../../packages/app/src/panels/store.ts#L12), [`PanelSearch`](../../../packages/app/src/panels/store.ts#L29), [`getPanelState`](../../../packages/app/src/panels/store.ts#L82), [`subscribePanels`](../../../packages/app/src/panels/store.ts#L83), [`registerPanel`](../../../packages/app/src/panels/store.ts#L146), [`reloadViewer`](../../../packages/app/src/panels/store.ts#L158), [`openPanel`](../../../packages/app/src/panels/store.ts#L164), [`openProactive`](../../../packages/app/src/panels/store.ts#L167), [`bindPanelRoute`](../../../packages/app/src/panels/store.ts#L170), [`selectPanelTab`](../../../packages/app/src/panels/store.ts#L245), [`focusPanelRegion`](../../../packages/app/src/panels/store.ts#L250), [`hidePanelRegion`](../../../packages/app/src/panels/store.ts#L258), [`showPanelRegion`](../../../packages/app/src/panels/store.ts#L269), [`closePanel`](../../../packages/app/src/panels/store.ts#L278), [`reopenPanel`](../../../packages/app/src/panels/store.ts#L300), [`cyclePanel`](../../../packages/app/src/panels/store.ts#L305), [`maximisePanel`](../../../packages/app/src/panels/store.ts#L313).
  - Implementation: [`panelKinds`](../../../packages/app/src/panels/store.ts#L5), [`ThreadPanels`](../../../packages/app/src/panels/store.ts#L18), [`scopeKey`](../../../packages/app/src/panels/store.ts#L33), [`scopes`](../../../packages/app/src/panels/store.ts#L35), [`listeners`](../../../packages/app/src/panels/store.ts#L36), [`route`](../../../packages/app/src/panels/store.ts#L37), [`urlKey`](../../../packages/app/src/panels/store.ts#L38), [`onRoute`](../../../packages/app/src/panels/store.ts#L39), [`pending`](../../../packages/app/src/panels/store.ts#L40), [`requestedSearches`](../../../packages/app/src/panels/store.ts#L41), [`focusTab`](../../../packages/app/src/panels/store.ts#L42), [`kinds`](../../../packages/app/src/panels/store.ts#L43), [`scopeFor`](../../../packages/app/src/panels/store.ts#L44), [`snapshot`](../../../packages/app/src/panels/store.ts#L63), [`state`](../../../packages/app/src/panels/store.ts#L81), [`publish`](../../../packages/app/src/panels/store.ts#L89), [`currentTab`](../../../packages/app/src/panels/store.ts#L93), [`remember`](../../../packages/app/src/panels/store.ts#L97), [`selectTab`](../../../packages/app/src/panels/store.ts#L119), [`open`](../../../packages/app/src/panels/store.ts#L125).

- [`panels/tab-picker.tsx`](../../../packages/app/src/panels/tab-picker.tsx). Accessible menu of applicable panel registration kinds.
  - Public: [`default PanelTabPicker`](../../../packages/app/src/panels/tab-picker.tsx#L5).

- [`panels/types.ts`](../../../packages/app/src/panels/types.ts). Panel route/request/type and registered viewer load/visibility contracts.
  - Public: [`PanelRegion`](../../../packages/app/src/panels/types.ts#L3), [`PanelRoute`](../../../packages/app/src/panels/types.ts#L4), [`PanelProps`](../../../packages/app/src/panels/types.ts#L10), [`PanelKind`](../../../packages/app/src/panels/types.ts#L17), [`PanelRequest`](../../../packages/app/src/panels/types.ts#L28).

### Layout

- [`layout/panel-axis.ts`](../../../packages/app/src/layout/panel-axis.ts). Validate persisted group layouts and control size preferences, resize events and accessibility keys.
  - Public: [`usePanelAxis`](../../../packages/app/src/layout/panel-axis.ts#L55).
  - Implementation: [`configs`](../../../packages/app/src/layout/panel-axis.ts#L11), [`Region`](../../../packages/app/src/layout/panel-axis.ts#L15), [`layoutStorage`](../../../packages/app/src/layout/panel-axis.ts#L17), [`panelCapacity`](../../../packages/app/src/layout/panel-axis.ts#L48).
  - Nested: [`layoutStorage.getItem`](../../../packages/app/src/layout/panel-axis.ts#L20), [`layoutStorage.setItem`](../../../packages/app/src/layout/panel-axis.ts#L42), [`fitPreferredSize`](../../../packages/app/src/layout/panel-axis.ts#L72), [`save`](../../../packages/app/src/layout/panel-axis.ts#L99), [`keyDown`](../../../packages/app/src/layout/panel-axis.ts#L111).

- [`layout/panel-sheet.tsx`](../../../packages/app/src/layout/panel-sheet.tsx). Compact full drawer or side sheet, shared-region switch and close semantics.
  - Public: [`default PanelSheet`](../../../packages/app/src/layout/panel-sheet.tsx#L28).
  - Implementation: [`Placement`](../../../packages/app/src/layout/panel-sheet.tsx#L12), [`CloseRequests`](../../../packages/app/src/layout/panel-sheet.tsx#L13), [`CloseRequestsConstructor`](../../../packages/app/src/layout/panel-sheet.tsx#L16), [`closeRequests`](../../../packages/app/src/layout/panel-sheet.tsx#L17), [`PanelSheetProps`](../../../packages/app/src/layout/panel-sheet.tsx#L20).
  - Nested: [`changeOpen`](../../../packages/app/src/layout/panel-sheet.tsx#L38).

- [`layout/placement.ts`](../../../packages/app/src/layout/placement.ts). Width-class/main-width projection with dock hysteresis and resize subscription.
  - Public: [`inspectorPlacement`](../../../packages/app/src/layout/placement.ts#L6), [`useInspectorPlacement`](../../../packages/app/src/layout/placement.ts#L16).
  - Implementation: [`Placement`](../../../packages/app/src/layout/placement.ts#L4).
  - Nested: [`measure`](../../../packages/app/src/layout/placement.ts#L25).

### Keyboard

- [`keyboard/availability.ts`](../../../packages/app/src/keyboard/availability.ts). Browser-owned chord set and command availability for shortcut discovery.
  - Public: [`browserOwnsChord`](../../../packages/app/src/keyboard/availability.ts#L21), [`shortcutChoices`](../../../packages/app/src/keyboard/availability.ts#L29).
  - Implementation: [`browserKeys`](../../../packages/app/src/keyboard/availability.ts#L8).

- [`keyboard/binding.ts`](../../../packages/app/src/keyboard/binding.ts). Physical key normalization, IME/editable partition, sequence/hints and signal-owned window listeners.
  - Public: [`eventToken`](../../../packages/app/src/keyboard/binding.ts#L30), [`mountKeyboard`](../../../packages/app/src/keyboard/binding.ts#L78).
  - Implementation: [`Options`](../../../packages/app/src/keyboard/binding.ts#L9), [`punctuation`](../../../packages/app/src/keyboard/binding.ts#L17), [`nonTextInputs`](../../../packages/app/src/keyboard/binding.ts#L50), [`isEditable`](../../../packages/app/src/keyboard/binding.ts#L62), [`installed`](../../../packages/app/src/keyboard/binding.ts#L77).
  - Nested: [`clearHints`](../../../packages/app/src/keyboard/binding.ts#L92), [`handle`](../../../packages/app/src/keyboard/binding.ts#L100), [`mountKeyboard.[Symbol.dispose]`](../../../packages/app/src/keyboard/binding.ts#L226).

- [`keyboard/command-shortcut.ts`](../../../packages/app/src/keyboard/command-shortcut.ts). Match effective single-chord binding and render aria-keyshortcuts token names.
  - Public: [`ariaShortcut`](../../../packages/app/src/keyboard/command-shortcut.ts#L20), [`useCommandShortcut`](../../../packages/app/src/keyboard/command-shortcut.ts#L29).
  - Implementation: [`ariaNames`](../../../packages/app/src/keyboard/command-shortcut.ts#L5).

- [`keyboard/hold-everything.ts`](../../../packages/app/src/keyboard/hold-everything.ts). Resolve host and send/reconcile idempotent host control.halt.
  - Public: [`holdEverything`](../../../packages/app/src/keyboard/hold-everything.ts#L44).
  - Implementation: [`selectedHost`](../../../packages/app/src/keyboard/hold-everything.ts#L8), [`commandHost`](../../../packages/app/src/keyboard/hold-everything.ts#L24).
  - Nested: [`commandHost.abort`](../../../packages/app/src/keyboard/hold-everything.ts#L37), [`apply`](../../../packages/app/src/keyboard/hold-everything.ts#L52).
  - Operation and command literals: `control.halt`, `app.hold-everything`.

- [`keyboard/index.ts`](../../../packages/app/src/keyboard/index.ts). Keyboard package facade, preference, settings, scope and shell command exports.
  - Public: [`mountKeyboard`](../../../packages/app/src/keyboard/index.ts#L1), [`KeyboardScope`](../../../packages/app/src/keyboard/index.ts#L2), [`keybindingPreferences`](../../../packages/app/src/keyboard/index.ts#L2), [`useCommandRegistry`](../../../packages/app/src/keyboard/index.ts#L2), [`useComposerKeyDown`](../../../packages/app/src/keyboard/index.ts#L2), [`useKeyboardContext`](../../../packages/app/src/keyboard/index.ts#L2), [`useKeyboardContextSource`](../../../packages/app/src/keyboard/index.ts#L2), [`windowCommandContext`](../../../packages/app/src/keyboard/index.ts#L2), [`type KeybindingPreferences`](../../../packages/app/src/keyboard/index.ts#L11), [`watchKeybindings`](../../../packages/app/src/keyboard/index.ts#L11), [`KeyboardSettings`](../../../packages/app/src/keyboard/index.ts#L12), [`KeyboardShortcutDialog`](../../../packages/app/src/keyboard/index.ts#L14), [`ShellCommands`](../../../packages/app/src/keyboard/index.ts#L15).

- [`keyboard/lazy-settings.tsx`](../../../packages/app/src/keyboard/lazy-settings.tsx). Lazy boundary for keyboard settings form.
  - Public: [`KeyboardSettings`](../../../packages/app/src/keyboard/lazy-settings.tsx#L6).
  - Implementation: [`Form`](../../../packages/app/src/keyboard/lazy-settings.tsx#L3).

- [`keyboard/preferences.ts`](../../../packages/app/src/keyboard/preferences.ts). Adapts persisted owner key rules to command registry by stable identity.
  - Public: [`KeybindingPreferences`](../../../packages/app/src/keyboard/preferences.ts#L2), [`watchKeybindings`](../../../packages/app/src/keyboard/preferences.ts#L7).
  - Nested: [`read`](../../../packages/app/src/keyboard/preferences.ts#L9).

- [`keyboard/regions.ts`](../../../packages/app/src/keyboard/regions.ts). Visible directory position, region cycling and disappearing-focus fallback.
  - Public: [`directoryRows`](../../../packages/app/src/keyboard/regions.ts#L15), [`numberedRows`](../../../packages/app/src/keyboard/regions.ts#L28), [`cycleRegion`](../../../packages/app/src/keyboard/regions.ts#L49), [`watchRegionFocus`](../../../packages/app/src/keyboard/regions.ts#L81).
  - Implementation: [`inLayout`](../../../packages/app/src/keyboard/regions.ts#L4), [`displayed`](../../../packages/app/src/keyboard/regions.ts#L11), [`regions`](../../../packages/app/src/keyboard/regions.ts#L41).
  - Nested: [`observe`](../../../packages/app/src/keyboard/regions.ts#L114).

- [`keyboard/scope.tsx`](../../../packages/app/src/keyboard/scope.tsx). Window registry/context, DOM status, editable key port and owner preference integration.
  - Public: [`keybindingPreferences`](../../../packages/app/src/keyboard/scope.tsx#L20), [`windowCommandContext`](../../../packages/app/src/keyboard/scope.tsx#L40), [`useKeyboardContextSource`](../../../packages/app/src/keyboard/scope.tsx#L95), [`useComposerKeyDown`](../../../packages/app/src/keyboard/scope.tsx#L106), [`useCommandRegistry`](../../../packages/app/src/keyboard/scope.tsx#L111), [`useKeyboardContext`](../../../packages/app/src/keyboard/scope.tsx#L116), [`KeyboardScope`](../../../packages/app/src/keyboard/scope.tsx#L165).
  - Implementation: [`ContextSource`](../../../packages/app/src/keyboard/scope.tsx#L82), [`readCommandContext`](../../../packages/app/src/keyboard/scope.tsx#L83), [`KeyboardContextValue`](../../../packages/app/src/keyboard/scope.tsx#L88), [`Context`](../../../packages/app/src/keyboard/scope.tsx#L94), [`WindowRegistry`](../../../packages/app/src/keyboard/scope.tsx#L119).

- [`keyboard/settings.tsx`](../../../packages/app/src/keyboard/settings.tsx). Shortcut preference form, record/validate/edit/collision/clear/reset and browser restrictions.
  - Public: [`KeyboardSettings`](../../../packages/app/src/keyboard/settings.tsx#L31).
  - Implementation: [`checkedKey`](../../../packages/app/src/keyboard/settings.tsx#L18), [`Props`](../../../packages/app/src/keyboard/settings.tsx#L25).
  - Nested: [`KeyboardSettings.save`](../../../packages/app/src/keyboard/settings.tsx#L41), [`KeyboardSettings.without`](../../../packages/app/src/keyboard/settings.tsx#L72), [`rebind`](../../../packages/app/src/keyboard/settings.tsx#L76).

- [`keyboard/shell-commands.tsx`](../../../packages/app/src/keyboard/shell-commands.tsx). Register shell/native navigation and action commands, MRU, capture and visual jump hints.
  - Public: [`ShellCommands`](../../../packages/app/src/keyboard/shell-commands.tsx#L58).
  - Implementation: [`ChiefCapture`](../../../packages/app/src/keyboard/shell-commands.tsx#L15), [`VisitedThreads`](../../../packages/app/src/keyboard/shell-commands.tsx#L17), [`JumpHints`](../../../packages/app/src/keyboard/shell-commands.tsx#L39).
  - Nested: [`VisitedThreads.visit`](../../../packages/app/src/keyboard/shell-commands.tsx#L21), [`VisitedThreads.step`](../../../packages/app/src/keyboard/shell-commands.tsx#L26), [`VisitedThreads.length`](../../../packages/app/src/keyboard/shell-commands.tsx#L34), [`JumpHints.clear`](../../../packages/app/src/keyboard/shell-commands.tsx#L43), [`ShellCommands.add`](../../../packages/app/src/keyboard/shell-commands.tsx#L80), [`ShellCommands.current`](../../../packages/app/src/keyboard/shell-commands.tsx#L82), [`ShellCommands.go`](../../../packages/app/src/keyboard/shell-commands.tsx#L83), [`ShellCommands.navigate`](../../../packages/app/src/keyboard/shell-commands.tsx#L86), [`adjacent`](../../../packages/app/src/keyboard/shell-commands.tsx#L87), [`ShellCommands.ready`](../../../packages/app/src/keyboard/shell-commands.tsx#L95), [`ShellCommands.openNew`](../../../packages/app/src/keyboard/shell-commands.tsx#L97), [`ShellCommands.stepZoom`](../../../packages/app/src/keyboard/shell-commands.tsx#L194).
  - Operation and command literals: `app.settings`, `app.new-window`, `thread.new`, `thread.choose-location`, `attention.open`, `attention.next`, `project.new`, `chief.open`, `chief.capture`, `app.zoom-in`, `app.zoom-out`, `app.zoom-reset`, `panel.terminal.new`, `thread.pin`, `thread.mark-unread`, `thread.archive`, `thread.copy-link`, `app.back`, `app.forward`, `list.undo`.

- [`keyboard/shortcuts.tsx`](../../../packages/app/src/keyboard/shortcuts.tsx). Shortcut browser/dialog with unavailable/unassigned states and key recording.
  - Public: [`KeyboardShortcutDialog`](../../../packages/app/src/keyboard/shortcuts.tsx#L13).
  - Operation and command literals: `app.keyboard-shortcuts`.

- [`keyboard/window-sidebar.ts`](../../../packages/app/src/keyboard/window-sidebar.ts). Native sidebar open bridge with preference fallback and initial value seeding.
  - Public: [`useDesktopSidebar`](../../../packages/app/src/keyboard/window-sidebar.ts#L6).
  - Implementation: [`emptySubscription`](../../../packages/app/src/keyboard/window-sidebar.ts#L4).

### Project inspector

- [`project-inspector/chief-actions.tsx`](../../../packages/app/src/project-inspector/chief-actions.tsx). Parses Chief account rows/snapshots and binds loop/errand/briefing/schedule actions including account.op.
  - Public: [`OpenLoopKind`](../../../packages/app/src/project-inspector/chief-actions.tsx#L20), [`OpenLoopItem`](../../../packages/app/src/project-inspector/chief-actions.tsx#L99), [`ErrandItem`](../../../packages/app/src/project-inspector/chief-actions.tsx#L100), [`TodayScheduleItem`](../../../packages/app/src/project-inspector/chief-actions.tsx#L101), [`TodayBriefing`](../../../packages/app/src/project-inspector/chief-actions.tsx#L102), [`TodaySnapshot`](../../../packages/app/src/project-inspector/chief-actions.tsx#L103), [`parseOpenLoopRows`](../../../packages/app/src/project-inspector/chief-actions.tsx#L105), [`parseErrandRows`](../../../packages/app/src/project-inspector/chief-actions.tsx#L114), [`parseTodaySnapshot`](../../../packages/app/src/project-inspector/chief-actions.tsx#L123), [`openLoopKindLabel`](../../../packages/app/src/project-inspector/chief-actions.tsx#L139), [`errandKindLabel`](../../../packages/app/src/project-inspector/chief-actions.tsx#L149), [`errandStatePresentation`](../../../packages/app/src/project-inspector/chief-actions.tsx#L153), [`isActiveErrand`](../../../packages/app/src/project-inspector/chief-actions.tsx#L177), [`formatScheduledTime`](../../../packages/app/src/project-inspector/chief-actions.tsx#L190), [`formatDueLabel`](../../../packages/app/src/project-inspector/chief-actions.tsx#L222), [`submitAccountOp`](../../../packages/app/src/project-inspector/chief-actions.tsx#L247), [`OpenLoopList`](../../../packages/app/src/project-inspector/chief-actions.tsx#L269), [`ErrandList`](../../../packages/app/src/project-inspector/chief-actions.tsx#L465), [`ChiefScheduleEditor`](../../../packages/app/src/project-inspector/chief-actions.tsx#L551), [`ChiefActions`](../../../packages/app/src/project-inspector/chief-actions.tsx#L646).
  - Implementation: [`openLoopRowSchema`](../../../packages/app/src/project-inspector/chief-actions.tsx#L28), [`errandRowSchema`](../../../packages/app/src/project-inspector/chief-actions.tsx#L44), [`scheduleRowSchema`](../../../packages/app/src/project-inspector/chief-actions.tsx#L62), [`briefingRowSchema`](../../../packages/app/src/project-inspector/chief-actions.tsx#L76), [`todaySnapshotSchema`](../../../packages/app/src/project-inspector/chief-actions.tsx#L89), [`openLoopKindLabels`](../../../packages/app/src/project-inspector/chief-actions.tsx#L130), [`errandKindLabels`](../../../packages/app/src/project-inspector/chief-actions.tsx#L143), [`sameLocalDay`](../../../packages/app/src/project-inspector/chief-actions.tsx#L182), [`parseDateInputToLocalEvening`](../../../packages/app/src/project-inspector/chief-actions.tsx#L237).
  - Nested: [`save`](../../../packages/app/src/project-inspector/chief-actions.tsx#L564), [`runAccountOp`](../../../packages/app/src/project-inspector/chief-actions.tsx#L719).
  - Operation and command literals: `account.op`.

- [`project-inspector/memory.tsx`](../../../packages/app/src/project-inspector/memory.tsx). Project/Chief fielded memory search, history, maintenance and Wiki import/export/view coordination.
  - Public: [`MemoryRecords`](../../../packages/app/src/project-inspector/memory.tsx#L111).
  - Implementation: [`MemorySearchToolbar`](../../../packages/app/src/project-inspector/memory.tsx#L18).
  - Nested: [`runMemoryOp`](../../../packages/app/src/project-inspector/memory.tsx#L144), [`openWikiPage`](../../../packages/app/src/project-inspector/memory.tsx#L180), [`exportMarkdown`](../../../packages/app/src/project-inspector/memory.tsx#L202), [`importMarkdownFile`](../../../packages/app/src/project-inspector/memory.tsx#L222).

- [`project-inspector/memory/add-form.tsx`](../../../packages/app/src/project-inspector/memory/add-form.tsx). Owner memory form for privacy, narrative and save state.
  - Public: [`MemoryAddForm`](../../../packages/app/src/project-inspector/memory/add-form.tsx#L15).
  - Implementation: [`MemoryPrivacy`](../../../packages/app/src/project-inspector/memory/add-form.tsx#L13).

- [`project-inspector/memory/entry-list.tsx`](../../../packages/app/src/project-inspector/memory/entry-list.tsx). Entries, revisions and source authority/quote/provenance disclosure.
  - Public: [`MemoryEntryList`](../../../packages/app/src/project-inspector/memory/entry-list.tsx#L270).
  - Implementation: [`MemoryEntryActions`](../../../packages/app/src/project-inspector/memory/entry-list.tsx#L10), [`RevisionHistoryEntry`](../../../packages/app/src/project-inspector/memory/entry-list.tsx#L14), [`parseRevisionHistory`](../../../packages/app/src/project-inspector/memory/entry-list.tsx#L21), [`numberField`](../../../packages/app/src/project-inspector/memory/entry-list.tsx#L40), [`stringField`](../../../packages/app/src/project-inspector/memory/entry-list.tsx#L49), [`authorityLabel`](../../../packages/app/src/project-inspector/memory/entry-list.tsx#L58), [`formatShortDate`](../../../packages/app/src/project-inspector/memory/entry-list.tsx#L71), [`extractSourceQuote`](../../../packages/app/src/project-inspector/memory/entry-list.tsx#L79), [`extractEarliestSourceTime`](../../../packages/app/src/project-inspector/memory/entry-list.tsx#L89), [`MemoryWhyDisclosure`](../../../packages/app/src/project-inspector/memory/entry-list.tsx#L102).

- [`project-inspector/memory/import-wizard.tsx`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx). Literal portable prompt, parser validation and editable preview, account import and receipt tally.
  - Public: [`HUDSON_MIGRATION_PROMPT`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L26), [`PortableMemoryPreviewItem`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L45), [`PortableMemoryParseResult`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L54), [`parsePortableMemoryMarkdown`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L299), [`MemoryImportWizard`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L462).
  - Implementation: [`SectionSpec`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L59), [`SECTION_SPECS`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L68), [`PLACEHOLDER_LINE`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L207), [`SENSITIVE_HEALTH_HINT`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L210), [`TRAVEL_HINT`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L213), [`SHOPPING_HINT`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L216), [`clampCodePoints`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L219), [`slugTag`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L224), [`unwrapCodeFence`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L233), [`matchSectionSpec`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L239), [`fallbackSubject`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L257), [`parseBulletLine`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L269), [`ImportSummary`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L396), [`ReceiptTally`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L403), [`tallyMemoryImportReceipt`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L407).
  - Nested: [`resetWizard`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L497), [`handleOpenChange`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L507), [`handleCopyPrompt`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L514), [`handleUploadFile`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L524), [`toggleEntry`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L537), [`handleImportSelected`](../../../packages/app/src/project-inspector/memory/import-wizard.tsx#L544).
  - Operation and command literals: `account.op`.

- [`project-inspector/memory/maintenance-sections.tsx`](../../../packages/app/src/project-inspector/memory/maintenance-sections.tsx). Conflicts, briefings, retired, history and maintenance disclosure shims with actions/read state.
  - Public: [`MemoryDisclosureSections`](../../../packages/app/src/project-inspector/memory/maintenance-sections.tsx#L332).
  - Implementation: [`MemoryEntryActions`](../../../packages/app/src/project-inspector/memory/maintenance-sections.tsx#L15), [`SectionProps`](../../../packages/app/src/project-inspector/memory/maintenance-sections.tsx#L19), [`ConflictsDisclosure`](../../../packages/app/src/project-inspector/memory/maintenance-sections.tsx#L33), [`BriefingsDisclosure`](../../../packages/app/src/project-inspector/memory/maintenance-sections.tsx#L81), [`RetiredDisclosure`](../../../packages/app/src/project-inspector/memory/maintenance-sections.tsx#L150), [`HistoryDisclosure`](../../../packages/app/src/project-inspector/memory/maintenance-sections.tsx#L192), [`MaintenanceDisclosure`](../../../packages/app/src/project-inspector/memory/maintenance-sections.tsx#L257).

- [`project-inspector/memory/markdown-import.ts`](../../../packages/app/src/project-inspector/memory/markdown-import.ts). Per-section Markdown compatibility, batch parser, document export/read and import driver.
  - Public: [`parseMarkdownImportBatches`](../../../packages/app/src/project-inspector/memory/markdown-import.ts#L12), [`parseMarkdownImportSections`](../../../packages/app/src/project-inspector/memory/markdown-import.ts#L71), [`exportMemoryMarkdownDocument`](../../../packages/app/src/project-inspector/memory/markdown-import.ts#L114), [`readOpenedWikiPage`](../../../packages/app/src/project-inspector/memory/markdown-import.ts#L161), [`runMarkdownImport`](../../../packages/app/src/project-inspector/memory/markdown-import.ts#L222).
  - Implementation: [`isAllowedImportSectionFile`](../../../packages/app/src/project-inspector/memory/markdown-import.ts#L7).
  - Nested: [`runMarkdownImport.sendNext`](../../../packages/app/src/project-inspector/memory/markdown-import.ts#L246).

- [`project-inspector/memory/pages-section.tsx`](../../../packages/app/src/project-inspector/memory/pages-section.tsx). Wiki page index, selection, display and export/open affordance.
  - Public: [`OpenedWikiPage`](../../../packages/app/src/project-inspector/memory/pages-section.tsx#L11), [`MemoryPagesSection`](../../../packages/app/src/project-inspector/memory/pages-section.tsx#L23).

- [`project-inspector/shared.tsx`](../../../packages/app/src/project-inspector/shared.tsx). Shared record decoders, tag/title helpers, typed work-wait/detail, record list and project files.
  - Public: [`record`](../../../packages/app/src/project-inspector/shared.tsx#L10), [`Row`](../../../packages/app/src/project-inspector/shared.tsx#L11), [`value`](../../../packages/app/src/project-inspector/shared.tsx#L13), [`parseTagList`](../../../packages/app/src/project-inspector/shared.tsx#L18), [`title`](../../../packages/app/src/project-inspector/shared.tsx#L45), [`WorkWait`](../../../packages/app/src/project-inspector/shared.tsx#L64), [`RecordList`](../../../packages/app/src/project-inspector/shared.tsx#L75), [`ProjectFiles`](../../../packages/app/src/project-inspector/shared.tsx#L209).
  - Implementation: [`waitRecord`](../../../packages/app/src/project-inspector/shared.tsx#L57).
  - Nested: [`load`](../../../packages/app/src/project-inspector/shared.tsx#L119).

- [`project-inspector/staff-profile.tsx`](../../../packages/app/src/project-inspector/staff-profile.tsx). Staff inspector profile, live props, disclosure and linked thread/project actions.
  - Public: [`StaffProfile`](../../../packages/app/src/project-inspector/staff-profile.tsx#L18).

