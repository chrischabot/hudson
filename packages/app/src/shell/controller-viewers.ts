import type { ViewerBounds, ViewerPlacement } from "@hudson/ui";
import { registerInlineViewerAnchorSink } from "../workspace-views.ts";
import type { ShellControllerRuntime } from "./controller-context.ts";
import { trackControllerPromise } from "./registry.ts";
import type { ShellViewerPlacement } from "./types.ts";

const DEFAULT_INLINE_VIEWER_BOUNDS: ViewerBounds = {
	top: 120,
	left: 300,
	width: 640,
	height: 320,
};

export function createControllerViewers(runtime: ShellControllerRuntime) {
	const {
		controllerId,
		viewerHost,
		connectedViewers,
		inlineAnchorBounds,
		closedViewerIds,
		pdfSubscriptions,
		state,
		notify,
	} = runtime;

	const setHostSlotPlacementMetadata = (viewerId: string, shellPlacement: ShellViewerPlacement) => {
		const slotState = viewerHost?.get(viewerId);
		if (slotState !== undefined) {
			slotState.slotElement.setAttribute("data-shell-placement", shellPlacement);
			if (shellPlacement === "inline") {
				slotState.slotElement.setAttribute("data-inline-anchor", viewerId);
			} else {
				slotState.slotElement.removeAttribute("data-inline-anchor");
			}
		}
	};

	const syncPdfSubscriptions = () => {
		for (const [threadId, subscription] of pdfSubscriptions) {
			const viewer = state.workspace.threads[threadId]?.activeViewer;
			if (viewer?.kind !== "pdf" || viewer.controller !== subscription.controller) {
				subscription.unsubscribe();
				pdfSubscriptions.delete(threadId);
			}
		}
		for (const [threadId, thread] of Object.entries(state.workspace.threads)) {
			const viewer = thread.activeViewer;
			if (
				viewer?.kind !== "pdf" ||
				viewer.controller === undefined ||
				pdfSubscriptions.has(threadId)
			)
				continue;
			const pdf = viewer.controller;
			const unsubscribe = pdf.onPageCountChange((pageCount) => {
				const current = state.workspace.threads[threadId];
				const active = current?.activeViewer;
				if (current === undefined || active?.kind !== "pdf" || active.controller !== pdf) return;
				const page = Math.max(1, Math.min(pageCount || 1, active.page));
				if (pageCount > 0) void pdf.renderPage(page, active.zoom);
				if (active.pageCount === pageCount && active.page === page) return;
				state.workspace = {
					...state.workspace,
					threads: {
						...state.workspace.threads,
						[threadId]: { ...current, activeViewer: { ...active, pageCount, page } },
					},
				};
				notify();
			});
			pdfSubscriptions.set(threadId, { controller: pdf, unsubscribe });
		}
	};

	const syncThreadViewersToHost = () => {
		syncPdfSubscriptions();
		if (viewerHost === undefined) return;
		for (const thread of Object.values(state.workspace.threads)) {
			const activeViewer = thread.activeViewer;
			if (activeViewer !== undefined) {
				if (
					activeViewer.kind === "mcp-app" &&
					activeViewer.controller !== undefined &&
					!closedViewerIds.has(activeViewer.controller.viewerId) &&
					!activeViewer.controller.getStats().disposed
				) {
					const mcpCtrl = activeViewer.controller;
					if (!connectedViewers.has(mcpCtrl.viewerId)) {
						const bounds = inlineAnchorBounds.get(mcpCtrl.viewerId) ?? DEFAULT_INLINE_VIEWER_BOUNDS;
						mcpCtrl.attachToHost(viewerHost, "dock", bounds);
						trackControllerPromise(controllerId, mcpCtrl.connect());
						setHostSlotPlacementMetadata(mcpCtrl.viewerId, "inline");
						connectedViewers.set(mcpCtrl.viewerId, {
							id: mcpCtrl.viewerId,
							kind: "iframe",
							title: activeViewer.title,
							placement: "dock",
							shellPlacement: "inline",
							bounds,
						});
					}
				} else if (
					activeViewer.kind === "terminal" &&
					activeViewer.controller !== undefined &&
					!closedViewerIds.has(activeViewer.controller.viewerId) &&
					!activeViewer.controller.getResourceStats().disposed
				) {
					const termCtrl = activeViewer.controller;
					if (!connectedViewers.has(termCtrl.viewerId)) {
						const bounds =
							inlineAnchorBounds.get(termCtrl.viewerId) ?? DEFAULT_INLINE_VIEWER_BOUNDS;
						termCtrl.attachToHost(viewerHost, "dock", bounds);
						trackControllerPromise(controllerId, termCtrl.init());
						setHostSlotPlacementMetadata(termCtrl.viewerId, "inline");
						connectedViewers.set(termCtrl.viewerId, {
							id: termCtrl.viewerId,
							kind: "terminal",
							title: activeViewer.title,
							placement: "dock",
							shellPlacement: "inline",
							bounds,
						});
					}
				}
			}
			if (thread.mcpAppControllers !== undefined) {
				for (const [key, mcpCtrl] of Object.entries(thread.mcpAppControllers)) {
					if (
						closedViewerIds.has(mcpCtrl.viewerId) ||
						mcpCtrl.getStats().disposed ||
						connectedViewers.has(mcpCtrl.viewerId)
					) {
						continue;
					}
					const bounds = inlineAnchorBounds.get(mcpCtrl.viewerId) ?? DEFAULT_INLINE_VIEWER_BOUNDS;
					mcpCtrl.attachToHost(viewerHost, "dock", bounds);
					void mcpCtrl.connect();
					setHostSlotPlacementMetadata(mcpCtrl.viewerId, "inline");
					connectedViewers.set(mcpCtrl.viewerId, {
						id: mcpCtrl.viewerId,
						kind: "iframe",
						title: key,
						placement: "dock",
						shellPlacement: "inline",
						bounds,
					});
				}
			}
		}
	};

	const unregisterInlineAnchorSink =
		viewerHost !== undefined
			? registerInlineViewerAnchorSink(viewerHost.hostId, (viewerId, bounds) => {
					const desc = connectedViewers.get(viewerId);
					if (bounds !== null) {
						inlineAnchorBounds.set(viewerId, bounds);
						if (desc !== undefined && desc.shellPlacement === "inline") {
							viewerHost.setPlacement(viewerId, "dock", bounds);
							setHostSlotPlacementMetadata(viewerId, "inline");
							connectedViewers.set(viewerId, { ...desc, placement: "dock", bounds });
						}
					} else {
						inlineAnchorBounds.delete(viewerId);
						if (desc !== undefined && desc.shellPlacement === "inline") {
							viewerHost.setPlacement(viewerId, "parked");
							setHostSlotPlacementMetadata(viewerId, "parked");
						}
					}
				})
			: undefined;

	return {
		syncThreadViewersToHost,
		unregisterInlineAnchorSink,
		attachMcpApp: (
			mcpCtrl: Parameters<ReturnType<typeof runtime.getController>["attachMcpApp"]>[0],
			title: string,
			placement: ShellViewerPlacement,
			bounds?: ViewerBounds,
		) => {
			closedViewerIds.delete(mcpCtrl.viewerId);
			const hostPlacement: ViewerPlacement = placement === "inline" ? "dock" : placement;
			const resolvedBounds =
				placement === "inline"
					? (inlineAnchorBounds.get(mcpCtrl.viewerId) ?? bounds ?? DEFAULT_INLINE_VIEWER_BOUNDS)
					: bounds;
			if (viewerHost !== undefined) {
				mcpCtrl.attachToHost(viewerHost, hostPlacement, resolvedBounds);
				setHostSlotPlacementMetadata(mcpCtrl.viewerId, placement);
			}
			connectedViewers.set(mcpCtrl.viewerId, {
				id: mcpCtrl.viewerId,
				kind: "iframe",
				title,
				placement: hostPlacement,
				shellPlacement: placement,
				bounds: resolvedBounds,
			});
			notify();
		},
		attachTerminal: (
			termCtrl: Parameters<ReturnType<typeof runtime.getController>["attachTerminal"]>[0],
			title: string,
			placement: ShellViewerPlacement,
			bounds?: ViewerBounds,
		) => {
			closedViewerIds.delete(termCtrl.viewerId);
			const hostPlacement: ViewerPlacement = placement === "inline" ? "dock" : placement;
			const resolvedBounds =
				placement === "inline"
					? (inlineAnchorBounds.get(termCtrl.viewerId) ?? bounds ?? DEFAULT_INLINE_VIEWER_BOUNDS)
					: bounds;
			if (viewerHost !== undefined) {
				termCtrl.attachToHost(viewerHost, hostPlacement, resolvedBounds);
				setHostSlotPlacementMetadata(termCtrl.viewerId, placement);
			}
			connectedViewers.set(termCtrl.viewerId, {
				id: termCtrl.viewerId,
				kind: "terminal",
				title,
				placement: hostPlacement,
				shellPlacement: placement,
				bounds: resolvedBounds,
			});
			notify();
		},
		setViewerPlacement: (
			viewerId: string,
			placement: ShellViewerPlacement,
			bounds?: ViewerBounds,
		) => {
			const hostPlacement: ViewerPlacement = placement === "inline" ? "dock" : placement;
			const resolvedBounds =
				placement === "inline"
					? (inlineAnchorBounds.get(viewerId) ?? bounds ?? DEFAULT_INLINE_VIEWER_BOUNDS)
					: bounds;
			viewerHost?.setPlacement(viewerId, hostPlacement, resolvedBounds);
			setHostSlotPlacementMetadata(viewerId, placement);
			const prev = connectedViewers.get(viewerId);
			if (prev !== undefined) {
				connectedViewers.set(viewerId, {
					...prev,
					placement: hostPlacement,
					shellPlacement: placement,
					...(resolvedBounds !== undefined ? { bounds: resolvedBounds } : {}),
				});
				notify();
			}
		},
		closeViewer: (viewerId: string) => {
			closedViewerIds.add(viewerId);
			connectedViewers.delete(viewerId);
			inlineAnchorBounds.delete(viewerId);
			const closed = viewerHost?.close(viewerId) ?? false;
			notify();
			return closed;
		},
		setHostSlotPlacementMetadata,
	};
}
