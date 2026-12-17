import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { join } from "node:path";
import { activateMemoryMirrors } from "@hudson/project/memory-mirror";
import {
	abortHomeMove,
	activateDestinationHome,
	HomeMoveSnapshot,
	readHomeMeta,
	releaseSourceHome,
	reserveHomeMove,
	SourceReleaseReceipt,
} from "@hudson/project/move";
import {
	backupDatabase,
	exportDeletionCheckpoint,
	installDeletionCheckpoint,
	openAccountDatabase,
	openProjectDatabase,
	recoverPendingRestoreJournal,
	restoreDatabaseWithJournal,
} from "@hudson/project/storage";
import { canonicalBytes, canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { base64UrlDecode, base64UrlEncode, p256Verify } from "@hudson/protocol/crypto";
import { AccountId, HostId, ProjectId, UuidV7 } from "@hudson/protocol/ids";
import { deriveUuidv7ForCause } from "@hudson/shared/identity";
import type { SqliteConnection } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { mapStoreErr } from "./call-support.ts";
import { HostCallError, HostStoreError } from "./errors.ts";
import type { HostIdentityRecord } from "./identity.ts";
import type { makeMissionNetwork } from "./mission-peer.ts";
import { missionPhase } from "./mission-phase.ts";
import { homeMoveMarkerKey, pendingHomeMovesTx, placementsSettledTx } from "./placement-arbiter.ts";
import type { HostSchedulerService } from "./scheduler.ts";
import type { HostStoreWorkerService } from "./store.ts";

const scopeId = Schema.Union([AccountId, ProjectId]);
const positive = Schema.Int.check(Schema.isGreaterThan(0));
const offset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const backupProof = Schema.Struct({ id: UuidV7, digest, spaces: Schema.NullOr(digest) });
const signedCheckpoint = Schema.Struct({
	issuer: HostId,
	witness: HostId,
	epoch: positive,
	seq: Schema.Int,
	checkpoint: Schema.Struct({
		scope: scopeId,
		generation: positive,
		digest,
		ledger: Schema.String,
	}),
	backup: Schema.optionalKey(backupProof),
	signature: Schema.String,
});
const publication = Schema.Struct({
	proof: signedCheckpoint,
	length: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 192 * 1024 * 1024 })),
	hash: digest,
});
const witnessState = Schema.Struct({
	pending: Schema.Array(Schema.String),
	latest: Schema.optionalKey(signedCheckpoint),
	claimed: Schema.optionalKey(Schema.String),
});
const transfer = Schema.Struct({
	projectId: scopeId,
	id: UuidV7,
	from: HostId,
	to: HostId,
	epoch: positive,
	sequence: Schema.Int,
	key: digest,
});
const manifestSchema = Schema.Struct({ transfer, bytes: positive, sha256: digest });
const storedStage = Schema.Struct({ snapshot: HomeMoveSnapshot, key: digest, source: HostId });
const archiveDigest = async (path: string) => {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
};
const spacesDigest = async (path: string) => {
	try {
		return await archiveDigest(`${path}.spaces.json`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
};
type Connection = <A, E>(
	scope: string,
	work: (db: SqliteConnection) => Effect.Effect<A, E>,
) => Effect.Effect<A, E | HostCallError>;
const fenced = () =>
	new HostCallError({
		code: "fenced",
		message: "Home identity, epoch or move reservation changed.",
	});
const failure = (e: unknown): HostCallError => {
	if (e instanceof HostCallError || e instanceof HostStoreError) return mapStoreErr(e);
	let cur: unknown =
		typeof e === "object" && e !== null && "cause" in e
			? (e as { readonly cause?: unknown }).cause
			: undefined;
	for (let depth = 0; depth < 6 && cur !== undefined && cur !== null; depth++) {
		if (cur instanceof HostCallError) return cur;
		cur =
			typeof cur === "object" && "cause" in cur
				? (cur as { readonly cause?: unknown }).cause
				: undefined;
	}
	return new HostCallError({
		code: "unavailable",
		message: e instanceof Error ? e.message : "Home maintenance failed.",
	});
};
const decode = <S extends Schema.Top & { DecodingServices: never }>(s: S, input: unknown) =>
	Schema.decodeUnknownEffect(s)(input).pipe(Effect.mapError(fenced));
const HOME_MOVE_DEADLINE_MS = 10 * 60_000;
const maintenanceId = (scope: string, request: string) =>
	Schema.is(UuidV7)(request)
		? Effect.succeed(request)
		: deriveUuidv7ForCause(1, "hudson/home/maintenance", scope, request).pipe(
				Effect.mapError(fenced),
			);
export function makeHomeMaintenance(
	store: HostStoreWorkerService,
	exportsDir: string,
	identity: HostIdentityRecord,
	network: () => Effect.Success<ReturnType<typeof makeMissionNetwork>>,
	connection: Connection,
	invalidate: (scope: string) => Effect.Effect<void>,
	scheduler?: HostSchedulerService,
) {
	const self = identity.hostId;
	const lock = Semaphore.makeUnsafe(1);
	const block = 48 * 1024;
	const stageKey = (id: string) => `home_move_stage:${id}`;
	const witnessKey = (scope: string) => `recovery_witness:${scope}`;
	const stateKey = (scope: string) => `recovery_state:${scope}`;
	const ledgerKey = (scope: string, hash: unknown, request: unknown) =>
		`checkpoint-export:${scope}:${String(hash)}:${String(request)}`;
	const pull = (
		scope: string,
		source: string,
		action: "home-move-part" | "home-checkpoint-part",
		body: Record<string, unknown>,
		bytes: number,
		hash: string,
	) =>
		Effect.gen(function* () {
			const parts: Buffer[] = [];
			for (let at = 0; at < bytes; at += block) {
				const reply = yield* network().send(scope, source, action, { ...body, at });
				const part = Buffer.from(yield* decode(Schema.String, reply.part), "base64");
				if (part.length !== Math.min(block, bytes - at)) return yield* fenced();
				parts.push(part);
			}
			const content = Buffer.concat(parts);
			if (sha256Hex(content) !== hash) return yield* fenced();
			return content.toString("utf8");
		});
	const part = (scope: string, source: string, action: string, body: Record<string, unknown>) =>
		Effect.gen(function* () {
			const at = yield* decode(offset, body.at);
			if (at % block) return yield* fenced();
			const bytes =
				action === "home-move-part"
					? yield* connection(scope, (db) =>
							db.readQueryOnly(
								(tx) =>
									tx.get<{ part: Uint8Array }>(
										"SELECT substr(CAST(snapshot AS BLOB),?,?) AS part FROM home_move_exports WHERE id=? AND destination=?",
										at + 1,
										block,
										String(body.id),
										source,
									)?.part,
							),
						)
					: (yield* network().lookup(scope)).homeHostId === self &&
							(yield* store.getKv(witnessKey(scope))) === source
						? yield* store.read(
								(tx) =>
									tx.get<{ part: Uint8Array }>(
										"SELECT substr(CAST(json_extract(value_json,'$') AS BLOB),?,?) AS part FROM kv WHERE key=?",
										at + 1,
										block,
										ledgerKey(scope, body.hash, body.request),
									)?.part,
							)
						: undefined;
			if (!bytes?.length) return yield* fenced();
			return { part: Buffer.from(bytes).toString("base64") };
		});
	const witness = (scope: string, source: string, action: string, body: Record<string, unknown>) =>
		Effect.gen(function* () {
			const cfg = yield* network().lookup(scope);
			if (cfg.homeHostId !== source) return yield* fenced();
			const request = yield* decode(Schema.NonEmptyString, body.request);
			let proof: typeof signedCheckpoint.Type | undefined;
			if (action === "home-checkpoint-publish") {
				const q = yield* decode(publication, body);
				const ledger = yield* pull(
					scope,
					source,
					"home-checkpoint-part",
					{ hash: q.hash, request },
					q.length,
					q.hash,
				);
				const { signature, ...payload } = {
					...q.proof,
					checkpoint: { ...q.proof.checkpoint, ledger },
				};
				const peer = cfg.peers.find((p) => p.hostId === source);
				if (
					!peer ||
					payload.issuer !== source ||
					payload.witness !== self ||
					payload.checkpoint.scope !== scope ||
					!p256Verify(
						peer.publicKey,
						canonicalBytes(["hudson/home/checkpoint", payload]),
						base64UrlDecode(signature),
						"raw",
					)
				)
					return yield* fenced();
				proof = { ...payload, signature };
			}
			return yield* store.write((tx, now) => {
				const key = stateKey(scope);
				const get = (k: string) =>
					tx.get<{ value_json: string }>("SELECT value_json FROM kv WHERE key=?", k)?.value_json;
				const set = (k: string, v: unknown) =>
					tx.run(
						"INSERT INTO kv VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=revision+1,updated_ms=excluded.updated_ms",
						k,
						canonicalJson(v),
						now,
					);
				const state = Schema.decodeUnknownSync(witnessState)(
					JSON.parse(get(key) ?? '{"pending":[]}'),
				);
				if (state.claimed) throw fenced();
				if (!proof) {
					set(key, { ...state, pending: [...new Set([...state.pending, request])] });
					return { pending: true };
				}
				const old = state.latest;
				if (
					old &&
					(old.issuer !== source ||
						old.epoch > proof.epoch ||
						(old.epoch === proof.epoch && old.seq > proof.seq) ||
						old.checkpoint.generation > proof.checkpoint.generation ||
						(old.checkpoint.generation === proof.checkpoint.generation &&
							old.checkpoint.digest !== proof.checkpoint.digest))
				)
					throw fenced();
				set(key, { latest: proof, pending: state.pending.filter((p) => p !== request) });
				if (proof.backup) {
					const k = `recovery_archive:${scope}:${proof.backup.id}`;
					const prior = get(k);
					if (prior && prior !== canonicalJson(proof.backup)) throw fenced();
					set(k, proof.backup);
				}
				return { published: true };
			});
		});
	const checkpoint = (
		scope: string,
		db: SqliteConnection,
		request: string,
		begin: boolean,
		backup?: typeof backupProof.Type,
	) =>
		Effect.gen(function* () {
			const witness = yield* store.getKv(witnessKey(scope));
			if (typeof witness !== "string") return;
			if (begin) {
				yield* network().send(scope, witness, "home-checkpoint-begin", { request });
				return;
			}
			const current = yield* readHomeMeta(db);
			if (!current || current.home_host_id !== self) return yield* fenced();
			const cp = yield* Effect.try({ try: () => exportDeletionCheckpoint(db), catch: failure });
			const payload = {
				issuer: self,
				witness,
				epoch: current.home_epoch,
				seq: current.op_seq,
				checkpoint: cp,
				...(backup ? { backup } : {}),
			};
			const signature = base64UrlEncode(
				identity.signEs256(canonicalBytes(["hudson/home/checkpoint", payload])),
			);
			const hash = sha256Hex(cp.ledger);
			const key = ledgerKey(scope, hash, request);
			yield* store.setKv(key, cp.ledger);
			yield* network()
				.send(scope, witness, "home-checkpoint-publish", {
					request,
					hash,
					length: cp.ledger.length,
					proof: { ...payload, checkpoint: { ...cp, ledger: "" }, signature },
				})
				.pipe(
					Effect.ensuring(
						store.write((tx) => tx.run("DELETE FROM kv WHERE key=?", key)).pipe(Effect.ignore),
					),
				);
		}).pipe(Effect.mapError(failure));
	const vacant = (scope: string, epoch: number) =>
		connection(scope, (db) => readHomeMeta(db)).pipe(
			Effect.map(
				(current) =>
					!current ||
					(current.id === scope && current.home_epoch <= epoch && current.status === "moved"),
			),
		);
	const handle = (scope: string, source: string, action: string, body: Record<string, unknown>) =>
		Effect.gen(function* () {
			if (action.endsWith("-part")) return yield* part(scope, source, action, body);
			if (action.startsWith("home-checkpoint-")) return yield* witness(scope, source, action, body);
			const cfg = yield* network().lookup(scope);
			const id = yield* decode(UuidV7, body.id);
			if (action === "home-move-check") {
				const epoch = yield* decode(positive, body.epoch);
				if (cfg.homeHostId !== source || !(yield* vacant(scope, epoch))) return yield* fenced();
				return { ready: true };
			}
			if (action === "home-move-manifest" || action === "home-move-proof") {
				const epoch = yield* decode(positive, body.epoch);
				const t = yield* decode(transfer, yield* store.getKv(homeMoveMarkerKey(scope, epoch)));
				if (t.id !== id || t.to !== source) return yield* fenced();
				return yield* connection(scope, (db) =>
					Effect.gen(function* () {
						const row = yield* db.readQueryOnly((tx) =>
							tx.get<{ snapshot: string; state: string }>(
								"SELECT e.snapshot,m.state FROM home_move_exports e JOIN move_migrations m ON m.migration_id=e.id WHERE e.id=?",
								id,
							),
						);
						if (!row?.snapshot) return yield* fenced();
						if (action === "home-move-manifest")
							return {
								transfer: t,
								bytes: Buffer.byteLength(row.snapshot),
								sha256: sha256Hex(row.snapshot),
							};
						if (row.state !== "released") return yield* fenced();
						const release = yield* releaseSourceHome(db, {
							migrationId: id,
							expectedEpoch: epoch,
							moveKey: Buffer.from(t.key, "hex"),
							nowMs: yield* Clock.currentTimeMillis,
						});
						return { receipt: release.receipt };
					}),
				);
			}
			const existing = Schema.decodeUnknownOption(storedStage)(yield* store.getKv(stageKey(id)));
			if (action === "home-move-stage") {
				const t = yield* decode(transfer, body);
				if (
					t.projectId !== scope ||
					t.from !== source ||
					t.to !== self ||
					(cfg.homeHostId !== source && cfg.homeHostId !== self)
				)
					return yield* fenced();
				if (existing._tag === "Some") {
					if (
						existing.value.source !== source ||
						existing.value.snapshot.sourceEpoch !== t.epoch ||
						existing.value.key !== t.key
					)
						return yield* fenced();
					return { verified: true };
				}
				if (cfg.homeHostId !== source || !(yield* vacant(scope, t.epoch))) return yield* fenced();
				const manifest = yield* decode(
					manifestSchema,
					yield* network().send(scope, source, "home-move-manifest", { id, epoch: t.epoch }),
				);
				const content = yield* pull(
					scope,
					source,
					"home-move-part",
					{ id },
					manifest.bytes,
					manifest.sha256,
				);
				const snapshot = yield* decode(Schema.fromJsonString(HomeMoveSnapshot), content);
				yield* store.setKv(stageKey(id), { snapshot, key: t.key, source });
				return { verified: true };
			}
			if (action !== "home-move-adopt") return yield* fenced();
			const receipt = yield* decode(SourceReleaseReceipt, body.receipt);
			if (
				receipt.migrationId !== id ||
				receipt.sourceHostId !== source ||
				receipt.destinationHostId !== self ||
				receipt.projectId !== scope
			)
				return yield* fenced();
			const adopted = yield* connection(scope, (db) =>
				Effect.gen(function* () {
					const known = yield* db.readQueryOnly((tx) =>
						tx.get(
							"SELECT 1 FROM move_migrations WHERE migration_id=? AND destination_host_id=? AND adopted_epoch=? AND snapshot_digest=? AND state='activated'",
							id,
							self,
							receipt.releasedEpoch,
							receipt.snapshotDigest,
						),
					);
					if (!known) {
						if (existing._tag === "None" || existing.value.source !== source)
							return yield* fenced();
						yield* activateDestinationHome(db, existing.value.snapshot, {
							nowMs: yield* Clock.currentTimeMillis,
							moveKey: Buffer.from(existing.value.key, "hex"),
							releaseReceipt: receipt,
							afterEpochCommit: missionPhase("after:home-activation-epoch", id),
						});
					}
					yield* activateMemoryMirrors(db, scope, yield* Clock.currentTimeMillis);
					return receipt.releasedEpoch;
				}),
			);
			yield* store.write((tx) => tx.run("DELETE FROM kv WHERE key=?", stageKey(id)));
			return { adoptedEpoch: adopted };
		}).pipe(Effect.mapError(failure));
	const move = (params: Record<string, unknown>, request: string) =>
		lock
			.withPermit(
				Effect.gen(function* () {
					const q = yield* decode(
						Schema.Struct({ projectId: scopeId, destination: HostId, expectEpoch: positive }),
						params,
					);
					const scope = q.projectId;
					const net = network();
					const cfg = yield* net.lookup(scope);
					if (q.destination === self || !cfg.peers.some((p) => p.hostId === q.destination))
						return yield* fenced();
					const marker = homeMoveMarkerKey(scope, q.expectEpoch);
					const prior = yield* store.getKv(marker);
					const saved = Schema.decodeUnknownOption(transfer)(prior);
					const current = yield* connection(scope, (db) => readHomeMeta(db));
					if (
						current?.id !== scope ||
						(!prior &&
							(cfg.homeHostId !== self ||
								current.home_host_id !== self ||
								current.home_epoch !== q.expectEpoch))
					)
						return yield* fenced();
					const live = current.home_host_id === self && current.status !== "migrating";
					const t =
						saved._tag === "Some"
							? saved.value
							: yield* decode(transfer, {
									projectId: scope,
									id: yield* maintenanceId(scope, request),
									from: self,
									to: q.destination,
									epoch: q.expectEpoch,
									sequence: current.op_seq,
									key: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex"),
								});
					if (t.to !== q.destination) return yield* fenced();
					const response = (moved: typeof t) => ({
						projectId: scope,
						from: self,
						to: moved.to,
						epoch: moved.epoch,
						sequence: moved.sequence,
						migrationId: `mig_${moved.id}`,
						homeEpoch: moved.epoch + 1,
					});
					const dropExport = (db: SqliteConnection) =>
						db.writeImmediate((tx) => tx.run("DELETE FROM home_move_exports WHERE id=?", t.id));
					if (prior && Schema.is(Schema.Struct({ done: Schema.Literal(true) }))(prior)) {
						yield* connection(scope, dropExport);
						return response(t);
					}
					if (live) {
						const check = yield* net.send(scope, t.to, "home-move-check", {
							id: t.id,
							epoch: t.epoch,
						});
						if (check.ready !== true) return yield* fenced();
					}
					if (!prior) {
						const routed = yield* connection(scope, (db) =>
							db.readQueryOnly((tx) =>
								tx.all<{ thread_id: string; host_id: string; epoch: number }>(
									"SELECT thread_id,host_id,epoch FROM mission_placements",
								),
							),
						);
						const placed = new Map(
							routed.map((r) => [r.thread_id, { hostId: r.host_id, epoch: r.epoch }]),
						);
						yield* store.write((tx, now) => {
							// invariant(specs/tla/teleport MissionMove.tla homeGate): the arbiter rows stay with this host while the project moves, so the move starts only once every thread move here has settled and been routed, and the marker written in the same transaction refuses new moves until the handover completes.
							if (!placementsSettledTx(tx, scope, placed))
								throw new HostCallError({
									code: "busy",
									message:
										"Thread moves are still settling at this home; move it once they finish.",
								});
							tx.run(
								"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=kv.revision+1,updated_ms=excluded.updated_ms",
								marker,
								canonicalJson(t),
								now,
							);
						});
						yield* armHomeMove(scope, q.expectEpoch, yield* Clock.currentTimeMillis);
					}
					const moved = yield* connection(scope, (db) =>
						Effect.gen(function* () {
							const state = yield* db.readQueryOnly((tx) =>
								tx.get<{ snapshot: string | null; state: string | null; sequence: number }>(
									"SELECT e.snapshot,m.state,e.sequence FROM home_move_exports e LEFT JOIN move_migrations m ON m.migration_id=e.id WHERE e.id=?",
									t.id,
								),
							);
							// invariant(AD-26/Move): the transfer carries the sequence the reservation froze, never one read before it, so home writes that land first are moved rather than refused
							const sequence = state?.snapshot
								? state.sequence
								: (yield* reserveHomeMove(db, {
										migrationId: t.id,
										expectedSourceHostId: self,
										expectedSourceEpoch: t.epoch,
										destinationHostId: t.to,
										moveKey: Buffer.from(t.key, "hex"),
										nowMs: yield* Clock.currentTimeMillis,
									})).sourceSeq;
							const frozen = { ...t, sequence };
							if (sequence !== t.sequence) yield* store.setKv(marker, frozen);
							if (state?.state !== "released") {
								const ack = yield* net.send(scope, t.to, "home-move-stage", frozen);
								if (ack.verified !== true) return yield* fenced();
								yield* checkpoint(scope, db, `move:${t.id}`, true);
								yield* missionPhase("after:home-stage", t.id);
							}
							const result = yield* releaseSourceHome(db, {
								migrationId: t.id,
								expectedEpoch: t.epoch,
								moveKey: Buffer.from(t.key, "hex"),
								nowMs: yield* Clock.currentTimeMillis,
							});
							yield* missionPhase("after:home-release", t.id);
							const ack = yield* net.send(scope, t.to, "home-move-adopt", {
								id: t.id,
								receipt: result.receipt,
							});
							if (ack.adoptedEpoch !== result.releasedEpoch) return yield* fenced();
							yield* store.setKv(marker, { ...frozen, done: true });
							yield* dropExport(db);
							return frozen;
						}),
					);
					return response(moved);
				}),
			)
			.pipe(Effect.mapError(failure));
	const expiryKey = (scope: string, epoch: number) => `home-move-deadline:${scope}:${epoch}`;
	const armHomeMove = (scope: string, epoch: number, updatedMs: number): Effect.Effect<void> =>
		scheduler === undefined
			? Effect.void
			: scheduler.setDeadline(
					expiryKey(scope, epoch),
					updatedMs + HOME_MOVE_DEADLINE_MS,
					() => expireHomeMove(scope, epoch),
					60_000,
				);
	// invariant(specs/tla/teleport MissionMove.tla homeExpiry): a pending home-move marker refuses every thread move in the project, so a move nobody finishes must not keep it forever. Before the source releases the home nothing has left it, so the reservation is aborted and the marker dropped; once released the handover can only go forward, so the home finishes it itself.
	const expireHomeMove = (scope: string, epoch: number): Effect.Effect<void, HostCallError> =>
		Effect.gen(function* () {
			const marker = homeMoveMarkerKey(scope, epoch);
			const next = yield* lock.withPermit(
				Effect.gen(function* () {
					const row = yield* store.read((tx) =>
						tx.get<{ value_json: string; updated_ms: number }>(
							"SELECT value_json, updated_ms FROM kv WHERE key=?",
							marker,
						),
					);
					if (row === undefined) return { _tag: "settled" as const };
					const value: unknown = JSON.parse(row.value_json);
					if (Schema.is(Schema.Struct({ done: Schema.Literal(true) }))(value))
						return { _tag: "settled" as const };
					const nowMs = yield* Clock.currentTimeMillis;
					if (row.updated_ms + HOME_MOVE_DEADLINE_MS > nowMs)
						return { _tag: "early" as const, updatedMs: row.updated_ms };
					const t = yield* decode(transfer, value);
					const state = yield* connection(scope, (db) =>
						db.readQueryOnly((tx) => ({
							mig: tx.get<{ state: string }>(
								"SELECT state FROM move_migrations WHERE migration_id=?",
								t.id,
							)?.state,
							previous: tx.get<{ previous: string | null }>(
								"SELECT previous FROM home_move_exports WHERE id=?",
								t.id,
							)?.previous,
						})),
					);
					if (state.mig === "released") return { _tag: "resume" as const, t };
					yield* connection(scope, (db) =>
						Effect.gen(function* () {
							if (state.mig === "reserved")
								yield* abortHomeMove(db, {
									migrationId: t.id,
									expectedEpoch: t.epoch,
									...(state.previous ? { restoreStatus: state.previous } : {}),
									nowMs,
								});
							yield* db.writeImmediate((tx) =>
								tx.run("DELETE FROM home_move_exports WHERE id=?", t.id),
							);
						}),
					);
					yield* store.write((tx) =>
						tx.run("DELETE FROM kv WHERE key=? AND value_json=?", marker, row.value_json),
					);
					yield* invalidate(scope);
					return { _tag: "abandoned" as const, id: t.id };
				}),
			);
			if (next._tag === "early") return yield* armHomeMove(scope, epoch, next.updatedMs);
			if (next._tag === "resume") {
				yield* move(
					{ projectId: scope, destination: next.t.to, expectEpoch: next.t.epoch },
					next.t.id,
				);
				yield* missionPhase("after:home-move-resumed", next.t.id);
			}
			if (next._tag === "abandoned") yield* missionPhase("after:home-move-abandoned", next.id);
		}).pipe(Effect.mapError(failure));
	const rearmHomeMoves = () =>
		store
			.read((tx) => pendingHomeMovesTx(tx))
			.pipe(
				Effect.mapError(failure),
				Effect.flatMap((pending) =>
					Effect.forEach(pending, (p) => armHomeMove(p.scope, p.epoch, p.updatedMs), {
						discard: true,
					}),
				),
			);
	const archive = (method: string, params: Record<string, unknown>, request: string) =>
		lock
			.withPermit(
				Effect.gen(function* () {
					const scope = yield* decode(scopeId, params.projectId);
					const backup = method.endsWith(".backup");
					const id = backup
						? yield* maintenanceId(scope, request)
						: yield* decode(UuidV7, params.backupId);
					const path =
						typeof params.archivePath === "string" && !backup
							? params.archivePath
							: join(exportsDir, scope, `${id}.sqlite`);
					const spaces = Effect.tryPromise({ try: () => spacesDigest(path), catch: failure });
					return yield* connection(scope, (db) =>
						Effect.gen(function* () {
							let current = yield* readHomeMeta(db);
							if (!current && !backup) {
								const cfg = yield* network().lookup(scope);
								const state = yield* decode(witnessState, yield* store.getKv(stateKey(scope)));
								const proof = state.latest;
								if (
									!proof ||
									cfg.homeHostId !== proof.issuer ||
									state.pending.length ||
									(state.claimed && state.claimed !== id)
								)
									return yield* fenced();
								const archived = yield* decode(
									backupProof,
									yield* store.getKv(`recovery_archive:${scope}:${id}`),
								);
								if (
									archived.id !== id ||
									archived.spaces !== (yield* spaces) ||
									archived.digest !==
										(yield* Effect.tryPromise({ try: () => archiveDigest(path), catch: failure }))
								)
									return yield* fenced();
								yield* store.write((tx, now) => {
									if (
										!tx.run(
											"UPDATE kv SET value_json=json_set(value_json,'$.claimed',?),revision=revision+1,updated_ms=? WHERE key=? AND value_json=?",
											id,
											now,
											stateKey(scope),
											canonicalJson(state),
										).changes
									)
										throw fenced();
								});
								yield* Effect.try({
									try: () => installDeletionCheckpoint(db.path, proof.checkpoint),
									catch: failure,
								});
								current = {
									id: scope,
									home_host_id: self,
									home_epoch: proof.epoch + 1,
									op_seq: proof.seq,
									status: "active",
								};
							}
							if (
								current?.id !== scope ||
								current.home_host_id !== self ||
								["moved", "migrating", "released", "deleted"].includes(current.status)
							)
								return yield* fenced();
							const home = current;
							if (backup) {
								if (params.witness !== undefined) {
									const witness = yield* decode(HostId, params.witness);
									const cfg = yield* network().lookup(scope);
									const old = yield* store.getKv(witnessKey(scope));
									if (!cfg.peers.some((p) => p.hostId === witness) || (old && old !== witness))
										return yield* fenced();
									yield* store.setKv(witnessKey(scope), witness);
								}
								const key = `home_backup:${scope}:${id}`;
								const previous = yield* store.getKv(key);
								if (previous)
									return yield* decode(
										Schema.Struct({ backupId: UuidV7, path: Schema.String, digest }),
										previous,
									);
								const written = yield* backupDatabase(db, path);
								const receipt = { backupId: id, path: written.backupPath, digest: written.digest };
								yield* checkpoint(scope, db, request, false, {
									id,
									digest: written.digest,
									spaces: yield* spaces,
								});
								yield* store.setKv(key, receipt);
								return receipt;
							}
							const restoreRoute = Effect.gen(function* () {
								const cfg = yield* network().lookup(scope);
								if (cfg.homeHostId !== self)
									yield* network().adopt(scope, cfg.homeHostId, {
										homeHostId: self,
										homeEpoch: home.home_epoch,
									});
							});
							const replay = yield* db.readQueryOnly((tx) =>
								tx.get<{ backup: string; sequence: number }>(
									"SELECT backup,sequence FROM home_restore_receipts WHERE request=?",
									request,
								),
							);
							if (replay) {
								if (replay.backup !== id)
									return yield* new HostCallError({
										code: "idempotency_conflict",
										message: "Restore request already selected another backup.",
									});
								yield* activateMemoryMirrors(db, scope, yield* Clock.currentTimeMillis);
								yield* restoreRoute;
								return { backupId: id, sequence: replay.sequence };
							}
							const target = db.path;
							yield* db.close;
							return yield* Effect.gen(function* () {
								const result = yield* restoreDatabaseWithJournal(target, path, {
									expectedProjectId: scope,
									currentHomeHostId: self,
									currentHomeEpoch: home.home_epoch,
									currentOpSeq: home.op_seq,
									nowMs: yield* Clock.currentTimeMillis,
									interruptBeforeSwap: true,
									receipt: { request, backup: id },
								});
								yield* missionPhase("after:home-restore-stage", request);
								yield* recoverPendingRestoreJournal(target);
								yield* Effect.scoped(
									Effect.gen(function* () {
										const restored = yield* Schema.is(AccountId)(scope)
											? openAccountDatabase(target)
											: openProjectDatabase(target);
										yield* activateMemoryMirrors(restored, scope, yield* Clock.currentTimeMillis);
									}),
								);
								yield* restoreRoute;
								return { backupId: id, sequence: result.mergedOpSeq };
							}).pipe(Effect.ensuring(invalidate(scope)));
						}),
					);
				}),
			)
			.pipe(Effect.mapError(failure));
	const receive = (action: string, params: Record<string, unknown>) =>
		lock
			.withPermit(
				Effect.gen(function* () {
					const m = yield* decode(
						Schema.Struct({
							projectId: scopeId,
							from: HostId,
							to: HostId,
							epoch: positive,
							sequence: Schema.Int,
							migrationId: Schema.String,
							bytes: positive,
							sha256: digest,
						}),
						params.manifest ?? params,
					);
					const id = yield* decode(UuidV7, m.migrationId.replace(/^mig_/u, ""));
					if (m.to !== self) return yield* fenced();
					const manifest = yield* network().send(m.projectId, m.from, "home-move-manifest", {
						id,
						epoch: m.epoch,
					});
					const t = yield* decode(transfer, manifest.transfer);
					if (
						t.sequence !== m.sequence ||
						manifest.bytes !== m.bytes ||
						manifest.sha256 !== m.sha256
					)
						return yield* fenced();
					if (action.endsWith(".stage")) {
						yield* handle(m.projectId, m.from, "home-move-stage", { ...t });
						return { offset: m.bytes, verified: true };
					}
					const proof = yield* network().send(m.projectId, m.from, "home-move-proof", {
						id,
						epoch: m.epoch,
					});
					yield* handle(m.projectId, m.from, "home-move-adopt", { id, receipt: proof.receipt });
					return {
						projectId: m.projectId,
						from: m.from,
						to: m.to,
						epoch: m.epoch,
						sequence: m.sequence,
						migrationId: m.migrationId,
						homeEpoch: m.epoch + 1,
					};
				}),
			)
			.pipe(Effect.mapError(failure));
	return { checkpoint, move, handle, archive, receive, rearmHomeMoves };
}
