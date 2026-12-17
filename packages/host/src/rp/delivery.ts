import { canonicalJson } from "@hudson/protocol/canonical";
import * as Effect from "effect/Effect";
import { mapStoreErr } from "../call-support.ts";
import type { RpDaemonDispatcherDeps, RpHandler, RpHandlers } from "./context.ts";
import { reportHelperTurn } from "./helpers.ts";

export const makeDeliveryHandlers = (deps: RpDaemonDispatcherDeps): RpHandlers => {
	const deliveryComplete: RpHandler = ({ params, nowMs, threadId, runnerInstanceId }) =>
		Effect.gen(function* () {
			const deliveryId = String(params.deliveryId ?? params.requestId ?? "");
			let settled = false;
			if (deliveryId && runnerInstanceId) {
				settled = yield* deps.deliveries
					.settle({
						deliveryId,
						runnerInstanceId,
						result: params.result ?? { ok: true },
					})
					.pipe(Effect.mapError(mapStoreErr));
			}
			if (!settled && params.requestId && threadId) {
				settled = yield* deps.store
					.write((tx, txNowMs) => {
						const res = tx.run(
							`UPDATE deliveries
									 SET state = 'settled', result_json = ?, settled_ms = ?, updated_ms = ?
									 WHERE thread_id = ? AND request_id = ? AND state IN ('handed', 'pending')`,
							canonicalJson(params.result ?? { ok: true }),
							txNowMs,
							txNowMs,
							threadId,
							String(params.requestId),
						);
						return res.changes > 0;
					})
					.pipe(Effect.mapError(mapStoreErr));
			}
			if (threadId) {
				deps.publisher.publish(
					`thread:${threadId}`,
					{
						kind: "delivery.settled",
						threadId,
						deliveryId,
						requestId: params.requestId ?? null,
						settled,
					},
					{ nowMs },
				);
				if (deps.flushProjectUsage) {
					yield* Effect.forkDetach(deps.flushProjectUsage(threadId));
				}
				if (settled) {
					deps.onDeliveryAdmitted?.();
				}
			}
			return { ok: true, settled, deliveryId };
		});
	return {
		"submission.settled": (call) =>
			deliveryComplete(call).pipe(
				Effect.tap(() => reportHelperTurn(deps, call).pipe(Effect.ignore)),
			),
	};
};
