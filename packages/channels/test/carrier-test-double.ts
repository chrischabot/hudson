import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import {
	type BindingRecord,
	CarrierFailure,
	type CarrierOperation,
	type CarrierReservation,
	type CarrierResult,
	type ChannelAdapterService,
	type ChannelPlatform,
	channelProfile,
	compareSnowflakes,
	formatCarrierMessage,
	type HistoryMessage,
	isSlackNativeStreamEligible,
	makeChannelAdapter,
	type OutboundFileDescriptor,
	renderCardCopiesPlainText,
	validateCardButtonsForPlatform,
} from "../src/index.ts";

type CarrierDoubleMode =
	| { readonly kind: "online" }
	| { readonly kind: "offline"; readonly reason?: string }
	| { readonly kind: "throttled"; readonly retryAfterMs: number }
	| { readonly kind: "text_only" }
	| { readonly kind: "rejected"; readonly reason?: string }
	| {
			readonly kind: "ambiguous";
			readonly actuallyDelivered: boolean;
			readonly reconcileStatus?: "confirmed_sent" | "confirmed_unsent" | "unknown";
	  };

interface CarrierRecordedPost {
	readonly id: string;
	readonly bindingId: string;
	readonly generation: number;
	readonly platform: ChannelPlatform;
	readonly conversation: string;
	readonly cause: string;
	readonly kind: CarrierOperation["kind"];
	readonly text: string;
	readonly formattedParts: readonly string[];
	readonly buttons: readonly {
		readonly id: string;
		readonly label: string;
		readonly value: string;
	}[];
	readonly files: readonly OutboundFileDescriptor[];
	readonly templateName?: string;
	readonly templateLanguage?: string;
	readonly edited: boolean;
	readonly buttonsStripped: boolean;
	readonly at: number;
}

interface CarrierTestDoubleState {
	readonly platform: ChannelPlatform;
	readonly bindingId: string;
	readonly generation: number;
	readonly mode: CarrierDoubleMode;
	readonly posts: CarrierRecordedPost[];
	readonly streams: Map<string, { readonly conversation: string; text: string; closed: boolean }>;
	readonly dmRooms: Map<string, string>;
	readonly ownerCacheHits: number;
	readonly strangerReducedCount: number;
	readonly closedGenerations: number[];
	readonly setMode: (next: CarrierDoubleMode) => void;
	readonly reset: () => void;
}

interface CarrierAdapterOptions {
	readonly ownerAllowList?: () => ReadonlySet<string>;
	readonly initialMode?: CarrierDoubleMode;
	readonly supportsHistoryReconcile?: boolean;
	readonly onClose?: (generation: number) => void;
}

function cardParts(platform: ChannelPlatform, plain: string): readonly string[] {
	return platform === "slack" ? [plain] : formatCarrierMessage(platform, plain);
}

function parseOwnerAllowListCredential(raw: string | undefined): ReadonlySet<string> | undefined {
	if (!raw) return undefined;
	const entries = raw
		.split(",")
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
	return entries.length > 0 ? new Set(entries) : undefined;
}

export function makeCarrierTestDouble(
	binding: BindingRecord,
	options?: CarrierAdapterOptions,
): {
	readonly adapter: ChannelAdapterService;
	readonly state: CarrierTestDoubleState;
} {
	const profile = channelProfile(binding.platform);
	let mode: CarrierDoubleMode = options?.initialMode ?? { kind: "online" };
	let seq = 0;
	let ownerCacheHits = 0;
	let strangerReducedCount = 0;
	const posts: CarrierRecordedPost[] = [];
	const streams = new Map<
		string,
		{ readonly conversation: string; text: string; closed: boolean }
	>();
	const dmRooms = new Map<string, string>();
	const closedGenerations: number[] = [];
	const supportsHistoryReconcile = options?.supportsHistoryReconcile ?? true;

	const nextPlatformId = (now: number): string => {
		seq += 1;
		if (binding.platform === "discord") {
			return String(BigInt(now) * 1000n + BigInt(seq));
		}
		return `${binding.platform}_msg_${binding.generation}_${seq}`;
	};

	const state: CarrierTestDoubleState = {
		platform: binding.platform,
		bindingId: binding.bindingId,
		generation: binding.generation,
		get mode() {
			return mode;
		},
		posts,
		streams,
		dmRooms,
		get ownerCacheHits() {
			return ownerCacheHits;
		},
		get strangerReducedCount() {
			return strangerReducedCount;
		},
		closedGenerations,
		setMode(next) {
			mode = next;
		},
		reset() {
			mode = { kind: "online" };
			posts.length = 0;
			streams.clear();
			dmRooms.clear();
			seq = 0;
			ownerCacheHits = 0;
			strangerReducedCount = 0;
		},
	};

	const checkBindingGeneration = (
		opBindingId: string,
		opGeneration: number,
	): Effect.Effect<void, CarrierFailure> => {
		if (opBindingId !== binding.bindingId || opGeneration !== binding.generation) {
			return Effect.fail(
				new CarrierFailure({
					code: "generation_stale",
					message: `Adapter bound to ${binding.bindingId}@${binding.generation}, got ${opBindingId}@${opGeneration}`,
					platform: binding.platform,
				}),
			);
		}
		return Effect.void;
	};

	const explicitCredAllowList = parseOwnerAllowListCredential(binding.credentials.ownerAllowList);
	const realAdapter = makeChannelAdapter(
		binding,
		options?.ownerAllowList ? { ownerAllowList: options.ownerAllowList } : undefined,
	);
	const resolveTelegramOwnerAllowList = (): ReadonlySet<string> | undefined => {
		if (options?.ownerAllowList) return options.ownerAllowList();
		return explicitCredAllowList;
	};

	const receive: ChannelAdapterService["receive"] = (packet) =>
		Effect.gen(function* () {
			yield* checkBindingGeneration(packet.bindingId, packet.generation);
			const acceptance = yield* realAdapter.receive(packet);
			if (binding.platform === "telegram") {
				if (acceptance.kind === "ignored") {
					if (
						acceptance.reason === "telegram_stranger_callback_dropped" ||
						acceptance.reason === "telegram_stranger_edit_dropped"
					) {
						strangerReducedCount += 1;
					}
				} else if (acceptance.kind === "messages") {
					for (const msg of acceptance.messages) {
						if (msg.kind === "action" || msg.kind === "edit") {
							ownerCacheHits += 1;
						} else {
							const allow = resolveTelegramOwnerAllowList();
							if (allow && msg.userId && allow.has(msg.userId)) {
								ownerCacheHits += 1;
							} else if (msg.attachments.length > 0) {
								ownerCacheHits += 1;
							} else {
								strangerReducedCount += 1;
							}
						}
					}
				}
			}
			return acceptance;
		});

	const perform: ChannelAdapterService["perform"] = (operation) =>
		Effect.gen(function* () {
			yield* checkBindingGeneration(operation.bindingId, operation.generation);
			const now = yield* Clock.currentTimeMillis;

			if (mode.kind === "offline") {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "unavailable",
						message: mode.reason ?? `${binding.platform} carrier is offline`,
						platform: binding.platform,
					}),
				);
			}
			if (mode.kind === "throttled") {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "throttled",
						message: `${binding.platform} carrier rate-limited`,
						platform: binding.platform,
						retryAfterMs: mode.retryAfterMs,
					}),
				);
			}
			if (mode.kind === "rejected") {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "rejected",
						message: mode.reason ?? `${binding.platform} carrier rejected request`,
						platform: binding.platform,
					}),
				);
			}

			const recordAndMaybeFailAmbiguous = (
				entry: CarrierRecordedPost,
				ids: readonly string[],
			): Effect.Effect<CarrierResult, CarrierFailure> => {
				if (mode.kind === "ambiguous") {
					if (mode.actuallyDelivered) {
						posts.push(entry);
					}
					return Effect.fail(
						new CarrierFailure({
							code: "ambiguous",
							message: `${binding.platform} acknowledgement lost for cause ${entry.cause}`,
							platform: binding.platform,
							causeId: entry.cause,
						}),
					);
				}
				posts.push(entry);
				return Effect.succeed({ kind: "sent", ids } as const);
			};

			switch (operation.kind) {
				case "openDM": {
					const existing = dmRooms.get(operation.userId);
					if (existing) return { kind: "room", room: existing } as const;
					const room =
						binding.platform === "slack"
							? `slack:D${operation.userId}:`
							: binding.platform === "discord"
								? `discord:@me:${operation.userId}`
								: binding.platform === "whatsapp"
									? `whatsapp:${binding.credentials.phoneNumberId ?? "0"}:${operation.userId}`
									: `${binding.platform}:${operation.userId}`;
					dmRooms.set(operation.userId, room);
					return { kind: "room", room } as const;
				}
				case "history": {
					const matching = posts
						.filter((p) => p.conversation === operation.conversation)
						.map(
							(p): HistoryMessage => ({
								id: p.id,
								threadId: p.conversation,
								channelId: p.conversation,
								authorId: binding.credentials.botUserId ?? "hudson",
								author: "Hudson",
								text: p.text,
								at: p.at,
								isMe: true,
							}),
						);
					const sorted =
						binding.platform === "discord"
							? [...matching].sort((a, b) => compareSnowflakes(a.id, b.id))
							: matching;
					const ordered =
						operation.options.direction === "backward" ? [...sorted].reverse() : sorted;
					return {
						kind: "history",
						messages: ordered.slice(0, operation.options.limit),
					} as const;
				}
				case "edit": {
					if (!profile.supportsEdit) {
						return yield* Effect.fail(
							new CarrierFailure({
								code: "unsupported",
								message: `${binding.platform} does not support native message edits`,
								platform: binding.platform,
							}),
						);
					}
					const target = posts.find(
						(p) => p.id === operation.id && p.conversation === operation.conversation,
					);
					const formatted = formatCarrierMessage(binding.platform, operation.markdown);
					if (target) {
						const idx = posts.indexOf(target);
						posts[idx] = {
							...target,
							text: operation.markdown,
							formattedParts: formatted,
							buttons: operation.stripButtons ? [] : target.buttons,
							edited: true,
							buttonsStripped: Boolean(operation.stripButtons),
							at: now,
						};
					}
					return { kind: "sent", ids: [operation.id] } as const;
				}
				case "cards": {
					const textOnly = mode.kind === "text_only" || profile.buttons === 0;
					if (!textOnly) {
						yield* validateCardButtonsForPlatform(binding.platform, operation.copies);
					}
					const plain = renderCardCopiesPlainText(operation.copies, operation.notice);
					const buttons = textOnly
						? []
						: operation.copies.flatMap((c) => (c.outcome ? [] : c.buttons));
					const formatted = cardParts(binding.platform, plain);
					if (operation.messageId && profile.supportsEdit) {
						const target = posts.find(
							(p) => p.id === operation.messageId && p.conversation === operation.conversation,
						);
						if (target) {
							const idx = posts.indexOf(target);
							posts[idx] = {
								...target,
								text: plain,
								formattedParts: formatted,
								buttons,
								edited: true,
								buttonsStripped: buttons.length === 0,
								at: now,
							};
							return { kind: "sent", ids: [operation.messageId] } as const;
						}
					}
					const id = nextPlatformId(now);
					return yield* recordAndMaybeFailAmbiguous(
						{
							id,
							bindingId: binding.bindingId,
							generation: binding.generation,
							platform: binding.platform,
							conversation: operation.conversation,
							cause: operation.cause,
							kind: "cards",
							text: plain,
							formattedParts: formatted,
							buttons,
							files: [],
							edited: false,
							buttonsStripped: false,
							at: now,
						},
						[id],
					);
				}
				case "card": {
					const textOnly = mode.kind === "text_only" || profile.buttons === 0;
					if (!textOnly) {
						yield* validateCardButtonsForPlatform(binding.platform, [operation.copy]);
					}
					const plain = renderCardCopiesPlainText([operation.copy], operation.notice);
					const buttons = textOnly || operation.copy.outcome ? [] : operation.copy.buttons;
					const id = nextPlatformId(now);
					return yield* recordAndMaybeFailAmbiguous(
						{
							id,
							bindingId: binding.bindingId,
							generation: binding.generation,
							platform: binding.platform,
							conversation: operation.conversation,
							cause: operation.cause,
							kind: "card",
							text: plain,
							formattedParts: cardParts(binding.platform, plain),
							buttons,
							files: [],
							edited: false,
							buttonsStripped: false,
							at: now,
						},
						[id],
					);
				}
				case "post": {
					const textOnly = mode.kind === "text_only" || profile.buttons === 0;
					const buttons = textOnly ? [] : (operation.buttons ?? []);
					const formatted = formatCarrierMessage(binding.platform, operation.markdown);
					const ids: string[] = [];
					const parts = formatted.length > 0 ? formatted : [operation.markdown];
					for (let i = 0; i < parts.length; i++) {
						const id = nextPlatformId(now);
						ids.push(id);
						const entry: CarrierRecordedPost = {
							id,
							bindingId: binding.bindingId,
							generation: binding.generation,
							platform: binding.platform,
							conversation: operation.conversation,
							cause: operation.cause,
							kind: "post",
							text: i === 0 ? operation.markdown : (parts[i] ?? ""),
							formattedParts: [parts[i] ?? ""],
							buttons: i === parts.length - 1 ? buttons : [],
							files: i === 0 ? operation.files : [],
							edited: false,
							buttonsStripped: false,
							at: now,
						};
						if (mode.kind === "ambiguous") {
							if (mode.actuallyDelivered) posts.push(entry);
							return yield* Effect.fail(
								new CarrierFailure({
									code: "ambiguous",
									message: `${binding.platform} acknowledgement lost for cause ${operation.cause}`,
									platform: binding.platform,
									causeId: operation.cause,
								}),
							);
						}
						posts.push(entry);
					}
					return { kind: "sent", ids } as const;
				}
				case "open": {
					if (
						binding.platform === "slack" &&
						!isSlackNativeStreamEligible({
							conversation: operation.conversation,
							...(operation.recipientUserId ? { recipientUserId: operation.recipientUserId } : {}),
						}) &&
						!profile.supportsEdit
					) {
						return yield* Effect.fail(
							new CarrierFailure({
								code: "unsupported",
								message: "Slack destination is not eligible for native streaming",
								platform: "slack",
							}),
						);
					}
					const id = nextPlatformId(now);
					streams.set(id, {
						conversation: operation.conversation,
						text: operation.placeholder,
						closed: false,
					});
					return yield* recordAndMaybeFailAmbiguous(
						{
							id,
							bindingId: binding.bindingId,
							generation: binding.generation,
							platform: binding.platform,
							conversation: operation.conversation,
							cause: operation.cause,
							kind: "open",
							text: operation.placeholder,
							formattedParts: formatCarrierMessage(binding.platform, operation.placeholder),
							buttons: [],
							files: [],
							edited: false,
							buttonsStripped: false,
							at: now,
						},
						[id],
					);
				}
				case "delta": {
					const active = streams.get(operation.id);
					if (active) {
						active.text = operation.body.text;
					}
					const target = posts.find((p) => p.id === operation.id);
					if (target) {
						const idx = posts.indexOf(target);
						posts[idx] = {
							...target,
							text: operation.body.text,
							formattedParts: formatCarrierMessage(binding.platform, operation.body.text),
							edited: true,
							at: now,
						};
					}
					return { kind: "sent", ids: [operation.id] } as const;
				}
				case "close": {
					const active = streams.get(operation.id);
					if (active) {
						active.text = operation.body.text;
						active.closed = true;
					}
					const textOnly = mode.kind === "text_only" || profile.buttons === 0;
					const buttons = textOnly ? [] : (operation.buttons ?? []);
					const target = posts.find((p) => p.id === operation.id);
					if (target) {
						const idx = posts.indexOf(target);
						posts[idx] = {
							...target,
							text: operation.body.text,
							formattedParts: formatCarrierMessage(binding.platform, operation.body.text),
							buttons,
							edited: true,
							at: now,
						};
					}
					return { kind: "sent", ids: [operation.id] } as const;
				}
				case "template": {
					if (binding.platform !== "whatsapp") {
						return yield* Effect.fail(
							new CarrierFailure({
								code: "unsupported",
								message: `Utility templates are only supported on WhatsApp, not ${binding.platform}`,
								platform: binding.platform,
							}),
						);
					}
					const id = nextPlatformId(now);
					return yield* recordAndMaybeFailAmbiguous(
						{
							id,
							bindingId: binding.bindingId,
							generation: binding.generation,
							platform: "whatsapp",
							conversation: operation.conversation,
							cause: operation.cause,
							kind: "template",
							text: operation.markdown,
							formattedParts: [operation.markdown],
							buttons: [
								{
									id: "continue",
									label: "Continue",
									value: `continue:${operation.outboundId}`,
								},
							],
							files: [],
							templateName: operation.name,
							templateLanguage: operation.language,
							edited: false,
							buttonsStripped: false,
							at: now,
						},
						[id],
					);
				}
			}
		});

	const reconcile: ChannelAdapterService["reconcile"] = (reservation: CarrierReservation) =>
		Effect.gen(function* () {
			yield* checkBindingGeneration(reservation.bindingId, reservation.generation);
			if (mode.kind === "offline") {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "unavailable",
						message: `${binding.platform} carrier offline during reconciliation`,
						platform: binding.platform,
					}),
				);
			}
			if (mode.kind === "ambiguous" && mode.reconcileStatus === "unknown") {
				return { kind: "unknown", reason: "carrier_history_ambiguous" } as const;
			}
			if (!supportsHistoryReconcile) {
				return { kind: "unknown", reason: "carrier_lacks_history_api" } as const;
			}
			const found = posts.filter(
				(p) =>
					p.conversation === reservation.conversation &&
					p.at >= Math.floor(reservation.sinceMs / 1000) * 1000 &&
					(p.cause === reservation.cause ||
						(reservation.expectedText !== undefined &&
							(p.text === reservation.expectedText ||
								p.text === `${reservation.expectedText}\n\n(may be a duplicate)`))),
			);
			if (found.length > 0) {
				return {
					kind: "confirmed_sent",
					ids: found.map((p) => p.id),
				} as const;
			}
			if (mode.kind === "ambiguous" && mode.reconcileStatus === "confirmed_unsent") {
				return { kind: "confirmed_unsent" } as const;
			}
			// invariant(AD-32): absent local receipt alone cannot establish confirmed unsent unless carrier explicitly confirms
			return { kind: "unknown", reason: "no_matching_carrier_receipt" } as const;
		});

	const adapter: ChannelAdapterService = {
		platform: binding.platform,
		bindingId: binding.bindingId,
		generation: binding.generation,
		profile,
		receive,
		perform,
		reconcile,
	};

	return { adapter, state };
}

export function makeAllCarrierTestDoubles(
	bindings: Readonly<Record<ChannelPlatform, BindingRecord>>,
	options?: Partial<Record<ChannelPlatform, CarrierAdapterOptions>>,
): Readonly<
	Record<
		ChannelPlatform,
		{ readonly adapter: ChannelAdapterService; readonly state: CarrierTestDoubleState }
	>
> {
	return {
		telegram: makeCarrierTestDouble(bindings.telegram, options?.telegram),
		slack: makeCarrierTestDouble(bindings.slack, options?.slack),
		discord: makeCarrierTestDouble(bindings.discord, options?.discord),
		whatsapp: makeCarrierTestDouble(bindings.whatsapp, options?.whatsapp),
		imessage: makeCarrierTestDouble(bindings.imessage, options?.imessage),
		github: makeCarrierTestDouble(bindings.github, options?.github),
	};
}
