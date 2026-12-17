import type { InteractionStatus } from "@hudson/shared/conversation";

export type RunEndOutcome = "answered" | "interrupted" | "failed";

const RUN_OUTCOMES: Readonly<Record<string, RunEndOutcome>> = {
	done: "answered",
	answered: "answered",
	interrupted: "interrupted",
	aborted: "interrupted",
};

export function runEndEntryFields(payload: Readonly<Record<string, unknown>>): {
	readonly outcome: RunEndOutcome;
	readonly cause?: string;
	readonly reason?: string;
	readonly taskId?: number;
} {
	const cause = typeof payload.outcome === "string" ? payload.outcome : "";
	const reason = typeof payload.reason === "string" ? payload.reason : "";
	return {
		outcome: RUN_OUTCOMES[cause] ?? "failed",
		...(cause ? { cause } : {}),
		...(reason ? { reason } : {}),
		...(typeof payload.taskId === "number" ? { taskId: payload.taskId } : {}),
	};
}

interface RunEndNotice {
	readonly text: string;
	readonly tone: "info" | "warning";
	readonly retryable: boolean;
}

const TEMPORARY = new Set([
	"transient_http",
	"proxy_large_503",
	"stream_lost",
	"websocket_fallback",
	"unavailable",
]);
const REJECTED = new Set([
	"bad_request",
	"invalid_schema",
	"reasoning_rejected",
	"capability_rejected",
]);

function modelErrorText(reason: string): { readonly text: string; readonly retryable: boolean } {
	const code = reason.split(":")[0] ?? "";
	if (TEMPORARY.has(code))
		return { text: "The model service had a temporary problem.", retryable: true };
	if (code === "length")
		return {
			text: "The reply reached the model's output limit. Ask Hudson to continue.",
			retryable: false,
		};
	if (code === "content_filter")
		return { text: "The model's content filter stopped this reply.", retryable: false };
	if (code === "incomplete")
		return { text: "The model stopped before the reply was complete.", retryable: true };
	if (code === "context_overflow")
		return {
			text: "This conversation is too long for the model to read. Start a new thread or rewind to an earlier message.",
			retryable: false,
		};
	if (code === "model_not_found")
		return {
			text: "This account can’t use the model Hudson is set to. Choose another under Settings, Models, then continue.",
			retryable: true,
		};
	if (REJECTED.has(code))
		return { text: "The model service turned this request down.", retryable: true };
	if (code === "provider_error")
		return { text: "The model service returned an error.", retryable: true };
	return { text: "The model couldn't answer.", retryable: true };
}

export function runEndNotice(
	outcome: RunEndOutcome,
	cause: string | undefined,
	reason: string | undefined,
): RunEndNotice | undefined {
	if (outcome === "answered") return undefined;
	if (outcome === "interrupted")
		return { text: "You stopped this run.", tone: "info", retryable: false };
	const fail = (text: string, retryable = true): RunEndNotice => ({
		text,
		tone: "warning",
		retryable,
	});
	switch (cause) {
		case "nothing_to_answer":
			return undefined;
		case "model_error": {
			const described = modelErrorText(reason ?? "");
			return fail(described.text, described.retryable);
		}
		case "no_model":
			return fail("No model is set up for this thread, so it couldn't answer.", false);
		case "reset":
			return fail("The conversation was reset before this run finished.", false);
		case "orphaned":
			return fail("This run was cut off when Hudson restarted.");
		case "restart_limit":
			return fail("This run kept failing after restarts, so Hudson stopped it.");
		case "turn_limit":
			return fail("This run reached its step limit before it finished.");
		case "faulted":
			return fail("Hudson hit an internal error and stopped this run.");
		default:
			return fail("This run stopped before it finished.");
	}
}

export function interactionNoticeText(label: string, outcome: InteractionStatus): string {
	switch (outcome) {
		case "open":
			return `Waiting for your answer: ${label}`;
		case "answered":
			return `You answered: ${label}`;
		case "defaulted":
			return `Answered with the default: ${label}`;
		case "expired":
			return `No answer in time: ${label}`;
		case "declined":
			return `You declined: ${label}`;
		case "withdrawn":
		case "cancelled":
			return `No longer needed: ${label}`;
		case "superseded":
			return `Replaced by a newer question: ${label}`;
	}
}

export function planNoticeText(title: string, current: boolean): string {
	return current ? `Plan updated: ${title}` : `Earlier plan: ${title}`;
}
