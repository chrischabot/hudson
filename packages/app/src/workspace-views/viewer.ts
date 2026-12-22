import * as Component from "@effect/ui/Component";
import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import type * as View from "@effect/ui/View";
import {
	ArtifactViewer,
	BrowserFrameViewer,
	CodeViewer,
	DiffViewer,
	type DiffViewMode,
	HtmlRenderFrame,
	McpAppViewer,
	PdfViewer,
	TerminalViewer,
} from "@hudson/elements";
import {
	Badge,
	Button,
	ButtonGroup,
	renderIcon,
	type ThemeMode,
	type ViewerBounds,
} from "@hudson/ui";
import type { PanelRegion } from "@hudson/ui-logic";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { ElementsEvent } from "../elements-actions.ts";
import type {
	InlineViewerAnchorSink,
	ThreadViewData,
	ThreadViewerModel,
	WorkspaceViewCallbacks,
} from "./types.ts";

const lazyChunkListeners = new Set<() => void>();
const lazyMods = new Map<string, unknown>();

function loadMod<T>(key: string, loader: () => Promise<T>): T | undefined {
	if (!lazyMods.has(key)) {
		lazyMods.set(key, null);
		void loader().then((mod) => {
			lazyMods.set(key, mod);
			notifyLazyChunkReady();
		});
	}
	return (lazyMods.get(key) as T | null) ?? undefined;
}

export function notifyLazyChunkReady(): void {
	for (const fn of [...lazyChunkListeners]) fn();
}

export function onLazyChunkReady(listener: () => void): () => void {
	lazyChunkListeners.add(listener);
	return () => {
		lazyChunkListeners.delete(listener);
	};
}

export function roomDock<Msg>(
	h: Html.H<Msg>,
	thread: ThreadViewData | undefined,
	theme: ThemeMode,
	callbacks: WorkspaceViewCallbacks<Msg>,
) {
	const regions = (["inspector", "bottom"] as const).filter((region) =>
		thread?.dockScope?.tabs.some((tab) => tab.region === region),
	);
	return regions.length === 0
		? null
		: h.aside.attrs({ "data-slot": "room-dock", "aria-label": "Panels" }).children(
				regions.map((region) =>
					h.section
						.key(region)
						.attrs({
							"data-slot": "room-dock-region",
							"aria-label": region === "bottom" ? "Bottom panel" : "Inspector panel",
						})
						.children(renderDockRegion(h, region, thread, theme, callbacks, h.div)),
				),
			);
}

export function renderDockRegion<Msg>(
	h: Html.H<Msg>,
	region: PanelRegion,
	thread: ThreadViewData | undefined,
	theme: ThemeMode,
	callbacks: WorkspaceViewCallbacks<Msg>,
	fallback: View.Content<Msg, never>,
) {
	const scope = thread?.dockScope;
	const tabs = (scope?.tabs ?? []).filter(
		(tab) => tab.region === region && tab.item !== undefined && thread?.dockItems?.[tab.item],
	);
	if (thread === undefined || tabs.length === 0) return fallback;
	const activeKey = scope?.visible[region] ?? tabs[0]?.key;
	const active = tabs.find((tab) => tab.key === activeKey) ?? tabs[0];
	const item = active?.item !== undefined ? thread.dockItems?.[active.item] : undefined;
	const elements = (event: ElementsEvent) => callbacks.onElements?.(thread.threadId, event);
	return h.div.attrs({ "data-slot": "dock-region", "data-region": region }).children(
		h.div
			.attrs({
				role: "tablist",
				"aria-label": `${region === "bottom" ? "Bottom" : "Inspector"} tabs`,
			})
			.children(
				tabs.map((tab) => {
					const title = (tab.item !== undefined && thread.dockItems?.[tab.item]?.title) || tab.kind;
					return h.button
						.key(tab.key)
						.attrs({
							type: "button",
							role: "tab",
							"data-slot": "dock-tab",
							"data-kind": tab.kind,
							"aria-selected": tab.key === active?.key ? "true" : "false",
						})
						.on("click", () => elements({ _tag: "DockSelect", region, tabKey: tab.key }))
						.children(title);
				}),
				Button(h, {
					variant: "ghost",
					size: "sm",
					icon: "close",
					ariaLabel: "Close tab",
					onPress: elements({ _tag: "DockClose", region }),
				}),
			),
		h.div
			.attrs({ role: "tabpanel", "data-slot": "dock-panel", "data-kind": active?.kind ?? "" })
			.children(
				item === undefined
					? null
					: item.kind === "log"
						? h.pre.attr("data-slot", "dock-log").children(item.text || "No entries.")
						: renderThreadViewer(h, item.viewer, theme, {
								threadId: thread.threadId,
								callbacks,
							}),
			),
	);
}

const inlineViewerAnchorSinks = new Map<string, InlineViewerAnchorSink>();

export function registerInlineViewerAnchorSink(
	hostId: string,
	sink: InlineViewerAnchorSink,
): () => void {
	inlineViewerAnchorSinks.set(hostId, sink);
	return () => {
		if (inlineViewerAnchorSinks.get(hostId) === sink) {
			inlineViewerAnchorSinks.delete(hostId);
		}
	};
}

function measureAnchorBounds(node: HTMLElement): ViewerBounds {
	const rect = node.getBoundingClientRect();
	const width = rect.width > 0 ? Math.round(rect.width) : 640;
	const height = rect.height > 0 ? Math.round(rect.height) : 320;
	const top = rect.width > 0 || rect.height > 0 ? Math.round(rect.top) : 120;
	const left = rect.width > 0 || rect.height > 0 ? Math.round(rect.left) : 300;
	return { top, left, width, height };
}

const InlineViewerAnchorMount = Mount.make(
	"HudsonInlineViewerAnchor",
	{
		args: {
			viewerHostId: Schema.optional(Schema.String),
			viewerId: Schema.String,
		},
	},
	(node: HTMLElement, args, changes) =>
		Effect.gen(function* () {
			let currentHostId = args.viewerHostId;
			let currentViewerId = args.viewerId;

			const report = () => {
				if (currentHostId === undefined) return;
				const sink = inlineViewerAnchorSinks.get(currentHostId);
				sink?.(currentViewerId, measureAnchorBounds(node));
			};

			yield* Effect.acquireRelease(
				Effect.sync(() => {
					report();
					const win = node.ownerDocument.defaultView;
					const ResizeObserverCtor =
						win !== null && typeof win.ResizeObserver === "function"
							? win.ResizeObserver
							: typeof globalThis.ResizeObserver === "function"
								? globalThis.ResizeObserver
								: null;
					let observer: ResizeObserver | null = null;
					if (ResizeObserverCtor !== null) {
						observer = new ResizeObserverCtor(() => {
							report();
						});
						observer.observe(node);
					}
					return () => {
						observer?.disconnect();
						if (currentHostId !== undefined) {
							inlineViewerAnchorSinks.get(currentHostId)?.(currentViewerId, null);
						}
					};
				}),
				(cleanup) => Effect.sync(cleanup),
			);

			yield* Stream.runForEach(changes, (next) =>
				Effect.sync(() => {
					currentHostId = next.viewerHostId;
					currentViewerId = next.viewerId;
					report();
				}),
			);
			return Component.noop;
		}),
);

export function renderThreadViewer<Msg>(
	h: Html.H<Msg>,
	viewer: ThreadViewerModel,
	theme: ThemeMode,
	options?: {
		readonly viewerHostId?: string;
		readonly threadId?: string;
		readonly callbacks?: WorkspaceViewCallbacks<Msg>;
		readonly lightbox?: import("@hudson/elements").ZoomLightboxProps<Msg>;
	},
) {
	const view = renderThreadViewerNode(h, viewer, theme, options);
	if (!options?.lightbox?.open) return view;
	const zoom = loadMod("zoom", () => import("@hudson/elements/zoom-lightbox"));
	return zoom
		? h.div
				.attr("data-slot", "viewer-lightbox-host")
				.children(view, zoom.ZoomLightbox(h, options.lightbox))
		: view;
}

function renderThreadViewerNode<Msg>(
	h: Html.H<Msg>,
	viewer: ThreadViewerModel,
	theme: ThemeMode,
	options?: {
		readonly viewerHostId?: string;
		readonly threadId?: string;
		readonly callbacks?: WorkspaceViewCallbacks<Msg>;
	},
) {
	switch (viewer.kind) {
		case "diff": {
			const threadId = options?.threadId;
			const onModeChange = options?.callbacks?.onDiffModeChange;
			return DiffViewer(h, {
				viewerId: viewer.viewerId,
				fileName: viewer.fileName,
				before: viewer.before,
				after: viewer.after,
				mode: viewer.mode,
				controller: viewer.controller,
				...(threadId !== undefined && onModeChange !== undefined
					? { onChangeMode: (mode: DiffViewMode) => onModeChange(threadId, viewer.viewerId, mode) }
					: {}),
			});
		}
		case "code":
			return CodeViewer(h, {
				code: viewer.code,
				lang: viewer.lang,
				fileName: viewer.fileName,
				theme,
			});
		case "pdf": {
			const pdfBar = loadMod("pdf-toolbar", () => import("@hudson/elements/document-outline"));
			const threadId = options?.threadId;
			const onPageChange = options?.callbacks?.onPdfPageChange;
			const onZoomChange = options?.callbacks?.onPdfZoomChange;
			const pageCount = viewer.controller?.getStats().pageCount ?? 0;
			const page = Math.max(1, Math.min(pageCount || 1, viewer.page));
			const zoom = Math.max(0.25, Math.min(4, viewer.zoom));
			const canCtrl = pageCount > 0 && threadId !== undefined;
			return PdfViewer(h, {
				viewerId: viewer.viewerId,
				title: viewer.title,
				page,
				pageCount,
				zoom,
				controller: viewer.controller,
				...(pdfBar
					? { toolbarSlot: pdfBar.PdfToolbar(h, { isLocal: Boolean(options?.viewerHostId) }) }
					: {}),
				...(canCtrl && onPageChange !== undefined
					? { onPageChange: (p: number) => onPageChange(threadId, viewer.viewerId, p) }
					: {}),
				...(canCtrl && onZoomChange !== undefined
					? { onZoomChange: (z: number) => onZoomChange(threadId, viewer.viewerId, z) }
					: {}),
			});
		}
		case "browser":
			return BrowserFrameViewer(h, {
				viewerId: viewer.viewerId,
				url: viewer.url,
				title: viewer.title,
				connected: viewer.connected,
				controller: viewer.controller,
			});
		case "terminal":
		case "mcp-app": {
			if (options?.viewerHostId === undefined && viewer.controller !== undefined) {
				return viewer.kind === "terminal"
					? TerminalViewer(h, {
							viewerId: viewer.viewerId,
							title: viewer.title,
							ptyId: viewer.ptyId,
							controller: viewer.controller,
							searchQuery: viewer.searchQuery,
						})
					: McpAppViewer(h, {
							viewerId: viewer.viewerId,
							title: viewer.title,
							server: viewer.server,
							controller: viewer.controller,
						});
			}
			const isTerm = viewer.kind === "terminal";
			const onPlacement = options?.callbacks?.onViewerPlacement;
			return h.section
				.attrs({
					"data-slot": isTerm ? "terminal-inline-anchor" : "mcp-app-inline-anchor",
					"data-viewer-id": viewer.viewerId,
					"data-viewer-kind": isTerm ? "terminal" : "iframe",
					...(isTerm ? { "data-pty-id": viewer.ptyId } : { "data-server": viewer.server }),
				})
				.children(
					h.div.attr("data-slot", "inline-viewer-toolbar").children(
						isTerm ? renderIcon(h, "terminal", { size: 14 }) : null,
						h.span.children(viewer.title),
						isTerm ? null : Badge(h, { variant: "outline", children: viewer.server }),
						onPlacement !== undefined
							? ButtonGroup(h, {
									ariaLabel: isTerm ? "Terminal placement" : "MCP app placement",
									children: (
										[
											["dock", "Dock"],
											["maximised", "Maximise"],
											["parked", "Park"],
										] as const
									).map(([p, label]) =>
										Button(h, {
											variant: "ghost",
											size: "sm",
											onPress: onPlacement(viewer.viewerId, p),
											children: label,
										}),
									),
								})
							: null,
					),
					h.div
						.attrs({
							"data-slot": "inline-viewer-slot-anchor",
							"data-viewer-id": viewer.viewerId,
						})
						.style({ minHeight: isTerm ? "240px" : "320px", width: "100%" })
						.onMount(
							InlineViewerAnchorMount({
								viewerHostId: options?.viewerHostId,
								viewerId: viewer.viewerId,
							}),
						),
				);
		}
		case "html-render":
			return HtmlRenderFrame(h, {
				viewerId: viewer.viewerId,
				title: viewer.title,
				html: viewer.html,
				theme,
				height: viewer.height,
				sandboxOrigin: viewer.sandboxOrigin,
				controller: viewer.controller,
			});
		case "artifact":
			return ArtifactViewer(h, {
				viewerId: viewer.viewerId,
				title: viewer.title,
				html: viewer.html,
				theme,
				height: viewer.height,
				revision: viewer.revision,
			});
		case "video": {
			const vp = loadMod("video", () => import("@hudson/elements/video-preview"));
			return vp
				? vp.VideoPreview(h, viewer)
				: h.div.attrs({ "data-slot": "lazy-loading" }).children(`Loading ${viewer.title}...`);
		}
	}
}
