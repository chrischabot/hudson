// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/agent-relay/handshake.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
import {
	extensionCapabilityKeepOpen,
	extensionCapabilityTabRelease,
	extensionCapabilityTabWindows,
	extensionProtocolVersion,
} from "../../shared/cli-protocol";
import {
	defaultRelayPort,
	isJsonObject,
	relayPortHint,
	relayPorts,
} from "../../agent-relay/protocol";
import {
	BROWSER_NAME_KEY,
	RELAY_ADDRESS_KEY,
	relayAddress,
	type AgentRelayState,
	type AgentRelayStatus,
	type PairingSource,
	type ProtocolSkew,
} from "../../shared/protocol";
import {
	ecdhKeyPair,
	normalizePairingCode,
	pairingCodeMaterial,
	pairingProof,
	pairingSessionKey,
	randomNonce,
	sameSecret,
	sessionProof,
	unwrapToken,
	type PairingCode,
} from "../pairing";
import { TabCleanup } from "../tab-cleanup";
import { codePort, relayTarget } from "./discovery";
import { discoveredRelay, shownRelayPort } from "./discovered";
import {
	browserBrand,
	browserName,
	CODE_PORT_KEY,
	CONNECT_TIMEOUT,
	DISCOVERED_KIND_KEY,
	DISCOVERED_PORT_KEY,
	PAIRING_FILE,
	PAIRING_KEY,
	PORT_KEY,
	PROFILE_KEY,
	PROVEN_PORT_KEY,
	SPENT_KEY,
	TOKENS_KEY,
	withTimeout,
	type AgentRelayLog,
	type Credential,
	type Handshake,
} from "./wire";

declare const __OPENCODE_BROWSER_BUILD__: string;

const OWNER_TIMEOUT_MS = 2_000;

type PairingFile = { readonly code?: PairingCode; readonly port?: number };

function loopbackToken(tokens: Record<string, unknown>): string | undefined {
	let found: string | undefined;
	for (const [key, value] of Object.entries(tokens)) {
		if (!key.startsWith("127.0.0.1:") || typeof value !== "string") continue;
		if (!relayPorts.includes(Number(key.slice("127.0.0.1:".length)))) continue;
		found = value;
	}
	return found;
}

export function createRelayHandshake(deps: {
	readonly log: AgentRelayLog;
	readonly relayTabs: Set<number>;
	readonly currentSocket: () => WebSocket | undefined;
	readonly hostPort: () => { readonly host: string; readonly port: number };
	readonly automatic: () => boolean;
	readonly status: () => AgentRelayStatus;
	readonly snapshot: () => AgentRelayState;
	readonly generation: () => number;
	readonly notify: () => void;
	readonly resetAndConnect: (reason: string, closeReason?: string) => void;
	readonly onAuthenticated: (current: WebSocket, skew: ProtocolSkew | undefined) => void;
}) {
	const trusted = new WeakSet<WebSocket>();
	const credentials = new WeakMap<WebSocket, Credential>();
	const handshakes = new WeakMap<WebSocket, Handshake>();
	let tokenRefused: string | undefined;
	let codeRejected = false;
	let clearingCode = false;
	let pairing: PairingSource = "none";
	let unpacked = false;
	let skew: ProtocolSkew | undefined;
	let pairingFileRead: Promise<PairingFile | undefined> | undefined;
	let pairingHintFileCode: string | undefined;

	const outcomes = new Set<{ after: number; resolve: (status: AgentRelayStatus) => void }>();
	const settle = (attempt: number) => {
		const currentStatus = deps.status();
		for (const waiter of outcomes)
			if (attempt > waiter.after) {
				outcomes.delete(waiter);
				waiter.resolve(currentStatus);
			}
	};

	const pairingFile = async () => {
		if (!pairingFileRead) {
			pairingFileRead = fetch(chrome.runtime.getURL(PAIRING_FILE))
				.then((response) => (response.ok ? (response.json() as Promise<unknown>) : undefined))
				.then((value): PairingFile | undefined => {
					if (!isJsonObject(value)) return undefined;
					const code = normalizePairingCode(value.code);
					const port = relayPortHint(value.port);
					return code === undefined && port === undefined
						? undefined
						: { ...(code ? { code } : {}), ...(port ? { port } : {}) };
				})
				.catch(() => undefined);
		}
		const reading = pairingFileRead;
		const file = await reading;
		if (file === undefined && pairingFileRead === reading) pairingFileRead = undefined;
		return file;
	};

	const pairingHint = async () => {
		const stored = await chrome.storage.local.get([
			RELAY_ADDRESS_KEY,
			PORT_KEY,
			DISCOVERED_PORT_KEY,
			DISCOVERED_KIND_KEY,
			PROVEN_PORT_KEY,
			SPENT_KEY,
			PAIRING_KEY,
			TOKENS_KEY,
		]);
		const target = relayTarget(stored);
		if (!target.automatic) return;
		const file = await pairingFile();
		if (file?.code === undefined) return;
		const code = file.code.code;
		if (pairingHintFileCode === code) return;
		const spent = new Set(Array.isArray(stored[SPENT_KEY]) ? (stored[SPENT_KEY] as unknown[]) : []);
		if (spent.has(code)) return;
		if (normalizePairingCode(stored[PAIRING_KEY]) !== undefined) return;
		const tokens = isJsonObject(stored[TOKENS_KEY]) ? stored[TOKENS_KEY] : {};
		if (typeof tokens[`127.0.0.1:${target.port}`] === "string") return;
		const port = file.port;
		if (port === undefined) return;
		deps.log.add("pairing.port", { port });
		if (
			relayPortHint(stored[DISCOVERED_PORT_KEY]) === port &&
			stored[DISCOVERED_KIND_KEY] === "hint"
		) {
			pairingHintFileCode = code;
			return;
		}
		await chrome.storage.local.set({
			[DISCOVERED_PORT_KEY]: port,
			[DISCOVERED_KIND_KEY]: "hint",
		});
		pairingHintFileCode = code;
	};

	const credential = async (): Promise<Credential | undefined> => {
		const { host, port } = deps.hostPort();
		const address = `${host}:${port}`;
		const local = host === "127.0.0.1";
		const automatic = deps.automatic();
		const stored = await chrome.storage.local.get([
			PAIRING_KEY,
			TOKENS_KEY,
			SPENT_KEY,
			CODE_PORT_KEY,
		]);
		const spent = new Set(Array.isArray(stored[SPENT_KEY]) ? (stored[SPENT_KEY] as unknown[]) : []);
		const tokens = isJsonObject(stored[TOKENS_KEY]) ? stored[TOKENS_KEY] : {};
		const own = typeof tokens[address] === "string" ? tokens[address] : undefined;
		const token = local && automatic ? (loopbackToken(tokens) ?? own) : own;
		const entered = normalizePairingCode(stored[PAIRING_KEY]);
		const file = local ? await pairingFile() : undefined;
		const usable = (code: PairingCode | undefined, here: boolean) =>
			here && code !== undefined && !spent.has(code.code) && !(code.legacy && token !== undefined);
		const next: Credential | undefined = usable(
			entered,
			!automatic || port === codePort(stored[CODE_PORT_KEY]),
		)
			? { kind: "code", code: entered!, source: "entered" }
			: token !== undefined && tokenRefused !== address
				? { kind: "token", token }
				: usable(file?.code, !automatic || port === (file?.port ?? defaultRelayPort))
					? { kind: "code", code: file!.code!, source: "bundled" }
					: token !== undefined
						? { kind: "token", token }
						: undefined;
		const source: PairingSource = next?.kind ?? "none";
		if (source !== pairing || unpacked !== (file?.code !== undefined)) {
			pairing = source;
			unpacked = file?.code !== undefined;
			deps.notify();
		}
		return next;
	};

	const spendCode = async (code: string) => {
		const stored = await chrome.storage.local.get([PAIRING_KEY, SPENT_KEY]);
		const spent = Array.isArray(stored[SPENT_KEY])
			? (stored[SPENT_KEY] as unknown[]).filter((value) => typeof value === "string")
			: [];
		await chrome.storage.local.set({
			[SPENT_KEY]: [...spent.filter((value) => value !== code), code].slice(-20),
		});
		if (normalizePairingCode(stored[PAIRING_KEY])?.code === code) {
			clearingCode = true;
			await chrome.storage.local.remove([PAIRING_KEY, CODE_PORT_KEY]);
		}
	};

	const hello = async (current: WebSocket) => {
		const stored = (await chrome.storage.local.get(PROFILE_KEY))[PROFILE_KEY] as
			| { id: string; name?: string }
			| undefined;
		const profile = stored ?? { id: crypto.randomUUID() };
		if (!stored) await chrome.storage.local.set({ [PROFILE_KEY]: profile });
		const using = await credential();
		const name = await browserName();
		const ecdh = using?.kind === "code" ? await ecdhKeyPair() : undefined;
		if (deps.currentSocket() !== current || current.readyState !== WebSocket.OPEN) return;
		if (using === undefined) return current.close(1000, "Not paired");
		const nonce = randomNonce();
		handshakes.set(current, {
			nonce,
			port: Number(new URL(current.url).port),
			credential: using,
			...(ecdh ? { ecdh } : {}),
		});
		credentials.set(current, using);
		setTimeout(() => {
			if (
				deps.currentSocket() === current &&
				current.readyState === WebSocket.OPEN &&
				!trusted.has(current)
			) {
				deps.log.add("pairing.rejected", { reason: "no challenge" });
				current.close(4006, "Relay did not pair");
			}
		}, CONNECT_TIMEOUT);
		const mode = using.kind === "token" ? "token" : using.code.legacy ? "legacy" : "code";
		if (using.kind === "code")
			deps.log.add("pairing.code", { source: using.source, legacy: using.code.legacy });
		current.send(
			JSON.stringify({
				method: "hello",
				params: {
					version: chrome.runtime.getManifest().version,
					build: __OPENCODE_BROWSER_BUILD__,
					protocolVersion: extensionProtocolVersion,
					capabilities: [
						extensionCapabilityTabRelease,
						extensionCapabilityTabWindows,
						extensionCapabilityKeepOpen,
					],
					profileId: profile.id,
					profileName: profile.name ?? "browse",
					browser: browserBrand(),
					...(name ? { name } : {}),
					pairing: { nonce, mode, ...(ecdh ? { ecdh: ecdh.publicKey } : {}) },
				},
			}),
		);
	};

	const adoptToken = async (token: string, code: PairingCode) => {
		await rememberToken(token);
		await spendCode(code.code);
		tokenRefused = undefined;
		codeRejected = false;
		deps.log.add("pairing.token", { legacy: code.legacy });
	};

	const rememberToken = async (token: string) => {
		const { host, port } = deps.hostPort();
		const address = `${host}:${port}`;
		const stored = await chrome.storage.local.get(TOKENS_KEY);
		const tokens = isJsonObject(stored[TOKENS_KEY]) ? stored[TOKENS_KEY] : {};
		const keys = Object.keys(tokens);
		if (tokens[address] === token && keys[keys.length - 1] === address) return;
		const reordered = Object.fromEntries(Object.entries(tokens).filter(([key]) => key !== address));
		reordered[address] = token;
		await chrome.storage.local.set({ [TOKENS_KEY]: reordered });
	};

	const verify = async (current: WebSocket, data: string) => {
		const pending = handshakes.get(current);
		const message = (() => {
			try {
				const parsed: unknown = JSON.parse(data);
				return isJsonObject(parsed) ? parsed : undefined;
			} catch {
				return undefined;
			}
		})();
		const params = isJsonObject(message?.params) ? message.params : undefined;
		const refuse = (reason: string) => {
			handshakes.delete(current);
			deps.log.add("pairing.rejected", { reason });
			if (deps.currentSocket() === current && current.readyState === WebSocket.OPEN)
				current.close(4006, "Relay failed pairing");
		};
		if (!pending)
			return refuse(`unexpected ${String(message?.method ?? message?.id ?? "message")}`);
		const using = pending.credential;
		let token: string | undefined;
		let relayNonce: string;
		if (pending.session) {
			if (
				message?.method !== "auth.token" ||
				!sameSecret(await sessionProof(pending.session.key, "relay"), params?.proof)
			)
				return refuse("wrong code proof");
			token = await unwrapToken(pending.session.key, params?.wrapped);
			relayNonce = pending.session.relayNonce;
		} else {
			const nonce =
				typeof params?.nonce === "string" && /^[A-Za-z0-9_-]{22,128}$/.test(params.nonce)
					? params.nonce
					: undefined;
			if (message?.method !== "auth.challenge" || nonce === undefined)
				return refuse(`unexpected ${String(message?.method ?? message?.id ?? "message")}`);
			relayNonce = nonce;
			if (isJsonObject(params?.protocol)) pending.protocol = params.protocol;
			if (using.kind === "token") {
				if (
					!sameSecret(
						await pairingProof(using.token, "relay", pending.port, relayNonce, pending.nonce),
						params?.proof,
					)
				)
					return refuse("wrong proof");
				token = using.token;
			} else {
				const secret = await pending.ecdh?.secret(params?.ecdh);
				if (!secret || !pending.ecdh) return refuse("no key exchange");
				const transcript = {
					port: pending.port,
					extensionNonce: pending.nonce,
					relayNonce,
					extensionKey: pending.ecdh.publicKey,
					relayKey: String(params?.ecdh),
				};
				const key = await pairingSessionKey(
					await pairingCodeMaterial(using.code),
					secret,
					transcript,
				);
				if (!using.code.legacy) {
					if (deps.currentSocket() !== current || current.readyState !== WebSocket.OPEN) return;
					pending.session = { key, relayNonce };
					current.send(
						JSON.stringify({
							method: "auth.code",
							params: { proof: await sessionProof(key, "extension") },
						}),
					);
					return;
				}
				if (!sameSecret(await sessionProof(key, "relay"), params?.proof))
					return refuse("wrong proof");
				token = await unwrapToken(key, params?.wrapped);
			}
		}
		handshakes.delete(current);
		if (deps.currentSocket() !== current || current.readyState !== WebSocket.OPEN) return;
		if (token === undefined) return refuse("no token");
		if (using.kind === "code") await adoptToken(token, using.code);
		else await rememberToken(token);
		if (deps.currentSocket() !== current || current.readyState !== WebSocket.OPEN) return;
		current.send(
			JSON.stringify({
				method: "auth.response",
				params: {
					proof: await pairingProof(token, "extension", pending.port, pending.nonce, relayNonce),
				},
			}),
		);
		const range = pending.protocol;
		skew =
			typeof range?.version === "number" && extensionProtocolVersion > range.version
				? "update-cli"
				: typeof range?.min === "number" && extensionProtocolVersion < range.min
					? "update-extension"
					: undefined;
		if (deps.automatic() && deps.hostPort().host === "127.0.0.1")
			await chrome.storage.local.set({ [PROVEN_PORT_KEY]: pending.port });
		trusted.add(current);
		tokenRefused = undefined;
		codeRejected = false;
		deps.log.add("pairing.ok", { source: using.kind });
		for (const tabId of Array.from(deps.relayTabs)) {
			const agent = (await withTimeout(TabCleanup.isTracked(tabId), OWNER_TIMEOUT_MS)) === true;
			if (deps.currentSocket() !== current) return;
			current.send(
				JSON.stringify({
					method: "debugger.attached",
					params: { tabId, ...(agent ? { agent: true } : {}) },
				}),
			);
		}
		current.send(JSON.stringify({ method: "ready" }));
		deps.log.add("hello", { tabs: deps.relayTabs.size, protocol: extensionProtocolVersion });
		deps.onAuthenticated(current, skew);
	};

	const onCloseRefusal = (current: WebSocket, code: number) => {
		const used = credentials.get(current);
		if (used && !trusted.has(current) && code === 4006) {
			const { host, port } = deps.hostPort();
			if (used.kind === "token") tokenRefused = `${host}:${port}`;
			else {
				codeRejected = true;
				void spendCode(used.code.code).catch(() => undefined);
			}
		}
	};

	const onPairingStorageChanged = (
		changes: Record<string, chrome.storage.StorageChange>,
		area: string,
	) => {
		if (
			area !== "local" ||
			!(PAIRING_KEY in changes || RELAY_ADDRESS_KEY in changes || BROWSER_NAME_KEY in changes)
		)
			return;
		if (
			!(RELAY_ADDRESS_KEY in changes) &&
			!(BROWSER_NAME_KEY in changes) &&
			clearingCode &&
			changes[PAIRING_KEY]?.newValue === undefined
		) {
			clearingCode = false;
			return;
		}
		if (PAIRING_KEY in changes && changes[PAIRING_KEY]?.newValue !== undefined)
			codeRejected = false;
		deps.log.add("pairing.changed");
		pairingFileRead = undefined;
		deps.resetAndConnect("pairing", "Pairing changed");
	};

	const connectTo = async (
		addressInput: string,
		codeInput: string,
	): Promise<{
		status: AgentRelayStatus | "invalid-address" | "invalid-code";
		address?: string;
	}> => {
		const address = relayAddress(addressInput);
		if (address === undefined) return { status: "invalid-address" };
		const code = codeInput.trim() === "" ? undefined : normalizePairingCode(codeInput);
		if (codeInput.trim() !== "" && code === undefined) return { status: "invalid-code" };
		const before = await chrome.storage.local.get([
			RELAY_ADDRESS_KEY,
			PAIRING_KEY,
			PORT_KEY,
			DISCOVERED_PORT_KEY,
			DISCOVERED_KIND_KEY,
			PROVEN_PORT_KEY,
		]);
		const current = deps.hostPort();
		const automatic = deps.automatic();
		const shownPort = shownRelayPort(automatic, discoveredRelay(before), current.port);
		const typedPort =
			automatic &&
			address.host === "127.0.0.1" &&
			address.port !== undefined &&
			relayPorts.includes(address.port)
				? address.port
				: undefined;
		const hinted =
			typedPort !== undefined && (typedPort !== shownPort || before[DISCOVERED_KIND_KEY] === "hint")
				? typedPort
				: undefined;
		const local =
			address.scheme === "ws" &&
			address.host === "127.0.0.1" &&
			(address.port === undefined ||
				hinted !== undefined ||
				(automatic && (address.port === current.port || address.port === shownPort)));
		const hostPort = address.port ? `${address.host}:${address.port}` : address.host;
		const value = local ? "" : address.scheme === "wss" ? `wss://${hostPort}` : hostPort;
		const scannedOnly =
			automatic &&
			hinted === undefined &&
			code !== undefined &&
			before[DISCOVERED_KIND_KEY] !== "hint";
		const codePort =
			hinted ??
			(scannedOnly
				? defaultRelayPort
				: relayTarget({
						[RELAY_ADDRESS_KEY]: value,
						[PORT_KEY]: before[PORT_KEY],
						[DISCOVERED_PORT_KEY]: before[DISCOVERED_PORT_KEY],
					}).port);
		const clearDiscovered = scannedOnly && relayPortHint(before[DISCOVERED_PORT_KEY]) !== undefined;
		const beforeKind = before[DISCOVERED_KIND_KEY] === "hint" ? "hint" : "scan";
		const changed =
			(before[RELAY_ADDRESS_KEY] ?? "") !== value ||
			(code !== undefined && before[PAIRING_KEY] !== code.code) ||
			(hinted !== undefined &&
				(relayPortHint(before[DISCOVERED_PORT_KEY]) !== hinted || beforeKind !== "hint")) ||
			clearDiscovered;
		const outcome = new Promise<AgentRelayStatus>((resolve) => {
			const waiter = { after: deps.generation(), resolve };
			outcomes.add(waiter);
			setTimeout(() => {
				if (outcomes.delete(waiter)) resolve(deps.status());
			}, CONNECT_TIMEOUT + 2_000);
		});
		deps.log.add("relay.configure", {
			address: value || "this computer",
			code: code !== undefined,
		});
		if (code !== undefined) {
			const spent = (await chrome.storage.local.get(SPENT_KEY))[SPENT_KEY];
			if (Array.isArray(spent))
				await chrome.storage.local.set({
					[SPENT_KEY]: spent.filter((entry) => entry !== code.code),
				});
		}
		if (clearDiscovered)
			await chrome.storage.local.remove([DISCOVERED_PORT_KEY, DISCOVERED_KIND_KEY]);
		if (changed)
			await chrome.storage.local.set({
				[RELAY_ADDRESS_KEY]: value,
				...(hinted !== undefined
					? { [DISCOVERED_PORT_KEY]: hinted, [DISCOVERED_KIND_KEY]: "hint" }
					: {}),
				...(code !== undefined
					? {
							[PAIRING_KEY]: code.code,
							[CODE_PORT_KEY]: codePort,
						}
					: {}),
			});
		else {
			pairingFileRead = undefined;
			tokenRefused = undefined;
			deps.resetAndConnect("user", "Checking the connection");
		}
		return { status: await outcome, address: deps.snapshot().relay.address };
	};

	const pairLink = async (input: string, hint?: number) => {
		const code = normalizePairingCode(input);
		if (code === undefined || code.legacy || deps.status() === "connected") return false;
		const port = relayPortHint(hint);
		deps.log.add("pairing.link");
		const stored = await chrome.storage.local.get([RELAY_ADDRESS_KEY, PAIRING_KEY]);
		const saved = relayAddress(stored[RELAY_ADDRESS_KEY]);
		const keepPinned =
			port === undefined &&
			saved?.host === "127.0.0.1" &&
			saved.port !== undefined &&
			!relayPorts.includes(saved.port);
		const address = keepPinned ? (stored[RELAY_ADDRESS_KEY] as string) : "";
		if (port === undefined)
			await chrome.storage.local.remove([DISCOVERED_PORT_KEY, DISCOVERED_KIND_KEY]);
		await chrome.storage.local.set({
			[RELAY_ADDRESS_KEY]: address,
			[PAIRING_KEY]: code.code,
			[CODE_PORT_KEY]: port ?? defaultRelayPort,
			...(port !== undefined ? { [DISCOVERED_PORT_KEY]: port, [DISCOVERED_KIND_KEY]: "hint" } : {}),
		});
		if ((stored[RELAY_ADDRESS_KEY] ?? "") === address && stored[PAIRING_KEY] === code.code)
			deps.resetAndConnect("pairing", "Pairing changed");
		return true;
	};

	const reconnect = () => {
		deps.log.add("reconnect.requested");
		pairingFileRead = undefined;
		tokenRefused = undefined;
		deps.resetAndConnect("user");
	};

	return {
		trusted,
		pairingState: () => ({ pairing, skew, codeRejected, unpacked }),
		setSkew: (next: ProtocolSkew | undefined) => {
			skew = next;
		},
		settle,
		credential,
		pairingHint,
		hello,
		verify,
		onCloseRefusal,
		onPairingStorageChanged,
		connectTo,
		pairLink,
		reconnect,
	};
}
