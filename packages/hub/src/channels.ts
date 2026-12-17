import { makeChannelAdapter } from "@hudson/channels/adapters";
import type {
	BindingRecord,
	BindingRuntime,
	CarrierFailure,
	CarrierPacket,
	ChannelAdapterService,
	StrangerPolicy,
} from "@hudson/channels/algebra";

export type {
	BindingRecord as HubChannelBindingRecord,
	BindingRuntime as HubChannelBindingRuntime,
	CarrierFailure as HubChannelCarrierFailure,
	ChannelAdapterService as HubChannelAdapterService,
	StrangerPolicy as HubChannelStrangerPolicy,
};

import {
	CHANNEL_MEDIA_TICKET_MAX_LIFETIME_MS,
	makeChannelMediaTicketSigner,
	mediaObjectKey,
} from "@hudson/channels/attachments-edge";

import {
	lookupMoveState,
	normalizeMoveTargetKey,
	openChannelOffer,
} from "@hudson/channels/delivery";

export { lookupMoveState, normalizeMoveTargetKey, openChannelOffer };

import {
	type ChannelGatewayService,
	makeChannelGateway,
	type RegisterBindingInput,
} from "@hudson/channels/gateway";
import type { MirrorFrame } from "@hudson/channels/mirror";
import { ChannelError, type ChannelPlatform } from "@hudson/channels/profiles";
import {
	applyBoundedRetentionCap,
	beginChannelTransaction,
	CHANNEL_AMBIENT_OUTBOX_CAP,
	CHANNEL_AUTO_PRUNE_INTERVAL_MS,
	CHANNEL_INTAKE_RECEIPTS_CAP,
	type ChannelStateSnapshot,
	type ChannelStorageService,
	type ChannelTarget,
	createEmptyChannelState,
	type IdentityRecord,
	identityKey,
	makeInMemoryChannelStorage,
	type PrincipalKind,
	pruneState,
} from "@hudson/channels/storage";
import {
	base64UrlDecode,
	base64UrlEncode,
	hexEncode,
	p256Keygen,
	randomBytes,
	sha256,
	toOwnedBytes,
} from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type { ResolvedPrincipalAuthority } from "./auth.ts";
import { type HubError, hubError, hubErrorResponse, jsonNoStore } from "./errors.ts";
import type { SealedRegistryService } from "./sealed-registry.ts";
import {
	type DurableStoragePort,
	execRun,
	queryAll,
	queryOne,
	type R2BucketPort,
	runTx,
} from "./storage.ts";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

function prefixBounds(prefix: string): readonly [string, string] {
	const last = prefix.charCodeAt(prefix.length - 1);
	return [prefix, `${prefix.slice(0, -1)}${String.fromCharCode(last + 1)}`];
}
const CHANNEL_PLATFORMS = new Set<ChannelPlatform>([
	"telegram",
	"slack",
	"discord",
	"whatsapp",
	"imessage",
	"github",
]);

export function isChannelPlatform(value: unknown): value is ChannelPlatform {
	return typeof value === "string" && CHANNEL_PLATFORMS.has(value as ChannelPlatform);
}

interface PersistedChannelBinding {
	readonly bindingId: string;
	readonly accountId: string;
	readonly jurisdiction: "default" | "eu";
	readonly platform: ChannelPlatform;
	readonly runtime: BindingRuntime;
	readonly generation: number;
	readonly hostId?: string;
	readonly homeEpoch?: number;
	readonly strangerPolicy: StrangerPolicy;
	readonly linkAddress?: string | null;
	readonly inboundPublicKey?: string;
	readonly inboundEpoch?: number;
	readonly active: boolean;
	readonly createdAt: number;
	readonly updatedAt: number;
}

interface PersistedInboundKeyInfo {
	readonly publicKey: Uint8Array<ArrayBuffer>;
	readonly publicKeyBase64Url: string;
	readonly epoch: number;
}

interface PersistedTargetInboundKey {
	readonly targetKey: string;
	readonly hostId: string;
	readonly publicKey: Uint8Array<ArrayBuffer>;
	readonly publicKeyBase64Url: string;
	readonly epoch: number;
}

export interface ChannelBindingStoreApi {
	readonly loadOrCreateInboundKey: () => Effect.Effect<PersistedInboundKeyInfo, HubError>;
	readonly getInboundKey: () => Effect.Effect<PersistedInboundKeyInfo | undefined, HubError>;
	readonly setTargetInboundKey: (params: {
		readonly targetKey: string;
		readonly hostId: string;
		readonly publicKeyBase64Url: string;
		readonly epoch: number;
	}) => Effect.Effect<void, HubError>;
	readonly getTargetInboundKey: (
		targetKey: string,
	) => Effect.Effect<PersistedTargetInboundKey | undefined, HubError>;
	readonly setTargetThreadId: (params: {
		readonly targetKey: string;
		readonly threadId: string;
	}) => Effect.Effect<void, HubError>;
	readonly getTargetThreadId: (targetKey: string) => Effect.Effect<string | undefined, HubError>;
	readonly saveBinding: (params: {
		readonly binding: Omit<PersistedChannelBinding, "createdAt" | "updatedAt" | "active">;
		readonly credentials?: Readonly<Record<string, string>>;
	}) => Effect.Effect<PersistedChannelBinding, HubError>;
	readonly getBinding: (
		bindingId: string,
	) => Effect.Effect<PersistedChannelBinding | undefined, HubError>;
	readonly listBindings: () => Effect.Effect<readonly PersistedChannelBinding[], HubError>;
	readonly deleteBinding: (bindingId: string) => Effect.Effect<boolean, HubError>;
	readonly openBindingCredentials: (
		bindingId: string,
	) => Effect.Effect<Readonly<Record<string, string>> | undefined, HubError>;
	readonly setHostRoute: (params: {
		readonly scopeKey: string;
		readonly hostId: string;
	}) => Effect.Effect<void, HubError>;
	readonly resolveHostForTarget: (
		target: ChannelTarget,
		bindingId?: string,
	) => Effect.Effect<string | null, HubError>;
	readonly persistNotice: (notice: ChannelNoticeRecord) => Effect.Effect<void, HubError>;
	readonly listPersistedNotices: () => Effect.Effect<readonly ChannelNoticeRecord[], HubError>;
}

export function makeChannelBindingStore(
	storage: DurableStoragePort,
	sealedRegistry: SealedRegistryService,
	accountId: string,
): ChannelBindingStoreApi {
	const loadExistingInboundKeySync = (): PersistedInboundKeyInfo | undefined => {
		const row = queryOne<{ value: string }>(
			storage.sql,
			`SELECT value FROM account_meta WHERE key = 'channel_gateway:inbound_key_meta'`,
		);
		if (!row) return undefined;
		try {
			const parsed = JSON.parse(row.value) as {
				readonly publicKeyBase64Url?: unknown;
				readonly epoch?: unknown;
			};
			if (
				typeof parsed.publicKeyBase64Url !== "string" ||
				typeof parsed.epoch !== "number" ||
				!Number.isSafeInteger(parsed.epoch)
			) {
				return undefined;
			}
			const pubBytes = base64UrlDecode(parsed.publicKeyBase64Url);
			if (pubBytes.byteLength !== 65 || pubBytes[0] !== 0x04) {
				return undefined;
			}
			return {
				publicKey: pubBytes,
				publicKeyBase64Url: parsed.publicKeyBase64Url,
				epoch: parsed.epoch,
			};
		} catch {
			return undefined;
		}
	};

	return {
		loadOrCreateInboundKey() {
			return Effect.gen(function* () {
				const existing = yield* runTx(storage, loadExistingInboundKeySync);
				if (existing) return existing;
				const kp = p256Keygen();
				const publicKeyBase64Url = base64UrlEncode(kp.publicKey);
				const epoch = 1;
				yield* sealedRegistry.sealProviderDeposit({
					accountId,
					selector: `channel_gateway_inbound:epoch:${epoch}`,
					actorId: accountId,
					plaintext: kp.privateKey,
				});
				yield* runTx(storage, () => {
					execRun(
						storage.sql,
						`INSERT OR REPLACE INTO account_meta (key, value) VALUES ('channel_gateway:inbound_key_meta', ?)`,
						JSON.stringify({ publicKeyBase64Url, epoch }),
					);
				});
				return {
					publicKey: kp.publicKey,
					publicKeyBase64Url,
					epoch,
				};
			});
		},

		getInboundKey() {
			return runTx(storage, loadExistingInboundKeySync);
		},

		setTargetInboundKey(params) {
			return runTx(storage, () => {
				const normalizedTarget = normalizeMoveTargetKey(params.targetKey);
				execRun(
					storage.sql,
					`INSERT OR REPLACE INTO account_meta (key, value) VALUES (?, ?)`,
					`channel_gateway:target_key:${normalizedTarget}`,
					JSON.stringify({
						targetKey: normalizedTarget,
						hostId: params.hostId,
						publicKeyBase64Url: params.publicKeyBase64Url,
						epoch: params.epoch,
					}),
				);
			});
		},

		getTargetInboundKey(targetKey) {
			return runTx(storage, () => {
				const normalizedTarget = normalizeMoveTargetKey(targetKey);
				const row = queryOne<{ value: string }>(
					storage.sql,
					`SELECT value FROM account_meta WHERE key = ?`,
					`channel_gateway:target_key:${normalizedTarget}`,
				);
				if (!row) return undefined;
				try {
					const parsed = JSON.parse(row.value) as {
						readonly targetKey?: unknown;
						readonly hostId?: unknown;
						readonly publicKeyBase64Url?: unknown;
						readonly epoch?: unknown;
					};
					if (
						typeof parsed.hostId !== "string" ||
						typeof parsed.publicKeyBase64Url !== "string" ||
						typeof parsed.epoch !== "number" ||
						!Number.isSafeInteger(parsed.epoch)
					) {
						return undefined;
					}
					const pubBytes = base64UrlDecode(parsed.publicKeyBase64Url);
					if (pubBytes.byteLength !== 65 || pubBytes[0] !== 0x04) {
						return undefined;
					}
					return {
						targetKey: normalizedTarget,
						hostId: parsed.hostId,
						publicKey: pubBytes,
						publicKeyBase64Url: parsed.publicKeyBase64Url,
						epoch: parsed.epoch,
					};
				} catch {
					return undefined;
				}
			});
		},

		setTargetThreadId(params) {
			return runTx(storage, () => {
				const normalizedTarget = normalizeMoveTargetKey(params.targetKey);
				execRun(
					storage.sql,
					`INSERT OR REPLACE INTO account_meta (key, value) VALUES (?, ?)`,
					`channel_gateway:target_thread:${normalizedTarget}`,
					params.threadId,
				);
			});
		},

		getTargetThreadId(targetKey) {
			return runTx(storage, () => {
				const normalizedTarget = normalizeMoveTargetKey(targetKey);
				const row = queryOne<{ value: string }>(
					storage.sql,
					`SELECT value FROM account_meta WHERE key = ?`,
					`channel_gateway:target_thread:${normalizedTarget}`,
				);
				return row?.value && row.value.length > 0 ? row.value : undefined;
			});
		},

		saveBinding(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				if (params.credentials !== undefined) {
					yield* sealedRegistry.sealProviderDeposit({
						accountId: params.binding.accountId,
						selector: `channel_binding_creds:${params.binding.bindingId}`,
						actorId: params.binding.accountId,
						plaintext: toOwnedBytes(TEXT_ENCODER.encode(JSON.stringify(params.credentials))),
					});
				}
				return yield* runTx(storage, () => {
					const existingRow = queryOne<{ value: string }>(
						storage.sql,
						`SELECT value FROM account_meta WHERE key = ?`,
						`channel_binding:${params.binding.bindingId}`,
					);
					let createdAt = nowMs;
					let preservedHomeEpoch: number | undefined;
					if (existingRow) {
						try {
							const prev = JSON.parse(existingRow.value) as PersistedChannelBinding;
							createdAt = prev.createdAt;
							if (
								typeof prev.homeEpoch === "number" &&
								Number.isSafeInteger(prev.homeEpoch) &&
								prev.homeEpoch >= 1
							) {
								preservedHomeEpoch = prev.homeEpoch;
							}
						} catch {}
					}
					const effectiveHomeEpoch =
						typeof params.binding.homeEpoch === "number" &&
						Number.isSafeInteger(params.binding.homeEpoch) &&
						params.binding.homeEpoch >= 1
							? params.binding.homeEpoch
							: (preservedHomeEpoch ?? 1);
					const record: PersistedChannelBinding = {
						...params.binding,
						homeEpoch: effectiveHomeEpoch,
						active: true,
						createdAt,
						updatedAt: nowMs,
					};
					execRun(
						storage.sql,
						`INSERT OR REPLACE INTO account_meta (key, value) VALUES (?, ?)`,
						`channel_binding:${record.bindingId}`,
						JSON.stringify(record),
					);
					if (record.hostId) {
						execRun(
							storage.sql,
							`INSERT OR REPLACE INTO account_meta (key, value) VALUES (?, ?)`,
							`channel_host:binding:${record.bindingId}`,
							record.hostId,
						);
						execRun(
							storage.sql,
							`INSERT OR REPLACE INTO account_meta (key, value) VALUES ('channel_host:default', ?)`,
							record.hostId,
						);
					}
					return record;
				});
			});
		},

		getBinding(bindingId) {
			return runTx(storage, () => {
				const row = queryOne<{ value: string }>(
					storage.sql,
					`SELECT value FROM account_meta WHERE key = ?`,
					`channel_binding:${bindingId}`,
				);
				if (!row) return undefined;
				try {
					const parsed = JSON.parse(row.value) as PersistedChannelBinding;
					return parsed.active ? parsed : undefined;
				} catch {
					return undefined;
				}
			});
		},

		listBindings() {
			return runTx(storage, () => {
				const rows = queryAll<{ value: string }>(
					storage.sql,
					`SELECT value FROM account_meta WHERE key >= ? AND key < ? ORDER BY key ASC`,
					...prefixBounds("channel_binding:"),
				);
				const out: PersistedChannelBinding[] = [];
				for (const row of rows) {
					try {
						const parsed = JSON.parse(row.value) as PersistedChannelBinding;
						if (parsed.active) out.push(parsed);
					} catch {}
				}
				return out;
			});
		},

		deleteBinding(bindingId) {
			return Effect.gen(function* () {
				const existed = yield* runTx(storage, () => {
					const deleted = execRun(
						storage.sql,
						`DELETE FROM account_meta WHERE key = ?`,
						`channel_binding:${bindingId}`,
					);
					execRun(
						storage.sql,
						`DELETE FROM account_meta WHERE key = ?`,
						`channel_host:binding:${bindingId}`,
					);
					return deleted > 0;
				});
				yield* sealedRegistry
					.deleteEntry("provider_deposit", `channel_binding_creds:${bindingId}`)
					.pipe(Effect.ignore);
				return existed;
			});
		},

		openBindingCredentials(bindingId) {
			return Effect.gen(function* () {
				const binding = yield* runTx(storage, () => {
					const row = queryOne<{ value: string }>(
						storage.sql,
						`SELECT value FROM account_meta WHERE key = ?`,
						`channel_binding:${bindingId}`,
					);
					if (!row) return undefined;
					try {
						return JSON.parse(row.value) as PersistedChannelBinding;
					} catch {
						return undefined;
					}
				});
				if (!binding) return undefined;
				const plain = yield* sealedRegistry
					.openProviderDeposit({
						accountId: binding.accountId,
						selector: `channel_binding_creds:${bindingId}`,
					})
					.pipe(Effect.orElseSucceed(() => undefined));
				if (!plain) return undefined;
				try {
					return JSON.parse(TEXT_DECODER.decode(plain)) as Readonly<Record<string, string>>;
				} catch {
					return undefined;
				}
			});
		},

		setHostRoute(params) {
			return runTx(storage, () => {
				execRun(
					storage.sql,
					`INSERT OR REPLACE INTO account_meta (key, value) VALUES (?, ?)`,
					`channel_host:${params.scopeKey}`,
					params.hostId,
				);
			});
		},

		resolveHostForTarget(target, bindingId) {
			return runTx(storage, () => {
				if (target.kind === "manager") {
					const mgrMeta = queryOne<{ value: string }>(
						storage.sql,
						`SELECT value FROM account_meta WHERE key = ?`,
						`channel_host:manager:${target.projectId}`,
					);
					if (mgrMeta?.value) return mgrMeta.value;
				}
				if (target.kind === "chief") {
					const chiefMeta = queryOne<{ value: string }>(
						storage.sql,
						`SELECT value FROM account_meta WHERE key = 'channel_host:chief'`,
					);
					if (chiefMeta?.value) return chiefMeta.value;
				}
				if (bindingId) {
					const bHost = queryOne<{ value: string }>(
						storage.sql,
						`SELECT value FROM account_meta WHERE key = ?`,
						`channel_host:binding:${bindingId}`,
					);
					if (bHost?.value) return bHost.value;
				}
				const defaultHost = queryOne<{ value: string }>(
					storage.sql,
					`SELECT value FROM account_meta WHERE key = 'channel_host:default'`,
				);
				if (defaultHost?.value) return defaultHost.value;
				const activeHost = queryOne<{ host_id: string }>(
					storage.sql,
					`SELECT host_id FROM principals
					 WHERE kind = 'host' AND revoked_at IS NULL AND host_id IS NOT NULL
					 ORDER BY added_seq ASC LIMIT 1`,
				);
				return activeHost?.host_id ?? null;
			});
		},

		persistNotice(notice) {
			return runTx(storage, () => {
				execRun(
					storage.sql,
					`INSERT OR REPLACE INTO account_meta (key, value) VALUES (?, ?)`,
					`channel_notice:${notice.noticeId}`,
					JSON.stringify(notice),
				);
			});
		},

		listPersistedNotices() {
			return runTx(storage, () => {
				const rows = queryAll<{ value: string }>(
					storage.sql,
					`SELECT value FROM account_meta WHERE key >= ? AND key < ? ORDER BY key ASC`,
					...prefixBounds("channel_notice:"),
				);
				const out: ChannelNoticeRecord[] = [];
				for (const row of rows) {
					try {
						out.push(JSON.parse(row.value) as ChannelNoticeRecord);
					} catch {}
				}
				return out;
			});
		},
	};
}

const DURABLE_STATE_META_KEY = "channel_gateway:durable_state";

function encodeDurableValue(value: unknown): unknown {
	if (value instanceof Uint8Array) {
		return { __t: "u8", v: base64UrlEncode(value) };
	}
	if (value instanceof Map) {
		const entries: [unknown, unknown][] = [];
		for (const [k, v] of value.entries()) {
			entries.push([encodeDurableValue(k), encodeDurableValue(v)]);
		}
		return { __t: "map", v: entries };
	}
	if (value instanceof Set) {
		const items: unknown[] = [];
		for (const v of value.values()) {
			items.push(encodeDurableValue(v));
		}
		return { __t: "set", v: items };
	}
	if (Array.isArray(value)) {
		return value.map(encodeDurableValue);
	}
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			if (v !== undefined) {
				out[k] = encodeDurableValue(v);
			}
		}
		return out;
	}
	return value;
}

function decodeDurableValue(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(decodeDurableValue);
	}
	if (value !== null && typeof value === "object") {
		const obj = value as Record<string, unknown>;
		if (obj.__t === "u8" && typeof obj.v === "string") {
			return base64UrlDecode(obj.v);
		}
		if (obj.__t === "map" && Array.isArray(obj.v)) {
			const map = new Map<unknown, unknown>();
			for (const entry of obj.v) {
				if (Array.isArray(entry) && entry.length === 2) {
					map.set(decodeDurableValue(entry[0]), decodeDurableValue(entry[1]));
				}
			}
			return map;
		}
		if (obj.__t === "set" && Array.isArray(obj.v)) {
			const set = new Set<unknown>();
			for (const item of obj.v) {
				set.add(decodeDurableValue(item));
			}
			return set;
		}
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(obj)) {
			out[k] = decodeDurableValue(v);
		}
		return out;
	}
	return value;
}

function loadDurableChannelStateSync(storage: DurableStoragePort): ChannelStateSnapshot {
	const empty = createEmptyChannelState();
	const row = queryOne<{ value: string }>(
		storage.sql,
		`SELECT value FROM account_meta WHERE key = ?`,
		DURABLE_STATE_META_KEY,
	);
	if (!row?.value) return empty;
	try {
		const decoded = decodeDurableValue(JSON.parse(row.value)) as Partial<ChannelStateSnapshot>;
		return { ...empty, ...decoded };
	} catch {
		return empty;
	}
}

function makeDurableChannelStorage(storage: DurableStoragePort): ChannelStorageService {
	const current = loadDurableChannelStateSync(storage);
	const mutex = Semaphore.makeUnsafe(1);
	let lastAutoPruneAt: number | null = null;

	const persistState = () =>
		runTx(storage, () => {
			const encoded = JSON.stringify(encodeDurableValue(current));
			execRun(
				storage.sql,
				`INSERT OR REPLACE INTO account_meta (key, value) VALUES (?, ?)`,
				DURABLE_STATE_META_KEY,
				encoded,
			);
		}).pipe(
			Effect.mapError(
				(error) =>
					new ChannelError({
						code: "storage_failed",
						message: error.message,
					}),
			),
		);

	return {
		transact: <A, E, R>(fn: (state: ChannelStateSnapshot) => Effect.Effect<A, E, R>) =>
			// invariant(AD-32): serialize channel state mutations and persist every committed state snapshot into DO SQLite
			mutex.withPermits(1)(
				Effect.gen(function* () {
					const nowMs = yield* Clock.currentTimeMillis;
					if (lastAutoPruneAt === null) {
						lastAutoPruneAt = nowMs;
					}
					const tx = beginChannelTransaction(current);
					const result = yield* fn(tx.working);
					if (tx.hasChanges()) {
						if (nowMs - lastAutoPruneAt >= CHANNEL_AUTO_PRUNE_INTERVAL_MS) {
							pruneState(tx.working, nowMs);
							lastAutoPruneAt = nowMs;
						} else if (
							tx.workingMapSize("intakeReceipts") > CHANNEL_INTAKE_RECEIPTS_CAP ||
							tx.workingMapSize("ambientOutbox") > CHANNEL_AMBIENT_OUTBOX_CAP
						) {
							applyBoundedRetentionCap(tx.working);
						}
						tx.commitToBase();
						yield* persistState();
					}
					return result;
				}),
			),
		read: <A, E, R>(fn: (state: Readonly<ChannelStateSnapshot>) => Effect.Effect<A, E, R>) =>
			Effect.suspend(() => fn(current)),
		prune: (limits) =>
			mutex.withPermits(1)(
				Effect.gen(function* () {
					const nowMs = yield* Clock.currentTimeMillis;
					const tx = beginChannelTransaction(current);
					const report = pruneState(tx.working, nowMs, limits);
					if (tx.hasChanges()) {
						tx.commitToBase();
						yield* persistState();
					}
					lastAutoPruneAt = nowMs;
					return report;
				}),
			),
	};
}

export function acquireProductionChannelAdapter(
	binding: BindingRecord,
): Effect.Effect<ChannelAdapterService, CarrierFailure, Scope.Scope> {
	return Effect.succeed(makeChannelAdapter(binding));
}

interface PersistedChannelOffer {
	readonly burstId: string;
	readonly bindingId: string;
	readonly hostId: string;
	readonly offer: string;
	readonly offeredAt: number;
}

interface HubChannelGatewayConfig {
	readonly accountId: string;
	readonly ingressKey: Uint8Array<ArrayBuffer>;
	readonly mediaSigningSecret: string;
	readonly inboundPublicKey: (target?: ChannelTarget) => Effect.Effect<{
		readonly key: Uint8Array<ArrayBuffer> | CryptoKey;
		readonly epoch: number;
	}>;
	readonly hostFor: (target: ChannelTarget) => Effect.Effect<string | null>;
	readonly managerNamed: (name: string) => Effect.Effect<string | null>;
	readonly r2?: R2BucketPort;
	readonly bindingStore?: ChannelBindingStoreApi;
	readonly storage?: DurableStoragePort;
}

interface ChannelListenerLease {
	readonly bindingId: string;
	readonly hostId: string;
	readonly connId: string;
	readonly acquiredAt: number;
	readonly expiresAt: number;
}

interface ChannelNoticeRecord {
	readonly noticeId: string;
	readonly bindingId: string;
	readonly threadId?: string;
	readonly kind: string;
	readonly text: string;
	readonly createdAt: number;
}

export interface HubChannelGatewayServiceApi {
	readonly inner: ChannelGatewayService;
	readonly registerBindingAsOwner: (params: {
		readonly actor: ResolvedPrincipalAuthority;
		readonly input: RegisterBindingInput;
		readonly acquireAdapter: (
			binding: Parameters<ChannelGatewayService["registerBinding"]>[1] extends (
				b: infer B,
			) => unknown
				? B
				: never,
		) => Effect.Effect<ChannelAdapterService, CarrierFailure, Scope.Scope>;
	}) => Effect.Effect<{ readonly bindingId: string; readonly platform: string }, HubError>;
	readonly unbindBindingAsOwner: (params: {
		readonly actor: ResolvedPrincipalAuthority;
		readonly bindingId: string;
	}) => Effect.Effect<boolean, HubError>;
	readonly mintLinkCode: (params: {
		readonly bindingId: string;
		readonly mintedBy: string;
		readonly requestId?: string | null;
	}) => Effect.Effect<
		{ readonly code: string; readonly instruction: string; readonly expiresAt: number },
		HubError
	>;
	readonly linkIdentity: (params: {
		readonly bindingId: string;
		readonly platformUserId: string;
		readonly principalKind: PrincipalKind;
		readonly principalId: string;
		readonly display?: string | null;
		readonly linkedBy?: string;
	}) => Effect.Effect<IdentityRecord, HubError>;
	readonly offerReadyBursts: (params?: {
		readonly hostId?: string;
		readonly forceImmediate?: boolean;
	}) => Effect.Effect<
		{
			readonly offers: readonly PersistedChannelOffer[];
			readonly nextDueAt: number | null;
		},
		HubError
	>;
	readonly listPersistedOffers: (params?: {
		readonly hostId?: string;
	}) => Effect.Effect<readonly PersistedChannelOffer[], HubError>;
	readonly acknowledgeBurstOffer: (params: {
		readonly hostId: string;
		readonly burstId: string;
		readonly state: "delivered" | "consumed" | "failed";
		readonly submissionId?: string;
	}) => Effect.Effect<{ readonly burstId: string; readonly state: string }, HubError>;
	readonly dispatchWebhook: (packet: CarrierPacket) => Effect.Effect<
		{
			readonly accepted: boolean;
			readonly cardCount: number;
			readonly intakeCount: number;
		},
		HubError
	>;
	readonly acquireListenerLease: (params: {
		readonly bindingId: string;
		readonly hostId: string;
		readonly connId: string;
		readonly ttlMs?: number;
	}) => Effect.Effect<ChannelListenerLease, HubError>;
	readonly recordHostAnswer: (params: {
		readonly bindingId: string;
		readonly cardId: string;
		readonly answer: string;
		readonly resolvedByHostId: string;
	}) => Effect.Effect<{ readonly cardId: string; readonly resolved: boolean }, HubError>;
	readonly recordNotice: (params: {
		readonly bindingId: string;
		readonly threadId?: string;
		readonly kind: string;
		readonly text: string;
	}) => Effect.Effect<ChannelNoticeRecord, HubError>;
	readonly listNotices: () => readonly ChannelNoticeRecord[];
	readonly uploadAndMintMedia: (params: {
		readonly actor: ResolvedPrincipalAuthority;
		readonly origin: string;
		readonly bytes: Uint8Array;
		readonly ttlMs?: number;
	}) => Effect.Effect<
		{ readonly hash: string; readonly key: string; readonly url: string },
		HubError
	>;
	readonly verifyMediaTicket: (params: {
		readonly hash: string;
		readonly query: URLSearchParams;
	}) => Effect.Effect<string | null, HubError>;
}

function assertOwnerDeviceManagement(
	actor: ResolvedPrincipalAuthority,
): Effect.Effect<void, HubError> {
	if (actor.kind !== "device" || actor.role !== "admin") {
		return Effect.fail(
			hubError("forbidden", 403, "Channel management requires an active admin owner device"),
		);
	}
	return Effect.void;
}

export function makeHubChannelGateway(
	config: HubChannelGatewayConfig,
): Effect.Effect<HubChannelGatewayServiceApi, never, Scope.Scope> {
	return Effect.gen(function* () {
		const channelStorage = config.storage
			? makeDurableChannelStorage(config.storage)
			: makeInMemoryChannelStorage();
		const inner = yield* makeChannelGateway(channelStorage, {
			accountId: config.accountId,
			ingressKey: config.ingressKey,
			inboundPublicKey: config.inboundPublicKey,
			hostFor: config.hostFor,
			managerNamed: config.managerNamed,
		});
		const leases = new Map<string, ChannelListenerLease>();
		const resolvedCards = new Map<string, { readonly answer: string; readonly hostId: string }>();
		const notices: ChannelNoticeRecord[] = [];
		const inMemoryOffers = new Map<string, PersistedChannelOffer>();
		let noticeSeq = 0;

		const savePersistedOffer = (offer: PersistedChannelOffer): Effect.Effect<void, HubError> => {
			inMemoryOffers.set(offer.burstId, offer);
			if (!config.storage) return Effect.void;
			const storage = config.storage;
			return runTx(storage, () => {
				execRun(
					storage.sql,
					`INSERT OR REPLACE INTO account_meta (key, value) VALUES (?, ?)`,
					`channel_offer:${offer.burstId}`,
					JSON.stringify(offer),
				);
			});
		};

		const deletePersistedOffer = (burstId: string): Effect.Effect<void, HubError> => {
			inMemoryOffers.delete(burstId);
			if (!config.storage) return Effect.void;
			const storage = config.storage;
			return runTx(storage, () => {
				execRun(storage.sql, `DELETE FROM account_meta WHERE key = ?`, `channel_offer:${burstId}`);
			});
		};

		const listPersistedOffers = (
			params: { readonly hostId?: string } = {},
		): Effect.Effect<readonly PersistedChannelOffer[], HubError> => {
			if (!config.storage) {
				const items = [...inMemoryOffers.values()].filter(
					(o) => !params.hostId || o.hostId === params.hostId,
				);
				return Effect.succeed(items);
			}
			const storage = config.storage;
			return runTx(storage, () => {
				const rows = queryAll<{ value: string }>(
					storage.sql,
					`SELECT value FROM account_meta WHERE key >= ? AND key < ? ORDER BY key ASC`,
					...prefixBounds("channel_offer:"),
				);
				const out: PersistedChannelOffer[] = [];
				for (const row of rows) {
					try {
						const parsed = JSON.parse(row.value) as PersistedChannelOffer;
						if (!params.hostId || parsed.hostId === params.hostId) {
							out.push(parsed);
						}
					} catch {}
				}
				return out;
			});
		};

		return {
			inner,

			registerBindingAsOwner(params) {
				return Effect.gen(function* () {
					yield* assertOwnerDeviceManagement(params.actor);
					const binding = yield* inner
						.registerBinding(params.input, params.acquireAdapter)
						.pipe(Effect.mapError((error) => hubError("invalid_request", 400, error.message)));
					return { bindingId: binding.bindingId, platform: binding.platform };
				});
			},

			unbindBindingAsOwner(params) {
				return Effect.gen(function* () {
					yield* assertOwnerDeviceManagement(params.actor);
					leases.delete(params.bindingId);
					return yield* inner
						.unbindBinding(params.bindingId)
						.pipe(Effect.mapError((error) => hubError("invalid_request", 400, error.message)));
				});
			},

			mintLinkCode(params) {
				const requestId =
					typeof params.requestId === "string" && params.requestId.length > 0
						? params.requestId
						: `link_${base64UrlEncode(randomBytes(12))}`;
				return inner.contacts
					.issueLinkCode({
						bindingId: params.bindingId,
						principalId: params.mintedBy,
						requestId,
					})
					.pipe(Effect.mapError((error) => hubError("invalid_request", 400, error.message)));
			},

			linkIdentity(params) {
				return Effect.gen(function* () {
					const nowMs = yield* Clock.currentTimeMillis;
					const record = yield* inner.storage
						.transact((state) =>
							Effect.sync(() => {
								const existing = state.identities.get(
									identityKey(params.bindingId, params.platformUserId),
								);
								const next: IdentityRecord = {
									bindingId: params.bindingId,
									platformUserId: params.platformUserId,
									principalKind: params.principalKind,
									principalId: params.principalId,
									display: params.display ?? existing?.display ?? null,
									aliases: existing?.aliases ?? [],
									linkedAt: existing?.linkedAt ?? nowMs,
									linkedBy: params.linkedBy ?? "owner_device",
								};
								state.identities.set(identityKey(params.bindingId, params.platformUserId), next);
								state.strangers.delete(identityKey(params.bindingId, params.platformUserId));
								return next;
							}),
						)
						.pipe(Effect.mapError((error) => hubError("storage_error", 500, error.message)));
					return record;
				});
			},

			offerReadyBursts(params = {}) {
				return Effect.gen(function* () {
					const nowMs = yield* Clock.currentTimeMillis;
					if (params.forceImmediate) {
						yield* inner.storage
							.transact((state) =>
								Effect.sync(() => {
									for (const [id, burst] of state.bursts) {
										const effectiveHost =
											lookupMoveState(state.moves, burst.targetId ?? "account")?.hostId ??
											burst.hostId;
										if (
											burst.state === "collecting" &&
											(!params.hostId || effectiveHost === params.hostId) &&
											burst.dueAt > nowMs
										) {
											state.bursts.set(id, { ...burst, dueAt: nowMs });
										}
									}
								}),
							)
							.pipe(Effect.mapError((error) => hubError("storage_error", 500, error.message)));
					}
					const candidates = yield* inner.storage
						.read((state) =>
							Effect.succeed(
								[...state.bursts.values()].filter((b) => {
									const effectiveHost =
										lookupMoveState(state.moves, b.targetId ?? "account")?.hostId ?? b.hostId;
									return (
										(b.state === "collecting" || b.state === "offered") &&
										(!params.hostId || effectiveHost === params.hostId)
									);
								}),
							),
						)
						.pipe(Effect.mapError((error) => hubError("storage_error", 500, error.message)));

					const newlyOffered: PersistedChannelOffer[] = [];
					let nextDueAt: number | null = null;
					for (const candidate of candidates) {
						let deliveredOffer: PersistedChannelOffer | undefined;
						const outcome = yield* inner.delivery
							.offerBurst(candidate.burstId, (hostId, bytes) =>
								Effect.sync(() => {
									deliveredOffer = {
										burstId: candidate.burstId,
										bindingId: candidate.bindingId,
										hostId,
										offer: base64UrlEncode(bytes),
										offeredAt: nowMs,
									};
								}),
							)
							.pipe(Effect.mapError((error) => hubError("storage_error", 500, error.message)));
						if (deliveredOffer) {
							yield* savePersistedOffer(deliveredOffer);
							newlyOffered.push(deliveredOffer);
						}
						if (
							outcome.rescheduleAt !== undefined &&
							(nextDueAt === null || outcome.rescheduleAt < nextDueAt)
						) {
							nextDueAt = outcome.rescheduleAt;
						}
					}
					const persisted = yield* listPersistedOffers(params);
					const byId = new Map<string, PersistedChannelOffer>();
					for (const item of persisted) byId.set(item.burstId, item);
					for (const item of newlyOffered) byId.set(item.burstId, item);
					return { offers: [...byId.values()], nextDueAt };
				});
			},

			listPersistedOffers,

			acknowledgeBurstOffer(params) {
				return Effect.gen(function* () {
					// invariant(AD-32): verify persisted offer ownership before delegating or deleting so one host cannot consume another host's burst
					const existingPersisted = yield* listPersistedOffers();
					const matchedOffer = existingPersisted.find((o) => o.burstId === params.burstId);
					if (matchedOffer && matchedOffer.hostId !== params.hostId) {
						return yield* Effect.fail(
							hubError("forbidden", 403, `Channel burst ${params.burstId} belongs to another host`),
						);
					}
					yield* inner.delivery
						.acknowledgeBurst({
							hostId: params.hostId,
							burstId: params.burstId,
							state: params.state,
							...(params.submissionId !== undefined ? { submissionId: params.submissionId } : {}),
						})
						.pipe(
							Effect.mapError((error) =>
								error.code === "unauthorized"
									? hubError("forbidden", 403, error.message)
									: hubError("storage_error", 500, error.message),
							),
						);
					if (params.state === "consumed" || params.state === "failed") {
						yield* deletePersistedOffer(params.burstId);
					}
					return { burstId: params.burstId, state: params.state };
				});
			},

			dispatchWebhook(packet) {
				return inner.receivePacket(packet).pipe(
					Effect.map((res) => ({
						accepted: res.acceptance.kind !== "ignored",
						cardCount: res.cardOutcomes.length,
						intakeCount: res.intakeOutcomes.length,
					})),
					Effect.mapError((error) => hubError("invalid_request", 400, error.message)),
				);
			},

			acquireListenerLease(params) {
				return Effect.gen(function* () {
					const nowMs = yield* Clock.currentTimeMillis;
					const existing = leases.get(params.bindingId);
					if (existing && existing.expiresAt > nowMs && existing.hostId !== params.hostId) {
						return yield* Effect.fail(
							hubError("conflict", 409, "Channel listener lease held by another host"),
						);
					}
					const lease: ChannelListenerLease = {
						bindingId: params.bindingId,
						hostId: params.hostId,
						connId: params.connId,
						acquiredAt: nowMs,
						expiresAt: nowMs + (params.ttlMs ?? 60_000),
					};
					leases.set(params.bindingId, lease);
					return lease;
				});
			},

			// invariant(AD-32 card CAS): the first host answer for a card wins and survives a gateway restart
			recordHostAnswer(params) {
				const winner = JSON.stringify({ answer: params.answer, hostId: params.resolvedByHostId });
				if (!config.storage)
					return Effect.sync(() => {
						if (resolvedCards.has(params.cardId)) return { cardId: params.cardId, resolved: false };
						resolvedCards.set(params.cardId, {
							answer: params.answer,
							hostId: params.resolvedByHostId,
						});
						return { cardId: params.cardId, resolved: true };
					});
				const storage = config.storage;
				return runTx(storage, () => ({
					cardId: params.cardId,
					resolved:
						execRun(
							storage.sql,
							"INSERT OR IGNORE INTO account_meta (key, value) VALUES (?, ?)",
							`channel_card_answer:${params.cardId}`,
							winner,
						) > 0,
				}));
			},

			recordNotice(params) {
				return Effect.gen(function* () {
					const nowMs = yield* Clock.currentTimeMillis;
					const notice: ChannelNoticeRecord = {
						noticeId: `chn_${nowMs}_${++noticeSeq}`,
						bindingId: params.bindingId,
						...(params.threadId !== undefined ? { threadId: params.threadId } : {}),
						kind: params.kind,
						text: params.text,
						createdAt: nowMs,
					};
					notices.push(notice);
					if (config.bindingStore) {
						yield* config.bindingStore.persistNotice(notice).pipe(Effect.ignore);
					}
					return notice;
				});
			},

			listNotices() {
				return notices;
			},

			uploadAndMintMedia(params) {
				return Effect.gen(function* () {
					if (params.actor.kind !== "host" && params.actor.kind !== "device") {
						return yield* Effect.fail(hubError("forbidden", 403, "Unauthorized media uploader"));
					}
					const nowMs = yield* Clock.currentTimeMillis;
					const hash = hexEncode(sha256(params.bytes));
					const key = mediaObjectKey(config.accountId, hash);
					if (config.r2) {
						const r2 = config.r2;
						yield* Effect.tryPromise({
							try: () => r2.put(key, params.bytes),
							catch: (error) =>
								hubError(
									"storage_error",
									503,
									error instanceof Error ? error.message : String(error),
								),
						});
					}
					const signer = yield* makeChannelMediaTicketSigner(
						config.accountId,
						config.mediaSigningSecret,
					).pipe(Effect.mapError((error) => hubError("invalid_request", 400, error.message)));
					const ttl = Math.min(
						CHANNEL_MEDIA_TICKET_MAX_LIFETIME_MS,
						Math.max(1_000, params.ttlMs ?? CHANNEL_MEDIA_TICKET_MAX_LIFETIME_MS),
					);
					const url = yield* signer
						.mint({
							origin: params.origin,
							hash,
							expiresAt: nowMs + ttl,
						})
						.pipe(Effect.mapError((error) => hubError("invalid_request", 400, error.message)));
					return { hash, key, url };
				});
			},

			verifyMediaTicket(params) {
				return Effect.gen(function* () {
					const signer = yield* makeChannelMediaTicketSigner(
						config.accountId,
						config.mediaSigningSecret,
					).pipe(Effect.mapError((error) => hubError("forbidden", 403, error.message)));
					return yield* signer
						.verify({ hash: params.hash, query: params.query })
						.pipe(Effect.mapError((error) => hubError("forbidden", 403, error.message)));
				});
			},
		};
	});
}

export function handleChannelGatewayHttpRequest(
	gateway: HubChannelGatewayServiceApi,
	request: Request,
	bindingId: string,
): Effect.Effect<Response> {
	return Effect.gen(function* () {
		const method = request.method.toUpperCase();
		if (method !== "POST" && method !== "GET") {
			return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
		}
		const nowMs = yield* Clock.currentTimeMillis;
		const bodyBytes =
			method === "GET"
				? new Uint8Array(0)
				: yield* Effect.tryPromise({
						try: async () => new Uint8Array(await request.arrayBuffer()),
						catch: () => hubError("invalid_request", 400, "Failed reading webhook body"),
					});
		const headers: Record<string, string> = {};
		request.headers.forEach((value, key) => {
			headers[key.toLowerCase()] = value;
		});
		const packet: CarrierPacket = {
			bindingId,
			generation: 1,
			method,
			url: request.url,
			headers,
			body: bodyBytes,
			receivedAt: nowMs,
			transport: "webhook",
		};
		const result = yield* gateway.inner.receivePacket(packet).pipe(
			Effect.mapError((error) => {
				if ("code" in error && error.code === "binding_not_found") {
					return hubError("not_found", 404, error.message);
				}
				if ("code" in error && error.code === "invalid_signature") {
					return hubError("unauthorized", 401, error.message);
				}
				return hubError("invalid_request", 400, error.message);
			}),
		);
		if (result.acceptance.kind === "handshake") {
			return new Response(result.acceptance.response.body, {
				status: result.acceptance.response.status,
				...(result.acceptance.response.headers !== undefined
					? { headers: result.acceptance.response.headers }
					: {}),
			});
		}
		if (result.intakeOutcomes.length > 0 || result.cardOutcomes.length > 0) {
			yield* gateway
				.recordNotice({
					bindingId,
					kind: "webhook_delivered",
					text: `Accepted ${result.intakeOutcomes.length} intake(s) and ${result.cardOutcomes.length} card(s)`,
				})
				.pipe(Effect.ignore);
		}
		const burstIds: string[] = [];
		let nextDueAt: number | null = null;
		for (const outcome of result.intakeOutcomes) {
			if (outcome.kind === "burst" || outcome.kind === "hold") {
				burstIds.push(outcome.burstId);
				if (nextDueAt === null || outcome.dueAt < nextDueAt) {
					nextDueAt = outcome.dueAt;
				}
			}
		}
		return jsonNoStore(
			{
				accepted: result.acceptance.kind !== "ignored",
				cardCount: result.cardOutcomes.length,
				intakeCount: result.intakeOutcomes.length,
				...(burstIds.length > 0 ? { burstIds } : {}),
				...(nextDueAt !== null ? { nextDueAt } : {}),
			},
			200,
		);
	}).pipe(Effect.catch((error) => Effect.succeed(hubErrorResponse(error))));
}

export { publishHomeDecision } from "@hudson/channels/gateway";

const MIRROR_FRAME_KINDS: readonly string[] = [
	"stream.open",
	"stream.delta",
	"stream.close",
	"post",
];

export function acceptHubChannelOutput(
	gateway: ChannelGatewayService,
	bindingId: string,
	body: unknown,
	media?: { readonly accountId: string; readonly r2?: R2BucketPort },
): Effect.Effect<Response> {
	return Effect.gen(function* () {
		const input = (typeof body === "object" && body !== null ? body : {}) as Record<
			string,
			unknown
		>;
		let frame = input.frame as MirrorFrame | undefined;
		if (
			typeof input.threadId !== "string" ||
			typeof input.requestId !== "string" ||
			typeof frame !== "object" ||
			frame === null ||
			!MIRROR_FRAME_KINDS.includes(frame.t) ||
			typeof frame.outboundId !== "string"
		)
			return jsonNoStore(
				{
					error: "invalid_request",
					message: "Channel output needs threadId, requestId and a mirror frame.",
				},
				400,
			);
		if ((frame.t === "post" || frame.t === "stream.close") && frame.files?.length) {
			if (!media?.r2)
				return jsonNoStore(
					{
						error: "media_unavailable",
						message: "Channel media storage is unavailable on this gateway.",
					},
					503,
				);
			const r2 = media.r2;
			const hydrated = [];
			for (const file of frame.files) {
				const filename = file.filename ?? (file as { readonly name?: string }).name ?? file.sha256;
				if (file.data instanceof Uint8Array) {
					hydrated.push({ ...file, filename });
					continue;
				}
				const expectedKey = mediaObjectKey(media.accountId, file.sha256);
				const r2Key = (file as { readonly r2Key?: unknown }).r2Key;
				if (typeof r2Key === "string" && r2Key !== expectedKey)
					return jsonNoStore(
						{ error: "invalid_request", message: `File ${filename} key does not match its hash.` },
						400,
					);
				const obj = yield* Effect.tryPromise({
					try: () => r2.get(expectedKey),
					catch: () => null,
				}).pipe(Effect.orElseSucceed(() => null));
				if (!obj)
					return jsonNoStore(
						{ error: "not_found", message: `Uploaded file ${filename} was not found.` },
						404,
					);
				const data = yield* Effect.tryPromise({
					try: async () => new Uint8Array(await obj.arrayBuffer()),
					catch: () => null,
				}).pipe(Effect.orElseSucceed(() => null));
				if (!data || data.byteLength !== file.bytes || hexEncode(sha256(data)) !== file.sha256)
					return jsonNoStore(
						{
							error: "invalid_request",
							message: `Uploaded file ${filename} failed size or digest verification.`,
						},
						400,
					);
				hydrated.push({ ...file, filename, data });
			}
			frame = { ...frame, files: hydrated };
		}
		const adapterFor = (id: string) =>
			gateway.adapters.get(id).pipe(Effect.orElseSucceed(() => undefined));
		const accepted = yield* gateway.streams
			.accept({ bindingId, fromThreadId: input.threadId, frame, adapterFor })
			.pipe(Effect.result);
		if (accepted._tag === "Failure") {
			const error = accepted.failure;
			if (error._tag === "ChannelError" && error.code === "idempotency_conflict")
				return jsonNoStore({ error: error.code, message: error.message }, 409);
			if (error._tag === "ChannelError" && error.code === "binding_not_found")
				return jsonNoStore({ error: "not_found", message: error.message }, 404);
			return jsonNoStore(
				{
					t: "ch.out.ack",
					outboundId: frame.outboundId,
					state: "queued",
					errorKind: error.code,
					requestId: input.requestId,
				},
				200,
			);
		}
		const result = accepted.success;
		return jsonNoStore(
			{
				t: "ch.out.ack",
				outboundId: result.outboundId,
				state: result.appliedRevision >= result.receivedRevision ? "sent" : "queued",
				platformMessageIds: result.platformMessageIds,
				requestId: input.requestId,
			},
			200,
		);
	});
}
