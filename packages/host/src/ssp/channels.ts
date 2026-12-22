import {
	type ChannelPlatform,
	ChannelPlatformSchema,
	type IdentityRecord,
	identityKey,
	routeKey,
} from "@hudson/channels";
import type { LocalBindingInput, LocalBindingView } from "@hudson/channels/local-runtime";
import { derivedKey } from "@hudson/protocol/crypto";
import { type SspParams, sspMethodTable } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { generateDaemonUlid } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { contracted, type SspDeps, type SspHandler, type SspHandlers } from "./context.ts";
import { getHostWaveServices } from "./host-services-registry.ts";

const decode = <M extends keyof typeof sspMethodTable>(method: M, params: unknown) =>
	Effect.try({
		try: () =>
			Schema.decodeUnknownSync(sspMethodTable[method].params as Schema.Decoder<unknown, never>)(
				params,
			) as Record<string, unknown>,
		catch: (error) =>
			new HostCallError({
				code: "invalid",
				message: error instanceof Error ? error.message : String(error),
			}),
	});

const ClockTime = Schema.String.pipe(Schema.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/u)));
const NoticePreferencesParams = Schema.Struct({
	quietHours: Schema.NullOr(Schema.Struct({ start: ClockTime, end: ClockTime })),
	timezone: Schema.optionalKey(Schema.String),
	order: Schema.optionalKey(Schema.Array(Schema.String)),
	focus: Schema.optionalKey(
		Schema.NullOr(
			Schema.Struct({
				threads: Schema.Array(Schema.String).pipe(Schema.check(Schema.isMaxLength(64))),
				until: Schema.Int,
			}),
		),
	),
});

const channelFailure = (error: { readonly message: string; readonly code?: string }) =>
	new HostCallError({
		code:
			error.code === "binding_not_found" || error.code === "card_not_found"
				? "not_found"
				: error.code === "invalid_argument" ||
						error.code === "binding_changed" ||
						error.code === "rejected" ||
						error.code === "invalid_packet"
					? "invalid"
					: "unavailable",
		message: error.message,
	});

const toStrangerPolicy = (policy: unknown): "ignore" | "pairing" =>
	policy === "silent" ? "ignore" : "pairing";

const bindingOut = (b: LocalBindingView) => ({
	bindingId: b.bindingId,
	platform: b.platform,
	label: b.label,
	runtime: b.runtime,
	listenerLive: b.listenerLive,
	status: b.status,
	strangerPolicy: b.strangerPolicy === "ignore" ? "silent" : b.strangerPolicy,
	createdAt: b.createdAt,
	updatedAt: b.updatedAt,
});

const SETUP_STEPS: Readonly<Partial<Record<ChannelPlatform, readonly string[]>>> = {
	telegram: [
		"This host polls Telegram for new messages; no webhook is needed.",
		"Run `hudson channel link <binding>` and send the code to the bot from your own account.",
	],
	slack: [
		"Enable Socket Mode on the Slack app and give it an app-level token with connections:write.",
		"Run `hudson channel link <binding>` and send the code to the app in a direct message.",
	],
	imessage: [
		"This host reads Messages through the imsg command; grant it Full Disk Access.",
		"Run `hudson channel link <binding>` and send the code from your own phone.",
	],
};

export const makeChannelsHandlers = (deps: SspDeps): SspHandlers => {
	const { channels, channelsBridge, identity, syncChannelBindingEpochs } = deps;
	const local = channels.local;
	const storage = local.gateway.storage;

	const ownedBinding = (bindingId: string) =>
		Effect.gen(function* () {
			const views = yield* local.bindings().pipe(Effect.mapError(channelFailure));
			const view = views.find((b) => b.bindingId === bindingId);
			if (!view)
				return yield* new HostCallError({
					code: "not_found",
					message: `Channel binding ${bindingId} is not served by this host.`,
				});
			return view;
		});

	const sendFromOwner: SspHandler = contracted(({ params, nowMs, reqId }) => {
		const post = params as SspParams<"channel.send">;
		return channels.deliverChannelOutput({
			threadId: post.threadId ?? "",
			bindingId: post.bindingId,
			requestId: reqId,
			frame: {
				t: "post",
				outboundId: `out_${generateDaemonUlid(nowMs)}`,
				conversationId: post.conversationId,
				markdown: post.markdown,
				...(post.replyTo !== undefined ? { replyTo: post.replyTo } : {}),
			},
		});
	});

	const createOrUpdate = (input: LocalBindingInput, withSetup: boolean) =>
		local.upsertBinding(input).pipe(
			Effect.mapError(channelFailure),
			Effect.map((view) => ({
				binding: bindingOut(view),
				...(withSetup && SETUP_STEPS[view.platform]
					? { setup: { steps: SETUP_STEPS[view.platform] ?? [] } }
					: {}),
			})),
		);

	return {
		"channel.bindings.list": ({ params }) =>
			Effect.gen(function* () {
				const p = yield* decode("channel.bindings.list", params);
				const filter = p.status as { readonly bindingId?: string } | undefined;
				const views = yield* local.bindings().pipe(Effect.mapError(channelFailure));
				const localIds = new Set(views.map((b) => b.bindingId));
				const gateway = deps.resolvedBindingIds
					.filter((id) => !localIds.has(id))
					.map((bindingId) => ({
						bindingId,
						platform: "gateway",
						label: bindingId,
						runtime: "gateway",
						status: "active",
						strangerPolicy: "pairing",
						createdAt: 0,
						updatedAt: 0,
					}));
				return {
					bindings: [...views.map(bindingOut), ...gateway].filter(
						(b) => filter?.bindingId === undefined || b.bindingId === filter.bindingId,
					),
				};
			}),
		"channel.binding.create": ({ params, nowMs }) =>
			Effect.gen(function* () {
				const p = yield* decode("channel.binding.create", params);
				if (p.runtime !== "local")
					return yield* new HostCallError({
						code: "unsupported",
						message:
							p.runtime === "gateway"
								? "Gateway bindings are created on the account gateway with admin device authority."
								: "Listener bindings are enrolled on the listener host and forward to the account gateway.",
					});
				const platform = Schema.decodeUnknownOption(ChannelPlatformSchema)(p.platform);
				if (platform._tag === "None" || !["telegram", "slack", "imessage"].includes(platform.value))
					return yield* new HostCallError({
						code: "unsupported",
						message: "This host runs Telegram, Slack Socket Mode and Messages bindings locally.",
					});
				return yield* createOrUpdate(
					{
						bindingId: `bnd_${generateDaemonUlid(nowMs)}`,
						platform: platform.value,
						label: String(p.label),
						secrets: p.secrets as Record<string, string>,
						...(p.strangerPolicy ? { strangerPolicy: toStrangerPolicy(p.strangerPolicy) } : {}),
					},
					true,
				);
			}),
		"channel.binding.update": ({ params }) =>
			Effect.gen(function* () {
				const p = yield* decode("channel.binding.update", params);
				const current = yield* ownedBinding(String(p.bindingId));
				if (p.runtime !== undefined && p.runtime !== "local")
					return yield* new HostCallError({
						code: "unsupported",
						message: "A local binding stays local; create a gateway binding instead.",
					});
				const updated = yield* createOrUpdate(
					{
						bindingId: current.bindingId,
						platform: current.platform,
						label: typeof p.label === "string" ? p.label : current.label,
						secrets: (p.secrets ?? {}) as Record<string, string>,
						strangerPolicy: p.strangerPolicy
							? toStrangerPolicy(p.strangerPolicy)
							: current.strangerPolicy === "ignore"
								? "ignore"
								: "pairing",
						status: (p.status ?? (current.status === "paused" ? "paused" : "active")) as
							| "active"
							| "paused",
					},
					false,
				);
				return { binding: updated.binding };
			}),
		"channel.binding.remove": ({ params }) =>
			Effect.gen(function* () {
				const p = yield* decode("channel.binding.remove", params);
				yield* ownedBinding(String(p.bindingId));
				yield* local.removeBinding(String(p.bindingId)).pipe(Effect.mapError(channelFailure));
				return {};
			}),
		"channel.binding.check": ({ params, nowMs }) =>
			Effect.gen(function* () {
				const p = yield* decode("channel.binding.check", params);
				const view = yield* ownedBinding(String(p.bindingId));
				const adapter = yield* local.gateway.adapters.get(view.bindingId);
				const inbound =
					view.status !== "active" ? view.status : view.listenerLive ? "ok" : "connecting";
				if (!p.send || !adapter)
					return {
						checks: { credential: adapter ? "ok" : "missing", inbound, outbound: "not_tested" },
					};
				const owner = yield* storage
					.read((state) =>
						Effect.succeed(
							[...state.identities.values()].find(
								(i) => i.bindingId === view.bindingId && i.principalKind === "owner",
							),
						),
					)
					.pipe(Effect.mapError(channelFailure));
				if (!owner)
					return {
						checks: { credential: "ok", inbound, outbound: "no_owner" },
						detail: "Link your own account first so the test has somewhere to go.",
					};
				const room = yield* adapter
					.perform({
						kind: "openDM",
						bindingId: view.bindingId,
						generation: adapter.generation,
						userId: owner.platformUserId,
					})
					.pipe(Effect.mapError(channelFailure));
				const sent = yield* local
					.deliver({
						bindingId: view.bindingId,
						frame: {
							t: "post",
							outboundId: `out_${generateDaemonUlid(nowMs)}`,
							conversationId: room.kind === "room" && room.room ? room.room : owner.platformUserId,
							markdown: "Hudson is connected to this channel.",
						},
					})
					.pipe(Effect.result);
				return sent._tag === "Success" && sent.success.appliedRevision >= 1
					? { checks: { credential: "ok", inbound, outbound: "ok" } }
					: {
							checks: { credential: "ok", inbound, outbound: "failed" },
							...(sent._tag === "Failure" ? { detail: sent.failure.message } : {}),
						};
			}),
		"channel.link.begin": ({ params, reqId }) =>
			Effect.gen(function* () {
				const p = yield* decode("channel.link.begin", params);
				yield* ownedBinding(String(p.bindingId));
				const issued = yield* local.gateway.contacts
					.issueLinkCode({
						bindingId: String(p.bindingId),
						requestId: reqId,
						principalId: identity.principalId,
					})
					.pipe(Effect.mapError(channelFailure));
				return { code: issued.code, expiresAt: issued.expiresAt, instructions: issued.instruction };
			}),
		"channel.identities.list": ({ params }) =>
			Effect.gen(function* () {
				const p = yield* decode("channel.identities.list", params);
				const bindingId = String(p.bindingId);
				return yield* storage
					.read((state) =>
						Effect.succeed({
							identities: [...state.identities.values()]
								.filter((i) => i.bindingId === bindingId)
								.map((i) => ({
									platformUserId: i.platformUserId,
									principalKind: i.principalKind,
									principalId: i.principalId,
									...(i.display !== null ? { display: i.display } : {}),
									linkedAt: i.linkedAt,
									linkedBy: i.linkedBy,
								})),
							strangers: [...state.strangers.values()]
								.filter((s) => s.bindingId === bindingId)
								.map((s) => ({
									platformUserId: s.platformUserId,
									firstSeen: s.firstSeen,
									lastSeen: s.lastSeen,
									count: s.count,
								})),
						}),
					)
					.pipe(Effect.mapError(channelFailure));
			}),
		"channel.identity.approve": ({ params, nowMs }) =>
			Effect.gen(function* () {
				const p = yield* decode("channel.identity.approve", params);
				const bindingId = String(p.bindingId);
				yield* ownedBinding(bindingId);
				const platformUserId = String(p.platformUserId);
				const principalId = `ctc_${derivedKey("hudson/channel-contact/v1", bindingId, platformUserId)}`;
				yield* storage
					.transact((state) =>
						Effect.sync(() => {
							const key = identityKey(bindingId, platformUserId);
							const existing = state.identities.get(key);
							if (existing?.principalKind === "owner") return;
							const next: IdentityRecord = {
								bindingId,
								platformUserId,
								principalKind: "known_contact",
								principalId,
								display: typeof p.display === "string" ? p.display : (existing?.display ?? null),
								aliases: existing?.aliases ?? [],
								linkedAt: existing?.linkedAt ?? nowMs,
								linkedBy: "owner_device",
							};
							state.identities.set(key, next);
							state.strangers.delete(key);
						}),
					)
					.pipe(Effect.mapError(channelFailure));
				return { principalId };
			}),
		"channel.identity.remove": ({ params }) =>
			Effect.gen(function* () {
				const p = yield* decode("channel.identity.remove", params);
				yield* ownedBinding(String(p.bindingId));
				yield* storage
					.transact((state) =>
						Effect.sync(() => {
							state.identities.delete(identityKey(String(p.bindingId), String(p.platformUserId)));
						}),
					)
					.pipe(Effect.mapError(channelFailure));
				return {};
			}),
		"channel.routes.list": ({ params }) =>
			Effect.gen(function* () {
				const p = yield* decode("channel.routes.list", params);
				return yield* storage
					.read((state) =>
						Effect.succeed({
							routes: [...state.routes.values()]
								.filter((r) => p.bindingId === undefined || r.bindingId === p.bindingId)
								.map((r) => ({
									bindingId: r.bindingId,
									matchKind: r.matchKind,
									matchValue: r.matchValue,
									targetKind: r.targetKind,
									...(r.targetId !== null ? { targetId: r.targetId } : {}),
									busyMode: r.busyMode,
									observeAmbient: r.observeAmbient,
								})),
						}),
					)
					.pipe(Effect.mapError(channelFailure));
			}),
		"channel.route.put": ({ params }) =>
			Effect.gen(function* () {
				const p = yield* decode("channel.route.put", params);
				const route = p.route as {
					readonly bindingId: string;
					readonly matchKind: "conversation" | "channel" | "binding";
					readonly matchValue: string;
					readonly targetKind: "chief" | "manager" | "events_only";
					readonly targetId?: string;
					readonly busyMode: "followUp" | "steer";
					readonly observeAmbient: boolean;
				};
				yield* ownedBinding(route.bindingId);
				yield* local.gateway.delivery
					.setRoute({
						bindingId: route.bindingId,
						matchKind: route.matchKind,
						matchValue: route.matchValue,
						targetKind: route.targetKind,
						targetId: route.targetId ?? null,
						busyMode: route.busyMode,
						observeAmbient: route.observeAmbient,
					})
					.pipe(Effect.mapError(channelFailure));
				return {};
			}),
		"channel.route.remove": ({ params }) =>
			Effect.gen(function* () {
				const p = yield* decode("channel.route.remove", params);
				yield* ownedBinding(String(p.bindingId));
				yield* storage
					.transact((state) =>
						Effect.sync(() => {
							state.routes.delete(
								routeKey(String(p.bindingId), String(p.matchKind), String(p.matchValue)),
							);
						}),
					)
					.pipe(Effect.mapError(channelFailure));
				return {};
			}),
		"channel.notices.list": ({ params }) =>
			Effect.gen(function* () {
				const p = yield* decode("channel.notices.list", params);
				const limit = typeof p.limit === "number" ? p.limit : 50;
				const before = typeof p.cursor === "string" ? Number(p.cursor) : Number.POSITIVE_INFINITY;
				const all = yield* local.notices().pipe(Effect.mapError(channelFailure));
				const page = all.filter((n) => n.seq < before).slice(0, limit);
				const last = page.at(-1);
				return {
					notices: page.map((n) => ({
						noticeId: n.noticeId,
						at: n.at,
						urgency: n.urgency,
						markdown: n.markdown,
						...(n.foldKey !== null ? { foldKey: n.foldKey } : {}),
						...(n.link !== null ? { link: n.link } : {}),
						fromThreadId: n.fromThreadId,
						disposition: n.disposition,
						...(n.bindingId !== null ? { bindingId: n.bindingId } : {}),
					})),
					...(last && all.some((n) => n.seq < last.seq) ? { nextCursor: String(last.seq) } : {}),
				};
			}),
		"channel.notify.preferences.get": () => channels.getNoticePreferences(),
		"channel.notify.preferences": ({ req, params }) =>
			Effect.gen(function* () {
				if (!req.isOwnerSocket)
					return yield* new HostCallError({
						code: "forbidden",
						message: "Only the owner sets when Hudson may interrupt.",
					});
				const prefs = yield* Schema.decodeUnknownEffect(NoticePreferencesParams)(params).pipe(
					Effect.mapError(
						(error) => new HostCallError({ code: "invalid", message: error.message }),
					),
				);
				const saved = yield* channels.setNoticePreferences(prefs);
				const firewall = getHostWaveServices(deps.store)?.attentionFirewall;
				if (firewall) {
					yield* firewall.setFocusedThread(prefs.focus?.threads[0] ?? null);
				}
				return saved;
			}),
		"chief.briefing": contracted(({ params }) =>
			Effect.gen(function* () {
				const { dispatch } = params as SspParams<"chief.briefing">;
				const briefing = yield* channels.briefing({ dispatch: dispatch === true });
				return { briefing };
			}),
		),
		"channel.sync": contracted(() =>
			Effect.gen(function* () {
				yield* syncChannelBindingEpochs();
				return { syncedBindingIds: deps.resolvedBindingIds };
			}),
		),
		"channel.send": sendFromOwner,
		"channel.reply": sendFromOwner,
		"channel.card.answer": contracted(({ params, reqId }) =>
			Effect.gen(function* () {
				const answer = params as SspParams<"channel.card.answer">;
				const outcome = yield* channelsBridge.answerCardCas({
					interactionId: answer.interactionId,
					bindingId: answer.bindingId ?? "local",
					platformMessageId: answer.platformMessageId ?? reqId,
					expectedRevision: answer.expectedRevision,
					actor: answer.actor ?? identity.principalId,
					choice: answer.choice,
					...(answer.threadId !== undefined ? { threadId: answer.threadId } : {}),
					...(answer.answerId !== undefined ? { answerId: answer.answerId } : {}),
					...(answer.resolution !== undefined ? { resolution: answer.resolution } : {}),
				});
				if (outcome.accepted) deps.triggerDeliveryWake();
				return outcome;
			}),
		),
	};
};
