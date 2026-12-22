import { join } from "node:path";
import { makePolicyService } from "@hudson/policy/service";
import { makeAccountHomeService } from "@hudson/project/account";
import { EXECUTIVE_ROOM_OPS, executiveRoom } from "@hudson/project/executive-room";
import {
	makeProjectHomeService,
	type ProjectGrantClaims,
	type ScopedRead,
	signProjectGrantToken,
} from "@hudson/project/home";
import { homeViewRecords } from "@hudson/project/home-views";
import { projectAudienceBoundedPage } from "@hudson/project/projection";
import { openAccountDatabase, openProjectDatabase } from "@hudson/project/storage";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { base64UrlEncode } from "@hudson/protocol/crypto";
import { type OwnerSubmissionRef, WORK_PROOF_OPERATIONS } from "@hudson/protocol/executive";
import type { ExecutiveConnectors } from "@hudson/protocol/executive-connectors";
import { AccountId, ProjectId } from "@hudson/protocol/ids";
import type { SqliteConnection, SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HostCallError } from "../errors.ts";
import { scopedSourceQuery, verifyHome } from "../executive-history.ts";
import { directOperation } from "../executive-ops.ts";
import type { HostIdentityRecord } from "../identity.ts";
import type { HostStoreWorkerService } from "../store.ts";
import { OWNER_SEAT_OPS, READ_BOOKKEEPING_RE, type RoomSeat } from "./constants.ts";
import {
	forbidden,
	homeEpochOf,
	homeMeta,
	readTx,
	scopeAudience,
	unavailable,
	writeTx,
} from "./support.ts";
import type { MissionHomeTransport } from "./types.ts";

export function makeMissionHomeContext(
	home: string,
	identity: HostIdentityRecord,
	store: HostStoreWorkerService,
	transport: MissionHomeTransport,
	connectors?: ExecutiveConnectors,
	projectDbIdleTtlMs?: number,
) {
	return Effect.gen(function* () {
		const issuer = identity.hostId;
		const policy = yield* Effect.acquireRelease(
			makePolicyService({
				dbPath: join(home, "executive-policy.sqlite"),
				localHost: issuer,
				initialAgent: { id: issuer, kind: "ops" },
			}).pipe(Effect.mapError(unavailable)),
			(p) => p.dispose,
		);
		const alg = { name: "ECDSA", namedCurve: "P-256" };
		const [verify, sign] = yield* Effect.tryPromise({
			try: () =>
				Promise.all([
					crypto.subtle.importKey("jwk", identity.signingPublicJwk, alg, false, ["verify"]),
					crypto.subtle.importKey(
						"jwk",
						{ ...identity.signingPublicJwk, d: base64UrlEncode(identity.signingPrivateKey) },
						alg,
						false,
						["sign"],
					),
				]),
			catch: () =>
				new HostCallError({ code: "unavailable", message: "Unable to open Home signing identity" }),
		});
		const signGrant = (grant: ProjectGrantClaims) =>
			Effect.tryPromise({
				try: () =>
					signProjectGrantToken(grant, sign, { jwtAudience: scopeAudience(grant.projectId) }),
				catch: forbidden,
			});
		const boundHome = (tx: SqliteReadSyncTx, project: string) => {
			const meta = homeMeta(tx, project);
			return (
				meta?.homeHostId === issuer &&
				(Schema.is(AccountId)(project)
					? meta.status === "active"
					: !["migrating", "released", "moved", "deleted"].includes(meta.status))
			);
		};
		const homeRead = <A>(
			db: SqliteConnection,
			grant: ProjectGrantClaims,
			op: string,
			f: (tx: SqliteReadSyncTx) => A,
		) =>
			readTx(
				db,
				(tx) => {
					verifyHome(tx, grant, op);
					return f(tx);
				},
				forbidden,
			);
		const homeWrite = <A>(
			db: SqliteConnection,
			grant: ProjectGrantClaims,
			op: string,
			f: (tx: SqliteSyncTx) => A,
		) =>
			writeTx(
				db,
				(tx) => {
					verifyHome(tx, grant, op);
					return f(tx);
				},
				forbidden,
			);
		const changes = yield* PubSub.unbounded<string>();
		const notifying = (scope: string, conn: SqliteConnection): SqliteConnection => ({
			...conn,
			writeImmediate: (f, options) => {
				let changed = false;
				const total = (tx: SqliteReadSyncTx) =>
					tx.get<{ n: number }>("SELECT total_changes() AS n")?.n ?? 0;
				return conn
					.writeImmediate((tx) => {
						const before = total(tx);
						let bookkept = 0;
						const result = f({
							...tx,
							run: (sql, ...bindings) => {
								const outcome = tx.run(sql, ...bindings);
								if (READ_BOOKKEEPING_RE.test(sql)) bookkept += outcome.changes;
								return outcome;
							},
						});
						changed = total(tx) - before > bookkept;
						return result;
					}, options)
					.pipe(Effect.tap(() => (changed ? PubSub.publish(changes, scope) : Effect.void)));
			},
		});
		const registry = yield* RcMap.make({
			lookup: (projectId: string) =>
				Effect.gen(function* () {
					if (Schema.is(AccountId)(projectId)) {
						const connection = notifying(
							projectId,
							yield* openAccountDatabase(join(home, "projects", "account.sqlite")).pipe(
								Effect.mapError(unavailable),
							),
						);
						const service = makeAccountHomeService(connection, {
							grantVerifyKey: verify,
							grantAlgorithms: ["ES256"],
							expectedIssuer: issuer,
						});
						return {
							connection,
							apply: (request: Parameters<typeof service.applyMission>[0]) =>
								service.applyMission(request).pipe(
									Effect.mapError(unavailable),
									Effect.map((r) =>
										r.status === "ok"
											? {
													status: "ok" as const,
													opSeq: r.opSeq ?? 0,
													replayed: r.replayed,
													result: r.value,
												}
											: r,
									),
								),
							read: (request: ScopedRead) =>
								readTx(connection, (tx) => {
									if (!boundHome(tx, projectId)) throw forbidden();
									const records = homeViewRecords(tx, projectId, request);
									const seq =
										tx.get<{ seq: number }>("SELECT op_seq AS seq FROM account_meta")?.seq ?? 0;
									const epoch = homeEpochOf(tx, projectId);
									if (epoch === undefined) throw forbidden();
									return {
										projectId,
										homeEpoch: epoch,
										headSeq: seq,
										page: projectAudienceBoundedPage({
											records,
											callerAudience: request.callerAudience,
											binding: {
												projectId,
												view: request.view,
												asOfSeq: seq,
												...(request.query !== undefined ? { query: request.query } : {}),
											},
											...(request.limit ? { limit: request.limit } : {}),
											...(request.cursor ? { cursor: request.cursor } : {}),
										}),
									};
								}),
						};
					}
					if (!Schema.is(ProjectId)(projectId))
						return yield* new HostCallError({ code: "invalid", message: "Invalid project ID" });
					const conn = notifying(
						projectId,
						yield* openProjectDatabase(join(home, "projects", `${projectId}.sqlite`)).pipe(
							Effect.mapError(unavailable),
						),
					);
					return yield* makeProjectHomeService(conn, {
						grantVerifyKey: verify,
						grantAlgorithms: ["ES256"],
						expectedIssuer: issuer,
						expectedAudience: `hudson:project:${projectId}`,
					});
				}),
			idleTimeToLive: Duration.millis(projectDbIdleTtlMs ?? 30_000),
		});
		const useDb = <A, E>(project: string, use: (db: SqliteConnection) => Effect.Effect<A, E>) =>
			Effect.scoped(
				RcMap.get(registry, project).pipe(Effect.flatMap((svc) => use(svc.connection))),
			);
		const withDb = <A, E>(project: string, use: (db: SqliteConnection) => Effect.Effect<A, E>) =>
			useDb(project, (db) =>
				Effect.gen(function* () {
					if (!(yield* readTx(db, (tx) => boundHome(tx, project)))) return yield* forbidden();
					return yield* use(db);
				}),
			);
		const bound =
			<T extends SqliteReadSyncTx, A>(project: string, f: (tx: T) => A) =>
			(tx: T) => {
				if (!boundHome(tx, project)) throw forbidden();
				return f(tx);
			};
		const boundWrite = <A>(project: string, f: (tx: SqliteSyncTx) => A, error = unavailable) =>
			useDb(project, (db) => writeTx(db, bound(project, f), error));
		const boundRead = <A>(project: string, f: (tx: SqliteReadSyncTx) => A, error = unavailable) =>
			useDb(project, (db) => readTx(db, bound(project, f), error));
		const ownerGrant = (projectId: string, op: string, homeEpoch: number): ProjectGrantClaims => ({
			issuer,
			projectId,
			hostId: identity.hostId,
			actorId: identity.principalId,
			threadId: identity.principalId,
			homeEpoch,
			seat:
				EXECUTIVE_ROOM_OPS.has(op) || WORK_PROOF_OPERATIONS.has(op) || OWNER_SEAT_OPS.has(op)
					? "owner"
					: "system",
			allowedOps: [op],
			audience: ["owner", identity.principalId],
		});
		const actorClaims = (
			tx: SqliteReadSyncTx,
			scope: string,
			thread: string,
			role: ProjectGrantClaims["seat"],
			op: string,
			actorPlacement: { hostId: string; epoch: number },
		): ProjectGrantClaims => {
			const base = {
				...ownerGrant(scope, op, homeEpochOf(tx, scope) ?? 1),
				seat: role,
				threadId: thread,
				actorId: thread,
				actorPlacement,
			};
			if (role === "staff") return base;
			const row = tx.get<{
				seat_id: string;
				workspace: string;
				generation: number;
				audience: string;
				permissions: string;
			}>(
				"SELECT * FROM executive_principals WHERE scope=? AND thread_id=? AND role=? AND active=1",
				scope,
				thread,
				role,
			);
			if (!row || !JSON.parse(row.permissions).includes(op)) throw forbidden();
			return {
				...base,
				seatId: row.seat_id,
				workspace: row.workspace,
				generation: row.generation,
				audience: JSON.parse(row.audience),
			};
		};
		const gates = yield* RcMap.make({
			lookup: (_project: string) => Semaphore.make(1),
			idleTimeToLive: "5 seconds",
		});
		const underPublicationGate = <A, E>(project: string, work: Effect.Effect<A, E>) =>
			Effect.scoped(
				Effect.gen(function* () {
					const gate = yield* RcMap.get(gates, project);
					return yield* gate.withPermit(work);
				}),
			);
		const drainPublications = (project: string, db: SqliteConnection) =>
			Effect.gen(function* () {
				for (let attempt = 0; attempt < 50; attempt++) {
					const rows = yield* readTx(db, (tx) =>
						tx.all<{ host: string; pid: number; instance: string; token: string }>(
							"SELECT host,pid,instance,token FROM prompt_publications WHERE scope=?",
							project,
						),
					);
					if (!rows.length) return;
					for (const row of rows)
						if (
							!(yield* transport.publicationAlive(
								project,
								row.host,
								row.pid,
								row.instance,
								row.token,
							))
						)
							yield* writeTx(db, (tx) =>
								tx.run(
									"DELETE FROM prompt_publications WHERE scope=? AND host=? AND instance=? AND token=?",
									project,
									row.host,
									row.instance,
									row.token,
								),
							);
					yield* Effect.sleep(20);
				}
				return yield* unavailable({ message: "Waiting for assistant publication." });
			});
		const direct = (
			db: SqliteConnection,
			grant: ProjectGrantClaims,
			op: string,
			args: Record<string, unknown>,
			request: string,
		) =>
			directOperation(
				home,
				policy,
				store,
				db,
				grant,
				op,
				args,
				transport.remote,
				request,
				connectors,
			);
		const submittedObjective = (
			db: SqliteConnection,
			grant: ProjectGrantClaims,
			op: string,
			ref: typeof OwnerSubmissionRef.Type,
			expected?: { operation: string; target: string; terms: unknown; allowUnpinned?: boolean },
		) =>
			Effect.gen(function* () {
				const [hit] = yield* scopedSourceQuery(store, db, grant, op, ref, transport.remote);
				if (!hit?.submission || canonicalJson(hit.submission) !== canonicalJson(ref))
					return yield* forbidden();
				const digest =
					expected && sha256Hex(canonicalJson({ scope: grant.projectId, terms: expected.terms }));
				if (hit.objective) {
					if (
						expected &&
						(hit.objective.operation !== expected.operation ||
							hit.objective.target !== expected.target ||
							hit.objective.payloadDigest !== digest)
					)
						return yield* forbidden();
					return { ...hit, objective: hit.objective, submission: hit.submission };
				}
				if (op === "requested_briefing" && !expected)
					return yield* new HostCallError({
						code: "invalid",
						message:
							"requested_briefing answers only an owner /briefing request; brief a settled mission with owner_status_update instead.",
					});
				if (!expected?.allowUnpinned || !digest) return yield* forbidden();
				return {
					...hit,
					objective: {
						operation: expected.operation,
						target: expected.target,
						payloadDigest: digest,
					},
					submission: hit.submission,
				};
			});
		const bindRoom = (tx: SqliteSyncTx, scope: string, seat: typeof RoomSeat.Type, now: number) => {
			const boundSeat = executiveRoom(
				tx,
				scope,
				"room_bind",
				{ thread: seat.thread, host: seat.host, epoch: seat.epoch },
				now,
			);
			if (boundSeat.generation !== seat.generation) throw forbidden();
		};
		const readFence = (tx: SqliteReadSyncTx, project: string, thread: string) => ({
			epoch:
				tx.get<{ rev: number }>("SELECT coalesce(max(rowid),0) AS rev FROM mem_source_tombstones")
					?.rev ?? 0,
			activatedMs:
				tx.get<{ ms: number }>(
					"SELECT activated_ms AS ms FROM executive_principals WHERE scope=? AND thread_id=?",
					project,
					thread,
				)?.ms ?? 0,
		});
		const lapsedThrough = new Map<string, number>();
		const maintenanceConnection = <A, E>(
			scope: string,
			work: (db: SqliteConnection) => Effect.Effect<A, E>,
		) =>
			Effect.scoped(RcMap.get(registry, scope).pipe(Effect.flatMap((svc) => work(svc.connection))));
		const invalidateConnection = (scope: string) => RcMap.invalidate(registry, scope);
		return {
			home,
			identity,
			store,
			transport,
			connectors,
			issuer,
			policy,
			verify,
			sign,
			signGrant,
			boundHome,
			homeRead,
			homeWrite,
			changes,
			registry,
			useDb,
			withDb,
			bound,
			boundWrite,
			boundRead,
			ownerGrant,
			actorClaims,
			gates,
			underPublicationGate,
			drainPublications,
			direct,
			submittedObjective,
			bindRoom,
			readFence,
			lapsedThrough,
			maintenanceConnection,
			invalidateConnection,
		};
	});
}

export type MissionHomeContext = Effect.Success<ReturnType<typeof makeMissionHomeContext>>;
