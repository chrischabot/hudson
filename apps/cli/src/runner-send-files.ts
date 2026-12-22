import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { type RegisteredTool, ToolExecutionError } from "@hudson/agent/types";
import { base64UrlDecode, derivedKeyDigest } from "@hudson/protocol/crypto";
import { deriveUuidv7ForCause, encodeUlidFromDigest } from "@hudson/shared/identity";
import type { BlobStoreService } from "@hudson/store/blobs";
import {
	isWithinCanonicalRoot,
	readConfinedRegularFileSync,
	resolveConfinedWorkspacePathSync,
} from "@hudson/store/fs";
import type { ThreadJournalService } from "@hudson/store/journal";
import { containsCommitCredential, createRedactor } from "@hudson/telemetry/redact";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const EXIF_PRIVATE_TAGS = new Set([0x8825, 0x013b, 0x010e, 0x9286, 0x9c9b, 0x9c9d, 0xa430, 0xa431]);
const EXIF_PRIVATE_WORDS = /GPS|creator|Location|Author|SerialNumber|OwnerName/iu;
const PNG_PRIVATE_WORDS =
	/^(?:author|comment|description|location|creator|xml:com\.adobe\.xmp|raw profile)/iu;
const EMBEDDED_IMAGE_RE = /data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/=]+)/gu;
const latin1 = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);

const exifIsPrivate = (tiff: Uint8Array): boolean => {
	if (tiff.byteLength < 14) return false;
	const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
	const little = view.getUint16(0) === 0x4949;
	const queue = [view.getUint32(4, little)];
	for (let seen = 0; queue.length > 0 && seen < 8; seen += 1) {
		const at = queue.shift() ?? 0;
		if (at + 2 > tiff.byteLength) continue;
		const count = view.getUint16(at, little);
		for (let i = 0; i < count; i += 1) {
			const entry = at + 2 + i * 12;
			if (entry + 12 > tiff.byteLength) break;
			const tag = view.getUint16(entry, little);
			if (EXIF_PRIVATE_TAGS.has(tag)) return true;
			if (tag === 0x8769) queue.push(view.getUint32(entry + 8, little));
		}
	}
	return false;
};

const pictureIsPrivate = (bytes: Uint8Array): boolean => {
	if (bytes[0] === 0xff && bytes[1] === 0xd8) {
		for (let at = 2; at + 4 <= bytes.byteLength && bytes[at] === 0xff; ) {
			const marker = bytes[at + 1] ?? 0;
			if (marker === 0xda || marker === 0xd9) return false;
			const end = at + 2 + (((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0));
			const body = bytes.subarray(at + 4, end);
			const name = latin1(body.subarray(0, 32));
			if (marker === 0xe1 && name.startsWith("Exif\0\0") && exifIsPrivate(body.slice(6)))
				return true;
			if (
				marker === 0xe1 &&
				name.startsWith("http://ns.adobe.com") &&
				EXIF_PRIVATE_WORDS.test(latin1(body))
			)
				return true;
			if (marker === 0xfe && body.byteLength > 0) return true;
			at = end;
		}
		return false;
	}
	if (bytes[0] === 0x89 && bytes[1] === 0x50) {
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		for (let at = 8; at + 12 <= bytes.byteLength; ) {
			const length = view.getUint32(at);
			const kind = latin1(bytes.subarray(at + 4, at + 8));
			const body = bytes.subarray(at + 8, at + 8 + length);
			if (kind === "eXIf" && exifIsPrivate(body.slice())) return true;
			if (/^[tiz]TXt$/u.test(kind) && PNG_PRIVATE_WORDS.test(latin1(body.subarray(0, 40))))
				return true;
			at += 12 + length;
		}
		return false;
	}
	if (latin1(bytes.subarray(0, 4)) === "RIFF") {
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		for (let at = 12; at + 8 <= bytes.byteLength; ) {
			const length = view.getUint32(at + 4, true);
			const kind = latin1(bytes.subarray(at, at + 4));
			const body = bytes.subarray(at + 8, at + 8 + length);
			if (kind === "EXIF")
				return exifIsPrivate(body.slice(latin1(body.subarray(0, 6)) === "Exif\0\0" ? 6 : 0));
			if (kind === "XMP " && EXIF_PRIVATE_WORDS.test(latin1(body))) return true;
			at += 8 + length + (length % 2);
		}
	}
	return false;
};

const holdsHiddenDetails = (bytes: Uint8Array, mediaType: string): boolean =>
	mediaType.startsWith("text/")
		? [...new TextDecoder().decode(bytes).matchAll(EMBEDDED_IMAGE_RE)].some(([, data = ""]) => {
				try {
					return pictureIsPrivate(
						base64UrlDecode(data.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "")),
					);
				} catch {
					return true;
				}
			})
		: pictureIsPrivate(bytes);

const TOOL = "send_files";
const MAX_FILE_BYTES = 26_214_400;

const DENIED_CREDENTIAL_SEGMENTS = new Set([
	".ssh",
	".gnupg",
	".aws",
	".azure",
	".codex",
	".claude",
	".gemini",
	".hudson",
	".npmrc",
	".netrc",
	".git-credentials",
	".pgpass",
	".pypirc",
	".vault-token",
	".kube",
	".docker",
	"gcloud",
]);

const DENIED_CREDENTIAL_NAME_RE =
	/^\.env(?:$|\.)|\.(?:pem|key|p12|tfvars)$|\.keychain|^id_(?:rsa|ed25519|ed25519_sk|ecdsa|ecdsa_sk|dsa)(?:\.|$)/iu;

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

function hasProtectedSegment(relativePath: string): boolean {
	const segments = relativePath
		.split(/[/\\]+/u)
		.filter((segment) => segment.length > 0)
		.map((segment) => segment.toLowerCase());
	for (let i = 0; i < segments.length; i++) {
		const segment = segments[i] as string;
		if (DENIED_CREDENTIAL_SEGMENTS.has(segment) || DENIED_CREDENTIAL_NAME_RE.test(segment)) {
			return true;
		}
		if (segment === ".config" && segments[i + 1] === "gh") return true;
	}
	return false;
}

function isProtectedUserPath(canonicalPath: string): boolean {
	const home = homedir();
	if (!home) return false;
	for (const sub of [
		".ssh",
		".gnupg",
		".aws",
		".azure",
		".codex",
		".claude",
		".gemini",
		".hudson",
		".kube",
		".docker",
		join(".config", "gh"),
	]) {
		if (isWithinCanonicalRoot(canonicalPath, join(home, sub))) return true;
	}
	return false;
}

function sniffRasterMediaType(bytes: Uint8Array): string | undefined {
	if (
		bytes.length >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47
	)
		return "image/png";
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
		return "image/jpeg";
	if (
		bytes.length >= 6 &&
		bytes[0] === 0x47 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x38
	)
		return "image/gif";
	if (
		bytes.length >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	)
		return "image/webp";
	return undefined;
}

function hasBinaryNul(bytes: Uint8Array): boolean {
	const limit = Math.min(bytes.byteLength, 8_192);
	for (let i = 0; i < limit; i++) {
		if (bytes[i] === 0) return true;
	}
	return false;
}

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
			const root = yield* Effect.tryPromise({
				try: () => realpath(ctx.cwd),
				catch: () => fail("invalid_arguments", "Workspace directory is unavailable."),
			});
			const redactor = createRedactor();
			const blobs = yield* Effect.forEach(send.files, (file) =>
				Effect.gen(function* () {
					const { canonicalPath, bytes } = yield* Effect.try({
						try: () => {
							const confined = resolveConfinedWorkspacePathSync({
								rawPath: file.path,
								cwd: root,
								allowedRoots: [root],
								denyDotGit: true,
								denyDotHudson: true,
							});
							if (
								confined.relativeToRoot === "" ||
								hasProtectedSegment(confined.relativeToRoot) ||
								isProtectedUserPath(confined.canonicalPath)
							) {
								throw fail("invalid_arguments", `Refusing to send protected path ${file.path}.`);
							}
							const segments = confined.relativeToRoot.split(sep).filter(Boolean);
							return readConfinedRegularFileSync(root, segments, {
								maxBytes: MAX_FILE_BYTES,
								rejectHardLinks: true,
							});
						},
						catch: (error) =>
							error instanceof ToolExecutionError
								? error
								: fail(
										"invalid_arguments",
										error instanceof Error ? error.message : `No file at ${file.path}.`,
									),
					});
					const mediaType =
						sniffRasterMediaType(bytes) ??
						(Bun.file(canonicalPath).type.split(";")[0] || "application/octet-stream");
					if (!hasBinaryNul(bytes) || mediaType.startsWith("text/")) {
						const text = new TextDecoder("utf-8").decode(bytes);
						if (containsCommitCredential(text) || redactor.diagnostic(text) !== text) {
							return yield* fail(
								"invalid_arguments",
								`Refusing to send ${file.path}: file contains credential material.`,
							);
						}
					}
					if (
						(mediaType.startsWith("image/") || mediaType.startsWith("text/")) &&
						holdsHiddenDetails(bytes, mediaType)
					) {
						return yield* fail(
							"invalid_arguments",
							`Refusing to send ${file.path}: image contains private EXIF or embedded metadata.`,
						);
					}
					const name = file.name ?? basename(canonicalPath);
					const relPath = relative(root, canonicalPath);
					if (!relPath || relPath.startsWith("..")) {
						return yield* fail("invalid_arguments", `${file.path} is not a file in the workspace.`);
					}
					const blob = yield* input.blobs
						.put(bytes, {
							mediaType,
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
