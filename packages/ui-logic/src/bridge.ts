import { canonicalJson } from "@hudson/protocol/canonical";
import { deriveEffectKey } from "@hudson/shared/identity";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";

export const BRIDGE_PROTOCOL_MAJOR = 1;
const DEFAULT_MAX_PENDING_BYTES = 256 * 1024;

type BridgeFrontendTarget = "html" | "opentui" | "swiftui";
type ResourceHandleKind = "pty" | "pdf" | "audio" | "browser-frame";

interface ResourceHandleDescriptor {
	readonly handleId: string;
	readonly ownerWindowEpoch: number;
	readonly kind: ResourceHandleKind;
	readonly state: "open" | "closed" | "revoked";
	readonly params: Readonly<Record<string, unknown>>;
}

interface BridgeHello {
	readonly _tag: "Hello";
	readonly major: number;
	readonly minor: number;
	readonly target: BridgeFrontendTarget;
	readonly capabilities: readonly string[];
}

interface BridgeOpened {
	readonly _tag: "Opened";
	readonly windowId: string;
	readonly sessionEpoch: number;
	readonly negotiatedCaps: readonly string[];
}

interface BridgeFieldState {
	readonly fieldId: string;
	readonly value: string;
	readonly ackedEditSeq: number;
	readonly externalPrefix?: string;
}

interface BridgeSnapshot {
	readonly _tag: "Snapshot";
	readonly sessionEpoch: number;
	readonly rev: number;
	readonly routeHref: string;
	readonly layout: Readonly<Record<string, unknown>>;
	readonly queries: Readonly<Record<string, unknown>>;
	readonly fields: Readonly<Record<string, BridgeFieldState>>;
	readonly resources: readonly ResourceHandleDescriptor[];
}

type BridgePatchOp =
	| { readonly op: "route"; readonly routeHref: string }
	| { readonly op: "layout"; readonly key: string; readonly value: unknown }
	| { readonly op: "query"; readonly queryKey: string; readonly value: unknown }
	| {
			readonly op: "field";
			readonly fieldId: string;
			readonly value: string;
			readonly ackedEditSeq: number;
			readonly externalPrefix?: string;
	  }
	| { readonly op: "resource"; readonly descriptor: ResourceHandleDescriptor };

interface BridgePatch {
	readonly _tag: "Patch";
	readonly sessionEpoch: number;
	readonly baseRev: number;
	readonly rev: number;
	readonly ops: readonly BridgePatchOp[];
}

interface BridgeCommandReceipt {
	readonly _tag: "CommandReceipt";
	readonly sessionEpoch: number;
	readonly eventId: string;
	readonly requestId: string;
	readonly status: "queued" | "sending" | "applied" | "failed" | "rejected" | "conflict";
	readonly createdId?: string;
	readonly reason?: string;
}

interface BridgeResyncRequired {
	readonly _tag: "ResyncRequired";
	readonly sessionEpoch: number;
	readonly reason: "backpressure" | "rev_gap" | "epoch_mismatch";
}

type BridgeOutboundFrame =
	| BridgeOpened
	| BridgeSnapshot
	| BridgePatch
	| BridgeCommandReceipt
	| BridgeResyncRequired;

type BridgeInboundEvent =
	| {
			readonly _tag: "FieldEdit";
			readonly eventId: string;
			readonly fieldId: string;
			readonly value: string;
			readonly localEditSeq: number;
			readonly composing: boolean;
	  }
	| {
			readonly _tag: "CompositionEnd";
			readonly eventId: string;
			readonly fieldId: string;
			readonly value: string;
			readonly localEditSeq: number;
	  }
	| {
			readonly _tag: "SubmitIntent";
			readonly eventId: string;
			readonly operationKind: string;
			readonly targetKey: string;
			readonly payload: unknown;
	  }
	| {
			readonly _tag: "Ack";
			readonly sessionEpoch: number;
			readonly rev: number;
	  }
	| {
			readonly _tag: "RequestResync";
			readonly sessionEpoch: number;
			readonly lastKnownRev: number;
	  }
	| {
			readonly _tag: "OpenResource";
			readonly handleId: string;
			readonly kind: ResourceHandleKind;
			readonly params: Readonly<Record<string, unknown>>;
	  }
	| {
			readonly _tag: "CloseResource";
			readonly handleId: string;
	  };

class BridgeProtocolError extends Schema.TaggedError<BridgeProtocolError>()("BridgeProtocolError", {
	code: Schema.Literals(["incompatible_major", "epoch_mismatch", "rev_gap", "not_opened"]),
	message: Schema.String,
}) {}

interface ClientFieldViewState {
	readonly value: string;
	readonly localEditSeq: number;
	readonly ackedEditSeq?: number;
	readonly composing: boolean;
	readonly deferredPatch: {
		readonly value: string;
		readonly ackedEditSeq: number;
		readonly externalPrefix?: string;
	} | null;
}

interface BridgeClientMirror {
	readonly sessionEpoch: number;
	readonly rev: number;
	readonly routeHref: string;
	readonly layout: Readonly<Record<string, unknown>>;
	readonly queries: Readonly<Record<string, unknown>>;
	readonly fields: Readonly<Record<string, ClientFieldViewState>>;
	readonly receipts: Readonly<Record<string, BridgeCommandReceipt>>;
	readonly resources: Readonly<Record<string, ResourceHandleDescriptor>>;
	readonly needsResync: boolean;
}

export function createBridgeClientMirror(): BridgeClientMirror {
	return {
		sessionEpoch: 0,
		rev: 0,
		routeHref: "/",
		layout: {},
		queries: {},
		fields: {},
		receipts: {},
		resources: {},
		needsResync: false,
	};
}

export function applyLocalClientFieldEdit(
	mirror: BridgeClientMirror,
	fieldId: string,
	value: string,
	composing: boolean,
): { readonly mirror: BridgeClientMirror; readonly localEditSeq: number } {
	const prev = mirror.fields[fieldId];
	const nextSeq = (prev?.localEditSeq ?? 0) + 1;
	return {
		mirror: {
			...mirror,
			fields: {
				...mirror.fields,
				[fieldId]: {
					value,
					localEditSeq: nextSeq,
					ackedEditSeq: prev?.ackedEditSeq ?? 0,
					composing,
					deferredPatch: prev?.deferredPatch ?? null,
				},
			},
		},
		localEditSeq: nextSeq,
	};
}

export function applyLocalClientCompositionEnd(
	mirror: BridgeClientMirror,
	fieldId: string,
	value: string,
): { readonly mirror: BridgeClientMirror; readonly localEditSeq: number } {
	const prev = mirror.fields[fieldId];
	const nextSeq = (prev?.localEditSeq ?? 0) + 1;
	const deferred = prev?.deferredPatch ?? null;
	const canApplyDeferred = deferred !== null && deferred.ackedEditSeq >= nextSeq;
	return {
		mirror: {
			...mirror,
			fields: {
				...mirror.fields,
				[fieldId]: {
					value: canApplyDeferred ? deferred.value : value,
					localEditSeq: nextSeq,
					ackedEditSeq: canApplyDeferred
						? Math.max(prev?.ackedEditSeq ?? 0, deferred.ackedEditSeq)
						: (prev?.ackedEditSeq ?? 0),
					composing: false,
					deferredPatch: canApplyDeferred ? null : deferred,
				},
			},
		},
		localEditSeq: nextSeq,
	};
}

function rebaseFieldPatch(
	prev: ClientFieldViewState | undefined,
	patch: {
		readonly value: string;
		readonly ackedEditSeq: number;
		readonly externalPrefix?: string;
	},
): ClientFieldViewState {
	if (!prev) {
		return {
			value: patch.value,
			localEditSeq: patch.ackedEditSeq,
			ackedEditSeq: patch.ackedEditSeq,
			composing: false,
			deferredPatch: null,
		};
	}
	if (prev.composing || patch.ackedEditSeq < prev.localEditSeq) {
		const nextValue =
			patch.externalPrefix && !prev.value.startsWith(patch.externalPrefix)
				? `${patch.externalPrefix}${prev.value}`
				: prev.value;
		return {
			...prev,
			value: nextValue,
			ackedEditSeq: Math.max(prev.ackedEditSeq ?? 0, patch.ackedEditSeq),
			deferredPatch: patch,
		};
	}
	return {
		value: patch.value,
		localEditSeq: Math.max(prev.localEditSeq, patch.ackedEditSeq),
		ackedEditSeq: Math.max(prev.ackedEditSeq ?? 0, patch.ackedEditSeq),
		composing: false,
		deferredPatch: null,
	};
}

export function applyBridgeFrameToMirror(
	mirror: BridgeClientMirror,
	frame: BridgeOutboundFrame,
): {
	readonly mirror: BridgeClientMirror;
	readonly requestResync: BridgeInboundEvent | null;
} {
	if (frame._tag === "Opened") {
		return {
			mirror: { ...mirror, sessionEpoch: frame.sessionEpoch, needsResync: false },
			requestResync: null,
		};
	}
	if (frame._tag === "CommandReceipt") {
		return {
			mirror: {
				...mirror,
				receipts: { ...mirror.receipts, [frame.eventId]: frame },
			},
			requestResync: null,
		};
	}
	if (frame._tag === "ResyncRequired") {
		return {
			mirror: { ...mirror, needsResync: true },
			requestResync: {
				_tag: "RequestResync",
				sessionEpoch: frame.sessionEpoch,
				lastKnownRev: mirror.rev,
			},
		};
	}
	if (frame._tag === "Snapshot") {
		const nextFields: Record<string, ClientFieldViewState> = {};
		for (const [fieldId, field] of Object.entries(frame.fields)) {
			nextFields[fieldId] = rebaseFieldPatch(mirror.fields[fieldId], field);
		}
		for (const [fieldId, localField] of Object.entries(mirror.fields)) {
			if (fieldId in nextFields) continue;
			if (localField.composing || localField.localEditSeq > (localField.ackedEditSeq ?? 0)) {
				nextFields[fieldId] = localField;
			}
		}
		const nextResources: Record<string, ResourceHandleDescriptor> = {};
		for (const desc of frame.resources) {
			nextResources[desc.handleId] = desc;
		}
		return {
			mirror: {
				...mirror,
				sessionEpoch: frame.sessionEpoch,
				rev: frame.rev,
				routeHref: frame.routeHref,
				layout: frame.layout,
				queries: frame.queries,
				fields: nextFields,
				resources: nextResources,
				needsResync: false,
			},
			requestResync: null,
		};
	}
	if (frame.sessionEpoch !== mirror.sessionEpoch || frame.baseRev !== mirror.rev) {
		return {
			mirror: { ...mirror, needsResync: true },
			requestResync: {
				_tag: "RequestResync",
				sessionEpoch: frame.sessionEpoch,
				lastKnownRev: mirror.rev,
			},
		};
	}
	let routeHref = mirror.routeHref;
	const layout: Record<string, unknown> = { ...mirror.layout };
	const queries: Record<string, unknown> = { ...mirror.queries };
	const fields: Record<string, ClientFieldViewState> = { ...mirror.fields };
	const resources: Record<string, ResourceHandleDescriptor> = { ...mirror.resources };
	for (const op of frame.ops) {
		switch (op.op) {
			case "route":
				routeHref = op.routeHref;
				break;
			case "layout":
				layout[op.key] = op.value;
				break;
			case "query":
				queries[op.queryKey] = op.value;
				break;
			case "field":
				fields[op.fieldId] = rebaseFieldPatch(fields[op.fieldId], op);
				break;
			case "resource":
				resources[op.descriptor.handleId] = op.descriptor;
				break;
		}
	}
	return {
		mirror: {
			...mirror,
			rev: frame.rev,
			routeHref,
			layout,
			queries,
			fields,
			resources,
			needsResync: false,
		},
		requestResync: null,
	};
}

interface BridgeSubmitHandler {
	readonly execute: (input: {
		readonly eventId: string;
		readonly requestId: string;
		readonly operationKind: string;
		readonly targetKey: string;
		readonly payload: unknown;
	}) => Effect.Effect<{
		readonly status: "queued" | "sending" | "applied" | "failed" | "rejected" | "conflict";
		readonly createdId?: string;
		readonly reason?: string;
	}>;
}

interface PersistedBridgeEventRecord {
	readonly eventId: string;
	readonly requestId: string;
	readonly executed: boolean;
	readonly status: BridgeCommandReceipt["status"];
	readonly createdId?: string;
	readonly reason?: string;
}

interface BridgeEventStore {
	readonly get: (eventId: string) => Effect.Effect<PersistedBridgeEventRecord | null>;
	readonly set: (record: PersistedBridgeEventRecord) => Effect.Effect<void>;
}

export function createInMemoryBridgeEventStore(): BridgeEventStore {
	const records = new Map<string, PersistedBridgeEventRecord>();
	return {
		get: (eventId) => Effect.sync(() => records.get(eventId) ?? null),
		set: (record) =>
			Effect.sync(() => {
				records.set(record.eventId, record);
			}),
	};
}

const VALID_RECEIPT_STATUSES = new Set<string>([
	"queued",
	"sending",
	"applied",
	"failed",
	"rejected",
	"conflict",
]);

const defaultBridgeEventStores = new Map<string, BridgeEventStore>();
const persistedMapStores = new WeakMap<Map<string, string>, BridgeEventStore>();
const storeEventLocks = new WeakMap<
	BridgeEventStore,
	Map<string, { readonly sem: Semaphore.Semaphore; waiters: number }>
>();

function getDefaultBridgeEventStore(accountId: string, windowId: string): BridgeEventStore {
	const key = `${accountId}\0${windowId}`;
	let store = defaultBridgeEventStores.get(key);
	if (!store) {
		store = createInMemoryBridgeEventStore();
		defaultBridgeEventStores.set(key, store);
	}
	return store;
}

function parsePersistedEventMapEntry(eventId: string, raw: string): PersistedBridgeEventRecord {
	if (raw.startsWith("{")) {
		try {
			const parsed = JSON.parse(raw) as Readonly<Record<string, unknown>>;
			if (typeof parsed.requestId === "string" && parsed.requestId.length > 0) {
				const executed = typeof parsed.executed === "boolean" ? parsed.executed : true;
				const status: BridgeCommandReceipt["status"] =
					typeof parsed.status === "string" && VALID_RECEIPT_STATUSES.has(parsed.status)
						? (parsed.status as BridgeCommandReceipt["status"])
						: executed
							? "applied"
							: "queued";
				return {
					eventId,
					requestId: parsed.requestId,
					executed,
					status,
					...(typeof parsed.createdId === "string" ? { createdId: parsed.createdId } : {}),
					...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
				};
			}
		} catch {}
	}
	return {
		eventId,
		requestId: raw,
		executed: true,
		status: "applied",
	};
}

function serializePersistedEventMapEntry(record: PersistedBridgeEventRecord): string {
	return JSON.stringify({
		requestId: record.requestId,
		executed: record.executed,
		status: record.status,
		...(record.createdId !== undefined ? { createdId: record.createdId } : {}),
		...(record.reason !== undefined ? { reason: record.reason } : {}),
	});
}

function adaptPersistedEventMap(map: Map<string, string>): BridgeEventStore {
	const existingStore = persistedMapStores.get(map);
	if (existingStore) return existingStore;
	const store: BridgeEventStore = {
		get: (eventId) =>
			Effect.sync(() => {
				const raw = map.get(eventId);
				if (raw === undefined) return null;
				return parsePersistedEventMapEntry(eventId, raw);
			}),
		set: (record) =>
			Effect.sync(() => {
				map.set(record.eventId, serializePersistedEventMapEntry(record));
			}),
	};
	persistedMapStores.set(map, store);
	return store;
}

function withStoreEventLock<A, E, R>(
	store: BridgeEventStore,
	eventId: string,
	effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
	return Effect.acquireUseRelease(
		Effect.sync(() => {
			let table = storeEventLocks.get(store);
			if (!table) {
				table = new Map();
				storeEventLocks.set(store, table);
			}
			let entry = table.get(eventId);
			if (!entry) {
				entry = { sem: Semaphore.makeUnsafe(1), waiters: 0 };
				table.set(eventId, entry);
			}
			entry.waiters++;
			return { table, entry };
		}),
		({ entry }) => entry.sem.withPermit(effect),
		({ table, entry }) =>
			Effect.sync(() => {
				entry.waiters--;
				if (entry.waiters <= 0 && table.get(eventId) === entry) {
					table.delete(eventId);
				}
			}),
	);
}

export interface EffectPresentationSessionService {
	readonly snapshotRef: SubscriptionRef.SubscriptionRef<BridgeSnapshot>;
	readonly handshake: (
		hello: BridgeHello,
	) => Effect.Effect<
		{ readonly opened: BridgeOpened; readonly snapshot: BridgeSnapshot },
		BridgeProtocolError
	>;
	readonly pushQueryUpdate: (
		queryKey: string,
		value: unknown,
	) => Effect.Effect<BridgePatch | BridgeResyncRequired>;
	readonly pushRouteUpdate: (
		routeHref: string,
	) => Effect.Effect<BridgePatch | BridgeResyncRequired>;
	readonly pushLayoutUpdate: (
		key: string,
		value: unknown,
	) => Effect.Effect<BridgePatch | BridgeResyncRequired>;
	readonly pushExternalFieldPatch: (
		fieldId: string,
		value: string,
		externalPrefix?: string,
	) => Effect.Effect<BridgePatch | BridgeResyncRequired>;
	readonly handleEvent: (
		event: BridgeInboundEvent,
		submitHandler?: BridgeSubmitHandler,
	) => Effect.Effect<readonly BridgeOutboundFrame[]>;
	readonly drainOutbound: () => Effect.Effect<readonly BridgeOutboundFrame[]>;
	readonly pendingBytes: () => Effect.Effect<number>;
	readonly spooledReceiptCount: () => Effect.Effect<number>;
	readonly revokeSessionResources: () => Effect.Effect<readonly ResourceHandleDescriptor[]>;
	readonly getPersistedEventRequestId: (eventId: string) => Effect.Effect<string | null>;
}

export class EffectPresentationSession extends Context.Service<
	EffectPresentationSession,
	EffectPresentationSessionService
>()("@hudson/ui-logic/EffectPresentationSession") {}

function estimateFrameBytes(frame: BridgeOutboundFrame): number {
	return new TextEncoder().encode(JSON.stringify(frame)).byteLength;
}

function boundCommandReceiptFrame(
	receipt: BridgeCommandReceipt,
	maxPendingBytes: number,
): BridgeCommandReceipt {
	const targetBytes = maxPendingBytes >= 2 ? maxPendingBytes - 2 : maxPendingBytes;
	if (estimateFrameBytes(receipt) <= targetBytes) {
		return receipt;
	}
	if (receipt.reason === undefined) {
		return receipt;
	}
	const withoutReason: BridgeCommandReceipt = {
		_tag: receipt._tag,
		sessionEpoch: receipt.sessionEpoch,
		eventId: receipt.eventId,
		requestId: receipt.requestId,
		status: receipt.status,
		...(receipt.createdId !== undefined ? { createdId: receipt.createdId } : {}),
	};
	const minimalWithMarker: BridgeCommandReceipt = { ...withoutReason, reason: "…" };
	if (estimateFrameBytes(minimalWithMarker) > targetBytes) {
		if (estimateFrameBytes(withoutReason) <= targetBytes) {
			return withoutReason;
		}
		if (estimateFrameBytes(minimalWithMarker) <= maxPendingBytes) {
			return minimalWithMarker;
		}
		return withoutReason;
	}
	const codePoints = Array.from(receipt.reason);
	let lo = 0;
	let hi = codePoints.length;
	let best: BridgeCommandReceipt = minimalWithMarker;
	while (lo <= hi) {
		const mid = Math.floor((lo + hi) / 2);
		const candidate: BridgeCommandReceipt = {
			...withoutReason,
			reason: `${codePoints.slice(0, mid).join("")}…`,
		};
		if (estimateFrameBytes(candidate) <= targetBytes) {
			best = candidate;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return best;
}

export function createEffectPresentationSession(options: {
	readonly windowId: string;
	readonly accountId: string;
	readonly supportedCapabilities?: readonly string[];
	readonly maxPendingBytes?: number;
	readonly blockOnBackpressure?: boolean;
	readonly persistedEventMap?: Map<string, string>;
	readonly eventStore?: BridgeEventStore;
}): Effect.Effect<EffectPresentationSessionService> {
	return Effect.gen(function* () {
		const supportedCaps = new Set(
			options.supportedCapabilities ?? [
				"query-patch.v1",
				"ime-rebase.v1",
				"resource-handle.v1",
				"durable-submit.v1",
			],
		);
		const maxPendingBytes = options.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES;
		const blockOnBackpressure = options.blockOnBackpressure ?? false;
		const eventStore: BridgeEventStore =
			options.eventStore ??
			(options.persistedEventMap
				? adaptPersistedEventMap(options.persistedEventMap)
				: getDefaultBridgeEventStore(options.accountId, options.windowId));

		const epochRef = yield* Ref.make(0);
		const ackedRevRef = yield* Ref.make(0);
		const queueRef = yield* Ref.make<readonly BridgeOutboundFrame[]>([]);
		const spooledReceiptsRef = yield* Ref.make<readonly BridgeCommandReceipt[]>([]);
		const pendingBytesRef = yield* Ref.make(0);
		const resyncPendingRef = yield* Ref.make(false);
		const capacityWaitersRef = yield* Ref.make<readonly Deferred.Deferred<void>[]>([]);

		const initialSnap: BridgeSnapshot = {
			_tag: "Snapshot",
			sessionEpoch: 0,
			rev: 0,
			routeHref: "/",
			layout: {},
			queries: {},
			fields: {},
			resources: [],
		};
		const snapshotRef = yield* SubscriptionRef.make(initialSnap);

		const recomputePendingBytes = Effect.gen(function* () {
			const frames = yield* Ref.get(queueRef);
			const total = frames.reduce((sum, f) => sum + estimateFrameBytes(f), 0);
			yield* Ref.set(pendingBytesRef, total);
			return total;
		});

		const dropReplaceablePatches = Effect.gen(function* () {
			yield* Ref.update(queueRef, (q) => q.filter((f) => f._tag !== "Patch"));
			return yield* recomputePendingBytes;
		});

		const waitForCapacity = Effect.gen(function* () {
			const waiter = yield* Deferred.make<void>();
			yield* Ref.update(capacityWaitersRef, (list) => [...list, waiter]);
			yield* Deferred.await(waiter);
		});

		const wakeCapacityWaiters = Effect.gen(function* () {
			const waiters = yield* Ref.getAndSet(capacityWaitersRef, []);
			for (const waiter of waiters) {
				yield* Deferred.succeed(waiter, undefined);
			}
		});

		const enqueueFrame = (frame: BridgeOutboundFrame): Effect.Effect<BridgeOutboundFrame> =>
			Effect.gen(function* () {
				const isLossless =
					frame._tag === "CommandReceipt" ||
					frame._tag === "Opened" ||
					frame._tag === "Snapshot" ||
					frame._tag === "ResyncRequired";
				const boundedFrame =
					frame._tag === "CommandReceipt"
						? boundCommandReceiptFrame(frame, maxPendingBytes)
						: frame;
				const bytes = estimateFrameBytes(boundedFrame);
				const currentBytes = yield* Ref.get(pendingBytesRef);

				if (!isLossless && currentBytes + bytes > maxPendingBytes) {
					const epoch = yield* Ref.get(epochRef);
					const resync: BridgeResyncRequired = {
						_tag: "ResyncRequired",
						sessionEpoch: epoch,
						reason: "backpressure",
					};
					yield* Ref.update(queueRef, (q) => {
						const kept = q.filter((f) => f._tag !== "Patch" && f._tag !== "ResyncRequired");
						return [...kept, resync];
					});
					yield* recomputePendingBytes;
					yield* Ref.set(resyncPendingRef, true);
					return resync;
				}

				if (boundedFrame._tag === "CommandReceipt") {
					let liveBytes = currentBytes;
					if (liveBytes + bytes > maxPendingBytes) {
						liveBytes = yield* dropReplaceablePatches;
					}
					if (bytes > maxPendingBytes) {
						yield* Ref.update(spooledReceiptsRef, (list) => [...list, boundedFrame]);
						return boundedFrame;
					}
					if (blockOnBackpressure) {
						while (liveBytes + bytes > maxPendingBytes) {
							yield* waitForCapacity;
							liveBytes = yield* Ref.get(pendingBytesRef);
							if (liveBytes + bytes > maxPendingBytes) {
								liveBytes = yield* dropReplaceablePatches;
							}
						}
						yield* Ref.update(queueRef, (q) => [...q, boundedFrame]);
						yield* Ref.update(pendingBytesRef, (b) => b + bytes);
						return boundedFrame;
					}
					const spooledCount = (yield* Ref.get(spooledReceiptsRef)).length;
					if (spooledCount > 0 || liveBytes + bytes > maxPendingBytes) {
						yield* Ref.update(spooledReceiptsRef, (list) => [...list, boundedFrame]);
						return boundedFrame;
					}
				}

				yield* Ref.update(queueRef, (q) => [...q, boundedFrame]);
				yield* Ref.update(pendingBytesRef, (b) => b + bytes);
				return boundedFrame;
			});

		const commitOps = (
			ops: readonly BridgePatchOp[],
		): Effect.Effect<BridgePatch | BridgeResyncRequired> =>
			Effect.gen(function* () {
				const prev = yield* SubscriptionRef.get(snapshotRef);
				const nextRev = prev.rev + 1;
				let routeHref = prev.routeHref;
				const layout: Record<string, unknown> = { ...prev.layout };
				const queries: Record<string, unknown> = { ...prev.queries };
				const fields: Record<string, BridgeFieldState> = { ...prev.fields };
				const resourceMap = new Map(prev.resources.map((r) => [r.handleId, r]));

				for (const op of ops) {
					switch (op.op) {
						case "route":
							routeHref = op.routeHref;
							break;
						case "layout":
							layout[op.key] = op.value;
							break;
						case "query":
							queries[op.queryKey] = op.value;
							break;
						case "field":
							fields[op.fieldId] = {
								fieldId: op.fieldId,
								value: op.value,
								ackedEditSeq: op.ackedEditSeq,
								...(op.externalPrefix !== undefined ? { externalPrefix: op.externalPrefix } : {}),
							};
							break;
						case "resource":
							resourceMap.set(op.descriptor.handleId, op.descriptor);
							break;
					}
				}

				const nextSnap: BridgeSnapshot = {
					_tag: "Snapshot",
					sessionEpoch: prev.sessionEpoch,
					rev: nextRev,
					routeHref,
					layout,
					queries,
					fields,
					resources: Array.from(resourceMap.values()),
				};
				yield* SubscriptionRef.set(snapshotRef, nextSnap);

				const patch: BridgePatch = {
					_tag: "Patch",
					sessionEpoch: prev.sessionEpoch,
					baseRev: prev.rev,
					rev: nextRev,
					ops,
				};
				const queued = yield* enqueueFrame(patch);
				return queued._tag === "ResyncRequired" ? queued : patch;
			});

		return {
			snapshotRef,
			handshake: (hello) =>
				Effect.gen(function* () {
					if (hello.major !== BRIDGE_PROTOCOL_MAJOR) {
						return yield* Effect.fail(
							new BridgeProtocolError({
								code: "incompatible_major",
								message: `Unsupported bridge major version ${hello.major}; expected ${BRIDGE_PROTOCOL_MAJOR}.`,
							}),
						);
					}
					const nextEpoch = yield* Ref.updateAndGet(epochRef, (e) => e + 1);
					const negotiatedCaps = hello.capabilities.filter((c) => supportedCaps.has(c));
					const opened: BridgeOpened = {
						_tag: "Opened",
						windowId: options.windowId,
						sessionEpoch: nextEpoch,
						negotiatedCaps,
					};
					const currentSnap = yield* SubscriptionRef.updateAndGet(snapshotRef, (prev) => ({
						...prev,
						sessionEpoch: nextEpoch,
						resources: prev.resources.map((r) =>
							r.ownerWindowEpoch !== nextEpoch && r.state === "open"
								? { ...r, state: "revoked" as const }
								: r,
						),
					}));
					yield* Ref.set(resyncPendingRef, false);
					yield* enqueueFrame(opened);
					yield* enqueueFrame(currentSnap);
					return { opened, snapshot: currentSnap };
				}),
			pushQueryUpdate: (queryKey, value) => commitOps([{ op: "query", queryKey, value }]),
			pushRouteUpdate: (routeHref) => commitOps([{ op: "route", routeHref }]),
			pushLayoutUpdate: (key, value) => commitOps([{ op: "layout", key, value }]),
			pushExternalFieldPatch: (fieldId, value, externalPrefix) =>
				Effect.gen(function* () {
					const snap = yield* SubscriptionRef.get(snapshotRef);
					const ackedEditSeq = snap.fields[fieldId]?.ackedEditSeq ?? 0;
					return yield* commitOps([
						{
							op: "field",
							fieldId,
							value,
							ackedEditSeq,
							...(externalPrefix !== undefined ? { externalPrefix } : {}),
						},
					]);
				}),
			handleEvent: (event, submitHandler) =>
				Effect.gen(function* () {
					const snap = yield* SubscriptionRef.get(snapshotRef);
					switch (event._tag) {
						case "Ack": {
							if (event.sessionEpoch === snap.sessionEpoch) {
								yield* Ref.update(ackedRevRef, (r) => Math.max(r, event.rev));
							}
							return [];
						}
						case "RequestResync": {
							yield* Ref.set(resyncPendingRef, false);
							const fullSnap = yield* SubscriptionRef.get(snapshotRef);
							yield* enqueueFrame(fullSnap);
							return [fullSnap];
						}
						case "FieldEdit":
						case "CompositionEnd": {
							const frame = yield* commitOps([
								{
									op: "field",
									fieldId: event.fieldId,
									value: event.value,
									ackedEditSeq: event.localEditSeq,
								},
							]);
							return [frame];
						}
						case "SubmitIntent": {
							// invariant(BP05-3.5/H7): serialize per-eventId through shared store Semaphore(1) so concurrent or overlapping handlerless/handler-bearing deliveries execute at most once
							const receipt = yield* withStoreEventLock(
								eventStore,
								event.eventId,
								Effect.gen(function* () {
									const currentSnap = yield* SubscriptionRef.get(snapshotRef);
									const stored = yield* eventStore.get(event.eventId);
									if (stored?.executed) {
										const replayed: BridgeCommandReceipt = {
											_tag: "CommandReceipt",
											sessionEpoch: currentSnap.sessionEpoch,
											eventId: event.eventId,
											requestId: stored.requestId,
											status: stored.status,
											...(stored.createdId !== undefined ? { createdId: stored.createdId } : {}),
											...(stored.reason !== undefined ? { reason: stored.reason } : {}),
										};
										return replayed;
									}

									const requestId =
										stored?.requestId ??
										(yield* deriveEffectKey(
											"hudson/bridge-submit/v1",
											options.accountId,
											event.operationKind,
											event.targetKey,
											event.eventId,
											canonicalJson(event.payload ?? null),
										).pipe(Effect.orDie));

									if (!stored) {
										yield* eventStore.set({
											eventId: event.eventId,
											requestId,
											executed: false,
											status: "queued",
										});
									}

									if (!submitHandler) {
										const queuedReceipt: BridgeCommandReceipt = {
											_tag: "CommandReceipt",
											sessionEpoch: currentSnap.sessionEpoch,
											eventId: event.eventId,
											requestId,
											status: "queued",
										};
										return queuedReceipt;
									}

									const outcome = yield* submitHandler.execute({
										eventId: event.eventId,
										requestId,
										operationKind: event.operationKind,
										targetKey: event.targetKey,
										payload: event.payload,
									});
									yield* eventStore.set({
										eventId: event.eventId,
										requestId,
										executed: true,
										status: outcome.status,
										...(outcome.createdId !== undefined ? { createdId: outcome.createdId } : {}),
										...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
									});

									const completedReceipt: BridgeCommandReceipt = {
										_tag: "CommandReceipt",
										sessionEpoch: currentSnap.sessionEpoch,
										eventId: event.eventId,
										requestId,
										status: outcome.status,
										...(outcome.createdId !== undefined ? { createdId: outcome.createdId } : {}),
										...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
									};
									return completedReceipt;
								}),
							);
							const enqueued = yield* enqueueFrame(receipt);
							return [enqueued];
						}
						case "OpenResource": {
							const desc: ResourceHandleDescriptor = {
								handleId: event.handleId,
								ownerWindowEpoch: snap.sessionEpoch,
								kind: event.kind,
								state: "open",
								params: event.params,
							};
							const frame = yield* commitOps([{ op: "resource", descriptor: desc }]);
							return [frame];
						}
						case "CloseResource": {
							const existing = snap.resources.find((r) => r.handleId === event.handleId);
							if (!existing) return [];
							const closed: ResourceHandleDescriptor = { ...existing, state: "closed" };
							const frame = yield* commitOps([{ op: "resource", descriptor: closed }]);
							return [frame];
						}
					}
				}),
			drainOutbound: () =>
				Effect.gen(function* () {
					const frames = yield* Ref.getAndSet(queueRef, []);
					const spooled = yield* Ref.get(spooledReceiptsRef);
					if (spooled.length === 0) {
						yield* Ref.set(pendingBytesRef, 0);
						yield* wakeCapacityWaiters;
						return frames;
					}
					const nextQueue: BridgeOutboundFrame[] = [];
					let nextBytes = 0;
					let consumed = 0;
					for (const receipt of spooled) {
						const receiptBytes = estimateFrameBytes(receipt);
						if (nextBytes + receiptBytes > maxPendingBytes) {
							break;
						}
						nextQueue.push(receipt);
						nextBytes += receiptBytes;
						consumed++;
					}
					if (frames.length === 0 && consumed === 0 && spooled.length > 0) {
						const head = spooled[0];
						const remaining = spooled.slice(1);
						const promoted: BridgeOutboundFrame[] = [];
						let promotedBytes = 0;
						let promotedCount = 0;
						for (const receipt of remaining) {
							const receiptBytes = estimateFrameBytes(receipt);
							if (promotedBytes + receiptBytes > maxPendingBytes) {
								break;
							}
							promoted.push(receipt);
							promotedBytes += receiptBytes;
							promotedCount++;
						}
						yield* Ref.set(queueRef, promoted);
						yield* Ref.set(pendingBytesRef, promotedBytes);
						yield* Ref.set(spooledReceiptsRef, remaining.slice(promotedCount));
						yield* wakeCapacityWaiters;
						return head ? [head] : [];
					}
					yield* Ref.set(queueRef, nextQueue);
					yield* Ref.set(pendingBytesRef, nextBytes);
					yield* Ref.set(spooledReceiptsRef, spooled.slice(consumed));
					yield* wakeCapacityWaiters;
					return frames;
				}),
			pendingBytes: () => Ref.get(pendingBytesRef),
			spooledReceiptCount: () =>
				Ref.get(spooledReceiptsRef).pipe(Effect.map((list) => list.length)),
			revokeSessionResources: () =>
				Effect.gen(function* () {
					const snap = yield* SubscriptionRef.get(snapshotRef);
					const revoked: ResourceHandleDescriptor[] = [];
					const ops: BridgePatchOp[] = [];
					for (const desc of snap.resources) {
						if (desc.state === "open") {
							const next: ResourceHandleDescriptor = { ...desc, state: "revoked" };
							revoked.push(next);
							ops.push({ op: "resource", descriptor: next });
						}
					}
					if (ops.length > 0) {
						yield* commitOps(ops);
					}
					return revoked;
				}),
			getPersistedEventRequestId: (eventId) =>
				eventStore.get(eventId).pipe(Effect.map((record) => record?.requestId ?? null)),
		};
	});
}
