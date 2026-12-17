import { runEndNotice } from "@hudson/client/notice-text";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { isRunEnd } from "@hudson/shared/run-end";
import { usageText } from "../usage.ts";
import { DaemonUnavailable, OwnerRefusal, withOwnerCall } from "./audit.ts";
import {
	hasFlag,
	isThreadId,
	stripFlags,
	type VerbHandler,
	writeErrLine,
	writeOutLine,
} from "./support.ts";
import { threadLabel } from "./thread-label.ts";

type Row = Readonly<Record<string, unknown>>;

interface Entry {
	readonly id: number;
	readonly kind: string;
	readonly payload?: Row;
	readonly model?: unknown;
}

const row = (value: unknown): Row =>
	typeof value === "object" && value !== null ? (value as Row) : {};
const text = (value: unknown): string => (typeof value === "string" ? value : "");

const UNANSWERED: Readonly<Record<string, string>> = {
	model_error:
		"Hudson could not get an answer from the model. Check the sign-in with hudson inference status.",
	no_model: "No model is available for this thread. Sign in with hudson inference login.",
	interrupted: "The run was stopped.",
	aborted: "The run was stopped.",
	restart_limit: "The run kept failing and was given up. See hudson doctor.",
	faulted: "The run failed. See hudson doctor.",
	orphaned: "The run was lost when Hudson restarted.",
};

const said = (entry: Entry, role: string) => {
	const payload = row(entry.payload);
	if (typeof payload.text === "string") return payload.text;
	const messages = Array.isArray(entry.model) ? entry.model : [];
	return messages
		.map(row)
		.filter((message) => message.role === role)
		.map((message) =>
			typeof message.content === "string"
				? message.content
				: (Array.isArray(message.content) ? message.content : [])
						.map(row)
						.filter((part) => part.type === "text")
						.map((part) => text(part.text))
						.join(""),
		)
		.filter((part) => part.length > 0)
		.join("\n");
};

const toolSummary = (call: Row) => {
	const input = row(
		call.input ?? (typeof call.argumentsJson === "string" ? safeJson(call.argumentsJson) : {}),
	);
	const command = text(input.cmd) || text(input.command);
	if (command) return `is running: ${command}`;
	const detail = text(input.path) || text(input.query) || text(input.url);
	const name = (text(call.name) || text(call.toolName) || "a tool").replaceAll("_", " ");
	return detail ? `is using ${name}: ${detail}` : `is using ${name}`;
};

const safeJson = (raw: string): unknown => {
	try {
		return JSON.parse(raw);
	} catch {
		return {};
	}
};

const renderEntry = (entry: Entry): readonly string[] => {
	const payload = row(entry.payload);
	switch (entry.kind) {
		case "user":
			return [`You: ${said(entry, "user")}`];
		case "assistant": {
			const answer = said(entry, "assistant");
			const calls = (Array.isArray(payload.toolCalls) ? payload.toolCalls : []).map(row);
			return [
				...(answer ? [`Hudson: ${answer}`] : []),
				...calls.map((call) => `  Hudson ${toolSummary(call)}`),
			];
		}
		case "tool_result":
			return payload.isError === true || row(payload.result).isError === true
				? [`  ${text(payload.toolName) || "The tool"} failed.`]
				: [];
		case "notice": {
			if (!isRunEnd(payload.kind)) return [];
			const outcome = text(payload.outcome);
			if (outcome === "answered" || outcome === "done" || outcome === "nothing_to_answer")
				return [];
			if (outcome === "model_error" && typeof payload.reason === "string") {
				const notice = runEndNotice("failed", outcome, payload.reason);
				if (notice) return [`  ${notice.text}`];
			}
			return [`  ${UNANSWERED[outcome] ?? `The run ended without an answer (${outcome}).`}`];
		}
		default:
			return [];
	}
};

const PAGE = 200;

const transient = (error: unknown) => error instanceof OwnerRefusal && error.code === "unavailable";

const retrying = async <A>(run: () => Promise<A>, signal: AbortSignal): Promise<A> => {
	for (let attempt = 0; ; attempt += 1) {
		try {
			return await run();
		} catch (error) {
			if (!transient(error) || attempt >= 20 || signal.aborted) throw error;
			await Bun.sleep(250);
		}
	}
};

export const attach: VerbHandler = withOwnerCall(async (call, { args, io, json, signal }) => {
	const [id, ...extra] = stripFlags(
		args,
		new Set(),
		new Set(["--json", "--follow", "--no-follow"]),
	);
	if (
		id === undefined ||
		!isThreadId(id) ||
		extra.length > 0 ||
		(hasFlag(args, "--follow") && hasFlag(args, "--no-follow"))
	) {
		writeErrLine(io, usageText("attach"));
		return processExitCodes.usage;
	}
	const read = async (after: number) => {
		const entries: Entry[] = [];
		let cursor = after;
		for (;;) {
			const page = await call("thread.entries", {
				thread: id,
				conversation: "active",
				limit: PAGE,
				bodies: "full",
				after: cursor,
			});
			const batch = ((page.entries ?? []) as readonly Entry[]).filter((entry) => entry.id > cursor);
			entries.push(...batch);
			cursor = Math.max(cursor, ...batch.map((entry) => entry.id));
			if (batch.length === 0 || page.more !== true) return { entries, cursor };
		}
	};
	const first = await retrying(() => read(0), signal);
	if (json) {
		writeOutLine(io, JSON.stringify({ threadId: id, entries: first.entries, more: false }));
		return processExitCodes.clean;
	}
	const got = await call("thread.get", { threadId: id });
	const title = threadLabel(row(got.thread));
	const lines = first.entries.flatMap(renderEntry);
	writeOutLine(
		io,
		lines.length === 0 ? `${title} has no messages yet.` : `${title}\n\n${lines.join("\n")}`,
	);
	const follow = hasFlag(args, "--follow") || (io.isTty && !hasFlag(args, "--no-follow"));
	if (!follow) return processExitCodes.clean;
	writeOutLine(io, "\nFollowing new messages; press Ctrl+C to stop.");
	let cursor = first.cursor;
	const announced = new Set<string>();
	let away = false;
	while (!signal.aborted) {
		await Bun.sleep(750);
		if (signal.aborted) break;
		try {
			const next = await read(cursor);
			if (away) writeOutLine(io, "The Hudson daemon is back; following again.");
			away = false;
			cursor = next.cursor;
			for (const line of next.entries.flatMap(renderEntry)) writeOutLine(io, line);
			const open = (
				(await call("interaction.list", { threadId: id })) as {
					readonly interactions: readonly {
						readonly id: string;
						readonly status: string;
						readonly payload?: { readonly title?: string };
					}[];
				}
			).interactions.filter((item) => item.status === "open" && !announced.has(item.id));
			for (const item of open) {
				announced.add(item.id);
				writeOutLine(
					io,
					`  Hudson is waiting for your approval: ${item.payload?.title ?? "an action"}. Answer with hudson approval allow ${item.id} or hudson approval deny ${item.id}.`,
				);
			}
		} catch (error) {
			if (signal.aborted) break;
			if (error instanceof DaemonUnavailable) {
				if (!away) writeOutLine(io, "The Hudson daemon stopped; waiting for it to come back.");
				away = true;
			} else if (!transient(error)) throw error;
		}
	}
	return processExitCodes.clean;
}, 60000);
