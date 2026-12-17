import { createSha256 } from "@hudson/protocol/canonical";
import { MissionBriefingPacket } from "@hudson/protocol/executive";
import { bytesToHex } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { ClientError, MoveBridgeError, ProjectGapError } from "./errors.ts";
import type { CarrierKind } from "./transport.ts";

interface ProjectEvent {
	readonly projectId: string;
	readonly cursor: string;
	readonly seq: number;
	readonly charterRevision: number;
	readonly kind: string;
	readonly payload: Readonly<Record<string, unknown>>;
}

interface ProjectCharterContent {
	readonly charterRevision: number;
	readonly goal: string;
	readonly instructions: string;
}

interface ProjectStoreSnapshot {
	readonly projectId: string;
	readonly cursor: string;
	readonly seq: number;
	readonly stale: boolean;
	readonly charterRevision: number;
	readonly charter: ProjectCharterContent | null;
	readonly events: readonly ProjectEvent[];
}

export type FetchCharterFn = (
	projectId: string,
	charterRevision: number,
	signal: AbortSignal,
) => Effect.Effect<ProjectCharterContent, ClientError>;

export interface ProjectStoreService {
	readonly snapshot: SubscriptionRef.SubscriptionRef<ProjectStoreSnapshot>;
	readonly applyEvent: (
		event: ProjectEvent,
	) => Effect.Effect<ProjectStoreSnapshot, ProjectGapError | ClientError>;
	readonly charterFetchCount: () => Effect.Effect<number>;
}

export function createProjectStore(
	projectId: string,
	cursor: string,
	fetchCharter: FetchCharterFn,
): Effect.Effect<ProjectStoreService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const initial: ProjectStoreSnapshot = {
			projectId,
			cursor,
			seq: 0,
			stale: false,
			charterRevision: 0,
			charter: null,
			events: [],
		};
		const stateRef = yield* SynchronizedRef.make(initial);
		const snapshot = yield* SubscriptionRef.make(initial);
		const activeFetchRef = yield* Ref.make<{
			readonly revision: number;
			readonly controller: AbortController;
			readonly fiber: Fiber.Fiber<void, never>;
		} | null>(null);
		const fetchCountRef = yield* Ref.make(0);
		const gapEpochRef = yield* Ref.make(0);
		const runScope = yield* Effect.scope;

		const abortActiveFetch = Effect.gen(function* () {
			const prev = yield* Ref.getAndSet(activeFetchRef, null);
			if (prev) {
				prev.controller.abort(new Error("superseded charter fetch"));
				yield* Fiber.interrupt(prev.fiber);
			}
		});
		yield* Effect.addFinalizer(() => abortActiveFetch);

		type ApplyOutcome =
			| { readonly kind: "ok"; readonly state: ProjectStoreSnapshot }
			| { readonly kind: "error"; readonly error: ProjectGapError | ClientError };

		const service: ProjectStoreService = {
			snapshot,
			charterFetchCount: () => Ref.get(fetchCountRef),
			applyEvent: (event) =>
				SynchronizedRef.modifyEffect(
					stateRef,
					(state): Effect.Effect<readonly [ApplyOutcome, ProjectStoreSnapshot]> =>
						Effect.gen(function* () {
							if (event.projectId !== projectId || event.cursor !== cursor) {
								const out: ApplyOutcome = {
									kind: "error",
									error: new ClientError({
										code: "project_identity_mismatch",
										message: `Event identity (${event.projectId}, ${event.cursor}) mismatches (${projectId}, ${cursor})`,
									}),
								};
								return [out, state] as const;
							}
							if (event.seq <= state.seq) {
								const out: ApplyOutcome = { kind: "ok", state };
								return [out, state] as const;
							}
							const expectedSeq = state.seq + 1;
							if (event.seq > expectedSeq) {
								const staleState: ProjectStoreSnapshot = { ...state, stale: true };
								yield* Ref.update(gapEpochRef, (epoch) => epoch + 1);
								yield* abortActiveFetch;
								yield* SubscriptionRef.set(snapshot, staleState);
								// invariant(BP05-2.2): persist stale state and bump gapEpoch before throwing ProjectGapError so late charter fetches cannot clear stale
								const out: ApplyOutcome = {
									kind: "error",
									error: new ProjectGapError({
										projectId,
										expectedSeq,
										receivedSeq: event.seq,
										message: `Project ${projectId} seq gap: expected ${expectedSeq}, received ${event.seq}`,
									}),
								};
								return [out, staleState] as const;
							}
							const charterChanged = event.charterRevision > state.charterRevision;
							const nextState: ProjectStoreSnapshot = {
								...state,
								seq: event.seq,
								stale: false,
								charterRevision: Math.max(state.charterRevision, event.charterRevision),
								events: [...state.events, event],
							};
							yield* SubscriptionRef.set(snapshot, nextState);

							if (charterChanged) {
								yield* abortActiveFetch;
								const targetRevision = event.charterRevision;
								const targetGapEpoch = yield* Ref.get(gapEpochRef);
								const controller = new AbortController();
								yield* Ref.update(fetchCountRef, (n) => n + 1);
								const fiber = yield* Effect.forkIn(
									fetchCharter(projectId, targetRevision, controller.signal).pipe(
										Effect.flatMap((charter) =>
											SynchronizedRef.updateEffect(stateRef, (cur) =>
												Effect.gen(function* () {
													const currentGapEpoch = yield* Ref.get(gapEpochRef);
													// invariant(BP05-2.2): fence charter publication against superseded revision and unresolved sequence gaps
													if (
														controller.signal.aborted ||
														cur.stale ||
														cur.charterRevision !== targetRevision ||
														currentGapEpoch !== targetGapEpoch
													) {
														return cur;
													}
													const updated: ProjectStoreSnapshot = { ...cur, charter };
													yield* SubscriptionRef.set(snapshot, updated);
													return updated;
												}),
											),
										),
										Effect.ignore,
									),
									runScope,
								);
								yield* Ref.set(activeFetchRef, {
									revision: targetRevision,
									controller,
									fiber,
								});
							}
							const out: ApplyOutcome = { kind: "ok", state: nextState };
							return [out, nextState] as const;
						}),
				).pipe(
					Effect.flatMap((res) =>
						res.kind === "error" ? Effect.fail(res.error) : Effect.succeed(res.state),
					),
				),
		};
		return service;
	});
}

interface ChiefAccountEvent {
	readonly accountId: string;
	readonly homeHostId: string;
	readonly seq: number;
	readonly channel: string;
	readonly payload: Readonly<Record<string, unknown>>;
}

interface ChiefAccountSnapshot {
	readonly accountId: string;
	readonly homeHostId: string;
	readonly lastSeq: number;
	readonly events: readonly ChiefAccountEvent[];
}

export interface ChiefAccountStoreService {
	readonly snapshot: SubscriptionRef.SubscriptionRef<ChiefAccountSnapshot>;
	readonly ingest: (
		event: ChiefAccountEvent,
	) => Effect.Effect<
		{ readonly accepted: boolean; readonly snapshot: ChiefAccountSnapshot },
		ClientError
	>;
}

export function createChiefAccountStore(
	accountId: string,
	homeHostId: string,
): Effect.Effect<ChiefAccountStoreService> {
	return Effect.gen(function* () {
		const initial: ChiefAccountSnapshot = {
			accountId,
			homeHostId,
			lastSeq: 0,
			events: [],
		};
		const snapshot = yield* SubscriptionRef.make(initial);
		return {
			snapshot,
			ingest: (event) =>
				Effect.gen(function* () {
					if (event.accountId !== accountId || event.homeHostId !== homeHostId) {
						return yield* Effect.fail(
							new ClientError({
								code: "chief_identity_mismatch",
								message: `Chief event (${event.accountId}/${event.homeHostId}) mismatches (${accountId}/${homeHostId})`,
							}),
						);
					}
					const current = yield* SubscriptionRef.get(snapshot);
					if (event.seq <= current.lastSeq) {
						return { accepted: false, snapshot: current };
					}
					const next: ChiefAccountSnapshot = {
						...current,
						lastSeq: event.seq,
						events: [...current.events, event],
					};
					yield* SubscriptionRef.set(snapshot, next);
					return { accepted: true, snapshot: next };
				}),
		};
	});
}

export function findProjectHome(
	hostIds: readonly string[],
	projectId: string,
	probeHost: (
		hostId: string,
		projectId: string,
		signal: AbortSignal,
	) => Effect.Effect<boolean, ClientError>,
): Effect.Effect<string | null, never, Scope.Scope> {
	return Effect.gen(function* () {
		if (hostIds.length === 0) return null;
		const winner = yield* Deferred.make<string | null>();
		const remainingRef = yield* Ref.make(hostIds.length);
		const controllers: AbortController[] = [];
		const fibers: Fiber.Fiber<void, never>[] = [];

		for (const hostId of hostIds) {
			const controller = new AbortController();
			controllers.push(controller);
			const fiber = yield* Effect.forkScoped(
				Effect.gen(function* () {
					const exit = yield* Effect.exit(probeHost(hostId, projectId, controller.signal));
					if (Exit.isSuccess(exit) && exit.value) {
						yield* Deferred.succeed(winner, hostId);
						return;
					}
					const rem = yield* Ref.updateAndGet(remainingRef, (n) => n - 1);
					if (rem <= 0) {
						yield* Deferred.succeed(winner, null);
					}
				}),
			);
			fibers.push(fiber);
		}

		const found = yield* Deferred.await(winner);
		for (const c of controllers) {
			c.abort(new Error("findProjectHome settled"));
		}
		for (const f of fibers) {
			yield* Fiber.interrupt(f);
		}
		return found;
	});
}

interface OwnerScheduleItem {
	readonly id: string;
	readonly scopeKind: "thread" | "project" | "account";
	readonly targetId: string;
	readonly title: string;
	readonly nextRunAt: number | null;
	readonly enabled: boolean;
}

interface ScheduleChangeReceipt {
	readonly status: "applied" | "refused" | "pending" | "unchanged";
	readonly detail?: string;
	readonly nextRunAt?: number | null;
}

interface ScheduleRpcPort {
	readonly call: (
		method: string,
		params: unknown,
		signal?: AbortSignal,
	) => Effect.Effect<unknown, ClientError>;
}

export function listOwnerSchedules(
	rpc: ScheduleRpcPort,
	scopeKind: "thread" | "project" | "account",
	targetId: string,
	signal?: AbortSignal,
): Effect.Effect<readonly OwnerScheduleItem[], ClientError> {
	const method =
		scopeKind === "thread"
			? "thread.timers.list"
			: scopeKind === "project"
				? "project.schedules.list"
				: "account.schedules.list";
	return rpc
		.call(method, { targetId }, signal)
		.pipe(Effect.map((res) => (Array.isArray(res) ? (res as OwnerScheduleItem[]) : [])));
}

export function changeOwnerSchedule(
	rpc: ScheduleRpcPort,
	scopeKind: "thread" | "project" | "account",
	scheduleId: string,
	action: "pause" | "resume" | "delete" | "reschedule",
	nextRunAt: number | null,
	requestId: string,
	signal?: AbortSignal,
): Effect.Effect<ScheduleChangeReceipt, ClientError> {
	const method =
		scopeKind === "thread"
			? "thread.timers.change"
			: scopeKind === "project"
				? "project.schedules.change"
				: "account.schedules.change";
	return rpc.call(method, { scheduleId, action, nextRunAt, requestId }, signal).pipe(
		Effect.flatMap((raw) => {
			if (typeof raw !== "object" || raw === null || !("status" in raw)) {
				return Effect.fail(
					new ClientError({
						code: "invalid_schedule_receipt",
						message: "Schedule receipt missing status",
					}),
				);
			}
			const rec = raw as ScheduleChangeReceipt;
			if (
				rec.status !== "applied" &&
				rec.status !== "refused" &&
				rec.status !== "pending" &&
				rec.status !== "unchanged"
			) {
				return Effect.fail(
					new ClientError({
						code: "invalid_schedule_receipt",
						message: `Unexpected schedule receipt status: ${String(rec.status)}`,
					}),
				);
			}
			return Effect.succeed(rec);
		}),
	);
}

export function settleSchedulePage(
	items: readonly OwnerScheduleItem[],
	nowMs: number,
): readonly OwnerScheduleItem[] {
	return items.map((item) =>
		item.nextRunAt !== null && item.nextRunAt <= nowMs ? { ...item, nextRunAt: null } : item,
	);
}

type ThreadMigrationStage =
	| "planned"
	| "streaming_parts"
	| "verifying"
	| "activating"
	| "forwarding"
	| "completed"
	| "cancelled"
	| "failed";

interface MigrationHistoryEntry {
	readonly stage: ThreadMigrationStage;
	readonly at: number;
	readonly fromHostId: string;
	readonly toHostId: string;
	readonly detail?: string;
}

interface ThreadMigrationProjection {
	readonly migrationId: string;
	readonly currentStage: ThreadMigrationStage;
	readonly cancelled: boolean;
	readonly handoverCount: number;
	readonly history: readonly MigrationHistoryEntry[];
}

const STAGE_ORDER: Readonly<Record<ThreadMigrationStage, number>> = {
	planned: 0,
	streaming_parts: 1,
	verifying: 2,
	activating: 3,
	forwarding: 4,
	completed: 5,
	cancelled: 6,
	failed: 6,
};

export function projectThreadMigration(
	migrationId: string,
	events: readonly MigrationHistoryEntry[],
): ThreadMigrationProjection {
	const ordered = [...events].sort(
		(a, b) => a.at - b.at || STAGE_ORDER[a.stage] - STAGE_ORDER[b.stage],
	);
	let currentStage: ThreadMigrationStage = "planned";
	let cancelled = false;
	let handoverCount = 0;
	for (const ev of ordered) {
		if (ev.stage === "cancelled") {
			cancelled = true;
			currentStage = "cancelled";
			continue;
		}
		if (ev.stage === "activating" || ev.stage === "forwarding") {
			handoverCount += 1;
		}
		if (!cancelled || ev.stage === "failed") {
			currentStage = ev.stage;
		}
	}
	return {
		migrationId,
		currentStage,
		cancelled,
		handoverCount,
		history: ordered,
	};
}

type MoveControlPacketKind = "plan" | "parts" | "verify" | "activate" | "forward";

interface MoveControlPacket {
	readonly migrationId: string;
	readonly nonce: string;
	readonly kind: MoveControlPacketKind;
	readonly payload: Readonly<Record<string, unknown>>;
}

interface MoveBlobManifestEntry {
	readonly blobId: string;
	readonly sha256: string;
	readonly size: number;
}

interface MoveHostEndpoint {
	readonly hostId: string;
	readonly carrier: CarrierKind;
	readonly sendPacket: (packet: MoveControlPacket) => Effect.Effect<void, MoveBridgeError>;
	readonly readBlobRange: (
		blobId: string,
		offset: number,
		length: number,
	) => Effect.Effect<Uint8Array, MoveBridgeError>;
	readonly writeBlobRange: (
		blobId: string,
		offset: number,
		bytes: Uint8Array,
	) => Effect.Effect<void, MoveBridgeError>;
}

export function openOwnerMoveBridge(options: {
	readonly migrationId: string;
	readonly nonce: string;
	readonly source: MoveHostEndpoint;
	readonly target: MoveHostEndpoint;
	readonly manifest: readonly MoveBlobManifestEntry[];
	readonly chunkBytes?: number;
	readonly signal?: AbortSignal;
}): Effect.Effect<
	{ readonly packetsSent: readonly MoveControlPacketKind[]; readonly verifiedBlobs: number },
	MoveBridgeError
> {
	return Effect.gen(function* () {
		if (options.signal?.aborted) {
			return yield* Effect.fail(
				new MoveBridgeError({ code: "aborted", message: "Move bridge aborted" }),
			);
		}
		if (options.source.hostId === options.target.hostId) {
			return yield* Effect.fail(
				new MoveBridgeError({
					code: "same_host",
					message: "Move bridge requires two distinct hosts",
				}),
			);
		}
		const allowedCarrier = (c: CarrierKind) => c === "unix" || c === "ssh";
		if (!allowedCarrier(options.source.carrier) || !allowedCarrier(options.target.carrier)) {
			return yield* Effect.fail(
				new MoveBridgeError({
					code: "unsupported_carrier",
					message: "Owner move bridge requires Unix or SSH carriers on both hosts",
				}),
			);
		}
		const packetsSent: MoveControlPacketKind[] = [];
		const emit = (
			endpoint: MoveHostEndpoint,
			kind: MoveControlPacketKind,
			payload: Readonly<Record<string, unknown>>,
		): Effect.Effect<void, MoveBridgeError> =>
			Effect.gen(function* () {
				if (options.signal?.aborted) {
					return yield* Effect.fail(
						new MoveBridgeError({ code: "aborted", message: "Move bridge aborted" }),
					);
				}
				const packet: MoveControlPacket = {
					migrationId: options.migrationId,
					nonce: options.nonce,
					kind,
					payload,
				};
				yield* endpoint.sendPacket(packet);
				packetsSent.push(kind);
			});

		yield* emit(options.target, "plan", {
			fromHostId: options.source.hostId,
			blobs: options.manifest.length,
		});

		const chunkSize = options.chunkBytes ?? 65_536;
		let verifiedBlobs = 0;
		for (const item of options.manifest) {
			if (!Number.isSafeInteger(item.size) || item.size < 0) {
				return yield* Effect.fail(
					new MoveBridgeError({
						code: "manifest_mismatch",
						message: `Blob ${item.blobId} has invalid size ${item.size}`,
					}),
				);
			}
			const hasher = createSha256();
			let receivedBytes = 0;
			while (receivedBytes < item.size) {
				if (options.signal?.aborted) {
					return yield* Effect.fail(
						new MoveBridgeError({
							code: "aborted",
							message: "Move bridge aborted during blob copy",
						}),
					);
				}
				const len = Math.min(chunkSize, item.size - receivedBytes);
				const chunk = yield* options.source.readBlobRange(item.blobId, receivedBytes, len);
				if (chunk.byteLength === 0) {
					return yield* Effect.fail(
						new MoveBridgeError({
							code: "manifest_mismatch",
							message: `Blob ${item.blobId} early EOF: expected ${item.size} bytes, received ${receivedBytes}`,
						}),
					);
				}
				if (receivedBytes + chunk.byteLength > item.size) {
					return yield* Effect.fail(
						new MoveBridgeError({
							code: "manifest_mismatch",
							message: `Blob ${item.blobId} overflow: expected ${item.size} bytes, received ${receivedBytes + chunk.byteLength}`,
						}),
					);
				}
				hasher.update(chunk);
				yield* options.target.writeBlobRange(item.blobId, receivedBytes, chunk);
				receivedBytes += chunk.byteLength;
			}
			if (receivedBytes !== item.size) {
				return yield* Effect.fail(
					new MoveBridgeError({
						code: "manifest_mismatch",
						message: `Blob ${item.blobId} size mismatch: expected ${item.size} bytes, received ${receivedBytes}`,
					}),
				);
			}
			const digest = bytesToHex(hasher.digest());
			if (digest !== item.sha256) {
				return yield* Effect.fail(
					new MoveBridgeError({
						code: "manifest_mismatch",
						message: `Blob ${item.blobId} digest mismatch: expected ${item.sha256}, got ${digest}`,
					}),
				);
			}
			verifiedBlobs += 1;
		}

		yield* emit(options.target, "parts", { verifiedBlobs });
		yield* emit(options.target, "verify", { manifestCount: options.manifest.length });
		yield* emit(options.target, "activate", { toHostId: options.target.hostId });
		yield* emit(options.source, "forward", { toHostId: options.target.hostId });

		return { packetsSent, verifiedBlobs };
	});
}

const SANDBOX_PAIRING_LIFETIME_MS = 600 * 1_000;

type SandboxStartRouteKind = "keeper_remote" | "local_computer_host";

export function sandboxStartRoute(options: {
	readonly surface: "desktop" | "web" | "phone";
	readonly hasLocalComputerHost: boolean;
	readonly provider: string;
}): SandboxStartRouteKind {
	if (options.surface === "phone") return "keeper_remote";
	if (options.provider === "docker" && options.hasLocalComputerHost) {
		return "local_computer_host";
	}
	return "keeper_remote";
}

type KeeperStartOutcome =
	| { readonly kind: "enrolled"; readonly hostId: string; readonly expiresAt: number }
	| { readonly kind: "no-key"; readonly provider: string }
	| { readonly kind: "provider-unavailable"; readonly provider: string; readonly detail: string };

interface KeeperStartPort {
	readonly hasProviderKey: (provider: string) => Effect.Effect<boolean>;
	readonly providerAvailable: (provider: string) => Effect.Effect<boolean>;
	readonly signDelegation: (origin: string, expiresAt: number) => Effect.Effect<string>;
	readonly enrollSealed: (params: {
		readonly origin: string;
		readonly provider: string;
		readonly delegation: string;
		readonly expiresAt: number;
	}) => Effect.Effect<{ readonly hostId: string }, ClientError>;
	readonly verifyJoin: (hostId: string) => Effect.Effect<boolean, ClientError>;
}

export function startSandboxThroughKeeper(
	port: KeeperStartPort,
	options: { readonly keeperUrl: string; readonly provider: string },
): Effect.Effect<KeeperStartOutcome, ClientError> {
	return Effect.gen(function* () {
		const parsed = URL.parse(options.keeperUrl);
		if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
			return yield* Effect.fail(
				new ClientError({
					code: "invalid_keeper_origin",
					message: `Invalid keeper URL: ${options.keeperUrl}`,
				}),
			);
		}
		const origin = parsed.origin;
		if (!(yield* port.hasProviderKey(options.provider))) {
			return { kind: "no-key", provider: options.provider };
		}
		if (!(yield* port.providerAvailable(options.provider))) {
			return {
				kind: "provider-unavailable",
				provider: options.provider,
				detail: `Provider ${options.provider} is unavailable`,
			};
		}
		const now = yield* Clock.currentTimeMillis;
		const expiresAt = now + SANDBOX_PAIRING_LIFETIME_MS;
		const delegation = yield* port.signDelegation(origin, expiresAt);
		const enrolled = yield* port.enrollSealed({
			origin,
			provider: options.provider,
			delegation,
			expiresAt,
		});
		const joined = yield* port.verifyJoin(enrolled.hostId);
		if (!joined) {
			return {
				kind: "provider-unavailable",
				provider: options.provider,
				detail: "Sandbox failed join verification",
			};
		}
		return { kind: "enrolled", hostId: enrolled.hostId, expiresAt };
	});
}

interface StartThreadAdmission {
	readonly allowed: boolean;
	readonly reason?:
		| "host_unreachable"
		| "sandbox_lost"
		| "sandbox_expired"
		| "slots_full"
		| "inference_disconnected";
}

export function canStartThread(host: {
	readonly reach: "reachable" | "paused" | "unreachable";
	readonly sandboxPhase?: "allocating" | "ready" | "turning_over" | "sleeping" | "expired" | "lost";
	readonly slots?: { readonly limit: number | null; readonly inUse: number };
	readonly hasConnectedInference: boolean;
}): StartThreadAdmission {
	if (host.sandboxPhase === "lost") return { allowed: false, reason: "sandbox_lost" };
	if (host.sandboxPhase === "expired") return { allowed: false, reason: "sandbox_expired" };
	if (host.reach === "unreachable") return { allowed: false, reason: "host_unreachable" };
	if (!host.hasConnectedInference) {
		return { allowed: false, reason: "inference_disconnected" };
	}
	if (host.slots && host.slots.limit !== null && host.slots.inUse >= host.slots.limit) {
		return { allowed: false, reason: "slots_full" };
	}
	return { allowed: true };
}

export const ProjectBriefingFeed = Schema.Struct({
	projectId: Schema.String,
	seq: Schema.Int,
	packets: Schema.Array(MissionBriefingPacket),
});
const RoomBriefingsPage = Schema.Struct({
	projectId: Schema.String,
	seq: Schema.Int,
	rows: Schema.Array(Schema.Unknown),
	nextCursor: Schema.optionalKey(Schema.String),
});
const decodeRoomBriefingsPage = Schema.decodeUnknownSync(RoomBriefingsPage);
const RoomBriefingsPublication = Schema.Struct({
	op: Schema.Literal("mission_settle"),
	changes: Schema.Array(Schema.Struct({ packet: Schema.optionalKey(MissionBriefingPacket) })),
});
const isRoomBriefingsPublication = Schema.is(RoomBriefingsPublication);
export async function readProjectBriefings(
	projectId: string,
	read: (after: number, cursor?: string) => Promise<Record<string, unknown>>,
	after: number,
) {
	const cursors = new Set<string>();
	const packets: (typeof MissionBriefingPacket.Type)[] = [];
	let cursor: string | undefined;
	let seq: number | undefined;
	do {
		const page = decodeRoomBriefingsPage(await read(after, cursor));
		if (page.projectId !== projectId || (seq !== undefined && seq !== page.seq))
			throw new Error("Project projection changed while paging.");
		seq = page.seq;
		if (seq === after) return;
		for (const row of page.rows) {
			if (isRoomBriefingsPublication(row))
				for (const { packet } of row.changes) if (packet) packets.push(packet);
		}
		if (packets.length > 100) packets.splice(0, packets.length - 100);
		cursor = page.nextCursor;
		if (cursor) {
			if (cursors.has(cursor)) throw new Error("Repeated project cursor");
			cursors.add(cursor);
		}
	} while (cursor);
	return { projectId, seq, packets };
}
