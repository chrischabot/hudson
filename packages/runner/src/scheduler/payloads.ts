import type { InferenceResponse } from "@hudson/inference/types";
import type { ThreadReadTx, ThreadSubmissionRow } from "@hudson/store/journal";
import { parseJsonObject } from "./parsing.ts";
import type { LivePartialDocumentPayload, PromptProvenance } from "./types.ts";

export function buildAssistantEntryPayload(
	response: InferenceResponse,
	opsReceiptsOnly: boolean,
	promptProvenance?: PromptProvenance,
): {
	readonly payloadJson: string;
	readonly searchText: string;
} {
	const contentParts: Record<string, unknown>[] = [];
	if (response.text.length > 0) {
		contentParts.push({ type: "text", text: response.text });
	}
	for (const call of response.toolCalls) {
		contentParts.push({
			type: "toolCall",
			id: call.callId,
			name: call.name,
			arguments: call.argumentsJson,
		});
	}
	const payload = {
		v: 1,
		kind: "assistant",
		...(opsReceiptsOnly ? { opsReceiptsOnly: true } : {}),
		...(promptProvenance ? { promptProvenance } : {}),
		responseId: response.responseId,
		modelId: response.model,
		provider: response.provider,
		...(response.run ? { run: response.run } : {}),
		stopReason: response.stopReason,
		aborted: response.stopReason === "aborted",
		text: response.text,
		...(response.reasoningSummary !== undefined
			? { reasoningSummary: response.reasoningSummary }
			: {}),
		...(response.encryptedReasoning !== undefined
			? { encryptedReasoning: response.encryptedReasoning }
			: {}),
		toolCalls: response.toolCalls,
		model: [
			{
				role: "assistant",
				content: contentParts.length > 0 ? contentParts : [{ type: "text", text: "" }],
			},
		],
	};
	return {
		payloadJson: JSON.stringify(payload),
		searchText: response.text,
	};
}

export function buildAbortedPartialEntryPayload(
	live: LivePartialDocumentPayload,
	provider: string,
): {
	readonly payloadJson: string;
	readonly searchText: string;
} {
	const payload = {
		v: 1,
		kind: "assistant",
		...(live.promptProvenance ? { promptProvenance: live.promptProvenance } : {}),
		responseId: `aborted-partial-${live.taskId}-${live.attempt}`,
		modelId: live.model,
		provider,
		stopReason: "aborted",
		aborted: true,
		partialRecovered: true,
		text: live.text,
		...(live.reasoning.length > 0 ? { reasoningSummary: live.reasoning } : {}),
		toolCalls: [],
		model: [
			{
				role: "assistant",
				content: [{ type: "text", text: live.text }],
			},
		],
	};
	return {
		payloadJson: JSON.stringify(payload),
		searchText: live.text,
	};
}

export function findKeepWatermarkRecordId(tx: ThreadReadTx, conversationId: number): number {
	const events = tx.all<{ readonly detail_json: string }>(
		"SELECT detail_json FROM thread_events WHERE kind = 'interrupt' ORDER BY id DESC",
	);
	let maxWatermark = 0;
	for (const event of events) {
		const detail = parseJsonObject(event.detail_json);
		if (
			detail.queuePolicy === "keep" &&
			detail.keepConversationId === conversationId &&
			typeof detail.keepThroughRecordId === "number" &&
			Number.isSafeInteger(detail.keepThroughRecordId) &&
			detail.keepThroughRecordId > maxWatermark
		) {
			maxWatermark = detail.keepThroughRecordId;
		}
	}
	return maxWatermark;
}

export function buildUserSubmissionEntryPayload(sub: ThreadSubmissionRow): {
	readonly payloadJson: string;
	readonly searchText: string;
} {
	const subPayload = parseJsonObject(sub.payload_json);
	const text = typeof subPayload.text === "string" ? subPayload.text : "";
	const payload = {
		v: 1,
		kind: "user",
		submissionId: sub.id,
		requestId: sub.request_id,
		submissionKind: sub.kind,
		text,
		...(subPayload.attachments !== undefined ? { attachments: subPayload.attachments } : {}),
		...(subPayload.sender !== undefined ? { sender: subPayload.sender } : {}),
		...(subPayload.data !== undefined ? { data: subPayload.data } : {}),
		model: [{ role: "user", content: text }],
	};
	return {
		payloadJson: JSON.stringify(payload),
		searchText: text,
	};
}
