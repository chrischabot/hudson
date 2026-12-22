import {
	BpBrowserOwnerPairBeginResult,
	BpBrowserOwnerPairListResult,
	type BpExtensionSettings,
} from "@hudson/protocol/bp";
import {
	constantTimeEqual,
	derivedKey,
	hexDecode,
	hexEncode,
	zeroize,
} from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { brokerPreEffectFault } from "../errors.ts";
import type { BrokerLedgerService } from "../ledger.ts";
import { openCustodyBytes, sealCustodyBytes } from "../secrets.ts";
import {
	type BrowserEngineService,
	type BrowserEngineState,
	EXTENSION_SETTINGS_KEY,
	type ExtensionControlRequest,
	type ExtensionPeerState,
	MAX_EXTENSION_PREAUTH,
	MV3_EXTENSION_PROTOCOL_VERSION,
	PAIRING_KEY_CONTEXT,
} from "./types.ts";

export function mergeExtensionSettings(
	current: typeof BpExtensionSettings.Type,
	patch: Readonly<Record<string, unknown>>,
): typeof BpExtensionSettings.Type {
	const idle = patch.idleCloseMinutes;
	return {
		humanInput: typeof patch.humanInput === "boolean" ? patch.humanInput : current.humanInput,
		idleCloseMinutes:
			idle === null || idle === 10 || idle === 30 || idle === 60 ? idle : current.idleCloseMinutes,
	};
}

export function loadOrCreateExtensionPairingKey(
	ledger: BrokerLedgerService,
	masterKey?: Uint8Array<ArrayBuffer>,
): Effect.Effect<Uint8Array<ArrayBuffer>> {
	return Effect.gen(function* () {
		if (!masterKey) {
			const ephemeral = new Uint8Array(new ArrayBuffer(32));
			crypto.getRandomValues(ephemeral);
			return ephemeral;
		}
		const existingSealed = ledger.db
			.query<{ value: string }, []>(
				"SELECT value FROM broker_meta WHERE key = 'extension_pairing_key_sealed'",
			)
			.get();
		if (existingSealed && /^[0-9a-f]+$/iu.test(existingSealed.value)) {
			const opened = yield* Effect.tryPromise(() =>
				openCustodyBytes(masterKey, PAIRING_KEY_CONTEXT, hexDecode(existingSealed.value)),
			).pipe(Effect.orElseSucceed(() => undefined));
			if (opened && opened.byteLength === 32) {
				return opened;
			}
		}
		const generated = new Uint8Array(new ArrayBuffer(32));
		crypto.getRandomValues(generated);
		const sealed = yield* Effect.tryPromise(() =>
			sealCustodyBytes(masterKey, PAIRING_KEY_CONTEXT, generated),
		).pipe(Effect.orDie);
		const sealedHex = hexEncode(sealed);
		ledger.db
			.query(
				"INSERT INTO broker_meta (key, value) VALUES ('extension_pairing_key_sealed', ?) ON CONFLICT(key) DO NOTHING",
			)
			.run(sealedHex);
		ledger.db.query("DELETE FROM broker_meta WHERE key = 'extension_pairing_key_hex'").run();
		const persisted = ledger.db
			.query<{ value: string }, []>(
				"SELECT value FROM broker_meta WHERE key = 'extension_pairing_key_sealed'",
			)
			.get();
		if (persisted && /^[0-9a-f]+$/iu.test(persisted.value)) {
			const opened = yield* Effect.tryPromise(() =>
				openCustodyBytes(masterKey, PAIRING_KEY_CONTEXT, hexDecode(persisted.value)),
			).pipe(Effect.orElseSucceed(() => undefined));
			if (opened && opened.byteLength === 32) {
				zeroize(generated);
				return opened;
			}
		}
		return generated;
	});
}

export function makeExtensionOps(state: BrowserEngineState) {
	const {
		ledger,
		sidecar,
		liveView,
		extensionPeersRef,
		nextTabNumRef,
		tabsRef,
		settingsRef,
		pairingKey,
	} = state;

	const saveSettings = (patch: Readonly<Record<string, unknown>>) =>
		Ref.updateAndGet(settingsRef, (current) => mergeExtensionSettings(current, patch)).pipe(
			Effect.tap((next) =>
				ledger.withTx((db) =>
					db
						.query(
							"INSERT INTO broker_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
						)
						.run(EXTENSION_SETTINGS_KEY, JSON.stringify(next)),
				),
			),
		);

	const pairExtension: BrowserEngineService["pairExtension"] = (input) =>
		Effect.gen(function* () {
			if (input.protocolVersion !== MV3_EXTENSION_PROTOCOL_VERSION) {
				return yield* Effect.fail(
					brokerPreEffectFault("version_unsupported", {
						expected: MV3_EXTENSION_PROTOCOL_VERSION,
						received: input.protocolVersion,
					}),
				);
			}
			const peers = yield* Ref.get(extensionPeersRef);
			if (peers.size >= MAX_EXTENSION_PREAUTH && !peers.has(input.key)) {
				return yield* Effect.fail(
					brokerPreEffectFault("too_large", { reason: "extension_preauth_bounded" }),
				);
			}
			const expected = Buffer.from(
				derivedKey("hudson/extension/pair", input.key, pairingKey),
				"utf8",
			);
			const provided = Buffer.from(input.token, "utf8");
			if (!constantTimeEqual(expected, provided)) {
				return yield* Effect.fail(
					brokerPreEffectFault("not_authenticated", { reason: "bad_extension_token" }),
				);
			}
			const now = yield* Clock.currentTimeMillis;
			const peer: ExtensionPeerState = {
				key: input.key,
				protocolVersion: input.protocolVersion,
				connected: true,
				revoked: false,
				tabs: (input.tabs ?? []).map((t) => ({
					tabId: t.tabId,
					url: t.url,
					title: t.title,
					borrowed: t.borrowed ?? true,
				})),
				capabilities: [...input.capabilities],
				lastSeenAt: now,
			};
			yield* Ref.update(extensionPeersRef, (m) => {
				const next = new Map(m);
				next.set(input.key, peer);
				return next;
			});
			for (const extTab of peer.tabs) {
				const num = yield* Ref.getAndUpdate(nextTabNumRef, (n) => n + 1);
				yield* Ref.update(tabsRef, (m) => {
					if (m.has(extTab.tabId)) return m;
					const next = new Map(m);
					next.set(extTab.tabId, {
						tabId: extTab.tabId,
						numericId: num,
						driverKey: `ext:${input.key}`,
						route: "owner_chrome",
						url: extTab.url,
						title: extTab.title,
						docGen: 1,
						ownership: extTab.borrowed ? "borrowed" : "owned",
						userControl: false,
						startedAt: now,
					});
					return next;
				});
			}
			return { accepted: true, protocolVersion: MV3_EXTENSION_PROTOCOL_VERSION };
		});

	const revokeExtension: BrowserEngineService["revokeExtension"] = (key) =>
		Ref.modify(extensionPeersRef, (m) => {
			const existing = m.get(key);
			if (!existing) return [false, m] as const;
			const next = new Map(m);
			next.set(key, { ...existing, connected: false, revoked: true });
			return [true, next] as const;
		});

	const settings: BrowserEngineService["settings"] = (params) =>
		Effect.gen(function* () {
			if (params.set) yield* saveSettings(params.set);
			const { humanInput, idleCloseMinutes } = yield* Ref.get(settingsRef);
			const current = { humanInput, idleCloseMinutes };
			return {
				result: {
					state: "completed",
					content: [{ type: "text", text: JSON.stringify(current) }],
					structured: current,
					isError: false,
					untrusted: true,
				},
			};
		});

	const relayControl = (request: ExtensionControlRequest) =>
		sidecar.extensionControl
			? sidecar.extensionControl(request)
			: Effect.fail(
					brokerPreEffectFault(
						"unavailable",
						{ reason: "browser_sidecar_unconfigured" },
						"This broker has no browser helper, so Chrome cannot be paired.",
					),
				);

	const decodeRelay =
		<S extends Schema.Top>(schema: S, path: string) =>
		(value: unknown) =>
			Schema.decodeUnknownEffect(schema as unknown as Schema.Decoder<S["Type"], never>)(
				Object.fromEntries(Object.entries(value as object).filter(([, v]) => v !== null)),
			).pipe(
				Effect.mapError(() =>
					brokerPreEffectFault(
						"unavailable",
						{ reason: "relay_reply_invalid", path },
						`The browser relay answered ${path} with an unexpected shape.`,
					),
				),
			);

	const relayPeers = Schema.Struct({
		pairings: Schema.Array(Schema.Struct({ key: Schema.String, connected: Schema.Boolean })),
	});
	const extensionStatus: BrowserEngineService["extensionStatus"] = () =>
		Effect.gen(function* () {
			const local = yield* Ref.get(extensionPeersRef);
			const native = yield* relayControl({ method: "GET", path: "/extension/pairings" }).pipe(
				Effect.flatMap(Schema.decodeUnknownEffect(relayPeers)),
				Effect.map((response) => response.pairings),
				Effect.orElseSucceed(() => []),
			);
			const active = new Set(native.filter((peer) => peer.connected).map((peer) => peer.key));
			for (const peer of local.values()) {
				if (peer.connected && !peer.revoked) active.add(peer.key);
			}
			return { connected: active.size > 0, peerCount: active.size };
		});
	const hasConnectedLocalOwnerChrome = () =>
		extensionStatus().pipe(Effect.map((status) => status.connected));

	const pairBegin: BrowserEngineService["pairBegin"] = (receipt) =>
		relayControl({ method: "POST", path: "/extension/pair", body: { receipt } }).pipe(
			Effect.flatMap(decodeRelay(BpBrowserOwnerPairBeginResult, "/extension/pair")),
		);

	const pairList: BrowserEngineService["pairList"] = () =>
		Effect.gen(function* () {
			const currentSettings = yield* Ref.get(settingsRef);
			const listed = yield* Effect.result(
				Effect.all([
					relayControl({ method: "GET", path: "/extension/pairings" }),
					relayControl({ method: "GET", path: "/managed/health" }),
				]).pipe(
					Effect.flatMap(([pairings, health]) =>
						decodeRelay(
							BpBrowserOwnerPairListResult,
							"/extension/pairings",
						)({
							relay: "running",
							pairings: pairings.pairings,
							pendingCodes: pairings.pendingCodes,
							headless: typeof health.chromium === "string" ? "available" : "unavailable",
							chromium: health.chromium,
							extensionSettings: currentSettings,
						}),
					),
				),
			);
			if (listed._tag === "Success") return listed.success;
			const reason = listed.failure.detail?.reason;
			return {
				relay:
					reason === "hudson_browse_not_found" || reason === "browser_sidecar_unconfigured"
						? "not_installed"
						: "stopped",
				pairings: [],
				pendingCodes: 0,
				headless: "unknown",
				extensionSettings: currentSettings,
				detail: listed.failure.message,
			} as const;
		});

	const pairRevoke: BrowserEngineService["pairRevoke"] = (key) =>
		relayControl({ method: "POST", path: "/extension/revoke", body: { key, forget: true } }).pipe(
			Effect.map((reply) => ({
				revoked: reply.revoked === true,
				dropped: reply.dropped === true,
			})),
		);

	const extensionSettings: BrowserEngineService["extensionSettings"] = (patch) =>
		saveSettings(patch);

	const dispatchOwnerInput = (tabId: string | number, event: Readonly<Record<string, unknown>>) =>
		Effect.gen(function* () {
			const current = yield* Ref.get(settingsRef);
			if (!current.humanInput) {
				return yield* Effect.fail(
					brokerPreEffectFault(
						"denied",
						{ reason: "extension_human_input_disabled" },
						"Owner input is disabled in extension settings.",
					),
				);
			}
			const tabs = yield* Ref.get(tabsRef);
			const key = String(tabId);
			const tab =
				tabs.get(key) ?? [...tabs.values()].find((item) => item.numericId === Number(tabId));
			const targetTabId = tab?.tabId ?? key;
			const eventType = typeof event.type === "string" ? event.type : "";
			if (eventType === "takeover" || eventType === "handback") {
				const now = yield* Clock.currentTimeMillis;
				return yield* liveView.publishControl({
					seq: now,
					tabId: targetTabId,
					kind: eventType === "takeover" ? "owner_control" : "agent_control",
					timestampMs: now,
				});
			}
			const tool =
				eventType === "mouse"
					? event.action === "move"
						? "hover"
						: "click"
					: eventType === "wheel"
						? "scroll"
						: eventType === "key"
							? "press"
							: eventType === "text"
								? "type"
								: eventType === "navigate"
									? "navigate"
									: undefined;
			if (!tool) {
				return yield* Effect.fail(
					brokerPreEffectFault("invalid", { reason: "unsupported_owner_input", eventType }),
				);
			}
			return yield* sidecar.invokeTool({
				tool,
				tabId: targetTabId,
				docGen: tab?.docGen ?? 1,
				args: event,
				route: tab?.route ?? "owner_chrome",
				...(tab?.driverKey !== undefined ? { driverKey: tab.driverKey } : {}),
				...(tab?.profileDir !== undefined ? { profileDir: tab.profileDir } : {}),
			});
		});

	return {
		hasConnectedLocalOwnerChrome,
		pairExtension,
		revokeExtension,
		extensionStatus,
		settings,
		pairBegin,
		pairList,
		pairRevoke,
		extensionSettings,
		dispatchOwnerInput,
	};
}
