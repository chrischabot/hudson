# Clean-Room Native `@hudson/ui` & Unified Multi-Frontend Layout Architecture (Effect UI Greenfield v1)

**Phase 6 Architecture Blueprint B (Rev 2 — Post-CR4 Hardened) · Author: Gemini (XHigh) · Cross-Reviewed: the primary reasoning model (XHigh) · Date: 1 December 2026**  
**Empirical Grounding:** [02 shadcn, Base UI & Layout Complete Atlas & Feasibility](02-shadcn-and-layout-complete-atlas-and-feasibility.md) · [CR4 Adversarial Review](reviews/cr4-greenfield-ports-review.md) · [BP05 Client, Effect UI & Multi-Frontend](../03-effect-architecture/05-effect-ui-client-and-multi-frontend.md) · [BP06 Master DAG](../03-effect-architecture/06-state-machines-concurrency-and-parity-matrix.md) · [DESIGN.md](../../../DESIGN.md)

---

## 1. Executive Verdict: Option 2 — Native `@hudson/ui` + Single-Owner Unified Layout on `@effect/ui` & Pinned `@effect/ui-kit`

**Verdict: FULL GO on Option 2.** Port only the UI controls and variants Hudson's product actually uses into clean-room, 100% **`@hudson/*`**-named Effect UI components (`@hudson/ui`), unify all scattered layout/chrome/dock/scroller/overlay/breakpoint policies into **host-neutral `@hudson/ui-logic/layout`**, and retain pinned **`@effect/ui-kit`** (`9a74c8278e18ceea2ef0aa153d1b78fb69a8694a`) imported **exclusively inside `@hudson/ui`** for hard HTML interaction/accessibility primitives (focus trapping, top-layer dismissal, popover collision positioning, roving listbox/menu/combobox/tabs).

- **Strict Ring 5 Dependency Direction (`CR4 H5`):**
  - `@hudson/client` (no React, no DOM, no `@effect/ui`) owns `TwoSidedDepIndex`, `ThreadReplica`, and `DurableOutbox`.
  - `@hudson/ui` (no `@hudson/client`, no React) owns HTML controls, `@effect/ui-kit` bindings, CSS tokens, and DOM geometry mounts — emitting controlled UI events only!
  - `@hudson/ui-logic` (`→ client`, host-neutral `@effect/ui` ONLY) owns host-neutral screen & layout state machines consuming normalized client projections.
  - `@hudson/elements` (`→ ui`, no `@hudson/client`) owns rich viewers & incremental Markdown/Shiki mounts.
  - **`@hudson/app`** binds durable submissions (including **`Questionnaire`** submission → `@hudson/client/DurableOutbox`!), client projections, layout policies, and HTML primitives!
- **Multi-Frontend Focus (`[DIR-01]`):** Pinned `@effect/ui-native` targets React Native Fabric/Metro and rejects OKLCH CSS tokens. The experimental `@hudson/ui-swift-bridge` trial was retired under `[DIR-01]`, leaving HTML (`@hudson/ui`) and OpenTUI (`@hudson/ui-tui`) as the active frontends.
- **Keep & Strictly Lazy-Load High-Value Viewer Engines:** Keep **`@pierre/diffs`** core (`pierre-worker.js`, ZERO `@pierre/diffs/react`!), **`@xterm/xterm`** + addons, **`pdfjs-dist`** (`pdf-worker.js`), **`shiki`** (plain-token worker), **`katex`**, **`mermaid`**, and **`@modelcontextprotocol/ext-apps`** behind scoped `@effect/ui` `Mount` leases.
- **Exact Measured Outgoing Renderer Bundle Weights (Fresh Vite 8.3.8 Build, `CR4 H7`):**
  - **9-group UI/React/Layout subtotal (`469` mapped source IDs, `619,357 B / 604.84 KiB` minified):** `@base-ui/react` (`291,060 B`), `react-dom` (`207,416 B`), `react-resizable-panels` (`48,466 B`), `@tanstack/virtual-core` (`31,909 B`), `lucide-react` (`20,665 B`), `@shadcn/react` (`19,255 B`), `class-variance-authority` (`586 B`), `input-otp` (`0 B`), `@tanstack/react-virtual` (`0 B`).
  - **12-group union adding TanStack Router/Query & React Hook Form (`504` mapped source IDs, `741,105 B / 723.74 KiB` minified):** adds `@tanstack/router-core` (`51,333 B`), `react-hook-form` (`39,275 B`), and `@tanstack/query-core` (`31,140 B`). *(React core is separate from this subtotal; `packages/ui`'s `215,915 B / 210.85 KiB` includes retained Hudson CSS/behavior. Net delta is measured on matched initial route, all lazy chunks, workers, CSS, and gzipped assets in Ring 5!)*

---

## 2. Retained Surface vs. Clean-Room Elision Table (`CR4 M1`)

Grounded in the reasoning reviewer’s `596`-file source census (`packages/{ui,elements,app}/src`) and `1,102`-file TypeScript 5.9.3 AST symbol census (`374` UI exports = `364` values + `10` types; `20` CVA recipes / `28` axes / `91` values; [02-shadcn-and-layout-complete-atlas-and-feasibility.md](02-shadcn-and-layout-complete-atlas-and-feasibility.md)):

| Category | Exact Cuts From Product `@hudson/ui` | Retained & Transferred Behavior (Zero Silent Loss!) |
| --- | --- | --- |
| **Gallery-Only Controls (5 files, 260 gross LOC)** | `aspect-ratio.tsx`, `hover-card.tsx`, `input-otp.tsx`, `scroll-area.tsx`, `slider.tsx` *(none is a named case in the 30-case `ui-spec/registry.tsx`!)* | Native CSS `aspect-ratio`, native scrolling/overflow, standard text-code / `<input type="range">` controls where needed; zero legacy gallery compatibility tax. |
| **Retired Wrapper Files With Transferred CSS/Verification (3 files, 141 LOC)** | `focus-guard-labels.tsx` (78 LOC), standalone `toggle.tsx` (47 LOC), `skeleton.tsx` (16 LOC) | **`focus-guard-labels.tsx` retires ONLY AFTER** desktop & phone AT qualification (named focus stops, Tab/Shift-Tab, nonmodal outside press, nested iframe, missing trigger, focus return — *not yet verified!*). **`skeleton`** loading row geometry & reduced-motion shimmer (`sidebar/index.tsx#L520`) and **`toggleVariants`** group styling (`toggle-group.tsx#L76`) transfer explicitly into `@hudson/ui` CSS & `ToggleGroup` (preserving defaults, focus, disabled/pressed states!). |
| **Zero-Static-Edge Value Exports (69 / 364 values, overlapping other cuts)** | Unused convenience forwards (`DialogClose`, `CommandDialog`, `AvatarGroup`, `ItemMedia`, `BubbleReactions`, etc.) | Keep all active product exports; internal close buttons & launcher dialogs stay owned by `Dialog` & `CommandPalette`. |
| **Variant Cuts & CVA Replacement (15 bounded values + 2 zero-view recipes)** | `attachment.size=xs`, `bubble.variant={secondary,tinted,ghost,destructive}`, `buttonGroup.orientation=vertical`, `emptyMedia.variant=icon`, `field.orientation=responsive`, `inputGroupButton.size=sm`, `sidebarMenuButton.{outline,sm,lg}`, `toggle.{outline,sm,lg}`, `ItemMedia`, `BubbleReactions` | Replace all 20 CVA recipes with zero-runtime Tailwind v4 `data-slot`/`data-variant`/`data-size` CSS rules, explicitly **preserving all 30 live `ui-spec/registry.tsx` cases** (incl. `Badge` `default/secondary/warning/destructive/outline`, `Button` `default/secondary/outline/ghost/destructive` × `default/sm`, `Tabs`, `Accordion`, `Select`, `RadioGroup`, `Switch`, charts/data views, and forwarded action events) via a dedicated v1 30-case registry fixture! |
| **Sidebar Boilerplate Modes (5 modes)** | `side="right"`, `variant="floating"`, `variant="inset"`, `collapsible="icon"`, `collapsible="none"` | Keep Hudson's left sidebar (`208–480 px` + main-content floor), collapsed directory rail, RTL keyboard resize/cancel, persisted user width, and compact `Sheet`. |
| **Sheet Top Side** | `side="top"` | Keep `left` (sidebar compact sheet), `right` (panel/inspector sheet), and `bottom` (compact/session-expiry sheet). |
| **Icon Factories (`lucide-react`, 83 mapped mods / `20,665 B`)** | React icon wrapper factories | Static typed SVG icon set (`@hudson/ui/icons`, preserving exact MIT/ISC licence notice, `viewBox`, stroke, RTL mirror, decorative `aria-hidden` vs named controls). |

---

## 3. Unified Single-Owner Native Layout Engine (`CR4 H4, H5`)

Every layout concern has **one host-neutral policy owner** in `@hudson/ui-logic/layout` and **one geometry writer / actuator per mounted viewport** in `@hudson/ui/layout`:

1. **`ShellLayout` & Constrained `Sidebar` (`CR4 H5`):**
   - Consumes ONE `HostViewportFacts` stream (`widthClass` at `768 / 1280 px`, `coarsePointer`, `mainWidthPx` with **`876 / 900 px` inspector dock hysteresis**, independent bottom panel docking, soft-keyboard & safe-area insets).
   - **Constrained Sidebar Track vs. Overlay Rule (`CR4 H5`):** At the constrained desktop breakpoint (`<=848 px`), a permanent `208 px` grid track would crush main content! Therefore `Sidebar` explicitly models **two modes**:
     - **Overlay mode (`<=848 px`):** `0 px` reserved grid gap; open sidebar overlays main content with focus management and Escape/outside-press dismissal.
     - **Reserved-track mode (`>848 px`):** Single CSS Grid track clamped to **`208–480 px`** subject to main-content floor, with RTL-aware keyboard resize/cancel, persisted user width, rail tooltip, non-clipped focus outline, and header alignment — verified on both sides of `768 / 848 px` and `876 / 900 px`!
2. **`SplitPanel` (Replaces `react-resizable-panels` `48,466 B` + `layout/panel-axis.ts`):**
   - Inspector min `360 px` (`360 px` content floor), Bottom min `120 px` (`240 px` content floor), `70%` secondary cap, handle excluded from capacity, `16 px` arrow step, `Home`/`End` bounds, `Enter` collapse toggle; persists **committed user preference** only (temporary squeezes never overwrite it!).
3. **`PanelDock` & State-Preserving Connected Viewer Homes (`CR4 H4`):**
   - Replaces `panels/store.ts`'s whole-map copies with **per-scope keyed `UiAtom.family`** slices AND per-tab stable subscriptions (zero cross-scope or sibling-tab invalidation!).
   - **Live Iframe & Terminal Continuity Law (`CR4 H4`):** Stable keys alone do **not** prevent an iframe browsing context (`McpApp`, `HtmlRenderFrame`) from reloading when reparented via `appendChild`! Therefore:
     - Mount each live viewer (`McpApp`, `HtmlRenderFrame`, `Terminal`, `Pierre`, `PDF`) inside a **stable, permanently connected host container** anchored under the shell root and positioned/sized against its active target (`dock`, `sheet`, `maximised`, or hidden `parked` parking layer), coordinating modal focus, `inert`, and visibility with that placement!
     - Permit state-preserving DOM `moveBefore()` moves **only** on browsers/Electron versions verified to preserve iframe context without reload; never rely on detaching `appendChild` for live iframes!
     - Bind terminal PTY, parser, and worker leases strictly to viewer identity, cap parked count, and dispose exactly once on final close or scope teardown.
     - **Mandatory Ring 5 Continuity Gate:** Drive `dock → park → maximise → compact sheet → dock` across Chromium, Electron, Firefox, and WebKit (including fallback path!), asserting: live JS state inside each iframe survives without reload, **1** MCP handshake with uninterrupted bridge, xterm scrollback + live input on the **same PTY**, exact focus restoration, and zero duplicate subscriptions!
4. **`OverlayStack`, `Sheet`, `Drawer` & `CompactDrawer` (`CR4 H5`):**
   - ONE topmost owner arbitrates `Escape`, outside-press, `Back` (guaranteeing native `CloseWatcher` and router history never double-consume one Back!), focus origin capture, and return (including missing triggers & nested iframes).
   - **Distinct Retained Presentations (Never Silently Collapsed!):**
     - `Dialog` / `AlertDialog` / `Popover` / `Sheet` (`left`/`right`/`bottom`): built on `@effect/ui-kit` top-layer primitives.
     - **Generic snap/direction `Drawer` & uncontrolled history-backed inspector:** explicitly specify either `@effect/ui-kit/Drawer` (where snap points, keyboard insets, and history-backed inspector behavior match) OR an equivalent scoped mount preserving keyboard insets, re-grab, handle/content axes, scroll-at-boundary arbitration, cancel, and exact threshold equality — keeping **1 Back owner** for controlled sheets and **1 history transition** for uncontrolled inspectors!
     - **`CompactDrawer`:** `@effect/ui-kit/Dialog` top-layer focus/inert foundation + **ONE dedicated Hudson gesture `Mount`** implementing primary-pointer capture outside interactive/editable children, `8 px` travel direction & scroll-ancestor check, `100 ms` velocity window, release strictly **`>40%`** extent OR **`>0.11 px/ms`**, `0.35` rubber-band / `28 px` asymptote, velocity-bounded exit duration, backdrop opacity, pointer cancel, and reduced-motion instant exit!
5. **Unified `MessageScroller` + `ScrollAnchor` (`CR4 H5`):**
   - `@hudson/client` owns logical transcript paging & **`TwoSidedDepIndex`**; `@hudson/ui-logic/layout` owns `ScrollAnchor` policy (4 modes: `following-bottom`, `free-scrolling`, `anchored-to-message`, `settling-jump`, `8 px` edge threshold, `64 px` peek, immediate user-intent release); `@hudson/ui/layout` owns **ONE scroll actuator & ONE geometry writer per viewport** backed by `@effect/ui/Virtualizer` (supporting **both virtual and standard non-virtual modes** over the identical logical anchor model without a second virtual range owner!).
   - **Explicit Height-Cache & Reflow Spec (`CR4 H5`):** Key the `1,000`-entry height cache by `(datasetGeneration, rowKey, rowRevision, containerWidthBucket, fontScale)`; preserve overscan (`8`), pinned rows, `25`-neighbor temporary restore reveal, bounded two-stage row swap, unmounted search-hit reveal, cross-page selection, and **immediate halt of automated scroll writes the instant user input interrupts a restore**!
   - **Flagship Reflow Gate:** Run within **each** browser engine (Chromium, Electron, Firefox, WebKit) and **both** virtual & standard modes — asserting identical visible row key, pixel offset, active selection, and zero post-interrupt writes across concurrent streaming + prepend + dock resize + modal round-trip, alongside the independent `TwoSidedDepIndex` full-history oracle on late tool results and `hudson.run_end`!
6. **`CommandPalette`, `Questionnaire`, `Toaster` & `DesignTokens`:**
   - `CommandPalette`: `@effect/ui-kit/Dialog` + `Combobox`, ranked async sources, per-source pending/error/retry, cancellation on scope/query change, IME (`keyCode 229`) protection, origin focus return.
   - `Questionnaire`: `@hudson/ui` renders `RadioGroup`/`Checkbox`/`Input` + live error; `@hudson/ui-logic` owns step/draft/validation; **`@hudson/app`** binds submit intent to `@hudson/client/DurableOutbox` (surviving dialog unmount with durable receipt — zero `@hudson/ui → @hudson/client` import!).
   - `Toaster`: Shell-level Effect Service + `@effect/ui-kit/Toaster` (`limit = 2`, `6 s` default, pause on hover/focus, swipe vs button arbitration, live-region urgency).

---

## 4. Complete Cross-Frontend Portability Matrix (HTML · OpenTUI · `[DIR-01]` Retired SwiftUI Note)

All 12 host-neutral contracts in `@hudson/ui-logic/layout` bind cleanly across HTML (`@hudson/ui` + `@effect/ui-kit`) and OpenTUI (`@hudson/ui-tui`). The experimental `@hudson/ui-swift-bridge` column below is retained for historical reference (retired under `[DIR-01]`):

| Host-Neutral Contract (`@hudson/ui-logic/layout`) | HTML (`@hudson/ui` + `@effect/ui-kit`) | OpenTUI (`@hudson/ui-tui`) | Pure SwiftUI (Retired in `[DIR-01]`) |
| --- | --- | --- | --- |
| `ShellLayout` | CSS Grid + measured `mainWidth` (`876/900` hysteresis) + `visualViewport` | Terminal rows/cols pane tree + `SIGWINCH` | `NavigationSplitView` / `NavigationStack` + scene size classes |
| `Sidebar` | Overlay `<=848 px`; single CSS Grid track `208–480 px` `>848 px` + compact `Sheet` | Collapsible tree pane + disclosure keys | Native `List` sidebar + `@FocusState` |
| `SplitPanel` | CSS Grid tracks + pointer-capture `Mount` + `role="separator"` | Quantized cell splits + keyboard steps | `HSplitView`/`VSplitView` (macOS); `.sheet` detents (iOS) |
| `PanelDock` | Connected viewer homes + positioning/visibility (`moveBefore` only if qualified) | Keyed terminal panes (PTY independent of viewport) | Stable Swift `ResourceHandle` owners across tab/detent changes |
| `OverlayStack` | Top-layer `Dialog`/`Popover` + inert + 1 `Back`/`Escape` owner | Z-ordered box stack + modal key routing | `.sheet`/`.popover`/`.alert` + `@FocusState` restore |
| `Drawer` / `CompactDrawer` | `kit/Drawer` for snap/inspector; `Dialog` + 1 Hudson gesture `Mount` for compact | Side/bottom box + expand/close keys | `.presentationDetents` + custom drag gesture where required |
| `MessageScroller` / `ScrollAnchor` | `@effect/ui/Virtualizer` + 1 geometry writer (virtual & standard modes) | Bounded cell window in scrollbox + row-key anchor | `LazyVStack` / measured scroll binding + `ScrollViewReader` |
| `CommandPalette` | `Dialog` + `Combobox` + IME guard | Modal input + ranked result list | `.searchable` sheet / command overlay + shortcuts |
| `Questionnaire` | `RadioGroup`/`Checkbox`/`Input` (bound to durable submit in `@hudson/app`) | Select/input controls + announced error | Native `Form`/`Picker`/`Toggle`/`TextField` |
| `Toaster` | `ToastProvider` + live region + swipe/button arbitration | Status bar region + action/dismiss keys | Accessible banner + VoiceOver announcement |
| `DesignTokens` | Tailwind v4 CSS vars (`DESIGN.md` OKLCH) + static SVG icons | ANSI palette + cell rounding + Unicode glyphs | Swift `Asset`/`Color` + Dynamic Type + reduced motion |
| `ViewerChrome` | Scoped `Mount` for lazy `@pierre/diffs`, `@xterm/xterm`, `pdfjs-dist`, `shiki`, `katex`, `mermaid`, MCP App | Native PTY takeover + plain-text diff/code | Native `WKWebView`/Metal/text viewer via `ResourceHandle` |

---

## 5. Quantified Simplification & Verification Gates (`CR4 H7, M1`)

- **Outgoing Renderer JS (Matched Fresh Vite 8.3.8 Build):** **`619,357 B` (`604.84 KiB`, `469` mapped IDs)** across the 9 UI/React/layout groups, and **`741,105 B` (`723.74 KiB`, `504` mapped IDs)** across the 12-group union including TanStack Router/Query & React Hook Form (separate from React core, `packages/ui`'s `215,915 B`, and retained lazy workers `pierre-worker.js` `10.87 MB`, `pdf-worker.js` `1.27 MB`, `attachment-hash.worker.ts` `5.8 KB`). Net delta is proven only after rebuilding both full closures in Ring 5!
- **Focus Cohort Pilot ([02 Atlas L76](02-shadcn-and-layout-complete-atlas-and-feasibility.md#L76)):** `dialog` (160) + `alert-dialog` (207) + `dropdown-menu` (284) + `context-menu` (251) + `focus-guard-labels` (78) = **`980` LOC** → falsifiable Ring 5 hypothesis targeting **`441–588` LOC** net replacement (charging shared adapters once) with full desktop & phone AT verification.
- **Registry & Reflow Gates:** 30-case `ui-spec/registry.tsx` enumeration fixture + per-engine/per-mode reflow gate + `dock → park → maximise → compact sheet → dock` live iframe/terminal continuity gate!
