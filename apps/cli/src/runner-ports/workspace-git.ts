import { createHash } from "node:crypto";
import { lstatSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { runGitCommand } from "@hudson/agent/scm";
import type {
	ToolExecutionContext,
	ToolExecutionError,
	ToolExecutionResult,
} from "@hudson/agent/types";
import * as Effect from "effect/Effect";
import type { RunnerPortContext } from "./context.ts";
import { readWorkspaceSetup } from "./workspace-setup.ts";

const HANDOFF_BINDING = "workspace";

const HANDOFF_REFUSALS: Readonly<Record<string, string>> = {
	not_shared: "This thread already has its own checkout, so there is nothing to move.",
	binding_changed: "The checkout changed while the move was being prepared. Try again.",
	unborn: "Create an initial commit before moving this checkout.",
	unmerged_index: "Finish the current merge before moving this checkout.",
	incomplete_snapshot:
		"Hudson could not capture every changed file, so the checkout was not moved.",
	dirty_submodules: "A submodule has local changes that cannot be carried over.",
	unavailable: "The host could not create the private worktree.",
};

const uuidFor = (key: string) => {
	const hex = createHash("sha256").update(key).digest("hex");
	const variant = ((Number.parseInt(hex.charAt(16), 16) & 3) | 8).toString(16);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

const text = (body: string, structured: Readonly<Record<string, unknown>>, isError = false) =>
	({
		content: [{ type: "text", text: body }],
		structured,
		...(isError ? { isError: true } : {}),
	}) satisfies ToolExecutionResult;

export const makeWorkspaceGit = (context: RunnerPortContext) => {
	const fail = (toolName: string, code: ToolExecutionError["code"], message: string) =>
		new context.ToolExecutionError({ code, toolName, message });
	const env = {
		...context.commandEnv,
		GIT_TERMINAL_PROMPT: "0",
		GIT_EDITOR: ":",
		GIT_SEQUENCE_EDITOR: ":",
	};
	const git = (toolName: string, args: readonly string[]) =>
		runGitCommand(args, { cwd: context.workspace, env }).pipe(
			Effect.map((out) => ({
				ok: out.exitCode === 0,
				out: out.stdout.trim(),
				err: out.stderr.trim(),
			})),
			Effect.mapError((error) => fail(toolName, "failed", error.message)),
		);
	const conflicts = (toolName: string) =>
		git(toolName, ["diff", "--name-only", "--diff-filter=U"]).pipe(
			Effect.map((result) => (result.ok ? result.out.split("\n").filter(Boolean) : [])),
		);

	const baseOf = (toolName: string, remote: string) =>
		Effect.gen(function* () {
			const configured = readWorkspaceSetup(context.workspace).base;
			if (configured) return configured;
			const tracked = yield* git(toolName, [
				"symbolic-ref",
				"--quiet",
				"--short",
				`refs/remotes/${remote}/HEAD`,
			]);
			if (tracked.ok && tracked.out.startsWith(`${remote}/`))
				return tracked.out.slice(remote.length + 1);
			const advertised = yield* git(toolName, ["ls-remote", "--symref", remote, "HEAD"]);
			const match = advertised.ok
				? /^ref: refs\/heads\/(\S+)\s+HEAD$/mu.exec(advertised.out)
				: null;
			return match?.[1] ?? "main";
		});

	const sync = (toolName: string, args: Record<string, unknown>) =>
		Effect.gen(function* () {
			const strategy = args.strategy === "merge" ? "merge" : "rebase";
			const stuck = yield* conflicts(toolName);
			if (stuck.length > 0)
				return text(
					`The checkout already has unresolved conflicts:\n${stuck.join("\n")}`,
					{ reason: "conflict", files: stuck },
					true,
				);
			const remotes = yield* git(toolName, ["remote"]);
			const names = remotes.ok ? remotes.out.split("\n").filter(Boolean) : [];
			const remote = names.includes("origin") ? "origin" : names[0];
			if (!remote)
				return yield* fail(
					toolName,
					"unavailable",
					"This checkout has no remote to fetch the base branch from.",
				);
			const base = yield* baseOf(toolName, remote);
			const valid = yield* git(toolName, ["check-ref-format", `refs/heads/${base}`]);
			if (!valid.ok)
				return yield* fail(toolName, "invalid_arguments", `The base branch ${base} is not valid.`);
			const tracking = `refs/remotes/${remote}/${base}`;
			const fetched = yield* git(toolName, [
				"fetch",
				"--no-tags",
				remote,
				`+refs/heads/${base}:${tracking}`,
			]);
			if (!fetched.ok)
				return yield* fail(
					toolName,
					/couldn't find remote ref|not our ref/iu.test(fetched.err)
						? "invalid_arguments"
						: "unavailable",
					`Git could not fetch ${base} from ${remote}: ${fetched.err || fetched.out}`,
				);
			const baseSha = (yield* git(toolName, ["rev-parse", tracking])).out;
			const integrated = yield* git(
				toolName,
				strategy === "merge"
					? ["merge", "--no-edit", "--autostash", tracking]
					: ["rebase", "--autostash", tracking],
			);
			const unresolved = yield* conflicts(toolName);
			if (unresolved.length > 0)
				return text(
					`Workspace sync stopped with conflicts while ${strategy === "merge" ? "merging" : "rebasing onto"} ${base}:\n${unresolved.join("\n")}\nResolve them and continue with git ${strategy === "merge" ? "commit" : "rebase --continue"}, or abort with git ${strategy} --abort.`,
					{ reason: "conflict", files: unresolved, base, strategy },
					true,
				);
			if (!integrated.ok)
				return yield* fail(
					toolName,
					"failed",
					`Git could not ${strategy} onto ${base}: ${integrated.err || integrated.out}`,
				);
			const head = (yield* git(toolName, ["rev-parse", "HEAD"])).out;
			return text(
				`Synchronized with ${remote}/${base} by ${strategy}; the checkout is now at ${head}.`,
				{
					head,
					base,
					baseSha,
					strategy,
				},
			);
		});

	const adopt = (checkout: string) => {
		const link = context.workspace;
		const staged = join(dirname(link), `.workspace-handoff-${process.pid}`);
		rmSync(staged, { force: true });
		symlinkSync(checkout, staged, "dir");
		renameSync(staged, link);
		return readlinkSync(link);
	};

	const handoff = (toolName: string, ctx: ToolExecutionContext) =>
		Effect.gen(function* () {
			const broker = context.broker;
			if (!broker)
				return yield* fail(toolName, "unavailable", "The host is not reachable from this runner.");
			const shared = yield* Effect.try({
				try: () => lstatSync(context.workspace).isSymbolicLink(),
				catch: () => fail(toolName, "unavailable", "This thread has no checkout to move."),
			});
			const predecessorRoot = realpathSync(context.workspace);
			const reply = yield* broker
				.call("workspace.handoff", {
					bindingId: HANDOFF_BINDING,
					conversationId: ctx.conversationId,
					predecessorRoot,
					requestId: uuidFor(
						`${broker.threadId}\0workspace.handoff\0${ctx.effectKey ?? `${ctx.taskId}:${ctx.callId}`}`,
					),
				})
				.pipe(Effect.mapError((message) => fail(toolName, "unavailable", message)));
			const receipt = reply as Record<string, unknown>;
			if (typeof receipt.reason === "string")
				return text(
					HANDOFF_REFUSALS[receipt.reason] ?? HANDOFF_REFUSALS.unavailable ?? "",
					{ reason: receipt.reason },
					true,
				);
			if (
				receipt.handoff !== "completed" ||
				receipt.bindingId !== HANDOFF_BINDING ||
				receipt.predecessorRoot !== predecessorRoot ||
				typeof receipt.checkout !== "string"
			)
				return yield* fail(
					toolName,
					"failed",
					"The host's handoff receipt does not match the checkout this thread asked to move.",
				);
			const cwdRelative = typeof receipt.cwdRelative === "string" ? receipt.cwdRelative : "";
			const destination = cwdRelative ? join(receipt.checkout, cwdRelative) : receipt.checkout;
			if (shared)
				yield* Effect.try({
					try: () => adopt(destination),
					catch: (error) =>
						fail(
							toolName,
							"failed",
							`The worktree was created at ${destination}, but this thread could not switch to it: ${error instanceof Error ? error.message : String(error)}`,
						),
				});
			return text(
				`Moved this thread and its edits to a private worktree at ${destination}. The next turn works there; end this turn now.`,
				{ binding: HANDOFF_BINDING, checkout: destination, head: String(receipt.head ?? "") },
			);
		});

	return { sync, handoff };
};
