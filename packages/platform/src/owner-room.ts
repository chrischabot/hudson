import {
	connectOwnerRoom,
	type OwnerRoomDurableStore,
	type OwnerRoomStorage,
} from "@hudson/client";
import { inlineAnswerIntent, requestsAllChangesCommit } from "@hudson/protocol/decisions-executive";
import { base64UrlDecode } from "@hudson/protocol/encoding";

function browserRoomStorage(win: Window): OwnerRoomStorage {
	return {
		get(key) {
			for (const name of ["sessionStorage", "localStorage"] as const) {
				try {
					const value = win[name].getItem(key);
					if (value !== null) return value;
				} catch {}
			}
			return null;
		},
		set(key, value) {
			try {
				win.localStorage.setItem(key, value);
				win.sessionStorage.removeItem(key);
				return;
			} catch {}
			try {
				win.sessionStorage.setItem(key, value);
			} catch {}
		},
		remove(key) {
			for (const name of ["sessionStorage", "localStorage"] as const)
				try {
					win[name].removeItem(key);
				} catch {}
		},
	};
}

function browserRoomDurable(win: Window): OwnerRoomDurableStore {
	let openPromise: Promise<IDBDatabase | undefined> | undefined;
	const invalidate = (expected?: Promise<IDBDatabase | undefined>) => {
		if (!expected || openPromise === expected) {
			openPromise = undefined;
		}
	};
	const openDatabase = (): Promise<IDBDatabase | undefined> => {
		if (openPromise) return openPromise;
		const idb = win.indexedDB;
		if (!idb) return Promise.resolve(undefined);
		let pending: Promise<IDBDatabase | undefined> | undefined;
		let settledInvalid = false;
		const invalidatePending = () => {
			settledInvalid = true;
			if (pending !== undefined) {
				invalidate(pending);
			}
		};
		pending = new Promise<IDBDatabase | undefined>((resolve) => {
			try {
				const open = idb.open("hudson-room-binding", 1);
				open.onupgradeneeded = () => {
					if (!open.result.objectStoreNames.contains("room")) {
						open.result.createObjectStore("room");
					}
				};
				open.onsuccess = () => {
					const database = open.result;
					database.onversionchange = () => {
						invalidatePending();
						database.close();
					};
					database.onclose = () => {
						invalidatePending();
					};
					resolve(database);
				};
				open.onerror = () => {
					invalidatePending();
					resolve(undefined);
				};
			} catch {
				invalidatePending();
				resolve(undefined);
			}
		});
		if (!settledInvalid) {
			openPromise = pending;
		}
		return pending;
	};
	const transact = async (
		key: string,
		value: string | null | undefined,
		initial?: string,
	): Promise<string | null> => {
		const startTx = (database: IDBDatabase) => {
			const tx = database.transaction("room", "readwrite");
			return new Promise<string | null>((resolve, reject) => {
				const records = tx.objectStore("room");
				const req =
					value === undefined
						? records.get(key)
						: value === null
							? records.delete(key)
							: records.put(value, key);
				let stored = value ?? null;
				if (value === undefined)
					req.onsuccess = () => {
						stored = req.result ?? initial ?? null;
						if (req.result === undefined && stored !== null) records.put(stored, key);
					};
				tx.oncomplete = () => resolve(stored);
				tx.onabort = () => reject(tx.error);
			});
		};
		const currentPromise = openDatabase();
		const database = await currentPromise;
		if (!database) return value ?? null;
		let txPromise: Promise<string | null>;
		try {
			txPromise = startTx(database);
		} catch {
			invalidate(currentPromise);
			const reopened = await openDatabase();
			if (!reopened) return value ?? null;
			txPromise = startTx(reopened);
		}
		return await txPromise;
	};
	return {
		get: (key, initial) => transact(key, undefined, initial),
		put: async (key, value) => {
			await transact(key, value);
		},
	};
}

async function pushSubscriptionId(win: Window, seed: string): Promise<string> {
	const digest = new Uint8Array(
		await win.crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed)),
	);
	return `sub_${Array.from(digest.subarray(0, 12), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function subscribeRoomPush(
	win: Window,
	authorizedFetch: (path: string, init: RequestInit) => Promise<Response>,
) {
	const Notice = (win as Window & { readonly Notification?: typeof Notification }).Notification;
	const permission = Notice?.permission;
	if (!permission || permission === "denied") return;
	if (permission === "default") {
		await new Promise<void>((resolve) => {
			const once = { once: true, capture: true } as const;
			win.addEventListener("pointerup", () => resolve(), once);
			win.addEventListener("keydown", () => resolve(), once);
		});
		if ((await Notice?.requestPermission()) !== "granted") return;
	}
	const registration = await win.navigator.serviceWorker.ready;
	const vapidResponse = await authorizedFetch("/room/push", { method: "GET" });
	if (!vapidResponse.ok) return;
	const vapid = (await vapidResponse.json()) as {
		readonly publicKey?: string;
	};
	if (!vapid.publicKey) return;
	const subscription =
		(await registration.pushManager.getSubscription()) ??
		(await registration.pushManager.subscribe({
			userVisibleOnly: true,
			applicationServerKey: base64UrlDecode(vapid.publicKey),
		}));
	const { endpoint, keys } = subscription.toJSON();
	if (!endpoint || !keys?.p256dh || !keys.auth) return;
	const subId = await pushSubscriptionId(win, endpoint);
	const saved = await authorizedFetch("/room/push", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			subId,
			transport: "webpush",
			endpoint,
			keys: { p256dh: keys.p256dh, auth: keys.auth },
		}),
	});
	await saved.text().catch(() => undefined);
}

interface NativePushShell {
	readonly notificationPermission?: () => Promise<{ readonly permission?: string }>;
	readonly currentPush?: () => Promise<{ readonly token?: string }>;
	readonly registerPush?: () => Promise<{ readonly token?: string }>;
}

async function subscribeNativeRoomPush(
	win: Window,
	authorizedFetch: (path: string, init: RequestInit) => Promise<Response>,
) {
	const shell = (
		win as Window & {
			readonly Capacitor?: { readonly Plugins?: { readonly HudsonShell?: NativePushShell } };
		}
	).Capacitor?.Plugins?.HudsonShell;
	if (!shell) return;
	let token = typeof shell.currentPush === "function" ? (await shell.currentPush())?.token : "";
	if (!token && typeof shell.registerPush === "function") {
		const perm =
			typeof shell.notificationPermission === "function"
				? (await shell.notificationPermission())?.permission
				: undefined;
		if (perm !== "granted") return;
		token = (await shell.registerPush())?.token ?? "";
	}
	if (!token) return;
	const subId = await pushSubscriptionId(win, `apns:${token}`);
	const saved = await authorizedFetch("/room/push", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			subId,
			transport: "apns",
			endpoint: token,
		}),
	});
	await saved.text().catch(() => undefined);
}

function takeSharedDraft(win: Window): string | undefined {
	const params = new URLSearchParams(win.location.search);
	const parts: string[] = [];
	let found = false;
	for (const key of ["title", "text", "url"] as const) {
		const value = params.get(key)?.trim();
		if (params.has(key)) {
			found = true;
			params.delete(key);
		}
		if (value) parts.push(value);
	}
	if (!found) return undefined;
	const nextSearch = params.toString();
	win.history.replaceState(
		null,
		"",
		win.location.pathname + (nextSearch ? `?${nextSearch}` : "") + win.location.hash,
	);
	return parts.length > 0 ? parts.join("\n") : undefined;
}

export async function openOwnerRoom(win: Window) {
	const room = await connectOwnerRoom({
		origin: win.location.origin,
		fetch: (url, init) => win.fetch(url, init),
		storage: browserRoomStorage(win),
		durable: browserRoomDurable(win),
		onOnline: (listener) => {
			win.addEventListener("online", listener);
			return () => win.removeEventListener("online", listener);
		},
		takeLinkNonce: () => {
			const fragment = new URLSearchParams(win.location.hash.slice(1));
			const nonce = fragment.get("room");
			if (!nonce) return null;
			fragment.delete("room");
			win.history.replaceState(
				null,
				"",
				win.location.pathname + win.location.search + (fragment.size ? `#${fragment}` : ""),
			);
			return nonce;
		},
	});
	const { info } = room;
	const sharedDraft = takeSharedDraft(win);
	if ("Capacitor" in win) {
		void subscribeNativeRoomPush(win, room.authorizedFetch).catch(() => undefined);
	} else if (win.navigator.serviceWorker) {
		void win.navigator.serviceWorker
			.register("/room-worker.js", { scope: "/" })
			.catch(() => undefined);
		if ("PushManager" in win)
			void subscribeRoomPush(win, room.authorizedFetch).catch(() => undefined);
	}
	let confirmer: ((text: string, command: boolean) => void) | undefined;
	const confirmObjective = (thread: string, text: string) => {
		if (thread !== info.threadId || !info.executive) return;
		const command = text.trim().startsWith("/") || requestsAllChangesCommit(text);
		confirmer?.(text, command);
		return command ? null : undefined;
	};
	const captureDecision = (thread: string, text: string) => {
		if (thread !== info.threadId) return;
		const cards = Array.from(win.document.querySelectorAll<HTMLElement>("[data-decision-view]"));
		if (!cards.length) return undefined;
		const choices = cards.flatMap((card) =>
			Array.from(card.querySelectorAll<HTMLElement>("[data-room-option]")).map((button) =>
				button.dataset.roomOption?.toLowerCase(),
			),
		);
		if (
			!inlineAnswerIntent(
				text,
				choices.filter((option): option is string => typeof option === "string"),
			)
		)
			return undefined;
		return {
			displayed: cards.map((card) => {
				const raw = card.dataset.decisionView;
				if (raw === undefined) throw new Error("Missing decision view payload");
				return JSON.parse(raw);
			}),
		};
	};
	const surfaceKind = win.document.documentElement.dataset.surface;
	const surface: "web" | "desktop" | "mobile" =
		surfaceKind === "desktop" || surfaceKind === "mobile" ? surfaceKind : "web";
	const connection = (win.navigator as { connection?: { saveData?: boolean } }).connection;
	return {
		...room,
		...(sharedDraft !== undefined ? { sharedDraft } : {}),
		surface,
		metered: connection?.saveData === true,
		captureDecision,
		confirmObjective,
		onObjective: (handler: (text: string, command: boolean) => void) => {
			confirmer = handler;
		},
	};
}

export type OwnerRoom = Awaited<ReturnType<typeof openOwnerRoom>>;
