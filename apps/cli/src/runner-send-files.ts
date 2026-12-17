import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, sep } from "node:path";
import { type RegisteredTool, ToolExecutionError } from "@hudson/agent/types";
import { derivedKeyDigest } from "@hudson/protocol/crypto";
import { deriveUuidv7ForCause, encodeUlidFromDigest } from "@hudson/shared/identity";
import type { BlobStoreService } from "@hudson/store/blobs";
import type { ThreadJournalService } from "@hudson/store/journal";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const TOOL = "send_files";
const MAX_FILE_BYTES = 26_214_400;

const SendArgs = Schema.Struct({
	files: Schema.Array(
		Schema.Struct({
			path: Schema.String.check(Schema.isMinLength(1)),
			name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
		}),
	).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
	markdown: Schema.optionalKey(Schema.String),
});

const OwnerChat = Schema.Struct({
	result: Schema.Struct({ bindingId: Schema.String, conversationId: Schema.String }),
});
const Staged = Schema.Struct({ r2Key: Schema.String });
const Ack = Schema.Struct({ outboundId: Schema.String, state: Schema.String });

const ulidFor = (...parts: readonly string[]) =>
	encodeUlidFromDigest(derivedKeyDigest("hudson/send-files/v1", ...parts));

const kindOf = (mimeType: string) =>
	mimeType.startsWith("image/")
		? "image"
		: mimeType.startsWith("audio/")
			? "audio"
			: mimeType.startsWith("video/")
				? "video"
				: "file";

export const makeSendFilesTool = (input: {
	readonly threadId: string;
	readonly journal: ThreadJournalService;
	readonly blobs: BlobStoreService;
	readonly call: (
		method: string,
		params: Record<string, unknown>,
	) => Effect.Effect<unknown, { readonly message: string }>;
}): RegisteredTool => ({
	name: TOOL,
	description:
		"Send owner workspace files (<=25 MiB each) with optional text on their active channel.",
	parameters: {
		type: "object",
		properties: {
			files: {
				type: "array",
				minItems: 1,
				maxItems: 10,
				items: {
					type: "object",
					properties: { path: { type: "string" }, name: { type: "string" } },
					required: ["path"],
					additionalProperties: false,
				},
			},
			markdown: { type: "string" },
		},
		required: ["files"],
		additionalProperties: false,
	},
	policy: {
		namespace: "channel",
		replay: "idempotent",
		readOnly: false,
		untrusted: false,
		deferred: true,
		tags: ["channel", "owner", "file", "send", "attachment"],
		signature:
			"send_files(args: { files: Array<{ path: string; name?: string }>; markdown?: string }): Promise<SentFilesReceipt>;",
	},
	execute: (args, ctx) =>
		Effect.gen(function* () {
			const fail = (code: "invalid_arguments" | "unavailable" | "failed", message: string) =>
				new ToolExecutionError({ code, toolName: TOOL, message });
			const send = yield* Schema.decodeUnknownEffect(SendArgs)(args).pipe(
				Effect.mapError((error) => fail("invalid_arguments", error.message)),
			);
			const createdMs = yield* input.journal
				.read((tx) => tx.getTask(ctx.taskId)?.created_ms ?? 0)
				.pipe(Effect.mapError((error) => fail("failed", error.message)));
			const cause = [input.threadId, String(ctx.taskId), ctx.callId];
			const requestId = (...parts: readonly string[]) =>
				deriveUuidv7ForCause(createdMs, "hudson/send-files", ...cause, ...parts).pipe(
					Effect.mapError((error) => fail("failed", error.message)),
				);
			const call = (method: string, params: Record<string, unknown>) =>
				input
					.call(method, params)
					.pipe(Effect.mapError((error) => fail("unavailable", error.message)));
			const root = yield* Effect.promise(() => realpath(ctx.cwd));
			const blobs = yield* Effect.forEach(send.files, (file) =>
				Effect.gen(function* () {
					const path = yield* Effect.tryPromise({
						try: () => realpath(isAbsolute(file.path) ? file.path : join(root, file.path)),
						catch: () => fail("invalid_arguments", `No file at ${file.path}.`),
					});
					const info = yield* Effect.promise(() => stat(path));
					if (!path.startsWith(root + sep) || !info.isFile())
						return yield* fail("invalid_arguments", `${file.path} is not a file in the workspace.`);
					if (info.size > MAX_FILE_BYTES)
						return yield* fail("invalid_arguments", `${file.path} is larger than 25 MiB.`);
					const name = file.name ?? basename(path);
					const blob = yield* input.blobs
						.put(path, {
							mediaType: Bun.file(path).type.split(";")[0] || "application/octet-stream",
							origin: "tool_file",
							name,
						})
						.pipe(Effect.mapError((error) => fail("failed", error.message)));
					return { blob, name };
				}),
			);
			const chat = yield* call("channel.tool", {
				requestId: yield* requestId("owner"),
				call: { tool: "owner", args: {} },
			}).pipe(
				Effect.flatMap(Schema.decodeUnknownEffect(OwnerChat)),
				Effect.mapError((error) =>
					error instanceof ToolExecutionError
						? error
						: fail("failed", "The host did not name the owner's chat."),
				),
			);
			const files = yield* Effect.forEach(blobs, ({ blob, name }, index) =>
				Effect.gen(function* () {
					const descriptor = {
						attachmentId: `cat_${ulidFor(...cause, String(index), blob.sha256)}`,
						kind: kindOf(blob.mediaType),
						mimeType: blob.mediaType,
						bytes: blob.bytes,
						sha256: blob.sha256,
						name,
					};
					const staged = yield* call("channel.file.stage", {
						...descriptor,
						requestId: yield* requestId("file", String(index)),
					}).pipe(
						Effect.flatMap(Schema.decodeUnknownEffect(Staged)),
						Effect.mapError((error) =>
							error instanceof ToolExecutionError
								? error
								: fail("failed", "The host did not stage the file."),
						),
					);
					return { ...descriptor, r2Key: staged.r2Key };
				}),
			);
			const ack = yield* call("channel.output", {
				bindingId: chat.result.bindingId,
				frame: {
					t: "post",
					outboundId: `out_${ulidFor(...cause)}`,
					conversationId: chat.result.conversationId,
					markdown: send.markdown ?? "",
					files,
				},
				requestId: yield* requestId("post"),
			}).pipe(
				Effect.flatMap(Schema.decodeUnknownEffect(Ack)),
				Effect.mapError((error) =>
					error instanceof ToolExecutionError
						? error
						: fail("failed", "The host did not acknowledge the files."),
				),
			);
			return {
				content: [
					{
						type: "text" as const,
						text: `${files.map((f) => f.name).join(", ")} ${ack.state === "sent" ? "sent" : "queued"} to the owner (${ack.outboundId}).`,
					},
				],
				structured: { outboundId: ack.outboundId, state: ack.state, files: files.length },
			};
		}),
});
