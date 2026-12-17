import { processExitCodes } from "@hudson/protocol/exit-codes";
import { type SspResult, sspMethodTable } from "@hudson/protocol/ssp";
import { Schema } from "effect";
import { usageText } from "../usage.ts";
import { attach } from "./attach.ts";
import { withOwnerCall } from "./audit.ts";
import { withThreadLifecycle } from "./lifecycle.ts";
import {
	emitOutput,
	hasFlag,
	isThreadId,
	readFlagValue,
	stripFlags,
	type VerbHandler,
	type VerbHandlers,
	writeErrLine,
} from "./support.ts";
import {
	moveThread,
	recoverThread,
	THREAD_MOVE_BOOL_FLAGS,
	THREAD_MOVE_VALUE_FLAGS,
} from "./thread-continuity.ts";
import { threadLabel } from "./thread-label.ts";

const USAGE = usageText("thread");

const VALUE_FLAGS = new Set([
	"--title",
	"--entry",
	"--codemode",
	"--model",
	"--effort",
	...THREAD_MOVE_VALUE_FLAGS,
]);
const BOOL_FLAGS = new Set([
	"--json",
	"--steer",
	"--follow-up",
	"--worktree",
	"--regenerate",
	"--restore-files",
	...THREAD_MOVE_BOOL_FLAGS,
]);

interface ThreadRow {
	readonly thread_id: string;
	readonly title?: string | null;
	readonly lifecycle?: string;
	readonly kind?: string;
	readonly placement_state?: string;
	readonly placement_epoch?: number;
	readonly updated_ms?: number;
}

const summary = (row: ThreadRow) => ({
	threadId: row.thread_id,
	title: row.title || null,
	kind: row.kind ?? null,
	lifecycle: row.lifecycle ?? null,
	placementState: row.placement_state ?? null,
	placementEpoch: row.placement_epoch ?? null,
	updatedMs: row.updated_ms ?? null,
});

const thread: VerbHandler = withOwnerCall(async (call, { args, io, json }) => {
	const [sub = "list", id, ...rest] = stripFlags(args, VALUE_FLAGS, BOOL_FLAGS);
	const usage = () => {
		writeErrLine(io, USAGE);
		return processExitCodes.usage;
	};
	if (sub === "list") {
		if (id !== undefined) return usage();
		const listed = Schema.decodeUnknownSync(
			sspMethodTable["thread.list"].result as Schema.Decoder<SspResult<"thread.list">>,
		)(await call("thread.list", { limit: 500 }));
		const threads = listed.threads.map((t) => ({
			threadId: t.threadId,
			title: t.title || null,
			kind: t.kind,
			lifecycle: t.lifecycle,
			placementState: t.placement.state,
			placementEpoch: t.placement.epoch,
			updatedMs: t.lastActivityAt,
		}));
		emitOutput(
			io,
			json,
			{ count: threads.length, threads },
			threads.length === 0
				? "No threads."
				: threads
						.map(
							(t) =>
								`${t.threadId}  ${threadLabel(t)}${t.lifecycle === "live" ? "" : ` (${t.lifecycle})`}`,
						)
						.join("\n"),
		);
		return processExitCodes.clean;
	}
	if (sub === "create") {
		if (id !== undefined) return usage();
		const title = readFlagValue(args, "--title")?.trim();
		const created = await call("thread.create", {
			kind: "direct",
			...(title ? { title } : {}),
		});
		emitOutput(
			io,
			json,
			{ threadId: created.threadId, title: title ?? null },
			`Created ${title || "a new thread"} (${String(created.threadId)}). Send it a message with hudson thread send ${String(created.threadId)} MESSAGE.`,
		);
		return processExitCodes.clean;
	}
	if (id === undefined || !isThreadId(id)) return usage();
	if (sub === "inspect") {
		if (rest.length > 0) return usage();
		const got = await call("thread.get", { threadId: id });
		const row = summary(got.thread as ThreadRow);
		const payload = { ...row, pendingDeliveries: Number(got.pendingCount ?? 0) };
		emitOutput(
			io,
			json,
			payload,
			`${row.threadId}  ${threadLabel(row)}  ${row.lifecycle ?? "unknown"}${payload.pendingDeliveries > 0 ? `, ${payload.pendingDeliveries} message(s) waiting to be delivered` : ""}`,
		);
		return processExitCodes.clean;
	}
	if (sub === "send") {
		const text = rest.join(" ").trim();
		if (text.length === 0 || (hasFlag(args, "--steer") && hasFlag(args, "--follow-up")))
			return usage();
		const whenBusy = hasFlag(args, "--steer") ? "steer" : "followUp";
		const sent = await call("thread.submit", { threadId: id, text, whenBusy });
		const target = threadLabel((await call("thread.get", { threadId: id })).thread as ThreadRow);
		emitOutput(
			io,
			json,
			{
				threadId: id,
				submissionId: sent.submissionId,
				whenBusy,
				duplicate: sent.duplicate === true,
			},
			`Sent to ${target}. Follow the reply with hudson attach ${id}.`,
		);
		return processExitCodes.clean;
	}
	if (sub === "rename") {
		const title = (readFlagValue(args, "--title") ?? rest.join(" ")).trim();
		if (title.length === 0) return usage();
		await call("thread.rename", { threadId: id, title });
		emitOutput(io, json, { threadId: id, title }, `Renamed ${id} to ${title}.`);
		return processExitCodes.clean;
	}
	if (sub === "configure") {
		if (rest.length > 0) return usage();
		const codemodeRaw = readFlagValue(args, "--codemode")?.trim();
		const model = readFlagValue(args, "--model")?.trim();
		const effort = readFlagValue(args, "--effort")?.trim();
		if (codemodeRaw !== undefined && codemodeRaw !== "on" && codemodeRaw !== "off") {
			return usage();
		}
		if (codemodeRaw === undefined && !model && !effort) return usage();
		const codemode = codemodeRaw !== undefined ? { enabled: codemodeRaw === "on" } : undefined;
		const configured = await call("thread.configure", {
			threadId: id,
			...(codemode !== undefined ? { codemode } : {}),
			...(model ? { model } : {}),
			...(effort ? { effort } : {}),
		});
		emitOutput(
			io,
			json,
			{
				action: "configure",
				threadId: id,
				...(codemode !== undefined ? { codemode } : {}),
				...configured,
			},
			`Configured ${id}${codemode !== undefined ? ` (codemode=${codemode.enabled ? "on" : "off"})` : ""}.`,
		);
		return processExitCodes.clean;
	}
	if (sub === "archive") {
		if (rest.length > 0) return usage();
		const archived = await call("thread.archive", { threadId: id });
		emitOutput(io, json, { threadId: id, lifecycle: archived.lifecycle }, `Archived ${id}.`);
		return processExitCodes.clean;
	}
	if (sub === "move") {
		if (rest.length > 0) return usage();
		return moveThread(call, id, args, io, json);
	}
	if (sub === "recover") {
		if (rest.length > 0) return usage();
		return recoverThread(call, id, io, json);
	}
	if (sub !== "fork" && sub !== "rewind" && sub !== "refresh") return usage();
	const entry = Number(readFlagValue(args, "--entry") ?? Number.NaN);
	if (rest.length > 0 || (sub !== "refresh" && (!Number.isSafeInteger(entry) || entry < 0)))
		return usage();
	const [method, params]: [string, Record<string, unknown>] =
		sub === "fork"
			? [
					"thread.fork",
					{
						threadId: id,
						atEntryId: entry,
						title: readFlagValue(args, "--title") ?? "",
						workspace: hasFlag(args, "--worktree") ? "worktree" : "shared",
					},
				]
			: sub === "rewind"
				? [
						"thread.rewind",
						{
							threadId: id,
							toEntryId: entry,
							restoreFiles: hasFlag(args, "--restore-files"),
							...(hasFlag(args, "--regenerate") ? { mode: "regenerate" } : {}),
						},
					]
				: ["thread.compact", { threadId: id, mode: "refresh" }];
	const result = await call(method, params);
	emitOutput(
		io,
		json,
		{ action: sub, threadId: id, ...result },
		sub === "fork"
			? `Forked ${id} into ${String(result.thread)}.`
			: sub === "rewind"
				? `Rewound ${id} to entry ${entry} (task ${String(result.task)}).`
				: `Refreshed the context of ${id} (task ${String(result.task)}).`,
	);
	return processExitCodes.clean;
}, 120000);

export const threadVerbs = { thread: withThreadLifecycle(thread), attach } satisfies VerbHandlers;
