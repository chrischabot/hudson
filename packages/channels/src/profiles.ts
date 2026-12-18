import { randomBytes } from "@hudson/protocol/crypto";
import type { ThreadId } from "@hudson/protocol/ids";
import { encodeUlidAt as sharedEncodeUlidAt } from "@hudson/shared/identity";
import * as Schema from "effect/Schema";
import type { RenderedCardBlock } from "./algebra.ts";

const CHANNEL_PLATFORMS = [
	"telegram",
	"slack",
	"discord",
	"whatsapp",
	"imessage",
	"github",
] as const;

export const ChannelPlatformSchema = Schema.Literals(CHANNEL_PLATFORMS);
export type ChannelPlatform = Schema.Schema.Type<typeof ChannelPlatformSchema>;

const ChannelErrorCodeSchema = Schema.Literals([
	"unsupported_platform",
	"invalid_argument",
	"invalid_signature",
	"invalid_packet",
	"invalid_ticket",
	"invalid_media_origin",
	"media_too_large",
	"media_redirect_limit",
	"media_ssrf_blocked",
	"media_digest_mismatch",
	"binding_not_found",
	"binding_changed",
	"binding_inactive",
	"generation_stale",
	"alias_collision",
	"link_rate_limited",
	"link_invalid",
	"link_code_already_used",
	"link_code_expired",
	"unauthorized",
	"idempotency_conflict",
	"epoch_fenced",
	"card_not_found",
	"card_closed",
	"card_invalid_selection",
	"cas_conflict",
	"destination_unavailable",
	"rate_limited",
	"carrier_rejected",
	"carrier_ambiguous",
	"carrier_transport",
	"storage_failed",
	"crypto_failed",
	"unsupported_operation",
]);

export class ChannelError extends Schema.TaggedError<ChannelError>()("ChannelError", {
	code: ChannelErrorCodeSchema,
	message: Schema.String,
	platform: Schema.optionalKey(Schema.String),
	retryAfterMs: Schema.optionalKey(Schema.Number),
	causeDetail: Schema.optionalKey(Schema.String),
}) {}

export interface ChannelProfile {
	readonly supportsEdit: boolean;
	readonly nativeStream: boolean;
	readonly maxLength: number;
	readonly richCards: boolean;
	readonly buttons: number;
	readonly callbackBytes: number;
	readonly dialect: string;
	readonly selfIdentify: boolean;
}

const PROFILES: Readonly<Record<ChannelPlatform, ChannelProfile>> = {
	slack: {
		supportsEdit: true,
		nativeStream: false,
		maxLength: 4_000,
		richCards: true,
		buttons: 25,
		callbackBytes: 2_000,
		dialect: "mrkdwn",
		selfIdentify: true,
	},
	telegram: {
		supportsEdit: true,
		nativeStream: false,
		maxLength: 4_096,
		richCards: true,
		buttons: 100,
		callbackBytes: 64,
		dialect: "MarkdownV2",
		selfIdentify: true,
	},
	discord: {
		supportsEdit: true,
		nativeStream: false,
		maxLength: 2_000,
		richCards: true,
		buttons: 25,
		callbackBytes: 100,
		dialect: "Discord Markdown",
		selfIdentify: true,
	},
	whatsapp: {
		supportsEdit: false,
		nativeStream: false,
		maxLength: 4_096,
		richCards: false,
		buttons: 3,
		callbackBytes: 256,
		dialect: "WhatsApp",
		selfIdentify: true,
	},
	imessage: {
		supportsEdit: false,
		nativeStream: false,
		maxLength: 20_000,
		richCards: false,
		buttons: 0,
		callbackBytes: 0,
		dialect: "plain",
		selfIdentify: false,
	},
	github: {
		supportsEdit: false,
		nativeStream: false,
		maxLength: 65_536,
		richCards: false,
		buttons: 0,
		callbackBytes: 0,
		dialect: "GFM",
		selfIdentify: true,
	},
};

function isChannelPlatform(value: string): value is ChannelPlatform {
	return Object.hasOwn(PROFILES, value);
}

export function channelProfile(platform: string): ChannelProfile {
	if (!isChannelPlatform(platform)) {
		throw new ChannelError({
			code: "unsupported_platform",
			message: `Unsupported channel platform: ${platform}`,
			platform,
		});
	}
	return { ...PROFILES[platform] };
}

export function profileContext(platform: string, profile: ChannelProfile): string {
	return `Channel: ${platform}. ${profile.dialect}, max ${profile.maxLength} chars, ${profile.buttons} buttons. ${profile.nativeStream ? "Streams live." : profile.supportsEdit ? "Edits one status line." : "No live progress."}${profile.selfIdentify ? " Identify as AI." : ""}`;
}

export function outboundDisclosure(platform: string): string | undefined {
	switch (platform) {
		case "telegram":
			return "I’m Hudson, an AI assistant. Messages are processed by the owner’s AI provider.";
		case "github":
			return "Posted by Hudson, an AI assistant.";
		default:
			return undefined;
	}
}

export function channelThreadLink(appOrigin: string, threadId: ThreadId, entryId: number): string {
	const base = new URL(appOrigin);
	if (
		base.protocol !== "https:" ||
		base.username ||
		base.password ||
		!Number.isSafeInteger(entryId) ||
		entryId < 0
	) {
		throw new ChannelError({
			code: "invalid_argument",
			message: "Invalid channel thread link",
		});
	}
	const url = new URL(`/t/${threadId}`, base.origin);
	url.searchParams.set("at", String(entryId));
	return url.href;
}

function splitBlock(text: string, limit: number): string[] {
	const result: string[] = [];
	let chunk = "";
	for (const char of text) {
		if (chunk.length + char.length > limit) {
			result.push(chunk);
			chunk = "";
		}
		chunk += char;
	}
	if (chunk) result.push(chunk);
	return result;
}

export function channelMarkdown(
	markdown: string,
	limit: number,
	threadLink?: string,
): readonly string[] {
	if (!Number.isInteger(limit) || limit < 128) {
		throw new ChannelError({
			code: "invalid_argument",
			message: "Invalid channel message length",
		});
	}
	const lines = markdown.split("\n");
	const kept: string[] = [];
	let shortened = false;
	for (let at = 0; threadLink && at < lines.length; ) {
		const line = lines[at] ?? "";
		const fence = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
		if (fence) {
			const fenceEnd = new RegExp(`^\\s*${fence[0]}{${fence.length},}\\s*$`, "u");
			let end = at + 1;
			while (end < lines.length && !fenceEnd.test(lines[end] ?? "")) end++;
			const body = lines.slice(at + 1, end);
			kept.push(line, ...body.slice(0, 8));
			if (body.length > 8) {
				kept.push("…");
				shortened = true;
			}
			if (end < lines.length) kept.push(lines[end] ?? fence);
			at = end + 1;
		} else if (
			/^diff --git /u.test(line) ||
			(/^--- /u.test(line) && /^\+\+\+ /u.test(lines[at + 1] ?? ""))
		) {
			let end = at + 1;
			while (
				end < lines.length &&
				/^(?:diff --git |index |(?:new|deleted) file mode |@@|[+ -]|\\ No newline)/u.test(
					lines[end] ?? "",
				)
			) {
				end++;
			}
			kept.push(...lines.slice(at, Math.min(end, at + 8)));
			if (end - at > 8) {
				kept.push("…");
				shortened = true;
			}
			at = end;
		} else if (
			line.trimStart().startsWith("|") ||
			(line.includes("|") &&
				/^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/u.test(lines[at + 1] ?? ""))
		) {
			let end = at + 1;
			while (end < lines.length && lines[end]?.includes("|")) end++;
			kept.push(...lines.slice(at, Math.min(end, at + 6)));
			if (end - at > 6) {
				kept.push("…");
				shortened = true;
			}
			at = end;
		} else {
			kept.push(line);
			at++;
		}
	}
	const output =
		(threadLink ? kept.join("\n") : markdown) +
		(threadLink && (shortened || markdown.length > 1000 || lines.length > 20)
			? `\n\n[Open thread](${threadLink})`
			: "");
	if (output.length <= limit) return output.length ? [output] : [];
	const parts: string[] = [];
	let current = "";
	for (const block of output.split(/\n\n/u)) {
		if (current && current.length + 2 + block.length <= limit) {
			current += `\n\n${block}`;
			continue;
		}
		if (current) {
			parts.push(current);
			current = "";
		}
		if (block.length <= limit) {
			current = block;
			continue;
		}
		for (const line of block.split("\n")) {
			if (current && current.length + 1 + line.length <= limit) {
				current += `\n${line}`;
				continue;
			}
			if (current) {
				parts.push(current);
				current = "";
			}
			const pieces = splitBlock(line, limit);
			current = pieces.pop() ?? "";
			parts.push(...pieces);
		}
	}
	if (current) parts.push(current);
	return parts;
}

const TELEGRAM_ESCAPE_RE = /([_*[\]()~`>#+\-=|{}.!\\])/gu;

export function formatTelegramMarkdownV2(markdown: string): string {
	return markdown.replace(TELEGRAM_ESCAPE_RE, "\\$1");
}

function formatSlackMrkdwn(markdown: string): string {
	return markdown
		.replace(/\*\*([^*\n]+)\*\*/gu, "*$1*")
		.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/gu, "<$2|$1>");
}

function formatPlainText(markdown: string): string {
	return markdown
		.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/gu, "$1 ($2)")
		.replace(/\*\*([^*\n]+)\*\*/gu, "$1")
		.replace(/`([^`\n]+)`/gu, "$1");
}

export function formatCarrierMessage(
	platform: ChannelPlatform,
	markdown: string,
	options?: { readonly threadLink?: string; readonly includeDisclosure?: boolean },
): readonly string[] {
	const profile = channelProfile(platform);
	let body = markdown;
	if (options?.includeDisclosure && profile.selfIdentify) {
		const disclosure = outboundDisclosure(platform);
		if (disclosure && !body.includes(disclosure)) {
			body = body ? `${body}\n\n${disclosure}` : disclosure;
		}
	}
	const chunks = channelMarkdown(body, profile.maxLength, options?.threadLink);
	switch (platform) {
		case "telegram":
			return chunks.map((chunk) => {
				const escaped = formatTelegramMarkdownV2(chunk);
				return escaped.length <= profile.maxLength
					? escaped
					: escaped.slice(0, profile.maxLength - 1);
			});
		case "slack":
			return chunks.map(formatSlackMrkdwn);
		case "imessage":
			return chunks.map(formatPlainText);
		case "discord":
		case "whatsapp":
		case "github":
			return chunks;
	}
}

export function encodeUlidAt(timestampMs: number, entropy?: Uint8Array): string {
	return sharedEncodeUlidAt(timestampMs, entropy ?? randomBytes(16));
}

export function conversationKey(bindingId: string, conversationId: string): string {
	return JSON.stringify([bindingId, conversationId]);
}

export function renderCardCopiesPlainText(
	copies: readonly RenderedCardBlock[],
	notice: string,
): string {
	const lines: string[] = [];
	for (const copy of copies) {
		lines.push(copy.text);
		if (copy.buttons.length > 0 && !copy.outcome) {
			lines.push(copy.buttons.map((b, i) => `${i + 1}. ${b.label}`).join("\n"));
		}
		if (copy.linkButton) {
			lines.push(copy.linkButton.url);
		}
	}
	if (notice.trim()) lines.push(notice.trim());
	return lines.join("\n\n");
}
