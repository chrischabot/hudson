import { join } from "node:path";
import {
	type AcceptedCardAnswer,
	type CardSpec,
	type CarrierFailure,
	ChannelError,
	type ChannelTarget,
	ChannelVoiceTranscriber,
	cardIdentity,
	type MirrorFrame,
	type OpenedChannelOffer,
	type RenderedOwnerEnvelope,
	type StagedAttachmentRef,
} from "@hudson/channels";
import { type LocalChannelRuntime, startLocalChannelRuntime } from "@hudson/channels/local-runtime";
import { produceMorningBriefing } from "@hudson/project/chief";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { derivedKey } from "@hudson/protocol/crypto";
import type { DecideEffect } from "@hudson/shared/decisions";
import type { SqliteConnection } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type { HostChannelsBridgeService } from "./bridges.ts";
import {
	briefingDue,
	collectBriefingSections,
	dispatchEdgeBriefing,
	localParts,
	readEdgeBindingIds,
	recordBriefingDelivered,
} from "./briefing.ts";
import type { DeliveryLedgerService } from "./deliveries.ts";
import { HostCallError } from "./errors.ts";
import type { HubPeerService } from "./hub-peer.ts";
import type { HostIdentityRecord } from "./identity.ts";
import type { HostLayout } from "./layout.ts";
import type { HostStoreWorkerService } from "./store.ts";
import type { HostEdgeUplinkService } from "./uplink.ts";

export interface HostChannelsOptions {
	readonly appOrigin?: string;
	readonly imsgCommand?: readonly string[];
	readonly sweepIntervalMs?: number;
	readonly telegramPollTimeoutSec?: number;
}

interface ChannelOutputAck {
	readonly t: "ch.out.ack";
	readonly outboundId: string;
	readonly state: string;
	readonly platformMessageIds?: readonly string[];
	readonly errorKind?: string;
	readonly requestId: string;
}

interface HostBriefing {
	readonly occurrenceKey: string;
	readonly localDate: string;
	readonly body: string;
	readonly digest: string;
	readonly replayed: boolean;
	readonly deliveredTo: string | null;
}

export interface HostChannelsService {
	readonly local: LocalChannelRuntime;
	readonly appOrigin: () => string | null;
	readonly uploadGatewayFile: (params: {
		readonly sha256: string;
		readonly mimeType: string;
		readonly bytes: Uint8Array;
	}) => Effect.Effect<{ readonly r2Key: string; readonly url: string }, HostCallError>;
	readonly deliverChannelOutput: (params: {
		readonly threadId: string;
		readonly bindingId: string;
		readonly frame: MirrorFrame;
		readonly requestId: string;
	}) => Effect.Effect<ChannelOutputAck, HostCallError>;
	readonly notify: (params: {
		readonly threadId: string;
		readonly noticeId: string;
		readonly urgency: "routine" | "important" | "urgent";
		readonly markdown: string;
		readonly foldKey?: string;
		readonly link?: string;
	}) => Effect.Effect<
		{ readonly noticeId: string; readonly seq: number; readonly disposition: string },
		HostCallError
	>;
	readonly getNoticePreferences: () => Effect.Effect<
		{
			readonly timezone: string;
			readonly quietHours: { readonly start: string; readonly end: string } | null;
			readonly focus: { readonly threads: readonly string[]; readonly until: number } | null;
			readonly revision: number;
		},
		HostCallError
	>;
	readonly setNoticePreferences: (prefs: {
		readonly quietHours: { readonly start: string; readonly end: string } | null;
		readonly timezone?: string;
		readonly order?: readonly string[];
		readonly focus?: { readonly threads: readonly string[]; readonly until: number } | null;
	}) => Effect.Effect<{ readonly rev: number; readonly applied: boolean }, HostCallError>;
	readonly briefing: (options: {
		readonly dispatch: boolean;
	}) => Effect.Effect<HostBriefing | null, HostCallError>;
	readonly answerCard: (answer: AcceptedCardAnswer, bindingId: string) => Effect.Effect<void>;
	readonly raiseInteraction: (params: {
		readonly threadId: string;
		readonly interaction: Readonly<Record<string, unknown>>;
	}) => Effect.Effect<void>;
	readonly withdrawInteraction: (params: {
		readonly threadId: string;
		readonly interactionId: string;
		readonly status: "cancelled" | "expired";
	}) => Effect.Effect<void>;
}

const record = (value: unknown): Readonly<Record<string, unknown>> =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};

const text = (value: unknown) =>
	typeof value === "string" && value.length > 0 ? value : undefined;

function interactionCard(
	threadId: string,
	interaction: Readonly<Record<string, unknown>>,
	createdAt: number,
	origin: string | null,
): CardSpec | undefined {
	const payload = record(interaction.payload);
	const id = text(interaction.id);
	const title = text(payload.title) ?? text(payload.tool);
	if (!id || !title) return undefined;
	const context = text(payload.reason) ?? text(payload.body);
	const view = {
		id,
		threadId,
		revision: 1,
		title,
		...(context ? { context } : {}),
		createdAt,
		canAnswer: true,
	};
	const link = origin ? new URL(`/t/${threadId}`, origin).href : "";
	if (payload.kind === "policy.confirm" || payload.kind === "approval") {
		const patterns = Array.isArray(payload.patterns) ? payload.patterns.filter(text) : [];
		const body = text(payload.body);
		const reason = text(payload.reason);
		return {
			presentation: "interaction",
			view: {
				...view,
				kind: { value: "approval" },
				confirm: {
					title,
					...(reason ? { reason } : {}),
					fields: patterns.map((value) => ({ label: "Rule", value: String(value) })),
					...(body ? { text: body } : {}),
				},
			},
			link,
			callDigest: sha256Hex(canonicalJson({ id, threadId, payload })),
		};
	}
	const questions = Array.isArray(payload.questions) ? payload.questions.map(record) : [];
	if (questions.length > 1) return undefined;
	const asked = questions[0];
	const choices = asked ? asked.options : payload.options;
	const options = Array.isArray(choices)
		? choices.flatMap((option) => {
				const o = record(option);
				const label = text(o.label);
				const value = text(o.id) ?? text(o.value) ?? label;
				return value && label ? [{ value, label }] : [];
			})
		: [];
	if (options.length === 0 && !asked) return undefined;
	return {
		presentation: "interaction",
		view: {
			...view,
			kind: { value: "question" },
			form: [
				{
					key: text(asked?.id) ?? "choice",
					type: { value: options.length > 0 ? "single" : "text" },
					...(options.length > 0 ? { options } : {}),
				},
			],
		},
		link,
	};
}

const failure = (error: ChannelError | CarrierFailure | { readonly message: string }) =>
	new HostCallError({
		code:
			error instanceof ChannelError &&
			(error.code === "binding_not_found" || error.code === "card_not_found")
				? "not_found"
				: error instanceof ChannelError &&
						(error.code === "invalid_argument" || error.code === "idempotency_conflict")
					? "invalid"
					: "unavailable",
		message: error.message,
	});

const channelError = (message: string) =>
	new ChannelError({ code: "destination_unavailable", message });

function channelDeliveryPayload(offer: OpenedChannelOffer, rendered: RenderedOwnerEnvelope) {
	return {
		burstId: offer.burstId,
		bindingId: offer.bindingId,
		platform: offer.platform,
		conversationId: offer.conversationId,
		epoch: offer.epoch,
		receivedAt: offer.receivedAt,
		envelope: rendered.envelope,
		steer: rendered.steer,
		ownerChannelVerified: rendered.ownerChannelVerified,
		busyMode: rendered.busyMode,
		onAbort: rendered.onAbort,
		foreignSourceBoundaries: rendered.foreignSourceBoundaries,
		replyIds: rendered.replyIds,
		channelProfile: offer.profile,
		...(offer.senderId !== undefined ? { senderId: offer.senderId } : {}),
		...(offer.command !== undefined ? { command: offer.command } : {}),
	};
}

export function startHostChannels(deps: {
	readonly layout: HostLayout;
	readonly identity: HostIdentityRecord;
	readonly store: HostStoreWorkerService;
	readonly deliveries: DeliveryLedgerService;
	readonly channelsBridge: HostChannelsBridgeService;
	readonly decide?: DecideEffect<unknown>;
	readonly options?: HostChannelsOptions;
	readonly edge: () =>
		| {
				readonly uplink: HostEdgeUplinkService;
				readonly accountId: string;
				readonly controlOrigin: string;
				readonly hubPeer?: HubPeerService;
		  }
		| undefined;
	readonly onDeliveryAdmitted: () => void;
	readonly transcribeVoice?: (
		attachment: StagedAttachmentRef,
	) => Effect.Effect<string | null, ChannelError>;
	readonly accountConnection: <A, E>(
		accountId: string,
		work: (connection: SqliteConnection) => Effect.Effect<A, E>,
	) => Effect.Effect<A, E | HostCallError>;
}): Effect.Effect<HostChannelsService, HostCallError, Scope.Scope> {
	return Effect.gen(function* () {
		const { store, identity } = deps;
		const withAccount = <A, E>(work: (connection: SqliteConnection) => Effect.Effect<A, E>) =>
			Effect.gen(function* () {
				const chief = yield* store
					.read((tx) =>
						tx.get<{ readonly account_id: string }>(
							"SELECT account_id FROM threads WHERE kind = 'chief' AND placement_state = 'here' AND account_id IS NOT NULL ORDER BY updated_ms DESC LIMIT 1",
						),
					)
					.pipe(Effect.mapError(failure));
				if (!chief) return undefined;
				return yield* deps.accountConnection(chief.account_id, work);
			});
		const readMeta = (connection: SqliteConnection) =>
			connection
				.readQueryOnly((tx) =>
					tx.get<{
						readonly chief_thread_id: string;
						readonly owner_name: string;
						readonly timezone: string;
					}>("SELECT chief_thread_id, owner_name, timezone FROM account_meta LIMIT 1"),
				)
				.pipe(Effect.mapError(failure));
		const accountMeta = () => withAccount(readMeta).pipe(Effect.map((meta) => meta ?? undefined));
		const chiefHalted = (threadId: string) =>
			store
				.read(
					(tx) =>
						tx.get(
							"SELECT 1 FROM suspensions WHERE scope = 'thread' AND target = ? AND reason = 'user'",
							threadId,
						) !== undefined,
				)
				.pipe(Effect.mapError(failure));

		const resolveTarget = (target: ChannelTarget) =>
			store
				.read((tx) =>
					target.kind === "manager"
						? tx.get<{ readonly thread_id: string; readonly placement_epoch: number }>(
								"SELECT thread_id, placement_epoch FROM threads WHERE project_id = ? AND placement_state = 'here' ORDER BY updated_ms DESC LIMIT 1",
								target.projectId,
							)
						: tx.get<{ readonly thread_id: string; readonly placement_epoch: number }>(
								"SELECT thread_id, placement_epoch FROM threads WHERE kind = 'chief' AND placement_state = 'here' ORDER BY updated_ms DESC LIMIT 1",
							),
				)
				.pipe(
					Effect.mapError((error) => channelError(error.message)),
					Effect.flatMap((row) =>
						row
							? Effect.succeed(row)
							: Effect.fail(channelError("No local thread takes this channel's messages yet.")),
					),
				);

		const answerCard = (answer: AcceptedCardAnswer, bindingId: string) =>
			deps.channelsBridge
				.answerCardCas({
					interactionId: answer.interactionId,
					threadId: answer.threadId,
					bindingId,
					platformMessageId: answer.answerId,
					answerId: answer.answerId,
					expectedRevision: answer.revision,
					actor: answer.actor,
					via: answer.via,
					choice: answer.choice,
					resolution: answer.resolution,
				})
				.pipe(
					Effect.tap((outcome) =>
						outcome.accepted && /^[A-Za-z0-9_]+$/u.test(answer.interactionId)
							? store
									.write((tx, nowMs) =>
										tx.run(
											"UPDATE kv SET value_json = json_set(value_json, ?, 'answered', ?, ?, ?, ?), revision = revision + 1, updated_ms = ? WHERE key = ? AND json_type(value_json, ?) = 'object'",
											`$.${answer.interactionId}.status`,
											`$.${answer.interactionId}.resolvedBy`,
											answer.actor,
											`$.${answer.interactionId}.resolvedAtMs`,
											nowMs,
											nowMs,
											`interactions:${answer.threadId}`,
											`$.${answer.interactionId}`,
										),
									)
									.pipe(Effect.andThen(Effect.sync(deps.onDeliveryAdmitted)))
							: Effect.sync(deps.onDeliveryAdmitted),
					),
					Effect.catch((error) =>
						Effect.logWarning(`Channel card answer failed: ${error.message}`),
					),
					Effect.asVoid,
				);

		const localRuntime = startLocalChannelRuntime({
			accountId: identity.principalId,
			hostId: identity.hostId,
			directory: join(deps.layout.home, "channels"),
			inboundPublicKey: identity.kxPublicKey,
			inboundPrivateKey: identity.kxPrivateKey,
			...(deps.options?.imsgCommand ? { imsgCommand: deps.options.imsgCommand } : {}),
			...(deps.options?.sweepIntervalMs ? { sweepIntervalMs: deps.options.sweepIntervalMs } : {}),
			...(deps.options?.telegramPollTimeoutSec !== undefined
				? { telegramPollTimeoutSec: deps.options.telegramPollTimeoutSec }
				: {}),
			...(deps.decide ? { decide: deps.decide } : {}),
			onCardAnswer: answerCard,
			home: {
				epochFor: (target) => resolveTarget(target).pipe(Effect.map((row) => row.placement_epoch)),
				threadFor: (target) => resolveTarget(target).pipe(Effect.map((row) => row.thread_id)),
				managerNamed: (name) =>
					store
						.read((tx) =>
							tx.get<{ readonly project_id: string }>(
								"SELECT project_id FROM threads WHERE project_id IS NOT NULL AND placement_state = 'here' AND (lower(title) = lower(?) OR project_id = ?) ORDER BY updated_ms DESC LIMIT 1",
								name,
								name,
							),
						)
						.pipe(
							Effect.map((row) => row?.project_id ?? null),
							Effect.mapError((error) => channelError(error.message)),
						),
				insertDelivery: ({ threadId, offer, rendered }) =>
					Effect.gen(function* () {
						const thread = yield* store
							.read((tx) =>
								tx.get<{ readonly placement_epoch: number }>(
									"SELECT placement_epoch FROM threads WHERE thread_id = ? AND placement_state = 'here'",
									threadId,
								),
							)
							.pipe(Effect.mapError((error) => channelError(error.message)));
						if (!thread) return yield* channelError(`Thread ${threadId} left this host.`);
						const admitted = yield* deps.deliveries
							.admit({
								threadId,
								requestId: `ch_${derivedKey("hudson/channel-offer/v1", identity.principalId, offer.bindingId, offer.burstId)}`,
								kind: "input",
								placementEpoch: thread.placement_epoch,
								interactive: true,
								sender: {
									origin: "channel",
									platform: offer.platform,
									bindingId: offer.bindingId,
									conversationId: offer.conversationId,
									principalKind: offer.principal.kind,
									ownerChannelVerified: rendered.ownerChannelVerified,
									...(offer.senderId !== undefined ? { senderId: offer.senderId } : {}),
								},
								payload: channelDeliveryPayload(offer, rendered),
							})
							.pipe(Effect.mapError((error) => channelError(error.message)));
						deps.onDeliveryAdmitted();
						return { submissionId: admitted.delivery.delivery_id };
					}),
			},
		});
		const local = yield* (
			deps.transcribeVoice
				? localRuntime.pipe(Effect.provideService(ChannelVoiceTranscriber, deps.transcribeVoice))
				: localRuntime
		).pipe(Effect.mapError(failure));

		const appOrigin = () => {
			const origin = deps.options?.appOrigin ?? deps.edge()?.controlOrigin;
			const parsed = origin ? URL.parse(origin) : null;
			return parsed?.protocol === "https:" ? parsed.origin : null;
		};

		const uploadGatewayFile: HostChannelsService["uploadGatewayFile"] = (params) =>
			Effect.gen(function* () {
				const edge = deps.edge();
				if (!edge)
					return yield* new HostCallError({
						code: "unavailable",
						message: "This host is not enrolled with an account gateway.",
					});
				const response = yield* edge.uplink.authorizedFetch({
					method: "POST",
					path: `/v1/accounts/${encodeURIComponent(edge.accountId)}/channels/media`,
					headers: {
						"content-type": params.mimeType,
						"x-hudson-sha256": params.sha256,
					},
					body: params.bytes,
				});
				const body = (yield* Effect.tryPromise({
					try: () => response.json() as Promise<Record<string, unknown>>,
					catch: () =>
						new HostCallError({
							code: "unavailable",
							message: "Channel media upload reply was not JSON.",
						}),
				})) as Record<string, unknown>;
				if (!response.ok || typeof body.r2Key !== "string" || typeof body.url !== "string")
					return yield* new HostCallError({
						code: response.status === 400 ? "invalid" : "unavailable",
						message: String(
							body.message ?? `Channel media upload failed with HTTP ${response.status}`,
						),
					});
				return { r2Key: body.r2Key, url: body.url };
			});

		const deliverChannelOutput: HostChannelsService["deliverChannelOutput"] = (params) =>
			Effect.gen(function* () {
				if (yield* local.owns(params.bindingId).pipe(Effect.mapError(failure))) {
					const accepted = yield* local
						.deliver({
							bindingId: params.bindingId,
							fromThreadId: params.threadId,
							frame: params.frame,
						})
						.pipe(Effect.result);
					if (accepted._tag === "Failure") {
						const error = accepted.failure;
						if (error._tag === "ChannelError" && error.code === "idempotency_conflict")
							return yield* failure(error);
						return {
							t: "ch.out.ack" as const,
							outboundId: params.frame.outboundId,
							state: "queued",
							errorKind: error._tag === "CarrierFailure" ? error.code : error.code,
							requestId: params.requestId,
						};
					}
					const done = accepted.success.appliedRevision >= accepted.success.receivedRevision;
					return {
						t: "ch.out.ack" as const,
						outboundId: accepted.success.outboundId,
						state: done ? "sent" : "queued",
						...(accepted.success.platformMessageIds.length
							? { platformMessageIds: accepted.success.platformMessageIds }
							: {}),
						requestId: params.requestId,
					};
				}
				const edge = deps.edge();
				if (!edge)
					return yield* new HostCallError({
						code: "not_found",
						message: `Channel binding ${params.bindingId} is not served by this host.`,
					});
				const response = yield* edge.uplink.authorizedFetch({
					method: "POST",
					path: `/v1/accounts/${encodeURIComponent(edge.accountId)}/channels/bindings/${encodeURIComponent(params.bindingId)}/output`,
					body: { threadId: params.threadId, frame: params.frame, requestId: params.requestId },
				});
				const body = (yield* Effect.tryPromise({
					try: () => response.json() as Promise<Record<string, unknown>>,
					catch: () =>
						new HostCallError({
							code: "unavailable",
							message: "Channel output reply was not JSON.",
						}),
				})) as Record<string, unknown>;
				if (!response.ok)
					return yield* new HostCallError({
						code: response.status === 404 ? "not_found" : "unavailable",
						message: String(body.message ?? `Channel output failed with HTTP ${response.status}`),
					});
				return {
					t: "ch.out.ack" as const,
					outboundId: String(body.outboundId ?? params.frame.outboundId),
					state: String(body.state ?? "queued"),
					...(Array.isArray(body.platformMessageIds)
						? { platformMessageIds: body.platformMessageIds.map(String) }
						: {}),
					...(typeof body.errorKind === "string" ? { errorKind: body.errorKind } : {}),
					requestId: params.requestId,
				};
			});

		const noticePrefsKey = "channel_notice_prefs";
		const getNoticePreferences: HostChannelsService["getNoticePreferences"] = () =>
			Effect.gen(function* () {
				const meta = yield* accountMeta();
				const row = yield* store
					.read((tx) =>
						tx.get<{ readonly value_json: string; readonly revision: number }>(
							"SELECT value_json, revision FROM kv WHERE key = ?",
							noticePrefsKey,
						),
					)
					.pipe(Effect.mapError((error) => failure(error)));
				const storedPrefs = row ? record(JSON.parse(row.value_json)) : {};
				const qh = record(storedPrefs.quietHours);
				const fc = record(storedPrefs.focus);
				return {
					timezone: text(storedPrefs.timezone) ?? meta?.timezone ?? "UTC",
					quietHours:
						typeof qh.start === "string" && typeof qh.end === "string"
							? { start: qh.start, end: qh.end }
							: null,
					focus:
						Array.isArray(fc.threads) && typeof fc.until === "number"
							? { threads: fc.threads.map(String), until: fc.until }
							: null,
					revision: row?.revision ?? 0,
				};
			});
		const setNoticePreferences: HostChannelsService["setNoticePreferences"] = (prefs) =>
			Effect.gen(function* () {
				const meta = yield* accountMeta();
				const rev = yield* store
					.write((tx, nowMs) => {
						const row = tx.get<{ readonly revision: number }>(
							"SELECT revision FROM kv WHERE key = ?",
							noticePrefsKey,
						);
						const next = (row?.revision ?? 0) + 1;
						tx.run(
							"INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = excluded.revision, updated_ms = excluded.updated_ms",
							noticePrefsKey,
							JSON.stringify(prefs),
							next,
							nowMs,
						);
						return next;
					})
					.pipe(Effect.mapError((error) => failure(error)));
				const bindings = yield* local.bindings().pipe(Effect.mapError(failure));
				const applied = yield* local
					.setPreferences({
						rev,
						prefs: {
							timezone: prefs.timezone ?? meta?.timezone ?? "UTC",
							quietHours: prefs.quietHours,
							order: prefs.order ?? bindings.map((b) => b.bindingId),
						},
					})
					.pipe(Effect.mapError(failure));
				return { rev, applied: applied.applied };
			});

		const briefing: HostChannelsService["briefing"] = (options) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const bindings = yield* local.bindings().pipe(Effect.mapError(failure));
				const localActive = bindings.filter((b) => b.status === "active");
				const edgeIds = localActive.length > 0 ? [] : yield* readEdgeBindingIds(store);
				const result = yield* withAccount((connection) =>
					Effect.gen(function* () {
						const meta = yield* readMeta(connection);
						if (!meta) return undefined;
						if (options.dispatch && (yield* chiefHalted(meta.chief_thread_id)))
							return yield* new HostCallError({
								code: "conflict",
								message: "The chief is halted. Resume it before dispatching a briefing.",
							});
						const today = localParts(nowMs, meta.timezone).date;
						const sections = yield* collectBriefingSections({
							account: connection,
							store,
							hostId: identity.hostId,
							timeZone: meta.timezone,
							nowMs,
							projectConnection: deps.accountConnection,
						}).pipe(
							Effect.mapError(() => failure({ message: "Briefing sources were unreadable." })),
						);
						const notices = yield* local.notices().pipe(Effect.mapError(failure));
						const produced = yield* produceMorningBriefing(connection, {
							...sections,
							occurrenceKey: `brief:${today}`,
							localDate: today,
							channelId: localActive[0]?.bindingId ?? edgeIds[0] ?? "home",
							ownerName: meta.owner_name,
							openLoops: notices
								.filter((n) => n.at >= sections.since && n.disposition === "logged")
								.sort((a, b) => a.seq - b.seq)
								.map((n) => n.markdown),
							nowMs,
						}).pipe(
							Effect.mapError((error) => failure({ message: String(error.message ?? error) })),
						);
						return { meta, today, produced };
					}),
				);
				if (!result) return null;
				const { meta, today, produced } = result;
				const edge = deps.edge();
				const deliveredTo = !options.dispatch
					? null
					: localActive.length > 0
						? yield* local
								.briefing({
									occurrenceKey: produced.occurrenceKey,
									markdown: produced.body,
									fromThreadId: meta.chief_thread_id,
								})
								.pipe(
									Effect.mapError(failure),
									Effect.map((d) =>
										d.deliveredTo && "bindingId" in d.deliveredTo ? d.deliveredTo.bindingId : null,
									),
								)
						: edge
							? yield* dispatchEdgeBriefing({
									authorizedFetch: edge.uplink.authorizedFetch,
									accountId: edge.accountId,
									bindingIds: edgeIds,
									occurrenceKey: produced.occurrenceKey,
									markdown: produced.body,
									fromThreadId: meta.chief_thread_id,
								})
							: null;
				if (deliveredTo !== null)
					yield* recordBriefingDelivered(store, produced.occurrenceKey, deliveredTo).pipe(
						Effect.mapError(failure),
					);
				return {
					occurrenceKey: produced.occurrenceKey,
					localDate: today,
					body: produced.body,
					digest: produced.digest,
					replayed: produced.replayed,
					deliveredTo,
				};
			});

		yield* Effect.forkScoped(
			Effect.forever(
				Effect.gen(function* () {
					const reachable =
						(yield* local.bindings().pipe(
							Effect.map((bindings) => bindings.some((b) => b.status === "active")),
							Effect.orElseSucceed(() => false),
						)) ||
						(deps.edge() !== undefined && (yield* readEdgeBindingIds(store)).length > 0);
					const meta = reachable
						? yield* accountMeta().pipe(Effect.orElseSucceed(() => undefined))
						: undefined;
					const nowMs = yield* Clock.currentTimeMillis;
					if (
						meta &&
						!(yield* chiefHalted(meta.chief_thread_id).pipe(Effect.orElseSucceed(() => true))) &&
						(yield* briefingDue(store, nowMs, meta.timezone))
					)
						yield* briefing({ dispatch: true }).pipe(
							Effect.catch((error) =>
								Effect.logWarning(`Morning briefing failed: ${error.message}`),
							),
						);
					yield* Effect.sleep(Math.max(1_000, deps.options?.sweepIntervalMs ?? 30_000));
				}),
			),
		);

		const adapterFor = (bindingId: string) => local.gateway.adapters.get(bindingId);
		const cardInteraction = (threadId: string, card: CardSpec) =>
			Effect.gen(function* () {
				const routed = yield* local.gateway.cards.routeCard({
					threadId,
					requestId: `interaction:${cardIdentity(card).id}`,
					frame: { t: "card.owner", card },
					adapterFor,
				});
				const unsent = yield* local.gateway.storage.read((state) =>
					Effect.succeed(
						routed.copies.filter(
							(copy) =>
								copy.groupId !== undefined && !state.cards.get(copy.outboundId)?.platformMessageId,
						),
					),
				);
				for (const groupId of new Set(unsent.map((copy) => copy.groupId as string))) {
					const copy = unsent.find((c) => c.groupId === groupId);
					const adapter = copy ? yield* adapterFor(copy.bindingId) : undefined;
					if (adapter) yield* local.gateway.cards.flushConfirmationGroup({ groupId, adapter });
				}
			});

		const raiseInteraction: HostChannelsService["raiseInteraction"] = ({ threadId, interaction }) =>
			Effect.gen(function* () {
				const origin = appOrigin();
				const link = origin ? new URL(`/t/${threadId}`, origin).href : undefined;
				const card = interactionCard(threadId, interaction, yield* Clock.currentTimeMillis, origin);
				if (card)
					yield* cardInteraction(threadId, card).pipe(
						Effect.catch((error) =>
							Effect.logWarning(`Interaction card was not sent: ${error.message}`),
						),
					);
				const hubPeer = deps.edge()?.hubPeer;
				const payload = record(interaction.payload);
				const id = text(interaction.id);
				const title = text(payload.title) ?? text(payload.tool);
				if (hubPeer && id && title)
					yield* hubPeer
						.push({
							notificationId: `ntf_${derivedKey("hudson/interaction-push/v1", threadId, id)}`,
							threadId,
							kind:
								payload.kind === "policy.confirm" || payload.kind === "approval"
									? "approval"
									: "question",
							urgency: "normal",
							title,
							body: text(payload.reason) ?? text(payload.body) ?? title,
							...(link ? { link } : {}),
						})
						.pipe(
							Effect.catch((error) =>
								Effect.logWarning(`Interaction push was not sent: ${error.message}`),
							),
						);
			});

		const withdrawInteraction: HostChannelsService["withdrawInteraction"] = ({
			threadId,
			interactionId,
			status,
		}) =>
			local.gateway.cards
				.resolveCardCopies({
					threadId,
					interactionId,
					outcome: status,
					answeredBy: "Hudson",
					answeredVia: "turn",
					adapterFor,
				})
				.pipe(
					Effect.catch((error) =>
						Effect.logWarning(`Interaction card was not withdrawn: ${error.message}`),
					),
					Effect.asVoid,
				);

		return {
			local,
			appOrigin,
			uploadGatewayFile,
			deliverChannelOutput,
			raiseInteraction,
			withdrawInteraction,
			notify: (params) =>
				Effect.gen(function* () {
					const at = yield* Clock.currentTimeMillis;
					return yield* local
						.notify({
							noticeId: params.noticeId,
							at,
							urgency: params.urgency,
							markdown: params.markdown,
							fromThreadId: params.threadId,
							...(params.foldKey ? { foldKey: params.foldKey } : {}),
							...(params.link ? { link: params.link } : {}),
						})
						.pipe(Effect.mapError(failure));
				}),
			getNoticePreferences,
			setNoticePreferences,
			briefing,
			answerCard,
		};
	});
}
