import { canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import type { PlacementState } from "../errors.ts";
import type { SqliteReadSyncTx } from "../sqlite.ts";
import type {
	CommandState,
	InteractionStatus,
	RefusalCode,
	RefusalReason,
	TaskStatus,
} from "./types.ts";

const KNOWN_TASK_PHASES: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
	"hudson.turn": new Set([
		"prepare",
		"request",
		"retry",
		"poll",
		"tools",
		"afterTools",
		"finish",
		"drain",
		"yield",
	]),
	"hudson.tool": new Set(["prepare", "beforeTool", "execute", "parked", "afterTool", "finish"]),
	"hudson.compaction": new Set(["prepare", "request", "apply", "finish"]),
	"hudson.external_run": new Set(["prepare", "spawn", "running", "drain", "finish"]),
	"hudson.hook": new Set(["prepare", "running", "finish"]),
});

export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
	"completed",
	"failed",
	"aborted",
]);

export const TERMINAL_COMMAND_STATES: ReadonlySet<CommandState> = new Set([
	"exited",
	"interrupted",
	"unknown",
]);

export const SAME_EPOCH_PLACEMENT_TRANSITIONS: Readonly<
	Record<PlacementState, ReadonlySet<PlacementState>>
> = Object.freeze({
	active: new Set<PlacementState>(["active", "quiescing", "migrating", "released", "forked"]),
	quiescing: new Set<PlacementState>(["quiescing", "active", "migrating", "released", "forked"]),
	migrating: new Set<PlacementState>(["migrating", "released"]),
	forked: new Set<PlacementState>(["forked", "released"]),
	released: new Set<PlacementState>(["released"]),
});

export const INTERACTION_ANSWER_RECEIPT_PREFIX = "__hudson_interaction_answer__:";
export const textEncoder = new TextEncoder();

export function interactionAnswerReceiptKey(interactionId: string, answerId: string): string {
	const digest = hexEncode(sha256(textEncoder.encode(canonicalJson([interactionId, answerId]))));
	return `${INTERACTION_ANSWER_RECEIPT_PREFIX}${digest}`;
}

export function assertValidExplicitRecordId(id: number, label: string): void {
	if (!Number.isSafeInteger(id) || id < 1 || id >= Number.MAX_SAFE_INTEGER) {
		refuse(
			"invalid_op",
			`${label} must be a positive safe integer strictly less than Number.MAX_SAFE_INTEGER`,
		);
	}
}

export function assertValidJsonObjectString(value: string, label: string): void {
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		refuse("invalid_task_payload", `Malformed JSON in ${label}`);
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		refuse("invalid_task_payload", `${label} must be a JSON object`);
	}
}

export function assertValidTaskKindAndPhase(kind: string, phase: string): void {
	const phases = Object.hasOwn(KNOWN_TASK_PHASES, kind) ? KNOWN_TASK_PHASES[kind] : undefined;
	if (!phases) {
		refuse("invalid_task_payload", `Unknown task kind "${kind}"`);
	}
	if (!phases.has(phase)) {
		refuse("invalid_task_payload", `Invalid phase "${phase}" for task kind "${kind}"`);
	}
}

export function assertValidTaskStateInvariants(
	tx: SqliteReadSyncTx,
	taskId: number | undefined,
	status: TaskStatus,
	wakeAtMs: number | null,
	wakeKey: string | null,
): void {
	if (status === "sleeping") {
		const hasWakeAt = wakeAtMs !== null && Number.isFinite(wakeAtMs);
		const hasWakeKey = wakeKey !== null && wakeKey.length > 0;
		if (!hasWakeAt && !hasWakeKey) {
			refuse("invalid_task_payload", "Sleeping task requires wakeAtMs or wakeKey");
		}
		if (hasWakeKey) {
			const linkedInteraction = tx.get<{ status: InteractionStatus }>(
				"SELECT status FROM thread_interactions WHERE id = ?",
				wakeKey,
			);
			if (linkedInteraction) {
				refuse(
					"invalid_task_payload",
					`Sleeping task cannot use interaction wakeKey "${wakeKey}" (${linkedInteraction.status}); use parked status for interaction waits`,
				);
			}
		}
	}
	if (status === "parked") {
		if (!wakeKey || wakeKey.length === 0) {
			refuse(
				"invalid_task_payload",
				"Parked task requires wakeKey referencing an open interaction",
			);
		}
		if (taskId === undefined) {
			refuse(
				"invalid_task_payload",
				"Parked task must be parked via ParkToolWithInteraction or reference an existing open interaction",
			);
		}
		const interaction = tx.get<{ id: string }>(
			"SELECT id FROM thread_interactions WHERE id = ? AND task_id = ? AND status = 'open'",
			wakeKey,
			taskId,
		);
		if (!interaction) {
			refuse(
				"invalid_task_payload",
				`Parked task ${taskId} requires an open interaction "${wakeKey}"`,
			);
		}
	}
}

export class LogicalRefusalSignal {
	constructor(readonly reason: RefusalReason) {}
}

export function refuse(
	code: RefusalCode,
	message: string,
	detail?: Readonly<Record<string, unknown>>,
): never {
	throw new LogicalRefusalSignal({
		code,
		message,
		...(detail !== undefined ? { detail } : {}),
	});
}

export function assertValidJsonString(value: string, label: string): void {
	try {
		JSON.parse(value);
	} catch {
		refuse("invalid_task_payload", `Malformed JSON in ${label}`);
	}
}

export function isEntryVisibleInConversation(
	tx: SqliteReadSyncTx,
	conversationId: number,
	targetEntryId: number,
	maxEntryIdInCurrentConversation?: number,
): boolean {
	const target = tx.get<{ id: number; conversation_id: number }>(
		"SELECT id, conversation_id FROM thread_entries WHERE id = ?",
		targetEntryId,
	);
	if (!target) return false;

	const visited = new Set<number>();
	let currentConvId: number | null = conversationId;
	let cutoff: number | undefined = maxEntryIdInCurrentConversation;

	while (currentConvId !== null) {
		if (visited.has(currentConvId)) return false;
		visited.add(currentConvId);

		if (target.conversation_id === currentConvId) {
			return cutoff === undefined ? true : target.id <= cutoff;
		}

		const conv:
			| {
					readonly parent_conversation_id: number | null;
					readonly parent_entry_id: number | null;
			  }
			| undefined = tx.get<{
			parent_conversation_id: number | null;
			parent_entry_id: number | null;
		}>(
			"SELECT parent_conversation_id, parent_entry_id FROM thread_conversations WHERE id = ?",
			currentConvId,
		);
		if (!conv || conv.parent_conversation_id === null || conv.parent_entry_id === null) {
			return false;
		}
		cutoff = cutoff === undefined ? conv.parent_entry_id : Math.min(cutoff, conv.parent_entry_id);
		currentConvId = conv.parent_conversation_id;
	}

	return false;
}

export interface BatchMutableState {
	nextRecordId: number;
	currentSeq: number;
	maxUsedSeq: number;
	writerEpoch: number;
	placementEpoch: number;
	placementState: PlacementState;
	hostId: string;
	readonly touchedConversations: Set<number>;
	threadWide: boolean;
}

export function mintRecordId(state: BatchMutableState): number {
	if (
		!Number.isSafeInteger(state.nextRecordId) ||
		state.nextRecordId < 1 ||
		state.nextRecordId >= Number.MAX_SAFE_INTEGER
	) {
		refuse(
			"invalid_op",
			"Thread record ID space exhausted (next_record_id reached Number.MAX_SAFE_INTEGER)",
		);
	}
	const minted = state.nextRecordId;
	state.nextRecordId += 1;
	return minted;
}

export function allocateSeqAtLeast(state: BatchMutableState, minSeq: number): number {
	if (minSeq > state.currentSeq) {
		state.currentSeq = minSeq;
	}
	if (state.currentSeq > state.maxUsedSeq) {
		state.maxUsedSeq = state.currentSeq;
	}
	return state.currentSeq;
}
