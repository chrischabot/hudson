import { existsSync } from "node:fs";
import { lstat, readdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CatalogueServiceApi } from "@hudson/inference/catalogue";
import { advanceMissionPlacement } from "@hudson/project/mission-routing";
import { ArbiterOpSchema, type ArbiterState } from "@hudson/protocol/arbiter";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { base64UrlDecode, base64UrlEncode } from "@hudson/protocol/crypto";
import { ModelSelectionRequestSchema } from "@hudson/protocol/harness-models";
import { AccountId, HostId, ProjectId, ThreadId, UuidV7 } from "@hudson/protocol/ids";
import type { PlacementState } from "@hudson/store/errors";
import {
	type ContainerMemberDescriptor,
	makeMoveExportService,
	OWNER_DIRECT_MAX_TOTAL_BYTES,
} from "@hudson/store/export";
import { atomicPublishSync, ensurePrivateDirectorySync, syncDirectorySync } from "@hudson/store/fs";
import { openThreadJournal } from "@hudson/store/journal";
import { makeRecoveryService } from "@hudson/store/recovery";
import type { ThreadInitMeta } from "@hudson/store/schema-v1";
import type { SqliteConnection } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { mapStoreErr } from "./call-support.ts";
import { revokeToolsTokensForThreadTx } from "./environments.ts";
import { HostCallError, HostStoreError } from "./errors.ts";
import { digestSoleFile } from "./file-digest.ts";
import type { HostIdentityRecord } from "./identity.ts";
import type { HostLayout } from "./layout.ts";
import { installMissionCarry, MissionCarry, takeMissionCarry } from "./mission-carry.ts";
import { contractSelection, resolveMovePin } from "./mission-model.ts";
import type { makeMissionNetwork } from "./mission-peer.ts";
import { missionPhase } from "./mission-phase.ts";
import {
	canPull,
	type MissionMoveHooks,
	MOVE_BLOCK_BYTES,
	MoveR2Parts,
	makeMoveParts,
} from "./move-parts.ts";
import {
	applyPlacementArbiterOpTx,
	homeMovePendingTx,
	listPlacementArbitersTx,
	pendingPlacementArbiterDeadline,
	placementArbiterKey,
	readPlacementArbiterTx,
	TELEPORT_MOVE_DEADLINE_MS,
	viewPlacementArbiter,
} from "./placement-arbiter.ts";
import type { HostStoreWorkerService } from "./store.ts";

const positive = Schema.Int.check(Schema.isGreaterThan(0));
const hash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const headerSchema = Schema.Struct({
	id: UuidV7,
	project: Schema.Union([AccountId, ProjectId]),
	thread: ThreadId,
	source: HostId,
	target: HostId,
	epoch: positive,
	dbDigest: hash,
	manifest: hash,
	size: positive.check(Schema.isLessThanOrEqualTo(OWNER_DIRECT_MAX_TOTAL_BYTES)),
	r2: Schema.optionalKey(MoveR2Parts),
});
type Header = typeof headerSchema.Type;
type Network = Effect.Success<ReturnType<typeof makeMissionNetwork>>;
const fail = (code: HostCallError["code"], message: string) => new HostCallError({ code, message });
const invalid = () => fail("invalid", "Invalid mission transfer.");
const fenced = () => fail("fenced", "Mission transfer lost its placement or reservation.");
const storage = (e: unknown): HostCallError => {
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
	return fail("unavailable", e instanceof Error ? e.message : "Mission transfer is unavailable.");
};
const io = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: storage });
const decode = <S extends Schema.Top & { DecodingServices: never }>(s: S, v: unknown) =>
	Schema.decodeUnknownEffect(s)(v).pipe(Effect.mapError(invalid));
const parseHeader = (json: string) => Schema.decodeUnknownSync(headerSchema)(JSON.parse(json));
const arbiterReply = Schema.Struct({
	outcome: Schema.Literals(["Applied", "Replayed", "Rejected"]),
	code: Schema.NullOr(Schema.String),
	state: Schema.NullOr(Schema.Literals(["settled", "migrating", "stored"])),
	hostId: Schema.NullOr(Schema.String),
	epoch: Schema.Int,
	holds: Schema.Boolean,
	activationPending: Schema.Boolean,
	cancelled: Schema.Boolean,
	projected: Schema.Boolean,
});
type ArbiterReply = typeof arbiterReply.Type;
const arbiterOps: ReadonlySet<string> = new Set([
	"Preflight",
	"Begin",
	"QuiesceCarry",
	"Snapshot",
	"Transfer",
	"Verify",
	"MarkReleasing",
	"Commit",
	"Activate",
	"CleanUp",
	"Observe",
	"Cancel",
]);
const refused = (r: ArbiterReply) =>
	fail("fenced", `The placement arbiter refused the move (${r.code ?? "unknown"}).`);
const homeMoving: ArbiterReply = {
	outcome: "Rejected",
	code: "home_moving",
	state: null,
	hostId: null,
	epoch: 0,
	holds: false,
	activationPending: false,
	cancelled: false,
	projected: false,
};
const readCarry = (path: string) =>
	io(async () => Schema.decodeUnknownSync(MissionCarry)(JSON.parse(await readFile(path, "utf8"))));
interface Move {
	id: string;
	project: string;
	thread: string;
	source: string;
	target: string;
	epoch: number;
	header: string | null;
	state: string;
	exclusions: string;
}
async function workspaceMembers(root: string, excluded: readonly string[]) {
	const members: ContainerMemberDescriptor[] = [];
	const paths = new Map<string, string>();
	const walk = async (rel: string) => {
		const path = join(root, rel);
		const st = await lstat(path);
		if (
			st.isSymbolicLink() ||
			excluded.some((p) => rel === `workspace/${p}` || rel.startsWith(`workspace/${p}/`))
		)
			return;
		if (st.isDirectory()) {
			for (const name of (await readdir(path)).sort()) await walk(`${rel}/${name}`);
			return;
		}
		const file = await digestSoleFile(path);
		if (!file) return;
		members.push({ name: rel, ...file });
		paths.set(rel, path);
	};
	if (existsSync(join(root, "workspace"))) await walk("workspace");
	return { members, paths };
}
export function makeMissionMoves(
	store: HostStoreWorkerService,
	layout: HostLayout,
	identity: HostIdentityRecord,
	version: string,
	net: () => Network,
	catalogue: CatalogueServiceApi,
	unload: (thread: string) => Effect.Effect<void, HostCallError>,
	homeDb: <A, E>(
		scope: string,
		work: (db: SqliteConnection) => Effect.Effect<A, E>,
	) => Effect.Effect<A, E | HostCallError>,
	hooks: MissionMoveHooks = {},
) {
	const { onMoveWake: onWake, onMissionWake, onDeliveryWake, scheduler } = hooks;
	const parts = makeMoveParts(hooks.edge, identity.x25519PrivateKey);
	const sourceLock = Semaphore.makeUnsafe(1);
	const armLock = Semaphore.makeUnsafe(1);
	const receiveLock = Semaphore.makeUnsafe(1);
	const files = makeMoveExportService();
	const recovery = makeRecoveryService();
	const self = identity.hostId;
	const spool = (id: string) => join(layout.movesDir, id);
	const dropSpool = (id: string) => io(() => rm(spool(id), { recursive: true, force: true }));
	const journal = (
		directory: string,
		id: string,
		epoch: number,
		states: readonly PlacementState[],
		init?: ThreadInitMeta,
	) =>
		openThreadJournal({
			...(init ? { init } : {}),
			directory,
			runner: { hostId: self, runnerVersion: version, runnerInstanceId: `move:${id}` },
			expectedPlacementEpoch: epoch,
			allowedPlacementStates: states,
		});
	const quiesced = (connection: SqliteConnection, message: string) =>
		Effect.gen(function* () {
			const jobs = yield* files.collectQuiesceInventory(connection);
			if (jobs.leftBehindCommands.length || jobs.runningTasks.length)
				return yield* fail("busy", message);
			return jobs;
		});
	const located = (project: string, body: Record<string, unknown>) =>
		Effect.gen(function* () {
			const cfg = yield* net().lookup(project);
			return (yield* net().send(project, cfg.homeHostId, "location", body)).current === true;
		});
	const seeded = (project: string, thread: string, epoch: number) =>
		Effect.gen(function* () {
			const cfg = yield* net().lookup(project);
			return (
				(yield* net().send(project, cfg.homeHostId, "move-seed", { thread, epoch })).current ===
				true
			);
		});
	const seed = (project: string, source: string, body: Record<string, unknown>) =>
		Effect.gen(function* () {
			const req = yield* decode(Schema.Struct({ thread: ThreadId, epoch: positive }), body);
			if ((yield* net().lookup(project)).homeHostId !== self) return yield* fenced();
			const current = yield* homeDb(project, (db) =>
				db.writeImmediate((tx) => {
					if (
						!tx.get(
							Schema.is(AccountId)(project)
								? "SELECT 1 FROM account_meta WHERE chief_host_id=?"
								: "SELECT 1 FROM project_meta WHERE home_host_id=? AND status NOT IN ('migrating','released','moved','deleted')",
							self,
						)
					)
						return false;
					tx.run(
						"INSERT INTO mission_placements(thread_id,host_id,epoch) VALUES(?,?,?) ON CONFLICT(thread_id) DO NOTHING",
						req.thread,
						source,
						req.epoch,
					);
					return !!tx.get(
						"SELECT 1 FROM mission_placements WHERE thread_id=? AND host_id=? AND epoch=?",
						req.thread,
						source,
						req.epoch,
					);
				}),
			);
			return { current };
		});
	const row = (id: string) =>
		store
			.read((tx) => tx.get<Move>("SELECT * FROM host_mission_moves WHERE id=?", id))
			.pipe(Effect.mapError(storage));
	const placedAt = (project: string, thread: string) =>
		homeDb(project, (db) =>
			db.readQueryOnly((tx) =>
				tx.get<{ host_id: string; epoch: number }>(
					"SELECT host_id,epoch FROM mission_placements WHERE thread_id=?",
					thread,
				),
			),
		).pipe(Effect.mapError(storage));
	const projectPlacement = (project: string, thread: string, state: ArbiterState) =>
		Effect.gen(function* () {
			const r = state.row;
			if (r?.state !== "settled" || r.activation !== undefined) return false;
			const placed = yield* placedAt(project, thread);
			if (!placed) return false;
			if (placed.host_id === r.hostId && placed.epoch === r.epoch) return true;
			// invariant(specs/tla/teleport MissionMove.tla): mission routing is a projection of the arbiter row and only ever follows one arbiter-decided step, E to E+1 from the recorded owner, so it can never name a host the arbiter did not settle on.
			if (
				placed.epoch !== r.epoch - 1 ||
				(placed.host_id !== r.hostId && placed.host_id !== r.completedMigration?.sourceHostId)
			)
				return false;
			return yield* homeDb(project, (db) =>
				advanceMissionPlacement(db, thread, placed.host_id, placed.epoch, r.hostId, self),
			).pipe(Effect.mapError(storage));
		});
	const arbitrate = (project: string, source: string, body: Record<string, unknown>) =>
		Effect.gen(function* () {
			if ((yield* net().lookup(project)).homeHostId !== self) return yield* fenced();
			if (typeof body._tag !== "string" || !arbiterOps.has(body._tag)) return yield* invalid();
			const nowMs = yield* Clock.currentTimeMillis;
			const op = yield* decode(ArbiterOpSchema, {
				...body,
				...(body._tag === "Preflight" || body._tag === "Begin"
					? { deadlineMs: nowMs + TELEPORT_MOVE_DEADLINE_MS }
					: {}),
				accountId: project,
				caller: { kind: "host", hostId: source },
				nowMs,
			});
			const migId = "migId" in op ? op.migId : "";
			const placed = yield* placedAt(project, op.threadId);
			const res = yield* store
				.write((tx) =>
					// invariant(specs/tla/teleport MissionMove.tla homeGate): no move starts while this home is handing the project to another host, so the new home never seeds a row behind a move the old home was arbitrating.
					(op._tag === "Preflight" || op._tag === "Begin") && homeMovePendingTx(tx, project)
						? null
						: applyPlacementArbiterOpTx(
								tx,
								placementArbiterKey(project, op.threadId),
								placed
									? {
											accountId: project,
											threadId: op.threadId,
											hostId: placed.host_id,
											epoch: placed.epoch,
										}
									: undefined,
								op,
								nowMs,
							),
				)
				.pipe(Effect.mapError(storage));
			if (res === null) return homeMoving;
			if (!res) return yield* fenced();
			yield* armDeadline(project, op.threadId);
			const projected = yield* projectPlacement(project, op.threadId, res.state);
			return { ...viewPlacementArbiter(res, migId), projected };
		});
	const deadlineKey = (project: string, thread: string) =>
		`placement-deadline:${project}:${thread}`;
	const armDeadline = (project: string, thread: string): Effect.Effect<void, HostCallError> =>
		scheduler === undefined
			? Effect.void
			: armLock.withPermit(
					Effect.gen(function* () {
						const state = yield* store
							.read((tx) => readPlacementArbiterTx(tx, placementArbiterKey(project, thread)))
							.pipe(Effect.mapError(storage));
						const due = state === undefined ? undefined : pendingPlacementArbiterDeadline(state);
						if (due === undefined) {
							yield* scheduler.cancelDeadline(deadlineKey(project, thread));
							return;
						}
						yield* scheduler.setDeadline(
							deadlineKey(project, thread),
							due.dueAtMs,
							() => fireDeadline(project, thread),
							5_000,
						);
					}),
				);
	const fireDeadline = (project: string, thread: string): Effect.Effect<void, HostCallError> =>
		Effect.gen(function* () {
			const home = yield* Effect.result(net().lookup(project));
			if (home._tag === "Failure" || home.success.homeHostId !== self) return;
			const nowMs = yield* Clock.currentTimeMillis;
			const key = placementArbiterKey(project, thread);
			const fired = yield* store
				.write((tx) => {
					const state = readPlacementArbiterTx(tx, key);
					const due = state === undefined ? undefined : pendingPlacementArbiterDeadline(state);
					if (state === undefined || due === undefined || due.dueAtMs > nowMs)
						return { outcome: "early" as const };
					const res = applyPlacementArbiterOpTx(
						tx,
						key,
						undefined,
						{
							_tag: "Deadline",
							accountId: state.accountId,
							threadId: thread,
							requestId: `${due.migId}:deadline:${due.stage}`,
							caller: { kind: "timer" },
							nowMs,
							migId: due.migId,
							expectedEpoch: due.expectedEpoch,
							stage: due.stage,
						},
						nowMs,
					);
					return res?._tag === "Applied"
						? { outcome: "applied" as const, state: res.state, migId: due.migId }
						: { outcome: "refused" as const };
				})
				.pipe(Effect.mapError(storage));
			if (fired.outcome === "refused") return;
			if (fired.outcome === "applied") {
				yield* projectPlacement(project, thread, fired.state).pipe(Effect.ignore);
				yield* missionPhase("after:move-deadline", fired.migId);
			}
			yield* armDeadline(project, thread);
		});
	const rearmDeadlines = () =>
		store
			.read((tx) =>
				listPlacementArbitersTx(tx).flatMap(({ key, state }) =>
					key === placementArbiterKey(state.accountId, state.threadId) &&
					pendingPlacementArbiterDeadline(state) !== undefined
						? [state]
						: [],
				),
			)
			.pipe(
				Effect.mapError(storage),
				Effect.flatMap((states) =>
					Effect.forEach(states, (state) => armDeadline(state.accountId, state.threadId), {
						discard: true,
					}),
				),
			);
	const arbiter = (project: string, op: Record<string, unknown>) =>
		Effect.gen(function* () {
			const cfg = yield* net().lookup(project);
			return yield* decode(
				arbiterReply,
				yield* net().send(project, cfg.homeHostId, "move-arbiter", op),
			);
		});
	const decided = (project: string, op: Record<string, unknown>) =>
		arbiter(project, op).pipe(
			Effect.flatMap((r) =>
				r.outcome === "Rejected" ? Effect.fail(refused(r)) : Effect.succeed(r),
			),
		);
	const settle = (project: string, source: string, body: Record<string, unknown>) =>
		Effect.gen(function* () {
			const req = yield* decode(
				Schema.Struct({
					id: UuidV7,
					threadId: ThreadId,
					epoch: positive,
					from: HostId,
					manifest: hash,
				}),
				body,
			);
			const r = yield* arbitrate(project, source, {
				_tag: "Activate",
				threadId: req.threadId,
				requestId: `${req.id}:m7`,
				migId: req.id,
				expectedEpoch: req.epoch + 1,
				activationHeadSeq: 0,
			});
			// invariant(specs/tla/teleport MissionMove.tla reseededRow): a row on this destination at E+1 with no obligation left was activated for this move before a home that moved since seeded it from routing, so the destination settles without the receipt the old home kept.
			const activated =
				r.outcome !== "Rejected" ||
				(r.state === "settled" &&
					r.hostId === source &&
					r.epoch === req.epoch + 1 &&
					!r.activationPending);
			return { accepted: activated && r.projected };
		}).pipe(Effect.mapError(storage));
	const startMove = (m: Pick<Move, "id" | "project" | "thread" | "target" | "epoch">) =>
		arbiter(m.project, {
			_tag: "Begin",
			threadId: m.thread,
			requestId: `${m.id}:m1`,
			migId: m.id,
			sourceHostId: self,
			destinationHostId: m.target,
			expectedEpoch: m.epoch,
		});
	const begin = (raw: Record<string, unknown>, owner: boolean) =>
		Effect.gen(function* () {
			const thread = raw.threadId;
			if (typeof thread !== "string") return null;
			const t = yield* store
				.read((tx) =>
					tx.get<{
						project_id: string;
						directory_path: string;
						placement_epoch: number;
						assigned: number;
					}>(
						`SELECT coalesce(t.project_id,t.account_id) AS project_id,t.directory_path,t.placement_epoch,
							EXISTS(SELECT 1 FROM host_mission_assignments a
								WHERE a.thread_id=t.thread_id AND a.project_id=coalesce(t.project_id,t.account_id)) AS assigned
						FROM threads t WHERE t.thread_id=? AND (assigned
							OR EXISTS(SELECT 1 FROM kv WHERE key='mission_network:'||coalesce(t.project_id,t.account_id)))`,
						thread,
					),
				)
				.pipe(Effect.mapError(storage));
			if (!t) return null;
			if (!owner) return yield* fail("forbidden", "Mission movement requires the local owner.");
			const req = yield* decode(
				Schema.Struct({
					threadId: ThreadId,
					destinationHostId: HostId,
					migrationId: UuidV7,
					excludedSecretPaths: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
				}),
				raw,
			);
			const cfg = yield* net().lookup(t.project_id);
			if (!cfg.peers.some((p) => p.hostId === req.destinationHostId)) return yield* fenced();
			const exclusions = canonicalJson([...new Set(req.excludedSecretPaths ?? [])].sort());
			if (!(yield* row(req.migrationId))) {
				if (!t.assigned && !(yield* seeded(t.project_id, thread, t.placement_epoch)))
					return yield* fenced();
				const contract = yield* store
					.read((tx) =>
						tx.get<{ contract_json: string }>(
							"SELECT contract_json FROM host_mission_assignments WHERE thread_id=? AND active=1 ORDER BY generation DESC LIMIT 1",
							thread,
						),
					)
					.pipe(Effect.mapError(storage));
				const admission = yield* net().send(t.project_id, req.destinationHostId, "move-preflight", {
					thread: req.threadId,
					epoch: t.placement_epoch,
					assigned: contract !== undefined,
					selection: contractSelection(contract?.contract_json),
				});
				if (typeof admission.model !== "string")
					return yield* admission.refusal === "model_not_found"
						? fail("incompatible", "Requested model family is unavailable at the destination.")
						: fail("unavailable", "Destination subscription catalogue is unavailable.");
				const reserved = yield* arbiter(t.project_id, {
					_tag: "Preflight",
					threadId: req.threadId,
					requestId: `${req.migrationId}:m0`,
					migId: req.migrationId,
					sourceHostId: self,
					destinationHostId: req.destinationHostId,
					expectedEpoch: t.placement_epoch,
				});
				if (reserved.outcome === "Rejected")
					return yield* reserved.code === "conflict"
						? fail("busy", "Another move of this thread holds the placement.")
						: reserved.code === "home_moving"
							? fail("busy", "The mission home is moving; move the thread once it has settled.")
							: refused(reserved);
				yield* missionPhase("after:move-preflight", req.migrationId);
			}
			return yield* store
				.write((tx, now) => {
					const old = tx.get<Move>("SELECT * FROM host_mission_moves WHERE id=?", req.migrationId);
					if (old) {
						if (
							old.thread !== req.threadId ||
							old.target !== req.destinationHostId ||
							old.source !== self ||
							old.exclusions !== exclusions
						)
							throw fenced();
						return { migrationId: old.id, phase: old.state };
					}
					if (
						!tx.run(
							"UPDATE threads SET placement_state='migrating_out',updated_ms=? WHERE thread_id=? AND host_id=? AND placement_epoch=? AND placement_state='here'",
							now,
							req.threadId,
							self,
							t.placement_epoch,
						).changes
					)
						throw fenced();
					revokeToolsTokensForThreadTx(tx, req.threadId);
					tx.run(
						"UPDATE placements SET state='migrating',migration_id=?,peer_host_id=?,updated_ms=? WHERE thread_id=?",
						req.migrationId,
						req.destinationHostId,
						now,
						req.threadId,
					);
					tx.run(
						"INSERT INTO host_mission_moves(id,project,thread,source,target,epoch,state,exclusions) VALUES(?,?,?,?,?,?,'preparing',?)",
						req.migrationId,
						t.project_id,
						req.threadId,
						self,
						req.destinationHostId,
						t.placement_epoch,
						exclusions,
					);
					return { migrationId: req.migrationId, phase: "preparing" };
				})
				.pipe(
					Effect.mapError(storage),
					Effect.tap((r) => missionPhase("after:move-intent", r.migrationId)),
					Effect.tap((r) =>
						r.phase === "preparing"
							? startMove({
									id: req.migrationId,
									project: t.project_id,
									thread: req.threadId,
									target: req.destinationHostId,
									epoch: t.placement_epoch,
								}).pipe(Effect.ignore)
							: Effect.void,
					),
					Effect.tap(() => Effect.sync(() => onWake?.())),
				);
		});
	const snapshot = (m: Move, path: string) =>
		Effect.gen(function* () {
			yield* unload(m.thread);
			const cfg = yield* net().lookup(m.project);
			const key = yield* net().send(m.project, m.target, "move-key", {});
			const recipient = base64UrlDecode(String(key.publicKey));
			const metadata = yield* Effect.scoped(
				Effect.gen(function* () {
					const initial = existsSync(join(path, "thread.sqlite"))
						? undefined
						: yield* store.read((tx) =>
								tx.get<ThreadInitMeta>(
									`SELECT t.thread_id AS threadId,t.account_id AS accountId,t.project_id AS projectId,
										t.host_id AS hostId,t.placement_epoch AS placementEpoch,t.kind,t.title,t.role,
										t.staff_id AS staffId,t.role AS compactionProfile,'{}' AS accessJson,
										t.created_ms AS createdMs,json_extract(k.value_json,'$.profileId') AS inferenceProfileId
									FROM threads t JOIN kv k ON k.key='runner_launch:'||t.thread_id
									WHERE t.thread_id=? AND t.placement_state='migrating_out' AND t.writer_epoch=0 AND t.placement_epoch=1
										AND json_type(k.value_json,'$.initialize')='object'
										AND NOT EXISTS(SELECT 1 FROM host_mission_assignments a WHERE a.thread_id=t.thread_id)`,
									m.thread,
								),
							);
					const j = yield* journal(path, m.id, m.epoch, ["active", "migrating"], initial);
					const jobs = yield* quiesced(j.connection, "Mission still has runnable work.");
					yield* recovery.persistSourceReservation({
						connection: j.connection,
						journal: j,
						hostId: self,
						placementEpoch: m.epoch,
						migrationId: m.id,
						peerHostId: m.target,
					});
					yield* j.finish;
					return { writerEpoch: j.writerEpoch, blobs: jobs.blobs };
				}),
			);
			const root = spool(m.id);
			yield* Effect.try({
				try: () => ensurePrivateDirectorySync(root, { recursive: true, stopAt: layout.home }),
				catch: storage,
			});
			yield* io(() => rm(join(root, "thread.sqlite"), { force: true }));
			const copy = yield* files.createColdCopy({
				databasePath: join(path, "thread.sqlite"),
				outputPath: join(root, "thread.sqlite"),
			});
			const carry = yield* store.read((tx) => takeMissionCarry(tx, m.thread, cfg.homeHostId));
			const bytes = new TextEncoder().encode(canonicalJson(carry));
			const carryPath = join(root, "mission.json");
			yield* Effect.try({ try: () => atomicPublishSync(carryPath, bytes, root), catch: storage });
			const work = yield* io(() => workspaceMembers(path, JSON.parse(m.exclusions)));
			const members: ContainerMemberDescriptor[] = [
				{ name: "thread.sqlite", kind: "database", bytes: copy.bytes, sha256: copy.sha256 },
				{ name: "mission.json", kind: "metadata", bytes: bytes.length, sha256: sha256Hex(bytes) },
				...work.members,
			];
			work.paths.set("thread.sqlite", copy.path);
			work.paths.set("mission.json", carryPath);
			for (const b of metadata.blobs) {
				if (!Schema.is(hash)(b.sha256)) return yield* invalid();
				const bucket = b.sha256.slice(0, 2);
				const name = `blobs/${bucket}/${b.sha256}`;
				work.paths.set(name, join(path, "blobs", bucket, b.sha256));
				members.push({ name, bytes: b.bytes, sha256: b.sha256, kind: "blob" });
			}
			const written = yield* files.writeSnapshotContainerFile(
				join(root, "move.snap"),
				{
					format: "hudson.snapshot-container/1",
					threadId: m.thread,
					placementEpoch: m.epoch,
					writerEpoch: metadata.writerEpoch,
					createdMs: yield* Clock.currentTimeMillis,
					members,
				},
				work.paths,
				{
					recipients: [
						{
							recipientId: m.target,
							publicKey: recipient,
							keyEpoch: 1,
							kem: "x25519",
						},
					],
					sourceSigner: {
						signerId: self,
						privateKey: identity.signingPrivateKey,
						algorithm: "ES256",
					},
				},
			);
			const r2 =
				key.pull === false
					? yield* parts.upload(m.id, join(root, "move.snap"), written.bytes, recipient)
					: undefined;
			const h = Schema.decodeUnknownSync(headerSchema)({
				...m,
				dbDigest: copy.sha256,
				manifest: written.manifestSha256,
				size: written.bytes,
				...(r2 ? { r2 } : {}),
			});
			yield* store.write((tx) =>
				tx.run(
					"UPDATE host_mission_moves SET header=?,state='sending' WHERE id=? AND state='preparing'",
					canonicalJson(h),
					m.id,
				),
			);
			yield* missionPhase("after:move-snapshot", m.id);
			return h;
		}).pipe(Effect.mapError(storage));
	const transfer = (project: string, source: string, h: Header) =>
		Effect.gen(function* () {
			const cfg = yield* net().lookup(project);
			const peer = cfg.peers.find((p) => p.hostId === source);
			if (!peer) return yield* fenced();
			const m = yield* row(h.id);
			if (m && (m.state === "cancelled" || m.header !== canonicalJson(h))) return yield* fenced();
			if (m && ["verified", "activated", "complete"].includes(m.state)) return { verified: true };
			yield* store.write((tx) => {
				const t = tx.get<{ placement_state: string; placement_epoch: number }>(
					"SELECT placement_state,placement_epoch FROM threads WHERE thread_id=?",
					h.thread,
				);
				if (t && (t.placement_state !== "moved" || t.placement_epoch > h.epoch)) throw fenced();
				tx.run(
					"INSERT INTO host_mission_moves(id,project,thread,source,target,epoch,state,exclusions,header) VALUES(?,?,?,?,?,?,'receiving','[]',?) ON CONFLICT(id) DO NOTHING",
					h.id,
					project,
					h.thread,
					source,
					self,
					h.epoch,
					canonicalJson(h),
				);
			});
			const root = spool(h.id);
			const snapshot = join(root, "incoming.snap");
			const stage = join(root, "verified");
			yield* Effect.try({
				try: () => {
					ensurePrivateDirectorySync(root, { recursive: true, stopAt: layout.home });
					ensurePrivateDirectorySync(stage, { recursive: true, stopAt: root });
				},
				catch: storage,
			});
			yield* parts.receive(snapshot, h, (at) =>
				net().send(project, source, "move-part", { id: h.id, at }),
			);
			yield* missionPhase("after:move-transfer", h.id);
			const extracted = yield* files.extractSnapshotContainerFile(snapshot, stage, {
				recipientKey: { recipientId: self, kem: "x25519", privateKey: identity.x25519PrivateKey },
				verifySourceSigner: { algorithm: "ES256", signerId: source, publicKey: peer.publicKey },
				requireSourceSignature: true,
			});
			if (
				extracted.manifestSha256 !== h.manifest ||
				extracted.manifest.threadId !== h.thread ||
				extracted.manifest.placementEpoch !== h.epoch
			)
				return yield* fenced();
			for (const member of extracted.manifest.members) {
				if (member.kind !== "blob") continue;
				const bucket = member.sha256.slice(0, 2);
				if (member.name !== `blobs/${bucket}/${member.sha256}`) return yield* invalid();
				const verified = yield* io(async () => {
					ensurePrivateDirectorySync(join(stage, "blobs"), { stopAt: stage });
					ensurePrivateDirectorySync(join(stage, "blobs", bucket), { stopAt: stage });
					return digestSoleFile(join(stage, member.name));
				});
				if (!verified) return yield* invalid();
				if (verified.sha256 !== member.sha256 || verified.bytes !== member.bytes)
					return yield* fenced();
			}
			yield* recovery.verifyStagedImport({
				databasePath: join(stage, "thread.sqlite"),
				expectedThreadId: h.thread,
				expectedSourceHostId: source,
				expectedSourcePlacementEpoch: h.epoch,
				expectedSnapshotDigest: h.dbDigest,
			});
			const carry = yield* readCarry(join(stage, "mission.json"));
			if (
				carry.threadId !== h.thread ||
				carry.projectId !== project ||
				carry.homeHostId !== cfg.homeHostId
			)
				return yield* fenced();
			if (
				!carry.assignments.length &&
				!(yield* located(project, {
					thread: h.thread,
					host: source,
					epoch: h.epoch,
					...(carry.role === "staff" && carry.staffId ? { staffId: carry.staffId } : {}),
				}))
			)
				return yield* fenced();
			const progress = {
				threadId: h.thread,
				migId: h.id,
				expectedEpoch: h.epoch,
				snapshotDigest: h.manifest,
			};
			yield* decided(project, {
				...progress,
				_tag: "Transfer",
				requestId: `${h.id}:m4`,
				route: h.r2 ? "r2_resumable" : "direct_daemon",
				bytesTransferred: h.size,
			});
			yield* decided(project, { ...progress, _tag: "Verify", requestId: `${h.id}:m5` });
			yield* store.write((tx) =>
				tx.run(
					"UPDATE host_mission_moves SET state='verified' WHERE id=? AND state='receiving'",
					h.id,
				),
			);
			yield* missionPhase("after:move-verify", h.id);
			return { verified: true };
		}).pipe(Effect.mapError(storage));
	const activate = (h: Header) =>
		Effect.gen(function* () {
			const cfg = yield* net().lookup(h.project);
			const m = yield* row(h.id);
			if (
				!m ||
				m.header !== canonicalJson(h) ||
				!["verified", "activated", "complete"].includes(m.state)
			)
				return yield* fenced();
			if (m.state === "complete") return { accepted: true };
			// invariant(specs/tla/teleport MissionMove.tla DSettle): only the source sends move-activate, and only once it has released the thread, so its signed, replay-checked request is the release proof and the destination never has to reach the source.
			const path = join(layout.threadsDir, h.thread, `e${h.epoch + 1}`);
			yield* io(async () => {
				ensurePrivateDirectorySync(dirname(path), { recursive: true, stopAt: layout.home });
				if (!existsSync(path)) {
					await rename(join(spool(h.id), "verified"), path);
					for (const dir of [dirname(path), spool(h.id)]) syncDirectorySync(dir);
				}
			});
			const carry = yield* readCarry(join(path, "mission.json"));
			const binding = carry.assignments
				.filter((b) => b.active)
				.sort((a, b) => b.generation - a.generation)[0];
			const pin = yield* resolveMovePin(catalogue, store, h.project, binding !== undefined, {
				threadId: h.thread,
				profileId: cfg.profileId,
				cacheLineage: h.thread,
				release: version,
				...contractSelection(binding?.contract_json),
			});
			const a = yield* recovery.activateImportedThread({
				directory: path,
				runner: { hostId: self, runnerVersion: version, runnerInstanceId: `move:${h.id}` },
				expectedThreadId: h.thread,
				sourceHostId: h.source,
				inferenceProfileId: cfg.profileId,
				targetPlacementEpoch: h.epoch + 1,
				migrationId: h.id,
				activationIntent: h.id,
				expectedSnapshotDigest: h.dbDigest,
			});
			yield* store.write((tx) =>
				tx.run(
					"UPDATE host_mission_moves SET state='activated' WHERE id=? AND state='verified'",
					h.id,
				),
			);
			yield* missionPhase("after:move-activate", h.id);
			const loc = yield* net().send(h.project, cfg.homeHostId, "move", {
				id: h.id,
				threadId: h.thread,
				epoch: h.epoch,
				from: h.source,
				manifest: h.manifest,
			});
			if (!loc.accepted) return yield* fenced();
			yield* missionPhase("after:move-settle", h.id);
			yield* store.write((tx, now) => {
				if (
					tx.get<{ state: string }>("SELECT state FROM host_mission_moves WHERE id=?", h.id)
						?.state === "complete"
				)
					return;
				tx.run(
					"INSERT INTO threads(thread_id,account_id,project_id,kind,lifecycle,title,role,staff_id,model_id,directory_path,placement_epoch,writer_epoch,host_id,active_conversation_id,created_ms,updated_ms) VALUES(?,?,?,?,'active',?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET staff_id=excluded.staff_id,placement_state='here',moved_to_host_id=NULL,model_id=excluded.model_id,directory_path=excluded.directory_path,placement_epoch=excluded.placement_epoch,writer_epoch=excluded.writer_epoch,updated_ms=excluded.updated_ms WHERE placement_state='moved' AND placement_epoch<excluded.placement_epoch",
					h.thread,
					h.project,
					Schema.is(AccountId)(h.project) ? null : h.project,
					carry.kind,
					carry.title,
					carry.role,
					carry.staffId ??
						carry.assignments
							.map((a) => JSON.parse(a.contract_json).standingSeat?.id)
							.find(Boolean) ??
						null,
					pin.modelSlug,
					path,
					h.epoch + 1,
					a.writerEpoch,
					self,
					carry.activeConversation,
					now,
					now,
				);
				tx.run(
					"INSERT INTO placements(thread_id,account_id,host_id,placement_epoch,writer_epoch,state,updated_ms) VALUES(?,?,?,?,?,'settled',?) ON CONFLICT(thread_id) DO UPDATE SET host_id=excluded.host_id,placement_epoch=excluded.placement_epoch,writer_epoch=excluded.writer_epoch,state='settled',migration_id=NULL,peer_host_id=NULL,updated_ms=excluded.updated_ms",
					h.thread,
					h.project,
					self,
					h.epoch + 1,
					a.writerEpoch,
					now,
				);
				tx.run(
					"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=revision+1,updated_ms=excluded.updated_ms",
					`runner_launch:${h.thread}`,
					canonicalJson({ profileId: cfg.profileId, thinkingLevel: pin.reasoningEffort }),
					now,
				);
				installMissionCarry(tx, carry, h.epoch + 1, now);
				tx.run("UPDATE host_mission_moves SET state='complete',last_error=NULL WHERE id=?", h.id);
			});
			if (carry.terminals.length > 0 || carry.reports.length > 0) onMissionWake?.();
			if (carry.pending.length > 0) onDeliveryWake?.();
			yield* missionPhase("after:move-complete", h.id);
			yield* dropSpool(h.id);
			return { accepted: true };
		}).pipe(Effect.mapError(storage));
	const restoreSource = (m: Move, directory: string, epoch: number) =>
		Effect.scoped(
			Effect.gen(function* () {
				const j = yield* journal(directory, m.id, m.epoch, ["active", "migrating"]).pipe(
					Effect.catch((e) =>
						epoch > m.epoch ? journal(directory, m.id, epoch, ["active"]) : Effect.fail(e),
					),
				);
				yield* store.write((tx) =>
					tx.run("UPDATE host_mission_moves SET state='cancelling' WHERE id=?", m.id),
				);
				onWake?.();
				const reserved = j.placementState() === "migrating";
				if (reserved || j.placementEpoch() < epoch) {
					const result = yield* j.commitBatch(
						[
							{
								_tag: "UpdateMeta",
								...(reserved
									? {
											placementState: "active" as const,
											cancelReservation: { migrationId: m.id, peerHostId: m.target },
											migrationId: null,
											peerHostId: null,
										}
									: {}),
								...(j.placementEpoch() < epoch ? { placementEpoch: epoch } : {}),
								updatedMs: yield* Clock.currentTimeMillis,
							},
						],
						() => undefined,
					);
					if (result._tag !== "Committed") return yield* fenced();
				}
				yield* j.finish;
			}),
		);
	const cancelledEpoch = (m: Move, r: ArbiterReply): number | null => {
		if (
			r.code === "release_committed" ||
			r.state !== "settled" ||
			r.hostId !== self ||
			r.activationPending ||
			r.holds
		)
			return null;
		// invariant(specs/tla/teleport MissionMove.tla): a cancelled reservation keeps E, but a move the arbiter had begun returns to the source only at E+1, so a destination still holding the E snapshot can never be confused with the restored owner.
		// invariant(specs/tla/teleport MissionMove.tla reseededCancel): the row reaches this host at E+1 only by cancelling this begun move, since the thread stays migrating_out here until it returns, so a home that moved since and seeded the row from routing restores it at E+1 without remembering the cancellation.
		if (r.epoch === m.epoch + 1) return m.epoch + 1;
		return r.epoch === m.epoch ? m.epoch : null;
	};
	const givenBack = (m: Move, r: ArbiterReply) =>
		cancelledEpoch(m, r) !== null && (r.cancelled || r.epoch === m.epoch + 1);
	const cancel = (migration: string | undefined, thread: string | undefined, owner: boolean) =>
		sourceLock
			.withPermit(
				Effect.gen(function* () {
					const m = yield* store.read((tx) =>
						tx.get<Move>(
							"SELECT * FROM host_mission_moves WHERE source=? AND ((? IS NOT NULL AND id=?) OR (? IS NULL AND thread=?)) ORDER BY rowid DESC LIMIT 1",
							self,
							migration ?? null,
							migration?.replace(/^mig_/u, "") ?? null,
							migration ?? null,
							thread ?? null,
						),
					);
					if (!m) return null;
					if (!owner || (thread && thread !== m.thread)) return yield* fenced();
					if (!["preparing", "sending", "cancelling", "cancelled"].includes(m.state))
						return yield* fenced();
					if (m.state !== "cancelled") {
						const t = yield* store.read((tx) =>
							tx.get<{ directory_path: string }>(
								"SELECT directory_path FROM threads WHERE thread_id=? AND placement_state='migrating_out' AND placement_epoch=?",
								m.thread,
								m.epoch,
							),
						);
						if (!t) return yield* fenced();
						const decision = yield* arbiter(m.project, {
							_tag: "Cancel",
							threadId: m.thread,
							requestId: `${m.id}:cancel`,
							migId: m.id,
							expectedEpoch: m.epoch,
							reason: "cancelled",
						});
						const epoch = cancelledEpoch(m, decision);
						if (epoch === null) return yield* refused(decision);
						if (epoch > m.epoch && !decision.projected)
							return yield* fail(
								"unavailable",
								"Waiting for the mission home to record the cancelled move.",
							);
						const home = (yield* net().lookup(m.project)).homeHostId;
						if (existsSync(join(t.directory_path, "thread.sqlite")))
							yield* restoreSource(m, t.directory_path, epoch);
						yield* store.write((tx, now) => {
							if (epoch > m.epoch)
								installMissionCarry(tx, takeMissionCarry(tx, m.thread, home), epoch, now);
							tx.run(
								"UPDATE host_mission_moves SET state='cancelled',last_error='notify_target' WHERE id=?",
								m.id,
							);
							tx.run(
								"UPDATE threads SET placement_state='here',placement_epoch=?,updated_ms=? WHERE thread_id=? AND placement_epoch=?",
								epoch,
								now,
								m.thread,
								m.epoch,
							);
							tx.run(
								"UPDATE placements SET state='settled',placement_epoch=?,migration_id=NULL,peer_host_id=NULL,updated_ms=? WHERE thread_id=? AND migration_id=?",
								epoch,
								now,
								m.thread,
								m.id,
							);
						});
						onWake?.();
						onMissionWake?.();
						onDeliveryWake?.();
						yield* parts.dispose(m.header ? parseHeader(m.header).r2 : undefined);
						yield* dropSpool(m.id);
					}
					return { ok: true, migrationId: m.id, threadId: m.thread, phase: "aborted" };
				}),
			)
			.pipe(Effect.mapError(storage));
	const releaseSource = (m: Move, directory: string, h: Header) =>
		sourceLock.withPermit(
			Effect.gen(function* () {
				if ((yield* row(m.id))?.state !== "sending") return yield* fenced();
				const handover = {
					threadId: m.thread,
					migId: m.id,
					expectedEpoch: m.epoch,
					snapshotDigest: h.manifest,
				};
				yield* decided(m.project, { ...handover, _tag: "MarkReleasing", requestId: `${m.id}:m6` });
				yield* Effect.scoped(
					Effect.gen(function* () {
						const j = yield* journal(directory, m.id, m.epoch, ["migrating", "released"]);
						yield* recovery.releaseOwnedPlacement({
							connection: j.connection,
							journal: j,
							hostId: self,
							placementEpoch: m.epoch,
							migrationId: m.id,
							expectedSnapshotDigest: h.dbDigest,
							peerHostId: m.target,
						});
						yield* j.finish;
					}),
				);
				yield* decided(m.project, {
					...handover,
					_tag: "Commit",
					requestId: `${m.id}:m6c`,
					verifiedByHostId: m.target,
				});
				yield* store.write((tx, now) => {
					tx.run("UPDATE host_mission_moves SET state='released' WHERE id=?", m.id);
					tx.run(
						"UPDATE threads SET placement_state='released',updated_ms=? WHERE thread_id=? AND placement_epoch=?",
						now,
						m.thread,
						m.epoch,
					);
					tx.run(
						"UPDATE placements SET state='released',snapshot_digest=?,updated_ms=? WHERE thread_id=?",
						h.dbDigest,
						now,
						m.thread,
					);
				});
			}),
		);
	const advance = (m: Move) =>
		Effect.gen(function* () {
			if (m.state === "cancelling") {
				yield* cancel(m.id, m.thread, true);
				return;
			}
			if (m.state === "cancelled") {
				yield* net().send(m.project, m.target, "move-cancel", {
					id: m.id,
					thread: m.thread,
					epoch: m.epoch,
				});
				yield* store.write((tx) =>
					tx.run(
						"UPDATE host_mission_moves SET last_error=NULL WHERE id=? AND state='cancelled'",
						m.id,
					),
				);
				return;
			}
			const t = yield* store.read((tx) =>
				tx.get<{ directory_path: string }>(
					"SELECT directory_path FROM threads WHERE thread_id=?",
					m.thread,
				),
			);
			if (!t) return yield* fenced();
			if (m.state === "preparing" || m.state === "sending") {
				const begun = yield* startMove(m);
				// invariant(specs/tla/teleport MissionMove.tla deadlineRecovery): the home's deadline timer can cancel a move the source still believes is sending, so the source re-reads the arbiter before each step and restores the thread once the home has given it back.
				if ((m.state === "preparing" && begun.outcome === "Rejected") || givenBack(m, begun)) {
					yield* cancel(m.id, m.thread, true);
					return;
				}
			}
			const h = m.header
				? parseHeader(m.header)
				: yield* sourceLock.withPermit(
						Effect.gen(function* () {
							if ((yield* row(m.id))?.state !== "preparing") return yield* fenced();
							return yield* snapshot(m, t.directory_path);
						}),
					);
			if (m.state !== "released") {
				const step = { threadId: m.thread, migId: m.id, expectedEpoch: m.epoch };
				yield* decided(m.project, {
					...step,
					_tag: "QuiesceCarry",
					requestId: `${m.id}:m2`,
					watermarkSeq: 0,
					carryDigest: h.dbDigest,
				});
				yield* decided(m.project, {
					...step,
					_tag: "Snapshot",
					requestId: `${m.id}:m3`,
					snapshotDigest: h.manifest,
				});
				const ack = yield* net().send(m.project, m.target, "move-stage", { ...h });
				if (!ack.verified) return yield* fenced();
				yield* missionPhase("after:thread-move-stage", m.id);
				yield* releaseSource(m, t.directory_path, h);
				yield* missionPhase("after:move-release", m.id);
			}
			const ack = yield* net().send(m.project, m.target, "move-activate", { ...h });
			if (!ack.accepted) return yield* fenced();
			const settled = { threadId: m.thread, migId: m.id, expectedEpoch: m.epoch + 1 };
			yield* arbiter(m.project, {
				...settled,
				_tag: "CleanUp",
				requestId: `${m.id}:m8`,
				sourceHostId: self,
				drainedRows: 0,
			}).pipe(Effect.ignore);
			yield* arbiter(m.project, { ...settled, _tag: "Observe", requestId: `${m.id}:m9` }).pipe(
				Effect.ignore,
			);
			yield* store.write((tx, now) => {
				tx.run(
					"UPDATE threads SET placement_state='moved',moved_to_host_id=?,updated_ms=? WHERE thread_id=? AND placement_epoch=?",
					m.target,
					now,
					m.thread,
					m.epoch,
				);
				revokeToolsTokensForThreadTx(tx, m.thread);
				tx.run("UPDATE placements SET state='moved',updated_ms=? WHERE thread_id=?", now, m.thread);
				tx.run("UPDATE host_mission_moves SET state='complete',last_error=NULL WHERE id=?", m.id);
			});
			yield* missionPhase("after:move-tombstone", m.id);
			yield* parts.dispose(h.r2);
			yield* dropSpool(m.id);
		}).pipe(Effect.mapError(storage));
	const tick = () =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const hasDue = yield* store.read(
				(tx) =>
					tx.get(
						"SELECT 1 FROM host_mission_moves WHERE source=? AND (state IN ('preparing','sending','released','cancelling') OR (state='cancelled' AND last_error IS NOT NULL)) AND due_ms<=? LIMIT 1",
						self,
						now,
					) !== undefined,
			);
			if (!hasDue) return;
			const records = yield* store.write((tx) => {
				const rows = tx.all<Move>(
					"SELECT * FROM host_mission_moves WHERE source=? AND (state IN ('preparing','sending','released','cancelling') OR (state='cancelled' AND last_error IS NOT NULL)) AND due_ms<=? ORDER BY due_ms LIMIT 4",
					self,
					now,
				);
				for (const r of rows)
					tx.run("UPDATE host_mission_moves SET due_ms=? WHERE id=?", now + 1000, r.id);
				return rows;
			});
			for (const m of records)
				yield* advance(m).pipe(
					Effect.catch((e) =>
						store.write((tx) =>
							tx.run(
								"UPDATE host_mission_moves SET last_error=? WHERE id=?",
								e.message.slice(0, 256),
								m.id,
							),
						),
					),
				);
		});
	const nextDueMs = () =>
		store.read(
			(tx) =>
				tx.get<{ readonly due: number | null }>(
					"SELECT MIN(due_ms) AS due FROM host_mission_moves WHERE source=? AND (state IN ('preparing','sending','released','cancelling') OR (state='cancelled' AND last_error IS NOT NULL))",
					self,
				)?.due ?? null,
		);
	const preflight = (project: string, source: string, body: Record<string, unknown>) =>
		Effect.gen(function* () {
			const req = yield* decode(
				Schema.Struct({
					thread: ThreadId,
					epoch: positive,
					assigned: Schema.Boolean,
					selection: ModelSelectionRequestSchema,
				}),
				body,
			);
			if (!(yield* located(project, { thread: req.thread, host: source, epoch: req.epoch })))
				return yield* fenced();
			const pin = yield* Effect.result(
				resolveMovePin(catalogue, store, project, req.assigned, {
					...req.selection,
					threadId: req.thread,
					profileId: (yield* net().lookup(project)).profileId,
					cacheLineage: req.thread,
					release: version,
				}),
			);
			if (pin._tag === "Failure")
				return {
					refusal: pin.failure._tag === "InferenceFailure" ? pin.failure.code : "unavailable",
				};
			return { model: pin.success.modelSlug };
		});
	const receiveCancel = (project: string, source: string, body: Record<string, unknown>) =>
		Effect.gen(function* () {
			const req = yield* decode(
				Schema.Struct({ id: UuidV7, thread: ThreadId, epoch: positive }),
				body,
			);
			yield* store.write((tx) => {
				const prior = tx.get<Move>("SELECT * FROM host_mission_moves WHERE id=?", req.id);
				if (
					prior &&
					(prior.source !== source ||
						prior.target !== self ||
						prior.thread !== req.thread ||
						prior.project !== project ||
						prior.epoch !== req.epoch ||
						!["receiving", "verified", "cancelled"].includes(prior.state))
				)
					throw fenced();
				tx.run(
					"INSERT INTO host_mission_moves(id,project,thread,source,target,epoch,state,exclusions) VALUES(?,?,?,?,?,?,'cancelled','[]') ON CONFLICT(id) DO UPDATE SET state='cancelled'",
					req.id,
					project,
					req.thread,
					source,
					self,
					req.epoch,
				);
			});
			yield* dropSpool(req.id);
			return { cancelled: true };
		});
	const handle = (project: string, source: string, action: string, body: Record<string, unknown>) =>
		Effect.gen(function* () {
			switch (action) {
				case "move-preflight":
					return yield* preflight(project, source, body);
				case "move-cancel":
					return yield* receiveLock.withPermit(receiveCancel(project, source, body));
				case "move-key":
					return {
						publicKey: identity.x25519PublicKeyB64,
						pull: yield* canPull(net(), project, source),
					};
				case "move-seed":
					return yield* seed(project, source, body);
				case "move-arbiter":
					return yield* arbitrate(project, source, body);
				case "move-stage":
				case "move-activate": {
					const h = yield* decode(headerSchema, body);
					if (h.source !== source || h.project !== project || h.target !== self)
						return yield* fenced();
					return action === "move-stage"
						? yield* receiveLock.withPermit(transfer(project, source, h))
						: yield* receiveLock.withPermit(activate(h));
				}
			}
			const m = yield* row(yield* decode(UuidV7, body.id));
			if (!m || m.project !== project || !m.header) return yield* fenced();
			const h = parseHeader(m.header);
			if (
				action !== "move-part" ||
				m.source !== self ||
				m.target !== source ||
				m.state !== "sending"
			)
				return yield* fenced();
			const at = yield* decode(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), body.at);
			if (at % MOVE_BLOCK_BYTES || at >= h.size) return yield* invalid();
			const bytes = yield* io(() =>
				Bun.file(join(spool(m.id), "move.snap"))
					.slice(at, at + MOVE_BLOCK_BYTES)
					.arrayBuffer(),
			);
			return { data: base64UrlEncode(new Uint8Array(bytes)) };
		}).pipe(Effect.mapError(storage));
	return { begin, tick, handle, cancel, settle, nextDueMs, rearmDeadlines };
}
