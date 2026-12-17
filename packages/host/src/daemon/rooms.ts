import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { IdentityFactoryService } from "@hudson/shared/identity";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { asRecord, mapStoreErr } from "../call-support.ts";
import type { DeliveryLedgerService } from "../deliveries.ts";
import type { HostIdentityRecord } from "../identity.ts";
import type { LocalSspCallHandler } from "../session.ts";
import { type HostStoreWorkerService, kvPrefixBounds } from "../store.ts";
import type { ExecutiveRoomSeat, HostMissionsRuntime, LocalRequestBuilder } from "./types.ts";
import type { DaemonWakes } from "./wakes.ts";

export const createDaemonRoomCoordinator = ({
	store,
	identity,
	identityFactory,
	missions,
	deliveries,
	wakes,
	localCall,
}: {
	readonly store: HostStoreWorkerService;
	readonly identity: HostIdentityRecord;
	readonly identityFactory: IdentityFactoryService;
	readonly missions: HostMissionsRuntime;
	readonly deliveries: DeliveryLedgerService;
	readonly wakes: DaemonWakes;
	readonly localCall: (...args: Parameters<LocalRequestBuilder>) => ReturnType<LocalSspCallHandler>;
}) => {
	const missionHome = missions.home;

	const roomSeats = () =>
		Effect.gen(function* () {
			const threads = yield* store
				.read((tx) =>
					tx.all<{
						thread_id: string;
						account_id: string | null;
						project_id: string | null;
						title: string;
						placement_epoch: number;
					}>(
						"SELECT thread_id,account_id,project_id,title,placement_epoch FROM threads WHERE host_id=? AND placement_state='here' AND lifecycle IN ('live','active','parked') AND role IN ('chief','project-manager','manager') ORDER BY thread_id",
						identity.hostId,
					),
				)
				.pipe(Effect.mapError(mapStoreErr));
			const seats: ExecutiveRoomSeat[] = [];
			for (const t of threads) {
				const scope = t.project_id ?? t.account_id;
				if (!scope) continue;
				const result = yield* missionHome
					.apply({
						projectId: scope,
						op: "room_bind",
						owner: true,
						requestId: identityFactory.uuidv7Sync(),
						args: {
							thread: t.thread_id,
							host: identity.hostId,
							epoch: t.placement_epoch,
							directory: true,
						},
					})
					.pipe(Effect.option);
				if (result._tag === "Some" && result.value.status === "applied") {
					const { account, name, ...binding } = asRecord(result.value.result);
					seats.push({
						thread: t.thread_id,
						binding: sha256Hex(canonicalJson(binding)),
						scope,
						account: typeof account === "string" ? account : null,
						name: typeof name === "string" ? name : t.title || scope,
					});
				}
			}
			return seats;
		});

	const sendHome = (
		scope: string,
		action: "room-cards" | "room-offer" | "room-wakes",
		body: Record<string, unknown>,
	) =>
		missions.network
			.lookup(scope)
			.pipe(
				Effect.flatMap((route) => missions.network.send(scope, route.homeHostId, action, body)),
			);

	const roomScopes = () =>
		store.read((tx) =>
			tx.all<{ scope: string }>(
				"SELECT json_extract(value_json,'$.projectId') AS scope FROM kv WHERE key >= ? AND key < ? UNION SELECT coalesce(project_id,account_id) AS scope FROM threads WHERE placement_state='here' AND kind IN ('chief','project') AND coalesce(project_id,account_id) IS NOT NULL",
				...kvPrefixBounds("mission_network:"),
			),
		);

	const remoteRoomScopes = () =>
		store.read((tx) =>
			tx.all<{ scope: string }>(
				"SELECT json_extract(value_json,'$.projectId') AS scope FROM kv WHERE key >= ? AND key < ? AND json_extract(value_json,'$.homeHostId') <> ?",
				...kvPrefixBounds("mission_network:"),
				identity.hostId,
			),
		);

	const roomHome = (scope: string) =>
		Effect.gen(function* () {
			if (yield* store.getKv(`mission_network:${scope}`).pipe(Effect.mapError(mapStoreErr)))
				return "remote" as const;
			return (yield* missionHome.homeRoute(scope)) ? ("local" as const) : undefined;
		});

	const deliverRoomWakes = (scope: string) =>
		Effect.gen(function* () {
			const home = yield* roomHome(scope);
			if (!home) return;
			const readWakes = (ack?: { batch: string; thread: string; generation: number }) =>
				home === "remote"
					? sendHome(scope, "room-wakes", ack ? { ack } : {})
					: missionHome.roomWakes(scope, identity.hostId, ack);
			const batch = yield* readWakes();
			const wakesDecoded = yield* Schema.decodeUnknownEffect(
				Schema.Array(
					Schema.Struct({
						thread: Schema.String,
						generation: Schema.Int,
						epoch: Schema.Int,
						batch: Schema.String,
						body: Schema.String,
						class: Schema.String,
					}),
				),
			)(batch.wakes);
			for (const w of wakesDecoded) {
				yield* deliveries.admit({
					threadId: w.thread,
					placementEpoch: w.epoch,
					kind: "wake",
					requestId: `room-${w.batch}-${w.generation}`,
					interactive: w.class === "alert",
					sender: { origin: "home" },
					payload: {
						content: [{ type: "text", text: w.body }],
						eventId: w.batch,
						summary: JSON.parse(w.body),
						class: w.class,
					},
				});
				wakes.delivery.trigger();
				yield* readWakes({ thread: w.thread, batch: w.batch, generation: w.generation });
			}
		});

	const recoverSetups = Effect.gen(function* () {
		const homes = yield* store
			.read((tx) =>
				tx.all<{ scope: string }>(
					"SELECT json_extract(value_json,'$.projectId') AS scope FROM kv WHERE key >= ? AND key < ? AND json_extract(value_json,'$.homeHostId')=?",
					...kvPrefixBounds("mission_network:"),
					identity.hostId,
				),
			)
			.pipe(Effect.mapError(mapStoreErr));
		for (const { scope } of homes) {
			const setups = yield* missionHome.confirmedSetups(scope).pipe(Effect.orElseSucceed(() => []));
			for (const args of setups)
				yield* localCall(
					"project.op",
					{ projectId: scope, op: "room_setup_confirm", args },
					sha256Hex(`${args.id}/recovery/${canonicalJson(args.roomSeat)}`),
				).pipe(Effect.ignore);
		}
	});

	const repeat = (work: Effect.Effect<unknown, unknown>, pause: Duration.Input) =>
		Effect.forkScoped(
			Effect.forever(work.pipe(Effect.ignore, Effect.andThen(Effect.sleep(pause)))),
		);

	const everyRoom = (work: (scope: string) => Effect.Effect<unknown, unknown>, pause: number) =>
		repeat(
			roomScopes().pipe(
				Effect.flatMap((scopes) =>
					Effect.forEach(scopes, (s) => work(s.scope).pipe(Effect.ignore), {
						concurrency: 4,
						discard: true,
					}),
				),
			),
			pause,
		);

	const everyRemoteRoom = (
		work: (scope: string) => Effect.Effect<unknown, unknown>,
		pause: number,
	) =>
		repeat(
			remoteRoomScopes().pipe(
				Effect.flatMap((scopes) =>
					Effect.forEach(scopes, (s) => work(s.scope).pipe(Effect.ignore), {
						concurrency: 4,
						discard: true,
					}),
				),
			),
			pause,
		);

	const forkCoalescedScopeWork = (
		work: (scope: string) => Effect.Effect<unknown, unknown>,
		delayMs: number,
	) => {
		const scheduled = new Set<string>();
		return Effect.forkScoped(
			Stream.runForEach(missionHome.changes, (targetScope) => {
				if (wakes.isShutdown() || scheduled.has(targetScope)) return Effect.void;
				scheduled.add(targetScope);
				return Effect.sleep(Duration.millis(delayMs)).pipe(
					Effect.andThen(
						Effect.suspend(() => {
							scheduled.delete(targetScope);
							return wakes.isShutdown() ? Effect.void : work(targetScope).pipe(Effect.ignore);
						}),
					),
					Effect.onInterrupt(() =>
						Effect.sync(() => {
							scheduled.delete(targetScope);
						}),
					),
					Effect.forkScoped,
					Effect.asVoid,
				);
			}),
		);
	};

	return {
		roomSeats,
		sendHome,
		roomScopes,
		remoteRoomScopes,
		roomHome,
		deliverRoomWakes,
		recoverSetups,
		repeat,
		everyRoom,
		everyRemoteRoom,
		forkCoalescedScopeWork,
	};
};

export type DaemonRoomCoordinator = ReturnType<typeof createDaemonRoomCoordinator>;
