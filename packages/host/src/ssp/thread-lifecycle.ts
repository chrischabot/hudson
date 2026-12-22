import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import { isThreadRef } from "@hudson/protocol/ids";
import { PrivatePathError } from "@hudson/store/errors";
import { assertNoSymlinkChainSync, ensurePrivateDirectorySync } from "@hudson/store/fs";
import * as Effect from "effect/Effect";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { SspDeps, SspHandlers } from "./context.ts";
import { wakeThreadSandbox } from "./environments.ts";
import { callThreadRunner } from "./runner-call.ts";
import { decodeSspParams } from "./settings.ts";

export const validateSafeThreadId = (raw: unknown): Effect.Effect<string, HostCallError> =>
	isThreadRef(raw)
		? Effect.succeed(raw)
		: Effect.fail(new HostCallError({ code: "invalid", message: "Invalid threadId" }));

export const transcriptText = (value: unknown): string => {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.map(transcriptText).filter(Boolean).join("\n");
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		return typeof record.text === "string"
			? record.text
			: transcriptText(record.content ?? record.model);
	}
	return "";
};

function resolveCanonicalPathWithMissing(targetPath: string) {
	const candidate = resolve(targetPath);
	const fsRoot = parse(candidate).root;
	let ancestor = candidate;
	const missingSegments: string[] = [];
	while (ancestor !== fsRoot && !lstatSync(ancestor, { throwIfNoEntry: false })) {
		missingSegments.unshift(basename(ancestor));
		ancestor = dirname(ancestor);
	}
	const canonicalAncestor = realpathSync(ancestor);
	return {
		ancestor,
		canonicalAncestor,
		fsRoot,
		resolved: join(canonicalAncestor, ...missingSegments),
	};
}

export const resolveThreadDirectory = (
	threadsDir: string,
	threadId: string,
	rawDirectoryPath: unknown,
	isOwnerSocket: boolean,
): Effect.Effect<{ readonly dirPath: string; readonly threadsRoot: string }, HostCallError> =>
	Effect.try({
		try: () => {
			if (lstatSync(threadsDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
				throw new HostCallError({ code: "invalid", message: "Invalid threads directory" });
			}
			const { resolved: threadsRoot } = resolveCanonicalPathWithMissing(threadsDir);
			const threadsPrefix = threadsRoot.endsWith(sep) ? threadsRoot : `${threadsRoot}${sep}`;
			const defaultDir = resolve(threadsRoot, threadId);
			if (dirname(defaultDir) !== threadsRoot) {
				throw new HostCallError({ code: "invalid", message: "Invalid thread directory" });
			}
			if (rawDirectoryPath === undefined) return { dirPath: defaultDir, threadsRoot };
			if (!isOwnerSocket) {
				throw new HostCallError({
					code: "not_authorised",
					message: "Custom directoryPath requires the local owner socket",
				});
			}
			if (
				typeof rawDirectoryPath !== "string" ||
				rawDirectoryPath.length === 0 ||
				rawDirectoryPath.includes("\0") ||
				!isAbsolute(rawDirectoryPath)
			) {
				throw new HostCallError({ code: "invalid", message: "Invalid directoryPath" });
			}
			if (rawDirectoryPath.split(/[\\/]/u).some((seg) => seg === "." || seg === "..")) {
				throw new HostCallError({
					code: "invalid",
					message: "directoryPath must reside inside threads directory",
				});
			}
			const { ancestor, canonicalAncestor, fsRoot, resolved } =
				resolveCanonicalPathWithMissing(rawDirectoryPath);
			if (resolved === threadsRoot || !resolved.startsWith(threadsPrefix)) {
				throw new HostCallError({
					code: "invalid",
					message: "directoryPath must reside inside threads directory",
				});
			}
			const rel = relative(threadsRoot, resolved);
			if (
				rel.length === 0 ||
				rel.split(sep).some((seg) => seg === "" || seg === "." || seg === "..")
			) {
				throw new HostCallError({
					code: "invalid",
					message: "directoryPath must reside inside threads directory",
				});
			}
			if (existsSync(threadsRoot)) {
				let boundary: string | undefined;
				let cursor = ancestor;
				for (;;) {
					const st = lstatSync(cursor, { throwIfNoEntry: false });
					if (st && !st.isSymbolicLink() && realpathSync(cursor) === threadsRoot) {
						boundary = cursor;
						break;
					}
					if (cursor === fsRoot) break;
					const parent = dirname(cursor);
					if (parent === cursor) break;
					cursor = parent;
				}
				if (boundary === undefined) {
					throw new HostCallError({
						code: "invalid",
						message: "directoryPath must reside inside threads directory",
					});
				}
				assertNoSymlinkChainSync(ancestor, boundary);
			} else {
				const canonicalPrefix = canonicalAncestor.endsWith(sep)
					? canonicalAncestor
					: `${canonicalAncestor}${sep}`;
				if (canonicalAncestor !== threadsRoot && !threadsRoot.startsWith(canonicalPrefix)) {
					throw new HostCallError({
						code: "invalid",
						message: "directoryPath must reside inside threads directory",
					});
				}
				assertNoSymlinkChainSync(ancestor);
			}
			return { dirPath: resolved, threadsRoot };
		},
		catch: (error) => {
			if (error instanceof HostCallError) return error;
			if (error instanceof PrivatePathError)
				return new HostCallError({ code: "invalid", message: error.message });
			return new HostCallError({
				code: "invalid",
				message: "directoryPath must reside inside threads directory",
			});
		},
	});

export const makeThreadLifecycleHandlers = (deps: SspDeps): SspHandlers => {
	const { deliveries, identity, options, publisher, rpListener, runners, store } = deps;

	const requireLocalThread = (threadId: string) =>
		Effect.gen(function* () {
			const row = yield* store
				.read((tx) =>
					tx.get<{
						readonly thread_id: string;
						readonly directory_path: string;
						readonly placement_state: string;
						readonly placement_epoch: number;
						readonly lifecycle: string;
					}>(
						"SELECT thread_id, directory_path, placement_state, placement_epoch, lifecycle FROM threads WHERE thread_id = ? AND lifecycle != 'deleted'",
						threadId,
					),
				)
				.pipe(Effect.mapError(mapStoreErr));
			if (!row) {
				return yield* new HostCallError({
					code: "unknown_thread",
					message: `Thread ${threadId} not found`,
				});
			}
			if (row.placement_state !== "here") {
				return yield* new HostCallError({
					code: "fenced",
					message: `Thread ${threadId} is in placement_state '${row.placement_state}'`,
				});
			}
			return row;
		});

	return {
		"thread.runner": ({ params }) =>
			Effect.gen(function* () {
				const decoded = (yield* decodeSspParams("thread.runner", params)) as {
					readonly threadId: string;
				};
				yield* requireLocalThread(decoded.threadId);
				const active = yield* runners
					.getActiveRunner(decoded.threadId)
					.pipe(Effect.mapError(mapStoreErr));
				if (!active) {
					return yield* new HostCallError({
						code: "not_found",
						message: `No active runner for thread ${decoded.threadId}`,
					});
				}
				if (active.pid <= 1) {
					return yield* new HostCallError({
						code: "unavailable",
						message: `Runner ${active.runner_instance_id} has not reported a live OS process id`,
					});
				}
				return {
					threadId: decoded.threadId,
					hostId: identity.hostId,
					instanceId: active.runner_instance_id,
					placementEpoch: active.placement_epoch,
					pid: active.pid,
					bootId: active.boot_id || identity.bootId,
					processStart: active.process_start || identity.processStart,
				};
			}),
		"thread.prepare": ({ params, nowMs }) =>
			Effect.gen(function* () {
				const decoded = (yield* decodeSspParams("thread.prepare", params)) as {
					readonly threadId: string;
				};
				const row = yield* requireLocalThread(decoded.threadId);
				const suspended = yield* store
					.read((tx) =>
						tx.get<{ readonly reason: string }>(
							"SELECT reason FROM suspensions WHERE scope = 'thread' AND target = ? LIMIT 1",
							decoded.threadId,
						),
					)
					.pipe(Effect.mapError(mapStoreErr));
				if (suspended) {
					return yield* new HostCallError({
						code: "fenced",
						message: `Thread ${decoded.threadId} is suspended (${suspended.reason})`,
					});
				}
				ensurePrivateDirectorySync(row.directory_path, { recursive: true });
				yield* wakeThreadSandbox(deps, decoded.threadId);
				const existingConn = rpListener.getConnectionForThread(decoded.threadId);
				if (existingConn) {
					yield* existingConn.call("thread.prepare", {});
				} else if (options.autoSpawnRunners !== false) {
					yield* runners
						.ensureRunner({
							threadId: decoded.threadId,
							mode: "work",
							placementEpoch: row.placement_epoch,
							directoryPath: row.directory_path,
						})
						.pipe(Effect.mapError(mapStoreErr));
				}
				yield* store
					.setKv(`thread_prepared:${decoded.threadId}`, {
						threadId: decoded.threadId,
						placementEpoch: row.placement_epoch,
						preparedAtMs: nowMs,
					})
					.pipe(Effect.mapError(mapStoreErr));
				return {};
			}),
		"thread.suspend": ({ params, nowMs, reqId }) =>
			Effect.gen(function* () {
				const decoded = (yield* decodeSspParams("thread.suspend", params)) as {
					readonly threadId: string;
				};
				yield* requireLocalThread(decoded.threadId);
				yield* store
					.write((tx, txNowMs) => {
						tx.run(
							`INSERT INTO suspensions(scope, target, reason, detail_json, revision, created_ms, updated_ms)
							 VALUES('thread', ?, 'suspended', ?, 1, ?, ?)
							 ON CONFLICT(scope, target, reason) DO UPDATE SET
							   detail_json = excluded.detail_json,
							   revision = suspensions.revision + 1,
							   updated_ms = excluded.updated_ms`,
							decoded.threadId,
							canonicalJson({ requestId: reqId, suspendedAtMs: txNowMs }),
							txNowMs,
							txNowMs,
						);
						tx.run(
							"UPDATE threads SET summary_rev = summary_rev + 1, updated_ms = ? WHERE thread_id = ?",
							txNowMs,
							decoded.threadId,
						);
						tx.run(
							`INSERT INTO kv(key, value_json, revision, updated_ms)
							 VALUES(?, '1', 1, ?)
							 ON CONFLICT(key) DO UPDATE SET
							   value_json = CAST(kv.revision + 1 AS TEXT),
							   revision = kv.revision + 1,
							   updated_ms = excluded.updated_ms`,
							`thread_stop_epoch:${decoded.threadId}`,
							txNowMs,
						);
					})
					.pipe(Effect.mapError(mapStoreErr));
				yield* deliveries
					.holdPendingForThread(decoded.threadId, "suspended")
					.pipe(Effect.mapError(mapStoreErr));
				const conn = rpListener.getConnectionForThread(decoded.threadId);
				if (conn) {
					yield* conn
						.call("runner.unload", { requestId: reqId, reason: "suspend" })
						.pipe(Effect.ignore);
				}
				publisher.publish(
					"host:threads",
					{ kind: "thread.suspended", threadId: decoded.threadId },
					{ nowMs },
				);
				publisher.publish(
					`thread:${decoded.threadId}`,
					{ kind: "thread.suspended", threadId: decoded.threadId },
					{ nowMs },
				);
				return {};
			}),
		"thread.skill.undo": ({ params, nowMs, reqId }) =>
			Effect.gen(function* () {
				const decoded = (yield* decodeSspParams("thread.skill.undo", params)) as {
					readonly threadId: string;
					readonly conversationId: number;
					readonly callId: string;
				};
				yield* requireLocalThread(decoded.threadId);
				const reply = yield* callThreadRunner(deps, decoded.threadId, "thread.skill.undo", {
					threadId: decoded.threadId,
					conversationId: decoded.conversationId,
					callId: decoded.callId,
					requestId: reqId,
				});
				const applied = asRecord(reply).applied;
				if (typeof applied !== "boolean")
					return yield* new HostCallError({
						code: "incompatible",
						message: "The runner answered skill Undo without an applied flag",
					});
				publisher.publish(
					`thread:${decoded.threadId}`,
					{
						kind: "thread.skill.undo",
						threadId: decoded.threadId,
						conversationId: decoded.conversationId,
						callId: decoded.callId,
						applied,
					},
					{ nowMs },
				);
				return { applied };
			}),
	};
};
