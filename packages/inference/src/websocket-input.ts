import { sha256Hex } from "@hudson/protocol/canonical";
import * as Effect from "effect/Effect";
import { isPlainRecord } from "./providers/common.ts";
import { TransportError } from "./types.ts";

export type OutputStamp = { readonly count: number; readonly digest: string };

const digest = (items: readonly unknown[]) => sha256Hex(JSON.stringify(items));

export function outputStamp(
	output: unknown,
	streamed: readonly unknown[],
): OutputStamp | undefined {
	const items = Array.isArray(output) && output.length ? output : streamed;
	let text = "";
	const replay: Record<string, unknown>[] = [];
	for (const item of items) {
		if (!isPlainRecord(item)) continue;
		if (item.type === "message" && Array.isArray(item.content)) {
			for (const part of item.content)
				if (isPlainRecord(part) && part.type === "output_text" && typeof part.text === "string")
					text += part.text;
		} else if (item.type === "function_call" || item.type === "custom_tool_call") {
			const { type, call_id, name } = item;
			if (typeof call_id !== "string" || typeof name !== "string") return;
			if (type === "function_call" && typeof item.arguments === "string")
				replay.push({ type, call_id, name, arguments: item.arguments });
			else if (type === "custom_tool_call" && typeof item.input === "string")
				replay.push({ type, call_id, name, input: item.input });
			else return;
		}
	}
	if (text)
		replay.unshift({
			type: "message",
			role: "assistant",
			content: [{ type: "output_text", text }],
		});
	return replay.length ? { count: replay.length, digest: digest(replay) } : undefined;
}

export function continuationInput(
	prior: {
		readonly itemCount: number;
		readonly responseId: string;
		readonly output?: OutputStamp | undefined;
	},
	input: readonly unknown[],
	fullTranscript: boolean,
) {
	const { itemCount, responseId, output } = prior;
	const first = input[itemCount];
	const hasReplay =
		isPlainRecord(first) &&
		(first.role === "assistant" ||
			first.type === "function_call" ||
			first.type === "custom_tool_call" ||
			first.type === "reasoning");
	if (!hasReplay && !(fullTranscript && output))
		return Effect.succeed({ responseId, input: input.slice(itemCount) });
	if (
		output &&
		input.length > itemCount + output.count &&
		digest(input.slice(itemCount, itemCount + output.count)) === output.digest
	)
		return Effect.succeed({ responseId, input: input.slice(itemCount + output.count) });
	return Effect.fail(
		new TransportError({
			code: "websocket_prefix_mismatch",
			message: "The conversation no longer extends the previous WebSocket answer",
		}),
	);
}

export function responseFrame(
	body: Record<string, unknown>,
	input: readonly unknown[],
	previousResponseId?: string,
) {
	const {
		stream: _httpStream,
		stream_id: _localStreamId,
		previous_response_id: _callerPrev,
		...rest
	} = body;
	return {
		type: "response.create",
		...rest,
		...(previousResponseId !== undefined ? { previous_response_id: previousResponseId } : {}),
		input,
	};
}
