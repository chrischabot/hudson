const electron = require("electron");
const {
	app,
	BrowserWindow,
	WebContentsView,
	Menu,
	Tray,
	nativeImage,
	screen,
	session,
	ipcMain,
	protocol,
	dialog,
	systemPreferences,
} = electron;
const {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} = require("node:fs");
const { homedir } = require("node:os");
const { dirname, isAbsolute, join, relative, resolve, sep } = require("node:path");
const Effect = require("effect/Effect");
const { parseHostInvitation } = require("@hudson/protocol/host-invitation");
const { createDesktopMainCoordinator, DESKTOP_HARDENED_WEB_PREFERENCES } = require("./main.ts");
const { DESKTOP_IPC_INVOKE_CHANNELS } = require("@hudson/platform/desktop-ipc");
const { LOCAL_WHITEBOARD_ORIGIN } = require("@hudson/platform/whiteboard");
const BOARD_PAGE = `${LOCAL_WHITEBOARD_ORIGIN}/`;
const { sha256Hex } = require("@hudson/protocol/canonical");
const {
	ARTIFACT_SCHEME,
	ARTIFACT_STATE_CAP_BYTES,
	createArtifactProtocolService,
} = require("./artifact-protocol.ts");
const { createBrowserOverlayController } = require("./browser-view.ts");
const { buildIsolatedPreviewWorldSource } = require("./preview-world.ts");
const { makeDesktopHostBridge, resolveHudsonCommand } = require("./host-bridge.ts");
const { createDesktopWindows } = require("./desktop-windows.ts");
const { createNativeDesktopHandlers } = require("./native-desktop.ts");
const { writeFileAtomic } = require("./native.ts");
const { setUpAccount, signInThroughBrowser } = require("./first-run.ts");
const {
	enrolPageHtml,
	remotePageCsp,
	remotePageHtml,
	SHELL_PAGE_CSP,
} = require("./remote-shell.ts");

const TRAY_ICON_DATA_URL =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABIAAAASCAYAAABWzo5XAAAAJUlEQVR4nGNgGFHgPxSTKz9qEBlhRAjT3yBy5UcNYiA+jIYJAAAWdzvFWlAaKAAAAABJRU5ErkJggg==";

const APP = "hudson-desktop://app";
const PAGES = {
	"/pair": "pair.html",
	"/working": "working.html",
	"/signin": "signin.html",
	"/signin/wait": "signin-wait.html",
	"/signin/failed": "signin-failed.html",
	"/enrol": "enrol",
	"/remote": "remote",
};
const PROJECT = /^\/p\/(proj_[0-7][0-9A-HJKMNP-TV-Z]{25})\/?$/u;
const THREAD = /^\/t\/(thr_[0-7][0-9A-HJKMNP-TV-Z]{25})\/?$/u;
const CHIEF = /^\/(?:chief|today)\/?$/u;
const roomScope = (p) =>
	PROJECT.exec(p)?.[1] ?? THREAD.exec(p)?.[1] ?? (CHIEF.test(p) ? "chief" : undefined);
const INBOX = "/needs-you";
const inboxOf = (href) => {
	const url = new URL(href);
	url.pathname = INBOX;
	return url.href;
};
const roomPath = (p) => roomScope(p) !== undefined;
function hostedRoom(url) {
	const configured = process.env.HUDSON_ROOM_ZONE_ORIGIN;
	if (url.protocol !== "https:" || !configured || !URL.canParse(configured)) return false;
	const zone = new URL(configured);
	return (
		zone.protocol === "https:" &&
		!zone.username &&
		!zone.password &&
		zone.pathname === "/" &&
		!zone.search &&
		!zone.hash &&
		url.port === zone.port &&
		url.hostname.endsWith(`.${zone.hostname}`) &&
		/^r-[0-9a-f]{48}$/u.test(url.hostname.slice(0, -(zone.hostname.length + 1)))
	);
}
const localRoom = (url) =>
	((url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port) || hostedRoom(url)) &&
	!url.username &&
	!url.password &&
	roomPath(url.pathname);
const linked = (url) => localRoom(url) && /^#room=[a-f0-9]{64}$/u.test(url.hash);

function sanitizeDesktopError(error) {
	const raw = error instanceof Error ? error.message : String(error);
	return raw
		.replace(/[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>]+/gu, (match) => {
			if (URL.canParse(match)) {
				const parsed = new URL(match);
				return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
			}
			return match.replace(/\/\/[^/@\s]+@/gu, "//").replace(/[?#].*$/gu, "");
		})
		.replace(/#room=[^\s"'<>]+/gu, "#room=[REDACTED]")
		.replace(/\bBearer\s+[^\s"'<>]+/giu, "Bearer [REDACTED]")
		.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu, "[REDACTED]")
		.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu, "[REDACTED]")
		.replace(
			/\b((?:[A-Za-z0-9_-]*(?:token|secret|password|passwd|api_key|apikey)|code|state|invite)=)"(?:\\.|[^"\\])*"/giu,
			'$1"[REDACTED]"',
		)
		.replace(
			/\b((?:[A-Za-z0-9_-]*(?:token|secret|password|passwd|api_key|apikey)|code|state|invite)=)'(?:\\.|[^'\\])*'/giu,
			"$1'[REDACTED]'",
		)
		.replace(
			/\b((?:[A-Za-z0-9_-]*(?:token|secret|password|passwd|api_key|apikey)|code|state|invite)=)[^\s&"']+/giu,
			"$1[REDACTED]",
		)
		.replace(
			/("(?:[A-Za-z0-9_-]*(?:token|secret|password|passwd|api_key|apikey)|code|state|invite)"\s*:\s*)"(?:\\.|[^"\\])*"/giu,
			'$1"[REDACTED]"',
		)
		.replace(
			/('(?:[A-Za-z0-9_-]*(?:token|secret|password|passwd|api_key|apikey)|code|state|invite)'\s*:\s*)'(?:\\.|[^'\\])*'/giu,
			"$1'[REDACTED]'",
		)
		.replace(
			/\b([A-Za-z0-9_-]*(?:token|secret|password|passwd|api_key|apikey)|code|state|invite)\s*:\s*"(?:\\.|[^"\\])*"/giu,
			'$1: "[REDACTED]"',
		)
		.replace(
			/\b([A-Za-z0-9_-]*(?:token|secret|password|passwd|api_key|apikey)|code|state|invite)\s*:\s*'(?:\\.|[^'\\])*'/giu,
			"$1: '[REDACTED]'",
		)
		.replace(
			/\b([A-Za-z0-9_-]*(?:token|secret|password|passwd|api_key|apikey)|code|state|invite)\s*:\s*(?!\/\/)([^\s,;'"}\]]+)/giu,
			"$1: [REDACTED]",
		);
}

protocol.registerSchemesAsPrivileged([
	{ scheme: "hudson-desktop", privileges: { standard: true, secure: true, supportFetchAPI: true } },
	{
		scheme: ARTIFACT_SCHEME,
		privileges: { standard: true, secure: true, supportFetchAPI: true },
	},
]);

const trial = process.argv.find((value) => value.startsWith("--hudson-update-trial="));
if (trial !== undefined)
	app.whenReady().then(() => {
		writeFileSync(
			trial.slice("--hudson-update-trial=".length),
			JSON.stringify({ version: app.getVersion() }),
		);
		app.exit(0);
	});
else if (!app.requestSingleInstanceLock()) app.quit();
else launch();

function launch() {
	const links = process.argv.filter((value) => /^hudson:\/\//iu.test(value));
	let onLink = (url) => links.push(url);
	let onSecondInstance = () => undefined;
	let onActivate = () => undefined;
	let onBeforeQuit = () => undefined;
	let shouldStayResident = () => process.platform === "darwin";
	let isReady = false;
	let isQuitting = false;
	app.on("open-url", (event, url) => {
		event.preventDefault();
		onLink(url);
	});
	app.on("second-instance", (_event, argv) => {
		onSecondInstance();
		for (const value of argv) if (/^hudson:\/\//iu.test(value)) onLink(value);
	});
	if (app.isPackaged) app.setAsDefaultProtocolClient("hudson");
	app.on("window-all-closed", () => {
		if (isQuitting) {
			app.quit();
			return;
		}
		if (shouldStayResident()) return;
		app.quit();
	});
	app.on("activate", () => {
		if (isReady) onActivate();
	});
	app.on("before-quit", () => {
		isQuitting = true;
		onBeforeQuit();
	});
	app
		.whenReady()
		.then(async () => {
			const desktop = await ready({
				markQuitting: () => {
					isQuitting = true;
				},
				setStayResident: (fn) => {
					shouldStayResident = fn;
				},
				setBeforeQuit: (fn) => {
					onBeforeQuit = fn;
				},
			});
			isReady = true;
			onSecondInstance = desktop.focus;
			onActivate = desktop.focus;
			onLink = desktop.link;
			for (const url of links.splice(0)) desktop.link(url);
		})
		.catch((error) => {
			process.stderr.write(
				`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
			);
			app.exit(1);
		});
}

async function ready(lifecycle) {
	const run = (effect) => Effect.runPromise(effect);
	const os =
		process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
	const target = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
	const userData = app.getPath("userData");
	const preload = join(app.getAppPath(), "preload.cjs");
	const configPath = join(app.getAppPath(), "desktop.json");
	const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {};
	const host = makeDesktopHostBridge({
		home: process.env.HUDSON_HOME ?? join(homedir(), ".hudson"),
		command: resolveHudsonCommand({
			env: process.env,
			packaged: app.isPackaged,
			resourcesPath: process.resourcesPath,
			platform: process.platform,
		}),
	});

	const allowedOrigins = [LOCAL_WHITEBOARD_ORIGIN];
	const registeredRoomOrigins = new Map();
	let passkeyOrigin;
	const allow = (origin) => {
		if (!allowedOrigins.includes(origin)) allowedOrigins.push(origin);
	};
	const registerRoomOrigin = (scope, origin) => {
		if (!scope) return;
		let origins = registeredRoomOrigins.get(scope);
		if (!origins) {
			origins = new Set();
			registeredRoomOrigins.set(scope, origins);
		}
		origins.add(origin);
	};
	const verifyRoomOrigin = async (url) => {
		const scope = roomScope(url.pathname);
		if (!scope) return false;
		if (registeredRoomOrigins.get(scope)?.has(url.origin)) return true;
		const valid = await run(host.owner("room.verifyOrigin", { scope, origin: url.origin }))
			.then((res) => res?.valid === true)
			.catch(() => false);
		if (valid) registerRoomOrigin(scope, url.origin);
		return valid;
	};
	const discovery = host.discovery();
	const identity = discovery
		? await run(host.owner("host.identity")).catch(() => undefined)
		: undefined;
	const daemon = identity && identity.hostId === discovery.hostId ? discovery : undefined;
	const openRoom = async (scope) => {
		const opened = await run(host.owner("room.open", { scope, surface: "desktop" }));
		const url = new URL(String(opened.url));
		if (!linked(url)) throw new Error("The Hudson daemon returned an unusable room link.");
		registerRoomOrigin(scope, url.origin);
		registerRoomOrigin(roomScope(url.pathname), url.origin);
		allow(url.origin);
		return url;
	};

	const saved = join(userData, "owner-room.json");
	const savedRoom = () => {
		try {
			return JSON.parse(readFileSync(saved, "utf8"));
		} catch {
			return undefined;
		}
	};
	const chosen = process.argv
		.find((value) => value.startsWith("--owner-room="))
		?.slice("--owner-room=".length);
	const requested =
		chosen ??
		savedRoom() ??
		(daemon
			? await openRoom("chief")
					.then((url) => url.href)
					.catch(() => undefined)
			: undefined);
	let room =
		typeof requested === "string" && URL.canParse(requested) ? new URL(requested) : undefined;
	if (room && !localRoom(room)) room = undefined;
	if (room && daemon && !(await verifyRoomOrigin(room))) room = undefined;
	if (room) {
		registerRoomOrigin(roomScope(room.pathname), room.origin);
		allow(room.origin);
	}
	let roomHasFreshNonce = Boolean(room && linked(room));

	const warmServiceWorker = async (targetUrl) => {
		if (!URL.canParse(targetUrl)) return;
		const parsed = new URL(targetUrl);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
		const sw = session.defaultSession?.serviceWorkers;
		if (typeof sw?.startWorkerForScope !== "function") return;
		let timer;
		await Promise.race([
			sw.startWorkerForScope(parsed.origin).catch(() => undefined),
			new Promise((resolve) => {
				timer = setTimeout(resolve, 1000);
			}),
		]).finally(() => clearTimeout(timer));
	};

	const routeUrl = async (route) => {
		if (route.startsWith("/app/")) return `${APP}${route.slice(4)}`;
		let target;
		const project = PROJECT.exec(route)?.[1];
		if (project) {
			const opened = await openRoom(project).catch(() => undefined);
			if (opened) target = opened.href;
		}
		if (!target && room) {
			if (roomHasFreshNonce) {
				roomHasFreshNonce = false;
				target = room.href;
			} else if (daemon) {
				const refreshed = await openRoom(roomScope(room.pathname) ?? "chief").catch(
					() => undefined,
				);
				if (refreshed) {
					room = refreshed;
					roomHasFreshNonce = false;
					target = refreshed.href;
				}
			}
			if (!target) target = `${room.origin}${room.pathname}`;
		}
		if (!target) {
			const chief = await openRoom("chief").catch(() => undefined);
			if (!chief) return native.membership.read() ? `${APP}/remote` : `${APP}/pair`;
			room = chief;
			roomHasFreshNonce = false;
			target = chief.href;
		}
		await warmServiceWorker(target);
		return route === INBOX && daemon && chosen === undefined ? inboxOf(target) : target;
	};

	const closedListeners = [];
	let coordinator;
	const show = (window, url) => {
		if (!window.isDestroyed()) void window.webContents.loadURL(url).catch(() => undefined);
	};
	const page = (window, path) => show(window, `${APP}${path}`);
	const enter = async (window, scope = "chief") => {
		const url = await openRoom(scope);
		room = url;
		roomHasFreshNonce = false;
		show(window, scope === "chief" ? inboxOf(url.href) : url.href);
	};
	let signIn;
	let enrolment;
	const shellAction = (window, target) => {
		if (
			target.pathname === "/whiteboard" &&
			window.webContents.getURL().split("?")[0] === `${APP}/pair`
		)
			return show(window, BOARD_PAGE);
		if (target.pathname === "/enrol/start") {
			enrolment = undefined;
			return run(
				native.membership.start({
					origin: target.searchParams.get("origin") ?? "",
					account: target.searchParams.get("account") ?? "",
				}),
			)
				.then((attempt) => {
					enrolment = attempt;
					page(window, "/enrol");
					return run(attempt.approved);
				})
				.then(() => page(window, "/remote"))
				.catch((error) => {
					console.error(`[hudson-desktop] /enrol failed: ${sanitizeDesktopError(error)}`);
					return page(window, "/pair?retry=1");
				})
				.finally(() => {
					enrolment = undefined;
				});
		}
		if (target.pathname === "/connect") {
			const entered = (target.searchParams.get("room") ?? "").trim();
			const joinUrl = URL.canParse(entered) ? new URL(entered) : undefined;
			if (
				(joinUrl?.protocol === "hudson:" && joinUrl.hostname === "join") ||
				/^hudson:\/\/join(?:$|[/?#])/iu.test(entered)
			) {
				return confirmInvitation(window, entered);
			}
			return (
				entered
					? URL.canParse(entered)
						? Promise.resolve(new URL(entered))
						: Promise.reject(new Error("Enter the complete room link."))
					: openRoom("chief")
			)
				.then(async (candidate) => {
					if (!linked(candidate)) throw new Error("Enter the complete room link.");
					if (
						(daemon || PROJECT.test(candidate.pathname)) &&
						!(await verifyRoomOrigin(candidate))
					) {
						throw new Error("Unverified room origin.");
					}
					const candidateScope = roomScope(candidate.pathname);
					if (candidateScope) registerRoomOrigin(candidateScope, candidate.origin);
					allow(candidate.origin);
					room = candidate;
					roomHasFreshNonce = false;
					if (!window.isDestroyed()) show(window, candidate.href);
				})
				.catch((error) => {
					console.error(`[hudson-desktop] /connect failed: ${sanitizeDesktopError(error)}`);
					return page(window, "/pair?retry=1");
				});
		}
		if (target.pathname === "/setup") {
			page(window, "/working");
			return run(setUpAccount(host))
				.then((firstRun) => (firstRun.signedIn ? enter(window) : page(window, "/signin")))
				.catch((error) => {
					console.error(`[hudson-desktop] /setup failed: ${sanitizeDesktopError(error)}`);
					return page(window, "/pair?retry=1");
				});
		}
		if (target.pathname === "/signin/start") {
			signIn?.abort();
			const controller = new AbortController();
			signIn = controller;
			page(window, "/signin/wait");
			return run(
				signInThroughBrowser(host, {
					openExternal: (url) => electron.shell.openExternal(url),
					signal: controller.signal,
					onPhase: () => undefined,
				}),
			)
				.then(() => enter(window))
				.catch((error) => {
					if (!controller.signal.aborted) {
						console.error(`[hudson-desktop] /signin/start failed: ${sanitizeDesktopError(error)}`);
					}
					return page(window, controller.signal.aborted ? "/signin" : "/signin/failed");
				});
		}
		if (target.pathname === "/signin/cancel") {
			signIn?.abort();
			return page(window, "/signin");
		}
		return undefined;
	};

	const onNavigate = (window, event, next) => {
		const target = URL.canParse(next) ? new URL(next) : undefined;
		if (target === undefined) return event.preventDefault();
		if (target.protocol === "hudson-desktop:" && target.host === "app") {
			if (window.webContents.getURL() === BOARD_PAGE && target.href === `${APP}/pair`) return;
			if (!window.webContents.getURL().startsWith(`${APP}/`)) return event.preventDefault();
			if (PAGES[target.pathname] !== undefined) return;
			event.preventDefault();
			void shellAction(window, target);
			return;
		}
		const scope = roomScope(target.pathname);
		if (localRoom(target) && scope && registeredRoomOrigins.get(scope)?.has(target.origin)) return;
		event.preventDefault();
		if (!linked(target)) return;
		void verifyRoomOrigin(target)
			.then((valid) => {
				if (valid && !window.isDestroyed()) {
					allow(target.origin);
					show(window, target.href);
				}
			})
			.catch(() => undefined);
	};

	const windows = createDesktopWindows({
		electron: { BrowserWindow, WebContentsView, Menu, screen },
		preload,
		boundsPath: join(userData, "window-bounds.json"),
		screen,
		url: routeUrl,
		onNavigate,
		openFromMenu: (route) => void run(coordinator.openWindow(route)),
		onWindowClosed: (windowId) => {
			for (const listener of closedListeners) listener(windowId);
			void run(coordinator.closeWindow(windowId));
		},
	});

	const quitPrefsPath = join(userData, "quit-preferences.json");
	const readQuitPreferences = () => {
		try {
			const parsed = JSON.parse(readFileSync(quitPrefsPath, "utf8"));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return {
					confirmQuit: typeof parsed.confirmQuit === "boolean" ? parsed.confirmQuit : true,
					keepInMenuBar: typeof parsed.keepInMenuBar === "boolean" ? parsed.keepInMenuBar : true,
				};
			}
		} catch {}
		return { confirmQuit: true, keepInMenuBar: true };
	};
	const writeQuitPreferences = (prefs) => {
		mkdirSync(userData, { recursive: true });
		writeFileAtomic(quitPrefsPath, new TextEncoder().encode(JSON.stringify(prefs)));
	};
	let quitPrefs = readQuitPreferences();
	let tray = null;

	const passkeyModals = new Map();
	const passkeyWindows = {
		open: ({ url, parentWindowId, signal, onClosed }) =>
			Effect.sync(() => {
				const modalOrigin = new URL(url).origin;
				passkeyOrigin = modalOrigin;
				const parent = windows.window(parentWindowId);
				const modal = new BrowserWindow({
					width: 480,
					height: 640,
					...(parent ? { parent, modal: true } : {}),
					webPreferences: { ...DESKTOP_HARDENED_WEB_PREFERENCES, preload },
				});
				const windowId = `passkey-${modal.id}`;
				passkeyModals.set(modal.webContents.id, { windowId, modal });
				modal.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
				const guardPasskey = (event, next) => {
					if (!URL.canParse(next) || new URL(next).origin !== modalOrigin) event.preventDefault();
				};
				modal.webContents.on("will-navigate", guardPasskey);
				modal.webContents.on("will-redirect", guardPasskey);
				const contentsId = modal.webContents.id;
				modal.on("closed", () => {
					passkeyModals.delete(contentsId);
					onClosed();
				});
				signal.addEventListener("abort", () => modal.isDestroyed() || modal.close(), {
					once: true,
				});
				show(modal, url);
				return windowId;
			}),
		close: (windowId) => {
			for (const entry of passkeyModals.values())
				if (entry.windowId === windowId && !entry.modal.isDestroyed()) entry.modal.close();
		},
	};

	const installRoot = app.isPackaged
		? process.platform === "darwin"
			? resolve(process.execPath, "../../..")
			: dirname(process.execPath)
		: app.getAppPath();
	const updates =
		typeof config.updateOrigin === "string" && Array.isArray(config.releaseKeys)
			? {
					origin: config.updateOrigin,
					trustedKeys: config.releaseKeys.map((key) => ({
						keyId: key.keyId,
						publicKey: Uint8Array.from(Buffer.from(key.publicKey, "base64")),
					})),
					target,
					installRoot,
					trialCommand: (staged, resultFile) =>
						app.isPackaged
							? [
									join(staged, relative(installRoot, process.execPath)),
									`--hudson-update-trial=${resultFile}`,
								]
							: [process.execPath, staged, `--hudson-update-trial=${resultFile}`],
					relaunch: () => {
						app.relaunch();
						app.exit(0);
					},
				}
			: undefined;

	const pageStorageRoot = join(userData, "page-storage");
	const ensureCanonicalPageStorageDir = () => {
		mkdirSync(pageStorageRoot, { recursive: true, mode: 0o700 });
		const st = lstatSync(pageStorageRoot);
		if (st.isSymbolicLink() || !st.isDirectory()) {
			throw new Error("Invalid page-storage directory (symlink rejected).");
		}
		return realpathSync(pageStorageRoot);
	};
	const isInsideCanonicalDir = (candidate, rootDir) => {
		const rel = relative(rootDir, candidate);
		return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
	};
	const resolveConfinedScopeDoc = (scope) => {
		if (!scope?.threadId || !scope?.documentPath || scope.documentPath.includes("\0")) {
			throw new Error("Invalid page-storage scope.");
		}
		const baseDir = scope.allowedRoot ? realpathSync(resolve(scope.allowedRoot)) : undefined;
		const resolvedDoc = baseDir
			? resolve(baseDir, scope.documentPath)
			: resolve(scope.documentPath);
		if (baseDir && !isInsideCanonicalDir(resolvedDoc, baseDir)) {
			throw new Error("Page-storage documentPath escapes allowedRoot.");
		}
		const existingDoc = lstatSync(resolvedDoc, { throwIfNoEntry: false });
		if (existingDoc) {
			const realDoc = realpathSync(resolvedDoc);
			if (baseDir && !isInsideCanonicalDir(realDoc, baseDir)) {
				throw new Error("Page-storage document symlink escapes allowedRoot.");
			}
			return realDoc;
		}
		return resolvedDoc;
	};
	const pageStorageFile = (scope, createDir) => {
		const storageDir = createDir
			? ensureCanonicalPageStorageDir()
			: existsSync(pageStorageRoot)
				? realpathSync(pageStorageRoot)
				: undefined;
		if (!storageDir) return undefined;
		const canonicalDoc = resolveConfinedScopeDoc(scope);
		const threadTag = sha256Hex(scope.threadId).slice(0, 16);
		const scopeHash = sha256Hex(JSON.stringify([scope.hostId, scope.threadId, canonicalDoc]));
		const file = join(storageDir, `${threadTag}_${scopeHash}.json`);
		if (!isInsideCanonicalDir(file, storageDir)) {
			throw new Error("Page-storage file path escaped storage directory.");
		}
		const existing = lstatSync(file, { throwIfNoEntry: false });
		if (existing) {
			if (existing.isSymbolicLink() || !existing.isFile()) {
				throw new Error("Invalid page-storage entry (symlink rejected).");
			}
			const realFile = realpathSync(file);
			if (!isInsideCanonicalDir(realFile, storageDir)) {
				throw new Error("Page-storage entry symlink escapes storage directory.");
			}
		}
		return { storageDir, file, scopeKey: scopeHash };
	};
	const pageStoragePort = {
		getState: (scope) =>
			Effect.try({
				try: () => {
					const targetFile = pageStorageFile(scope, false);
					if (!targetFile || !existsSync(targetFile.file)) return {};
					const parsed = JSON.parse(readFileSync(targetFile.file, "utf8"));
					return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
				},
				catch: () => new Error("Failed to read page-storage entry."),
			}).pipe(Effect.catch(() => Effect.succeed({}))),
		setState: (scope, nextState) =>
			Effect.try({
				try: () => {
					const targetFile = pageStorageFile(scope, true);
					if (!targetFile) throw new Error("Page-storage directory unavailable.");
					const serialized = JSON.stringify(nextState);
					const bytes = Buffer.byteLength(serialized, "utf8");
					if (bytes > ARTIFACT_STATE_CAP_BYTES) {
						throw new Error(
							`413 PageStorage Quota exceeded (${bytes} > ${ARTIFACT_STATE_CAP_BYTES})`,
						);
					}
					writeFileAtomic(targetFile.file, serialized);
					return { scopeKey: targetFile.scopeKey, bytes };
				},
				catch: (error) => (error instanceof Error ? error : new Error(String(error))),
			}),
		deleteByThread: (threadId) =>
			Effect.sync(() => {
				if (typeof threadId !== "string" || threadId.length === 0 || !existsSync(pageStorageRoot)) {
					return 0;
				}
				const storageDir = realpathSync(pageStorageRoot);
				const prefix = `${sha256Hex(threadId).slice(0, 16)}_`;
				let removed = 0;
				for (const name of readdirSync(storageDir)) {
					if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
					const candidate = join(storageDir, name);
					const st = lstatSync(candidate, { throwIfNoEntry: false });
					if (!st || st.isSymbolicLink() || !st.isFile()) continue;
					if (!isInsideCanonicalDir(realpathSync(candidate), storageDir)) continue;
					unlinkSync(candidate);
					removed += 1;
				}
				return removed;
			}),
	};
	const artifactProtocol = await run(createArtifactProtocolService({ storage: pageStoragePort }));

	const artifactViews = new Map();
	const previewBrowserDriver = {
		show: async (id, bounds) => {
			const entry = artifactViews.get(id);
			if (!entry || entry.view.isDestroyed?.()) return;
			const owner = windows.window(entry.owner);
			const zoom = owner?.webContents.getZoomFactor() ?? 1;
			entry.view.setBounds({
				x: Math.round(bounds.left * zoom),
				y: Math.round(bounds.top * zoom),
				width: Math.max(0, Math.round(bounds.width * zoom)),
				height: Math.max(0, Math.round(bounds.height * zoom)),
			});
			entry.view.setVisible(true);
		},
		hide: async (id) => {
			const entry = artifactViews.get(id);
			if (entry && !entry.view.isDestroyed?.()) entry.view.setVisible(false);
		},
		navigate: async (id, url) => {
			const entry = artifactViews.get(id);
			if (entry && !entry.view.isDestroyed?.()) await entry.view.webContents.loadURL(url);
		},
		step: async (id, direction) => {
			const entry = artifactViews.get(id);
			if (!entry || entry.view.isDestroyed?.()) return;
			if (direction === "back" && entry.view.webContents.navigationHistory.canGoBack()) {
				entry.view.webContents.navigationHistory.goBack();
			} else if (
				direction === "forward" &&
				entry.view.webContents.navigationHistory.canGoForward()
			) {
				entry.view.webContents.navigationHistory.goForward();
			} else if (direction === "reload") {
				entry.view.webContents.reload();
			}
		},
		snapshot: async (id) => {
			const entry = artifactViews.get(id);
			if (!entry || entry.view.isDestroyed?.()) return null;
			try {
				const image = await entry.view.webContents.capturePage();
				return image.toDataURL();
			} catch {
				return null;
			}
		},
	};
	const previewOverlayController = createBrowserOverlayController(previewBrowserDriver);
	const disposeArtifactView = (id) => {
		const entry = artifactViews.get(id);
		if (!entry) return;
		artifactViews.delete(id);
		try {
			const owner = windows.window(entry.owner);
			if (owner && !owner.isDestroyed()) owner.contentView.removeChildView(entry.view);
			entry.view.webContents?.close?.();
		} catch {}
	};

	const previewAwareWindowHandlers = {
		...windows.handlers,
		"hudson:preview:attach": (payload, sender) => {
			const input = payload;
			const rawUrl =
				typeof input?.target === "string"
					? input.target
					: (input?.target?.url ?? input?.target?.entryUrl ?? "");
			if (typeof rawUrl === "string" && rawUrl.startsWith(`${ARTIFACT_SCHEME}://`)) {
				const owner = windows.window(sender.windowId);
				if (!owner || sender.windowId === undefined) {
					return windows.handlers["hudson:preview:attach"](payload, sender);
				}
				return Effect.tryPromise({
					try: async () => {
						disposeArtifactView(input.id);
						const view = new WebContentsView({
							webPreferences: {
								...DESKTOP_HARDENED_WEB_PREFERENCES,
								partition: `hudson-artifact-${input.id}`,
							},
						});
						const expectedOrigin = new URL(rawUrl).origin;
						const stateUrl =
							typeof input?.target === "object" && typeof input.target?.stateUrl === "string"
								? input.target.stateUrl
								: `${expectedOrigin}/__hudson_state__`;
						const worldScript = buildIsolatedPreviewWorldSource({ stateUrl });
						view.webContents.session.setPermissionRequestHandler((_c, _p, respond) =>
							respond(false),
						);
						view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
						const guardNav = (event, next) => {
							if (!URL.canParse(next) || new URL(next).origin !== expectedOrigin) {
								event.preventDefault();
							}
						};
						view.webContents.on("will-navigate", guardNav);
						view.webContents.on("will-redirect", guardNav);
						view.webContents.on("dom-ready", () => {
							void view.webContents.mainFrame
								?.executeJavaScriptInIsolatedWorld?.(1, [{ code: worldScript }])
								?.catch(() => undefined);
						});
						view.setVisible(false);
						owner.contentView.addChildView(view);
						artifactViews.set(input.id, { owner: sender.windowId, view, sessionId: input.id });
						await previewOverlayController.setTab(input.id);
						await view.webContents.loadURL(rawUrl);
					},
					catch: (error) => (error instanceof Error ? error : new Error(String(error))),
				});
			}
			return windows.handlers["hudson:preview:attach"](payload, sender);
		},
		"hudson:preview:bounds": (payload, sender) => {
			const input = payload;
			const entry = artifactViews.get(input?.id);
			if (entry && entry.owner === sender.windowId && input?.bounds) {
				return Effect.promise(() =>
					previewBrowserDriver.show(input.id, {
						left: input.bounds.x,
						top: input.bounds.y,
						width: input.bounds.width,
						height: input.bounds.height,
					}),
				);
			}
			return windows.handlers["hudson:preview:bounds"](payload, sender);
		},
		"hudson:preview:visible": (payload, sender) => {
			const input = payload;
			const entry = artifactViews.get(input?.id);
			if (entry && entry.owner === sender.windowId) {
				return Effect.sync(() => {
					if (!entry.view.isDestroyed?.()) entry.view.setVisible(Boolean(input.visible));
				});
			}
			return windows.handlers["hudson:preview:visible"](payload, sender);
		},
		"hudson:preview:dispose": (payload, sender) => {
			const id = typeof payload === "string" ? payload : payload?.id;
			if (typeof id === "string") {
				const entry = artifactViews.get(id);
				if (entry && entry.owner === sender.windowId) disposeArtifactView(id);
				return artifactProtocol
					.disposeSession(id)
					.pipe(Effect.andThen(() => windows.handlers["hudson:preview:dispose"](payload, sender)));
			}
			return windows.handlers["hudson:preview:dispose"](payload, sender);
		},
	};

	const native = createNativeDesktopHandlers(
		{
			os,
			version: app.getVersion(),
			userData,
			host,
			electron: {
				dialog: electron.dialog,
				shell: electron.shell,
				notifications: {
					isSupported: () => electron.Notification.isSupported(),
					create: (options) => new electron.Notification(options),
				},
				app: {
					isPackaged: app.isPackaged,
					setBadgeCount: (count) => app.setBadgeCount(count),
					getAppPath: () => app.getAppPath(),
					relaunch: (options) => app.relaunch(options),
					quit: () => app.quit(),
				},
				execPath: process.execPath,
				powerSaveBlocker: electron.powerSaveBlocker,
				nativeTheme: electron.nativeTheme,
				safeStorage: electron.safeStorage,
			},
			emit: (channel, payload, windowId) =>
				Effect.suspend(() => coordinator.emitEvent(channel, payload, windowId)).pipe(Effect.ignore),
			parentWindow: (windowId) => windows.window(windowId) ?? null,
			onWindowClosed: (listener) => closedListeners.push(listener),
		},
		{
			windowHandlers: previewAwareWindowHandlers,
			openRoute: (route) =>
				Effect.promise(async () => {
					const existing = windows.all().find((window) => !window.isDestroyed());
					if (existing === undefined) return void (await run(coordinator.openWindow(route)));
					existing.show();
					existing.focus();
					show(existing, await routeUrl(route));
				}),
			passkeyWindows,
			updates,
		},
	);

	coordinator = await run(
		createDesktopMainCoordinator({
			os,
			target,
			version: app.getVersion(),
			channel: config.channel ?? "stable",
			resourcesDir: process.resourcesPath,
			hostId: daemon?.hostId,
			artifactProtocol,
			pageStorage: pageStoragePort,
			browserDriver: previewBrowserDriver,
			senderPolicy: {
				appOrigin: APP,
				allowedOrigins,
				requirePreloadBridge: true,
				get passkeyOrigin() {
					return passkeyOrigin;
				},
			},
			...(daemon
				? {
						daemonOptions: {
							socketPath: daemon.ownerSock,
							connectSocket: () =>
								Effect.suspend(() => {
									const current = host.discovery();
									return current
										? Effect.succeed({
												pid: current.pid,
												socketPath: current.ownerSock,
												instanceId: current.hostId,
											})
										: Effect.fail(new Error("The Hudson daemon is not running."));
								}),
						},
					}
				: {}),
			windows: {
				open: (route) => windows.create(route),
				close: (windowId) => windows.window(windowId)?.close(),
			},
			onEvent: (message, windowId) => windows.send(message.channel, message.payload, windowId),
			initialQuitPreferences: quitPrefs,
			onQuitPreferencesChange: (prefs) => {
				quitPrefs = {
					confirmQuit: Boolean(prefs.confirmQuit),
					keepInMenuBar: Boolean(prefs.keepInMenuBar),
				};
				try {
					writeQuitPreferences(quitPrefs);
				} catch {}
				syncTray();
			},
			customHandlers: native.handlers,
		}),
	);

	protocol.handle(ARTIFACT_SCHEME, (request) => run(artifactProtocol.serveRequest(request)));

	protocol.handle("hudson-desktop", (request) => {
		const url = new URL(request.url);
		const file = url.hostname === "app" ? PAGES[url.pathname] : undefined;
		const html = (body, csp) =>
			new Response(body, {
				headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": csp },
			});
		if (url.href === BOARD_PAGE)
			return html(
				'<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Hudson Whiteboard</title></head><body><script type="module" src="./whiteboard.js"></script></body></html>',
				"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
			);
		if (url.href === `${BOARD_PAGE}whiteboard.js`)
			return new Response(readFileSync(join(app.getAppPath(), "whiteboard.js")), {
				headers: { "Content-Type": "text/javascript; charset=utf-8" },
			});
		if (url.hostname === "app" && url.pathname.startsWith("/account/")) {
			const reply = native.membership.serveAccountRequest(url.pathname, request.method);
			return reply ? run(reply) : new Response(null, { status: 404 });
		}
		if (url.hostname === "app" && url.pathname === "/remote.js")
			return new Response(readFileSync(join(app.getAppPath(), "remote.js")), {
				headers: { "Content-Type": "text/javascript; charset=utf-8" },
			});
		if (file === "enrol")
			return enrolment
				? html(enrolPageHtml(enrolment), SHELL_PAGE_CSP)
				: new Response(null, { status: 404 });
		if (file === "remote") {
			const membership = native.membership.read();
			return membership
				? html(remotePageHtml(membership), remotePageCsp(membership))
				: new Response(null, { status: 404 });
		}
		if (file === undefined) return new Response(null, { status: 404 });
		return html(readFileSync(join(app.getAppPath(), file)), SHELL_PAGE_CSP);
	});
	const isFakeMediaStreamEnabled = () =>
		process.argv.includes("--use-fake-device-for-media-stream") ||
		process.argv.includes("--use-fake-ui-for-media-stream");
	const normalizeTrustedOrigin = (raw) => {
		if (raw === LOCAL_WHITEBOARD_ORIGIN || raw === BOARD_PAGE) return LOCAL_WHITEBOARD_ORIGIN;
		if (typeof raw !== "string" || raw.length === 0) return undefined;
		const parsed = URL.parse(raw);
		if (!parsed || parsed.username || parsed.password || parsed.origin === "null") return undefined;
		return parsed.origin;
	};
	const parseTrustedRoomUrl = (raw) => {
		if (typeof raw !== "string" || raw.length === 0 || !URL.canParse(raw)) return undefined;
		const parsed = new URL(raw);
		if (parsed.username || parsed.password || !localRoom(parsed)) return undefined;
		const scope = roomScope(parsed.pathname);
		if (!scope) return undefined;
		return { parsed, scope };
	};
	const isTrustedOwnerRoomAudioTarget = (contents, requestingUrl, expectedOrigin) => {
		if (!contents || contents.isDestroyed?.()) return false;
		if (passkeyModals.has(contents.id)) return false;
		const tracked = windows.windowFor(contents.id);
		if (!tracked || tracked[1].isDestroyed()) return false;
		const currentUrl = typeof contents.getURL === "function" ? contents.getURL() : "";
		if (currentUrl === BOARD_PAGE)
			return (
				contents.mainFrame?.url === BOARD_PAGE &&
				(!requestingUrl || normalizeTrustedOrigin(requestingUrl) === LOCAL_WHITEBOARD_ORIGIN) &&
				(expectedOrigin === undefined ||
					normalizeTrustedOrigin(expectedOrigin) === LOCAL_WHITEBOARD_ORIGIN)
			);
		const current = parseTrustedRoomUrl(currentUrl);
		if (!current) return false;
		const candidateRaw =
			typeof requestingUrl === "string" && requestingUrl.length > 0 ? requestingUrl : currentUrl;
		const candidate = parseTrustedRoomUrl(candidateRaw);
		if (!candidate) return false;
		if (candidate.parsed.origin !== current.parsed.origin || candidate.scope !== current.scope) {
			return false;
		}
		const mainFrameUrl = contents.mainFrame?.url;
		if (typeof mainFrameUrl === "string" && mainFrameUrl.length > 0) {
			const mainFrame = parseTrustedRoomUrl(mainFrameUrl);
			if (
				!mainFrame ||
				mainFrame.parsed.origin !== candidate.parsed.origin ||
				mainFrame.scope !== candidate.scope
			) {
				return false;
			}
		}
		if (expectedOrigin !== undefined) {
			const parsedExpected = normalizeTrustedOrigin(expectedOrigin);
			if (!parsedExpected || candidate.parsed.origin !== parsedExpected) {
				return false;
			}
		}
		return registeredRoomOrigins.get(candidate.scope)?.has(candidate.parsed.origin) === true;
	};
	const displayOwner = (frame, origin) => {
		if (!frame || !origin) return;
		const contents = electron.webContents.fromFrame(frame);
		if (
			!contents ||
			contents.mainFrame !== frame ||
			!isTrustedOwnerRoomAudioTarget(contents, frame.url, origin)
		)
			return;
		const [key, window] = windows.windowFor(contents.id);
		const call = native.displayCall(key, normalizeTrustedOrigin(frame.url));
		if (call) return { call, window };
	};
	require("./whiteboard/display.cjs").installDisplayPicker(electron, displayOwner);
	session.defaultSession.setPermissionRequestHandler((contents, permission, respond, details) => {
		if (permission === "display-capture") {
			respond(
				details?.isMainFrame === true &&
					!!displayOwner(contents?.mainFrame, normalizeTrustedOrigin(details.requestingUrl)),
			);
			return;
		}
		if (
			permission !== "media" ||
			details?.isMainFrame !== true ||
			!Array.isArray(details?.mediaTypes) ||
			details.mediaTypes.length === 0 ||
			!details.mediaTypes.every((type) => type === "audio") ||
			!isTrustedOwnerRoomAudioTarget(contents, details?.requestingUrl)
		) {
			respond(false);
			return;
		}
		if (process.platform === "darwin") {
			const status = systemPreferences?.getMediaAccessStatus?.("microphone");
			if (status === "denied" || status === "restricted") {
				respond(false);
				return;
			}
			if (
				status === "not-determined" &&
				!isFakeMediaStreamEnabled() &&
				typeof systemPreferences?.askForMediaAccess === "function"
			) {
				void systemPreferences.askForMediaAccess("microphone").then(
					(granted) => respond(Boolean(granted)),
					() => respond(false),
				);
				return;
			}
		}
		respond(true);
	});
	session.defaultSession.setPermissionCheckHandler(
		(contents, permission, requestingOrigin, details) => {
			if (permission === "display-capture")
				return (
					details?.isMainFrame === true && !!displayOwner(contents?.mainFrame, requestingOrigin)
				);
			if (
				permission !== "media" ||
				details?.isMainFrame !== true ||
				details?.mediaType !== "audio" ||
				!isTrustedOwnerRoomAudioTarget(contents, details?.requestingUrl, requestingOrigin)
			) {
				return false;
			}
			const requestingParsedOrigin = normalizeTrustedOrigin(requestingOrigin);
			if (!requestingParsedOrigin) return false;
			if (
				typeof details?.securityOrigin === "string" &&
				details.securityOrigin.length > 0 &&
				normalizeTrustedOrigin(details.securityOrigin) !== requestingParsedOrigin
			) {
				return false;
			}
			if (
				typeof details?.embeddingOrigin === "string" &&
				details.embeddingOrigin.length > 0 &&
				normalizeTrustedOrigin(details.embeddingOrigin) !== requestingParsedOrigin
			) {
				return false;
			}
			if (process.platform === "darwin") {
				const status = systemPreferences?.getMediaAccessStatus?.("microphone");
				if (status === "denied" || status === "restricted") return false;
			}
			return true;
		},
	);

	for (const channel of DESKTOP_IPC_INVOKE_CHANNELS)
		ipcMain.handle(channel, async (event, payload) => {
			const frame = event.senderFrame;
			if (!frame || frame !== event.sender.mainFrame) throw new Error("Untrusted desktop frame.");
			const passkey = passkeyModals.get(event.sender.id);
			const windowId = passkey?.windowId ?? windows.windowFor(event.sender.id)?.[0];
			if (windowId === undefined) throw new Error("Untrusted desktop frame.");
			const url = new URL(frame.url);
			if (
				`${url.protocol}//${url.host}` === LOCAL_WHITEBOARD_ORIGIN &&
				(frame.url !== BOARD_PAGE || channel !== "hudson:whiteboard:request")
			)
				throw new Error("This page is limited to the whiteboard.");
			if (channel === "hudson:whiteboard:request") {
				const thread = THREAD.exec(url.pathname)?.[1];
				if (
					(url.hostname !== "127.0.0.1" && url.href !== BOARD_PAGE) ||
					!isTrustedOwnerRoomAudioTarget(event.sender, frame.url) ||
					(payload?.op === "open" && thread && payload.threadId !== thread)
				)
					throw new Error("The whiteboard needs a local, trusted conversation.");
				if (payload?.op === "open") {
					if (!THREAD.test(`/t/${payload.threadId}`) || url.hostname !== "127.0.0.1")
						throw new Error("Invalid whiteboard target.");
					const verified = await run(
						host.owner("room.verifyOrigin", { scope: payload.threadId, origin: url.origin }),
					).catch(() => undefined);
					if (
						!verified?.valid ||
						event.sender.isDestroyed() ||
						event.sender.mainFrame !== frame ||
						event.sender.getURL() !== url.href
					)
						throw new Error("This conversation no longer owns its local room.");
				}
			}
			return run(
				coordinator.invokeFromFrame(channel, payload, {
					url: frame.url,
					isMainFrame: true,
					fromPreloadBridge: true,
					windowId,
					...(passkey ? { isPasskeyRegistrationFrame: true } : {}),
				}),
			);
		});

	const remember = (window) => () => {
		const currentUrl = window.webContents.getURL();
		const location = URL.canParse(currentUrl) ? new URL(currentUrl) : undefined;
		if (location?.pathname === INBOX && location.origin === room?.origin)
			location.pathname = room.pathname;
		const scope = location ? roomScope(location.pathname) : undefined;
		if (
			!location ||
			!localRoom(location) ||
			!scope ||
			!registeredRoomOrigins.get(scope)?.has(location.origin)
		)
			return;
		writeFileSync(`${saved}.tmp`, JSON.stringify(location.origin + location.pathname), {
			mode: 0o600,
		});
		renameSync(`${saved}.tmp`, saved);
	};
	app.on("browser-window-created", (_event, window) => {
		const leave = () => native.closeWhiteboard(windows.windowFor(window.webContents.id)?.[0]);
		window.webContents.on("render-process-gone", leave);
		window.webContents.on("did-start-navigation", (_event, details, inPlace, main) => {
			if (
				typeof details === "object"
					? details?.isMainFrame && !details?.isSameDocument
					: main && !inPlace
			)
				leave();
		});
		window.webContents.on("did-finish-load", remember(window));
		window.webContents.on("did-navigate-in-page", remember(window));
	});

	const connectInvitation = (window, invitation, options) => {
		if (options?.confirmed !== true) return Promise.resolve();
		page(window, "/working");
		return run(native.pair(invitation, { confirmed: true }))
			.then(() => enter(window))
			.catch((error) => {
				console.error(`[hudson-desktop] enrollment failed: ${sanitizeDesktopError(error)}`);
				return page(window, "/pair?retry=1");
			});
	};
	const confirmInvitation = async (window, rawUrl) => {
		if (window.isDestroyed()) return;
		const trimmed = String(rawUrl ?? "").trim();
		let parsed;
		try {
			parsed = parseHostInvitation(trimmed);
		} catch (error) {
			console.error(`[hudson-desktop] invalid invitation link: ${sanitizeDesktopError(error)}`);
			await dialog.showMessageBox(window, {
				type: "error",
				buttons: ["OK"],
				title: "Invalid host invitation",
				message: "That Hudson host invitation link is invalid.",
			});
			if (!window.isDestroyed() && window.webContents.getURL().startsWith(`${APP}/`)) {
				page(window, "/pair?retry=1");
			}
			return;
		}
		const { response } = await dialog.showMessageBox(window, {
			type: "warning",
			buttons: ["Cancel", "Enroll Host"],
			defaultId: 0,
			cancelId: 0,
			title: "Enroll this host?",
			message: "Enroll this host in an external Hudson account?",
			detail: `Control plane: ${parsed.origin}\nAccount: ${parsed.account}`,
		});
		if (response !== 1 || window.isDestroyed()) return;
		return connectInvitation(window, trimmed, { confirmed: true });
	};
	const front = () => {
		if (process.platform === "darwin") app.dock?.show?.();
		const existing = windows.all().find((window) => !window.isDestroyed());
		if (existing) {
			if (existing.isMinimized?.()) existing.restore?.();
			existing.show();
			existing.focus();
			return Promise.resolve(existing);
		}
		return run(coordinator.openWindow(room ? INBOX : "/app/pair")).then((record) =>
			windows.window(record.windowId),
		);
	};

	const requestInteractiveQuit = async () => {
		if (quitPrefs.confirmQuit) {
			const parent = windows.all().find((window) => !window.isDestroyed());
			const dialogOptions = {
				type: "question",
				buttons: ["Cancel", "Quit Hudson"],
				defaultId: 1,
				cancelId: 0,
				title: "Quit Hudson?",
				message: "Quit Hudson?",
				detail: "Active background tasks on this host will continue if the daemon is running.",
			};
			const result = await (parent
				? dialog.showMessageBox(parent, dialogOptions)
				: dialog.showMessageBox(dialogOptions));
			if (result.response !== 1) return;
		}
		lifecycle.markQuitting();
		app.quit();
	};
	function syncTray() {
		if (!quitPrefs.keepInMenuBar) {
			if (tray && !tray.isDestroyed()) tray.destroy();
			tray = null;
			return;
		}
		if (tray && !tray.isDestroyed()) return;
		try {
			const icon = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
			if (process.platform === "darwin") icon.setTemplateImage(true);
			const created = new Tray(icon);
			created.setToolTip("Hudson");
			created.setContextMenu(
				Menu.buildFromTemplate([
					{ label: "Open Hudson", click: () => void front() },
					{
						label: "New Window",
						click: () => void run(coordinator.openWindow(room ? INBOX : "/app/pair")),
					},
					{ type: "separator" },
					{ label: "Quit Hudson", click: () => void requestInteractiveQuit() },
				]),
			);
			created.on("click", () => void front());
			tray = created;
		} catch {
			tray = null;
		}
	}
	lifecycle.setStayResident(
		() =>
			process.platform === "darwin" ||
			(tray !== null && !tray.isDestroyed() && quitPrefs.keepInMenuBar),
	);
	lifecycle.setBeforeQuit(() => {
		for (const id of [...artifactViews.keys()]) disposeArtifactView(id);
		windows.flushBounds();
		if (tray && !tray.isDestroyed()) tray.destroy();
		tray = null;
		void run(coordinator.dispose());
	});
	syncTray();

	await run(
		daemon
			? coordinator
					.start()
					.pipe(Effect.catch(() => coordinator.openWindow(room ? INBOX : "/app/pair")))
			: coordinator.openWindow(room ? INBOX : "/app/pair"),
	);

	return {
		focus: () => void front(),
		link: (url) => {
			const raw = String(url ?? "");
			const parsed = URL.canParse(raw) ? new URL(raw) : undefined;
			if (
				(parsed?.protocol === "hudson:" && parsed.hostname === "join") ||
				/^hudson:\/\/join(?:$|[/?#])/iu.test(raw)
			) {
				void front().then((window) => window && confirmInvitation(window, raw));
				return;
			}
			void front().then(() => run(native.deliverDeepLink(raw)));
		},
	};
}
