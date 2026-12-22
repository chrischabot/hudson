import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "@hudson/protocol/canonical";
import { ThinkingLevelSchema } from "@hudson/protocol/harness-models";
import type { ConversationId } from "@hudson/protocol/ids";
import type { CommandJournalServiceContract } from "@hudson/runner/commands";
import { makeRewindForkService, type RewindMode } from "@hudson/runner/rewind";
import type { RpFaultError, RpReply } from "@hudson/runner/rp";
import type { ThreadEngineService } from "@hudson/runner/types";
import {
	createTwoStepWorktreeSync,
	inspectAndNeutralizeGitEnvSync,
} from "@hudson/shared/git-safety";
import type { BlobStoreService, RegisteredBlob } from "@hudson/store/blobs";
import { makeCopyService } from "@hudson/store/copy";
import type { ThreadJournalService } from "@hudson/store/journal";
import type { RunnerLockIdentity } from "@hudson/store/lock";
import { makeRecoveryService } from "@hudson/store/recovery";
import { makeTranscriptStore } from "@hudson/store/transcript";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ThreadTimers } from "./runner-timers.ts";
import { makeWorkspaceCheckpoints } from "./runner-workspace.ts";

interface RunnerRequestContext {
	readonly threadId: string;
	readonly threadDir: string;
	readonly workspace: string;
	readonly journal: ThreadJournalService;
	readonly engine: Pick<ThreadEngineService, "deliver"> &
		Partial<Pick<ThreadEngineService, NativeEngineOperation>>;
	readonly commands: CommandJournalServiceContract;
	readonly blobs: BlobStoreService;
	readonly timers: ThreadTimers;
	readonly liveCursor: Effect.Effect<
		{ readonly epoch: number; readonly live: number; readonly head: number },
		unknown
	>;
	readonly announceLive: Effect.Effect<void>;
	readonly identity: RunnerLockIdentity;
	readonly wake: Effect.Effect<void>;
	readonly toRpFault: (error: unknown) => RpFaultError;
	readonly invalidParams: (message: string) => RpFaultError;
	readonly unavailable: (message: string) => RpFaultError;
}

type NativeEngineOperation = "withdraw" | "startQueued" | "configure" | "stopTool" | "compact";

type RunnerRequestHandlers = Readonly<
	Record<string, (params: unknown) => Effect.Effect<RpReply, RpFaultError>>
>;

export const RUNNER_REQUEST_MUTATIONS: ReadonlySet<string> = new Set([
	"thread.rewind",
	"thread.fork",
	"thread.tool.stop",
	"thread.withdraw",
	"thread.configure",
	"thread.continue",
	"thread.compact",
	"thread.timers.control",
	"thread.viewAction",
	"blob.adopt",
]);

const RequestId = Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)));
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const NonNegative = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const RewindParams = Schema.Struct({
	toEntryId: NonNegative,
	conversationId: Schema.optionalKey(PositiveInt),
	restoreFiles: Schema.optionalKey(Schema.Boolean),
	mode: Schema.optionalKey(Schema.Literal("regenerate")),
	continueFromHere: Schema.optionalKey(Schema.Literal(true)),
	requestId: RequestId,
});

const copyPlainWorkspaceNoSymlinks = (srcDir: string, dstDir: string): void => {
	mkdirSync(dstDir, { recursive: true, mode: 0o700 });
	try {
		for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
			if (entry.name === ".git") continue;
			const src = join(srcDir, entry.name);
			const dst = join(dstDir, entry.name);
			const st = lstatSync(src);
			if (st.isSymbolicLink()) continue;
			if (st.isDirectory()) copyPlainWorkspaceNoSymlinks(src, dst);
			else if (st.isFile()) copyFileSync(src, dst);
		}
	} catch (error) {
		try {
			rmSync(dstDir, { recursive: true, force: true });
		} catch {}
		throw error;
	}
};

const createForkWorktree = (
	sourceWorkspace: string,
	targetWorkspace: string,
	targetThreadId: string,
	baseBranch?: string,
): void => {
	if (
		baseBranch !== undefined &&
		(!baseBranch || baseBranch.startsWith("-") || /[\0\r\n]/u.test(baseBranch))
	) {
		throw new Error("Invalid baseBranch");
	}
	const base = inspectAndNeutralizeGitEnvSync(sourceWorkspace);
	const topRes = spawnSync(
		"git",
		[...base.argsPrefix, "-C", sourceWorkspace, "rev-parse", "--show-toplevel"],
		{
			env: base.env,
			maxBuffer: 1024 * 1024,
			timeout: 5_000,
		},
	);
	const repoTop = topRes.status === 0 ? topRes.stdout.toString("utf8").trim() : "";
	if (!repoTop) {
		if (baseBranch !== undefined) throw new Error("baseBranch requires a git workspace");
		copyPlainWorkspaceNoSymlinks(sourceWorkspace, targetWorkspace);
		return;
	}
	createTwoStepWorktreeSync({
		repoTop,
		worktreeDest: targetWorkspace,
		targetRef: baseBranch ?? "HEAD",
		branchName: `fork-${targetThreadId.replace(/[^A-Za-z0-9_-]/gu, "-")}`,
	});
};

const ForkParams = Schema.Struct({
	atEntryId: NonNegative,
	targetThreadId: Schema.String,
	targetDirectory: Schema.String,
	workspace: Schema.Literals(["shared", "worktree"]),
	baseBranch: Schema.optionalKey(Schema.String),
	requestId: RequestId,
});

const ToolStopParams = Schema.Struct({ callId: Schema.String, requestId: RequestId });
const WithdrawParams = Schema.Struct({ submission: Schema.String });
const ConfigureParams = Schema.Struct({
	model: Schema.optionalKey(Schema.String),
	effort: Schema.optionalKey(ThinkingLevelSchema),
	harness: Schema.optionalKey(Schema.String),
	codemode: Schema.optionalKey(Schema.Struct({ enabled: Schema.Boolean })),
});
const ContinueParams = Schema.Struct({ requestId: RequestId });
const SubscribeParams = Schema.Struct({
	conversationId: PositiveInt,
	class: Schema.String,
	from: Schema.optionalKey(NonNegative),
});
const UnsubscribeParams = Schema.Struct({ conversationId: PositiveInt, class: Schema.String });
const TimersListParams = Schema.Struct({ after: Schema.optionalKey(Schema.String) });
const TimersControlParams = Schema.Struct({
	id: Schema.String,
	control: Schema.Literals(["pause", "resume", "remove"]),
});
const CompactParams = Schema.Struct({ mode: Schema.optionalKey(Schema.Literal("refresh")) });
const SearchParams = Schema.Struct({
	conversationId: Schema.optionalKey(Schema.String),
	query: Schema.String,
	limit: Schema.optionalKey(PositiveInt),
	before: Schema.optionalKey(NonNegative),
});

const Sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const BlobStatParams = Schema.Struct({ sha256: Sha256 });
const BlobAdoptParams = Schema.Struct({
	uploadPath: Schema.String,
	sha256: Sha256,
	bytes: NonNegative,
	mediaType: Schema.String,
	name: Schema.optionalKey(Schema.String),
});

const MAX_PREVIEW_EFFECTS = 20;

const blobView = (blob: RegisteredBlob) => ({
	sha256: blob.sha256,
	bytes: blob.bytes,
	mediaType: blob.mediaType,
	...(blob.name !== undefined ? { name: blob.name } : {}),
	...(blob.width !== undefined ? { width: blob.width } : {}),
	...(blob.height !== undefined ? { height: blob.height } : {}),
});

export const makeRunnerRequests = (ctx: RunnerRequestContext) =>
	Effect.gen(function* () {
		const rewinds = yield* makeRewindForkService({
			journal: ctx.journal,
			copy: makeCopyService(),
			recovery: makeRecoveryService(),
		});
		const transcript = makeTranscriptStore(ctx.journal.connection);
		const decode =
			<S extends Schema.Top>(schema: S, what: string) =>
			(params: unknown) =>
				Schema.decodeUnknownEffect(schema)(params).pipe(
					Effect.mapError(() => ctx.invalidParams(`Invalid ${what} request`)),
				) as Effect.Effect<S["Type"], RpFaultError>;
		const fault = Effect.mapError(ctx.toRpFault);
		const activeConversation = ctx.journal
			.read((tx) => tx.getMeta().active_conversation_id as ConversationId)
			.pipe(fault);
		const native = <K extends NativeEngineOperation>(key: K) => {
			const operation = ctx.engine[key];
			return operation === undefined
				? Effect.fail(ctx.unavailable("This thread's harness does not support that operation."))
				: Effect.succeed(operation as ThreadEngineService[K]);
		};
		const newRequestId = (given: string | undefined) => given ?? crypto.randomUUID();
		const checkpoints = makeWorkspaceCheckpoints(ctx);
		const restorePoint = (entryId: number, recorded: string | null) =>
			recorded !== null
				? Effect.succeed(recorded)
				: ctx.journal
						.read(
							(tx) =>
								tx.get<{ run: number | null }>(
									"SELECT COALESCE(turn_id, by_task_id) AS run FROM thread_entries WHERE conversation_id = (SELECT conversation_id FROM thread_entries WHERE id = ?) AND id >= ? AND COALESCE(turn_id, by_task_id) IS NOT NULL ORDER BY id LIMIT 1",
									entryId,
									entryId,
								)?.run ?? null,
						)
						.pipe(
							Effect.flatMap((run) =>
								run === null ? Effect.succeed(undefined) : checkpoints.beforeRun(run),
							),
							Effect.map((commit) => commit ?? null),
							fault,
						);

		const entriesLeft = (conversationId: number, afterRewind: number | null) =>
			transcript.resolveAncestry(conversationId).pipe(
				Effect.flatMap((segments) =>
					ctx.journal.read((tx) =>
						segments.reduce((total, segment) => {
							const upper = Math.min(segment.upperEntryId, afterRewind ?? 0);
							return (
								total +
								(tx.get<{ n: number }>(
									"SELECT COUNT(*) AS n FROM thread_entries WHERE conversation_id = ? AND id <= ?",
									segment.conversationId,
									upper,
								)?.n ?? 0)
							);
						}, 0),
					),
				),
				fault,
			);

		const handlers: RunnerRequestHandlers = {
			"blob.stat": (params) =>
				Effect.gen(function* () {
					const request = yield* decode(BlobStatParams, "blob stat")(params);
					const blob = yield* ctx.blobs.stat(request.sha256).pipe(fault);
					return { result: blob === null ? null : blobView(blob) };
				}),
			"blob.adopt": (params) =>
				Effect.gen(function* () {
					const request = yield* decode(BlobAdoptParams, "blob adopt")(params);
					const blob = yield* ctx.blobs.adopt(request).pipe(fault);
					return { result: blobView(blob) };
				}),
			"thread.rewind.preview": (params) =>
				Effect.gen(function* () {
					const request = yield* decode(RewindParams, "rewind preview")(params);
					const conversationId = (request.conversationId ??
						(yield* activeConversation)) as ConversationId;
					const preview = yield* rewinds
						.previewRewind({ conversationId, targetEntryId: request.toEntryId })
						.pipe(fault);
					const checkpoint = yield* restorePoint(request.toEntryId, preview.shadowCommitSha);
					const files =
						checkpoint === null ? [] : yield* checkpoints.changedSince(checkpoint).pipe(fault);
					return {
						result: {
							text: preview.text ?? "",
							attachments: preview.attachments.flatMap((attachment) =>
								typeof attachment.sha256 === "string" && typeof attachment.mediaType === "string"
									? [
											{
												sha256: attachment.sha256,
												bytes: typeof attachment.bytes === "number" ? attachment.bytes : 0,
												mediaType: attachment.mediaType,
												...(typeof attachment.name === "string" ? { name: attachment.name } : {}),
											},
										]
									: [],
							),
							entriesLeft: yield* entriesLeft(conversationId, preview.priorEntryId),
							checkpoint,
							files,
							effects: preview.effects.slice(0, MAX_PREVIEW_EFFECTS).map((effect) => ({
								tool: effect.toolName,
								class: "effect",
								summary: effect.summary,
								requestId: effect.callId,
							})),
							...(preview.effects.length > MAX_PREVIEW_EFFECTS
								? { omitted: preview.effects.length - MAX_PREVIEW_EFFECTS }
								: {}),
							removedEntries: preview.removedEntries,
							canRestoreFiles: checkpoint !== null,
							busy: preview.hasActiveTaskCollision,
						},
					};
				}),
			"thread.rewind": (params) =>
				Effect.gen(function* () {
					const request = yield* decode(RewindParams, "rewind")(params);
					const conversationId = (request.conversationId ??
						(yield* activeConversation)) as ConversationId;
					const mode: RewindMode =
						request.mode === "regenerate"
							? "regenerate"
							: request.continueFromHere
								? "branch"
								: "rewind";
					const requestId = newRequestId(request.requestId);
					if (request.restoreFiles === true) {
						const target = yield* rewinds
							.previewRewind({ conversationId, targetEntryId: request.toEntryId })
							.pipe(
								fault,
								Effect.flatMap((preview) =>
									restorePoint(request.toEntryId, preview.shadowCommitSha),
								),
							);
						if (target === null)
							return yield* ctx.invalidParams("No workspace checkpoint covers that entry.");
						yield* checkpoints
							.restore({
								requestId: `rewind-${sha256Hex(requestId).slice(0, 32)}`,
								target,
								conversationId,
							})
							.pipe(fault);
					}
					const receipt = yield* rewinds
						.executeRewind({
							requestId,
							conversationId,
							targetEntryId: request.toEntryId,
							mode,
						})
						.pipe(fault);
					if (mode === "regenerate")
						yield* (yield* native("startQueued"))({ conversationId: receipt.conversationId }).pipe(
							fault,
						);
					if (mode === "branch")
						yield* ctx.engine
							.deliver({
								requestId: `${requestId}:continue`,
								conversationId: receipt.conversationId,
								kind: "continue",
								text: "",
							})
							.pipe(fault);
					yield* ctx.wake;
					return {
						result: {
							task: requestId,
							conversationId: receipt.conversationId,
							duplicate: receipt.duplicate,
							...(receipt.text !== undefined ? { text: receipt.text } : {}),
							...(receipt.attachments !== undefined ? { attachments: receipt.attachments } : {}),
						},
					};
				}),
			"thread.fork": (params) =>
				Effect.gen(function* () {
					const request = yield* decode(ForkParams, "fork")(params);
					const requestId = newRequestId(request.requestId);
					const targetWorkspace = join(request.targetDirectory, "workspace");
					const parentConversationId = yield* activeConversation;
					const headEntryId =
						request.atEntryId > 0
							? yield* ctx.journal
									.read(
										(tx) =>
											tx.get<{ id: number }>(
												"SELECT id FROM thread_entries WHERE kind = 'notice' AND json_extract(payload_json, '$.kind') = 'run_end' AND json_extract(payload_json, '$.answerEntryId') = ? AND conversation_id = (SELECT conversation_id FROM thread_entries WHERE id = ?) ORDER BY id LIMIT 1",
												request.atEntryId,
												request.atEntryId,
											)?.id ?? request.atEntryId,
									)
									.pipe(fault)
							: null;
					const forked = yield* rewinds
						.sanitizeForkedThread({
							sourceDirectory: ctx.threadDir,
							targetDirectory: request.targetDirectory,
							sourceThreadId: ctx.threadId,
							targetThreadId: request.targetThreadId,
							requestId,
							runner: ctx.identity,
							parentConversationId,
							headEntryId,
							targetPlacementEpoch: 1,
							destinationCwd: targetWorkspace,
						})
						.pipe(fault);
					yield* Effect.try({
						try: () => {
							if (existsSync(targetWorkspace) || !existsSync(ctx.workspace)) return;
							if (request.workspace === "shared")
								symlinkSync(ctx.workspace, targetWorkspace, "dir");
							else
								createForkWorktree(
									ctx.workspace,
									targetWorkspace,
									request.targetThreadId,
									request.baseBranch,
								);
						},
						catch: ctx.toRpFault,
					});
					return {
						result: {
							task: requestId,
							thread: request.targetThreadId,
							conversationId: forked.fork.activeConversationId,
						},
					};
				}),
			"thread.tool.stop": (params) =>
				Effect.gen(function* () {
					const request = yield* decode(ToolStopParams, "tool stop")(params);
					const requestId = newRequestId(request.requestId);
					const command = yield* ctx.journal
						.read((tx) =>
							tx.get<{ cmd_id: string }>(
								"SELECT cmd_id FROM thread_commands WHERE call_id = ? AND state IN ('admitted','running') ORDER BY started_ms DESC LIMIT 1",
								request.callId,
							),
						)
						.pipe(fault);
					if (command)
						yield* ctx.commands
							.terminateCommand(command.cmd_id, { stopKey: requestId, stopReason: "stop" })
							.pipe(fault);
					const stopped = yield* (yield* native("stopTool"))({
						requestId,
						callId: request.callId,
					}).pipe(fault);
					yield* ctx.wake;
					return {
						result: { outcome: stopped.stopped || command ? "stopped" : "not_running" },
					};
				}),
			"thread.withdraw": (params) =>
				Effect.gen(function* () {
					const request = yield* decode(WithdrawParams, "withdraw")(params);
					const outcome = yield* (yield* native("withdraw"))({
						requestId: request.submission,
					}).pipe(fault);
					return { result: { status: outcome.status } };
				}),
			"thread.configure": (params) =>
				Effect.gen(function* () {
					const request = yield* decode(ConfigureParams, "configure")(params);
					yield* (yield* native("configure"))({
						...(request.model !== undefined ? { model: request.model } : {}),
						...(request.effort !== undefined ? { thinkingLevel: request.effort } : {}),
						...(request.codemode !== undefined ? { codemode: request.codemode } : {}),
					});
					return { result: { appliesAt: request.harness ? "next_load" : "next_turn" } };
				}),
			"thread.continue": (params) =>
				Effect.gen(function* () {
					const request = yield* decode(ContinueParams, "continue")(params);
					const started = yield* (yield* native("startQueued"))({}).pipe(fault);
					if (started.started) {
						yield* ctx.wake;
						return { result: { status: "resumed", submission: String(started.submissionId) } };
					}
					const delivered = yield* ctx.engine
						.deliver({
							requestId: newRequestId(request.requestId),
							kind: "continue",
							text: "",
						})
						.pipe(fault);
					yield* ctx.wake;
					return {
						result: {
							status: delivered.placed ?? "queued",
							submission: String(delivered.submissionId ?? delivered.requestId),
						},
					};
				}),
			"thread.compact": (params) =>
				Effect.gen(function* () {
					const request = yield* decode(CompactParams, "compact")(params);
					const queued = yield* (yield* native("compact"))({
						mode: request.mode ?? "manual",
					}).pipe(fault);
					if (queued.status === "queued") yield* ctx.wake;
					return {
						result: {
							task: String(queued.taskId ?? ""),
							status: queued.status,
							...(queued.status === "busy"
								? { detail: "The thread is working; compaction runs at the next turn boundary." }
								: {}),
						},
					};
				}),
			"thread.search": (params) =>
				Effect.gen(function* () {
					const request = yield* decode(SearchParams, "search")(params);
					const conversationId =
						request.conversationId === undefined || request.conversationId === "active"
							? yield* activeConversation
							: Number(request.conversationId);
					if (!Number.isSafeInteger(conversationId) || conversationId < 1)
						return yield* ctx.invalidParams("Invalid conversation");
					const found = yield* transcript
						.search({
							query: request.query,
							conversationId,
							limit: Math.min(request.limit ?? 20, 50),
							...(request.before !== undefined && request.before > 0
								? { before: request.before }
								: {}),
						})
						.pipe(fault);
					return {
						result: {
							hits: found.hits.map((hit) => ({
								threadId: ctx.threadId,
								entryId: hit.entryId,
								conversationId: String(hit.conversationId),
								kind: hit.kind,
								snippet: hit.snippet,
							})),
							hasMore: found.hasMore,
						},
					};
				}),
			"thread.subscribe": (params) =>
				Effect.gen(function* () {
					const request = yield* decode(SubscribeParams, "subscribe")(params);
					const cursor = yield* ctx.liveCursor.pipe(fault);
					yield* ctx.announceLive;
					return {
						result: {
							cursor,
							body: "value",
							...(request.from !== undefined && request.from < cursor.head
								? { gap: { afterEntryId: request.from, beforeEntryId: cursor.head + 1 } }
								: {}),
						},
					};
				}),
			"thread.unsubscribe": (params) =>
				decode(UnsubscribeParams, "unsubscribe")(params).pipe(Effect.as({ result: {} })),
			"thread.timers.list": (params) =>
				Effect.gen(function* () {
					const request = yield* decode(TimersListParams, "timer list")(params);
					return { result: yield* ctx.timers.list(request.after).pipe(fault) };
				}),
			"thread.timers.control": (params) =>
				Effect.gen(function* () {
					const request = yield* decode(TimersControlParams, "timer control")(params);
					const nowMs = yield* Clock.currentTimeMillis;
					const changed = yield* ctx.timers.control(request.id, request.control, nowMs).pipe(fault);
					yield* ctx.wake;
					return { result: changed };
				}),
		};
		return handlers;
	});
