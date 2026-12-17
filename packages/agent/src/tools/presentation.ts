import { utf8ByteLength } from "@hudson/shared/output";
import { hudsonUiModelGuide } from "@hudson/shared/ui-catalog";
import * as Effect from "effect/Effect";
import { ToolExecutionError } from "../types.ts";
import { isPlainRecord } from "./shared.ts";

const HTML_RENDER_MAX_BYTES = 2 * 1024 * 1024;
const UI_RENDER_MAX_BYTES = 512 * 1024;

export function validatePresentationArguments(
	toolName: "html_render" | "ui_render" | "suggest_replies",
	args: Record<string, unknown>,
): Effect.Effect<void, ToolExecutionError> {
	if (toolName === "html_render") {
		const title = typeof args.title === "string" ? args.title.trim() : "";
		const html = typeof args.html === "string" ? args.html : "";
		if (!title || title.length > 160 || !html.trim()) {
			return Effect.fail(
				new ToolExecutionError({
					code: "invalid_arguments",
					toolName,
					message: "html_render requires non-empty title (<= 160 chars) and html.",
				}),
			);
		}
		if (utf8ByteLength(html) > HTML_RENDER_MAX_BYTES) {
			return Effect.fail(
				new ToolExecutionError({
					code: "invalid_arguments",
					toolName,
					message: `html_render payload exceeds 2 MiB limit.`,
				}),
			);
		}
		return Effect.void;
	}

	if (toolName === "ui_render") {
		const title = typeof args.title === "string" ? args.title.trim() : "";
		const summary = typeof args.summary === "string" ? args.summary.trim() : "";
		const spec = typeof args.spec === "string" ? args.spec : "";
		if (!title || title.length > 160 || !summary || summary.length > 4_000) {
			return Effect.fail(
				new ToolExecutionError({
					code: "invalid_arguments",
					toolName,
					message: "ui_render requires valid title (<= 160) and summary (<= 4,000).",
				}),
			);
		}
		if (utf8ByteLength(spec) > UI_RENDER_MAX_BYTES) {
			return Effect.fail(
				new ToolExecutionError({
					code: "invalid_arguments",
					toolName,
					message: "ui_render spec exceeds 512 KiB limit.",
				}),
			);
		}
		try {
			const parsed: unknown = JSON.parse(spec);
			if (!isPlainRecord(parsed)) {
				return Effect.fail(
					new ToolExecutionError({
						code: "invalid_arguments",
						toolName,
						message: `ui_render spec must be a JSON object.\n\n${hudsonUiModelGuide()}`,
					}),
				);
			}
		} catch {
			return Effect.fail(
				new ToolExecutionError({
					code: "invalid_arguments",
					toolName,
					message: `ui_render spec must be valid JSON.\n\n${hudsonUiModelGuide()}`,
				}),
			);
		}
		return Effect.void;
	}

	const options = Array.isArray(args.options) ? args.options : [];
	const seen = new Set<string>();
	for (const opt of options) {
		if (typeof opt !== "string") {
			return Effect.fail(
				new ToolExecutionError({
					code: "invalid_arguments",
					toolName,
					message: "suggest_replies options must be strings.",
				}),
			);
		}
		const trimmed = opt.trim();
		if (!trimmed || trimmed.length > 80 || seen.has(trimmed.toLowerCase())) {
			return Effect.fail(
				new ToolExecutionError({
					code: "invalid_arguments",
					toolName,
					message: "suggest_replies options must be 1-3 distinct non-empty labels (<= 80 chars).",
				}),
			);
		}
		seen.add(trimmed.toLowerCase());
	}
	return Effect.void;
}
