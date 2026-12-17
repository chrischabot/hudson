import type { Database } from "bun:sqlite";
import type { InspectorPage, LogPlacement } from "@hudson/protocol/frontstage";
import { isRunEnd } from "@hudson/shared/run-end";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const PAGE_ENTRIES = 8;
const PIECE_CHARS = 1536;
const ARGUMENT_CHARS = 8192;

interface LogRow {
	readonly id: number;
	readonly kind: string;
	readonly payloadKind: string | null;
	readonly text: string;
	readonly senderKind: string | null;
	readonly toolName: string | null;
	readonly isError: number | null;
	readonly outcome: string | null;
	readonly calls: string | null;
}

const ToolCalls = Schema.fromJsonString(
	Schema.Array(
		Schema.Struct({ name: Schema.NullOr(Schema.String), args: Schema.NullOr(Schema.String) }),
	),
);

const RUN_OUTCOMES: Readonly<Record<string, string>> = {
	answered: "Run finished.",
	done: "Run finished.",
	interrupted: "Run stopped before it finished.",
};

const Arguments = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));

function argumentLines(args: string | null) {
	const raw = (args ?? "").trim();
	if (raw.length > ARGUMENT_CHARS) return `${raw.slice(0, ARGUMENT_CHARS)}…`;
	return Option.match(Schema.decodeUnknownOption(Arguments)(raw), {
		onNone: () => raw,
		onSome: (fields) =>
			Object.entries(fields)
				.map(
					([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
				)
				.join("\n"),
	});
}

function incoming(row: LogRow) {
	const owner = row.senderKind === "owner_device" || row.senderKind === "channel";
	const envelope = /^<hudson_message\b([^>]*)>\n([\s\S]*)\n<\/hudson_message>$/u.exec(row.text);
	if (owner || !envelope) return `${owner ? "Owner" : "Message"}\n${row.text}`;
	return `${/\btype="spawn_prompt"/u.test(envelope[1] ?? "") ? "Assignment" : "Message"}\n${envelope[2]}`;
}

function renderEntry(row: LogRow): string {
	switch (row.kind) {
		case "user":
			return incoming(row);
		case "assistant": {
			const calls = Option.getOrElse(
				Schema.decodeUnknownOption(ToolCalls)(row.calls ?? "[]"),
				() => [],
			).map((call) => {
				const args = argumentLines(call.args);
				return `Called ${call.name ?? "a tool"}${args && args !== "{}" ? `\n${args}` : ""}`;
			});
			return (
				[row.text ? `Reply\n${row.text}` : "", ...calls].filter(Boolean).join("\n\n") || "Reply"
			);
		}
		case "tool_result":
			return `${row.isError ? "Failed" : "Result of"} ${row.toolName ?? "a tool"}\n${row.text || "(no output)"}`;
		case "notice":
			if (isRunEnd(row.payloadKind)) {
				const outcome = row.outcome ?? "";
				return RUN_OUTCOMES[outcome] ?? `Run ended: ${outcome.replaceAll("_", " ")}.`;
			}
			return `Notice${row.text ? `\n${row.text}` : `: ${(row.payloadKind ?? "").replaceAll("_", " ")}`}`;
		case "compaction":
			return `Earlier context summarised${row.text ? `\n${row.text}` : "."}`;
		case "reset":
			return "Conversation reset.";
		case "system":
			return "Instructions updated.";
		default:
			return `${row.kind.charAt(0).toUpperCase()}${row.kind.slice(1)}${row.text ? `\n${row.text}` : ""}`;
	}
}

export function ownerLogPage(db: Database, p: typeof LogPlacement.Type): InspectorPage {
	const meta = db
		.query<{ id: number }, [string, string, string, number]>(
			"SELECT active_conversation_id AS id FROM thread_meta WHERE thread_id=? AND coalesce(project_id,account_id)=? AND host_id=? AND placement_epoch=? AND placement_state='active'",
		)
		.get(p.thread, p.scope, p.host, p.epoch);
	if (!meta) throw new Error("Worker placement changed");
	const offset = p.charOffset ?? 0;
	const rows = db
		.query<LogRow, [number, number, number]>(
			`SELECT id, kind, json_extract(payload_json,'$.kind') AS payloadKind, search_text AS text,
				json_extract(payload_json,'$.sender.kind') AS senderKind,
				json_extract(payload_json,'$.toolName') AS toolName,
				json_extract(payload_json,'$.isError') AS isError,
				json_extract(payload_json,'$.outcome') AS outcome,
				CASE WHEN kind='assistant' THEN (SELECT json_group_array(json_object('name',json_extract(value,'$.name'),'args',substr(json_extract(value,'$.argumentsJson'),1,${ARGUMENT_CHARS + 1}))) FROM json_each(payload_json,'$.toolCalls')) END AS calls
			FROM thread_entries
			WHERE conversation_id=?1 AND (id>?2 OR (id=?2 AND ?3>0))
				AND NOT (kind='notice' AND json_extract(payload_json,'$.kind')='cache_break')
			ORDER BY id LIMIT ${PAGE_ENTRIES + 1}`,
		)
		.all(meta.id, p.offset, offset);
	const pieces: string[] = [];
	let next: number | null = null;
	let charOffset = 0;
	for (const row of rows.slice(0, PAGE_ENTRIES)) {
		const text = renderEntry(row);
		const start = row.id === p.offset ? offset : 0;
		pieces.push(`${start > 0 ? "(continued)\n" : ""}${text.slice(start, start + PIECE_CHARS)}`);
		if (text.length > start + PIECE_CHARS) {
			next = row.id;
			charOffset = start + PIECE_CHARS;
			break;
		}
		if (pieces.length === PAGE_ENTRIES && rows.length > PAGE_ENTRIES) next = row.id;
	}
	return { title: "Activity log", text: pieces.join("\n\n"), next, charOffset };
}
