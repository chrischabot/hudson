import { canonicalBytes, sha256Hex } from "@hudson/protocol/canonical";
import { toOwnedBytes } from "@hudson/protocol/crypto";
import { decisionViewRef, PublishedDecision } from "@hudson/protocol/decisions-executive";
import { sealObject } from "@hudson/protocol/hpke";
import type { DecideEffect } from "@hudson/shared/decisions";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import {
	assertTransportMatchesRuntime,
	attachDerivedOwnerAllowList,
	bindDerivedOwnerAllowList,
} from "./adapters.ts";
import {
	type AdapterRegistryService,
	type BindingRecord,
	type BindingRuntime,
	type CarrierAcceptance,
	type CarrierFailure,
	type CarrierPacket,
	type ChannelAdapterService,
	makeAdapterRegistry,
	type StrangerPolicy,
} from "./algebra.ts";
import { acceptCardInputEffect, type CardInputOutcome } from "./card-answer.ts";
import { type ChannelCardsService, executiveDecisionCard, makeChannelCards } from "./cards.ts";
import { type ChannelContactsService, makeChannelContacts } from "./contacts.ts";
import {
	type ChannelDeliveryPorts,
	type ChannelDeliveryService,
	type IntakeOutcome,
	makeChannelDelivery,
} from "./delivery.ts";
import { type ChannelFallbackService, makeChannelFallback } from "./fallback.ts";
import { type ChannelNotificationsService, makeChannelNotifications } from "./notifications.ts";
import {
	type ChannelOutboxService,
	makeChannelOutbox,
	type OutboxAbandonmentNotice,
} from "./outbox.ts";
import { plainMessage } from "./plain-message.ts";
import { ChannelError, type ChannelPlatform, channelProfile } from "./profiles.ts";
import { type ChannelStorageService, stripSecretCredentials } from "./storage.ts";
import { type ChannelStreamsService, makeChannelStreams } from "./streams.ts";
import { makeWhatsAppWindow, type WhatsAppWindowService } from "./whatsapp-window.ts";

const utf8Encoder = new TextEncoder();
const EMPTY_OWNER_ALLOW_LIST: ReadonlySet<string> = new Set();

export interface RegisterBindingInput {
	readonly bindingId: string;
	readonly platform: ChannelPlatform;
	readonly runtime: BindingRuntime;
	readonly generation: number;
	readonly strangerPolicy?: StrangerPolicy;
	readonly credentials: Readonly<Record<string, string>>;
	readonly linkAddress?: string | null;
}

interface ChannelGatewayConfig {
	readonly accountId: string;
	readonly ingressKey: Uint8Array<ArrayBuffer> | CryptoKey;
	readonly inboundPublicKey: ChannelDeliveryPorts["inboundPublicKey"];
	readonly hostFor: ChannelDeliveryPorts["hostFor"];
	readonly managerNamed: ChannelDeliveryPorts["managerNamed"];
	readonly copyAttachments?: ChannelDeliveryPorts["copyAttachments"];
	readonly onScheduledJob?: ChannelDeliveryPorts["onScheduledJob"];
	readonly onOutboxAbandoned?: (notice: OutboxAbandonmentNotice) => Effect.Effect<void>;
}

export interface ChannelGatewayService {
	readonly accountId: string;
	readonly storage: ChannelStorageService;
	readonly adapters: AdapterRegistryService;
	readonly contacts: ChannelContactsService;
	readonly delivery: ChannelDeliveryService;
	readonly cards: ChannelCardsService;
	readonly outbox: ChannelOutboxService;
	readonly whatsappWindow: WhatsAppWindowService;
	readonly streams: ChannelStreamsService;
	readonly notifications: ChannelNotificationsService;
	readonly fallback: ChannelFallbackService;
	readonly registerBinding: (
		input: RegisterBindingInput,
		acquireAdapter: (
			binding: BindingRecord,
		) => Effect.Effect<ChannelAdapterService, CarrierFailure, Scope.Scope>,
	) => Effect.Effect<BindingRecord, ChannelError | CarrierFailure>;
	readonly unbindBinding: (bindingId: string) => Effect.Effect<boolean, ChannelError>;
	readonly receivePacket: <E = never, R = never>(
		packet: CarrierPacket,
		options?: { readonly decide?: DecideEffect<E, R> },
	) => Effect.Effect<
		{
			readonly acceptance: CarrierAcceptance;
			readonly cardOutcomes: readonly CardInputOutcome[];
			readonly intakeOutcomes: readonly IntakeOutcome[];
		},
		ChannelError | CarrierFailure | E,
		R
	>;
}

export function makeChannelGateway(
	storage: ChannelStorageService,
	config: ChannelGatewayConfig,
): Effect.Effect<ChannelGatewayService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const adapters = yield* makeAdapterRegistry();
		const contacts = makeChannelContacts(storage, {
			accountId: config.accountId,
			ingressKey: config.ingressKey,
		});
		const delivery = makeChannelDelivery(storage, {
			accountId: config.accountId,
			ingressKey: config.ingressKey,
			inboundPublicKey: config.inboundPublicKey,
			hostFor: config.hostFor,
			managerNamed: config.managerNamed,
			...(config.copyAttachments ? { copyAttachments: config.copyAttachments } : {}),
			...(config.onScheduledJob ? { onScheduledJob: config.onScheduledJob } : {}),
		});
		const cards = makeChannelCards(storage, {
			accountId: config.accountId,
			ingressKey: config.ingressKey,
		});
		const whatsappWindow = makeWhatsAppWindow(storage);
		const outbox = makeChannelOutbox(storage, {
			accountId: config.accountId,
			ingressKey: config.ingressKey,
			whatsappWindow,
			...(config.onOutboxAbandoned ? { onAbandoned: config.onOutboxAbandoned } : {}),
			resolveOwnerFallback: (excludedBindingId) =>
				Effect.gen(function* () {
					const fallbackOwner = yield* storage.read((state) => {
						for (const ident of state.identities.values()) {
							if (ident.principalKind !== "owner" || ident.bindingId === excludedBindingId)
								continue;
							const b = state.bindings.get(ident.bindingId);
							if (b?.status === "active") {
								return Effect.succeed({
									bindingId: ident.bindingId,
									recipient: ident.platformUserId,
								});
							}
						}
						return Effect.succeed(null);
					});
					if (!fallbackOwner) return null;
					const fallbackAdapter = yield* adapters.get(fallbackOwner.bindingId);
					if (!fallbackAdapter) return null;
					const dm = yield* fallbackAdapter
						.perform({
							kind: "openDM",
							bindingId: fallbackOwner.bindingId,
							generation: fallbackAdapter.generation,
							userId: fallbackOwner.recipient,
						})
						.pipe(
							Effect.mapError(
								(error) =>
									new ChannelError({
										code: "destination_unavailable",
										message: error.message,
									}),
							),
						);
					if (dm.kind !== "room" || !dm.room) return null;
					return {
						bindingId: fallbackOwner.bindingId,
						conversationId: dm.room,
						adapter: fallbackAdapter,
					};
				}),
		});
		const streams = makeChannelStreams(storage, {
			accountId: config.accountId,
			ingressKey: config.ingressKey,
			outbox,
		});
		const notifications = makeChannelNotifications(storage);
		const fallback = makeChannelFallback(storage, {
			accountId: config.accountId,
			ingressKey: config.ingressKey,
		});
		const derivedTelegramOwners = new Map<string, Set<string>>();

		const registerBinding: ChannelGatewayService["registerBinding"] = (input, acquireAdapter) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const profile = channelProfile(input.platform);
				const credentialsSealed = yield* sealObject({
					key: config.ingressKey,
					aad: canonicalBytes([config.accountId, "binding-credentials", input.bindingId]),
					plaintext: toOwnedBytes(utf8Encoder.encode(JSON.stringify(input.credentials))),
				}).pipe(
					Effect.mapError(
						(error) =>
							new ChannelError({
								code: "crypto_failed",
								message: error.message,
								platform: input.platform,
							}),
					),
				);

				const hasExplicitOwnerAllowList = Boolean(input.credentials.ownerAllowList?.trim());
				const shouldAutoDeriveTelegramOwners =
					input.platform === "telegram" && !hasExplicitOwnerAllowList;
				const resolveDerivedOwners = (): ReadonlySet<string> =>
					derivedTelegramOwners.get(input.bindingId) ?? EMPTY_OWNER_ALLOW_LIST;

				const adapterRecord: BindingRecord = {
					bindingId: input.bindingId,
					accountId: config.accountId,
					platform: input.platform,
					runtime: input.runtime,
					status: "active",
					generation: input.generation,
					strangerPolicy: input.strangerPolicy ?? "pairing",
					profile,
					credentialsSealed,
					credentials: { ...input.credentials },
					linkAddress: input.linkAddress ?? null,
					createdAt: now,
					updatedAt: now,
				};
				if (shouldAutoDeriveTelegramOwners) {
					attachDerivedOwnerAllowList(adapterRecord, resolveDerivedOwners);
				}

				yield* adapters.bind(adapterRecord, acquireAdapter);
				if (shouldAutoDeriveTelegramOwners) {
					const boundAdapter = yield* adapters.get(input.bindingId);
					if (boundAdapter) {
						bindDerivedOwnerAllowList(boundAdapter, resolveDerivedOwners);
					}
				}

				// invariant(AD-32): never persist plaintext secret tokens alongside credentialsSealed
				const storedRecord: BindingRecord = {
					...adapterRecord,
					credentials: stripSecretCredentials(input.credentials),
				};

				yield* storage.transact((state) =>
					Effect.sync(() => {
						const prev = state.bindings.get(input.bindingId);
						state.bindings.set(input.bindingId, {
							...storedRecord,
							createdAt: prev?.createdAt ?? now,
						});
						if (shouldAutoDeriveTelegramOwners) {
							const owners = new Set<string>();
							for (const ident of state.identities.values()) {
								if (ident.bindingId === input.bindingId && ident.principalKind === "owner") {
									owners.add(ident.platformUserId);
								}
							}
							derivedTelegramOwners.set(input.bindingId, owners);
						} else {
							derivedTelegramOwners.delete(input.bindingId);
						}
					}),
				);
				return storedRecord;
			});

		const unbindBinding: ChannelGatewayService["unbindBinding"] = (bindingId) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const closed = yield* adapters.unbind(bindingId);
				derivedTelegramOwners.delete(bindingId);
				yield* storage.transact((state) =>
					Effect.sync(() => {
						const prev = state.bindings.get(bindingId);
						if (prev) {
							state.bindings.set(bindingId, {
								...prev,
								status: "revoked",
								updatedAt: now,
							});
						}
					}),
				);
				return closed;
			});

		const receivePacket: ChannelGatewayService["receivePacket"] = (packet, options) =>
			Effect.gen(function* () {
				const { binding, derivedOwners } = yield* storage.read((state) =>
					Effect.sync(() => {
						const b = state.bindings.get(packet.bindingId);
						if (
							b?.status === "active" &&
							b.platform === "telegram" &&
							!b.credentials.ownerAllowList?.trim()
						) {
							const owners = new Set<string>();
							for (const ident of state.identities.values()) {
								if (ident.bindingId === packet.bindingId && ident.principalKind === "owner") {
									owners.add(ident.platformUserId);
								}
							}
							return {
								binding: b as BindingRecord | undefined,
								derivedOwners: owners as Set<string> | null,
							};
						}
						return {
							binding: b,
							derivedOwners: null as Set<string> | null,
						};
					}),
				);
				if (binding?.status !== "active") {
					return yield* Effect.fail(
						new ChannelError({
							code: "binding_not_found",
							message: `No active binding for ${packet.bindingId}`,
						}),
					);
				}
				if (derivedOwners !== null) {
					derivedTelegramOwners.set(packet.bindingId, derivedOwners);
				}
				// invariant(AD-32): enforce packet transport against persisted binding.runtime before adapter dispatch
				yield* assertTransportMatchesRuntime(binding, packet);
				const adapter = yield* adapters.get(packet.bindingId);
				if (!adapter) {
					return yield* Effect.fail(
						new ChannelError({
							code: "binding_not_found",
							message: `No active adapter bound for ${packet.bindingId}`,
						}),
					);
				}
				const acceptance = yield* adapter.receive(packet);
				if (acceptance.kind !== "messages") {
					return { acceptance, cardOutcomes: [], intakeOutcomes: [] };
				}

				const cardOutcomes: CardInputOutcome[] = [];
				const intakeOutcomes: IntakeOutcome[] = [];

				for (const message of acceptance.messages) {
					const cardResult = yield* acceptCardInputEffect({
						storage,
						accountId: config.accountId,
						ingressKey: config.ingressKey,
						bindingId: packet.bindingId,
						message,
						...(options?.decide ? { decide: options.decide } : {}),
					});
					cardOutcomes.push(cardResult);
					if (cardResult.kind === "accepted" && cardResult.answer.executive) {
						const a = cardResult.answer;
						const intake = yield* delivery.receive(
							packet.bindingId,
							{
								...message,
								kind: "message",
								platformMessageId: `executive:${a.answerId}`,
								text: cardResult.answer.executive.reply.text,
							},
							cardResult.answer.executive,
						);
						intakeOutcomes.push(intake);
					}
					if (cardResult.kind !== "not_card_input") {
						continue;
					}
					const plain = plainMessage(message, config.copyAttachments !== undefined);
					if (!plain) continue;
					const intake = yield* delivery.receive(packet.bindingId, plain);
					intakeOutcomes.push(intake);
				}

				return { acceptance, cardOutcomes, intakeOutcomes };
			});

		return {
			accountId: config.accountId,
			storage,
			adapters,
			contacts,
			delivery,
			cards,
			outbox,
			whatsappWindow,
			streams,
			notifications,
			fallback,
			registerBinding,
			unbindBinding,
			receivePacket,
		};
	});
}

export function publishHomeDecision(
	gw: ChannelGatewayService,
	account: string,
	binding: string,
	host: string,
	raw: unknown,
	browserOrigin: string,
	bindRoom?: (link: URL) => void,
) {
	return Effect.gen(function* () {
		const data = yield* Schema.decodeUnknownEffect(PublishedDecision)(raw, {
			onExcessProperty: "error",
		});
		const { seat, card, scope } = data;
		const allowed = yield* gw.storage.transact((state) =>
			Effect.sync(() => {
				const b = state.bindings.get(binding);
				const placement = state.moves.get(
					scope.startsWith("acct_") ? "account" : `project:${scope}`,
				);
				return (
					b?.accountId === account &&
					b.status === "active" &&
					(scope.startsWith("proj_") || scope === account) &&
					seat.host === host &&
					placement?.hostId === host &&
					placement.epoch === seat.epoch &&
					placement.state === "settled"
				);
			}),
		);
		if (!allowed)
			return yield* new ChannelError({
				code: "unauthorized",
				message: "Decision is outside the registered channel placement.",
			});
		const base = URL.parse(browserOrigin);
		if (base?.protocol !== "https:" || base.username || base.password)
			return yield* new ChannelError({
				code: "invalid_argument",
				message: "Decision cards require a configured HTTPS browser origin.",
			});
		const link = new URL(scope.startsWith("acct_") ? "/chief" : `/p/${scope}`, base.origin);
		link.searchParams.set("decisionId", card.id);
		link.searchParams.set("revision", String(card.version));
		bindRoom?.(link);
		const digest = decisionViewRef(scope, card).digest;
		return yield* gw.cards.routeCard({
			threadId: seat.thread,
			requestId: [
				binding,
				seat.epoch,
				seat.generation,
				digest,
				...(bindRoom ? [sha256Hex(link.href)] : []),
			].join("/"),
			frame: {
				t: "card.owner",
				bindingId: binding,
				card: executiveDecisionCard(scope, seat.thread, card, link.href, data.createdAt, seat),
			},
			adapterFor: (id) => gw.adapters.get(id),
		});
	});
}
