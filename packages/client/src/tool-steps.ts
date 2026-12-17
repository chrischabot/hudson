import type { RightSideEvidence, ToolState, ToolStep } from "@hudson/shared/conversation";
import { projectToolResult, projectToolTitle } from "./project-tool-steps.ts";

type ToolFamily = ToolStep["family"];
type Rec = Readonly<Record<string, unknown>>;

export interface ToolCallEvidence extends RightSideEvidence {
	readonly toolOutput?: string;
	readonly toolDetails?: Rec;
}

export interface ToolCallInput {
	readonly callId: string;
	readonly toolName: string;
	readonly input: unknown;
	readonly interactionId?: string;
}

const isRec = (value: unknown): value is Rec =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const strings = (value: unknown): readonly string[] =>
	Array.isArray(value) ? value.flatMap((item) => (typeof item === "string" ? [item] : [])) : [];

const TITLE_LIMIT = 120;

function clip(text: string, limit = TITLE_LIMIT): string {
	const line = text.split("\n").find((part) => part.trim().length > 0) ?? "";
	const single = line.trim();
	const multi = text.trim().includes("\n");
	if (single.length <= limit && !multi) return single;
	return `${single.slice(0, limit).trimEnd()}…`;
}

function displayPath(path: string): string {
	const trimmed = path
		.trim()
		.replace(/^\.\//u, "")
		.replace(/^workspace\//u, "");
	if (trimmed.length <= 60) return trimmed;
	const parts = trimmed.split("/").filter((part) => part.length > 0);
	return parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : trimmed;
}

const quoted = (text: string) => `“${clip(text, 80)}”`;

function humanize(name: string): string {
	const words = name
		.replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
		.replace(/[_\-.:/]+/gu, " ")
		.trim()
		.toLowerCase();
	return words.length > 0 ? words[0]?.toUpperCase() + words.slice(1) : "Tool";
}

function helperName(target: string): string {
	return target.replace(/^agent:/u, "");
}

interface PatchOps {
	readonly added: readonly string[];
	readonly updated: readonly string[];
	readonly deleted: readonly string[];
	readonly moved: readonly { readonly from: string; readonly to: string }[];
}

function patchOpsFromDetails(details: Rec | undefined): PatchOps | undefined {
	if (!details || !Array.isArray(details.added)) return undefined;
	const moved = Array.isArray(details.moved)
		? details.moved.flatMap((item) =>
				isRec(item) && typeof item.from === "string" && typeof item.to === "string"
					? [{ from: item.from, to: item.to }]
					: [],
			)
		: [];
	return {
		added: strings(details.added),
		updated: strings(details.updated),
		deleted: strings(details.deleted),
		moved,
	};
}

function patchOpsFromInput(raw: unknown, input: Rec | undefined): PatchOps | undefined {
	const text =
		typeof raw === "string" ? raw : str(input?.input) || str(input?.patch) || str(input?.diff);
	const file = str(input?.file_path) || str(input?.path);
	if (!text.includes("*** ")) {
		return file ? { added: [], updated: [file], deleted: [], moved: [] } : undefined;
	}
	const added: string[] = [];
	const updated: string[] = [];
	const deleted: string[] = [];
	const moved: { from: string; to: string }[] = [];
	for (const line of text.split("\n")) {
		const op = /^\*\*\* (Add|Update|Delete) File: (.+)$/u.exec(line.trim());
		if (op?.[1] === "Add") added.push(op[2] ?? "");
		else if (op?.[1] === "Update") updated.push(op[2] ?? "");
		else if (op?.[1] === "Delete") deleted.push(op[2] ?? "");
		const move = /^\*\*\* Move to: (.+)$/u.exec(line.trim());
		const from = move ? updated.pop() : undefined;
		if (from !== undefined) moved.push({ from, to: move?.[1] ?? "" });
	}
	return { added, updated, deleted, moved };
}

function patchTitle(ops: PatchOps): string {
	const count = ops.added.length + ops.updated.length + ops.deleted.length + ops.moved.length;
	const only = (list: readonly string[], verb: string) =>
		list.length === count
			? list.length === 1
				? `${verb} ${displayPath(list[0] ?? "")}`
				: `${verb} ${list.length} files`
			: undefined;
	const move = ops.moved[0];
	if (count === 1 && move) return `Moved ${displayPath(move.from)} to ${displayPath(move.to)}`;
	if (count === 0) return "Applied a patch";
	return (
		only(ops.added, "Created") ??
		only(ops.updated, "Edited") ??
		only(ops.deleted, "Deleted") ??
		`Changed ${count} files`
	);
}

const VERB_FORMS: Readonly<Record<string, readonly [string, string]>> = {
	Applied: ["Applying", "apply"],
	Asked: ["Asking", "ask"],
	Changed: ["Changing", "change"],
	Checked: ["Checking", "check"],
	Created: ["Creating", "create"],
	Deleted: ["Deleting", "delete"],
	Edited: ["Editing", "edit"],
	Hired: ["Hiring", "hire"],
	Listed: ["Listing", "list"],
	Loaded: ["Loading", "load"],
	Looked: ["Looking", "look"],
	Moved: ["Moving", "move"],
	Opened: ["Opening", "open"],
	Proposed: ["Proposing", "propose"],
	Ran: ["Running", "run"],
	Read: ["Reading", "read"],
	Searched: ["Searching", "search"],
	Sent: ["Sending", "send"],
	Showed: ["Showing", "show"],
	Started: ["Starting", "start"],
	Stopped: ["Stopping", "stop"],
	Suggested: ["Suggesting", "suggest"],
	Updated: ["Updating", "update"],
	Used: ["Using", "use"],
	Viewed: ["Viewing", "view"],
	Waited: ["Waiting", "wait"],
};

type ToolPhase = "done" | "running" | "failed";

function inPhase(title: string, phase: ToolPhase): string {
	const space = title.indexOf(" ");
	const forms = VERB_FORMS[space > 0 ? title.slice(0, space) : title];
	if (!forms || phase === "done") return title;
	const rest = space > 0 ? title.slice(space) : "";
	return phase === "running" ? `${forms[0]}${rest}` : `Couldn't ${forms[1]}${rest}`;
}

function familyOf(name: string): ToolFamily {
	switch (name) {
		case "exec_command":
		case "write_stdin":
			return "shell";
		case "exec":
			return "script";
		case "apply_patch":
			return "edit";
		case "read":
		case "list_files":
		case "view_image":
		case "history_read":
		case "compare_paths":
			return "read";
		case "grep":
		case "web_search":
		case "history_search":
		case "website_search":
			return "search";
		case "tool_search":
			return "discover";
		case "web_fetch":
		case "web_structured":
			return "fetch";
		case "update_plan":
		case "submit_plan":
			return "plan";
		case "request_user_input":
			return "ask";
		case "await":
			return "wait";
		case "spawn_agent":
		case "send_input":
		case "close_agent":
			return "helper";
		case "load_skill":
			return "skill";
		case "call_tool":
			return "mcp";
		default:
			return name.startsWith("browser") ? "browser" : "generic";
	}
}

function awaitTitle(input: Rec | undefined): string {
	const targets = strings(input?.targets);
	if (str(input?.mode) === "sleep" || targets.length === 0) {
		const seconds = typeof input?.timeout_s === "number" ? input.timeout_s : undefined;
		return seconds !== undefined ? `Waited ${seconds} seconds` : "Waited a moment";
	}
	const helpers = targets.filter((target) => target.startsWith("agent:"));
	if (helpers.length === targets.length) {
		return helpers.length === 1
			? `Waited for helper ${helperName(helpers[0] ?? "")}`
			: `Waited for ${helpers.length} helpers`;
	}
	return targets.length === 1 ? "Waited for a command" : `Waited for ${targets.length} tasks`;
}

function askTitle(input: Rec | undefined): string {
	const questions = Array.isArray(input?.questions) ? input.questions.filter(isRec) : [];
	const first = questions[0];
	const text = first ? str(first.question) || str(first.header) : "";
	if (!text) return "Asked you a question";
	const more = questions.length > 1 ? ` (and ${questions.length - 1} more)` : "";
	return `Asked you: ${clip(text, 100)}${more}`;
}

function describeToolCall(
	rawName: string,
	rawInput: unknown,
	input: Rec | undefined,
	details: Rec | undefined,
	phase: ToolPhase,
): { readonly family: ToolFamily; readonly title: string } {
	const name = rawName.replace(/^mcp__hudson__/u, "");
	const external = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/u.exec(name);
	if (external)
		return { family: "mcp", title: inPhase(`Used ${humanize(external[2] ?? "")}`, phase) };
	const family = familyOf(name);
	const path = displayPath(str(input?.path));
	const title = ((): string => {
		switch (name) {
			case "exec_command":
				return clip(str(input?.cmd) || str(input?.command)) || "Ran a command";
			case "write_stdin":
				if (input?.terminate === true) return "Stopped a running command";
				return str(input?.chars).length > 0
					? "Sent input to a running command"
					: "Checked on a running command";
			case "exec":
				return "Ran a script";
			case "apply_patch":
				return patchTitle(
					patchOpsFromDetails(details) ??
						patchOpsFromInput(rawInput, input) ?? {
							added: [],
							updated: [],
							deleted: [],
							moved: [],
						},
				);
			case "read": {
				const ranges = Array.isArray(input?.ranges) ? input.ranges.filter(isRec) : [];
				if (ranges.length > 1) return `Read ${ranges.length} files`;
				const target = path || displayPath(str(ranges[0]?.path));
				return target ? `Read ${target}` : "Read a file";
			}
			case "list_files":
				return path ? `Listed files in ${path}` : "Listed files";
			case "view_image":
				return path ? `Viewed ${path}` : "Viewed an image";
			case "grep": {
				const pattern = str(input?.pattern) || strings(input?.patterns).join(", ");
				const where = path ? ` in ${path}` : "";
				return pattern ? `Searched for ${quoted(pattern)}${where}` : "Searched files";
			}
			case "web_search": {
				const query = str(input?.query) || strings(input?.queries).join(", ");
				return query ? `Searched the web for ${quoted(query)}` : "Searched the web";
			}
			case "web_fetch":
			case "web_structured": {
				const url = str(input?.url);
				return url ? `Opened ${clip(url.replace(/^https?:\/\//u, ""), 80)}` : "Opened a web page";
			}
			case "history_search": {
				const query = str(input?.query);
				return query
					? `Searched earlier conversations for ${quoted(query)}`
					: "Searched earlier conversations";
			}
			case "history_read":
				return "Read an earlier conversation";
			case "tool_search": {
				const query = str(input?.query);
				return query ? `Looked for tools matching ${quoted(query)}` : "Looked for tools";
			}
			case "load_skill":
				return str(input?.name) ? `Loaded the ${str(input?.name)} skill` : "Loaded a skill";
			case "update_plan":
				return "Updated the plan";
			case "submit_plan":
				return str(input?.title)
					? `Proposed a plan: ${clip(str(input?.title), 80)}`
					: "Proposed a plan";
			case "request_user_input":
				return askTitle(input);
			case "await":
				return awaitTitle(input);
			case "spawn_agent": {
				const helper = str(input?.task_name);
				return helper ? `Started helper ${helper}` : "Started a helper";
			}
			case "send_input": {
				const target = helperName(str(input?.target));
				return target ? `Sent a message to helper ${target}` : "Sent a message to a helper";
			}
			case "close_agent": {
				const target = helperName(str(input?.target));
				return target ? `Stopped helper ${target}` : "Stopped a helper";
			}
			case "html_render":
			case "ui_render":
				return str(input?.title) ? `Showed ${quoted(str(input?.title))}` : "Showed a view";
			case "suggest_replies":
				return "Suggested replies";
			case "call_tool":
				return str(input?.name) ? `Used ${humanize(str(input?.name))}` : "Used a connected tool";
			case "browser_navigate": {
				const url = str(input?.url);
				return url
					? `Opened ${clip(url.replace(/^https?:\/\//u, ""), 80)} in the browser`
					: "Used the browser";
			}
			default:
				return projectToolTitle(name, input) ?? humanize(name);
		}
	})();
	return {
		family,
		title: family === "shell" && name === "exec_command" ? title : inPhase(title, phase),
	};
}

function normalizeToolDiff(diff: string): string {
	return diff
		.split("\n")
		.filter((line) => !/^={3,}\s*$/u.test(line))
		.map((line) =>
			/^(?:---|\+\+\+) /u.test(line)
				? line.replace(/\s+$/u, "").replace(/^((?:---|\+\+\+) [ab]\/)workspace\//u, "$1")
				: line,
		)
		.join("\n")
		.replace(/^\n+/u, "")
		.replace(/\n+$/u, "");
}

const FULL_OUTPUT_NOTE = /\n*\[Full output: [^\]]*\]\s*$/u;

function planText(plan: unknown, explanation: string): string {
	const marks: Readonly<Record<string, string>> = {
		completed: "✓",
		in_progress: "→",
		pending: "○",
	};
	const lines = (Array.isArray(plan) ? plan.filter(isRec) : []).map(
		(item) => `${marks[str(item.status)] ?? "○"} ${str(item.step)}`,
	);
	return [explanation, lines.join("\n")].filter((part) => part.length > 0).join("\n\n");
}

function answersText(details: Rec, input: Rec | undefined): string | undefined {
	const status = str(details.status);
	if (status === "declined") return "You declined to answer.";
	if (status === "expired") return "The question expired before you answered.";
	if (!Array.isArray(details.answers)) return undefined;
	const questions = Array.isArray(input?.questions) ? input.questions.filter(isRec) : [];
	return details.answers
		.filter(isRec)
		.map((answer) => {
			const question = questions.find((item) => str(item.id) === str(answer.id));
			const label = str(question?.header) || str(question?.question) || str(answer.id);
			const value =
				answer.skipped === true
					? "skipped"
					: [...strings(answer.selected), str(answer.text)].filter((part) => part).join(", ");
			return `${label}: ${value || "no answer"}`;
		})
		.join("\n");
}

function shapeToolResult(
	name: string,
	input: Rec | undefined,
	text: string,
	details: Rec | undefined,
	isError: boolean,
): { readonly text: string; readonly details: Rec | undefined; readonly durationMs?: number } {
	const cleaned = text.replace(FULL_OUTPUT_NOTE, "");
	const project = isError ? undefined : projectToolResult(name, cleaned);
	if (project !== undefined) return { text: project, details };
	if (!details) return { text: cleaned, details };
	const shaped: Record<string, unknown> = { ...details };
	if (typeof shaped.diff === "string") shaped.diff = normalizeToolDiff(shaped.diff);
	const seconds = typeof details.wallTimeSeconds === "number" ? details.wallTimeSeconds : undefined;
	const durationMs =
		seconds !== undefined && Number.isFinite(seconds) && seconds >= 0
			? Math.round(seconds * 1000)
			: undefined;
	const withDuration = durationMs !== undefined ? { durationMs } : {};
	if (isError) return { text: cleaned, details: shaped, ...withDuration };
	switch (name) {
		case "exec_command":
		case "write_stdin":
			return {
				text: typeof details.output === "string" ? details.output.replace(/\n+$/u, "") : cleaned,
				details: shaped,
				...withDuration,
			};
		case "apply_patch":
			return typeof shaped.diff === "string"
				? { text: strings(details.notes).join("\n"), details: shaped }
				: { text: cleaned, details: shaped };
		case "update_plan":
			return {
				text: planText(details.plan ?? input?.plan, str(details.explanation)),
				details: shaped,
			};
		case "request_user_input":
			return { text: answersText(details, input) ?? cleaned, details: shaped };
		case "spawn_agent":
			return { text: "", details: shaped };
		case "await": {
			const completed = strings(details.completed);
			return {
				text:
					completed.length === 1
						? (completed[0] ?? "").replace(/^agent:\S+ finished:\n?/u, "")
						: cleaned,
				details: shaped,
			};
		}
		default:
			return { text: cleaned, details: shaped, ...withDuration };
	}
}

export function projectToolStep(
	call: ToolCallInput,
	callEvidence: ToolCallEvidence | undefined,
	interactionEvidence: RightSideEvidence | undefined,
	runEnded: boolean,
): ToolStep {
	const toolState: ToolState =
		callEvidence?.toolStatus ??
		(interactionEvidence?.interactionOutcome === "declined"
			? "cancelled"
			: interactionEvidence?.interactionOutcome === "expired" || runEnded
				? "interrupted"
				: "input-available");
	let parsedInput = call.input;
	if (typeof parsedInput === "string") {
		try {
			parsedInput = JSON.parse(parsedInput);
		} catch {}
	}
	const toolInput = isRec(parsedInput) ? parsedInput : undefined;
	const details = callEvidence?.toolDetails;
	const settled = callEvidence?.toolSummary !== undefined;
	const isError = callEvidence?.toolStatus === "output-error";
	const phase: ToolPhase = isError
		? "failed"
		: settled || toolState === "cancelled"
			? "done"
			: "running";
	const { family, title } = describeToolCall(call.toolName, parsedInput, toolInput, details, phase);
	const shaped = settled
		? shapeToolResult(
				call.toolName,
				toolInput,
				callEvidence?.toolOutput ?? callEvidence?.toolSummary ?? "",
				details,
				isError,
			)
		: undefined;
	return {
		kind: "tool",
		key: `step:${call.callId}`,
		callId: call.callId,
		name: call.toolName,
		family,
		title,
		state: toolState,
		inputComplete: true,
		input: toolInput,
		...(shaped?.durationMs !== undefined ? { durationMs: shaped.durationMs } : {}),
		...(callEvidence?.toolSummary !== undefined && shaped
			? {
					resultEntryId: callEvidence.settledByEntryId,
					result: {
						text: shaped.text,
						details: { ...(shaped.details ?? {}), toolSummary: callEvidence.toolSummary },
						images: [],
						isError,
					},
				}
			: {}),
	};
}
