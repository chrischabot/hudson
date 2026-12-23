import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { DesktopIpcEventChannel } from "@hudson/platform/desktop-ipc";
import { makePlatformError } from "@hudson/platform/errors";
import * as Effect from "effect/Effect";
import { DESKTOP_HARDENED_WEB_PREFERENCES } from "./main.ts";
import { fail, idOf, type NativeHandlers, writeFileAtomic } from "./native.ts";
import { createWindowPages } from "./window-pages.ts";

export interface WindowBounds {
	readonly x?: number;
	readonly y?: number;
	readonly width: number;
	readonly height: number;
}

export interface PersistedWindowBounds extends WindowBounds {
	readonly isMaximized?: boolean;
	readonly isFullScreen?: boolean;
}

export interface DisplayWorkArea {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export interface DisplayLike {
	readonly workArea: DisplayWorkArea;
}

export const DEFAULT_WINDOW_BOUNDS = {
	width: 1100,
	height: 800,
} as const;

const MIN_WINDOW_WIDTH = 480;
const MIN_WINDOW_HEIGHT = 360;
const MIN_VISIBLE_OVERLAP_PX = 48;
const CASCADE_OFFSET_X = 24;
const CASCADE_OFFSET_Y = 28;
const BOUNDS_SAVE_DEBOUNCE_MS = 250;

function isValidWorkArea(area: DisplayWorkArea | undefined): area is DisplayWorkArea {
	return (
		area !== undefined &&
		Number.isFinite(area.x) &&
		Number.isFinite(area.y) &&
		Number.isFinite(area.width) &&
		Number.isFinite(area.height) &&
		area.width > 0 &&
		area.height > 0
	);
}

export function clampWindowBounds(
	saved: PersistedWindowBounds | undefined,
	displays: readonly DisplayLike[],
	primaryDisplay?: DisplayLike,
	existingCount = 0,
): WindowBounds {
	const count = Number.isFinite(existingCount) && existingCount > 0 ? Math.floor(existingCount) : 0;
	const rawWidth =
		typeof saved?.width === "number" && Number.isFinite(saved.width) && saved.width > 0
			? Math.max(MIN_WINDOW_WIDTH, Math.round(saved.width))
			: DEFAULT_WINDOW_BOUNDS.width;
	const rawHeight =
		typeof saved?.height === "number" && Number.isFinite(saved.height) && saved.height > 0
			? Math.max(MIN_WINDOW_HEIGHT, Math.round(saved.height))
			: DEFAULT_WINDOW_BOUNDS.height;
	const hasPosition =
		typeof saved?.x === "number" &&
		Number.isFinite(saved.x) &&
		typeof saved?.y === "number" &&
		Number.isFinite(saved.y);

	const validDisplays = displays.filter((display) => isValidWorkArea(display.workArea));
	const fallbackArea = isValidWorkArea(primaryDisplay?.workArea)
		? primaryDisplay.workArea
		: validDisplays[0]?.workArea;

	if (fallbackArea === undefined) {
		return {
			...(hasPosition
				? {
						x: Math.round(saved.x as number) + count * CASCADE_OFFSET_X,
						y: Math.round(saved.y as number) + count * CASCADE_OFFSET_Y,
					}
				: {}),
			width: rawWidth,
			height: rawHeight,
		};
	}

	let targetArea = fallbackArea;
	if (hasPosition && validDisplays.length > 0) {
		const savedX = Math.round(saved.x as number);
		const savedY = Math.round(saved.y as number);
		let bestArea = 0;
		for (const display of validDisplays) {
			const area = display.workArea;
			const overlapW = Math.min(savedX + rawWidth, area.x + area.width) - Math.max(savedX, area.x);
			const overlapH =
				Math.min(savedY + rawHeight, area.y + area.height) - Math.max(savedY, area.y);
			if (overlapW >= MIN_VISIBLE_OVERLAP_PX && overlapH >= MIN_VISIBLE_OVERLAP_PX) {
				const overlap = overlapW * overlapH;
				if (overlap > bestArea) {
					bestArea = overlap;
					targetArea = area;
				}
			}
		}
	}

	const areaW = Math.max(1, Math.round(targetArea.width));
	const areaH = Math.max(1, Math.round(targetArea.height));
	const areaX = Math.round(targetArea.x);
	const areaY = Math.round(targetArea.y);
	const width = Math.min(rawWidth, areaW);
	const height = Math.min(rawHeight, areaH);
	const maxX = areaX + Math.max(0, areaW - width);
	const maxY = areaY + Math.max(0, areaH - height);

	if (hasPosition) {
		const cascadedX = Math.round(saved.x as number) + count * CASCADE_OFFSET_X;
		const cascadedY = Math.round(saved.y as number) + count * CASCADE_OFFSET_Y;
		return {
			x: Math.min(Math.max(cascadedX, areaX), maxX),
			y: Math.min(Math.max(cascadedY, areaY), maxY),
			width,
			height,
		};
	}

	if (count > 0) {
		const baseX = areaX + Math.floor(Math.max(0, areaW - width) / 2);
		const baseY = areaY + Math.floor(Math.max(0, areaH - height) / 2);
		return {
			x: Math.min(Math.max(baseX + count * CASCADE_OFFSET_X, areaX), maxX),
			y: Math.min(Math.max(baseY + count * CASCADE_OFFSET_Y, areaY), maxY),
			width,
			height,
		};
	}

	return { width, height };
}

export function readWindowBounds(boundsPath: string): PersistedWindowBounds | undefined {
	if (!existsSync(boundsPath)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(boundsPath, "utf8")) as unknown;
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const record = parsed as Record<string, unknown>;
		if (
			typeof record.width !== "number" ||
			!Number.isFinite(record.width) ||
			record.width <= 0 ||
			typeof record.height !== "number" ||
			!Number.isFinite(record.height) ||
			record.height <= 0
		) {
			return undefined;
		}
		const hasPos =
			typeof record.x === "number" &&
			Number.isFinite(record.x) &&
			typeof record.y === "number" &&
			Number.isFinite(record.y);
		return {
			...(hasPos ? { x: Math.round(record.x as number), y: Math.round(record.y as number) } : {}),
			width: Math.round(record.width),
			height: Math.round(record.height),
			...(typeof record.isMaximized === "boolean" ? { isMaximized: record.isMaximized } : {}),
			...(typeof record.isFullScreen === "boolean" ? { isFullScreen: record.isFullScreen } : {}),
		};
	} catch {
		return undefined;
	}
}

export function writeWindowBounds(boundsPath: string, state: PersistedWindowBounds): void {
	mkdirSync(dirname(boundsPath), { recursive: true });
	writeFileAtomic(boundsPath, new TextEncoder().encode(JSON.stringify(state)));
}

export interface WebContentsLike {
	readonly id: number;
	getTitle?(): string;
	focus?(): void;
	reload?(): void;
	reloadIgnoringCache?(): void;
	toggleDevTools?(): void;
	send(channel: string, payload: unknown): void;
	getURL(): string;
	loadURL(url: string): Promise<void>;
	getZoomFactor(): number;
	setZoomFactor(factor: number): void;
	setWindowOpenHandler(handler: () => { readonly action: "deny" }): void;
	on(event: string, listener: (...args: never[]) => void): unknown;
	isDestroyed(): boolean;
	close(): void;
	readonly session: { setPermissionRequestHandler(handler: (...args: never[]) => void): void };
}

export interface BrowserWindowLike {
	readonly id: number;
	readonly webContents: WebContentsLike;
	readonly contentView: { addChildView(view: unknown): void; removeChildView(view: unknown): void };
	on(event: string, listener: (...args: never[]) => void): unknown;
	once(event: string, listener: (...args: never[]) => void): unknown;
	isDestroyed(): boolean;
	isFullScreen(): boolean;
	getContentSize?(): number[];
	setTitle?(title: string): void;
	isFocused?(): boolean;
	getBounds?(): {
		readonly x: number;
		readonly y: number;
		readonly width: number;
		readonly height: number;
	};
	getNormalBounds?(): {
		readonly x: number;
		readonly y: number;
		readonly width: number;
		readonly height: number;
	};
	isMaximized?(): boolean;
	maximize?(): void;
	setFullScreen?(flag: boolean): void;
	isMinimized?(): boolean;
	restore?(): void;
	focus(): void;
	show(): void;
	close(): void;
}

export interface WebContentsViewLike {
	readonly webContents: WebContentsLike;
	addChildView?(view: unknown): void;
	removeChildView?(view: unknown): void;
	setBounds(bounds: { x: number; y: number; width: number; height: number }): void;
	setVisible(visible: boolean): void;
}

export interface ElectronWindowing {
	readonly BrowserWindow: new (options: Record<string, unknown>) => BrowserWindowLike;
	readonly WebContentsView: new (options: Record<string, unknown>) => WebContentsViewLike;
	readonly Menu: {
		buildFromTemplate(template: readonly Record<string, unknown>[]): unknown;
		setApplicationMenu(menu: unknown): void;
	};
	readonly screen?: {
		getAllDisplays(): readonly DisplayLike[];
		getPrimaryDisplay(): DisplayLike;
	};
}

export interface DesktopWindowsOptions {
	readonly electron: ElectronWindowing;
	readonly preload: string;
	readonly url: (route: string) => string | Promise<string>;
	readonly onWindowClosed: (windowId: string) => void;
	readonly onNavigate: (
		window: BrowserWindowLike,
		event: { preventDefault(): void },
		url: string,
	) => void;
	readonly onPage?: (window: BrowserWindowLike, contents: WebContentsLike) => void;
	readonly onShown?: (window: BrowserWindowLike, contents: WebContentsLike) => void;
	readonly onLeft?: (windowId: string) => void;
	readonly openAhead?: (url: string) => Promise<boolean>;
	readonly openFromMenu: (route: string) => void;
	readonly boundsPath?: string;
	readonly screen?: {
		getAllDisplays(): readonly DisplayLike[];
		getPrimaryDisplay(): DisplayLike;
	};
}

interface ViewParent {
	addChildView?(view: unknown): void;
	removeChildView?(view: unknown): void;
}

interface MenuCommandItem {
	readonly id?: string;
	readonly label?: string;
	readonly accelerator?: string;
}

const isLoopbackPreview = (raw: string) => {
	if (!URL.canParse(raw)) return false;
	const url = new URL(raw);
	return (
		(url.protocol === "http:" || url.protocol === "https:") &&
		(url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]") &&
		!url.username &&
		!url.password
	);
};

export function createDesktopWindows(options: DesktopWindowsOptions) {
	const windows = new Map<string, BrowserWindowLike>();
	const state = new Map<string, { sidebar: boolean }>();
	const previews = new Map<
		string,
		{
			readonly owner: string;
			readonly page: number | undefined;
			readonly surface: ViewParent;
			readonly view: WebContentsViewLike;
		}
	>();
	const commandSubscribers = new Set<string>();
	const queuedCommands: string[] = [];
	const displayScreen = options.screen ?? options.electron.screen;
	let latestBounds: PersistedWindowBounds | undefined = options.boundsPath
		? readWindowBounds(options.boundsPath)
		: undefined;
	let lastWrittenJson = latestBounds !== undefined ? JSON.stringify(latestBounds) : "";
	let saveTimer: ReturnType<typeof setTimeout> | undefined;
	let boundsDirty = false;

	const live = (windowId: string | undefined) => {
		const window = windowId !== undefined ? windows.get(windowId) : undefined;
		return window !== undefined && !window.isDestroyed() ? window : undefined;
	};
	const captureBounds = (window: BrowserWindowLike): PersistedWindowBounds | undefined => {
		if (window.isDestroyed()) return undefined;
		const rect = window.getNormalBounds?.() ?? window.getBounds?.();
		if (rect === undefined) return undefined;
		if (
			!Number.isFinite(rect.width) ||
			!Number.isFinite(rect.height) ||
			rect.width <= 0 ||
			rect.height <= 0
		) {
			return undefined;
		}
		return {
			...(Number.isFinite(rect.x) && Number.isFinite(rect.y)
				? { x: Math.round(rect.x), y: Math.round(rect.y) }
				: {}),
			width: Math.round(rect.width),
			height: Math.round(rect.height),
			isMaximized: window.isMaximized?.() ?? false,
			isFullScreen: window.isFullScreen(),
		};
	};
	const flushBounds = (preferredWindow?: BrowserWindowLike) => {
		if (saveTimer !== undefined) {
			clearTimeout(saveTimer);
			saveTimer = undefined;
		}
		const liveWindow =
			preferredWindow !== undefined && !preferredWindow.isDestroyed()
				? preferredWindow
				: [...windows.values()].find((window) => !window.isDestroyed());
		if (liveWindow !== undefined) {
			const captured = captureBounds(liveWindow);
			if (captured !== undefined) {
				latestBounds = captured;
			}
		}
		if (options.boundsPath === undefined || latestBounds === undefined) return;
		const serialized = JSON.stringify(latestBounds);
		if (!boundsDirty && serialized === lastWrittenJson) return;
		boundsDirty = false;
		lastWrittenJson = serialized;
		try {
			writeWindowBounds(options.boundsPath, latestBounds);
		} catch {}
	};
	const scheduleSaveBounds = (window: BrowserWindowLike) => {
		const captured = captureBounds(window);
		if (captured !== undefined) {
			latestBounds = captured;
			boundsDirty = true;
		}
		if (options.boundsPath === undefined) return;
		if (saveTimer !== undefined) clearTimeout(saveTimer);
		saveTimer = setTimeout(() => {
			saveTimer = undefined;
			flushBounds(window);
		}, BOUNDS_SAVE_DEBOUNCE_MS);
	};

	const send = (channel: DesktopIpcEventChannel, payload: unknown, windowId?: string) =>
		Effect.sync(() => {
			const targets = windowId !== undefined ? [live(windowId)] : [...windows.keys()].map(live);
			for (const window of targets)
				if (window) for (const page of pages.all(window)) page.send(channel, payload);
		});
	const disposePreview = (id: string) => {
		const preview = previews.get(id);
		if (preview === undefined) return;
		previews.delete(id);
		if (live(preview.owner)) preview.surface.removeChildView?.(preview.view);
		if (!preview.view.webContents.isDestroyed()) preview.view.webContents.close();
	};
	const dispatchCommand = (command: string) => {
		const target = [...commandSubscribers].map(live).find((window) => window !== undefined);
		if (target === undefined) queuedCommands.push(command);
		else pages.current(target).send("hudson:window:command", command);
	};
	const pageItem = (
		label: string,
		accelerator: string,
		act: (page: WebContentsLike) => void,
	): Record<string, unknown> => ({
		label,
		accelerator,
		click: (_item: unknown, window: BrowserWindowLike | undefined) => {
			const target = live(window === undefined ? undefined : String(window.id));
			if (target) act(pages.current(target));
		},
	});
	const installApplicationMenu = (commands: readonly MenuCommandItem[] = []) => {
		options.electron.Menu.setApplicationMenu(
			options.electron.Menu.buildFromTemplate([
				{ role: "appMenu" },
				{ role: "editMenu" },
				{
					label: "Hudson",
					submenu: [
						{
							label: "New Window",
							accelerator: "CommandOrControl+Shift+N",
							click: () => options.openFromMenu("/needs-you"),
						},
						...commands
							.filter(
								(command) => typeof command.id === "string" && typeof command.label === "string",
							)
							.map((command) => ({
								label: command.label,
								...(command.accelerator !== undefined ? { accelerator: command.accelerator } : {}),
								click: () => dispatchCommand(command.id ?? ""),
							})),
					],
				},
				{
					label: "View",
					submenu: [
						pageItem("Reload", "CommandOrControl+R", (page) => page.reload?.()),
						pageItem("Force Reload", "Shift+CommandOrControl+R", (page) =>
							page.reloadIgnoringCache?.(),
						),
						pageItem(
							"Toggle Developer Tools",
							process.platform === "darwin" ? "Alt+Command+I" : "Ctrl+Shift+I",
							(page) => page.toggleDevTools?.(),
						),
						{ type: "separator" },
						{ role: "resetZoom" },
						{ role: "zoomIn" },
						{ role: "zoomOut" },
						{ type: "separator" },
						{ role: "togglefullscreen" },
					],
				},
				{ role: "windowMenu" },
			]),
		);
	};

	const leavePage = (windowId: string) => {
		const window = live(windowId);
		const left = window && pages.current(window).id;
		for (const [id, preview] of previews)
			if (preview.owner === windowId && preview.page === left) disposePreview(id);
		options.onLeft?.(windowId);
	};
	const pages = createWindowPages({
		electron: options.electron,
		preload: options.preload,
		onPage: (window, contents) => guardPage(window, contents),
		onShown: options.onShown,
		onLeft: leavePage,
	});
	installApplicationMenu();

	const tellFullscreen = (window: BrowserWindowLike, fullscreen: boolean) => {
		if (window.isDestroyed()) return;
		for (const page of pages.all(window))
			if (!page.isDestroyed()) page.send("hudson:window:fullscreen", fullscreen);
	};
	const guardPage = (window: BrowserWindowLike, contents: WebContentsLike) => {
		contents.setWindowOpenHandler(() => ({ action: "deny" }));
		const guardNavigation = ((event: { preventDefault(): void }, url: string) => {
			if (contents === pages.current(window) && pages.take(window, url)) event.preventDefault();
			else options.onNavigate(window, event, url);
		}) as never;
		contents.on("will-navigate", guardNavigation);
		contents.on("will-redirect", guardNavigation);
		options.onPage?.(window, contents);
	};
	const adopt = (window: BrowserWindowLike, route: string | undefined) => {
		const windowId = String(window.id);
		windows.set(windowId, window);
		state.set(windowId, { sidebar: true });
		guardPage(window, window.webContents);
		window.on("page-title-updated", ((event: { preventDefault(): void }) => {
			if (pages.covers(window)) event.preventDefault();
		}) as never);
		window.on("move", () => scheduleSaveBounds(window));
		window.on("resize", () => {
			pages.resize(window);
			scheduleSaveBounds(window);
		});
		window.on("maximize", () => scheduleSaveBounds(window));
		window.on("unmaximize", () => scheduleSaveBounds(window));
		window.on("enter-full-screen", () => {
			scheduleSaveBounds(window);
			tellFullscreen(window, true);
		});
		window.on("leave-full-screen", () => {
			scheduleSaveBounds(window);
			tellFullscreen(window, false);
		});
		window.on("close", () => {
			const captured = captureBounds(window);
			if (captured !== undefined) {
				latestBounds = captured;
				boundsDirty = true;
			}
			flushBounds(window);
		});
		window.on("closed", () => {
			windows.delete(windowId);
			state.delete(windowId);
			commandSubscribers.delete(windowId);
			for (const [id, preview] of previews) if (preview.owner === windowId) disposePreview(id);
			pages.closed(windowId);
			options.onWindowClosed(windowId);
		});
		if (route !== undefined)
			void Promise.resolve(options.url(route))
				.then((target) =>
					window.isDestroyed() ? undefined : pages.current(window).loadURL(target),
				)
				.catch(() => undefined);
		return windowId;
	};
	const create = (route?: string) => {
		const isPrimary = windows.size === 0;
		const existingWindow = [...windows.values()].find((window) => !window.isDestroyed());
		const baseBounds =
			(existingWindow !== undefined ? captureBounds(existingWindow) : undefined) ??
			latestBounds ??
			(options.boundsPath ? readWindowBounds(options.boundsPath) : undefined);
		const displays = displayScreen ? displayScreen.getAllDisplays() : [];
		const primary = displayScreen ? displayScreen.getPrimaryDisplay() : undefined;
		const bounds = clampWindowBounds(baseBounds, displays, primary, windows.size);
		const window = new options.electron.BrowserWindow({
			...(bounds.x !== undefined && bounds.y !== undefined ? { x: bounds.x, y: bounds.y } : {}),
			width: bounds.width,
			height: bounds.height,
			minWidth: MIN_WINDOW_WIDTH,
			minHeight: MIN_WINDOW_HEIGHT,
			webPreferences: { ...DESKTOP_HARDENED_WEB_PREFERENCES, preload: options.preload },
		});
		if (isPrimary) {
			if (baseBounds?.isFullScreen) window.setFullScreen?.(true);
			else if (baseBounds?.isMaximized) window.maximize?.();
		}
		return adopt(window, route);
	};

	const handlers: NativeHandlers = {
		"hudson:window:state": (_payload, sender) =>
			Effect.succeed({
				windowId: sender.windowId ?? null,
				sidebar: state.get(sender.windowId ?? "")?.sidebar ?? true,
				fullscreen: live(sender.windowId)?.isFullScreen() ?? false,
			}),
		"hudson:window:sidebar": (payload, sender) =>
			Effect.sync(() => {
				const entry = state.get(sender.windowId ?? "");
				if (entry !== undefined) entry.sidebar = payload === true;
				return undefined;
			}),
		"hudson:window:commands": (payload, sender) =>
			Effect.sync(() => {
				const commands = (
					Array.isArray(payload) ? payload : [payload]
				) as readonly MenuCommandItem[];
				if (sender.windowId !== undefined) commandSubscribers.add(sender.windowId);
				installApplicationMenu(commands);
				for (const command of queuedCommands.splice(0)) dispatchCommand(command);
				return undefined;
			}),
		"hudson:window:zoom": (payload, sender) => {
			const window = live(sender.windowId);
			if (window === undefined) return fail("hudson:window:zoom", "The window is gone.");
			return Effect.sync(() => {
				const page = pages.current(window);
				const current = page.getZoomFactor();
				const requested =
					payload === "in"
						? current + 0.1
						: payload === "out"
							? current - 0.1
							: payload === "reset"
								? 1
								: typeof payload === "number"
									? payload
									: (payload as { readonly factor: number }).factor;
				const factor = Math.min(3, Math.max(0.5, Number.isFinite(requested) ? requested : 1));
				page.setZoomFactor(factor);
				for (const preview of previews.values())
					if (preview.owner === sender.windowId) preview.view.webContents.setZoomFactor(factor);
				return undefined;
			});
		},
		"hudson:window:ahead": (payload, sender) => {
			const window = live(sender.windowId);
			if (window === undefined) return fail("hudson:window:ahead", "The window is gone.");
			if (payload === "ready") return Effect.sync(() => pages.ready(window, sender.contentsId));
			if (payload === "drop")
				return Effect.sync(() => {
					if (pages.current(window).id === sender.contentsId) pages.drop(window);
				});
			const { load } = payload as { readonly load: string };
			const turn = pages.turn(window);
			return Effect.promise(async () => {
				const allowed = await options.openAhead?.(load).catch(() => false);
				if (!allowed || window.isDestroyed() || pages.turn(window) !== turn) return undefined;
				if (pages.current(window).id === sender.contentsId) pages.load(window, load);
				return undefined;
			});
		},
		"hudson:preview:attach": (payload, sender) => {
			const input = payload as {
				readonly id: string;
				readonly target: string | { readonly url?: string };
			};
			const url = typeof input.target === "string" ? input.target : (input.target.url ?? "");
			const owner = live(sender.windowId);
			if (owner === undefined || sender.windowId === undefined)
				return fail("hudson:preview:attach", "The window is gone.");
			if (!isLoopbackPreview(url))
				return Effect.fail(
					makePlatformError("permission_denied", "Previews show only local workspace servers.", {
						channel: "hudson:preview:attach",
					}),
				);
			return Effect.tryPromise({
				try: async () => {
					disposePreview(input.id);
					const view = new options.electron.WebContentsView({
						webPreferences: {
							...DESKTOP_HARDENED_WEB_PREFERENCES,
							partition: `hudson-preview-${input.id}`,
						},
					});
					view.webContents.session.setPermissionRequestHandler(((
						_c: unknown,
						_p: unknown,
						respond: (ok: boolean) => void,
					) => respond(false)) as never);
					view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
					const expectedOrigin = new URL(url).origin;
					const guardPreviewNavigation = ((event: { preventDefault(): void }, next: string) => {
						if (!URL.canParse(next) || new URL(next).origin !== expectedOrigin) {
							event.preventDefault();
						}
					}) as never;
					view.webContents.on("will-navigate", guardPreviewNavigation);
					view.webContents.on("will-redirect", guardPreviewNavigation);
					view.setVisible(false);
					view.webContents.setZoomFactor(pages.current(owner).getZoomFactor());
					const surface: ViewParent = pages.viewOf(owner, sender.contentsId) ?? owner.contentView;
					surface.addChildView?.(view);
					previews.set(input.id, {
						owner: sender.windowId ?? "",
						page: sender.contentsId,
						surface,
						view,
					});
					await view.webContents.loadURL(url);
					return undefined;
				},
				catch: (error) =>
					makePlatformError("unavailable", String(error), { channel: "hudson:preview:attach" }),
			});
		},
		"hudson:preview:bounds": (payload, sender) => {
			const input = payload as {
				readonly id: string;
				readonly bounds: { x: number; y: number; width: number; height: number };
			};
			const preview = previews.get(input.id);
			if (preview === undefined || preview.owner !== sender.windowId)
				return fail("hudson:preview:bounds", "That preview is not open in this window.");
			const owner = live(sender.windowId);
			const zoom = owner ? pages.current(owner).getZoomFactor() : 1;
			return Effect.sync(() => {
				preview.view.setBounds({
					x: Math.round(input.bounds.x * zoom),
					y: Math.round(input.bounds.y * zoom),
					width: Math.max(0, Math.round(input.bounds.width * zoom)),
					height: Math.max(0, Math.round(input.bounds.height * zoom)),
				});
				return undefined;
			});
		},
		"hudson:preview:visible": (payload, sender) => {
			const input = payload as { readonly id: string; readonly visible: boolean };
			const preview = previews.get(input.id);
			if (preview === undefined || preview.owner !== sender.windowId)
				return fail("hudson:preview:visible", "That preview is not open in this window.");
			return Effect.sync(() => {
				preview.view.setVisible(input.visible);
				return undefined;
			});
		},
		"hudson:preview:dispose": (payload, sender) =>
			Effect.sync(() => {
				if (previews.get(idOf(payload))?.owner === sender.windowId) disposePreview(idOf(payload));
				return undefined;
			}),
	};

	return {
		handlers,
		send,
		create,
		adopt,
		window: live,
		windowFor: (contentsId: number) =>
			[...windows.entries()].find(
				([, window]) =>
					window.webContents.id === contentsId ||
					(!window.isDestroyed() && pages.all(window).some((page) => page.id === contentsId)),
			),
		page: pages.current,
		open: pages.open,
		all: () => [...windows.values()],
		dispatchCommand,
		flushBounds,
		installApplicationMenu,
	};
}
