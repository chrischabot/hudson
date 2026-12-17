import { channel } from "node:diagnostics_channel";
import { canonicalJson } from "@hudson/protocol/canonical";
import { InferenceProfileId } from "@hudson/protocol/ids";
import { RP_PROTOCOL_VERSION } from "@hudson/protocol/rp";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { RpConnectionContext, RpFrameHandlerResult } from "../runners.ts";
import type { RpDaemonDispatcherDeps } from "./context.ts";
import { makeRpHandlers } from "./registry.ts";

const ROUTED_RP_METHODS = [
	"runner.hello",
	"credential.token",
	"inference.capabilities",
	"mission.tool",
	"mission.terminal",
] as const;

interface RpDaemonDispatcher {
	(
		header: Readonly<Record<string, unknown>>,
		body: Uint8Array<ArrayBuffer>,
		connection: RpConnectionContext,
	): Effect.Effect<RpFrameHandlerResult, HostCallError>;
	readonly methods: readonly string[];
}

export function makeRpDaemonDispatcher(deps: RpDaemonDispatcherDeps): RpDaemonDispatcher {
	const handlers = makeRpHandlers(deps);
	const methods = [...new Set([...ROUTED_RP_METHODS, ...handlers.keys()])].sort();
	const dispatch = (
		header: Readonly<Record<string, unknown>>,
		body: Uint8Array<ArrayBuffer>,
		connection: RpConnectionContext,
	): Effect.Effect<RpFrameHandlerResult, HostCallError> =>
		Effect.gen(function* () {
			const method = typeof header.method === "string" ? header.method : "";
			const params = asRecord(header.params);

			const bound = connection.getRunnerInfo();
			const nowMs = yield* Clock.currentTimeMillis;

			if (method === "runner.hello") {
				const identObj = asRecord(params.identity);
				const runnerInstanceId = String(params.runnerInstanceId ?? "");
				const threadId = String(params.threadId ?? "");
				const secret = String(params.secret ?? "");
				const pid = Number(params.pid ?? 0);
				const bootId = String(identObj.bootId ?? params.bootId ?? "");
				const processStart = String(identObj.processStart ?? params.processStart ?? "");
				const writerEpoch = Number(params.writerEpoch ?? 0);
				const placementEpoch = Number(params.placementEpoch ?? 0);
				const mode = typeof params.mode === "string" ? params.mode : "work";

				const authenticated = yield* deps.runners
					.authenticateHello({
						runnerInstanceId,
						threadId,
						secret,
						pid,
						bootId,
						processStart,
						writerEpoch,
						placementEpoch,
					})
					.pipe(Effect.mapError(mapStoreErr));

				connection.bindRunner({
					runnerInstanceId: authenticated.runner_instance_id,
					threadId: authenticated.thread_id,
					placementEpoch: authenticated.placement_epoch,
					writerEpoch: authenticated.writer_epoch,
					mode: authenticated.mode,
				});

				if (params.summary !== undefined && typeof params.summary === "object") {
					const summaryObj = asRecord(params.summary);
					yield* deps.store
						.write((tx, txNowMs) => {
							const title = typeof summaryObj.title === "string" ? summaryObj.title : undefined;
							const lastEntryId =
								typeof summaryObj.lastEntryId === "number" &&
								Number.isSafeInteger(summaryObj.lastEntryId)
									? summaryObj.lastEntryId
									: undefined;
							tx.run(
								`UPDATE threads
								 SET summary_json = ?,
								     title = CASE WHEN title_source = 'none' THEN COALESCE(?, title) ELSE title END,
								     last_entry_id = COALESCE(?, last_entry_id),
								     summary_rev = summary_rev + 1,
								     updated_ms = ?
								 WHERE thread_id = ?`,
								canonicalJson(summaryObj),
								title ?? null,
								lastEntryId ?? null,
								txNowMs,
								authenticated.thread_id,
							);
						})
						.pipe(Effect.mapError(mapStoreErr));
				}

				const offered = Array.isArray(params.rp)
					? params.rp.filter((v): v is string => typeof v === "string" && v.length > 0)
					: [RP_PROTOCOL_VERSION];
				const selectedRp = offered.includes(RP_PROTOCOL_VERSION)
					? RP_PROTOCOL_VERSION
					: (offered[0] ?? RP_PROTOCOL_VERSION);

				deps.onDeliveryAdmitted?.();
				return {
					ok: true,
					rp: selectedRp,
					daemonInstanceId: deps.daemonInstanceId,
					runnerInstanceId: authenticated.runner_instance_id,
					mode,
					subscriptions: [],
					hold: false,
					features: {
						"rp.forwardedCalls": "1",
						"rp.threadContinue": "1",
					},
				};
			}

			// invariant(RP/1 P1-4): require authenticated runner.hello binding before dispatching any RP method (including mounted handlers) and forbid spoofing another threadId or runnerInstanceId.
			if (bound === undefined) {
				return yield* Effect.fail(
					new HostCallError({
						code: "forbidden",
						message: `RP method '${method}' requires prior authenticated runner.hello`,
					}),
				);
			}
			if (
				typeof params.threadId === "string" &&
				params.threadId.length > 0 &&
				params.threadId !== bound.threadId
			) {
				return yield* Effect.fail(
					new HostCallError({
						code: "forbidden",
						message: `RP threadId '${params.threadId}' does not match authenticated runner thread '${bound.threadId}'`,
					}),
				);
			}
			if (
				typeof params.runnerInstanceId === "string" &&
				params.runnerInstanceId.length > 0 &&
				params.runnerInstanceId !== bound.runnerInstanceId
			) {
				return yield* Effect.fail(
					new HostCallError({
						code: "forbidden",
						message: `RP runnerInstanceId '${params.runnerInstanceId}' does not match authenticated runner '${bound.runnerInstanceId}'`,
					}),
				);
			}

			const observations = channel("hudson.rp.request");
			if (observations.hasSubscribers)
				observations.publish({
					method,
					thread: bound.threadId,
					runner: bound.runnerInstanceId,
					epoch: bound.placementEpoch,
					id: header.id,
					request: params.requestId,
					mission: params.missionId,
					generation: params.generation,
					call: params.callId,
					task: params.taskId,
					tool: params.tool,
				});
			const routed =
				method === "credential.token"
					? deps.inference?.token
					: bound.mode !== "work"
						? undefined
						: method === "mission.tool"
							? deps.missionTool
							: method === "mission.terminal"
								? deps.missionTerminal
								: undefined;
			if (routed)
				return yield* routed(bound.threadId, bound.runnerInstanceId, bound.placementEpoch, params);
			if (
				method === "inference.capabilities" &&
				deps.inference &&
				bound.mode === "work" &&
				typeof params.model === "string"
			) {
				const profile = yield* deps.store
					.read(
						(tx) =>
							tx.get<{ id: string }>(
								"SELECT json_extract(value_json,'$.profileId') AS id FROM kv WHERE key=?",
								`runner_launch:${bound.threadId}`,
							)?.id,
					)
					.pipe(
						Effect.mapError(
							() =>
								new HostCallError({
									code: "unavailable",
									message: "Cannot read runner profile binding",
								}),
						),
					);
				if (!Schema.is(InferenceProfileId)(profile))
					return yield* new HostCallError({
						code: "forbidden",
						message: "Missing runner profile binding",
					});
				return {
					capabilities: yield* deps.inference.catalogue
						.capabilitiesForModel(params.model, profile)
						.pipe(
							Effect.mapError(
								() =>
									new HostCallError({
										code: "unavailable",
										message: "Cannot load inference qualification",
									}),
							),
						),
				};
			}
			const mounted = deps.getMountedHandler?.(method);
			if (mounted) {
				const rawParams =
					header.params !== null &&
					typeof header.params === "object" &&
					!Array.isArray(header.params)
						? (header.params as Record<string, unknown>)
						: {};
				const authenticatedParams = {
					...rawParams,
					threadId: bound.threadId,
					runnerInstanceId: bound.runnerInstanceId,
					placementEpoch: bound.placementEpoch,
				};
				return yield* mounted(authenticatedParams);
			}

			const threadId = bound.threadId;
			const runnerInstanceId = bound.runnerInstanceId;
			const placementEpoch = bound.placementEpoch;

			const handler = handlers.get(method);
			if (!handler)
				return yield* Effect.fail(
					new HostCallError({ code: "unsupported", message: `Unknown RP method: ${method}` }),
				);
			return yield* handler({
				method,
				params,
				body,
				connection,
				nowMs,
				threadId,
				runnerInstanceId,
				placementEpoch,
			});
		});
	return Object.assign(dispatch, { methods });
}
