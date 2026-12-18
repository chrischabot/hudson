import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	hexEncode,
	sha256,
	toOwnedBytes,
} from "@hudson/protocol/crypto";
import { openObject, sealObject } from "@hudson/protocol/hpke";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import { computeRetryDelayMs, type RetryPolicy } from "@hudson/shared/timing";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type {
	CarrierFailure,
	ChannelAdapterService,
	OutboundFileDescriptor,
	RenderedCardButton,
} from "./algebra.ts";
import { isOwnerRecipientInState } from "./contacts.ts";
import { findEarlierSend, withDuplicateWarning } from "./outbox-lookup.ts";
import { ChannelError, conversationKey, outboundDisclosure } from "./profiles.ts";
import {
	type ChannelStateSnapshot,
	type ChannelStorageService,
	identityKey,
	listenerReceiptKey,
	type OutboxLedgerRecord,
	type OutboxLedgerState,
	sentPlatformIdKey,
} from "./storage.ts";
import { incrementWhatsAppUsageInState, type WhatsAppWindowService } from "./whatsapp-window.ts";

export const OUTBOX_ABANDONMENT_MS = 24 * 60 * 60 * 1_000;
export const OUTBOX_SENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
export const OUTBOX_SENDING_LEASE_MS = 60_000;

const OUTBOX_RETRY_POLICY: RetryPolicy = {
	kind: "steps",
	steps: [30_000, 120_000, 600_000],
	jitter: "none",
	capMs: OUTBOX_ABANDONMENT_MS,
	maxAttempts: Number.MAX_SAFE_INTEGER,
};

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function outboxBodyAad(accountId: string, outboundId: string): Uint8Array<ArrayBuffer> {
	return canonicalBytes([accountId, "channel-reply", outboundId]);
}

interface OutboxPostRequest {
	readonly outboundId: string;
	readonly bindingId: string;
	readonly conversationId: string;
	readonly markdown: string;
	readonly fromThreadId?: string;
	readonly recipient?: string;
	readonly files?: readonly OutboundFileDescriptor[];
	readonly buttons?: readonly RenderedCardButton[];
	readonly replyTo?: string;
}

interface OutboxPostAck {
	readonly t: "ch.out.ack";
	readonly outboundId: string;
	readonly state: OutboxLedgerState;
	readonly platformMessageIds?: readonly string[];
}

export interface OutboxAbandonmentNotice {
	readonly outboundId: string;
	readonly bindingId: string;
	readonly conversationId: string;
	readonly fromThreadId?: string;
	readonly at: number;
}

interface OutboxFallbackDestination {
	readonly bindingId: string;
	readonly conversationId: string;
	readonly adapter: ChannelAdapterService;
}

interface OutboxRunOutcome {
	readonly outboundId: string;
	readonly state: OutboxLedgerState;
	readonly platformMessageIds?: readonly string[];
	readonly reconciled?: boolean;
	readonly resentWithWarning?: boolean;
	readonly inFlight?: boolean;
	readonly staleLease?: boolean;
	readonly rejected?: boolean;
	readonly nextAttemptAt?: number;
	readonly abandoned?: OutboxAbandonmentNotice;
	readonly deliveredBindingId?: string;
	readonly deliveredConversationId?: string;
}

interface OutboxRunOptions {
	readonly leaseOwner?: string;
	readonly leaseMs?: number;
}

interface SerializedOutboundFile {
	readonly filename: string;
	readonly mimeType: string;
	readonly sha256: string;
	readonly bytes: number;
	readonly dataBase64Url?: string;
}

interface SealedOutboxPayload {
	readonly markdown: string;
	readonly files?: readonly SerializedOutboundFile[];
	readonly buttons?: readonly RenderedCardButton[];
	readonly replyTo?: string;
}

function stripFileBytes(files: readonly OutboundFileDescriptor[]) {
	return files.map(({ data: _data, ...rest }) => rest);
}

function serializeOutboundFiles(
	files: readonly OutboundFileDescriptor[],
): readonly SerializedOutboundFile[] {
	return files.map(({ data, ...rest }) => ({
		...rest,
		...(data ? { dataBase64Url: base64UrlEncode(data) } : {}),
	}));
}

function deserializeOutboundFiles(
	files: readonly SerializedOutboundFile[] | undefined,
): readonly OutboundFileDescriptor[] {
	if (!files) return [];
	return files.map(({ dataBase64Url, ...rest }) => ({
		...rest,
		...(dataBase64Url ? { data: base64UrlDecode(dataBase64Url) } : {}),
	}));
}

interface ChannelOutboxPorts {
	readonly accountId: string;
	readonly ingressKey: Uint8Array<ArrayBuffer> | CryptoKey;
	readonly whatsappWindow?: WhatsAppWindowService;
	readonly resolveOwnerFallback?: (
		excludedBindingId: string,
	) => Effect.Effect<OutboxFallbackDestination | null, ChannelError>;
	readonly onAbandoned?: (notice: OutboxAbandonmentNotice) => Effect.Effect<void>;
	readonly onScheduled?: (outboundId: string, at: number) => Effect.Effect<void>;
}

export interface ChannelOutboxService {
	readonly post: (request: OutboxPostRequest) => Effect.Effect<OutboxPostAck, ChannelError>;
	readonly run: (
		outboundId: string,
		adapterFor: (bindingId: string) => Effect.Effect<ChannelAdapterService | undefined>,
		options?: OutboxRunOptions,
	) => Effect.Effect<OutboxRunOutcome, ChannelError>;
	readonly recordListenerReceipt: (params: {
		readonly outboundId: string;
		readonly bindingId: string;
		readonly conversationId: string;
		readonly outcome: "sent" | "failed" | "unknown";
		readonly platformId?: string;
	}) => Effect.Effect<void, ChannelError>;
	readonly pruneSent: () => Effect.Effect<number, ChannelError>;
	readonly getLedger: (
		outboundId: string,
	) => Effect.Effect<OutboxLedgerRecord | undefined, ChannelError>;
}

function recordSentInState(params: {
	readonly state: ChannelStateSnapshot;
	readonly row: OutboxLedgerRecord;
	readonly ids: readonly string[];
	readonly now: number;
	readonly deliveredBindingId?: string;
	readonly deliveredConversationId?: string;
	readonly waServicePhoneNumberId?: string;
}): Effect.Effect<void, ChannelError> {
	const { state, row, ids, now } = params;
	const bindingId = params.deliveredBindingId ?? row.deliveredBindingId ?? row.bindingId;
	const conversationId =
		params.deliveredConversationId ?? row.deliveredConversationId ?? row.conversationId;

	for (const id of ids) {
		const sKey = sentPlatformIdKey(bindingId, conversationId, id);
		const owner = state.sentPlatformIds.get(sKey);
		if (owner && owner !== row.outboundId) {
			return Effect.fail(
				new ChannelError({
					code: "idempotency_conflict",
					message: `Platform message ID ${id} already belongs to outbound ${owner}`,
				}),
			);
		}
		state.sentPlatformIds.set(sKey, row.outboundId);
	}

	const wasAlreadySent = row.state === "sent";
	state.outboxLedger.set(row.outboundId, {
		...row,
		state: "sent",
		platformMessageIds: ids,
		sentAt: now,
		lastError: null,
		nextAttemptAt: null,
		bodySealed: null,
		deliveredBindingId: bindingId,
		deliveredConversationId: conversationId,
		sendingLeaseOwner: null,
		sendingLeaseExpiresAt: null,
	});

	// invariant(AD-32): WhatsApp monthly confirmed service usage increments atomically with recordSent
	if (!wasAlreadySent && params.waServicePhoneNumberId) {
		incrementWhatsAppUsageInState(state, params.waServicePhoneNumberId, now);
	}

	if (bindingId !== "push") {
		const cKey = conversationKey(bindingId, conversationId);
		const legacy = state.conversations.get(conversationId);
		const identity = legacy && legacy.bindingId === bindingId ? conversationId : cKey;
		const prev = state.conversations.get(identity);
		state.conversations.set(identity, {
			conversationId: identity,
			bindingId,
			firstContactAt: prev?.firstContactAt ?? now,
			lastInboundAt: prev?.lastInboundAt ?? null,
			lastOutboundAt: Math.max(prev?.lastOutboundAt ?? 0, now),
			pinnedTargetKind: prev?.pinnedTargetKind ?? null,
			pinnedTargetId: prev?.pinnedTargetId ?? null,
			pinnedUntil: prev?.pinnedUntil ?? null,
			isDirect: prev?.isDirect ?? false,
		});
		const nativeIds = new Set<string>([conversationId, ...(row.recipient ? [row.recipient] : [])]);
		for (const nid of nativeIds) {
			const pKey = identityKey(bindingId, nid);
			const set = state.contactPaths.get(pKey) ?? new Set<string>();
			set.add(identity);
			state.contactPaths.set(pKey, set);
		}
	}

	return Effect.void;
}

export function makeChannelOutbox(
	storage: ChannelStorageService,
	ports: ChannelOutboxPorts,
): ChannelOutboxService {
	const instanceId = mintUuidv7Sync();
	let leaseSeq = 0;
	const post: ChannelOutboxService["post"] = (request) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const { fromThreadId, ...content } = request;
			const digestInput = content.files?.length
				? { ...content, files: stripFileBytes(content.files) }
				: content;
			const digest = hexEncode(sha256(canonicalBytes(digestInput)));

			const existing = yield* storage.read((state) =>
				Effect.succeed(state.outboxLedger.get(request.outboundId)),
			);
			if (existing) {
				if (
					existing.payloadDigest !== digest ||
					(existing.fromThreadId && fromThreadId && existing.fromThreadId !== fromThreadId)
				) {
					return yield* Effect.fail(
						new ChannelError({
							code: "idempotency_conflict",
							message: `Channel outbound ID ${request.outboundId} reused with different content`,
						}),
					);
				}
				return {
					t: "ch.out.ack",
					outboundId: request.outboundId,
					state: existing.state,
					...(existing.platformMessageIds
						? { platformMessageIds: existing.platformMessageIds }
						: {}),
				};
			}

			const bindingInfo = yield* storage.read((state) => {
				const binding = state.bindings.get(request.bindingId);
				if (binding?.status !== "active") {
					return Effect.fail(
						new ChannelError({
							code: "binding_inactive",
							message: `No active channel binding: ${request.bindingId}`,
						}),
					);
				}
				let markdown = request.markdown;
				const disclosure = fromThreadId ? outboundDisclosure(binding.platform) : undefined;
				if (disclosure && binding.profile.selfIdentify !== false) {
					const isTelegram = binding.platform === "telegram";
					const rawRecipient = request.recipient ?? request.conversationId;
					const address = isTelegram
						? (/^telegram:(-?\d+)(?::|$)/u.exec(rawRecipient)?.[1] ?? rawRecipient)
						: rawRecipient;
					const isOwner =
						isOwnerRecipientInState(state, request.bindingId, address) ||
						isOwnerRecipientInState(state, request.bindingId, rawRecipient);
					const hasPrevious = [...state.outboxLedger.values()].some(
						(l) =>
							l.bindingId === request.bindingId &&
							l.conversationId === request.conversationId &&
							l.fromThreadId !== null &&
							(l.state === "queued" || l.state === "sending" || l.state === "sent"),
					);
					if (!isOwner && (!isTelegram || !hasPrevious) && !markdown.includes(disclosure)) {
						markdown = markdown ? `${markdown}\n\n${disclosure}` : disclosure;
					}
				}
				return Effect.succeed({ binding, markdown });
			});

			const payload: SealedOutboxPayload = {
				markdown: bindingInfo.markdown,
				...(request.files?.length ? { files: serializeOutboundFiles(request.files) } : {}),
				...(request.buttons?.length ? { buttons: request.buttons } : {}),
				...(request.replyTo ? { replyTo: request.replyTo } : {}),
			};
			// invariant(N9): seal outbound body and persist canonical digest BEFORE any provider call
			const bodySealed = yield* sealObject({
				key: ports.ingressKey,
				aad: outboxBodyAad(ports.accountId, request.outboundId),
				plaintext: toOwnedBytes(utf8Encoder.encode(JSON.stringify(payload))),
			}).pipe(
				Effect.mapError(
					(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
				),
			);

			const ack = yield* storage.transact((state) =>
				Effect.gen(function* () {
					const race = state.outboxLedger.get(request.outboundId);
					if (race) {
						if (race.payloadDigest !== digest) {
							return yield* Effect.fail(
								new ChannelError({
									code: "idempotency_conflict",
									message: `Channel outbound ID ${request.outboundId} reused with different content`,
								}),
							);
						}
						return {
							t: "ch.out.ack" as const,
							outboundId: request.outboundId,
							state: race.state,
							...(race.platformMessageIds ? { platformMessageIds: race.platformMessageIds } : {}),
						};
					}
					state.outboxLedger.set(request.outboundId, {
						outboundId: request.outboundId,
						bindingId: request.bindingId,
						conversationId: request.conversationId,
						kind: "post",
						fromThreadId: fromThreadId ?? null,
						recipient: request.recipient ?? null,
						payloadDigest: digest,
						bodySealed,
						state: "queued",
						attempts: 0,
						attemptAt: null,
						nextAttemptAt: now,
						sentAt: null,
						lastError: null,
						platformMessageIds: null,
						waMode: null,
						waNumber: null,
						deliveredBindingId: null,
						deliveredConversationId: null,
						sendingLeaseOwner: null,
						sendingLeaseExpiresAt: null,
						createdAt: now,
					});
					return {
						t: "ch.out.ack" as const,
						outboundId: request.outboundId,
						state: "queued" as const,
					};
				}),
			);

			if (ports.onScheduled && (ack.state === "queued" || ack.state === "sending")) {
				yield* ports.onScheduled(request.outboundId, now);
			}

			return ack;
		});

	const run: ChannelOutboxService["run"] = (outboundId, adapterFor, options) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			leaseSeq += 1;
			const leaseOwner = options?.leaseOwner ?? `outbox_lease_${instanceId}_${leaseSeq}`;
			const leaseMs = options?.leaseMs ?? OUTBOX_SENDING_LEASE_MS;

			const claim = yield* storage.transact((state) =>
				Effect.gen(function* () {
					const existingNotice = state.deliveryErrors.get(outboundId);
					if (existingNotice) {
						return { kind: "abandoned_notice" as const, notice: existingNotice };
					}
					const row = state.outboxLedger.get(outboundId);
					if (!row) {
						return { kind: "missing" as const };
					}
					if (row.state === "sent") {
						return {
							kind: "already_sent" as const,
							ids: row.platformMessageIds ?? [],
						};
					}
					if (row.state === "abandoned") {
						return { kind: "already_abandoned" as const };
					}

					// invariant(N9): an active unexpired sending lease blocks concurrent runners from double-sending
					if (
						row.state === "sending" &&
						row.sendingLeaseExpiresAt !== null &&
						now < row.sendingLeaseExpiresAt
					) {
						return { kind: "in_flight" as const, leaseExpiresAt: row.sendingLeaseExpiresAt };
					}

					const binding = state.bindings.get(row.deliveredBindingId ?? row.bindingId);
					const listenerIdempotent =
						binding?.platform === "imessage" && binding.runtime === "listener";
					if (listenerIdempotent) {
						const receipt = state.listenerSendReceipts.get(
							listenerReceiptKey(row.outboundId, row.bindingId, row.conversationId),
						);
						if (receipt?.outcome === "sent" && receipt.platformId) {
							yield* recordSentInState({
								state,
								row,
								ids: [receipt.platformId],
								now,
							});
							return { kind: "already_sent" as const, ids: [receipt.platformId] };
						}
					}

					// invariant(N9): abandon undelivered outbox messages after 24 hours and emit durable notice
					if (now >= row.createdAt + OUTBOX_ABANDONMENT_MS) {
						state.outboxLedger.set(outboundId, {
							...row,
							state: "abandoned",
							nextAttemptAt: null,
							bodySealed: null,
							sendingLeaseOwner: null,
							sendingLeaseExpiresAt: null,
						});
						const notice: OutboxAbandonmentNotice = {
							outboundId,
							bindingId: row.bindingId,
							conversationId: row.conversationId,
							...(row.fromThreadId ? { fromThreadId: row.fromThreadId } : {}),
							at: now,
						};
						state.deliveryErrors.set(outboundId, {
							outboundId,
							bindingId: row.bindingId,
							conversationId: row.conversationId,
							fromThreadId: row.fromThreadId,
							createdAt: now,
						});
						return { kind: "abandoned_now" as const, notice };
					}

					if (row.nextAttemptAt !== null && now < row.nextAttemptAt) {
						return { kind: "future" as const, nextAttemptAt: row.nextAttemptAt };
					}

					const wasSending = row.state === "sending";
					const updated: OutboxLedgerRecord = {
						...row,
						state: "sending",
						attemptAt: now,
						attempts: row.attempts + 1,
						nextAttemptAt: null,
						sendingLeaseOwner: leaseOwner,
						sendingLeaseExpiresAt: now + leaseMs,
					};
					state.outboxLedger.set(outboundId, updated);
					return {
						kind: "send" as const,
						row: updated,
						wasSending,
						listenerIdempotent,
					};
				}),
			);

			if (claim.kind === "missing") {
				return yield* Effect.fail(
					new ChannelError({
						code: "invalid_argument",
						message: `Unknown outbox entry: ${outboundId}`,
					}),
				);
			}
			if (claim.kind === "already_sent") {
				return { outboundId, state: "sent", platformMessageIds: claim.ids };
			}
			if (claim.kind === "already_abandoned") {
				return { outboundId, state: "abandoned" };
			}
			if (claim.kind === "in_flight") {
				return {
					outboundId,
					state: "sending",
					inFlight: true,
					nextAttemptAt: claim.leaseExpiresAt,
				};
			}
			if (claim.kind === "future") {
				if (ports.onScheduled) yield* ports.onScheduled(outboundId, claim.nextAttemptAt);
				return { outboundId, state: "queued", nextAttemptAt: claim.nextAttemptAt };
			}
			if (claim.kind === "abandoned_notice" || claim.kind === "abandoned_now") {
				const notice: OutboxAbandonmentNotice =
					claim.kind === "abandoned_now"
						? claim.notice
						: {
								outboundId: claim.notice.outboundId,
								bindingId: claim.notice.bindingId,
								conversationId: claim.notice.conversationId,
								...(claim.notice.fromThreadId ? { fromThreadId: claim.notice.fromThreadId } : {}),
								at: claim.notice.createdAt,
							};
				if (ports.onAbandoned) yield* ports.onAbandoned(notice);
				yield* storage.transact((state) =>
					Effect.sync(() => {
						state.deliveryErrors.delete(outboundId);
					}),
				);
				return { outboundId, state: "abandoned", abandoned: notice };
			}

			const { row, wasSending, listenerIdempotent } = claim;
			if (!row.bodySealed) {
				return yield* Effect.fail(
					new ChannelError({
						code: "storage_failed",
						message: `Outbox entry ${outboundId} missing sealed body`,
					}),
				);
			}
			const plainBytes = yield* openObject({
				key: ports.ingressKey,
				aad: outboxBodyAad(ports.accountId, outboundId),
				sealed: row.bodySealed,
			}).pipe(
				Effect.mapError(
					(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
				),
			);
			const payload = JSON.parse(utf8Decoder.decode(plainBytes)) as SealedOutboxPayload;
			plainBytes.fill(0);

			let targetBindingId = row.deliveredBindingId ?? row.bindingId;
			let targetConversationId = row.deliveredConversationId ?? row.conversationId;
			let targetAdapter = yield* adapterFor(targetBindingId);
			let waTemplate: { readonly name: string; readonly language: string } | undefined;
			let waServicePhoneNumberId: string | undefined;

			if (ports.whatsappWindow) {
				const decision = yield* ports.whatsappWindow.decide(row.bindingId, row.conversationId);
				if (decision.kind === "service") {
					waServicePhoneNumberId = decision.phoneNumberId;
					yield* storage.transact((state) =>
						Effect.sync(() => {
							const cur = state.outboxLedger.get(outboundId);
							if (cur && cur.state === "sending" && cur.sendingLeaseOwner === leaseOwner) {
								state.outboxLedger.set(outboundId, {
									...cur,
									waMode: "service",
									waNumber: decision.phoneNumberId,
								});
							}
						}),
					);
				} else if (decision.kind === "template") {
					waTemplate = { name: decision.name, language: decision.language };
					yield* storage.transact((state) =>
						Effect.sync(() => {
							const cur = state.outboxLedger.get(outboundId);
							if (cur && cur.state === "sending" && cur.sendingLeaseOwner === leaseOwner) {
								state.outboxLedger.set(outboundId, {
									...cur,
									waMode: "template",
									waNumber: decision.phoneNumberId,
								});
							}
						}),
					);
				} else if (decision.kind === "fallthrough") {
					const fallback = ports.resolveOwnerFallback
						? yield* ports.resolveOwnerFallback(row.bindingId)
						: null;
					if (!fallback) {
						return yield* Effect.fail(
							new ChannelError({
								code: "destination_unavailable",
								message:
									"WhatsApp 24h window expired and no owner fallback destination is available",
								platform: "whatsapp",
							}),
						);
					}
					targetBindingId = fallback.bindingId;
					targetConversationId = fallback.conversationId;
					targetAdapter = fallback.adapter;
					yield* storage.transact((state) =>
						Effect.sync(() => {
							const cur = state.outboxLedger.get(outboundId);
							if (cur && cur.state === "sending" && cur.sendingLeaseOwner === leaseOwner) {
								state.outboxLedger.set(outboundId, {
									...cur,
									waMode: "fallthrough",
									waNumber: decision.phoneNumberId,
									deliveredBindingId: targetBindingId,
									deliveredConversationId: targetConversationId,
								});
							}
						}),
					);
				}
			}

			if (!targetAdapter) {
				return yield* Effect.fail(
					new ChannelError({
						code: "destination_unavailable",
						message: `No active adapter for binding ${targetBindingId}`,
					}),
				);
			}

			let markdownToSend = payload.markdown;
			let resentWithWarning = false;
			let unread: CarrierFailure | undefined;

			// invariant(N9): on crash-in-sending recovery, reconcile carrier receipt before resending; non-idempotent resend adds "(may be a duplicate)"
			if (wasSending && !listenerIdempotent) {
				const lookup = yield* Effect.result(
					findEarlierSend(targetAdapter, {
						bindingId: targetBindingId,
						conversation: targetConversationId,
						cause: outboundId,
						sinceMs: row.createdAt,
						markdown: payload.markdown,
					}),
				);
				if (lookup._tag === "Failure") unread = lookup.failure;
				const observed = lookup._tag === "Success" ? lookup.success : { kind: "unknown" as const };

				if (observed.kind === "confirmed_sent" && observed.ids.length > 0) {
					const reconcileCommit = yield* storage.transact((state) =>
						Effect.gen(function* () {
							const currentRow = state.outboxLedger.get(outboundId);
							// invariant(N9): fence transitions out of sending by sendingLeaseOwner so stale runners cannot clobber successor leases
							if (currentRow?.state !== "sending" || currentRow.sendingLeaseOwner !== leaseOwner) {
								return {
									kind: "stale" as const,
									state: currentRow?.state ?? ("abandoned" as OutboxLedgerState),
								};
							}
							const unowned = observed.ids.filter((cand) => {
								const existingOwner = state.sentPlatformIds.get(
									sentPlatformIdKey(targetBindingId, targetConversationId, cand),
								);
								return !existingOwner || existingOwner === outboundId;
							});
							if (unowned.length === 0) return { kind: "none" as const };
							yield* recordSentInState({
								state,
								row: currentRow,
								ids: unowned,
								now,
								deliveredBindingId: targetBindingId,
								deliveredConversationId: targetConversationId,
								...(waServicePhoneNumberId ? { waServicePhoneNumberId } : {}),
							});
							return { kind: "sent" as const, ids: unowned };
						}),
					);
					if (reconcileCommit.kind === "stale") {
						return { outboundId, state: reconcileCommit.state, staleLease: true };
					}
					if (reconcileCommit.kind === "sent") {
						return {
							outboundId,
							state: "sent",
							platformMessageIds: reconcileCommit.ids,
							reconciled: true,
							deliveredBindingId: targetBindingId,
							deliveredConversationId: targetConversationId,
						};
					}
				}

				if (observed.kind !== "confirmed_unsent") {
					markdownToSend = withDuplicateWarning(payload.markdown);
					resentWithWarning = true;
				}
			}

			const sendEffect = waTemplate
				? targetAdapter.perform({
						kind: "template",
						bindingId: targetBindingId,
						generation: targetAdapter.generation,
						conversation: targetConversationId,
						cause: outboundId,
						outboundId,
						name: waTemplate.name,
						language: waTemplate.language,
						markdown: markdownToSend,
					})
				: targetAdapter.perform({
						kind: "post",
						bindingId: targetBindingId,
						generation: targetAdapter.generation,
						conversation: targetConversationId,
						cause: outboundId,
						markdown: markdownToSend,
						files: deserializeOutboundFiles(payload.files),
						...(payload.buttons?.length ? { buttons: payload.buttons } : {}),
						...(payload.replyTo ? { replyTo: payload.replyTo } : {}),
					});

			const sendResult = yield* Effect.result(unread ? Effect.fail(unread) : sendEffect);
			const afterNow = yield* Clock.currentTimeMillis;

			if (sendResult._tag === "Success") {
				const ids = sendResult.success.kind === "sent" ? sendResult.success.ids : [];
				if (ids.length === 0) {
					return yield* Effect.fail(
						new ChannelError({
							code: "carrier_ambiguous",
							message: "Carrier returned no message receipt IDs",
							platform: targetAdapter.platform,
						}),
					);
				}
				const sentCommit = yield* storage.transact((state) =>
					Effect.gen(function* () {
						const currentRow = state.outboxLedger.get(outboundId);
						// invariant(N9): fence recordSent by sendingLeaseOwner so a superseded runner silently no-ops
						if (currentRow?.state !== "sending" || currentRow.sendingLeaseOwner !== leaseOwner) {
							return {
								stale: true as const,
								state: currentRow?.state ?? ("abandoned" as OutboxLedgerState),
							};
						}
						yield* recordSentInState({
							state,
							row: currentRow,
							ids,
							now: afterNow,
							deliveredBindingId: targetBindingId,
							deliveredConversationId: targetConversationId,
							...(waServicePhoneNumberId ? { waServicePhoneNumberId } : {}),
						});
						return { stale: false as const, state: "sent" as const };
					}),
				);
				if (sentCommit.stale) {
					return { outboundId, state: sentCommit.state, staleLease: true };
				}
				return {
					outboundId,
					state: "sent",
					platformMessageIds: ids,
					resentWithWarning,
					deliveredBindingId: targetBindingId,
					deliveredConversationId: targetConversationId,
				};
			}

			const failure: CarrierFailure = sendResult.failure;
			// invariant(N9): definite carrier rejection (4xx) is terminal; abandon immediately without retry or duplicate warning
			if (failure.code === "rejected") {
				const notice: OutboxAbandonmentNotice = {
					outboundId,
					bindingId: row.bindingId,
					conversationId: row.conversationId,
					...(row.fromThreadId ? { fromThreadId: row.fromThreadId } : {}),
					at: afterNow,
				};
				const abandonCommit = yield* storage.transact((state) =>
					Effect.sync(() => {
						const current = state.outboxLedger.get(outboundId);
						// invariant(N9): fence recordAbandoned by sendingLeaseOwner so a stale runner never abandons a successor's send or fires onAbandoned
						if (current?.state !== "sending" || current.sendingLeaseOwner !== leaseOwner) {
							return {
								stale: true as const,
								state: current?.state ?? ("abandoned" as OutboxLedgerState),
							};
						}
						state.outboxLedger.set(outboundId, {
							...current,
							state: "abandoned",
							nextAttemptAt: null,
							bodySealed: null,
							lastError: failure.code,
							sendingLeaseOwner: null,
							sendingLeaseExpiresAt: null,
						});
						state.deliveryErrors.set(outboundId, {
							outboundId,
							bindingId: row.bindingId,
							conversationId: row.conversationId,
							fromThreadId: row.fromThreadId,
							createdAt: afterNow,
						});
						return { stale: false as const, state: "abandoned" as const };
					}),
				);
				if (abandonCommit.stale) {
					return { outboundId, state: abandonCommit.state, staleLease: true };
				}
				if (ports.onAbandoned) yield* ports.onAbandoned(notice);
				yield* storage.transact((state) =>
					Effect.sync(() => {
						state.deliveryErrors.delete(outboundId);
					}),
				);
				return {
					outboundId,
					state: "abandoned",
					rejected: true,
					abandoned: notice,
				};
			}

			const retryAfterMs = failure.code === "throttled" ? failure.retryAfterMs : undefined;
			const computedDelay =
				retryAfterMs !== undefined
					? retryAfterMs
					: (computeRetryDelayMs(OUTBOX_RETRY_POLICY, { attempt: row.attempts }) ?? 600_000);
			const nextDue = Math.min(row.createdAt + OUTBOX_ABANDONMENT_MS, afterNow + computedDelay);
			// invariant(N9): a definite retryable failure after an uncertain attempt keeps the row in sending so the next attempt still reconciles or warns
			const nextState: OutboxLedgerState =
				!wasSending && (failure.code === "throttled" || failure.code === "unavailable")
					? "queued"
					: "sending";

			const retryCommit = yield* storage.transact((state) =>
				Effect.sync(() => {
					const current = state.outboxLedger.get(outboundId);
					// invariant(N9): fence recordRetry by sendingLeaseOwner so a stale runner never overwrites a successor lease
					if (current?.state !== "sending" || current.sendingLeaseOwner !== leaseOwner) {
						return {
							stale: true as const,
							state: current?.state ?? ("abandoned" as OutboxLedgerState),
						};
					}
					state.outboxLedger.set(outboundId, {
						...current,
						state: nextState,
						nextAttemptAt: nextDue,
						lastError: failure.code,
						sendingLeaseOwner: null,
						sendingLeaseExpiresAt: null,
					});
					return { stale: false as const, state: nextState };
				}),
			);
			if (retryCommit.stale) {
				return { outboundId, state: retryCommit.state, staleLease: true };
			}

			if (ports.onScheduled) yield* ports.onScheduled(outboundId, nextDue);

			return {
				outboundId,
				state: nextState,
				nextAttemptAt: nextDue,
			};
		});

	const recordListenerReceipt: ChannelOutboxService["recordListenerReceipt"] = (params) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			yield* storage.transact((state) =>
				Effect.sync(() => {
					state.listenerSendReceipts.set(
						listenerReceiptKey(params.outboundId, params.bindingId, params.conversationId),
						{
							outboundId: params.outboundId,
							bindingId: params.bindingId,
							conversationId: params.conversationId,
							outcome: params.outcome,
							platformId: params.platformId ?? null,
							updatedAt: now,
						},
					);
				}),
			);
		});

	const pruneSent: ChannelOutboxService["pruneSent"] = () =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const cutoff = now - OUTBOX_SENT_RETENTION_MS;
			return yield* storage.transact((state) =>
				Effect.sync(() => {
					let pruned = 0;
					for (const [id, row] of state.outboxLedger) {
						if (row.state === "sent" && row.sentAt !== null && row.sentAt <= cutoff) {
							state.outboxLedger.delete(id);
							for (const [sKey, owner] of state.sentPlatformIds) {
								if (owner === id) state.sentPlatformIds.delete(sKey);
							}
							pruned += 1;
						}
					}
					return pruned;
				}),
			);
		});

	const getLedger: ChannelOutboxService["getLedger"] = (outboundId) =>
		storage.read((state) => Effect.succeed(state.outboxLedger.get(outboundId)));

	return {
		post,
		run,
		recordListenerReceipt,
		pruneSent,
		getLedger,
	};
}
