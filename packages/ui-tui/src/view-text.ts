import type { ThreadSummary, TranscriptRow } from "@hudson/shared/conversation";
import type { TuiLeaseState } from "./lease.ts";

type TuiTone = "heading" | "text" | "muted" | "warning" | "danger" | "accent";

const KIND_TITLES: Readonly<Record<string, string>> = {
	chief: "Chief",
	staff: "Chief's staff",
	project: "Project manager",
	ops: "Project operations",
};

export const tuiThreadTitle = (thread: Pick<ThreadSummary, "title" | "kind"> | undefined): string =>
	thread?.title?.trim() || (thread ? KIND_TITLES[thread.kind] : undefined) || "Untitled thread";

const STEP_STATES: Readonly<Record<string, string>> = {
	"input-streaming": "…",
	"input-available": "…",
	queued: "…",
	running: "…",
	waiting: "…",
	"input-requested": " (waiting for you)",
	held: " (waiting for your approval)",
	"output-error": " (failed)",
	"outcome-unknown": " (outcome unknown)",
	interrupted: " (stopped)",
	cancelled: " (cancelled)",
};

type ResponseBlock = Extract<TranscriptRow, { readonly kind: "response" }>["blocks"][number];
type ToolStep = Extract<
	Extract<ResponseBlock, { readonly kind: "steps" }>["steps"][number],
	{ readonly kind: "tool" }
>;

const describeStep = (step: ToolStep): string => {
	const command = typeof step.input?.cmd === "string" ? step.input.cmd : undefined;
	const label =
		step.family === "shell" && (step.title ?? command)
			? `Ran ${step.title ?? command}`
			: (step.title ?? `Used ${step.name}`);
	const details = step.result?.details;
	const summary =
		details !== null &&
		typeof details === "object" &&
		"toolSummary" in details &&
		typeof details.toolSummary === "string" &&
		details.toolSummary !== step.name
			? details.toolSummary
			: "";
	const text = step.result?.text?.trim() ?? "";
	const output = [summary, text === summary ? "" : text].join("\n").split("\n").filter(Boolean);
	const shown = output.slice(0, 3).map((line) => `  ${line}`);
	if (output.length > 3) shown.push(`  (${output.length - 3} more lines)`);
	return [`${label}${STEP_STATES[step.state] ?? ""}`, ...shown].join("\n");
};

export function describeTranscriptRow(row: TranscriptRow): {
	readonly prefix: string;
	readonly body: string;
	readonly tone: TuiTone;
} {
	switch (row.kind) {
		case "user":
			return { prefix: "You", body: row.text, tone: "heading" };
		case "response": {
			const parts = row.blocks.flatMap((block) =>
				block.kind === "text"
					? [block.markdown]
					: block.kind === "steps"
						? block.steps.flatMap((step) => (step.kind === "tool" ? [describeStep(step)] : []))
						: [],
			);
			const files = row.footer?.files.length ?? 0;
			return {
				prefix: row.streaming ? "Hudson…" : "Hudson",
				body: `${parts.join("\n")}${files > 0 ? ` (${files} ${files === 1 ? "file" : "files"} changed)` : ""}`,
				tone: "text",
			};
		}
		case "day-divider":
			return { prefix: "──", body: row.label, tone: "muted" };
		case "unread-marker":
			return { prefix: "──", body: `${row.unreadCount ?? 1} new`, tone: "accent" };
		case "gap":
			return {
				prefix: "──",
				body: row.offline
					? "Some earlier messages are not loaded while the daemon is offline."
					: "Some earlier messages are not loaded yet.",
				tone: "warning",
			};
		case "reset":
			return { prefix: "──", body: row.reason ?? "The conversation was reset.", tone: "warning" };
		case "compaction":
			return {
				prefix: "──",
				body: row.summary ?? "Earlier messages were summarised.",
				tone: "muted",
			};
		case "wake":
			return { prefix: "Hudson", body: row.title, tone: "heading" };
		case "notice":
			return {
				prefix: "Note",
				body: row.text,
				tone: row.tone === "destructive" ? "danger" : row.tone === "warning" ? "warning" : "muted",
			};
		default:
			return { prefix: "", body: "", tone: "muted" };
	}
}

export const TUI_HELP_ROWS: readonly (readonly [key: string, meaning: string])[] = [
	["Enter", "Send your message"],
	["Esc", "Stop Hudson while it is working"],
	["Ctrl+N", "Start a new thread"],
	["Ctrl+K", "Search threads and commands; ↑↓ choose, Enter open"],
	["Alt+↑ Alt+↓", "Previous or next thread"],
	["Tab", "Move between the thread list and the message box"],
	["1  2", "Allow or deny a request that is waiting for your approval"],
	["!command", "Run a shell command in this terminal, then press Enter to come back"],
	["!", "Open a shell; exit it to come back"],
	["F1", "Show or hide this help"],
	["Ctrl+C", "Quit"],
	["", ""],
	["", "Settings, projects and files live in the room: run hudson project open."],
];

export const tuiStatusLine = (
	lease: TuiLeaseState,
	pendingOutboxCount: number,
	notice: string | null,
): string => {
	const queued =
		pendingOutboxCount > 0
			? `${pendingOutboxCount} ${pendingOutboxCount === 1 ? "message" : "messages"} waiting to send · `
			: "";
	const hints =
		lease.role === "leader"
			? "Enter send · Esc stop · Ctrl+N new · Alt+↑↓ threads · Ctrl+K search · F1 help · Ctrl+C quit"
			: "Read-only: another Hudson window is open and sends your messages · Ctrl+C quit";
	return `${notice ? `${notice} · ` : ""}${queued}${hints}`;
};
