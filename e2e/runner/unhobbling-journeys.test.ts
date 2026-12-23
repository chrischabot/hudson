import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executiveMount } from "@hudson/agent/executive-tools";
import { boundToolResult } from "@hudson/agent/result";
import { createCoreLocalTools, makeToolRegistry } from "@hudson/agent/tools";
import { FIXED_TOOL_CATALOGUE } from "@hudson/agent/tools/catalogue";
import { executeGrepTool } from "@hudson/agent/tools/grep";
import { type ToolExecutionContext, ToolExecutionError } from "@hudson/agent/types";
import {
	type InferenceProviderError,
	type InferenceRequest,
	InferenceRetryDeferred,
	type InferenceStreamEvent,
} from "@hudson/inference/types";
import type { ConversationId, HostId, ThreadId } from "@hudson/protocol/ids";
import { makeCommandJournalService } from "@hudson/runner/commands";
import { makeThreadEngine } from "@hudson/runner/engine";
import { openThreadJournal } from "@hudson/store/journal";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { codeModeSection } from "../../apps/cli/src/runner-codemode.ts";
import { mountCommandPorts } from "../../apps/cli/src/runner-ports/commands.ts";
import { makeOwnerQuestions } from "../../apps/cli/src/runner-ports/questions.ts";
import { makeProblemReportTool } from "../../apps/cli/src/runner-problem.ts";

test("2. Long-running shell command uses single-poll wait-for-exit, 300s yield, timeout_s TTL, 24KB inline budget, grep on saved refs, head-truncated read, and non-blocking request_user_input", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hudson-j2-"));
	try {
		const threadId = "thr_01J9UNHB000000000000000002" as ThreadId;
		const hostId = "hst_01J9UNHB000000000000000002" as HostId;
		const now = 1_765_000_000_000;
		let ttlPassedMs: number | undefined;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openThreadJournal({
						directory: dir,
						runner: { hostId, runnerInstanceId: "run_j2", runnerVersion: "1.0.0" },
						expectedPlacementEpoch: 1,
						profile: "fast",
						create: true,
						skipDirtyPreflight: true,
						init: {
							threadId,
							kind: "direct",
							role: "assistant",
							compactionProfile: "default",
							accessJson: JSON.stringify({ level: "full" }),
							hostId,
							placementEpoch: 1,
							placementState: "active",
							createdMs: now,
						},
					});
					const convRow = yield* journal.read((tx) =>
						tx.get<{ id: ConversationId }>("SELECT id FROM thread_conversations LIMIT 1"),
					);
					if (!convRow) throw new Error("missing conversation row");
					const convId = convRow.id;
					const taskRes = yield* journal.commitBatch(
						[
							{
								_tag: "UpsertTask",
								conversationId: convId,
								kind: "hudson.tool",
								definitionVersion: 1,
								status: "running",
								phase: "execute",
								inputJson: "{}",
								checkpointJson: "{}",
								createdMs: now,
								updatedMs: now,
							},
						],
						(applied) =>
							applied.outcomes
								.filter(
									(o): o is Extract<typeof o, { readonly _tag: "UpsertTask" }> =>
										o._tag === "UpsertTask",
								)
								.map((o) => o.taskId),
					);
					const taskId = taskRes._tag === "Committed" ? (taskRes.value[0] ?? 1) : 1;
					const cmdSvc = yield* makeCommandJournalService({
						journal,
						hostId,
						threadDir: dir,
						bootId: "boot-j2",
					});
					const wrappedCmdSvc = {
						...cmdSvc,
						startCommand: (req: Parameters<typeof cmdSvc.startCommand>[0]) => {
							if (req.command?.includes("TTL_PROBE")) ttlPassedMs = req.ttlMs;
							return cmdSvc.startCommand(req);
						},
					};
					const ports = mountCommandPorts({
						threadId,
						hostId,
						cwd: dir,
						workspace: dir,
						journal,
						commands: wrappedCmdSvc,
						blobs: {} as never,
						commandEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
						deny: (toolName: string, message: string) =>
							Effect.fail(new ToolExecutionError({ code: "denied", toolName, message })),
						ToolExecutionError,
					} as never);

					const ctx: ToolExecutionContext = {
						threadId,
						conversationId: convId,
						taskId,
						callId: "j2_call",
						hostId,
						cwd: dir,
						inlineTokenBudget: 8_000,
					};

					const commandPort = ports.command;
					if (!commandPort) throw new Error("missing command port");
					const execStart = yield* commandPort(
						"exec_command",
						{
							cmd: "for i in 1 2 3 4 5; do echo tick_$i; sleep 0.08; done",
							yield_time_ms: 250,
							timeout_s: 600,
						},
						ctx,
					);
					const execStructured = execStart.structured as {
						readonly state?: string;
						readonly sessionId?: number;
					};
					expect(execStructured.state).toBe("running");
					const startText =
						execStart.content[0]?.type === "text" ? (execStart.content[0].text ?? "") : "";
					expect(startText).toContain("await");

					let pollCount = 0;
					let finalStatus = execStructured.state;
					let combinedOutput = startText;
					while (finalStatus === "running" && pollCount < 10) {
						pollCount += 1;
						const waitRes = yield* commandPort(
							"write_stdin",
							{ session_id: execStructured.sessionId, yield_time_ms: 5_000 },
							ctx,
						);
						const ws = waitRes.structured as { readonly state?: string };
						finalStatus = ws.state;
						combinedOutput += waitRes.content[0]?.type === "text" ? waitRes.content[0].text : "";
					}
					expect(pollCount).toBe(1);
					expect(finalStatus).toBe("exited");
					expect(combinedOutput).toContain("tick_5");

					yield* commandPort(
						"exec_command",
						{ cmd: "echo TTL_PROBE", yield_time_ms: 300_000, timeout_s: 600 },
						{ ...ctx, callId: "j2_ttl" },
					);
					expect(ttlPassedMs).toBe(600_000);

					const largeOut = yield* commandPort(
						"exec_command",
						{
							cmd: `${process.execPath} -e 'console.log("A".repeat(18000))'`,
							yield_time_ms: 5_000,
							max_output_tokens: 6_000,
						},
						{ ...ctx, callId: "j2_large" },
					);
					const largeFirst = largeOut.content[0];
					const largeText = largeFirst?.type === "text" ? (largeFirst.text ?? "") : "";
					expect(Buffer.byteLength(largeText, "utf8")).toBeGreaterThanOrEqual(16_000);

					const grepRes = yield* executeGrepTool(
						{ pattern: "TARGET_LINE_42", path: "cmd:saved_log_01" },
						ctx,
						{
							readSaved: () =>
								Effect.succeed(
									new TextEncoder().encode("line 1\nTARGET_LINE_42=needle_found\nline 3\n"),
								),
						},
					);
					expect(grepRes.content[0]?.type === "text" ? grepRes.content[0].text : "").toContain(
						"TARGET_LINE_42=needle_found",
					);
					const grepBlobRes = yield* executeGrepTool(
						{ pattern: "BLOB_NEEDLE", path: `blob:${"a".repeat(64)}` },
						ctx,
						{
							readSaved: () =>
								Effect.succeed(new TextEncoder().encode("header\nBLOB_NEEDLE=ok\nfooter\n")),
						},
					);
					expect(
						grepBlobRes.content[0]?.type === "text" ? grepBlobRes.content[0].text : "",
					).toContain("BLOB_NEEDLE=ok");

					const headInput = Array.from({ length: 400 }, (_, i) => `L${i}: ${"x".repeat(120)}`).join(
						"\n",
					);
					const bounded = yield* boundToolResult(
						{ content: [{ type: "text", text: headInput }] },
						{
							modelLimit: 200_000,
							roundSize: 1,
							inlineLimit: 1_000,
							shape: "head",
						},
					);
					const boundedFirst = bounded.content[0];
					const boundedText = boundedFirst?.type === "text" ? (boundedFirst.text ?? "") : "";
					expect(Buffer.byteLength(boundedText, "utf8")).toBeLessThanOrEqual(4_200);
					expect(boundedText.startsWith("L0:")).toBe(true);
					expect(boundedText).not.toContain("L399:");

					let requested = false;
					const askOwner = makeOwnerQuestions({
						threadId,
						ask: () => {
							requested = true;
							return Effect.succeed(Option.some({ ok: true }));
						},
					} as never);
					const nonBlocking = yield* askOwner(
						{
							questions: [
								{
									id: "pref",
									header: "Style",
									question: "Optional preference?",
									options: [{ label: "Option A" }, { label: "Option B" }],
								},
							],
							wait: false,
						},
						ctx,
					);
					expect(requested).toBe(true);
					expect(nonBlocking.park).toBeUndefined();
					expect(nonBlocking.structured).toMatchObject({
						status: "open",
						waiting: false,
					});
				}),
			),
		);

		const execProps = (FIXED_TOOL_CATALOGUE.exec_command.parameters.properties ?? {}) as Record<
			string,
			Record<string, unknown>
		>;
		expect(execProps.yield_time_ms?.maximum).toBe(300_000);
		expect("timeout_s" in execProps).toBe(true);
		expect("tty" in execProps).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("3. 1M-window model avoids premature compaction and reactive context_overflow compacts and recovers cleanly", async () => {
	const dir1m = mkdtempSync(join(tmpdir(), "hudson-j3-1m-"));
	const dirOvf = mkdtempSync(join(tmpdir(), "hudson-j3-ovf-"));
	try {
		let prematureCompactions = 0;
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openThreadJournal({
						directory: dir1m,
						runner: {
							hostId: "hst_01J9UNHB000000000000000031" as HostId,
							runnerInstanceId: "run_j3_1m",
							runnerVersion: "1.0.0",
						},
						expectedPlacementEpoch: 1,
						profile: "fast",
						create: true,
						skipDirtyPreflight: true,
						init: {
							threadId: "thr_01J9UNHB000000000000000031" as ThreadId,
							kind: "direct",
							role: "assistant",
							compactionProfile: "default",
							accessJson: JSON.stringify({ level: "workspace" }),
							hostId: "hst_01J9UNHB000000000000000031" as HostId,
							placementEpoch: 1,
							placementState: "active",
							createdMs: 1_765_000_000_000,
						},
					});
					const tools = yield* makeToolRegistry({});
					const engine = yield* makeThreadEngine({
						journal,
						tools,
						cwd: dir1m,
						defaultModel: "claude-opus-4-5",
						compactMessages: () => {
							prematureCompactions += 1;
							return Effect.succeed("Summary");
						},
						provider: {
							provider: "anthropic",
							complete: () => Effect.die("unused"),
							stream: (req) => {
								const usage = {
									inputTokens: 1000,
									outputTokens: 10,
									cachedTokens: 0,
									reasoningTokens: 0,
									totalTokens: 1010,
									estimatedPlanCredits: null,
									replay: false,
								};
								return Stream.succeed<InferenceStreamEvent>({
									_tag: "ResponseCompleted",
									responseId: "r1",
									model: req.model,
									stopReason: "stop",
									usage,
									response: {
										responseId: "r1",
										provider: "anthropic",
										model: req.model,
										text: "ok",
										reasoningSummary: "",
										toolCalls: [],
										stopReason: "stop",
										usage,
									},
								});
							},
						},
					});
					const chunk = "word ".repeat(36_000);
					for (let i = 0; i < 5; i++) {
						yield* engine.deliver({
							requestId: `turn_${i}`,
							kind: "input",
							text: `Turn ${i}: ${chunk}`,
						});
						yield* engine.runPending();
					}
				}),
			),
		);
		expect(prematureCompactions).toBe(0);

		let overflowCompactions = 0;
		let streamAttempts = 0;
		let finalOutcome: string | undefined;
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openThreadJournal({
						directory: dirOvf,
						runner: {
							hostId: "hst_01J9UNHB000000000000000032" as HostId,
							runnerInstanceId: "run_j3_ovf",
							runnerVersion: "1.0.0",
						},
						expectedPlacementEpoch: 1,
						profile: "fast",
						create: true,
						skipDirtyPreflight: true,
						init: {
							threadId: "thr_01J9UNHB000000000000000032" as ThreadId,
							kind: "direct",
							role: "assistant",
							compactionProfile: "default",
							accessJson: JSON.stringify({ level: "workspace" }),
							hostId: "hst_01J9UNHB000000000000000032" as HostId,
							placementEpoch: 1,
							placementState: "active",
							createdMs: 1_765_000_000_000,
						},
					});
					const tools = yield* makeToolRegistry({});
					const engine = yield* makeThreadEngine({
						journal,
						tools,
						cwd: dirOvf,
						defaultModel: "gpt-5.2-codex",
						compactMessages: () => {
							overflowCompactions += 1;
							return Effect.succeed("Compacted checkpoint after overflow.");
						},
						provider: {
							provider: "openai",
							complete: () => Effect.die("unused"),
							stream: (req): Stream.Stream<InferenceStreamEvent, InferenceProviderError> => {
								streamAttempts += 1;
								const totalChars = JSON.stringify(req.messages).length;
								if (totalChars > 12_000 && overflowCompactions === 0) {
									return Stream.fail(
										new InferenceRetryDeferred({
											reason: "context_overflow",
											message: "context_length_exceeded",
											retryOwner: "compaction",
											retryAfterMs: 1,
											partialDiscarded: true,
										}),
									);
								}
								const usage = {
									inputTokens: 500,
									outputTokens: 20,
									cachedTokens: 0,
									reasoningTokens: 0,
									totalTokens: 520,
									estimatedPlanCredits: null,
									replay: false,
								};
								return Stream.succeed<InferenceStreamEvent>({
									_tag: "ResponseCompleted",
									responseId: `r_${streamAttempts}`,
									model: req.model,
									stopReason: "stop",
									usage,
									response: {
										responseId: `r_${streamAttempts}`,
										provider: "openai",
										model: req.model,
										text: "Recovered cleanly.",
										reasoningSummary: "",
										toolCalls: [],
										stopReason: "stop",
										usage,
									},
								});
							},
						},
					});
					const big = "overflow payload text ".repeat(300);
					for (let i = 0; i < 4; i++) {
						yield* engine.deliver({
							requestId: `ovf_${i}`,
							kind: "input",
							text: `Step ${i}: ${big}`,
						});
						const run = yield* engine.runPending();
						finalOutcome = run.lastOutcome;
					}
				}),
			),
		);
		expect(overflowCompactions).toBeGreaterThanOrEqual(1);
		expect(finalOutcome).toBe("done");
		expect(streamAttempts).toBeLessThanOrEqual(5);
	} finally {
		rmSync(dir1m, { recursive: true, force: true });
		rmSync(dirOvf, { recursive: true, force: true });
	}
});

test("4. Multi-turn status meter reports turn/context/usage/elapsed with stable KV prefix and graceful final-turn wrap-up", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hudson-j4-"));
	try {
		const threadId = "thr_01J9UNHB000000000000000004" as ThreadId;
		const hostId = "hst_01J9UNHB000000000000000004" as HostId;
		const requests: InferenceRequest[] = [];
		let finalOutcome: string | undefined;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openThreadJournal({
						directory: dir,
						runner: { hostId, runnerInstanceId: "run_j4", runnerVersion: "1.0.0" },
						expectedPlacementEpoch: 1,
						profile: "fast",
						create: true,
						skipDirtyPreflight: true,
						init: {
							threadId,
							kind: "direct",
							role: "assistant",
							compactionProfile: "default",
							accessJson: JSON.stringify({ level: "workspace" }),
							hostId,
							placementEpoch: 1,
							placementState: "active",
							createdMs: 1_765_000_000_000,
						},
					});
					const tools = yield* makeToolRegistry({
						initialTools: [
							{
								name: "probe_step",
								description: "step",
								parameters: { type: "object", properties: {}, additionalProperties: false },
								policy: { namespace: "workspace", readOnly: true, replay: "read" },
								execute: () => Effect.succeed({ content: [{ type: "text", text: "stepped" }] }),
							},
						],
					});
					const engine = yield* makeThreadEngine({
						journal,
						tools,
						cwd: dir,
						defaultModel: "gpt-5.2-codex",
						maxTurns: 3,
						provider: {
							provider: "openai",
							complete: () => Effect.die("unused"),
							stream: (req) => {
								requests.push(req);
								const serialized = JSON.stringify(req.messages);
								const seesFinalWarning = serialized.includes("final turn before limit");
								const usage = seesFinalWarning
									? {
											inputTokens: 1000,
											outputTokens: 80,
											cachedTokens: 600,
											reasoningTokens: 0,
											totalTokens: 1080,
											estimatedPlanCredits: null,
											replay: false,
										}
									: {
											inputTokens: 1000,
											outputTokens: 40,
											cachedTokens: 500,
											reasoningTokens: 0,
											totalTokens: 1040,
											estimatedPlanCredits: null,
											replay: false,
										};
								const stopReason = seesFinalWarning ? ("stop" as const) : ("tool_calls" as const);
								const ev: InferenceStreamEvent = {
									_tag: "ResponseCompleted",
									responseId: `r_${requests.length}`,
									model: req.model,
									stopReason,
									usage,
									response: {
										responseId: `r_${requests.length}`,
										provider: "openai",
										model: req.model,
										text: seesFinalWarning
											? "Gracefully wrapped up with current state and blockers."
											: "",
										reasoningSummary: "",
										toolCalls: seesFinalWarning
											? []
											: [
													{
														callId: `c_${requests.length}`,
														name: "probe_step",
														argumentsJson: "{}",
													},
												],
										stopReason,
										usage,
									},
								};
								return Stream.succeed(ev);
							},
						},
					});
					yield* engine.deliver({
						requestId: "j4_1",
						kind: "input",
						text: "Run multi-step check.",
					});
					const run = yield* engine.runPending();
					finalOutcome = run.lastOutcome;
				}),
			),
		);

		expect(requests).toHaveLength(3);
		expect(JSON.stringify(requests[0]?.messages)).not.toContain("[harness] turn ");
		const turn2Text = JSON.stringify(requests[1]?.messages);
		expect(turn2Text).toContain("[harness] turn 2/3");
		expect(turn2Text).toContain("context ~");
		expect(turn2Text).toContain("total in ");
		expect(turn2Text).toMatch(/elapsed \| \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/u);
		expect(JSON.stringify(requests[2]?.messages)).toContain("final turn before limit");
		for (let i = 1; i < requests.length; i++) {
			const prevMsgs = requests[i - 1]?.messages ?? [];
			const nextMsgs = requests[i]?.messages ?? [];
			expect(nextMsgs.length).toBeGreaterThanOrEqual(prevMsgs.length);
			for (let j = 0; j < prevMsgs.length; j++) {
				expect(JSON.stringify(nextMsgs[j])).toBe(JSON.stringify(prevMsgs[j]));
			}
		}
		expect(finalOutcome).toBe("done");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("5. Compact ui_render error recovers full component guide on demand and codeModeSection excludes unmounted tools", async () => {
	const core = createCoreLocalTools(undefined, true);
	const uiTool = core.find((t) => t.name === "ui_render");
	if (!uiTool) throw new Error("missing ui_render tool");
	const errResult = await Effect.runPromise(
		Effect.result(
			uiTool.execute(
				{ title: "Bad", summary: "Bad", spec: "{not valid json" },
				{
					threadId: "thr_01J9UNHB000000000000000005" as ThreadId,
					conversationId: 1 as ConversationId,
					taskId: 1,
					callId: "ui_err",
					hostId: "hst_01J9UNHB000000000000000005" as HostId,
					cwd: process.cwd(),
					inlineTokenBudget: 8_000,
				},
			),
		),
	);
	expect(errResult._tag).toBe("Failure");
	if (errResult._tag === "Failure") {
		expect(errResult.failure.message).toContain("Spec:");
		expect(errResult.failure.message.length).toBeGreaterThan(500);
	}

	const cm = await Effect.runPromise(codeModeSection());
	expect(Buffer.byteLength(cm, "utf8")).toBeLessThanOrEqual(900);
	expect(cm).not.toContain("fixture_");
	expect(cm).not.toContain("browser_");
});

test("7. Unattended report_problem persists durable notice across all 8 seats without blocking or adding resident tokens", async () => {
	const seats = [
		"thread",
		"errand",
		"mission",
		"assigned_staff",
		"leaf",
		"ops",
		"chief",
		"manager",
	] as const;
	for (const role of seats) {
		const m = executiveMount(role);
		if (m !== undefined) {
			expect(m, `seat ${role} missing report_problem`).toContain("report_problem");
		}
	}

	const dir = mkdtempSync(join(tmpdir(), "hudson-j7-"));
	try {
		const threadId = "thr_01J9UNHB000000000000000007" as ThreadId;
		const hostId = "hst_01J9UNHB000000000000000007" as HostId;
		let turn = 0;
		let runOutcome: string | undefined;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openThreadJournal({
						directory: dir,
						runner: { hostId, runnerInstanceId: "run_j7", runnerVersion: "1.0.0" },
						expectedPlacementEpoch: 1,
						profile: "fast",
						create: true,
						skipDirtyPreflight: true,
						init: {
							threadId,
							kind: "direct",
							role: "assistant",
							compactionProfile: "default",
							accessJson: JSON.stringify({ level: "workspace" }),
							hostId,
							placementEpoch: 1,
							placementState: "active",
							createdMs: 1_765_000_000_000,
						},
					});
					const problemTool = makeProblemReportTool({ threadId, journal });
					expect(problemTool.policy?.deferred).toBe(true);
					const tools = yield* makeToolRegistry({ initialTools: [problemTool] });
					expect(yield* tools.listExposed()).toHaveLength(0);

					const engine = yield* makeThreadEngine({
						journal,
						tools,
						cwd: dir,
						defaultModel: "gpt-5.2-codex",
						provider: {
							provider: "openai",
							complete: () => Effect.die("unused"),
							stream: (req): Stream.Stream<InferenceStreamEvent, InferenceProviderError> => {
								turn += 1;
								if (turn === 1) {
									const usage = {
										inputTokens: 100,
										outputTokens: 30,
										cachedTokens: 0,
										reasoningTokens: 0,
										totalTokens: 130,
										estimatedPlanCredits: null,
										replay: false,
									};
									return Stream.succeed<InferenceStreamEvent>({
										_tag: "ResponseCompleted",
										responseId: "r1",
										model: req.model,
										stopReason: "tool_calls",
										usage,
										response: {
											responseId: "r1",
											provider: "openai",
											model: req.model,
											text: "",
											reasoningSummary: "",
											toolCalls: [
												{
													callId: "prob_1",
													name: "report_problem",
													argumentsJson: JSON.stringify({
														category: "credential",
														summary: "Missing GITHUB_TOKEN in unattended runner",
														tool_name: "exec_command",
														details: "gh pr list returned 401",
														blocking: false,
													}),
												},
											],
											stopReason: "tool_calls",
											usage,
										},
									});
								}
								const usage = {
									inputTokens: 120,
									outputTokens: 25,
									cachedTokens: 0,
									reasoningTokens: 0,
									totalTokens: 145,
									estimatedPlanCredits: null,
									replay: false,
								};
								return Stream.succeed<InferenceStreamEvent>({
									_tag: "ResponseCompleted",
									responseId: "r2",
									model: req.model,
									stopReason: "stop",
									usage,
									response: {
										responseId: "r2",
										provider: "openai",
										model: req.model,
										text: "Reported missing credential and finished remaining local checks.",
										reasoningSummary: "",
										toolCalls: [],
										stopReason: "stop",
										usage,
									},
								});
							},
						},
					});

					yield* engine.deliver({
						requestId: "j7_1",
						kind: "input",
						text: "Run unattended checks and log any environment issues.",
					});
					const res = yield* engine.runPending();
					runOutcome = res.lastOutcome;

					const notice = yield* journal.read((tx) =>
						tx.get<{ readonly payload_json: string; readonly search_text: string }>(
							"SELECT payload_json, search_text FROM thread_entries WHERE kind = 'notice' AND search_text LIKE 'harness_problem:%' ORDER BY id DESC LIMIT 1",
						),
					);
					expect(notice?.search_text).toContain("harness_problem:credential");
					expect(notice?.payload_json).toContain("Missing GITHUB_TOKEN in unattended runner");
				}),
			),
		);

		expect(runOutcome).toBe("done");
		expect(turn).toBe(2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
