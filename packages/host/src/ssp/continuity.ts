import type { SspParams } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { refuseToolMove } from "../native-seats.ts";
import {
	contracted,
	ownerOnly,
	type SspDeps,
	type SspHandler,
	type SspHandlers,
} from "./context.ts";

const destinationOf = (params: Record<string, unknown>) =>
	String(params.destinationHostId ?? params.targetHostId ?? params.toHostId ?? "").trim();

export const makeContinuityHandlers = (deps: SspDeps): SspHandlers => {
	const { deliveries, identity, missions, onMissionWake, store } = deps;
	const threadRow = (threadId: string) =>
		store
			.read((tx) =>
				tx.get<{
					readonly placement_state: string;
					readonly placement_epoch: number;
					readonly directory_path: string;
				}>(
					"SELECT placement_state, placement_epoch, directory_path FROM threads WHERE thread_id = ?",
					threadId,
				),
			)
			.pipe(Effect.mapError(mapStoreErr));
	const requireMovable = (method: string, params: Record<string, unknown>) =>
		Effect.gen(function* () {
			const threadId = String(params.threadId ?? "").trim();
			const destinationHostId = destinationOf(params);
			if (!threadId || !destinationHostId)
				return yield* new HostCallError({
					code: "invalid",
					message: `${method} requires threadId and destinationHostId`,
				});
			if (destinationHostId === identity.hostId)
				return yield* new HostCallError({
					code: "invalid",
					message: "Cannot move thread to the same host",
				});
			const row = yield* threadRow(threadId);
			if (!row)
				return yield* new HostCallError({
					code: "unknown_thread",
					message: `Thread ${threadId} not found`,
				});
			yield* store.read((tx) => refuseToolMove(tx, threadId)).pipe(Effect.mapError(mapStoreErr));
			return { threadId, destinationHostId, row };
		});
	const threadMove: SspHandler = ({ req, params, reqId }) =>
		Effect.gen(function* () {
			const { threadId, destinationHostId, row } = yield* requireMovable(req.method, params);
			const moved = yield* missions.moves.begin(
				{
					...params,
					threadId,
					migrationId: params.migrationId ?? reqId,
					destinationHostId,
				},
				req.isOwnerSocket,
			);
			if (moved) return { ok: true, threadId, destinationHostId, ...moved };
			return yield* new HostCallError({
				code: row.placement_state === "here" ? "unavailable" : "fenced",
				message:
					row.placement_state === "here"
						? `Thread ${threadId} has no peer network that includes ${destinationHostId}`
						: `Thread ${threadId} is in placement_state '${row.placement_state}'`,
			});
		});
	const threadProject = (threadId: string) =>
		store
			.read(
				(tx) =>
					tx.get<{ readonly project: string }>(
						"SELECT coalesce(project_id,account_id) AS project FROM threads WHERE thread_id=? AND host_id=? AND placement_state='here'",
						threadId,
						identity.hostId,
					)?.project,
			)
			.pipe(Effect.mapError(mapStoreErr));
	const bridgeReply = Schema.Struct({
		nonce: Schema.NonEmptyString,
		result: Schema.Record(Schema.String, Schema.Json),
		signature: Schema.String,
	});
	const threadMoveBridge: SspHandler = contracted(
		ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const p = params as SspParams<"thread.move.bridge">;
				const net = missions.network;
				const configured = (project: string | undefined) =>
					project === undefined
						? Effect.succeed(undefined)
						: net.lookup(project).pipe(Effect.option, Effect.map(Option.getOrUndefined));
				switch (p.op) {
					case "identity": {
						const cfg = yield* configured(yield* threadProject(p.threadId));
						return {
							hostId: identity.hostId,
							signingKey: identity.signingPublicJwk,
							route: { socketPath: net.socketPath },
							network: cfg
								? {
										...cfg,
										peers: cfg.peers.filter(
											(peer) => peer.hostId === cfg.homeHostId && peer.hostId !== p.peerHostId,
										),
									}
								: null,
						};
					}
					case "open": {
						if (!p.peerSigningKey)
							return yield* new HostCallError({
								code: "invalid",
								message: "Opening a move bridge requires the peer's signing key.",
							});
						const project = (yield* threadProject(p.threadId)) ?? p.network?.projectId;
						const peer = {
							hostId: p.peerHostId,
							publicKey: p.peerSigningKey,
							...(p.peerRoute ? { socketPath: p.peerRoute.socketPath } : { bridge: true }),
						};
						const cfg = yield* configured(project);
						if (cfg) {
							if (!cfg.peers.some((known) => known.hostId === p.peerHostId))
								yield* net.enroll({ ...cfg, peers: [...cfg.peers, peer] });
						} else if (p.network)
							yield* net.enroll(
								{
									...p.network,
									peers: [
										...p.network.peers.filter(
											(known) => known.hostId !== p.peerHostId && known.hostId !== identity.hostId,
										),
										peer,
									],
								},
								true,
							);
						else
							return yield* new HostCallError({
								code: "unavailable",
								message: `Thread ${p.threadId} belongs to no mission network to bridge.`,
							});
						const bridgeId = yield* net.bridge.attach(p.peerHostId);
						if (project) onMissionWake?.(project);
						return { opened: true, bridgeId };
					}
					case "next":
					case "close": {
						if (!p.bridgeId)
							return yield* new HostCallError({
								code: "invalid",
								message: "A move bridge identifier is required.",
							});
						if (p.op === "close")
							return { closed: yield* net.bridge.close(p.peerHostId, p.bridgeId) };
						return { packet: yield* net.bridge.next(p.peerHostId, p.bridgeId, 10_000) };
					}
					case "apply":
						return { packet: yield* net.bridge.apply(p.packet) };
					case "reply": {
						const reply = yield* Schema.decodeUnknownEffect(bridgeReply)(p.packet).pipe(
							Effect.mapError(
								() =>
									new HostCallError({ code: "invalid", message: "Invalid bridged mission reply." }),
							),
						);
						return {
							accepted: yield* net.bridge.settle(p.peerHostId, reply.nonce, {
								result: reply.result,
								signature: reply.signature,
							}),
						};
					}
				}
			}),
		),
	);
	const archive: SspHandler = ownerOnly(({ req, params, reqId }) =>
		missions.maintenance.archive(req.method, params, reqId),
	);
	const receive: SspHandler = ownerOnly(({ req, params }) =>
		missions.maintenance.receive(req.method, params),
	);
	const move: SspHandler = ownerOnly(({ params, reqId }) =>
		missions.maintenance.move(params, reqId),
	);
	return {
		"project.backup": archive,
		"project.restore": archive,
		"account.backup": archive,
		"account.restore": archive,
		"project.move": move,
		"account.move": move,
		"project.move.stage": receive,
		"project.move.adopt": receive,
		"move.status": ({ req, params }) =>
			Effect.gen(function* () {
				const migrationId =
					typeof params.migrationId === "string" ? params.migrationId.replace(/^mig_/u, "") : null;
				const threadId = typeof params.threadId === "string" ? params.threadId : null;
				const migrations = yield* store
					.read((tx) =>
						tx.all(
							"SELECT id AS migration_id,thread AS thread_id,source AS source_host_id,target AS destination_host_id,epoch AS expected_epoch,state AS phase,last_error FROM host_mission_moves WHERE (? IS NULL OR id=?) AND (? IS NULL OR thread=?) ORDER BY rowid DESC LIMIT 50",
							migrationId,
							migrationId,
							threadId,
							threadId,
						),
					)
					.pipe(Effect.mapError(mapStoreErr));
				return { ok: true, method: req.method, migrations };
			}),
		"thread.move.plan": ({ req, params }) =>
			Effect.gen(function* () {
				const { threadId, destinationHostId, row } = yield* requireMovable(req.method, params);
				if (row.placement_state !== "here")
					return yield* new HostCallError({
						code: "fenced",
						message: `Thread ${threadId} is in placement_state '${row.placement_state}' and cannot be moved`,
					});
				return {
					ok: true,
					threadId,
					sourceHostId: identity.hostId,
					destinationHostId,
					sourceEpoch: row.placement_epoch,
					destEpoch: row.placement_epoch + 1,
					directoryPath: row.directory_path,
				};
			}),
		"thread.move": threadMove,
		"thread.move.bridge": threadMoveBridge,
		"thread.move.cancel": ({ req, params }) =>
			Effect.gen(function* () {
				const migrationId =
					typeof params.migrationId === "string" && params.migrationId.length > 0
						? params.migrationId
						: undefined;
				const threadId =
					typeof params.threadId === "string" && params.threadId.length > 0
						? params.threadId
						: undefined;
				if (!migrationId && !threadId)
					return yield* new HostCallError({
						code: "invalid",
						message: "thread.move.cancel requires migrationId or threadId",
					});
				const cancelled = yield* missions.moves.cancel(migrationId, threadId, req.isOwnerSocket);
				if (!cancelled)
					return yield* new HostCallError({
						code: "not_found",
						message: "No matching active migration found",
					});
				const releasedDeliveries = yield* deliveries
					.releaseHeldForThread(cancelled.threadId, `migration:${cancelled.migrationId}`)
					.pipe(Effect.mapError(mapStoreErr));
				return {
					...cancelled,
					migrationId: migrationId ?? cancelled.migrationId,
					releasedDeliveries,
				};
			}),
	};
};
