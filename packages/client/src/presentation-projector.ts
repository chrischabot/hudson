import { sha256Hex } from "@hudson/protocol/canonical";
import { makePresentationKey, PresentationKey, ToolCallId } from "@hudson/protocol/ids";
import { type Block, type BodyRef, BodyRefSchema } from "@hudson/shared/conversation";
import { type HudsonUiSpec, HudsonUiSpecSchema } from "@hudson/shared/ui-catalog";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const UiRenderPresentationSchema = Schema.TaggedStruct("UiRender", {
	callId: ToolCallId,
	key: PresentationKey,
	title: Schema.String,
	summary: Schema.String,
	spec: Schema.optionalKey(HudsonUiSpecSchema),
	specRef: Schema.optionalKey(BodyRefSchema),
});

const HtmlRenderPresentationSchema = Schema.TaggedStruct("HtmlRender", {
	callId: ToolCallId,
	key: PresentationKey,
	title: Schema.String,
	height: Schema.Int,
	html: Schema.optionalKey(Schema.String),
	htmlRef: Schema.optionalKey(BodyRefSchema),
	digest: Schema.optionalKey(Schema.String),
});

const SuggestRepliesPresentationSchema = Schema.TaggedStruct("SuggestReplies", {
	callId: ToolCallId,
	key: PresentationKey,
	options: Schema.Array(Schema.String),
	prompt: Schema.optionalKey(Schema.String),
});

const McpAppPresentationSchema = Schema.TaggedStruct("McpApp", {
	callId: ToolCallId,
	key: PresentationKey,
	digest: Schema.String,
	appInstanceId: Schema.String,
	server: Schema.String,
	resourceUri: Schema.String,
	title: Schema.String,
});

export const PresentationArtifactSchema = Schema.Union([
	UiRenderPresentationSchema,
	HtmlRenderPresentationSchema,
	SuggestRepliesPresentationSchema,
	McpAppPresentationSchema,
]);
type PresentationArtifact = typeof PresentationArtifactSchema.Type;

interface ToolResultProjectionInput {
	readonly callId: string;
	readonly toolName?: string | undefined;
	readonly isError?: boolean | undefined;
	readonly details?: Readonly<Record<string, unknown>> | undefined;
	readonly structured?: Readonly<Record<string, unknown>> | undefined;
}

export interface RoomPresentationRecord {
	readonly id: number;
	readonly callId: ToolCallId;
	readonly key: PresentationKey;
	readonly artifact: PresentationArtifact;
	readonly digest?: string;
}

interface PresentationProjectorService {
	readonly projectToolResult: (
		input: ToolResultProjectionInput,
	) => Effect.Effect<readonly PresentationArtifact[]>;
	readonly projectRoomRows: (rows: unknown) => Effect.Effect<readonly RoomPresentationRecord[]>;
	readonly toBlocks: (artifacts: readonly PresentationArtifact[]) => readonly Block[];
}

export class PresentationProjector extends Context.Service<
	PresentationProjector,
	PresentationProjectorService
>()("@hudson/client/PresentationProjector") {}

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function asText(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function parseBodyRef(raw: unknown): BodyRef | undefined {
	const rec = asRecord(raw);
	if (
		typeof rec.hash !== "string" ||
		rec.hash.length === 0 ||
		typeof rec.bytes !== "number" ||
		!Number.isSafeInteger(rec.bytes) ||
		rec.bytes < 0
	) {
		return undefined;
	}
	return {
		hash: rec.hash,
		bytes: rec.bytes,
		...(typeof rec.lines === "number" && Number.isSafeInteger(rec.lines) && rec.lines >= 0
			? { lines: rec.lines }
			: {}),
	};
}

function parseBlobRef(ref: unknown, bytes: unknown): BodyRef | undefined {
	if (typeof ref !== "string" || !ref.startsWith("blob:")) return undefined;
	const hash = ref.slice("blob:".length);
	if (hash.length === 0) return undefined;
	return {
		hash,
		bytes: typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : 0,
	};
}

function decodeUiSpecValue(raw: unknown): HudsonUiSpec | undefined {
	if (raw === undefined) return undefined;
	let parsed: unknown = raw;
	if (typeof raw === "string") {
		try {
			parsed = JSON.parse(raw);
		} catch {
			return undefined;
		}
	}
	const decoded = Schema.decodeUnknownOption(HudsonUiSpecSchema)(parsed);
	return Option.isSome(decoded) ? decoded.value : undefined;
}

function parsePositiveInt(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function normalizeToolPresentationDetails(
	merged: Record<string, unknown>,
): Record<string, unknown> {
	const htmlRender = asRecord(merged.htmlRender);
	const htmlBlobRef = parseBlobRef(htmlRender.html, htmlRender.bytes);
	if (merged.presentation === undefined && htmlBlobRef !== undefined) {
		merged.presentation = "html_render";
		merged.title = asText(htmlRender.title) || "Rendered view";
		if (typeof htmlRender.height === "number") merged.height = htmlRender.height;
		merged.htmlRef = htmlBlobRef;
	}
	const uiSpec = asRecord(merged.uiSpec);
	const specBlobRef = parseBlobRef(uiSpec.spec, uiSpec.bytes);
	if (merged.presentation === undefined && specBlobRef !== undefined) {
		merged.presentation = "ui_render";
		merged.title = asText(uiSpec.title) || "UI view";
		merged.summary = asText(uiSpec.summary);
		merged.specRef = specBlobRef;
	}
	return merged;
}

export function projectPresentationFromToolResult(
	input: ToolResultProjectionInput,
): readonly PresentationArtifact[] {
	if (input.isError) return [];
	const decodedCallId = Schema.decodeUnknownOption(ToolCallId)(input.callId);
	if (Option.isNone(decodedCallId)) return [];
	const callId = decodedCallId.value;
	const merged: Record<string, unknown> = normalizeToolPresentationDetails({
		...asRecord(input.details),
		...asRecord(input.structured),
	});
	const out: PresentationArtifact[] = [];

	const presentation = merged.presentation;
	if (presentation === "ui_render") {
		const spec = decodeUiSpecValue(merged.spec);
		const specRef = parseBodyRef(merged.specRef);
		if (spec !== undefined || specRef !== undefined) {
			out.push({
				_tag: "UiRender",
				callId,
				key: makePresentationKey("ui-spec", callId),
				title: asText(merged.title) || "View",
				summary: asText(merged.summary),
				...(spec !== undefined ? { spec } : {}),
				...(specRef !== undefined ? { specRef } : {}),
			});
		}
	}

	if (presentation === "html_render") {
		const html = typeof merged.html === "string" ? merged.html : undefined;
		const htmlRef = parseBodyRef(merged.htmlRef);
		if (html !== undefined || htmlRef !== undefined) {
			out.push({
				_tag: "HtmlRender",
				callId,
				key: makePresentationKey("html-render", callId),
				title: asText(merged.title) || "HTML",
				height: parsePositiveInt(merged.height, 320),
				...(html !== undefined ? { html, digest: sha256Hex(html) } : {}),
				...(htmlRef !== undefined ? { htmlRef } : {}),
			});
		}
	}

	if (presentation === "suggest_replies" && Array.isArray(merged.options)) {
		const options = merged.options.filter((item): item is string => typeof item === "string");
		out.push({
			_tag: "SuggestReplies",
			callId,
			key: makePresentationKey("suggest-replies", callId),
			options,
			...(typeof merged.prompt === "string" ? { prompt: merged.prompt } : {}),
		});
	}

	if (
		typeof merged.appInstanceId === "string" &&
		typeof merged.server === "string" &&
		typeof merged.resourceUri === "string"
	) {
		out.push({
			_tag: "McpApp",
			callId,
			key: makePresentationKey("app", callId),
			digest: typeof merged.digest === "string" ? merged.digest : merged.appInstanceId,
			appInstanceId: merged.appInstanceId,
			server: merged.server,
			resourceUri: merged.resourceUri,
			title: typeof merged.title === "string" ? merged.title : merged.server,
		});
	}

	return out;
}

export function presentationArtifactsToBlocks(
	artifacts: readonly PresentationArtifact[],
): readonly Block[] {
	const blocks: Block[] = [];
	for (const artifact of artifacts) {
		switch (artifact._tag) {
			case "UiRender":
				if (artifact.specRef !== undefined) {
					blocks.push({
						kind: "ui-spec",
						key: artifact.key,
						callId: artifact.callId,
						title: artifact.title,
						summary: artifact.summary,
						specRef: artifact.specRef,
					});
				}
				break;
			case "HtmlRender":
				if (artifact.htmlRef !== undefined) {
					blocks.push({
						kind: "html-render",
						key: artifact.key,
						callId: artifact.callId,
						title: artifact.title,
						initialHeight: artifact.height,
						htmlRef: artifact.htmlRef,
					});
				}
				break;
			case "McpApp":
				blocks.push({
					kind: "app",
					key: artifact.key,
					callId: artifact.callId,
					view: {
						digest: artifact.digest,
						appInstanceId: artifact.appInstanceId,
						server: artifact.server,
						resourceUri: artifact.resourceUri,
						title: artifact.title,
						csp: {},
						displayModes: ["inline"],
					},
				});
				break;
			case "SuggestReplies":
				break;
		}
	}
	return blocks;
}

export function projectRoomPresentations(rows: unknown): readonly RoomPresentationRecord[] {
	if (!Array.isArray(rows)) return [];
	const out: RoomPresentationRecord[] = [];
	for (const rawRow of rows) {
		const row = asRecord(rawRow);
		if (row.kind !== "tool_result" || !Number.isSafeInteger(row.id)) continue;
		const payload = asRecord(row.payload);
		const result = asRecord(payload.result);
		if (payload.isError === true || result.isError === true) continue;
		const rawCallId = [payload.callId, payload.toolCallId].find(
			(candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
		);
		const callIdStr = rawCallId ?? String(row.id);
		const artifacts = projectPresentationFromToolResult({
			callId: callIdStr,
			toolName: asText(payload.toolName) || undefined,
			isError: false,
			details: asRecord(result.details),
			structured: asRecord(result.structured),
		});
		for (const artifact of artifacts) {
			if (artifact._tag === "McpApp") continue;
			out.push({
				id: row.id as number,
				callId: artifact.callId,
				key: artifact.key,
				artifact,
				...(artifact._tag === "HtmlRender" && artifact.digest !== undefined
					? { digest: artifact.digest }
					: {}),
			});
		}
	}
	return out;
}

export const PresentationProjectorLive = Layer.succeed(PresentationProjector, {
	projectToolResult: (input) => Effect.sync(() => projectPresentationFromToolResult(input)),
	projectRoomRows: (rows) => Effect.sync(() => projectRoomPresentations(rows)),
	toBlocks: presentationArtifactsToBlocks,
});
