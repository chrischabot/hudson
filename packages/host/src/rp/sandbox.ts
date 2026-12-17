import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import * as Effect from "effect/Effect";
import { asRecord, generateDaemonUlid, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { decodeRpParams, type RpDaemonDispatcherDeps, type RpHandlers } from "./context.ts";

export const makeSandboxRpHandlers = (deps: RpDaemonDispatcherDeps): RpHandlers => ({
	"sandbox.budgetDecision": ({ params, nowMs, threadId }) =>
		Effect.gen(function* () {
			const decoded = (yield* decodeRpParams("sandbox.budgetDecision", params)) as {
				readonly threadId: string;
				readonly requestId: string;
				readonly scope: { readonly kind: string; readonly id: string };
				readonly period: "day" | "month";
				readonly activeSeconds: number;
				readonly estimatedMicro: number;
				readonly currency: string;
			};
			const reqKey = `sandbox_budget_req:${threadId}:${decoded.requestId}`;
			const payloadDigest = sha256Hex(
				canonicalJson({
					threadId: decoded.threadId,
					scope: decoded.scope,
					period: decoded.period,
					activeSeconds: decoded.activeSeconds,
					estimatedMicro: decoded.estimatedMicro,
					currency: decoded.currency,
				}),
			);
			const ulid = deps.identityFactory
				? deps.identityFactory.ulidSync()
				: generateDaemonUlid(nowMs);
			const candidateInteractionId = `int_${ulid}`;

			const outcome = yield* deps.store
				.write((tx, txNowMs) => {
					const existingReq = tx.get<{ readonly value_json: string }>(
						"SELECT value_json FROM kv WHERE key = ?",
						reqKey,
					);
					if (existingReq !== undefined) {
						const prev = asRecord(JSON.parse(existingReq.value_json));
						if (prev.payloadDigest !== payloadDigest) {
							throw new HostCallError({
								code: "idempotency_conflict",
								message: `sandbox.budgetDecision requestId ${decoded.requestId} reused with different payload`,
							});
						}
						return {
							duplicate: true as const,
							interactionId: String(prev.interactionId),
							interaction: asRecord(prev.interaction),
						};
					}

					const interaction = {
						id: candidateInteractionId,
						threadId,
						kind: "decision",
						audience: "owner",
						status: "open",
						revision: 1,
						wait: true,
						urgency: "normal",
						title: "Sandbox budget limit reached",
						payloadDigest,
						createdMs: txNowMs,
						updatedAtMs: txNowMs,
						decision: {
							category: "sandbox_budget",
							scope: decoded.scope,
							period: decoded.period,
							activeSeconds: decoded.activeSeconds,
							estimatedMicro: decoded.estimatedMicro,
							currency: decoded.currency,
						},
					};

					const interKey = `interactions:${threadId}`;
					const existingInter = tx.get<{ readonly value_json: string }>(
						"SELECT value_json FROM kv WHERE key = ?",
						interKey,
					);
					const interMap = existingInter ? asRecord(JSON.parse(existingInter.value_json)) : {};
					tx.run(
						`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
						 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
						interKey,
						canonicalJson({ ...interMap, [candidateInteractionId]: interaction }),
						txNowMs,
					);
					tx.run(
						`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
						 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
						reqKey,
						canonicalJson({
							interactionId: candidateInteractionId,
							payloadDigest,
							interaction,
							createdAtMs: txNowMs,
						}),
						txNowMs,
					);

					const sandbox = tx.get<{ readonly sandbox_id: string; readonly budget_json: string }>(
						"SELECT sandbox_id, budget_json FROM sandboxes WHERE thread_id = ? AND state NOT IN ('destroyed', 'released') ORDER BY updated_ms DESC LIMIT 1",
						threadId,
					);
					if (sandbox) {
						let prevBudget: Record<string, unknown> = {};
						try {
							prevBudget = asRecord(JSON.parse(sandbox.budget_json));
						} catch {}
						tx.run(
							"UPDATE sandboxes SET budget_json = ?, updated_ms = ? WHERE sandbox_id = ?",
							canonicalJson({
								...prevBudget,
								pendingInteractionId: candidateInteractionId,
								scope: decoded.scope,
								period: decoded.period,
								activeSeconds: decoded.activeSeconds,
								estimatedMicro: decoded.estimatedMicro,
								currency: decoded.currency,
								recordedAtMs: txNowMs,
							}),
							txNowMs,
							sandbox.sandbox_id,
						);
					}

					return {
						duplicate: false as const,
						interactionId: candidateInteractionId,
						interaction,
					};
				})
				.pipe(Effect.mapError(mapStoreErr));

			if (!outcome.duplicate) {
				if (deps.channels) {
					yield* deps.channels.raiseInteraction({ threadId, interaction: outcome.interaction });
				}
				deps.publisher.publish(
					`thread:${threadId}`,
					{ kind: "interaction.changed", threadId, interaction: outcome.interaction },
					{ nowMs },
				);
				deps.publisher.publish("host:threads", { kind: "thread.attention", threadId }, { nowMs });
			}

			return { interactionId: outcome.interactionId };
		}),
	"sandbox.toolsBoundary": ({ params, nowMs, threadId, runnerInstanceId, placementEpoch }) =>
		Effect.gen(function* () {
			const decoded = (yield* decodeRpParams("sandbox.toolsBoundary", params)) as {
				readonly requestId: string;
				readonly placementEpoch: number;
				readonly head: number;
			};
			if (decoded.placementEpoch !== placementEpoch) {
				return yield* new HostCallError({
					code: "stale_owner",
					message: `sandbox.toolsBoundary placementEpoch ${decoded.placementEpoch} does not match bound epoch ${placementEpoch}`,
				});
			}
			const reqKey = `sandbox_tools_boundary_req:${threadId}:${decoded.requestId}`;
			yield* deps.store
				.write((tx, txNowMs) => {
					const thread = tx.get<{
						readonly placement_epoch: number;
						readonly placement_state: string;
					}>(
						"SELECT placement_epoch, placement_state FROM threads WHERE thread_id = ? AND lifecycle != 'deleted'",
						threadId,
					);
					if (
						thread === undefined ||
						thread.placement_state !== "here" ||
						thread.placement_epoch !== decoded.placementEpoch
					) {
						throw new HostCallError({
							code: "stale_owner",
							message: `Thread ${threadId} placement epoch is fenced`,
						});
					}
					const existingReq = tx.get<{ readonly value_json: string }>(
						"SELECT value_json FROM kv WHERE key = ?",
						reqKey,
					);
					if (existingReq !== undefined) {
						const prev = asRecord(JSON.parse(existingReq.value_json));
						if (prev.head === decoded.head && prev.placementEpoch === decoded.placementEpoch) {
							return;
						}
						throw new HostCallError({
							code: "idempotency_conflict",
							message: `sandbox.toolsBoundary requestId ${decoded.requestId} reused with different boundary head`,
						});
					}
					const record = {
						requestId: decoded.requestId,
						threadId,
						runnerInstanceId,
						placementEpoch: decoded.placementEpoch,
						head: decoded.head,
						recordedAtMs: txNowMs,
					};
					tx.run(
						`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
						 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
						reqKey,
						canonicalJson(record),
						txNowMs,
					);
					tx.run(
						`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
						 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
						`sandbox_tools_boundary_head:${threadId}`,
						canonicalJson(record),
						txNowMs,
					);
					const sandbox = tx.get<{ readonly sandbox_id: string; readonly journal_json: string }>(
						"SELECT sandbox_id, journal_json FROM sandboxes WHERE thread_id = ? AND custody = 'tools_only' AND state NOT IN ('destroyed', 'released') ORDER BY updated_ms DESC LIMIT 1",
						threadId,
					);
					if (sandbox) {
						let journal: Record<string, unknown> = {};
						try {
							journal = asRecord(JSON.parse(sandbox.journal_json));
						} catch {}
						tx.run(
							"UPDATE sandboxes SET journal_json = ?, last_heartbeat_ms = ?, updated_ms = ? WHERE sandbox_id = ?",
							canonicalJson({
								...journal,
								lastToolsBoundaryHead: decoded.head,
								lastToolsBoundaryEpoch: decoded.placementEpoch,
								lastToolsBoundaryAtMs: txNowMs,
							}),
							txNowMs,
							txNowMs,
							sandbox.sandbox_id,
						);
					}
				})
				.pipe(Effect.mapError(mapStoreErr));
			deps.publisher.publish(
				`thread:${threadId}`,
				{
					kind: "sandbox.toolsBoundary",
					threadId,
					placementEpoch: decoded.placementEpoch,
					head: decoded.head,
				},
				{ nowMs },
			);
			return {};
		}),
});
