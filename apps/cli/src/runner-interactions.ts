import type { DaemonSessionService } from "@hudson/runner/rp";
import type { ThreadJournalService } from "@hudson/store/journal";
import * as Effect from "effect/Effect";

// invariant(AD-32 interaction withdrawal): an interaction the runner closes without an answer is relayed to the host once, after its close is durable, so every channel and shell withdraws the card even across a runner crash
export function publishClosedInteractions(
	journal: ThreadJournalService,
	session: DaemonSessionService,
	record: (requestId: string, digest: string) => Effect.Effect<void, unknown>,
) {
	return Effect.gen(function* () {
		const rows = yield* journal.read((tx) =>
			tx.all<{ id: string; status: "cancelled" | "expired"; thread_id: string }>(
				`SELECT i.id, i.status, meta.thread_id FROM thread_interactions i JOIN thread_meta meta
				  WHERE i.status IN ('cancelled','expired')
				    AND NOT EXISTS(SELECT 1 FROM thread_requests q WHERE q.request_id = 'interaction-closed:' || i.id)
				  ORDER BY i.created_ms, i.id`,
			),
		);
		for (const row of rows) {
			yield* session.call("interaction.request", {
				interaction: { id: row.id, threadId: row.thread_id, status: row.status },
			});
			yield* record(`interaction-closed:${row.id}`, row.status);
		}
	});
}
