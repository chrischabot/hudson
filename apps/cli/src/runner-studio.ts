import { type RegisteredTool, ToolExecutionError } from "@hudson/agent/types";
import { deriveUuidv7ForCause } from "@hudson/shared/identity";
import type { ThreadJournalService } from "@hudson/store/journal";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const COMPANION_ROLE =
	"The owner opened this conversation to think something through with you. It is a copy of your own work conversation, or a fresh one if board_read says you have no memory of it. Your assignment continues elsewhere without you. Nothing here changes the work, starts work or reaches the team. Open board_read first. Explain what you tried and why. Disagree when you have a reason and bring the evidence. Show what you mean with board_edit instead of describing it at length. Keep a sketch, a generated picture, a captured frame and a running version apart in your words. If the owner wants a change, say so plainly and let them send it.";

const str = { type: "string" };
const TOOLS = {
	board_read: {
		description:
			"See the shared board: what this place is for, its limits, dropped options, pictures, the owner's drawing and notes. digest opens one picture.",
		readOnly: true,
		properties: { digest: str },
		required: [],
	},
	board_edit: {
		description:
			"Change the shared board. One of: sketch (SVG or HTML text) with label; picture (digest from board_read); note, with on (a picture id) and detail (the part you mean); line, [x,y] points in percent, with on; remove (id of something you added); undo.",
		readOnly: false,
		properties: {
			sketch: str,
			picture: str,
			label: str,
			note: str,
			on: str,
			detail: str,
			line: {
				type: "array",
				items: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
			},
			remove: str,
			undo: { type: "boolean" },
		},
		required: [],
	},
	picture_make: {
		description:
			"Generate one picture for the board, only within what the owner allowed. from: digest of a photo or captured frame to start from.",
		readOnly: false,
		properties: { prompt: str, label: str, from: str },
		required: ["prompt", "label"],
	},
} as const;

const Picture = Schema.Struct({
	name: Schema.String,
	image: Schema.Struct({
		mediaType: Schema.Literals(["image/png", "image/jpeg", "image/webp", "image/gif"]),
		data: Schema.String,
	}),
});
const asPicture = Schema.decodeUnknownOption(Picture);

export const makeStudioTools = (input: {
	readonly threadId: string;
	readonly journal: ThreadJournalService;
	readonly call: (
		method: string,
		params: Record<string, unknown>,
	) => Effect.Effect<unknown, { readonly message: string }>;
}): readonly RegisteredTool[] =>
	Object.entries(TOOLS).map(
		([name, spec]): RegisteredTool => ({
			name,
			description: spec.description,
			parameters: {
				type: "object",
				properties: spec.properties,
				required: spec.required,
				additionalProperties: false,
			},
			policy: {
				namespace: "studio",
				replay: spec.readOnly ? "read" : "idempotent",
				readOnly: spec.readOnly,
				untrusted: false,
				deferred: false,
			},
			execute: (args, ctx) =>
				Effect.gen(function* () {
					const fail = (error: { readonly message: string }) =>
						new ToolExecutionError({ code: "failed", toolName: name, message: error.message });
					const createdMs = yield* input.journal
						.read((tx) => tx.getTask(ctx.taskId)?.created_ms)
						.pipe(Effect.mapError(fail));
					const requestId = yield* deriveUuidv7ForCause(
						createdMs ?? 0,
						"hudson/studio-tool/v1",
						input.threadId,
						String(ctx.taskId),
						ctx.callId,
					).pipe(Effect.mapError(fail));
					const value = yield* input
						.call("studio.agent", { threadId: input.threadId, tool: name, input: args, requestId })
						.pipe(Effect.mapError(fail));
					const picture = Option.getOrUndefined(asPicture(value));
					return picture
						? {
								content: [
									{ type: "text" as const, text: picture.name },
									{
										type: "image" as const,
										mediaType: picture.image.mediaType,
										dataBase64: picture.image.data,
									},
								],
								structured: { name: picture.name },
							}
						: {
								content: [{ type: "text" as const, text: JSON.stringify(value) }],
								structured: value as Record<string, unknown>,
							};
				}),
		}),
	);
