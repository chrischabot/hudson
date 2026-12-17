import type { BpCallOutcome } from "@hudson/protocol/bp";
import { hexEncode, randomBytes } from "@hudson/protocol/crypto";
import { mcpPrivateField } from "@hudson/protocol/mcp";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { brokerFault, brokerPreEffectFault, makeSecretHandleId } from "../errors.ts";
import { encodeSecretBytes } from "../secrets.ts";
import type { makeServerOps } from "./servers.ts";
import { storeTask } from "./tasks.ts";
import { MCP_MAX_INPUT_ROUNDS, type McpManagerService, type McpManagerState } from "./types.ts";

export function makeElicitationOps(
	state: McpManagerState,
	deps: Pick<ReturnType<typeof makeServerOps>, "requireServer">,
) {
	const elicitationForm: McpManagerService["elicitationForm"] = (params) =>
		Effect.gen(function* () {
			const row = state.ledger.db
				.query<
					{ round: number; server: string; elicitation_json: string | null },
					[string, string]
				>(
					`SELECT round, server, elicitation_json FROM broker_mcp_round
					WHERE thread_id = ? AND call_id = ? AND kind = 'elicitation'
					ORDER BY round DESC LIMIT 1`,
				)
				.get(params.threadId, params.forCallId);
			if (!row?.elicitation_json) {
				return yield* Effect.fail(
					brokerPreEffectFault("not_found", { forCallId: params.forCallId }),
				);
			}
			return {
				forCallId: params.forCallId,
				round: Math.max(1, row.round),
				server: row.server,
				destination: `mcp://${row.server}`,
				elicitation: JSON.parse(row.elicitation_json) as Record<string, never>,
			};
		});

	const elicitationSecrets: McpManagerService["elicitationSecrets"] = (params) =>
		Effect.gen(function* () {
			const handles: Record<string, string> = {};
			for (const [fieldName, fieldVal] of Object.entries(params.fields)) {
				const bytes = encodeSecretBytes(fieldVal);
				const randomTag = hexEncode(randomBytes(16));
				const isPrivate = mcpPrivateField(fieldName, { secret: true });
				const handle = isPrivate
					? yield* state.secrets
							.storeVaultSecret({
								name: `elicit_${randomTag}`,
								itemId: `elicit_${randomTag}`,
								category: "password",
								origins: [],
								ownerThreadId: params.threadId,
								scope: "thread",
								value: bytes,
							})
							.pipe(
								Effect.ensuring(Effect.sync(() => bytes.fill(0))),
								Effect.mapError((err) =>
									brokerFault("unavailable", { reason: err.code }, { message: err.message }),
								),
							)
					: (() => {
							bytes.fill(0);
							return makeSecretHandleId("elicit", params.threadId, randomTag);
						})();
				handles[fieldName] = handle;
			}
			return { handles };
		});

	const answer: McpManagerService["answer"] = (params, runnerInstanceId) =>
		Effect.gen(function* () {
			if (params.round > MCP_MAX_INPUT_ROUNDS) {
				return yield* Effect.fail(
					brokerPreEffectFault("too_large", { maxInputRounds: MCP_MAX_INPUT_ROUNDS }),
				);
			}
			const existingReceipt = state.ledger.db
				.query<{ receipt_json: string | null }, [string, string, number]>(
					`SELECT receipt_json FROM broker_mcp_round
					WHERE thread_id = ? AND call_id = ? AND round = ? AND kind = 'answer'`,
				)
				.get(params.threadId, params.callId, params.round);
			if (existingReceipt?.receipt_json) {
				return JSON.parse(existingReceipt.receipt_json) as BpCallOutcome;
			}

			const now = yield* Clock.currentTimeMillis;
			// invariant(03-host-broker §160): reject cross-thread elicitation answers, declines, and cancels before touching transport state
			const ownerRoundRow = state.ledger.db
				.query<{ thread_id: string; server: string; request_state: string | null }, [string]>(
					`SELECT thread_id, server, request_state FROM broker_mcp_round
					WHERE call_id = ? AND kind = 'elicitation'
					ORDER BY round DESC LIMIT 1`,
				)
				.get(params.callId);
			if (ownerRoundRow && ownerRoundRow.thread_id !== params.threadId) {
				return yield* Effect.fail(
					brokerPreEffectFault(
						"denied",
						{ callId: params.callId, reason: "elicitation_owned_by_another_thread" },
						"MCP elicitation is owned by another thread",
					),
				);
			}
			const roundRow = state.ledger.db
				.query<{ server: string; request_state: string | null }, [string, string]>(
					`SELECT server, request_state FROM broker_mcp_round
					WHERE thread_id = ? AND call_id = ? AND kind = 'elicitation'
					ORDER BY round DESC LIMIT 1`,
				)
				.get(params.threadId, params.callId);
			const serverName = params.server ?? roundRow?.server;
			let outcome: BpCallOutcome;
			if (params.action === "cancel") {
				if (serverName) {
					const reg = yield* deps.requireServer(serverName, params.threadId);
					if (reg.transport.answerElicitation) {
						const cancelRes = yield* Effect.result(
							reg.transport.answerElicitation({
								callId: params.callId,
								threadId: params.threadId,
								round: params.round,
								action: "cancel",
								...(roundRow?.request_state ? { requestState: roundRow.request_state } : {}),
							}),
						);
						if (cancelRes._tag === "Failure" && cancelRes.failure.code === "denied") {
							return yield* Effect.fail(cancelRes.failure);
						}
					}
				}
				outcome = { state: "cancelled" };
			} else {
				if (!serverName) {
					return yield* Effect.fail(
						brokerPreEffectFault("not_found", {
							callId: params.callId,
							reason: "no_elicitation_server",
						}),
					);
				}
				const reg = yield* deps.requireServer(serverName, params.threadId);
				// invariant(03-host-broker §160): respond through the MCP elicitation protocol, never tools/call("elicitation/answer")
				if (!reg.transport.answerElicitation) {
					return yield* Effect.fail(
						brokerFault("unavailable", {
							server: serverName,
							reason: "elicitation_response_unsupported",
						}),
					);
				}
				const answerContent =
					params.action === "accept" &&
					params.content &&
					typeof params.content === "object" &&
					!Array.isArray(params.content)
						? (params.content as Readonly<Record<string, unknown>>)
						: undefined;
				const res = yield* reg.transport.answerElicitation({
					callId: params.callId,
					threadId: params.threadId,
					round: params.round,
					action: params.action,
					...(answerContent !== undefined ? { content: answerContent } : {}),
					...(roundRow?.request_state ? { requestState: roundRow.request_state } : {}),
				});
				if (res.kind === "legacy_elicitation") {
					const nextRound = params.round + 1;
					if (nextRound > MCP_MAX_INPUT_ROUNDS) {
						yield* reg.transport
							.answerElicitation({
								threadId: params.threadId,
								callId: params.callId,
								action: "cancel",
								round: nextRound,
								requestState: res.requestState,
							})
							.pipe(Effect.ignore);
						return {
							state: "failed" as const,
							errorClass: "limit" as const,
							message: "The MCP tool exceeded the maximum number of input rounds.",
						};
					}
					yield* state.ledger.withTx((db) => {
						db.query(
							`INSERT INTO broker_mcp_round (
								thread_id, call_id, round, kind, state, server, elicitation_json, request_state, created_at, updated_at
							) VALUES (?, ?, ?, 'elicitation', 'input_required', ?, ?, ?, ?, ?)
							ON CONFLICT(thread_id, call_id, round, kind) DO UPDATE SET
								state = excluded.state, elicitation_json = excluded.elicitation_json,
								request_state = excluded.request_state, updated_at = excluded.updated_at`,
						).run(
							params.threadId,
							params.callId,
							nextRound,
							reg.name,
							JSON.stringify(res.elicitation),
							res.requestState,
							now,
							now,
						);
					});
					outcome = {
						state: "input_required",
						round: nextRound,
						requestState: res.requestState,
						elicitation: res.elicitation as never,
					};
				} else if (res.kind === "completed") {
					outcome = {
						state: "completed",
						content: [...res.content],
						...(res.structured !== undefined ? { structured: res.structured as never } : {}),
						isError: res.isError ?? false,
						untrusted: true,
					};
				} else {
					if (!runnerInstanceId)
						return yield* Effect.fail(
							brokerPreEffectFault("unavailable", { reason: "missing_runner_for_task" }),
						);
					outcome = yield* storeTask(
						state,
						params,
						reg,
						res,
						runnerInstanceId,
						now,
						0,
						params.round,
					);
				}
			}

			yield* state.ledger.withTx((db) => {
				db.query(
					`INSERT INTO broker_mcp_round (
						thread_id, call_id, round, kind, state, server, receipt_json, created_at, updated_at
					) VALUES (?, ?, ?, 'answer', ?, ?, ?, ?, ?)
					ON CONFLICT(thread_id, call_id, round, kind) DO NOTHING`,
				).run(
					params.threadId,
					params.callId,
					params.round,
					outcome.state,
					serverName ?? "unknown",
					JSON.stringify(outcome),
					now,
					now,
				);
			});
			return outcome;
		});

	return {
		elicitationForm,
		elicitationSecrets,
		answer,
	};
}
