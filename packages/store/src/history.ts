import type { Database } from "bun:sqlite";
import { sha256Hex } from "@hudson/protocol/canonical";
import { OwnerSubmissionRef, SourceSpan } from "@hudson/protocol/executive";
import { Sha256Digest } from "@hudson/protocol/executive-connectors";
import { EntryId, NonNegativeInt, PositiveInt, ThreadId } from "@hudson/protocol/ids";
import * as Schema from "effect/Schema";

const Name = Schema.NonEmptyString.check(Schema.isMaxLength(128));
const Audience = Schema.Array(Name).check(Schema.isMinLength(1), Schema.isMaxLength(64));
export const HistoryScope = Schema.Struct({
	scope: Name,
	beforeEntryId: Schema.optionalKey(EntryId),
	sinceMs: Schema.optionalKey(NonNegativeInt),
	untilMs: Schema.optionalKey(NonNegativeInt),
	specialistAudience: Schema.optionalKey(Audience),
	roomRequest: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(256))),
	threadId: ThreadId,
	hostId: Name,
	epoch: PositiveInt,
	recipients: Audience,
	owner: Schema.Boolean,
	chief: Schema.Boolean,
	query: Schema.String.check(Schema.isMaxLength(256)),
	entryId: Schema.optionalKey(EntryId),
	start: Schema.optionalKey(NonNegativeInt),
	end: Schema.optionalKey(PositiveInt),
	limit: PositiveInt.check(Schema.isLessThanOrEqualTo(12)),
	tombstones: Schema.Array(
		Schema.Struct({ entryId: EntryId, start: NonNegativeInt, end: PositiveInt }),
	),
});
const Objective = Schema.Struct({
	operation: Name,
	target: Name,
	payloadDigest: Sha256Digest,
});
export const HistoryReply = Schema.Array(
	Schema.Struct({
		span: SourceSpan,
		submission: Schema.optionalKey(OwnerSubmissionRef),
		evidenceClass: Schema.optionalKey(Schema.Literals(["owner", "connector", "specialist"])),
		audience: Audience,
		snippet: Schema.String.check(Schema.isMaxLength(512)),
		snippetStart: Schema.optionalKey(NonNegativeInt),
		objective: Schema.optionalKey(Objective),
		writtenMs: Schema.optionalKey(NonNegativeInt),
	}),
).check(Schema.isMaxLength(12));

function buildHistoryFtsPreFilter(query: string): string | undefined {
	const tokens = query.match(/[\p{L}\p{N}]+/gu);
	if (!tokens || tokens.length === 0) return undefined;
	const unique = [...new Set(tokens.map((t) => t.toLowerCase()))].slice(0, 16);
	return unique.map((t) => `"${t.replaceAll('"', '""')}"*`).join(" AND ");
}

export function scopedHistory(
	db: Database,
	scope: typeof HistoryScope.Type,
): typeof HistoryReply.Type {
	const meta = db
		.query<
			{ role: string; kind: string; project_id: string | null; account_id: string | null },
			[string, string, number]
		>(
			"SELECT role,kind,project_id,account_id FROM thread_meta WHERE thread_id=? AND host_id=? AND placement_epoch=? AND placement_state='active' AND lifecycle IN ('active','parked','archived')",
		)
		.get(scope.threadId, scope.hostId, scope.epoch);
	if (!meta || (meta.project_id ?? meta.account_id) !== scope.scope) return [];
	const privateThread = ["chief", "chief-of-staff"].includes(meta.role) || meta.kind === "chief";
	if (privateThread && (meta.project_id !== null || (!scope.owner && !scope.chief))) return [];
	const managerRoom =
		meta.project_id !== null && ["manager", "project-manager"].includes(meta.role);
	const entryConditions: string[] = [];
	const entryBindings: (string | number)[] = [];
	if (scope.entryId !== undefined) {
		entryConditions.push("e.id=?");
		entryBindings.push(scope.entryId);
	}
	if (scope.beforeEntryId !== undefined) {
		entryConditions.push("e.id<?");
		entryBindings.push(scope.beforeEntryId);
	}
	if (scope.sinceMs !== undefined) {
		entryConditions.push("e.created_ms>=?");
		entryBindings.push(scope.sinceMs);
	}
	if (scope.untilMs !== undefined) {
		entryConditions.push("e.created_ms<?");
		entryBindings.push(scope.untilMs);
	}
	const entryFilter = entryConditions.length > 0 ? ` AND ${entryConditions.join(" AND ")}` : "";
	const ftsExpr = scope.entryId === undefined ? buildHistoryFtsPreFilter(scope.query) : undefined;
	const useFts =
		ftsExpr !== undefined &&
		db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='thread_fts'").get() !== null;
	const ftsClause = useFts
		? " AND e.id IN (SELECT rowid FROM thread_fts WHERE thread_fts MATCH ?)"
		: "";
	const ownerRoomClause =
		scope.roomRequest !== undefined
			? "json_extract(s.payload_json,'$.data.roomRequest')=? AND "
			: "";
	const ownerSql = `SELECT 'owner' AS evidence_class,e.id AS id,e.created_ms AS written_ms,e.search_text AS text,s.payload_json AS body,json_extract(s.payload_json,'$.data.historyAudience') AS aud,json_extract(s.payload_json,'$.data.objective') AS objective FROM thread_entries e JOIN thread_submissions s ON s.placed_entry_id=e.id AND s.conversation_id=e.conversation_id WHERE ${ownerRoomClause}e.kind='user' AND s.status IN ('placed','settled') AND json_extract(s.payload_json,'$.sender.humanVerified')=1 AND json_extract(s.payload_json,'$.sender.kind') IN ('owner_device','channel') AND json_extract(s.payload_json,'$.text')=e.search_text AND json_extract(e.payload_json,'$.requestId')=s.request_id${entryFilter}${ftsClause}`;
	const bindings: (string | number)[] = [];
	let sql: string;
	if (scope.roomRequest !== undefined) {
		sql = `${ownerSql} ORDER BY id DESC`;
		bindings.push(scope.roomRequest, ...entryBindings, ...(useFts && ftsExpr ? [ftsExpr] : []));
	} else {
		const branches = [ownerSql];
		bindings.push(...entryBindings, ...(useFts && ftsExpr ? [ftsExpr] : []));
		branches.push(
			`SELECT 'connector',e.id,e.created_ms,json_extract(e.payload_json,'$.result.structured.historyReceipt.text'),'{}',json_extract(e.payload_json,'$.result.structured.historyReceipt.audience'),NULL FROM thread_entries e WHERE e.kind='tool_result' AND json_extract(e.payload_json,'$.toolName')='connector_read' AND json_extract(e.payload_json,'$.isError')=0 AND json_type(e.payload_json,'$.result.structured.historyReceipt.text')='text' AND json_type(e.payload_json,'$.result.structured.historyReceipt.audience')='array'${entryFilter}`,
		);
		bindings.push(...entryBindings);
		if (scope.specialistAudience !== undefined) {
			branches.push(
				`SELECT 'specialist',e.id,e.created_ms,e.search_text,'{}',?,NULL FROM thread_entries e WHERE e.kind='assistant' AND length(e.search_text)>0${entryFilter}${ftsClause}`,
			);
			bindings.push(
				JSON.stringify(scope.specialistAudience),
				...entryBindings,
				...(useFts && ftsExpr ? [ftsExpr] : []),
			);
		}
		sql = `${branches.join(" UNION ALL ")} ORDER BY id DESC`;
	}
	const rows = db
		.query<
			{
				id: typeof EntryId.Type;
				written_ms: number;
				text: string;
				body: string;
				aud: string | null;
				objective: string | null;
				evidence_class: "owner" | "connector" | "specialist";
			},
			(string | number)[]
		>(sql)
		.iterate(...bindings);
	const hits: Array<(typeof HistoryReply.Type)[number]> = [];
	for (const row of rows) {
		// invariant(apps/web/src/owner-room.ts): an unlabelled owner message in the manager's own room is addressed to the manager, as the owner room labels it.
		let audience: readonly string[] = privateThread
			? ["chief", "owner"]
			: managerRoom && row.evidence_class === "owner" && row.aud === null
				? ["manager", "owner"]
				: ["owner"];
		if (!privateThread && typeof row.aud === "string" && row.aud.startsWith("[")) {
			const parsed = Schema.decodeUnknownOption(Audience)(JSON.parse(row.aud));
			if (
				parsed._tag === "Some" &&
				!parsed.value.some((id) => ["unknown", "sealed", "owner_private"].includes(id))
			)
				audience = [...new Set(parsed.value)].sort();
		}
		if (
			!scope.owner &&
			!scope.recipients.some(
				(id) => id !== "owner" && (audience.includes(id) || audience.includes("*")),
			)
		)
			continue;
		const bytes = Buffer.from(row.text),
			start = scope.start ?? 0,
			end = scope.end ?? bytes.byteLength;
		if (
			start >= end ||
			end > bytes.byteLength ||
			scope.tombstones.some((t) => t.entryId === row.id && start < t.end && end > t.start)
		)
			continue;
		const selected = bytes.subarray(start, end);
		const text = selected.toString();
		if (!Buffer.from(text).equals(selected)) continue;
		const found = text.toLowerCase().indexOf(scope.query.toLowerCase());
		if (found < 0) continue;
		const objective = Schema.decodeUnknownOption(Objective)(JSON.parse(row.body).data?.objective);
		let snippetOffset = Math.max(0, found - 64);
		if (snippetOffset && /[\udc00-\udfff]/u.test(text.charAt(snippetOffset))) snippetOffset--;
		const snippet = text.slice(snippetOffset, snippetOffset + 512).replace(/[\ud800-\udbff]$/u, "");

		hits.push({
			writtenMs: row.written_ms,
			span: {
				sourceHome: scope.scope,
				threadId: scope.threadId,
				entryId: row.id,
				entryDigest: sha256Hex(bytes),
				start,
				end,
			},
			evidenceClass: row.evidence_class,
			...(row.evidence_class === "owner"
				? {
						submission: {
							threadId: scope.threadId,
							entryId: row.id,
							submissionDigest: sha256Hex(row.body),
						},
					}
				: {}),
			audience,
			snippet,
			snippetStart: start + Buffer.byteLength(text.slice(0, snippetOffset)),
			...(objective._tag === "Some" ? { objective: objective.value } : {}),
		});
		if (hits.length === scope.limit) break;
	}
	return hits;
}
