import type { ComposerAttachment, VoiceDictationState } from "@hudson/elements";
import * as Schema from "effect/Schema";

export const ElementsEvent = Schema.Union([
	Schema.TaggedStruct("UiSpecAction", {
		callId: Schema.String,
		action: Schema.String,
		params: Schema.Unknown,
	}),
	Schema.TaggedStruct("ComposerUi", {
		completionIndex: Schema.optionalKey(Schema.Int),
		completionDismissed: Schema.optionalKey(Schema.String),
		dropActive: Schema.optionalKey(Schema.Boolean),
		speed: Schema.optionalKey(Schema.Literals(["standard", "fast"])),
	}),
	Schema.TaggedStruct("ComposerFiles", {
		files: Schema.Array(Schema.Unknown),
		source: Schema.Literals(["picker", "drop", "paste"]),
	}),
	Schema.TaggedStruct("ComposerAttachmentOp", {
		id: Schema.String,
		op: Schema.Literals(["remove", "retry"]),
	}),
	Schema.TaggedStruct("ComposerVoice", { op: Schema.Literals(["toggle", "consent"]) }),
	Schema.TaggedStruct("ComposerQueueOp", {
		requestId: Schema.String,
		op: Schema.Literals(["edit", "send_now", "withdraw"]),
		nextText: Schema.optionalKey(Schema.String),
	}),
	Schema.TaggedStruct("DockOpen", {
		kind: Schema.Literals(["log", "diff", "code", "terminal", "pdf", "mcp-app"]),
		key: Schema.String,
		title: Schema.String,
		text: Schema.String,
		before: Schema.optionalKey(Schema.String),
		after: Schema.optionalKey(Schema.String),
		ptyId: Schema.optionalKey(Schema.String),
		blobHash: Schema.optionalKey(Schema.String),
		pdfBase64: Schema.optionalKey(Schema.String),
		server: Schema.optionalKey(Schema.String),
		resourceUri: Schema.optionalKey(Schema.String),
		sandboxOrigin: Schema.optionalKey(Schema.String),
		appInstanceId: Schema.optionalKey(Schema.String),
		binding: Schema.optionalKey(Schema.Unknown),
	}),
	Schema.TaggedStruct("DockSelect", {
		region: Schema.Literals(["inspector", "bottom"]),
		tabKey: Schema.String,
	}),
	Schema.TaggedStruct("DockClose", { region: Schema.Literals(["inspector", "bottom"]) }),
]);
export type ElementsEvent = typeof ElementsEvent.Type;

interface ElementsRoomBridge {
	readonly fetchRoom: (path: string, init?: RequestInit) => Promise<Response>;
	readonly hostId: string;
	readonly threadId: string;
}

let roomBridge: ElementsRoomBridge | undefined;

export const currentElementsRoomBridge = () => roomBridge;

export function registerElementsRoomBridge(next: ElementsRoomBridge): () => void {
	roomBridge = next;
	return () => {
		if (roomBridge === next) roomBridge = undefined;
	};
}

type AttachmentUploader = (
	file: Blob,
	hash: string,
	onProgress: (sentBytes: number) => void,
) => Promise<void>;

const UPLOAD_CHUNK_BYTES = 48 * 1024;

let uploader: AttachmentUploader | undefined;

export const currentAttachmentUploader = () => uploader;

export function registerAttachmentUploader(next: AttachmentUploader): () => void {
	uploader = next;
	return () => {
		if (uploader === next) uploader = undefined;
	};
}

export function roomAttachmentUploader(
	fetchRoom: (path: string, init: RequestInit) => Promise<Response>,
): AttachmentUploader {
	return async (file, hash, onProgress) => {
		const mime = file.type || "application/octet-stream";
		for (let offset = 0; offset < file.size; offset += UPLOAD_CHUNK_BYTES) {
			const chunk = new Uint8Array(
				await file.slice(offset, offset + UPLOAD_CHUNK_BYTES).arrayBuffer(),
			);
			const query = new URLSearchParams({
				hash,
				size: String(file.size),
				mime,
				offset: String(offset),
			});
			const response = await fetchRoom(`/room/blob?${query}`, {
				method: "POST",
				credentials: "same-origin",
				redirect: "error",
				headers: { "Content-Type": "application/octet-stream" },
				body: chunk,
			});
			if (!response.ok) throw new Error("The room could not store this file.");
			const receipt = (await response.json()) as { stored?: unknown };
			onProgress(Math.min(file.size, offset + chunk.byteLength));
			if (receipt.stored === true) return;
		}
	};
}

export const defaultVoiceState: VoiceDictationState = {
	supported: true,
	recording: false,
	cloudConsent: "cloud-required",
};

export const composerUi = (event: Extract<ElementsEvent, { readonly _tag: "ComposerUi" }>) => ({
	...(event.completionIndex !== undefined
		? { composerCompletionIndex: event.completionIndex }
		: {}),
	...(event.completionDismissed !== undefined
		? { composerCompletionDismissed: event.completionDismissed }
		: {}),
	...(event.dropActive !== undefined ? { composerDropActive: event.dropActive } : {}),
	...(event.speed !== undefined ? { composerSpeed: event.speed } : {}),
});

const pickOpt = <T>(
	patch: Readonly<Record<string, unknown>>,
	key: string,
	patchVal: T | undefined,
	baseVal: T | undefined,
): T | undefined => (key in patch ? patchVal : baseVal);

export const mergeAttachment = (
	att: ComposerAttachment,
	patch: { readonly [K in keyof ComposerAttachment]?: ComposerAttachment[K] | undefined },
): ComposerAttachment => {
	const progress = pickOpt(patch, "progress", patch.progress, att.progress);
	const error = pickOpt(patch, "error", patch.error, att.error);
	const previewUrl = pickOpt(patch, "previewUrl", patch.previewUrl, att.previewUrl);
	const width = pickOpt(patch, "width", patch.width, att.width);
	const height = pickOpt(patch, "height", patch.height, att.height);
	const thumbhash = pickOpt(patch, "thumbhash", patch.thumbhash, att.thumbhash);
	const source = pickOpt(patch, "source", patch.source, att.source);
	const evicted = pickOpt(patch, "evicted", patch.evicted, att.evicted);
	return {
		id: patch.id ?? att.id,
		name: patch.name ?? att.name,
		mediaType: patch.mediaType ?? att.mediaType,
		size: patch.size ?? att.size,
		role: patch.role ?? att.role,
		state: patch.state ?? att.state,
		...(progress !== undefined ? { progress } : {}),
		...(error !== undefined ? { error } : {}),
		...(previewUrl !== undefined ? { previewUrl } : {}),
		...(width !== undefined ? { width } : {}),
		...(height !== undefined ? { height } : {}),
		...(thumbhash !== undefined ? { thumbhash } : {}),
		...(source !== undefined ? { source } : {}),
		...(evicted !== undefined ? { evicted } : {}),
	};
};
