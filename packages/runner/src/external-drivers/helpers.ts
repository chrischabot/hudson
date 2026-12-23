import { isAbsolute, relative } from "node:path";
import type { JsonObject } from "@hudson/protocol/canonical";
import { parseReleaseVersion, precedesReleaseVersion } from "@hudson/protocol/version";
import { utf8ByteLength } from "@hudson/shared/output";
import { validateHudsonUiSpec } from "@hudson/shared/ui-spec-validation";
import * as Effect from "effect/Effect";
import { type DriverFault, EXTERNAL_HTML_MAX_BYTES, EXTERNAL_UI_SPEC_MAX_BYTES } from "../types.ts";
import { type DriverInteractionAnswer, MAX_ANTIGRAVITY_TOOL_PAYLOAD_CHARS } from "./types.ts";

const HTML_TOOL_NAMES = ["html_render", "hudson_render_html"] as const;

const UI_TOOL_NAMES = ["ui_render", "hudson_render_ui"] as const;

function matchesHudsonRenderTool(
	toolName: string,
	shortNames: readonly string[],
	options?: {
		readonly server?: string;
		readonly bridgeServerName?: string;
		readonly requireExplicitServer?: boolean;
	},
): boolean {
	const bridge = options?.bridgeServerName ?? "hudson";
	if (options?.server !== undefined) {
		if (options.server !== bridge) return false;
		return shortNames.includes(toolName);
	}
	const prefixed = shortNames.flatMap((name) => [
		`mcp__${bridge}__${name}`,
		`mcp_${bridge}_${name}`,
		`${bridge}/${name}`,
		`${bridge}:${name}`,
	]);
	if (prefixed.includes(toolName)) return true;
	if (options?.requireExplicitServer) return false;
	return shortNames.includes(toolName);
}

export function extractHtmlRenderPayload(
	toolName: string,
	input: Record<string, unknown> | undefined,
	isError: boolean,
	server?: string,
	options?: { readonly bridgeServerName?: string; readonly requireExplicitServer?: boolean },
): { readonly title: string; readonly html: string; readonly height?: number } | undefined {
	if (
		isError ||
		!matchesHudsonRenderTool(toolName, HTML_TOOL_NAMES, {
			...(server !== undefined ? { server } : {}),
			...options,
		}) ||
		!input
	) {
		return undefined;
	}
	if (typeof input.html !== "string" || input.html.trim().length === 0) return undefined;
	if (utf8ByteLength(input.html) > EXTERNAL_HTML_MAX_BYTES) return undefined;
	const height =
		typeof input.height === "number" && Number.isFinite(input.height)
			? Math.max(80, Math.min(2_000, Math.round(input.height)))
			: undefined;
	return {
		title:
			typeof input.title === "string" && input.title.trim().length > 0
				? input.title.trim()
				: "Rendered view",
		html: input.html,
		...(height !== undefined ? { height } : {}),
	};
}

export function extractUiSpecPayload(
	toolName: string,
	input: Record<string, unknown> | undefined,
	isError: boolean,
	server?: string,
	options?: { readonly bridgeServerName?: string; readonly requireExplicitServer?: boolean },
): { readonly title: string; readonly summary: string; readonly spec: JsonObject } | undefined {
	if (
		isError ||
		!matchesHudsonRenderTool(toolName, UI_TOOL_NAMES, {
			...(server !== undefined ? { server } : {}),
			...options,
		}) ||
		!input
	) {
		return undefined;
	}
	let candidate: unknown = input.spec;
	if (typeof candidate === "string") {
		try {
			candidate = JSON.parse(candidate);
		} catch {
			return undefined;
		}
	}
	const checked = validateHudsonUiSpec(candidate);
	if (!checked.ok) return undefined;
	const serialized = JSON.stringify(checked.spec);
	if (utf8ByteLength(serialized) > EXTERNAL_UI_SPEC_MAX_BYTES) return undefined;
	const title =
		typeof input.title === "string" && input.title.trim().length > 0
			? input.title.trim()
			: "UI view";
	const summary =
		typeof input.summary === "string" && input.summary.trim().length > 0
			? input.summary.trim()
			: title;
	return {
		title,
		summary,
		spec: checked.spec as JsonObject,
	};
}

export function compareSemver(a: string, b: string): number {
	const left = parseReleaseVersion(a.replace(/^v/u, "").split("-")[0] ?? a);
	const right = parseReleaseVersion(b.replace(/^v/u, "").split("-")[0] ?? b);
	if (!left || !right) return 0;
	if (precedesReleaseVersion(left, right)) return -1;
	if (precedesReleaseVersion(right, left)) return 1;
	return 0;
}

export function sanitizeAntigravityToolPayload(text: string): string {
	if (text.length <= MAX_ANTIGRAVITY_TOOL_PAYLOAD_CHARS) return text;
	const headChars = Math.floor(MAX_ANTIGRAVITY_TOOL_PAYLOAD_CHARS * 0.45);
	const tailChars = MAX_ANTIGRAVITY_TOOL_PAYLOAD_CHARS - headChars;
	const omitted = text.length - MAX_ANTIGRAVITY_TOOL_PAYLOAD_CHARS;
	return `${text.slice(0, headChars)}\n...[truncated ${omitted} chars]...\n${text.slice(-tailChars)}`;
}

export function tomlString(value: string): string {
	return JSON.stringify(value);
}

export function defaultInteractionDeny(): Effect.Effect<DriverInteractionAnswer, DriverFault> {
	return Effect.succeed({ outcome: "denied" });
}

export function isInsideRoot(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
