import { canonicalJson } from "@hudson/protocol/canonical";
import * as Effect from "effect/Effect";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import {
	commerceHandoffKvKey,
	readCommerceDirectoryProfile,
	signCommerceMessageBase,
	validateContinueUrl,
} from "../ssp/commerce.ts";
import { decodeRpParams, type RpDaemonDispatcherDeps, type RpHandlers } from "./context.ts";

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

const cartUndoKey = (
	threadId: string,
	conversationId: number,
	runStart: number,
	entryId: number,
): string => `commerce_cart_undo:${threadId}:${conversationId}:${runStart}:${entryId}`;

const extractContinueUrl = (
	params: Record<string, unknown>,
	body: Uint8Array<ArrayBuffer>,
): Effect.Effect<string, HostCallError> =>
	Effect.gen(function* () {
		if (body.byteLength > 0) {
			const text = yield* Effect.try({
				try: () => utf8Decoder.decode(body).trim(),
				catch: () =>
					new HostCallError({
						code: "invalid",
						message: "commerce.handoff.put body must be valid UTF-8",
					}),
			});
			if (text.startsWith("{")) {
				const parsed = yield* Effect.try({
					try: () => asRecord(JSON.parse(text)),
					catch: () =>
						new HostCallError({
							code: "invalid",
							message: "Malformed JSON body for commerce.handoff.put",
						}),
				});
				return yield* validateContinueUrl(parsed.continueUrl);
			}
			return yield* validateContinueUrl(text);
		}
		return yield* validateContinueUrl(params.continueUrl);
	});

export const makeCommerceRpHandlers = (deps: RpDaemonDispatcherDeps): RpHandlers => ({
	"commerce.cart.undo.inspect": ({ params, threadId }) =>
		Effect.gen(function* () {
			const decoded = (yield* decodeRpParams("commerce.cart.undo.inspect", params)) as {
				readonly conversationId: number;
				readonly runStart: number;
				readonly entryId: number;
			};
			const row = yield* deps.store
				.read((tx) => ({
					thread: tx.get<{ readonly placement_state: string }>(
						"SELECT placement_state FROM threads WHERE thread_id = ? AND lifecycle != 'deleted'",
						threadId,
					),
					undo: tx.get<{ readonly value_json: string }>(
						"SELECT value_json FROM kv WHERE key = ?",
						cartUndoKey(threadId, decoded.conversationId, decoded.runStart, decoded.entryId),
					),
				}))
				.pipe(Effect.mapError(mapStoreErr));
			if (row.thread?.placement_state !== "here") {
				return yield* new HostCallError({
					code: "unknown_thread",
					message: `Thread ${threadId} is unavailable on this host`,
				});
			}
			if (decoded.entryId < decoded.runStart) {
				return { available: false };
			}
			if (row.undo !== undefined) {
				const parsed = asRecord(JSON.parse(row.undo.value_json));
				if (parsed.applied === true) return { available: false };
			}
			return { available: true };
		}),
	"commerce.cart.undo.apply": ({ params, nowMs, threadId }) =>
		Effect.gen(function* () {
			const decoded = (yield* decodeRpParams("commerce.cart.undo.apply", params)) as {
				readonly conversationId: number;
				readonly runStart: number;
				readonly entryId: number;
				readonly requestId: string;
			};
			if (decoded.entryId < decoded.runStart) {
				return yield* new HostCallError({
					code: "invalid",
					message: "commerce.cart.undo.apply entryId must be at or after runStart",
				});
			}
			const key = cartUndoKey(threadId, decoded.conversationId, decoded.runStart, decoded.entryId);
			yield* deps.store
				.write((tx, txNowMs) => {
					const thread = tx.get<{ readonly placement_state: string }>(
						"SELECT placement_state FROM threads WHERE thread_id = ? AND lifecycle != 'deleted'",
						threadId,
					);
					if (thread?.placement_state !== "here") {
						throw new HostCallError({
							code: "unknown_thread",
							message: `Thread ${threadId} is unavailable on this host`,
						});
					}
					const existing = tx.get<{ readonly value_json: string }>(
						"SELECT value_json FROM kv WHERE key = ?",
						key,
					);
					if (existing !== undefined) {
						const prev = asRecord(JSON.parse(existing.value_json));
						if (prev.applied === true) {
							if (prev.requestId === decoded.requestId) return;
							throw new HostCallError({
								code: "conflict",
								message: "Cart undo has already been applied for this entry",
							});
						}
					}
					tx.run(
						`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
						 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
						key,
						canonicalJson({
							threadId,
							conversationId: decoded.conversationId,
							runStart: decoded.runStart,
							entryId: decoded.entryId,
							requestId: decoded.requestId,
							applied: true,
							appliedAtMs: txNowMs,
						}),
						txNowMs,
					);
				})
				.pipe(Effect.mapError(mapStoreErr));
			deps.publisher.publish(
				`thread:${threadId}`,
				{
					kind: "commerce.cart.undo.applied",
					threadId,
					conversationId: decoded.conversationId,
					runStart: decoded.runStart,
					entryId: decoded.entryId,
					requestId: decoded.requestId,
				},
				{ nowMs },
			);
			return {
				conversationId: decoded.conversationId,
				runStart: decoded.runStart,
				entryId: decoded.entryId,
				requestId: decoded.requestId,
				applied: true as const,
			};
		}),
	"commerce.handoff.put": ({ params, body, nowMs, threadId }) =>
		Effect.gen(function* () {
			const decoded = (yield* decodeRpParams("commerce.handoff.put", params)) as {
				readonly handoffId: string;
				readonly requestId: string;
			};
			const continueUrl = yield* extractContinueUrl(params, body);
			const key = commerceHandoffKvKey(threadId, decoded.handoffId);
			yield* deps.store
				.write((tx, txNowMs) => {
					const existing = tx.get<{ readonly value_json: string }>(
						"SELECT value_json FROM kv WHERE key = ?",
						key,
					);
					if (existing !== undefined) {
						const prev = asRecord(JSON.parse(existing.value_json));
						if (prev.requestId === decoded.requestId) {
							if (prev.continueUrl === continueUrl) return;
							throw new HostCallError({
								code: "idempotency_conflict",
								message: `commerce.handoff.put requestId ${decoded.requestId} reused with different continueUrl`,
							});
						}
					}
					tx.run(
						`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
						 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
						key,
						canonicalJson({
							handoffId: decoded.handoffId,
							threadId,
							continueUrl,
							requestId: decoded.requestId,
							createdAtMs: txNowMs,
						}),
						txNowMs,
					);
				})
				.pipe(Effect.mapError(mapStoreErr));
			deps.publisher.publish(
				`thread:${threadId}`,
				{ kind: "commerce.handoff.staged", threadId, handoffId: decoded.handoffId },
				{ nowMs },
			);
			return { handoffId: decoded.handoffId };
		}),
	"commerce.identity.get": ({ params }) =>
		Effect.gen(function* () {
			yield* decodeRpParams("commerce.identity.get", params);
			return yield* readCommerceDirectoryProfile(deps.store, deps.identity);
		}),
	"commerce.identity.sign": ({ params, body }) =>
		Effect.gen(function* () {
			yield* decodeRpParams("commerce.identity.sign", params);
			return yield* signCommerceMessageBase(deps.identity, body);
		}),
});
