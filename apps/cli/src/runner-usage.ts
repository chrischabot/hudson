import type { RunnerLinkHandle } from "@hudson/runner/rp";
import type { ThreadJournalService } from "@hudson/store/journal";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

const BATCH = 64;

interface UsageRowRecord {
	readonly id: number;
	readonly task_kind: string | null;
	readonly run_id: string | null;
	readonly settlement_key: string;
	readonly provider_id: string;
	readonly model_id: string;
	readonly outcome: string;
	readonly input_tokens: number | null;
	readonly output_tokens: number | null;
	readonly cached_tokens: number | null;
	readonly reasoning_tokens: number | null;
	readonly created_ms: number;
}

const SELECT = `SELECT u.id, t.kind AS task_kind,
	COALESCE(
		(SELECT json_extract(s.payload_json, '$.data.runId')
		 FROM thread_submissions s
		 WHERE s.conversation_id = u.conversation_id AND s.created_ms <= t.created_ms
		   AND json_extract(s.payload_json, '$.data.runId') IS NOT NULL
		 ORDER BY s.id DESC LIMIT 1),
		'task:' || CAST(u.task_id AS TEXT)
	) AS run_id,
	u.settlement_key, u.provider_id, u.model_id, u.outcome,
	u.input_tokens, u.output_tokens, u.cached_tokens, u.reasoning_tokens, u.created_ms
	FROM thread_usage_attempts u LEFT JOIN thread_tasks t ON t.id = u.task_id`;

const reportKind = (taskKind: string | null) =>
	taskKind === "hudson.compaction"
		? "compaction"
		: taskKind === "hudson.tool"
			? "tool"
			: taskKind === "hudson.turn" || taskKind === "hudson.external_run"
				? "request"
				: "wake";

export function makeUsageForwarder(
	journal: ThreadJournalService,
	context: { readonly profileId: string; readonly route: "siwc" | "loopback" | "replay" },
) {
	const serial = Semaphore.makeUnsafe(1).withPermits(1);
	let connection: RunnerLinkHandle | undefined;
	let acked: number | undefined;
	let inFlight = 0;
	let sent: { seq: number; recordId: number } | undefined;
	const rowsAfter = (after: number | undefined) =>
		journal.read((tx) => {
			if (after === undefined) {
				const total =
					tx.get<{ count: number }>("SELECT COUNT(*) AS count FROM thread_usage_attempts")?.count ??
					0;
				return {
					offset: total - 1,
					rows: tx.all<UsageRowRecord>(`${SELECT} ORDER BY u.id DESC LIMIT 1`),
				};
			}
			const recordId =
				after === 0
					? 0
					: sent?.seq === after
						? sent.recordId
						: tx.get<{ id: number }>(
								"SELECT id FROM thread_usage_attempts ORDER BY id LIMIT 1 OFFSET ?",
								after - 1,
							)?.id;
			return {
				offset: after,
				rows:
					recordId === undefined
						? []
						: tx.all<UsageRowRecord>(
								`${SELECT} WHERE u.id > ? ORDER BY u.id LIMIT ${BATCH}`,
								recordId,
							),
			};
		});
	const send = Effect.gen(function* () {
		const link = connection;
		if (!link || (acked !== undefined && acked < inFlight)) return;
		const batch = yield* rowsAfter(acked);
		let seq = batch.offset;
		for (const row of batch.rows) {
			seq++;
			yield* link.notify("usage.report", {
				kind: reportKind(row.task_kind),
				seq,
				row: {
					settlementKey: row.settlement_key,
					...(row.run_id ? { runId: row.run_id } : {}),
					profileId: context.profileId,
					provider: row.provider_id,
					model: row.model_id,
					outcome: row.outcome,
					inputTokens: row.input_tokens,
					outputTokens: row.output_tokens,
					cachedTokens: row.cached_tokens,
					reasoningTokens: row.reasoning_tokens,
					createdMs: row.created_ms,
					route: context.route,
					replay: context.route === "replay",
				},
			});
			sent = { seq, recordId: row.id };
			if (acked !== undefined) inFlight = seq;
		}
	}).pipe(Effect.ignore);
	return {
		attach: (link: RunnerLinkHandle) =>
			serial(
				Effect.suspend(() => {
					const reconnect = connection !== undefined;
					connection = link;
					acked = undefined;
					inFlight = 0;
					return reconnect ? send : Effect.void;
				}),
			),
		publish: serial(send),
		acknowledge: (seq: number) =>
			serial(
				Effect.suspend(() => {
					if (acked !== undefined && seq <= acked) return Effect.void;
					acked = seq;
					return send;
				}),
			),
	};
}
