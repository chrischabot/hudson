// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/agent-relay.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
import {
	checkoutReloadPrefix,
	extensionProtocolVersion,
	unpackedExtensionId,
} from "../shared/cli-protocol";
import {
	defaultRelayPort,
	extensionReconnectAlarmPeriodMs,
	isJsonObject,
	type JsonObject,
	type PageStatus,
} from "../agent-relay/protocol";
import {
	HUMAN_INPUT_KEY,
	LABS_PDF_KEY,
	MUTE_TABS_KEY,
	humanInput,
	labToggle,
	muteTabs,
	RELAY_ADDRESS_KEY,
	type AgentRelayState,
	type AgentRelayStatus,
	type AgentRelayUpdate,
	type AutoUpdateMode,
	type RelayAutoUpdate,
	type RelayOverrides,
	type RelaySettings,
} from "../shared/protocol";
import { createAgentRelayLog, formatAgentRelayLog } from "./agent-relay/log";
import { AgentGroups } from "./agent-relay/groups";
import { createRelayCommands } from "./agent-relay/commands";
import { createRelayDebugger } from "./agent-relay/debugger";
import { createRelayDiscovery, relayTarget } from "./agent-relay/discovery";
import {
	defaultDiscovered,
	discoveredKeys,
	discoveredRelay,
	isDeliberateClose,
	provenDiscovered,
	shownRelayPort,
} from "./agent-relay/discovered";
import { createRelayGrouping } from "./agent-relay/grouping";
import { createRelayHandshake } from "./agent-relay/handshake";
import {
	ALARM,
	CLOSE_CODES,
	CONNECT_TIMEOUT,
	KEEPALIVE,
	PORT_KEY,
	retryDelay,
	serialize,
	STABLE_AFTER,
	text,
	type AgentBadge,
} from "./agent-relay/wire";
import { installPopupAdoption } from "./agent-relay/popups";
import { DebuggerHub } from "./debugger-hub";
import { DebuggingBarNotice } from "./debugging-bar-notice";
import { HandoffNotice } from "./handoff-notice";
import { PageScripts } from "./page-scripts";
import { TabCleanup } from "./tab-cleanup";
import { ToolbarNotice } from "./toolbar-notice";

export type { AgentBadge };

declare const __OPENCODE_BROWSER_BUILD__: string;

const PENDING_KEY = "agentRelayPendingClicks";
type PendingClick = { tabId: number; lending: boolean };
const pendingClick = (value: unknown): value is PendingClick =>
	isJsonObject(value) && typeof value.tabId === "number" && typeof value.lending === "boolean";

export function createAgentRelay(input: {
	changed: (state: AgentRelayState) => void;
	badgesChanged: () => void;
}) {
	const log = createAgentRelayLog();
	let socket: WebSocket | undefined;
	let starting: Promise<void> | undefined;
	let generation = 0;
	let status: AgentRelayStatus = "offline";
	let scheme: "ws" | "wss" = "ws";
	let host = "127.0.0.1";
	let port = defaultRelayPort;
	let automatic = true;
	let discovered = defaultDiscovered;
	let attempts = 0;
	let retry: ReturnType<typeof setTimeout> | undefined;
	let keepalive: ReturnType<typeof setInterval> | undefined;
	let connectedAt: number | undefined;
	const cdp = { count: 0, errors: 0 };
	const relayTabs = new Set<number>();
	let reloading = false;
	const pageStatuses = new Map<number, PageStatus>();
	const badges = new Map<number, AgentBadge>();
	const pendingAttach = new Map<number, boolean>();
	let closedWhileRestoring: Set<number> | undefined;
	let pendingWrites: Promise<unknown> = Promise.resolve();
	const savePending = () => {
		pendingWrites = pendingWrites
			.then(() => {
				if (!pendingAttach.size) return chrome.storage.session.remove(PENDING_KEY);
				const list = Array.from(pendingAttach, ([tabId, lending]) => ({ tabId, lending }));
				return chrome.storage.session.set({ [PENDING_KEY]: list });
			})
			.catch(() => undefined);
	};
	const cancelPending = (tabId: number) => {
		if (!pendingAttach.delete(tabId)) return false;
		savePending();
		input.badgesChanged();
		return true;
	};
	const unusable = (state: AgentRelayStatus) =>
		state === "unpaired" || state === "untrusted" || state === "incompatible";
	const dropNow = (reason: AgentRelayStatus) => {
		const tabs = pendingAttach.size;
		if (!tabs) return;
		pendingAttach.clear();
		savePending();
		input.badgesChanged();
		log.add("attach.dropped", { reason, tabs });
	};
	const queuedBadge = (lending: boolean): AgentBadge => ({
		text: "…",
		title: lending
			? "Hudson Browse is waiting for Hudson on this Mac, which connects when an agent next uses the browser. Click again to cancel."
			: "Hudson Browse will take this tab back when Hudson connects, which happens when an agent next uses the browser. Click again to cancel.",
	});
	const restored = (async () => {
		const closing = new Set<number>();
		closedWhileRestoring = closing;
		const stored = (await chrome.storage.session.get(PENDING_KEY).catch(() => ({}))) as Record<
			string,
			unknown
		>;
		const list = Array.isArray(stored[PENDING_KEY]) ? stored[PENDING_KEY].filter(pendingClick) : [];
		let dropped = 0;
		for (const { tabId, lending } of list) {
			const tab = await chrome.tabs.get(tabId).catch(() => undefined);
			if (!tab || closing.has(tabId)) {
				dropped++;
				continue;
			}
			pendingAttach.set(tabId, lending);
		}
		closedWhileRestoring = undefined;
		if (dropped) savePending();
		if (list.length)
			log.add("attach.restored", { queued: pendingAttach.size, ...(dropped ? { dropped } : {}) });
		if (unusable(status)) dropNow(status);
		else if (pendingAttach.size) input.badgesChanged();
	})();
	const dropPending = async () => {
		await restored;
		if (unusable(status)) dropNow(status);
	};
	let update: AgentRelayUpdate | undefined;
	let overrides: RelayOverrides | undefined;
	let browser: { id: string; name: string } | undefined;
	let autoUpdate: RelayAutoUpdate | undefined;

	const reload = () => {
		if (reloading) return;
		reloading = true;
		DebuggerHub.freeze();
		setTimeout(() => {
			socket?.close(1000, "Extension reloading");
			chrome.runtime.reload();
		}, 50);
	};

	const reloadCheckout = async (reason: string, mine: number) => {
		if (chrome.runtime.id !== unpackedExtensionId || !reason.startsWith(checkoutReloadPrefix))
			return;
		const build = reason.slice(checkoutReloadPrefix.length);
		if (!(Date.parse(build) > Date.parse(__OPENCODE_BROWSER_BUILD__))) return;
		const file = await fetch(chrome.runtime.getURL("build.json"), { cache: "no-store" });
		if (!file.ok || (await file.json()).build !== build) return;
		const key = "agentRelayReloadBuild";
		if ((await chrome.storage.local.get(key))[key] === build || generation !== mine) return;
		await chrome.storage.local.set({ [key]: build });
		if (generation === mine) reload();
	};

	const snapshot = (): AgentRelayState => {
		const { pairing, skew, codeRejected, unpacked } = handshake.pairingState();
		const shownPort = shownRelayPort(automatic, discovered, port);
		return {
			status,
			pairing,
			tabs: Array.from(relayTabs, (tabId) => {
				const page = pageStatuses.get(tabId);
				return page ? { tabId, status: page } : { tabId };
			}),
			...(update ? { update } : {}),
			...(overrides ? { overrides } : {}),
			...(autoUpdate ? { autoUpdate } : {}),
			...(skew && status === "incompatible" ? { skew } : {}),
			...(codeRejected ? { codeRejected: true } : {}),
			...(unpacked ? { unpacked: true } : {}),
			...(browser && status === "connected" ? { browser } : {}),
			relay: {
				address: `${host === "127.0.0.1" ? "localhost" : host}:${shownPort}`,
				remote: host !== "127.0.0.1",
			},
		};
	};

	const notify = () => input.changed(snapshot());
	const setStatus = (next: AgentRelayStatus) => {
		if (status === next) return;
		log.add("status", { from: status, to: next });
		status = next;
		if (unusable(next)) void dropPending();
		notify();
	};

	const open = () =>
		socket?.readyState === WebSocket.OPEN && handshake.trusted.has(socket) ? socket : undefined;
	const send = (message: JsonObject) => {
		const data = serialize(message);
		if (data === undefined) return log.add("event.dropped", { method: String(message.method) });
		open()?.send(data);
	};

	const forget = (tabId: number) => {
		const known = relayTabs.delete(tabId);
		pageStatuses.delete(tabId);
		void HandoffNotice.clear(tabId);
		void ToolbarNotice.clear(tabId);
		if (known) notify();
	};

	const flushPending = async () => {
		await restored;
		if (!open() || status !== "connected" || !pendingAttach.size) return;
		const queued = Array.from(pendingAttach);
		pendingAttach.clear();
		savePending();
		input.badgesChanged();
		log.add("attach.flush", { tabs: queued.length });
		for (const [tabId, lending] of queued) {
			if (lending) ToolbarNotice.expect(tabId);
			send({ method: "toolbar.clicked", params: { tabId } });
		}
	};

	const canceledAgentTabs = new Set<number>();
	const canceledAgentTabTtlMs = 10_000;

	const releaseCanceledTab = async (tabId: number) => {
		void DebuggingBarNotice.canceled();
		const agentOpened = await TabCleanup.isTracked(tabId).catch(() => true);
		forget(tabId);
		if (badges.delete(tabId)) input.badgesChanged();
		if (agentOpened) {
			canceledAgentTabs.add(tabId);
			setTimeout(() => canceledAgentTabs.delete(tabId), canceledAgentTabTtlMs);
		} else {
			TabCleanup.forget(tabId);
			await grouping.ungroup(tabId, { released: true }).catch((error: unknown) => {
				log.add("debugger.release.error", { tabId, error: text(error) });
			});
		}
		send({ method: "debugger.detached", params: { tabId, reason: "canceled_by_user" } });
	};

	const consumeCanceledUngroup = (tabId: number) => canceledAgentTabs.delete(tabId);

	const lendTab = async (tabId: number) => {
		await TabCleanup.isTracked(tabId).catch(() => undefined);
		TabCleanup.forget(tabId);
		canceledAgentTabs.delete(tabId);
	};

	const sendSettings = async () => {
		if (!open()) return;
		const stored = await chrome.storage.local.get([HUMAN_INPUT_KEY, LABS_PDF_KEY]);
		const settings: RelaySettings = {
			humanInput: humanInput(stored[HUMAN_INPUT_KEY]),
			labs: { pdf: labToggle(stored[LABS_PDF_KEY]) },
		};
		log.add("settings", { humanInput: settings.humanInput, labsPdf: settings.labs.pdf });
		send({ method: "settings", params: settings });
	};

	const grouping = createRelayGrouping({
		log,
		relayTabs,
		currentSocket: () => socket,
		isReloading: () => reloading,
	});

	const debuggerOps = createRelayDebugger({
		log,
		relayTabs,
		notify,
		forget,
		send,
	});

	const resetAndConnect = (reason: string, closeReason?: string) => {
		attempts = 0;
		clearTimeout(retry);
		retry = undefined;
		if (closeReason !== undefined) socket?.close(1000, closeReason);
		void connect(reason);
	};

	const discovery = createRelayDiscovery({
		log,
		current: () => ({ port, automatic }),
		reconnect: (reason) => resetAndConnect(reason),
	});

	const handshake = createRelayHandshake({
		log,
		relayTabs,
		currentSocket: () => socket,
		hostPort: () => ({ host, port }),
		automatic: () => automatic,
		status: () => status,
		snapshot,
		generation: () => generation,
		notify,
		resetAndConnect,
		onAuthenticated: (current, skew) => {
			void sendSettings();
			clearInterval(keepalive);
			keepalive = setInterval(() => {
				if (socket === current) send({ method: "pong" });
			}, KEEPALIVE);
			connectedAt = Date.now();
			discovered = provenDiscovered(discovered, port);
			discovery.noteAuthenticated();
			setStatus(skew ? "incompatible" : "connected");
			handshake.settle(generation);
			void flushPending();
			void grouping
				.ungroupStale()
				.catch((error: unknown) => log.add("ungroupStale.error", { error: text(error) }));
		},
	});

	const commands = createRelayCommands({
		log,
		cdp,
		relayTabs,
		pageStatuses,
		badges,
		currentSocket: () => socket,
		notify,
		badgesChanged: input.badgesChanged,
		forget,
		reload,
		setRelayInfo: (info) => {
			overrides = info.overrides;
			autoUpdate = info.autoUpdate;
			browser = info.browser;
		},
		setUpdateNotice: (notice) => {
			update = notice;
		},
		sendCommand: debuggerOps.sendCommand,
		group: grouping.group,
		ungroup: grouping.ungroup,
		consumeCanceledUngroup,
	});

	const connect = (reason: string) => {
		starting ??= start(reason).finally(() => {
			starting = undefined;
		});
		return starting;
	};

	const schedule = (quiet = false, opened = true) => {
		clearTimeout(retry);
		const delay = retryDelay(attempts, opened);
		attempts = Math.min(attempts + 1, 16);
		if (!quiet) log.add("retry", { ms: delay, attempt: attempts });
		retry = setTimeout(() => {
			retry = undefined;
			void connect("backoff");
		}, delay);
	};

	const start = async (reason: string) => {
		if (socket && socket.readyState <= WebSocket.OPEN) return;
		clearTimeout(retry);
		retry = undefined;
		await handshake.pairingHint();
		const stored = await chrome.storage.local.get([PORT_KEY, RELAY_ADDRESS_KEY, ...discoveredKeys]);
		const target = relayTarget(stored);
		const previous = `${scheme}://${host}:${port}`;
		scheme = target.scheme;
		host = target.host;
		port = target.port;
		automatic = target.automatic;
		discovered = discoveredRelay(stored);
		if (`${scheme}://${host}:${port}` !== previous) notify();
		if (socket && socket.readyState <= WebSocket.OPEN) return;
		const presenceOnly = (await handshake.credential()) === undefined;
		if (presenceOnly) {
			if (status !== "unpaired") log.add("pairing.missing");
			setStatus("unpaired");
		}
		if (socket && socket.readyState <= WebSocket.OPEN) return;
		const url = `${scheme}://${host}:${port}/extension`;
		const mine = ++generation;
		const quiet = status === "offline" && attempts > 1;
		if (!quiet) log.add("connect", { host, port, attempt: attempts, reason, generation: mine });
		const current = new WebSocket(url);
		socket = current;
		let openedAt: number | undefined;
		const timeout = setTimeout(() => {
			if (current.readyState !== WebSocket.CONNECTING) return;
			log.add("connect.timeout", { port, ms: CONNECT_TIMEOUT });
			current.close();
		}, CONNECT_TIMEOUT);
		current.onopen = () => {
			clearTimeout(timeout);
			openedAt = Date.now();
			log.add("open", { port, generation: mine });
			current.send(
				JSON.stringify({
					method: "protocol",
					params: {
						protocolVersion: extensionProtocolVersion,
						...(presenceOnly ? { unpaired: true } : {}),
					},
				}),
			);
			if (presenceOnly) {
				setTimeout(() => {
					if (current.readyState === WebSocket.OPEN) current.close(1000, "Presence sent");
				}, CONNECT_TIMEOUT);
				return;
			}
			void handshake.hello(current).catch((error: unknown) => {
				log.add("hello.error", { error: text(error) });
				current.close(1011, "Handshake failed");
			});
		};
		current.onmessage = (event) => {
			if (presenceOnly || typeof event.data !== "string") return;
			if (handshake.trusted.has(current)) void commands.handle(current, event.data);
			else
				void handshake.verify(current, event.data).catch((error: unknown) => {
					log.add("pairing.error", { error: text(error) });
					current.close(4006, "Relay failed pairing");
				});
		};
		current.onclose = (event) => {
			clearTimeout(timeout);
			current.onopen = current.onmessage = current.onclose = null;
			if (socket !== current) return;
			socket = undefined;
			connectedAt = undefined;
			clearInterval(keepalive);
			keepalive = undefined;
			const lasted = openedAt === undefined ? undefined : Date.now() - openedAt;
			if (lasted !== undefined && lasted >= STABLE_AFTER) attempts = 0;
			if (!quiet || openedAt !== undefined)
				log.add("close", {
					code: event.code,
					meaning: CLOSE_CODES[event.code],
					reason: event.reason || undefined,
					clean: event.wasClean,
					opened: openedAt !== undefined,
					ms: lasted,
				});
			overrides = undefined;
			autoUpdate = undefined;
			browser = undefined;
			handshake.onCloseRefusal(current, event.code);
			if (event.code === 4002 && event.reason === "Extension hello required") {
				handshake.setSkew("update-cli");
				setStatus("incompatible");
			} else if (event.code === 4003) {
				handshake.setSkew(
					/extension-newer/.test(event.reason)
						? "update-cli"
						: /extension-older/.test(event.reason)
							? "update-extension"
							: undefined,
				);
				setStatus("incompatible");
				if (!handshake.trusted.has(current) && new URL(current.url).hostname === "127.0.0.1")
					void reloadCheckout(event.reason, mine).catch(() => {});
			} else if (presenceOnly) setStatus("unpaired");
			else if (event.code === 4004) setStatus("conflict");
			else if (event.code === 4006) setStatus("untrusted");
			else setStatus(openedAt === undefined ? "offline" : "connecting");
			handshake.settle(mine);
			const missed = presenceOnly
				? () => undefined
				: () => schedule(quiet && openedAt === undefined, openedAt !== undefined);
			if (
				discovery.afterClose(
					{
						trusted: handshake.trusted.has(current),
						deliberate: isDeliberateClose(event.code, event.reason),
						code: event.code,
					},
					missed,
				)
			)
				return;
			if (!presenceOnly) schedule(quiet && openedAt === undefined, openedAt !== undefined);
		};
	};

	chrome.debugger.onEvent.addListener((source, method, params) => {
		if (source.tabId === undefined || !relayTabs.has(source.tabId)) return;
		send({
			method: "debugger.event",
			params: {
				tabId: source.tabId,
				method,
				params: isJsonObject(params) ? params : {},
				...(source.sessionId === undefined ? {} : { sessionId: source.sessionId }),
			},
		});
	});
	chrome.debugger.onDetach.addListener((source, reason) => {
		const tabId = source.tabId;
		if (reloading || tabId === undefined || !relayTabs.has(tabId)) return;
		const sessionId = (source as chrome.debugger.DebuggerSession).sessionId;
		log.add("debugger.detached", { tabId, reason, sessionId });
		if (sessionId !== undefined) {
			send({ method: "debugger.detached", params: { tabId, reason, sessionId } });
			return;
		}
		if (reason === "target_closed") {
			void debuggerOps.recover(tabId, reason);
			return;
		}
		if (reason === "canceled_by_user") {
			void releaseCanceledTab(tabId);
			return;
		}
		forget(tabId);
		send({ method: "debugger.detached", params: { tabId, reason } });
	});
	chrome.tabs.onUpdated.addListener((tabId, change) => {
		if (change.url && relayTabs.has(tabId)) void grouping.renameForPage(tabId, change.url);
		if (change.groupId !== undefined) grouping.recountShared();
	});
	chrome.tabs.onAttached.addListener(() => grouping.recountShared());
	chrome.tabGroups.onRemoved.addListener(grouping.onGroupRemoved);
	chrome.runtime.onStartup.addListener(grouping.onBrowserStartup);
	chrome.tabs.onDetached.addListener(() => grouping.recountShared());
	const busy = (tabId: number) => {
		const state = pageStatuses.get(tabId)?.state;
		return state === "waiting" || state === "running";
	};
	TabCleanup.guard(busy);
	PageScripts.keepWhileBusy(busy);
	AgentGroups.keepOpenWhile((tabId) => pageStatuses.get(tabId)?.state === "waiting");
	const tabRemoved = (tabId: number) => {
		canceledAgentTabs.delete(tabId);
		closedWhileRestoring?.add(tabId);
		if (relayTabs.has(tabId)) log.add("tab.removed", { tabId });
		forget(tabId);
		cancelPending(tabId);
		if (badges.delete(tabId)) input.badgesChanged();
		send({ method: "tabs.removed", params: { tabId } });
		grouping.recountShared();
	};
	chrome.tabs.onRemoved.addListener((tabId) => tabRemoved(tabId));
	chrome.tabs.onReplaced.addListener((_addedTabId, removedTabId) => tabRemoved(removedTabId));
	chrome.alarms.onAlarm.addListener((alarm) => {
		if (alarm.name === ALARM) void connect("alarm");
	});
	chrome.storage.onChanged.addListener((changes, area) => {
		if (area === "local" && (HUMAN_INPUT_KEY in changes || LABS_PDF_KEY in changes))
			void sendSettings();
		if (area === "local" && MUTE_TABS_KEY in changes)
			void TabCleanup.setMuted(muteTabs(changes[MUTE_TABS_KEY]?.newValue) === "on").catch(
				() => undefined,
			);
	});
	chrome.storage.onChanged.addListener(handshake.onPairingStorageChanged);
	installPopupAdoption({
		log,
		relayTabs,
		send,
		countShared: grouping.countShared,
	});
	void chrome.alarms.create(ALARM, { periodInMinutes: extensionReconnectAlarmPeriodMs / 60_000 });
	void DebuggerHub.restore()
		.then(async () => {
			DebuggerHub.attachedTabs().forEach((tabId) => relayTabs.add(tabId));
			const orphans = [
				...(await TabCleanup.reconcileCreates((tabId) => relayTabs.has(tabId)).catch(() => [])),
				...(await TabCleanup.closeUnattached((tabId) => relayTabs.has(tabId)).catch(() => [])),
			];
			log.add("worker.start", {
				restoredTabs: relayTabs.size,
				...(orphans.length ? { closedOrphans: orphans.length } : {}),
			});
		})
		.then(() => connect("startup"));

	return {
		state: snapshot,
		badge: (tabId: number) => {
			const queued = pendingAttach.get(tabId);
			return queued === undefined ? badges.get(tabId) : queuedBadge(queued);
		},
		async attachTab(tabId: number) {
			log.add("attach.requested", { tabId, connected: !!open() });
			await restored;
			const lending = !relayTabs.has(tabId) && !pendingAttach.has(tabId);
			if (open() && status === "connected") {
				if (cancelPending(tabId)) return;
				if (lending) {
					await lendTab(tabId);
					ToolbarNotice.expect(tabId);
				}
				return send({ method: "toolbar.clicked", params: { tabId } });
			}
			if (cancelPending(tabId)) return;
			if (lending) {
				await lendTab(tabId);
				const blocked = await ToolbarNotice.unavailable(tabId);
				if (blocked) {
					log.add("attach.unavailable", { tabId, reason: blocked });
					return;
				}
			}
			if (unusable(status)) {
				log.add("attach.dropped", { reason: status, tabs: 1 });
				return;
			}
			pendingAttach.set(tabId, lending);
			savePending();
			input.badgesChanged();
			attempts = 0;
			void connect("attach");
		},
		runtimeMessage(
			message: unknown,
			sender: chrome.runtime.MessageSender,
			sendResponse: (response: unknown) => void,
		) {
			if (!isJsonObject(message)) return undefined;
			const tabId = sender.tab?.id;
			if (message.action === "page-status.ready") {
				if (typeof tabId === "number") {
					const page = pageStatuses.get(tabId);
					if (page)
						void chrome.tabs
							.sendMessage(tabId, {
								action: "page-status.set",
								status: HandoffNotice.forPage(tabId, page),
							})
							.catch(() => undefined);
					if (relayTabs.has(tabId)) send({ method: "pageStatus.requested", params: { tabId } });
				}
				return false;
			}
			if (message.action === "handoff.complete") {
				if (typeof tabId === "number" && typeof message.handoffId === "string") {
					log.add("handoff.completed", { tabId, from: "page" });
					send({ method: "handoff.completed", params: { tabId, handoffId: message.handoffId } });
				}
				return false;
			}
			return undefined;
		},
		connectTo: handshake.connectTo,
		setAutoUpdate(mode: AutoUpdateMode) {
			if (!open()) return;
			log.add("settings", { autoUpdate: mode });
			send({ method: "settings", params: { autoUpdate: mode } });
		},
		pairLink: handshake.pairLink,
		reconnect: handshake.reconnect,
		async diagnostics() {
			const entries = await log.entries();
			const manifest = chrome.runtime.getManifest();
			const { pairing } = handshake.pairingState();
			return [
				"Hudson Browse diagnostics",
				`extension: ${manifest.version} (${chrome.runtime.id})`,
				`browser: ${navigator.userAgent}`,
				`relay: ${scheme}://${host}:${port}/extension, protocol ${extensionProtocolVersion}`,
				`pairing: ${pairing}`,
				`status: ${status}${connectedAt ? ` since ${new Date(connectedAt).toISOString()}` : ""}`,
				`reconnect attempts: ${attempts}${retry ? " (retry scheduled)" : ""}`,
				`cdp commands: ${cdp.count} (${cdp.errors} failed)`,
				`agent tabs: ${
					Array.from(relayTabs, (tabId) => {
						const page = pageStatuses.get(tabId);
						return page
							? `${tabId} ${page.state}${page.readOnly ? " read-only" : ""}`
							: String(tabId);
					}).join(", ") || "none"
				}`,
				`generated: ${new Date().toISOString()}`,
				"",
				`log (last ${entries.length}):`,
				formatAgentRelayLog(entries),
			].join("\n");
		},
	};
}
