import { processExitCodes } from "@hudson/protocol/exit-codes";
import { usageText } from "../usage.ts";
import { withOwnerCall } from "./audit.ts";
import { emitOutput, isThreadId, type VerbHandlers, writeErrLine } from "./support.ts";
import { threadLabel } from "./thread-label.ts";

interface Interaction {
	readonly id: string;
	readonly threadId: string;
	readonly status: string;
	readonly revision?: number;
	readonly payload?: { readonly title?: string; readonly reason?: string };
}

const positional = (args: readonly string[]) => args.filter((arg) => !arg.startsWith("-"));

const approval = withOwnerCall(async (call, { args, io, json }) => {
	const [sub = "list", interactionId] = positional(args);
	if (!["list", "allow", "deny"].includes(sub) || (sub !== "list" && interactionId === undefined)) {
		writeErrLine(io, usageText("approval"));
		return processExitCodes.usage;
	}
	const listed = (await call(
		"interaction.list",
		sub === "list" && interactionId !== undefined ? { threadId: interactionId } : {},
	)) as { readonly interactions: readonly Interaction[] };
	const pending = listed.interactions.filter((interaction) => interaction.status === "open");
	if (sub === "list") {
		const titles =
			pending.length === 0 || json
				? new Map<string, string>()
				: new Map(
						(
							(await call("thread.list", { limit: 500 })) as {
								readonly threads: readonly {
									readonly threadId: string;
									readonly title?: string;
									readonly kind?: string;
								}[];
							}
						).threads.map((thread) => [thread.threadId, threadLabel(thread)]),
					);
		emitOutput(
			io,
			json,
			{ pending },
			pending.length === 0
				? "No approvals are waiting."
				: [
						...pending.map(
							(item) =>
								`${item.id}  ${titles.get(item.threadId) ?? item.threadId}: ${item.payload?.title ?? "an action"}${item.payload?.reason ? ` (${item.payload.reason})` : ""}`,
						),
						"Answer with hudson approval allow ID or hudson approval deny ID.",
					].join("\n"),
		);
		return processExitCodes.clean;
	}
	const target = pending.find((interaction) => interaction.id === interactionId);
	if (target === undefined) {
		writeErrLine(
			io,
			`No approval ${interactionId} is waiting; it may already be answered. See hudson approval list.`,
		);
		return processExitCodes.failed;
	}
	const result = await call("interaction.answer", {
		threadId: target.threadId,
		interactionId: target.id,
		revision: target.revision ?? 1,
		resolution: { kind: "approval", decision: sub === "allow" ? "allow_once" : "deny" },
	});
	emitOutput(
		io,
		json,
		result,
		`${sub === "allow" ? "Allowed" : "Denied"} ${target.payload?.title ?? target.id}.`,
	);
	return processExitCodes.clean;
});

const stop = withOwnerCall(async (call, { args, io, json }) => {
	const [threadId, ...extra] = positional(args);
	if (threadId === undefined || !isThreadId(threadId) || extra.length > 0) {
		writeErrLine(io, usageText("stop"));
		return processExitCodes.usage;
	}
	const result = await call("control.stop", { threadId });
	const effects = (result.effects ?? []) as readonly {
		readonly tool: string;
		readonly preview: string;
	}[];
	emitOutput(
		io,
		json,
		result,
		[
			result.runId === undefined
				? `Nothing was running in ${threadId}.`
				: `Stopped the run in ${threadId}.`,
			...(effects.length > 0
				? [
						"These actions were cut short and may have partly run:",
						...effects.map((effect) => `  ${effect.tool}: ${effect.preview}`),
					]
				: []),
		].join("\n"),
	);
	return processExitCodes.clean;
});

const SCOPES = new Set(["host", "thread", "agent", "staff", "project", "account"]);

const control = (set: boolean) =>
	withOwnerCall(async (call, { args, io, json }) => {
		const [scope = "host", target, ...extra] = positional(args);
		const known = SCOPES.has(scope) || (!set && scope === "parked");
		if (
			!known ||
			extra.length > 0 ||
			(scope === "host" ? target !== undefined : target === undefined) ||
			((scope === "thread" || scope === "parked") && !isThreadId(target ?? ""))
		) {
			writeErrLine(io, usageText(set ? "pause" : "resume"));
			return processExitCodes.usage;
		}
		const result =
			scope === "host"
				? await call("control.halt", { scope: "host", set })
				: await call(set ? "control.pause" : "control.resume", { scope, target });
		const what =
			scope === "host"
				? "all agent work on this host"
				: scope === "parked"
					? `the parked work in ${target}`
					: `${scope} ${target}`;
		emitOutput(
			io,
			json,
			result,
			result.applied === false
				? `${what[0]?.toUpperCase()}${what.slice(1)} was already ${set ? "paused" : "running"}.`
				: set
					? `Paused ${what}. Resume it with hudson resume${scope === "host" ? "" : ` ${scope} ${target}`}.`
					: `Resumed ${what}.`,
		);
		return processExitCodes.clean;
	});

export const policyVerbs = {
	approval,
	stop,
	pause: control(true),
	resume: control(false),
} satisfies VerbHandlers;
