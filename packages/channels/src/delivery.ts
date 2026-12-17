import { localSourceRequest, localSources, normaliseDelivery } from "@hudson/events/sources";
import {
	decodeCbor,
	encodeCbor,
	encodeEventDraftEffect,
	openInboundPayloadEffect,
	sealInboundPayloadEffect,
} from "@hudson/events/wire";
import { canonicalBytes } from "@hudson/protocol/canonical";
import { base64UrlDecode, derivedKey } from "@hudson/protocol/crypto";
import { ExecutiveAnswer } from "@hudson/protocol/decisions-executive";
import { openObject, sealObject } from "@hudson/protocol/hpke";
import {
	type EventId,
	EventId as EventIdSchema,
	type EventSourceId,
	EventSourceId as EventSourceIdSchema,
} from "@hudson/protocol/ids";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { ForwardedText, GatewayMessage, ReplyContext } from "./algebra.ts";
import {
	claimLinkInState,
	countStrangerInState,
	extractLinkCodeFromMessage,
	hashLinkCode,
	isExplicitLinkAttempt,
	resolvePrincipalInState,
	rotateAliasInState,
} from "./contacts.ts";
import { carrierMessageId } from "./plain-message.ts";
import {
	ChannelError,
	type ChannelPlatform,
	type ChannelProfile,
	channelProfile,
	conversationKey,
	encodeUlidAt,
	profileContext,
} from "./profiles.ts";
import {
	type BurstRecord,
	type BusyMode,
	type ChannelStateSnapshot,
	type ChannelStorageService,
	type ChannelTarget,
	type IntakeReplyRecord,
	identityKey,
	type MoveRecord,
	makeInMemoryChannelStorage,
	type RouteMatchKind,
	routeKey,
} from "./storage.ts";

export const PIN_LIFETIME_MS = 12 * 60 * 60 * 1_000;
export const COLLECT_QUIET_MS = 600;
export const COLLECT_MAX_WINDOW_MS = 8_000;
export const COLLECT_MAX_PARTS = 20;
const OFFLINE_HOLD_NOTICE_MS = 120_000;
const BURST_REOFFER_INTERVAL_MS = 30_000;

const FLAT_COLLECT_PLATFORMS = new Set<string>(["telegram", "whatsapp", "imessage"]);

const AccessLevelSchema = Schema.Literals(["sealed", "workspace", "desktop", "full"]);
type AccessLevel = Schema.Schema.Type<typeof AccessLevelSchema>;

type ChannelCommand =
	| { readonly kind: "stop" }
	| { readonly kind: "halt"; readonly set: boolean }
	| { readonly kind: "project"; readonly pause: boolean }
	| { readonly kind: "access"; readonly level: AccessLevel };

interface ParsedOwnerCommand {
	readonly project?: string;
	readonly command: ChannelCommand;
}

export function parseOwnerChannelCommand(text: string): ParsedOwnerCommand | undefined {
	const tokens = /^\/(stop|pause|resume|access)(?:\s+([^\n]+?))?$/iu.exec(text.trim());
	if (!tokens) return undefined;
	const verb = tokens[1]?.toLowerCase();
	const value = tokens[2]?.trim();
	if (verb === "stop" && !value) return { command: { kind: "stop" } };
	if (value?.toLowerCase() === "all" && (verb === "stop" || verb === "resume")) {
		return { command: { kind: "halt", set: verb === "stop" } };
	}
	if (value && (verb === "pause" || verb === "resume")) {
		return { project: value, command: { kind: "project", pause: verb === "pause" } };
	}
	if (verb === "access" && value) {
		const lower = value.toLowerCase();
		if (lower === "sealed" || lower === "workspace" || lower === "desktop" || lower === "full") {
			return { command: { kind: "access", level: lower } };
		}
	}
	return undefined;
}

interface RoutingDecision {
	readonly target: ChannelTarget;
	readonly eventsOnly: boolean;
	readonly observeAmbient: boolean;
	readonly busyMode: BusyMode;
	readonly matchedBy: "conversation" | "pin" | "channel" | "binding" | "chief_default";
}

function resolveChannelRouteInState(
	state: Readonly<ChannelStateSnapshot>,
	bindingId: string,
	conversationId: string,
	channelId: string,
	now: number,
): RoutingDecision {
	// invariant(AD-32): routing precedence is specific conversation -> unexpired 12-hour pin -> channel -> binding -> Chief
	const convRoute = state.routes.get(routeKey(bindingId, "conversation", conversationId));
	const channelRoute = state.routes.get(routeKey(bindingId, "channel", channelId));
	const bindingRoute =
		state.routes.get(routeKey(bindingId, "binding", "*")) ??
		state.routes.get(routeKey(bindingId, "binding", bindingId));

	const toDecision = (
		row: NonNullable<typeof convRoute>,
		matchedBy: RoutingDecision["matchedBy"],
	): RoutingDecision => {
		const target: ChannelTarget =
			row.targetKind === "chief" || (row.targetKind === "events_only" && row.targetId === null)
				? { kind: "chief" }
				: { kind: "manager", projectId: row.targetId ?? "" };
		const eventsOnly = row.targetKind === "events_only";
		return {
			target,
			eventsOnly,
			observeAmbient: eventsOnly || row.observeAmbient,
			busyMode: row.busyMode,
			matchedBy,
		};
	};

	if (convRoute) return toDecision(convRoute, "conversation");

	const scopedConv = state.conversations.get(conversationKey(bindingId, conversationId));
	const legacyConv = state.conversations.get(conversationId);
	const conv = scopedConv ?? (legacyConv?.bindingId === bindingId ? legacyConv : undefined);
	if (conv?.pinnedTargetKind && conv.pinnedUntil !== null && conv.pinnedUntil > now) {
		const fallbackRow = channelRoute ?? bindingRoute;
		const target: ChannelTarget =
			conv.pinnedTargetKind === "manager" && conv.pinnedTargetId
				? { kind: "manager", projectId: conv.pinnedTargetId }
				: { kind: "chief" };
		return {
			target,
			eventsOnly: false,
			observeAmbient: fallbackRow?.observeAmbient ?? false,
			busyMode: fallbackRow?.busyMode ?? "followUp",
			matchedBy: "pin",
		};
	}

	if (channelRoute) return toDecision(channelRoute, "channel");
	if (bindingRoute) return toDecision(bindingRoute, "binding");

	return {
		target: { kind: "chief" },
		eventsOnly: false,
		observeAmbient: false,
		busyMode: "followUp",
		matchedBy: "chief_default",
	};
}

function touchConversationInState(params: {
	readonly state: ChannelStateSnapshot;
	readonly bindingId: string;
	readonly conversationId: string;
	readonly now: number;
	readonly pin?: ChannelTarget;
	readonly recipient?: string | null;
	readonly direct: boolean;
}): void {
	const { state, bindingId, conversationId, now, pin, recipient, direct } = params;
	const key = conversationKey(bindingId, conversationId);
	const legacy = state.conversations.get(conversationId);
	const identity = legacy && legacy.bindingId === bindingId ? conversationId : key;
	const prev = state.conversations.get(identity);
	const extendedPinUntil =
		prev?.pinnedUntil !== null && prev?.pinnedUntil !== undefined && prev.pinnedUntil > now
			? now + PIN_LIFETIME_MS
			: (prev?.pinnedUntil ?? null);
	state.conversations.set(identity, {
		conversationId: identity,
		bindingId,
		firstContactAt: prev?.firstContactAt ?? now,
		lastInboundAt: Math.max(prev?.lastInboundAt ?? 0, now),
		lastOutboundAt: prev?.lastOutboundAt ?? null,
		pinnedTargetKind: pin ? pin.kind : (prev?.pinnedTargetKind ?? null),
		pinnedTargetId: pin
			? pin.kind === "manager"
				? pin.projectId
				: null
			: (prev?.pinnedTargetId ?? null),
		pinnedUntil: pin ? now + PIN_LIFETIME_MS : extendedPinUntil,
		isDirect: direct,
	});
	const nativeIds = new Set<string>([conversationId, ...(recipient ? [recipient] : [])]);
	for (const nativeId of nativeIds) {
		const pathKey = identityKey(bindingId, nativeId);
		const set = state.contactPaths.get(pathKey) ?? new Set<string>();
		set.add(identity);
		state.contactPaths.set(pathKey, set);
	}
}

export interface StagedAttachmentRef {
	readonly attachmentId: string;
	readonly kind: "image" | "audio" | "voice" | "video" | "file";
	readonly mimeType: string;
	readonly name?: string;
	readonly bytes: number;
	readonly r2Key: string;
	readonly sha256: string;
	readonly transcript?: { readonly pending: true };
}

interface SealedBurstPartPayload {
	readonly executive?: ExecutiveAnswer;
	readonly text: string;
	readonly senderId?: string;
	readonly paired?: {
		readonly account: string;
		readonly adapter: string;
		readonly senderId: string;
	};
	readonly attachments: readonly StagedAttachmentRef[];
	readonly forwarded?: readonly ForwardedText[];
	readonly command?: ChannelCommand;
	readonly replyTo?: ReplyContext;
}

interface ChannelOfferFrame {
	readonly t: "ch.in";
	readonly message: {
		readonly burstId: string;
		readonly bindingId: string;
		readonly platform: ChannelPlatform;
		readonly conversationId: string;
		readonly target: ChannelTarget;
		readonly epoch: number;
		readonly busyMode: BusyMode;
		readonly receivedAt: number;
		readonly profile: ChannelProfile;
		readonly platformMessageIds: readonly string[];
		readonly sealedParts: readonly Uint8Array<ArrayBuffer>[];
	};
}

export interface OpenedChannelOffer {
	readonly executive?: ExecutiveAnswer;
	readonly burstId: string;
	readonly bindingId: string;
	readonly platform: ChannelPlatform;
	readonly conversationId: string;
	readonly target: ChannelTarget;
	readonly epoch: number;
	readonly busyMode: BusyMode;
	readonly receivedAt: number;
	readonly profile: ChannelProfile;
	readonly platformMessageIds: readonly string[];
	readonly principal: {
		readonly kind: "owner" | "third_party";
		readonly assurance: "channel";
	};
	readonly pairedOwner?: {
		readonly account: string;
		readonly adapter: string;
		readonly senderId: string;
	};
	readonly senderId?: string;
	readonly command?: ChannelCommand;
	readonly text: string;
	readonly parts?: readonly string[];
	readonly attachments: readonly StagedAttachmentRef[];
	readonly attachmentParts: readonly number[];
	readonly replyTo?: ReplyContext;
	readonly replies?: readonly ReplyContext[];
	readonly forwarded?: readonly (ForwardedText & { readonly index: number })[];
}

interface ChannelOfferAck {
	readonly t: "ch.in.ack";
	readonly burstId: string;
	readonly state: "delivered" | "consumed" | "failed";
	readonly submissionId?: string;
}

export function decodeChannelOfferControl(value: {
	readonly t: "ch.in";
	readonly offer: string;
}): Uint8Array<ArrayBuffer> {
	return base64UrlDecode(value.offer);
}

export function readChannelOffer(
	bytes: Uint8Array,
): Effect.Effect<ChannelOfferFrame, ChannelError> {
	return Effect.try({
		try: () => {
			const frame = decodeCbor(bytes) as ChannelOfferFrame;
			if (
				frame?.t !== "ch.in" ||
				!frame.message ||
				!Array.isArray(frame.message.platformMessageIds) ||
				!Array.isArray(frame.message.sealedParts) ||
				frame.message.sealedParts.length === 0 ||
				frame.message.sealedParts.length > COLLECT_MAX_PARTS ||
				frame.message.sealedParts.length !== frame.message.platformMessageIds.length
			) {
				throw new Error("Channel offer frame is malformed or part count mismatches");
			}
			return frame;
		},
		catch: (error) =>
			new ChannelError({
				code: "invalid_packet",
				message: error instanceof Error ? error.message : "Invalid channel offer CBOR",
			}),
	});
}

export function openChannelOffer(params: {
	readonly bytes: Uint8Array;
	readonly accountId: string;
	readonly resolveInboundKey: (
		epoch: number,
	) => Effect.Effect<CryptoKeyPair | CryptoKey | Uint8Array, ChannelError>;
}): Effect.Effect<OpenedChannelOffer, ChannelError> {
	return Effect.gen(function* () {
		const { message } = yield* readChannelOffer(params.bytes);
		const parts: SealedBurstPartPayload[] = [];
		for (const box of message.sealedParts) {
			const header = decodeCbor(box) as { readonly epoch?: number };
			if (typeof header?.epoch !== "number" || !Number.isSafeInteger(header.epoch)) {
				return yield* Effect.fail(
					new ChannelError({
						code: "invalid_packet",
						message: "Sealed channel part missing epoch",
					}),
				);
			}
			const key = yield* params.resolveInboundKey(header.epoch);
			const openedBytes = yield* openInboundPayloadEffect({
				recipientKey: key,
				context: { accountId: params.accountId, sourceId: message.bindingId },
				sealed: box,
			}).pipe(
				Effect.mapError(
					(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
				),
			);
			parts.push(decodeCbor(openedBytes) as SealedBurstPartPayload);
		}

		const senderIds = new Set(
			parts.map((p) => p.senderId).filter((id): id is string => typeof id === "string"),
		);
		if (senderIds.size > 1) {
			return yield* Effect.fail(
				new ChannelError({
					code: "invalid_packet",
					message: "Channel burst has multiple verified senders",
				}),
			);
		}
		const senderId = senderIds.values().next().value;
		const pairedOwner =
			senderId &&
			parts.every(
				(p) =>
					p.senderId === senderId &&
					p.paired?.senderId === senderId &&
					p.paired.account === params.accountId &&
					p.paired.adapter === message.platform,
			)
				? parts[0]?.paired
				: undefined;

		const rawAnswer = parts.find((p) => p.executive !== undefined)?.executive;
		const answer = rawAnswer
			? Schema.decodeUnknownOption(ExecutiveAnswer)(rawAnswer, { onExcessProperty: "error" })
			: undefined;
		if (
			answer &&
			(answer._tag === "None" ||
				!pairedOwner ||
				(message.target.kind === "chief" ? params.accountId : message.target.projectId) !==
					answer.value.scope)
		)
			return yield* new ChannelError({
				code: "unauthorized",
				message: "The answer is outside its paired owner room.",
			});
		const commands = parts.flatMap((p) => (p.command ? [p.command] : []));
		if (
			commands.length > 0 &&
			(!pairedOwner || parts.length !== 1 || parts[0]?.attachments.length !== 0)
		) {
			return yield* Effect.fail(
				new ChannelError({
					code: "unauthorized",
					message: "Channel command lacks an isolated, paired owner delivery",
				}),
			);
		}

		const command = commands[0];
		const texts = parts.map((p) => p.text);
		const replies = parts.flatMap((p) => (p.replyTo ? [p.replyTo] : []));
		const replyTo = replies[0];
		const forwarded = parts.flatMap((p, index) =>
			(p.forwarded ?? []).map((source) => ({ ...source, index })),
		);

		return {
			burstId: message.burstId,
			...(answer ? { executive: answer.value } : {}),
			bindingId: message.bindingId,
			platform: message.platform,
			conversationId: message.conversationId,
			target: message.target,
			epoch: message.epoch,
			busyMode: message.busyMode,
			receivedAt: message.receivedAt,
			profile: message.profile,
			platformMessageIds: message.platformMessageIds,
			principal: {
				kind: pairedOwner ? "owner" : "third_party",
				assurance: "channel",
			},
			...(pairedOwner ? { pairedOwner } : {}),
			...(senderId ? { senderId } : {}),
			...(command ? { command } : {}),
			text: texts.join("\n"),
			...(parts.length > 1 ? { parts: texts } : {}),
			attachments: parts.flatMap((p) => p.attachments),
			attachmentParts: parts.flatMap((p, idx) => p.attachments.map(() => idx)),
			...(replyTo ? { replyTo, replies } : {}),
			...(forwarded.length > 0 ? { forwarded } : {}),
		};
	});
}

export type IntakeOutcome =
	| { readonly kind: "duplicate"; readonly priorKind: string; readonly ref: string | null }
	| { readonly kind: "reply"; readonly outboundId: string; readonly markdown: string }
	| { readonly kind: "ambient"; readonly eventKey: string; readonly targetId: string }
	| {
			readonly kind: "burst";
			readonly burstId: string;
			readonly dueAt: number;
			readonly parts: number;
	  }
	| {
			readonly kind: "hold";
			readonly burstId: string;
			readonly dueAt: number;
			readonly parts: number;
	  }
	| { readonly kind: "counted" };

export interface ChannelDeliveryPorts {
	readonly accountId: string;
	readonly ingressKey?: Uint8Array<ArrayBuffer> | CryptoKey;
	readonly inboundPublicKey: (
		target?: ChannelTarget,
	) => Effect.Effect<
		{ readonly key: CryptoKey | Uint8Array; readonly epoch: number },
		ChannelError
	>;
	readonly hostFor: (target: ChannelTarget) => Effect.Effect<string | null, ChannelError>;
	readonly managerNamed: (name: string) => Effect.Effect<string | null, ChannelError>;
	readonly copyAttachments?: (
		bindingId: string,
		message: GatewayMessage,
	) => Effect.Effect<readonly StagedAttachmentRef[], ChannelError>;
	readonly onScheduledJob?: (job: {
		readonly kind: "channel_burst" | "channel_hold" | "channel_reply" | "channel_ambient";
		readonly ref: string;
		readonly dueAt: number;
	}) => Effect.Effect<void>;
}

export interface ChannelDeliveryService {
	readonly setRoute: (params: {
		readonly bindingId: string;
		readonly matchKind: RouteMatchKind;
		readonly matchValue: string;
		readonly targetKind: "chief" | "manager" | "events_only";
		readonly targetId?: string | null;
		readonly busyMode?: BusyMode;
		readonly observeAmbient?: boolean;
	}) => Effect.Effect<void, ChannelError>;
	readonly setHostConnected: (
		hostId: string,
		connected: boolean,
	) => Effect.Effect<void, ChannelError>;
	readonly setHomeMoveState: (params: {
		readonly targetKey: string;
		readonly hostId: string;
		readonly epoch: number;
		readonly state: "moving" | "settled";
	}) => Effect.Effect<void, ChannelError>;
	readonly receive: (
		bindingId: string,
		message: GatewayMessage,
		executive?: ExecutiveAnswer,
	) => Effect.Effect<IntakeOutcome, ChannelError>;
	readonly offerBurst: (
		burstId: string,
		deliver: (
			hostId: string,
			offerBytes: Uint8Array<ArrayBuffer>,
		) => Effect.Effect<void, ChannelError>,
	) => Effect.Effect<{ readonly offered: boolean; readonly rescheduleAt?: number }, ChannelError>;
	readonly acknowledgeBurst: (params: {
		readonly hostId: string;
		readonly burstId: string;
		readonly state: "delivered" | "consumed" | "failed";
	}) => Effect.Effect<void, ChannelError>;
	readonly pendingIntakeReplies: () => Effect.Effect<readonly IntakeReplyRecord[], ChannelError>;
	readonly markIntakeReplySent: (outboundId: string) => Effect.Effect<boolean, ChannelError>;
}

export function normalizeMoveTargetKey(targetKey: string): string {
	const trimmed = targetKey.trim();
	if (trimmed.length === 0 || trimmed === "account" || trimmed === "chief") {
		return "account";
	}
	if (trimmed.startsWith("project:")) {
		return trimmed;
	}
	return `project:${trimmed}`;
}

export function lookupMoveState(
	moves: ReadonlyMap<string, MoveRecord>,
	targetKey: string,
): MoveRecord | undefined {
	const canonical = normalizeMoveTargetKey(targetKey);
	const direct = moves.get(canonical);
	if (direct) return direct;
	if (canonical.startsWith("project:")) {
		return moves.get(canonical.slice("project:".length));
	}
	return moves.get(targetKey);
}

export function makeChannelDelivery(
	storage: ChannelStorageService,
	ports: ChannelDeliveryPorts,
): ChannelDeliveryService {
	const setRoute: ChannelDeliveryService["setRoute"] = (params) =>
		storage.transact((state) =>
			Effect.sync(() => {
				state.routes.set(routeKey(params.bindingId, params.matchKind, params.matchValue), {
					bindingId: params.bindingId,
					matchKind: params.matchKind,
					matchValue: params.matchValue,
					targetKind: params.targetKind,
					targetId: params.targetId ?? null,
					busyMode: params.busyMode ?? "followUp",
					observeAmbient: params.observeAmbient ?? false,
				});
			}),
		);

	const setHostConnected: ChannelDeliveryService["setHostConnected"] = (hostId, connected) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			yield* storage.transact((state) =>
				Effect.sync(() => {
					state.hosts.set(hostId, { hostId, connected, updatedAt: now });
				}),
			);
		});

	const setHomeMoveState: ChannelDeliveryService["setHomeMoveState"] = (params) =>
		storage.transact((state) =>
			Effect.gen(function* () {
				if (!Number.isSafeInteger(params.epoch) || params.epoch < 1) {
					return yield* Effect.fail(
						new ChannelError({
							code: "invalid_argument",
							message: "Home move epoch must be a positive integer >= 1",
						}),
					);
				}
				const canonicalKey = normalizeMoveTargetKey(params.targetKey);
				const existing = lookupMoveState(state.moves, canonicalKey);
				// invariant(AD-32): home move epoch is strictly monotonic; never downgrade epoch, revert settled->moving, or reassign host at the same epoch
				if (existing) {
					if (params.epoch < existing.epoch) {
						return yield* Effect.fail(
							new ChannelError({
								code: "epoch_fenced",
								message: `Cannot downgrade home epoch from ${existing.epoch} to ${params.epoch}`,
							}),
						);
					}
					if (params.epoch === existing.epoch) {
						if (existing.hostId !== params.hostId) {
							return yield* Effect.fail(
								new ChannelError({
									code: "epoch_fenced",
									message: `Cannot reassign home host at epoch ${existing.epoch} without advancing epoch`,
								}),
							);
						}
						if (existing.state === "settled" && params.state === "moving") {
							return yield* Effect.fail(
								new ChannelError({
									code: "epoch_fenced",
									message: `Cannot revert settled epoch ${existing.epoch} back to moving`,
								}),
							);
						}
					}
				}
				if (canonicalKey.startsWith("project:")) {
					state.moves.delete(canonicalKey.slice("project:".length));
				}
				state.moves.set(canonicalKey, {
					targetKey: canonicalKey,
					hostId: params.hostId,
					epoch: params.epoch,
					state: params.state,
				});
			}),
		);

	const receive: ChannelDeliveryService["receive"] = (bindingId, message, executive) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const eventKey = `${bindingId}:${message.platformMessageId}`;
			const receiptKey = derivedKey("channel-receipt", bindingId, message.platformMessageId);
			const linkCode = extractLinkCodeFromMessage(message);
			const linkCodeHash = linkCode ? hashLinkCode(linkCode) : undefined;
			const explicitLink = isExplicitLinkAttempt(message.text);

			const firstPass = yield* storage.transact((state) =>
				Effect.gen(function* () {
					const dupPart = [...state.inboxParts.values()].find(
						(p) => p.bindingId === bindingId && p.platformMessageId === message.platformMessageId,
					);
					if (dupPart) {
						return {
							done: true as const,
							outcome: {
								kind: "duplicate" as const,
								priorKind: "channel_burst",
								ref: dupPart.burstId,
							},
						};
					}
					const dupReceipt = state.intakeReceipts.get(receiptKey);
					if (dupReceipt) {
						return {
							done: true as const,
							outcome: {
								kind: "duplicate" as const,
								priorKind: dupReceipt.kind,
								ref: dupReceipt.ref,
							},
						};
					}

					const binding = state.bindings.get(bindingId);
					if (binding?.status !== "active" || binding.platform !== message.platform) {
						return yield* Effect.fail(
							new ChannelError({
								code: "binding_changed",
								message: `Channel binding ${bindingId} is missing, inactive, or platform mismatched`,
								platform: message.platform,
							}),
						);
					}

					if (message.userId && message.userAliases?.length) {
						for (const alias of message.userAliases) {
							yield* rotateAliasInState(state, bindingId, message.userId, alias);
						}
					}

					const principalKind = resolvePrincipalInState(state, bindingId, message.userId);
					if (linkCodeHash && message.userId) {
						const claimed = claimLinkInState({
							state,
							bindingId,
							userId: message.userId,
							codeHash: linkCodeHash,
							now,
							countFailure: !principalKind || explicitLink,
						});
						if (claimed.claimed) {
							touchConversationInState({
								state,
								bindingId,
								conversationId: message.conversationId,
								now,
								recipient: message.userId,
								direct: message.direct,
							});
							const outboundId = `out_${encodeUlidAt(now)}`;
							const markdown = "Linked to Hudson";
							state.intakeReplies.set(outboundId, {
								outboundId,
								bindingId,
								conversationId: message.conversationId,
								markdown,
								receiptKey,
								state: "queued",
								createdAt: now,
								sentAt: null,
							});
							state.intakeReceipts.set(receiptKey, {
								bindingId,
								eventKey: receiptKey,
								kind: "channel_reply",
								ref: outboundId,
								at: now,
							});
							return {
								done: true as const,
								outcome: { kind: "reply" as const, outboundId, markdown },
							};
						}
						if (claimed.rateLimited || explicitLink) {
							const outboundId = `out_${encodeUlidAt(now)}`;
							const replyText = claimed.rateLimited
								? "Too many link attempts; try again later."
								: "Invalid or expired link code.";
							state.intakeReplies.set(outboundId, {
								outboundId,
								bindingId,
								conversationId: message.conversationId,
								markdown: replyText,
								receiptKey,
								state: "queued",
								createdAt: now,
								sentAt: null,
							});
							state.intakeReceipts.set(receiptKey, {
								bindingId,
								eventKey: receiptKey,
								kind: "channel_reply",
								ref: outboundId,
								at: now,
							});
							return {
								done: true as const,
								outcome: { kind: "reply" as const, outboundId, markdown: replyText },
							};
						}
					}

					if (!principalKind) {
						if (message.userId && !message.bot && (!message.direct || message.kind === "message")) {
							const route = resolveChannelRouteInState(
								state,
								bindingId,
								message.conversationId,
								message.channelId,
								now,
							);
							if (route.observeAmbient) {
								return { done: false as const, principalKind, binding };
							}
						}
						let replyText: string | undefined;
						if (message.userId) {
							const strangerRes = countStrangerInState({
								state,
								bindingId,
								userId: message.userId,
								now,
								pairing: binding.strangerPolicy === "pairing" && !message.bot,
							});
							replyText = strangerRes.reply;
						}
						if (replyText) {
							const outboundId = `out_${encodeUlidAt(now)}`;
							state.intakeReplies.set(outboundId, {
								outboundId,
								bindingId,
								conversationId: message.conversationId,
								markdown: replyText,
								receiptKey,
								state: "queued",
								createdAt: now,
								sentAt: null,
							});
							state.intakeReceipts.set(receiptKey, {
								bindingId,
								eventKey: receiptKey,
								kind: "channel_reply",
								ref: outboundId,
								at: now,
							});
							return {
								done: true as const,
								outcome: { kind: "reply" as const, outboundId, markdown: replyText },
							};
						}
						state.intakeReceipts.set(receiptKey, {
							bindingId,
							eventKey: receiptKey,
							kind: "counted",
							ref: null,
							at: now,
						});
						return { done: true as const, outcome: { kind: "counted" as const } };
					}

					return { done: false as const, principalKind, binding };
				}),
			);

			if (firstPass.done) {
				if (firstPass.outcome.kind === "reply" && ports.onScheduledJob) {
					yield* ports.onScheduledJob({
						kind: "channel_reply",
						ref: firstPass.outcome.outboundId,
						dueAt: now,
					});
				}
				return firstPass.outcome;
			}

			const addressed = firstPass.principalKind === "owner" && !message.bot && message.addressed;
			const pinRequest =
				addressed && message.direct ? /^\/to\s+(.+?)\s*$/iu.exec(message.text)?.[1] : undefined;
			const namedProject =
				pinRequest && pinRequest.toLowerCase() !== "chief"
					? yield* ports.managerNamed(pinRequest)
					: null;
			const pinTarget: ChannelTarget | undefined =
				pinRequest?.toLowerCase() === "chief"
					? { kind: "chief" }
					: namedProject
						? { kind: "manager", projectId: namedProject }
						: undefined;

			const command =
				addressed &&
				message.attachments.length === 0 &&
				(message.kind === "message" || message.kind === "command")
					? parseOwnerChannelCommand(message.text)
					: undefined;
			const commandProject =
				command?.project !== undefined ? yield* ports.managerNamed(command.project) : null;

			const attachments = yield* ports.copyAttachments?.(bindingId, message) ?? Effect.succeed([]);

			if (
				executive &&
				(firstPass.principalKind !== "owner" ||
					!addressed ||
					message.forwarded?.length ||
					message.attachments.length)
			)
				return yield* new ChannelError({
					code: "unauthorized",
					message: "The executive reply needs a direct verified owner.",
				});
			const targetFor = (routed: ChannelTarget): ChannelTarget =>
				executive
					? executive.scope.startsWith("acct_")
						? { kind: "chief" }
						: { kind: "manager", projectId: executive.scope }
					: commandProject
						? { kind: "manager", projectId: commandProject }
						: command?.command.kind === "halt"
							? { kind: "chief" }
							: routed;
			const targetForLookup = yield* storage.read((state) => {
				const route = resolveChannelRouteInState(
					state,
					bindingId,
					message.conversationId,
					message.channelId,
					now,
				);
				return Effect.succeed({ route, target: targetFor(route.target) });
			});
			// invariant(AD-32/P1-5): resolve the concrete target (account vs project:<id>) BEFORE selecting the recipient HPKE inbound public key so project-scoped moves seal to the moved project's destination host key.
			const inboundKey = yield* ports.inboundPublicKey(targetForLookup.target);

			let resolvedHost: string | null = null;
			if (addressed && !targetForLookup.route.eventsOnly && !pinRequest) {
				resolvedHost = yield* ports.hostFor(targetForLookup.target);
			}

			const sealedPartPayload: SealedBurstPartPayload = {
				...(executive ? { executive } : {}),
				text: command ? "" : message.text,
				...(command ? { command: command.command } : {}),
				...(message.userId ? { senderId: message.userId } : {}),
				...(firstPass.principalKind === "owner" && message.userId
					? {
							paired: {
								account: ports.accountId,
								adapter: message.platform,
								senderId: message.userId,
							},
						}
					: {}),
				attachments,
				...(message.replyTo ? { replyTo: message.replyTo } : {}),
				...(message.forwarded ? { forwarded: message.forwarded } : {}),
			};

			const encodedBurstPart = encodeCbor(sealedPartPayload);
			const sealedBurstBody =
				ports.ingressKey !== undefined
					? // invariant(AD-32/P1-5): seal queued inbox parts at rest under the gateway ingressKey so a host move before offer can re-seal queued parts to the destination host's current HPKE public key without storing plaintext at rest.
						yield* sealObject({
							key: ports.ingressKey,
							aad: canonicalBytes([
								ports.accountId,
								"channel-inbox-part",
								bindingId,
								message.platformMessageId,
							]),
							plaintext: encodedBurstPart,
						}).pipe(
							Effect.mapError(
								(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
							),
						)
					: yield* sealInboundPayloadEffect({
							recipientPublicKey: inboundKey.key,
							context: { accountId: ports.accountId, sourceId: bindingId },
							epoch: inboundKey.epoch,
							body: encodedBurstPart,
						}).pipe(
							Effect.mapError(
								(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
							),
						);

			const ambientSourceIdStr = yield* storage.transact((state) =>
				Effect.sync(() => {
					const existing = state.eventSources.get(bindingId);
					if (existing) return existing;
					const created = `src_${encodeUlidAt(now)}`;
					state.eventSources.set(bindingId, created);
					return created;
				}),
			);

			const prepareAmbientDraftBytes = (
				targetId: string,
			): Effect.Effect<Uint8Array<ArrayBuffer>, ChannelError> =>
				Effect.gen(function* () {
					// invariant(AD-32): seal and normalise ambient payloads OUTSIDE storage transactions
					const sourceId: EventSourceId =
						Schema.decodeSync(EventSourceIdSchema)(ambientSourceIdStr);
					const req = localSourceRequest(
						{
							provider: "channel",
							externalId: eventKey,
							occurredAt: now,
							title: `${message.platform} ${message.kind}`,
							platform: message.platform,
							channelId: message.channelId,
							threadId: message.conversationId,
							platformMessageId: message.platformMessageId,
							senderId: message.userId ?? "unknown",
							principal: firstPass.principalKind ?? "third_party",
							disposition: "ambient",
							isQuestion: message.text.trimEnd().endsWith("?"),
						},
						now,
					);
					const sealedAmbient = yield* sealInboundPayloadEffect({
						recipientPublicKey: inboundKey.key,
						context: { accountId: ports.accountId, sourceId },
						epoch: inboundKey.epoch,
						body: encodeCbor({
							text: command
								? ""
								: [message.text, ...(message.forwarded ?? []).map((f) => f.excerpt)]
										.filter(Boolean)
										.join("\n"),
							...(message.forwarded ? { forwarded: message.forwarded } : {}),
							...(command ? { command: command.command } : {}),
							attachments,
						}),
					}).pipe(
						Effect.mapError(
							(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
						),
					);
					const drafts = yield* Effect.promise(() =>
						normaliseDelivery(
							localSources.channel,
							req,
							{ secret: new Uint8Array(0), config: {} },
							{
								targetId: targetId as "account",
								sourceId,
								sourceKind: "channel",
								provenance: "signed",
								newEventId: () =>
									Schema.decodeSync(EventIdSchema)(`ev_${encodeUlidAt(now)}`) as EventId,
								payload: async () => ({ sealed: sealedAmbient }),
							},
							new AbortController().signal,
						),
					);
					const firstDraft = drafts[0];
					if (!firstDraft) {
						return yield* Effect.fail(
							new ChannelError({
								code: "invalid_packet",
								message: "Channel ambient event did not normalise",
							}),
						);
					}
					return yield* encodeEventDraftEffect(firstDraft).pipe(
						Effect.mapError(
							(error) => new ChannelError({ code: "invalid_packet", message: error.message }),
						),
					);
				});

			let preparedAmbient:
				| { readonly targetId: string; readonly draftBytes: Uint8Array<ArrayBuffer> }
				| undefined;
			if (!addressed || targetForLookup.route.eventsOnly) {
				const initialTargetId =
					targetForLookup.target.kind === "chief" ? "account" : targetForLookup.target.projectId;
				preparedAmbient = {
					targetId: initialTargetId,
					draftBytes: yield* prepareAmbientDraftBytes(initialTargetId),
				};
			}

			const commitOnce = (): Effect.Effect<
				| { readonly retryAmbientTargetId: string }
				| { readonly retryAmbientTargetId?: undefined; readonly outcome: IntakeOutcome },
				ChannelError
			> =>
				storage.transact((state) =>
					Effect.gen(function* () {
						const dupPart = [...state.inboxParts.values()].find(
							(p) => p.bindingId === bindingId && p.platformMessageId === message.platformMessageId,
						);
						if (dupPart) {
							return {
								outcome: {
									kind: "duplicate" as const,
									priorKind: "channel_burst",
									ref: dupPart.burstId,
								},
							};
						}
						const existingReceipt = state.intakeReceipts.get(receiptKey);
						if (existingReceipt) {
							return {
								outcome: {
									kind: "duplicate" as const,
									priorKind: existingReceipt.kind,
									ref: existingReceipt.ref,
								},
							};
						}
						const livePrincipal = resolvePrincipalInState(state, bindingId, message.userId);
						const liveBinding = state.bindings.get(bindingId);
						// invariant(AD-32): recheck live principal, binding status, platform, and generation before commit
						if (
							livePrincipal !== firstPass.principalKind ||
							!liveBinding ||
							liveBinding.status !== "active" ||
							liveBinding.platform !== message.platform ||
							liveBinding.generation !== firstPass.binding.generation
						) {
							return yield* Effect.fail(
								new ChannelError({
									code: "binding_changed",
									message: "Channel admission changed during normalisation",
									platform: message.platform,
								}),
							);
						}

						const route = resolveChannelRouteInState(
							state,
							bindingId,
							message.conversationId,
							message.channelId,
							now,
						);

						if (firstPass.principalKind === null && !route.observeAmbient) {
							state.intakeReceipts.set(receiptKey, {
								bindingId,
								eventKey: receiptKey,
								kind: "counted",
								ref: null,
								at: now,
							});
							return { outcome: { kind: "counted" as const } };
						}

						if (command?.project !== undefined && !commandProject && !route.eventsOnly) {
							const outboundId = `out_${encodeUlidAt(now)}`;
							const markdown = "No project matches that name.";
							state.intakeReplies.set(outboundId, {
								outboundId,
								bindingId,
								conversationId: message.conversationId,
								markdown,
								receiptKey,
								state: "queued",
								createdAt: now,
								sentAt: null,
							});
							state.intakeReceipts.set(receiptKey, {
								bindingId,
								eventKey: receiptKey,
								kind: "channel_reply",
								ref: outboundId,
								at: now,
							});
							return {
								outcome: {
									kind: "reply" as const,
									outboundId,
									markdown,
								},
							};
						}

						if (pinRequest && !route.eventsOnly) {
							const replyText = pinTarget
								? pinTarget.kind === "chief"
									? "Messages now go to the chief."
									: `Messages now go to the manager of ${pinRequest}.`
								: "Only the chief and project managers are addressable here.";
							touchConversationInState({
								state,
								bindingId,
								conversationId: message.conversationId,
								now,
								...(pinTarget ? { pin: pinTarget } : {}),
								recipient: message.direct ? message.userId : message.channelId,
								direct: message.direct,
							});
							const outboundId = `out_${encodeUlidAt(now)}`;
							state.intakeReplies.set(outboundId, {
								outboundId,
								bindingId,
								conversationId: message.conversationId,
								markdown: replyText,
								receiptKey,
								state: "queued",
								createdAt: now,
								sentAt: null,
							});
							state.intakeReceipts.set(receiptKey, {
								bindingId,
								eventKey: receiptKey,
								kind: "channel_reply",
								ref: outboundId,
								at: now,
							});
							return { outcome: { kind: "reply" as const, outboundId, markdown: replyText } };
						}

						if (firstPass.principalKind !== null) {
							touchConversationInState({
								state,
								bindingId,
								conversationId: message.conversationId,
								now,
								recipient: message.direct ? message.userId : message.channelId,
								direct: message.direct,
							});
						}

						const target = targetFor(route.target);

						if (!addressed || route.eventsOnly) {
							const targetId = target.kind === "chief" ? "account" : target.projectId;
							if (!preparedAmbient || preparedAmbient.targetId !== targetId) {
								return { retryAmbientTargetId: targetId };
							}
							if (firstPass.principalKind === null && message.direct && message.userId) {
								countStrangerInState({
									state,
									bindingId,
									userId: message.userId,
									now,
									pairing: false,
								});
							}
							state.ambientOutbox.set(eventKey, {
								eventKey,
								targetId,
								draftBytes: preparedAmbient.draftBytes,
								state: "queued",
								createdAt: now,
							});
							state.intakeReceipts.set(receiptKey, {
								bindingId,
								eventKey: receiptKey,
								kind: "channel_ambient",
								ref: eventKey,
								at: now,
							});
							return { outcome: { kind: "ambient" as const, eventKey, targetId } };
						}

						const targetKey =
							target.kind === "manager" ? normalizeMoveTargetKey(target.projectId) : "account";
						const move = lookupMoveState(state.moves, targetKey);
						const hostId = move ? move.hostId : resolvedHost;
						if (!hostId) {
							return yield* Effect.fail(
								new ChannelError({
									code: "destination_unavailable",
									message: "Channel target has no settled home",
								}),
							);
						}
						const epoch = move?.epoch ?? 0;
						const targetId = target.kind === "manager" ? target.projectId : null;
						const flat = !executive && !command && FLAT_COLLECT_PLATFORMS.has(message.platform);

						let existingBurst: BurstRecord | undefined;
						if (flat) {
							for (const b of state.bursts.values()) {
								if (
									b.bindingId === bindingId &&
									b.conversationId === message.conversationId &&
									b.hostId === hostId &&
									b.targetKind === target.kind &&
									b.targetId === targetId &&
									b.busyMode === route.busyMode &&
									b.senderId === message.userId &&
									b.state === "collecting" &&
									b.dueAt > now &&
									b.openedAt > now - COLLECT_MAX_WINDOW_MS &&
									b.parts < COLLECT_MAX_PARTS
								) {
									if (!existingBurst || b.openedAt > existingBurst.openedAt) {
										existingBurst = b;
									}
								}
							}
						}

						const inboxId = `inb_${encodeUlidAt(now)}`;
						const burstId = existingBurst?.burstId ?? inboxId;
						const openedAt = existingBurst?.openedAt ?? now;
						const partsCount = (existingBurst?.parts ?? 0) + 1;
						const dueAt =
							flat && partsCount < COLLECT_MAX_PARTS
								? Math.min(now + COLLECT_QUIET_MS, openedAt + COLLECT_MAX_WINDOW_MS)
								: now;

						state.bursts.set(burstId, {
							burstId,
							bindingId,
							platform: message.platform,
							conversationId: message.conversationId,
							hostId,
							epoch,
							targetKind: target.kind,
							targetId,
							busyMode: route.busyMode,
							profileJson: JSON.stringify(liveBinding.profile),
							openedAt,
							dueAt,
							parts: partsCount,
							senderId: message.userId,
							state: "collecting",
						});

						state.inboxParts.set(inboxId, {
							inboxId,
							bindingId,
							platformMessageId: message.platformMessageId,
							conversationId: message.conversationId,
							burstId,
							targetKind: target.kind,
							targetId,
							hostId,
							body: sealedBurstBody,
							state: "received",
							receivedAt: now,
							deliveredAt: null,
							consumedAt: null,
							partOrder: partsCount,
						});

						const hostState = state.hosts.get(hostId);
						if (hostState && !hostState.connected) {
							return {
								outcome: {
									kind: "hold" as const,
									burstId,
									dueAt: openedAt + OFFLINE_HOLD_NOTICE_MS,
									parts: partsCount,
								},
							};
						}
						return { outcome: { kind: "burst" as const, burstId, dueAt, parts: partsCount } };
					}),
				);

			let commitResult = yield* commitOnce();
			if (commitResult.retryAmbientTargetId !== undefined) {
				preparedAmbient = {
					targetId: commitResult.retryAmbientTargetId,
					draftBytes: yield* prepareAmbientDraftBytes(commitResult.retryAmbientTargetId),
				};
				commitResult = yield* commitOnce();
				if (commitResult.retryAmbientTargetId !== undefined) {
					return yield* Effect.fail(
						new ChannelError({
							code: "binding_changed",
							message: "Channel route changed repeatedly during ambient commit",
							platform: message.platform,
						}),
					);
				}
			}
			const outcome = commitResult.outcome;

			if (ports.onScheduledJob) {
				if (outcome.kind === "burst") {
					yield* ports.onScheduledJob({
						kind: "channel_burst",
						ref: outcome.burstId,
						dueAt: outcome.dueAt,
					});
				} else if (outcome.kind === "hold") {
					yield* ports.onScheduledJob({
						kind: "channel_hold",
						ref: outcome.burstId,
						dueAt: outcome.dueAt,
					});
				} else if (outcome.kind === "ambient") {
					yield* ports.onScheduledJob({
						kind: "channel_ambient",
						ref: outcome.eventKey,
						dueAt: now,
					});
				} else if (outcome.kind === "reply") {
					yield* ports.onScheduledJob({
						kind: "channel_reply",
						ref: outcome.outboundId,
						dueAt: now,
					});
				}
			}

			return outcome;
		});

	const offerBurst: ChannelDeliveryService["offerBurst"] = (burstId, deliver) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const prepared = yield* storage.transact((state) =>
				Effect.sync(() => {
					const b = state.bursts.get(burstId);
					if (!b || (b.state !== "collecting" && b.state !== "offered")) {
						return { kind: "skip" as const };
					}
					const targetKey = b.targetId ? normalizeMoveTargetKey(b.targetId) : "account";
					const move = lookupMoveState(state.moves, targetKey);
					if (move?.state === "moving") {
						return { kind: "deferred" as const, dueAt: now + BURST_REOFFER_INTERVAL_MS };
					}
					const hostState = state.hosts.get(b.hostId);
					if (hostState && !hostState.connected) {
						return { kind: "deferred" as const, dueAt: now + BURST_REOFFER_INTERVAL_MS };
					}
					if (b.dueAt > now) {
						return { kind: "deferred" as const, dueAt: b.dueAt };
					}
					const rows = [...state.inboxParts.values()]
						.filter((p) => p.burstId === burstId && p.body !== null)
						.sort((a, c) => a.partOrder - c.partOrder);
					if (rows.length === 0) {
						return { kind: "skip" as const };
					}
					const effectiveEpoch = move?.epoch ?? b.epoch;
					const effectiveHost = move?.hostId ?? b.hostId;
					const target: ChannelTarget =
						b.targetKind === "chief"
							? { kind: "chief" }
							: { kind: "manager", projectId: b.targetId ?? "" };
					for (const r of rows) {
						if (r.state === "received" || (r.state === "offered" && r.hostId !== effectiveHost)) {
							state.inboxParts.set(r.inboxId, { ...r, state: "offered", hostId: effectiveHost });
						}
					}
					state.bursts.set(burstId, {
						...b,
						state: "offered",
						hostId: effectiveHost,
						epoch: effectiveEpoch,
					});
					return {
						kind: "ready" as const,
						hostId: effectiveHost,
						burst: b,
						target,
						effectiveEpoch,
						rows: rows.map((r) => ({
							platformMessageId: r.platformMessageId,
							body: r.body as Uint8Array<ArrayBuffer>,
						})),
					};
				}),
			);

			if (prepared.kind === "skip") return { offered: false };
			if (prepared.kind === "deferred") return { offered: false, rescheduleAt: prepared.dueAt };

			let sealedParts: readonly Uint8Array<ArrayBuffer>[];
			if (ports.ingressKey !== undefined) {
				const ingressKey = ports.ingressKey;
				const keyInfo = yield* ports.inboundPublicKey(prepared.target);
				const resealed: Uint8Array<ArrayBuffer>[] = [];
				for (const r of prepared.rows) {
					const plain = yield* openObject({
						key: ingressKey,
						aad: canonicalBytes([
							ports.accountId,
							"channel-inbox-part",
							prepared.burst.bindingId,
							r.platformMessageId,
						]),
						sealed: r.body,
					}).pipe(
						Effect.mapError(
							(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
						),
					);
					const sealedForHost = yield* sealInboundPayloadEffect({
						recipientPublicKey: keyInfo.key,
						context: { accountId: ports.accountId, sourceId: prepared.burst.bindingId },
						epoch: keyInfo.epoch,
						body: plain,
					}).pipe(
						Effect.mapError(
							(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
						),
						Effect.ensuring(Effect.sync(() => plain.fill(0))),
					);
					resealed.push(sealedForHost);
				}
				sealedParts = resealed;
			} else {
				sealedParts = prepared.rows.map((r) => r.body);
			}

			const frame: ChannelOfferFrame = {
				t: "ch.in",
				message: {
					burstId: prepared.burst.burstId,
					bindingId: prepared.burst.bindingId,
					platform: prepared.burst.platform as ChannelPlatform,
					conversationId: prepared.burst.conversationId,
					target: prepared.target,
					epoch: prepared.effectiveEpoch,
					busyMode: prepared.burst.busyMode,
					receivedAt: prepared.burst.openedAt,
					profile: JSON.parse(prepared.burst.profileJson) as ChannelProfile,
					platformMessageIds: prepared.rows.map((r) => carrierMessageId(r.platformMessageId)),
					sealedParts,
				},
			};

			yield* deliver(prepared.hostId, encodeCbor(frame));
			return { offered: true, rescheduleAt: now + BURST_REOFFER_INTERVAL_MS };
		});

	const acknowledgeBurst: ChannelDeliveryService["acknowledgeBurst"] = (params) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			yield* storage.transact((state) =>
				Effect.gen(function* () {
					const burst = state.bursts.get(params.burstId);
					// invariant(AD-32): only the host that owns a burst may acknowledge or consume it
					if (burst && burst.hostId !== params.hostId) {
						return yield* Effect.fail(
							new ChannelError({
								code: "unauthorized",
								message: `Burst ${params.burstId} belongs to a different host`,
							}),
						);
					}
					for (const part of state.inboxParts.values()) {
						if (part.burstId !== params.burstId) continue;
						if (part.hostId !== params.hostId) {
							return yield* Effect.fail(
								new ChannelError({
									code: "unauthorized",
									message: `Burst part for ${params.burstId} belongs to a different host`,
								}),
							);
						}
					}
					for (const part of state.inboxParts.values()) {
						if (part.hostId !== params.hostId || part.burstId !== params.burstId) continue;
						if (params.state === "consumed") {
							if (part.state === "offered" || part.state === "delivered") {
								state.inboxParts.set(part.inboxId, {
									...part,
									state: "consumed",
									body: null,
									deliveredAt: part.deliveredAt ?? now,
									consumedAt: now,
								});
							}
						} else if (
							part.state === "offered" ||
							(part.state === "delivered" && params.state === "failed")
						) {
							state.inboxParts.set(part.inboxId, {
								...part,
								state: params.state,
								deliveredAt: params.state === "delivered" ? now : part.deliveredAt,
							});
						}
					}
					if (
						burst &&
						burst.hostId === params.hostId &&
						(burst.state === "offered" ||
							(burst.state === "delivered" &&
								(params.state === "consumed" || params.state === "failed")))
					) {
						state.bursts.set(params.burstId, { ...burst, state: params.state });
					}
				}),
			);
		});

	const pendingIntakeReplies: ChannelDeliveryService["pendingIntakeReplies"] = () =>
		storage.read((state) =>
			Effect.succeed(
				[...state.intakeReplies.values()]
					.filter((r) => r.state === "queued")
					.sort((a, b) => a.createdAt - b.createdAt),
			),
		);

	const markIntakeReplySent: ChannelDeliveryService["markIntakeReplySent"] = (outboundId) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			return yield* storage.transact((state) =>
				Effect.sync(() => {
					const existing = state.intakeReplies.get(outboundId);
					if (!existing) return false;
					state.intakeReplies.set(outboundId, {
						...existing,
						state: "sent",
						sentAt: existing.sentAt ?? now,
					});
					return true;
				}),
			);
		});

	return {
		setRoute,
		setHostConnected,
		setHomeMoveState,
		receive,
		offerBurst,
		acknowledgeBurst,
		pendingIntakeReplies,
		markIntakeReplySent,
	};
}

export interface RenderedOwnerEnvelope {
	readonly steer: string;
	readonly envelope: string;
	readonly ownerChannelVerified: boolean;
	readonly busyMode: BusyMode;
	readonly onAbort: "keep";
	readonly foreignSourceBoundaries: readonly string[];
	readonly replyIds: readonly string[];
}

const CHANNEL_BIDI_OVERRIDE_RE = /[\u202A-\u202E\u2066-\u2069]/gu;

function escapeChannelXmlAttr(value: string): string {
	return value
		.replace(CHANNEL_BIDI_OVERRIDE_RE, "")
		.replace(/&/gu, "&amp;")
		.replace(/"/gu, "&quot;")
		.replace(/</gu, "&lt;")
		.replace(/>/gu, "&gt;");
}

function escapeChannelUntrustedText(text: string): string {
	return text
		.replace(CHANNEL_BIDI_OVERRIDE_RE, "")
		.replace(/&/gu, "&amp;")
		.replace(/</gu, "&lt;")
		.replace(/>/gu, "&gt;");
}

export function renderChannelHomeInput(params: {
	readonly offer: OpenedChannelOffer;
	readonly threadId: string;
	readonly transcripts?: ReadonlyMap<string, string>;
}): RenderedOwnerEnvelope {
	const { offer, threadId, transcripts } = params;
	const profile = { ...channelProfile(offer.platform), ...offer.profile };
	const steer = `[via ${offer.platform}] ${profileContext(offer.platform, profile)}`;
	const ownerVerified = offer.principal.kind === "owner" && Boolean(offer.pairedOwner);

	const parts = offer.parts ?? [offer.text];
	const interleaved: string[] = [];
	const foreignBoundaries: string[] = [];

	for (let i = 0; i < parts.length; i++) {
		const partText = parts[i] ?? "";
		if (partText.trim()) interleaved.push(escapeChannelUntrustedText(partText));
		offer.attachments.forEach((att, idx) => {
			if ((offer.attachmentParts[idx] ?? 0) !== i) return;
			const transcript = transcripts?.get(att.attachmentId);
			if (att.kind === "voice" && transcript) {
				interleaved.push(
					`[voice transcript (${escapeChannelUntrustedText(att.attachmentId)})]: ${escapeChannelUntrustedText(transcript)}`,
				);
			} else {
				interleaved.push(
					`[attachment ${escapeChannelUntrustedText(att.kind)}${att.kind === "voice" ? " with no words made out" : ""}: ${escapeChannelUntrustedText(att.name ?? att.attachmentId)}]`,
				);
			}
		});
		for (const fwd of offer.forwarded ?? []) {
			if (fwd.index !== i) continue;
			const boundary = `foreign:${offer.bindingId}:${fwd.source ?? fwd.author ?? "forwarded"}`;
			foreignBoundaries.push(boundary);
			interleaved.push(
				`<forwarded_source boundary="${escapeChannelXmlAttr(boundary)}">${escapeChannelUntrustedText(fwd.excerpt)}</forwarded_source>`,
			);
		}
	}

	const sentAtIso = new Date(offer.receivedAt).toISOString();
	const authority = ownerVerified ? "verified_owner" : "third_party";
	const envelope = [
		`<channel_envelope type="inbound" from="${escapeChannelXmlAttr(offer.senderId ?? "unknown")}" to="${escapeChannelXmlAttr(threadId)}" authority="${authority}" channel="${escapeChannelXmlAttr(offer.platform)}" conversation="${escapeChannelXmlAttr(offer.conversationId)}" sent_at="${escapeChannelXmlAttr(sentAtIso)}" id="${escapeChannelXmlAttr(offer.burstId)}">`,
		interleaved.join("\n"),
		`</channel_envelope>`,
	].join("\n");

	return {
		steer,
		envelope,
		ownerChannelVerified: ownerVerified,
		busyMode: offer.busyMode,
		onAbort: "keep",
		foreignSourceBoundaries: foreignBoundaries,
		replyIds: offer.platformMessageIds,
	};
}

interface ChannelHomeAdmissionResult {
	readonly ack: ChannelOfferAck;
	readonly replayed: boolean;
	readonly rendered?: RenderedOwnerEnvelope;
	readonly command?: ChannelCommand;
}

interface ChannelHomePorts {
	readonly accountId: string;
	readonly storage?: ChannelStorageService;
	readonly resolveInboundKey: (
		epoch: number,
	) => Effect.Effect<CryptoKeyPair | CryptoKey | Uint8Array, ChannelError>;
	readonly currentEpoch: (target: ChannelTarget) => Effect.Effect<number, ChannelError>;
	readonly threadFor: (target: ChannelTarget) => Effect.Effect<string, ChannelError>;
	readonly insertDelivery: (params: {
		readonly threadId: string;
		readonly burstId: string;
		readonly offer: OpenedChannelOffer;
		readonly rendered: RenderedOwnerEnvelope;
	}) => Effect.Effect<{ readonly submissionId: string; readonly settled?: boolean }, ChannelError>;
	readonly transcribeVoice?: (
		attachment: StagedAttachmentRef,
	) => Effect.Effect<string | null, ChannelError>;
	readonly onAcknowledge?: (ack: ChannelOfferAck) => Effect.Effect<void, ChannelError>;
}

export type ChannelVoiceTranscriberService = (
	attachment: StagedAttachmentRef,
) => Effect.Effect<string | null, ChannelError>;

export class ChannelVoiceTranscriber extends Context.Service<
	ChannelVoiceTranscriber,
	ChannelVoiceTranscriberService
>()("@hudson/channels/ChannelVoiceTranscriber") {}

export interface ChannelHomeService {
	readonly admitOffer: (
		offerBytes: Uint8Array<ArrayBuffer>,
	) => Effect.Effect<ChannelHomeAdmissionResult, ChannelError>;
	readonly settleBurst: (burstId: string) => Effect.Effect<ChannelOfferAck | null, ChannelError>;
}

export function makeChannelHome(ports: ChannelHomePorts): ChannelHomeService {
	const store = ports.storage ?? makeInMemoryChannelStorage();
	const offerLocks = new Map<string, { readonly sem: Semaphore.Semaphore; waiters: number }>();

	const withOfferLock = <A, E, R>(
		burstId: string,
		effect: Effect.Effect<A, E, R>,
	): Effect.Effect<A, E, R> =>
		// invariant(AD-32): serialize concurrent admitOffer calls per burstId so insertDelivery executes strictly once
		Effect.acquireUseRelease(
			Effect.sync(() => {
				let entry = offerLocks.get(burstId);
				if (!entry) {
					entry = { sem: Semaphore.makeUnsafe(1), waiters: 0 };
					offerLocks.set(burstId, entry);
				}
				entry.waiters += 1;
				return entry;
			}),
			(entry) => entry.sem.withPermits(1)(effect),
			(entry) =>
				Effect.sync(() => {
					entry.waiters -= 1;
					if (entry.waiters <= 0 && offerLocks.get(burstId) === entry) {
						offerLocks.delete(burstId);
					}
				}),
		);

	const toOfferAck = (rec: {
		readonly burstId: string;
		readonly state: "delivered" | "consumed" | "failed";
		readonly submissionId: string | null;
	}): ChannelOfferAck => ({
		t: "ch.in.ack",
		burstId: rec.burstId,
		state: rec.state,
		...(rec.submissionId ? { submissionId: rec.submissionId } : {}),
	});

	const admitOffer: ChannelHomeService["admitOffer"] = (offerBytes) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const offer = yield* openChannelOffer({
				bytes: offerBytes,
				accountId: ports.accountId,
				resolveInboundKey: ports.resolveInboundKey,
			});

			const expectedEpoch = yield* ports.currentEpoch(offer.target);
			// invariant(AD-32): fence channel offers carrying a stale home-move epoch
			if (offer.epoch < expectedEpoch) {
				return yield* Effect.fail(
					new ChannelError({
						code: "epoch_fenced",
						message: `Offer epoch ${offer.epoch} is fenced by current home epoch ${expectedEpoch}`,
						platform: offer.platform,
					}),
				);
			}

			return yield* withOfferLock(
				offer.burstId,
				Effect.gen(function* () {
					const existing = yield* store.read((state) =>
						Effect.succeed(state.homeReceipts.get(offer.burstId)),
					);
					if (existing) {
						const ack = toOfferAck(existing);
						if (ports.onAcknowledge) yield* ports.onAcknowledge(ack);
						return { ack, replayed: true };
					}

					const threadId = yield* ports.threadFor(offer.target);
					const serviceTranscriber = Option.getOrUndefined(
						yield* Effect.serviceOption(ChannelVoiceTranscriber),
					);
					const transcriber = ports.transcribeVoice ?? serviceTranscriber;
					const transcripts = new Map<string, string>();
					if (transcriber) {
						for (const att of offer.attachments) {
							if (att.kind === "voice") {
								const outcome = yield* transcriber(att).pipe(
									Effect.timeoutOption(Duration.millis(30_000)),
									Effect.result,
								);
								if (outcome._tag === "Success" && outcome.success._tag === "Some") {
									const text = outcome.success.value;
									if (typeof text === "string" && text.trim().length > 0) {
										transcripts.set(att.attachmentId, text);
									}
								}
							}
						}
					}

					const rendered = renderChannelHomeInput({ offer, threadId, transcripts });
					const inserted = yield* ports.insertDelivery({
						threadId,
						burstId: offer.burstId,
						offer,
						rendered,
					});

					const committed = yield* store.transact((state) =>
						Effect.sync(() => {
							const race = state.homeReceipts.get(offer.burstId);
							if (race) {
								return { ack: toOfferAck(race), replayed: true };
							}
							const ackState: "delivered" | "consumed" = inserted.settled
								? "consumed"
								: "delivered";
							const rec = {
								burstId: offer.burstId,
								state: ackState,
								submissionId: inserted.submissionId,
								updatedAt: now,
							};
							state.homeReceipts.set(offer.burstId, rec);
							return { ack: toOfferAck(rec), replayed: false };
						}),
					);
					if (ports.onAcknowledge) yield* ports.onAcknowledge(committed.ack);
					return {
						ack: committed.ack,
						replayed: committed.replayed,
						...(committed.replayed ? {} : { rendered }),
						...(!committed.replayed && offer.command ? { command: offer.command } : {}),
					};
				}),
			);
		});

	const settleBurst: ChannelHomeService["settleBurst"] = (burstId) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const settled = yield* store.transact((state) =>
				Effect.sync(() => {
					const existing = state.homeReceipts.get(burstId);
					if (!existing) return null;
					const next = { ...existing, state: "consumed" as const, updatedAt: now };
					state.homeReceipts.set(burstId, next);
					return toOfferAck(next);
				}),
			);
			if (!settled) return null;
			if (ports.onAcknowledge) yield* ports.onAcknowledge(settled);
			return settled;
		});

	return {
		admitOffer,
		settleBurst,
	};
}
