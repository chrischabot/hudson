import { Buffer } from "node:buffer";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import type { ExternalHarnessKind } from "@hudson/protocol/harness-models";
import { utf8ByteLength } from "@hudson/shared/output";
import { validateHudsonUiSpec } from "@hudson/shared/ui-spec-validation";
import * as Effect from "effect/Effect";
import { truncateUtf8 } from "../handoff.ts";
import { detectRasterMimeType } from "../mcp-bridge.ts";
import {
	type DriverEvent,
	EXTERNAL_HTML_MAX_BYTES,
	EXTERNAL_INLINE_IMAGE_MAX_BYTES,
	EXTERNAL_NESTED_LIVE_CAP,
	EXTERNAL_TOOL_OUTPUT_SPILL_BYTES,
	EXTERNAL_UI_SPEC_MAX_BYTES,
	type RunnerError,
} from "../types.ts";
import { sanitizeToolName } from "./policy.ts";
import type { ExternalBlobWriter } from "./types.ts";

const textEncoder = new TextEncoder();

const defaultBlobWriter: ExternalBlobWriter = (bytes) =>
	Effect.sync(() => ({
		sha256: hexEncode(sha256(bytes)),
		bytes: bytes.byteLength,
	}));

export interface NestedLiveToolSlot {
	readonly parentCallId: string;
	readonly callId: string;
	readonly name: string;
	readonly arguments: Record<string, unknown>;
	status: "running" | "done";
	output?: string;
	isError?: boolean;
	startedAt: number;
	durationMs?: number;
}

export interface ProjectedAssistantMessage {
	readonly role: "assistant";
	readonly content: readonly Record<string, unknown>[];
	readonly api: "hudson-external";
	readonly provider: string;
	readonly model: string;
	readonly usage: {
		readonly input: number;
		readonly output: number;
		readonly cacheRead: number;
		readonly cacheWrite: number;
		readonly totalTokens: number;
		readonly cost: {
			readonly input: 0;
			readonly output: 0;
			readonly cacheRead: 0;
			readonly cacheWrite: 0;
			readonly total: 0;
		};
	};
	readonly stopReason: "stop" | "toolUse" | "aborted" | "error";
	readonly timestamp: number;
}

export interface ProjectedToolResultPayload {
	readonly role: "toolResult";
	readonly toolCallId: string;
	readonly toolName: string;
	readonly originTool: string;
	readonly content: readonly Record<string, unknown>[];
	readonly details: Record<string, unknown>;
	readonly isError: boolean;
	readonly timestamp: number;
}

export interface HudsonTranscriptProjectorOptions {
	readonly harness: ExternalHarnessKind;
	readonly modelId: string;
	readonly nowMs: () => number;
	readonly writeBlob?: ExternalBlobWriter;
}

export class HudsonTranscriptProjector {
	readonly #harness: ExternalHarnessKind;
	readonly #modelId: string;
	readonly #nowMs: () => number;
	readonly #writeBlob: ExternalBlobWriter;
	#lastTimestamp = 0;
	#roundTimestamp = 0;
	#text = "";
	#thinking = "";
	readonly #toolCalls: { id: string; name: string; arguments: Record<string, unknown> }[] = [];
	readonly #toolStartNames = new Map<string, string>();
	readonly #nestedTools: NestedLiveToolSlot[] = [];
	#usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

	constructor(options: HudsonTranscriptProjectorOptions) {
		this.#harness = options.harness;
		this.#modelId = options.modelId;
		this.#nowMs = options.nowMs;
		this.#writeBlob = options.writeBlob ?? defaultBlobWriter;
	}

	get providerTag(): string {
		// invariant(02 §2.1): foreign provider and api tags guarantee foreign model classification when handing off back to native.
		return `hudson-external-${this.#harness}`;
	}

	get apiTag(): "hudson-external" {
		return "hudson-external";
	}

	get partialText(): string {
		return this.#text;
	}

	get partialThinking(): string {
		return this.#thinking;
	}

	get activeToolCount(): number {
		return this.#toolStartNames.size;
	}

	get nestedTools(): readonly NestedLiveToolSlot[] {
		return this.#nestedTools;
	}

	nextTimestamp(): number {
		const candidate = Math.max(this.#nowMs(), this.#lastTimestamp + 1);
		this.#lastTimestamp = candidate;
		return candidate;
	}

	beginRound(): number {
		this.#roundTimestamp = this.nextTimestamp();
		this.#text = "";
		this.#thinking = "";
		this.#toolCalls.length = 0;
		return this.#roundTimestamp;
	}

	applyStreamingDelta(kind: "thinking" | "text", delta: string): void {
		if (!this.#roundTimestamp) this.#roundTimestamp = this.nextTimestamp();
		if (kind === "thinking") {
			this.#thinking += delta;
		} else {
			this.#text += delta;
		}
	}

	applyToolStart(event: Extract<DriverEvent, { readonly _tag: "ToolStart" }>): {
		readonly canonicalName: string;
		readonly startedAt: number;
	} {
		if (!this.#roundTimestamp) this.#roundTimestamp = this.nextTimestamp();
		const canonicalName = sanitizeToolName(event.name);
		const startedAt = this.nextTimestamp();
		if (event.parentCallId) {
			this.applyNestedToolStart(event.parentCallId, event.callId, event.name, event.input ?? {});
			return { canonicalName, startedAt };
		}
		this.#toolStartNames.set(event.callId, canonicalName);
		this.#toolCalls.push({
			id: event.callId,
			name: canonicalName,
			arguments: event.input ?? {},
		});
		return { canonicalName, startedAt };
	}

	applyNestedToolStart(
		parentCallId: string,
		callId: string,
		rawToolName: string,
		args: Record<string, unknown>,
	): boolean {
		if (this.#nestedTools.length >= EXTERNAL_NESTED_LIVE_CAP) return false;
		this.#nestedTools.push({
			parentCallId,
			callId,
			name: sanitizeToolName(rawToolName),
			arguments: args,
			status: "running",
			startedAt: this.nextTimestamp(),
		});
		return true;
	}

	applyNestedToolEnd(
		parentCallId: string,
		callId: string,
		output: string,
		isError: boolean,
	): boolean {
		const slot = this.#nestedTools.find(
			(item) => item.parentCallId === parentCallId && item.callId === callId,
		);
		if (!slot) return false;
		slot.status = "done";
		slot.output = output;
		slot.isError = isError;
		slot.durationMs = Math.max(0, this.nextTimestamp() - slot.startedAt);
		return true;
	}

	applyUsage(event: Extract<DriverEvent, { readonly _tag: "Usage" }>): {
		readonly key: string;
		readonly input: number;
		readonly output: number;
		readonly cacheRead: number;
		readonly cacheWrite: number;
		readonly totalTokens: number;
	} {
		const input = Number.isFinite(event.usage.inputTokens ?? 0)
			? (event.usage.inputTokens ?? 0)
			: 0;
		const output = Number.isFinite(event.usage.outputTokens ?? 0)
			? (event.usage.outputTokens ?? 0)
			: 0;
		const cacheRead = Number.isFinite(event.usage.cachedTokens ?? 0)
			? (event.usage.cachedTokens ?? 0)
			: 0;
		const cacheWrite = 0;
		this.#usage = { input, output, cacheRead, cacheWrite };
		return {
			key: `${this.providerTag}/${this.#modelId}`,
			input,
			output,
			cacheRead,
			cacheWrite,
			totalTokens: input + output + cacheRead + cacheWrite,
		};
	}

	buildAssistantMessage(
		stopReason: "stop" | "toolUse" | "aborted" | "error",
	): ProjectedAssistantMessage | undefined {
		if (!this.#text.length && !this.#thinking.length && !this.#toolCalls.length) {
			return undefined;
		}
		const content: Record<string, unknown>[] = [];
		if (this.#thinking.length > 0) {
			content.push({ type: "thinking", thinking: this.#thinking });
		}
		if (this.#text.length > 0) {
			content.push({ type: "text", text: this.#text });
		}
		for (const call of this.#toolCalls) {
			content.push({
				type: "toolCall",
				id: call.id,
				name: call.name,
				arguments: call.arguments,
			});
		}
		return {
			role: "assistant",
			content,
			api: this.apiTag,
			provider: this.providerTag,
			model: this.#modelId,
			usage: {
				input: this.#usage.input,
				output: this.#usage.output,
				cacheRead: this.#usage.cacheRead,
				cacheWrite: this.#usage.cacheWrite,
				totalTokens:
					this.#usage.input + this.#usage.output + this.#usage.cacheRead + this.#usage.cacheWrite,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason,
			timestamp: this.#roundTimestamp || this.nextTimestamp(),
		};
	}

	buildToolResult(
		event: Extract<DriverEvent, { readonly _tag: "ToolEnd" }>,
		options?: { readonly inlineImageBase64?: string },
	): Effect.Effect<ProjectedToolResultPayload, RunnerError> {
		const writeBlob = this.#writeBlob;
		const canonical = this.#toolStartNames.get(event.callId) ?? sanitizeToolName(event.name);
		this.#toolStartNames.delete(event.callId);
		const timestamp = this.nextTimestamp();

		return Effect.gen(function* () {
			const details: Record<string, unknown> = {
				originTool: event.name,
			};
			let renderedOutput = event.output;

			if (event.diffs && event.diffs.length > 0) {
				const projectedFiles: Record<string, unknown>[] = [];
				const diffSections: string[] = [];
				for (const diffEntry of event.diffs) {
					const diffText =
						diffEntry.diff ??
						`--- a/${diffEntry.path}\n+++ b/${diffEntry.path}\n${diffEntry.before !== undefined ? `-${diffEntry.before}\n` : ""}${diffEntry.after !== undefined ? `+${diffEntry.after}\n` : ""}`;
					diffSections.push(diffText);
					projectedFiles.push({
						path: diffEntry.path,
						...(diffEntry.before !== undefined ? { before: diffEntry.before } : {}),
						...(diffEntry.after !== undefined ? { after: diffEntry.after } : {}),
						diff: diffText,
					});
				}
				if (diffSections.length > 0 && renderedOutput.length === 0) {
					renderedOutput = diffSections.join("\n");
				}
				details.files = projectedFiles;
			}

			if (event.presentation?.kind === "html") {
				const payload = event.presentation.payload as Record<string, unknown> | undefined;
				const html = typeof payload?.html === "string" ? payload.html : undefined;
				if (html && html.trim().length > 0 && utf8ByteLength(html) <= EXTERNAL_HTML_MAX_BYTES) {
					const htmlBytes = textEncoder.encode(html);
					const stored = yield* writeBlob(htmlBytes, "text/html; charset=utf-8");
					const rawHeight =
						typeof payload?.height === "number" && Number.isFinite(payload.height)
							? Math.trunc(payload.height)
							: 360;
					details.htmlRender = {
						title:
							event.presentation.title ??
							(typeof payload?.title === "string" ? payload.title : "Rendered view"),
						html: `blob:${stored.sha256}`,
						bytes: stored.bytes,
						height: Math.min(2_000, Math.max(80, rawHeight)),
					};
				}
			} else if (event.presentation?.kind === "ui") {
				const payload = event.presentation.payload as Record<string, unknown> | undefined;
				const rawSpec = payload && "spec" in payload ? payload.spec : payload;
				const checked = validateHudsonUiSpec(rawSpec);
				if (checked.ok) {
					const specJson = JSON.stringify(checked.spec);
					if (utf8ByteLength(specJson) <= EXTERNAL_UI_SPEC_MAX_BYTES) {
						const stored = yield* writeBlob(
							textEncoder.encode(specJson),
							"application/json; charset=utf-8",
						);
						details.uiSpec = {
							title:
								event.presentation.title ??
								(typeof payload?.title === "string" ? payload.title : "UI view"),
							summary:
								typeof payload?.summary === "string"
									? payload.summary
									: (event.presentation.title ?? "UI view"),
							spec: `blob:${stored.sha256}`,
							bytes: stored.bytes,
						};
					}
				}
			}

			const content: Record<string, unknown>[] = [];
			const outputBytes = utf8ByteLength(renderedOutput);
			if (outputBytes > EXTERNAL_TOOL_OUTPUT_SPILL_BYTES) {
				const stored = yield* writeBlob(
					textEncoder.encode(renderedOutput),
					"text/plain; charset=utf-8",
				);
				if (canonical === "exec_command" || canonical === "write_stdin") {
					details.fullOutput = `blob:${stored.sha256}`;
					details.bytes = stored.bytes;
					details.outputReceipt = { truncated: true };
				} else {
					details.outputBlob = {
						hash: stored.sha256,
						bytes: stored.bytes,
						lines: renderedOutput.split("\n").length,
					};
				}
				content.push({
					type: "text",
					text: `${truncateUtf8(renderedOutput, EXTERNAL_TOOL_OUTPUT_SPILL_BYTES)}\n[truncated; full output blob:${stored.sha256}]`,
				});
			} else {
				content.push({ type: "text", text: renderedOutput });
			}

			if (options?.inlineImageBase64) {
				const rawBytes = new Uint8Array(Buffer.from(options.inlineImageBase64, "base64"));
				const detectedMime = detectRasterMimeType(rawBytes);
				if (detectedMime) {
					const stored = yield* writeBlob(rawBytes, detectedMime);
					if (stored.bytes <= EXTERNAL_INLINE_IMAGE_MAX_BYTES) {
						content.push({
							type: "image",
							data: options.inlineImageBase64,
							mimeType: detectedMime,
						});
					} else {
						const existingMedia = Array.isArray(details.media)
							? (details.media as Record<string, unknown>[])
							: [];
						details.media = [
							...existingMedia,
							{
								sha256: stored.sha256,
								bytes: stored.bytes,
								mediaType: detectedMime,
								kind: "image",
							},
						];
					}
				}
			}

			return {
				role: "toolResult",
				toolCallId: event.callId,
				toolName: canonical,
				originTool: event.name,
				content,
				details,
				isError: event.isError,
				timestamp,
			};
		});
	}

	clearRound(): void {
		this.#text = "";
		this.#thinking = "";
		this.#toolCalls.length = 0;
		this.#roundTimestamp = 0;
	}
}
