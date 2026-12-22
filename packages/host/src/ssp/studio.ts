import { readPlace } from "@hudson/project/leading";
import { askOtherTeam, sendDirection } from "@hudson/project/owner-asks";
import { RefusalSignal } from "@hudson/project/refusals";
import { reserveSitting, type SittingWho, settleSitting } from "@hudson/project/sittings";
import { canonicalJson } from "@hudson/protocol/canonical";
import type { SspParams } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import { generateDaemonUlid, mapStoreErr } from "../call-support.ts";
import { type FencedWriteTx, makeCustodyAuthority } from "../custody-authority.ts";
import { HostCallError } from "../errors.ts";
import { sittingKey } from "../studio.ts";
import { contracted, type SspCall, type SspDeps, type SspHandlers } from "./context.ts";
import { forkThread } from "./thread-fork.ts";

const unavailable = (error: { readonly message: string; readonly cause?: unknown }) =>
	error.cause instanceof HostCallError
		? error.cause
		: error.cause instanceof RefusalSignal
			? new HostCallError({ code: "conflict", message: error.cause.receipt.detail })
			: new HostCallError({ code: "unavailable", message: error.message });

export const makeStudioHandlers = (deps: SspDeps): SspHandlers => {
	const { identity, missionHome, store, studio } = deps;
	const custody = makeCustodyAuthority(missionHome);
	const ownerOf = (call: SspCall) => {
		const principal = (call.req as { readonly principalId?: unknown }).principalId;
		return typeof principal === "string" && principal.length > 0 ? principal : identity.principalId;
	};
	const localNative = (threadId: string) =>
		store
			.read((tx) =>
				tx.get<{ harness: string }>(
					"SELECT harness FROM threads WHERE thread_id=? AND placement_state='here' AND lifecycle NOT IN ('deleted','erasing')",
					threadId,
				),
			)
			.pipe(
				Effect.mapError(mapStoreErr),
				Effect.map((row) => row?.harness === "native"),
			);
	// invariant(mission-control-17): thinking aloud happens in a copy. The copy has the person's history, can read and draw, and has no way to edit files, start work or reach the team. If the original cannot be copied, a fresh conversation gets the same facts and says that it does not remember the work.
	const open = (
		scope: string,
		placeId: string,
		role: SittingWho["role"],
		owner: string,
		nowMs: number,
	) =>
		Effect.gen(function* () {
			const place = yield* missionHome
				.maintenanceConnection(scope, (db) =>
					db.readQueryOnly((tx) => readPlace(tx, scope, placeId, nowMs)),
				)
				.pipe(Effect.mapError(unavailable));
			const member = role === "orchestrator" ? place?.orchestrator : place?.contributor;
			if (!place || !member)
				return yield* new HostCallError({
					code: "not_found",
					message: "Nobody is on this right now.",
				});
			const name =
				role === "orchestrator"
					? "The orchestrator"
					: (place.contributor?.called ?? member.agent?.name ?? "The designer");
			const who = { name, role, remembers: yield* localNative(member.threadId) };
			const reserved = yield* custody
				.withHomeWrite(scope, "studio_sitting", (tx) =>
					reserveSitting(
						tx,
						{
							owner,
							placeId,
							source: member.threadId,
							threadId: `thr_${generateDaemonUlid(nowMs)}`,
							who,
						},
						nowMs,
					),
				)
				.pipe(Effect.mapError((error) => unavailable(error as Parameters<typeof unavailable>[0])));
			const threadId = reserved.thread_id;
			if (reserved.ready === 1) return { threadId };
			const title = `${place.path.at(-1)}, with ${name === "The orchestrator" ? "the orchestrator" : name}`;
			const exists = yield* store
				.read((tx) => tx.get("SELECT 1 FROM threads WHERE thread_id=?", threadId) !== undefined)
				.pipe(Effect.mapError(mapStoreErr));
			if (!exists && who.remembers)
				yield* forkThread(deps, {
					sourceThreadId: member.threadId,
					atEntryId: 0,
					title,
					workspace: "shared",
					nowMs,
					reqId: reserved.id,
					threadId,
					launch: { companion: true },
				});
			else if (!exists) {
				const { profileId } = yield* deps.missions.network
					.lookup(scope)
					.pipe(Effect.mapError(unavailable));
				yield* deps.dispatchSspCall({
					method: "thread.create",
					params: {
						threadId,
						title,
						projectId: scope,
						inferenceProfileId: profileId,
					},
					isOwnerSocket: true,
				} as Parameters<SspDeps["dispatchSspCall"]>[0]);
				yield* store
					.write((tx, now) => {
						tx.run(
							"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,'{\"companion\":true}',1,?) ON CONFLICT(key) DO UPDATE SET value_json=json_set(value_json,'$.companion',json('true')),revision=revision+1",
							`runner_launch:${threadId}`,
							now,
						);
					})
					.pipe(Effect.mapError(mapStoreErr));
			}
			yield* store
				.setKv(sittingKey(threadId), JSON.parse(canonicalJson({ scope })))
				.pipe(Effect.mapError(mapStoreErr));
			yield* custody
				.withHomeWrite(scope, "studio_sitting", (tx) =>
					settleSitting(tx, reserved.id, threadId, who, nowMs),
				)
				.pipe(Effect.mapError((error) => unavailable(error as Parameters<typeof unavailable>[0])));
			return { threadId };
		});

	const send = (scope: string, work: (tx: FencedWriteTx) => void) =>
		custody.withHomeWrite(scope, "studio_direction", work).pipe(
			Effect.mapError((error) => unavailable(error as Parameters<typeof unavailable>[0])),
			Effect.tap(() => Effect.sync(() => deps.onMissionWake?.(scope))),
			Effect.as({ sent: true as const }),
		);

	return {
		"studio.open": contracted((call) => {
			const { placeId, scope, who } = call.params as SspParams<"studio.open">;
			return open(scope, placeId, who, ownerOf(call), call.nowMs);
		}),
		"studio.direct": contracted((call) => {
			const { scope, ...direction } = call.params as SspParams<"studio.direct">;
			return send(scope, (tx) => sendDirection(tx, scope, direction, call.reqId, call.nowMs));
		}),
		"studio.follow": contracted((call) => {
			const { scope, ...ask } = call.params as SspParams<"studio.follow">;
			return send(scope, (tx) => askOtherTeam(tx, scope, ask, call.reqId, call.nowMs));
		}),
		"studio.board": contracted((call) => {
			const { threadId } = call.params as SspParams<"studio.board">;
			return Effect.map(studio.board(threadId), (sitting) => ({ sitting }));
		}),
		"studio.mark": contracted((call) => {
			const { change, threadId } = call.params as SspParams<"studio.mark">;
			return Effect.map(studio.change(threadId, change, call.reqId), (sitting) => ({ sitting }));
		}),
		"studio.allow": contracted((call) => {
			const { pictures, threadId } = call.params as SspParams<"studio.allow">;
			return Effect.map(studio.allow(threadId, pictures), (sitting) => ({ sitting }));
		}),
	};
};
