import type { WorkDelivery } from "@hudson/project/bus";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import { admitDeliverySync } from "./deliveries.ts";
import type { HostCallError } from "./errors.ts";
import { missionDenied } from "./mission-tools.ts";

export const admitWorkDelivery =
	(
		self: string,
		write: <A>(fn: (tx: SqliteSyncTx, now: number) => A) => Effect.Effect<A, HostCallError>,
		wake: () => void,
	) =>
	(home: string, d: WorkDelivery) =>
		write((tx, now) => {
			const thread = tx.get<{ placement_epoch: number }>(
				"SELECT placement_epoch FROM threads WHERE thread_id=? AND host_id=? AND placement_state='here'",
				d.threadId,
				self,
			);
			if (d.hostId !== self || !thread) return false;
			admitDeliverySync(
				tx,
				{
					threadId: d.threadId,
					requestId: d.key,
					kind: "message",
					sender: { type: "service", id: home },
					placementEpoch: thread.placement_epoch,
					payload: {
						content: [{ type: "text", text: d.text }],
						data: { kind: "work_assign", workItemId: d.workItemId, revision: d.revision },
					},
				},
				now,
			);
			return true;
		}).pipe(
			Effect.flatMap((accepted) =>
				accepted
					? Effect.sync(() => {
							wake();
							return { accepted: true };
						})
					: Effect.fail(missionDenied()),
			),
		);
