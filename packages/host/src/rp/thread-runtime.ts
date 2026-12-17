import { canonicalJson } from "@hudson/protocol/canonical";
import { SecretHandleIdString } from "@hudson/protocol/ids";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { decodeRpParams, type RpDaemonDispatcherDeps, type RpHandlers } from "./context.ts";

const isSecretHandleId = Schema.is(SecretHandleIdString);

export const makeThreadRuntimeRpHandlers = (deps: RpDaemonDispatcherDeps): RpHandlers => ({
	"command.started": ({ params, nowMs, threadId, runnerInstanceId, placementEpoch }) =>
		Effect.gen(function* () {
			const decoded = (yield* decodeRpParams("command.started", params)) as {
				readonly cmdId: string;
				readonly taskId: number;
				readonly pid: number;
				readonly ttlAt: number;
			};
			const rawPorts = Array.isArray(params.ports)
				? params.ports.filter(
						(p): p is number =>
							typeof p === "number" && Number.isSafeInteger(p) && p >= 1 && p <= 65_535,
					)
				: typeof params.port === "number" &&
						Number.isSafeInteger(params.port) &&
						params.port >= 1 &&
						params.port <= 65_535
					? [params.port]
					: undefined;
			const key = `thread_commands:${threadId}`;
			yield* deps.store
				.write((tx, txNowMs) => {
					const existing = tx.get<{ readonly value_json: string }>(
						"SELECT value_json FROM kv WHERE key = ?",
						key,
					);
					const prevMap = existing ? asRecord(JSON.parse(existing.value_json)) : {};
					const nextMap: Record<string, unknown> = {};
					for (const [cmdKey, value] of Object.entries(prevMap)) {
						const rec = asRecord(value);
						if (typeof rec.ttlAt === "number" && rec.ttlAt <= txNowMs) continue;
						nextMap[cmdKey] = value;
					}
					nextMap[decoded.cmdId] = {
						cmdId: decoded.cmdId,
						taskId: decoded.taskId,
						pid: decoded.pid,
						ttlAt: decoded.ttlAt,
						runnerInstanceId,
						placementEpoch,
						startedAtMs: txNowMs,
						...(rawPorts !== undefined ? { ports: rawPorts } : {}),
					};
					tx.run(
						`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
						 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
						key,
						canonicalJson(nextMap),
						txNowMs,
					);
				})
				.pipe(Effect.mapError(mapStoreErr));
			deps.publisher.publish(
				`thread:${threadId}`,
				{
					kind: "command.started",
					threadId,
					cmdId: decoded.cmdId,
					taskId: decoded.taskId,
					pid: decoded.pid,
					ttlAt: decoded.ttlAt,
					...(rawPorts !== undefined ? { ports: rawPorts } : {}),
				},
				{ nowMs },
			);
			return { ok: true };
		}),
	"thread.mcpSecrets": ({ params, threadId }) =>
		Effect.gen(function* () {
			const decoded = (yield* decodeRpParams("thread.mcpSecrets", params)) as {
				readonly threadId: string;
				readonly interactionId: string;
				readonly remember: boolean;
				readonly requestId: string;
			};
			const reqKey = `mcp_secrets_req:${threadId}:${decoded.requestId}`;
			const cached = yield* deps.store.getKv(reqKey).pipe(Effect.mapError(mapStoreErr));
			if (cached !== undefined) {
				const prev = asRecord(cached);
				if (prev.interactionId === decoded.interactionId) {
					return { handles: asRecord(prev.handles) };
				}
				return yield* new HostCallError({
					code: "idempotency_conflict",
					message: `thread.mcpSecrets requestId ${decoded.requestId} reused for a different interaction`,
				});
			}

			const snapshot = yield* deps.store
				.read((tx) => ({
					staged: tx.get<{ readonly value_json: string }>(
						"SELECT value_json FROM kv WHERE key = ?",
						`interaction_secrets:${decoded.interactionId}`,
					),
					interactions: tx.get<{ readonly value_json: string }>(
						"SELECT value_json FROM kv WHERE key = ?",
						`interactions:${threadId}`,
					),
					remembered: tx.get<{ readonly value_json: string }>(
						"SELECT value_json FROM kv WHERE key = ?",
						`mcp_remembered_secrets:${threadId}`,
					),
				}))
				.pipe(Effect.mapError(mapStoreErr));

			const interactionsMap = snapshot.interactions
				? asRecord(JSON.parse(snapshot.interactions.value_json))
				: {};
			const hasInteraction = Object.hasOwn(interactionsMap, decoded.interactionId);

			if (!snapshot.staged && !hasInteraction) {
				return yield* new HostCallError({
					code: "not_found",
					message: `No MCP secret elicitation ${decoded.interactionId} found for thread ${threadId}`,
				});
			}

			const handles: Record<string, string> = {};
			if (snapshot.staged) {
				const stagedObj = asRecord(JSON.parse(snapshot.staged.value_json));
				const stagedMap = asRecord(
					stagedObj.handleMap !== undefined
						? stagedObj.handleMap
						: !Array.isArray(stagedObj.handles)
							? stagedObj.handles
							: undefined,
				);
				if (Object.keys(stagedMap).length > 0) {
					for (const [field, handle] of Object.entries(stagedMap)) {
						if (field.length > 0 && typeof handle === "string" && isSecretHandleId(handle)) {
							handles[field] = handle;
						}
					}
				} else if (Array.isArray(stagedObj.handles)) {
					for (let i = 0; i < stagedObj.handles.length; i++) {
						const handle = stagedObj.handles[i];
						if (typeof handle === "string" && isSecretHandleId(handle)) {
							handles[`secret_${i}`] = handle;
						}
					}
				}
			}

			yield* deps.store
				.write((tx, txNowMs) => {
					tx.run(
						`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
						 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
						reqKey,
						canonicalJson({
							interactionId: decoded.interactionId,
							remember: decoded.remember,
							handles,
							recordedAtMs: txNowMs,
						}),
						txNowMs,
					);
					if (decoded.remember && Object.keys(handles).length > 0) {
						const prevRemembered = snapshot.remembered
							? asRecord(JSON.parse(snapshot.remembered.value_json))
							: {};
						tx.run(
							`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
							 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
							`mcp_remembered_secrets:${threadId}`,
							canonicalJson({ ...prevRemembered, ...handles }),
							txNowMs,
						);
					}
				})
				.pipe(Effect.mapError(mapStoreErr));

			return { handles };
		}),
});
