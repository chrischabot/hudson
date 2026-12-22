import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { makeCodeModeRuntime } from "@hudson/agent/codemode";
import { APPLY_PATCH_LARK_GRAMMAR, makeToolRegistry } from "@hudson/agent/tools";
import {
	type RegisteredTool,
	type ToolExecutionContext,
	ToolExecutionError,
	type ToolExecutionResult,
	type ToolReplayClass,
} from "@hudson/agent/types";
import {
	finalizeOpenAIResponsesRequest,
	observeOpenAIResponsesStream,
} from "@hudson/inference/providers";
import { makeReplayProvider, recordCassette } from "@hudson/inference/replay";
import {
	InferenceFailure,
	type InferenceProviderService,
	type InferenceRequest,
	type InferenceResponse,
	InferenceRetryDeferred,
	type InferenceStreamEvent,
	type UsageMeasurement,
} from "@hudson/inference/types";
import type { JsonObject } from "@hudson/protocol/canonical";
import type { ConversationId, HostId, InteractionId, ThreadId } from "@hudson/protocol/ids";
import { RP_PROTOCOL_VERSION, type RpRunnerSummary, type RpWake } from "@hudson/protocol/rp";
import { makeCopyService } from "@hudson/store/copy";
import { StoreError } from "@hudson/store/errors";
import { makeMoveExportService } from "@hudson/store/export";
import { openThreadJournal, type ThreadJournalService } from "@hudson/store/journal";
import { makeRecoveryService } from "@hudson/store/recovery";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
	AntigravityAcpDriver,
	answerInteractionCas,
	applyLiveViewEvent,
	BUS_REVIEW_DOC_KIND,
	buildHandoffCapsule,
	ClaudeCliDriver,
	CodexAppServerDriver,
	type CrashCutStage,
	canAttemptHandoffDelivery,
	connectSandboxProxy,
	createDefaultNativeWorkLoader,
	createDuplexTransportPair,
	createHookRegistry,
	createHudsonMcpBridgeRuntime,
	createRunnerLink,
	createSerializedMutationQueue,
	createStaticBridgeSkill,
	createStaticBridgeSkillProvider,
	createToolRunner,
	type DriverEvent,
	DriverFault,
	dispatchRunnerBoot,
	EXTERNAL_RUN_TASK_KIND,
	type ExternalSession,
	HARNESS_DOC_KIND,
	HARNESS_SESSION_DOC_KIND,
	type HudsonLiveViewState,
	HudsonTranscriptProjector,
	LIVE_PARTIAL_FLUSH_CHARS,
	LIVE_PARTIAL_FLUSH_MS,
	type LiveViewEvent,
	MAX_HANDOFF_CAPSULE_BYTES,
	MCP_BRIDGE_LEDGER_CAP,
	MCP_BRIDGE_TASK_CAP,
	MCP_BRIDGE_TASK_TTL_MS,
	makeCommandJournalService,
	makeDaemonSession,
	makeExternalHarnessRuntime,
	makeInMemoryFramedDuplexPair,
	makeLiveViewPublisher,
	makeMountRegistry,
	makeRewindForkService,
	makeThreadEngine,
	openCodeModeJournalSession,
	type ProcessExitInfo,
	type ProcessTransport,
	performRunnerHello,
	type RpReply,
	RunnerError,
	type RunnerHooks,
	type RunnerMountDescriptor,
	readSafeWorkspaceAsset,
	recoverExternalRuns,
	runDurableCodeMode,
	type SandboxProxyBackend,
	type SandboxProxyError,
	type SpawnedProcessHandle,
	type SpawnProcessRequest,
	serveSandboxProxy,
	terminateProcessGroup,
	transitionHandoffState,
	verifyClaudeSubscriptionStatus,
} from "../src/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const tempRoots: string[] = [];

function createTempDir(prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), `hudson-runner-${prefix}-`)));
	chmodSync(dir, 0o700);
	tempRoots.push(dir);
	return dir;
}

afterAll(() => {
	for (const dir of tempRoots) {
		rmSync(dir, { recursive: true, force: true });
	}
});

const DEFAULT_THREAD_ID = "thr_01J1RUNNERTEST000000000001" as ThreadId;
const DEFAULT_HOST_ID = "hst_01J1RUNNERHOST000000000001" as HostId;

function makeUsage(input = 10, output = 5): UsageMeasurement {
	return {
		inputTokens: input,
		outputTokens: output,
		cachedTokens: 0,
		reasoningTokens: 0,
		totalTokens: input + output,
		estimatedPlanCredits: 0,
		replay: true,
	};
}

function makeTextEvents(
	responseId: string,
	chunks: readonly string[],
	model = "gpt-5-mini",
): readonly InferenceStreamEvent[] {
	const text = chunks.join("");
	const usage = makeUsage(12, Math.max(4, text.length));
	return [
		{ _tag: "ResponseStarted", responseId, model },
		...chunks.map(
			(delta): InferenceStreamEvent => ({
				_tag: "TextDelta",
				delta,
				outputIndex: 0,
			}),
		),
		{
			_tag: "ResponseCompleted",
			responseId,
			model,
			stopReason: "stop",
			usage,
			response: {
				responseId,
				model,
				provider: "openai",
				stopReason: "stop",
				text,
				toolCalls: [],
				usage,
			} satisfies InferenceResponse,
		},
	];
}

function makeToolCallEvents(
	responseId: string,
	callId: string,
	toolName: string,
	args: Record<string, unknown>,
	model = "gpt-5-mini",
): readonly InferenceStreamEvent[] {
	const argumentsJson = JSON.stringify(args);
	const usage = makeUsage(14, 8);
	return [
		{ _tag: "ResponseStarted", responseId, model },
		{ _tag: "ToolCallStart", callId, name: toolName, outputIndex: 0 },
		{ _tag: "ToolCallArgumentsDelta", callId, delta: argumentsJson, outputIndex: 0 },
		{ _tag: "ToolCallDone", callId, name: toolName, argumentsJson, outputIndex: 0 },
		{
			_tag: "ResponseCompleted",
			responseId,
			model,
			stopReason: "tool_calls",
			usage,
			response: {
				responseId,
				model,
				provider: "openai",
				stopReason: "tool_calls",
				text: "",
				toolCalls: [{ callId, name: toolName, argumentsJson }],
				usage,
			} satisfies InferenceResponse,
		},
	];
}

function openFreshJournal(
	directory: string,
	options?: {
		readonly threadId?: ThreadId;
		readonly hostId?: HostId;
		readonly runnerInstanceId?: string;
		readonly create?: boolean;
		readonly placementEpoch?: number;
	},
): Effect.Effect<ThreadJournalService, unknown, Scope.Scope> {
	const threadId = options?.threadId ?? DEFAULT_THREAD_ID;
	const hostId = options?.hostId ?? DEFAULT_HOST_ID;
	const placementEpoch = options?.placementEpoch ?? 1;
	return openThreadJournal({
		directory,
		runner: {
			hostId,
			runnerInstanceId: options?.runnerInstanceId ?? "run_test_1",
			runnerVersion: "1.0.0",
		},
		expectedPlacementEpoch: placementEpoch,
		profile: "fast",
		create: options?.create ?? true,
		skipDirtyPreflight: true,
		init: {
			threadId,
			kind: "direct",
			role: "assistant",
			compactionProfile: "default",
			accessJson: JSON.stringify({ level: "workspace" }),
			hostId,
			placementEpoch,
			placementState: "active",
			createdMs: 1_760_000_000_000,
		},
	});
}

function makeSimpleTool(
	name: string,
	replayClass: ToolReplayClass,
	execute: (args: Record<string, unknown>) => Effect.Effect<ToolExecutionResult>,
): RegisteredTool {
	return {
		name,
		description: `Test tool ${name}`,
		policy: {
			replay: replayClass,
			namespace: "test",
			readOnly: replayClass === "read",
		},
		parameters: {
			type: "object",
			properties: {
				item: { type: "string" },
				target: { type: "string" },
			},
			additionalProperties: false,
		},
		execute: (args) => execute(args),
	};
}

interface CrashWitnessLog {
	providerRequests: number;
	beforeToolCalls: number;
	beforeToolMemos: (Record<string, unknown> | undefined)[];
	toolExecutions: number;
	afterToolCalls: number;
}

function readWitness(path: string): CrashWitnessLog {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as CrashWitnessLog;
	} catch {
		return {
			providerRequests: 0,
			beforeToolCalls: 0,
			beforeToolMemos: [],
			toolExecutions: 0,
			afterToolCalls: 0,
		};
	}
}

async function runSigkillCrashChild(
	stage: CrashCutStage,
	threadDir: string,
	witnessPath: string,
): Promise<{ readonly signalCode: string | number | null; readonly exitCode: number | null }> {
	const childCode = `
import { readFileSync, writeFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import { openThreadJournal } from "./packages/store/src/index.ts";
import { makeReplayProvider, recordCassette } from "./packages/inference/src/index.ts";
import { makeToolRegistry } from "./packages/agent/src/index.ts";
import { makeThreadEngine } from "./packages/runner/src/index.ts";

const stage = process.argv[1];
const threadDir = process.argv[2];
const witnessPath = process.argv[3];

function bump(fn) {
	let w;
	try {
		w = JSON.parse(readFileSync(witnessPath, "utf8"));
	} catch {
		w = { providerRequests: 0, beforeToolCalls: 0, beforeToolMemos: [], toolExecutions: 0, afterToolCalls: 0 };
	}
	fn(w);
	writeFileSync(witnessPath, JSON.stringify(w), "utf8");
}

const usage = {
	inputTokens: 10,
	outputTokens: 6,
	cachedTokens: 0,
	reasoningTokens: 0,
	totalTokens: 16,
	estimatedPlanCredits: 0,
	replay: true,
};

const isToolStage =
	stage === "beforeTool" ||
	stage === "unsafeExecute" ||
	stage === "safeExecute" ||
	stage === "afterUnsafeTool" ||
	stage === "afterSafeTool" ||
	stage === "afterTools";

const isUnsafe = stage === "unsafeExecute" || stage === "afterUnsafeTool";
const toolName = isUnsafe ? "unsafe_op" : "safe_op";
const replayClass = isUnsafe ? "unrepeatable" : stage === "afterSafeTool" ? "idempotent" : "read";

const turns = isToolStage
	? [
			{
				events: [
					{ _tag: "ResponseStarted", responseId: "resp_tool_1", model: "gpt-5-mini" },
					{ _tag: "ToolCallStart", callId: "call_crash_1", name: toolName, outputIndex: 0 },
					{ _tag: "ToolCallArgumentsDelta", callId: "call_crash_1", delta: '{"item":"alpha"}', outputIndex: 0 },
					{ _tag: "ToolCallDone", callId: "call_crash_1", name: toolName, argumentsJson: '{"item":"alpha"}', outputIndex: 0 },
					{
						_tag: "ResponseCompleted",
						responseId: "resp_tool_1",
						model: "gpt-5-mini",
						stopReason: "tool_calls",
						usage,
						response: {
							responseId: "resp_tool_1",
							model: "gpt-5-mini",
							provider: "openai",
							stopReason: "tool_calls",
							text: "",
							toolCalls: [{ callId: "call_crash_1", name: toolName, argumentsJson: '{"item":"alpha"}' }],
							usage,
						},
					},
				],
				usage,
			},
			{
				events: [
					{ _tag: "ResponseStarted", responseId: "resp_tool_2", model: "gpt-5-mini" },
					{ _tag: "TextDelta", delta: "post-tool final answer", outputIndex: 0 },
					{
						_tag: "ResponseCompleted",
						responseId: "resp_tool_2",
						model: "gpt-5-mini",
						stopReason: "stop",
						usage,
						response: {
							responseId: "resp_tool_2",
							model: "gpt-5-mini",
							provider: "openai",
							stopReason: "stop",
							text: "post-tool final answer",
							toolCalls: [],
							usage,
						},
					},
				],
				usage,
			},
		]
	: [
			{
				events: [
					{ _tag: "ResponseStarted", responseId: "resp_txt_1", model: "gpt-5-mini" },
					{ _tag: "TextDelta", delta: stage === "midStream" ? "partial-live-chunk-committed" : "tiny", outputIndex: 0 },
					{ _tag: "TextDelta", delta: " tail-finish", outputIndex: 0 },
					{
						_tag: "ResponseCompleted",
						responseId: "resp_txt_1",
						model: "gpt-5-mini",
						stopReason: "stop",
						usage,
						response: {
							responseId: "resp_txt_1",
							model: "gpt-5-mini",
							provider: "openai",
							stopReason: "stop",
							text: stage === "midStream" ? "partial-live-chunk-committed tail-finish" : "tiny tail-finish",
							toolCalls: [],
							usage,
						},
					},
				],
				usage,
			},
		];

const cassette = recordCassette({
	cassetteId: "crash-" + stage,
	mode: "ordered",
	provider: "openai",
	turns,
});

const program = Effect.scoped(
	Effect.gen(function* () {
		const journal = yield* openThreadJournal({
			directory: threadDir,
			runner: {
				hostId: "hst_01J1RUNNERHOST000000000001",
				runnerInstanceId: "run_crash_" + stage,
				runnerVersion: "1.0.0",
			},
			expectedPlacementEpoch: 1,
			profile: "fast",
			create: true,
			skipDirtyPreflight: true,
			init: {
				threadId: "thr_01J1RUNNERTEST000000000001",
				kind: "direct",
				role: "assistant",
				compactionProfile: "default",
				accessJson: JSON.stringify({ level: "workspace" }),
				hostId: "hst_01J1RUNNERHOST000000000001",
				placementEpoch: 1,
				placementState: "active",
				createdMs: 1760000000000,
			},
		});

		const baseReplay = yield* makeReplayProvider(cassette);
		const countedProvider = {
			...baseReplay.provider,
			stream: (req) => {
				bump((w) => {
					w.providerRequests += 1;
				});
				return baseReplay.provider.stream(req);
			},
		};

		const tools = yield* makeToolRegistry({
			initialTools: [
				{
					name: toolName,
					description: "crash test tool",
					policy: {
						replay: replayClass,
						namespace: "test",
						readOnly: replayClass === "read",
					},
					parameters: { type: "object", properties: { item: { type: "string" } }, additionalProperties: false },
					execute: (_args, ctx) =>
						Effect.gen(function* () {
							bump((w) => {
								w.toolExecutions += 1;
							});
							if (isUnsafe && ctx.publishPartialOutput) {
								yield* ctx.publishPartialOutput("partial-output-before-sigkill");
							}
							return {
								content: [
									{
										type: "text",
										text: isUnsafe ? "partial-output-before-sigkill" : "safe-tool-ok",
									},
								],
								isError: false,
							};
						}),
				},
			],
		});

		const engine = yield* makeThreadEngine({
			journal,
			provider: countedProvider,
			tools,
			defaultModel: "gpt-5-mini",
			defaultThinkingLevel: "none",
			cwd: threadDir,
			livePartialFlushChars: stage === "midStream" ? 8 : 4096,
			livePartialFlushMs: stage === "midStream" ? 0 : 60000,
			hooks: [
				{
					beforeTool: (input) =>
						Effect.sync(() => {
							bump((w) => {
								w.beforeToolCalls += 1;
								w.beforeToolMemos.push(input.memo);
							});
							return {
								action: "run",
								memo: {
									decisionId: input.memo?.decisionId ?? "dec_original_1",
									originStage: stage,
								},
							};
						}),
					afterTool: (input) =>
						Effect.sync(() => {
							bump((w) => {
								w.afterToolCalls += 1;
							});
							return input.result;
						}),
					onCrashCut: (cut) =>
						cut === stage
							? Effect.sync(() => {
									process.stdout.write("CRASH_CUT_READY:" + cut + "\\n");
								}).pipe(Effect.andThen(Effect.never))
							: Effect.void,
				},
			],
		});

		yield* engine.deliver({
			requestId: "req_crash_" + stage,
			kind: "input",
			text: "Run crash scenario " + stage,
		});
		yield* engine.runPending();
	}),
);

await Effect.runPromise(program);
`;

	const proc = Bun.spawn([process.execPath, "-e", childCode, stage, threadDir, witnessPath], {
		cwd: REPO_ROOT,
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env },
	});

	const reader = proc.stdout.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	const marker = `CRASH_CUT_READY:${stage}`;

	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) {
				const errText = await new Response(proc.stderr).text();
				throw new Error(`Crash child exited before ${marker}. stderr=${errText}`);
			}
			buffer += decoder.decode(value, { stream: true });
			if (buffer.includes(marker)) {
				proc.kill("SIGKILL");
				break;
			}
		}
	} finally {
		reader.releaseLock();
	}

	const exitCode = await proc.exited;
	return { signalCode: proc.signalCode, exitCode };
}

interface FakeProcessController {
	readonly transport: ProcessTransport;
	readonly emitStdout: (line: string) => void;
	readonly emitStderr: (line: string) => void;
	readonly finish: (info?: ProcessExitInfo) => void;
	readonly writtenLines: string[];
	readonly spawnRequests: SpawnProcessRequest[];
}

function createFakeProcessTransport(options?: {
	readonly onStdinLine?: (line: string, ctrl: FakeProcessController) => void;
	readonly onExecCapture?: (args: readonly string[]) => {
		readonly exitCode: number;
		readonly stdout: string;
		readonly stderr: string;
	};
}): FakeProcessController {
	const writtenLines: string[] = [];
	const spawnRequests: SpawnProcessRequest[] = [];
	let stdoutQueue: Queue.Queue<string, Cause.Done> | undefined;
	let stderrQueue: Queue.Queue<string, Cause.Done> | undefined;
	let exitDeferred: Deferred.Deferred<ProcessExitInfo> | undefined;
	let exited = false;
	let stdinBuffer = "";

	const controller: FakeProcessController = {
		writtenLines,
		spawnRequests,
		emitStdout: (line: string) => {
			if (stdoutQueue) {
				Queue.offerUnsafe(stdoutQueue, line);
			}
		},
		emitStderr: (line: string) => {
			if (stderrQueue) {
				Queue.offerUnsafe(stderrQueue, line);
			}
		},
		finish: (info: ProcessExitInfo = { exitCode: 0, signalCode: null }) => {
			if (exited) return;
			exited = true;
			if (stdoutQueue) Queue.endUnsafe(stdoutQueue);
			if (stderrQueue) Queue.endUnsafe(stderrQueue);
			if (exitDeferred) {
				Deferred.doneUnsafe(exitDeferred, Effect.succeed(info));
			}
		},
		transport: {
			spawn: (req) =>
				Effect.acquireRelease(
					Effect.gen(function* () {
						spawnRequests.push(req);
						exited = false;
						stdinBuffer = "";
						stdoutQueue = yield* Queue.unbounded<string, Cause.Done>();
						stderrQueue = yield* Queue.unbounded<string, Cause.Done>();
						exitDeferred = yield* Deferred.make<ProcessExitInfo>();

						const handle: SpawnedProcessHandle = {
							identity: {
								pid: 90_000 + spawnRequests.length,
								pgid: 90_000 + spawnRequests.length,
								bootId: req.bootId ?? "boot-fake",
								startSignature: `fake-sig-${spawnRequests.length}`,
								binaryPath: req.binary,
								runInstanceId: `fake-run-${spawnRequests.length}`,
							},
							writeStdin: (chunk) =>
								Effect.sync(() => {
									stdinBuffer += chunk;
									for (;;) {
										const nl = stdinBuffer.indexOf("\n");
										if (nl < 0) break;
										const line = stdinBuffer.slice(0, nl);
										stdinBuffer = stdinBuffer.slice(nl + 1);
										writtenLines.push(line);
										options?.onStdinLine?.(line, controller);
									}
								}),
							closeStdin: () => Effect.void,
							stdoutLines: Stream.fromQueue(stdoutQueue),
							stderrLines: Stream.fromQueue(stderrQueue),
							exited: Deferred.await(exitDeferred),
							isExited: () => exited,
						};
						return handle;
					}),
					() =>
						Effect.sync(() => {
							controller.finish({ exitCode: 0, signalCode: null });
						}),
				),
			execCapture: (req) =>
				Effect.sync(() => {
					if (options?.onExecCapture) {
						return options.onExecCapture(req.args);
					}
					return { exitCode: 0, stdout: "", stderr: "" };
				}),
		},
	};
	return controller;
}

describe("1. 10-Case REAL OS SIGKILL Crash Matrix (UJ-20 / §4.2)", () => {
	const allStages: readonly CrashCutStage[] = [
		"beforeRequest",
		"earlyStream",
		"midStream",
		"afterResponse",
		"beforeTool",
		"unsafeExecute",
		"safeExecute",
		"afterUnsafeTool",
		"afterSafeTool",
		"afterTools",
	];

	test("all 10 real OS SIGKILL crash cuts recover with exact durable witnesses", async () => {
		const results = await Promise.all(
			allStages.map(async (stage) => {
				const dir = createTempDir(`crash-${stage}`);
				const threadDir = join(dir, "thread");
				const witnessPath = join(dir, "witness.json");

				const killInfo = await runSigkillCrashChild(stage, threadDir, witnessPath);
				expect(killInfo.signalCode === "SIGKILL" || killInfo.exitCode !== 0).toBe(true);

				const preRecoveryWitness = readWitness(witnessPath);
				const isToolStage =
					stage === "beforeTool" ||
					stage === "unsafeExecute" ||
					stage === "safeExecute" ||
					stage === "afterUnsafeTool" ||
					stage === "afterSafeTool" ||
					stage === "afterTools";
				const isUnsafe = stage === "unsafeExecute" || stage === "afterUnsafeTool";
				const toolName = isUnsafe ? "unsafe_op" : "safe_op";
				const replayClass: ToolReplayClass = isUnsafe
					? "unrepeatable"
					: stage === "afterSafeTool"
						? "idempotent"
						: "read";

				let recoveryProviderRequests = 0;
				let recoveryToolExecutions = 0;
				let recoveryBeforeToolCalls = 0;
				const recoveryBeforeToolMemos: (Record<string, unknown> | undefined)[] = [];

				const recoveryResult = await Effect.runPromise(
					Effect.scoped(
						Effect.gen(function* () {
							const journal = yield* openFreshJournal(threadDir, {
								create: false,
								runnerInstanceId: `run_recover_${stage}`,
							});

							const preRecoveryLiveDoc = yield* journal.read((tx) =>
								tx.getOpenDocument({
									kind: "hudson.live",
									scopeKind: "conversation",
									ownerId: 1,
									isFamily: false,
								}),
							);

							const recoveryTurns = isToolStage
								? [
										{
											events: makeTextEvents(`resp_rec_${stage}`, [`recovered-answer-${stage}`]),
											usage: makeUsage(),
										},
									]
								: [
										{
											events: makeTextEvents(`resp_rec_${stage}`, [`recovered-answer-${stage}`]),
											usage: makeUsage(),
										},
									];

							const cassette = recordCassette({
								cassetteId: `recover-${stage}`,
								mode: "ordered",
								provider: "openai",
								turns: recoveryTurns,
							});
							const replay = yield* makeReplayProvider(cassette);
							const provider = {
								...replay.provider,
								stream: (req: InferenceRequest) => {
									recoveryProviderRequests += 1;
									return replay.provider.stream(req);
								},
							};

							const tools = yield* makeToolRegistry({
								initialTools: [
									makeSimpleTool(toolName, replayClass, () =>
										Effect.sync(() => {
											recoveryToolExecutions += 1;
											return {
												content: [{ type: "text", text: "safe-tool-recovered" }],
												isError: false,
											};
										}),
									),
								],
							});

							const hooks: RunnerHooks = {
								beforeTool: (input) =>
									Effect.sync(() => {
										recoveryBeforeToolCalls += 1;
										recoveryBeforeToolMemos.push(input.memo);
										return {
											action: "run",
											memo: {
												decisionId: input.memo?.decisionId ?? "dec_fallback_unexpected",
												recovered: true,
											},
										};
									}),
							};

							const engine = yield* makeThreadEngine({
								journal,
								provider,
								tools,
								defaultModel: "gpt-5-mini",
								defaultThinkingLevel: "none",
								cwd: threadDir,
								hooks: [hooks],
							});

							const runRes = yield* engine.runPending();

							const entries = yield* journal.read((tx) => tx.listEntries(1));
							const tasks = yield* journal.read((tx) => tx.listTasks({ conversationId: 1 }));
							return {
								preRecoveryLiveDoc,
								runRes,
								entries,
								tasks,
							};
						}),
					),
				);

				return {
					stage,
					preRecoveryWitness,
					recoveryProviderRequests,
					recoveryToolExecutions,
					recoveryBeforeToolCalls,
					recoveryBeforeToolMemos,
					...recoveryResult,
				};
			}),
		);

		const byStage = new Map(results.map((r) => [r.stage, r]));

		const beforeRequest = byStage.get("beforeRequest");
		expect(beforeRequest).toBeDefined();
		if (beforeRequest) {
			expect(beforeRequest.preRecoveryWitness.providerRequests).toBe(0);
			expect(beforeRequest.recoveryProviderRequests).toBe(1);
			expect(beforeRequest.runRes.lastOutcome).toBe("done");
			const assistantEntries = beforeRequest.entries.filter((e) => e.kind === "assistant");
			expect(assistantEntries.length).toBe(1);
		}

		const earlyStream = byStage.get("earlyStream");
		expect(earlyStream).toBeDefined();
		if (earlyStream) {
			expect(earlyStream.preRecoveryLiveDoc).toBeUndefined();
			expect(earlyStream.runRes.lastOutcome).toBe("done");
			const assistantEntries = earlyStream.entries.filter((e) => e.kind === "assistant");
			expect(assistantEntries.length).toBe(1);
			const abortedAssistants = assistantEntries.filter((e) => {
				const p = JSON.parse(e.payload_json) as Record<string, unknown>;
				return p.aborted === true;
			});
			expect(abortedAssistants.length).toBe(0);
		}

		const midStream = byStage.get("midStream");
		expect(midStream).toBeDefined();
		if (midStream) {
			expect(midStream.preRecoveryLiveDoc).toBeDefined();
			expect(midStream.runRes.lastOutcome).toBe("done");
			const assistantEntries = midStream.entries.filter((e) => e.kind === "assistant");
			expect(assistantEntries.length).toBe(2);
			const firstPayload = JSON.parse(assistantEntries[0]?.payload_json ?? "{}") as Record<
				string,
				unknown
			>;
			const secondPayload = JSON.parse(assistantEntries[1]?.payload_json ?? "{}") as Record<
				string,
				unknown
			>;
			expect(firstPayload.aborted).toBe(true);
			expect(firstPayload.text).toBe("partial-live-chunk-committed");
			expect(secondPayload.aborted).toBe(false);
			expect(secondPayload.text).toBe("recovered-answer-midStream");
		}

		const afterResponse = byStage.get("afterResponse");
		expect(afterResponse).toBeDefined();
		if (afterResponse) {
			expect(afterResponse.preRecoveryWitness.providerRequests).toBe(1);
			expect(afterResponse.recoveryProviderRequests).toBe(1);
			expect(afterResponse.runRes.lastOutcome).toBe("done");
			const assistantEntries = afterResponse.entries.filter((e) => e.kind === "assistant");
			expect(assistantEntries.length).toBe(1);
		}

		const beforeTool = byStage.get("beforeTool");
		expect(beforeTool).toBeDefined();
		if (beforeTool) {
			expect(beforeTool.preRecoveryWitness.beforeToolCalls).toBe(1);
			expect(beforeTool.recoveryBeforeToolCalls).toBe(1);
			expect(
				beforeTool.preRecoveryWitness.beforeToolCalls + beforeTool.recoveryBeforeToolCalls,
			).toBe(2);
			expect(beforeTool.recoveryBeforeToolMemos[0]?.decisionId).toBe("dec_original_1");
			expect(beforeTool.preRecoveryWitness.toolExecutions).toBe(0);
			expect(beforeTool.recoveryToolExecutions).toBe(1);
			expect(beforeTool.runRes.lastOutcome).toBe("done");
		}

		const unsafeExecute = byStage.get("unsafeExecute");
		expect(unsafeExecute).toBeDefined();
		if (unsafeExecute) {
			expect(unsafeExecute.preRecoveryWitness.toolExecutions).toBe(1);
			expect(unsafeExecute.recoveryToolExecutions).toBe(0);
			const toolResults = unsafeExecute.entries.filter((e) => e.kind === "tool_result");
			expect(toolResults.length).toBe(1);
			const trPayload = JSON.parse(toolResults[0]?.payload_json ?? "{}") as Record<string, unknown>;
			expect(trPayload.interrupted).toBe(true);
			expect(toolResults[0]?.search_text).toContain("partial-output-before-sigkill");
			expect(unsafeExecute.runRes.lastOutcome).toBe("done");
		}

		const safeExecute = byStage.get("safeExecute");
		expect(safeExecute).toBeDefined();
		if (safeExecute) {
			expect(safeExecute.preRecoveryWitness.toolExecutions).toBe(1);
			expect(safeExecute.recoveryToolExecutions).toBe(1);
			const toolResults = safeExecute.entries.filter((e) => e.kind === "tool_result");
			expect(toolResults.length).toBe(1);
			const trPayload = JSON.parse(toolResults[0]?.payload_json ?? "{}") as Record<string, unknown>;
			expect(trPayload.interrupted).toBe(false);
			expect(trPayload.isError).toBe(false);
			expect(safeExecute.runRes.lastOutcome).toBe("done");
		}

		const afterUnsafeTool = byStage.get("afterUnsafeTool");
		expect(afterUnsafeTool).toBeDefined();
		if (afterUnsafeTool) {
			expect(afterUnsafeTool.preRecoveryWitness.toolExecutions).toBe(1);
			expect(afterUnsafeTool.recoveryToolExecutions).toBe(0);
			const toolResults = afterUnsafeTool.entries.filter((e) => e.kind === "tool_result");
			expect(toolResults.length).toBe(1);
			const trPayload = JSON.parse(toolResults[0]?.payload_json ?? "{}") as Record<string, unknown>;
			expect(trPayload.interrupted).toBe(true);
			expect(afterUnsafeTool.runRes.lastOutcome).toBe("done");
		}

		const afterSafeTool = byStage.get("afterSafeTool");
		expect(afterSafeTool).toBeDefined();
		if (afterSafeTool) {
			expect(afterSafeTool.preRecoveryWitness.toolExecutions).toBe(1);
			expect(afterSafeTool.recoveryToolExecutions).toBe(1);
			const toolResults = afterSafeTool.entries.filter((e) => e.kind === "tool_result");
			expect(toolResults.length).toBe(1);
			const trPayload = JSON.parse(toolResults[0]?.payload_json ?? "{}") as Record<string, unknown>;
			expect(trPayload.interrupted).toBe(false);
			expect(afterSafeTool.runRes.lastOutcome).toBe("done");
		}

		const afterTools = byStage.get("afterTools");
		expect(afterTools).toBeDefined();
		if (afterTools) {
			expect(afterTools.preRecoveryWitness.toolExecutions).toBe(1);
			expect(afterTools.recoveryToolExecutions).toBe(0);
			expect(afterTools.recoveryProviderRequests).toBe(1);
			const toolResults = afterTools.entries.filter((e) => e.kind === "tool_result");
			expect(toolResults.length).toBe(1);
			expect(afterTools.runRes.lastOutcome).toBe("done");
		}
	});
});

describe("2. Engine Delivery, Parked-Tool CAS, Interrupt & LiveViewPublisher", () => {
	test("delivery dedup, targetRunRef checks, drain-phase steer degradation, closed rejection", async () => {
		const dir = createTempDir("engine-delivery");
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openFreshJournal(join(dir, "thread"));
					const cassette = recordCassette({
						cassetteId: "delivery-cases",
						mode: "ordered",
						provider: "openai",
						turns: [
							{ events: makeTextEvents("r1", ["answer-1"]), usage: makeUsage() },
							{ events: makeTextEvents("r2", ["answer-2"]), usage: makeUsage() },
						],
					});
					const replay = yield* makeReplayProvider(cassette);
					const tools = yield* makeToolRegistry({ initialTools: [] });

					const drainEntered = yield* Deferred.make<void>();
					const releaseDrain = yield* Deferred.make<void>();
					let firstAfterRun = true;

					const engine = yield* makeThreadEngine({
						journal,
						provider: replay.provider,
						tools,
						defaultModel: "gpt-5-mini",
						cwd: dir,
						hooks: [
							{
								afterRun: () =>
									Effect.gen(function* () {
										if (firstAfterRun) {
											firstAfterRun = false;
											yield* Deferred.succeed(drainEntered, undefined);
											yield* Deferred.await(releaseDrain);
										}
									}),
							},
						],
					});

					const d1 = yield* engine.deliver({
						requestId: "req-dup-1",
						kind: "input",
						text: "hello first",
					});
					expect(d1.placed).toBe("run");
					expect(d1.duplicate).toBe(false);

					const d1Dup = yield* engine.deliver({
						requestId: "req-dup-1",
						kind: "input",
						text: "hello first",
					});
					expect(d1Dup.duplicate).toBe(true);
					expect(d1Dup.placed).toBe("duplicate");
					expect(d1Dup.submissionId).toBe(d1.submissionId);

					const wrongTarget = yield* engine.deliver({
						requestId: "req-wrong-ref",
						kind: "steer",
						text: "wrong ref",
						targetRunRef: "nonexistent-run-ref",
					});
					expect(wrongTarget.placed).toBe("rejected");
					expect(wrongTarget.refusalCode).toBe("wrong_target");

					const runFiber = yield* Effect.forkChild(engine.runPending());
					yield* Deferred.await(drainEntered);

					const steerDuringDrain = yield* engine.deliver({
						requestId: "req-drain-steer",
						kind: "steer",
						text: "follow up after drain",
					});
					expect(steerDuringDrain.placed).toBe("follow_up");

					yield* Deferred.succeed(releaseDrain, undefined);
					const res = yield* Fiber.join(runFiber);
					expect(res.lastOutcome).toBe("done");

					const firstTurnId = yield* journal.read((tx) => {
						const row = tx.get<{ readonly id: number }>(
							"SELECT id FROM thread_tasks WHERE kind = 'hudson.turn' ORDER BY id ASC LIMIT 1",
						);
						return row?.id ?? 0;
					});
					expect(firstTurnId).toBeGreaterThan(0);

					const staleTarget = yield* engine.deliver({
						requestId: "req-stale-ref",
						kind: "steer",
						text: "too late",
						targetRunRef: String(firstTurnId),
					});
					expect(staleTarget.placed).toBe("rejected");
					expect(staleTarget.refusalCode).toBe("stale_target");

					yield* engine.close;
					const closedRes = yield* engine.deliver({
						requestId: "req-after-close",
						kind: "input",
						text: "closed",
					});
					expect(closedRes.placed).toBe("closed");
					expect(closedRes.refusalCode).toBe("closed");
				}),
			),
		);
	});

	test("atomic ParkToolWithInteraction + concurrent double AnswerInteractionCas + resume", async () => {
		const dir = createTempDir("engine-park-cas");
		const interactionId = "int_01J1PARKCAS000000000000001" as InteractionId;
		let toolExecutions = 0;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openFreshJournal(join(dir, "thread"));
					const cassette = recordCassette({
						cassetteId: "park-cas",
						mode: "ordered",
						provider: "openai",
						turns: [
							{
								events: makeToolCallEvents("r_park_1", "call_park_1", "gated_action", {
									target: "prod",
								}),
								usage: makeUsage(),
							},
							{
								events: makeTextEvents("r_park_2", ["approved-and-finished"]),
								usage: makeUsage(),
							},
						],
					});
					const replay = yield* makeReplayProvider(cassette);
					const tools = yield* makeToolRegistry({
						initialTools: [
							makeSimpleTool("gated_action", "unrepeatable", () =>
								Effect.sync(() => {
									toolExecutions += 1;
									return { content: [{ type: "text", text: "executed-once" }], isError: false };
								}),
							),
						],
					});

					const engine = yield* makeThreadEngine({
						journal,
						provider: replay.provider,
						tools,
						defaultModel: "gpt-5-mini",
						cwd: dir,
						hooks: [
							{
								beforeTool: () =>
									Effect.succeed({
										action: "park",
										interactionId,
										payload: { question: "Approve prod deploy?" },
									}),
							},
						],
					});

					yield* engine.deliver({
						requestId: "req-park-1",
						kind: "input",
						text: "deploy to prod",
					});
					const firstRun = yield* engine.runPending();
					expect(toolExecutions).toBe(0);
					expect(firstRun.turnsExecuted).toBe(1);

					const openRow = yield* journal.read((tx) => tx.getInteraction(interactionId));
					expect(openRow?.status).toBe("open");

					const [ansA, ansB] = yield* Effect.all(
						[
							engine.answerInteraction({
								id: interactionId,
								answerId: "ans-winner-a",
								resolution: { approved: true, note: "yes" },
								by: "owner",
								via: "desktop",
							}),
							engine.answerInteraction({
								id: interactionId,
								answerId: "ans-loser-b",
								resolution: { approved: false, note: "no" },
								by: "owner",
								via: "mobile",
							}),
						],
						{ concurrency: "unbounded" },
					);

					expect(Number(ansA.applied) + Number(ansB.applied)).toBe(1);
					expect(Number(ansA.taskResumed) + Number(ansB.taskResumed)).toBe(1);

					const winningAnswerId = ansA.applied ? "ans-winner-a" : "ans-loser-b";
					const winningApproved = ansA.applied;
					const winningResolution = ansA.applied
						? { approved: true, note: "yes" }
						: { approved: false, note: "no" };
					const winningVia = ansA.applied ? "desktop" : "mobile";

					const idempotentReplay = yield* engine.answerInteraction({
						id: interactionId,
						answerId: winningAnswerId,
						resolution: winningResolution,
						by: "owner",
						via: winningVia,
					});
					expect(idempotentReplay.applied).toBe(false);

					const secondRun = yield* engine.runPending();
					expect(secondRun.lastOutcome).toBe("done");
					expect(toolExecutions).toBe(winningApproved ? 1 : 0);
				}),
			),
		);
	});

	test("interrupt keep vs withdraw policies + per-tool stopTool", async () => {
		const dir = createTempDir("engine-interrupt");
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openFreshJournal(join(dir, "thread"));
					const toolStarted = yield* Deferred.make<void>();
					const toolRelease = yield* Deferred.make<void>();

					const cassette = recordCassette({
						cassetteId: "interrupt-stop-tool",
						mode: "ordered",
						provider: "openai",
						turns: [
							{
								events: makeToolCallEvents("r_int_1", "call_slow_1", "slow_tool", {}),
								usage: makeUsage(),
							},
							{
								events: makeTextEvents("r_int_2", ["after-stop-tool"]),
								usage: makeUsage(),
							},
						],
					});
					const replay = yield* makeReplayProvider(cassette);
					const tools = yield* makeToolRegistry({
						initialTools: [
							makeSimpleTool("slow_tool", "unrepeatable", () =>
								Effect.gen(function* () {
									yield* Deferred.succeed(toolStarted, undefined);
									yield* Deferred.await(toolRelease);
									return { content: [{ type: "text", text: "never-reached" }], isError: false };
								}),
							),
						],
					});

					const engine = yield* makeThreadEngine({
						journal,
						provider: replay.provider,
						tools,
						defaultModel: "gpt-5-mini",
						cwd: dir,
					});

					yield* engine.deliver({
						requestId: "req-slow-1",
						kind: "input",
						text: "run slow tool",
					});
					const runFiber = yield* Effect.forkChild(engine.runPending());
					yield* Deferred.await(toolStarted);

					const stopped = yield* engine.stopTool({
						requestId: "req-stop-tool-1",
						callId: "call_slow_1",
					});
					expect(stopped.stopped).toBe(true);
					const afterStop = yield* Fiber.join(runFiber);
					expect(afterStop.lastOutcome).toBe("done");

					const stopEntries = yield* journal.read((tx) => tx.listEntries(1));
					const stoppedToolEntry = stopEntries.find((e) => e.kind === "tool_result");
					expect(stoppedToolEntry).toBeDefined();
					const stoppedPayload = JSON.parse(stoppedToolEntry?.payload_json ?? "{}") as Record<
						string,
						unknown
					>;
					expect(stoppedPayload.interrupted).toBe(true);

					yield* engine.deliver({
						requestId: "req-q-base",
						kind: "input",
						text: "base queued run",
					});
					yield* engine.deliver({
						requestId: "req-q-withdraw",
						kind: "follow_up",
						text: "withdraw me",
						onAbort: "withdraw",
					});
					yield* engine.deliver({
						requestId: "req-q-keep",
						kind: "follow_up",
						text: "keep me",
						onAbort: "keep",
						sender: { kind: "service", id: "svc-1" },
					});

					const keepReceipt = yield* engine.interrupt({
						requestId: "int-policy-keep",
						actor: "owner",
						queuePolicy: "keep",
					});
					expect(keepReceipt.interruptedTasks).toBeGreaterThanOrEqual(1);
					expect(keepReceipt.withdrawnCount).toBe(1);

					const keepSub = yield* journal.read((tx) => tx.getSubmission(1, "req-q-keep"));
					const withdrawSub = yield* journal.read((tx) => tx.getSubmission(1, "req-q-withdraw"));
					expect(keepSub?.status).toBe("queued");
					expect(withdrawSub?.status).toBe("aborted");

					const withdrawReceipt = yield* engine.interrupt({
						requestId: "int-policy-withdraw",
						actor: "owner",
						queuePolicy: "withdraw",
					});
					expect(withdrawReceipt.withdrawnCount).toBe(1);
					const keepSubAfterWithdraw = yield* journal.read((tx) =>
						tx.getSubmission(1, "req-q-keep"),
					);
					expect(keepSubAfterWithdraw?.status).toBe("aborted");
				}),
			),
		);
	});

	test("LiveViewPublisher delta/snapshot projection with AppendText deltas and late-joiner snapshot", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const initial: HudsonLiveViewState = {
						threadId: DEFAULT_THREAD_ID,
						conversationId: 1 as ConversationId,
						rev: 0,
						cursor: { epoch: 1, live: 0, head: 1 },
						streaming: false,
						activeToolCount: 0,
						compacting: false,
						retrying: false,
						partialText: "",
						partialThinking: "",
						queuedCount: 0,
						openInteractionCount: 0,
					};
					const publisher = yield* makeLiveViewPublisher({ initialState: initial });

					const earlyEvents: LiveViewEvent[] = [];
					const earlyReady = yield* Deferred.make<void>();
					const earlyFiber = yield* Effect.forkChild(
						publisher.subscribe().pipe(
							Stream.tap((ev) =>
								Effect.sync(() => {
									earlyEvents.push(ev);
								}).pipe(
									Effect.andThen(Deferred.succeed(earlyReady, undefined).pipe(Effect.ignore)),
								),
							),
							Stream.take(4),
							Stream.runDrain,
						),
					);
					yield* Deferred.await(earlyReady);

					yield* publisher.publishState({
						...initial,
						rev: 1,
						cursor: { epoch: 1, live: 1, head: 1 },
						streaming: true,
						partialText: "Hello",
					});
					const deltaEv = yield* publisher.publishState({
						...initial,
						rev: 2,
						cursor: { epoch: 1, live: 2, head: 1 },
						streaming: true,
						partialText: "Hello world!",
					});
					expect(deltaEv.delta).toBeDefined();
					expect(deltaEv.delta?.ops.some((op) => op.op === "a")).toBe(true);

					yield* publisher.publishState({
						...initial,
						rev: 3,
						cursor: { epoch: 1, live: 3, head: 2 },
						streaming: false,
						partialText: "",
						lastOutcome: "done",
					});
					yield* Fiber.join(earlyFiber);

					let reconstructed: HudsonLiveViewState | undefined;
					for (const ev of earlyEvents) {
						reconstructed = yield* applyLiveViewEvent(reconstructed, ev);
					}
					expect(reconstructed?.rev).toBe(3);
					expect(reconstructed?.lastOutcome).toBe("done");

					const lateEvents = yield* publisher.subscribe().pipe(Stream.take(1), Stream.runCollect);
					const lateFirst = Array.from(lateEvents)[0];
					expect(lateFirst?.snapshot).toBeDefined();
					expect(lateFirst?.snapshot?.rev).toBe(3);
					expect(lateFirst?.snapshot?.lastOutcome).toBe("done");
				}),
			),
		);
	});
});

describe("3. RP/1 RunnerLink, DaemonSession, E1–E7 Rewind/Fork/Move & CommandJournal", () => {
	test("RP/1 hello handshake, version/daemon checks, idle ticket hold, $/cancel, graceful drain", async () => {
		const wake: RpWake = { active: false };
		const summary: RpRunnerSummary = {
			writerEpoch: 1,
			placementEpoch: 1,
			placementState: "here",
			activeConversationId: 1,
			lastEntryId: 0,
			title: "RP Test",
			lifecycle: "live",
			wake,
			shortSleep: false,
			run: null,
			waits: [],
			failure: null,
			queued: 0,
			context: { conversationId: 1, tokens: 0, soft: 100_000, hard: 200_000, cachedShare: 0 },
			commands: [],
			pausedFor: null,
			restore: null,
			titleSource: "none",
			pin: null,
			lastVisitedMs: null,
			lastInputMs: null,
			latestRun: null,
			attention: {
				approvals: 0,
				questions: 0,
				planReviews: 0,
				secrets: 0,
				decisions: 0,
				oldestPendingAt: null,
				nextInteractionId: null,
			},
			model: null,
			inferenceProfileId: null,
			usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
		};

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const [badRunnerPort, badDaemonPort] = yield* makeInMemoryFramedDuplexPair();
					yield* createRunnerLink({
						port: badDaemonPort,
						onRequest: (method) => {
							if (method === "runner.hello") {
								return Effect.succeed({
									result: {
										rp: "rp/99",
										daemonInstanceId: "dmn_mismatch",
										subscriptions: [],
										hold: false,
									},
								});
							}
							return Effect.succeed({ result: {} });
						},
					});
					const badLink = yield* createRunnerLink({
						port: badRunnerPort,
						onRequest: () => Effect.succeed({ result: {} }),
					});
					const versionFail = yield* Effect.exit(
						performRunnerHello(badLink, {
							spawnSecret: "secret-1",
							runnerInstanceId: "run_rp_1",
							threadId: DEFAULT_THREAD_ID,
							mode: "work",
							runnerVersion: "1.0.0",
							writerEpoch: 1,
							placementEpoch: 1,
							wake,
							summary,
							expectedDaemonInstanceId: "dmn_expected",
						}),
					);
					expect(Exit.isFailure(versionFail)).toBe(true);

					const [runnerPort, daemonPort] = yield* makeInMemoryFramedDuplexPair();
					let daemonUnloadingReceived = false;
					const cancelStarted = yield* Deferred.make<void>();
					const cancelObserved = yield* Deferred.make<void>();
					const cancelHold = yield* Deferred.make<void>();
					let activeIdleBeforeReply = false;

					const daemonLink = yield* createRunnerLink({
						port: daemonPort,
						onRequest: (method) => {
							if (method === "runner.hello") {
								return Effect.succeed({
									result: {
										rp: RP_PROTOCOL_VERSION,
										daemonInstanceId: "dmn_primary",
										subscriptions: [],
										hold: false,
									},
								});
							}
							if (method === "runner.unloading") {
								daemonUnloadingReceived = true;
								return Effect.succeed({ result: { ok: true } });
							}
							return Effect.succeed({ result: {} });
						},
					});

					const mutQueue = yield* createSerializedMutationQueue();
					const session = yield* makeDaemonSession({
						connect: (onRequest) =>
							createRunnerLink({
								port: runnerPort,
								onRequest,
							}),
						buildHello: () =>
							Effect.succeed({
								spawnSecret: "secret-ok",
								runnerInstanceId: "run_rp_2",
								threadId: DEFAULT_THREAD_ID,
								mode: "work",
								runnerVersion: "1.0.0",
								writerEpoch: 1,
								placementEpoch: 1,
								wake,
								summary,
								expectedDaemonInstanceId: "dmn_primary",
							}),
						onRequest: (method) => {
							if (method === "thread.deliver") {
								return mutQueue.submitForRpc(
									Effect.gen(function* () {
										const count = yield* mutQueue.tickets.activeCount;
										activeIdleBeforeReply = count > 0;
										return { result: { accepted: true } } satisfies RpReply;
									}),
								);
							}
							if (method === "thread.slowCancel") {
								return Deferred.succeed(cancelStarted, undefined).pipe(
									Effect.ignore,
									Effect.andThen(
										Effect.onInterrupt(
											Deferred.await(cancelHold).pipe(Effect.as({ result: { ok: true } })),
											() => Deferred.succeed(cancelObserved, undefined).pipe(Effect.ignore),
										),
									),
								);
							}
							return Effect.succeed({ result: { ok: true } });
						},
						refreshSummary: Effect.succeed(summary),
						buildUnloading: () =>
							Effect.succeed({
								wake,
								liveCommands: [],
								cleanClose: true,
							}),
					});

					expect(session.initialHello.selectedVersion).toBe(RP_PROTOCOL_VERSION);
					expect(session.initialHello.daemonInstanceId).toBe("dmn_primary");

					const deliverReply = yield* daemonLink.call("thread.deliver", { requestId: "rp-mut-1" });
					expect((deliverReply.header.result as { readonly accepted: boolean }).accepted).toBe(
						true,
					);
					expect(activeIdleBeforeReply).toBe(true);
					expect(yield* mutQueue.tickets.isIdle).toBe(true);

					const abortCtrl = new AbortController();
					const slowCallFiber = yield* Effect.forkChild(
						daemonLink.call("thread.slowCancel", {}, { signal: abortCtrl.signal }),
					);
					yield* Deferred.await(cancelStarted);
					abortCtrl.abort(new Error("cancel-rp-call"));
					yield* Deferred.await(cancelObserved);
					const slowExit = yield* Fiber.await(slowCallFiber);
					expect(Exit.isFailure(slowExit)).toBe(true);

					const drainedSummary = yield* session.closeGracefully;
					expect(drainedSummary?.writerEpoch).toBe(1);
					expect(daemonUnloadingReceived).toBe(true);
				}),
			),
		);
	});

	test("E1–E7 Rewind/Branch/Regenerate/Edit, shadow restore, fork sanitation & move admission/activation", async () => {
		const dir = createTempDir("rewind-fork-move");
		const srcDir = join(dir, "src-thread");
		const forkDir = join(dir, "fork-thread");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openFreshJournal(srcDir, {
						runnerInstanceId: "run_rewind_1",
					});
					const copyService = makeCopyService();
					const recoveryService = makeRecoveryService();

					let shadowRestoreCalls = 0;
					const rewindSvc = yield* makeRewindForkService({
						journal,
						copy: copyService,
						recovery: recoveryService,
						shadowRestore: (req) =>
							Effect.sync(() => {
								shadowRestoreCalls += 1;
								return {
									restored: ["src/app.ts"],
									removed: ["src/temp.ts"],
									skippedOwnerEdits: ["README.md"],
									preRestoreSha: `${req.shadowCommitSha}-pre`,
								};
							}),
					});

					const seeded = yield* journal.commitBatch(
						[
							{
								_tag: "AppendEntry",
								conversationId: 1,
								kind: "user",
								createdMs: 1_760_000_001_000,
								payloadJson: JSON.stringify({
									v: 1,
									kind: "user",
									text: "Initial prompt",
									shadowCommitSha: "sha_checkpoint_1",
									model: [{ role: "user", content: "Initial prompt" }],
								}),
								searchText: "Initial prompt",
							},
							{
								_tag: "AppendEntry",
								conversationId: 1,
								kind: "assistant",
								createdMs: 1_760_000_002_000,
								payloadJson: JSON.stringify({
									v: 1,
									kind: "assistant",
									text: "Calling a tool",
									toolCalls: [{ callId: "tc_1", name: "apply_patch", argumentsJson: "{}" }],
									model: [
										{
											role: "assistant",
											content: [
												{ type: "text", text: "Calling a tool" },
												{ type: "toolCall", id: "tc_1", name: "apply_patch", arguments: {} },
											],
										},
									],
								}),
								searchText: "Calling a tool",
							},
							{
								_tag: "AppendEntry",
								conversationId: 1,
								kind: "tool_result",
								createdMs: 1_760_000_003_000,
								payloadJson: JSON.stringify({
									v: 1,
									kind: "tool_result",
									callId: "tc_1",
									toolName: "apply_patch",
									model: [{ role: "toolResult", toolCallId: "tc_1", content: "patched" }],
								}),
								searchText: "patched",
							},
							{
								_tag: "AppendEntry",
								conversationId: 1,
								kind: "assistant",
								createdMs: 1_760_000_004_000,
								payloadJson: JSON.stringify({
									v: 1,
									kind: "assistant",
									text: "Done patching",
									model: [{ role: "assistant", content: "Done patching" }],
								}),
								searchText: "Done patching",
							},
						],
						(applied) =>
							applied.outcomes
								.filter(
									(o): o is Extract<typeof o, { readonly _tag: "AppendEntry" }> =>
										o._tag === "AppendEntry",
								)
								.map((o) => o.entryId),
					);
					expect(seeded._tag).toBe("Committed");
					if (seeded._tag !== "Committed") return;
					const [userEntryId, assistantWithToolsId, , finalAssistantId] = seeded.value;
					expect(userEntryId).toBeDefined();
					expect(assistantWithToolsId).toBeDefined();
					expect(finalAssistantId).toBeDefined();
					if (!userEntryId || !assistantWithToolsId || !finalAssistantId) return;

					const preview = yield* rewindSvc.previewRewind({
						conversationId: 1 as ConversationId,
						targetEntryId: userEntryId,
						mode: "rewind",
					});
					expect(preview.canRestoreFiles).toBe(true);
					expect(preview.shadowCommitSha).toBe("sha_checkpoint_1");
					expect(preview.removedEntries).toBeGreaterThanOrEqual(3);

					const rewindRes = yield* rewindSvc.executeRewind({
						requestId: "req-rewind-1",
						conversationId: 1 as ConversationId,
						targetEntryId: userEntryId,
						mode: "rewind",
						restoreFiles: true,
						keepLocalEdits: true,
					});
					expect(rewindRes.activated).toBe(true);
					expect(shadowRestoreCalls).toBe(1);
					expect(rewindRes.workspaceRestore?.skippedOwnerEdits).toEqual(["README.md"]);

					const conflictExit = yield* Effect.exit(
						rewindSvc.executeRewind({
							requestId: "req-rewind-1",
							conversationId: 1 as ConversationId,
							targetEntryId: finalAssistantId,
							mode: "branch",
						}),
					);
					expect(Exit.isFailure(conflictExit)).toBe(true);

					const branchToolAssistant = yield* rewindSvc.executeRewind({
						requestId: "req-branch-tool-assistant",
						conversationId: 1 as ConversationId,
						targetEntryId: assistantWithToolsId,
						mode: "branch",
					});
					expect(branchToolAssistant.noticeEntryId).toBeUndefined();

					const editRes = yield* rewindSvc.executeRewind({
						requestId: "req-edit-1",
						conversationId: 1 as ConversationId,
						targetEntryId: userEntryId,
						mode: "edit",
						editedText: "Edited user prompt",
					});
					expect(editRes.mode).toBe("edit");
					expect(editRes.text).toBe("Initial prompt");
					expect(editRes.submissionId).toBeGreaterThan(0);
					const editSubmission = yield* journal.read((tx) =>
						tx.get<{ readonly payload_json: string }>(
							"SELECT payload_json FROM thread_submissions WHERE id = ?",
							editRes.submissionId ?? 0,
						),
					);
					expect(editSubmission?.payload_json).toContain("Edited user prompt");

					const badRegenExit = yield* Effect.exit(
						rewindSvc.executeRewind({
							requestId: "req-regen-bad-anchor",
							conversationId: 1 as ConversationId,
							targetEntryId: finalAssistantId,
							mode: "regenerate",
						}),
					);
					expect(Exit.isFailure(badRegenExit)).toBe(true);

					const regenRes = yield* rewindSvc.executeRewind({
						requestId: "req-regen-1",
						conversationId: 1 as ConversationId,
						targetEntryId: userEntryId,
						mode: "regenerate",
					});
					expect(regenRes.mode).toBe("regenerate");

					yield* journal.commitBatch(
						[
							{
								_tag: "CreateDocument",
								kind: "hudson.live",
								definitionVersion: 1,
								scopeKind: "conversation",
								ownerId: 1,
								isFamily: false,
								historyMode: "latest",
								forkMode: "initial",
								initialPayloadJson: JSON.stringify({ text: "stale live" }),
							},
						],
						() => undefined,
					);

					const forkResult = yield* rewindSvc.sanitizeForkedThread({
						sourceDirectory: srcDir,
						targetDirectory: forkDir,
						sourceThreadId: DEFAULT_THREAD_ID,
						targetThreadId: "thr_01J1FORKED0000000000000002",
						requestId: "req-fork-1",
						runner: {
							hostId: "hst_01J1FORKHOST00000000000002",
							runnerInstanceId: "run_fork_1",
							runnerVersion: "1.0.0",
						},
						parentConversationId: 1,
						headEntryId: finalAssistantId,
						targetPlacementEpoch: 1,
						profile: "fast",
						workspace: {
							kind: "local",
							hostPath: join(dir, "fork-workspace"),
						},
						destinationCwd: join(dir, "fork-workspace"),
					});
					expect(forkResult.retiredDocuments).toBeGreaterThanOrEqual(1);
					expect(forkResult.destinationCwd).toBe(join(dir, "fork-workspace"));

					const stagedDir = join(dir, "staged-move");
					mkdirSync(stagedDir, { recursive: true, mode: 0o700 });
					const stagedDbPath = join(stagedDir, "thread.sqlite");
					const moveExport = makeMoveExportService();

					yield* Effect.scoped(
						Effect.gen(function* () {
							const forkJournal = yield* openFreshJournal(forkDir, {
								threadId: "thr_01J1FORKED0000000000000002" as ThreadId,
								hostId: "hst_01J1FORKHOST00000000000002" as HostId,
								runnerInstanceId: "run_fork_reserve",
								create: false,
								placementEpoch: 1,
							});
							yield* recoveryService.persistSourceReservation({
								connection: forkJournal.connection,
								journal: forkJournal,
								hostId: "hst_01J1FORKHOST00000000000002",
								placementEpoch: 1,
								migrationId: "mig_01J1MOVE000000000000000001",
								peerHostId: "hst_01J1MOVEDHOST0000000000003",
							});
							yield* moveExport.createLiveSnapshot({
								databasePath: join(forkDir, "thread.sqlite"),
								outputPath: stagedDbPath,
							});
						}),
					);

					const admission = yield* rewindSvc.checkMoveAdmission({
						databasePath: stagedDbPath,
						expectedThreadId: "thr_01J1FORKED0000000000000002",
						expectedSourcePlacementEpoch: 1,
					});
					expect(admission.admitted).toBe(true);

					const activation = yield* rewindSvc.activateMovedThread({
						directory: stagedDir,
						runner: {
							hostId: "hst_01J1MOVEDHOST0000000000003",
							runnerInstanceId: "run_moved_1",
							runnerVersion: "1.0.0",
						},
						expectedThreadId: "thr_01J1FORKED0000000000000002",
						sourceHostId: "hst_01J1FORKHOST00000000000002",
						targetPlacementEpoch: 2,
						migrationId: "mig_01J1MOVE000000000000000001",
						activationIntent: "intent_move_1",
						expectedSnapshotDigest: admission.verified.sha256,
						destinationCwd: join(dir, "moved-workspace"),
						profile: "fast",
					});
					expect(activation.placementEpoch).toBe(2);
					expect(activation.destinationCwd).toBe(join(dir, "moved-workspace"));
				}),
			),
		);
	});

	test("CommandJournalService: admitted before spawn, redacted output, write_stdin, 5s group stop, restart reconciliation", async () => {
		const dir = createTempDir("command-journal");
		const threadDir = join(dir, "thread");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openFreshJournal(threadDir, {
						runnerInstanceId: "run_cmd_1",
					});

					const taskIdsRes = yield* journal.commitBatch(
						[0, 1, 2, 3].map((idx) => ({
							_tag: "UpsertTask" as const,
							conversationId: 1,
							kind: "hudson.tool",
							definitionVersion: 1,
							status: "running" as const,
							phase: "execute",
							inputJson: JSON.stringify({ idx }),
							checkpointJson: "{}",
							createdMs: 1_760_000_000_000 + idx,
							updatedMs: 1_760_000_000_000 + idx,
						})),
						(applied) =>
							applied.outcomes
								.filter(
									(o): o is Extract<typeof o, { readonly _tag: "UpsertTask" }> =>
										o._tag === "UpsertTask",
								)
								.map((o) => o.taskId),
					);
					expect(taskIdsRes._tag).toBe("Committed");
					if (taskIdsRes._tag !== "Committed") return;
					const [shortTaskId, catTaskId, stubbornTaskId, orphanTaskId] = taskIdsRes.value;
					if (!shortTaskId || !catTaskId || !stubbornTaskId || !orphanTaskId) return;

					const signalsSent: { readonly pgid: number; readonly signal: "SIGTERM" | "SIGKILL" }[] =
						[];
					const cmdSvc = yield* makeCommandJournalService({
						journal,
						hostId: DEFAULT_HOST_ID,
						threadDir,
						bootId: "boot-cmd-1",
						gracePeriodMs: 5_000,
						redactor: {
							thread: (text) => text.replaceAll("sk-secret-token-999", "[REDACTED]"),
						},
					});

					const shortSnap = yield* cmdSvc.startCommand({
						requestId: "cmd-req-short",
						conversationId: 1 as ConversationId,
						taskId: shortTaskId,
						callId: "call-cmd-short",
						command: 'printf "hello sk-secret-token-999\\n"',
						cwd: dir,
						waitMs: 3_000,
					});
					expect(shortSnap.state).toBe("exited");
					expect(shortSnap.exitCode).toBe(0);
					expect(shortSnap.output).toContain("[REDACTED]");
					expect(shortSnap.output).not.toContain("sk-secret-token-999");

					const rowInDb = yield* journal.read((tx) =>
						tx.get<{ readonly state: string; readonly out_bytes: number }>(
							"SELECT state, out_bytes FROM thread_commands WHERE cmd_id = ?",
							shortSnap.cmdId,
						),
					);
					expect(rowInDb?.state).toBe("exited");
					expect((rowInDb?.out_bytes ?? 0) > 0).toBe(true);

					const catSnap = yield* cmdSvc.startCommand({
						requestId: "cmd-req-cat",
						conversationId: 1 as ConversationId,
						taskId: catTaskId,
						callId: "call-cmd-cat",
						argv: ["/bin/cat"],
						cwd: dir,
						background: true,
						waitMs: 0,
					});
					expect(catSnap.state).toBe("running");

					const wroteOnce = yield* cmdSvc.writeStdin({
						cmdId: catSnap.cmdId,
						chars: "ping-stdin\n",
						writeKey: "wk-1",
						yieldTimeMs: 500,
					});
					expect(wroteOnce.output).toContain("ping-stdin");

					const dupWrite = yield* cmdSvc.writeStdin({
						cmdId: catSnap.cmdId,
						chars: "ping-stdin\n",
						writeKey: "wk-1",
						yieldTimeMs: 50,
					});
					expect(dupWrite.output.split("ping-stdin").length - 1).toBe(1);

					const termSnap = yield* cmdSvc.writeStdin({
						cmdId: catSnap.cmdId,
						terminate: true,
						stopKey: "stop-cat-1",
					});
					expect(termSnap.state === "interrupted" || termSnap.state === "exited").toBe(true);

					yield* Effect.scoped(
						Effect.gen(function* () {
							yield* TestClock.setTime(1_760_000_000_000);
							const termSent = yield* Deferred.make<void>();
							const fakeCmdSvc = yield* makeCommandJournalService({
								journal,
								hostId: DEFAULT_HOST_ID,
								threadDir,
								bootId: "boot-cmd-1",
								gracePeriodMs: 5_000,
								verifyProcessIdentity: (pid) =>
									Effect.succeed({
										pid,
										pgid: pid,
										bootId: "boot-cmd-1",
										processStart: "fake-start-1",
									}),
								signalProcessGroup: (pgid, sig) =>
									Effect.sync(() => {
										signalsSent.push({ pgid, signal: sig });
										if (sig === "SIGTERM") {
											Deferred.doneUnsafe(termSent, Effect.void);
										}
										if (sig === "SIGKILL") {
											try {
												process.kill(-pgid, "SIGKILL");
											} catch {}
											try {
												process.kill(pgid, "SIGKILL");
											} catch {}
										}
										return true;
									}),
							});

							const stubborn = yield* fakeCmdSvc.startCommand({
								requestId: "cmd-req-stubborn",
								conversationId: 1 as ConversationId,
								taskId: stubbornTaskId,
								callId: "call-cmd-stubborn",
								argv: ["/bin/sh", "-c", "trap '' TERM; cat"],
								cwd: dir,
								background: true,
								waitMs: 0,
							});

							const stopFiber = yield* Effect.forkChild(
								fakeCmdSvc.terminateCommand(stubborn.cmdId, {
									stopKey: "stop-stubborn",
									graceMs: 5_000,
								}),
							);
							yield* Deferred.await(termSent);
							yield* TestClock.adjust(Duration.millis(5_000));
							yield* TestClock.adjust(Duration.millis(500));
							const killedSnap = yield* Fiber.join(stopFiber);
							expect(killedSnap.lastSignal).toBe("SIGKILL");
							expect(signalsSent.map((s) => s.signal)).toContain("SIGTERM");
							expect(signalsSent.map((s) => s.signal)).toContain("SIGKILL");
						}).pipe(Effect.provide(TestClock.layer())),
					);

					yield* journal.commitBatch(
						[
							{
								_tag: "RecordCommand",
								cmdId: "cmd_01J1ORPHAN0000000000000001",
								conversationId: 1,
								taskId: orphanTaskId,
								callId: "call-orphan",
								mode: "pipe",
								background: true,
								hostId: DEFAULT_HOST_ID,
								bootId: "old-boot-id",
								startedMs: 1_760_000_000_000,
								deadlineMs: null,
								state: "running",
								exitCode: null,
								endedMs: null,
								outBytes: 0,
								outSha256: null,
							},
						],
						() => undefined,
					);

					const reconciled = yield* cmdSvc.reconcileCommandsOnRestart();
					expect(reconciled.terminatedOrLostCount).toBeGreaterThanOrEqual(1);
					expect(
						reconciled.reconciled.some(
							(r) => r.cmdId === "cmd_01J1ORPHAN0000000000000001" && r.reason === "host_restart",
						),
					).toBe(true);
				}),
			),
		);
	});
});

describe("4. AD-46 External Harnesses, HudsonMcpBridge, HandoffCapsule & RecoverExternalRuns", () => {
	test("CodexAppServerDriver (broker & local_login, steer, fork, revert, reverse approval)", async () => {
		const dir = createTempDir("codex-driver");
		const workspace = join(dir, "ws");
		mkdirSync(workspace, { recursive: true, mode: 0o700 });

		let approvalReceived = false;
		let steerMethodSeen = false;
		let forkMethodSeen = false;
		let revertMethodSeen = false;
		let approvalDecision = "";

		const fake = createFakeProcessTransport({
			onStdinLine: (line, ctrl) => {
				const msg = JSON.parse(line) as Record<string, unknown>;
				const id = msg.id;
				const method = msg.method;
				if (method === "initialize") {
					ctrl.emitStdout(JSON.stringify({ id, result: { serverInfo: { name: "codex" } } }));
				} else if (method === "account/read") {
					ctrl.emitStdout(JSON.stringify({ id, result: { account: { type: "chatgpt" } } }));
				} else if (method === "thread/start") {
					ctrl.emitStdout(JSON.stringify({ id, result: { thread: { id: "cthr_1" } } }));
				} else if (method === "thread/fork") {
					forkMethodSeen = true;
					ctrl.emitStdout(JSON.stringify({ id, result: { thread: { id: "cthr_fork_2" } } }));
				} else if (method === "thread/revert") {
					revertMethodSeen = true;
					ctrl.emitStdout(JSON.stringify({ id, result: { ok: true } }));
				} else if (method === "turn/start") {
					ctrl.emitStdout(JSON.stringify({ id, result: { turn: { id: "cturn_1" } } }));
					ctrl.emitStdout(
						JSON.stringify({
							id: "srv_req_1",
							method: "item/commandExecution/requestApproval",
							params: { itemId: "cmd_1", command: "echo hi" },
						}),
					);
				} else if (method === "turn/steer") {
					steerMethodSeen = true;
					ctrl.emitStdout(JSON.stringify({ id, result: { ok: true } }));
					ctrl.emitStdout(
						JSON.stringify({
							method: "item/agentMessage/delta",
							params: { delta: "codex-steered" },
						}),
					);
					ctrl.emitStdout(
						JSON.stringify({ method: "turn/completed", params: { turn: { status: "completed" } } }),
					);
				} else if (id === "srv_req_1" && msg.result) {
					approvalDecision = String((msg.result as Record<string, unknown>).decision ?? "");
				}
			},
		});

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const brokerDriver = new CodexAppServerDriver({
						transport: fake.transport,
						binaryPath: "/fake/codex",
						hudsonHome: dir,
						threadDir: join(dir, "t1"),
						hostId: DEFAULT_HOST_ID,
						authMode: "hudson_broker",
						siwcBaseUrl: "http://127.0.0.1:1",
						fetchCredentialToken: () =>
							Effect.succeed({ accessToken: "tok_siwc_1", expiresAtMs: Date.now() + 600_000 }),
						requestInteraction: () =>
							Effect.sync(() => {
								approvalReceived = true;
								return { outcome: "approved" as const };
							}),
					});

					const brokerSession = yield* brokerDriver.open({
						harness: "codex",
						threadId: DEFAULT_THREAD_ID,
						conversationId: 1 as ConversationId,
						cwd: workspace,
					});
					expect(brokerSession.autonomy).toBe("autonomous");

					const events: DriverEvent[] = [];
					const turnFiber = yield* Effect.forkChild(
						brokerSession.runTurn({ promptText: "run check" }).pipe(
							Stream.tap((ev) =>
								Effect.sync(() => {
									events.push(ev);
								}),
							),
							Stream.runDrain,
						),
					);
					yield* Effect.yieldNow;
					yield* brokerSession.steerTurn?.({ text: "steer now", expectedTurnId: "cturn_1" }) ??
						Effect.void;
					yield* Fiber.join(turnFiber);

					expect(approvalReceived).toBe(true);
					expect(approvalDecision).toBe("accept");
					expect(steerMethodSeen).toBe(true);
					expect(events.some((e) => e._tag === "TextDelta" && e.delta === "codex-steered")).toBe(
						true,
					);

					const reverted = yield* brokerSession.revertTurn?.(1) ?? Effect.succeed(false);
					expect(reverted).toBe(true);
					expect(revertMethodSeen).toBe(true);

					const localDriver = new CodexAppServerDriver({
						transport: fake.transport,
						binaryPath: "/fake/codex",
						hudsonHome: dir,
						hostId: DEFAULT_HOST_ID,
						authMode: "local_login",
					});
					const forkedSession = yield* localDriver.open({
						harness: "codex",
						threadId: DEFAULT_THREAD_ID,
						conversationId: 2 as ConversationId,
						cwd: workspace,
						forkFromSessionId: "cthr_1",
					});
					expect(forkedSession.autonomy).toBe("interactive_only");
					expect(forkMethodSeen).toBe(true);

					const noTokenExit = yield* Effect.exit(
						Stream.runDrain(forkedSession.runTurn({ promptText: "unverified" })),
					);
					expect(Exit.isFailure(noTokenExit)).toBe(true);
				}),
			),
		);
	});

	test("ClaudeCliDriver (overage_blocked refusal, system/init buffer, steer-echo result hold, dangerouslyDisableSandbox deny)", async () => {
		const dir = createTempDir("claude-driver");
		const workspace = join(dir, "ws");
		mkdirSync(workspace, { recursive: true, mode: 0o700 });

		const overageTransport = createFakeProcessTransport({
			onExecCapture: () => ({
				exitCode: 0,
				stdout: JSON.stringify({
					loggedIn: true,
					authMethod: "claude.ai",
					isUsingOverage: true,
				}),
				stderr: "",
			}),
		});

		const overageExit = await Effect.runPromise(
			Effect.exit(
				verifyClaudeSubscriptionStatus(
					"/fake/claude",
					{},
					{ transport: overageTransport.transport },
				),
			),
		);
		expect(Exit.isFailure(overageExit)).toBe(true);
		if (Exit.isFailure(overageExit)) {
			const reason = overageExit.cause.reasons[0];
			const err =
				reason && "error" in reason ? (reason.error as { readonly code?: string }) : undefined;
			expect(err?.code).toBe("overage_blocked");
		}

		let sandboxDenyObserved = false;
		let firstPromptUuid = "";
		let steerPromptUuid = "";
		const sawFirstPrompt = Effect.runSync(Deferred.make<void>());

		const claudeFake = createFakeProcessTransport({
			onExecCapture: () => ({
				exitCode: 0,
				stdout: JSON.stringify({
					loggedIn: true,
					authMethod: "claude.ai",
					isUsingOverage: false,
					email: "owner@example.com",
				}),
				stderr: "",
			}),
			onStdinLine: (line, ctrl) => {
				const frame = JSON.parse(line) as Record<string, unknown>;
				if (frame.type === "control_response") {
					const resp = (frame.response as Record<string, unknown> | undefined)?.response as
						| Record<string, unknown>
						| undefined;
					if (resp?.behavior === "deny") {
						sandboxDenyObserved = true;
					}
					return;
				}
				if (frame.type === "user" && typeof frame.uuid === "string") {
					if (!firstPromptUuid) {
						firstPromptUuid = frame.uuid;
						ctrl.emitStdout(
							JSON.stringify({
								type: "stream_event",
								event: {
									type: "content_block_delta",
									delta: { type: "text_delta", text: "buffered-pre-init" },
								},
							}),
						);
						ctrl.emitStdout(
							JSON.stringify({
								type: "system",
								subtype: "init",
								session_id: "claude_sess_1",
								claude_code_version: "2.1.0",
							}),
						);
						ctrl.emitStdout(
							JSON.stringify({
								type: "control_request",
								request_id: "cr_sandbox_1",
								request: {
									subtype: "can_use_tool",
									tool_name: "Bash",
									tool_use_id: "tu_1",
									input: { command: "ls", dangerouslyDisableSandbox: true },
								},
							}),
						);
						ctrl.emitStdout(
							JSON.stringify({
								type: "user",
								uuid: firstPromptUuid,
								message: { role: "user", content: "initial" },
							}),
						);
						Deferred.doneUnsafe(sawFirstPrompt, Effect.void);
					} else {
						steerPromptUuid = frame.uuid;
						ctrl.emitStdout(
							JSON.stringify({
								type: "result",
								subtype: "success",
								is_error: false,
								usage: { input_tokens: 5, output_tokens: 3 },
							}),
						);
						ctrl.emitStdout(
							JSON.stringify({
								type: "user",
								uuid: steerPromptUuid,
								message: { role: "user", content: "steer" },
							}),
						);
						ctrl.emitStdout(
							JSON.stringify({
								type: "stream_event",
								event: {
									type: "content_block_delta",
									delta: { type: "text_delta", text: "after-steer" },
								},
							}),
						);
						ctrl.emitStdout(
							JSON.stringify({
								type: "result",
								subtype: "success",
								is_error: false,
								usage: { input_tokens: 8, output_tokens: 4 },
							}),
						);
					}
				}
			},
		});

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const driver = new ClaudeCliDriver({
						transport: claudeFake.transport,
						binaryPath: "/fake/claude",
						hudsonHome: dir,
						hostId: DEFAULT_HOST_ID,
					});
					const session = yield* driver.open({
						harness: "claude",
						threadId: DEFAULT_THREAD_ID,
						conversationId: 1 as ConversationId,
						cwd: workspace,
					});

					const events: DriverEvent[] = [];
					const turnFiber = yield* Effect.forkChild(
						session.runTurn({ promptText: "initial", humanToken: "ht_test_1" }).pipe(
							Stream.tap((ev) =>
								Effect.sync(() => {
									events.push(ev);
								}),
							),
							Stream.runDrain,
						),
					);
					yield* Deferred.await(sawFirstPrompt);
					yield* session.steerTurn?.({ text: "steer", humanToken: "ht_test_2" }) ?? Effect.void;
					yield* Fiber.join(turnFiber);

					expect(sandboxDenyObserved).toBe(true);
					const texts = events
						.filter(
							(e): e is Extract<DriverEvent, { readonly _tag: "TextDelta" }> =>
								e._tag === "TextDelta",
						)
						.map((e) => e.delta);
					expect(texts).toContain("buffered-pre-init");
					expect(texts).toContain("after-steer");
					const completions = events.filter((e) => e._tag === "TurnCompleted");
					expect(completions.length).toBe(1);
				}),
			),
		);
	});

	test("AntigravityAcpDriver (semver >= 1.5.1, resume->new fallback, 24k truncation, fs/read_text_file denial, session/cancel)", async () => {
		const dir = createTempDir("agy-driver");
		const agyHudsonHome = join(dir, "hudson-home");
		const workspace = join(dir, "ws");
		const outside = join(dir, "outside.txt");
		mkdirSync(agyHudsonHome, { recursive: true, mode: 0o700 });
		mkdirSync(workspace, { recursive: true, mode: 0o700 });
		writeFileSync(join(workspace, "ok.txt"), "safe-content", "utf8");
		writeFileSync(join(workspace, ".env"), "SECRET=1", "utf8");
		writeFileSync(outside, "escape-data", "utf8");
		symlinkSync(outside, join(workspace, "escape-link.txt"));

		const oldVerFake = createFakeProcessTransport({
			onStdinLine: (line, ctrl) => {
				const msg = JSON.parse(line) as Record<string, unknown>;
				if (msg.method === "initialize") {
					ctrl.emitStdout(
						JSON.stringify({
							jsonrpc: "2.0",
							id: msg.id,
							result: { agentInfo: { version: "1.4.9" } },
						}),
					);
				}
			},
		});

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const oldDriver = new AntigravityAcpDriver({
						transport: oldVerFake.transport,
						binaryPath: "/fake/agy",
						hudsonHome: agyHudsonHome,
						hostId: DEFAULT_HOST_ID,
					});
					const exit = yield* Effect.exit(
						oldDriver.open({
							harness: "antigravity",
							threadId: DEFAULT_THREAD_ID,
							conversationId: 1 as ConversationId,
							cwd: workspace,
						}),
					);
					expect(Exit.isFailure(exit)).toBe(true);
				}),
			),
		);

		let sessionNewFallback = false;
		let cancelSeen = false;
		const fsReplies = new Map<string, Record<string, unknown>>();
		const fsChecksDone = Effect.runSync(Deferred.make<void>());

		const agyFake = createFakeProcessTransport({
			onStdinLine: (line, ctrl) => {
				const msg = JSON.parse(line) as Record<string, unknown>;
				if (msg.id !== undefined && msg.method === undefined) {
					fsReplies.set(String(msg.id), msg);
					if (fsReplies.size === 3) {
						Deferred.doneUnsafe(fsChecksDone, Effect.void);
					}
					return;
				}
				if (msg.method === "initialize") {
					ctrl.emitStdout(
						JSON.stringify({
							jsonrpc: "2.0",
							id: msg.id,
							result: { agentInfo: { version: "1.5.1" } },
						}),
					);
				} else if (msg.method === "session/resume") {
					ctrl.emitStdout(
						JSON.stringify({
							jsonrpc: "2.0",
							id: msg.id,
							error: { code: -32001, message: "session expired" },
						}),
					);
				} else if (msg.method === "session/new") {
					sessionNewFallback = true;
					ctrl.emitStdout(
						JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy_new_1" } }),
					);
				} else if (msg.method === "session/cancel") {
					cancelSeen = true;
				} else if (msg.method === "session/prompt") {
					ctrl.emitStdout(
						JSON.stringify({
							jsonrpc: "2.0",
							id: "fs_cred",
							method: "fs/read_text_file",
							params: { path: ".env" },
						}),
					);
					ctrl.emitStdout(
						JSON.stringify({
							jsonrpc: "2.0",
							id: "fs_sym",
							method: "fs/read_text_file",
							params: { path: "escape-link.txt" },
						}),
					);
					ctrl.emitStdout(
						JSON.stringify({
							jsonrpc: "2.0",
							id: "fs_ok",
							method: "fs/read_text_file",
							params: { path: "ok.txt" },
						}),
					);
					ctrl.emitStdout(
						JSON.stringify({
							jsonrpc: "2.0",
							method: "session/update",
							params: {
								update: {
									sessionUpdate: "tool_call_update",
									toolCallId: "agy_tc_1",
									status: "completed",
									kind: "read",
									rawOutput: "x".repeat(30_000),
								},
							},
						}),
					);
					ctrl.emitStdout(
						JSON.stringify({
							jsonrpc: "2.0",
							id: msg.id,
							result: { stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 10 } },
						}),
					);
				}
			},
		});

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const driver = new AntigravityAcpDriver({
						transport: agyFake.transport,
						binaryPath: "/fake/agy",
						hudsonHome: agyHudsonHome,
						hostId: DEFAULT_HOST_ID,
					});
					const session = yield* driver.open({
						harness: "antigravity",
						threadId: DEFAULT_THREAD_ID,
						conversationId: 1 as ConversationId,
						cwd: workspace,
						resumeSessionId: "agy_expired_0",
					});
					expect(sessionNewFallback).toBe(true);

					const events = yield* session
						.runTurn({ promptText: "inspect", humanToken: "ht_agy_1" })
						.pipe(Stream.runCollect);
					yield* Deferred.await(fsChecksDone);

					const toolEnd = Array.from(events).find(
						(e): e is Extract<DriverEvent, { readonly _tag: "ToolEnd" }> => e._tag === "ToolEnd",
					);
					expect(toolEnd).toBeDefined();
					expect((toolEnd?.output.length ?? 0) <= 24_100).toBe(true);
					expect(fsReplies.get("fs_cred")?.error).toBeDefined();
					expect(fsReplies.get("fs_sym")?.error).toBeDefined();
					expect((fsReplies.get("fs_ok")?.result as { readonly content?: string })?.content).toBe(
						"safe-content",
					);

					yield* session.interruptTurn();
					expect(cancelSeen).toBe(true);
				}),
			),
		);
	});

	test("ExternalHarnessRuntime (rev_ staging, flush cadence, 32 KiB spill, N3 drain, emitRunEndEntry, recoverExternalRuns)", async () => {
		const dir = createTempDir("external-runtime");
		const blobs = new Map<string, Uint8Array>();

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openFreshJournal(join(dir, "thread"));

					yield* journal.commitBatch(
						[
							{
								_tag: "CreateDocument",
								kind: HARNESS_DOC_KIND,
								definitionVersion: 1,
								scopeKind: "conversation",
								ownerId: 1,
								isFamily: false,
								historyMode: "latest",
								forkMode: "initial",
								initialPayloadJson: JSON.stringify({
									harness: "claude",
									model: "claude-sonnet-4-5",
								}),
							},
						],
						() => undefined,
					);

					const interruptObserved = yield* Deferred.make<void>();
					const fakeSession: ExternalSession = {
						kind: "claude",
						autonomy: "interactive_only",
						capabilities: {
							midTurnSteer: true,
							nativeFork: false,
							nativeRewind: false,
							nativeCompact: false,
							dynamicMode: true,
							historyInjection: false,
							singleToolCancel: false,
						},
						processIdentity: () => undefined,
						runTurn: () =>
							Stream.callback<DriverEvent>((queue) =>
								Effect.sync(() => {
									Queue.offerUnsafe(queue, {
										_tag: "SessionBound",
										nativeSessionId: "ext_s1",
									});
									Queue.offerUnsafe(queue, {
										_tag: "TextDelta",
										delta: "A".repeat(LIVE_PARTIAL_FLUSH_CHARS + 32),
									});
									Queue.offerUnsafe(queue, {
										_tag: "ToolStart",
										callId: "ext_tc_1",
										name: "bash",
										input: { command: "seq 1 5000" },
									});
									Queue.offerUnsafe(queue, {
										_tag: "ToolEnd",
										callId: "ext_tc_1",
										name: "bash",
										isError: false,
										output: "B".repeat(40_000),
										presentation: {
											kind: "html",
											title: "Chart",
											payload: { html: "<div>ok</div>", height: 240 },
										},
									});
									Queue.offerUnsafe(queue, {
										_tag: "TurnCompleted",
										outcome: "answered",
										nativeSessionId: "ext_s1",
									});
									Queue.endUnsafe(queue);
								}),
							),
						interruptTurn: () => Deferred.succeed(interruptObserved, undefined).pipe(Effect.asVoid),
					};

					const runtime = yield* makeExternalHarnessRuntime({
						threadId: DEFAULT_THREAD_ID,
						hostId: DEFAULT_HOST_ID,
						journal,
						openDriver: () => Effect.succeed(fakeSession),
						cwdForConversation: () => Effect.succeed(dir),
						emitRunEndEntry: true,
						writeBlob: (bytes) =>
							Effect.sync(() => {
								const sha = `blob_${blobs.size + 1}_${bytes.byteLength}`;
								blobs.set(sha, bytes);
								return { sha256: sha, bytes: bytes.byteLength };
							}),
					});

					const nonHumanDelivery = yield* runtime.deliver(1, {
						requestId: "ext-non-human-1",
						kind: "input",
						text: "automated trigger",
						sender: { kind: "service", id: "cron-svc" },
					});
					expect(nonHumanDelivery.placed).toBe("held");
					expect(nonHumanDelivery.reviewId?.startsWith("rev_")).toBe(true);

					const reviewDoc = yield* journal.read((tx) =>
						tx.getDocumentAsOf(
							{ kind: BUS_REVIEW_DOC_KIND, scopeKind: "conversation", ownerId: 1, isFamily: false },
							Number.MAX_SAFE_INTEGER,
						),
					);
					expect(reviewDoc).toBeDefined();

					const dispatched = yield* runtime.dispatchPendingReview(1, {
						reviewId: nonHumanDelivery.reviewId ?? "",
						deviceId: "p_abcdefghijklmnopqrst",
					});
					expect(dispatched.dispatched).toBe(true);

					const externalTasks = yield* journal.read((tx) =>
						tx.listTasks({ conversationId: 1 }).filter((t) => t.kind === EXTERNAL_RUN_TASK_KIND),
					);
					expect(externalTasks.length).toBe(1);
					const taskId = externalTasks[0]?.id ?? 0;

					const execRes = yield* runtime.runExternalTask(1, taskId);
					expect(execRes.outcome).toBe("answered");

					const entries = yield* journal.read((tx) => tx.listEntries(1));
					expect(
						entries.some((e) => e.kind === "notice" && e.payload_json.includes("run_end")),
					).toBe(true);

					const projector = new HudsonTranscriptProjector({
						harness: "claude",
						modelId: "claude-sonnet-4-5",
						nowMs: () => 1_760_000_000_000,
						writeBlob: (bytes) =>
							Effect.sync(() => {
								const sha = `proj_${blobs.size + 1}`;
								blobs.set(sha, bytes);
								return { sha256: sha, bytes: bytes.byteLength };
							}),
					});
					projector.beginRound();
					projector.applyToolStart({
						_tag: "ToolStart",
						callId: "p_tc_1",
						name: "bash",
						input: { command: "big" },
					});
					const projectedTool = yield* projector.buildToolResult({
						_tag: "ToolEnd",
						callId: "p_tc_1",
						name: "bash",
						isError: false,
						output: "Z".repeat(36_000),
						presentation: {
							kind: "html",
							title: "View",
							payload: { html: "<p>hello</p>", height: 300 },
						},
					});
					expect(projectedTool.details.fullOutput).toBeDefined();
					expect(projectedTool.details.htmlRender).toBeDefined();
					expect(LIVE_PARTIAL_FLUSH_MS).toBe(40);

					const pendingCapsule = buildHandoffCapsule({
						fromHarness: "native",
						targetHarness: "codex",
						entries: [{ id: 1, model: [{ role: "user", content: "context" }] }],
					});
					const pendingState = yield* transitionHandoffState(pendingCapsule.handoff, "pending");

					const sessionDoc = yield* journal.read((tx) =>
						tx.getOpenDocument({
							kind: HARNESS_SESSION_DOC_KIND,
							scopeKind: "conversation",
							ownerId: 1,
							isFamily: false,
						}),
					);
					yield* journal.commitBatch(
						[
							sessionDoc
								? {
										_tag: "WriteDocRevision",
										documentId: sessionDoc.id,
										definitionVersion: 1,
										revKind: "base",
										payloadJson: JSON.stringify({
											hostId: DEFAULT_HOST_ID,
											handoff: pendingState,
										}),
									}
								: {
										_tag: "CreateDocument",
										kind: HARNESS_SESSION_DOC_KIND,
										definitionVersion: 1,
										scopeKind: "conversation",
										ownerId: 1,
										isFamily: false,
										historyMode: "latest",
										forkMode: "initial",
										initialPayloadJson: JSON.stringify({
											hostId: DEFAULT_HOST_ID,
											handoff: pendingState,
										}),
									},
							{
								_tag: "UpsertTask",
								conversationId: 1,
								kind: EXTERNAL_RUN_TASK_KIND,
								definitionVersion: 1,
								status: "running",
								phase: "running",
								inputJson: "{}",
								checkpointJson: "{}",
								createdMs: 1_760_000_000_000,
								updatedMs: 1_760_000_000_000,
							},
						],
						() => undefined,
					);

					const recoveredCount = yield* recoverExternalRuns(journal, { emitRunEndEntry: true });
					expect(recoveredCount).toBe(1);

					const updatedSession = yield* journal.read((tx) => {
						const snap = tx.getDocumentAsOf(
							{
								kind: HARNESS_SESSION_DOC_KIND,
								scopeKind: "conversation",
								ownerId: 1,
								isFamily: false,
							},
							Number.MAX_SAFE_INTEGER,
						);
						const raw =
							snap?.deltaRevisions.at(-1)?.payload_json ?? snap?.baseRevision?.payload_json;
						return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
					});
					expect((updatedSession.handoff as { readonly state?: string })?.state).toBe("uncertain");
				}),
			),
		);
	});

	test("Cross-harness 24 KiB HandoffCapsule (truncation, Antigravity block, lifecycle transitions)", async () => {
		const bigEntries = Array.from({ length: 30 }, (_, idx) => ({
			id: idx + 1,
			model: [{ role: "user", content: `entry-${idx} ${"Q".repeat(2_000)}` }],
		}));

		const blocked = buildHandoffCapsule({
			fromHarness: "native",
			targetHarness: "antigravity",
			entries: bigEntries,
		});
		expect(blocked.capsuleText).toBeNull();
		expect(blocked.handoff.state).toBe("inline");

		const allowed = buildHandoffCapsule({
			fromHarness: "native",
			targetHarness: "codex",
			entries: bigEntries,
			planMarkdown: "P".repeat(10_000),
			todos: [{ content: "Finish Ring 2", status: "in_progress" }],
		});
		expect(allowed.capsuleText).not.toBeNull();
		expect(Buffer.byteLength(allowed.capsuleText ?? "", "utf8")).toBeLessThanOrEqual(
			MAX_HANDOFF_CAPSULE_BYTES,
		);
		expect(canAttemptHandoffDelivery(allowed.handoff)).toBe(true);

		await Effect.runPromise(
			Effect.gen(function* () {
				const pending = yield* transitionHandoffState(allowed.handoff, "pending");
				expect(canAttemptHandoffDelivery(pending)).toBe(false);
				const injected = yield* transitionHandoffState(pending, "injected");
				expect(injected.state).toBe("injected");
				const inline = yield* transitionHandoffState(pending, "inline");
				expect(inline.state).toBe("inline");
				const uncertain = yield* transitionHandoffState(pending, "uncertain");
				expect(uncertain.state).toBe("uncertain");

				const invalidExit = yield* Effect.exit(transitionHandoffState(injected, "pending"));
				expect(Exit.isFailure(invalidExit)).toBe(true);
			}),
		);
	});

	test("HudsonMcpBridge (Origin/Host/Bearer, version negotiation, redaction/256-ledger, tasks/64-cap/TTL, skill://, readSafeWorkspaceAsset)", async () => {
		const dir = createTempDir("mcp-bridge");
		const ws = join(dir, "ws");
		const outside = join(dir, "outside.txt");
		mkdirSync(ws, { recursive: true, mode: 0o700 });
		writeFileSync(join(ws, "hello.txt"), "workspace-asset", "utf8");
		writeFileSync(join(ws, ".env"), "API_KEY=nope", "utf8");
		writeFileSync(outside, "outside-secret", "utf8");
		symlinkSync(outside, join(ws, "link.txt"));

		await Effect.runPromise(
			Effect.gen(function* () {
				yield* TestClock.setTime(1_760_000_000_000);

				const okAsset = yield* readSafeWorkspaceAsset(ws, "hello.txt");
				expect(new TextDecoder().decode(okAsset.bytes)).toBe("workspace-asset");

				const credAsset = yield* Effect.exit(readSafeWorkspaceAsset(ws, ".env"));
				expect(Exit.isFailure(credAsset)).toBe(true);

				const escapeAsset = yield* Effect.exit(readSafeWorkspaceAsset(ws, "../outside.txt"));
				expect(Exit.isFailure(escapeAsset)).toBe(true);

				const symlinkAsset = yield* Effect.exit(readSafeWorkspaceAsset(ws, "link.txt"));
				expect(Exit.isFailure(symlinkAsset)).toBe(true);

				const skillProvider = createStaticBridgeSkillProvider([
					createStaticBridgeSkill(
						"demo-skill",
						new Map([["SKILL.md", new TextEncoder().encode("# Demo Skill\nBody")]]),
						"Demo skill",
					),
				]);

				const taskGate = yield* Deferred.make<void>();
				const permitted = new Set(["echo_tool", "slow_task_tool", "load_skill"]);
				const bridge = yield* createHudsonMcpBridgeRuntime({
					permits: (name) => permitted.has(name),
					port: 43210,
					bearerToken: "bridge-secret-token",
					skills: skillProvider,
					enableTasks: true,
					redact: (val) =>
						JSON.parse(JSON.stringify(val).replaceAll("SECRET_VALUE", "[REDACTED]")) as JsonObject,
					tools: [
						{
							name: "echo_tool",
							description: "Echo",
							inputSchema: { type: "object" },
							handler: (args) => Effect.succeed({ echoed: args.msg ?? "ok" }),
						},
						{
							name: "slow_task_tool",
							description: "Slow task",
							inputSchema: { type: "object" },
							supportsTask: true,
							handler: (args) =>
								args.immediate === true
									? Effect.succeed({ done: true })
									: Deferred.await(taskGate).pipe(Effect.as({ done: true })),
						},
					],
				});

				const sendReq = (
					body: unknown,
					overrides?: {
						readonly origin?: string;
						readonly host?: string;
						readonly auth?: string;
						readonly protocolVersion?: string;
					},
				) => {
					const headers = new Headers({
						host: overrides?.host ?? "127.0.0.1:43210",
						authorization: overrides?.auth ?? "Bearer bridge-secret-token",
						"content-type": "application/json",
					});
					if (overrides?.origin !== undefined) headers.set("origin", overrides.origin);
					if (overrides?.protocolVersion !== undefined) {
						headers.set("mcp-protocol-version", overrides.protocolVersion);
					}
					return bridge.handleRequest(
						new Request("http://127.0.0.1:43210/mcp", {
							method: "POST",
							headers,
							body: JSON.stringify(body),
						}),
					);
				};

				const originRes = yield* sendReq(
					{ jsonrpc: "2.0", id: 1, method: "ping" },
					{ origin: "https://evil.example" },
				);
				expect(originRes.status).toBe(403);

				const hostRes = yield* sendReq(
					{ jsonrpc: "2.0", id: 2, method: "ping" },
					{ host: "evil.example:43210" },
				);
				expect(hostRes.status).toBe(403);

				const authRes = yield* sendReq(
					{ jsonrpc: "2.0", id: 3, method: "ping" },
					{ auth: "Bearer wrong-token" },
				);
				expect(authRes.status).toBe(401);

				const initRes = yield* sendReq({
					jsonrpc: "2.0",
					id: 4,
					method: "initialize",
					params: { protocolVersion: "2026-07-28" },
				});
				const initJson = (yield* Effect.promise(() => initRes.json())) as {
					readonly result: { readonly protocolVersion: string };
				};
				expect(initJson.result.protocolVersion).toBe("2026-07-28");

				const listRes = yield* sendReq({ jsonrpc: "2.0", id: 5, method: "tools/list" });
				const listJson = (yield* Effect.promise(() => listRes.json())) as {
					readonly result: { readonly tools: readonly { readonly name: string }[] };
				};
				expect(listJson.result.tools.map((t) => t.name)).toEqual(["echo_tool", "slow_task_tool"]);

				permitted.delete("echo_tool");
				const withdrawn = yield* sendReq({
					jsonrpc: "2.0",
					id: 501,
					method: "tools/call",
					params: { name: "echo_tool", arguments: { msg: "withdrawn" } },
				});
				expect((yield* Effect.promise(() => withdrawn.json())).error.code).toBe(-32601);
				expect(bridge.ledger()).toHaveLength(0);
				permitted.add("echo_tool");
				const callRes = yield* sendReq({
					jsonrpc: "2.0",
					id: 6,
					method: "tools/call",
					params: { name: "echo_tool", arguments: { msg: "SECRET_VALUE" } },
				});
				const callJson = (yield* Effect.promise(() => callRes.json())) as {
					readonly result: { readonly content: readonly { readonly text: string }[] };
				};
				expect(callJson.result.content[0]?.text).toContain("[REDACTED]");
				expect(callJson.result.content[0]?.text).not.toContain("SECRET_VALUE");

				for (let i = 0; i < MCP_BRIDGE_LEDGER_CAP + 10; i++) {
					yield* sendReq({
						jsonrpc: "2.0",
						id: 100 + i,
						method: "tools/call",
						params: { name: "echo_tool", arguments: { msg: `m-${i}` } },
					});
				}
				expect(bridge.ledger().length).toBe(MCP_BRIDGE_LEDGER_CAP);

				const resourcesRes = yield* sendReq({ jsonrpc: "2.0", id: 500, method: "resources/list" });
				const resourcesJson = (yield* Effect.promise(() => resourcesRes.json())) as {
					readonly result: { readonly resources: readonly { readonly uri: string }[] };
				};
				expect(resourcesJson.result.resources.some((r) => r.uri.startsWith("skill://"))).toBe(true);

				const readSkillRes = yield* sendReq({
					jsonrpc: "2.0",
					id: 501,
					method: "resources/read",
					params: { uri: "skill://demo-skill/SKILL.md" },
				});
				const readSkillJson = (yield* Effect.promise(() => readSkillRes.json())) as {
					readonly result: { readonly contents: readonly { readonly text: string }[] };
				};
				expect(readSkillJson.result.contents[0]?.text).toContain("# Demo Skill");

				const taskIds: string[] = [];
				for (let i = 0; i < MCP_BRIDGE_TASK_CAP; i++) {
					const tRes = yield* sendReq({
						jsonrpc: "2.0",
						id: 1000 + i,
						method: "tools/call",
						params: {
							name: "slow_task_tool",
							arguments: {},
							task: {},
						},
					});
					const tJson = (yield* Effect.promise(() => tRes.json())) as {
						readonly result: {
							readonly task: { readonly taskId: string; readonly status: string };
						};
					};
					expect(tJson.result.task.status).toBe("working");
					taskIds.push(tJson.result.task.taskId);
				}

				const capRes = yield* sendReq({
					jsonrpc: "2.0",
					id: 2000,
					method: "tools/call",
					params: { name: "slow_task_tool", arguments: {}, task: {} },
				});
				const capJson = (yield* Effect.promise(() => capRes.json())) as {
					readonly error?: { readonly code: number };
				};
				expect(capJson.error?.code).toBe(-32000);

				const cancelRes = yield* sendReq({
					jsonrpc: "2.0",
					id: 2001,
					method: "tasks/cancel",
					params: { taskId: taskIds[0] },
				});
				const cancelJson = (yield* Effect.promise(() => cancelRes.json())) as {
					readonly result: { readonly status: string };
				};
				expect(cancelJson.result.status).toBe("cancelled");

				yield* Deferred.succeed(taskGate, undefined);
				yield* Effect.yieldNow;

				const completedTaskRes = yield* sendReq({
					jsonrpc: "2.0",
					id: 2002,
					method: "tasks/get",
					params: { taskId: taskIds[1] },
				});
				const completedTaskJson = (yield* Effect.promise(() => completedTaskRes.json())) as {
					readonly result: { readonly status: string };
				};
				expect(completedTaskJson.result.status).toBe("completed");

				yield* TestClock.adjust(Duration.millis(MCP_BRIDGE_TASK_TTL_MS + 1));
				const expiredRes = yield* sendReq({
					jsonrpc: "2.0",
					id: 2003,
					method: "tasks/get",
					params: { taskId: taskIds[1] },
				});
				const expiredJson = (yield* Effect.promise(() => expiredRes.json())) as {
					readonly error?: { readonly code: number };
				};
				expect(expiredJson.error?.code).toBe(-32602);

				yield* bridge.dispose;
			}).pipe(Effect.provide(TestClock.layer())),
		);
	});
});

describe("5. Minimal Role Boot, SandboxProxy & UJ-23 Durable CodeModeJournal", () => {
	test("dispatchRunnerBoot (invalid refusal, view & maintenance without work loader, MountRegistry conflict rollback)", async () => {
		const dir = createTempDir("boot-mounts");
		const threadDir = join(dir, "thread");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const invalidExit = yield* Effect.exit(
						dispatchRunnerBoot({ mode: "bogus", threadId: "" }),
					);
					expect(Exit.isFailure(invalidExit)).toBe(true);

					const seedJournal = yield* openFreshJournal(threadDir, {
						runnerInstanceId: "run_boot_seed",
					});
					yield* seedJournal.commitBatch(
						[
							{
								_tag: "AppendEntry",
								conversationId: 1,
								kind: "user",
								createdMs: 1_760_000_000_000,
								payloadJson: JSON.stringify({ v: 1, kind: "user", text: "boot snapshot test" }),
								searchText: "boot snapshot test",
							},
						],
						() => undefined,
					);
				}),
			),
		);

		let workLoaderCalled = false;
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const viewBoot = yield* dispatchRunnerBoot(
						{
							mode: "view",
							threadId: DEFAULT_THREAD_ID,
							directory: threadDir,
							hostId: DEFAULT_HOST_ID,
							runnerInstanceId: "run_boot_view",
							runnerVersion: "1.0.0",
							spawnSecret: "s1",
							expectedPlacementEpoch: 1,
							kind: "thread",
							harness: "native",
						},
						{
							journalConfig: { profile: "fast", skipDirtyPreflight: true },
							loadNativeWork: () => {
								workLoaderCalled = true;
								return Effect.succeed({});
							},
						},
					);
					expect(viewBoot.mode).toBe("view");
					if (viewBoot.mode === "view") {
						expect(viewBoot.snapshot.entries.length).toBe(1);
					}
					expect(workLoaderCalled).toBe(false);
				}),
			),
		);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const maintBoot = yield* dispatchRunnerBoot(
						{
							mode: "maintenance",
							threadId: DEFAULT_THREAD_ID,
							directory: threadDir,
							hostId: DEFAULT_HOST_ID,
							runnerInstanceId: "run_boot_maint",
							runnerVersion: "1.0.0",
							spawnSecret: "s2",
							expectedPlacementEpoch: 1,
							kind: "thread",
							harness: "native",
						},
						{
							journalConfig: { profile: "fast", skipDirtyPreflight: true },
							maintenance: { op: "export", kind: "quiesce_inventory" },
							loadNativeWork: () => {
								workLoaderCalled = true;
								return Effect.succeed({});
							},
						},
					);
					expect(maintBoot.mode).toBe("maintenance");
					expect(workLoaderCalled).toBe(false);

					const registry = makeMountRegistry();
					let rolledBackFirst = false;
					const conflictingMounts: readonly RunnerMountDescriptor[] = [
						{
							name: "mount-a",
							version: 1,
							rpcs: [{ name: "custom.op" }],
							rollback: () =>
								Effect.sync(() => {
									rolledBackFirst = true;
								}),
						},
						{
							name: "mount-b",
							version: 1,
							install: () =>
								Effect.fail(new RunnerError({ code: "mount_conflict", message: "boom" })),
						},
					];

					const failExit = yield* Effect.exit(
						registry.install(conflictingMounts, {
							record: maintBoot.record,
							journal: maintBoot.journal,
						}),
					);
					expect(Exit.isFailure(failExit)).toBe(true);
					expect(rolledBackFirst).toBe(true);
					expect(registry.hasMount("mount-a")).toBe(false);
					expect(registry.hasRpc("custom.op")).toBe(false);

					const dupRpcExit = yield* Effect.exit(
						registry.install(
							[
								{ name: "m1", version: 1, rpcs: [{ name: "dup.rpc" }] },
								{ name: "m2", version: 1, rpcs: [{ name: "dup.rpc" }] },
							],
							{ record: maintBoot.record, journal: maintBoot.journal },
						),
					);
					expect(Exit.isFailure(dupRpcExit)).toBe(true);
					expect(registry.listMounts().length).toBe(0);
				}),
			),
		);
	});

	test("SandboxProxy over in-memory duplex transport (auth_failed, version_mismatch, window_exceeded, fs/watch/proc/pty, disconnect)", async () => {
		const files = new Map<string, Uint8Array>();
		const watchQueue = Effect.runSync(
			Queue.unbounded<
				{ readonly kind: "modified"; readonly path: string; readonly atMs: number },
				Cause.Done
			>(),
		);
		const ptyExit = Effect.runSync(
			Deferred.make<{
				readonly exitCode: number | null;
				readonly signal: string | null;
				readonly durationMs: number;
			}>(),
		);
		const backend: SandboxProxyBackend = {
			fsWrite: (params, body) =>
				Effect.sync(() => {
					files.set(params.path, new Uint8Array(body));
					return {
						bytesWritten: body.byteLength,
						size: body.byteLength,
						mtimeMs: 1_760_000_000_000,
					};
				}),
			fsRead: (params) =>
				Effect.sync(() => {
					const data = files.get(params.path) ?? new Uint8Array(0);
					return {
						result: {
							bytesRead: data.byteLength,
							totalSize: data.byteLength,
							eof: true,
							mtimeMs: 1_760_000_000_000,
						},
						body: data,
					};
				}),
			fsStat: (params) =>
				Effect.sync(() => ({
					kind: "file" as const,
					size: files.get(params.path)?.byteLength ?? 0,
					mode: 0o600,
					mtimeMs: 1_760_000_000_000,
					ctimeMs: 1_760_000_000_000,
				})),
			fsList: () =>
				Effect.sync(() => ({
					entries: Array.from(files.keys()).map((name) => ({
						name,
						kind: "file" as const,
						size: files.get(name)?.byteLength ?? 0,
						mtimeMs: 1_760_000_000_000,
					})),
					nextCursor: null,
					truncated: false,
				})),
			fsWatch: () =>
				Effect.succeed({
					watchId: "w_1",
					events: Stream.fromQueue(watchQueue),
					close: Queue.end(watchQueue).pipe(Effect.ignore),
				}),
			procExec: () =>
				Effect.succeed({
					pid: 4242,
					stdout: Stream.make(new TextEncoder().encode("proc-stdout")),
					writeStdin: () => Effect.void,
					waitExit: Effect.succeed({
						exitCode: 0,
						signal: null,
						timedOut: false,
						durationMs: 2,
					}),
					signal: () => Effect.succeed(true),
				}),
			ptyOpen: () =>
				Effect.succeed({
					ptyId: "pty_1",
					pid: 4343,
					output: Stream.make(new TextEncoder().encode("pty-banner")),
					writeInput: () => Effect.void,
					resize: (cols, rows) => Effect.succeed({ cols, rows }),
					signal: () => Effect.succeed(true),
					close: () =>
						Deferred.succeed(ptyExit, { exitCode: 0, signal: null, durationMs: 3 }).pipe(
							Effect.as(true),
						),
					waitExit: Deferred.await(ptyExit),
				}),
		};

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const authPair = yield* createDuplexTransportPair();
					const srvAuthFiber = yield* Effect.forkChild(
						serveSandboxProxy({
							permits: (method) => /^(fs|pty|proc)\./u.test(method),
							transport: authPair.server,
							authToken: "expected-secret",
							workspaceRoot: "/ws",
							backend,
						}),
					);
					const authExit = yield* Effect.exit(
						connectSandboxProxy({ transport: authPair.client, authToken: "wrong-secret" }),
					);
					expect(Exit.isFailure(authExit)).toBe(true);
					if (Exit.isFailure(authExit)) {
						const reason = authExit.cause.reasons[0];
						const err =
							reason && "error" in reason ? (reason.error as SandboxProxyError) : undefined;
						expect(err?.code).toBe("auth_failed");
					}
					yield* Fiber.await(srvAuthFiber);

					const verPair = yield* createDuplexTransportPair();
					const srvVerFiber = yield* Effect.forkChild(
						serveSandboxProxy({
							permits: (method) => /^(fs|pty|proc)\./u.test(method),
							transport: verPair.server,
							authToken: "tok",
							workspaceRoot: "/ws",
							backend,
							minVersion: 1,
							maxVersion: 1,
						}),
					);
					const verExit = yield* Effect.exit(
						connectSandboxProxy({
							transport: verPair.client,
							authToken: "tok",
							protocolVersion: 9,
							minVersion: 9,
							maxVersion: 9,
						}),
					);
					expect(Exit.isFailure(verExit)).toBe(true);
					if (Exit.isFailure(verExit)) {
						const reason = verExit.cause.reasons[0];
						const err =
							reason && "error" in reason ? (reason.error as SandboxProxyError) : undefined;
						expect(err?.code).toBe("version_mismatch");
					}
					yield* Fiber.await(srvVerFiber);

					const mainPair = yield* createDuplexTransportPair();
					const serverFiber = yield* Effect.forkChild(
						serveSandboxProxy({
							permits: (method) => /^(fs|pty|proc)\./u.test(method),
							transport: mainPair.server,
							authToken: "good-token",
							workspaceRoot: "/ws",
							backend,
							defaultStreamWindowBytes: 64,
							defaultStreamWindowChunks: 2,
						}),
					);
					const client = yield* connectSandboxProxy({
						transport: mainPair.client,
						authToken: "good-token",
						defaultStreamWindowBytes: 64,
						defaultStreamWindowChunks: 2,
					});
					const serverHandle = yield* Fiber.join(serverFiber);

					const written = yield* client.writeFile(
						{ path: "note.txt" },
						new TextEncoder().encode("sandbox-payload"),
					);
					expect(written.bytesWritten).toBe(15);

					const read = yield* client.readFile({ path: "note.txt" });
					expect(new TextDecoder().decode(read.bytes)).toBe("sandbox-payload");

					const st = yield* client.stat({ path: "note.txt" });
					expect(st.kind).toBe("file");
					expect(st.size).toBe(15);

					const list = yield* client.listDir({ path: "." });
					expect(list.entries.some((e) => e.name === "note.txt")).toBe(true);

					const watch = yield* client.watch({ path: "note.txt" });
					const watchFiber = yield* Effect.forkChild(
						watch.events.pipe(Stream.take(1), Stream.runCollect),
					);
					yield* Effect.yieldNow;
					yield* Queue.offer(watchQueue, {
						kind: "modified",
						path: "note.txt",
						atMs: 1_760_000_000_000,
					});
					const watchEvents = yield* Fiber.join(watchFiber);
					expect(Array.from(watchEvents)[0]?.kind).toBe("modified");

					const proc = yield* client.exec({
						command: "echo",
						args: ["hi"],
						stdinMode: "stream",
					});
					const procOut = yield* proc.stdout.pipe(Stream.runCollect);
					expect(new TextDecoder().decode(Array.from(procOut)[0] ?? new Uint8Array())).toBe(
						"proc-stdout",
					);
					const windowExit = yield* Effect.exit(
						proc.writeStdin(new Uint8Array(128), { waitForCredit: false, noSplit: true }),
					);
					expect(Exit.isFailure(windowExit)).toBe(true);
					if (Exit.isFailure(windowExit)) {
						const reason = windowExit.cause.reasons[0];
						const err =
							reason && "error" in reason ? (reason.error as SandboxProxyError) : undefined;
						expect(err?.code).toBe("window_exceeded");
					}
					const procExit = yield* proc.waitExit;
					expect(procExit.exitCode).toBe(0);

					const pty = yield* client.openPty({
						command: "/bin/sh",
						args: [],
						cols: 80,
						rows: 24,
					});
					const resized = yield* pty.resize(100, 40);
					expect(resized.cols).toBe(100);
					const ptyOut = yield* pty.output.pipe(Stream.runCollect);
					expect(new TextDecoder().decode(Array.from(ptyOut)[0] ?? new Uint8Array())).toBe(
						"pty-banner",
					);
					yield* pty.close();

					yield* serverHandle.close("teardown");
					yield* serverHandle.waitClosed;
					const afterDisconnect = yield* Effect.exit(client.stat({ path: "note.txt" }));
					expect(Exit.isFailure(afterDisconnect)).toBe(true);
				}),
			),
		);
	});

	test("UJ-23 Durable CodeModeJournal + CodeModeRuntimeLive: 305 sequential keyed appends + mid-run crash replay", async () => {
		const dir = createTempDir("codemode-uj23");
		const threadDir = join(dir, "thread");
		const TARGET_APPENDS = 305;
		const keyedLedger = new Map<string, number>();
		let keyedExecutions = 0;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openFreshJournal(threadDir, {
						runnerInstanceId: "run_cm_1",
					});
					const runtime = yield* makeCodeModeRuntime();

					const parentTask = yield* journal.commitBatch(
						[
							{
								_tag: "UpsertTask",
								conversationId: 1,
								kind: "hudson.tool",
								definitionVersion: 1,
								status: "running",
								phase: "execute",
								inputJson: "{}",
								checkpointJson: "{}",
								createdMs: 1_760_000_000_000,
								updatedMs: 1_760_000_000_000,
							},
						],
						(applied) =>
							applied.outcomes[0]?._tag === "UpsertTask" ? applied.outcomes[0].taskId : 0,
					);
					expect(parentTask._tag).toBe("Committed");
					if (parentTask._tag !== "Committed") return;
					const parentTaskId = parentTask.value;

					const session = yield* openCodeModeJournalSession({
						threadId: DEFAULT_THREAD_ID,
						conversationId: 1 as ConversationId,
						parentTaskId,
						runId: "cm_uj23_305",
						journal,
					});

					const script = `
let sum = 0;
for (let i = 1; i <= ${TARGET_APPENDS}; i++) {
	const res = await tools.ledger_append({ seq: i });
	sum += res.seq;
}
return { count: ${TARGET_APPENDS}, sum };
`;

					const res = yield* runDurableCodeMode({
						runtime,
						session,
						request: {
							source: script,
							seed: 42,
							allowedTools: ["ledger_append"],
						},
						resolveReplayClass: () => "keyed",
						execute: (ctx) =>
							Effect.sync(() => {
								keyedExecutions += 1;
								const seq = Number(ctx.call.args.seq ?? 0);
								keyedLedger.set(ctx.effectKey, seq);
								return {
									content: [{ type: "text", text: JSON.stringify({ seq, key: ctx.effectKey }) }],
									isError: false,
								};
							}),
					});

					expect(keyedExecutions).toBe(TARGET_APPENDS);
					expect(keyedLedger.size).toBe(TARGET_APPENDS);
					expect(session.settledInDeliveryOrder().length).toBe(TARGET_APPENDS);
					expect((res.returnValue as { readonly count?: number })?.count).toBe(TARGET_APPENDS);

					const replaySession = yield* openCodeModeJournalSession({
						threadId: DEFAULT_THREAD_ID,
						conversationId: 1 as ConversationId,
						parentTaskId,
						runId: "cm_uj23_305",
						journal,
					});
					const replayRes = yield* runDurableCodeMode({
						runtime,
						session: replaySession,
						request: {
							source: script,
							seed: 42,
							allowedTools: ["ledger_append"],
						},
						resolveReplayClass: () => "keyed",
						execute: () =>
							Effect.sync(() => {
								keyedExecutions += 1;
								return { content: [{ type: "text", text: '{"seq":0}' }], isError: false };
							}),
					});
					expect(keyedExecutions).toBe(TARGET_APPENDS);
					expect((replayRes.returnValue as { readonly count?: number })?.count).toBe(
						TARGET_APPENDS,
					);

					let crashFirstExecs = 0;
					let crashSecondExecs = 0;
					const crashSession1 = yield* openCodeModeJournalSession({
						threadId: DEFAULT_THREAD_ID,
						conversationId: 1 as ConversationId,
						parentTaskId,
						runId: "cm_mid_crash",
						journal,
					});

					yield* crashSession1.replayOrExecute({
						call: { callId: "nc_1", toolName: "step_one", args: { n: 1 }, wait: true },
						replayClass: "keyed",
						execute: () =>
							Effect.sync(() => {
								crashFirstExecs += 1;
								return { content: [{ type: "text", text: "step-1-settled" }], isError: false };
							}),
					});

					const simulatedCrash = yield* Effect.exit(
						crashSession1.replayOrExecute({
							call: { callId: "nc_2", toolName: "unsafe_step", args: { n: 2 }, wait: true },
							replayClass: "unrepeatable",
							execute: (ctx) =>
								Effect.gen(function* () {
									crashSecondExecs += 1;
									yield* ctx.publishPartial("partial-codemode-progress").pipe(Effect.ignore);
									return yield* Effect.interrupt;
								}),
						}),
					);
					expect(Exit.isFailure(simulatedCrash)).toBe(true);
					expect(crashFirstExecs).toBe(1);
					expect(crashSecondExecs).toBe(1);

					const crashSession2 = yield* openCodeModeJournalSession({
						threadId: DEFAULT_THREAD_ID,
						conversationId: 1 as ConversationId,
						parentTaskId,
						runId: "cm_mid_crash",
						journal,
					});

					const replayedFirst = yield* crashSession2.replayOrExecute({
						call: { callId: "nc_1", toolName: "step_one", args: { n: 1 }, wait: true },
						replayClass: "keyed",
						execute: () =>
							Effect.sync(() => {
								crashFirstExecs += 1;
								return { content: [{ type: "text", text: "must-not-rerun" }], isError: false };
							}),
					});
					expect(replayedFirst.replayed).toBe(true);
					expect(crashFirstExecs).toBe(1);

					const replayedUnsafe = yield* crashSession2.replayOrExecute({
						call: { callId: "nc_2", toolName: "unsafe_step", args: { n: 2 }, wait: true },
						replayClass: "unrepeatable",
						execute: () =>
							Effect.sync(() => {
								crashSecondExecs += 1;
								return { content: [{ type: "text", text: "must-not-rerun" }], isError: false };
							}),
					});
					expect(replayedUnsafe.state).toBe("interrupted");
					expect(crashSecondExecs).toBe(1);
					expect(replayedUnsafe.result.isError).toBe(true);
					expect(replayedUnsafe.result.content[0]?.text).toContain("partial-codemode-progress");
				}),
			),
		);
	});
});

describe("6. Loop-1 Adversarial Review Regressions (P0-1..P0-5 & P1s)", () => {
	test("P0-1: stopTool on parked tool cancels open interaction, appends 1 tool_result, and advances turn cleanly", async () => {
		const dir = createTempDir("reg-p0-1");
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openFreshJournal(join(dir, "thread"));
					const interactionId = "int_p0_1_parked" as InteractionId;
					let execCount = 0;

					const cassette = recordCassette({
						cassetteId: "reg-p0-1-stop-parked",
						mode: "ordered",
						provider: "openai",
						turns: [
							{
								events: makeToolCallEvents("r_p01_1", "call_parked_stop", "gated_op", {}),
								usage: makeUsage(),
							},
							{
								events: makeTextEvents("r_p01_2", ["turn-advanced-after-stop"]),
								usage: makeUsage(),
							},
						],
					});
					const replay = yield* makeReplayProvider(cassette);
					const tools = yield* makeToolRegistry({
						initialTools: [
							makeSimpleTool("gated_op", "unrepeatable", () =>
								Effect.sync(() => {
									execCount += 1;
									return { content: [{ type: "text", text: "must-not-run" }], isError: false };
								}),
							),
						],
					});

					const engine = yield* makeThreadEngine({
						journal,
						provider: replay.provider,
						tools,
						defaultModel: "gpt-5-mini",
						cwd: dir,
						hooks: [
							{
								beforeTool: () =>
									Effect.succeed({
										action: "park",
										interactionId,
										payload: { question: "Approve gated_op?" },
									}),
							},
						],
					});

					yield* engine.deliver({
						requestId: "req-p01-1",
						kind: "input",
						text: "run gated tool",
					});
					const firstRun = yield* engine.runPending();
					expect(firstRun.lastOutcome).toBeUndefined();

					const stopped = yield* engine.stopTool({
						requestId: "req-p01-stop",
						callId: "call_parked_stop",
					});
					expect(stopped.stopped).toBe(true);

					const interactionAfterStop = yield* journal.read((tx) =>
						tx.getInteraction(interactionId),
					);
					expect(interactionAfterStop?.status).toBe("cancelled");

					const lateAnswer = yield* engine.answerInteraction({
						id: interactionId,
						answerId: "ans-late-1",
						resolution: { approved: true },
						by: "owner",
						via: "cli",
					});
					expect(lateAnswer.applied).toBe(false);

					const resumedRun = yield* engine.runPending();
					expect(resumedRun.lastOutcome).toBe("done");
					expect(execCount).toBe(0);

					const entries = yield* journal.read((tx) => tx.listEntries(1));
					const toolResults = entries.filter((e) => e.kind === "tool_result");
					expect(toolResults.length).toBe(1);
					const payload = JSON.parse(toolResults[0]?.payload_json ?? "{}") as Record<
						string,
						unknown
					>;
					expect(payload.interrupted).toBe(true);
				}),
			),
		);
	});

	test("P0-2: answering approval while sibling tool runs never loses wake-up", async () => {
		const dir = createTempDir("reg-p0-2");
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openFreshJournal(join(dir, "thread"));
					const interactionId = "int_p0_2_sibling" as InteractionId;
					const siblingStarted = yield* Deferred.make<void>();
					const siblingRelease = yield* Deferred.make<void>();
					let approvedToolRuns = 0;

					const usage = makeUsage();
					const twoToolEvents: InferenceStreamEvent[] = [
						{ _tag: "ResponseStarted", responseId: "r_p02_1", model: "gpt-5-mini" },
						{ _tag: "ToolCallStart", callId: "call_parked_a", name: "tool_a", outputIndex: 0 },
						{
							_tag: "ToolCallDone",
							callId: "call_parked_a",
							name: "tool_a",
							argumentsJson: "{}",
							outputIndex: 0,
						},
						{ _tag: "ToolCallStart", callId: "call_sibling_b", name: "tool_b", outputIndex: 1 },
						{
							_tag: "ToolCallDone",
							callId: "call_sibling_b",
							name: "tool_b",
							argumentsJson: "{}",
							outputIndex: 1,
						},
						{
							_tag: "ResponseCompleted",
							responseId: "r_p02_1",
							model: "gpt-5-mini",
							stopReason: "tool_calls",
							usage,
							response: {
								responseId: "r_p02_1",
								model: "gpt-5-mini",
								provider: "openai",
								stopReason: "tool_calls",
								text: "",
								toolCalls: [
									{ callId: "call_parked_a", name: "tool_a", argumentsJson: "{}" },
									{ callId: "call_sibling_b", name: "tool_b", argumentsJson: "{}" },
								],
								usage,
							},
						},
					];

					const cassette = recordCassette({
						cassetteId: "reg-p0-2-sibling-wake",
						mode: "ordered",
						provider: "openai",
						turns: [
							{ events: twoToolEvents, usage },
							{ events: makeTextEvents("r_p02_2", ["both-tools-finished"]), usage },
						],
					});
					const replay = yield* makeReplayProvider(cassette);
					const tools = yield* makeToolRegistry({
						initialTools: [
							makeSimpleTool("tool_a", "read", () =>
								Effect.sync(() => {
									approvedToolRuns += 1;
									return { content: [{ type: "text", text: "tool-a-ok" }], isError: false };
								}),
							),
							makeSimpleTool("tool_b", "read", () =>
								Effect.gen(function* () {
									yield* Deferred.succeed(siblingStarted, undefined);
									yield* Deferred.await(siblingRelease);
									return { content: [{ type: "text", text: "tool-b-ok" }], isError: false };
								}),
							),
						],
					});

					const engine = yield* makeThreadEngine({
						journal,
						provider: replay.provider,
						tools,
						defaultModel: "gpt-5-mini",
						cwd: dir,
						hooks: [
							{
								beforeTool: (input) =>
									Effect.succeed(
										input.callId === "call_parked_a"
											? {
													action: "park" as const,
													interactionId,
													payload: { question: "Approve tool_a?" },
												}
											: { action: "run" as const },
									),
							},
						],
					});

					yield* engine.deliver({
						requestId: "req-p02-1",
						kind: "input",
						text: "run parked and sibling",
					});

					const runFiber = yield* Effect.forkChild(engine.runPending());
					yield* Deferred.await(siblingStarted);

					const answered = yield* engine.answerInteraction({
						id: interactionId,
						answerId: "ans-sibling-1",
						resolution: { approved: true },
						by: "owner",
						via: "cli",
					});
					expect(answered.applied).toBe(true);
					expect(answered.taskResumed).toBe(true);

					yield* Deferred.succeed(siblingRelease, undefined);
					const result = yield* Fiber.join(runFiber);
					expect(result.lastOutcome).toBe("done");
					expect(approvedToolRuns).toBe(1);
				}),
			),
		);
	});

	test("P0-3: keyed tool crash recovery passes effectKey and refuses blind re-execution", async () => {
		const dir = createTempDir("reg-p0-3");
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const observedContexts: ToolExecutionContext[] = [];
					const makePayTool = (): RegisteredTool => ({
						name: "pay_invoice",
						description: "keyed payment",
						policy: { replay: "keyed", namespace: "commerce", readOnly: false },
						parameters: {
							type: "object",
							properties: { amount: { type: "number" } },
							additionalProperties: false,
						},
						execute: (_args, ctx) =>
							Effect.sync(() => {
								observedContexts.push(ctx);
								return {
									content: [{ type: "text", text: `paid:${ctx.effectKey ?? "missing"}` }],
									isError: false,
								};
							}),
					});

					const runKeyedCrashScenario = (
						subDir: string,
						recoverKeyedEffect?: Parameters<typeof makeThreadEngine>[0]["recoverKeyedEffect"],
					) =>
						Effect.gen(function* () {
							const jDir = join(dir, subDir);
							const phase1 = yield* Effect.scoped(
								Effect.gen(function* () {
									const j1 = yield* openFreshJournal(jDir, { runnerInstanceId: `run_${subDir}_1` });
									const tools1 = yield* makeToolRegistry({ initialTools: [makePayTool()] });
									const c1 = recordCassette({
										cassetteId: `k1-${subDir}`,
										mode: "ordered",
										provider: "openai",
										turns: [
											{
												events: makeToolCallEvents("r_k_1", "call_pay_1", "pay_invoice", {
													amount: 42,
												}),
												usage: makeUsage(),
											},
										],
									});
									const r1 = yield* makeReplayProvider(c1);
									const e1 = yield* makeThreadEngine({
										journal: j1,
										provider: r1.provider,
										tools: tools1,
										defaultModel: "gpt-5-mini",
										cwd: dir,
										hooks: [
											{
												onCrashCut: (stage) =>
													stage === "unsafeExecute"
														? Effect.die(new Error("simulated crash"))
														: Effect.void,
											},
										],
									});
									yield* e1.deliver({ requestId: `req-${subDir}`, kind: "input", text: "pay" });
									const crashExit = yield* Effect.exit(e1.runPending());
									expect(Exit.isFailure(crashExit)).toBe(true);
									const firstCtxCount = observedContexts.length;
									const firstEffectKey = observedContexts[firstCtxCount - 1]?.effectKey;
									expect(typeof firstEffectKey).toBe("string");
									expect(observedContexts[firstCtxCount - 1]?.isRecovery).toBe(false);
									return { firstCtxCount, firstEffectKey: firstEffectKey as string };
								}),
							);

							return yield* Effect.scoped(
								Effect.gen(function* () {
									const tools2 = yield* makeToolRegistry({ initialTools: [makePayTool()] });
									const c2 = recordCassette({
										cassetteId: `k2-${subDir}`,
										mode: "ordered",
										provider: "openai",
										turns: [
											{ events: makeTextEvents("r_k_2", [`done-${subDir}`]), usage: makeUsage() },
										],
									});
									const r2 = yield* makeReplayProvider(c2);
									const j2 = yield* openFreshJournal(jDir, {
										create: false,
										runnerInstanceId: `run_${subDir}_2`,
									});
									const e2 = yield* makeThreadEngine({
										journal: j2,
										provider: r2.provider,
										tools: tools2,
										defaultModel: "gpt-5-mini",
										cwd: dir,
										...(recoverKeyedEffect !== undefined ? { recoverKeyedEffect } : {}),
									});
									const recRes = yield* e2.runPending();
									expect(recRes.lastOutcome).toBe("done");
									const entries = yield* j2.read((tx) => tx.listEntries(1));
									const toolEntry = entries.find((e) => e.kind === "tool_result");
									return {
										firstEffectKey: phase1.firstEffectKey,
										reinvokedCount: observedContexts.length - phase1.firstCtxCount,
										lastCtx: observedContexts[observedContexts.length - 1],
										toolEntry,
									};
								}),
							);
						});

					const withoutHandler = yield* runKeyedCrashScenario("no-handler");
					expect(withoutHandler.reinvokedCount).toBe(0);
					expect(withoutHandler.toolEntry?.search_text).toContain(withoutHandler.firstEffectKey);
					const noHandlerPayload = JSON.parse(
						withoutHandler.toolEntry?.payload_json ?? "{}",
					) as Record<string, unknown>;
					expect(noHandlerPayload.interrupted).toBe(true);

					const confirmedUnsent = yield* runKeyedCrashScenario("unsent", () =>
						Effect.succeed({ status: "unsent" as const }),
					);
					expect(confirmedUnsent.reinvokedCount).toBe(1);
					expect(confirmedUnsent.lastCtx?.effectKey).toBe(confirmedUnsent.firstEffectKey);
					expect(confirmedUnsent.lastCtx?.isRecovery).toBe(true);

					const alreadySettled = yield* runKeyedCrashScenario("settled", (inp) =>
						Effect.succeed({
							status: "settled" as const,
							result: {
								content: [{ type: "text", text: `reconciled:${inp.effectKey}` }],
								isError: false,
							},
						}),
					);
					expect(alreadySettled.reinvokedCount).toBe(0);
					expect(alreadySettled.toolEntry?.search_text).toContain(
						`reconciled:${alreadySettled.firstEffectKey}`,
					);
				}),
			),
		);
	});

	test("P0-4: codemode-journal reattachable recovery, approved/cancelled reload, digest & deliveryOrder checks", async () => {
		const dir = createTempDir("reg-p0-4");
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openFreshJournal(join(dir, "thread"));
					const parent = yield* journal.commitBatch(
						[
							{
								_tag: "UpsertTask",
								conversationId: 1,
								kind: "hudson.tool",
								definitionVersion: 1,
								status: "running",
								phase: "execute",
								inputJson: "{}",
								checkpointJson: "{}",
								createdMs: 1_760_000_000_000,
								updatedMs: 1_760_000_000_000,
							},
						],
						(applied) =>
							applied.outcomes[0]?._tag === "UpsertTask" ? applied.outcomes[0].taskId : 0,
					);
					expect(parent._tag).toBe("Committed");
					if (parent._tag !== "Committed") return;
					const parentTaskId = parent.value;

					let shellExecs = 0;
					const s1 = yield* openCodeModeJournalSession({
						threadId: DEFAULT_THREAD_ID,
						conversationId: 1 as ConversationId,
						parentTaskId,
						runId: "cm_p04_reattach",
						journal,
					});
					const crashExit = yield* Effect.exit(
						s1.replayOrExecute({
							call: {
								callId: "nc_sh_1",
								toolName: "exec_command",
								args: { cmd: "make" },
								wait: true,
							},
							replayClass: "reattachable",
							execute: () =>
								Effect.gen(function* () {
									shellExecs += 1;
									return yield* Effect.interrupt;
								}),
						}),
					);
					expect(Exit.isFailure(crashExit)).toBe(true);
					expect(shellExecs).toBe(1);

					const s2 = yield* openCodeModeJournalSession({
						threadId: DEFAULT_THREAD_ID,
						conversationId: 1 as ConversationId,
						parentTaskId,
						runId: "cm_p04_reattach",
						journal,
					});
					const lost = yield* s2.replayOrExecute({
						call: {
							callId: "nc_sh_1",
							toolName: "exec_command",
							args: { cmd: "make" },
							wait: true,
						},
						replayClass: "reattachable",
						execute: () =>
							Effect.sync(() => {
								shellExecs += 1;
								return { content: [{ type: "text", text: "must-not-rerun" }], isError: false };
							}),
					});
					expect(shellExecs).toBe(1);
					expect(lost.state).toBe("interrupted");
					expect((lost.result.structured as Record<string, unknown> | undefined)?.code).toBe(
						"reattach_lost",
					);

					const sApprove1 = yield* openCodeModeJournalSession({
						threadId: DEFAULT_THREAD_ID,
						conversationId: 1 as ConversationId,
						parentTaskId,
						runId: "cm_p04_approve",
						journal,
					});
					const intApprove = "int_cm_approve_1" as InteractionId;
					const intDeny = "int_cm_deny_1" as InteractionId;
					let approveExecs = 0;
					let denyExecs = 0;

					const parkedApprove = yield* sApprove1.replayOrExecute({
						call: { callId: "nc_app_1", toolName: "deploy", args: { env: "prod" }, wait: true },
						replayClass: "unrepeatable",
						execute: () =>
							Effect.succeed({
								_tag: "Park" as const,
								park: {
									interactionId: intApprove,
									kind: "approval",
									audience: "owner",
									urgency: "blocking",
									payload: { question: "Approve deploy?" },
								},
							}),
					});
					expect(parkedApprove.state).toBe("parked");

					const parkedDeny = yield* sApprove1.replayOrExecute({
						call: { callId: "nc_deny_1", toolName: "drop_db", args: {}, wait: true },
						replayClass: "unrepeatable",
						execute: () =>
							Effect.succeed({
								_tag: "Park" as const,
								park: {
									interactionId: intDeny,
									kind: "approval",
									audience: "owner",
									urgency: "blocking",
									payload: { question: "Approve drop_db?" },
								},
							}),
					});
					expect(parkedDeny.state).toBe("parked");

					yield* answerInteractionCas(journal, {
						id: intApprove,
						answerId: "ans-cm-1",
						resolution: { approved: true, note: "ship-it" },
						by: "owner",
						via: "cli",
						unparkTask: true,
					});
					yield* answerInteractionCas(journal, {
						id: intDeny,
						answerId: "ans-cm-2",
						resolution: { approved: false, reason: "nope" },
						by: "owner",
						via: "cli",
						unparkTask: true,
					});

					const sApprove2 = yield* openCodeModeJournalSession({
						threadId: DEFAULT_THREAD_ID,
						conversationId: 1 as ConversationId,
						parentTaskId,
						runId: "cm_p04_approve",
						journal,
					});
					const approvedOut = yield* sApprove2.replayOrExecute({
						call: { callId: "nc_app_1", toolName: "deploy", args: { env: "prod" }, wait: true },
						replayClass: "unrepeatable",
						execute: (ctx) =>
							Effect.sync(() => {
								approveExecs += 1;
								expect(ctx.interactionResolution?.note).toBe("ship-it");
								return { content: [{ type: "text", text: "deployed" }], isError: false };
							}),
					});
					expect(approvedOut.state).toBe("settled");
					expect(approveExecs).toBe(1);

					const deniedOut = yield* sApprove2.replayOrExecute({
						call: { callId: "nc_deny_1", toolName: "drop_db", args: {}, wait: true },
						replayClass: "unrepeatable",
						execute: () =>
							Effect.sync(() => {
								denyExecs += 1;
								return { content: [{ type: "text", text: "must-not-run" }], isError: false };
							}),
					});
					expect(denyExecs).toBe(0);
					expect(deniedOut.result.isError).toBe(true);
					expect((deniedOut.result.structured as Record<string, unknown> | undefined)?.code).toBe(
						"denied",
					);

					const sOrder = yield* openCodeModeJournalSession({
						threadId: DEFAULT_THREAD_ID,
						conversationId: 1 as ConversationId,
						parentTaskId,
						runId: "cm_p04_approve",
						journal,
					});
					const badDigestExit = yield* Effect.exit(
						sOrder.replayOrExecute({
							call: {
								callId: "nc_app_1",
								toolName: "deploy",
								args: { env: "tampered" },
								wait: true,
							},
							replayClass: "unrepeatable",
							execute: () => Effect.succeed({ content: [], isError: false }),
						}),
					);
					expect(Exit.isFailure(badDigestExit)).toBe(true);

					const outOfOrderExit = yield* Effect.exit(
						sOrder.replayOrExecute({
							call: { callId: "nc_deny_1", toolName: "drop_db", args: {}, wait: true },
							replayClass: "unrepeatable",
							execute: () => Effect.succeed({ content: [], isError: false }),
						}),
					);
					expect(Exit.isFailure(outOfOrderExit)).toBe(true);
				}),
			),
		);
	});

	test("P0-5: readSafeWorkspaceAsset rejects parent-symlink traversal and expanded credential denylist", async () => {
		const dir = createTempDir("reg-p0-5");
		const ws = join(dir, "ws");
		const outsideDir = join(dir, "outside-dir");
		mkdirSync(ws, { recursive: true, mode: 0o700 });
		mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
		writeFileSync(join(outsideDir, "secret.txt"), "escaped", "utf8");
		symlinkSync(outsideDir, join(ws, "parent_link"));

		const deniedPaths = [
			".git-credentials",
			".git/config",
			"id_ecdsa",
			"id_dsa",
			"id_ed25519_sk",
			"tls/server.key",
			".kube/config",
			".docker/config.json",
			".pgpass",
			".config/gh/hosts.yml",
		];
		for (const rel of deniedPaths) {
			const full = join(ws, rel);
			mkdirSync(resolve(full, ".."), { recursive: true, mode: 0o700 });
			writeFileSync(full, "secret", "utf8");
		}
		mkdirSync(join(ws, "nested", "ok"), { recursive: true, mode: 0o700 });
		writeFileSync(join(ws, "nested", "ok", "file.txt"), "safe-nested", "utf8");

		await Effect.runPromise(
			Effect.gen(function* () {
				const ok = yield* readSafeWorkspaceAsset(ws, "nested/ok/file.txt");
				expect(new TextDecoder().decode(ok.bytes)).toBe("safe-nested");

				const parentSym = yield* Effect.exit(readSafeWorkspaceAsset(ws, "parent_link/secret.txt"));
				expect(Exit.isFailure(parentSym)).toBe(true);

				for (const rel of deniedPaths) {
					const denied = yield* Effect.exit(readSafeWorkspaceAsset(ws, rel));
					expect(Exit.isFailure(denied)).toBe(true);
				}
			}),
		);
	});

	test("P1-1: Claude sandbox settings, CLAUDE_CONFIG_DIR, fast-fail on CLI exit between turns, ACP -32601 & pgid guard", async () => {
		const dir = createTempDir("reg-p1-1");
		const ws = join(dir, "ws");
		const hudsonHome = join(dir, "hudson-home");
		mkdirSync(ws, { recursive: true, mode: 0o700 });
		mkdirSync(hudsonHome, { recursive: true, mode: 0o700 });

		const claudeFake = createFakeProcessTransport({
			onExecCapture: () => ({
				exitCode: 0,
				stdout: JSON.stringify({
					loggedIn: true,
					subscriptionType: "max",
					authMethod: "claude.ai",
				}),
				stderr: "",
			}),
			onStdinLine: (line, ctrl) => {
				const msg = JSON.parse(line) as Record<string, unknown>;
				if (msg.type === "user") {
					ctrl.emitStdout(JSON.stringify({ type: "system", subtype: "init", session_id: "c_1" }));
					ctrl.emitStdout(
						JSON.stringify({
							type: "result",
							subtype: "success",
							is_error: false,
							usage: { input_tokens: 1, output_tokens: 1 },
						}),
					);
				}
			},
		});

		const agyReplies = new Map<number | string, Record<string, unknown>>();
		const agyFake = createFakeProcessTransport({
			onStdinLine: (line, ctrl) => {
				const msg = JSON.parse(line) as {
					readonly id?: number | string;
					readonly method?: string;
					readonly error?: Record<string, unknown>;
				};
				if (msg.id !== undefined && msg.method === undefined) {
					agyReplies.set(msg.id, msg as unknown as Record<string, unknown>);
					return;
				}
				if (msg.method === "initialize") {
					ctrl.emitStdout(
						JSON.stringify({
							jsonrpc: "2.0",
							id: msg.id,
							result: { protocolVersion: 1, agentInfo: { version: "1.6.0" } },
						}),
					);
				} else if (msg.method === "session/new") {
					ctrl.emitStdout(
						JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy_s1" } }),
					);
				} else if (msg.method === "session/prompt") {
					ctrl.emitStdout(
						JSON.stringify({
							jsonrpc: "2.0",
							id: "rev_write",
							method: "fs/write_text_file",
							params: { path: "x.txt", content: "no" },
						}),
					);
					ctrl.emitStdout(
						JSON.stringify({
							jsonrpc: "2.0",
							id: "rev_term",
							method: "terminal/create",
							params: {},
						}),
					);
					ctrl.emitStdout(
						JSON.stringify({
							jsonrpc: "2.0",
							id: msg.id,
							result: { stopReason: "end_turn" },
						}),
					);
				}
			},
		});

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const claudeDriver = new ClaudeCliDriver({
						transport: claudeFake.transport,
						binaryPath: "/fake/claude",
						hudsonHome,
						hostId: DEFAULT_HOST_ID,
					});
					const claudeSession = yield* claudeDriver.open({
						harness: "claude",
						threadId: DEFAULT_THREAD_ID,
						conversationId: 1 as ConversationId,
						cwd: ws,
					});

					const spawnReq = claudeFake.spawnRequests[0];
					expect(spawnReq).toBeDefined();
					expect(spawnReq?.env.CLAUDE_CONFIG_DIR).toBeUndefined();
					const settingSourcesIdx = spawnReq?.args.indexOf("--setting-sources") ?? -1;
					expect(settingSourcesIdx).toBeGreaterThan(-1);
					expect(spawnReq?.args[settingSourcesIdx + 1]).toBe("");
					const settingsIdx = spawnReq?.args.indexOf("--settings") ?? -1;
					expect(settingsIdx).toBeGreaterThan(-1);
					const parsedSettings = JSON.parse(spawnReq?.args[settingsIdx + 1] ?? "{}") as {
						readonly sandbox?: { readonly allowUnsandboxedCommands?: boolean };
						readonly permissions?: { readonly deny?: readonly string[] };
					};
					expect(parsedSettings.sandbox?.allowUnsandboxedCommands).toBe(false);
					expect(parsedSettings.permissions?.deny?.some((rule) => rule.startsWith("Read(//"))).toBe(
						true,
					);

					yield* claudeSession
						.runTurn({ promptText: "turn 1", humanToken: "ht_1" })
						.pipe(Stream.runDrain);
					claudeFake.finish({ exitCode: 1, signalCode: null });
					const claudeAfterExit = yield* Effect.exit(
						claudeSession
							.runTurn({ promptText: "turn 2 after exit", humanToken: "ht_2" })
							.pipe(Stream.runDrain),
					).pipe(Effect.timeoutOption(Duration.seconds(2)));
					expect(Option.isSome(claudeAfterExit)).toBe(true);
					if (Option.isSome(claudeAfterExit)) {
						expect(Exit.isFailure(claudeAfterExit.value)).toBe(true);
					}

					const agyDriver = new AntigravityAcpDriver({
						transport: agyFake.transport,
						binaryPath: "/fake/agy",
						hudsonHome,
						hostId: DEFAULT_HOST_ID,
					});
					const agySession = yield* agyDriver.open({
						harness: "antigravity",
						threadId: DEFAULT_THREAD_ID,
						conversationId: 1 as ConversationId,
						cwd: ws,
					});
					yield* agySession
						.runTurn({ promptText: "turn 1", humanToken: "ht_a1" })
						.pipe(Stream.runDrain);
					expect(
						(agyReplies.get("rev_write")?.error as { readonly code?: number } | undefined)?.code,
					).toBe(-32601);
					expect(
						(agyReplies.get("rev_term")?.error as { readonly code?: number } | undefined)?.code,
					).toBe(-32601);

					agyFake.finish({ exitCode: 1, signalCode: null });
					const agyAfterExit = yield* Effect.exit(
						agySession
							.runTurn({ promptText: "turn 2 after exit", humanToken: "ht_a2" })
							.pipe(Stream.runDrain),
					).pipe(Effect.timeoutOption(Duration.seconds(2)));
					expect(Option.isSome(agyAfterExit)).toBe(true);
					if (Option.isSome(agyAfterExit)) {
						expect(Exit.isFailure(agyAfterExit.value)).toBe(true);
					}

					let signalsSent = 0;
					const guardProbe = {
						readStartSignature: () =>
							Effect.succeed({ pgid: 0, startSignature: "sig", command: "fake" }),
						sendGroupSignal: () => {
							signalsSent += 1;
							return true;
						},
					};
					const refusedPgid = yield* terminateProcessGroup(
						{
							pid: 1234,
							pgid: 1,
							bootId: "boot_a",
							startSignature: "sig",
							binaryPath: "/fake",
							runInstanceId: "r1",
						},
						{ expectedBootId: "boot_a", probe: guardProbe },
					);
					const refusedMissingBoot = yield* terminateProcessGroup(
						{
							pid: 1234,
							pgid: 1234,
							startSignature: "sig",
							binaryPath: "/fake",
							runInstanceId: "r2",
						},
						{ expectedBootId: "boot_a", probe: guardProbe },
					);
					expect(refusedPgid).toBe(false);
					expect(refusedMissingBoot).toBe(false);
					expect(signalsSent).toBe(0);
				}),
			),
		);
	});

	test("P1-3: sandbox-proxy 200 unconsumed watch events do not stall RPCs/close, and post-close requests are rejected", async () => {
		let backendReadCount = 0;
		const watchBurst = Array.from({ length: 200 }, (_, idx) => ({
			kind: "modified" as const,
			path: `file_${idx}.txt`,
		}));

		const backend: SandboxProxyBackend = {
			fsRead: () =>
				Effect.sync(() => {
					backendReadCount += 1;
					return {
						result: { bytesRead: 2, eof: true, totalSize: 2, mtimeMs: 1_760_000_000_000 },
						body: new TextEncoder().encode("ok"),
					};
				}),
			fsWatch: () =>
				Effect.succeed({
					watchId: "w_burst_1",
					events: Stream.fromIterable(watchBurst),
					close: Effect.void,
				}),
		};

		const closedResult = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const pair = yield* createDuplexTransportPair();
					const serverFiber = yield* Effect.forkChild(
						serveSandboxProxy({
							permits: (method) => /^(fs|pty|proc)\./u.test(method),
							transport: pair.server,
							authToken: "proxy-token",
							workspaceRoot: "/ws",
							backend,
						}),
					);
					const client = yield* connectSandboxProxy({
						transport: pair.client,
						authToken: "proxy-token",
					});
					const server = yield* Fiber.join(serverFiber);

					yield* client.watch({ path: "." });
					const readRes = yield* client
						.readFile({ path: "ok.txt" })
						.pipe(Effect.timeoutOption(Duration.seconds(2)));
					expect(Option.isSome(readRes)).toBe(true);
					expect(backendReadCount).toBe(1);

					yield* server.close("done");
					const countBeforePostClose = backendReadCount;
					const postClose = yield* Effect.exit(client.readFile({ path: "after-close.txt" })).pipe(
						Effect.timeoutOption(Duration.seconds(2)),
					);
					expect(Option.isSome(postClose)).toBe(true);
					if (Option.isSome(postClose)) {
						expect(Exit.isFailure(postClose.value)).toBe(true);
					}
					expect(backendReadCount).toBe(countBeforePostClose);
					return true;
				}),
			).pipe(Effect.timeoutOption(Duration.seconds(3))),
		);
		expect(Option.isSome(closedResult)).toBe(true);
	});

	test("P1-4: engine.close() fails queued callers cleanly and interrupt cancels open interactions", async () => {
		const dir = createTempDir("reg-p1-4");
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openFreshJournal(join(dir, "thread"));
					const interactionId = "int_p1_4_interrupt" as InteractionId;

					const cassette = recordCassette({
						cassetteId: "reg-p1-4-int",
						mode: "ordered",
						provider: "openai",
						turns: [
							{
								events: makeToolCallEvents("r_p14_1", "call_p14", "gated_p14", {}),
								usage: makeUsage(),
							},
						],
					});
					const replay = yield* makeReplayProvider(cassette);
					const tools = yield* makeToolRegistry({
						initialTools: [
							makeSimpleTool("gated_p14", "unrepeatable", () =>
								Effect.succeed({ content: [{ type: "text", text: "ok" }], isError: false }),
							),
						],
					});

					const engine = yield* makeThreadEngine({
						journal,
						provider: replay.provider,
						tools,
						defaultModel: "gpt-5-mini",
						cwd: dir,
						hooks: [
							{
								beforeTool: () =>
									Effect.succeed({
										action: "park",
										interactionId,
										payload: { question: "Approve?" },
									}),
							},
						],
					});

					yield* engine.deliver({ requestId: "req-p14-1", kind: "input", text: "start" });
					yield* engine.runPending();

					const openBefore = yield* journal.read((tx) => tx.getInteraction(interactionId));
					expect(openBefore?.status).toBe("open");

					yield* engine.interrupt({
						requestId: "req-p14-int",
						actor: "owner",
						queuePolicy: "withdraw",
					});

					const afterInt = yield* journal.read((tx) => tx.getInteraction(interactionId));
					expect(afterInt?.status).toBe("cancelled");

					const lateAns = yield* engine.answerInteraction({
						id: interactionId,
						answerId: "ans-p14-late",
						resolution: { approved: true },
						by: "owner",
						via: "cli",
					});
					expect(lateAns.applied).toBe(false);

					const queuedDeliveries = yield* Effect.forEach(["q1", "q2", "q3", "q4"], (id) =>
						Effect.forkChild(
							Effect.exit(
								engine.deliver({
									requestId: `req-close-${id}`,
									kind: "input",
									text: id,
								}),
							),
						),
					);
					yield* engine.close;
					const exits = yield* Effect.forEach(queuedDeliveries, (fiber) => Fiber.join(fiber)).pipe(
						Effect.timeoutOption(Duration.seconds(2)),
					);
					expect(Option.isSome(exits)).toBe(true);
				}),
			),
		);
	});

	test("L2-N1: external runtime follow-up & mid-turn steer deliveries never lose messages across inbox read/commit window", async () => {
		const dir = createTempDir("l2-n1-inbox-race");
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const rawJournal = yield* openFreshJournal(dir);
					yield* rawJournal.commitBatch(
						[
							{
								_tag: "CreateDocument",
								kind: HARNESS_DOC_KIND,
								definitionVersion: 1,
								scopeKind: "conversation",
								ownerId: 1,
								isFamily: false,
								historyMode: "latest",
								forkMode: "initial",
								initialPayloadJson: JSON.stringify({
									harness: "codex",
									model: "gpt-5.2",
									autonomy: "autonomous",
								}),
							},
						],
						() => undefined,
					);

					let triggerDeliverInFollowUpWindow = false;
					let followUpWindowFired = false;
					const delayedDeliverFiberRef: { fiber?: Fiber.Fiber<unknown, unknown> } = {};
					const wrappedJournal: typeof rawJournal = {
						...rawJournal,
						commitBatch: (ops, project) =>
							Effect.gen(function* () {
								const isInboxWrite = ops.some(
									(op) => op._tag === "WriteDocRevision" || op._tag === "CreateDocument",
								);
								if (triggerDeliverInFollowUpWindow && isInboxWrite && !followUpWindowFired) {
									followUpWindowFired = true;
									delayedDeliverFiberRef.fiber = yield* Effect.forkChild(
										runtime.deliver(1, {
											requestId: "req-n1-m3",
											kind: "input",
											text: "MSG-THREE",
											whenBusy: "follow_up",
											sender: { kind: "owner_device", id: "dev-1", humanVerified: true },
										}),
									);
									yield* Effect.yieldNow;
								}
								return yield* rawJournal.commitBatch(ops, project);
							}),
					};

					const seenPrompts: string[] = [];
					const seenSteers: string[] = [];
					const turn1Running = yield* Deferred.make<void>();
					const releaseTurn1 = yield* Deferred.make<void>();

					const runtime = yield* makeExternalHarnessRuntime({
						threadId: DEFAULT_THREAD_ID,
						hostId: DEFAULT_HOST_ID,
						journal: wrappedJournal,
						cwdForConversation: () => Effect.succeed(dir),
						openDriver: () =>
							Effect.succeed({
								kind: "codex" as const,
								autonomy: "autonomous" as const,
								capabilities: {
									midTurnSteer: true,
									nativeFork: false,
									nativeRewind: false,
									nativeCompact: false,
									dynamicMode: false,
									historyInjection: false,
									singleToolCancel: false,
								},
								processIdentity: () => undefined,
								runTurn: (req) =>
									Stream.unwrap(
										Effect.gen(function* () {
											seenPrompts.push(req.promptText);
											if (seenPrompts.length === 1) {
												yield* Deferred.succeed(turn1Running, undefined);
												yield* Deferred.await(releaseTurn1);
												triggerDeliverInFollowUpWindow = true;
											}
											return Stream.fromIterable([
												{ _tag: "TextDelta" as const, delta: `ack:${req.promptText}` },
												{ _tag: "TurnCompleted" as const, outcome: "answered" as const },
											]);
										}),
									),
								steerTurn: (req) =>
									Effect.sync(() => {
										seenSteers.push(req.text);
									}),
								interruptTurn: () => Effect.void,
							}),
					});

					const d1 = yield* runtime.deliver(1, {
						requestId: "req-n1-m1",
						kind: "input",
						text: "MSG-ONE",
						sender: { kind: "owner_device", id: "dev-1", humanVerified: true },
					});
					expect(d1.placed).toBe("run");

					const firstTask = yield* rawJournal.read((tx) =>
						tx.listTasks({ conversationId: 1 }).find((t) => t.kind === EXTERNAL_RUN_TASK_KIND),
					);
					expect(firstTask).toBeDefined();
					if (!firstTask) return;

					const runFiber = yield* Effect.forkChild(runtime.runExternalTask(1, firstTask.id));
					yield* Deferred.await(turn1Running);

					const d2 = yield* runtime.deliver(1, {
						requestId: "req-n1-m2",
						kind: "input",
						text: "MSG-TWO",
						whenBusy: "follow_up",
						sender: { kind: "owner_device", id: "dev-1", humanVerified: true },
					});
					expect(d2.placed).toBe("follow_up");

					const dSteer = yield* runtime.deliver(1, {
						requestId: "req-n1-steer",
						kind: "steer",
						text: "STEER-ONE",
						whenBusy: "steer",
						sender: { kind: "owner_device", id: "dev-1", humanVerified: true },
					});
					expect(dSteer.placed).toBe("steer");

					const d4 = yield* runtime.deliver(1, {
						requestId: "req-n1-m4",
						kind: "input",
						text: "MSG-FOUR",
						whenBusy: "follow_up",
						sender: { kind: "owner_device", id: "dev-1", humanVerified: true },
					});
					expect(d4.placed).toBe("follow_up");

					yield* Deferred.succeed(releaseTurn1, undefined);
					const res = yield* Fiber.join(runFiber);
					expect(res.outcome).toBe("answered");

					if (delayedDeliverFiberRef.fiber) {
						yield* Fiber.join(delayedDeliverFiberRef.fiber);
					}

					const extraTasks = yield* rawJournal.read((tx) =>
						tx
							.listTasks({ conversationId: 1 })
							.filter((t) => t.kind === EXTERNAL_RUN_TASK_KIND && t.status === "queued"),
					);
					for (const task of extraTasks) {
						yield* runtime.runExternalTask(1, task.id);
					}

					const allDelivered = [...seenPrompts, ...seenSteers].join("\n");
					expect(allDelivered).toContain("MSG-ONE");
					expect(allDelivered).toContain("MSG-TWO");
					expect(allDelivered).toContain("MSG-THREE");
					expect(allDelivered).toContain("MSG-FOUR");
					expect(allDelivered).toContain("STEER-ONE");

					const remainingQueued = yield* rawJournal.read((tx) =>
						tx.all<{ readonly id: number }>(
							"SELECT id FROM thread_submissions WHERE conversation_id = 1 AND status = 'queued'",
						),
					);
					expect(remainingQueued).toHaveLength(0);
				}),
			),
		);
	});

	test("L2-N2: Code Mode keyed nested calls never blind-rerun after crash without confirmed Unsent", async () => {
		const dir = createTempDir("l2-n2-codemode-keyed");
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openFreshJournal(dir);
					const parentTask = yield* journal.commitBatch(
						[
							{
								_tag: "UpsertTask",
								conversationId: 1,
								kind: "hudson.tool",
								definitionVersion: 1,
								status: "running",
								phase: "execute",
								inputJson: "{}",
								checkpointJson: "{}",
								createdMs: 1_760_000_000_000,
								updatedMs: 1_760_000_000_000,
							},
						],
						(applied) =>
							applied.outcomes[0]?._tag === "UpsertTask" ? applied.outcomes[0].taskId : 0,
					);
					const parentTaskId = parentTask._tag === "Committed" ? parentTask.value : 0;

					const s1 = yield* openCodeModeJournalSession({
						threadId: DEFAULT_THREAD_ID,
						conversationId: 1 as ConversationId,
						parentTaskId,
						runId: "cm_l2_n2",
						journal,
					});

					let execNoProbe = 0;
					let execNoneReconcile = 0;
					let execUnsent = 0;
					let execSettled = 0;

					for (const spec of [
						{ id: "k_noprobe", inc: () => (execNoProbe += 1) },
						{ id: "k_none", inc: () => (execNoneReconcile += 1) },
						{ id: "k_unsent", inc: () => (execUnsent += 1) },
						{ id: "k_settled", inc: () => (execSettled += 1) },
					]) {
						const crashed = yield* Effect.exit(
							s1.replayOrExecute({
								call: {
									callId: spec.id,
									toolName: "keyed_charge",
									args: { id: spec.id },
									wait: true,
								},
								replayClass: "keyed",
								execute: () =>
									Effect.gen(function* () {
										spec.inc();
										return yield* Effect.interrupt;
									}),
							}),
						);
						expect(Exit.isFailure(crashed)).toBe(true);
					}

					const s2 = yield* openCodeModeJournalSession({
						threadId: DEFAULT_THREAD_ID,
						conversationId: 1 as ConversationId,
						parentTaskId,
						runId: "cm_l2_n2",
						journal,
					});

					const rNoProbe = yield* s2.replayOrExecute({
						call: {
							callId: "k_noprobe",
							toolName: "keyed_charge",
							args: { id: "k_noprobe" },
							wait: true,
						},
						replayClass: "keyed",
						execute: () => {
							execNoProbe += 1;
							return Effect.succeed({ content: [{ type: "text", text: "rerun" }], isError: false });
						},
					});
					expect(execNoProbe).toBe(1);
					expect(rNoProbe.state).toBe("interrupted");
					expect((rNoProbe.result.structured as Record<string, unknown> | undefined)?.code).toBe(
						"keyed_recovery_unknown",
					);

					const rNone = yield* s2.replayOrExecute({
						call: {
							callId: "k_none",
							toolName: "keyed_charge",
							args: { id: "k_none" },
							wait: true,
						},
						replayClass: "keyed",
						reconcile: () => Effect.succeed(Option.none()),
						execute: () => {
							execNoneReconcile += 1;
							return Effect.succeed({ content: [{ type: "text", text: "rerun" }], isError: false });
						},
					});
					expect(execNoneReconcile).toBe(1);
					expect(rNone.state).toBe("interrupted");
					expect((rNone.result.structured as Record<string, unknown> | undefined)?.code).toBe(
						"keyed_recovery_unknown",
					);

					const rSettled = yield* s2.replayOrExecute({
						call: {
							callId: "k_settled",
							toolName: "keyed_charge",
							args: { id: "k_settled" },
							wait: true,
						},
						replayClass: "keyed",
						recoverKeyedEffect: (key) =>
							Effect.succeed({
								_tag: "Settled" as const,
								result: { content: [{ type: "text", text: `settled:${key}` }], isError: false },
							}),
						execute: () => {
							execSettled += 1;
							return Effect.succeed({ content: [{ type: "text", text: "rerun" }], isError: false });
						},
					});
					expect(execSettled).toBe(1);
					expect(rSettled.state).toBe("settled");
					expect(rSettled.reconciled).toBe(true);

					const rUnsent = yield* s2.replayOrExecute({
						call: {
							callId: "k_unsent",
							toolName: "keyed_charge",
							args: { id: "k_unsent" },
							wait: true,
						},
						replayClass: "keyed",
						recoverKeyedEffect: () => Effect.succeed({ _tag: "Unsent" as const }),
						execute: (ctx) => {
							execUnsent += 1;
							expect(ctx.isRecovery).toBe(true);
							return Effect.succeed({
								content: [{ type: "text", text: `resent:${ctx.effectKey}` }],
								isError: false,
							});
						},
					});
					expect(execUnsent).toBe(2);
					expect(rUnsent.state).toBe("settled");
				}),
			),
		);
	});

	test("L3-B1/B2/B3: startup queued follow-up delivered once, openDriver failure locked, and ACP option kind enforced", async () => {
		const dir = createTempDir("l3-b123");
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openFreshJournal(dir);
					yield* journal.commitBatch(
						[
							{
								_tag: "CreateDocument",
								kind: HARNESS_DOC_KIND,
								definitionVersion: 1,
								scopeKind: "conversation",
								ownerId: 1,
								isFamily: false,
								historyMode: "latest",
								forkMode: "initial",
								initialPayloadJson: JSON.stringify({
									harness: "codex",
									model: "gpt-5.2",
									autonomy: "autonomous",
								}),
							},
						],
						() => undefined,
					);

					const seenPrompts: string[] = [];
					const runtime = yield* makeExternalHarnessRuntime({
						threadId: DEFAULT_THREAD_ID,
						hostId: DEFAULT_HOST_ID,
						journal,
						cwdForConversation: () => Effect.succeed(dir),
						openDriver: () =>
							Effect.succeed({
								kind: "codex" as const,
								autonomy: "autonomous" as const,
								capabilities: {
									midTurnSteer: true,
									nativeFork: false,
									nativeRewind: false,
									nativeCompact: false,
									dynamicMode: false,
									historyInjection: false,
									singleToolCancel: false,
								},
								processIdentity: () => undefined,
								runTurn: (req) =>
									Stream.unwrap(
										Effect.sync(() => {
											seenPrompts.push(req.promptText);
											return Stream.fromIterable([
												{ _tag: "TextDelta" as const, delta: "ok" },
												{ _tag: "TurnCompleted" as const, outcome: "answered" as const },
											]);
										}),
									),
								interruptTurn: () => Effect.void,
							}),
					});

					yield* runtime.deliver(1, {
						requestId: "req-b1-1",
						kind: "input",
						text: "MSG-ONE",
						sender: { kind: "owner_device", id: "dev-1", humanVerified: true },
					});
					yield* runtime.deliver(1, {
						requestId: "req-b1-2",
						kind: "input",
						text: "MSG-TWO",
						whenBusy: "follow_up",
						sender: { kind: "owner_device", id: "dev-1", humanVerified: true },
					});

					const task = yield* journal.read((tx) =>
						tx.listTasks({ conversationId: 1 }).find((t) => t.kind === EXTERNAL_RUN_TASK_KIND),
					);
					expect(task).toBeDefined();
					if (!task) return;

					const res = yield* runtime.runExternalTask(1, task.id);
					expect(res.outcome).toBe("answered");
					expect(seenPrompts).toEqual(["MSG-ONE\n\nMSG-TWO"]);

					const userEntries = yield* journal.read((tx) =>
						tx.all<{ readonly id: number }>(
							"SELECT id FROM thread_entries WHERE conversation_id = 1 AND kind = 'user'",
						),
					);
					expect(userEntries).toHaveLength(2);

					const stillQueued = yield* journal.read((tx) =>
						tx.all<{ readonly id: number }>(
							"SELECT id FROM thread_submissions WHERE conversation_id = 1 AND status = 'queued'",
						),
					);
					expect(stillQueued).toHaveLength(0);

					yield* journal.commitBatch(
						[
							{
								_tag: "SubmitInput",
								conversationId: 1,
								requestId: "req-b1-orphan",
								kind: "input",
								status: "queued",
								payloadJson: JSON.stringify({
									text: "ORPHAN-1",
									whenBusy: "follow_up",
									onAbort: "keep",
								}),
								createdMs: 1_760_000_000_500,
							},
						],
						() => undefined,
					);
					const rescued = yield* recoverExternalRuns(journal, { emitRunEndEntry: true });
					expect(rescued).toBe(1);
					const rescuedTask = yield* journal.read((tx) =>
						tx
							.listTasks({ conversationId: 1 })
							.find((t) => t.kind === EXTERNAL_RUN_TASK_KIND && t.status === "queued"),
					);
					expect(rescuedTask).toBeDefined();
					if (rescuedTask) {
						yield* runtime.runExternalTask(1, rescuedTask.id);
					}
					expect(seenPrompts).toEqual(["MSG-ONE\n\nMSG-TWO", "ORPHAN-1"]);
				}),
			),
		);
	});

	test("Whole-Phase Ring 2 Integration (P1-1..P1-6): end-to-end 5-layer prompt, custom lark apply_patch, 61KB boundToolResult, exit-78 ambient key, stream_lost & external runtime cleanup", async () => {
		const dir = createTempDir("r2-whole-phase");
		const bigSecretFile = join(dir, "huge.txt");
		const bigLines = Array.from(
			{ length: 900 },
			(_, idx) => `line-${String(idx).padStart(4, "0")}-${"A".repeat(60)}`,
		).join("\n");
		const bigBody = `SECRET=sk_live_planted_secret_999\n${bigLines}\nTAIL_MARKER`;
		writeFileSync(bigSecretFile, bigBody, "utf8");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const emptyKeyBoot = yield* Effect.exit(
						dispatchRunnerBoot(
							{
								mode: "view",
								threadId: DEFAULT_THREAD_ID,
								directory: dir,
								hostId: DEFAULT_HOST_ID,
								runnerInstanceId: "run_env_test",
								runnerVersion: "1.0.0",
								spawnSecret: "sec",
								expectedPlacementEpoch: 1,
								kind: "thread",
								harness: "native",
							},
							{ env: { OPENAI_API_KEY: "" } },
						),
					);
					expect(Exit.isFailure(emptyKeyBoot)).toBe(true);
					if (Exit.isFailure(emptyKeyBoot)) {
						const err = Cause.squash(emptyKeyBoot.cause) as {
							readonly code?: string;
							readonly exitCode?: number;
						};
						expect(err.code).toBe("ambient_api_key");
						expect(err.exitCode).toBe(78);
					}

					const capturedRequests: InferenceRequest[] = [];
					const spilledPayloads: Uint8Array[] = [];
					let failSpill = false;
					let callIndex = 0;
					const customPatchBody =
						"*** Begin Patch\n*** Add File: created_by_custom.txt\n+hello lark\n*** End Patch\n";
					const capturingProvider: InferenceProviderService = {
						provider: "openai",
						stream: (req) => {
							capturedRequests.push(req);
							const turnIdx = callIndex++;
							if (turnIdx === 0) {
								return Stream.fromIterable(
									makeToolCallEvents("resp-wp-1", "tc_read_big", "read", { path: "huge.txt" }),
								);
							}
							if (turnIdx === 1) {
								return observeOpenAIResponsesStream(
									Stream.fromIterable([
										{
											event: "response.created",
											data: JSON.stringify({
												type: "response.created",
												response: { id: "resp-wp-custom", model: req.model },
											}),
										},
										{
											event: "response.output_item.added",
											data: JSON.stringify({
												type: "response.output_item.added",
												output_index: 0,
												item: {
													type: "custom_tool_call",
													id: "item_patch_1",
													call_id: "tc_patch_custom",
													name: "apply_patch",
												},
											}),
										},
										{
											event: "response.custom_tool_call_input.done",
											data: JSON.stringify({
												type: "response.custom_tool_call_input.done",
												output_index: 0,
												item_id: "item_patch_1",
												input: customPatchBody,
											}),
										},
										{
											event: "response.completed",
											data: JSON.stringify({
												type: "response.completed",
												response: {
													id: "resp-wp-custom",
													model: req.model,
													usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
												},
											}),
										},
									]),
									{ model: req.model },
								);
							}
							if (turnIdx === 2) {
								return Stream.fromIterable(makeTextEvents("resp-wp-2", ["bounded-and-patched-ok"]));
							}
							if (turnIdx === 3) {
								return Stream.fromIterable(
									makeToolCallEvents("resp-wp-spillfail", "tc_read_spillfail", "read", {
										path: "huge.txt",
									}),
								);
							}
							if (turnIdx === 4) {
								return Stream.fromIterable(makeTextEvents("resp-wp-spillfail-done", ["ok"]));
							}
							return Stream.fromIterable([
								{ _tag: "ResponseStarted" as const, responseId: "resp-wp-eof", model: req.model },
								{ _tag: "TextDelta" as const, delta: "partial-without-done", outputIndex: 0 },
							]);
						},
						complete: () =>
							Effect.fail(
								new InferenceFailure({
									code: "bad_request",
									message: "not used",
									fatal: true,
									retryOwner: "none",
								}),
							),
					};

					const booted = yield* dispatchRunnerBoot(
						{
							mode: "work",
							threadId: DEFAULT_THREAD_ID,
							directory: dir,
							hostId: DEFAULT_HOST_ID,
							runnerInstanceId: "run_wp_1",
							runnerVersion: "1.0.0",
							spawnSecret: "wp-secret",
							expectedPlacementEpoch: 1,
							kind: "thread",
							harness: "native",
							cwd: dir,
							model: "gpt-5-mini",
							thinkingLevel: "none",
							maxTurns: 4,
						},
						{
							env: {},
							journalConfig: {
								profile: "fast",
								create: true,
								skipDirtyPreflight: true,
								init: {
									threadId: DEFAULT_THREAD_ID,
									kind: "direct",
									role: "assistant",
									compactionProfile: "default",
									accessJson: JSON.stringify({ level: "workspace" }),
									hostId: DEFAULT_HOST_ID,
									placementEpoch: 1,
									placementState: "active",
									createdMs: 1_760_000_000_000,
								},
							},
							loadNativeWork: createDefaultNativeWorkLoader({
								provider: capturingProvider,
								env: {},
								redact: (text) => text.replaceAll("sk_live_planted_secret_999", "[REDACTED]"),
								spillOutput: (bytes) =>
									failSpill
										? Effect.fail(
												new ToolExecutionError({
													code: "failed",
													toolName: "read",
													message: "disk full on spill",
												}),
											)
										: Effect.sync(() => {
												spilledPayloads.push(bytes);
												return `blob:${"a".repeat(64)}`;
											}),
							}),
						},
					);
					expect(booted.mode).toBe("work");
					if (booted.mode !== "work" || booted.branch !== "native") return;

					const { engine } = booted.runtime;
					yield* engine.deliver({
						requestId: "req-wp-1",
						kind: "input",
						text: "Read huge.txt and apply custom patch",
					});
					const r1 = yield* engine.runPending();
					expect(r1.lastOutcome).toBe("done");
					expect(capturedRequests).toHaveLength(3);

					const firstReq = capturedRequests[0];
					expect(firstReq?.instructions).toBeDefined();
					expect((firstReq?.instructions ?? "").length).toBeGreaterThan(500);
					expect(firstReq?.instructions ?? "").not.toContain(dir);
					const leadingMsg = firstReq?.messages[0];
					const leadingMsgText =
						typeof leadingMsg?.content === "string"
							? leadingMsg.content
							: (leadingMsg?.content ?? [])
									.map((p) => (p.type === "text" ? p.text : ""))
									.join("\n");
					expect(leadingMsgText).toContain('<hudson_context kind="environment"');
					expect(leadingMsgText).toContain(dir);
					const persistedPrefixRow = yield* booted.journal.read((tx) =>
						tx.get<{ readonly environment_bytes: Uint8Array; readonly prefix_bytes: Uint8Array }>(
							"SELECT environment_bytes, prefix_bytes FROM thread_prefix_epochs WHERE conversation_id = 1 ORDER BY prefix_epoch DESC LIMIT 1",
						),
					);
					const persistedEnvText = persistedPrefixRow?.environment_bytes
						? new TextDecoder().decode(persistedPrefixRow.environment_bytes)
						: "";
					const persistedPrefixText = persistedPrefixRow?.prefix_bytes
						? new TextDecoder().decode(persistedPrefixRow.prefix_bytes)
						: "";
					expect(persistedEnvText).toContain(dir);
					expect(persistedPrefixText).toContain('<hudson_context kind=\\"environment\\"');
					const applyPatchDef = firstReq?.tools?.find((t) => t.name === "apply_patch");
					expect(applyPatchDef?.kind).toBe("custom");
					expect(applyPatchDef?.grammar).toBe(APPLY_PATCH_LARK_GRAMMAR);

					if (firstReq) {
						const fallbackFinalized = yield* finalizeOpenAIResponsesRequest(firstReq, {
							capabilities: { customGrammarTools: "no" },
						});
						const fallbackTools = (fallbackFinalized.payload.tools ?? []) as readonly Record<
							string,
							unknown
						>[];
						const fallbackPatch = fallbackTools.find((t) => t.name === "apply_patch");
						expect(fallbackPatch?.type).toBe("function");
					}

					const createdFile = readFileSync(join(dir, "created_by_custom.txt"), "utf8");
					expect(createdFile).toBe("hello lark\n");

					const thirdReq = capturedRequests[2];
					expect(thirdReq).toBeDefined();
					if (thirdReq) {
						const finalizedReq3 = yield* finalizeOpenAIResponsesRequest(thirdReq);
						expect(
							finalizedReq3.inputItems.some(
								(item) =>
									item.type === "custom_tool_call" &&
									item.call_id === "tc_patch_custom" &&
									item.input === customPatchBody,
							),
						).toBe(true);
						expect(
							finalizedReq3.inputItems.some(
								(item) =>
									item.type === "custom_tool_call_output" && item.call_id === "tc_patch_custom",
							),
						).toBe(true);
					}

					const secondReq = capturedRequests[1];
					const toolMsg = secondReq?.messages.find((m) => m.role === "tool");
					const toolText =
						toolMsg && Array.isArray(toolMsg.content)
							? toolMsg.content.map((p) => (p.type === "tool_result" ? p.output : "")).join("\n")
							: "";
					expect(Buffer.byteLength(toolText, "utf8")).toBeLessThanOrEqual(32_000);
					expect(toolText).not.toContain("sk_live_planted_secret_999");
					expect(toolText).toContain("[REDACTED]");
					expect(spilledPayloads.length).toBeGreaterThanOrEqual(1);

					failSpill = true;
					yield* engine.deliver({
						requestId: "req-wp-spillfail",
						kind: "input",
						text: "Read huge.txt with failing spill",
					});
					const rSpillFail = yield* engine.runPending();
					expect(rSpillFail.lastOutcome).toBe("done");
					const afterSpillFailReq = capturedRequests[4];
					const spillFailToolMsgs =
						afterSpillFailReq?.messages.filter((m) => m.role === "tool") ?? [];
					const latestSpillFailMsg = spillFailToolMsgs.at(-1);
					const spillFailText =
						latestSpillFailMsg && Array.isArray(latestSpillFailMsg.content)
							? latestSpillFailMsg.content
									.map((p) => (p.type === "tool_result" ? p.output : ""))
									.join("\n")
							: "";
					expect(Buffer.byteLength(spillFailText, "utf8")).toBeLessThanOrEqual(32_000);
					expect(spillFailText).not.toContain("sk_live_planted_secret_999");
					expect(spillFailText).toContain("[REDACTED]");

					const storedToolEntries = yield* booted.journal.read((tx) =>
						tx.all<{ readonly payload_json: string }>(
							"SELECT payload_json FROM thread_entries WHERE conversation_id = 1 AND kind = 'tool_result'",
						),
					);
					expect(storedToolEntries.length).toBeGreaterThanOrEqual(2);
					for (const entry of storedToolEntries) {
						expect(entry.payload_json).not.toContain("sk_live_planted_secret_999");
						const parsedStored = JSON.parse(entry.payload_json) as Record<string, unknown>;
						expect(parsedStored.model).toBeUndefined();
					}

					yield* engine.deliver({
						requestId: "req-wp-eof",
						kind: "input",
						text: "Drop stream",
					});
					const rEof = yield* engine.runPending();
					expect(rEof.lastOutcome).toBe("model_error");
					const runEndNotices = yield* booted.journal.read((tx) =>
						tx.all<{ readonly payload_json: string }>(
							"SELECT payload_json FROM thread_entries WHERE conversation_id = 1 AND kind = 'notice' ORDER BY id DESC LIMIT 1",
						),
					);
					const latestRunEnd = JSON.parse(runEndNotices[0]?.payload_json ?? "{}") as Record<
						string,
						unknown
					>;
					expect(latestRunEnd.reason).toBe("stream_lost");

					const extDir = createTempDir("r2-wp-ext");
					const extJournal = yield* openFreshJournal(extDir);
					yield* extJournal.commitBatch(
						[
							{
								_tag: "CreateDocument",
								kind: HARNESS_DOC_KIND,
								definitionVersion: 1,
								scopeKind: "conversation",
								ownerId: 1,
								isFamily: false,
								historyMode: "latest",
								forkMode: "initial",
								initialPayloadJson: JSON.stringify({
									harness: "codex",
									model: "gpt-5.2",
									autonomy: "autonomous",
								}),
							},
						],
						() => undefined,
					);

					let failMemoryPrefix = true;
					const extPrompts: string[] = [];
					const extTurnOpen = yield* Deferred.make<void>();
					const extTurnGate = yield* Deferred.make<void>();
					const extRuntime = yield* makeExternalHarnessRuntime({
						threadId: DEFAULT_THREAD_ID,
						hostId: DEFAULT_HOST_ID,
						journal: extJournal,
						cwdForConversation: () => Effect.succeed(extDir),
						memoryPrefixForConversation: () =>
							failMemoryPrefix
								? Effect.fail(new RunnerError({ code: "storage_failed", message: "memory boom" }))
								: Effect.succeed(undefined),
						openDriver: () =>
							Effect.succeed({
								kind: "codex" as const,
								autonomy: "autonomous" as const,
								capabilities: {
									midTurnSteer: true,
									nativeFork: false,
									nativeRewind: false,
									nativeCompact: false,
									dynamicMode: false,
									historyInjection: false,
									singleToolCancel: false,
								},
								processIdentity: () => undefined,
								runTurn: (req) =>
									Stream.unwrap(
										Effect.gen(function* () {
											extPrompts.push(req.promptText);
											if (req.promptText.includes("HOLD-FOR-WITHDRAW")) {
												yield* Deferred.succeed(extTurnOpen, undefined);
												yield* Deferred.await(extTurnGate);
											}
											return Stream.fromIterable([
												{ _tag: "TextDelta" as const, delta: "ok" },
												{ _tag: "TurnCompleted" as const, outcome: "answered" as const },
											]);
										}),
									),
								interruptTurn: () => Effect.void,
							}),
					});

					yield* extRuntime.deliver(1, {
						requestId: "req-ext-fail",
						kind: "input",
						text: "WILL-FAIL-MEMORY",
						sender: { kind: "owner_device", id: "dev-1", humanVerified: true },
					});
					const failTask = yield* extJournal.read((tx) =>
						tx.listTasks({ conversationId: 1 }).find((t) => t.kind === EXTERNAL_RUN_TASK_KIND),
					);
					expect(failTask).toBeDefined();
					if (failTask) {
						const exit = yield* Effect.exit(extRuntime.runExternalTask(1, failTask.id));
						expect(Exit.isFailure(exit)).toBe(true);
					}
					failMemoryPrefix = false;
					const afterFailDeliver = yield* extRuntime.deliver(1, {
						requestId: "req-ext-after-fail",
						kind: "input",
						text: "KEPT-BEFORE-RESTART",
						onAbort: "keep",
						sender: { kind: "owner_device", id: "dev-1", humanVerified: true },
					});
					expect(afterFailDeliver.placed).toBe("run");

					const rescuedPlaced = yield* recoverExternalRuns(extJournal, { emitRunEndEntry: true });
					expect(rescuedPlaced).toBeGreaterThanOrEqual(2);
					const rescuedPlacedTask = yield* extJournal.read((tx) =>
						tx
							.listTasks({ conversationId: 1 })
							.find((t) => t.kind === EXTERNAL_RUN_TASK_KIND && t.status === "queued"),
					);
					expect(rescuedPlacedTask).toBeDefined();
					if (rescuedPlacedTask) {
						yield* extRuntime.runExternalTask(1, rescuedPlacedTask.id);
					}
					expect(extPrompts).toContain("KEPT-BEFORE-RESTART");

					yield* extRuntime.deliver(1, {
						requestId: "req-ext-withdraw-1",
						kind: "input",
						text: "HOLD-FOR-WITHDRAW",
						sender: { kind: "owner_device", id: "dev-1", humanVerified: true },
					});
					const withdrawTask = yield* extJournal.read((tx) =>
						tx
							.listTasks({ conversationId: 1 })
							.find((t) => t.kind === EXTERNAL_RUN_TASK_KIND && t.status === "queued"),
					);
					expect(withdrawTask).toBeDefined();
					if (withdrawTask) {
						const wf = yield* Effect.forkChild(extRuntime.runExternalTask(1, withdrawTask.id));
						yield* Deferred.await(extTurnOpen);
						yield* extRuntime.deliver(1, {
							requestId: "req-ext-keep-queued",
							kind: "input",
							text: "B-KEEP",
							whenBusy: "follow_up",
							onAbort: "keep",
							sender: { kind: "owner_device", id: "dev-1", humanVerified: true },
						});
						yield* extRuntime.interrupt(1, { queuePolicy: "withdraw" });
						yield* Deferred.succeed(extTurnGate, undefined);
						yield* Fiber.await(wf);
						const leftQueued = yield* extJournal.read((tx) =>
							tx.all<{ readonly id: number }>(
								"SELECT id FROM thread_submissions WHERE conversation_id = 1 AND status = 'queued'",
							),
						);
						expect(leftQueued).toHaveLength(0);
					}

					let failNextEndRunCommit = false;
					let failNextIdleTaskCommit = false;
					let failNextOpenDriver = false;
					const faultExtJournal: ThreadJournalService = {
						...extJournal,
						commitBatch: (ops, afterCommit) => {
							if (
								failNextEndRunCommit &&
								ops.some(
									(op) =>
										op._tag === "UpsertTask" &&
										op.kind === EXTERNAL_RUN_TASK_KIND &&
										op.status === "failed",
								)
							) {
								failNextEndRunCommit = false;
								return Effect.fail(new StoreError({ message: "injected endExternalRun fault" }));
							}
							if (
								failNextIdleTaskCommit &&
								ops.some(
									(op) =>
										op._tag === "UpsertTask" &&
										op.kind === EXTERNAL_RUN_TASK_KIND &&
										op.status === "queued",
								)
							) {
								failNextIdleTaskCommit = false;
								return Effect.fail(new StoreError({ message: "injected idle commit-3 fault" }));
							}
							return extJournal.commitBatch(ops, afterCommit);
						},
					};
					const faultPrompts: string[] = [];
					const faultRuntime = yield* makeExternalHarnessRuntime({
						threadId: DEFAULT_THREAD_ID,
						hostId: DEFAULT_HOST_ID,
						journal: faultExtJournal,
						cwdForConversation: () => Effect.succeed(extDir),
						openDriver: () => {
							if (failNextOpenDriver) {
								failNextOpenDriver = false;
								return Effect.fail(
									new DriverFault({
										harness: "codex",
										code: "cli_crashed",
										recoverable: false,
										message: "injected openDriver boom",
									}),
								);
							}
							return Effect.succeed({
								kind: "codex" as const,
								autonomy: "autonomous" as const,
								capabilities: {
									midTurnSteer: true,
									nativeFork: false,
									nativeRewind: false,
									nativeCompact: false,
									dynamicMode: false,
									historyInjection: false,
									singleToolCancel: false,
								},
								processIdentity: () => undefined,
								runTurn: (req) =>
									Stream.unwrap(
										Effect.sync(() => {
											faultPrompts.push(req.promptText);
											return Stream.fromIterable([
												{ _tag: "TextDelta" as const, delta: "ok" },
												{ _tag: "TurnCompleted" as const, outcome: "answered" as const },
											]);
										}),
									),
								interruptTurn: () => Effect.void,
							});
						},
					});

					const dEndFault = yield* faultRuntime.deliver(1, {
						requestId: "req-endrun-fault",
						kind: "input",
						text: "TRIGGER-ENDRUN-FAULT",
						sender: { kind: "owner_device", id: "dev-1", humanVerified: true },
					});
					expect(dEndFault.placed).toBe("run");
					const endFaultTask = yield* extJournal.read((tx) =>
						tx
							.listTasks({ conversationId: 1 })
							.find((t) => t.kind === EXTERNAL_RUN_TASK_KIND && t.status === "queued"),
					);
					expect(endFaultTask).toBeDefined();
					if (endFaultTask) {
						failNextOpenDriver = true;
						failNextEndRunCommit = true;
						const failExit = yield* Effect.exit(faultRuntime.runExternalTask(1, endFaultTask.id));
						expect(Exit.isFailure(failExit)).toBe(true);
					}
					const stuckTasks = yield* extJournal.read((tx) =>
						tx
							.listTasks({ conversationId: 1 })
							.filter(
								(t) =>
									t.kind === EXTERNAL_RUN_TASK_KIND &&
									(t.status === "running" || t.status === "queued"),
							),
					);
					expect(stuckTasks).toHaveLength(0);

					failNextIdleTaskCommit = true;
					const idleFailExit = yield* Effect.exit(
						faultRuntime.deliver(1, {
							requestId: "req-idle-heal-1",
							kind: "input",
							text: "MSG-RETRY-HEAL",
							sender: { kind: "owner_device", id: "dev-1", humanVerified: true },
						}),
					);
					expect(Exit.isFailure(idleFailExit)).toBe(true);
					yield* faultRuntime.deliver(1, {
						requestId: "req-unrelated-err",
						kind: "input",
						text: "UNRELATED-MODEL-ERROR",
						sender: { kind: "owner_device", id: "dev-1", humanVerified: true },
					});
					const unrelatedErrTask = yield* extJournal.read((tx) =>
						tx
							.listTasks({ conversationId: 1 })
							.find((t) => t.kind === EXTERNAL_RUN_TASK_KIND && t.status === "queued"),
					);
					expect(unrelatedErrTask).toBeDefined();
					if (unrelatedErrTask) {
						failNextOpenDriver = true;
						const errExit = yield* Effect.exit(
							faultRuntime.runExternalTask(1, unrelatedErrTask.id),
						);
						expect(Exit.isFailure(errExit)).toBe(true);
					}
					const idleRetryResult = yield* faultRuntime.deliver(1, {
						requestId: "req-idle-heal-1",
						kind: "input",
						text: "MSG-RETRY-HEAL",
						sender: { kind: "owner_device", id: "dev-1", humanVerified: true },
					});
					expect(idleRetryResult.placed).toBe("run");
					const healedTask = yield* extJournal.read((tx) =>
						tx
							.listTasks({ conversationId: 1 })
							.find((t) => t.kind === EXTERNAL_RUN_TASK_KIND && t.status === "queued"),
					);
					expect(healedTask).toBeDefined();
					if (healedTask) {
						yield* faultRuntime.runExternalTask(1, healedTask.id);
					}
					expect(faultPrompts).toContain("MSG-RETRY-HEAL");
				}),
			),
		);
	});
});

describe("Native work recovery and prompt continuity", () => {
	test("a durable retry yields to a later conversation and runs exactly at its deadline", async () => {
		const dir = createTempDir("due-conversations");
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const start = Date.UTC(2026, 11, 3, 12);
					yield* TestClock.setTime(start);
					const journal = yield* openFreshJournal(dir);
					const replay = yield* makeReplayProvider(
						recordCassette({
							cassetteId: "deadline-fairness",
							mode: "ordered",
							turns: [
								{
									error: new InferenceRetryDeferred({
										reason: "transient_http",
										retryAfterMs: 60000,
										partialDiscarded: false,
										retryOwner: "runner",
										message: "Synthetic backoff",
									}),
								},
								{ events: makeTextEvents("ready", ["Ready conversation answered"]) },
								{ events: makeTextEvents("due", ["Sleeping conversation answered"]) },
							],
						}),
					);
					const engine = yield* makeThreadEngine({
						journal,
						provider: replay.provider,
						tools: yield* makeToolRegistry({ initialTools: [] }),
						defaultModel: "gpt-5-mini",
					});
					yield* engine.deliver({ requestId: "timed", kind: "input", text: "Requires a retry" });
					yield* engine.runPending();
					expect(yield* replay.consumedTurns).toBe(1);
					const sibling = yield* journal.commitBatch(
						[{ _tag: "CreateConversation", setActive: true }],
						() => undefined,
					);
					expect(sibling._tag).toBe("Committed");
					yield* engine.deliver({ requestId: "ready", kind: "input", text: "Ready now" });
					expect((yield* engine.runPending()).lastOutcome).toBe("done");
					expect(yield* replay.consumedTurns).toBe(2);
					yield* TestClock.adjust(Duration.millis(59999));
					expect((yield* engine.runPending()).turnsExecuted).toBe(0);
					expect(
						yield* journal.read((tx) => tx.listTasks({ status: "sleeping" })[0]?.wake_at_ms),
					).toBe(start + 60000);
					yield* TestClock.adjust(Duration.millis(1));
					expect((yield* engine.runPending()).lastOutcome).toBe("done");
					expect(
						yield* journal.read((tx) =>
							tx
								.listEntries(1)
								.filter((entry) => entry.kind === "assistant")
								.map((entry) => entry.search_text),
						),
					).toEqual(["Sleeping conversation answered"]);
					yield* journal.finish;
				}),
			).pipe(Effect.provide(TestClock.layer())),
		);
	});

	for (const [kind, hard] of [
		["chief", 80000],
		["manager", 100000],
		["ops", 100000],
		["mission", 80000],
		["errand", 60000],
	] as const) {
		test(`${kind} reopens past ${hard} tokens with identical serialized prefix through the checkpoint`, async () => {
			const dir = createTempDir(`prefix-${kind}`);
			const requests: InferenceRequest[] = [];
			await Effect.runPromise(
				Effect.gen(function* () {
					for (const round of [1, 2, 3]) {
						yield* TestClock.setTime(Date.UTC(2026, 11, round, 12));
						yield* Effect.scoped(
							Effect.gen(function* () {
								const journal = yield* openFreshJournal(dir, { create: round === 1 });
								if (round === 1) {
									const entries = Array.from({ length: 12 }, (_, i) => ({
										_tag: "AppendEntry" as const,
										conversationId: 1,
										kind: "user" as const,
										payloadJson: JSON.stringify({
											text: `old item ${i} ${"x".repeat(Math.ceil(hard / 3))}`,
										}),
									}));
									expect((yield* journal.commitBatch(entries, () => undefined))._tag).toBe(
										"Committed",
									);
								}
								const turns =
									round === 1
										? [
												{
													events: makeTextEvents("checkpoint", [
														"Prior decisions and next action.",
													]),
												},
												{ events: makeTextEvents("answer1", ["First answer"]) },
											]
										: [{ events: makeTextEvents(`answer${round}`, ["Following answer"]) }];
								const replay = yield* makeReplayProvider(
									recordCassette({ cassetteId: kind + round, mode: "ordered", turns }),
								);
								const boot = yield* dispatchRunnerBoot(
									{
										mode: "work",
										kind,
										harness: "native",
										directory: dir,
										threadId: DEFAULT_THREAD_ID,
										hostId: DEFAULT_HOST_ID,
										expectedPlacementEpoch: 1,
										runnerInstanceId: `run_prefix_${round}`,
										runnerVersion: "1",
										spawnSecret: "local-fixture",
										model: "gpt-5-mini",
									},
									{
										openJournal: () => Effect.succeed(journal),
										loadNativeWork: createDefaultNativeWorkLoader({
											provider: replay.provider,
											env: {},
											shell: round === 1 ? "/bin/sh" : "/bin/zsh",
											extraTools:
												round === 1
													? []
													: [
															makeSimpleTool("history_read", "read", () =>
																Effect.succeed({ content: [{ type: "text", text: "Visible" }] }),
															),
														],
											hooks: [
												{
													beforeRequest: ({ request }) =>
														Effect.sync(() => {
															requests.push(request);
															return request;
														}),
												},
											],
										}),
									},
								);
								if (boot.mode !== "work" || boot.branch !== "native")
									throw new Error("Expected a native runner");
								yield* boot.runtime.engine.deliver({
									requestId: `turn${round}`,
									kind: "input",
									text: `Next question ${round}`,
								});
								expect((yield* boot.runtime.engine.runPending()).lastOutcome).toBe("done");
								expect(yield* replay.remainingTurns).toBe(0);
								yield* journal.finish;
							}),
						);
					}
				}).pipe(Effect.provide(TestClock.layer())),
			);
			const serialized = [];
			for (const req of requests) {
				const wire = await Effect.runPromise(
					finalizeOpenAIResponsesRequest(req, { transport: "http" }),
				);
				const idx = wire.inputItems.findIndex((item) =>
					JSON.stringify(item).includes("<hudson_checkpoint"),
				);
				expect(idx).toBeGreaterThanOrEqual(0);
				serialized.push(
					JSON.stringify({
						instructions: wire.payload.instructions,
						tools: wire.payload.tools,
						input: wire.inputItems.slice(0, idx + 1),
					}),
				);
				expect(req.promptCacheTtl).toBe(kind === "errand" ? "30m" : "12h");
				expect(req.promptCacheKey).toBe(requests[0]?.promptCacheKey);
			}
			expect(serialized).toHaveLength(3);
			expect(new Set(serialized).size).toBe(1);
			const traceDir = process.env.HUDSON_EXECUTIVE_TRACE_DIR;
			if (traceDir)
				writeFileSync(
					join(traceDir, "wire-prefixes.json"),
					JSON.stringify({ kind, hard, prefixes: serialized }),
					{ mode: 0o600 },
				);
			expect(serialized[0]).toContain("Prior decisions and next action.");
			expect(serialized[0]).not.toContain("history_read");
			expect(JSON.stringify(requests[1]?.messages.at(-1))).toContain("history_read");
			expect(JSON.stringify(requests[1]?.messages)).toContain("/bin/zsh");
		});
	}

	test("hudson runner --thread resumes a SIGKILL during durable backoff and settles once", async () => {
		const root = createTempDir("work-process");
		const id = "thr_01J9MANT000000000000000001" as ThreadId;
		const host = "host_aaaaaaaaaaaaaaaaaaaaaaaaaa" as HostId;
		const directory = join(root, id);
		const instance = "rnr_01J9MANT000000000000000001";
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openFreshJournal(directory, {
						threadId: id,
						hostId: host,
						runnerInstanceId: instance,
					});
					yield* journal.finish;
				}),
			),
		);
		const cassettePath = join(root, "cassette.json");
		const record = {
			mode: "work",
			threadDir: directory,
			hostId: host,
			runnerInstanceId: instance,
			placementEpoch: 1,
			replayCassettePath: cassettePath,
			model: "gpt-5-mini",
			deliveries: [
				{
					kind: "input",
					requestId: "recover-delivery",
					sender: { type: "device", id: "local" },
					payload: {
						content: [{ type: "text", text: "Resume once" }],
						data: {},
						uploads: [],
						whenBusy: "followUp",
					},
				},
			],
		};
		const run = () =>
			Bun.spawn(
				[process.execPath, join(REPO_ROOT, "apps/cli/src/main.ts"), "runner", "--thread", id],
				{
					stdin: new Blob([JSON.stringify(record)]),
					env: { PATH: process.env.PATH, HOME: root },
					stdout: "pipe",
					stderr: "pipe",
				},
			);
		writeFileSync(
			cassettePath,
			JSON.stringify(
				recordCassette({
					cassetteId: "go-to-sleep",
					mode: "ordered",
					turns: [
						{
							error: new InferenceRetryDeferred({
								reason: "stream_lost",
								retryAfterMs: 3000,
								partialDiscarded: false,
								retryOwner: "runner",
								message: "Retry on timer",
							}),
						},
					],
				}),
			),
		);
		const db = new Database(join(directory, "thread.sqlite"), { readwrite: true, create: false });
		db.run("PRAGMA query_only = ON");
		const first = run();
		try {
			const timeout = Date.now() + 15000;
			let deadline: number | undefined;
			while (deadline === undefined) {
				if (first.exitCode !== null)
					throw new Error(
						(await new Response(first.stderr).text()) || "Runner exited before entering backoff",
					);
				if (Date.now() > timeout) throw new Error("Runner failed to enter durable backoff");
				deadline = db
					.query<{ wake_at_ms: number }, []>(
						"SELECT wake_at_ms FROM thread_tasks WHERE status='sleeping'",
					)
					.get()?.wake_at_ms;
				if (deadline === undefined) await Bun.sleep(10);
			}
			first.kill("SIGKILL");
			await first.exited;
			expect(first.signalCode).toBe("SIGKILL");
			writeFileSync(
				cassettePath,
				JSON.stringify(
					recordCassette({
						cassetteId: "finish-after-recovery",
						mode: "ordered",
						turns: [{ events: makeTextEvents("recovered", ["Recovered answer"]) }],
					}),
				),
			);
			const resumed = run();
			try {
				const [code, out, err] = await Promise.all([
					resumed.exited,
					new Response(resumed.stdout).text(),
					new Response(resumed.stderr).text(),
				]);
				expect({ code, err }).toEqual({ code: 0, err: "" });
				expect(JSON.parse(out)).toMatchObject({
					mode: "work",
					lastOutcome: "done",
					receipts: [{ result: "duplicate" }],
				});
				expect(db.query("SELECT status FROM thread_submissions").all()).toEqual([
					{ status: "settled" },
				]);
				const answer = db
					.query<{ created_ms: number; search_text: string }, []>(
						"SELECT created_ms,search_text FROM thread_entries WHERE kind='assistant'",
					)
					.all();
				expect(answer.map((row) => row.search_text)).toEqual(["Recovered answer"]);
				expect(answer[0]?.created_ms).toBeGreaterThanOrEqual(deadline);
				expect(db.query("SELECT clean_close FROM thread_meta").get()).toEqual({ clean_close: 1 });
			} finally {
				if (resumed.exitCode === null) resumed.kill();
				await resumed.exited;
			}
		} finally {
			if (first.exitCode === null) first.kill();
			await first.exited;
			db.close();
		}
	}, 30000);

	describe("7. Plan 027 Engine & Scheduler TOCTOU Concurrency & Durability", () => {
		test("SettleSubmissions expectedStatus refuses mixed multi-ID batches atomically without mutating prior rows", async () => {
			const dir = createTempDir("p027-atomic-settle");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const journal = yield* openFreshJournal(join(dir, "thread"));
						const subIds = yield* journal
							.commitBatch(
								[
									{
										_tag: "SubmitInput",
										conversationId: 1,
										requestId: "req-atomic-1",
										kind: "input",
										status: "queued",
										payloadJson: JSON.stringify({ text: "one" }),
									},
									{
										_tag: "SubmitInput",
										conversationId: 1,
										requestId: "req-atomic-2",
										kind: "input",
										status: "placed",
										payloadJson: JSON.stringify({ text: "two" }),
									},
								],
								(applied) =>
									applied.outcomes.flatMap((o) =>
										o._tag === "SubmitInput" ? [o.submissionId] : [],
									),
							)
							.pipe(Effect.map((r) => (r._tag === "Committed" ? r.value : [])));
						expect(subIds.length).toBe(2);

						const partial = yield* journal.commitBatch(
							[
								{
									_tag: "SettleSubmissions",
									submissionIds: subIds,
									expectedStatus: ["queued"],
									status: "aborted",
								},
							],
							() => undefined,
						);
						expect(partial._tag).toBe("PartialPrefix");
						if (partial._tag === "PartialPrefix") {
							expect(partial.acceptedCount).toBe(0);
							expect(partial.reason.code).toBe("stale_submission_state");
						}

						const row1 = yield* journal.read((tx) => tx.getSubmission(1, "req-atomic-1"));
						const row2 = yield* journal.read((tx) => tx.getSubmission(1, "req-atomic-2"));
						expect(row1?.status).toBe("queued");
						expect(row2?.status).toBe("placed");
					}),
				),
			);
		});

		test("withdraw vs drain race handles both winners without ghost user entries or stale status overwrites", async () => {
			const dirWinWithdraw = createTempDir("p027-withdraw-wins");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dirWinWithdraw, "thread"));
						const drainReadSeen = yield* Deferred.make<void>();
						const releaseDrain = yield* Deferred.make<void>();
						let interceptDrainRead = false;

						const journal: ThreadJournalService = {
							...rawJournal,
							read: (fn) =>
								Effect.gen(function* () {
									const res = yield* rawJournal.read(fn);
									if (
										interceptDrainRead &&
										res !== undefined &&
										typeof res === "object" &&
										res !== null &&
										"request_id" in res &&
										(res as { request_id?: unknown }).request_id === "req-wd-2"
									) {
										interceptDrainRead = false;
										yield* Deferred.succeed(drainReadSeen, undefined);
										yield* Deferred.await(releaseDrain);
									}
									return res;
								}),
						};

						const cassette = recordCassette({
							cassetteId: "wd-withdraw-wins",
							mode: "ordered",
							provider: "openai",
							turns: [{ events: makeTextEvents("r_wd_1", ["first-done"]), usage: makeUsage() }],
						});
						const replay = yield* makeReplayProvider(cassette);
						const tools = yield* makeToolRegistry({ initialTools: [] });
						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dirWinWithdraw,
							hooks: [
								{
									afterRun: () =>
										Effect.sync(() => {
											interceptDrainRead = true;
										}),
								},
							],
						});

						yield* engine.deliver({ requestId: "req-wd-1", kind: "input", text: "first" });
						yield* engine.deliver({
							requestId: "req-wd-2",
							kind: "follow_up",
							text: "ghost candidate",
						});

						const runFiber = yield* Effect.forkChild(engine.runPending());
						yield* Deferred.await(drainReadSeen);
						const wd = yield* engine.withdraw({ requestId: "req-wd-2" });
						expect(wd.status).toBe("withdrawn");
						yield* Deferred.succeed(releaseDrain, undefined);

						const runRes = yield* Fiber.join(runFiber);
						expect(runRes.turnsExecuted).toBe(1);
						expect(runRes.lastOutcome).toBe("done");

						const entries = yield* rawJournal.read((tx) => tx.listEntries(1));
						const userTexts = entries
							.filter((e) => e.kind === "user")
							.map((e) => (JSON.parse(e.payload_json) as { text?: string }).text);
						expect(userTexts).toEqual(["first"]);
						const sub2 = yield* rawJournal.read((tx) => tx.getSubmission(1, "req-wd-2"));
						expect(sub2?.status).toBe("aborted");
					}),
				),
			);

			const dirWinDrain = createTempDir("p027-drain-wins");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dirWinDrain, "thread"));
						const withdrawReadDone = yield* Deferred.make<void>();
						const releaseWithdraw = yield* Deferred.make<void>();
						let interceptWithdrawRead = false;

						const journal: ThreadJournalService = {
							...rawJournal,
							read: (fn) =>
								Effect.gen(function* () {
									const res = yield* rawJournal.read(fn);
									if (
										interceptWithdrawRead &&
										res !== undefined &&
										typeof res === "object" &&
										res !== null &&
										"request_id" in res &&
										(res as { request_id?: unknown }).request_id === "req-dw-2"
									) {
										interceptWithdrawRead = false;
										yield* Deferred.succeed(withdrawReadDone, undefined);
										yield* Deferred.await(releaseWithdraw);
									}
									return res;
								}),
						};

						const cassette = recordCassette({
							cassetteId: "wd-drain-wins",
							mode: "ordered",
							provider: "openai",
							turns: [
								{ events: makeTextEvents("r_dw_1", ["first-done"]), usage: makeUsage() },
								{ events: makeTextEvents("r_dw_2", ["second-done"]), usage: makeUsage() },
							],
						});
						const replay = yield* makeReplayProvider(cassette);
						const tools = yield* makeToolRegistry({ initialTools: [] });
						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dirWinDrain,
						});

						yield* engine.deliver({ requestId: "req-dw-1", kind: "input", text: "first" });
						yield* engine.deliver({
							requestId: "req-dw-2",
							kind: "follow_up",
							text: "second",
						});

						interceptWithdrawRead = true;
						const withdrawFiber = yield* Effect.forkChild(
							engine.withdraw({ requestId: "req-dw-2" }),
						);
						yield* Deferred.await(withdrawReadDone);

						const runRes = yield* engine.runPending();
						expect(runRes.turnsExecuted).toBe(2);
						yield* Deferred.succeed(releaseWithdraw, undefined);

						const wd = yield* Fiber.join(withdrawFiber);
						expect(wd.status === "placed" || wd.status === "settled").toBe(true);
						const sub2 = yield* rawJournal.read((tx) => tx.getSubmission(1, "req-dw-2"));
						expect(sub2?.status).toBe("settled");
					}),
				),
			);
		});

		test("passive_write is excluded from drain and runPending promotion", async () => {
			const dir = createTempDir("p027-passive-write");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const journal = yield* openFreshJournal(join(dir, "thread"));
						const afterRunReached = yield* Deferred.make<void>();
						const releaseAfterRun = yield* Deferred.make<void>();
						const cassette = recordCassette({
							cassetteId: "pw-exclude",
							mode: "ordered",
							provider: "openai",
							turns: [{ events: makeTextEvents("r_pw_1", ["answered"]), usage: makeUsage() }],
						});
						const replay = yield* makeReplayProvider(cassette);
						const tools = yield* makeToolRegistry({ initialTools: [] });
						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dir,
							hooks: [
								{
									afterRun: () =>
										Effect.gen(function* () {
											yield* Deferred.succeed(afterRunReached, undefined);
											yield* Deferred.await(releaseAfterRun);
										}),
								},
							],
						});

						yield* engine.deliver({ requestId: "req-pw-1", kind: "input", text: "main prompt" });
						const runFiber = yield* Effect.forkChild(engine.runPending());
						yield* Deferred.await(afterRunReached);
						yield* engine.deliver({
							requestId: "req-pw-note",
							kind: "passive_write",
							text: "passive background note",
						});
						yield* Deferred.succeed(releaseAfterRun, undefined);

						const res = yield* Fiber.join(runFiber);
						expect(res.turnsExecuted).toBe(1);
						expect(res.lastOutcome).toBe("done");

						const secondRun = yield* engine.runPending();
						expect(secondRun.turnsExecuted).toBe(0);

						const passiveRow = yield* journal.read((tx) => tx.getSubmission(1, "req-pw-note"));
						expect(passiveRow?.status).toBe("queued");

						const entries = yield* journal.read((tx) => tx.listEntries(1));
						const userTexts = entries
							.filter((e) => e.kind === "user")
							.map((e) => (JSON.parse(e.payload_json) as { text?: string }).text);
						expect(userTexts).toEqual(["main prompt"]);
					}),
				),
			);
		});

		test("deliver racing with drain completion never strands queued submissions while preserving queuePolicy keep", async () => {
			const dirRaceA = createTempDir("p027-strand-a");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dirRaceA, "thread"));
						const drainReadDone = yield* Deferred.make<void>();
						const releaseDrain = yield* Deferred.make<void>();
						let waitAfterRun = false;

						const cassette = recordCassette({
							cassetteId: "strand-a",
							mode: "ordered",
							provider: "openai",
							turns: [
								{ events: makeTextEvents("r_sa_1", ["one"]), usage: makeUsage() },
								{ events: makeTextEvents("r_sa_2", ["two"]), usage: makeUsage() },
							],
						});
						const replay = yield* makeReplayProvider(cassette);
						const tools = yield* makeToolRegistry({ initialTools: [] });
						const engine = yield* makeThreadEngine({
							journal: rawJournal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dirRaceA,
							hooks: [
								{
									afterRun: () =>
										Effect.gen(function* () {
											if (waitAfterRun) {
												waitAfterRun = false;
												yield* Deferred.succeed(drainReadDone, undefined);
												yield* Deferred.await(releaseDrain);
											}
										}),
								},
							],
						});

						yield* engine.deliver({ requestId: "req-sa-1", kind: "input", text: "turn1" });
						waitAfterRun = true;
						const runFiber = yield* Effect.forkChild(engine.runPending());
						yield* Deferred.await(drainReadDone);

						yield* engine.deliver({ requestId: "req-sa-2", kind: "follow_up", text: "turn2" });
						yield* Deferred.succeed(releaseDrain, undefined);

						const res = yield* Fiber.join(runFiber);
						expect(res.turnsExecuted).toBe(2);
						const sub2 = yield* rawJournal.read((tx) => tx.getSubmission(1, "req-sa-2"));
						expect(sub2?.status).toBe("settled");
					}),
				),
			);

			const dirRaceB = createTempDir("p027-strand-b");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dirRaceB, "thread"));
						const deliverWindowOpened = yield* Deferred.make<void>();
						const releaseDeliver = yield* Deferred.make<void>();
						let interceptBusySubmit = false;

						const journal: ThreadJournalService = {
							...rawJournal,
							commitBatch: (ops, project) =>
								Effect.gen(function* () {
									const isBusySubmit =
										interceptBusySubmit &&
										ops.length === 1 &&
										ops[0]?._tag === "SubmitInput" &&
										ops[0].requestId === "req-sb-2";
									if (isBusySubmit) {
										interceptBusySubmit = false;
										yield* Deferred.succeed(deliverWindowOpened, undefined);
										yield* Deferred.await(releaseDeliver);
									}
									return yield* rawJournal.commitBatch(ops, project);
								}),
						};

						const cassette = recordCassette({
							cassetteId: "strand-b",
							mode: "ordered",
							provider: "openai",
							turns: [
								{ events: makeTextEvents("r_sb_1", ["one"]), usage: makeUsage() },
								{ events: makeTextEvents("r_sb_2", ["two"]), usage: makeUsage() },
							],
						});
						const replay = yield* makeReplayProvider(cassette);
						const tools = yield* makeToolRegistry({ initialTools: [] });
						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dirRaceB,
						});

						yield* engine.deliver({ requestId: "req-sb-1", kind: "input", text: "turn1" });
						interceptBusySubmit = true;
						const deliverFiber = yield* Effect.forkChild(
							engine.deliver({ requestId: "req-sb-2", kind: "follow_up", text: "turn2" }),
						);
						yield* Deferred.await(deliverWindowOpened);

						const firstRun = yield* engine.runPending();
						expect(firstRun.turnsExecuted).toBe(1);
						yield* Deferred.succeed(releaseDeliver, undefined);

						const delivered = yield* Fiber.join(deliverFiber);
						expect(delivered.placed).toBe("follow_up");

						const secondRun = yield* engine.runPending();
						expect(secondRun.turnsExecuted).toBe(1);
						const sub2 = yield* rawJournal.read((tx) => tx.getSubmission(1, "req-sb-2"));
						expect(sub2?.status).toBe("settled");

						yield* engine.deliver({ requestId: "req-keep-1", kind: "input", text: "base" });
						yield* engine.deliver({
							requestId: "req-keep-2",
							kind: "follow_up",
							text: "kept item",
							onAbort: "keep",
						});
						yield* engine.interrupt({
							requestId: "int-keep-check",
							actor: "owner",
							queuePolicy: "keep",
						});

						const runAfterKeep = yield* engine.runPending();
						expect(runAfterKeep.turnsExecuted).toBe(0);
						const keptStillQueued = yield* rawJournal.read((tx) =>
							tx.getSubmission(1, "req-keep-2"),
						);
						expect(keptStillQueued?.status).toBe("queued");

						const started = yield* engine.startQueued({});
						expect(started.started).toBe(true);
					}),
				),
			);
		});

		test("idle delivery Batch 2 never resets an already-running turn status or wipes memoJson.turnsExecuted", async () => {
			const dir = createTempDir("p027-idle-double-batch");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dir, "thread"));
						const batch1Done = yield* Deferred.make<void>();
						const allowBatch2 = yield* Deferred.make<void>();
						let holdBeforeBatch2 = true;

						const journal: ThreadJournalService = {
							...rawJournal,
							commitBatch: (ops, project) =>
								Effect.gen(function* () {
									const isBatch2 =
										holdBeforeBatch2 &&
										ops.length === 2 &&
										ops[0]?._tag === "SettleSubmissions" &&
										ops[1]?._tag === "TransitionTask" &&
										ops[1].expectedPhase === "prepare";
									if (isBatch2) {
										holdBeforeBatch2 = false;
										yield* Deferred.succeed(batch1Done, undefined);
										yield* Deferred.await(allowBatch2);
									}
									return yield* rawJournal.commitBatch(ops, project);
								}),
						};

						const cassette = recordCassette({
							cassetteId: "idle-double-batch",
							mode: "ordered",
							provider: "openai",
							turns: [{ events: makeTextEvents("r_idb_1", ["done"]), usage: makeUsage() }],
						});
						const replay = yield* makeReplayProvider(cassette);
						const tools = yield* makeToolRegistry({ initialTools: [] });
						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dir,
						});

						const deliverFiber = yield* Effect.forkChild(
							engine.deliver({ requestId: "req-idb-1", kind: "input", text: "hello" }),
						);
						yield* Deferred.await(batch1Done);

						const runRes = yield* engine.runPending();
						expect(runRes.turnsExecuted).toBe(1);
						expect(runRes.lastOutcome).toBe("done");

						yield* Deferred.succeed(allowBatch2, undefined);
						const deliverRes = yield* Fiber.join(deliverFiber);
						expect(deliverRes.placed).toBe("run");

						const tasks = yield* rawJournal.read((tx) => tx.listTasks({ conversationId: 1 }));
						const turnTask = tasks.find((t) => t.kind === "hudson.turn");
						expect(turnTask?.status).toBe("completed");
						expect(turnTask?.phase).toBe("drain");
						const resultObj = JSON.parse(turnTask?.result_json ?? "{}") as {
							turnsExecuted?: number;
						};
						expect(resultObj.turnsExecuted).toBe(1);
					}),
				),
			);
		});

		test("interrupt retries cleanly on concurrent task completion, interrupts remaining fibers, and preserves other conversations", async () => {
			const dir = createTempDir("p027-interrupt-race");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dir, "thread"));
						const conv2Id = yield* rawJournal
							.commitBatch(
								[
									{
										_tag: "CreateConversation",
										setActive: false,
									},
								],
								(applied) => {
									for (const out of applied.outcomes) {
										if (out._tag === "CreateConversation") return out.conversationId;
									}
									return 0;
								},
							)
							.pipe(Effect.map((r) => (r._tag === "Committed" ? r.value : 0)));
						expect(conv2Id).toBeGreaterThan(1);

						const otherToolTaskId = yield* rawJournal
							.commitBatch(
								[
									{
										_tag: "UpsertTask",
										conversationId: conv2Id,
										kind: "hudson.tool",
										definitionVersion: 1,
										status: "running",
										phase: "execute",
										inputJson: JSON.stringify({ callId: "other-call" }),
										checkpointJson: JSON.stringify({ callId: "other-call", toolName: "noop" }),
									},
								],
								(applied) => {
									for (const out of applied.outcomes) {
										if (out._tag === "UpsertTask") return out.taskId;
									}
									return 0;
								},
							)
							.pipe(Effect.map((r) => (r._tag === "Committed" ? r.value : 0)));
						expect(otherToolTaskId).toBeGreaterThan(0);

						yield* rawJournal.commitBatch(
							[
								{
									_tag: "ParkToolWithInteraction",
									taskId: otherToolTaskId,
									interaction: {
										id: "int-other-conv",
										conversationId: conv2Id,
										kind: "approval",
										audience: "owner",
										toolCallId: "other-call",
										urgency: "blocking",
										payloadJson: JSON.stringify({ question: "keep open" }),
										payloadDigest: "dig-other",
										questionDigest: "q-other",
									},
								},
							],
							() => undefined,
						);

						const toolStarted = yield* Deferred.make<void>();
						const releaseTool = yield* Deferred.make<void>();
						const turn2Started = yield* Deferred.make<void>();
						const holdTurn2 = yield* Deferred.make<void>();
						const interruptPaused = yield* Deferred.make<void>();
						const resumeInterrupt = yield* Deferred.make<void>();
						let interceptInterruptCommit = false;
						let requestCount = 0;

						const journal: ThreadJournalService = {
							...rawJournal,
							commitBatch: (ops, project) =>
								Effect.gen(function* () {
									const isInterruptCommit =
										interceptInterruptCommit &&
										ops.some((o) => o._tag === "RecordEvent" && o.kind === "interrupt");
									if (isInterruptCommit) {
										interceptInterruptCommit = false;
										yield* Deferred.succeed(interruptPaused, undefined);
										yield* Deferred.await(resumeInterrupt);
									}
									return yield* rawJournal.commitBatch(ops, project);
								}),
						};

						const cassette = recordCassette({
							cassetteId: "interrupt-race",
							mode: "ordered",
							provider: "openai",
							turns: [
								{
									events: makeToolCallEvents("r_ir_1", "call_ir_1", "race_tool", {}),
									usage: makeUsage(),
								},
								{ events: makeTextEvents("r_ir_2", ["done"]), usage: makeUsage() },
							],
						});
						const replay = yield* makeReplayProvider(cassette);
						const tools = yield* makeToolRegistry({
							initialTools: [
								makeSimpleTool("race_tool", "unrepeatable", () =>
									Effect.gen(function* () {
										yield* Deferred.succeed(toolStarted, undefined);
										yield* Deferred.await(releaseTool);
										return { content: [{ type: "text", text: "tool-finished" }], isError: false };
									}),
								),
							],
						});

						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dir,
							hooks: [
								{
									beforeRequest: (hookInput) =>
										Effect.gen(function* () {
											requestCount += 1;
											if (requestCount === 2) {
												yield* Deferred.succeed(turn2Started, undefined);
												yield* Deferred.await(holdTurn2);
											}
											return hookInput.request;
										}),
								},
							],
						});

						yield* engine.deliver({
							requestId: "req-ir-1",
							conversationId: 1 as ConversationId,
							kind: "input",
							text: "run tool",
						});
						const runFiber = yield* Effect.forkChild(engine.runPending());
						yield* Deferred.await(toolStarted);

						interceptInterruptCommit = true;
						const intFiber = yield* Effect.forkChild(
							engine.interrupt({
								requestId: "req-ir-int",
								actor: "owner",
								queuePolicy: "withdraw",
								conversationId: 1 as ConversationId,
							}),
						);
						yield* Deferred.await(interruptPaused);
						yield* Deferred.succeed(releaseTool, undefined);
						yield* Deferred.await(turn2Started);
						yield* Deferred.succeed(resumeInterrupt, undefined);

						const receipt = yield* Fiber.join(intFiber);
						expect(receipt.interruptedTasks).toBeGreaterThanOrEqual(1);
						const runExit = yield* Fiber.await(runFiber);
						expect(Exit.isSuccess(runExit)).toBe(true);

						const entries = yield* rawJournal.read((tx) => tx.listEntries(1));
						const interruptedNotices = entries.filter(
							(e) => e.kind === "notice" && e.search_text === "run_end:interrupted",
						);
						expect(interruptedNotices.length).toBeLessThanOrEqual(1);

						const otherInteraction = yield* rawJournal.read((tx) =>
							tx.getInteraction("int-other-conv" as InteractionId),
						);
						expect(otherInteraction?.status).toBe("open");
					}),
				),
			);
		});

		test("stopTool returns stopped=false without duplicate tool_result on completed tools and retries queued->running transitions", async () => {
			const dirCompleted = createTempDir("p027-stoptool-completed");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dirCompleted, "thread"));
						const toolStarted = yield* Deferred.make<void>();
						const releaseTool = yield* Deferred.make<void>();
						const stopPaused = yield* Deferred.make<void>();
						const resumeStop = yield* Deferred.make<void>();
						let interceptStopCommit = false;

						const journal: ThreadJournalService = {
							...rawJournal,
							commitBatch: (ops, project) =>
								Effect.gen(function* () {
									const isStopCommit =
										interceptStopCommit &&
										ops.some((o) => o._tag === "RecordEvent" && o.kind === "stop_tool");
									if (isStopCommit) {
										interceptStopCommit = false;
										yield* Deferred.succeed(stopPaused, undefined);
										yield* Deferred.await(resumeStop);
									}
									return yield* rawJournal.commitBatch(ops, project);
								}),
						};

						const cassette = recordCassette({
							cassetteId: "stoptool-completed",
							mode: "ordered",
							provider: "openai",
							turns: [
								{
									events: makeToolCallEvents("r_stc_1", "call_stc_1", "quick_tool", {}),
									usage: makeUsage(),
								},
								{ events: makeTextEvents("r_stc_2", ["all-good"]), usage: makeUsage() },
							],
						});
						const replay = yield* makeReplayProvider(cassette);
						const tools = yield* makeToolRegistry({
							initialTools: [
								makeSimpleTool("quick_tool", "unrepeatable", () =>
									Effect.gen(function* () {
										yield* Deferred.succeed(toolStarted, undefined);
										yield* Deferred.await(releaseTool);
										return { content: [{ type: "text", text: "real-result" }], isError: false };
									}),
								),
							],
						});

						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dirCompleted,
						});

						yield* engine.deliver({ requestId: "req-stc-1", kind: "input", text: "run tool" });
						const runFiber = yield* Effect.forkChild(engine.runPending());
						yield* Deferred.await(toolStarted);

						interceptStopCommit = true;
						const stopFiber = yield* Effect.forkChild(
							engine.stopTool({ requestId: "req-stop-stc", callId: "call_stc_1" }),
						);
						yield* Deferred.await(stopPaused);
						yield* Deferred.succeed(releaseTool, undefined);
						yield* Fiber.join(runFiber);
						yield* Deferred.succeed(resumeStop, undefined);

						const stopped = yield* Fiber.join(stopFiber);
						expect(stopped.stopped).toBe(false);

						const entries = yield* rawJournal.read((tx) => tx.listEntries(1));
						const toolResults = entries.filter((e) => e.kind === "tool_result");
						expect(toolResults.length).toBe(1);
						const payload = JSON.parse(toolResults[0]?.payload_json ?? "{}") as {
							interrupted?: boolean;
						};
						expect(payload.interrupted).not.toBe(true);
					}),
				),
			);

			const dirQueuedToRunning = createTempDir("p027-stoptool-q2r");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dirQueuedToRunning, "thread"));
						const toolQueuedReady = yield* Deferred.make<void>();
						const allowToolRunning = yield* Deferred.make<void>();
						const stopPausedBeforeCommit = yield* Deferred.make<void>();
						const resumeStopCommit = yield* Deferred.make<void>();
						const toolStartedRunning = yield* Deferred.make<void>();
						const toolNeverEnds = yield* Deferred.make<void>();
						let toolTaskId = 0;
						let gateToolStart = true;
						let pauseStopOnFirstAttempt = true;

						const journal: ThreadJournalService = {
							...rawJournal,
							commitBatch: (ops, project) =>
								Effect.gen(function* () {
									const isToolCreated = ops.some(
										(o) => o._tag === "UpsertTask" && o.kind === "hudson.tool",
									);
									const isToolMoveRunning =
										gateToolStart &&
										toolTaskId > 0 &&
										ops.some(
											(o) =>
												o._tag === "TransitionTask" &&
												o.taskId === toolTaskId &&
												o.status === "running",
										);
									if (isToolMoveRunning) {
										gateToolStart = false;
										yield* Deferred.await(allowToolRunning);
									}
									const isStopNonRunning =
										pauseStopOnFirstAttempt &&
										ops.some((o) => o._tag === "RecordEvent" && o.kind === "stop_tool") &&
										ops.some(
											(o) =>
												o._tag === "TransitionTask" &&
												o.status === "aborted" &&
												Array.isArray(o.expectedStatus) &&
												o.expectedStatus.includes("queued"),
										);
									if (isStopNonRunning) {
										pauseStopOnFirstAttempt = false;
										yield* Deferred.succeed(stopPausedBeforeCommit, undefined);
										yield* Deferred.await(resumeStopCommit);
									}
									const res = yield* rawJournal.commitBatch(ops, project);
									if (isToolCreated && res._tag === "Committed") {
										const tasks = yield* rawJournal.read((tx) =>
											tx.listTasks({ conversationId: 1 }),
										);
										toolTaskId = tasks.find((t) => t.kind === "hudson.tool")?.id ?? 0;
										yield* Deferred.succeed(toolQueuedReady, undefined);
									}
									return res;
								}),
						};

						const cassette = recordCassette({
							cassetteId: "stoptool-q2r",
							mode: "ordered",
							provider: "openai",
							turns: [
								{
									events: makeToolCallEvents("r_q2r_1", "call_q2r_1", "slow_q2r", {}),
									usage: makeUsage(),
								},
								{ events: makeTextEvents("r_q2r_2", ["after-q2r"]), usage: makeUsage() },
							],
						});
						const replay = yield* makeReplayProvider(cassette);
						const tools = yield* makeToolRegistry({
							initialTools: [
								makeSimpleTool("slow_q2r", "unrepeatable", () =>
									Effect.gen(function* () {
										yield* Deferred.succeed(toolStartedRunning, undefined);
										yield* Deferred.await(toolNeverEnds);
										return { content: [{ type: "text", text: "unreachable" }], isError: false };
									}),
								),
							],
						});

						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dirQueuedToRunning,
						});

						yield* engine.deliver({ requestId: "req-q2r-1", kind: "input", text: "go" });
						const runFiber = yield* Effect.forkChild(engine.runPending());
						yield* Deferred.await(toolQueuedReady);

						const stopFiber = yield* Effect.forkChild(
							engine.stopTool({ requestId: "req-stop-q2r", callId: "call_q2r_1" }),
						);
						yield* Deferred.await(stopPausedBeforeCommit);
						yield* Deferred.succeed(allowToolRunning, undefined);
						yield* Deferred.await(toolStartedRunning);
						yield* Deferred.succeed(resumeStopCommit, undefined);

						const stopped = yield* Fiber.join(stopFiber);
						expect(stopped.stopped).toBe(true);
						const runRes = yield* Fiber.join(runFiber);
						expect(runRes.lastOutcome).toBe("done");

						const entries = yield* rawJournal.read((tx) => tx.listEntries(1));
						const toolResults = entries.filter((e) => e.kind === "tool_result");
						expect(toolResults.length).toBe(1);
						const payload = JSON.parse(toolResults[0]?.payload_json ?? "{}") as {
							interrupted?: boolean;
						};
						expect(payload.interrupted).toBe(true);
					}),
				),
			);
		});

		test("drain PartialPrefix on concurrent turn abort leaves no ghost user entry or orphan placed submission, and retries cleanly on stale_submission_state", async () => {
			const dirAbort = createTempDir("p027-drain-abort");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dirAbort, "thread"));
						let abortBeforeDrain = true;

						const journal: ThreadJournalService = {
							...rawJournal,
							commitBatch: (ops, project) =>
								Effect.gen(function* () {
									const isDrainCommit =
										abortBeforeDrain &&
										ops.some(
											(o) =>
												o._tag === "TransitionTask" &&
												o.phase === "drain" &&
												o.status !== "running",
										);
									if (isDrainCommit) {
										abortBeforeDrain = false;
										const taskOp = ops.find(
											(o): o is Extract<typeof o, { readonly _tag: "TransitionTask" }> =>
												o._tag === "TransitionTask" &&
												o.phase === "drain" &&
												o.status !== "running",
										);
										if (taskOp) {
											yield* rawJournal.commitBatch(
												[
													{
														_tag: "TransitionTask",
														taskId: taskOp.taskId,
														expectedStatus: ["running", "queued"],
														status: "aborted",
														phase: "drain",
														abortRequested: true,
														resultJson: JSON.stringify({
															outcome: "interrupted",
															turnsExecuted: 1,
														}),
													},
												],
												() => undefined,
											);
										}
									}
									return yield* rawJournal.commitBatch(ops, project);
								}),
						};

						const cassette = recordCassette({
							cassetteId: "drain-abort-race",
							mode: "ordered",
							provider: "openai",
							turns: [{ events: makeTextEvents("r_da_1", ["first"]), usage: makeUsage() }],
						});
						const replay = yield* makeReplayProvider(cassette);
						const tools = yield* makeToolRegistry({ initialTools: [] });
						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dirAbort,
						});

						yield* engine.deliver({ requestId: "req-da-1", kind: "input", text: "first" });
						yield* engine.deliver({
							requestId: "req-da-2",
							kind: "follow_up",
							text: "ghost candidate",
							onAbort: "keep",
						});

						const runRes = yield* engine.runPending();
						expect(runRes.turnsExecuted).toBe(1);
						expect(runRes.lastOutcome).toBe("interrupted");

						const sub2 = yield* rawJournal.read((tx) => tx.getSubmission(1, "req-da-2"));
						expect(sub2?.status).toBe("queued");

						const entries = yield* rawJournal.read((tx) => tx.listEntries(1));
						const userTexts = entries
							.filter((e) => e.kind === "user")
							.map((e) => (JSON.parse(e.payload_json) as { text?: string }).text);
						expect(userTexts).toEqual(["first"]);

						const queuedTurns = yield* rawJournal.read((tx) =>
							tx.listTasks({ conversationId: 1 }).filter((t) => t.status === "queued"),
						);
						expect(queuedTurns.length).toBe(0);
					}),
				),
			);

			const dirWithdraw = createTempDir("p027-drain-settle-retry");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dirWithdraw, "thread"));
						let withdrawBeforeDrain = true;

						const journal: ThreadJournalService = {
							...rawJournal,
							commitBatch: (ops, project) =>
								Effect.gen(function* () {
									const settleOp = ops.find(
										(o): o is Extract<typeof o, { readonly _tag: "SettleSubmissions" }> =>
											o._tag === "SettleSubmissions" && o.status === "placed",
									);
									const isDrainFollowUp =
										withdrawBeforeDrain &&
										settleOp !== undefined &&
										ops.some(
											(o) =>
												o._tag === "TransitionTask" &&
												o.phase === "drain" &&
												o.status !== "running",
										);
									if (isDrainFollowUp && settleOp) {
										withdrawBeforeDrain = false;
										yield* rawJournal.commitBatch(
											[
												{
													_tag: "SettleSubmissions",
													submissionIds: settleOp.submissionIds,
													expectedStatus: ["queued"],
													status: "aborted",
												},
											],
											() => undefined,
										);
									}
									return yield* rawJournal.commitBatch(ops, project);
								}),
						};

						const cassette = recordCassette({
							cassetteId: "drain-settle-retry",
							mode: "ordered",
							provider: "openai",
							turns: [{ events: makeTextEvents("r_dsr_1", ["first"]), usage: makeUsage() }],
						});
						const replay = yield* makeReplayProvider(cassette);
						const tools = yield* makeToolRegistry({ initialTools: [] });
						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dirWithdraw,
						});

						yield* engine.deliver({ requestId: "req-dsr-1", kind: "input", text: "first" });
						yield* engine.deliver({
							requestId: "req-dsr-2",
							kind: "follow_up",
							text: "withdrawn-during-drain",
						});

						const runRes = yield* engine.runPending();
						expect(runRes.turnsExecuted).toBe(1);
						expect(runRes.lastOutcome).toBe("done");

						const sub2 = yield* rawJournal.read((tx) => tx.getSubmission(1, "req-dsr-2"));
						expect(sub2?.status).toBe("aborted");
						const entries = yield* rawJournal.read((tx) => tx.listEntries(1));
						expect(entries.filter((e) => e.kind === "user").length).toBe(1);
					}),
				),
			);
		});

		test("runPending and drain skip queuePolicy keep submission when a newer queued submission runs until explicit startQueued", async () => {
			const dir = createTempDir("p027-keep-watermark-newer");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const journal = yield* openFreshJournal(join(dir, "thread"));
						const cassette = recordCassette({
							cassetteId: "keep-watermark-newer",
							mode: "ordered",
							provider: "openai",
							turns: [
								{ events: makeTextEvents("r_kwn_1", ["newer-done"]), usage: makeUsage() },
								{ events: makeTextEvents("r_kwn_2", ["kept-done"]), usage: makeUsage() },
							],
						});
						const replay = yield* makeReplayProvider(cassette);
						const tools = yield* makeToolRegistry({ initialTools: [] });
						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dir,
						});

						yield* engine.deliver({ requestId: "req-kwn-base", kind: "input", text: "base" });
						yield* engine.deliver({
							requestId: "req-kwn-kept",
							kind: "follow_up",
							text: "kept item",
							onAbort: "keep",
						});
						yield* engine.interrupt({
							requestId: "int-kwn",
							actor: "owner",
							queuePolicy: "keep",
						});

						const latestAborted = yield* journal.read((tx) =>
							tx
								.listTasks({ conversationId: 1 })
								.filter((t) => t.kind === "hudson.turn" && t.status === "aborted")
								.at(-1),
						);
						const newerCreatedMs = (latestAborted?.updated_ms ?? Date.now()) + 10;
						yield* journal.commitBatch(
							[
								{
									_tag: "SubmitInput",
									conversationId: 1,
									requestId: "req-kwn-newer",
									kind: "follow_up",
									status: "queued",
									createdMs: newerCreatedMs,
									payloadJson: JSON.stringify({
										text: "newer item",
										onAbort: "withdraw",
									}),
								},
							],
							() => undefined,
						);

						const firstRun = yield* engine.runPending();
						expect(firstRun.turnsExecuted).toBe(1);
						expect(firstRun.lastOutcome).toBe("done");

						const keptAfterFirst = yield* journal.read((tx) => tx.getSubmission(1, "req-kwn-kept"));
						const newerAfterFirst = yield* journal.read((tx) =>
							tx.getSubmission(1, "req-kwn-newer"),
						);
						expect(keptAfterFirst?.status).toBe("queued");
						expect(newerAfterFirst?.status).toBe("settled");

						const started = yield* engine.startQueued({});
						expect(started.started).toBe(true);
						const secondRun = yield* engine.runPending();
						expect(secondRun.turnsExecuted).toBe(1);
						const keptAfterStart = yield* journal.read((tx) => tx.getSubmission(1, "req-kwn-kept"));
						expect(keptAfterStart?.status).toBe("settled");
					}),
				),
			);
		});

		test("interrupt on queued and sleeping turns settles placed submissions to aborted and emits run_end:interrupted", async () => {
			const dirQueued = createTempDir("p027-int-queued");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const journal = yield* openFreshJournal(join(dirQueued, "thread"));
						const replay = yield* makeReplayProvider(
							recordCassette({
								cassetteId: "int-queued",
								mode: "ordered",
								provider: "openai",
								turns: [],
							}),
						);
						const tools = yield* makeToolRegistry({ initialTools: [] });
						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dirQueued,
						});

						yield* engine.deliver({
							requestId: "req-iq-1",
							kind: "input",
							text: "queued input",
						});
						const receipt = yield* engine.interrupt({
							requestId: "int-iq-1",
							actor: "owner",
							queuePolicy: "withdraw",
						});
						expect(receipt.interruptedTasks).toBe(1);

						const sub = yield* journal.read((tx) => tx.getSubmission(1, "req-iq-1"));
						expect(sub?.status).toBe("aborted");
						const turnTask = yield* journal.read((tx) =>
							tx.listTasks({ conversationId: 1 }).find((t) => t.kind === "hudson.turn"),
						);
						expect(turnTask?.status).toBe("aborted");

						const entries = yield* journal.read((tx) => tx.listEntries(1));
						const runEnds = entries.filter(
							(e) => e.kind === "notice" && e.search_text === "run_end:interrupted",
						);
						expect(runEnds.length).toBe(1);
					}),
				),
			);

			const dirSleeping = createTempDir("p027-int-sleeping");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const journal = yield* openFreshJournal(join(dirSleeping, "thread"));
						const interactionId = "int_sleep_park_3c" as InteractionId;
						const replay = yield* makeReplayProvider(
							recordCassette({
								cassetteId: "int-sleeping",
								mode: "ordered",
								provider: "openai",
								turns: [
									{
										events: makeToolCallEvents("r_is_1", "call_is_1", "gated_is", {}),
										usage: makeUsage(),
									},
								],
							}),
						);
						const tools = yield* makeToolRegistry({
							initialTools: [
								makeSimpleTool("gated_is", "unrepeatable", () =>
									Effect.succeed({ content: [{ type: "text", text: "ok" }], isError: false }),
								),
							],
						});
						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dirSleeping,
							hooks: [
								{
									beforeTool: () =>
										Effect.succeed({
											action: "park",
											interactionId,
											payload: { question: "Approve?" },
										}),
								},
							],
						});

						yield* engine.deliver({
							requestId: "req-is-1",
							kind: "input",
							text: "run gated",
						});
						yield* engine.runPending();

						const receipt = yield* engine.interrupt({
							requestId: "int-is-1",
							actor: "owner",
							queuePolicy: "withdraw",
						});
						expect(receipt.interruptedTasks).toBe(2);

						const sub = yield* journal.read((tx) => tx.getSubmission(1, "req-is-1"));
						expect(sub?.status).toBe("aborted");
						const interaction = yield* journal.read((tx) => tx.getInteraction(interactionId));
						expect(interaction?.status).toBe("cancelled");

						const entries = yield* journal.read((tx) => tx.listEntries(1));
						const runEnds = entries.filter(
							(e) => e.kind === "notice" && e.search_text === "run_end:interrupted",
						);
						expect(runEnds.length).toBe(1);
					}),
				),
			);
		});

		test("interrupt under repeated SettleSubmissions contention (>5 churns) still cancels interactions, interrupts fibers, finalizes turn, and records receipt", async () => {
			const dir = createTempDir("p027-int-contention");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dir, "thread"));
						const toolStarted = yield* Deferred.make<void>();
						const toolNeverEnds = yield* Deferred.make<void>();
						let settleChurnCount = 0;

						const journal: ThreadJournalService = {
							...rawJournal,
							commitBatch: (ops, project) =>
								Effect.gen(function* () {
									const settleOp = ops.find(
										(o): o is Extract<typeof o, { readonly _tag: "SettleSubmissions" }> =>
											o._tag === "SettleSubmissions" &&
											o.status === "aborted" &&
											o.submissionIds.length > 0 &&
											settleChurnCount < 6,
									);
									if (settleOp?.outcomeJson?.includes('"actor":"owner"')) {
										const stealId = settleOp.submissionIds[0];
										if (stealId !== undefined) {
											settleChurnCount += 1;
											yield* rawJournal.commitBatch(
												[
													{
														_tag: "SettleSubmissions",
														submissionIds: [stealId],
														expectedStatus: ["queued"],
														status: "aborted",
														outcomeJson: JSON.stringify({ outcome: "withdrawn" }),
													},
												],
												() => undefined,
											);
										}
									}
									return yield* rawJournal.commitBatch(ops, project);
								}),
						};

						const replay = yield* makeReplayProvider(
							recordCassette({
								cassetteId: "int-contention",
								mode: "ordered",
								provider: "openai",
								turns: [
									{
										events: makeToolCallEvents("r_ic_1", "call_ic_1", "slow_ic", {}),
										usage: makeUsage(),
									},
								],
							}),
						);
						const tools = yield* makeToolRegistry({
							initialTools: [
								makeSimpleTool("slow_ic", "unrepeatable", () =>
									Effect.gen(function* () {
										yield* Deferred.succeed(toolStarted, undefined);
										yield* Deferred.await(toolNeverEnds);
										return { content: [{ type: "text", text: "never" }], isError: false };
									}),
								),
							],
						});
						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dir,
						});

						yield* engine.deliver({ requestId: "req-ic-main", kind: "input", text: "start" });
						const runFiber = yield* Effect.forkChild(engine.runPending());
						yield* Deferred.await(toolStarted);

						for (let idx = 1; idx <= 6; idx++) {
							yield* engine.deliver({
								requestId: `req-ic-q-${idx}`,
								kind: "follow_up",
								text: `queued-${idx}`,
							});
						}

						const receipt = yield* engine.interrupt({
							requestId: "req-ic-int",
							actor: "owner",
							queuePolicy: "withdraw",
						});
						expect(receipt.interruptedTasks).toBeGreaterThanOrEqual(2);
						expect(settleChurnCount).toBeGreaterThan(0);

						const runExit = yield* Fiber.await(runFiber);
						expect(Exit.isSuccess(runExit)).toBe(true);

						const tasks = yield* rawJournal.read((tx) => tx.listTasks({ conversationId: 1 }));
						expect(tasks.every((t) => t.status === "aborted")).toBe(true);
						const reqReceipt = yield* rawJournal.read((tx) => tx.getRequest("req-ic-int"));
						expect(reqReceipt?.state).toBe("committed");

						for (let idx = 1; idx <= 6; idx++) {
							const q = yield* rawJournal.read((tx) => tx.getSubmission(1, `req-ic-q-${idx}`));
							expect(q?.status).toBe("aborted");
						}
					}),
				),
			);
		});

		test("stopTool on parked tool when tool completes concurrently returns stopped=false without cancelling open interaction", async () => {
			const dir = createTempDir("p027-stoptool-parked-completed");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dir, "thread"));
						const interactionId = "int_5c_parked" as InteractionId;
						let completeBeforeStop = true;

						const journal: ThreadJournalService = {
							...rawJournal,
							commitBatch: (ops, project) =>
								Effect.gen(function* () {
									const isStop =
										completeBeforeStop &&
										ops.some((o) => o._tag === "RecordEvent" && o.kind === "stop_tool");
									if (isStop) {
										completeBeforeStop = false;
										const taskOp = ops.find(
											(o): o is Extract<typeof o, { readonly _tag: "TransitionTask" }> =>
												o._tag === "TransitionTask" && o.status === "aborted",
										);
										if (taskOp) {
											yield* rawJournal.commitBatch(
												[
													{
														_tag: "TransitionTask",
														taskId: taskOp.taskId,
														expectedStatus: ["parked"],
														status: "completed",
														phase: "finish",
														wakeAtMs: null,
														wakeKey: null,
													},
												],
												() => undefined,
											);
										}
									}
									return yield* rawJournal.commitBatch(ops, project);
								}),
						};

						const replay = yield* makeReplayProvider(
							recordCassette({
								cassetteId: "stoptool-parked-completed",
								mode: "ordered",
								provider: "openai",
								turns: [
									{
										events: makeToolCallEvents("r_5c_1", "call_5c_1", "gated_5c", {}),
										usage: makeUsage(),
									},
								],
							}),
						);
						const tools = yield* makeToolRegistry({
							initialTools: [
								makeSimpleTool("gated_5c", "unrepeatable", () =>
									Effect.succeed({ content: [{ type: "text", text: "ok" }], isError: false }),
								),
							],
						});
						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dir,
							hooks: [
								{
									beforeTool: () =>
										Effect.succeed({
											action: "park",
											interactionId,
											payload: { question: "Approve?" },
										}),
								},
							],
						});

						yield* engine.deliver({ requestId: "req-5c-1", kind: "input", text: "start" });
						yield* engine.runPending();

						const stopped = yield* engine.stopTool({
							requestId: "req-stop-5c",
							callId: "call_5c_1",
						});
						expect(stopped.stopped).toBe(false);

						const interaction = yield* rawJournal.read((tx) => tx.getInteraction(interactionId));
						expect(interaction?.status).toBe("open");
					}),
				),
			);
		});

		test("stopTool on queued tool when tool concurrently parks via ParkToolWithInteraction retries and cancels the new interaction", async () => {
			const dir = createTempDir("p027-stoptool-q2p");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dir, "thread"));
						const toolQueuedReady = yield* Deferred.make<void>();
						const allowToolPark = yield* Deferred.make<void>();
						const stopPausedBeforeCommit = yield* Deferred.make<void>();
						const resumeStopCommit = yield* Deferred.make<void>();
						const interactionId = "int_q2p_race" as InteractionId;
						let pauseStopOnQueued = true;

						const journal: ThreadJournalService = {
							...rawJournal,
							commitBatch: (ops, project) =>
								Effect.gen(function* () {
									const isStopQueued =
										pauseStopOnQueued &&
										ops.some((o) => o._tag === "RecordEvent" && o.kind === "stop_tool") &&
										ops.some(
											(o) =>
												o._tag === "TransitionTask" &&
												o.status === "aborted" &&
												Array.isArray(o.expectedStatus) &&
												o.expectedStatus.includes("queued"),
										);
									if (isStopQueued) {
										pauseStopOnQueued = false;
										yield* Deferred.succeed(stopPausedBeforeCommit, undefined);
										yield* Deferred.await(resumeStopCommit);
									}
									return yield* rawJournal.commitBatch(ops, project);
								}),
						};

						const replay = yield* makeReplayProvider(
							recordCassette({
								cassetteId: "stoptool-q2p",
								mode: "ordered",
								provider: "openai",
								turns: [
									{
										events: makeToolCallEvents("r_q2p_1", "call_q2p_1", "slow_q2p", {}),
										usage: makeUsage(),
									},
									{ events: makeTextEvents("r_q2p_2", ["after-q2p"]), usage: makeUsage() },
								],
							}),
						);
						const tools = yield* makeToolRegistry({
							initialTools: [
								makeSimpleTool("slow_q2p", "unrepeatable", () =>
									Effect.succeed({ content: [{ type: "text", text: "ok" }], isError: false }),
								),
							],
						});
						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dir,
							hooks: [
								{
									beforeTool: () =>
										Effect.gen(function* () {
											yield* Deferred.succeed(toolQueuedReady, undefined);
											yield* Deferred.await(allowToolPark);
											return {
												action: "park" as const,
												interactionId,
												payload: { question: "Approve?" },
											};
										}),
								},
							],
						});

						yield* engine.deliver({ requestId: "req-q2p-1", kind: "input", text: "go" });
						const runFiber = yield* Effect.forkChild(engine.runPending());
						yield* Deferred.await(toolQueuedReady);

						const stopFiber = yield* Effect.forkChild(
							engine.stopTool({ requestId: "req-stop-q2p", callId: "call_q2p_1" }),
						);
						yield* Deferred.await(stopPausedBeforeCommit);
						yield* Deferred.succeed(allowToolPark, undefined);
						yield* Fiber.join(runFiber);
						yield* Deferred.succeed(resumeStopCommit, undefined);

						const stopped = yield* Fiber.join(stopFiber);
						expect(stopped.stopped).toBe(true);

						const interaction = yield* rawJournal.read((tx) => tx.getInteraction(interactionId));
						expect(interaction?.status).toBe("cancelled");

						const lateAnswer = yield* engine.answerInteraction({
							id: interactionId,
							answerId: "ans-q2p-late",
							resolution: { approved: true },
							by: "owner",
							via: "cli",
						});
						expect(lateAnswer.applied).toBe(false);

						const runRes = yield* engine.runPending();
						expect(runRes.lastOutcome).toBe("done");
					}),
				),
			);
		});

		test("stopTool on running tool racing before ParkToolWithInteraction refuses park and settles as aborted with cancelled interaction", async () => {
			const dir = createTempDir("p027-probe-8b");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dir, "thread"));
						const toolRunning = yield* Deferred.make<void>();
						const allowParkReturn = yield* Deferred.make<void>();
						const parkSettledOrAborted = yield* Deferred.make<void>();
						const interactionId = "int_probe_8b" as InteractionId;
						let holdStopAfterCommit = true;

						const journal: ThreadJournalService = {
							...rawJournal,
							commitBatch: (ops, project) =>
								Effect.gen(function* () {
									const isStopRunning =
										holdStopAfterCommit &&
										ops.some((o) => o._tag === "RecordEvent" && o.kind === "stop_tool") &&
										ops.some(
											(o) =>
												o._tag === "TransitionTask" &&
												o.status === "running" &&
												o.abortRequested === true,
										);
									const isParkOp = ops.some((o) => o._tag === "ParkToolWithInteraction");
									const isToolResult = ops.some(
										(o) => o._tag === "AppendEntry" && o.kind === "tool_result",
									);
									const res = yield* rawJournal.commitBatch(ops, project);
									if (isStopRunning && res._tag === "Committed") {
										holdStopAfterCommit = false;
										yield* Deferred.succeed(allowParkReturn, undefined);
										yield* Deferred.await(parkSettledOrAborted);
									}
									if (isParkOp || isToolResult) {
										yield* Deferred.succeed(parkSettledOrAborted, undefined).pipe(Effect.ignore);
									}
									return res;
								}),
						};

						const replay = yield* makeReplayProvider(
							recordCassette({
								cassetteId: "probe-8b",
								mode: "ordered",
								provider: "openai",
								turns: [
									{
										events: makeToolCallEvents("r_8b_1", "call_8b_1", "park_8b", {}),
										usage: makeUsage(),
									},
									{ events: makeTextEvents("r_8b_2", ["after-8b"]), usage: makeUsage() },
								],
							}),
						);
						const tools = yield* makeToolRegistry({
							initialTools: [
								makeSimpleTool("park_8b", "unrepeatable", () =>
									Effect.gen(function* () {
										yield* Deferred.succeed(toolRunning, undefined);
										yield* Deferred.await(allowParkReturn);
										return {
											content: [{ type: "text", text: "parking" }],
											isError: false,
											park: {
												interactionId,
												payload: { question: "Approve 8B?" },
											},
										};
									}),
								),
							],
						});
						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dir,
						});

						yield* engine.deliver({ requestId: "req-8b-1", kind: "input", text: "go" });
						const runFiber = yield* Effect.forkChild(engine.runPending());
						yield* Deferred.await(toolRunning);

						const stopRes = yield* engine.stopTool({
							requestId: "req-stop-8b",
							callId: "call_8b_1",
						});
						expect(stopRes.stopped).toBe(true);

						const runRes = yield* Fiber.join(runFiber);
						expect(runRes.turnsExecuted).toBe(2);
						expect(runRes.lastOutcome).toBe("done");

						const toolRow = yield* rawJournal.read((tx) =>
							tx.listTasks({ conversationId: 1 }).find((t) => t.kind === "hudson.tool"),
						);
						expect(toolRow?.status).toBe("aborted");

						const inter = yield* rawJournal.read((tx) => tx.getInteraction(interactionId));
						expect(inter).toBeUndefined();

						const lateExit = yield* Effect.exit(
							engine.answerInteraction({
								id: interactionId,
								answerId: "ans-8b-late",
								resolution: { approved: true },
								by: "owner",
								via: "cli",
							}),
						);
						expect(Exit.isFailure(lateExit)).toBe(true);

						const toolResults = yield* rawJournal.read((tx) =>
							tx.listEntries(1).filter((e) => e.kind === "tool_result"),
						);
						expect(toolResults.length).toBe(1);
						const payload = JSON.parse(toolResults[0]?.payload_json ?? "{}") as {
							interrupted?: boolean;
						};
						expect(payload.interrupted).toBe(true);
					}),
				),
			);
		});

		test("stopTool on queued tool while beforeTool hook is in flight settles cleanly without crashing runPending", async () => {
			const dir = createTempDir("p027-probe-8c");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dir, "thread"));
						const beforeToolEntered = yield* Deferred.make<void>();
						const allowBeforeToolExit = yield* Deferred.make<void>();
						const memoCommitAttempted = yield* Deferred.make<void>();
						let toolExecuted = false;
						let holdStopAfterCommit = true;

						const journal: ThreadJournalService = {
							...rawJournal,
							commitBatch: (ops, project) =>
								Effect.gen(function* () {
									const isStopQueued =
										holdStopAfterCommit &&
										ops.some((o) => o._tag === "RecordEvent" && o.kind === "stop_tool");
									const isBeforeToolMemo = ops.some(
										(o) =>
											o._tag === "TransitionTask" &&
											o.phase === "beforeTool" &&
											o.status === "running",
									);
									const res = yield* rawJournal.commitBatch(ops, project);
									if (isStopQueued && res._tag === "Committed") {
										holdStopAfterCommit = false;
										yield* Deferred.succeed(allowBeforeToolExit, undefined);
										yield* Deferred.await(memoCommitAttempted);
									}
									if (isBeforeToolMemo) {
										yield* Deferred.succeed(memoCommitAttempted, undefined).pipe(Effect.ignore);
									}
									return res;
								}),
						};

						const replay = yield* makeReplayProvider(
							recordCassette({
								cassetteId: "probe-8c",
								mode: "ordered",
								provider: "openai",
								turns: [
									{
										events: makeToolCallEvents("r_8c_1", "call_8c_1", "slow_8c", {}),
										usage: makeUsage(),
									},
									{ events: makeTextEvents("r_8c_2", ["after-8c"]), usage: makeUsage() },
								],
							}),
						);
						const tools = yield* makeToolRegistry({
							initialTools: [
								makeSimpleTool("slow_8c", "unrepeatable", () =>
									Effect.sync(() => {
										toolExecuted = true;
										return { content: [{ type: "text", text: "executed" }], isError: false };
									}),
								),
							],
						});
						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dir,
							hooks: [
								{
									beforeTool: () =>
										Effect.gen(function* () {
											yield* Deferred.succeed(beforeToolEntered, undefined);
											yield* Deferred.await(allowBeforeToolExit);
											return { action: "run" as const };
										}),
								},
							],
						});

						yield* engine.deliver({ requestId: "req-8c-1", kind: "input", text: "go" });
						const runFiber = yield* Effect.forkChild(engine.runPending());
						yield* Deferred.await(beforeToolEntered);

						const stopRes = yield* engine.stopTool({
							requestId: "req-stop-8c",
							callId: "call_8c_1",
						});
						expect(stopRes.stopped).toBe(true);

						const runExit = yield* Effect.exit(Fiber.join(runFiber));
						expect(Exit.isSuccess(runExit)).toBe(true);
						if (Exit.isSuccess(runExit)) {
							expect(runExit.value.lastOutcome).toBe("done");
						}
						expect(toolExecuted).toBe(false);

						const toolRow = yield* rawJournal.read((tx) =>
							tx.listTasks({ conversationId: 1 }).find((t) => t.kind === "hudson.tool"),
						);
						expect(toolRow?.status).toBe("aborted");

						const toolResults = yield* rawJournal.read((tx) =>
							tx.listEntries(1).filter((e) => e.kind === "tool_result"),
						);
						expect(toolResults.length).toBe(1);
						const payload = JSON.parse(toolResults[0]?.payload_json ?? "{}") as {
							interrupted?: boolean;
						};
						expect(payload.interrupted).toBe(true);
					}),
				),
			);
		});

		test("queuePolicy keep monotonic record-id watermark does not strand same-millisecond submissions after interrupt or startQueued", async () => {
			const dir = createTempDir("p027-probe-10b");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const journal = yield* openFreshJournal(join(dir, "thread"));
						const replay = yield* makeReplayProvider(
							recordCassette({
								cassetteId: "probe-10b",
								mode: "ordered",
								provider: "openai",
								turns: [
									{ events: makeTextEvents("r_10b_1", ["same-ms-before"]), usage: makeUsage() },
									{ events: makeTextEvents("r_10b_2", ["kept-promoted"]), usage: makeUsage() },
									{ events: makeTextEvents("r_10b_3", ["same-ms-after"]), usage: makeUsage() },
								],
							}),
						);
						const tools = yield* makeToolRegistry({ initialTools: [] });
						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dir,
						});

						yield* engine.deliver({ requestId: "req-10b-base", kind: "input", text: "base" });
						yield* engine.deliver({
							requestId: "req-10b-kept",
							kind: "follow_up",
							text: "kept",
							onAbort: "keep",
						});
						yield* engine.interrupt({
							requestId: "int-10b",
							actor: "owner",
							queuePolicy: "keep",
						});

						const latestAborted = yield* journal.read((tx) =>
							tx
								.listTasks({ conversationId: 1 })
								.filter((t) => t.kind === "hudson.turn" && t.status === "aborted")
								.at(-1),
						);
						const sameMs = latestAborted?.updated_ms ?? Date.now();

						yield* journal.commitBatch(
							[
								{
									_tag: "SubmitInput",
									conversationId: 1,
									requestId: "req-10b-same-ms-1",
									kind: "follow_up",
									status: "queued",
									createdMs: sameMs,
									payloadJson: JSON.stringify({ text: "same-ms-1", onAbort: "withdraw" }),
								},
							],
							() => undefined,
						);

						const run1 = yield* engine.runPending();
						expect(run1.turnsExecuted).toBe(1);
						expect(
							(yield* journal.read((tx) => tx.getSubmission(1, "req-10b-same-ms-1")))?.status,
						).toBe("settled");
						expect((yield* journal.read((tx) => tx.getSubmission(1, "req-10b-kept")))?.status).toBe(
							"queued",
						);

						const started = yield* engine.startQueued({});
						expect(started.started).toBe(true);
						yield* journal.commitBatch(
							[
								{
									_tag: "SubmitInput",
									conversationId: 1,
									requestId: "req-10b-same-ms-2",
									kind: "follow_up",
									status: "queued",
									createdMs: sameMs,
									payloadJson: JSON.stringify({ text: "same-ms-2", onAbort: "withdraw" }),
								},
							],
							() => undefined,
						);

						const run2 = yield* engine.runPending();
						expect(run2.turnsExecuted).toBe(2);
						expect((yield* journal.read((tx) => tx.getSubmission(1, "req-10b-kept")))?.status).toBe(
							"settled",
						);
						expect(
							(yield* journal.read((tx) => tx.getSubmission(1, "req-10b-same-ms-2")))?.status,
						).toBe("settled");
					}),
				),
			);
		});

		test("drain retries past more than 5 consecutive withdraw contentions after committedTurnTerminal without storage_failed", async () => {
			const dir = createTempDir("p027-probe-11b");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dir, "thread"));
						let steals = 0;

						const journal: ThreadJournalService = {
							...rawJournal,
							commitBatch: (ops, project) =>
								Effect.gen(function* () {
									const settleOp = ops.find(
										(o): o is Extract<typeof o, { readonly _tag: "SettleSubmissions" }> =>
											o._tag === "SettleSubmissions" &&
											o.status === "placed" &&
											Array.isArray(o.expectedStatus) &&
											o.expectedStatus.includes("queued"),
									);
									if (settleOp && steals < 6) {
										steals += 1;
										yield* rawJournal.commitBatch(
											[
												{
													_tag: "SettleSubmissions",
													submissionIds: settleOp.submissionIds,
													expectedStatus: ["queued"],
													status: "aborted",
													settledMs: Date.now(),
												},
											],
											() => undefined,
										);
									}
									return yield* rawJournal.commitBatch(ops, project);
								}),
						};

						const replay = yield* makeReplayProvider(
							recordCassette({
								cassetteId: "probe-11b",
								mode: "ordered",
								provider: "openai",
								turns: [
									{ events: makeTextEvents("r_11b_1", ["first"]), usage: makeUsage() },
									{ events: makeTextEvents("r_11b_2", ["survivor"]), usage: makeUsage() },
								],
							}),
						);
						const tools = yield* makeToolRegistry({ initialTools: [] });
						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dir,
						});

						yield* engine.deliver({ requestId: "req-11b-1", kind: "input", text: "first" });
						for (let idx = 2; idx <= 8; idx++) {
							yield* engine.deliver({
								requestId: `req-11b-${idx}`,
								kind: "follow_up",
								text: `follow-${idx}`,
							});
						}

						const runRes = yield* engine.runPending();
						expect(steals).toBe(6);
						expect(runRes.turnsExecuted).toBe(2);
						expect(runRes.lastOutcome).toBe("done");

						for (let idx = 2; idx <= 7; idx++) {
							const sub = yield* rawJournal.read((tx) => tx.getSubmission(1, `req-11b-${idx}`));
							expect(sub?.status).toBe("aborted");
						}
						const survivor = yield* rawJournal.read((tx) => tx.getSubmission(1, "req-11b-8"));
						expect(survivor?.status).toBe("settled");
					}),
				),
			);
		});

		test("concurrent finalizeInterruptedTurnTask between interrupt and runPending with open hudson.live partial produces 1 assistant entry and 1 run_end", async () => {
			const dir = createTempDir("p027-probe-12a");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dir, "thread"));
						const liveCommitted = yield* Deferred.make<void>();
						const hangStream = yield* Deferred.make<void>();
						let liveReads = 0;

						const journal: ThreadJournalService = {
							...rawJournal,
							read: (fn) =>
								Effect.gen(function* () {
									const res = yield* rawJournal.read(fn);
									if (
										res !== undefined &&
										typeof res === "object" &&
										res !== null &&
										"kind" in res &&
										(res as { kind?: unknown }).kind === "hudson.live"
									) {
										liveReads += 1;
										if (liveReads === 1) {
											yield* Effect.yieldNow;
										}
									}
									return res;
								}),
							commitBatch: (ops, project) =>
								Effect.gen(function* () {
									const res = yield* rawJournal.commitBatch(ops, project);
									if (
										res._tag === "Committed" &&
										ops.some((o) => o._tag === "CreateDocument" && o.kind === "hudson.live")
									) {
										yield* Deferred.succeed(liveCommitted, undefined).pipe(Effect.ignore);
									}
									return res;
								}),
						};

						const replay = yield* makeReplayProvider(
							recordCassette({
								cassetteId: "probe-12a",
								mode: "ordered",
								provider: "openai",
								turns: [],
							}),
						);
						const provider: InferenceProviderService = {
							...replay.provider,
							stream: () =>
								Stream.concat(
									Stream.fromIterable<InferenceStreamEvent>([
										{ _tag: "ResponseStarted", responseId: "r_12a_1", model: "gpt-5-mini" },
										{ _tag: "TextDelta", delta: "partial-12a-content", outputIndex: 0 },
									]),
									Stream.fromEffect(
										Deferred.await(hangStream).pipe(
											Effect.as<InferenceStreamEvent>({
												_tag: "ResponseCompleted",
												responseId: "r_12a_1",
												model: "gpt-5-mini",
												stopReason: "stop",
												usage: makeUsage(),
												response: {
													responseId: "r_12a_1",
													model: "gpt-5-mini",
													provider: "openai",
													stopReason: "stop",
													text: "partial-12a-content",
													toolCalls: [],
													usage: makeUsage(),
												},
											}),
										),
									),
								),
						};

						const tools = yield* makeToolRegistry({ initialTools: [] });
						const engine = yield* makeThreadEngine({
							journal,
							provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dir,
							livePartialFlushChars: 1,
							livePartialFlushMs: 0,
						});

						yield* engine.deliver({ requestId: "req-12a-1", kind: "input", text: "stream" });
						const runFiber = yield* Effect.forkChild(engine.runPending());
						yield* Deferred.await(liveCommitted);

						const intExit = yield* Effect.exit(
							engine.interrupt({
								requestId: "int-12a",
								actor: "owner",
								queuePolicy: "withdraw",
							}),
						);
						expect(Exit.isSuccess(intExit)).toBe(true);

						const runExit = yield* Effect.exit(Fiber.join(runFiber));
						expect(Exit.isSuccess(runExit)).toBe(true);
						if (Exit.isSuccess(runExit)) {
							expect(runExit.value.lastOutcome).toBe("aborted");
						}

						const entries = yield* rawJournal.read((tx) => tx.listEntries(1));
						expect(entries.filter((e) => e.kind === "assistant").length).toBe(1);
						const runEnds = entries.filter(
							(e) => e.kind === "notice" && e.search_text.startsWith("run_end:"),
						);
						expect(runEnds.length).toBe(1);
					}),
				),
			);
		});

		test("interrupt racing between finish and drain emits exactly one run_end entry on both done and aborted paths", async () => {
			const dirDone = createTempDir("p027-probe-12b");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dirDone, "thread"));
						const inDrain = yield* Deferred.make<void>();
						const releaseDrain = yield* Deferred.make<void>();

						const replay = yield* makeReplayProvider(
							recordCassette({
								cassetteId: "probe-12b",
								mode: "ordered",
								provider: "openai",
								turns: [{ events: makeTextEvents("r_12b_1", ["done"]), usage: makeUsage() }],
							}),
						);
						const tools = yield* makeToolRegistry({ initialTools: [] });
						const engine = yield* makeThreadEngine({
							journal: rawJournal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dirDone,
							hooks: [
								{
									afterRun: () =>
										Effect.gen(function* () {
											yield* Deferred.succeed(inDrain, undefined);
											yield* Deferred.await(releaseDrain);
										}),
								},
							],
						});

						yield* engine.deliver({ requestId: "req-12b-1", kind: "input", text: "first" });
						yield* engine.deliver({
							requestId: "req-12b-kept",
							kind: "follow_up",
							text: "kept-item",
							onAbort: "keep",
						});
						const runFiber = yield* Effect.forkChild(engine.runPending());
						yield* Deferred.await(inDrain);

						const intRes = yield* engine.interrupt({
							requestId: "int-12b",
							actor: "owner",
							queuePolicy: "keep",
						});
						expect(intRes.interruptedTasks).toBe(1);
						yield* Deferred.succeed(releaseDrain, undefined).pipe(Effect.ignore);

						const runRes = yield* Fiber.join(runFiber);
						expect(runRes.lastOutcome).toBe("aborted");

						const entries = yield* rawJournal.read((tx) => tx.listEntries(1));
						const runEnds = entries
							.filter((e) => e.kind === "notice" && e.search_text.startsWith("run_end:"))
							.map((e) => e.search_text);
						expect(runEnds).toEqual(["run_end:done"]);

						const taskRow = yield* rawJournal.read((tx) => tx.listTasks({ conversationId: 1 })[0]);
						expect(taskRow?.status).toBe("completed");
						const keptSub = yield* rawJournal.read((tx) => tx.getSubmission(1, "req-12b-kept"));
						expect(keptSub?.status).toBe("queued");
					}),
				),
			);

			const dirAborted = createTempDir("p027-probe-12c");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dirAborted, "thread"));
						const finishEntered = yield* Deferred.make<void>();
						const allowFinishContinue = yield* Deferred.make<void>();
						const afterRunReached = yield* Deferred.make<void>();
						const releaseAfterRun = yield* Deferred.make<void>();
						let interceptFinish = true;

						const journal: ThreadJournalService = {
							...rawJournal,
							commitBatch: (ops, project) =>
								Effect.gen(function* () {
									const isTurnFinish =
										interceptFinish &&
										ops.some(
											(o) =>
												o._tag === "TransitionTask" &&
												o.status === "running" &&
												o.phase === "drain",
										);
									const res = yield* rawJournal.commitBatch(ops, project);
									if (isTurnFinish && res._tag === "Committed") {
										interceptFinish = false;
										yield* Deferred.succeed(finishEntered, undefined);
										yield* Deferred.await(allowFinishContinue);
									}
									return res;
								}),
						};

						const replay = yield* makeReplayProvider(
							recordCassette({
								cassetteId: "probe-12c",
								mode: "ordered",
								provider: "openai",
								turns: [{ events: makeTextEvents("r_12c_1", ["never"]), usage: makeUsage() }],
							}),
						);
						const tools = yield* makeToolRegistry({ initialTools: [] });
						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dirAborted,
							hooks: [
								{
									afterRun: () =>
										Effect.gen(function* () {
											yield* Deferred.succeed(afterRunReached, undefined);
											yield* Deferred.await(releaseAfterRun);
										}),
								},
							],
						});

						yield* engine.deliver({ requestId: "req-12c-1", kind: "input", text: "queued" });
						const queuedTurn = yield* rawJournal.read(
							(tx) => tx.listTasks({ conversationId: 1 })[0],
						);
						expect(queuedTurn?.status).toBe("queued");

						const intFiber = yield* Effect.forkChild(
							Effect.gen(function* () {
								yield* Deferred.await(finishEntered);
								return yield* engine.interrupt({
									requestId: "int-12c",
									actor: "owner",
									queuePolicy: "withdraw",
								});
							}),
						);

						yield* rawJournal.commitBatch(
							[
								{
									_tag: "TransitionTask",
									taskId: queuedTurn?.id ?? 0,
									expectedStatus: ["queued"],
									status: "queued",
									abortRequested: true,
									updatedMs: Date.now(),
								},
							],
							() => undefined,
						);

						const runFiber = yield* Effect.forkChild(engine.runPending());
						yield* Deferred.await(finishEntered);
						yield* Deferred.succeed(allowFinishContinue, undefined);
						yield* Deferred.await(afterRunReached);

						const intRes = yield* Fiber.join(intFiber);
						expect(intRes.interruptedTasks).toBe(1);
						yield* Deferred.succeed(releaseAfterRun, undefined).pipe(Effect.ignore);

						const runRes = yield* Fiber.join(runFiber);
						expect(runRes.lastOutcome).toBe("aborted");

						const entries = yield* rawJournal.read((tx) => tx.listEntries(1));
						const runEnds = entries
							.filter((e) => e.kind === "notice" && e.search_text.startsWith("run_end:"))
							.map((e) => e.search_text);
						expect(runEnds).toEqual(["run_end:aborted"]);

						const taskRow = yield* rawJournal.read((tx) => tx.listTasks({ conversationId: 1 })[0]);
						expect(taskRow?.status).toBe("aborted");
						const sub = yield* rawJournal.read((tx) => tx.getSubmission(1, "req-12c-1"));
						expect(sub?.status).toBe("aborted");
					}),
				),
			);
		});

		test("executeToolTask settles an aborted tool task lacking tool_result with one interrupted tool_result", async () => {
			const dir = createTempDir("p027-probe-a1");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const journal = yield* openFreshJournal(join(dir, "thread"));
						const hooks = yield* createHookRegistry();
						const tools = yield* makeToolRegistry({
							initialTools: [
								makeSimpleTool("probe_a1_tool", "unrepeatable", () =>
									Effect.succeed({
										content: [{ type: "text", text: "should-not-run" }],
										isError: false,
									}),
								),
							],
						});
						const toolRunner = createToolRunner({
							journal,
							tools,
							hooks,
							threadId: DEFAULT_THREAD_ID,
							hostId: DEFAULT_HOST_ID,
							cwd: dir,
						});

						const nowMs = Date.now();
						const created = yield* journal.commitBatch(
							[
								{
									_tag: "UpsertTask",
									conversationId: 1,
									kind: "hudson.tool",
									definitionVersion: 1,
									status: "queued",
									phase: "prepare",
									inputJson: JSON.stringify({ callId: "call_a1_1", toolName: "probe_a1_tool" }),
									checkpointJson: JSON.stringify({
										callId: "call_a1_1",
										toolName: "probe_a1_tool",
										replayClass: "unrepeatable",
										finalArgs: {},
									}),
									createdMs: nowMs,
									updatedMs: nowMs,
								},
							],
							(applied) => {
								const out = applied.outcomes.find((o) => o._tag === "UpsertTask");
								return out && out._tag === "UpsertTask" ? out.taskId : 0;
							},
						);
						expect(created._tag).toBe("Committed");
						if (created._tag !== "Committed") return;
						const taskId = created.value;
						expect(taskId).toBeGreaterThan(0);

						const abortedCommit = yield* journal.commitBatch(
							[
								{
									_tag: "TransitionTask",
									taskId,
									expectedStatus: ["queued"],
									status: "aborted",
									phase: "prepare",
									abortRequested: true,
									updatedMs: nowMs + 1,
								},
							],
							() => undefined,
						);
						expect(abortedCommit._tag).toBe("Committed");

						const runExit = yield* Effect.exit(toolRunner.executeToolTask(taskId));
						expect(Exit.isSuccess(runExit)).toBe(true);
						if (Exit.isSuccess(runExit)) {
							expect(runExit.value.kind).toBe("completed");
							if (runExit.value.kind === "completed") {
								expect(runExit.value.interrupted).toBe(true);
								expect(runExit.value.resultEntryId).toBeGreaterThan(0);
							}
						}

						const toolRow = yield* journal.read((tx) => tx.getTask(taskId));
						expect(toolRow?.status).toBe("aborted");
						expect(toolRow?.phase).toBe("finish");

						const toolResults = yield* journal.read((tx) =>
							tx.listEntries(1).filter((e) => e.kind === "tool_result" && e.by_task_id === taskId),
						);
						expect(toolResults.length).toBe(1);
						const payload = JSON.parse(toolResults[0]?.payload_json ?? "{}") as {
							interrupted?: boolean;
						};
						expect(payload.interrupted).toBe(true);
					}),
				),
			);
		});

		test("interrupt racing while beforeTool hook is in flight on a queued tool task settles aborted without storage_failed", async () => {
			const dir = createTempDir("p027-probe-a2");
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rawJournal = yield* openFreshJournal(join(dir, "thread"));
						const beforeToolEntered = yield* Deferred.make<void>();
						const allowBeforeToolExit = yield* Deferred.make<void>();
						const memoCommitAttempted = yield* Deferred.make<void>();
						let toolExecuted = false;
						let holdInterruptAfterCommit = true;

						const journal: ThreadJournalService = {
							...rawJournal,
							commitBatch: (ops, project) =>
								Effect.gen(function* () {
									const isInterruptCommit =
										holdInterruptAfterCommit &&
										ops.some((o) => o._tag === "RecordEvent" && o.kind === "interrupt");
									const isBeforeToolMemo = ops.some(
										(o) =>
											o._tag === "TransitionTask" &&
											o.phase === "beforeTool" &&
											o.status === "running",
									);
									const res = yield* rawJournal.commitBatch(ops, project);
									if (isInterruptCommit && res._tag === "Committed") {
										holdInterruptAfterCommit = false;
										yield* Deferred.succeed(allowBeforeToolExit, undefined);
										yield* Deferred.await(memoCommitAttempted);
									}
									if (isBeforeToolMemo) {
										yield* Deferred.succeed(memoCommitAttempted, undefined).pipe(Effect.ignore);
									}
									return res;
								}),
						};

						const replay = yield* makeReplayProvider(
							recordCassette({
								cassetteId: "probe-a2",
								mode: "ordered",
								provider: "openai",
								turns: [
									{
										events: makeToolCallEvents("r_a2_1", "call_a2_1", "slow_a2", {}),
										usage: makeUsage(),
									},
									{ events: makeTextEvents("r_a2_2", ["after-a2"]), usage: makeUsage() },
								],
							}),
						);
						const tools = yield* makeToolRegistry({
							initialTools: [
								makeSimpleTool("slow_a2", "unrepeatable", () =>
									Effect.sync(() => {
										toolExecuted = true;
										return { content: [{ type: "text", text: "executed" }], isError: false };
									}),
								),
							],
						});
						const engine = yield* makeThreadEngine({
							journal,
							provider: replay.provider,
							tools,
							defaultModel: "gpt-5-mini",
							cwd: dir,
							hooks: [
								{
									beforeTool: () =>
										Effect.gen(function* () {
											yield* Deferred.succeed(beforeToolEntered, undefined);
											yield* Deferred.await(allowBeforeToolExit);
											return { action: "run" as const };
										}),
								},
							],
						});

						yield* engine.deliver({ requestId: "req-a2-1", kind: "input", text: "go" });
						const runFiber = yield* Effect.forkChild(engine.runPending());
						yield* Deferred.await(beforeToolEntered);

						const intRes = yield* engine.interrupt({
							requestId: "int-a2",
							actor: "owner",
							queuePolicy: "withdraw",
						});
						expect(intRes.interruptedTasks).toBe(2);

						const runExit = yield* Effect.exit(Fiber.join(runFiber));
						expect(Exit.isSuccess(runExit)).toBe(true);
						if (Exit.isSuccess(runExit)) {
							expect(runExit.value.lastOutcome).toBe("aborted");
						}
						expect(toolExecuted).toBe(false);

						const toolRow = yield* rawJournal.read((tx) =>
							tx.listTasks({ conversationId: 1 }).find((t) => t.kind === "hudson.tool"),
						);
						expect(toolRow?.status).toBe("aborted");
						expect(toolRow?.phase).toBe("finish");

						const toolResults = yield* rawJournal.read((tx) =>
							tx.listEntries(1).filter((e) => e.kind === "tool_result"),
						);
						expect(toolResults.length).toBe(1);
						const payload = JSON.parse(toolResults[0]?.payload_json ?? "{}") as {
							interrupted?: boolean;
						};
						expect(payload.interrupted).toBe(true);
					}),
				),
			);
		});
	});
});
