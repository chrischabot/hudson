import * as Component from "@effect/ui/Component";
import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import {
	Badge,
	Button,
	ButtonGroup,
	type ConnectedViewerHostController,
	type ConnectedViewerState,
	Input,
	renderIcon,
	type ThemeMode,
	type ViewerBounds,
	type ViewerPlacement,
} from "@hudson/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
	getCachedHighlightedCode,
	type HighlightedCode,
	highlightCode,
	sanitizeHtml,
} from "./markdown-media.ts";

export interface DisposableWorkerLike {
	readonly terminate: () => void;
}

export interface ResizeObserverLike {
	readonly observe: (target: Element) => void;
	readonly disconnect: () => void;
}

export interface ObjectUrlApi {
	readonly createObjectURL: (blob: Blob) => string;
	readonly revokeObjectURL: (url: string) => void;
}

export interface ViewerResourceStats {
	readonly activeAbortControllers: number;
	readonly activeObservers: number;
	readonly activeListeners: number;
	readonly activeWorkers: number;
	readonly activeObjectUrls: number;
	readonly createdObjectUrls: number;
	readonly revokedObjectUrls: number;
	readonly disposed: boolean;
	readonly disposeCount: number;
}

export interface ViewerResourceTracker {
	readonly trackAbortController: (controller?: AbortController) => AbortController;
	readonly untrackAbortController: (controller: AbortController) => void;
	readonly trackObserver: <T extends ResizeObserverLike>(observer: T) => T;
	readonly trackListener: (
		target: EventTarget,
		type: string,
		listener: EventListenerOrEventListenerObject,
		options?: boolean | AddEventListenerOptions,
	) => () => void;
	readonly trackWorker: <T extends DisposableWorkerLike>(worker: T) => T;
	readonly createObjectUrl: (blob: Blob, api?: ObjectUrlApi) => string;
	readonly revokeObjectUrl: (url: string) => void;
	readonly addCleanup: (cleanup: () => void) => void;
	readonly dispose: () => boolean;
	readonly getStats: () => ViewerResourceStats;
}

const DEFAULT_URL_API: ObjectUrlApi = {
	createObjectURL: (blob: Blob) => URL.createObjectURL(blob),
	revokeObjectURL: (url: string) => URL.revokeObjectURL(url),
};

export function createViewerResourceTracker(): ViewerResourceTracker {
	const abortControllers = new Set<AbortController>();
	const observers = new Set<ResizeObserverLike>();
	const listenerRemovers = new Set<() => void>();
	const workers = new Set<DisposableWorkerLike>();
	const activeUrls = new Map<string, ObjectUrlApi>();
	const cleanups: (() => void)[] = [];
	let createdObjectUrls = 0;
	let revokedObjectUrls = 0;
	let disposed = false;
	let disposeCount = 0;

	const revokeOne = (url: string): void => {
		const api = activeUrls.get(url);
		if (api === undefined) return;
		activeUrls.delete(url);
		revokedObjectUrls += 1;
		try {
			api.revokeObjectURL(url);
		} catch {}
	};

	return {
		trackAbortController: (provided) => {
			const ctrl = provided ?? new AbortController();
			if (disposed) {
				ctrl.abort("disposed");
				return ctrl;
			}
			abortControllers.add(ctrl);
			return ctrl;
		},
		untrackAbortController: (ctrl) => {
			abortControllers.delete(ctrl);
		},
		trackObserver: (observer) => {
			if (disposed) {
				observer.disconnect();
				return observer;
			}
			observers.add(observer);
			return observer;
		},
		trackListener: (target, type, listener, options) => {
			if (disposed) {
				return () => {};
			}
			target.addEventListener(type, listener, options);
			let removed = false;
			const remove = () => {
				if (removed) return;
				removed = true;
				listenerRemovers.delete(remove);
				target.removeEventListener(type, listener, options);
			};
			listenerRemovers.add(remove);
			return remove;
		},
		trackWorker: (worker) => {
			if (disposed) {
				worker.terminate();
				return worker;
			}
			workers.add(worker);
			return worker;
		},
		createObjectUrl: (blob, api = DEFAULT_URL_API) => {
			const url = api.createObjectURL(blob);
			createdObjectUrls += 1;
			if (disposed) {
				revokedObjectUrls += 1;
				try {
					api.revokeObjectURL(url);
				} catch {}
				return url;
			}
			activeUrls.set(url, api);
			return url;
		},
		revokeObjectUrl: (url) => {
			revokeOne(url);
		},
		addCleanup: (cleanup) => {
			if (disposed) {
				cleanup();
				return;
			}
			cleanups.push(cleanup);
		},
		dispose: () => {
			if (disposed) return false;
			disposed = true;
			disposeCount += 1;

			for (const ctrl of Array.from(abortControllers)) {
				abortControllers.delete(ctrl);
				if (!ctrl.signal.aborted) {
					ctrl.abort("disposed");
				}
			}
			for (const obs of Array.from(observers)) {
				observers.delete(obs);
				try {
					obs.disconnect();
				} catch {}
			}
			for (const remove of Array.from(listenerRemovers)) {
				try {
					remove();
				} catch {}
			}
			for (const worker of Array.from(workers)) {
				workers.delete(worker);
				try {
					worker.terminate();
				} catch {}
			}
			for (const url of Array.from(activeUrls.keys())) {
				revokeOne(url);
			}
			while (cleanups.length > 0) {
				const fn = cleanups.pop();
				if (fn !== undefined) {
					try {
						fn();
					} catch {}
				}
			}
			return true;
		},
		getStats: () => ({
			activeAbortControllers: abortControllers.size,
			activeObservers: observers.size,
			activeListeners: listenerRemovers.size,
			activeWorkers: workers.size,
			activeObjectUrls: activeUrls.size,
			createdObjectUrls,
			revokedObjectUrls,
			disposed,
			disposeCount,
		}),
	};
}

export type DiffViewMode = "unified" | "split";
export type DiffLineKind = "context" | "added" | "removed";
export type DiffCommentSide = "old" | "new";

export interface DiffLine {
	readonly kind: DiffLineKind;
	readonly oldLine: number | null;
	readonly newLine: number | null;
	readonly text: string;
}

export interface SplitDiffRow {
	readonly left: DiffLine | null;
	readonly right: DiffLine | null;
}

export interface DiffReviewComment {
	readonly id: string;
	readonly side: DiffCommentSide;
	readonly lineNumber: number;
	readonly author: string;
	readonly body: string;
}

export function diffLines(before: string, after: string): readonly DiffLine[] {
	const a = before.length === 0 ? [] : before.split(/\r?\n/);
	const b = after.length === 0 ? [] : after.split(/\r?\n/);
	const m = a.length;
	const n = b.length;

	if (m * n > 250_000) {
		const fallback: DiffLine[] = [];
		for (let i = 0; i < m; i += 1) {
			fallback.push({ kind: "removed", oldLine: i + 1, newLine: null, text: a[i] ?? "" });
		}
		for (let j = 0; j < n; j += 1) {
			fallback.push({ kind: "added", oldLine: null, newLine: j + 1, text: b[j] ?? "" });
		}
		return fallback;
	}

	const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
	for (let i = m - 1; i >= 0; i -= 1) {
		const row = dp[i];
		const nextRow = dp[i + 1];
		if (row === undefined || nextRow === undefined) continue;
		for (let j = n - 1; j >= 0; j -= 1) {
			if (a[i] === b[j]) {
				row[j] = (nextRow[j + 1] ?? 0) + 1;
			} else {
				row[j] = Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
			}
		}
	}

	const out: DiffLine[] = [];
	let i = 0;
	let j = 0;
	while (i < m && j < n) {
		if (a[i] === b[j]) {
			out.push({ kind: "context", oldLine: i + 1, newLine: j + 1, text: a[i] ?? "" });
			i += 1;
			j += 1;
		} else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
			out.push({ kind: "removed", oldLine: i + 1, newLine: null, text: a[i] ?? "" });
			i += 1;
		} else {
			out.push({ kind: "added", oldLine: null, newLine: j + 1, text: b[j] ?? "" });
			j += 1;
		}
	}
	while (i < m) {
		out.push({ kind: "removed", oldLine: i + 1, newLine: null, text: a[i] ?? "" });
		i += 1;
	}
	while (j < n) {
		out.push({ kind: "added", oldLine: null, newLine: j + 1, text: b[j] ?? "" });
		j += 1;
	}
	return out;
}

export function pairSplitDiffLines(lines: readonly DiffLine[]): readonly SplitDiffRow[] {
	const rows: SplitDiffRow[] = [];
	let i = 0;
	while (i < lines.length) {
		const current = lines[i];
		if (current === undefined) break;
		if (current.kind === "context") {
			rows.push({ left: current, right: current });
			i += 1;
			continue;
		}
		const removed: DiffLine[] = [];
		const added: DiffLine[] = [];
		while (i < lines.length && lines[i]?.kind !== "context") {
			const item = lines[i];
			if (item?.kind === "removed") removed.push(item);
			else if (item?.kind === "added") added.push(item);
			i += 1;
		}
		const maxLen = Math.max(removed.length, added.length);
		for (let k = 0; k < maxLen; k += 1) {
			rows.push({
				left: removed[k] ?? null,
				right: added[k] ?? null,
			});
		}
	}
	return rows;
}

export async function loadPierreDiffs() {
	return import("@pierre/diffs");
}

export interface DiffViewerController {
	readonly viewerId: string;
	readonly mode: () => DiffViewMode;
	readonly setMode: (mode: DiffViewMode) => void;
	readonly getLines: () => readonly DiffLine[];
	readonly getEngine: () => "pierre" | "fallback";
	readonly mount: (container: HTMLElement) => Promise<"pierre" | "fallback">;
	readonly dispose: () => boolean;
	readonly getResourceStats: () => ViewerResourceStats;
}

const diffControllerRegistry = new Map<string, DiffViewerController>();

export function createDiffViewerController(options: {
	readonly viewerId: string;
	readonly fileName: string;
	readonly before: string;
	readonly after: string;
	readonly initialMode?: DiffViewMode | undefined;
	readonly theme?: ThemeMode | undefined;
	readonly loadEngine?: (() => Promise<{ readonly FileDiff?: unknown }>) | undefined;
}): DiffViewerController {
	const tracker = createViewerResourceTracker();
	let currentMode: DiffViewMode = options.initialMode ?? "unified";
	let engine: "pierre" | "fallback" = "fallback";
	let applyMode: ((mode: DiffViewMode) => void) | null = null;
	const computedLines = diffLines(options.before, options.after);

	const controller: DiffViewerController = {
		viewerId: options.viewerId,
		mode: () => currentMode,
		setMode: (mode) => {
			if (currentMode === mode) return;
			currentMode = mode;
			applyMode?.(mode);
		},
		getLines: () => computedLines,
		getEngine: () => engine,
		mount: async (container) => {
			if (tracker.getStats().disposed) return "fallback";
			const abort = tracker.trackAbortController();
			if (typeof globalThis.ResizeObserver === "function") {
				const observer = tracker.trackObserver(new globalThis.ResizeObserver(() => {}));
				observer.observe(container);
			}
			try {
				const mod = await (options.loadEngine ? options.loadEngine() : loadPierreDiffs());
				if (abort.signal.aborted || tracker.getStats().disposed) {
					return "fallback";
				}
				const FileDiffCtor = (
					mod as {
						readonly FileDiff?: new (
							opts: Record<string, unknown>,
						) => {
							readonly render?: (args: Record<string, unknown>) => void;
							readonly cleanUp?: () => void;
							readonly setThemeType?: (theme: ThemeMode) => void;
							readonly setOptions?: (options: Record<string, unknown>) => void;
							readonly rerender?: () => void;
						};
					}
				).FileDiff;
				if (typeof FileDiffCtor === "function" && typeof customElements !== "undefined") {
					const themeElement = container.closest("[data-theme]");
					const theme = (): ThemeMode => {
						const value = themeElement?.getAttribute("data-theme");
						if (value === "light" || value === "dark") return value;
						return (
							options.theme ??
							(container.ownerDocument.defaultView?.matchMedia("(prefers-color-scheme: dark)")
								.matches
								? "dark"
								: "light")
						);
					};
					const instance = new FileDiffCtor({
						diffStyle: currentMode === "split" ? "split" : "unified",
						themeType: theme(),
					});
					tracker.addCleanup(() => {
						try {
							instance.cleanUp?.();
						} catch {}
					});
					if (typeof instance.render === "function") {
						instance.render({
							oldFile: { name: options.fileName, contents: options.before },
							newFile: { name: options.fileName, contents: options.after },
							containerWrapper: container,
						});
						applyMode = (mode) => {
							instance.setOptions?.({ diffStyle: mode, themeType: theme() });
							instance.rerender?.();
						};
						tracker.addCleanup(() => {
							applyMode = null;
						});
						const parent = container.parentElement;
						const fallback = () =>
							parent?.querySelector<HTMLElement>(
								'[data-slot="diff-table-unified"], [data-slot="diff-table-split"]',
							);
						const hideFallback = () => {
							const table = fallback();
							if (table) table.hidden = true;
						};
						hideFallback();
						tracker.addCleanup(() => {
							const table = fallback();
							if (table) table.hidden = false;
						});
						if (parent !== null && typeof MutationObserver === "function") {
							const observer = new MutationObserver(hideFallback);
							observer.observe(parent, { childList: true });
							tracker.trackObserver(observer);
						}
						if (themeElement !== null && typeof MutationObserver === "function") {
							const observer = new MutationObserver(() => instance.setThemeType?.(theme()));
							observer.observe(themeElement, { attributes: true, attributeFilter: ["data-theme"] });
							tracker.trackObserver(observer);
						}
						engine = "pierre";
						return engine;
					}
				}
			} catch {
				container.replaceChildren();
			}
			engine = "fallback";
			return engine;
		},
		dispose: () => {
			diffControllerRegistry.delete(options.viewerId);
			return tracker.dispose();
		},
		getResourceStats: () => tracker.getStats(),
	};

	diffControllerRegistry.set(options.viewerId, controller);
	return controller;
}

export const DiffViewerMount = Mount.make(
	"HudsonDiffViewer",
	{
		args: {
			viewerId: Schema.optional(Schema.String),
			enhance: Schema.Boolean,
			mode: Schema.Literals(["unified", "split"]),
		},
	},
	(node: HTMLElement, args, changes) =>
		Effect.gen(function* () {
			let enhancing = args.enhance;
			yield* Effect.acquireRelease(
				Effect.sync(() => {
					const ctrl =
						args.viewerId !== undefined ? diffControllerRegistry.get(args.viewerId) : undefined;
					ctrl?.setMode(args.mode);
					if (ctrl !== undefined && args.enhance) {
						void ctrl.mount(node);
					}
					return ctrl;
				}),
				(ctrl) =>
					Effect.sync(() => {
						ctrl?.dispose();
					}),
			);
			yield* Stream.runForEach(changes, (next) =>
				Effect.sync(() => {
					const ctrl =
						next.viewerId !== undefined ? diffControllerRegistry.get(next.viewerId) : undefined;
					if (enhancing && !next.enhance) {
						ctrl?.dispose();
						enhancing = false;
					}
					ctrl?.setMode(next.mode);
				}),
			);
			return Component.noop;
		}),
);

export interface DiffViewerProps<Msg> {
	readonly viewerId: string;
	readonly fileName: string;
	readonly before: string;
	readonly after: string;
	readonly mode?: DiffViewMode | undefined;
	readonly comments?: readonly DiffReviewComment[] | undefined;
	readonly controller?: DiffViewerController | undefined;
	readonly onChangeMode?: ((mode: DiffViewMode) => Msg) | undefined;
	readonly onAddComment?: ((side: DiffCommentSide, lineNumber: number) => Msg) | undefined;
	readonly className?: string | undefined;
}

export function DiffViewer<Msg>(h: Html.H<Msg>, props: DiffViewerProps<Msg>) {
	const mode = props.mode ?? "unified";
	const lines = diffLines(props.before, props.after);
	const comments = props.comments ?? [];
	const commentMap = new Map<string, DiffReviewComment[]>();
	for (const comment of comments) {
		const key = `${comment.side}:${comment.lineNumber}`;
		const list = commentMap.get(key) ?? [];
		list.push(comment);
		commentMap.set(key, list);
	}

	const splitRows = mode === "split" ? pairSplitDiffLines(lines) : [];
	const splitCell = (line: DiffLine | null, side: DiffCommentSide) => {
		const lineNumber = line === null ? null : side === "old" ? line.oldLine : line.newLine;
		const lineComments = lineNumber === null ? [] : (commentMap.get(`${side}:${lineNumber}`) ?? []);
		return h.td
			.attrs({
				"data-slot": side === "old" ? "diff-split-left" : "diff-split-right",
				"data-diff-kind": line?.kind ?? "empty",
			})
			.children(
				lineNumber !== null && props.onAddComment !== undefined
					? Button(h, {
							variant: "ghost",
							size: "sm",
							icon: "plus",
							ariaLabel: `Comment on ${side} line ${lineNumber}`,
							onPress: props.onAddComment(side, lineNumber),
						})
					: null,
				line !== null ? h.pre.children(`${lineNumber ?? ""} ${line.text}`) : null,
				lineComments.map((comment) =>
					h.div
						.key(comment.id)
						.attrs({
							"data-slot": "diff-review-comment",
							"data-comment-side": side,
							"data-comment-line": String(lineNumber),
						})
						.children(h.strong.children(`${comment.author}: `), comment.body),
				),
			);
	};

	return h.section
		.class("hudson-diff-viewer", props.className)
		.attrs({
			"data-slot": "diff-viewer",
			"data-viewer-id": props.viewerId,
			"data-diff-mode": mode,
		})
		.children(
			h.div.attr("data-slot", "diff-toolbar").children(
				h.span.attr("data-slot", "diff-filename").children(props.fileName),
				ButtonGroup(h, {
					ariaLabel: "Diff view mode",
					children: [
						Button(h, {
							variant: mode === "unified" ? "default" : "ghost",
							size: "sm",
							disabled: props.onChangeMode === undefined,
							onPress: props.onChangeMode?.("unified"),
							children: "Unified",
						}).attr("aria-pressed", mode === "unified" ? "true" : "false"),
						Button(h, {
							variant: mode === "split" ? "default" : "ghost",
							size: "sm",
							disabled: props.onChangeMode === undefined,
							onPress: props.onChangeMode?.("split"),
							children: "Split",
						}).attr("aria-pressed", mode === "split" ? "true" : "false"),
					],
				}),
			),
			h.div.attr("data-slot", "diff-engine-mount").onMount(
				DiffViewerMount({
					viewerId: props.controller?.viewerId,
					enhance: comments.length === 0 && props.onAddComment === undefined,
					mode,
				}),
			),
			mode === "unified"
				? h.table.attr("data-slot", "diff-table-unified").children(
						h.tbody.children(
							lines.flatMap((line, idx) => {
								const side: DiffCommentSide = line.kind === "removed" ? "old" : "new";
								const lineNum = side === "old" ? line.oldLine : line.newLine;
								const lineComments =
									lineNum !== null ? (commentMap.get(`${side}:${lineNum}`) ?? []) : [];
								const row = h.tr
									.key(`diff-u-${idx}`)
									.attrs({
										"data-slot": "diff-line",
										"data-diff-kind": line.kind,
									})
									.children(
										h.td
											.attr("data-slot", "diff-gutter-old")
											.children(line.oldLine !== null ? String(line.oldLine) : ""),
										h.td
											.attr("data-slot", "diff-gutter-new")
											.children(line.newLine !== null ? String(line.newLine) : ""),
										h.td.attr("data-slot", "diff-anchor").children(
											lineNum !== null && props.onAddComment !== undefined
												? Button(h, {
														variant: "ghost",
														size: "sm",
														icon: "plus",
														ariaLabel: `Comment on ${side} line ${lineNum}`,
														onPress: props.onAddComment(side, lineNum),
													})
												: null,
										),
										h.td
											.attr("data-slot", "diff-code")
											.children(
												h.pre.children(
													`${line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "}${line.text}`,
												),
											),
									);
								if (lineComments.length === 0) return [row];
								return [
									row,
									h.tr
										.key(`diff-u-c-${idx}`)
										.attr("data-slot", "diff-comment-row")
										.children(
											h.td.attr("colspan", "4").children(
												lineComments.map((c) =>
													h.div
														.key(c.id)
														.attrs({
															"data-slot": "diff-review-comment",
															"data-comment-side": c.side,
															"data-comment-line": String(c.lineNumber),
														})
														.children(h.strong.children(`${c.author}: `), c.body),
												),
											),
										),
								];
							}),
						),
					)
				: h.table
						.attr("data-slot", "diff-table-split")
						.children(
							h.tbody.children(
								splitRows.map((pair, idx) =>
									h.tr
										.key(`diff-s-${idx}`)
										.attr("data-slot", "diff-split-row")
										.children(splitCell(pair.left, "old"), splitCell(pair.right, "new")),
								),
							),
						),
		);
}

export type TerminalRendererKind = "webgl" | "dom";

export interface XtermInstanceLike {
	readonly open: (parent: HTMLElement) => void;
	readonly write: (data: string | Uint8Array) => void;
	readonly loadAddon: (addon: unknown) => void;
	readonly onData: (listener: (data: string) => void) => { readonly dispose: () => void };
	readonly dispose: () => void;
}

export interface XtermWebglAddonLike {
	readonly onContextLoss?: (listener: () => void) => { readonly dispose: () => void };
	readonly dispose: () => void;
}

export interface XtermFitAddonLike {
	readonly fit: () => void;
	readonly dispose?: () => void;
}

export interface XtermSearchAddonLike {
	readonly findNext: (term: string) => boolean;
	readonly dispose?: () => void;
}

export interface XtermLoaderBundle {
	readonly createTerminal: () => XtermInstanceLike;
	readonly createFitAddon: () => XtermFitAddonLike;
	readonly createSearchAddon: () => XtermSearchAddonLike;
	readonly createWebLinksAddon: () => unknown;
	readonly createWebglAddon: () => XtermWebglAddonLike;
}

export async function loadXtermBundle(): Promise<XtermLoaderBundle> {
	const [xtermMod, fitMod, searchMod, linksMod, webglMod] = await Promise.all([
		import("@xterm/xterm"),
		import("@xterm/addon-fit"),
		import("@xterm/addon-search"),
		import("@xterm/addon-web-links"),
		import("@xterm/addon-webgl"),
	]);
	return {
		createTerminal: () => new xtermMod.Terminal() as XtermInstanceLike,
		createFitAddon: () => new fitMod.FitAddon(),
		createSearchAddon: () => new searchMod.SearchAddon(),
		createWebLinksAddon: () => new linksMod.WebLinksAddon(),
		createWebglAddon: () => new webglMod.WebglAddon(),
	};
}

export interface TerminalViewerController {
	readonly viewerId: string;
	readonly ptyId: string;
	readonly element: HTMLElement;
	readonly init: () => Promise<TerminalRendererKind>;
	readonly attachToHost: (
		host: ConnectedViewerHostController,
		placement: ViewerPlacement,
		bounds?: ViewerBounds,
	) => ConnectedViewerState;
	readonly write: (data: string | Uint8Array) => void;
	readonly sendInput: (data: string) => void;
	readonly onInput: (listener: (data: string) => void) => () => void;
	readonly getScrollback: () => readonly string[];
	readonly getRendererKind: () => TerminalRendererKind;
	readonly getWebglFallbackReason: () => string | null;
	readonly getInitCount: () => number;
	readonly search: (query: string) => boolean;
	readonly triggerWebglContextLossForRecovery: () => void;
	readonly dispose: () => boolean;
	readonly getResourceStats: () => ViewerResourceStats;
}

const terminalControllerRegistry = new Map<string, TerminalViewerController>();

export function createTerminalViewerController(options: {
	readonly viewerId: string;
	readonly ptyId: string;
	readonly rootDocument?: Document | undefined;
	readonly maxScrollbackLines?: number | undefined;
	readonly enableWebgl?: boolean | undefined;
	readonly loadBundle?: (() => Promise<XtermLoaderBundle>) | undefined;
}): TerminalViewerController {
	const doc = options.rootDocument ?? document;
	const maxScrollbackLines = Math.max(100, options.maxScrollbackLines ?? 5000);
	const tracker = createViewerResourceTracker();
	const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

	const element = doc.createElement("div");
	element.setAttribute("data-slot", "terminal-host-surface");
	element.setAttribute("data-viewer-id", options.viewerId);
	element.setAttribute("data-pty-id", options.ptyId);

	const scrollback: string[] = [];
	let partialLine = "";
	const pendingPreInitWrites: (string | Uint8Array)[] = [];
	const inputListeners = new Set<(data: string) => void>();
	let xterm: XtermInstanceLike | null = null;
	let fitAddon: XtermFitAddonLike | null = null;
	let searchAddon: XtermSearchAddonLike | null = null;
	let webglAddon: XtermWebglAddonLike | null = null;
	let rendererKind: TerminalRendererKind = "dom";
	let webglFallbackReason: string | null = null;
	let initCount = 0;
	let initPromise: Promise<TerminalRendererKind> | null = null;

	const appendScrollback = (text: string) => {
		if (text.length === 0) return;
		const combined = partialLine + text;
		const parts = combined.split(/\r?\n/);
		for (let i = 0; i < parts.length - 1; i += 1) {
			scrollback.push(parts[i] ?? "");
		}
		partialLine = parts[parts.length - 1] ?? "";
		if (scrollback.length > maxScrollbackLines) {
			scrollback.splice(0, scrollback.length - maxScrollbackLines);
		}
		const lineCount = scrollback.length + (partialLine.length > 0 ? 1 : 0);
		element.setAttribute("data-scrollback-lines", String(lineCount));
	};

	const fallbackToDom = (reason: string) => {
		if (webglAddon !== null) {
			try {
				webglAddon.dispose();
			} catch {}
			webglAddon = null;
		}
		rendererKind = "dom";
		webglFallbackReason = reason;
		element.setAttribute("data-renderer", "dom");
	};

	const controller: TerminalViewerController = {
		viewerId: options.viewerId,
		ptyId: options.ptyId,
		element,
		init: () => {
			if (initPromise !== null) return initPromise;
			initPromise = (async () => {
				if (tracker.getStats().disposed) return "dom";
				initCount += 1;
				try {
					const [bundle, styles] = await Promise.all([
						options.loadBundle ? options.loadBundle() : loadXtermBundle(),
						// @ts-expect-error xterm ships this CSS asset without a TypeScript declaration.
						import("@xterm/xterm/css/xterm.css", { with: { type: "text" } }),
					]);
					if (tracker.getStats().disposed) return "dom";
					const style = doc.createElement("style");
					style.textContent = styles.default;
					element.append(style);
					tracker.addCleanup(() => style.remove());
					const term = bundle.createTerminal();
					const fit = bundle.createFitAddon();
					const search = bundle.createSearchAddon();
					const links = bundle.createWebLinksAddon();
					term.loadAddon(fit);
					term.loadAddon(search);
					term.loadAddon(links);
					term.open(element);
					const dataDisp = term.onData((data) => {
						for (const listener of inputListeners) {
							listener(data);
						}
					});
					xterm = term;
					fitAddon = fit;
					searchAddon = search;
					tracker.addCleanup(() => {
						dataDisp.dispose();
						if (webglAddon !== null) {
							try {
								webglAddon.dispose();
							} catch {}
							webglAddon = null;
						}
						const dprMonitor = (
							term as {
								readonly _core?: {
									readonly _coreBrowserService?: {
										readonly _screenDprMonitor?: { readonly dispose?: () => void };
									};
								};
							}
						)._core?._coreBrowserService?._screenDprMonitor;
						try {
							dprMonitor?.dispose?.();
						} catch {}
						term.dispose();
						xterm = null;
						fitAddon = null;
						searchAddon = null;
					});

					if (pendingPreInitWrites.length > 0) {
						for (const chunk of pendingPreInitWrites) {
							term.write(chunk);
						}
						pendingPreInitWrites.length = 0;
					}

					if (options.enableWebgl !== false) {
						try {
							const gl = bundle.createWebglAddon();
							term.loadAddon(gl);
							webglAddon = gl;
							rendererKind = "webgl";
							element.setAttribute("data-renderer", "webgl");
							const lossDisp = gl.onContextLoss?.(() => {
								fallbackToDom("webgl-context-lost");
							});
							if (lossDisp !== undefined) {
								tracker.addCleanup(() => lossDisp.dispose());
							}
						} catch (err) {
							fallbackToDom(err instanceof Error ? err.message : "webgl-unavailable");
						}
					} else {
						fallbackToDom("webgl-disabled");
					}

					if (typeof globalThis.ResizeObserver === "function") {
						const observer = tracker.trackObserver(
							new globalThis.ResizeObserver(() => {
								try {
									fitAddon?.fit();
								} catch {}
							}),
						);
						observer.observe(element);
					}
					return rendererKind;
				} catch (err) {
					fallbackToDom(err instanceof Error ? err.message : "xterm-unavailable");
					return rendererKind;
				}
			})();
			return initPromise;
		},
		attachToHost: (host, placement, bounds) =>
			host.mount({
				id: options.viewerId,
				kind: "terminal",
				element,
				placement,
				bounds,
				onDispose: () => {
					controller.dispose();
				},
			}),
		write: (data) => {
			if (tracker.getStats().disposed) return;
			const text = typeof data === "string" ? data : utf8Decoder.decode(data, { stream: true });
			appendScrollback(text);
			if (xterm !== null) {
				xterm.write(data);
			} else {
				pendingPreInitWrites.push(typeof data === "string" ? data : data.slice());
			}
		},
		sendInput: (data) => {
			for (const listener of inputListeners) {
				listener(data);
			}
		},
		onInput: (listener) => {
			inputListeners.add(listener);
			return () => {
				inputListeners.delete(listener);
			};
		},
		getScrollback: () => (partialLine.length > 0 ? [...scrollback, partialLine] : [...scrollback]),
		getRendererKind: () => rendererKind,
		getWebglFallbackReason: () => webglFallbackReason,
		getInitCount: () => initCount,
		search: (query) => {
			if (searchAddon !== null) {
				return searchAddon.findNext(query);
			}
			const q = query.toLowerCase();
			return (
				scrollback.some((line) => line.toLowerCase().includes(q)) ||
				partialLine.toLowerCase().includes(q)
			);
		},
		triggerWebglContextLossForRecovery: () => {
			fallbackToDom("webgl-context-lost");
		},
		dispose: () => {
			terminalControllerRegistry.delete(options.viewerId);
			inputListeners.clear();
			pendingPreInitWrites.length = 0;
			return tracker.dispose();
		},
		getResourceStats: () => tracker.getStats(),
	};

	terminalControllerRegistry.set(options.viewerId, controller);
	return controller;
}

export const TerminalViewerMount = Mount.make(
	"HudsonTerminalViewer",
	{
		args: {
			viewerId: Schema.optional(Schema.String),
		},
	},
	(node: HTMLElement, args, changes) =>
		Effect.gen(function* () {
			yield* Effect.acquireRelease(
				Effect.sync(() => {
					const ctrl =
						args.viewerId !== undefined ? terminalControllerRegistry.get(args.viewerId) : undefined;
					if (ctrl !== undefined) {
						if (!ctrl.element.isConnected) {
							node.appendChild(ctrl.element);
						}
						void ctrl.init();
					}
					return ctrl;
				}),
				(ctrl) =>
					Effect.sync(() => {
						if (ctrl !== undefined && ctrl.element.parentElement === node) {
							node.removeChild(ctrl.element);
							ctrl.dispose();
						}
					}),
			);
			yield* Stream.runDrain(changes);
			return Component.noop;
		}),
);

export interface TerminalViewerProps<Msg> {
	readonly viewerId: string;
	readonly title: string;
	readonly ptyId: string;
	readonly controller?: TerminalViewerController | undefined;
	readonly searchQuery?: string | undefined;
	readonly onSearchChange?: ((query: string) => Msg) | undefined;
	readonly className?: string | undefined;
}

export function TerminalViewer<Msg>(h: Html.H<Msg>, props: TerminalViewerProps<Msg>) {
	return h.section
		.class("hudson-terminal-viewer", props.className)
		.attrs({
			"data-slot": "terminal-viewer",
			"data-viewer-id": props.viewerId,
			"data-pty-id": props.ptyId,
		})
		.children(
			h.div.attr("data-slot", "terminal-toolbar").children(
				renderIcon(h, "terminal", { size: 14 }),
				h.span.children(props.title),
				props.onSearchChange !== undefined
					? Input(h, {
							type: "search",
							value: props.searchQuery ?? "",
							placeholder: "Search terminal…",
							ariaLabel: "Search terminal output",
							onUpdate: props.onSearchChange,
						})
					: null,
			),
			h.div
				.attr("data-slot", "terminal-viewport")
				.onMount(TerminalViewerMount({ viewerId: props.controller?.viewerId })),
		);
}

export interface PdfRenderTaskLike {
	readonly promise: Promise<void>;
	readonly cancel: () => void;
}

export interface PdfPageLike {
	readonly getViewport: (params: { readonly scale: number }) => {
		readonly width: number;
		readonly height: number;
	};
	readonly render: (params: {
		readonly canvasContext: CanvasRenderingContext2D | null;
		readonly viewport: { readonly width: number; readonly height: number };
		readonly signal?: AbortSignal | undefined;
	}) => PdfRenderTaskLike;
}

export interface PdfDocumentLike {
	readonly numPages: number;
	readonly getPage: (pageNumber: number) => Promise<PdfPageLike>;
	readonly destroy?: () => Promise<void> | void;
}

type PdfJsModule = typeof import("pdfjs-dist");

let pdfJsDefaultInitPromise: Promise<PdfJsModule> | null = null;
const pdfJsExplicitInitPromises = new Map<string, Promise<PdfJsModule>>();

function resolveDefaultPdfWorkerSrc(): string {
	return typeof import.meta.url === "string" &&
		(import.meta.url.startsWith("http://") || import.meta.url.startsWith("https://"))
		? new URL("./pdf.worker.mjs", import.meta.url).toString()
		: "pdfjs-dist/build/pdf.worker.mjs";
}

async function ensurePdfWorkerReady(workerSrc: string): Promise<void> {
	if ("pdfjsWorker" in globalThis) return;
	const workerAvailable =
		typeof globalThis.Worker === "function" &&
		typeof globalThis.fetch === "function" &&
		(workerSrc.startsWith("http://") || workerSrc.startsWith("https://")) &&
		(await globalThis
			.fetch(workerSrc, { method: "HEAD" })
			.then((res) => res.ok)
			.catch(() => false));
	if (!workerAvailable && !("pdfjsWorker" in globalThis)) {
		try {
			// @ts-expect-error pdfjs-dist ships untyped worker bundle
			const workerMod = (await import("pdfjs-dist/build/pdf.worker.mjs")) as {
				readonly WorkerMessageHandler?: unknown;
			};
			if (workerMod.WorkerMessageHandler !== undefined && !("pdfjsWorker" in globalThis)) {
				Object.assign(globalThis, {
					pdfjsWorker: { WorkerMessageHandler: workerMod.WorkerMessageHandler },
				});
			}
		} catch {}
	}
}

const pdfEngine = (): Promise<PdfJsModule> =>
	typeof process !== "undefined" && process.versions?.node
		? import("pdfjs-dist/legacy/build/pdf.mjs")
		: import("pdfjs-dist");

export async function loadPdfJs(options?: { readonly workerSrc?: string | undefined }) {
	const src = options?.workerSrc?.trim();
	if (src) {
		const cached = pdfJsExplicitInitPromises.get(src);
		if (cached) {
			const engine = await cached;
			if (engine.GlobalWorkerOptions.workerSrc === src) return engine;
			const newer = pdfJsExplicitInitPromises.get(src);
			if (newer && newer !== cached) return newer;
		}
		const pending = (async () => {
			await pdfJsDefaultInitPromise?.catch(() => undefined);
			const engine = await pdfEngine();
			await ensurePdfWorkerReady(src);
			engine.GlobalWorkerOptions.workerSrc = src;
			return engine;
		})();
		pdfJsExplicitInitPromises.set(src, pending);
		try {
			return await pending;
		} catch (err) {
			if (pdfJsExplicitInitPromises.get(src) === pending) pdfJsExplicitInitPromises.delete(src);
			throw err;
		}
	}
	const current = pdfJsDefaultInitPromise;
	if (current) {
		const engine = await current;
		if (engine.GlobalWorkerOptions.workerSrc) return engine;
		if (pdfJsDefaultInitPromise && pdfJsDefaultInitPromise !== current)
			return pdfJsDefaultInitPromise;
	}
	const pending = (async () => {
		const engine = await pdfEngine();
		if (engine.GlobalWorkerOptions.workerSrc) return engine;
		const defaultWorkerSrc = resolveDefaultPdfWorkerSrc();
		await ensurePdfWorkerReady(defaultWorkerSrc);
		engine.GlobalWorkerOptions.workerSrc = defaultWorkerSrc;
		return engine;
	})();
	pdfJsDefaultInitPromise = pending;
	try {
		return await pending;
	} catch (err) {
		if (pdfJsDefaultInitPromise === pending) pdfJsDefaultInitPromise = null;
		throw err;
	}
}

export interface PdfRenderStats {
	readonly currentPage: number;
	readonly currentZoom: number;
	readonly pageCount: number;
	readonly startedRenders: number;
	readonly completedRenders: number;
	readonly abortedRenders: number;
	readonly committedHistory: readonly { readonly page: number; readonly zoom: number }[];
}

export interface PdfViewerController {
	readonly rendered: Promise<boolean>;
	readonly viewerId: string;
	readonly setDocument: (doc: PdfDocumentLike) => void;
	readonly onPageCountChange: (listener: (pageCount: number) => void) => () => void;
	readonly loadFromBytes: (bytes: Uint8Array) => Promise<number>;
	readonly renderPage: (
		page: number,
		zoom?: number,
		canvas?: HTMLCanvasElement | null,
	) => Promise<boolean>;
	readonly setPage: (page: number) => Promise<boolean>;
	readonly setZoom: (zoom: number) => Promise<boolean>;
	readonly cancelActiveRender: () => void;
	readonly getStats: () => PdfRenderStats;
	readonly dispose: () => boolean;
	readonly getResourceStats: () => ViewerResourceStats;
}

const pdfControllerRegistry = new Map<string, PdfViewerController>();

export function createPdfViewerController(options: {
	readonly viewerId: string;
	readonly initialPage?: number | undefined;
	readonly initialZoom?: number | undefined;
	readonly maxDpr?: number | undefined;
	readonly canvas?: HTMLCanvasElement | null | undefined;
	readonly workerSrc?: string | undefined;
}): PdfViewerController {
	const tracker = createViewerResourceTracker();
	const maxDpr = Math.min(2, Math.max(1, options.maxDpr ?? 2));
	let pdfDoc: PdfDocumentLike | null = null;
	let canvasEl: HTMLCanvasElement | null = options.canvas ?? null;
	let currentPage = Math.max(1, options.initialPage ?? 1);
	let currentZoom = Math.max(0.25, options.initialZoom ?? 1);
	let renderGeneration = 0;
	let activeAbort: AbortController | null = null;
	let activeTask: PdfRenderTaskLike | null = null;
	let startedRenders = 0;
	let completedRenders = 0;
	let abortedRenders = 0;
	const pageCountListeners = new Set<(pageCount: number) => void>();
	const notifyPageCount = () => {
		for (const listener of pageCountListeners) {
			try {
				listener(pdfDoc?.numPages ?? 0);
			} catch {}
		}
	};
	const committedHistory: { readonly page: number; readonly zoom: number }[] = [];

	const cancelActive = () => {
		if (activeAbort !== null && !activeAbort.signal.aborted) {
			activeAbort.abort("superseded");
			tracker.untrackAbortController(activeAbort);
			abortedRenders += 1;
		}
		activeAbort = null;
		if (activeTask !== null) {
			const task = activeTask;
			activeTask = null;
			try {
				task.cancel();
			} catch {}
		}
	};

	const renderPageImpl = async (
		page: number,
		zoom = currentZoom,
		canvas?: HTMLCanvasElement | null,
	): Promise<boolean> => {
		if (tracker.getStats().disposed) return false;
		if (canvas !== undefined) canvasEl = canvas;
		const boundedPage =
			pdfDoc !== null
				? Math.max(1, Math.min(pdfDoc.numPages, Math.trunc(page)))
				: Math.max(1, Math.trunc(page));
		const boundedZoom = Math.max(0.25, Math.min(4, zoom));
		currentPage = boundedPage;
		currentZoom = boundedZoom;

		cancelActive();
		if (pdfDoc === null) return false;

		const generation = ++renderGeneration;
		const abort = tracker.trackAbortController();
		activeAbort = abort;
		startedRenders += 1;

		try {
			const pageObj = await pdfDoc.getPage(boundedPage);
			if (abort.signal.aborted || generation !== renderGeneration || tracker.getStats().disposed) {
				return false;
			}
			const dpr = Math.min(
				maxDpr,
				typeof globalThis.devicePixelRatio === "number" ? globalThis.devicePixelRatio : 1,
			);
			const viewport = pageObj.getViewport({ scale: boundedZoom * dpr });
			if (canvasEl !== null) {
				canvasEl.width = Math.ceil(viewport.width);
				canvasEl.height = Math.ceil(viewport.height);
				canvasEl.style.width = `${viewport.width / dpr}px`;
				canvasEl.style.height = `${viewport.height / dpr}px`;
			}
			const ctx = canvasEl?.getContext?.("2d") ?? null;
			const task = pageObj.render({
				canvasContext: ctx,
				viewport,
				signal: abort.signal,
			});
			activeTask = task;
			await task.promise;
			if (abort.signal.aborted || generation !== renderGeneration || tracker.getStats().disposed) {
				return false;
			}
			if (activeTask === task) activeTask = null;
			if (activeAbort === abort) {
				tracker.untrackAbortController(abort);
				activeAbort = null;
			}
			completedRenders += 1;
			committedHistory.push({ page: boundedPage, zoom: boundedZoom });
			return true;
		} catch {
			return false;
		}
	};

	let rendered = Promise.resolve(false);
	const renderPage: PdfViewerController["renderPage"] = (...args) => {
		rendered = renderPageImpl(...args);
		return rendered;
	};
	const controller: PdfViewerController = {
		get rendered() {
			return rendered;
		},
		viewerId: options.viewerId,
		setDocument: (doc) => {
			if (pdfDoc !== null && pdfDoc !== doc) {
				try {
					void pdfDoc.destroy?.();
				} catch {}
			}
			pdfDoc = doc;
			notifyPageCount();
		},
		onPageCountChange: (listener) => {
			if (tracker.getStats().disposed) return () => {};
			pageCountListeners.add(listener);
			listener(pdfDoc?.numPages ?? 0);
			return () => {
				pageCountListeners.delete(listener);
			};
		},
		loadFromBytes: async (bytes) => {
			const pdfjs = await loadPdfJs({ workerSrc: options.workerSrc });
			if (tracker.getStats().disposed) return 0;
			const loadingTask = pdfjs.getDocument({ data: bytes.slice() });
			const loaded = (await loadingTask.promise) as unknown as PdfDocumentLike;
			if (tracker.getStats().disposed) {
				try {
					await loaded.destroy?.();
				} catch {}
				return 0;
			}
			pdfDoc = loaded;
			notifyPageCount();
			return loaded.numPages;
		},
		renderPage,
		setPage: (page) => renderPage(page, currentZoom),
		setZoom: (zoom) => renderPage(currentPage, zoom),
		cancelActiveRender: cancelActive,
		getStats: () => ({
			currentPage,
			currentZoom,
			pageCount: pdfDoc?.numPages ?? 0,
			startedRenders,
			completedRenders,
			abortedRenders,
			committedHistory: [...committedHistory],
		}),
		dispose: () => {
			pdfControllerRegistry.delete(options.viewerId);
			cancelActive();
			const docToDestroy = pdfDoc;
			pdfDoc = null;
			pageCountListeners.clear();
			if (docToDestroy !== null) {
				try {
					void docToDestroy.destroy?.();
				} catch {}
			}
			return tracker.dispose();
		},
		getResourceStats: () => tracker.getStats(),
	};

	pdfControllerRegistry.set(options.viewerId, controller);
	return controller;
}

export const PdfViewerMount = Mount.make(
	"HudsonPdfViewer",
	{
		args: {
			viewerId: Schema.optional(Schema.String),
			page: Schema.Number,
			zoom: Schema.Number,
		},
	},
	(node: HTMLCanvasElement, args, changes) =>
		Effect.gen(function* () {
			const ctrl =
				args.viewerId !== undefined ? pdfControllerRegistry.get(args.viewerId) : undefined;
			yield* Effect.acquireRelease(
				Effect.sync(() => {
					if (ctrl !== undefined) {
						void ctrl.renderPage(args.page, args.zoom, node);
					}
					return ctrl;
				}),
				(active) =>
					Effect.sync(() => {
						active?.dispose();
					}),
			);
			yield* Stream.runForEach(changes, (next) =>
				Effect.sync(() => {
					if (ctrl !== undefined) {
						void ctrl.renderPage(next.page, next.zoom, node);
					}
				}),
			);
			return Component.noop;
		}),
);

export interface PdfViewerProps<Msg> {
	readonly viewerId: string;
	readonly title: string;
	readonly page: number;
	readonly pageCount: number;
	readonly zoom: number;
	readonly controller?: PdfViewerController | undefined;
	readonly onPageChange?: ((page: number) => Msg) | undefined;
	readonly onZoomChange?: ((zoom: number) => Msg) | undefined;
	readonly className?: string | undefined;
}

export function PdfViewer<Msg>(h: Html.H<Msg>, props: PdfViewerProps<Msg>) {
	return h.section
		.class("hudson-pdf-viewer", props.className)
		.attrs({
			"data-slot": "pdf-viewer",
			"data-viewer-id": props.viewerId,
			"data-page": String(props.page),
			"data-zoom": String(props.zoom),
		})
		.children(
			h.div.attr("data-slot", "pdf-toolbar").children(
				h.span.attr("data-slot", "pdf-title").children(props.title),
				ButtonGroup(h, {
					ariaLabel: "PDF page navigation",
					children: [
						Button(h, {
							variant: "ghost",
							size: "sm",
							icon: "chevron-left",
							disabled: props.pageCount <= 0 || props.onPageChange === undefined || props.page <= 1,
							ariaLabel: "Previous page",
							onPress: props.onPageChange?.(Math.max(1, props.page - 1)),
						}),
						h.span
							.attr("data-slot", "pdf-page-indicator")
							.children(props.pageCount > 0 ? `${props.page} / ${props.pageCount}` : "No pages"),
						Button(h, {
							variant: "ghost",
							size: "sm",
							icon: "chevron-right",
							disabled:
								props.pageCount <= 0 ||
								props.onPageChange === undefined ||
								props.page >= props.pageCount,
							ariaLabel: "Next page",
							onPress: props.onPageChange?.(Math.min(props.pageCount, props.page + 1)),
						}),
					],
				}),
				ButtonGroup(h, {
					ariaLabel: "PDF zoom controls",
					children: [
						Button(h, {
							variant: "ghost",
							size: "sm",
							icon: "minus",
							disabled:
								props.pageCount <= 0 || props.onZoomChange === undefined || props.zoom <= 0.25,
							ariaLabel: "Zoom out",
							onPress: props.onZoomChange?.(Math.max(0.25, Number((props.zoom - 0.25).toFixed(2)))),
						}),
						Badge(h, { variant: "outline", children: `${Math.round(props.zoom * 100)}%` }),
						Button(h, {
							variant: "ghost",
							size: "sm",
							icon: "plus",
							disabled: props.pageCount <= 0 || props.onZoomChange === undefined || props.zoom >= 4,
							ariaLabel: "Zoom in",
							onPress: props.onZoomChange?.(Math.min(4, Number((props.zoom + 0.25).toFixed(2)))),
						}),
					],
				}),
			),
			h.canvas.attr("data-slot", "pdf-canvas").onMount(
				PdfViewerMount({
					viewerId: props.controller?.viewerId,
					page: props.page,
					zoom: props.zoom,
				}),
			),
		);
}

export type BrowserFrameDecodePath = "image-bitmap" | "html-image-fallback";

export interface ImageBitmapLike {
	readonly width: number;
	readonly height: number;
	readonly close: () => void;
}

export interface BrowserFrameStats {
	readonly submittedFrames: number;
	readonly decodedFrames: number;
	readonly coalescedDrops: number;
	readonly lastDecodePath: BrowserFrameDecodePath | null;
	readonly lastWidth: number;
	readonly lastHeight: number;
	readonly lastFrameSequence: number;
	readonly activeObjectUrls: number;
	readonly createdObjectUrls: number;
	readonly revokedObjectUrls: number;
}

export interface BrowserFrameController {
	readonly viewerId: string;
	readonly attachCanvas: (canvas: HTMLCanvasElement | null) => void;
	readonly submitFrame: (bytes: Uint8Array, mimeType?: string) => Promise<void>;
	readonly getStats: () => BrowserFrameStats;
	readonly dispose: () => boolean;
	readonly getResourceStats: () => ViewerResourceStats;
}

const browserFrameControllerRegistry = new Map<string, BrowserFrameController>();

export function createBrowserFrameController(options: {
	readonly viewerId: string;
	readonly canvas?: HTMLCanvasElement | null | undefined;
	readonly urlApi?: ObjectUrlApi | undefined;
	readonly createImageBitmapFn?: ((blob: Blob) => Promise<ImageBitmapLike>) | null | undefined;
	readonly createOffscreenCanvasFn?:
		| ((width: number, height: number) => OffscreenCanvas)
		| null
		| undefined;
	readonly createImageElementFn?: (() => HTMLImageElement) | undefined;
	readonly onFrameDrawn?:
		| ((frame: {
				readonly sequence: number;
				readonly width: number;
				readonly height: number;
				readonly path: BrowserFrameDecodePath;
				readonly bytes: Uint8Array;
		  }) => void)
		| undefined;
}): BrowserFrameController {
	const tracker = createViewerResourceTracker();
	const urlApi = options.urlApi ?? DEFAULT_URL_API;
	let canvasEl: HTMLCanvasElement | null = options.canvas ?? null;
	let inFlight = false;
	let pendingFrame: {
		readonly bytes: Uint8Array;
		readonly mimeType: string;
		readonly seq: number;
	} | null = null;
	let submittedFrames = 0;
	let decodedFrames = 0;
	let coalescedDrops = 0;
	let lastDecodePath: BrowserFrameDecodePath | null = null;
	let lastWidth = 0;
	let lastHeight = 0;
	let lastFrameSequence = 0;

	const resolveImageBitmapFn = (): ((blob: Blob) => Promise<ImageBitmapLike>) | null => {
		if (options.createImageBitmapFn !== undefined) {
			return options.createImageBitmapFn;
		}
		if (typeof globalThis.createImageBitmap === "function") {
			return (blob: Blob) => globalThis.createImageBitmap(blob) as Promise<ImageBitmapLike>;
		}
		return null;
	};

	const decodeWithBitmap = async (
		blob: Blob,
		createBitmap: (blob: Blob) => Promise<ImageBitmapLike>,
	): Promise<{ readonly width: number; readonly height: number }> => {
		const abort = tracker.trackAbortController();
		let bitmap: ImageBitmapLike;
		try {
			bitmap = await createBitmap(blob);
		} finally {
			tracker.untrackAbortController(abort);
		}
		try {
			if (abort.signal.aborted || tracker.getStats().disposed) {
				return { width: 0, height: 0 };
			}
			const width = bitmap.width || 1;
			const height = bitmap.height || 1;
			const offscreenFactory =
				options.createOffscreenCanvasFn !== undefined
					? options.createOffscreenCanvasFn
					: typeof globalThis.OffscreenCanvas === "function"
						? (w: number, h: number) => new globalThis.OffscreenCanvas(w, h)
						: null;
			if (offscreenFactory !== null) {
				const offscreen = offscreenFactory(width, height);
				const offCtx = offscreen.getContext("2d");
				if (offCtx !== null) {
					offCtx.drawImage(bitmap, 0, 0);
				}
			}
			if (!tracker.getStats().disposed && canvasEl !== null) {
				canvasEl.width = width;
				canvasEl.height = height;
				const ctx = canvasEl.getContext?.("2d");
				if (ctx !== null && ctx !== undefined) {
					ctx.drawImage(bitmap, 0, 0);
				}
			}
			return { width, height };
		} finally {
			bitmap.close();
		}
	};

	const decodeWithHtmlImageFallback = async (
		blob: Blob,
	): Promise<{ readonly width: number; readonly height: number }> => {
		const objectUrl = tracker.createObjectUrl(blob, urlApi);
		const abort = tracker.trackAbortController();
		try {
			const img =
				options.createImageElementFn !== undefined
					? options.createImageElementFn()
					: (canvasEl?.ownerDocument ?? document).createElement("img");
			const dims = await new Promise<{ readonly width: number; readonly height: number }>(
				(resolve, reject) => {
					const onAbort = () => {
						img.onload = null;
						img.onerror = null;
						reject(new Error("aborted"));
					};
					abort.signal.addEventListener("abort", onAbort, { once: true });
					img.onload = () => {
						abort.signal.removeEventListener("abort", onAbort);
						resolve({
							width: img.naturalWidth || img.width || 1,
							height: img.naturalHeight || img.height || 1,
						});
					};
					img.onerror = () => {
						abort.signal.removeEventListener("abort", onAbort);
						reject(new Error("image-decode-failed"));
					};
					img.src = objectUrl;
				},
			);
			if (!tracker.getStats().disposed && canvasEl !== null) {
				canvasEl.width = dims.width;
				canvasEl.height = dims.height;
				const ctx = canvasEl.getContext?.("2d");
				if (ctx !== null && ctx !== undefined) {
					ctx.drawImage(img, 0, 0);
				}
			}
			return dims;
		} finally {
			tracker.untrackAbortController(abort);
			tracker.revokeObjectUrl(objectUrl);
		}
	};

	const processLoop = async (): Promise<void> => {
		if (inFlight || tracker.getStats().disposed) return;
		inFlight = true;
		try {
			while (pendingFrame !== null && !tracker.getStats().disposed) {
				const frame = pendingFrame;
				pendingFrame = null;
				const blob = new Blob([frame.bytes.slice()], { type: frame.mimeType });
				const bitmapFn = resolveImageBitmapFn();
				let path: BrowserFrameDecodePath;
				let dims: { readonly width: number; readonly height: number };
				if (bitmapFn !== null) {
					path = "image-bitmap";
					dims = await decodeWithBitmap(blob, bitmapFn);
				} else {
					path = "html-image-fallback";
					dims = await decodeWithHtmlImageFallback(blob);
				}
				if (tracker.getStats().disposed) break;
				decodedFrames += 1;
				lastDecodePath = path;
				lastWidth = dims.width;
				lastHeight = dims.height;
				lastFrameSequence = frame.seq;
				options.onFrameDrawn?.({
					sequence: frame.seq,
					width: dims.width,
					height: dims.height,
					path,
					bytes: frame.bytes,
				});
			}
		} catch {}
		inFlight = false;
	};

	const controller: BrowserFrameController = {
		viewerId: options.viewerId,
		attachCanvas: (canvas) => {
			canvasEl = canvas;
		},
		submitFrame: async (bytes, mimeType = "image/jpeg") => {
			if (tracker.getStats().disposed) return;
			const seq = ++submittedFrames;
			const safeCopy = bytes.slice();
			if (pendingFrame !== null) {
				coalescedDrops += 1;
			}
			pendingFrame = { bytes: safeCopy, mimeType, seq };
			if (!inFlight) {
				await processLoop();
			}
		},
		getStats: () => {
			const res = tracker.getStats();
			return {
				submittedFrames,
				decodedFrames,
				coalescedDrops,
				lastDecodePath,
				lastWidth,
				lastHeight,
				lastFrameSequence,
				activeObjectUrls: res.activeObjectUrls,
				createdObjectUrls: res.createdObjectUrls,
				revokedObjectUrls: res.revokedObjectUrls,
			};
		},
		dispose: () => {
			browserFrameControllerRegistry.delete(options.viewerId);
			pendingFrame = null;
			canvasEl = null;
			return tracker.dispose();
		},
		getResourceStats: () => tracker.getStats(),
	};

	browserFrameControllerRegistry.set(options.viewerId, controller);
	return controller;
}

export const BrowserFrameMount = Mount.make(
	"HudsonBrowserFrame",
	{
		args: {
			viewerId: Schema.optional(Schema.String),
		},
	},
	(node: HTMLCanvasElement, args, changes) =>
		Effect.gen(function* () {
			yield* Effect.acquireRelease(
				Effect.sync(() => {
					const ctrl =
						args.viewerId !== undefined
							? browserFrameControllerRegistry.get(args.viewerId)
							: undefined;
					ctrl?.attachCanvas(node);
					return ctrl;
				}),
				(ctrl) =>
					Effect.sync(() => {
						ctrl?.attachCanvas(null);
						ctrl?.dispose();
					}),
			);
			yield* Stream.runDrain(changes);
			return Component.noop;
		}),
);

export interface BrowserFrameViewerProps<Msg> {
	readonly viewerId: string;
	readonly url: string;
	readonly title?: string | undefined;
	readonly width?: number | undefined;
	readonly height?: number | undefined;
	readonly connected?: boolean | undefined;
	readonly controller?: BrowserFrameController | undefined;
	readonly onRefresh?: Msg | undefined;
	readonly className?: string | undefined;
}

export function BrowserFrameViewer<Msg>(h: Html.H<Msg>, props: BrowserFrameViewerProps<Msg>) {
	return h.section
		.class("hudson-browser-frame-viewer", props.className)
		.attrs({
			"data-slot": "browser-frame-viewer",
			"data-viewer-id": props.viewerId,
			"data-connected": props.connected === false ? "false" : "true",
		})
		.children(
			h.div.attr("data-slot", "browser-toolbar").children(
				renderIcon(h, "globe", { size: 14 }),
				h.span.attr("data-slot", "browser-url").children(props.url),
				props.width !== undefined && props.height !== undefined
					? Badge(h, { variant: "outline", children: `${props.width}×${props.height}` })
					: null,
				props.onRefresh !== undefined
					? Button(h, {
							variant: "ghost",
							size: "sm",
							icon: "refresh",
							ariaLabel: "Refresh browser frame",
							onPress: props.onRefresh,
						})
					: null,
			),
			h.canvas
				.attrs({
					"data-slot": "browser-frame-canvas",
					"aria-label": props.title ?? `Live browser view of ${props.url}`,
				})
				.onMount(BrowserFrameMount({ viewerId: props.controller?.viewerId })),
		);
}

export const HTML_RENDER_STRICT_CSP =
	"default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; frame-ancestors 'self'";

export interface HtmlRenderController {
	readonly viewerId: string;
	readonly sandboxOrigin: string;
	readonly attachIframe: (iframe: HTMLIFrameElement | null) => void;
	readonly syncTheme: (theme: ThemeMode) => void;
	readonly renderHtml: (html: string) => void;
	readonly getHeight: () => number;
	readonly getRejectedMessageCount: () => number;
	readonly sanitizePreview: (html: string) => Promise<string>;
	readonly dispose: () => boolean;
	readonly getResourceStats: () => ViewerResourceStats;
}

const htmlRenderControllerRegistry = new Map<string, HtmlRenderController>();

function isOpaqueSandboxedIframe(iframe: HTMLIFrameElement | null): boolean {
	if (iframe === null) return false;
	const sandboxAttr = iframe.getAttribute("sandbox");
	if (sandboxAttr === null) return false;
	const tokens = sandboxAttr
		.trim()
		.toLowerCase()
		.split(/\s+/)
		.filter((token) => token.length > 0);
	return !tokens.includes("allow-same-origin");
}

function isValidIframeOrigin(
	iframe: HTMLIFrameElement,
	eventOrigin: string,
	expectedOrigin: string,
): boolean {
	if (eventOrigin === expectedOrigin) return true;
	// external(https://html.spec.whatwg.org/multipage/iframe-embed-object.html#attr-iframe-sandbox): sandbox="allow-scripts" without allow-same-origin yields opaque "null" origin; authenticate via event.source === iframe.contentWindow.
	if (eventOrigin === "null" && isOpaqueSandboxedIframe(iframe)) return true;
	return false;
}

function resolvePostMessageTargetOrigin(
	iframe: HTMLIFrameElement | null,
	expectedOrigin: string,
): string {
	return isOpaqueSandboxedIframe(iframe) ? "*" : expectedOrigin;
}

export function createHtmlRenderController(options: {
	readonly viewerId: string;
	readonly sandboxOrigin: string;
	readonly initialHeight?: number | undefined;
	readonly sessionNonce?: string | undefined;
	readonly targetWindow?: Window | undefined;
	readonly onResize?: ((height: number) => void) | undefined;
	readonly onAction?: ((action: string, params: unknown) => void) | undefined;
}): HtmlRenderController {
	const tracker = createViewerResourceTracker();
	const win = options.targetWindow ?? globalThis.window;
	let iframeEl: HTMLIFrameElement | null = null;
	let detachIframeLoad: (() => void) | null = null;
	let lastTheme: ThemeMode | null = null;
	let lastHtml: string | null = null;
	let height = Math.max(120, options.initialHeight ?? 320);
	let rejectedMessages = 0;

	const postTheme = (theme: ThemeMode) => {
		if (iframeEl === null || iframeEl.contentWindow === null) return;
		const payload =
			options.sessionNonce !== undefined
				? { type: "hudson:theme", theme, nonce: options.sessionNonce }
				: { type: "hudson:theme", theme };
		try {
			iframeEl.contentWindow.postMessage(
				payload,
				resolvePostMessageTargetOrigin(iframeEl, options.sandboxOrigin),
			);
		} catch {}
	};

	const postHtml = (html: string) => {
		if (iframeEl === null || iframeEl.contentWindow === null) return;
		const payload =
			options.sessionNonce !== undefined
				? { type: "hudson:render", html, nonce: options.sessionNonce }
				: { type: "hudson:render", html };
		try {
			iframeEl.contentWindow.postMessage(
				payload,
				resolvePostMessageTargetOrigin(iframeEl, options.sandboxOrigin),
			);
		} catch {}
	};

	if (win !== undefined) {
		tracker.trackListener(win, "message", (rawEvent) => {
			const event = rawEvent as MessageEvent<unknown>;
			const data = event.data;
			if (
				typeof data !== "object" ||
				data === null ||
				!("type" in data) ||
				typeof (data as { readonly type?: unknown }).type !== "string" ||
				!(data as { readonly type: string }).type.startsWith("hudson:")
			) {
				return;
			}
			const msg = data as {
				readonly type: string;
				readonly height?: unknown;
				readonly action?: unknown;
				readonly params?: unknown;
				readonly nonce?: unknown;
			};
			if (
				iframeEl === null ||
				event.source !== iframeEl.contentWindow ||
				!isValidIframeOrigin(iframeEl, event.origin, options.sandboxOrigin) ||
				(options.sessionNonce !== undefined && msg.nonce !== options.sessionNonce)
			) {
				rejectedMessages += 1;
				return;
			}
			if (
				msg.type === "hudson:resize" &&
				typeof msg.height === "number" &&
				Number.isFinite(msg.height)
			) {
				height = Math.max(80, Math.min(4000, Math.round(msg.height)));
				iframeEl.style.height = `${height}px`;
				options.onResize?.(height);
			} else if (msg.type === "hudson:action" && typeof msg.action === "string") {
				options.onAction?.(msg.action, msg.params);
			}
		});
	}

	const controller: HtmlRenderController = {
		viewerId: options.viewerId,
		sandboxOrigin: options.sandboxOrigin,
		attachIframe: (iframe) => {
			detachIframeLoad?.();
			detachIframeLoad = null;
			iframeEl = iframe;
			if (iframe !== null && !tracker.getStats().disposed) {
				detachIframeLoad = tracker.trackListener(iframe, "load", () => {
					if (lastTheme !== null) {
						postTheme(lastTheme);
					}
					if (lastHtml !== null) {
						postHtml(lastHtml);
					}
				});
			}
		},
		syncTheme: (theme) => {
			lastTheme = theme;
			postTheme(theme);
		},
		renderHtml: (html) => {
			lastHtml = html;
			postHtml(html);
		},
		getHeight: () => height,
		getRejectedMessageCount: () => rejectedMessages,
		sanitizePreview: (html) => sanitizeHtml(html),
		dispose: () => {
			htmlRenderControllerRegistry.delete(options.viewerId);
			detachIframeLoad?.();
			detachIframeLoad = null;
			iframeEl = null;
			return tracker.dispose();
		},
		getResourceStats: () => tracker.getStats(),
	};

	htmlRenderControllerRegistry.set(options.viewerId, controller);
	return controller;
}

export const HtmlRenderFrameMount = Mount.make(
	"HudsonHtmlRenderFrame",
	{
		args: {
			viewerId: Schema.optional(Schema.String),
			theme: Schema.Literals(["light", "dark"]),
			html: Schema.optional(Schema.String),
		},
	},
	(node: HTMLIFrameElement, args, changes) =>
		Effect.gen(function* () {
			let disposed = false;
			let generation = 0;
			let lastSrcdocKey: string | null = null;
			const ctrl =
				args.viewerId !== undefined ? htmlRenderControllerRegistry.get(args.viewerId) : undefined;

			const applySrcdoc = (next: {
				readonly theme: ThemeMode;
				readonly html?: string | undefined;
			}) => {
				if (disposed) return;
				if (next.html === undefined) {
					lastSrcdocKey = null;
					generation += 1;
					if (node.hasAttribute("srcdoc")) {
						node.removeAttribute("srcdoc");
					}
					return;
				}
				const nextKey = `${next.theme}\0${next.html}`;
				if (nextKey === lastSrcdocKey) return;
				lastSrcdocKey = nextKey;
				const currentGen = ++generation;
				const htmlToSanitize = next.html;
				void buildArtifactSrcdoc(htmlToSanitize, next.theme).then((srcdoc) => {
					if (disposed || currentGen !== generation) return;
					node.srcdoc = srcdoc;
					if (node.getAttribute("srcdoc") !== srcdoc) {
						node.setAttribute("srcdoc", srcdoc);
					}
				});
			};

			yield* Effect.acquireRelease(
				Effect.sync(() => {
					if (ctrl !== undefined) {
						ctrl.attachIframe(node);
						ctrl.syncTheme(args.theme);
					}
					applySrcdoc(args);
					return ctrl;
				}),
				(active) =>
					Effect.sync(() => {
						disposed = true;
						generation += 1;
						active?.attachIframe(null);
						active?.dispose();
					}),
			);
			yield* Stream.runForEach(changes, (next) =>
				Effect.sync(() => {
					ctrl?.syncTheme(next.theme);
					applySrcdoc(next);
				}),
			);
			return Component.noop;
		}),
);

export interface HtmlRenderFrameProps {
	readonly viewerId: string;
	readonly title: string;
	readonly sandboxOrigin: string;
	readonly framePath?: string | undefined;
	readonly html?: string | undefined;
	readonly height?: number | undefined;
	readonly theme?: ThemeMode | undefined;
	readonly controller?: HtmlRenderController | undefined;
	readonly className?: string | undefined;
}

export function HtmlRenderFrame<Msg>(h: Html.H<Msg>, props: HtmlRenderFrameProps) {
	const theme = props.theme ?? "dark";
	const frameSrc = `${props.sandboxOrigin.replace(/\/$/, "")}${props.framePath ?? "/html-frame.html"}`;
	const hasInlineHtml = props.html !== undefined;

	return h.section
		.class("hudson-html-render-frame", props.className)
		.attrs({
			"data-slot": "html-render-frame",
			"data-viewer-id": props.viewerId,
			"data-sandbox-origin": props.sandboxOrigin,
			"data-csp": HTML_RENDER_STRICT_CSP,
		})
		.children(
			h.iframe
				.attrs({
					title: props.title,
					...(hasInlineHtml
						? { srcdoc: wrapArtifactSrcdoc("", theme), sandbox: "" }
						: { src: frameSrc, sandbox: "allow-scripts" }),
					referrerpolicy: "no-referrer",
					"data-slot": "html-render-iframe",
				})
				.style({
					height: `${props.height ?? 320}px`,
					width: "100%",
					border: "0",
				})
				.onMount(
					HtmlRenderFrameMount({
						viewerId: props.controller?.viewerId,
						theme,
						html: props.html,
					}),
				),
		);
}

export interface ArtifactViewerProps {
	readonly viewerId: string;
	readonly title: string;
	readonly revision: number;
	readonly html: string;
	readonly theme?: ThemeMode | undefined;
	readonly height?: number | undefined;
	readonly className?: string | undefined;
}

function wrapArtifactSrcdoc(cleanHtml: string, theme: ThemeMode): string {
	return [
		"<!doctype html>",
		`<html data-theme="${theme}">`,
		`<head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${HTML_RENDER_STRICT_CSP}"></head>`,
		`<body>${cleanHtml}</body>`,
		"</html>",
	].join("");
}

export async function buildArtifactSrcdoc(html: string, theme: ThemeMode): Promise<string> {
	const clean = await sanitizeHtml(html);
	return wrapArtifactSrcdoc(clean, theme);
}

export const ArtifactSrcdocMount = Mount.make(
	"HudsonArtifactSrcdoc",
	{
		args: {
			html: Schema.String,
			theme: Schema.Literals(["light", "dark"]),
		},
	},
	(node: HTMLIFrameElement, args, changes) =>
		Effect.scoped(
			Effect.gen(function* () {
				let disposed = false;
				let generation = 0;
				let lastKey: string | null = null;

				const apply = (next: { readonly html: string; readonly theme: ThemeMode }) => {
					if (disposed) return;
					const nextKey = `${next.theme}\0${next.html}`;
					if (nextKey === lastKey) return;
					lastKey = nextKey;
					const currentGen = ++generation;
					void buildArtifactSrcdoc(next.html, next.theme).then((srcdoc) => {
						if (disposed || currentGen !== generation) return;
						node.srcdoc = srcdoc;
						if (node.getAttribute("srcdoc") !== srcdoc) {
							node.setAttribute("srcdoc", srcdoc);
						}
					});
				};

				yield* Effect.acquireRelease(
					Effect.sync(() => {
						apply(args);
					}),
					() =>
						Effect.sync(() => {
							disposed = true;
						}),
				);
				yield* Stream.runForEach(changes, (next) => Effect.sync(() => apply(next)));
				return Component.noop;
			}),
		),
);

export function ArtifactViewer<Msg>(h: Html.H<Msg>, props: ArtifactViewerProps) {
	const theme = props.theme ?? "dark";
	const srcdoc = wrapArtifactSrcdoc("", theme);
	return h.section
		.class("hudson-artifact-viewer", props.className)
		.attrs({
			"data-slot": "artifact-viewer",
			"data-viewer-id": props.viewerId,
			"data-revision": String(props.revision),
			"data-csp": HTML_RENDER_STRICT_CSP,
		})
		.children(
			h.div
				.attr("data-slot", "artifact-header")
				.children(
					h.span.children(props.title),
					Badge(h, { variant: "outline", children: `rev ${props.revision}` }),
				),
			h.iframe
				.key(`${props.viewerId}-rev-${props.revision}`)
				.attrs({
					title: props.title,
					sandbox: "",
					srcdoc,
					referrerpolicy: "no-referrer",
					"data-slot": "artifact-iframe",
				})
				.style({
					height: `${props.height ?? 360}px`,
					width: "100%",
					border: "0",
				})
				.onMount(ArtifactSrcdocMount({ html: props.html, theme })),
		);
}

export async function loadMcpAppBridge() {
	return import("@modelcontextprotocol/ext-apps/app-bridge");
}

export interface McpJsonRpcMessage {
	readonly jsonrpc: "2.0";
	readonly id?: string | number | undefined;
	readonly method?: string | undefined;
	readonly params?: Readonly<Record<string, unknown>> | undefined;
	readonly result?: unknown;
	readonly error?: { readonly code: number; readonly message: string } | undefined;
}

export interface McpAppControllerStats {
	readonly viewerId: string;
	readonly initialized: boolean;
	readonly handshakeCount: number;
	readonly routedToolCalls: number;
	readonly routedNotifications: number;
	readonly rejectedMessages: number;
	readonly disposed: boolean;
	readonly disposeCount: number;
}

export interface McpAppController {
	readonly viewerId: string;
	readonly resourceUri: string;
	readonly sandboxOrigin: string;
	readonly element: HTMLElement;
	readonly iframe: HTMLIFrameElement;
	readonly connect: () => Promise<boolean>;
	readonly attachToHost: (
		host: ConnectedViewerHostController,
		placement: ViewerPlacement,
		bounds?: ViewerBounds,
	) => ConnectedViewerState;
	readonly handleIncomingMessage: (
		message: McpJsonRpcMessage,
		meta: { readonly origin: string; readonly source: MessageEventSource | null },
	) => Promise<McpJsonRpcMessage | null>;
	readonly sendNotification: (method: string, params: Readonly<Record<string, unknown>>) => void;
	readonly getSentMessages: () => readonly McpJsonRpcMessage[];
	readonly getStats: () => McpAppControllerStats;
	readonly dispose: () => boolean;
	readonly getResourceStats: () => ViewerResourceStats;
}

const mcpAppControllerRegistry = new Map<string, McpAppController>();

export function createMcpAppController(options: {
	readonly viewerId: string;
	readonly resourceUri: string;
	readonly title: string;
	readonly sandboxOrigin: string;
	readonly sessionNonce?: string | undefined;
	readonly rootDocument?: Document | undefined;
	readonly targetWindow?: Window | undefined;
	readonly onToolCall?:
		| ((name: string, args: Readonly<Record<string, unknown>>) => Promise<unknown> | unknown)
		| undefined;
	readonly onAppRequest?:
		| ((method: string, params: Readonly<Record<string, unknown>>) => Promise<unknown> | unknown)
		| undefined;
	readonly onHostNotification?:
		| ((method: string, params: Readonly<Record<string, unknown>>) => void)
		| undefined;
	readonly loadBridge?: (() => Promise<unknown>) | undefined;
}): McpAppController {
	const doc = options.rootDocument ?? document;
	const win = options.targetWindow ?? globalThis.window;
	const tracker = createViewerResourceTracker();

	const element = doc.createElement("div");
	element.setAttribute("data-slot", "mcp-app-host-surface");
	element.setAttribute("data-viewer-id", options.viewerId);

	const iframe = doc.createElement("iframe");
	iframe.setAttribute("title", options.title);
	iframe.setAttribute("sandbox", "allow-scripts");
	iframe.setAttribute("referrerpolicy", "no-referrer");
	iframe.setAttribute("data-slot", "mcp-app-iframe");
	iframe.src = `${options.sandboxOrigin.replace(/\/$/, "")}/mcp-app.html`;
	element.appendChild(iframe);

	let initialized = false;
	let iframeLoaded = false;
	let handshakeCount = 0;
	let routedToolCalls = 0;
	let routedNotifications = 0;
	let rejectedMessages = 0;
	let connectPromise: Promise<boolean> | null = null;
	const sentMessages: McpJsonRpcMessage[] = [];
	const pendingOutgoing: McpJsonRpcMessage[] = [];

	const deliverToIframe = (msg: McpJsonRpcMessage) => {
		if (iframe.contentWindow === null) return;
		try {
			iframe.contentWindow.postMessage(
				msg,
				resolvePostMessageTargetOrigin(iframe, options.sandboxOrigin),
			);
		} catch {}
	};

	const flushPendingOutgoing = () => {
		if (!iframeLoaded || tracker.getStats().disposed || iframe.contentWindow === null) return;
		while (pendingOutgoing.length > 0) {
			const next = pendingOutgoing.shift();
			if (next !== undefined) {
				deliverToIframe(next);
			}
		}
	};

	tracker.trackListener(iframe, "load", () => {
		iframeLoaded = true;
		flushPendingOutgoing();
	});

	const postToApp = (msg: McpJsonRpcMessage) => {
		sentMessages.push(msg);
		if (iframeLoaded && iframe.contentWindow !== null) {
			deliverToIframe(msg);
		} else if (!tracker.getStats().disposed) {
			pendingOutgoing.push(msg);
		}
	};

	const handleMessage = async (
		message: McpJsonRpcMessage,
		meta: { readonly origin: string; readonly source: MessageEventSource | null },
	): Promise<McpJsonRpcMessage | null> => {
		if (tracker.getStats().disposed) return null;
		const validSource =
			iframe.contentWindow === null ? meta.source === null : meta.source === iframe.contentWindow;
		const validOrigin = isValidIframeOrigin(iframe, meta.origin, options.sandboxOrigin);
		const nonceValid =
			options.sessionNonce === undefined ||
			(typeof message.params === "object" &&
				message.params !== null &&
				(message.params as { readonly nonce?: unknown }).nonce === options.sessionNonce);
		if (!validSource || !validOrigin || !nonceValid) {
			rejectedMessages += 1;
			return null;
		}
		if (!iframeLoaded && iframe.contentWindow !== null) {
			iframeLoaded = true;
			flushPendingOutgoing();
		}
		if (message.method === "tools/call" && message.id !== undefined) {
			routedToolCalls += 1;
			const params = message.params ?? {};
			const name = typeof params.name === "string" ? params.name : "";
			const toolArgs =
				typeof params.arguments === "object" && params.arguments !== null
					? (params.arguments as Readonly<Record<string, unknown>>)
					: {};
			try {
				const result =
					options.onToolCall !== undefined
						? await options.onToolCall(name, toolArgs)
						: await options.onAppRequest?.("tools/call", params);
				const reply: McpJsonRpcMessage = {
					jsonrpc: "2.0",
					id: message.id,
					result: result ?? { content: [] },
				};
				postToApp(reply);
				return reply;
			} catch (error) {
				const reply: McpJsonRpcMessage = {
					jsonrpc: "2.0",
					id: message.id,
					error: {
						code: -32000,
						message: error instanceof Error ? error.message : String(error),
					},
				};
				postToApp(reply);
				return reply;
			}
		}
		if (message.method !== undefined && message.id !== undefined && options.onAppRequest) {
			routedToolCalls += 1;
			try {
				const result = await options.onAppRequest(message.method, message.params ?? {});
				const reply: McpJsonRpcMessage = {
					jsonrpc: "2.0",
					id: message.id,
					result: result ?? {},
				};
				postToApp(reply);
				return reply;
			} catch (error) {
				const reply: McpJsonRpcMessage = {
					jsonrpc: "2.0",
					id: message.id,
					error: {
						code: -32000,
						message: error instanceof Error ? error.message : String(error),
					},
				};
				postToApp(reply);
				return reply;
			}
		}
		if (message.method !== undefined && message.id === undefined) {
			routedNotifications += 1;
			options.onHostNotification?.(message.method, message.params ?? {});
			return null;
		}
		return null;
	};

	if (win !== undefined) {
		tracker.trackListener(win, "message", (rawEvent) => {
			const event = rawEvent as MessageEvent<unknown>;
			if (
				typeof event.data === "object" &&
				event.data !== null &&
				"jsonrpc" in event.data &&
				(event.data as { readonly jsonrpc?: unknown }).jsonrpc === "2.0"
			) {
				if (iframe.contentWindow === null) {
					rejectedMessages += 1;
					return;
				}
				void handleMessage(event.data as McpJsonRpcMessage, {
					origin: event.origin,
					source: event.source,
				});
			}
		});
	}

	const controller: McpAppController = {
		viewerId: options.viewerId,
		resourceUri: options.resourceUri,
		sandboxOrigin: options.sandboxOrigin,
		element,
		iframe,
		connect: () => {
			if (connectPromise !== null) return connectPromise;
			connectPromise = (async () => {
				if (tracker.getStats().disposed) return false;
				try {
					await (options.loadBridge ? options.loadBridge() : loadMcpAppBridge());
				} catch {}
				if (tracker.getStats().disposed) return false;
				handshakeCount += 1;
				initialized = true;
				postToApp({
					jsonrpc: "2.0",
					id: `init-${options.viewerId}`,
					method: "ui/initialize",
					params: {
						protocolVersion: "2026-01-26",
						hostInfo: { name: "hudson", version: "1.0.0" },
						resourceUri: options.resourceUri,
						...(options.sessionNonce !== undefined ? { nonce: options.sessionNonce } : {}),
					},
				});
				return true;
			})();
			return connectPromise;
		},
		attachToHost: (host, placement, bounds) =>
			host.mount({
				id: options.viewerId,
				kind: "iframe",
				element,
				placement,
				bounds,
				onDispose: () => {
					controller.dispose();
				},
			}),
		handleIncomingMessage: handleMessage,
		sendNotification: (method, params) => {
			if (tracker.getStats().disposed) return;
			postToApp({
				jsonrpc: "2.0",
				method,
				params,
			});
		},
		getSentMessages: () => [...sentMessages],
		getStats: () => {
			const res = tracker.getStats();
			return {
				viewerId: options.viewerId,
				initialized,
				handshakeCount,
				routedToolCalls,
				routedNotifications,
				rejectedMessages,
				disposed: res.disposed,
				disposeCount: res.disposeCount,
			};
		},
		dispose: () => {
			mcpAppControllerRegistry.delete(options.viewerId);
			if (initialized && !tracker.getStats().disposed) {
				postToApp({
					jsonrpc: "2.0",
					method: "ui/notifications/teardown",
					params: { viewerId: options.viewerId },
				});
			}
			pendingOutgoing.length = 0;
			return tracker.dispose();
		},
		getResourceStats: () => tracker.getStats(),
	};

	mcpAppControllerRegistry.set(options.viewerId, controller);
	return controller;
}

export const McpAppViewerMount = Mount.make(
	"HudsonMcpAppViewer",
	{
		args: {
			viewerId: Schema.optional(Schema.String),
		},
	},
	(node: HTMLElement, args, changes) =>
		Effect.gen(function* () {
			yield* Effect.acquireRelease(
				Effect.sync(() => {
					const ctrl =
						args.viewerId !== undefined ? mcpAppControllerRegistry.get(args.viewerId) : undefined;
					if (ctrl !== undefined) {
						if (!ctrl.element.isConnected) {
							node.appendChild(ctrl.element);
						}
						void ctrl.connect();
					}
					return ctrl;
				}),
				(ctrl) =>
					Effect.sync(() => {
						if (ctrl !== undefined && ctrl.element.parentElement === node) {
							node.removeChild(ctrl.element);
							ctrl.dispose();
						}
					}),
			);
			yield* Stream.runDrain(changes);
			return Component.noop;
		}),
);

export interface McpAppViewerProps {
	readonly viewerId: string;
	readonly title: string;
	readonly server: string;
	readonly controller?: McpAppController | undefined;
	readonly className?: string | undefined;
}

export function McpAppViewer<Msg>(h: Html.H<Msg>, props: McpAppViewerProps) {
	return h.section
		.class("hudson-mcp-app-viewer", props.className)
		.attrs({
			"data-slot": "mcp-app-viewer",
			"data-viewer-id": props.viewerId,
			"data-server": props.server,
		})
		.children(
			h.div
				.attr("data-slot", "mcp-app-header")
				.children(
					h.span.children(props.title),
					Badge(h, { variant: "outline", children: props.server }),
				),
			h.div
				.attr("data-slot", "mcp-app-mount")
				.onMount(McpAppViewerMount({ viewerId: props.controller?.viewerId })),
		);
}

function renderHighlightedTokensToCodeElement(
	codeEl: HTMLElement,
	highlighted: HighlightedCode,
	showLineNumbers: boolean,
): void {
	const doc = codeEl.ownerDocument ?? document;
	const fragment = doc.createDocumentFragment();
	for (let idx = 0; idx < highlighted.lines.length; idx += 1) {
		const line = highlighted.lines[idx] ?? [];
		const lineDiv = doc.createElement("div");
		lineDiv.setAttribute("data-slot", "code-viewer-line");
		if (showLineNumbers) {
			const numSpan = doc.createElement("span");
			numSpan.setAttribute("data-slot", "code-line-number");
			numSpan.textContent = String(idx + 1);
			lineDiv.appendChild(numSpan);
		}
		for (const tok of line) {
			const span = doc.createElement("span");
			span.textContent = tok.content;
			if (tok.color !== undefined) {
				span.style.color = tok.color;
			}
			if (tok.fontStyle !== undefined) {
				if ((tok.fontStyle & 1) !== 0) span.style.fontStyle = "italic";
				if ((tok.fontStyle & 2) !== 0) span.style.fontWeight = "600";
				if ((tok.fontStyle & 4) !== 0) span.style.textDecoration = "underline";
			}
			lineDiv.appendChild(span);
		}
		fragment.appendChild(lineDiv);
	}
	codeEl.replaceChildren(fragment);
}

export const CodeHighlightMount = Mount.make(
	"HudsonCodeHighlight",
	{
		args: {
			code: Schema.String,
			lang: Schema.String,
			theme: Schema.Literals(["light", "dark"]),
			showLineNumbers: Schema.Boolean,
		},
	},
	(node: HTMLElement, args, changes) =>
		Effect.gen(function* () {
			const tracker = createViewerResourceTracker();
			let generation = 0;
			const run = (next: {
				readonly code: string;
				readonly lang: string;
				readonly theme: ThemeMode;
				readonly showLineNumbers: boolean;
			}) => {
				const currentGen = ++generation;
				const normalizedLang = next.lang.trim().toLowerCase() || "text";
				if (normalizedLang === "text" || normalizedLang === "plaintext" || next.code.length === 0) {
					node.setAttribute("data-highlight-engine", "fallback");
					return;
				}
				const abort = tracker.trackAbortController();
				void highlightCode(next.code, next.lang, next.theme).then((highlighted) => {
					tracker.untrackAbortController(abort);
					if (abort.signal.aborted || tracker.getStats().disposed || currentGen !== generation) {
						return;
					}
					node.setAttribute("data-highlight-engine", highlighted.engine);
					if (highlighted.engine === "shiki") {
						const codeEl = node.querySelector("code");
						if (codeEl !== null) {
							renderHighlightedTokensToCodeElement(
								codeEl as HTMLElement,
								highlighted,
								next.showLineNumbers,
							);
						}
					}
				});
			};
			yield* Effect.acquireRelease(
				Effect.sync(() => {
					run(args);
				}),
				() =>
					Effect.sync(() => {
						tracker.dispose();
					}),
			);
			yield* Stream.runForEach(changes, (next) => Effect.sync(() => run(next)));
			return Component.noop;
		}),
);

export interface CodeViewerProps<Msg> {
	readonly code: string;
	readonly lang: string;
	readonly fileName?: string | undefined;
	readonly theme?: ThemeMode | undefined;
	readonly highlighted?: HighlightedCode | undefined;
	readonly showLineNumbers?: boolean | undefined;
	readonly onCopy?: ((code: string) => Msg) | undefined;
	readonly className?: string | undefined;
}

export function CodeViewer<Msg>(h: Html.H<Msg>, props: CodeViewerProps<Msg>) {
	const theme = props.theme ?? "dark";
	const rawLines = props.code.split(/\r?\n/);
	const showLineNumbers = props.showLineNumbers ?? true;
	const resolvedHighlighted =
		props.highlighted ?? getCachedHighlightedCode(props.code, props.lang || "text", theme);

	return h.section
		.class("hudson-code-viewer", props.className)
		.attrs({
			"data-slot": "code-viewer",
			"data-lang": props.lang || "text",
			"data-theme": theme,
		})
		.children(
			h.div.attr("data-slot", "code-viewer-header").children(
				renderIcon(h, "code", { size: 14 }),
				props.fileName !== undefined
					? h.span.attr("data-slot", "code-viewer-filename").children(props.fileName)
					: null,
				Badge(h, { variant: "outline", children: props.lang || "text" }),
				props.onCopy !== undefined
					? Button(h, {
							variant: "ghost",
							size: "sm",
							icon: "copy",
							ariaLabel: "Copy code",
							onPress: props.onCopy(props.code),
							children: "Copy",
						})
					: null,
			),
			h.pre
				.attr("data-slot", "code-viewer-pre")
				.onMount(
					CodeHighlightMount({
						code: props.code,
						lang: props.lang || "text",
						theme,
						showLineNumbers,
					}),
				)
				.children(
					h.code.children(
						resolvedHighlighted !== undefined
							? resolvedHighlighted.lines.map((line, idx) =>
									h.div
										.key(`cv-hl-${idx}`)
										.attr("data-slot", "code-viewer-line")
										.children(
											showLineNumbers
												? h.span.attr("data-slot", "code-line-number").children(String(idx + 1))
												: null,
											line.map((tok, tokIdx) =>
												h.span
													.key(`cv-hl-${idx}-${tokIdx}`)
													.style(tok.color !== undefined ? { color: tok.color } : {})
													.children(tok.content),
											),
										),
								)
							: rawLines.map((line, idx) =>
									h.div
										.key(`cv-raw-${idx}`)
										.attr("data-slot", "code-viewer-line")
										.children(
											showLineNumbers
												? h.span.attr("data-slot", "code-line-number").children(String(idx + 1))
												: null,
											h.span.children(line),
										),
								),
					),
				),
		);
}

export interface ThreadSearchHit {
	readonly id: string;
	readonly entryId: number;
	readonly rowKey: string;
	readonly snippet: string;
	readonly mounted: boolean;
}

export interface ThreadSearchBarProps<Msg> {
	readonly query: string;
	readonly hits: readonly ThreadSearchHit[];
	readonly activeIndex: number;
	readonly onQueryChange?: ((query: string) => Msg) | undefined;
	readonly onNext?: Msg | undefined;
	readonly onPrev?: Msg | undefined;
	readonly onClose?: Msg | undefined;
	readonly onRevealUnmountedHit?: ((hit: ThreadSearchHit) => Msg) | undefined;
	readonly className?: string | undefined;
}

export function ThreadSearchBar<Msg>(h: Html.H<Msg>, props: ThreadSearchBarProps<Msg>) {
	const total = props.hits.length;
	const safeIndex = total > 0 ? Math.max(0, Math.min(total - 1, props.activeIndex)) : -1;
	const activeHit = safeIndex >= 0 ? props.hits[safeIndex] : undefined;
	const countText =
		props.query.trim().length === 0
			? ""
			: total === 0
				? "0 matches"
				: `${safeIndex + 1} / ${total}`;

	return h.div
		.class("hudson-thread-search-bar", props.className)
		.attrs({
			role: "search",
			"data-slot": "thread-search-bar",
			"data-hit-count": String(total),
		})
		.on("keydown", (payload) => {
			if (payload.key === "Escape") return props.onClose;
			if (payload.key === "Enter") {
				return payload.shift ? props.onPrev : props.onNext;
			}
			return undefined;
		})
		.children(
			renderIcon(h, "search", { size: 14 }),
			Input(h, {
				type: "search",
				value: props.query,
				placeholder: "Find in thread…",
				ariaLabel: "Search in thread",
				onUpdate: props.onQueryChange,
			}),
			countText.length > 0
				? h.span
						.attrs({
							"data-slot": "thread-search-count",
							"aria-live": "polite",
						})
						.children(countText)
				: null,
			ButtonGroup(h, {
				ariaLabel: "Search navigation",
				children: [
					Button(h, {
						variant: "ghost",
						size: "sm",
						icon: "chevron-up",
						disabled: total === 0,
						ariaLabel: "Previous match",
						onPress: props.onPrev,
					}),
					Button(h, {
						variant: "ghost",
						size: "sm",
						icon: "chevron-down",
						disabled: total === 0,
						ariaLabel: "Next match",
						onPress: props.onNext,
					}),
				],
			}),
			activeHit !== undefined && !activeHit.mounted && props.onRevealUnmountedHit !== undefined
				? Button(h, {
						variant: "outline",
						size: "sm",
						onPress: props.onRevealUnmountedHit(activeHit),
						children: "Jump to match",
					})
				: null,
			props.onClose !== undefined
				? Button(h, {
						variant: "ghost",
						size: "icon",
						icon: "close",
						ariaLabel: "Close search",
						onPress: props.onClose,
					})
				: null,
		);
}
