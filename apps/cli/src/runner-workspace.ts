import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { composePrompt } from "@hudson/agent/prompts";
import {
	captureShadowCommit,
	type GitCommandOutput,
	parseReviewFindings,
	restoreShadowCommit,
	runGitCommand,
} from "@hudson/agent/scm";
import type { InferenceProviderService, InferenceRequest } from "@hudson/inference/types";
import type { RpFaultError, RpReply } from "@hudson/runner/rp";
import { RunnerError, type RunnerHooks } from "@hudson/runner/types";
import type { BlobStoreService } from "@hudson/store/blobs";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

interface WorkspaceCheckpointContext {
	readonly threadDir: string;
	readonly workspace: string;
	readonly blobs: BlobStoreService;
	readonly toRpFault: (error: unknown) => RpFaultError;
	readonly invalidParams: (message: string) => RpFaultError;
}

export const WORKSPACE_REQUEST_MUTATIONS: ReadonlySet<string> = new Set([
	"workspace.checkpoint",
	"workspace.restore",
]);

const HEAD_REF = "refs/hudson/checkpoints/head";
const requestRef = (requestId: string) => `refs/hudson/requests/${requestId}`;
const ObjectId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40,64}$/u));
const Paths = Schema.optionalKey(Schema.Array(Schema.String));
const Kind = Schema.Literals([
	"pre_run",
	"post_run",
	"pre_action",
	"pre_restore",
	"migration",
	"pre_remove",
]);
const Trailer = Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[^\s]{1,200}$/u)));

const CheckpointParams = Schema.Struct({
	requestId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9A-Za-z_-]{1,128}$/u))),
	kind: Kind,
	conversationId: Schema.optionalKey(Schema.Int),
	submissionId: Trailer,
	callId: Trailer,
});
const RestoreParams = Schema.Struct({
	requestId: Schema.String.check(Schema.isPattern(/^[0-9A-Za-z_-]{1,128}$/u)),
	target: Schema.String,
	conversationId: Schema.optionalKey(Schema.Int),
	paths: Paths,
	overrideUserEdits: Paths,
});
const DiffParams = Schema.Union([
	Schema.Struct({
		from: ObjectId,
		to: Schema.Union([ObjectId, Schema.Literal("worktree")]),
		paths: Paths,
		includePatch: Schema.optionalKey(Schema.Boolean),
	}),
	Schema.Struct({
		scope: Schema.Literals(["thread", "uncommitted"]),
		paths: Paths,
		includePatch: Schema.optionalKey(Schema.Boolean),
	}),
	Schema.Struct({
		scope: Schema.Literal("turn"),
		submissionId: Schema.String,
		paths: Paths,
		includePatch: Schema.optionalKey(Schema.Boolean),
	}),
	Schema.Struct({
		scope: Schema.Literal("call"),
		callId: Schema.String,
		paths: Paths,
		includePatch: Schema.optionalKey(Schema.Boolean),
	}),
]);

const nul = (output: GitCommandOutput) => output.stdout.split("\0").filter((item) => item !== "");
const within = (path: string, selectors: readonly string[] | undefined) =>
	!selectors ||
	selectors.some((selector) => {
		const clean = selector.replace(/^\.\/+|\/+$/gu, "");
		return clean === "" || clean === "." || path === clean || path.startsWith(`${clean}/`);
	});

const shadowLocks = new Map<string, Semaphore.Semaphore>();

const runRequest = (taskId: number, kind: "pre_run" | "post_run") => `run-${taskId}-${kind}`;

export const makeWorkspaceCheckpoints = (ctx: WorkspaceCheckpointContext) => {
	const shadow = join(ctx.threadDir, "shadow.git");
	const lock = shadowLocks.get(shadow) ?? Semaphore.makeUnsafe(1);
	shadowLocks.set(shadow, lock);
	const git = (args: readonly string[]) =>
		runGitCommand(["--git-dir", shadow, ...args], { cwd: ctx.threadDir });
	const gitOk = (args: readonly string[]) =>
		git(args).pipe(
			Effect.flatMap((out) =>
				out.exitCode === 0
					? Effect.succeed(out)
					: Effect.fail(new Error(`git ${args[0]} failed: ${out.stderr.trim()}`)),
			),
		);
	const resolve = (ref: string) =>
		existsSync(join(shadow, "HEAD"))
			? git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).pipe(
					Effect.map((out) => (out.exitCode === 0 ? out.stdout.trim() : undefined)),
				)
			: Effect.succeed(undefined);
	const history = Effect.gen(function* () {
		const head = yield* resolve(HEAD_REF);
		if (!head) return [];
		const out = yield* gitOk(["log", "--first-parent", "--reverse", "-z", "--format=%H%n%B", head]);
		return nul(out).map((record) => {
			const [commit = "", ...body] = record.split("\n");
			const trailer = (name: string) =>
				body.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
			return {
				commit,
				kind: trailer("Kind"),
				run: trailer("Run"),
				submission: trailer("Submission"),
				call: trailer("Call"),
			};
		});
	});

	const describe = (commit: string) =>
		Effect.gen(function* () {
			const [tree, seq, time] = yield* Effect.all([
				gitOk(["rev-parse", `${commit}^{tree}`]),
				gitOk(["rev-list", "--count", "--first-parent", commit]),
				gitOk(["log", "-1", "--format=%ct", commit]),
			]);
			const base = yield* runGitCommand(["rev-parse", "--verify", "--quiet", "HEAD"], {
				cwd: ctx.workspace,
			}).pipe(
				Effect.map((out) => (out.exitCode === 0 ? out.stdout.trim() : "")),
				Effect.orElseSucceed(() => ""),
			);
			return {
				commit,
				tree: tree.stdout.trim(),
				seq: Number(seq.stdout.trim()),
				takenAt: Number(time.stdout.trim()) * 1000,
				base,
				skipped: [],
			};
		});

	const capture = (
		kind: typeof Kind.Type,
		trailers: Readonly<Record<string, string | number | undefined>>,
	) =>
		Effect.gen(function* () {
			const parent = yield* resolve(HEAD_REF);
			const lines = Object.entries({ Kind: kind, ...trailers })
				.filter(([, value]) => value !== undefined)
				.map(([name, value]) => `${name}: ${value}`);
			const shot = yield* captureShadowCommit({
				checkout: ctx.workspace,
				shadowGitDir: shadow,
				refName: HEAD_REF,
				...(parent ? { parentCommit: parent } : {}),
				message: `Hudson workspace checkpoint\n\n${lines.join("\n")}`,
			});
			return shot.commitSha;
		});

	const checkpoint = (input: typeof CheckpointParams.Type & { readonly run?: number }) =>
		lock.withPermits(1)(
			Effect.gen(function* () {
				if (!existsSync(ctx.workspace)) return { unavailable: "workspace_missing" };
				const replay = input.requestId ? yield* resolve(requestRef(input.requestId)) : undefined;
				if (replay) return yield* describe(replay);
				const commit = yield* capture(input.kind, {
					Run: input.run,
					Conversation: input.conversationId,
					Submission: input.submissionId,
					Call: input.callId,
					Request: input.requestId,
				});
				if (input.requestId) yield* gitOk(["update-ref", requestRef(input.requestId), commit]);
				return yield* describe(commit);
			}),
		);

	const changed = (from: string, to: string) =>
		gitOk(["diff-tree", "-r", "-z", "--no-renames", "--name-only", from, to]).pipe(
			Effect.map((out) => new Set(nul(out))),
		);

	const restore = (input: typeof RestoreParams.Type) =>
		lock.withPermits(1)(
			Effect.gen(function* () {
				const target = yield* resolve(input.target);
				if (!target) return yield* ctx.invalidParams(`Unknown checkpoint ${input.target}`);
				const pre =
					(yield* resolve(requestRef(input.requestId))) ??
					(yield* capture("pre_restore", {
						Conversation: input.conversationId,
						Request: input.requestId,
						Restores: target,
					}).pipe(
						Effect.tap((commit) => gitOk(["update-ref", requestRef(input.requestId), commit])),
					));
				const previous = yield* resolve(`${pre}^`);
				const candidates = [...(yield* changed(pre, target))].filter((path) =>
					within(path, input.paths),
				);
				const edited = previous ? yield* changed(previous, pre) : new Set<string>();
				const override = new Set(input.overrideUserEdits ?? []);
				const skipped = candidates.filter((path) => edited.has(path) && !override.has(path));
				const apply = candidates.filter((path) => !skipped.includes(path));
				const present = new Set(
					apply.length > 0
						? nul(yield* gitOk(["ls-tree", "-r", "-z", "--name-only", target, "--", ...apply]))
						: [],
				);
				if (apply.length > 0)
					yield* restoreShadowCommit({
						checkout: ctx.workspace,
						shadowGitDir: shadow,
						targetCommit: target,
						paths: apply,
						protectOwnerEdits: false,
					});
				return {
					restored: apply.filter((path) => present.has(path)),
					removed: apply.filter((path) => !present.has(path)),
					skippedUserEdits: skipped,
					preRestore: pre,
				};
			}),
		);

	const range = (input: typeof DiffParams.Type) =>
		Effect.gen(function* () {
			if ("from" in input) return { from: input.from, to: input.to };
			const commits = yield* history;
			if (commits.length === 0) return undefined;
			if (input.scope === "uncommitted")
				return { from: commits.at(-1)?.commit ?? "", to: "worktree" as const };
			if (input.scope === "thread")
				return { from: commits[0]?.commit ?? "", to: "worktree" as const };
			const marked = commits.filter((item) =>
				input.scope === "turn"
					? item.submission === input.submissionId
					: input.scope === "call" && item.call === input.callId,
			);
			const first = marked[0];
			if (!first) return undefined;
			const last = marked.at(-1);
			return {
				from: first.commit,
				to: last && last !== first ? last.commit : ("worktree" as const),
			};
		});

	const compare = (
		span: { readonly from: string; readonly to: string },
		paths: readonly string[] | undefined,
		statOnly: boolean,
	) =>
		Effect.gen(function* () {
			const from = yield* resolve(span.from);
			if (!from) return undefined;
			const to =
				span.to === "worktree"
					? (yield* captureShadowCommit({
							checkout: ctx.workspace,
							shadowGitDir: shadow,
							parentCommit: from,
							message: "Hudson workspace diff snapshot",
						})).commitSha
					: yield* resolve(span.to);
			if (!to) return undefined;
			const selectors = paths && paths.length > 0 ? ["--", ...paths] : [];
			const fields = nul(
				yield* gitOk(["diff", "--name-status", "-z", "-M", from, to, ...selectors]),
			);
			const files: { path: string; previousPath?: string; status: string }[] = [];
			for (let index = 0; index < fields.length; ) {
				const status = fields[index++] ?? "";
				if (/^[RC]/u.test(status)) {
					const previousPath = fields[index++] ?? "";
					files.push({ path: fields[index++] ?? "", previousPath, status: status.slice(0, 1) });
				} else files.push({ path: fields[index++] ?? "", status: status.slice(0, 1) });
			}
			const text = (yield* gitOk([
				"diff",
				statOnly ? "--stat" : "--binary",
				from,
				to,
				...selectors,
			])).stdout;
			return { files, text };
		});

	const diff = (input: typeof DiffParams.Type) =>
		Effect.gen(function* () {
			const span = yield* range(input);
			const compared = span
				? yield* compare(span, input.paths, input.includePatch === false)
				: undefined;
			if (!compared) return yield* ctx.invalidParams("No checkpoint covers that workspace range");
			const blob = yield* ctx.blobs.put(new TextEncoder().encode(compared.text), {
				mediaType: "text/x-diff",
				origin: "derived",
				name: "workspace.diff",
			});
			return {
				files: compared.files,
				patch: { hash: blob.sha256, size: blob.bytes, mime: "text/x-diff" },
			};
		});

	const lastRun = (paths: readonly string[] | undefined, statOnly: boolean) =>
		Effect.gen(function* () {
			const commits = yield* history;
			const post = commits.findLast((item) => item.kind === "post_run" && item.run !== undefined);
			const pre = post
				? commits.find((item) => item.kind === "pre_run" && item.run === post.run)
				: undefined;
			return post && pre
				? yield* compare({ from: pre.commit, to: post.commit }, paths, statOnly)
				: undefined;
		});

	const recorded = (requestId: string) =>
		resolve(requestRef(requestId)).pipe(Effect.map((commit) => commit !== undefined));

	const beforeRun = (taskId: number) => resolve(requestRef(runRequest(taskId, "pre_run")));

	const changedSince = (commit: string) =>
		lock.withPermits(1)(
			Effect.gen(function* () {
				if (!existsSync(ctx.workspace)) return [];
				const now = yield* captureShadowCommit({
					checkout: ctx.workspace,
					shadowGitDir: shadow,
					parentCommit: commit,
					message: "Hudson workspace diff snapshot",
				});
				return [...(yield* changed(commit, now.commitSha))].sort();
			}),
		);

	return { checkpoint, restore, diff, lastRun, recorded, beforeRun, changedSince };
};

export const makeWorkspaceRequests = (ctx: WorkspaceCheckpointContext) => {
	const checkpoints = makeWorkspaceCheckpoints(ctx);
	const handle =
		<A, I>(schema: Schema.Codec<A, I>, run: (input: A) => Effect.Effect<unknown, unknown>) =>
		(params: unknown): Effect.Effect<RpReply, RpFaultError> =>
			Schema.decodeUnknownEffect(schema)(params).pipe(
				Effect.mapError(() => ctx.invalidParams("Invalid workspace request")),
				Effect.flatMap((input) => run(input).pipe(Effect.mapError(ctx.toRpFault))),
				Effect.map((result) => ({ result })),
			);
	return {
		checkpoints,
		handlers: {
			"workspace.checkpoint": handle(CheckpointParams, checkpoints.checkpoint),
			"workspace.restore": handle(RestoreParams, checkpoints.restore),
			"workspace.diff": handle(DiffParams, checkpoints.diff),
		} as Readonly<Record<string, (params: unknown) => Effect.Effect<RpReply, RpFaultError>>>,
	};
};

const REVIEW_PATCH_BYTES = 256 * 1024;
const UNBOUND_REVIEW = "The /review command needs a bound Git workspace.";
const INVALID_REVIEW = "The reviewer returned invalid ReviewFindings JSON.";

const storedReviewPath = (threadDir: string, tree: string) =>
	join(threadDir, "review", `${tree}.json`);

export const readStoredReview = (threadDir: string, tree: string) =>
	Effect.promise(() => readFile(storedReviewPath(threadDir, tree), "utf8").catch(() => undefined));

const messageText = (content: InferenceRequest["messages"][number]["content"]) =>
	typeof content === "string"
		? content
		: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

export const makeWorkspaceHooks = (
	ctx: WorkspaceCheckpointContext & {
		readonly threadId: string;
		readonly release: string;
		readonly provider: InferenceProviderService;
	},
): RunnerHooks => {
	const checkpoints = makeWorkspaceCheckpoints(ctx);
	const bound = () => existsSync(join(ctx.workspace, ".git"));
	const started = new Set<number>();
	const reviewed = new Map<number, string>();
	const runCheckpoint = (kind: "pre_run" | "post_run", conversationId: number, taskId: number) =>
		checkpoints
			.checkpoint({ requestId: runRequest(taskId, kind), kind, conversationId, run: taskId })
			.pipe(Effect.ignore);

	const prepareTree = Effect.gen(function* () {
		const index = join(ctx.threadDir, "tmp", "review", `index-${crypto.randomUUID()}`);
		yield* Effect.promise(() => mkdir(dirname(index), { recursive: true }));
		const git = (args: readonly string[]) =>
			runGitCommand(args, { cwd: ctx.workspace, env: { GIT_INDEX_FILE: index } }).pipe(
				Effect.flatMap((out) =>
					out.exitCode === 0
						? Effect.succeed(out.stdout)
						: Effect.fail(new Error(`git ${args[0]} failed: ${out.stderr.trim()}`)),
				),
			);
		return yield* Effect.gen(function* () {
			const head = yield* git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).pipe(
				Effect.map((out) => out.trim()),
				Effect.orElseSucceed(() => ""),
			);
			yield* git(head ? ["read-tree", head] : ["read-tree", "--empty"]);
			yield* git(["add", "-A", "--", "."]);
			const tree = (yield* git(["write-tree"])).trim();
			const patch = yield* git(["diff", "--cached", "--binary", ...(head ? [head] : [])]);
			return { tree, head, patch };
		}).pipe(Effect.ensuring(Effect.promise(() => rm(index, { force: true }))));
	});

	const review = (request: InferenceRequest, taskId: number) =>
		Effect.gen(function* () {
			if (!bound()) return UNBOUND_REVIEW;
			const revision = yield* prepareTree;
			const patch =
				Buffer.byteLength(revision.patch) > REVIEW_PATCH_BYTES
					? `${Buffer.from(revision.patch).subarray(0, REVIEW_PATCH_BYTES).toString()}\n[patch truncated]`
					: revision.patch;
			const response = yield* ctx.provider.complete({
				requestId: `${ctx.threadId}:review-command/${taskId}`,
				provider: ctx.provider.provider,
				model: request.model,
				instructions: composePrompt({
					release: ctx.release,
					model: {
						id: request.model,
						family: request.model.startsWith("gpt-5") ? "gpt-5" : "gpt-4",
						contextWindow: 128_000,
					},
					kind: "helper",
					helperShape: "reviewer",
					mount: [],
				})
					.sections.map((section) => section.text)
					.join("\n\n"),
				messages: [
					{
						role: "user",
						content: `Review Git tree ${revision.tree}${revision.head ? ` against commit ${revision.head}` : ""}.\n\n${patch || "The tree has no changes."}`,
					},
				],
				tools: [],
				toolChoice: "none",
				purpose: "utility",
				textFormat: { type: "json_object" },
				...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
			});
			const findings = parseReviewFindings(response.text);
			const current = yield* prepareTree;
			if (!findings || current.tree !== revision.tree) return INVALID_REVIEW;
			const body = JSON.stringify(findings);
			const path = storedReviewPath(ctx.threadDir, revision.tree);
			yield* Effect.promise(async () => {
				await mkdir(dirname(path), { recursive: true });
				await writeFile(`${path}.tmp`, body);
				await rename(`${path}.tmp`, path);
			});
			return `The requested reviewer finished reviewing Git tree ${revision.tree}.\n${body}`;
		});

	return {
		beforeRequest: ({ conversationId, taskId, request }) =>
			Effect.gen(function* () {
				if (!started.has(taskId) && bound()) {
					yield* runCheckpoint("pre_run", conversationId, taskId);
					started.add(taskId);
				}
				const latest = request.messages.findLast(
					(message) =>
						message.role === "user" || message.role === "assistant" || message.role === "tool",
				);
				if (latest?.role !== "user" || messageText(latest.content).trim() !== "/review")
					return request;
				const content =
					reviewed.get(taskId) ??
					(yield* review(request, taskId).pipe(
						Effect.mapError(
							(error) =>
								new RunnerError({
									code: "hook_failed",
									message: `The /review reviewer failed: ${error instanceof Error ? error.message : String(error)}`,
								}),
						),
					));
				reviewed.set(taskId, content);
				return { ...request, messages: [...request.messages, { role: "system", content }] };
			}),
		afterRun: ({ conversationId, taskId }) =>
			Effect.gen(function* () {
				started.delete(taskId);
				reviewed.delete(taskId);
				if (bound() && (yield* checkpoints.recorded(runRequest(taskId, "pre_run"))))
					yield* runCheckpoint("post_run", conversationId, taskId);
			}).pipe(Effect.ignore),
	};
};
