import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import { brokerPreEffectFault } from "../errors.ts";
import type { makeServerOps } from "./servers.ts";
import { clampPollMs, storeTask } from "./tasks.ts";
import {
	isMcpToolAllowedForModel,
	MCP_MAX_INPUT_ROUNDS,
	MCP_MAX_UPLOAD_ROUNDS,
	type McpManagerService,
	type McpManagerState,
	type McpTransportCallResult,
	mcpToolPolicyRefusal,
} from "./types.ts";

export function makeCallOps(
	state: McpManagerState,
	deps: Pick<ReturnType<typeof makeServerOps>, "requireServer">,
) {
	const call: McpManagerService["call"] = (params, runnerInstanceId) =>
		Effect.gen(function* () {
			const reg = yield* deps.requireServer(params.server, params.threadId);
			// invariant(03-host-broker §160): enforce server tool allow/deny, view ownerOff/rolePolicy.deny, and appOnly visibility BEFORE dispatching to transport
			const refusal = mcpToolPolicyRefusal(reg.entry, params.tool);
			if (refusal) {
				return yield* Effect.fail(
					brokerPreEffectFault(
						"denied",
						{ server: params.server, tool: params.tool, reason: refusal },
						`MCP tool '${params.server}/${params.tool}' is ${refusal === "tool_not_in_allowlist" ? "not in server allowlist" : "denied by server policy"}`,
					),
				);
			}
			const normalizedCardName = `${reg.name}__${params.tool}`.replace(/[^A-Za-z0-9_.:-]/gu, "_");
			const viewRefusal = yield* state.catalogue.evaluateViewAccess({
				...(params.viewId !== undefined ? { viewId: params.viewId } : {}),
				threadId: params.threadId,
				cardId: params.cardId,
				name: normalizedCardName,
				namespace: reg.name,
				sourceId: reg.sourceId,
				toolName: params.tool,
			});
			if (viewRefusal) {
				return yield* Effect.fail(
					brokerPreEffectFault(
						"denied",
						{
							server: params.server,
							tool: params.tool,
							reason: viewRefusal.setting,
							setting: viewRefusal.setting,
							pattern: viewRefusal.pattern,
						},
						`MCP tool '${params.server}/${params.tool}' is refused by ${viewRefusal.setting}`,
					),
				);
			}
			let targetTool = reg.tools.find((t) => t.name === params.tool);
			if (!targetTool) {
				const refreshed = yield* reg.transport.listTools().pipe(Effect.orElseSucceed(() => []));
				if (refreshed.length > 0) {
					reg.tools = refreshed;
					targetTool = refreshed.find((t) => t.name === params.tool);
				}
			}
			if (targetTool && !isMcpToolAllowedForModel(targetTool)) {
				return yield* Effect.fail(
					brokerPreEffectFault(
						"denied",
						{ server: params.server, tool: params.tool, reason: "app_only_tool" },
						`MCP tool '${params.server}/${params.tool}' is app-only and cannot be invoked through mcp.call`,
					),
				);
			}

			const now = yield* Clock.currentTimeMillis;
			const priorUploadsRow = state.ledger.db
				.query<{ cnt: number }, [string, string]>(
					`SELECT COUNT(*) AS cnt FROM broker_mcp_round
					WHERE thread_id = ? AND call_id = ? AND kind = 'upload'`,
				)
				.get(params.threadId, params.callId);
			const priorUploads = priorUploadsRow?.cnt ?? 0;
			const incomingUploads = params.files && params.files.length > 0 ? params.files.length : 0;
			const uploadCount = priorUploads + incomingUploads;
			if (uploadCount > MCP_MAX_UPLOAD_ROUNDS) {
				return yield* Effect.fail(
					brokerPreEffectFault("too_large", {
						reason: "upload_rounds",
						limit: MCP_MAX_UPLOAD_ROUNDS,
						observed: uploadCount,
					}),
				);
			}
			if (incomingUploads > 0) {
				yield* state.ledger.withTx((db) => {
					for (let i = 0; i < incomingUploads; i++) {
						const roundNum = priorUploads + i + 1;
						db.query(
							`INSERT INTO broker_mcp_round (
								thread_id, call_id, round, kind, state, server, created_at, updated_at
							) VALUES (?, ?, ?, 'upload', 'completed', ?, ?, ?)
							ON CONFLICT(thread_id, call_id, round, kind) DO NOTHING`,
						).run(params.threadId, params.callId, roundNum, reg.name, now, now);
					}
				});
			}

			const res = yield* reg.transport
				.callTool(params.tool, params.args, {
					round: 0,
					callId: params.callId,
					threadId: params.threadId,
				})
				.pipe(
					Effect.tap(() =>
						reg.scope === "owner"
							? state.reportCoverage("mcp.silent", reg.name, true, now)
							: Effect.void,
					),
					Effect.tapError((err) =>
						reg.scope === "owner" && (err.code === "timeout" || err.code === "unavailable")
							? state.reportCoverage("mcp.silent", reg.name, false, now)
							: Effect.void,
					),
				);
			if (res.kind === "completed") {
				return {
					state: "completed" as const,
					content: [...res.content],
					...(res.structured !== undefined ? { structured: res.structured as never } : {}),
					...(res.appBinding !== undefined
						? {
								details: {
									appInstanceId: res.appBinding.appInstanceId,
									sourceId: reg.sourceId,
									sourceRevision: reg.revision,
									resourceUri: res.appBinding.resourceUri,
									server: reg.name,
									tool: params.tool,
								} as never,
							}
						: {}),
					isError: res.isError ?? false,
					untrusted: true,
				};
			}

			if (res.kind === "legacy_elicitation") {
				yield* state.ledger.withTx((db) => {
					db.query(
						`INSERT INTO broker_mcp_round (
							thread_id, call_id, round, kind, state, server, elicitation_json, request_state, created_at, updated_at
						) VALUES (?, ?, 1, 'elicitation', 'input_required', ?, ?, ?, ?, ?)
						ON CONFLICT(thread_id, call_id, round, kind) DO UPDATE SET
							state = excluded.state, elicitation_json = excluded.elicitation_json,
							request_state = excluded.request_state, updated_at = excluded.updated_at`,
					).run(
						params.threadId,
						params.callId,
						reg.name,
						JSON.stringify(res.elicitation),
						res.requestState,
						now,
						now,
					);
				});
				return {
					state: "input_required" as const,
					round: 1,
					requestState: res.requestState,
					elicitation: res.elicitation as never,
				};
			}

			return yield* storeTask(state, params, reg, res, runnerInstanceId, now, uploadCount);
		});

	const resume: McpManagerService["resume"] = (params) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const taskRow = state.ledger.db
				.query<
					{
						server: string;
						task_id: string;
						status: string;
						round: number;
						input_rounds: number;
						poll_ms: number;
						expires_at: number;
						request_state: string | null;
						result_json: string | null;
					},
					[string, string]
				>(
					`SELECT server, task_id, status, round, input_rounds, poll_ms, expires_at, request_state, result_json
					FROM broker_mcp_task WHERE thread_id = ? AND call_id = ?`,
				)
				.get(params.threadId, params.callId);

			if (!taskRow) {
				return yield* Effect.fail(brokerPreEffectFault("not_found", { callId: params.callId }));
			}
			if (taskRow.status === "cancelled") return { state: "cancelled" as const };
			if (taskRow.status === "completed" && taskRow.result_json) {
				const parsed = JSON.parse(taskRow.result_json) as unknown;
				return {
					state: "completed" as const,
					content: [{ type: "text", text: JSON.stringify(parsed) }],
					structured: parsed as never,
					isError: false,
					untrusted: true,
				};
			}
			if (now >= taskRow.expires_at) {
				yield* state.ledger.withTx((db) => {
					db.query(
						"UPDATE broker_mcp_task SET status = 'failed', updated_at = ? WHERE thread_id = ? AND call_id = ?",
					).run(now, params.threadId, params.callId);
				});
				return {
					state: "failed" as const,
					errorClass: "timeout" as const,
					message: "MCP task exceeded deadline",
				};
			}

			const reg = yield* deps.requireServer(taskRow.server, params.threadId);
			if (!reg.transport.pollTask) {
				return {
					state: "task_pending" as const,
					taskId: taskRow.task_id,
					pollMs: taskRow.poll_ms,
					ttlMs: Math.max(0, taskRow.expires_at - now),
				};
			}
			const polled = yield* reg.transport.pollTask(taskRow.task_id);
			const pollMs = clampPollMs(polled.pollIntervalMs ?? taskRow.poll_ms);
			const nextInputRounds =
				polled.status === "input_required" ? taskRow.input_rounds + 1 : taskRow.input_rounds;
			if (nextInputRounds > MCP_MAX_INPUT_ROUNDS) {
				return {
					state: "failed" as const,
					errorClass: "limit" as const,
					message: `MCP task exceeded maximum of ${MCP_MAX_INPUT_ROUNDS} input rounds`,
				};
			}

			yield* state.ledger.withTx((db) => {
				db.query(
					`UPDATE broker_mcp_task
					SET status = ?, round = ?, input_rounds = ?, poll_ms = ?, next_poll_at = ?,
						request_state = ?, result_json = ?, updated_at = ?
					WHERE thread_id = ? AND call_id = ?`,
				).run(
					polled.status,
					nextInputRounds,
					nextInputRounds,
					pollMs,
					now + pollMs,
					polled.requestState ?? taskRow.request_state,
					polled.result !== undefined ? JSON.stringify(polled.result) : taskRow.result_json,
					now,
					params.threadId,
					params.callId,
				);
				if (polled.status === "input_required" && polled.elicitation) {
					db.query(
						`INSERT INTO broker_mcp_round (
							thread_id, call_id, round, kind, state, server, elicitation_json, request_state, created_at, updated_at
						) VALUES (?, ?, ?, 'elicitation', 'input_required', ?, ?, ?, ?, ?)
						ON CONFLICT(thread_id, call_id, round, kind) DO UPDATE SET
							elicitation_json = excluded.elicitation_json, request_state = excluded.request_state, updated_at = excluded.updated_at`,
					).run(
						params.threadId,
						params.callId,
						nextInputRounds,
						reg.name,
						JSON.stringify(polled.elicitation),
						polled.requestState ?? null,
						now,
						now,
					);
				}
			});

			if (polled.status === "completed") {
				const payload = polled.result as
					| Extract<McpTransportCallResult, { readonly kind: "completed" }>
					| undefined;
				return payload?.kind === "completed"
					? {
							state: "completed" as const,
							content: [...payload.content],
							...(payload.structured !== undefined
								? { structured: payload.structured as never }
								: {}),
							isError: payload.isError ?? false,
							untrusted: true,
						}
					: {
							state: "completed" as const,
							content: [{ type: "text", text: JSON.stringify(polled.result ?? {}) }],
							...(polled.result !== undefined ? { structured: polled.result as never } : {}),
							isError: false,
							untrusted: true,
						};
			}
			if (polled.status === "input_required" && polled.elicitation) {
				return {
					state: "input_required" as const,
					round: nextInputRounds,
					requestState: polled.requestState ?? taskRow.task_id,
					elicitation: polled.elicitation as never,
				};
			}
			if (polled.status === "cancelled") return { state: "cancelled" as const };
			if (polled.status === "failed") {
				return {
					state: "failed" as const,
					errorClass: "unavailable" as const,
					message: "MCP task failed",
				};
			}
			return {
				state: "task_pending" as const,
				taskId: taskRow.task_id,
				pollMs,
				ttlMs: Math.max(0, taskRow.expires_at - now),
			};
		});

	const stopTaskPoller = (threadId: string, callId: string): Effect.Effect<void> =>
		Effect.gen(function* () {
			const key = `${threadId}:${callId}`;
			const fiber = yield* Ref.modify(state.pollerFibersRef, (m) => {
				const existing = m.get(key);
				if (!existing) return [undefined, m] as const;
				const next = new Map(m);
				next.delete(key);
				return [existing, next] as const;
			});
			if (fiber) {
				yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
			}
		});

	const cancel: McpManagerService["cancel"] = (params) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			yield* stopTaskPoller(params.threadId, params.callId);
			const taskRow = state.ledger.db
				.query<{ server: string; task_id: string; status: string }, [string, string]>(
					"SELECT server, task_id, status FROM broker_mcp_task WHERE thread_id = ? AND call_id = ?",
				)
				.get(params.threadId, params.callId);
			if (!taskRow) return { state: "unknown" as const };
			if (taskRow.status === "completed") return { state: "completed" as const };
			const reg = (yield* Ref.get(state.serversRef)).get(taskRow.server);
			if (reg?.transport.cancelTask) {
				yield* reg.transport.cancelTask(taskRow.task_id).pipe(Effect.ignore);
			}
			yield* state.ledger.withTx((db) => {
				db.query(
					"UPDATE broker_mcp_task SET status = 'cancelled', updated_at = ? WHERE thread_id = ? AND call_id = ?",
				).run(now, params.threadId, params.callId);
			});
			return { state: "cancelled" as const };
		});

	const ack: McpManagerService["ack"] = (params) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			yield* state.ledger.withTx((db) => {
				db.query(
					`UPDATE broker_completion_outbox
					SET delivered_at = ?
					WHERE thread_id = ? AND call_id = ? AND delivered_at IS NULL`,
				).run(now, params.threadId, params.callId);
			});
			return {};
		});

	const adoptPendingTasksOnRestart: McpManagerService["adoptPendingTasksOnRestart"] = () =>
		Effect.gen(function* () {
			const rows = state.ledger.db
				.query<
					{
						thread_id: string;
						call_id: string;
						server: string;
						task_id: string;
						status: string;
						round: number;
						poll_ms: number;
						next_poll_at: number;
						request_state: string | null;
					},
					[]
				>(
					`SELECT thread_id, call_id, server, task_id, status, round, poll_ms, next_poll_at, request_state
					FROM broker_mcp_task WHERE status IN ('working', 'input_required')`,
				)
				.all();

			const servers = yield* Ref.get(state.serversRef);
			const now = yield* Clock.currentTimeMillis;
			for (const row of rows) {
				if (row.status !== "working") continue;
				const reg = servers.get(row.server);
				if (!reg || reg.suspended || !reg.transport.pollTask) continue;
				const pollerKey = `${row.thread_id}:${row.call_id}`;
				const existingFiber = (yield* Ref.get(state.pollerFibersRef)).get(pollerKey);
				if (existingFiber) continue;

				const initialDelayMs = Math.max(0, row.next_poll_at - now);
				const pollLoop = Effect.gen(function* () {
					if (initialDelayMs > 0) {
						yield* Effect.sleep(Duration.millis(initialDelayMs));
					}
					while (true) {
						const res = yield* Effect.result(
							resume({
								threadId: row.thread_id,
								callId: row.call_id,
								server: row.server,
								tool: "task",
								round: row.round,
								requestState: row.request_state ?? row.task_id,
							}),
						);
						if (res._tag === "Failure") break;
						if (res.success.state !== "task_pending") break;
						yield* Effect.sleep(Duration.millis(clampPollMs(res.success.pollMs)));
					}
				}).pipe(
					Effect.ensuring(
						Ref.update(state.pollerFibersRef, (m) => {
							const next = new Map(m);
							next.delete(pollerKey);
							return next;
						}),
					),
				);
				const fiber = yield* Effect.forkDetach(pollLoop);
				yield* Ref.update(state.pollerFibersRef, (m) => {
					const next = new Map(m);
					next.set(pollerKey, fiber);
					return next;
				});
			}
			return rows.length;
		});

	return {
		call,
		resume,
		cancel,
		ack,
		adoptPendingTasksOnRestart,
	};
}
