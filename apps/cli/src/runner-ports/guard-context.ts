import type { JudgeContext } from "@hudson/policy/guard";
import type { ThreadJournalService, ThreadReadTx } from "@hudson/store/journal";
import * as Effect from "effect/Effect";

const OWNER_EVIDENCE_CHARS = 16_000;
const TASK_CHARS = 4_000;

export const record = (value: unknown): Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};

export const parsed = (json: string | null) => {
	try {
		return record(json === null ? undefined : JSON.parse(json));
	} catch {
		return {};
	}
};

const textOf = (payload: Record<string, unknown>) =>
	typeof payload.text === "string"
		? payload.text
		: Array.isArray(payload.content)
			? payload.content
					.flatMap((part) => {
						const p = record(part);
						return p.type === "text" && typeof p.text === "string" ? [p.text] : [];
					})
					.join("\n")
			: "";

const ownerClass = (sender: Record<string, unknown>) =>
	sender.humanVerified !== true
		? undefined
		: sender.kind === "owner_device"
			? ("owner" as const)
			: sender.kind === "channel"
				? ("owner_channel" as const)
				: undefined;

const ownerEntries = (tx: ThreadReadTx, conversationId: number): JudgeContext["entries"] => {
	const rows = tx.all<{ payload_json: string; created_ms: number }>(
		"SELECT payload_json, created_ms FROM thread_entries WHERE conversation_id = ? AND kind = 'user' ORDER BY id DESC LIMIT 200",
		conversationId,
	);
	const words: JudgeContext["entries"][number][] = [];
	let length = 0;
	for (const row of rows) {
		const payload = parsed(row.payload_json);
		const sender = record(payload.sender);
		const origin = ownerClass(sender);
		const text = textOf(payload).trim();
		if (!origin || !text) continue;
		words.push({
			origin: {
				class: origin,
				receivedAt: new Date(row.created_ms).toISOString(),
				channel: origin === "owner_channel" && typeof sender.id === "string" ? sender.id : "device",
			},
			text,
		});
		length += text.length;
		if (length >= OWNER_EVIDENCE_CHARS) break;
	}
	return words.reverse();
};

const taskOf = (tx: ThreadReadTx, turnCreatedMs: number, conversationId: number) => {
	const row = tx.get<{ id: number; payload_json: string }>(
		"SELECT id, payload_json FROM thread_submissions WHERE conversation_id = ? AND created_ms <= ? ORDER BY id DESC LIMIT 1",
		conversationId,
		turnCreatedMs,
	);
	if (!row) return [];
	const payload = parsed(row.payload_json);
	const sender = record(payload.sender);
	if (sender.kind !== "agent" && sender.kind !== "service") return [];
	const assignment = textOf(payload).trim().slice(0, TASK_CHARS);
	return assignment
		? [{ assignment, derivedFrom: `${String(sender.kind)}:${String(sender.id ?? row.id)}` }]
		: [];
};

export const makeGuardContext =
	(journal: ThreadJournalService) =>
	(
		taskId: number,
	): Effect.Effect<Pick<JudgeContext, "entries" | "task"> & { readonly workKind: string }> =>
		journal
			.read((tx) => {
				const meta = tx.getMeta();
				let turn = tx.getTask(taskId);
				while (turn?.owner_task_id) turn = tx.getTask(turn.owner_task_id);
				const conversationId = turn?.conversation_id ?? meta.active_conversation_id;
				return {
					entries: ownerEntries(tx, conversationId),
					task: turn ? taskOf(tx, turn.created_ms, conversationId) : [],
					workKind: meta.work_kind ?? (meta.kind === "direct" ? "coding" : meta.kind),
				};
			})
			.pipe(Effect.orElseSucceed(() => ({ entries: [], task: [], workKind: "general" })));
