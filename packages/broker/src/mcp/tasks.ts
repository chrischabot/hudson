import type { BpCallOutcome } from "@hudson/protocol/bp";
import * as Effect from "effect/Effect";
import type { BrokerFault } from "../errors.ts";
import {
	MCP_DEFAULT_POLL_INTERVAL_MS,
	MCP_MAX_INPUT_ROUNDS,
	type McpManagerState,
	type McpTransportCallResult,
	type RegisteredMcpServer,
} from "./types.ts";

export const clampPollMs = (raw?: number): number =>
	Math.max(1, raw ?? MCP_DEFAULT_POLL_INTERVAL_MS);

const computeTaskDeadline = (
	state: McpManagerState,
	startedAt: number,
	createdAt: number,
	ttlMs: number | null,
): number =>
	Math.min(
		startedAt + state.localCeilingMs,
		ttlMs === null ? Number.POSITIVE_INFINITY : createdAt + ttlMs,
	);

export const storeTask = (
	state: McpManagerState,
	params: { readonly threadId: string; readonly callId: string },
	reg: RegisteredMcpServer,
	res: Extract<McpTransportCallResult, { kind: "task_created" }>,
	runnerInstanceId: string,
	now: number,
	uploadCount: number,
	previousRounds = 0,
): Effect.Effect<BpCallOutcome, BrokerFault> =>
	Effect.gen(function* () {
		const pollMs = clampPollMs(res.pollIntervalMs);
		const expiresAt = computeTaskDeadline(state, now, res.createdAt, res.ttlMs);
		const inputRounds = previousRounds + (res.status === "input_required" ? 1 : 0);
		if (inputRounds > MCP_MAX_INPUT_ROUNDS)
			return {
				state: "failed" as const,
				errorClass: "limit" as const,
				message: "The MCP task exceeded the maximum number of input rounds.",
			};
		if (res.status === "cancelled") return { state: "cancelled" as const };
		if (res.status === "failed")
			return {
				state: "failed" as const,
				errorClass: "unavailable" as const,
				message: "MCP task failed",
			};
		if (res.status === "input_required" && !res.elicitation)
			return {
				state: "failed" as const,
				errorClass: "invalid_arguments" as const,
				message: "An MCP task requested input without a question.",
			};
		yield* state.ledger.withTx((db) => {
			db.query(
				`INSERT INTO broker_mcp_task (
						thread_id, call_id, server, task_id, runner_instance_id, protocol_mode,
						status, round, input_rounds, upload_rounds, poll_ms, ttl_ms,
						started_at, expires_at, next_poll_at, request_state, result_json, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(thread_id, call_id) DO UPDATE SET
						task_id = excluded.task_id,runner_instance_id = excluded.runner_instance_id,
						status = excluded.status, round = excluded.round, input_rounds = excluded.input_rounds,
						expires_at = MIN(broker_mcp_task.expires_at,excluded.expires_at),
						poll_ms = excluded.poll_ms, next_poll_at = excluded.next_poll_at,
						request_state = excluded.request_state, result_json = excluded.result_json, updated_at = excluded.updated_at`,
			).run(
				params.threadId,
				params.callId,
				reg.name,
				res.taskId,
				runnerInstanceId,
				reg.transport.protocolMode,
				res.status,
				inputRounds,
				inputRounds,
				uploadCount,
				pollMs,
				res.ttlMs,
				now,
				expiresAt,
				now + pollMs,
				res.requestState ?? null,
				res.result !== undefined ? JSON.stringify(res.result) : null,
				now,
			);
			if (res.status === "input_required" && res.elicitation) {
				db.query(
					`INSERT INTO broker_mcp_round (
							thread_id, call_id, round, kind, state, server, elicitation_json, request_state, created_at, updated_at
						) VALUES (?, ?, ?, 'elicitation', 'input_required', ?, ?, ?, ?, ?)
						ON CONFLICT(thread_id, call_id, round, kind) DO UPDATE SET
							elicitation_json = excluded.elicitation_json, request_state = excluded.request_state, updated_at = excluded.updated_at`,
				).run(
					params.threadId,
					params.callId,
					inputRounds,
					reg.name,
					JSON.stringify(res.elicitation),
					res.requestState ?? null,
					now,
					now,
				);
			}
		});

		if (res.status === "input_required" && res.elicitation) {
			return {
				state: "input_required" as const,
				round: inputRounds,
				requestState: res.requestState ?? res.taskId,
				elicitation: res.elicitation as never,
			};
		}

		if (res.status === "completed") {
			return {
				state: "completed" as const,
				content: [{ type: "text", text: JSON.stringify(res.result ?? {}) }],
				...(res.result !== undefined ? { structured: res.result as never } : {}),
				isError: false,
				untrusted: true,
			};
		}

		return {
			state: "task_pending" as const,
			taskId: res.taskId,
			pollMs,
			ttlMs: Math.max(0, expiresAt - now),
			...(res.requestState !== undefined ? { requestState: res.requestState } : {}),
		};
	});
