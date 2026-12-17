import { roomTranscriptEntries } from "@hudson/client";
import type { InboxMember } from "@hudson/protocol/ssp/inbox";

export interface ActivityLine {
	readonly key: string;
	readonly threadId: string;
	readonly who: string;
	readonly at: number;
	readonly text: string;
	readonly work: readonly string[];
}

const WORK: readonly (readonly [RegExp, string])[] = [
	[/^(?:read|grep|glob|list_files|ls|view|view_image|mission_artifact_read)/iu, "Read files"],
	[/^(?:apply_patch|edit|write|multiedit|create_file)/iu, "Changed files"],
	[/^(?:mission_artifact_publish|html_render)/iu, "Saved a version"],
	[/^(?:spawn_agent|task)/iu, "Brought in another agent"],
	[/^(?:web|browser|fetch|search)/iu, "Looked online"],
];
const COMMAND = /^(?:exec_command|bash|shell|run_command|local_shell)/iu;
const TESTS = /\b(?:test|tests|vitest|jest|pytest|playwright)\b/iu;

const workOf = (toolName: string, input: unknown): string | undefined => {
	const name = toolName.replace(/^mcp__[^_]+__/u, "");
	return COMMAND.test(name)
		? TESTS.test(JSON.stringify(input ?? ""))
			? "Ran the tests"
			: "Ran commands"
		: WORK.find(([pattern]) => pattern.test(name))?.[1];
};

const sentence = (text: string) => {
	const line = text.trim().split("\n", 1)[0] ?? "";
	return line.length > 240 ? `${line.slice(0, 239).trimEnd()}…` : line;
};

// invariant(mission-control-04): a line of work is listed only after the tool reported success, so an attempted edit or test is never shown as one that happened.
export function activityLines(
	raw: unknown,
	{ name, threadId }: Pick<InboxMember, "name" | "threadId">,
): readonly ActivityLine[] {
	const { entries } = (raw ?? {}) as { entries?: unknown };
	const rows = roomTranscriptEntries(entries);
	const opener = rows.findLastIndex((row) => row.kind === "user" || row.kind === "wake");
	const calls = new Map<string, string | undefined>();
	const lines: { -readonly [K in keyof ActivityLine]: ActivityLine[K] }[] = [];
	const start = (key: number, at: number, text: string) =>
		lines.push({ key: `${threadId}:${key}`, threadId, who: name, at, text, work: [] });
	for (const row of rows.slice(opener + 1)) {
		if (row.kind === "tool_call") calls.set(row.callId, workOf(row.toolName, row.input));
		if (row.kind === "assistant") {
			const text = sentence(row.text);
			if (text && text !== "NO_REPLY") start(row.entryId, row.createdAt, text);
			for (const call of row.toolCalls ?? [])
				calls.set(call.callId, workOf(call.toolName, call.input));
		}
		if (row.kind !== "tool_result" || !row.ok) continue;
		const did = calls.get(row.callId);
		if (!did) continue;
		if (lines.length === 0) start(row.entryId, row.createdAt, "");
		const last = lines.at(-1);
		if (last && !last.work.includes(did)) last.work = [...last.work, did];
	}
	return lines;
}
