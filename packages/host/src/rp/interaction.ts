import * as Effect from "effect/Effect";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { decodeRpParams, type RpDaemonDispatcherDeps, type RpHandlers } from "./context.ts";

export const makeInteractionHandlers = (deps: RpDaemonDispatcherDeps): RpHandlers => ({
	"interaction.request": ({ params, nowMs, threadId }) =>
		Effect.gen(function* () {
			const { interaction: interObj } = (yield* decodeRpParams("interaction.request", params)) as {
				readonly interaction: Record<string, unknown> & {
					readonly id: string;
					readonly status: "open" | "cancelled" | "expired";
				};
			};
			const interactionId = interObj.id;
			const key = `interactions:${threadId}`;
			const existing = yield* deps.store.getKv(key).pipe(Effect.mapError(mapStoreErr));
			const mapObj = asRecord(existing);
			const prev = asRecord(mapObj[interactionId]);
			const status = interObj.status;
			if (!mapObj[interactionId] && status !== "open") return { interactionId, status };
			const nextRecord = {
				...prev,
				...interObj,
				id: interactionId,
				threadId,
				status,
				revision: 1,
				createdMs: typeof prev.createdMs === "number" ? prev.createdMs : nowMs,
				updatedAtMs: nowMs,
			};
			yield* deps.store
				.setKv(key, { ...mapObj, [interactionId]: nextRecord })
				.pipe(Effect.mapError(mapStoreErr));
			if (deps.policy && !mapObj[interactionId]) yield* deps.policy.auditHold(threadId, nextRecord);
			if (status === "open" && !mapObj[interactionId] && deps.channels)
				yield* deps.channels.raiseInteraction({ threadId, interaction: nextRecord });
			if (prev.status === "open" && status !== "open" && deps.channels)
				yield* deps.channels.withdrawInteraction({ threadId, interactionId, status });
			deps.publisher.publish(
				`thread:${threadId}`,
				{ kind: "interaction.changed", threadId, interaction: nextRecord },
				{ nowMs },
			);
			deps.publisher.publish("host:threads", { kind: "thread.attention", threadId }, { nowMs });
			return { interactionId, status };
		}),
	"interaction.status": ({ params, threadId }) =>
		Effect.gen(function* () {
			const interactionId = String(params.interactionId ?? "");
			const stored = asRecord(
				asRecord(
					yield* deps.store.getKv(`interactions:${threadId}`).pipe(Effect.mapError(mapStoreErr)),
				)[interactionId],
			);
			if (!threadId || typeof stored.status !== "string")
				return yield* new HostCallError({
					code: "not_found",
					message: `No interaction ${interactionId} on this thread.`,
				});
			return {
				status: stored.status,
				...(stored.resolution !== undefined ? { resolution: stored.resolution } : {}),
			};
		}),
});
