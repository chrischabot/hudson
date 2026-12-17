import { canonicalJson } from "@hudson/protocol/canonical";
import { derivedKey, hexEncode, sha256 } from "@hudson/protocol/crypto";
import type { SqliteConnection } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import { RefusalSignal } from "./refusals.ts";
import { CHIEF_PRELOAD_TOOLS } from "./roles.ts";
import { type ProjectStorageError, runSyncSavepointOutcome } from "./storage.ts";

interface ChiefErrandSpec {
	readonly errandId: string;
	readonly objective: string;
	readonly resultSchema: Record<string, unknown>;
	readonly deadlineAt: number;
	readonly provenance: {
		readonly ownerMessageId: string;
		readonly originatingChannel: string;
		readonly requestedAt: number;
	};
}

interface ChiefErrandRecord {
	readonly errandId: string;
	readonly objective: string;
	readonly resultSchema: Record<string, unknown>;
	readonly deadlineAt: number;
	readonly provenance: ChiefErrandSpec["provenance"];
	readonly state: "open" | "completed" | "cancelled" | "expired";
	readonly completionReceipt?: {
		readonly completedAt: number;
		readonly result: unknown;
		readonly digest: string;
	};
}

interface ChiefRouteDecision {
	readonly route: "direct" | "project_manager" | "errand";
	readonly targetProjectId?: string;
	readonly ownerQuote: string;
	readonly preloadTools: readonly string[];
}

export function routeChiefRequest(input: {
	readonly ownerText: string;
	readonly matchedProjectId?: string;
	readonly requiresBoundedSearch?: boolean;
}): ChiefRouteDecision {
	if (input.matchedProjectId !== undefined) {
		return {
			route: "project_manager",
			targetProjectId: input.matchedProjectId,
			ownerQuote: input.ownerText,
			preloadTools: CHIEF_PRELOAD_TOOLS,
		};
	}
	if (input.requiresBoundedSearch === true) {
		return {
			route: "errand",
			ownerQuote: input.ownerText,
			preloadTools: CHIEF_PRELOAD_TOOLS,
		};
	}
	return {
		route: "direct",
		ownerQuote: input.ownerText,
		preloadTools: CHIEF_PRELOAD_TOOLS,
	};
}

export function startChiefErrand(
	accountConn: SqliteConnection,
	spec: ChiefErrandSpec,
	nowMs: number,
): Effect.Effect<ChiefErrandRecord, ProjectStorageError | RefusalSignal> {
	if (!spec.objective.trim() || spec.deadlineAt <= nowMs) {
		return Effect.fail(
			new RefusalSignal("invalid_deadline", {
				detail: "Errand requires a non-empty objective and future deadline.",
			}),
		);
	}
	return runSyncSavepointOutcome(accountConn, "chief_errand_start", (tx) => {
		const inserted = tx.run(
			`INSERT INTO chief_errands(
				errand_id, objective, result_schema_json, deadline_at,
				provenance_json, state, completion_receipt_json, created_at, updated_at
			) VALUES(?, ?, ?, ?, ?, 'open', NULL, ?, ?)
			ON CONFLICT(errand_id) DO NOTHING`,
			spec.errandId,
			spec.objective,
			canonicalJson(spec.resultSchema),
			spec.deadlineAt,
			canonicalJson(spec.provenance),
			nowMs,
			nowMs,
		);
		if (inserted.changes) tx.run("UPDATE account_meta SET op_seq=op_seq+1");
		const row = tx.get<{
			readonly errand_id: string;
			readonly objective: string;
			readonly result_schema_json: string;
			readonly deadline_at: number;
			readonly provenance_json: string;
			readonly state: "open" | "completed" | "cancelled" | "expired";
			readonly completion_receipt_json: string | null;
		}>("SELECT * FROM chief_errands WHERE errand_id = ?", spec.errandId);
		if (!row) {
			throw new RefusalSignal("not_found", {
				detail: `Errand ${spec.errandId} missing after insert.`,
			});
		}
		return {
			errandId: row.errand_id,
			objective: row.objective,
			resultSchema: JSON.parse(row.result_schema_json) as Record<string, unknown>,
			deadlineAt: row.deadline_at,
			provenance: JSON.parse(row.provenance_json) as ChiefErrandSpec["provenance"],
			state: row.state,
			...(row.completion_receipt_json !== null
				? {
						completionReceipt: JSON.parse(row.completion_receipt_json) as NonNullable<
							ChiefErrandRecord["completionReceipt"]
						>,
					}
				: {}),
		};
	}).pipe(
		Effect.flatMap((outcome) =>
			outcome.ok
				? Effect.succeed(outcome.value)
				: Effect.fail(new RefusalSignal(outcome.refusal.code, { detail: outcome.refusal.detail })),
		),
	);
}

export function completeChiefErrand(
	accountConn: SqliteConnection,
	errandId: string,
	result: unknown,
	nowMs: number,
): Effect.Effect<ChiefErrandRecord, ProjectStorageError | RefusalSignal> {
	return runSyncSavepointOutcome(accountConn, "chief_errand_complete", (tx) => {
		const row = tx.get<{
			readonly errand_id: string;
			readonly objective: string;
			readonly result_schema_json: string;
			readonly deadline_at: number;
			readonly provenance_json: string;
			readonly state: "open" | "completed" | "cancelled" | "expired";
			readonly completion_receipt_json: string | null;
		}>("SELECT * FROM chief_errands WHERE errand_id = ?", errandId);
		if (!row) {
			throw new RefusalSignal("not_found", { detail: `Unknown errand ${errandId}.` });
		}
		if (row.state === "completed" && row.completion_receipt_json !== null) {
			return {
				errandId: row.errand_id,
				objective: row.objective,
				resultSchema: JSON.parse(row.result_schema_json) as Record<string, unknown>,
				deadlineAt: row.deadline_at,
				provenance: JSON.parse(row.provenance_json) as ChiefErrandSpec["provenance"],
				state: row.state,
				completionReceipt: JSON.parse(row.completion_receipt_json) as NonNullable<
					ChiefErrandRecord["completionReceipt"]
				>,
			};
		}
		const digest = hexEncode(sha256(new TextEncoder().encode(canonicalJson(result))));
		const receipt = { completedAt: nowMs, result, digest };
		tx.run(
			"UPDATE chief_errands SET state = 'completed', completion_receipt_json = ?, updated_at = ? WHERE errand_id = ?",
			canonicalJson(receipt),
			nowMs,
			errandId,
		);
		tx.run("UPDATE account_meta SET op_seq=op_seq+1");
		return {
			errandId: row.errand_id,
			objective: row.objective,
			resultSchema: JSON.parse(row.result_schema_json) as Record<string, unknown>,
			deadlineAt: row.deadline_at,
			provenance: JSON.parse(row.provenance_json) as ChiefErrandSpec["provenance"],
			state: "completed" as const,
			completionReceipt: receipt,
		};
	}).pipe(
		Effect.flatMap((outcome) =>
			outcome.ok
				? Effect.succeed(outcome.value)
				: Effect.fail(new RefusalSignal(outcome.refusal.code, { detail: outcome.refusal.detail })),
		),
	);
}

interface MorningBriefingInput {
	readonly occurrenceKey: string;
	readonly localDate: string;
	readonly channelId: string;
	readonly ownerName: string;
	readonly projectUpdates: readonly { readonly projectName: string; readonly summary: string }[];
	readonly pendingDecisions: readonly {
		readonly title: string;
		readonly recommendation?: string;
	}[];
	readonly calendarHighlights: readonly string[];
	readonly mailTriageHighlights: readonly string[];
	readonly openLoops: readonly string[];
	readonly errandResults: readonly string[];
	readonly safeDreamNotes: readonly string[];
	readonly nowMs: number;
}

interface MorningBriefingResult {
	readonly occurrenceKey: string;
	readonly replayed: boolean;
	readonly channelId: string;
	readonly body: string;
	readonly digest: string;
}

export function produceMorningBriefing(
	accountConn: SqliteConnection,
	input: MorningBriefingInput,
): Effect.Effect<MorningBriefingResult, ProjectStorageError | RefusalSignal> {
	const sections: string[] = [`Good morning, ${input.ownerName} (${input.localDate}).`];
	if (input.pendingDecisions.length > 0) {
		sections.push(
			"Waiting on you:\n" +
				input.pendingDecisions
					.map(
						(d) =>
							`- ${d.title}${d.recommendation ? ` (Recommendation: ${d.recommendation})` : ""}`,
					)
					.join("\n"),
		);
	}
	if (input.projectUpdates.length > 0) {
		sections.push(
			"Project updates:\n" +
				input.projectUpdates.map((p) => `- ${p.projectName}: ${p.summary}`).join("\n"),
		);
	}
	if (input.calendarHighlights.length > 0) {
		sections.push(`Calendar:\n${input.calendarHighlights.map((c) => `- ${c}`).join("\n")}`);
	}
	if (input.mailTriageHighlights.length > 0) {
		sections.push(`Mail:\n${input.mailTriageHighlights.map((m) => `- ${m}`).join("\n")}`);
	}
	if (input.errandResults.length > 0) {
		sections.push(`Errands:\n${input.errandResults.map((e) => `- ${e}`).join("\n")}`);
	}
	if (input.openLoops.length > 0) {
		sections.push(`Open loops:\n${input.openLoops.map((l) => `- ${l}`).join("\n")}`);
	}
	if (input.safeDreamNotes.length > 0) {
		sections.push(`Memory notes:\n${input.safeDreamNotes.map((n) => `- ${n}`).join("\n")}`);
	}
	const body = sections.join("\n\n");
	const digest = hexEncode(sha256(new TextEncoder().encode(body)));
	const key =
		input.occurrenceKey || derivedKey("hudson/chief/briefing/v1", input.localDate, input.channelId);

	return runSyncSavepointOutcome(accountConn, "chief_briefing", (tx) => {
		const existing = tx.get<{
			readonly occurrence_key: string;
			readonly channel_id: string;
			readonly body: string;
			readonly digest: string;
		}>(
			"SELECT occurrence_key, channel_id, body, digest FROM chief_briefings WHERE occurrence_key = ?",
			key,
		);
		if (existing) {
			return {
				occurrenceKey: existing.occurrence_key,
				replayed: true,
				channelId: existing.channel_id,
				body: existing.body,
				digest: existing.digest,
			};
		}
		tx.run(
			`INSERT INTO chief_briefings(occurrence_key, local_date, channel_id, body, digest, delivered, created_at)
			 VALUES(?, ?, ?, ?, ?, 1, ?)`,
			key,
			input.localDate,
			input.channelId,
			body,
			digest,
			input.nowMs,
		);
		tx.run("UPDATE account_meta SET op_seq=op_seq+1");
		return {
			occurrenceKey: key,
			replayed: false,
			channelId: input.channelId,
			body,
			digest,
		};
	}).pipe(
		Effect.flatMap((outcome) =>
			outcome.ok
				? Effect.succeed(outcome.value)
				: Effect.fail(new RefusalSignal(outcome.refusal.code, { detail: outcome.refusal.detail })),
		),
	);
}
