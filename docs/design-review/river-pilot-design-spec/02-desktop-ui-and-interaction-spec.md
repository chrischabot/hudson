# 02 — Desktop UI, Screens, Controls, Rendering & Micro-Interactions Spec

**Series:** River Pilot Product & Technical Design Specification for Hudson-Hawk
**Related Specs:** [Overview & Index](./README.md) · [01 — Product Model & Multi-Team Orchestration](./01-product-model-and-multi-team-orchestration.md) · [03 — Attention Triage, Briefs & Visual Review](./03-attention-triage-briefs-and-visual-review.md) · [04 — Onboarding, Away-from-Desk & Mobile](./04-onboarding-away-from-desk-and-mobile-spec.md) · [08 — Hudson-Hawk P0 Remediation & Architecture Plan](./08-hudson-hawk-p0-remediation-and-architecture-plan.md)

---

## Executive Summary

River Pilot's desktop interface (`river-pilot/apps/desktop/src/`) is a calm, single-window operational cockpit designed for a human supervising dozens of concurrent agent threads across multiple projects and machines within a strict **16 ms frame budget**. Rather than relying on modal wizards, heavy chrome, or role-management dashboards, its craft comes from four coupled engineering invariants:

1. **Spatial Economy Without Layout Shift:** Fixed-height reservations (`.composer-foot`, `StatusSlot`), clip-path overlay sheets (`<1100px` / `<720px`), drag-to-collapse splitters, a pinnable `StatusDock`, and container-query pill collapse keep the reading viewport stationary while turns start, stream, and settle.
2. **Colorblind-Safe, Zero-Noise Situational Awareness:** Every thread state maps to one of **6 distinct geometric shapes** on a single shared 30 Hz clock; Warp headers render static non-spinning counts and omit idle totals; quiet threads auto-fold after 1 hour; and secondary metadata lives exclusively in a 250 ms warm-handoff tooltip.
3. **Two-Lane 16 ms Rendering & Instant Cold Paint:** Ephemeral token streams (`river-pilot-live`) bypass global structural state (`river-pilot-rows`), 64-block HAST incremental Markdown prevents O(N²) streaming reparses, 64-thread / 256 MiB warm LRU caching pairs with 20-row pre-folded `turns` previews, and CSS-grid Split View preserves surviving pane DOM across swaps.
4. **Reversible-First Micro-Interactions:** Routine moves (`Backlog` / `Retire`) execute optimistically with an 8-second pausable `PlacementUndoBar` (`Cmd+Z` with strict focus arbitration); `Enter` always steers while `Tab` queueing is opt-in; and every deliberate omission prevents accidental destructive clicks or cognitive sprawl.

Section 7 translates these concrete mechanics into an **Effect v4 + Effect UI** target specification for Hudson-Hawk (`packages/app`, `packages/ui`, `packages/ui-logic`, `packages/elements`, `packages/client`), fixing critical verified production regressions (unwired `appendStreamingToken`, triple transcript reconciliation, uncoalesced `notify()`, hidden sidebar work kinds) while retaining Hudson-Hawk's superior zero-VDOM, B1 non-leakage, sub-paragraph Markdown, and collaborative block-plan foundations.

---

## 1. Shell Geometry, Responsive 3-Tier Layout & StatusDock

### 1.1 Root CSS Grid & Track Algebra

The root shell (`river-pilot/apps/desktop/src/App.tsx`, `river-pilot/apps/desktop/src/widths.css`) is a full-viewport (`100% × 100%`, `overflow: clip`) 3-row × 5-column CSS Grid:

- **Row 1 (`.title-bar`):** `max(36px, calc(36px / var(--ui-zoom, 1)))` spanning `1 / -1`. Dividing by `--ui-zoom` keeps macOS traffic lights unscaled under 50%–200% UI zoom. In macOS edge-to-edge fullscreen (`data-full-screen="edge"`), height switches to `calc(var(--band-height, 36px) / var(--ui-zoom, 1))` and columns split around the notch island (`--island-left`, `--island-width`), relocating `.title-thread` into the left side so titles never hide behind the camera housing.
- **Row 2 (5 horizontal tracks via `columns(widths)`):**
  1. **Left Sidebar:** `minmax(200px, <widths.left>px)` or `0` — default `260px`, `SIDEBAR_MIN = 200px`, persisted in `localStorage['river-pilot-left']`.
  2. **Left Splitter:** `1px` or `0` (`.splitter[aria-label="Resize sidebar"]`, `7px` invisible pointer hit target via `::before { left: -3px; width: 7px }`).
  3. **Main Conversation / Destination Area:** `minmax(<mainMin>, 1fr)` — `280px` normally on wide windows, `clamp(280px, calc(100% - sideMinimum), 481px)` when Split View is open (`SPLIT_PANE_MIN * 2 + 1 = 481px`), `480px` on medium windows, `0px` on narrow windows.
  4. **Right Splitter:** `1px` or `0` (`.splitter[aria-label="Resize document pane"]`).
  5. **Right Workspace (`RecordPane`):** `minmax(240px, <widths.right>px)` or `0` — default `420px`, `WORKSPACE_MIN = 240px`, persisted in `localStorage['river-pilot-right']`.
- **Row 3 (`<StatusDock>`):** `auto` spanning `1 / -1`; `min-height: 22px` when pinned, `0px` when unpinned so panes reclaim the row while the bar overlays at `position: absolute; z-index: 6`.

```mermaid
flowchart TD
    Root["Root .app CSS Grid (100vw x 100vh)"]
    TB["Row 1: .title-bar (36px unscaled, drag region)"]
    Row2["Row 2: 5-Track Workspace Grid (minmax 0, 1fr)"]
    Dock["Row 3: StatusDock (22px pinned / 0px unpinned clip-path overlay)"]

    Root --> TB
    Root --> Row2
    Root --> Dock

    subgraph Wide["wide (>= 1100px): 3 Columns"]
        S1["Left Sidebar (200px..N, def 260px)"]
        SP1["1px Splitter (7px hit)"]
        M1["Main: ThreadPanes / DestinationPage"]
        SP2["1px Splitter (7px hit)"]
        R1["Right RecordPane (240px..N, def 420px)"]
        S1 --- SP1 --- M1 --- SP2 --- R1
    end

    subgraph Medium["medium (720-1099px): 2 Columns + Sheet"]
        S2["Left Sidebar"]
        M2["Main (min 480px)"]
        SH2["Workspace Overlay Sheet (160ms clip-path, z=3)"]
        S2 --- M2
        M2 -.-> SH2
    end

    subgraph Narrow["narrow (< 720px): 1 Column + Dual Sheets"]
        SHL["Sidebar Sheet (260px..calc 100%-44px)"]
        M3["Main (full width)"]
        SHR["Workspace Sheet (320px..calc 100%-44px)"]
        SHL -.-> M3 -.-> SHR
    end

    Row2 --> Wide
    Row2 --> Medium
    Row2 --> Narrow
```

### 1.2 Responsive 3-Tier Breakpoints, Sheets & Placement Modes

`useLayoutMode()` (`river-pilot/apps/desktop/src/layoutMode.ts`) subscribes to `window.resize` via `useSyncExternalStore` and re-renders **only** on threshold crossings:

| Tier | Breakpoint | Columns | Sheet Behavior |
|---|---|---|---|
| **`wide`** | `>= 1100px` | 3 (Sidebar + Main + Workspace) | No sheets; workspace renders `beside` or `takeover`. |
| **`medium`** | `720px–1099px` | 2 (Sidebar + Main `>= 480px`) | Workspace opens as an overlay sheet (`clamp(320px, var(--right-width), calc(100% - 44px))`, `z-index: 3`, `12px` inner corner radius). |
| **`narrow`** | `< 720px` | 1 (Main alone) | Both Sidebar (`clamp(260px, var(--left-width), calc(100% - 44px))`) and Workspace open as mutually exclusive overlay sheets. |

**Sheet micro-interaction invariants (`useSheets`):**
- **Zero transform distortion:** Sheets animate via `160ms ease-out` `clip-path` wipe-in rather than `translateX` so fixed-position popovers and modals inside sheets never shift their containing block.
- **Transient scope:** Sheet open state is never persisted to `localStorage`; widening the window restores exact column widths. State keys on `${mode}:${thread}:${destination}` so thread/destination navigation or breakpoint crossing auto-closes active sheets.
- **Dismissal & focus return:** Renders `.sheet-scrim` (`z-index: 2`) plus a circular `28×28px` `.sheet-close` (`×`, `z-index: 3`) centered `8px` outside the sheet in the `44px` exposed strip. `Escape` dismisses via `useEscapeBeneath` only when no dialog or menu sits above it. Keyboard-triggered opens (`e.detail === 0` or shortcut) move focus to the first focusable child; closing restores opener focus unless focus moved elsewhere.
- **Workspace `beside` vs `takeover` mode:** Under `paneStart === 'takeover'`, `.document-pane` overlays `grid-column: 3` (`z-index: 1`) with a `41px` tab strip prepended by a leading `.chat-tab`; `.conversation` gets `padding-top: 41px` and `inert={chatCovered}` while a document tab is in front. Pressing `⌘⌥B` (`toggle_record`) in `takeover` on a `wide` window promotes tabs back to a `beside` column; on `medium`/`narrow` it flips between Chat and the active tab.

### 1.3 Drag-to-Collapse Splitters & Mirror Layout

- **Splitter Drag Mechanics (`river-pilot/apps/desktop/src/App.tsx`):** Pointer down captures the pointer (`setPointerCapture`), appends a full-screen `.resize-shield` (`z-index: 10000`, `cursor: col-resize`) so embedded preview iframes and browser webviews cannot swallow pointer events, and toggles `body.resizing` (triggering off-screen transcript row width locking in `transcriptMotion.ts`).
- **Drag-to-Collapse Gesture:** Pulling either pane `PANE_COLLAPSE_DISTANCE = 100px` past its minimum width (`SIDEBAR_MIN = 200px` or `WORKSPACE_MIN = 240px`) immediately aborts the drag, resets stored width to the minimum, and collapses the pane. Width persists to `localStorage` on `pointerup`.
- **Mirror Layout (`config.layout.mirror`, `⌘⇧M`):** Reverses all 5 grid tracks (`tracks.reverse()`), swaps left/right title-bar toggle buttons and hidden inbox badge placement, flips sheet slide edges and corner radii, and inverts splitter drag sign (`direction = (side === 'left' ? 1 : -1) * (mirror ? -1 : 1)`). Persisted to daemon config via `act({ action: 'set_config', patch: { layout: { mirror } } })`.

### 1.4 Frameless Title Bar, Custom Menu Bar & Modal Window Controls

- **Title Bar (`<header className="title-bar" data-tauri-drag-region="deep">`):** 3-column grid (`1fr minmax(0, auto) 1fr`) with `max(78px, calc(78px / var(--ui-zoom, 1)))` left padding on macOS non-fullscreen.
  - **Left controls (unmirrored):** Sidebar toggle (`⌘B`), hidden Inbox waiting count pill (shown only when `!leftVisible && waiting > 0`), Back/Forward chevrons (`⌘[` / `⌘]`, tooltip names destination e.g. `"Back to Status board — Fix login"`), and `CustomMenuBar` on Linux/Windows.
  - **Center `.title-thread`:** Instance/extension distribution pill, optional `<TitleWarp>` (`<warpName>:` colored with `warpAccent`, `max-width: 24vw`), `<DelegateMark>` (`14px` person-with-star for Chief of Staff), extension flags/badges, and single-line `12px` `600`-weight `<h1>` (`max-width: 60vw`).
  - **Right controls (unmirrored):** Focused thread's Find + `···` Workspace menu portal target (`.title-thread-actions`), `AppliedThemeMode`, `PhonesButton` (with `6×6px` green badge when `connected > 0`), Workspace pane toggle (`⌘⌥B`, with `8px` `.pane-count` pill when hidden with open tabs), and `<WindowControls>` on Linux/Windows.
- **Linux/Windows Frameless Chrome (`river-pilot/apps/desktop/src/CustomMenuBar.tsx`, `WindowControls.tsx`, `WindowResizeEdges.tsx`):**
  - `CustomMenuBar` collapses below `COMPACT_MENU_BELOW = 960px` from inline `File | Edit | View | Go | Help [| Debug]` triggers into a single hamburger drill-down menu (`← All Menus`). Before executing `Edit` commands (`Undo`/`Redo`/`Cut`/`Copy`/`Paste`/`Select All`), it captures and re-focuses `document.activeElement` so keyboard-opened Edit actions still target the original editor.
  - `WindowControls` watches `dialog[open]` via `MutationObserver`: whenever a native `<dialog>` opens via `showModal()` (rendering the header inert), it leaves a `114px` `.window-controls-spacer` in the title bar and portals live Minimize/Maximize/Close buttons (`position: fixed; top: 0; right: 0; z-index: 100`) **inside the topmost `<dialog[open]>`** so the window remains closable over modals.
  - `WindowResizeEdges` mounts 8 invisible `position: fixed` (`z-index: 45`) `4px` edge / `6×6px` corner strips invoking `startResizeDragging(direction)`, unmounting automatically when maximized or fullscreen.

### 1.5 StatusDock Clip-Path Pin Bar & 10 Widgets

`StatusDock` (`river-pilot/apps/desktop/src/StatusDock.tsx`, `StatusBar.tsx`, `StatusUpdate.tsx`) wraps the 22 px bottom bar with a `24×22px` pushpin (`.status-pin`, rotated 45° when unpinned, persisted in `localStorage['river-pilot-status-bar']`):
- **Unpinned reveal motion:** Sets `data-pinned="false"` and `clip-path: inset(100% 0 0 0)`. Hovering the pin tab or focusing inside slides the bar up in `90ms ease-out`; leaving hides after a `150ms` grace timer (`120ms ease-in`). Clicking to unpin immediately sets `data-resting="true"` so the bar vanishes without lingering under the cursor. Only a `6×6px` dot on the pin surfaces an available update (blue) or update failure (red), and the bar forces itself open only during an active restart (`draining`, `waiting`, `restarting`, `restart-failed`).
- **10 Configurable Widgets (`config.statusBar: { left, right, hide }`):**
  - **Left defaults:** (1) `branch` (click-to-copy Git branch), (2) `workspace` (`~`-shortened path, click copies full path), (3) `head` (8-char OID, click copies full SHA).
  - **Center always-on contextual notices:** Removed-worktree recovery (`Recreate now` / `Choose folder…` / `Dismiss`), workspace setup failure (`Recreate off main` on `branch_deleted` / `Retry`), incompatible host warning, and quiet one-line notices.
  - **Right defaults:** (4) `running_threads` (`"Running: N threads"`), (5) `active_tools` (`"· M tools"`), (6) `backend` (colored route dot + provider label; click opens popover with `Endpoint`, `API`, `Model`, `Auth`, `Privacy`, `Host`, and `Manage providers…`; caches last 32 routes), (7) `usage_limits` (hidden on remote host threads; shows `$` wallet chip or up to two micro-bars `5h 72% · 7d 84%` opening all-account popover), (8) `host` (`HostChip` 12-state debounced connection monitor with `2s` drop grace and 3-sample `>400ms` / `<250ms` slow-link hysteresis), (9) `update` (`StatusUpdate` 6-state machine wrapped in `KeepFocus` class boundary so keyboard focus survives `Update client` → `Cancel restart` / `Retry` swaps; swaps to `.update-short` below `560px` container width), and (10) `build` (`Dev build` / `Main` / `Release` button opening `UpdateDialog`).

---

## 2. Sidebar, Warps, Role Lifecycle, Drag-Drop & Reversible Placement

### 2.1 Top Action Strip, Optional Focus Switch & Destinations

Inside `<aside className="sidebar">`:
1. **Warp Filter Banner (`.sidebar-warp-filter`):** Conditional strip shown when filtering from Overview/Status Board, with `×` clear button.
2. **Action Icon Row (`.sidebar-actions`, `30px` height):**
   - **Chief of Staff button (`.chief-icon`):** `<DelegateMark size={16} />` with a `7×7px` yellow `.chief-new` unseen-needs dot. Clicking jumps to the Chief thread (or bootstraps one via `/chief-of-staff` + `set_delegate: true` if none exists). First-time users without any delegate thread see a portaled `280px` one-time `ChiefHint` card below the icon (`"Set up a Chief of Staff"`, `<kbd>⌘⇧C</kbd>`, `Set up` / `Not now`).
   - **Destinations (`DestinationNav`):** Renders `LISTED_DESTINATIONS` in exact order: **Overview** (4-square grid), **Pull requests** (PR branch icon), **History** (clock). **`Inbox` is intentionally omitted** from sidebar nav (reachable via Overview's clickable `"Needs you"` stat card or the Chief icon).
   - **Split New-Thread Control (`.new-thread-row`):** Left `+` button (`30px`, expanding via `@container (min-width: 340px)` to `+ New`) executes zero-latency `⌘N` quick-create (provisional row + instant composer focus); right `22px` chevron (or right-clicking `+`) opens `NewThread` options (`⌘⇧N`).
3. **Federated Search Box (`⌘⇧F`, `river-pilot/apps/desktop/src/SearchPane.tsx`):** Typing non-whitespace hides the thread list inside `<Activity mode="hidden">` (preserving DOM) and mounts `SearchPane` (`120ms` debounce, concurrent multi-host peer search merge, `Best match` / `Recent threads` sort, `More context` 12↔32 words toggle, `Tool output` `in:output` toggle, inline `?` syntax cheat sheet, and full `ThreadRowControls` parity on hits).
4. **Opt-In Focus Switch (`config.sidebarTabs.needsYou`, default `false`):** Segmented `All | Needs you <count>` pill (`26px`) ranking families across **6 `Attention` tiers** (`0: NeedsYou` → `1: Failed` → `2: Unread` → `3: Working` → `4: Pending` → `5: Quiet`). `All` preserves exact user drag order; `Needs you` filters to `rank <= Failed` (preserving selected/split/dragged rows) sorted by rank.

### 2.2 Staff vs. Project Warps, `WarpDialog` & `WarpHeader`

River Pilot deliberately avoids separate sidebar sections or role-manager chrome for Staff vs. Projects:
- **Identical `.warp` cards:** Both the `Staff` warp (created automatically at `top: true` by the chief-of-staff skill) and project warps render as identical `12px`-radius tinted cards (`color-mix(in oklch, var(--warp) 10%, transparent)`, `1px` `28%` border) inside `list('active')`. Warps are never born from a standalone "New Warp" header button — users create them around an existing thread (`Organise → Create warp…`) or let the Chief create them.
- **`WarpDialog` (`river-pilot/apps/desktop/src/WarpDialog.tsx`):** Exposes **only** `Warp name` (`autoFocus required`) and **14 named OKLCH color radios** (`0: Blue`, `1: Green`, `2: Amber`, `3: Lilac`, `4: Coral`, `5: Teal`, `6: Rose`, `7: Olive`, `8: Purple`, `9: Violet`, `10: Magenta`, `11: Pink`, `12: Red`, `13: Crimson`), auto-picking the first unused swatch. Wait-safe for provisional threads via `useAfterConfirmed`. Custom fonts, sizes, backgrounds, and outlines have **no GUI form** — they are opt-in agent tools (`style_warp` / `style_thread`) validated through `CSS.supports()` and clamped to `8..32px` (`river-pilot/apps/desktop/src/warpStyle.ts`).
- **`WarpHeader` (`min-height: 28px`):**
  - Clicking `.warp-name` folds/unfolds the warp (`localStorage['river-pilot-warp-collapsed:<id>']`), keeping children mounted inside React `<Activity mode={folded ? 'hidden' : 'visible'}>` so expanding large warps never stalls WebKit. Double-clicking the header background opens borderless inline rename (`Enter` commits `update_warp`).
  - Fold chevron (`12×12`) sits *after* the name (`order: 1`).
  - Right-aligned `<WarpSummary>` (`order: 2`, `margin-left: auto`): when collapsed with open needs, shows a clickable yellow `.thread-needs-human` badge that expands the warp; beside it, `<WarpCounts>` renders **static, non-animated** mini shapes (`6×6` yellow diamond for `waiting`, `9×9` static arc for `running`) while **deliberately omitting idle counts**.
  - Trailing `20×20` `+` button expands the warp and quick-creates a thread inheriting that warp's workspace.

### 2.3 Recursive Role Tree, 6-Shape `ThreadIndicator` & 1-Hour Quiet Auto-Folding

- **Role Tree Nesting (`river-pilot/apps/desktop/src/threadTree.ts`, `ThreadFamily.tsx`):**
  - Delegated subthreads (`thread.parent`) nest under their parent whenever they share the same `warp` and `placement` (or `delegation === 'finished'`), indented `margin-inline-start: 15px; padding-inline-start: 6px` with a `1px solid var(--border)` vertical guide line.
  - One-shot reviewers (`role: { kind: 'reviewer', author }`) nest automatically under `role.author` while live and un-nest into top-level rows once retired.
  - Standing roles (`Chief of Staff`, `Janitor`, `Warp Captain`) carry **zero role-specific sidebar chrome** beyond the Chief's `DelegateMark` (`delegate: true`, pinned against Backlog/Retire/Fork/warp drag-out) and the ordinary persistent `dashed-ring` indicator.
  - Finished subthreads hide from the live tree (unless currently selected) and collect inside the parent's `SubagentHistory` modal.
  - **Backlog** and **Retired** sit below active threads as collapsed-by-default `.section-toggle` accordions. Backlog renders compact rows with inline colored warp suffix; Retired (`river-pilot/apps/desktop/src/RetiredThreads.tsx`) groups by `"Last 7 days"` and `"<Month Year>"`, paginated at `PAGE_SIZE = 10` with `··· More… <remaining>`.

- **6-Shape Colorblind-Safe `ThreadIndicator` Grammar (`river-pilot/apps/desktop/src/threadShape.ts`, `ThreadIndicator.tsx`):** Every `16×16` active row indicator uses a distinct geometric form so state reads identically in monochrome. All active spinners share **one synchronized 30 Hz clock** (`useThreadSpinner`, frozen under `prefers-reduced-motion: reduce`), and relative timestamps share **one 15 s clock** (`ThreadMeta.tsx`, hidden on hover/focus so action buttons never crush titles):

| Precedence | Shape | Tone | Trigger Conditions | Unread Overlay |
|---|---|---|---|---|
| 1 | **`diamond`** (solid rotated) | `warning` (`#b07200` / `#eeb02e`) | Undismissed system alert (`alert`) or `status === 'waiting'` (`question`) | Corner blue halo `(13, 3)` |
| 2 | **`dashed-ring`** (`r=4.25`, `2.4 1.6`) | `warning` or `muted` | Open task nudge, host silent mid-turn, blocked subthreads (`warning`); persistent armed tick, sleeping, awaiting parent review, waiting on subthreads (`muted`) | Corner blue halo `(13, 3)` |
| 3 | **`arc`** (rotating 3/4 circle `r=5`) | `text` | Actively `running` (`spinner`) | **Inner center dot (`r=3`)** instead of corner |
| 4 | **`dot`** (solid circle `r=5`) | `unread` (`#2563eb`) | `status === 'idle'` and `unread` | Shape itself is unread |
| 5 | **`ring`** (hollow circle `r=4.25`) | `subtle` | `status === 'idle'` and read | — |
| 6 | **`square`** (rounded `10×10`) | `subtle` or `error` | Persistent paused or `killed` (`subtle`); `failed` or `disconnected` (`error` `#a04635`) | Corner blue halo `(13, 3)` |

- **1-Hour Quiet Auto-Folding (`river-pilot/apps/desktop/src/sidebarFocus.ts`):** Re-evaluated every 60 s (`config.sidebar.foldIdle ?? true`). A quiet family folds behind a `24px` `"{N} idle"` / `"Hide idle"` toggle **only when** every member's `lastUsedAt` is older than `FOLD_IDLE_MS = 60 min`, the segment has `> FOLD_AFTER (4)` quiet families, **and** `< total` families (a 100%-quiet warp never folds so it never looks empty). Contiguous loose threads merge via `joinLoose()`. Visible quiet rows receive `data-quiet="true"` (muted title, relative age moved out of row into tooltip).

### 2.4 Complete 29-Item `threadMenu.tsx` Context Menu & 250 ms `ThreadTooltip`

One canonical `THREAD_MENU` array (`river-pilot/apps/desktop/src/threadMenu.tsx`) drives both right-click `.thread-menu` and macOS's native `Thread` menu bar across 5 groups:

| Group | Items (Exact Labels, Shortcuts & Visibility/Enable Guards) |
|---|---|
| **Thread (9)** | `Discard` (only if `lostCreates.has(id)`) · `Mark as read` / `Mark as unread` (`⌘U`) · `Close in split view` (if in split) · `Open side by side` (if not split, another live thread selected) · `Rename…` (inline on row, `RenameDialog` from menu bar) · `Fork thread…` (disabled if forking/setup/provisional/delegate; opens `HandoffPicker`) · `Open fork source` (if `forkedFrom`) · `Thread instructions…` · `Scratchpad…` |
| **Run (7)** | `Context window <label> ▸` (inline radio submenu; omitted from macOS menu bar) · `Acts for me` / `Stops acting for me` (top-level active non-published) · Dynamic extension flags (`flag:<id>`) · `Cancel sleep` / `Wake now` / `Cancel reminder` · `Sleep…` (not busy/retired) · `Persist` / `Stop persisting` (`tickSecs: 3600`) · `Mark finished` (child, `result_ready` & idle) |
| **Organise (9)** | `Move to Active` · `Move to Backlog` · `Close unused thread` (local live `closable`) · `Retire` (top-level, not delegate/running/delegating) · `Create warp…` (unwarped top-level) · `Make independent` (child) · `Subthread history…` (if `>= 1` finished child) · `Change workspace…` (blocked while preparing/compacting/busy) · `Clear hold` (if `thread.hold`) |
| **Copy (4)** | `Copy thread reference` (`[@Title](thread:<id>)`) · `Copy context reference` (`keepsMenuOpen: true`, exports ID/worktree/branch/record/transcript/PRs) · `Copy worktree path` · `Copy transcript path` |
| **Danger (2)** | `Kill…` (`⌘\`, enabled when `busyStatus`, opens `KillDialog`) · `Delete…` (top-level only, gated on `delete_thread` capability, opens `DeleteDialog`) |

*Warp right-click menu:* `Edit warp…`, `---`, `Dissolve` (immediate `delete_warp`, threads kept). *Split-pair right-click menu:* `Unsplit`, `Swap sides`.

- **250 ms Warm-Handoff `ThreadTooltip` (`river-pilot/apps/desktop/src/ThreadTooltip.tsx`):** Native `popover="manual"` (`max-width: 320px`) via delegated hover/focus with `THREAD_TOOLTIP_DELAY_MS = 250ms` cold delay and a `250ms` warm window (`warmUntil`) for instantaneous row-to-row scanning. Flips left if `< 320px` remains on the right. Subscribes to live host RTT (`TooltipHost`) and spinner animation (`SpinnersActive`) **only while open**. Displays title, status + subthread summary, warp swatch, host + live RTT/offline, delegate/flags/badges, active permission grants, hold reason, recorded edit totals (`+X −Y · N files`), `model · effort`, and `Last used`.

### 2.5 Custom 180 ms FLIP Drag-Drop, Drag-to-Split & Reversible `PlacementUndoBar`

- **Pointer FLIP Drag Engine (`river-pilot/apps/desktop/src/sidebarDrag.ts`, `sidebarDrop.ts`):**
  - Left `pointerdown` on a non-retired top-level `.thread-row`, populated `.warp-header`, or `.split-pill` activates after `4px` vertical travel (suppressing trailing click).
  - Clones `.thread-list` into an `inert` `.sidebar-preview` (rebuilding folded warp roots from `data-folded-roots` JSON), lifts a fixed `.sidebar-drag-ghost` (`z-index: 100`), leaves a dashed `.sidebar-drop-gap`, and animates displaced rows via Web Animations API (`180ms cubic-bezier(.22, .8, .25, 1)`). Auto-scrolls up to `12px/frame` within `32px` of `<nav>` edges.
  - **Middle-Third Drag-to-Split (`SPLIT_BAND = 1/3`):** Hovering within `height / 6` of another row's vertical center highlights it with `.split-target` (`"Open side by side"` badge) and drops both threads into Split View. Outer thirds reorder or transfer warps using visible-neighbor `dropPosition` (never raw DOM index). Active `delegate` threads clamp strictly inside `pinnedWarp`.
  - **2-Pill Sidebar Split Row & Pill Drag-Out:** Active splits collapse into **one** `.thread-row.split-pair` at `pairHost` containing two equal `.split-pill` buttons (with hover `18×18` close and trailing `22×22` unsplit), while the partner row remains as a `height: 0` `.split-away` anchor. Dragging a pill `>= 4px` runs `flushSync` unsplit (`beginPillDrag`) to restore its full row mid-drag, coordinating partner follow-move into the pair's old slot.
  - **Zero-Re-Render OS File Drops (`river-pilot/apps/desktop/src/sidebarFileDrop.ts`):** Mutates `element.dataset.fileDrop = 'true'` directly on the DOM node during dragover; queues payloads into `ThreadDropBus` if the target thread is unmounted and delivers on mount.
- **Instant Reversible `PlacementUndoBar` (`river-pilot/apps/desktop/src/placementUndo.ts`, `PlacementUndoBar.tsx`):**
  - When daemon + owner support `placement_undo`, moving to `Backlog` or `Retire` executes optimistically (`place_with_undo` with a UUID token valid for **`WINDOW_MS = 5 minutes`**) after blocking active approvals, running turns, or unsaved work.
  - Moves focus out of editors (`focusPlacement()`) so `⌘Z` immediately targets thread undo, and reveals the bottom-of-sidebar undo bar with an **`8000ms` animated progress bar** (`.undo-time`, paused on hover, focus, or when multi-move rows are expanded). Multi-move stacks allow per-row `Undo` (disabling older moves for the same thread until its newer move is undone) or `Undo all <N>`.
  - **`Cmd+Z` Focus Arbitration (`useUndoKey`):** Never falls through from text undo to thread undo. While focus sits inside `input`, `textarea`, `select`, `iframe`, `[contenteditable]`, `[role="textbox"]`, `.cm-editor`, `.monaco-editor`, `dialog`, or IME composition, `⌘Z` stays with text editing; outside them, `⌘Z` (and macOS native `Edit → Undo` / Linux-Windows `Undo Thread Move`) calls `undo_placement` and restores the exact prior selection/split via generation-checked `reselect()`.
  - Legacy daemons and `Mark finished` fall back to an anchored `PlacementConfirm` popover (default focus on **`Cancel`**). Accidental untitled `⌘N` threads with zero unsaved work silently auto-discard on leave (`close_thread` with `ifUntitled: true`).

---

## 3. Composer, Model Picker, Context Controls & Live Steering

### 3.1 Thread Creation Paths & Non-Auto-Sending `ThreadStarters`

1. **`NewThread` Modal (`⌘⇧N`, `river-pilot/apps/desktop/src/NewThread.tsx`):** Per-host `localStorage` form memory (`river-pilot-new-thread:<host>`), `Thread name`, `Host` radiogroup (marking offline hosts), `Context window` selector, `Project` path (`300ms` debounced `project_root` + OS `Browse` disabled on remote hosts), `Workspace` selector (`New worktree from fresh default branch` or existing worktrees), collapsible `worktree-plan` (`250ms` `worktree_defaults` for branch & destination), conditional `Join warp “<name>”` checkbox, extension thread flags, inline `ImportSessions`, and `Restore from an archive folder…` (local only).
2. **`NewThreadBar` (`river-pilot/apps/desktop/src/NewThreadBar.tsx`):** Zero-thread welcome composer with durable `startThreadWith()` handoff: quick-creates a thread, seeds its local compose draft before `prepare()` runs, and aborts auto-send if the user starts editing or uploading before dispatch.
3. **`ThreadStarters` (`river-pilot/apps/desktop/src/ThreadStarters.tsx`):** Shown in empty idle root threads (`Explain how this project is organised`, `Find and fix a failing test`, `Review my uncommitted changes`). Clicking **fills the composer and focuses at the end — never auto-sends**. Buttons disable as soon as the user types a single character (`!replaceable`), and bare `1`/`2`/`3` shortcuts activate **only** when `focusNowhere()` (`document.activeElement === null || document.body`).

### 3.2 `MentionTextarea`, Autocomplete, Attachments & Floating Quote

- **Dual-Layer `MentionTextarea` (`river-pilot/apps/desktop/src/MentionTextarea.tsx`, `threadMentions.ts`):**
  - Foreground `<textarea>` renders human-readable labels (`view.shown`) for native caret, selection, and IME fidelity; background `.mention-overlay` mirrors 15 computed typography/box properties via `ResizeObserver` + scroll sync and paints `<mark>` pills behind transparent text: thread mentions (`[@Title](thread:<id>)`, `--accent`), brief mentions (`[Title](brief:<id>)`, `--brief`), and file/image chips (padded with `\u202F` narrow NBSP and `\u2007\u2007` figure spaces reserving an exact `1.05em × 1.05em` `<PictureThumbnail>` slot without shifting caret geometry).
  - **Atomic chip mechanics:** `snapSelection` jumps cleanly across chips on arrow/click and widens range selections to whole chips; `applyShownEdit` deletes the entire Markdown link atomically on any interior edit; `onDragStart` blocks dragging selections containing chips; `onCopy`/`onCut` serialize full written Markdown so pasting into another thread reconstructs live chips; and a custom Undo/Redo stack intercepts `beforeinput` (`historyUndo`/`historyRedo`) and `⌘Z`/`⇧⌘Z` while rebasing settled upload links.
- **Two-Trigger Local Autocomplete (`ThreadChat.tsx`):**
  - **`/` (Skills):** Up to 8 prefix-matched workspace skills → inserts `/${name} `.
  - **`@` (Unified Mention):** Ranked in exact order: (1) Attached **Pictures** (`36×36` thumbnail), (2) **Threads** (cap 5 with files/briefs, else 8; accent-folded prefix/word/substring, active before retired), (3) Unarchived **Briefs** (cap 4/5, lazy-loaded while open), (4) Workspace **Files** (cap 5, off-main-thread `fileSearch.worker.ts`). **`#` PR autocomplete is deliberately omitted** so typing stays 100% local. Plain `↑` in an empty composer recalls `lastSentText`.
- **Container-Query Toolbar Collapse (`river-pilot/apps/desktop/src/composer.css`):** `.composer-controls` hosts Model chip, `HostSegment`, `RoutePrivacyIndicator`, promotional `OfferChip`, and right-aligned `ContextRing`. Rather than scrolling or clipping, container queries progressively collapse Offer (`≤820px`/`≤540px`), Privacy (`≤660px`/`≤460px`), context-window/effort/unavailable tags, host text, and context `%` (`≤300px`) down to `20×20` icon pills.
- **`ComposerAttachments` & `QuoteSelection`:** Pasted/dropped pictures name sequentially (`Image 1`, …) in the tray without polluting text (referenceable via `@Image 1`), while non-picture files link inline chips synced to a per-thread Undo shelf. Selecting text in transcripts, docs, or HTML previews pops `28×28px` circular **Quote** (`⌘E`, `140ms` spring pop) and single-message **Remember** bookmark buttons `6px` above the selection start (`QuoteSelection.tsx`).

### 3.3 `CommandPalette` (`⌘K`) & Model Picker (`⌘/`)

- **`CommandPalette` (`river-pilot/apps/desktop/src/CommandPalette.tsx`, `paletteSearch.ts`, `commands.ts`):** `680px` portaled dialog with 5 scopes (`All | Commands | Threads | Files | Settings`). `All` caps at Suggested (4 contextual: `stop` if running, `open_needs`, `model_palette`, `find_in_chat`, `quick_open`, `new_thread`) + Commands (6) + Threads (5) + Files (5) + Settings (5); scoped tabs show up to 50. Pressing `Tab` from `All` narrows directly to the highlighted row's scope; `Backspace` on empty query returns to `All`. Executes commands after `flushSync(close)` so focus targets cleanly.
- **Model Palette (`⌘/`, `river-pilot/apps/desktop/src/Palette.tsx`, `models.ts`, `EffortSlider.tsx`):**
  - `860px` two-column modal (stacked `≤720px`): left listbox grouped by **Promoted Free** → **Favorites** (`river-pilot-favorite-models` star toggles) → **Recent** → **Provider groups** (sorted via semantic `newestFirst` numeric tuples with collision-free headings; custom `"use as typed"` fallback). Cross-host guardrail dims favorites whose provider is absent on the thread's linked host (`aria-disabled`, skipped by arrow keys).
  - Right panel displays `ModelHeading`, image/tool capability summary, **`EffortSlider`** (`26px` pill capsule with pointer capture, drag snapping, ahead stop dots, and arrow keys), **Context window** radio pills (`Default · 200K`, `1M`), and opt-in `SharingAsk` consent for free trace-shared offers.
  - **Held-send recovery (`UnavailableModel`):** Sending when no provider serves the thread's model never silently switches or drops text; it re-checks live availability and surfaces `Use <defaultModel>` + `Choose model…`.
  - **Quick-cycling shortcuts (idle threads only, queuing keypresses during cold catalog fetch):** `⌘⇧?` (favorites), `⌘.` (effort), `⌘'` (context window), `⌘;` (host).

### 3.4 Read-Only `ContextRing` & Inline `Tab` Ghost Suggestions

- **`ContextRing` (`river-pilot/apps/desktop/src/ContextUsage.tsx`):** `14×14` SVG donut that draws arcs and `%` **only for authoritative provider measurements** (`!usage.estimated && usage.window > 0`) — remaining blank before the first response and immediately after compaction. `%` collapses to `max-width: 0` at rest and expands (`140ms`) on hover/focus/open. Turns `--warning` (`.hot`) at the auto-compaction threshold. Clicking opens the read-only `ContextUsage` popover with a 6-segment proportional bar (`System prompt`, `Tool definitions`, `Instruction files`, `Skills list`, `Compacted history`, `Conversation`), a `1×12px` warning trigger tick, compaction count, and a **`Skills list`** link opening `<SkillsDialog>` (always-on docs, loaded/selected/idle skills, invalid skills — clicking any row opens its file).
- **Inline `Tab` Ghost Suggestion (`river-pilot/apps/desktop/src/draftSuggestion.ts`):** Opt-in device preference (`default 'on'`), strictly gated to idle/background-waiting threads after a completed human-originated reply with no open approvals/decisions/outbox/IME/dialogs. Invokes `suggest_next_message` with a `9000ms` cutoff, overlays ghost text + clickable `<kbd>Tab</kbd>` pill in `.composer-input` CSS Grid (`grid-area: 1 / 1`), accepts into a single undoable edit on `Tab` (guarding held key-repeat against triggering `send_after_turn`), and **intentionally ignores `Enter` while an unaccepted ghost sits over an empty draft**.

### 3.5 Steering vs. Queueing, 3-Tier Stop & Steering Dialogs

- **Enter-to-Steer vs. Opt-In Tab-to-Queue (`AfterTurnRow.tsx`, `outbox.ts`):**
  - `Enter` / `⌘↵` always submits with `delivery: 'steer'` (joining the running turn at its next model call).
  - `Tab` submits with `delivery: 'queue'` **only** when `config.sendAfterTurn.enabled` is turned on and no completion/ghost intercepted `Tab`.
  - Queued rows render in `<ul className="after-turn">` above `<PlanStrip>` with serialized per-request actions: **`Edit`** (opens inline `<MentionTextarea>` and calls `edit_queued { editing: true }` to pause draining), **`Send now`** (promotes to `steer`), and **`Delete`**.
  - Drafts persist locally in Tauri SQLite (`compose_save_draft`, `150ms` debounce); outbox sends carry client UUID request IDs and settle monotonically (`signal` mode via `request_outcomes` avoids any 1-frame vanish gap when popping the queue).
- **3-Tier Escalating Stop:**
  1. **Inline Composer `Stop`** (`.stop.round`, no modal): `act({ action: 'stop', id })` — ends current turn, keeps thread ready.
  2. **`KillDialog` (`⌘\` or `Kill…`):** Native `<dialog>` defaulting focus to **`Cancel`**; offers **`Kill thread`** (immediate abort + hold) and **`Kill thread and tools`** (also terminates background tool subprocesses).
  3. **`Stop All` (`⌘⇧.`, `river-pilot/apps/desktop/src/stopAll.ts`):** Builds `stopAllPlan()` summary (running turns, persistent ticks, dreaming memory agent, named delegate threads, waiting queued messages), confirms via native warning dialog, pins a `1500ms`-refreshed `"Stopping all threads…"` status toast, executes `stop_all`, and directs recovery to `Resume Stopped Threads` (`resume_all`).
- **Live `ThreadInstructions`, `SleepDialog`, `RememberDialog` & Priority `ThreadNotice`:**
  - `ThreadInstructions` (`river-pilot/apps/desktop/src/ThreadInstructions.tsx`) supports file-backed read-only mode (with `Use text instructions` detach) and preview/editor text mode (shared with `Scratchpad`), persisting every keystroke to `localStorage` and detecting revision conflicts (`"Saved instructions changed. Your draft is safe."` + `Load saved`).
  - `SleepDialog` offers `In 1 hour`, `Tomorrow, 9 AM`, `In a week` presets + `datetime-local` validated via round-trip `localDateTime()` to catch nonexistent DST spring-forward wall times.
  - `RememberDialog` captures quoted text into scoped memory (`Everywhere`, `This repository`, `This warp`) × 6 kinds (`rule`, `fact`, `procedure`, `preference`, `correction`, `reference`) with UUID idempotency and stays open with a ceiling warning if saved as `pending`.
  - `ThreadNotice` renders **at most one** `36px` floating priority strip above the transcript (`migrating` > `incompatible` > `moved` > `retired` > `sleeping` > `stopped` > remote `syncing` / `offline`), hiding the duplicate composer `Resume` button via CSS when `stopped` is shown. `ThreadAlertBanner` surfaces buried off-page undismissed system alerts with `Jump to message` / `Dismiss all`.

---

## 4. Transcript & Work-Trace Rendering, Split View & 16ms Frame Budget

### 4.1 Two-Lane Data Flow & 16 ms Architecture

River Pilot isolates high-frequency token streaming from structural UI state so 60 fps scrolling and typing hold even with 200+ threads active:

```mermaid
sequenceDiagram
    participant Daemon as River Pilot Daemon
    participant Rows as rowsStore (CoW Maps)
    participant Live as TranscriptCache (64-thr / 256 MiB LRU)
    participant Turns as useTurns (20-row CutText)
    participant MD as streamingMarkdown (64-blk HAST)
    participant DOM as ThreadPanes (Stable DOM Grid)

    Note over Daemon,DOM: Cold Thread Switch (Frame 1 Paint)
    DOM->>Turns: pull("turns", limitRows=20)
    Turns-->>DOM: Pre-folded 1 KiB rows (CutText=true, copy off)
    DOM->>Live: ensure(threadId) -> transcript_page
    Live-->>DOM: Full items hydrate, CutText=false

    Note over Daemon,DOM: Active Streaming Turn (16 ms Budget)
    Daemon->>Live: river-pilot-live { threadId, item }
    Note right of Rows: rowsStore & App root untouched (0 re-renders)
    Live->>MD: Incremental delta -> seal >=127 HAST nodes
    MD->>DOM: Patch active tail Fragment only

    Note over Daemon,DOM: Structural Change-Log & Peer Bursts
    Daemon->>Rows: river-pilot-rows (seq watermarks)
    Rows-->>DOM: memoMap identity skip if map unchanged
    Daemon->>DOM: river-pilot-event -> coalesceToFrame (1x rAF / 250ms bg)
```

### 4.2 Transcript Anatomy, Clean Prose & 180 ms `WorkBlock`

- **Clean Prose Replies:** Assistant replies render indented `16px` with **no avatar, no role header, and no bubble box**. Final replies after a work run receive `.conclusion` (`1px` top border + `14px` top padding + `.turn-totals`, e.g., `"3 files changed · 5 commands"`). User messages right-align in an `82%` max-width bubble (`12px 12px 3px 12px`), clipping at ~5 lines (`8em`) with a `Show more · N hidden lines` button that auto-expands via `FIND_REVEAL` during search.
- **Quiet Metadata & Delayed Receipts:** `MessageMeta` (timestamp, Copy, Fork, Open in Reader) stays `opacity: 0` until hover or `:focus-within`. Only `DeliveryMark` stays visible on user bubbles: empty for `SLOW_SEND_MS = 1500ms` while sending (so fast local sends never flash a spinner), single check on host receipt, double check when read by the agent.
- **Multi-Stage Grouping (`WorkBlock.tsx`, `peerRows.ts`, `transcriptView.ts`):** Contiguous `tool`, `reasoning`, and `compaction` items collapse into `WorkRun`s (keeping completed `create_plan` / `create_brief` cards outside as prominent `CreatedPlan` cards); duplicate peer arrivals merge; contiguous non-update entries collapse into one `<details className="work-block collapsed-updates">` animated over `HEIGHT_MS = 180ms ease-out` (`heightMotion.ts`).
- **Rolling `ActionLine` & Expanded Traces (`ActionLine.tsx`, `Trace.tsx`):**
  - While active, a folded `WorkBlock` shows `Working <elapsed> · <verb> · <object>` driven by `ActionLine` with **`DWELL_MS = 600ms`** minimum hold and `ROLL_MS = 180ms` vertical slide (`clip-path: inset(0)`) so tool bursts never flicker. Videos produced by tools surface below folded work (`TurnImages`, max 8 via `IntersectionObserver`); still images stay folded inside `view_image`.
  - Expanding reveals: `Compaction` separators (`Context compacted xN`), minute-advance right timestamps, `RunBlock` shell cards (4-line top-faded preview, hover `CallStop` with `-11px` block margin for zero height shift, and **`LONE_COMPARISON`** preventing exit-1 `rg`/`grep`/`diff` from reading as failures), collapsed `ToolGroup` (`Exploring N paths`), collapsed `Reasoning`, Lezer-highlighted `ReadOutput`, and **expanded-by-default `EditGroup`** (`useState(true)`) showing `InlineDiff`s immediately because the user already opted into inspecting work.
- **`RunningWork` & `ActivityTiming` (`RunningWork.tsx`, `ActivityTiming.tsx`):** Reserved inside the `18px` `.composer-foot`. `RunningWork` watches `[data-call-id]` nodes via `IntersectionObserver` + `MutationObserver`, tinting the chip `.out-of-view` when any running tool is folded or off-screen. Clicking opens a portal popover listing each running tool with live duration, **`Jump`** (unfolds ancestor `<details>` over up to 10 frames and scrolls to center), and **`Stop`** (`cancel_tool`).

### 4.3 Incremental Markdown, Warm LRU Cache, Instant `turns` Paint & Scroll Engine

- **64-Block HAST Sealing (`river-pilot/apps/desktop/src/streamingMarkdown.tsx`):** Locks incremental mode for the lifetime of a streaming message so completion never drops text selection. Once AST size exceeds `MIN_NODES = 127` (~64 blocks), completed blank-line-terminated paragraphs seal into cached `<Fragment>`s and only the tail reparses (falling back to full parse if reference definitions `]:` or repo-linked `#123`/SHA tokens appear). Raw HTML nodes escape to plain text; KaTeX emits pure **`output: 'mathml'`** (zero web fonts, zero inline styles); Mermaid renders lazily (`150ms` debounce, 64-SVG LRU) into isolated `<img src="data:image/svg+xml,...">`; `MarkdownTable` adds a sticky first column, `Copy as Markdown` / `Copy for spreadsheet (TSV)` / `Save as CSV…` with Excel formula-prefix neutralization (`=`, `+`, `-`, `@`), and an overflow `Expand` lightbox; `LocalPathChip` runs bidirectional host routing with an 80 ms-delayed conic shimmer and explicit `MissingFilePopover` (never silently substituting a different machine's file).
- **64-Thread / 256 MiB Warm LRU & 20-Row `turns` Cold Paint (`transcripts.ts`, `useTurns.ts`):**
  - `TranscriptCache` keeps up to `64` unsubscribed threads / `256 MiB` warm in memory (never evicting mounted or provisional threads) and prefetches the top `STARTUP_PREFETCH_LIMIT = 3` active threads on startup when host RTT `<= 20ms`.
  - Cold latest-tail opens immediately fetch `20` pre-folded `turns` rows (truncated at 1 KiB) wrapped in `<CutText.Provider value={true}>`, which disables Copy and Open in Reader until full `transcript_page` items hydrate.
- **Scroll Anchoring & Pane-Drag Width Locking (`transcriptAnchor.ts`, `transcriptMotion.ts`):**
  - Prepends older history seamlessly via `captureTranscriptAnchor()`, caps passive saved-position restoration at `MAX_AUTO_LOAD_ITEMS = 500` (offering `Continue restoring` / `Stay at latest`), pads `.messages-floor` `minHeight` when collapsing work blocks above the fold so `<summary>` never jumps under the pointer, and during `body.resizing` locks `style.width` on **off-screen** transcript rows so dragging splitters only reflows visible messages.

### 4.4 Native Selection, `CSS Custom Highlight API` Find, `richCopy`, `LinkHoverBar` & Split View

- **`ChatFind` (`⌘F`, `river-pilot/apps/desktop/src/ChatFind.tsx`, `findInChat.ts`):** Uses `CSS.highlights` (`::highlight(chat-find)` yellow / `chat-find-current` orange, `MATCH_LIMIT = 2000`) without mutating React DOM, keeping native text selection intact across paginated prose. Persists `Aa` (case) and `.*` (regex), refreshes after `250ms` on DOM mutations, and handles sandboxed preview iframes via `river-pilot-preview-world`.
- **`richCopy` & `ContentContextMenu` (`richCopy.ts`, `ContentContextMenu.tsx`):** Emits clean `text/plain` + semantic `text/html` (strict tag allowlist, zero classes/styles, internal schemes unwrapped, plain single-paragraph omitted so mid-sentence pastes never inject breaks, KaTeX MathML reconstructed into `<sup>`/`<sub>`/`a/b`/`√(...)`, boundary table ranges clipped, partial `<ol start>` preserved). Right-click applies `4px` slop to preserve prior WebKit selections and `0px` slop on fresh clicks to reject stray whitespace selections, offering macOS `Look Up`, `Copy`, `Quote in message`, `Remember this`, and block-specific copy actions.
- **`LinkHoverBar` (`LinkHoverBar.tsx`):** Single global delegated `popover="manual"` bar (`150ms` cold delay, `200ms` warm swap, `65ms`/`50ms` bridge grace, `closestRectIndex` tracking wrapped multi-line links), omitting redundant destination labels when link text already matches the URL/path and showing compact Copy + External Open (`↗`) icons.
- **Stable-DOM CSS-Grid `ThreadPanes` Split View (`river-pilot/apps/desktop/src/ThreadPanes.tsx`, `splitView.ts`):**
  - Strictly capped at **2 live non-retired threads** (`⌘⌥V`, right-click `Open side by side`, or middle-third drag).
  - **Key DOM Invariant:** Always renders the two panes in **alphabetical `thread.id.localeCompare()` DOM order** and assigns visual side via `style={{ gridColumn: side === 'left' ? 1 : 3 }}`. Swapping sides or replacing one thread **never unmounts or loses scroll position** in the surviving pane.
  - Dragging the `1px` `.split-divider` (`SPLIT_PANE_MIN = 240px`, double-click resets `50/50`, `←`/`→` steps `±5%`) mutates `element.style.gridTemplateColumns` directly during `pointermove` over a `.resize-shield` and commits React state only on `pointerup`. Focused pane receives a `2px` top blue bar (`box-shadow: inset 0 2px var(--unread)`); `trackTab` capture focuses panes entered via keyboard Tab without letting programmatic autofocus steal pane focus.

---

## 5. Plans, Milestones, 20-Tab RecordPane, Settings, Memory & Analytics

### 5.1 Derived 4-Stage Plans, 3-State Tasks & `PlanPane`

A plan's visible stage badge (`river-pilot/apps/desktop/src/PlanList.tsx`) is **derived purely from persisted state** — never edited via a manual dropdown:

```mermaid
stateDiagram-v2
    [*] --> Planning: create_plan (builtRevision undefined)
    Planning --> Building: Click Build / Cmd+Enter (buildRequest == owner.requestId)
    Building --> Approved: Turn finishes (builtRevision == revision)
    Approved --> Planning: Saved edit advances revision (builtRevision != revision)
    Planning --> Done: Mark plan completed (state == completed)
    Approved --> Done: Mark plan completed (state == completed)
    Done --> Planning: Reopen plan (state == active)
```

- **Inline & Composer Surfaces:** Completed `create_plan`/`create_brief` calls render outside collapsed work as `CreatedPlan` cards (`View plan` / `View brief`). Above the composer, `PlanStrip` renders a read-only live progress checklist of the newest active plan (hiding `cancelled` tasks; `14×14` circular `TaskMark`s). Inside Markdown prose, `taskLists.ts` parses 3-state tasks (`[ ]` open circle, `[/]` spinner, `[x]` filled checkmark) and animates the first open item (`data-next`) while the turn is live.
- **`PlanPane` & Lazy CodeMirror 6 `PlanEditor` (`PlanPane.tsx`, `PlanEditor.tsx`, `planStore.ts`):**
  - Edits debounce locally to `localStorage` every `250ms` (with `pagehide`/navigation flushers), while server revisions advance **only on explicit `⌘S`** serialized through `saveNow()` (`documentSaves.ts`).
  - **`Build` (`⌘↵`):** Enabled **only** when saved (`!dirty`), owner is idle (`!working`), plan is active (`!completed`), and preview has finished rendering `latest.text`. No separate "Approve" button exists — `Build` is the single approval-to-execution commit.
  - **Conflict & HTML Recovery:** Concurrent server updates show a 2-step conflict banner (`Discard edits and reload` → `Confirm discard`). Rich HTML briefs modified by an older build surface a recovery gate (`Restore HTML` / `Keep Markdown`) blocking ordinary `⌘S` until resolved.
  - **Shared `planStore`:** 3-tier cache (`1 MiB` per-daemon `localStorage`, `64`-entry in-memory LRU, `32 MiB` brief search corpus, `PREFETCH_CONCURRENCY = 2` yielding to explicit opens).
  - **`PlanList` & `MilestoneEditor`:** `PlanList` provides `fzf` fuzzy search, `All threads` scope toggle (defaulting `true` on `delegate` threads), column visibility picker, collapsed `Trash` `<details>`, and delegate-only inline `Comment…` (which sends a normal queued revision prompt to the owner). `MilestoneEditor` ("Record a result") offers 6 kinds (`feature`, `bug`, `investigation`, `triage`, `benchmark`, `cleanup`) × 3 states (`planned`, `completed`, `abandoned`) and **no delete button**.

### 5.2 20-Tab `RecordPane`, `TabSearch`, `Quick Open` & `OrphanDrafts`

`RecordPane` (`river-pilot/apps/desktop/src/RecordPane.tsx`) hosts **20 tab kinds** (12 built-in views: `Instructions`, `Scratchpad`, `Work Log`, `Changes`, `PRs`, `Plans`, `Briefs`, `Status board`, `Daily`, `Memory`, `Analytics`, `Simulator`; plus 8 document kinds: `plan`, `new-plan`, `file`, `image`, `pdf`, `external`, `reader`, macOS `browser`):
- **Dual Pinned / Unpinned Rails:** Pinned tabs lock left (no close button, ignore middle-click, immune to `Close other tabs`, show static `●` when dirty). Drag-to-reorder (`4px` threshold) strictly respects pinned/unpinned group boundaries. Opening animates `180ms` (`tab-open`); closing captures `--tab-width`, switches immediately to the next tab, and collapses in `110ms` (`tab-close`).
- **Strip Tools & Narrow Collapse:** Right-edge `.strip-tools` provides **`Search tabs`** (`⌘⇧A`, Chrome-style `TabSearch` popover listing Open Tabs + up to `20` Recently Closed tabs), **`Find in pane`** (`⌘F`, routing to CodeMirror / file-list search / isolated HTML iframe / `ChatFind`), **`Quick Open`** (`⌘P`, workspace `FilePicker`), and placement toggle (`beside` ↔ `takeover`). Below `240px` container width, tools collapse into a `⋯` overflow menu.
- **In-Place Briefs & `BriefBar`:** Clicking a `PlanReference` brief chip or reading inside `Briefs` keeps the user's active chat thread intact, adding Gmail-style `[` / `]` stepping, auto mark-read once loaded, neighbor prefetch (`i+1`, `i-1`, `i+2`), `Link to chat`, `Archive`, and `Move to new tab`.
- **`OrphanDrafts` (`river-pilot/apps/desktop/src/OrphanDrafts.tsx`):** Surfaces 7 unsent-work kinds (`draft`, `message`, `answer`, `instructions`, `scratchpad`, `plan`, `legacy`) at the top of Inbox and Status Board whenever a thread vanishes, verifying `sameContents` after `uploadsSettled()` before dismissal and offering `Restore into a new thread` only where cross-thread restoration makes sense (`draft` and failed `message`).

### 5.3 10-Page Live-DOM-Search Settings, Memory Inspector & Lockstep Analytics

- **Settings Modal (`880×660px`, `river-pilot/apps/desktop/src/Settings.tsx`, `settingsSearch.tsx`):**
  - 10 pages in exact order: `General`, `Appearance`, `Agent`, `Providers`, `Hosts`, `Phones`, `Sharing`, `Privacy`, `Keyboard`, `About`. Daemon settings commit via `set_config` (immediate on checkbox/select, `onBlur`/`Enter` on text/number); device-local preferences save immediately to `localStorage`. `Done` awaits in-flight saves and stays open on failure so clicking `Done` retries.
  - **Live DOM Search (zero duplicate search index):** Typing mounts all 10 pages simultaneously (auto-unfolding `<details>` and provider accordions, explicitly unmounting `ThirdPartyLicenses`), filters live DOM units via `data-search-hidden`, highlights up to `MARK_LIMIT = 300` ranges via `CSS.highlights.set('settings-search', ...)`, preserves interacted controls via `WeakSet` + `MutationObserver` search memory, and turns group headings into clickable `{Page} › {Group}` breadcrumbs.
  - **Key Specialized Pages:**
    - *Appearance:* 5 built-in palettes (`Mac`, `River Pilot`, `Sakura`, `Clearwater`, `Genesis`) + JSON user themes with live hover/focus whole-window preview and non-blocking WCAG contrast diagnostics (`ThemeFiles.tsx`), 16 zoom steps (`50%–200%`), native OS font picker with `0O 1Il` preview.
    - *Providers (`ProviderSettings.tsx`, `AddProvider.tsx`, `ProviderWallet.tsx`):* Grouped by sign-in account, zero secret echoes (CSS-pseudo masked dots), atomic rollback if OAuth wizard cancels, strict separation of `%` usage limits vs `$` PAYG wallets, idempotent saved-card 3DS top-up with `requestId` locking, and single-thread `ContinueWithWalletCta` quota recovery.
    - *Hosts & Phones (`HostsSettings.tsx`, `AddHost.tsx`, `PhoneSettings.tsx`, `PhonePairing.tsx`):* SSH/Iroh transport toggle, 3-step remote installer locking dismissal past upload, resting phone networking (auto-off at 0 phones, omitting redundant master switch), and QR + 6-digit SAS pairing dialog (`<bdi>` + `8em` name clamp, focus pulled off `Allow` on reattach).
- **Memory Inspector (`river-pilot/apps/desktop/src/Memory.tsx`):** `By scope` / `Tree` / `Timeline` views, `Confirm` (promoting agent `candidate` to verified `directive`), revision-rebased `Edit`, transitive `Purge` family confirmation, per-thread verbatim injected `Preview` with opt-out toggle, and Timeline **`Take back`** revert buttons on autonomous memory-agent journal entries.
- **Synchronized Lockstep Analytics (`Analytics.tsx`, `LatencySection.tsx`):** `6h | 24h | 7d | 30d` × `5m | 15m | 1h | 1d` (auto-snapping invalid bucket counts), 6 KPI cards, and 4 virtualized infinite-scroll SVG charts (Parallel Sampling Threads, Tokens by Type/Warp, Model Latency, Web Searches) sharing one horizontal scroll controller (`scroll.join` with `echoes()` WeakMap preventing WebKit scroll feedback loops). Clicking any latency distribution row pins that `(model, effort)` into a shaded `p50–p95` polygon band + dashed `p95` trend chart paired with a 7-column sortable summary table.

---

## 6. Complete Catalog of Deliberate Omissions & Calm-UI Constraints

Every missing control in River Pilot is an intentional product boundary designed to prevent cognitive sprawl, accidental data loss, or network-coupled UI jitter:

| Omitted Control / Feature | What Exists Instead | Why the Omission Makes the Product Calmer & Safer |
|---|---|---|
| **Standalone "New Warp" button / wizard** | `Organise → Create warp…` on an existing thread, or agent `new_warp` | Prevents empty orphan project folders; users start directly in work. |
| **Role manager, Staff divider, or Captain/Janitor chrome** | Plain `.warp` cards + `Acts for me` (`delegate`) + standard persistence ticks | Eliminates rigid role bureaucracy; standing roles live in editable Markdown commissions. |
| **GUI font/background/outline editor in `WarpDialog`** | Name + 14 curated OKLCH swatches; opt-in `style_warp` agent tool | Keeps project creation 2-field simple and prevents sidebar theme bloat. |
| **Inbox button in sidebar nav** | Chief of Staff unseen dot + Overview's clickable `"Needs you"` card | Encourages answering decisions in-thread with full context rather than managing a second queue. |
| **Idle counts & spinning icons in `WarpHeader`** | Static `diamond` (waiting) + static `arc` (running) | Keeps collapsed and expanded project headers visually quiet. |
| **Multi-line previews, model tags & permanent scrollbar in sidebar** | Single-line rows + 250 ms warm `ThreadTooltip` + 1-hour quiet auto-fold | Keeps left/right gutters symmetrical and prevents 30-thread walls of text. |
| **Modal confirmations for Backlog / Retire / Dissolve** | Instant optimistic move + 8 s `PlacementUndoBar` (`⌘Z`, 5 min token); Dissolve keeps threads | Removes confirmation fatigue while keeping every routine action 1-keystroke reversible. |
| **3+ pane tiling / nested splits** | Strictly 2 live threads side by side, 1 shared 2-pill sidebar row | Avoids layout-manager complexity and preserves generous readable column widths. |
| **Manual "Compact now" / "Clear context" buttons** | Automatic compaction + read-only `ContextRing` / `ContextUsage` | Stops users from micromanaging KV caches or accidentally wiping working context. |
| **Estimated token arcs in `ContextRing`** | Blank ring until provider-measured response arrives (and after compaction) | Never presents heuristic token guesses as authoritative measurements. |
| **`#` GitHub PR autocomplete in composer** | Local-only `/` (skills) & `@` (pictures, threads, briefs, worker files); passive post-hoc PR hydration | Keeps typing 100% local and immune to GitHub API rate limits or network latency. |
| **Hidden Steer vs. Queue mode switch** | `Enter` always steers; opt-in `Tab` queues visibly in `AfterTurnRow` | Prevents sending a message into an invisible queue when trying to correct a running agent. |
| **Auto-send on `ThreadStarters` or `Enter` over ghost suggestion** | Fill-only starters; `Tab` accepts ghost into editable draft first | Eliminates accidental sends on empty threads or mistimed `Enter` presses. |
| **Auto-saving Plan revisions on keystrokes** | `250ms` local `localStorage` draft + explicit `⌘S` server save | Prevents half-typed edits from racing the agent or triggering spurious revision conflicts. |
| **Separate "Approve" button or manual Plan status dropdown** | Derived 4-stage badge (`Planning` / `Building` / `Approved` / `Done`) + gated `Build` (`⌘↵`) | Fuses approval and execution into one unambiguous, dirty-guarded commit. |
| **Milestone delete button** | `planned` / `completed` / `abandoned` states in `MilestoneEditor` | Preserves immutable work-log history without losing abandoned investigations. |
| **Assistant avatars, chat bubbles & resting message chrome** | Clean `16px`-indented prose; hover-only `MessageMeta`; `1500ms`-delayed send spinner | Reduces transcript visual noise and makes agent replies read like clear documents. |
| **Bookmarks, search ticks, or minimap on `ChatScrollbar`** | Minimal auto-hiding rail + `CSS.highlights` `ChatFind` | Keeps the reading edge clean and avoids heavy DOM overlays on long transcripts. |
| **Manual "Dream now" button in Memory UI** | Scheduled twice-daily dreams + Timeline `Take back` & `Confirm` / `Edit` / `Purge` | Prevents redundant expensive full-history sweeps while keeping every mutation auditable/reversible. |
| **"Allow phones to connect" toggle on modern daemons** | Automatic resting networking (0 phones = off; `Pair a phone` starts it) | Guarantees zero idle listening ports and removes a redundant configuration trap. |
| **Secret echoing in Provider / Serper / BYO Share inputs** | CSS-pseudo `••••••••••••` + write-only password inputs wiped on unmount | Prevents stored API tokens from ever entering JS heap or DOM text nodes. |

---

## 7. Concrete Effect UI Target Specification for Hudson-Hawk

Hudson-Hawk already surpasses River Pilot in several structural foundations — zero React/VDOM overhead (`@effect/ui`), strict 800-line module boundaries, B1 SSR/history non-leakage (`packages/app/src/runtime.ts`), sub-paragraph incremental Markdown (`packages/elements/src/markdown-tail.ts`), single-root `ConnectedViewerHost`, interactive What-If decision calculators (`packages/app/src/inbox/comparison.ts`), block-editable collaborative Plans (`packages/app/src/document/view.ts`), spatial pin `Review Stage` (`packages/app/src/review/view.ts`), and `Studio` (`packages/app/src/studio/view.ts`).

The target specification below closes every P0/P1 responsiveness, visibility, and interaction gap verified in Hudson-Hawk's live codebase while preserving 100% of those architectural advantages.

### 7.1 Target Delta Matrix (Verified Current State → Effect UI Target)

| Target Area | Verified Current Hudson-Hawk Bottleneck | Concrete Effect v4 / Effect UI Target |
|---|---|---|
| **1. Sidebar Visibility & Project Tree** | `packages/app/src/workspace-views/directory.ts` hides `mission`, `ops`, `helper`, `reviewer`, `staff`, `investigator`, `chief`, `manager` via `HIDDEN_SIDEBAR_WORK_KINDS` / `HIDDEN_SIDEBAR_KINDS` and caps recents at `RECENT_LIMIT = 5`. `packages/app/src/shell/rail.ts` caps projects at `PROJECT_LIMIT = 6` with identical 1-letter squares and zero busy counts or PR chips. | Remove the `HIDDEN_SIDEBAR_WORK_KINDS` / `HIDDEN_SIDEBAR_KINDS` visibility curtain (replacing it with a user-toggleable quiet-folding filter matching 1-hour auto-fold). Upgrade `packages/app/src/shell/rail.ts` and `packages/app/src/workspace-views/directory.ts` to render expandable **Project / Warp cards** with 14 OKLCH accent tokens (`packages/ui/src/tokens.ts`), nested `Captain -> Worker -> Reviewer` indented rows, 6-shape colorblind-safe indicators on one shared Effect `Clock` stream, static non-spinning `waiting`/`running` header counts, and inline PR CI/merge chips wired from existing change-request state. |
| **2. Production Two-Lane Streaming (`LiveTail`)** | `appendStreamingToken()` (`packages/app/src/shell/controller.ts`, `packages/app/src/runtime.ts`) is **unwired in production**: `apps/web/src/owner-room.ts`, `packages/app/src/owner-surface.ts`, and `apps/desktop/src/renderer.ts` route all transcript updates through heavy settled-row `ingestThreadEntries()`. | Add an ephemeral `delta` SSE/stream frame in `apps/web/src/owner-room.ts` subscribing to SSP `thread:<id>` streaming tokens and dispatch it in `packages/app/src/owner-surface.ts` straight to `controller.appendStreamingToken(thread, delta, { rowKey, streaming: true })` (0 `notify()` / 0 settled-row updates). Atomically call `clearStreamingTail(thread)` in `packages/app/src/owner-surface.ts` when the settled assistant entry lands. |
| **3. Eliminate Triple Reconciliation & O(N) Serialization** | `bindThreadProjection()` in `packages/app/src/shell/controller-scroller.ts` double-subscribes (`source.subscribe` + `Stream.runForEach`), and `ingestThreadEntries()` calls `applyReconciledThreadRows()` a 3rd time. Each pass runs O(N) `canonicalJson()` (`reconcileTranscriptRows`) and `JSON.stringify()` (`replaceResidentTranscript`) in `packages/app/src/runtime.ts`. | Keep **one** reactive subscription (`Stream.runForEach` over `source.changes`) in `packages/app/src/shell/controller-scroller.ts` and delete both the duplicate `source.subscribe` listener and the redundant manual `applyReconciledThreadRows()` call. Add an `impactedKeys` identity fast-path in `reconcileTranscriptRows()` (`packages/app/src/runtime.ts`) skipping `canonicalJson` for untouched rows, and track `residentPayloadBytes` incrementally via a per-`entryId` byte map instead of `JSON.stringify(entries)`. |
| **4. 16 ms Frame Coalescing, Direct-DOM Split Drags & `:has()` Removal** | `mountHudsonApp` (`packages/app/src/shell/mount.ts`) calls `root.send(AppRootMsg.Refresh())` synchronously on every `notify()`. `SplitPanelResizeMount` (`packages/ui/src/layout.ts`) re-renders full `HudsonAppRoot` on every `pointermove` pixel without a resize shield; `Sidebar` resize handle lacks pointer drag. Root `:has()` selectors live in `packages/ui/src/styles/globals.css`, `packages/app/src/review/review.css`, and `packages/app/src/inbox/inbox.css`. | Add a `Scope`-managed `requestAnimationFrame` coalescer (with `250ms` hidden-tab fallback and synchronous bypass for SSR/tests) inside `packages/app/src/shell/mount.ts`. Refactor `SplitPanelResizeMount` (`packages/ui/src/layout.ts`) to mount a fixed `.hudson-resize-shield` (`z-index: 9999`), mutate `container.style.gridTemplateColumns` directly during `pointermove`, and emit a single commit message on `pointerup`/`pointercancel` (adding `100px` drag-to-collapse and wiring pointer drag onto `Sidebar`). Replace root `:has()` selectors with explicit `data-*` attributes stamped in `packages/app/src/shell/view.ts`. |
| **5. Warm LRU Cache & Pre-Folded Instant Cold Paint** | `DESKTOP_MAX_WARM_LEASES = 3` in `packages/client/src/thread.ts`; cold thread clicks stall awaiting full `thread.entries` hydration with zero neighbor prefetch. | Raise `DESKTOP_MAX_WARM_LEASES` in `packages/client/src/thread.ts` to a count-and-byte-bounded LRU (`32` warm projections / `64 MiB` on desktop; `8` / `16 MiB` on web) backed by incremental `residentPayloadBytes`. Add a `contracted()` `thread.turns` SSP read returning the latest `20` pre-folded turns (1 KiB previews) rendered in a `data-truncated="true"` no-copy state while full `thread.entries` hydrates, plus top-3 startup prefetch when host RTT `<= 20ms`. |
| **6. DOM-Preserving CSS-Grid Split View** | `ResizableSplitPanel` (`packages/ui/src/layout.ts`, `packages/ui-logic/src/layout.ts`) supports only 1 main thread + fixed right/bottom docks — no side-by-side thread comparison. | Extend `packages/ui-logic/src/layout.ts` and `packages/app/src/workspace-views/active-screen.ts` with a 2-thread `SplitThreadState { left, right, ratio, focus }` rendered in **alphabetical `threadId` DOM order** with `grid-column: 1 \| 3`, direct-DOM divider dragging (`240px` min per pane, double-click `50/50`), `2px` focus bar, middle-third drag-to-split in `packages/app/src/workspace-views/directory.ts`, and 2-pill collapsed sidebar rows. |
| **7. Persistent Right `Plan \| Team \| Changes \| PRs \| Pages` Rail** | Hudson's superior collaborative `documentView` (`packages/app/src/document/view.ts`) is hidden behind a single 16 px header icon inside `proj_*` rooms (`packages/app/src/workspace-views/active-screen.ts`), duplicated by a read-only `Plan and goals` accordion in `packages/app/src/frontstage-view.ts`, while `Studio` (`packages/app/src/studio/view.ts`) is 4–5 clicks deep and PRs have zero UI surface. | Replace the fragmented Backstage/header toggle with a persistent, collapsible right-hand workspace rail (`beside` on `>=1100px`, `160ms` `clip-path` sheet on `<1100px`, optional `takeover` strip) in `packages/app/src/shell/view.ts` and `packages/app/src/workspace-views/active-screen.ts` featuring 5 top-level tabs: **`Plan`** (live `packages/app/src/document/view.ts` with gated `Build` + `Settled in advance`), **`Team`** (live roster + mission stage pipeline), **`Changes`** (worktree diff & `EditGroup` viewer), **`PRs`** (CI checks & merge actions), and **`Pages`** (unified `packages/app/src/review/view.ts` + `packages/app/src/studio/view.ts` + sandboxed interactive briefs). Retire the duplicate read-only Backstage plan accordion. |

### 7.2 Effect UI Rendering & Service Topology

All new state and UI orchestration in Hudson-Hawk must obey the strict inward DAG and `@hudson/*` service tagging (`Context.Service` + `Layer` + `Scope`):

```mermaid
flowchart LR
    subgraph Client["@hudson/client (packages/client)"]
        Lease["ThreadLeaseManager (32-thread / 64 MiB LRU)"]
        Turns["thread.turns Pre-Folded Reader (20 rows)"]
        Delta["Ephemeral Delta Stream (SSP thread:id)"]
    end

    subgraph App["@hudson/app (packages/app)"]
        Owner["owner-surface.ts (Two-Lane Router)"]
        Ctrl["HudsonAppController (Single Stream Sub)"]
        Tail["LiveTailAtomFamily (O(1) Token Leaf)"]
        Coalesce["mount.ts (rAF Coalescer / 250ms bg)"]
        Rail["Persistent Right Rail (Plan | Team | Changes | PRs | Pages)"]
        Split["Stable-DOM Split View (threadId sorted, gridColumn 1|3)"]
    end

    subgraph Elements["@hudson/elements & @hudson/ui"]
        MTail["markdown-tail.ts (Sub-Paragraph Incremental)"]
        Comp["composer.ts (Mention Chips, Steer/Tab Queue, Undo)"]
        SplitDrag["layout.ts (Direct-DOM Drag + .resize-shield)"]
    end

    Delta --> Owner
    Turns --> Owner
    Lease --> Owner
    Owner -->|"token delta (0 notify)"| Tail
    Owner -->|"settled rows (1 sub)"| Ctrl
    Tail --> MTail
    Ctrl --> Coalesce
    Coalesce --> Split
    Coalesce --> Rail
    SplitDrag --> Split
    Comp --> Ctrl
```

### 7.3 Specific Composer, Transcript & Interaction Upgrades in `packages/elements` and `packages/ui-logic`

1. **Composer (`packages/elements/src/composer.ts`):**
   - Implement mirrored-overlay atomic chips (`@thread`, `@brief`, `@file`, `/skill`, `@image`) with custom written-Markdown Undo/Redo so undo never degrades chips into plain text.
   - Standardize Enter-to-steer vs. opt-in Tab-to-queue (`AfterTurnRow` queue list above composer with inline `Edit` pausing host drain, `Send now`, `Delete`).
   - Add read-only `ContextRing` (provider-measured only, hover-reveal `%`, 6-segment breakdown) and non-auto-sending `ThreadStarters` (`1`/`2`/`3` active only when focus is nowhere).
   - Add 3-tier Stop (`Stop` turn, `⌘\` `KillDialog` defaulting focus to `Cancel`, `⌘⇧.` `Stop All` with pre-flight impact summary).
2. **Transcript (`packages/elements/src/conversation.ts`, `packages/elements/src/tool-steps.ts`, `packages/elements/src/markdown-tail.ts`):**
   - Pair Hudson-Hawk's superior sub-paragraph incremental `ParagraphTail` (`packages/elements/src/markdown-tail.ts`) with River Pilot's 180 ms `<details>` `WorkBlock`, `600ms`-dwell `ActionLine`, expanded-by-default `EditGroup` diffs, `LONE_COMPARISON` exit-1 suppression, `RunningWork` `IntersectionObserver` Jump/Stop chip, `CSS.highlights` `ChatFind` (`⌘F`), and dual-format formula-safe `richCopy`.
   - Enforce zero layout shift: reserve `.composer-foot` and `StatusSlot` heights, delay `DeliveryMark` spinner by `1500ms`, and delay history loading banners by `300ms`.
3. **Keyboard & Placement Undo (`packages/ui-logic/src/commands.ts`, `packages/ui-logic/src/inbox.ts`):**
   - Add a reversible `PlacementUndo` state machine (`8s` pausable bar, `5m` daemon token, strict editor focus arbitration on `⌘Z`) alongside Hudson-Hawk's existing anti-misclick Inbox stabilization (`packages/ui-logic/src/inbox.ts`).
   - Add `Mod+Shift+D` self-debug diagnostic thread command (`packages/ui-logic/src/commands.ts`) and `10`-page live-DOM-search Settings (`CSS.highlights` capped at 300 ranges).

### 7.4 Verification & Acceptance Criteria

Every change in this specification is verified solely through user-facing journeys, invariants, and frame-budget measurements (zero unit tests, zero mocking of Hudson modules):
1. **Two-Lane Streaming Invariant:** Extend `e2e/mission-control/live-pace.test.ts` to stream real tokens through `apps/web/src/owner-room.ts` → `packages/app/src/owner-surface.ts` and assert `settledRowRerenders === 0` during active token streaming and `p95` frame time `<= 16.7ms` (zero `>50ms` long frames).
2. **Direct-DOM Drag & Responsive Sheet Journey:** Playwright desktop journey dragging left/right/split dividers continuously across `200px` and `100px` past minimum width, verifying `0` `HudsonAppRoot` re-renders during `pointermove`, clean drag-to-collapse, resize-shield protection over embedded `HtmlRenderFrame`, and `wide`/`medium`/`narrow` `clip-path` sheet transitions.
3. **Stable-DOM Split View & Reversible Placement Journey:** Swap two scrolled threads in Split View and verify exact `scrollTop` and active text selection survive intact; retire and backlog threads via `PlacementUndoBar` and verify `⌘Z` restores selection outside editors while staying scoped to text undo inside the composer.
4. **Protocol & Repository Gates:** Run `bun run ready` (covering `bun run doc-refs`, typecheck, `scripts/check.ts`, `scripts/module-size.ts`, `scripts/type-escapes.ts`, and `e2e/replay/contract-coverage.test.ts` for `thread.turns`) and `bun run affected --run` with `--repeat 10` flake verification.
