import { truncateSearchTextUtf8 } from "./schema-v1.ts";
import type { TranscriptModelMessageItem } from "./transcript.ts";

export function previewText(value: string, chars?: number) {
	if (chars === undefined) return truncateSearchTextUtf8(value, 512);
	if (chars >= value.length) return value;
	let end = 0;
	for (const point of value) {
		if (chars-- <= 0) break;
		end += point.length;
	}
	return value.slice(0, end);
}

export function previewMessage(
	message: TranscriptModelMessageItem,
	chars?: number,
): TranscriptModelMessageItem {
	let shortened = false;
	const preview = (text: string) => {
		const value = previewText(text, chars);
		if (value.length < text.length) shortened = true;
		return value;
	};
	const part = (value: unknown) => {
		if (typeof value === "string") return preview(value);
		if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
		if (!("type" in value)) return { type: "unknown" };
		if (value.type === "toolCall")
			return {
				type: "toolCall",
				...("id" in value && typeof value.id === "string" ? { id: value.id } : {}),
				...("name" in value && typeof value.name === "string" ? { name: value.name } : {}),
			};
		if (value.type === "text" && "text" in value && typeof value.text === "string")
			return { type: "text", text: preview(value.text) };
		if (value.type === "image")
			return {
				type: "image",
				...("sha256" in value && typeof value.sha256 === "string" ? { sha256: value.sha256 } : {}),
				...("mediaType" in value && typeof value.mediaType === "string"
					? { mediaType: value.mediaType }
					: {}),
			};
		return { type: typeof value.type === "string" ? value.type : "unknown" };
	};
	const content =
		typeof message.content === "string"
			? preview(message.content)
			: Array.isArray(message.content)
				? message.content.map(part)
				: undefined;
	return {
		role: message.role,
		...(typeof message.toolCallId === "string" ? { toolCallId: message.toolCallId } : {}),
		...(typeof message.toolName === "string" ? { toolName: message.toolName } : {}),
		...(typeof message.isError === "boolean" ? { isError: message.isError } : {}),
		...(content !== undefined ? { content } : {}),
		...(shortened ? { previewTruncated: true } : {}),
	};
}
