import { hexEncode, randomBytes } from "@hudson/protocol/crypto";
import type { DriverFault, HarnessAutonomyClass } from "../types.ts";
import type {
	HarnessDocState,
	HumanTurnToken,
	StoredHarnessError,
	VerifyHumanOriginSender,
} from "./types.ts";

const PAIRED_DEVICE_RE = /^p_[a-z2-7]{20}$/u;

export function verifyHumanOrigin(
	sender: VerifyHumanOriginSender | undefined,
	options?: { readonly allowOwnerChannel?: boolean; readonly nowMs?: number },
): HumanTurnToken | undefined {
	if (!sender) return undefined;
	const verifiedAt = options?.nowMs ?? 0;
	if (sender.kind === "owner_device") {
		if (sender.id === "local" && sender.humanVerified === true) {
			return {
				token: `ht_local_${hexEncode(randomBytes(8))}`,
				source: "local_device",
				verifiedAt,
			};
		}
		if (PAIRED_DEVICE_RE.test(sender.id)) {
			return {
				token: `ht_paired_${hexEncode(randomBytes(8))}`,
				source: "paired_device",
				verifiedAt,
			};
		}
		if (sender.humanVerified === true && sender.id.length > 0) {
			return {
				token: `ht_device_${hexEncode(randomBytes(8))}`,
				source: "local_device",
				verifiedAt,
			};
		}
	}
	if (
		sender.kind === "channel" &&
		options?.allowOwnerChannel === true &&
		sender.humanVerified === true
	) {
		return {
			token: `ht_channel_${hexEncode(randomBytes(8))}`,
			source: "owner_channel",
			verifiedAt,
		};
	}
	return undefined;
}

// invariant(mission-control-12): mission authority is carried separately from a person's and is only ever set by the host for a delivery that belongs to the worker's current assignment.
export const lacksOrigin = (
	autonomy: string,
	item: { readonly humanVerified: boolean; readonly mission?: string },
): boolean => autonomy === "interactive_only" && !item.humanVerified && !item.mission;

export const missionOf = (sender: VerifyHumanOriginSender | undefined): string | undefined =>
	sender?.kind === "agent" || sender?.kind === "service" ? sender.mission : undefined;

export function mintReviewDispatchToken(nowMs: number): HumanTurnToken {
	return {
		token: `ht_review_${hexEncode(randomBytes(8))}`,
		source: "review_dispatch",
		verifiedAt: nowMs,
	};
}

export function resolveHarnessAutonomy(
	doc: Pick<HarnessDocState, "harness" | "authMode"> | undefined,
): HarnessAutonomyClass {
	const harness = doc?.harness ?? "native";
	if (harness === "native") return "autonomous";
	if (harness === "codex" && (doc?.authMode ?? "hudson_broker") === "hudson_broker") {
		return "autonomous";
	}
	return "interactive_only";
}

export function mapFaultToStoredHarnessError(fault: DriverFault, at: number): StoredHarnessError {
	if (fault.code === "overage_blocked") {
		return {
			code: "overage_blocked",
			recoverable: false,
			ctaKind: "switch_to_native",
			message: fault.message,
			at,
		};
	}
	if (fault.code === "auth_required") {
		return {
			code: "auth_expired",
			recoverable: fault.recoverable,
			ctaKind: fault.cta === "terminal_login" ? "terminal_login" : "reauthenticate",
			message: fault.message,
			at,
		};
	}
	if (fault.code === "quota_exceeded") {
		return {
			code: "quota_exhausted",
			recoverable: fault.recoverable,
			ctaKind: "switch_to_native",
			message: fault.message,
			at,
		};
	}
	if (fault.code === "sandbox_unavailable") {
		return {
			code: "sandbox_denied",
			recoverable: false,
			ctaKind: "none",
			message: fault.message,
			at,
		};
	}
	if (fault.code === "protocol_error") {
		return {
			code: "incompatible_version",
			recoverable: fault.recoverable,
			ctaKind: "none",
			message: fault.message,
			at,
		};
	}
	return {
		code: "cli_crashed",
		recoverable: fault.recoverable,
		ctaKind: "resume",
		message: fault.message,
		at,
	};
}

export const CANONICAL_TOOL_MAP: Readonly<Record<string, string>> = Object.freeze({
	bash: "exec_command",
	shell: "exec_command",
	run_command: "exec_command",
	terminal: "exec_command",
	execute: "exec_command",
	execute_command: "exec_command",
	exec_command: "exec_command",
	write_stdin: "write_stdin",
	apply_patch: "apply_patch",
	edit_file: "apply_patch",
	write_file: "apply_patch",
	replace_file_content: "apply_patch",
	multi_replace_file_content: "apply_patch",
	patch: "apply_patch",
	edit: "apply_patch",
	write: "apply_patch",
	read: "read",
	read_file: "read",
	view_file: "read",
	grep: "grep",
	grep_search: "grep",
	glob: "grep",
	find_by_name: "grep",
	ls: "grep",
	list_dir: "grep",
	web_search: "web_search",
	websearch: "web_search",
	search_web: "web_search",
	web_fetch: "web_fetch",
	webfetch: "web_fetch",
	update_plan: "update_plan",
	todowrite: "update_plan",
	submit_plan: "submit_plan",
	request_user_input: "request_user_input",
	ask_user_question: "request_user_input",
	spawn_agent: "spawn_agent",
	task: "spawn_agent",
});

export function sanitizeToolName(rawName: string): string {
	const lowered = rawName.trim().toLowerCase();
	const mapped = CANONICAL_TOOL_MAP[lowered];
	if (mapped) return mapped;
	if (lowered.startsWith("mcp__")) {
		const cleaned = rawName.replace(/[^a-zA-Z0-9_-]/gu, "_").slice(0, 64);
		return cleaned.length > 0 ? cleaned : "mcp__tool";
	}
	const cleaned = rawName.replace(/[^a-zA-Z0-9_-]/gu, "_").slice(0, 64);
	return cleaned.length > 0 ? cleaned : "external_tool";
}
