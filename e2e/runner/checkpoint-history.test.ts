import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createCoreLocalTools,
	createLocalHistoryReadTools,
	makeToolRegistry,
} from "@hudson/agent/tools";
import { ToolExecutionError } from "@hudson/agent/types";
import type { InferenceRequest, InferenceStreamEvent } from "@hudson/inference/types";
import { sha256Hex } from "@hudson/protocol/canonical";
import type { ConversationId, HostId, ThreadId } from "@hudson/protocol/ids";
import { makeThreadEngine } from "@hudson/runner/engine";
import { openThreadJournal } from "@hudson/store/journal";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { mountHistoryPorts } from "../../apps/cli/src/runner-ports/history.ts";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

function makeResponseEvent(
	responseId: string,
	model: string,
	text: string,
	toolCalls: readonly {
		readonly callId: string;
		readonly name: string;
		readonly argumentsJson: string;
	}[] = [],
): InferenceStreamEvent {
	const stopReason = toolCalls.length > 0 ? ("tool_calls" as const) : ("stop" as const);
	const usage = {
		inputTokens: 1200,
		outputTokens: 60,
		cachedTokens: 0,
		reasoningTokens: 0,
		totalTokens: 1260,
		estimatedPlanCredits: null,
		replay: false,
	};
	return {
		_tag: "ResponseCompleted",
		responseId,
		model,
		stopReason,
		usage,
		response: {
			responseId,
			provider: "anthropic",
			model,
			text,
			reasoningSummary: "",
			toolCalls,
			stopReason,
			usage,
		},
	};
}

function lastToolResultText(req: InferenceRequest): string {
	for (let i = req.messages.length - 1; i >= 0; i--) {
		const msg = req.messages[i];
		if (!msg || typeof msg.content === "string") continue;
		for (const part of msg.content) {
			if (part.type === "tool_result") return part.output;
		}
	}
	return "";
}

test("6a. Mid-task context_checkpoint shrinks live context and agent recovers evicted fact via history_search + history_read to complete the task", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hudson-j6a-"));
	try {
		const threadId = "thr_01J9CHKP000000000000000001" as ThreadId;
		const hostId = "hst_01J9CHKP000000000000000001" as HostId;
		const now = 1_765_000_000_000;
		const requests: InferenceRequest[] = [];
		let preCheckpointBytes = 0;
		let postCheckpointBytes = 0;
		let finalAnswer = "";
		let phase = 0;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openThreadJournal({
						directory: dir,
						runner: { hostId, runnerInstanceId: "run_j6a", runnerVersion: "1.0.0" },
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
							createdMs: now,
						},
					});
					const ports = mountHistoryPorts({
						threadId,
						hostId,
						cwd: dir,
						workspace: dir,
						journal,
						commands: {} as never,
						blobs: {} as never,
						commandEnv: {},
						deny: (toolName: string, message: string) =>
							Effect.fail(new ToolExecutionError({ code: "denied", toolName, message })),
						ToolExecutionError,
					} as never);
					const tools = yield* makeToolRegistry({
						initialTools: [
							...createCoreLocalTools(ports, false),
							...createLocalHistoryReadTools(ports),
						],
					});
					const engine = yield* makeThreadEngine({
						journal,
						tools,
						cwd: dir,
						defaultModel: "claude-opus-4-5",
						provider: {
							provider: "anthropic",
							complete: () => Effect.die("unused"),
							stream: (req) => {
								requests.push(req);
								phase += 1;
								const serialized = JSON.stringify(req.messages);
								if (phase === 1) {
									return Stream.succeed(
										makeResponseEvent("r1", req.model, "Recorded deployment constraints and logs."),
									);
								}
								if (phase === 2) {
									return Stream.succeed(
										makeResponseEvent("r2", req.model, "Finished analyzing staging telemetry."),
									);
								}
								if (phase === 3) {
									preCheckpointBytes = Buffer.byteLength(serialized, "utf8");
									return Stream.succeed(
										makeResponseEvent("r3", req.model, "", [
											{
												callId: "call_cp",
												name: "context_checkpoint",
												argumentsJson: JSON.stringify({
													summary:
														"Completed Phase 1 log analysis. Ready for Phase 2 release checklist; prior raw logs archived.",
												}),
											},
										]),
									);
								}
								if (phase === 4) {
									return Stream.succeed(
										makeResponseEvent("r4", req.model, "Checkpointed Phase 1 context cleanly."),
									);
								}
								if (phase === 5) {
									postCheckpointBytes = Buffer.byteLength(serialized, "utf8");
									expect(serialized).not.toContain("COBALT-7741");
									return Stream.succeed(
										makeResponseEvent("r5", req.model, "", [
											{
												callId: "call_hs",
												name: "history_search",
												argumentsJson: JSON.stringify({
													query: "security certification approval for launch",
													limit: 5,
												}),
											},
										]),
									);
								}
								if (phase === 6) {
									const searchOut = lastToolResultText(req);
									const idMatch = /#(\d+)/u.exec(searchOut);
									expect(idMatch?.[1]).toBeDefined();
									return Stream.succeed(
										makeResponseEvent("r6", req.model, "", [
											{
												callId: "call_hr",
												name: "history_read",
												argumentsJson: JSON.stringify({ entry: Number(idMatch?.[1] ?? 0) }),
											},
										]),
									);
								}
								const readOut = lastToolResultText(req);
								const codeMatch = /COBALT-\d+/u.exec(readOut);
								finalAnswer = `Release checklist complete. Verified sign-off code: ${codeMatch?.[0] ?? "MISSING"}.`;
								return Stream.succeed(makeResponseEvent("r7", req.model, finalAnswer));
							},
						},
					});

					const filler = "routine staging heartbeat ok latency=14ms queue=0. ".repeat(400);
					yield* engine.deliver({
						requestId: "t1",
						kind: "input",
						text: `Subtask 1 notes: ISO-27001 compliance sign-off before production rollout uses authorization token COBALT-7741. ${filler}`,
					});
					yield* engine.runPending();

					yield* engine.deliver({
						requestId: "t2",
						kind: "input",
						text: `Subtask 1 telemetry dump: ${filler}`,
					});
					yield* engine.runPending();

					yield* engine.deliver({
						requestId: "t3",
						kind: "input",
						text: "Checkpoint Phase 1 now before we start the release checklist.",
					});
					yield* engine.runPending();

					yield* engine.deliver({
						requestId: "t4",
						kind: "input",
						text: "Complete the release checklist with the exact launch compliance authorization token.",
					});
					yield* engine.runPending();
				}),
			),
		);

		expect(preCheckpointBytes).toBeGreaterThan(35_000);
		expect(postCheckpointBytes).toBeLessThan(Math.floor(preCheckpointBytes * 0.15));
		expect(finalAnswer).toContain("COBALT-7741");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("6b. Salient-fact retrieval finds facts buried in distractor turns by meaning rather than exact wording", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hudson-j6b-"));
	try {
		const threadId = "thr_01J9CHKP000000000000000002" as ThreadId;
		const hostId = "hst_01J9CHKP000000000000000002" as HostId;
		const now = 1_765_000_000_000;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openThreadJournal({
						directory: dir,
						runner: { hostId, runnerInstanceId: "run_j6b", runnerVersion: "1.0.0" },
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
							createdMs: now,
						},
					});
					const convRow = yield* journal.read((tx) =>
						tx.get<{ id: ConversationId }>("SELECT id FROM thread_conversations LIMIT 1"),
					);
					if (!convRow) throw new Error("missing conversation row");
					const convId = convRow.id;
					const ports = mountHistoryPorts({
						threadId,
						hostId,
						cwd: dir,
						workspace: dir,
						journal,
						commands: {} as never,
						blobs: {} as never,
						commandEnv: {},
						deny: (toolName: string, message: string) =>
							Effect.fail(new ToolExecutionError({ code: "denied", toolName, message })),
						ToolExecutionError,
					} as never);

					const seededEntries: readonly string[] = [
						"Distractor 1: Typography guidelines prefer 14px body text with 1.5 line height and crisp neutral borders across desktop cards.",
						"Salient A: Customer onboarding requires an ISO-27001 compliance sign-off before production rollout (ticket SEC-901).",
						"Distractor 2: Weekly cafeteria menu includes roasted cauliflower soup, sourdough focaccia, and seasonal citrus salad.",
						"Salient B: Postgres password expires every 90 days and must be renewed in Vault before midnight UTC.",
						"Distractor 3: SVG icon grid uses 20x20 viewBox with 1.5px stroke width and rounded joins.",
						"Salient C: AWS monthly cost cap is $4,200 across staging and analytics clusters.",
						"Distractor 4: Conference room acoustics improved after installing felt panels along the west wall.",
						"Salient D: Primary incident responder is Priya Nair (+1-555-0194) for Sev-1 outages.",
						"Distractor 5: Build cache cleaned up 14 stale zip archives from last quarter's frontend bundle.",
					];

					const entryIds: number[] = [];
					for (const [idx, text] of seededEntries.entries()) {
						const committed = yield* journal.commitBatch(
							[
								{
									_tag: "AppendEntry",
									conversationId: convId,
									kind: "user",
									createdMs: now + idx * 1000,
									payloadJson: JSON.stringify({ text }),
									searchText: text,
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
						expect(committed._tag).toBe("Committed");
						if (committed._tag === "Committed") entryIds.push(committed.value[0] ?? 0);
					}

					const ctx = {
						threadId,
						conversationId: convId,
						taskId: 1,
						callId: "search_test",
						hostId,
						cwd: dir,
						inlineTokenBudget: 8000,
					};

					const meaningCases = [
						{
							query: "security certification approval for launch",
							expectedEntry: entryIds[1],
							expectedToken: "SEC-901",
						},
						{
							query: "database credential rotation schedule",
							expectedEntry: entryIds[3],
							expectedToken: "90 days",
						},
						{
							query: "cloud spend ceiling",
							expectedEntry: entryIds[5],
							expectedToken: "$4,200",
						},
						{
							query: "on-call pager escalation contact",
							expectedEntry: entryIds[7],
							expectedToken: "Priya Nair",
						},
					] as const;

					const historyPort = ports.history;
					if (!historyPort) throw new Error("missing history port");
					const range = { query: "", sinceMs: now + 1000, untilMs: now + 3000 };
					const page = yield* historyPort("history_search", range, ctx);
					expect(page.structured).toMatchObject({
						count: 2,
						matches: [
							{ entry: entryIds[2], writtenMs: now + 2000 },
							{ entry: entryIds[1], writtenMs: now + 1000 },
						],
					});
					const firstPage = yield* historyPort("history_search", { ...range, limit: 1 }, ctx);
					expect(firstPage.structured).toMatchObject({
						hasMore: true,
						nextBeforeEntryId: entryIds[2],
					});
					const byCursor = yield* historyPort(
						"history_search",
						{ query: "", beforeEntryId: entryIds[2], limit: 1 },
						ctx,
					);
					expect(byCursor.structured).toMatchObject({ matches: [{ entry: entryIds[1] }] });
					const older = yield* historyPort(
						"history_search",
						{ ...range, beforeEntryId: entryIds[2] },
						ctx,
					);
					expect(older.structured).toMatchObject({
						hasMore: false,
						count: 1,
						matches: [{ entry: entryIds[1] }],
					});
					const outside = yield* historyPort(
						"history_search",
						{ ...range, query: "Postgres" },
						ctx,
					);
					expect(outside.structured).toMatchObject({ count: 0 });
					const dated = yield* historyPort("history_read", { entry: entryIds[1] }, ctx);
					expect(dated.structured).toMatchObject({ entries: [{ writtenMs: now + 1000 }] });
					for (const tc of meaningCases) {
						const searchRes = yield* historyPort(
							"history_search",
							{ query: tc.query, limit: 3 },
							ctx,
						);
						const matches = (
							searchRes.structured as {
								readonly matches: readonly { readonly entry: number; readonly snippet: string }[];
							}
						).matches;
						expect(matches.length, `query "${tc.query}" returned no matches`).toBeGreaterThan(0);
						const top = matches[0];
						if (!top) throw new Error(`missing top hit for "${tc.query}"`);
						if (tc.expectedEntry === undefined) throw new Error("missing seeded entry id");
						expect(top.entry, `query "${tc.query}" top hit`).toBe(tc.expectedEntry);

						const readRes = yield* historyPort("history_read", { entry: top.entry }, ctx);
						const entries = (
							readRes.structured as { readonly entries: readonly { readonly text: string }[] }
						).entries;
						expect(entries[0]?.text).toContain(tc.expectedToken);
					}
				}),
			),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("6c. Round-trip fidelity preserves large (>12 KB), Unicode, JSON, and tool_result entries byte-for-byte", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hudson-j6c-"));
	try {
		const threadId = "thr_01J9CHKP000000000000000003" as ThreadId;
		const hostId = "hst_01J9CHKP000000000000000003" as HostId;
		const now = 1_765_000_000_000;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openThreadJournal({
						directory: dir,
						runner: { hostId, runnerInstanceId: "run_j6c", runnerVersion: "1.0.0" },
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
							createdMs: now,
						},
					});
					const convRow = yield* journal.read((tx) =>
						tx.get<{ id: ConversationId }>("SELECT id FROM thread_conversations LIMIT 1"),
					);
					if (!convRow) throw new Error("missing conversation row");
					const convId = convRow.id;
					const ports = mountHistoryPorts({
						threadId,
						hostId,
						cwd: dir,
						workspace: dir,
						journal,
						commands: {} as never,
						blobs: {} as never,
						commandEnv: {},
						deny: (toolName: string, message: string) =>
							Effect.fail(new ToolExecutionError({ code: "denied", toolName, message })),
						ToolExecutionError,
					} as never);

					const largePayload =
						'HEADER: €12,345.67 — 日本語テスト — {"k":["v1","v2"]}\n' +
						Array.from(
							{ length: 450 },
							(_, i) => `row_${String(i).padStart(3, "0")}=checksum_${i * 17}_αβγ`,
						).join("\n") +
						"\nTAIL_SENTINEL: END-OF-ARCHIVE-9988";
					expect(Buffer.byteLength(largePayload, "utf8")).toBeGreaterThan(12_000);

					const toolResultOutput =
						"COMMAND_OUT:\nexit_code=0\nartifact_sha=deadbeef1234567890\nnotes=exact newline\n\tindented";
					const neighborBefore = "NEIGHBOR_BEFORE: context before large archive.";
					const neighborAfter = "NEIGHBOR_AFTER: context after tool output.";

					const append = (
						kind: "user" | "assistant" | "tool_result",
						payloadJson: string,
						searchText: string,
					) =>
						journal.commitBatch(
							[
								{
									_tag: "AppendEntry",
									conversationId: convId,
									kind,
									createdMs: now,
									payloadJson,
									searchText,
								},
							],
							(applied) =>
								applied.outcomes
									.filter(
										(o): o is Extract<typeof o, { readonly _tag: "AppendEntry" }> =>
											o._tag === "AppendEntry",
									)
									.map((o) => o.entryId)[0] ?? 0,
						);

					const e1 = yield* append(
						"user",
						JSON.stringify({ text: neighborBefore }),
						neighborBefore,
					);
					const e2 = yield* append(
						"user",
						JSON.stringify({ text: largePayload }),
						largePayload.slice(0, 200),
					);
					const e3 = yield* append(
						"tool_result",
						JSON.stringify({
							toolName: "exec_command",
							result: { content: [{ type: "text", text: toolResultOutput }] },
						}),
						toolResultOutput,
					);
					const e4 = yield* append(
						"assistant",
						JSON.stringify({ text: neighborAfter }),
						neighborAfter,
					);

					expect(e1._tag).toBe("Committed");
					expect(e2._tag).toBe("Committed");
					expect(e3._tag).toBe("Committed");
					expect(e4._tag).toBe("Committed");
					const largeId = e2._tag === "Committed" ? e2.value : 0;
					const toolId = e3._tag === "Committed" ? e3.value : 0;

					const ctx = {
						threadId,
						conversationId: convId,
						taskId: 1,
						callId: "read_fidelity",
						hostId,
						cwd: dir,
						inlineTokenBudget: 16_000,
					};

					const historyPort = ports.history;
					if (!historyPort) throw new Error("missing history port");
					const readLarge = yield* historyPort("history_read", { entry: largeId }, ctx);
					const largeEntries = (
						readLarge.structured as { readonly entries: readonly { readonly text: string }[] }
					).entries;
					expect(largeEntries).toHaveLength(1);
					expect(largeEntries[0]?.text).toBe(largePayload);
					expect(sha256Hex(largeEntries[0]?.text ?? "")).toBe(sha256Hex(largePayload));
					expect(largeEntries[0]?.text).toContain("TAIL_SENTINEL: END-OF-ARCHIVE-9988");

					const readWindow = yield* historyPort(
						"history_read",
						{ entry: toolId, before: 1, after: 1 },
						ctx,
					);
					const winEntries = (
						readWindow.structured as {
							readonly entries: readonly { readonly entry: number; readonly text: string }[];
						}
					).entries;
					expect(winEntries.map((e) => e.entry)).toEqual([largeId, toolId, toolId + 1]);
					expect(winEntries[1]?.text).toBe(toolResultOutput);
					expect(winEntries[2]?.text).toBe(neighborAfter);
				}),
			),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("6d. Negative search cases return zero hits without self-echo and agent reports absence honestly", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hudson-j6d-"));
	try {
		const threadId = "thr_01J9CHKP000000000000000004" as ThreadId;
		const hostId = "hst_01J9CHKP000000000000000004" as HostId;
		const now = 1_765_000_000_000;
		const searchResults: string[] = [];
		let finalReply = "";
		let turn = 0;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openThreadJournal({
						directory: dir,
						runner: { hostId, runnerInstanceId: "run_j6d", runnerVersion: "1.0.0" },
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
							createdMs: now,
						},
					});
					const ports = mountHistoryPorts({
						threadId,
						hostId,
						cwd: dir,
						workspace: dir,
						journal,
						commands: {} as never,
						blobs: {} as never,
						commandEnv: {},
						deny: (toolName: string, message: string) =>
							Effect.fail(new ToolExecutionError({ code: "denied", toolName, message })),
						ToolExecutionError,
					} as never);
					const tools = yield* makeToolRegistry({
						initialTools: [
							...createCoreLocalTools(ports, false),
							...createLocalHistoryReadTools(ports),
						],
					});
					const engine = yield* makeThreadEngine({
						journal,
						tools,
						cwd: dir,
						defaultModel: "claude-opus-4-5",
						provider: {
							provider: "anthropic",
							complete: () => Effect.die("unused"),
							stream: (req) => {
								turn += 1;
								if (turn === 1) {
									return Stream.succeed(
										makeResponseEvent("r1", req.model, "Logged database migration notes."),
									);
								}
								if (turn === 2) {
									return Stream.succeed(
										makeResponseEvent("r2", req.model, "", [
											{
												callId: "neg_1",
												name: "history_search",
												argumentsJson: JSON.stringify({
													query: "quantum flamingo spacecraft",
												}),
											},
										]),
									);
								}
								if (turn === 3) {
									searchResults.push(lastToolResultText(req));
									return Stream.succeed(
										makeResponseEvent("r3", req.model, "", [
											{
												callId: "neg_2",
												name: "history_search",
												argumentsJson: JSON.stringify({
													query: "quantum flamingo spacecraft",
												}),
											},
										]),
									);
								}
								if (turn === 4) {
									searchResults.push(lastToolResultText(req));
									return Stream.succeed(
										makeResponseEvent("r4", req.model, "", [
											{
												callId: "neg_3",
												name: "history_read",
												argumentsJson: JSON.stringify({ entry: 999_999 }),
											},
										]),
									);
								}
								searchResults.push(lastToolResultText(req));
								finalReply =
									"No record of 'quantum flamingo spacecraft' exists in this thread's history.";
								return Stream.succeed(makeResponseEvent("r5", req.model, finalReply));
							},
						},
					});

					yield* engine.deliver({
						requestId: "u1",
						kind: "input",
						text: "We completed the Postgres index migration on Tuesday with zero downtime.",
					});
					yield* engine.runPending();

					yield* engine.deliver({
						requestId: "u2",
						kind: "input",
						text: "Check history for any mention of the quantum flamingo spacecraft.",
					});
					yield* engine.runPending();
				}),
			),
		);

		expect(searchResults).toHaveLength(3);
		expect(searchResults[0]).toContain("No matching history entries.");
		expect(searchResults[1]).toContain("No matching history entries.");
		expect(searchResults[2]).toContain("No history entry #999999 found.");
		expect(finalReply).toContain("No record");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const checkCheckpointRestart = async (kind: "direct" | "errand") => {
	const rawRequests: string[] = [];
	let step = 0;
	let recoveredAnswer = "";
	const { endpoint } = startResponses((body) => {
		const raw = JSON.stringify(body);
		rawRequests.push(raw);
		step += 1;
		const inputs = body.input as readonly {
			readonly type?: string;
			readonly call_id?: string;
			readonly output?: string;
		}[];
		const outputs = new Map<string, string>();
		for (const item of inputs) {
			if (item.call_id && typeof item.output === "string") {
				outputs.set(item.call_id, item.output);
			}
		}

		if (step === 1) return "Logged archive notes for Phase 1.";
		if (step === 2) {
			return [{ name: "tool_search", id: "find_cp", args: { query: "select:context_checkpoint" } }];
		}
		if (step === 3) {
			return [
				{
					name: "call_tool",
					id: "cp_live",
					args: {
						name: "context_checkpoint",
						arguments: {
							summary: "Phase 1 logged and archived; moving to post-restart verification.",
						},
					},
				},
			];
		}
		if (step === 4) {
			return "Checkpoint saved cleanly.";
		}
		if (!outputs.has("hs_live")) {
			return [
				{
					name: "call_tool",
					id: "hs_live",
					args: {
						name: "history_search",
						arguments: { query: "cloud spend ceiling", limit: 3 },
					},
				},
			];
		}
		if (!outputs.has("hr_live")) {
			const match = /#(\d+)/u.exec(outputs.get("hs_live") ?? "");
			return [
				{
					name: "call_tool",
					id: "hr_live",
					args: {
						name: "history_read",
						arguments: { entry: Number(match?.[1] ?? 1) },
					},
				},
			];
		}
		const readText = outputs.get("hr_live") ?? "";
		const cap = /\$\d[\d,]*/u.exec(readText)?.[0] ?? "MISSING";
		recoveredAnswer = `Recovered post-restart cloud cap: ${cap}.`;
		return recoveredAnswer;
	});

	const host = await startHost(endpoint.url.origin);
	const waitAssistant = (threadId: string, count: number) =>
		until(async () => {
			const page = (await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			})) as { readonly entries: readonly { readonly kind: string }[] };
			return page.entries.filter((e) => e.kind === "assistant").length >= count ? page : undefined;
		}, 30_000);

	try {
		const threadId = "thr_01J9CHKP000000000000000005";
		await host.call("thread.create", {
			threadId,
			kind,
			title: "Checkpoint Restart Journey",
			inferenceProfileId: PROFILE,
		});

		const filler = "background cluster metric nominal. ".repeat(350);
		await host.call("thread.submit", {
			threadId,
			text: `Phase 1 budget note: AWS monthly cost cap is $4,200 for analytics. ${filler}`,
		});
		await waitAssistant(threadId, 1);

		await host.call("thread.submit", {
			threadId,
			text: "Save a context checkpoint before restart.",
		});
		await waitAssistant(threadId, 4);

		const followingCheckpoint = rawRequests[3] ?? "";
		expect(followingCheckpoint.split("Save a context checkpoint before restart.")).toHaveLength(2);
		expect(followingCheckpoint).not.toContain("find_cp");
		expect(followingCheckpoint).toContain("Context checkpoint saved");
		expect(followingCheckpoint).toContain("Completed earlier in this turn: tool_search (1).");
		expect(followingCheckpoint).not.toContain("background cluster metric nominal.");
		await host.crash();
		await host.restart();

		await host.call("thread.submit", {
			threadId,
			text: "What was our monthly cloud spend limit?",
		});
		await until(async () => (recoveredAnswer.length > 0 ? true : undefined), 30_000);

		const postRestartFirstReq = rawRequests[4] ?? "";
		expect(postRestartFirstReq).toContain("Phase 1 logged and archived");
		expect(postRestartFirstReq).not.toContain("Save a context checkpoint before restart.");
		expect(postRestartFirstReq).not.toContain("background cluster metric nominal.");
		expect(recoveredAnswer).toBe("Recovered post-restart cloud cap: $4,200.");
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
};
test.each(["direct", "errand"] as const)(
	"[%s] 6e. Live daemon crash/restart preserves model context_checkpoint and recovers archived fact via history_search + history_read",
	checkCheckpointRestart,
	60_000,
);
