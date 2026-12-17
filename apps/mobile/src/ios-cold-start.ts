import {
	type MobileColdStartEvent,
	type MobileShellListenerEvent,
	validateMobileColdStartEvent,
} from "@hudson/platform";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

export function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Readonly<Record<string, unknown>>)
		: null;
}

function normalizeDeepLinkColdStart(url: string): MobileColdStartEvent | null {
	if (!url.startsWith("hudson://")) return null;
	let threadId = "deep_link";
	let interactionId: string | undefined;
	try {
		const parsed = new URL(url);
		if (parsed.hostname === "thread") {
			const segment = parsed.pathname.replace(/^\/+/u, "").split("/")[0] ?? "";
			if (segment.length > 0) {
				threadId = segment;
			}
		} else if (parsed.hostname.length > 0) {
			threadId = parsed.hostname;
		}
		const interaction = parsed.searchParams.get("i");
		if (interaction !== null && interaction.trim().length > 0) {
			interactionId = interaction.trim();
		}
	} catch {
		return null;
	}
	return {
		kind: "remote_open",
		notificationId: interactionId ?? `deep_link:${threadId}`,
		action: "open",
		threadId,
		deepLinkUrl: url,
		...(interactionId !== undefined ? { interactionId } : {}),
	};
}

export function normalizeNativeColdStartPayload(
	source: MobileShellListenerEvent | "native_drain",
	raw: unknown,
): MobileColdStartEvent | null {
	const rec = asRecord(raw);
	if (rec === null) return null;

	if (rec.kind === "local_open") {
		if (
			typeof rec.notificationId === "string" &&
			typeof rec.action === "string" &&
			typeof rec.requestId === "string"
		) {
			return {
				kind: "local_open",
				notificationId: rec.notificationId,
				action: rec.action,
				requestId: rec.requestId,
				...(typeof rec.reply === "string" ? { reply: rec.reply } : {}),
			};
		}
		return null;
	}
	if (rec.kind === "remote_open") {
		if (
			typeof rec.notificationId === "string" &&
			typeof rec.action === "string" &&
			typeof rec.threadId === "string" &&
			typeof rec.deepLinkUrl === "string"
		) {
			return {
				kind: "remote_open",
				notificationId: rec.notificationId,
				action: rec.action,
				threadId: rec.threadId,
				deepLinkUrl: rec.deepLinkUrl,
				...(typeof rec.interactionId === "string" ? { interactionId: rec.interactionId } : {}),
			};
		}
		return null;
	}
	if (rec.kind === "remote_verified_answer") {
		const verified = asRecord(rec.verifiedNotice);
		if (
			typeof rec.notificationId === "string" &&
			typeof rec.action === "string" &&
			verified !== null &&
			typeof verified.account === "string" &&
			typeof verified.plaintext === "string"
		) {
			return {
				kind: "remote_verified_answer",
				notificationId: rec.notificationId,
				action: rec.action,
				...(typeof rec.reply === "string" ? { reply: rec.reply } : {}),
				verifiedNotice: {
					account: verified.account,
					plaintext: verified.plaintext,
				},
			};
		}
		return null;
	}

	if (source === "deepLink") {
		return typeof rec.url === "string" ? normalizeDeepLinkColdStart(rec.url) : null;
	}

	if (source === "sharedCapture") {
		if (typeof rec.id === "string" && rec.id.trim().length > 0 && typeof rec.text === "string") {
			return {
				kind: "local_open",
				notificationId: rec.id,
				action: "shared_capture",
				requestId: rec.id,
				reply: rec.text,
			};
		}
		return null;
	}

	if (typeof rec.notificationId === "string" && typeof rec.action === "string") {
		const verified = asRecord(rec.verifiedNotice);
		if (
			verified !== null &&
			typeof verified.account === "string" &&
			typeof verified.plaintext === "string"
		) {
			return {
				kind: "remote_verified_answer",
				notificationId: rec.notificationId,
				action: rec.action,
				...(typeof rec.reply === "string" ? { reply: rec.reply } : {}),
				verifiedNotice: {
					account: verified.account,
					plaintext: verified.plaintext,
				},
			};
		}
		if (typeof rec.deepLinkUrl === "string" || typeof rec.threadId === "string") {
			const threadId = typeof rec.threadId === "string" ? rec.threadId : "thread";
			const interactionId =
				typeof rec.interactionId === "string" && rec.interactionId.length > 0
					? rec.interactionId
					: undefined;
			const deepLinkUrl =
				typeof rec.deepLinkUrl === "string"
					? rec.deepLinkUrl
					: `hudson://thread/${threadId}${interactionId !== undefined ? `?i=${encodeURIComponent(interactionId)}` : ""}`;
			return {
				kind: "remote_open",
				notificationId: rec.notificationId,
				action: rec.action,
				threadId,
				deepLinkUrl,
				...(interactionId !== undefined ? { interactionId } : {}),
			};
		}
		const requestId =
			typeof rec.requestId === "string" && rec.requestId.length > 0
				? rec.requestId
				: rec.notificationId;
		return {
			kind: "local_open",
			notificationId: rec.notificationId,
			action: rec.action,
			requestId,
			...(typeof rec.reply === "string" ? { reply: rec.reply } : {}),
		};
	}

	if (typeof rec.url === "string") {
		return normalizeDeepLinkColdStart(rec.url);
	}

	return null;
}

export function validateNormalizedColdStartEvent(
	event: MobileColdStartEvent | null,
): MobileColdStartEvent | null {
	if (event === null) return null;
	const exit = Effect.runSyncExit(validateMobileColdStartEvent(event));
	return Exit.isSuccess(exit) ? exit.value : null;
}
