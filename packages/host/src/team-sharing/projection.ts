import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	type ProjectedJournalEntry,
	type ProjectedTranscriptItem,
	TEAM_PROJECTION_PAYLOAD_BUDGET_BYTES,
	TEAM_WIRE_MAX_BYTES,
	TEAM_WIRE_OPAQUE_ERROR,
	type TeamReplyDto,
	type TeamThreadProjectionDto,
	TeamThreadProjectionDtoSchema,
	utf8ByteLength,
} from "@hudson/protocol/team-sharing";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { DeliveryLedgerService } from "../deliveries.ts";
import { HostCallError } from "../errors.ts";
import type { HostStoreWorkerService } from "../store.ts";

export interface RawTeamTranscriptItem {
	readonly kind: string;
	readonly id: string;
	readonly at: number;
	readonly text?: string;
	readonly [key: string]: unknown;
}

export interface RawTeamJournalEntry {
	readonly kind: string;
	readonly id: string;
	readonly at: number;
	readonly text?: string;
	readonly [key: string]: unknown;
}

interface ProjectThreadInput {
	readonly shareId: string;
	readonly threadId: string;
	readonly title: string;
	readonly items: readonly RawTeamTranscriptItem[];
	readonly journal: readonly RawTeamJournalEntry[];
	readonly maxWireBytes?: number;
	readonly payloadBudgetBytes?: number;
}

const ALLOWED_TRANSCRIPT_KINDS = new Set<string>(["user", "assistant"]);
const ALLOWED_JOURNAL_KINDS = new Set<string>(["milestone", "plan", "brief", "request_settled"]);

function sanitizeTitle(title: string): string {
	let out = "";
	for (let i = 0; i < title.length; i += 1) {
		const code = title.charCodeAt(i);
		out += code <= 0x1f || code === 0x7f ? " " : (title[i] ?? "");
	}
	return out.trim().slice(0, 512);
}

function utf8Truncate(
	text: string,
	maxBytes: number,
): { readonly text: string; readonly cut: boolean } {
	if (maxBytes <= 0) return { text: "", cut: text.length > 0 };
	if (utf8ByteLength(text) <= maxBytes) return { text, cut: false };
	let low = 0;
	let high = text.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		let sliceEnd = mid;
		const code = text.charCodeAt(sliceEnd - 1);
		if (code >= 0xd800 && code <= 0xdbff) {
			sliceEnd -= 1;
		}
		if (utf8ByteLength(text.slice(0, sliceEnd)) <= maxBytes) {
			low = mid;
		} else {
			high = mid - 1;
		}
	}
	let end = low;
	if (end > 0) {
		const lastCode = text.charCodeAt(end - 1);
		if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
			end -= 1;
		}
	}
	return { text: text.slice(0, end), cut: true };
}

function buildDto(
	shareId: string,
	threadId: string,
	title: string,
	truncated: boolean,
	items: readonly ProjectedTranscriptItem[],
	journal: readonly ProjectedJournalEntry[],
): TeamThreadProjectionDto {
	return {
		shareId,
		threadId,
		title,
		truncated,
		items,
		journal,
	};
}

function fitsBudget(
	dto: TeamThreadProjectionDto,
	payloadBudgetBytes: number,
	maxWireBytes: number,
): boolean {
	const payloadBytes = utf8ByteLength(JSON.stringify({ items: dto.items, journal: dto.journal }));
	if (payloadBytes > payloadBudgetBytes) return false;
	return utf8ByteLength(JSON.stringify(dto)) <= maxWireBytes;
}

export function projectThreadForTeam(input: ProjectThreadInput): TeamThreadProjectionDto {
	const maxWireBytes = Math.min(TEAM_WIRE_MAX_BYTES, input.maxWireBytes ?? TEAM_WIRE_MAX_BYTES);
	const payloadBudgetBytes = Math.min(
		maxWireBytes,
		input.payloadBudgetBytes ?? TEAM_PROJECTION_PAYLOAD_BUDGET_BYTES,
	);
	const title = sanitizeTitle(input.title);

	const projectedItems: ProjectedTranscriptItem[] = [];
	for (const raw of input.items) {
		if (!ALLOWED_TRANSCRIPT_KINDS.has(raw.kind)) continue;
		const text = typeof raw.text === "string" ? raw.text : "";
		projectedItems.push({
			kind: raw.kind as "user" | "assistant",
			id: String(raw.id).slice(0, 128),
			at: Math.max(0, Math.trunc(raw.at)),
			text,
		});
	}

	const projectedJournal: ProjectedJournalEntry[] = [];
	for (const raw of input.journal) {
		if (!ALLOWED_JOURNAL_KINDS.has(raw.kind)) continue;
		const text = typeof raw.text === "string" ? raw.text : "";
		projectedJournal.push({
			id: String(raw.id).slice(0, 128),
			at: Math.max(0, Math.trunc(raw.at)),
			kind: raw.kind as ProjectedJournalEntry["kind"],
			text,
		});
	}

	const fullDto = buildDto(
		input.shareId,
		input.threadId,
		title,
		false,
		projectedItems,
		projectedJournal,
	);
	if (fitsBudget(fullDto, payloadBudgetBytes, maxWireBytes)) {
		return Schema.decodeUnknownSync(TeamThreadProjectionDtoSchema)(fullDto);
	}

	type TaggedEntry =
		| { readonly bucket: "item"; readonly item: ProjectedTranscriptItem }
		| { readonly bucket: "journal"; readonly entry: ProjectedJournalEntry };

	const combined: TaggedEntry[] = [
		...projectedItems.map((item) => ({ bucket: "item" as const, item })),
		...projectedJournal.map((entry) => ({ bucket: "journal" as const, entry })),
	];

	const sliceForCount = (count: number, truncated: boolean): TeamThreadProjectionDto => {
		const tail = combined.slice(Math.max(0, combined.length - count));
		const items: ProjectedTranscriptItem[] = [];
		const journal: ProjectedJournalEntry[] = [];
		for (const row of tail) {
			if (row.bucket === "item") items.push(row.item);
			else journal.push(row.entry);
		}
		return buildDto(input.shareId, input.threadId, title, truncated, items, journal);
	};

	let low = 0;
	let high = combined.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		const candidate = sliceForCount(mid, true);
		if (fitsBudget(candidate, payloadBudgetBytes, maxWireBytes)) {
			low = mid;
		} else {
			high = mid - 1;
		}
	}

	if (low > 0) {
		return Schema.decodeUnknownSync(TeamThreadProjectionDtoSchema)(sliceForCount(low, true));
	}

	const newest = combined.at(-1);
	if (!newest) {
		return Schema.decodeUnknownSync(TeamThreadProjectionDtoSchema)(
			buildDto(input.shareId, input.threadId, title, true, [], []),
		);
	}

	const textBudget = Math.max(0, payloadBudgetBytes - 512);
	if (newest.bucket === "item") {
		const clipped = utf8Truncate(newest.item.text, textBudget);
		const dto = buildDto(
			input.shareId,
			input.threadId,
			title,
			true,
			[{ ...newest.item, text: clipped.text }],
			[],
		);
		if (fitsBudget(dto, payloadBudgetBytes, maxWireBytes)) {
			return Schema.decodeUnknownSync(TeamThreadProjectionDtoSchema)(dto);
		}
	} else {
		const clipped = utf8Truncate(newest.entry.text, textBudget);
		const dto = buildDto(
			input.shareId,
			input.threadId,
			title,
			true,
			[],
			[{ ...newest.entry, text: clipped.text }],
		);
		if (fitsBudget(dto, payloadBudgetBytes, maxWireBytes)) {
			return Schema.decodeUnknownSync(TeamThreadProjectionDtoSchema)(dto);
		}
	}

	return Schema.decodeUnknownSync(TeamThreadProjectionDtoSchema)(
		buildDto(input.shareId, input.threadId, title, true, [], []),
	);
}

function extractSnapshotText(payloadJson: string): string {
	try {
		const raw = JSON.parse(payloadJson) as Record<string, unknown>;
		if (typeof raw.text === "string" && raw.text.trim().length > 0) return raw.text;
		if (typeof raw.summary === "string" && raw.summary.trim().length > 0) return raw.summary;
		if (Array.isArray(raw.content)) {
			const parts: string[] = [];
			for (const block of raw.content) {
				if (
					block &&
					typeof block === "object" &&
					typeof (block as { readonly text?: unknown }).text === "string"
				) {
					parts.push((block as { readonly text: string }).text);
				}
			}
			return parts.join("\n");
		}
	} catch {}
	return "";
}

function readThreadProjectionSnapshotFromDb(
	dbPath: string,
	title: string,
	conversationId: number,
): {
	readonly title: string;
	readonly items: readonly RawTeamTranscriptItem[];
	readonly journal: readonly RawTeamJournalEntry[];
} {
	if (!existsSync(dbPath)) {
		return { title, items: [], journal: [] };
	}
	let db: Database | undefined;
	try {
		db = new Database(dbPath, { readonly: true, create: false });
		db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 200;");
		const rows = db
			.query<
				{
					readonly id: number;
					readonly kind: string;
					readonly created_ms: number;
					readonly payload_json: string;
				},
				[number]
			>(
				"SELECT id, kind, created_ms, payload_json FROM thread_entries WHERE conversation_id = ? ORDER BY id ASC LIMIT 500",
			)
			.all(conversationId);
		const items: RawTeamTranscriptItem[] = [];
		const journal: RawTeamJournalEntry[] = [];
		for (const row of rows) {
			const text = extractSnapshotText(row.payload_json);
			if (ALLOWED_TRANSCRIPT_KINDS.has(row.kind)) {
				items.push({ kind: row.kind, id: String(row.id), at: row.created_ms, text });
			} else if (ALLOWED_JOURNAL_KINDS.has(row.kind)) {
				journal.push({ kind: row.kind, id: String(row.id), at: row.created_ms, text });
			}
		}
		return { title, items, journal };
	} catch {
		return { title, items: [], journal: [] };
	} finally {
		db?.close();
	}
}

export interface HostTeamDispatchHooksDeps {
	readonly store: HostStoreWorkerService;
	readonly deliveries: DeliveryLedgerService;
	readonly defaultCheckoutPath: string;
}

const mapDispatchErr = (error: unknown) =>
	error instanceof HostCallError
		? error
		: new HostCallError({
				code: "unavailable",
				message: error instanceof Error ? error.message : String(error),
			});

export function makeHostTeamDispatchHooks(deps: HostTeamDispatchHooksDeps) {
	return {
		checkoutPath: deps.defaultCheckoutPath,
		resolveCheckoutPath: (threadId: string) =>
			deps.store
				.read((tx) =>
					tx.get<{ readonly directory_path: string }>(
						"SELECT directory_path FROM threads WHERE thread_id = ? AND lifecycle != 'deleted'",
						threadId,
					),
				)
				.pipe(
					Effect.map((row) => row?.directory_path),
					Effect.mapError(mapDispatchErr),
				),
		readSnapshot: (threadId: string) =>
			deps.store
				.read((tx) =>
					tx.get<{
						readonly title: string;
						readonly directory_path: string;
						readonly active_conversation_id: number;
						readonly lifecycle: string;
						readonly placement_state: string;
					}>(
						"SELECT title, directory_path, active_conversation_id, lifecycle, placement_state FROM threads WHERE thread_id = ?",
						threadId,
					),
				)
				.pipe(
					Effect.mapError(mapDispatchErr),
					Effect.map((row) => {
						if (!row || row.lifecycle === "deleted" || row.placement_state !== "here") {
							return { title: "", items: [], journal: [] };
						}
						return readThreadProjectionSnapshotFromDb(
							join(row.directory_path, "thread.sqlite"),
							row.title,
							row.active_conversation_id,
						);
					}),
				),
		admitDelivery: (payload: {
			readonly requestId: string;
			readonly peerId: string;
			readonly shareId: string;
			readonly threadId: string;
			readonly framedPrompt: string;
			readonly deliveryMode: "queue";
			readonly turnShape: "external_team";
			readonly principal: "external_team";
			readonly allowedTools: readonly string[];
			readonly sandboxedCheckout: { readonly checkoutPath: string; readonly gitCommonDir: string };
		}) =>
			Effect.gen(function* () {
				const threadRow = yield* deps.store
					.read((tx) =>
						tx.get<{ readonly placement_epoch: number }>(
							"SELECT placement_epoch FROM threads WHERE thread_id = ? AND placement_state = 'here' AND lifecycle != 'deleted'",
							payload.threadId,
						),
					)
					.pipe(Effect.mapError(mapDispatchErr));
				if (!threadRow) {
					return yield* new HostCallError({
						code: "not_found",
						message: TEAM_WIRE_OPAQUE_ERROR.message,
					});
				}
				yield* deps.deliveries
					.admit({
						threadId: payload.threadId,
						requestId: payload.requestId,
						kind: "message",
						sender: {
							type: "external_team",
							peerId: payload.peerId,
							shareId: payload.shareId,
							principal: payload.principal,
						},
						payload: {
							text: payload.framedPrompt,
							deliveryMode: payload.deliveryMode,
							turnShape: payload.turnShape,
							allowedTools: payload.allowedTools,
							sandboxedCheckout: payload.sandboxedCheckout,
						},
						placementEpoch: threadRow.placement_epoch,
					})
					.pipe(Effect.mapError(mapDispatchErr));
			}),
		onPersistReply: (reply: TeamReplyDto) =>
			deps.store
				.write(
					(tx, nowMs) => {
						tx.run(
							`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
							 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
							`team_reply:${reply.requestId}`,
							JSON.stringify(reply),
							nowMs,
						);
					},
					{ durable: true },
				)
				.pipe(Effect.asVoid, Effect.mapError(mapDispatchErr)),
	};
}
