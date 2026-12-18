import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	hexEncode,
	sha256,
	toOwnedBytes,
} from "@hudson/protocol/crypto";
import { openObject, sealObject } from "@hudson/protocol/hpke";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import {
	CarrierFailure,
	type ChannelAdapterService,
	type ChannelPlan,
	type OutboundFileDescriptor,
	type PlanTask,
	type StreamDisplay,
} from "./algebra.ts";
import { recordSuggestedRepliesInState, type SuggestedReplyButton } from "./cards.ts";
import { channelPlanMarkdown, type MirrorFrame, preallocateMirrorOutboundId } from "./mirror.ts";
import type { ChannelOutboxService } from "./outbox.ts";
import { ChannelError } from "./profiles.ts";
import type { ChannelStorageService, StreamRecord } from "./storage.ts";

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function streamAad(accountId: string, outboundId: string): Uint8Array<ArrayBuffer> {
	return canonicalBytes([accountId, "channel-stream", outboundId]);
}

interface SealedStreamBody {
	readonly text: string;
	readonly plan?: ChannelPlan;
	readonly step?: PlanTask;
	readonly replyTo?: string;
	readonly recipientUserId?: string;
	readonly files?: readonly OutboundFileDescriptor[];
	readonly buttons?: readonly SuggestedReplyButton[];
}

export interface StreamAcceptResult {
	readonly outboundId: string;
	readonly receivedRevision: number;
	readonly appliedRevision: number;
	readonly closed: boolean;
	readonly platformMessageIds: readonly string[];
}

interface ChannelStreamsPorts {
	readonly accountId: string;
	readonly ingressKey: Uint8Array<ArrayBuffer> | CryptoKey;
	readonly outbox: ChannelOutboxService;
}

export interface ChannelStreamsService {
	readonly accept: (params: {
		readonly bindingId: string;
		readonly fromThreadId?: string;
		readonly frame: MirrorFrame;
		readonly adapterFor: (bindingId: string) => Effect.Effect<ChannelAdapterService | undefined>;
	}) => Effect.Effect<StreamAcceptResult, ChannelError | CarrierFailure>;
	readonly getStream: (outboundId: string) => Effect.Effect<StreamRecord | undefined, ChannelError>;
	readonly busy: (outboundId: string) => boolean;
	readonly reconcileInterrupted: (params: {
		readonly outboundId: string;
		readonly adapter: ChannelAdapterService;
	}) => Effect.Effect<StreamAcceptResult, ChannelError | CarrierFailure>;
}

function frameForDigest(frame: MirrorFrame): unknown {
	if ((frame.t === "post" || frame.t === "stream.close") && frame.files?.length) {
		return {
			...frame,
			files: frame.files.map(({ data: _data, ...rest }) => rest),
		};
	}
	return frame;
}

function serializeStreamBody(body: SealedStreamBody): string {
	return JSON.stringify({
		...body,
		...(body.files?.length
			? {
					files: body.files.map(({ data, ...rest }) => ({
						...rest,
						...(data ? { dataBase64Url: base64UrlEncode(data) } : {}),
					})),
				}
			: {}),
	});
}

function deserializeStreamBody(json: string): SealedStreamBody {
	const raw = JSON.parse(json) as Omit<SealedStreamBody, "files"> & {
		readonly files?: readonly (OutboundFileDescriptor & { readonly dataBase64Url?: string })[];
	};
	if (!raw.files) return raw;
	return {
		...raw,
		files: raw.files.map(({ dataBase64Url, ...rest }) => ({
			...rest,
			...(dataBase64Url ? { data: base64UrlDecode(dataBase64Url) } : {}),
		})),
	};
}

export function makeChannelStreams(
	storage: ChannelStorageService,
	ports: ChannelStreamsPorts,
): ChannelStreamsService {
	const turns = new Map<string, { readonly lock: Semaphore.Semaphore; users: number }>();
	// invariant(AD-32): one writer per stream, so a repair never mistakes a carrier call still in flight for an interrupted one
	const inTurn = <A, E>(outboundId: string, effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
		Effect.acquireUseRelease(
			Effect.sync(() => {
				const turn = turns.get(outboundId) ?? { lock: Semaphore.makeUnsafe(1), users: 0 };
				turn.users += 1;
				turns.set(outboundId, turn);
				return turn;
			}),
			(turn) => turn.lock.withPermits(1)(effect),
			(turn) =>
				Effect.sync(() => {
					turn.users -= 1;
					if (turn.users === 0) turns.delete(outboundId);
				}),
		);

	const sealBody = (outboundId: string, body: SealedStreamBody) =>
		sealObject({
			key: ports.ingressKey,
			aad: streamAad(ports.accountId, outboundId),
			plaintext: toOwnedBytes(utf8Encoder.encode(serializeStreamBody(body))),
		}).pipe(
			Effect.mapError(
				(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
			),
		);

	const openBody = (outboundId: string, sealed: Uint8Array<ArrayBuffer>) =>
		openObject({
			key: ports.ingressKey,
			aad: streamAad(ports.accountId, outboundId),
			sealed,
		}).pipe(
			Effect.mapError(
				(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
			),
			Effect.map((bytes) => deserializeStreamBody(utf8Decoder.decode(bytes))),
		);

	// invariant(AD-32): a replayed open or close whose carrier effect never landed repairs the stream instead of reporting it applied
	const repairReplay = (
		existing: StreamRecord,
		adapterFor: (bindingId: string) => Effect.Effect<ChannelAdapterService | undefined>,
	) =>
		Effect.gen(function* () {
			const adapter =
				existing.appliedRevision < existing.receivedRevision
					? yield* adapterFor(existing.bindingId)
					: undefined;
			if (adapter) return yield* reconcile({ outboundId: existing.outboundId, adapter });
			return {
				outboundId: existing.outboundId,
				receivedRevision: existing.receivedRevision,
				appliedRevision: existing.appliedRevision,
				closed: existing.closed,
				platformMessageIds: existing.sentIds,
			};
		});

	const acceptFrame: ChannelStreamsService["accept"] = (params) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const { bindingId, fromThreadId, frame, adapterFor } = params;

			if (frame.t === "post") {
				if (frame.buttons?.length) {
					yield* storage.transact((state) =>
						Effect.sync(() => {
							recordSuggestedRepliesInState(
								state,
								bindingId,
								frame.conversationId,
								frame.buttons ?? [],
								now,
							);
						}),
					);
				}
				yield* ports.outbox.post({
					outboundId: frame.outboundId,
					bindingId,
					conversationId: frame.conversationId,
					markdown: frame.markdown,
					...(fromThreadId ? { fromThreadId } : {}),
					...(frame.files?.length ? { files: frame.files } : {}),
					...(frame.buttons?.length
						? {
								buttons: frame.buttons.map((b) => ({
									id: b.id,
									label: b.label,
									value: b.value,
								})),
							}
						: {}),
					...(frame.replyTo ? { replyTo: frame.replyTo } : {}),
				});
				const outcome = yield* ports.outbox.run(frame.outboundId, adapterFor);
				const ids = outcome.platformMessageIds ?? [];
				const digest = hexEncode(sha256(canonicalBytes(frameForDigest(frame))));
				yield* storage.transact((state) =>
					Effect.sync(() => {
						state.streams.set(frame.outboundId, {
							outboundId: frame.outboundId,
							bindingId,
							conversationId: frame.conversationId,
							fromThreadId: fromThreadId ?? null,
							kind: "post",
							receivedRevision: 1,
							appliedRevision: outcome.state === "sent" ? 1 : 0,
							closed: true,
							openDigest: digest,
							closeDigest: digest,
							bodySealed: null,
							splitIds: [],
							sentIds: ids,
							updatedAt: now,
						});
					}),
				);
				return {
					outboundId: frame.outboundId,
					receivedRevision: 1,
					appliedRevision: outcome.state === "sent" ? 1 : 0,
					closed: true,
					platformMessageIds: ids,
				};
			}

			if (frame.t === "stream.open") {
				const openDigest = hexEncode(sha256(canonicalBytes(frame)));
				const existing = yield* storage.read((state) =>
					Effect.succeed(state.streams.get(frame.outboundId)),
				);
				if (existing) {
					if (existing.openDigest !== openDigest) {
						return yield* Effect.fail(
							new ChannelError({
								code: "idempotency_conflict",
								message: `Stream ${frame.outboundId} opened with different content`,
							}),
						);
					}
					return yield* repairReplay(existing, adapterFor);
				}

				const placeholder = frame.plan ? channelPlanMarkdown(frame.plan) : "…";
				const body: SealedStreamBody = {
					text: placeholder,
					...(frame.plan ? { plan: frame.plan } : {}),
					...(frame.replyTo ? { replyTo: frame.replyTo } : {}),
					...(frame.recipientUserId ? { recipientUserId: frame.recipientUserId } : {}),
				};
				const sealed = yield* sealBody(frame.outboundId, body);
				const adapter = yield* adapterFor(bindingId);
				if (!adapter) {
					return yield* Effect.fail(
						new ChannelError({
							code: "destination_unavailable",
							message: `No active adapter for binding ${bindingId}`,
						}),
					);
				}

				yield* storage.transact((state) =>
					Effect.sync(() => {
						state.streams.set(frame.outboundId, {
							outboundId: frame.outboundId,
							bindingId,
							conversationId: frame.conversationId,
							fromThreadId: fromThreadId ?? null,
							kind: "stream",
							receivedRevision: 0,
							appliedRevision: -1,
							closed: false,
							openDigest,
							closeDigest: null,
							bodySealed: sealed,
							splitIds: [],
							sentIds: [],
							updatedAt: now,
						});
					}),
				);

				const opened = yield* adapter.perform({
					kind: "open",
					bindingId,
					generation: adapter.generation,
					conversation: frame.conversationId,
					cause: `${frame.outboundId}:open`,
					placeholder,
					...(frame.replyTo ? { replyTo: frame.replyTo } : {}),
					...(frame.plan ? { plan: frame.plan } : {}),
					...(frame.recipientUserId ? { recipientUserId: frame.recipientUserId } : {}),
				});
				const sentIds = opened.kind === "sent" ? opened.ids : [];
				yield* storage.transact((state) =>
					Effect.sync(() => {
						const cur = state.streams.get(frame.outboundId);
						if (cur) {
							state.streams.set(frame.outboundId, {
								...cur,
								appliedRevision: 0,
								sentIds,
								updatedAt: now,
							});
						}
					}),
				);

				return {
					outboundId: frame.outboundId,
					receivedRevision: 0,
					appliedRevision: 0,
					closed: false,
					platformMessageIds: sentIds,
				};
			}

			if (frame.t === "stream.delta") {
				const existing = yield* storage.read((state) =>
					Effect.succeed(state.streams.get(frame.outboundId)),
				);
				if (!existing) {
					return yield* Effect.fail(
						new ChannelError({
							code: "invalid_argument",
							message: `Unknown stream ${frame.outboundId}`,
						}),
					);
				}
				if (existing.closed || frame.seq <= existing.receivedRevision) {
					return {
						outboundId: existing.outboundId,
						receivedRevision: existing.receivedRevision,
						appliedRevision: existing.appliedRevision,
						closed: existing.closed,
						platformMessageIds: existing.sentIds,
					};
				}

				const prevBody: SealedStreamBody = existing.bodySealed
					? yield* openBody(frame.outboundId, existing.bodySealed)
					: { text: "" };
				const nextText = frame.plan
					? channelPlanMarkdown(frame.plan)
					: prevBody.text === "…" && frame.text
						? frame.text
						: `${prevBody.text}${frame.text ?? ""}`;
				const nextBody: SealedStreamBody = {
					...prevBody,
					text: nextText,
					...(frame.plan ? { plan: frame.plan } : {}),
					...(frame.step ? { step: frame.step } : {}),
				};
				const sealed = yield* sealBody(frame.outboundId, nextBody);

				// invariant(AD-32): persist receivedRevision separately BEFORE applying carrier delta
				yield* storage.transact((state) =>
					Effect.sync(() => {
						const cur = state.streams.get(frame.outboundId);
						if (cur && !cur.closed && frame.seq > cur.receivedRevision) {
							state.streams.set(frame.outboundId, {
								...cur,
								receivedRevision: frame.seq,
								bodySealed: sealed,
								updatedAt: now,
							});
						}
					}),
				);

				const adapter = yield* adapterFor(bindingId);
				const primaryId = existing.sentIds[0];
				if (adapter && primaryId) {
					const display: StreamDisplay = {
						text: nextBody.text,
						...(nextBody.plan ? { plan: nextBody.plan } : {}),
						...(nextBody.step ? { step: nextBody.step } : {}),
						...(frame.text ? { delta: frame.text } : {}),
						...(frame.step ? { stepChanged: true } : {}),
					};
					yield* adapter.perform({
						kind: "delta",
						bindingId,
						generation: adapter.generation,
						conversation: existing.conversationId,
						cause: `${frame.outboundId}:delta:${frame.seq}`,
						id: primaryId,
						body: display,
					});
					yield* storage.transact((state) =>
						Effect.sync(() => {
							const cur = state.streams.get(frame.outboundId);
							if (cur && frame.seq > cur.appliedRevision) {
								state.streams.set(frame.outboundId, {
									...cur,
									appliedRevision: frame.seq,
									updatedAt: now,
								});
							}
						}),
					);
				}

				const finalRow = yield* storage.read((state) =>
					Effect.succeed(state.streams.get(frame.outboundId)),
				);
				return {
					outboundId: frame.outboundId,
					receivedRevision: finalRow?.receivedRevision ?? frame.seq,
					appliedRevision: finalRow?.appliedRevision ?? existing.appliedRevision,
					closed: false,
					platformMessageIds: finalRow?.sentIds ?? existing.sentIds,
				};
			}

			const existing = yield* storage.read((state) =>
				Effect.succeed(state.streams.get(frame.outboundId)),
			);
			if (!existing) {
				return yield* Effect.fail(
					new ChannelError({
						code: "invalid_argument",
						message: `Unknown stream ${frame.outboundId}`,
					}),
				);
			}
			const closeDigest = hexEncode(sha256(canonicalBytes(frameForDigest(frame))));
			if (existing.closed) {
				if (existing.closeDigest && existing.closeDigest !== closeDigest) {
					return yield* Effect.fail(
						new ChannelError({
							code: "idempotency_conflict",
							message: `Stream ${frame.outboundId} closed with different content`,
						}),
					);
				}
				return yield* repairReplay(existing, adapterFor);
			}

			const finalRevision = existing.receivedRevision + 1;
			const finalBody: SealedStreamBody = {
				text: frame.finalMarkdown,
				...(frame.plan ? { plan: frame.plan } : {}),
				...(frame.files?.length ? { files: frame.files } : {}),
				...(frame.buttons?.length ? { buttons: frame.buttons } : {}),
			};
			const sealed = yield* sealBody(frame.outboundId, finalBody);

			yield* storage.transact((state) =>
				Effect.sync(() => {
					if (frame.buttons?.length) {
						recordSuggestedRepliesInState(
							state,
							bindingId,
							existing.conversationId,
							frame.buttons,
							now,
						);
					}
					const cur = state.streams.get(frame.outboundId);
					if (cur) {
						state.streams.set(frame.outboundId, {
							...cur,
							receivedRevision: finalRevision,
							closed: true,
							closeDigest,
							bodySealed: sealed,
							splitIds: frame.splitOutboundIds ?? cur.splitIds,
							updatedAt: now,
						});
					}
				}),
			);

			const adapter = yield* adapterFor(bindingId);
			const primaryId = existing.sentIds[0];
			if (adapter && primaryId) {
				yield* adapter.perform({
					kind: "close",
					bindingId,
					generation: adapter.generation,
					conversation: existing.conversationId,
					cause: `${frame.outboundId}:close`,
					id: primaryId,
					body: {
						text: frame.finalMarkdown,
						...(frame.plan ? { plan: frame.plan } : {}),
					},
					...(frame.buttons?.length
						? {
								buttons: frame.buttons.map((b) => ({
									id: b.id,
									label: b.label,
									value: b.value,
								})),
							}
						: {}),
				});
				yield* storage.transact((state) =>
					Effect.sync(() => {
						const cur = state.streams.get(frame.outboundId);
						if (cur) {
							state.streams.set(frame.outboundId, {
								...cur,
								appliedRevision: finalRevision,
								updatedAt: now,
							});
						}
					}),
				);
			}

			const updated = yield* storage.read((state) =>
				Effect.succeed(state.streams.get(frame.outboundId)),
			);
			return {
				outboundId: frame.outboundId,
				receivedRevision: updated?.receivedRevision ?? finalRevision,
				appliedRevision: updated?.appliedRevision ?? existing.appliedRevision,
				closed: true,
				platformMessageIds: updated?.sentIds ?? existing.sentIds,
			};
		});

	const postAgain = (row: StreamRecord, markdown: string) =>
		ports.outbox
			.post({
				outboundId: preallocateMirrorOutboundId({
					runId: row.outboundId,
					bindingId: row.bindingId,
					conversationId: row.conversationId,
					part: "again",
				}),
				bindingId: row.bindingId,
				conversationId: row.conversationId,
				markdown,
				...(row.fromThreadId ? { fromThreadId: row.fromThreadId } : {}),
			})
			.pipe(Effect.asVoid);

	const getStream: ChannelStreamsService["getStream"] = (outboundId) =>
		storage.read((state) => Effect.succeed(state.streams.get(outboundId)));

	const reconcile: ChannelStreamsService["reconcileInterrupted"] = (params) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const row = yield* storage.read((state) =>
				Effect.succeed(state.streams.get(params.outboundId)),
			);
			if (!row) {
				return yield* Effect.fail(
					new ChannelError({
						code: "invalid_argument",
						message: `Unknown stream ${params.outboundId}`,
					}),
				);
			}
			let sentIds = [...row.sentIds];
			if (sentIds.length === 0) {
				const observed = yield* params.adapter.reconcile({
					bindingId: row.bindingId,
					generation: params.adapter.generation,
					conversation: row.conversationId,
					cause: `${row.outboundId}:open`,
					sinceMs: row.updatedAt,
				});
				if (observed.kind === "confirmed_sent") {
					sentIds = [...observed.ids];
				}
			}

			let appliedRevision = row.appliedRevision;
			if (row.bodySealed && row.receivedRevision > appliedRevision) {
				const body = yield* openBody(row.outboundId, row.bodySealed);
				let primaryId = sentIds[0];
				let openedNow = false;
				if (!primaryId) {
					const opened = yield* params.adapter.perform({
						kind: "open",
						bindingId: row.bindingId,
						generation: params.adapter.generation,
						conversation: row.conversationId,
						cause: `${row.outboundId}:open`,
						placeholder: body.text || "…",
					});
					if (opened.kind === "sent") {
						sentIds = [...opened.ids];
						primaryId = sentIds[0];
						openedNow = primaryId !== undefined;
					}
				}
				if (openedNow) {
					appliedRevision = row.receivedRevision;
				} else if (primaryId) {
					const edit = params.adapter.perform({
						kind: row.closed ? "close" : "delta",
						bindingId: row.bindingId,
						generation: params.adapter.generation,
						conversation: row.conversationId,
						cause: `${row.outboundId}:${row.closed ? "close" : `delta:${row.receivedRevision}`}`,
						id: primaryId,
						body: {
							text: body.text,
							...(body.plan ? { plan: body.plan } : {}),
							...(body.step ? { step: body.step } : {}),
						},
					});
					yield* edit.pipe(
						Effect.catchIf(
							(error) => error instanceof CarrierFailure && error.code === "rejected",
							() => (row.closed ? postAgain(row, body.text) : Effect.void),
						),
					);
					appliedRevision = row.receivedRevision;
				}
			}

			yield* storage.transact((state) =>
				Effect.sync(() => {
					const cur = state.streams.get(row.outboundId);
					if (cur) {
						state.streams.set(row.outboundId, {
							...cur,
							sentIds,
							appliedRevision,
							updatedAt: now,
						});
					}
				}),
			);

			return {
				outboundId: row.outboundId,
				receivedRevision: row.receivedRevision,
				appliedRevision,
				closed: row.closed,
				platformMessageIds: sentIds,
			};
		});

	return {
		accept: (params) => inTurn(params.frame.outboundId, acceptFrame(params)),
		getStream,
		busy: (outboundId) => turns.has(outboundId),
		reconcileInterrupted: (params) => inTurn(params.outboundId, reconcile(params)),
	};
}
