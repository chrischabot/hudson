import type { BpContent } from "@hudson/protocol/bp";
import { textRepresentsJson } from "@hudson/protocol/canonical";
import type { McpTransportCallResult } from "./types.ts";

const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

const toolBlock = (block: unknown): BpContent => {
	if (isRecord(block)) {
		if (block.type === "text" && typeof block.text === "string")
			return { type: "text", text: block.text };
		if (
			block.type === "image" &&
			typeof block.data === "string" &&
			typeof block.mimeType === "string"
		)
			return { type: "inline_image", mediaType: block.mimeType, dataBase64: block.data };
	}
	return { type: "text", text: JSON.stringify(block) };
};

export const mapCallToolResponse = (res: {
	readonly content?: readonly unknown[] | undefined;
	readonly structuredContent?: unknown;
	readonly isError?: boolean | undefined;
}): Extract<McpTransportCallResult, { readonly kind: "completed" }> => {
	const content = (res.content ?? []).map(toolBlock);
	const structured = res.structuredContent;
	if (
		structured != null &&
		!content.some((part) => part.type === "text" && textRepresentsJson(part.text, structured))
	)
		content.push({ type: "text", text: JSON.stringify(structured) });
	if (!content.some((part) => part.type !== "text" || part.text.trim().length > 0))
		return {
			kind: "completed",
			content: [
				{
					type: "text",
					text: res.isError
						? "The MCP server reported an error without details."
						: "The MCP server returned no content.",
				},
			],
			isError: res.isError === true,
		};
	return {
		kind: "completed",
		content,
		...(structured != null ? { structured } : {}),
		isError: res.isError === true,
	};
};

export const resourceContent = (contents: readonly unknown[]) => {
	const first = contents[0];
	const text = contents
		.map((part) =>
			isRecord(part) && typeof part.text === "string" ? part.text : JSON.stringify(part),
		)
		.join("\n");
	return {
		text,
		...(isRecord(first) && typeof first.mimeType === "string" ? { mimeType: first.mimeType } : {}),
	};
};
