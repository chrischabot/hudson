import { rmSync } from "node:fs";
import { canonicalJson } from "@hudson/protocol/canonical";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { forgetAgentWork } from "./agent-folders.ts";
import { HostCallError } from "./errors.ts";
import type { HostLayout } from "./layout.ts";
import type { HostStoreWorkerService } from "./store.ts";

export interface TrashEntry {
	readonly removalId: string;
	readonly threadId: string;
	readonly trashedAtMs: number;
	readonly purgeAfterMs: number;
}

export interface ThreadPurgeReceipt extends TrashEntry {
	readonly purgedAtMs: number;
}

export const storeFailure = (error: { readonly message: string; readonly cause?: unknown }) =>
	error.cause instanceof HostCallError
		? error.cause
		: new HostCallError({ code: "unavailable", message: error.message });

export function listTrash(
	store: HostStoreWorkerService,
): Effect.Effect<readonly TrashEntry[], HostCallError> {
	return store
		.read((tx) =>
			tx.all<{
				readonly removal_id: string;
				readonly target_id: string;
				readonly created_ms: number;
				readonly purge_after_ms: number;
			}>(
				`SELECT removal_id, target_id, created_ms, purge_after_ms FROM removal_journal
				 WHERE kind = 'thread_delete' AND state = 'trashed' AND purge_after_ms IS NOT NULL
				 ORDER BY purge_after_ms ASC`,
			),
		)
		.pipe(
			Effect.map((rows) =>
				rows.map((row) => ({
					removalId: row.removal_id,
					threadId: row.target_id,
					trashedAtMs: row.created_ms,
					purgeAfterMs: row.purge_after_ms,
				})),
			),
			Effect.mapError(storeFailure),
		);
}

export function purgeExpiredTrash(
	store: HostStoreWorkerService,
	layout?: Pick<HostLayout, "home">,
): Effect.Effect<readonly ThreadPurgeReceipt[], HostCallError> {
	return Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis;
		const expired = yield* store
			.read((tx) =>
				tx.all<{
					readonly removal_id: string;
					readonly target_id: string;
					readonly trash_path: string | null;
					readonly created_ms: number;
					readonly purge_after_ms: number;
				}>(
					`SELECT removal_id, target_id, trash_path, created_ms, purge_after_ms
					 FROM removal_journal
					 WHERE kind = 'thread_delete' AND state = 'trashed'
					   AND purge_after_ms IS NOT NULL AND purge_after_ms <= ?`,
					nowMs,
				),
			)
			.pipe(Effect.mapError(storeFailure));
		const receipts = expired.map((row) => {
			if (row.trash_path !== null) rmSync(row.trash_path, { recursive: true, force: true });
			if (layout) forgetAgentWork(layout, row.target_id);
			return {
				removalId: row.removal_id,
				threadId: row.target_id,
				trashedAtMs: row.created_ms,
				purgeAfterMs: row.purge_after_ms,
				purgedAtMs: nowMs,
			};
		});
		if (receipts.length > 0)
			yield* store
				.write(
					(tx) => {
						for (const receipt of receipts)
							tx.run(
								`UPDATE removal_journal SET state = 'purged', trash_path = NULL, receipt_json = ?, updated_ms = ? WHERE removal_id = ?`,
								canonicalJson(receipt),
								nowMs,
								receipt.removalId,
							);
					},
					{ priority: "priority" },
				)
				.pipe(Effect.mapError(storeFailure));
		return receipts;
	});
}
