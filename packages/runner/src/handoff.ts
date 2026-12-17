import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import type { HarnessKind } from "@hudson/protocol/harness-models";
import { sliceUtf8Head, utf8ByteLength } from "@hudson/shared/output";
import type { ThreadEntryRow, ThreadReadTx } from "@hudson/store/journal";
import * as Effect from "effect/Effect";
import {
	HANDOFF_ENTRY_BYTES,
	HANDOFF_PLAN_BYTES,
	HANDOFF_TODOS_BYTES,
	MAX_HANDOFF_CAPSULE_BYTES,
	RunnerError,
} from "./types.ts";

const HANDOFF_SCAN_ENTRY_LIMIT = 64;

const textEncoder = new TextEncoder();

type HandoffLifecycleState = "prepared" | "pending" | "injected" | "inline" | "uncertain";

export interface HandoffState {
	readonly id: string;
	readonly state: HandoffLifecycleState;
	readonly fromHarness: HarnessKind;
	readonly upToEntryId: number;
	readonly capsuleHash: string;
	readonly summaryText?: string;
}

interface HandoffTodoItem {
	readonly content: string;
	readonly status: string;
}

interface HandoffEntryInput {
	readonly id: number;
	readonly model?: readonly unknown[];
	readonly payload?: Readonly<Record<string, unknown>>;
	readonly payload_json?: string;
}

interface BuildHandoffCapsuleOptions {
	readonly fromHarness: HarnessKind;
	readonly targetHarness: HarnessKind;
	readonly entries: readonly HandoffEntryInput[];
	readonly planMarkdown?: string;
	readonly todos?: readonly HandoffTodoItem[];
	readonly maxBytes?: number;
	readonly allowAntigravityReplay?: boolean;
}

interface BuildHandoffCapsuleResult {
	readonly handoff: HandoffState;
	readonly capsuleText: string | null;
}

export type TurnPromptAttachment =
	| {
			readonly kind: "image";
			readonly sha256?: string;
			readonly mimeType: string;
			readonly dataBase64: string;
			readonly name?: string;
	  }
	| {
			readonly kind: "file";
			readonly sha256?: string;
			readonly mimeType?: string;
			readonly stagedPath: string;
			readonly bytes?: number;
			readonly name: string;
	  };

interface FormatTurnPromptOptions {
	readonly prompt?: string;
	readonly inputText?: string;
	readonly attachments?: readonly TurnPromptAttachment[];
	readonly handoffPrefix?: string;
	readonly memoryPrefix?: string;
}

function sha256HexSync(text: string): string {
	return hexEncode(sha256(textEncoder.encode(text)));
}

export function truncateUtf8(text: string, maxBytes: number): string {
	return sliceUtf8Head(text, maxBytes).text;
}

function extractModelArray(entry: HandoffEntryInput): readonly unknown[] | undefined {
	if (Array.isArray(entry.model)) return entry.model;
	if (entry.payload && Array.isArray(entry.payload.model)) {
		return entry.payload.model;
	}
	if (typeof entry.payload_json === "string" && entry.payload_json.length > 0) {
		try {
			const parsed: unknown = JSON.parse(entry.payload_json);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const record = parsed as Record<string, unknown>;
				if (Array.isArray(record.model)) return record.model;
				if (typeof record.role === "string" && "content" in record) return [record];
				if (typeof record.text === "string") {
					const role = typeof record.role === "string" ? record.role : "user";
					return [{ role, content: record.text }];
				}
			}
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function extractEntryText(entry: HandoffEntryInput): string | undefined {
	const model = extractModelArray(entry);
	if (!model) return undefined;
	const parts: string[] = [];
	for (const message of model) {
		if (!message || typeof message !== "object") continue;
		const msg = message as Record<string, unknown>;
		const role = typeof msg.role === "string" ? msg.role : "unknown";
		const content = msg.content;
		if (typeof content === "string" && content.trim().length > 0) {
			parts.push(`${role}: ${content.trim()}`);
			continue;
		}
		if (Array.isArray(content)) {
			const textChunks: string[] = [];
			for (const block of content) {
				if (
					block &&
					typeof block === "object" &&
					(block as Record<string, unknown>).type === "text" &&
					typeof (block as Record<string, unknown>).text === "string"
				) {
					const trimmed = ((block as Record<string, unknown>).text as string).trim();
					if (trimmed.length > 0) textChunks.push(trimmed);
				}
			}
			if (textChunks.length > 0) parts.push(`${role}: ${textChunks.join("\n")}`);
		}
	}
	return parts.length > 0 ? parts.join("\n") : undefined;
}

function isCrossModelReplayAllowed(
	targetHarness: HarnessKind,
	options?: { readonly allowAntigravityReplay?: boolean },
): boolean {
	// invariant(01 §2.1): antigravity operates in strict thin-client posture with cross-model transcript replay disabled unless explicitly permitted.
	if (targetHarness === "antigravity" && options?.allowAntigravityReplay !== true) {
		return false;
	}
	return true;
}

export function buildHandoffCapsule(
	options: BuildHandoffCapsuleOptions,
): BuildHandoffCapsuleResult {
	const upToEntryId = options.entries.at(-1)?.id ?? 0;
	if (!isCrossModelReplayAllowed(options.targetHarness, options)) {
		const hash = sha256HexSync(`blocked:${upToEntryId}`);
		return {
			handoff: {
				id: `ho_${hash.slice(0, 16)}`,
				state: "inline",
				fromHarness: options.fromHarness,
				upToEntryId,
				capsuleHash: hash,
			},
			capsuleText: null,
		};
	}

	const maxBytes = options.maxBytes ?? MAX_HANDOFF_CAPSULE_BYTES;
	const sections: string[] = [
		`[Hudson Cross-Harness Handoff from ${options.fromHarness} through entry #${upToEntryId}]`,
	];

	const trimmedPlan = options.planMarkdown?.trim();
	if (trimmedPlan && trimmedPlan.length > 0) {
		sections.push(`## Active Plan\n${truncateUtf8(trimmedPlan, HANDOFF_PLAN_BYTES)}`);
	}

	if (options.todos && options.todos.length > 0) {
		const lines = options.todos.map((item) => `- [${item.status}] ${item.content}`);
		sections.push(`## Todos\n${truncateUtf8(lines.join("\n"), HANDOFF_TODOS_BYTES)}`);
	}

	const turnBlocks: string[] = [];
	const historyTitle = "## Recent Conversation\n";
	let usedBytes = utf8ByteLength(`${sections.join("\n\n")}\n\n${historyTitle}`);

	for (let i = options.entries.length - 1; i >= 0; i--) {
		const entry = options.entries[i];
		if (!entry) continue;
		const text = extractEntryText(entry);
		if (!text) continue;
		const block = `[Entry #${entry.id}]\n${truncateUtf8(text, HANDOFF_ENTRY_BYTES)}`;
		const blockBytes = utf8ByteLength(block) + 2;
		if (usedBytes + blockBytes > maxBytes) break;
		turnBlocks.push(block);
		usedBytes += blockBytes;
	}

	turnBlocks.reverse();
	if (turnBlocks.length > 0) {
		sections.push(historyTitle + turnBlocks.join("\n\n"));
	}

	const capsuleText = truncateUtf8(sections.join("\n\n"), maxBytes);
	const capsuleHash = sha256HexSync(capsuleText);
	return {
		handoff: {
			id: `ho_${capsuleHash.slice(0, 16)}`,
			state: "prepared",
			fromHarness: options.fromHarness,
			upToEntryId,
			capsuleHash,
			summaryText: capsuleText,
		},
		capsuleText,
	};
}

function readLatestDocumentPayload(
	tx: ThreadReadTx,
	conversationId: number,
	kind: string,
): Record<string, unknown> | undefined {
	const snap = tx.getDocumentAsOf(
		{
			kind,
			scopeKind: "conversation",
			ownerId: conversationId,
			isFamily: false,
		},
		Number.MAX_SAFE_INTEGER,
	);
	const rawJson = snap?.deltaRevisions.at(-1)?.payload_json ?? snap?.baseRevision?.payload_json;
	if (!rawJson) return undefined;
	try {
		const parsed: unknown = JSON.parse(rawJson);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function extractPlanMarkdownFromDoc(doc: Record<string, unknown> | undefined): string | undefined {
	if (!doc) return undefined;
	if (typeof doc.markdown === "string" && doc.markdown.trim().length > 0) {
		return doc.markdown;
	}
	return undefined;
}

function extractTodosFromDoc(
	doc: Record<string, unknown> | undefined,
): readonly HandoffTodoItem[] | undefined {
	if (!doc) return undefined;
	const rawList = Array.isArray(doc.plan)
		? doc.plan
		: Array.isArray(doc.items)
			? doc.items
			: undefined;
	if (!rawList || rawList.length === 0) return undefined;
	const todos: HandoffTodoItem[] = [];
	for (const raw of rawList) {
		if (!raw || typeof raw !== "object") continue;
		const row = raw as Record<string, unknown>;
		const content =
			typeof row.step === "string"
				? row.step
				: typeof row.content === "string"
					? row.content
					: typeof row.title === "string"
						? row.title
						: "";
		if (!content) continue;
		const status = typeof row.status === "string" ? row.status : "pending";
		todos.push({ content, status });
	}
	return todos.length > 0 ? todos : undefined;
}

export function prepareConversationHandoffFromTx(
	tx: ThreadReadTx,
	conversationId: number,
	fromHarness: HarnessKind,
	targetHarness: HarnessKind,
	options?: { readonly maxBytes?: number; readonly allowAntigravityReplay?: boolean },
): BuildHandoffCapsuleResult {
	const recentDesc = tx.all<ThreadEntryRow>(
		"SELECT * FROM thread_entries WHERE conversation_id = ? ORDER BY id DESC LIMIT ?",
		conversationId,
		HANDOFF_SCAN_ENTRY_LIMIT,
	);
	const entries = [...recentDesc].reverse();
	const planDoc = readLatestDocumentPayload(tx, conversationId, "hudson.plan");
	const todosDoc = readLatestDocumentPayload(tx, conversationId, "hudson.todos");
	const planMarkdown = extractPlanMarkdownFromDoc(planDoc);
	const todos = extractTodosFromDoc(todosDoc);
	return buildHandoffCapsule({
		fromHarness,
		targetHarness,
		entries,
		...(planMarkdown !== undefined ? { planMarkdown } : {}),
		...(todos !== undefined ? { todos } : {}),
		...(options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
		...(options?.allowAntigravityReplay !== undefined
			? { allowAntigravityReplay: options.allowAntigravityReplay }
			: {}),
	});
}

export function canAttemptHandoffDelivery(handoff: HandoffState | undefined): boolean {
	// invariant(02 §2.1): never silently resend a pending or uncertain handoff capsule.
	return handoff !== undefined && handoff.state === "prepared" && Boolean(handoff.summaryText);
}

const VALID_HANDOFF_TRANSITIONS: Readonly<
	Record<HandoffLifecycleState, ReadonlySet<HandoffLifecycleState>>
> = Object.freeze({
	prepared: new Set<HandoffLifecycleState>(["pending"]),
	pending: new Set<HandoffLifecycleState>(["injected", "inline", "uncertain"]),
	injected: new Set<HandoffLifecycleState>(),
	inline: new Set<HandoffLifecycleState>(),
	uncertain: new Set<HandoffLifecycleState>(),
});

export function transitionHandoffState(
	current: HandoffState,
	next: HandoffLifecycleState,
): Effect.Effect<HandoffState, RunnerError> {
	if (
		current.state === next &&
		(next === "injected" || next === "inline" || next === "uncertain")
	) {
		return Effect.succeed(current);
	}
	if (!VALID_HANDOFF_TRANSITIONS[current.state].has(next)) {
		return Effect.fail(
			new RunnerError({
				code: "handoff_blocked",
				message: `Invalid handoff state transition: ${current.state} -> ${next}`,
			}),
		);
	}
	return Effect.succeed({
		...current,
		state: next,
	});
}

export function formatTurnPromptText(request: FormatTurnPromptOptions): string {
	const inputText = request.prompt ?? request.inputText ?? "";
	const fileLines = (request.attachments ?? [])
		.filter(
			(att): att is Extract<TurnPromptAttachment, { readonly kind: "file" }> => att.kind === "file",
		)
		.map((att) => `[Attached file: ${att.name} (${att.stagedPath})]`);
	return [request.handoffPrefix, request.memoryPrefix, inputText, ...fileLines]
		.filter((part): part is string => typeof part === "string" && part.length > 0)
		.join("\n\n");
}
