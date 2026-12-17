import { sha256Hex } from "@hudson/protocol/canonical";
import type { GatewayAttachment, GatewayMessage } from "./algebra.ts";

const LATER = ":later:";
const UNSEEN = /[\s\p{Cf}\p{Cc}\u115f\u1160\u3164\uffa0]+/gu;

const NOUNS = {
	image: "a picture",
	audio: "a recording",
	voice: "a voice note",
	video: "a video",
	file: "a file",
} as const;

const missing = ({ kind, name }: GatewayAttachment) =>
	`[They sent ${NOUNS[kind ?? "file"]}${name ? ` called “${name}”` : ""}. It can’t be opened here. Ask what is in it.]`;

export const carrierMessageId = (id: string): string => id.split(LATER, 1)[0] ?? id;

// invariant(mission-control-journeys): a message with nothing in it asks nothing. What can’t be opened is named, and a correction is a new message that says it is one, because the first version may already have been acted on.
export function plainMessage(
	message: GatewayMessage,
	opensAttachments: boolean,
): GatewayMessage | undefined {
	const { attachments, forwarded, kind, platformMessageId, text } = message;
	if (kind === "delete")
		return {
			...message,
			platformMessageId: `${platformMessageId}${LATER}deleted`,
			text: "[They deleted an earlier message of theirs in this chat.]",
		};
	if (kind !== "message" && kind !== "edit") return message;
	const words = [text, ...(opensAttachments ? [] : attachments.map(missing))]
		.filter((part) => part.replace(UNSEEN, "") !== "")
		.join("\n");
	if (words === "" && attachments.length === 0 && !forwarded?.length) return undefined;
	return kind === "edit"
		? {
				...message,
				platformMessageId: `${platformMessageId}${LATER}${sha256Hex(words).slice(0, 12)}`,
				text: `[They corrected an earlier message. It now says:]\n${words}`,
			}
		: { ...message, text: words };
}
