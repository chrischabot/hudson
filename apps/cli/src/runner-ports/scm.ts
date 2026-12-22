import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	checkBeforePublish,
	DIFF_MAX_FILE_BYTES,
	DIFF_MAX_FILES,
	DIFF_MAX_TOTAL_BYTES,
	inspectWorkspaceDiff,
	inspectWorkspaceStatus,
	type ReviewPolicy,
	runGitCommand,
	type WorkspaceCheckConfig,
	type WorkspaceCheckRunner,
} from "@hudson/agent/scm";
import type {
	ToolExecutionContext,
	ToolExecutionError,
	ToolExecutionResult,
} from "@hudson/agent/types";
import { BpGitCredentialResult } from "@hudson/protocol/bp";
import { makeRpFault, toRpFault } from "@hudson/runner/rp";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { CHANGE_WATCH_CADENCE_MS } from "../runner-change-watch.ts";
import {
	type ChangeRequest,
	type ForgeBinding,
	type ForgeClient,
	ForgeFailure,
	type ForgeSection,
	makeForgeClient,
	parseChangeRequestUrl,
	resolveForgeBinding,
} from "../runner-forge.ts";
import { makeWorkspaceCheckpoints, readStoredReview } from "../runner-workspace.ts";
import { runnerBroker } from "./broker.ts";
import { makeCodeIntel } from "./code-intel.ts";
import type { RunnerPortMount } from "./context.ts";
import { makeWorkspaceActions } from "./workspace-actions.ts";
import { makeWorkspaceGit } from "./workspace-git.ts";

const REVIEW_HINT =
	"Ask the owner to run /review for this workspace, then publish the same changes again.";
const CONFIG = join(".hudson", "workspace.toml");
const PHASES = new Set(["after-edit", "after-turn", "before-publish"]);
const POLICIES = new Set(["off", "advise", "require"]);
const MERGE_METHODS = new Set(["squash", "merge", "rebase"]);
const LINK_KEY = "hudsonChangeRequest";

const text = (
	body: string,
	structured?: Readonly<Record<string, unknown>>,
): ToolExecutionResult => ({
	content: [{ type: "text", text: body }],
	...(structured ? { structured } : {}),
});

const readConfig = (workspace: string) => {
	const path = join(workspace, CONFIG);
	if (!existsSync(path))
		return {
			checks: [] as WorkspaceCheckConfig[],
			review: "advise" as ReviewPolicy,
			forge: {} as ForgeSection,
		};
	const parsed = Bun.TOML.parse(readFileSync(path, "utf8")) as {
		checks?: unknown;
		publish?: { review?: unknown };
		forge?: { provider?: unknown; api?: unknown };
	};
	const checks = (Array.isArray(parsed.checks) ? parsed.checks : []).flatMap(
		(raw): WorkspaceCheckConfig[] => {
			const item = raw as Record<string, unknown>;
			if (typeof item.name !== "string" || typeof item.run !== "string") return [];
			const when =
				typeof item.when === "string" && PHASES.has(item.when) ? item.when : "before-publish";
			return [
				{
					name: item.name,
					run: item.run,
					when: when as WorkspaceCheckConfig["when"],
					...(Array.isArray(item.files)
						? { files: item.files.filter((file): file is string => typeof file === "string") }
						: {}),
					...(typeof item.timeout_seconds === "number"
						? { timeoutSeconds: item.timeout_seconds }
						: {}),
				},
			];
		},
	);
	const review = parsed.publish?.review;
	const forge = parsed.forge ?? {};
	return {
		checks,
		review: (typeof review === "string" && POLICIES.has(review)
			? review
			: "advise") as ReviewPolicy,
		forge: {
			...(typeof forge.provider === "string" ? { provider: forge.provider } : {}),
			...(typeof forge.api === "string" ? { api: forge.api } : {}),
		} satisfies ForgeSection,
	};
};

const describe = (request: ChangeRequest) =>
	`Change request #${request.number} (${request.state}${request.draft ? ", draft" : ""}) ${request.url}`;

export const mountScmPorts: RunnerPortMount = (context) => {
	const asToolError = (toolName: string) => (error: unknown) =>
		error instanceof context.ToolExecutionError
			? error
			: new context.ToolExecutionError({
					code: "failed",
					toolName,
					message: error instanceof Error ? error.message : String(error),
				});
	if (!existsSync(join(context.workspace, ".git"))) return {};
	const checkpoints = makeWorkspaceCheckpoints({
		threadDir: context.blobs.threadDir,
		workspace: context.workspace,
		blobs: context.blobs,
		toRpFault,
		invalidParams: (message) => makeRpFault(-32602, message, { code: "invalid_params" }),
	});
	const env = { ...context.commandEnv, GIT_TERMINAL_PROMPT: "0" };
	const git = (args: readonly string[]) =>
		runGitCommand(args, { cwd: context.workspace, env }).pipe(
			Effect.map((out) => ({
				ok: out.exitCode === 0,
				out: out.stdout.trim(),
				err: out.stderr.trim(),
			})),
		);

	const toolError = (toolName: string, code: ToolExecutionError["code"], message: string) =>
		new context.ToolExecutionError({ code, toolName, message });
	const forgeError = (toolName: string) => (error: ForgeFailure) =>
		toolError(
			toolName,
			error.reason === "authentication_required" || error.reason === "permission_denied"
				? "denied"
				: error.reason === "unavailable" || error.reason === "rate_limited"
					? "unavailable"
					: "failed",
			error.message,
		);
	const optional = (value: unknown) =>
		typeof value === "string" && value.trim() !== "" ? value : undefined;
	const currentBranch = git(["symbolic-ref", "--quiet", "--short", "HEAD"]).pipe(
		Effect.map((branch) => (branch.ok && branch.out !== "" ? branch.out : undefined)),
	);

	const bindingOf = (toolName: string) =>
		Effect.gen(function* () {
			const remote = yield* git(["remote", "get-url", "origin"]);
			return yield* resolveForgeBinding(
				context.workspace,
				remote.ok && remote.out !== "" ? remote.out : undefined,
				readConfig(context.workspace).forge,
			).pipe(Effect.mapError(forgeError(toolName)));
		});

	const clientFor = (toolName: string, binding: ForgeBinding) =>
		Effect.gen(function* () {
			const broker = runnerBroker(context);
			if (!broker)
				return yield* toolError(
					toolName,
					"unavailable",
					"The broker is not reachable from this runner, so the forge login cannot be read.",
				);
			const reply = yield* broker.call(toolName, "git.credential", {
				threadId: broker.threadId,
				host: binding.host,
				path: `${binding.owner}/${binding.name}.git`,
			});
			const credential = yield* Schema.decodeUnknownEffect(BpGitCredentialResult)(
				reply.result,
			).pipe(
				Effect.mapError(() =>
					toolError(toolName, "unavailable", "The broker answered the login lookup unexpectedly."),
				),
			);
			if ("none" in credential)
				return yield* toolError(
					toolName,
					"denied",
					`No login is stored for https://${binding.host}. Ask the owner to store a login or token for that site in Hudson's secrets.`,
				);
			return makeForgeClient(binding, credential.password);
		});

	const forge = (toolName: string) =>
		Effect.gen(function* () {
			const binding = yield* bindingOf(toolName);
			if (!binding)
				return yield* toolError(
					toolName,
					"unavailable",
					`${toolName} needs a forge binding: an origin remote on github.com or gitlab.com, or a [forge] section in .hudson/workspace.toml naming the provider.`,
				);
			return { binding, client: yield* clientFor(toolName, binding) };
		});

	const linkedRequest = (toolName: string, binding: ForgeBinding, url: unknown) =>
		Effect.gen(function* () {
			const given = optional(url);
			if (given !== undefined) {
				const number = parseChangeRequestUrl(binding, given);
				if (number === undefined)
					return yield* toolError(
						toolName,
						"invalid_arguments",
						`That URL is not a change request in ${binding.owner}/${binding.name}.`,
					);
				return number;
			}
			const branch = yield* currentBranch;
			const stored = branch
				? yield* git(["config", "--local", "--get", `branch.${branch}.${LINK_KEY}`])
				: undefined;
			const number = stored?.ok ? parseChangeRequestUrl(binding, stored.out) : undefined;
			if (number === undefined)
				return yield* toolError(
					toolName,
					"unavailable",
					"This thread has no linked change request. Open one with publish, or pass its url.",
				);
			return number;
		});

	const repositoryOf = (binding: ForgeBinding) =>
		`${binding.host}/${binding.owner}/${binding.name}`;
	context.changeWatches?.attach({
		repositoryId: bindingOf("watch_change_request").pipe(
			Effect.map((binding) => (binding ? repositoryOf(binding) : undefined)),
		),
		load: (number) =>
			forge("watch_change_request").pipe(Effect.flatMap(({ client }) => client.read(number))),
	});

	const watch = (toolName: string, args: Record<string, unknown>, ctx: ToolExecutionContext) =>
		Effect.gen(function* () {
			const watches = context.changeWatches;
			if (!watches)
				return yield* toolError(
					toolName,
					"unavailable",
					"This runner cannot watch change requests.",
				);
			const { binding, client } = yield* forge(toolName);
			const number = yield* linkedRequest(toolName, binding, args.url);
			const on = args.on !== false;
			const change = yield* client.read(number).pipe(Effect.mapError(forgeError(toolName)));
			if (on && change.state !== "open")
				return yield* toolError(
					toolName,
					"invalid_arguments",
					`Change request #${number} is ${change.state}, so there is nothing to watch.`,
				);
			const createdMs = yield* context.journal
				.read((tx) => tx.getTask(ctx.taskId)?.created_ms)
				.pipe(Effect.mapError((error) => toolError(toolName, "failed", error.message)));
			const active = yield* watches
				.toggle({
					conversationId: ctx.conversationId,
					repositoryId: repositoryOf(binding),
					number,
					url: change.url,
					on,
					createdMs: createdMs ?? (yield* Clock.currentTimeMillis),
					taskId: ctx.taskId,
					callId: ctx.callId,
					now: yield* Clock.currentTimeMillis,
					change,
				})
				.pipe(
					Effect.mapError((error) =>
						toolError(toolName, "failed", error instanceof Error ? error.message : String(error)),
					),
				);
			if (active === undefined)
				return yield* toolError(
					toolName,
					"unavailable",
					"The host did not confirm the watch; it is not running. Try again shortly.",
				);
			const result = {
				number,
				url: change.url,
				watching: active,
				...(active ? { checkEverySeconds: CHANGE_WATCH_CADENCE_MS / 1000 } : {}),
			};
			return text(
				active
					? `Watching ${describe(change)}. End your run now; this thread wakes once when a check fails, a conflict appears or a reviewer comments.`
					: `Stopped watching ${describe(change)}.`,
				result,
			);
		}).pipe(Effect.mapError(asToolError(toolName)));

	const settledUnknown = (what: string, error: ForgeFailure): ToolExecutionResult => {
		const reason = `${what} may or may not have taken effect: ${error.message} Read the change request before trying again.`;
		return {
			content: [{ type: "text", text: reason }],
			structured: { settlement: "unknown", reason },
			isError: true,
		};
	};

	const forgeWrite = (
		toolName: string,
		args: Record<string, unknown>,
		run: (
			client: ForgeClient,
			number: number,
		) => Effect.Effect<Readonly<Record<string, unknown>>, ForgeFailure | ToolExecutionError>,
	) =>
		Effect.gen(function* () {
			const { binding, client } = yield* forge(toolName);
			const number = yield* linkedRequest(toolName, binding, args.url);
			return yield* run(client, number).pipe(
				Effect.map((result) => text(JSON.stringify(result), result)),
				Effect.catchTag("ForgeFailure", (error) =>
					error.ambiguous
						? Effect.succeed(settledUnknown(`${toolName} on #${number}`, error))
						: Effect.fail(forgeError(toolName)(error)),
				),
			);
		}).pipe(Effect.mapError(asToolError(toolName)));

	const readRequest = (toolName: string, args: Record<string, unknown>) =>
		Effect.gen(function* () {
			const { binding, client } = yield* forge(toolName);
			const number = yield* linkedRequest(toolName, binding, args.url);
			const details = yield* client.read(number).pipe(Effect.mapError(forgeError(toolName)));
			return text(`${describe(details)}\n${client.scrub(JSON.stringify(details))}`, {
				number,
				url: details.url,
				state: details.state,
				head: details.head.sha,
				checks: details.checks.length,
				unresolvedThreads: details.unresolvedThreads.length,
			});
		}).pipe(Effect.mapError(asToolError(toolName)));

	const comment = (toolName: string, args: Record<string, unknown>) =>
		forgeWrite(toolName, args, (client, number) =>
			Effect.gen(function* () {
				const body = optional(args.body);
				const thread = optional(args.thread);
				const replyTo = optional(args.reply_to);
				const resolve = typeof args.resolve === "boolean" ? args.resolve : undefined;
				if (
					(body === undefined && (resolve === undefined || thread === undefined)) ||
					(replyTo !== undefined && thread !== undefined) ||
					(resolve !== undefined && thread === undefined)
				)
					return yield* toolError(
						toolName,
						"invalid_arguments",
						"Give a body, or a thread with resolve. reply_to and thread cannot be combined, and resolve needs a thread.",
					);
				if (thread !== undefined && !(yield* client.threadBelongs(number, thread)))
					return yield* toolError(
						toolName,
						"invalid_arguments",
						`Review thread ${thread} does not belong to change request #${number}.`,
					);
				yield* client.comment(number, {
					...(body !== undefined ? { body } : {}),
					...(thread !== undefined ? { thread } : {}),
					...(replyTo !== undefined ? { replyTo } : {}),
					...(resolve !== undefined ? { resolve } : {}),
				});
				return {
					number,
					commented: body !== undefined,
					...(resolve !== undefined ? { resolved: resolve, thread } : {}),
				};
			}),
		);

	const update = (toolName: string, args: Record<string, unknown>) =>
		forgeWrite(toolName, args, (client, number) =>
			Effect.gen(function* () {
				const list = (value: unknown) =>
					Array.isArray(value) ? value.filter((item) => typeof item === "string") : undefined;
				const reviewers = list(args.reviewers);
				const labels = list(args.labels);
				const input = {
					...(typeof args.title === "string" ? { title: args.title } : {}),
					...(typeof args.body === "string" ? { body: args.body } : {}),
					...(typeof args.ready === "boolean" ? { ready: args.ready } : {}),
					...(reviewers ? { reviewers } : {}),
					...(labels ? { labels } : {}),
				};
				if (Object.keys(input).length === 0)
					return yield* toolError(
						toolName,
						"invalid_arguments",
						"Give at least one of title, body, ready, reviewers or labels.",
					);
				const updated = yield* client.update(number, input);
				return { ...updated, updated: Object.keys(input) };
			}),
		);

	const merge = (toolName: string, args: Record<string, unknown>) =>
		forgeWrite(toolName, args, (client, number) =>
			Effect.gen(function* () {
				const method = args.method === undefined ? "squash" : String(args.method);
				if (!MERGE_METHODS.has(method))
					return yield* toolError(
						toolName,
						"invalid_arguments",
						"method must be squash, merge or rebase.",
					);
				const outcome = yield* client.merge(
					number,
					method as "squash" | "merge" | "rebase",
					args.auto !== false,
				);
				return { number, method, ...outcome };
			}),
		);

	const openChangeRequest = (
		toolName: string,
		args: Record<string, unknown>,
		binding: ForgeBinding,
	) =>
		Effect.gen(function* () {
			const client = yield* clientFor(toolName, binding);
			const branch = yield* currentBranch;
			if (!branch)
				return yield* toolError(
					toolName,
					"unavailable",
					"A change request needs a named branch, and this checkout is detached.",
				);
			const base = yield* client.defaultBranch;
			if (branch === base)
				return {
					changeRequest: null,
					note: `${branch} is the default branch, so no change request was opened.`,
				};
			const title =
				optional(args.title) ??
				optional(typeof args.message === "string" ? args.message.split("\n", 1)[0] : undefined) ??
				(yield* git(["log", "-1", "--format=%s"])).out;
			const body = typeof args.body === "string" ? args.body : undefined;
			const [existing] = yield* client.openFor(branch, base);
			const request = existing
				? optional(args.title) !== undefined || body !== undefined
					? yield* client.edit(existing.number, {
							...(optional(args.title) !== undefined ? { title } : {}),
							...(body !== undefined ? { body } : {}),
						})
					: existing
				: yield* client.create({
						branch,
						base,
						title,
						body: body ?? "",
						draft: args.draft !== false,
					});
			const linked = yield* git(["config", "--local", `branch.${branch}.${LINK_KEY}`, request.url]);
			if (!linked.ok) return yield* toolError(toolName, "failed", linked.err);
			return {
				changeRequest: {
					number: request.number,
					url: request.url,
					draft: request.draft,
					created: existing === undefined,
				},
			};
		});

	const runCheck: WorkspaceCheckRunner = (selected) =>
		Effect.promise(async () => {
			const proc = Bun.spawn(["sh", "-c", selected.check.run], {
				cwd: context.workspace,
				env: { ...process.env, ...context.commandEnv },
				stdout: "pipe",
				stderr: "pipe",
			});
			const timer = setTimeout(() => proc.kill("SIGKILL"), selected.timeoutSeconds * 1000);
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			clearTimeout(timer);
			return {
				state: proc.signalCode
					? ("interrupted" as const)
					: exitCode === 0
						? ("completed" as const)
						: ("failed" as const),
				exitCode: proc.signalCode ? null : exitCode,
				output: `${stdout}${stderr}`,
			};
		});

	const status = (toolName: string) =>
		inspectWorkspaceStatus(context.workspace).pipe(
			Effect.map((report) =>
				text(
					JSON.stringify({
						branch: report.branch,
						head: report.head,
						upstream: report.upstream,
						base: report.base,
						ahead: report.ahead,
						behind: report.behind,
						dirty: report.dirty,
						files: report.files.map((file) => ({
							path: file.path,
							...(file.previousPath ? { previousPath: file.previousPath } : {}),
							status: file.status,
							added: file.added,
							removed: file.removed,
						})),
					}),
					{
						branch: report.branch,
						head: report.head,
						dirty: report.dirty,
						files: report.files.length,
					},
				),
			),
			Effect.mapError(
				(error) =>
					new context.ToolExecutionError({ code: "failed", toolName, message: error.message }),
			),
		);

	const diff = (toolName: string, args: Record<string, unknown>) =>
		Effect.gen(function* () {
			const paths = Array.isArray(args.paths) ? args.paths.map(String) : undefined;
			const statOnly = args.stat_only === true;
			const scope = typeof args.scope === "string" ? args.scope : "working";
			if (scope === "last_run") {
				const since = yield* checkpoints.lastRun(paths, statOnly);
				if (!since)
					return yield* new context.ToolExecutionError({
						code: "unavailable",
						toolName,
						message:
							"There is no completed run checkpoint pair yet. Use the working or branch scope until a run completes.",
					});
				return text(since.text || "The last completed run changed nothing.", {
					scope,
					files: since.files.length,
				});
			}
			if (scope === "commit") {
				const head = yield* git(["rev-parse", "--verify", "HEAD"]);
				if (!head.ok)
					return yield* new context.ToolExecutionError({
						code: "unavailable",
						toolName,
						message: "The repository has no commits yet.",
					});
				const patch = yield* inspectWorkspaceDiff(
					context.workspace,
					{ commit: head.out },
					{
						...(paths ? { paths } : {}),
						statOnly,
						maxFiles: DIFF_MAX_FILES,
						maxFileBytes: DIFF_MAX_FILE_BYTES,
						maxTotalBytes: DIFF_MAX_TOTAL_BYTES,
					},
				);
				return text(patch || "The last commit has no changes.", { scope });
			}
			const patch = yield* inspectWorkspaceDiff(
				context.workspace,
				scope === "branch" ? "branch" : "working",
				{
					...(paths ? { paths } : {}),
					statOnly,
					maxFiles: DIFF_MAX_FILES,
					maxFileBytes: DIFF_MAX_FILE_BYTES,
					maxTotalBytes: DIFF_MAX_TOTAL_BYTES,
				},
			);
			return text(patch || "No changes.", { scope });
		}).pipe(Effect.mapError(asToolError(toolName)));

	const publish = (toolName: string, args: Record<string, unknown>) =>
		Effect.gen(function* () {
			const fail = (code: ToolExecutionError["code"], message: string) =>
				new context.ToolExecutionError({ code, toolName, message });
			const step = typeof args.step === "string" ? args.step : "all";
			if (step === "change_request") {
				const binding = yield* bindingOf(toolName);
				if (!binding)
					return yield* fail(
						"unavailable",
						"This workspace has no forge binding, so change requests cannot be opened from here. Commit and push instead.",
					);
				const upstream = yield* git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
				if (!upstream.ok)
					return yield* fail(
						"unavailable",
						"The current branch has not been pushed. Publish with step push first.",
					);
				return yield* openChangeRequest(toolName, args, binding).pipe(
					Effect.map((opened) => text(JSON.stringify(opened), opened)),
					Effect.catchTag("ForgeFailure", (error) =>
						error.ambiguous
							? Effect.succeed(settledUnknown("Opening the change request", error))
							: Effect.fail(forgeError(toolName)(error)),
					),
				);
			}
			const message = typeof args.message === "string" ? args.message.trim() : "";
			const committed: Record<string, unknown> = {};
			if (step === "all" || step === "commit") {
				if (!message) return yield* fail("invalid_arguments", "publish needs a commit message.");
				const paths = Array.isArray(args.paths) ? args.paths.map(String) : ["."];
				const staged = yield* git(["add", "--all", "--", ...paths]);
				if (!staged.ok) return yield* fail("failed", staged.err);
				const tree = (yield* git(["write-tree"])).out;
				const head = yield* git(["rev-parse", "--verify", "HEAD"]);
				const headTree = head.ok ? (yield* git(["rev-parse", "HEAD^{tree}"])).out : "";
				const headMessage = head.ok ? (yield* git(["log", "-1", "--format=%B"])).out : "";
				if (tree === headTree && headMessage === message) {
					Object.assign(committed, { commit: head.out, tree, replayed: true });
				} else {
					if (tree === headTree)
						return yield* fail("invalid_arguments", "There are no changes to publish.");
					const changed = (yield* git(["diff", "--cached", "--name-only", "-z"])).out
						.split("\0")
						.filter((path) => path !== "");
					const config = readConfig(context.workspace);
					const stored = yield* readStoredReview(context.blobs.threadDir, tree);
					const review =
						typeof args.review_response === "string" && args.review_response.trim() !== ""
							? { treeSha: tree, message: args.review_response }
							: stored !== undefined
								? { treeSha: tree, message: stored }
								: undefined;
					const gate = yield* checkBeforePublish({
						checkout: context.workspace,
						expectedTreeSha: tree,
						observedTreeSha: tree,
						changedPaths: changed,
						...(args.skip_checks === true ? {} : { checks: config.checks, runCheck }),
						reviewPolicy: config.review,
						...(review ? { review } : {}),
					}).pipe(
						Effect.mapError((error) =>
							fail(
								"denied",
								error.code === "review_required"
									? `${error.message} ${REVIEW_HINT}`
									: error.message,
							),
						),
					);
					const made = yield* git(["commit", "--no-verify", "-q", "-m", message]);
					if (!made.ok) return yield* fail("failed", made.err);
					Object.assign(committed, {
						commit: (yield* git(["rev-parse", "HEAD"])).out,
						tree,
						checks: gate.checkReports.map((report) => report.text),
						...(gate.reviewSummary ? { review: gate.reviewSummary } : {}),
						...(gate.dismissalNote ? { reviewNote: gate.dismissalNote } : {}),
						...(args.skip_checks === true ? { checksSkipped: true } : {}),
					});
				}
			}
			if (step === "all" || step === "push") {
				const upstream = yield* git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
				if (!upstream.ok) {
					if (step === "push")
						return yield* fail("unavailable", "The current branch has no upstream to push to.");
					Object.assign(committed, {
						pushed: false,
						note: "No upstream is configured; the commit stays local.",
					});
				} else {
					const pushed = yield* git(["push", "--porcelain"]);
					if (!pushed.ok) return yield* fail("failed", pushed.err || pushed.out);
					Object.assign(committed, { pushed: true, upstream: upstream.out });
				}
			}
			const binding =
				step === "all" && committed.pushed === true ? yield* bindingOf(toolName) : undefined;
			if (binding)
				Object.assign(
					committed,
					yield* openChangeRequest(toolName, args, binding).pipe(
						Effect.catch((error) =>
							Effect.succeed({
								changeRequest: {
									state: error instanceof ForgeFailure && error.ambiguous ? "unknown" : "failed",
									message: error.message,
								},
							}),
						),
					),
				);
			return text(JSON.stringify(committed), committed);
		}).pipe(Effect.mapError(asToolError(toolName)));

	const forgeTool = (toolName: string, args: Record<string, unknown>, ctx: ToolExecutionContext) =>
		toolName === "watch_change_request"
			? watch(toolName, args, ctx)
			: toolName === "workspace_status"
				? status(toolName)
				: toolName === "workspace_diff"
					? diff(toolName, args)
					: toolName === "publish"
						? publish(toolName, args)
						: toolName === "change_request_read"
							? readRequest(toolName, args)
							: toolName === "change_request_comment"
								? comment(toolName, args)
								: toolName === "change_request_update"
									? update(toolName, args)
									: toolName === "change_request_merge"
										? merge(toolName, args)
										: Effect.fail(
												new context.ToolExecutionError({
													code: "unavailable",
													toolName,
													message: `${toolName} needs a forge binding, which this workspace does not have.`,
												}),
											);

	const actions = makeWorkspaceActions(context);
	const local = makeWorkspaceGit(context);
	const codeIntel = makeCodeIntel(context);
	return {
		scm: (toolName, args, ctx) =>
			toolName === "action_run"
				? actions.run(toolName, args, ctx)
				: toolName === "action_stop"
					? actions.stop(toolName, args, ctx)
					: toolName === "action_logs"
						? actions.logs(toolName, args, ctx)
						: toolName === "code_intel"
							? codeIntel.query(args)
							: toolName === "workspace_sync"
								? local.sync(toolName, args)
								: toolName === "workspace_handoff"
									? local.handoff(toolName, ctx)
									: forgeTool(toolName, args, ctx),
	};
};
