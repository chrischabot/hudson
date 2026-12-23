import { join } from "node:path";
import {
	type BindingRecord,
	channelProfile,
	makeChannelGateway,
	makeSlackAdapter,
	makeTelegramAdapter,
	publishHomeDecision,
} from "@hudson/channels";
import {
	buttonData,
	cardOptions,
	executiveDecisionCard,
	sealCardSpec,
} from "@hudson/channels/cards";
import { acquireSqliteChannelStorage } from "@hudson/channels/local";
import { encodeUlidAt } from "@hudson/channels/profiles";
import { signDecisionHandoff } from "@hudson/control/decision-handoff";
import { PublishedDecision, RoutedDecision } from "@hudson/protocol/decisions-executive";
import { EventSourceId } from "@hudson/protocol/ids";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type { startHost } from "./host.ts";
import { until } from "./host.ts";
import { webhookQueue } from "./webhook.ts";

export function pairedEdge(
	resources: AsyncDisposableStack,
	account = `acct_${"c".repeat(26)}`,
	slack?: { origin: string; key: string },
) {
	const bindingId = slack ? "bnd_slack" : "bnd_telegram",
		pending: { burstId: string; bindingId: string; hostId: string; offer: string }[] = [],
		acks: string[] = [];
	let sync:
		| ((input: {
				hostId: string;
				targetKey: string;
				epoch: number;
				threadId?: string;
				state: "settled";
		  }) => Promise<boolean>)
		| undefined;
	let publish: ((raw: unknown) => Promise<boolean>) | undefined;
	let detached = false;
	const whileAttached = async <T>(work: Promise<T> | undefined) => {
		try {
			return await work;
		} catch (error) {
			if (detached) return undefined;
			throw error;
		}
	};
	const queue = webhookQueue(resources, account);
	const hookCalls: { method: string; hookId: string }[] = [];
	const posts: {
		id: number;
		text: string;
		buttons: { value: string; label: string }[];
		keyboard: { text: string; callback_data?: string; url?: string }[][];
	}[] = [];
	const slackMessages: { blocks: { elements?: { url?: string; action_id?: string }[] }[] }[] = [];
	let counter = 0;
	const control = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const path = new URL(req.url).pathname;
			if (path.endsWith("/conversations.open"))
				return Response.json({ ok: true, channel: { id: "D1001" } });
			if (path.endsWith("/chat.postMessage")) {
				slackMessages.push(await req.json());
				return Response.json({ ok: true, ts: `${String(slackMessages.length)}.01` });
			}
			if (path.startsWith("/bot") && path.endsWith("/sendMessage")) {
				const body = await req.json(),
					keyboard = body.reply_markup?.inline_keyboard ?? [],
					id = posts.length + 1;
				posts.push({
					id,
					text: String(body.text).replace(/\\(.)/gu, "$1"),
					keyboard,
					buttons: keyboard
						.flat()
						.filter((b: { callback_data?: string }) => b.callback_data)
						.map((b: { callback_data: string; text: string }) => ({
							value: b.callback_data,
							label: b.text,
						})),
				});
				return Response.json({ ok: true, result: { message_id: id } });
			}
			if (path.startsWith("/bot")) return Response.json({ ok: true, result: {} });
			if (path === "/v1/token")
				return Response.json({ access_token: "loopback-carrier", expires_in: 900 });
			if (path.endsWith("/epoch")) {
				const body = await req.json();
				return Response.json({}, { status: (await whileAttached(sync?.(body))) ? 200 : 409 });
			}
			if (path.endsWith("/decisions")) {
				const body = await req.json();
				return Response.json({ published: (await whileAttached(publish?.(body))) ?? false });
			}
			const hookRoute = /^\/v1\/accounts\/[^/]+\/events(?:\/([^/]+))?$/u.exec(path);
			if (hookRoute && req.method === "POST") {
				const body = await req.json();
				hookCalls.push({ method: "POST", hookId: body.hookId });
				return Response.json(await queue.register(body), { status: 201 });
			}
			if (hookRoute?.[1] && req.method === "DELETE") {
				hookCalls.push({ method: "DELETE", hookId: hookRoute[1] });
				return (await queue.remove(hookRoute[1]))
					? Response.json({ deleted: true })
					: Response.json({}, { status: 404 });
			}
			if (path.endsWith("/events/offers/ack")) {
				await queue.ack((await req.json()).eventIds);
				return Response.json({});
			}
			if (path.includes("/events/offers")) return Response.json({ offers: await queue.list() });
			if (path.endsWith("/offers") || path.endsWith("/offers/flush"))
				return Response.json({ offers: pending });
			if (path.includes("/offers/") && path.endsWith("/ack")) {
				acks.push(String((await req.json()).submissionId));
				pending.length = 0;
			}
			return Response.json({});
		},
	});
	resources.defer(() => control.stop(true));
	return {
		config: { binding: bindingId, account, origin: control.url.origin },
		async source(
			host: Awaited<ReturnType<typeof startHost>>,
			scope: string,
			provider: "sentry" | "github" = "sentry",
			enroll?: (source: string) => Promise<string>,
		) {
			const source = Schema.decodeUnknownSync(EventSourceId)(
				`src_${encodeUlidAt(Date.now() + ++counter)}`,
			);
			return queue.source(host, scope, source, provider, await enroll?.(source));
		},
		acks,
		hookCalls,
		bind: queue.bind,
		deliver: queue.deliver,
		hook: queue.hook,
		url: queue.hookUrl,
		async attach(host: Awaited<ReturnType<typeof startHost>>) {
			const scope = await Effect.runPromise(Scope.make());
			detached = false;
			resources.defer(async () => {
				detached = true;
				sync = undefined;
				publish = undefined;
				await Effect.runPromise(Scope.close(scope, Exit.void));
			});
			const pub = await crypto.subtle.importKey(
				"jwk",
				(await host.call("host.identity")).kxPublicJwk as JsonWebKey,
				{ name: "ECDH", namedCurve: "P-256" },
				true,
				[],
			);
			const auth = "local-signed-webhook";
			return Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* acquireSqliteChannelStorage(
						join(host.home, "paired-channel.sqlite"),
					);
					const ingressKey = crypto.getRandomValues(new Uint8Array(32));
					const gw = yield* makeChannelGateway(storage, {
						accountId: account,
						ingressKey,
						inboundPublicKey: () => Effect.succeed({ key: pub, epoch: 1 }),
						hostFor: () => Effect.succeed(host.hostId),
						managerNamed: () => Effect.succeed(null),
					});
					const binding: BindingRecord = {
						bindingId,
						accountId: account,
						platform: slack ? "slack" : "telegram",
						runtime: "gateway",
						status: "active",
						generation: 1,
						strangerPolicy: "pairing",
						profile: channelProfile(slack ? "slack" : "telegram"),
						credentials: slack
							? { botToken: "local-slack", signingSecret: auth, botUserId: "UBOT1" }
							: {
									webhookSecret: auth,
									botToken: "111111:local",
									botUsername: "hudson_bot",
								},
						credentialsSealed: new Uint8Array(),
						linkAddress: "@hudson_bot",
						createdAt: Date.now(),
						updatedAt: Date.now(),
					};
					const adapter = slack
						? makeSlackAdapter(binding, { apiBaseUrl: control.url.origin })
						: makeTelegramAdapter(binding, {
								apiBaseUrl: control.url.origin,
								ownerAllowList: () => new Set(["1001"]),
							});
					yield* gw.registerBinding(binding, () => Effect.succeed(adapter));
					const owner = "1001";
					const link = yield* gw.contacts.issueLinkCode({
						bindingId,
						requestId: "pair",
						principalId: "p_owner123456789012345",
					});
					yield* gw.contacts.claimLinkCode({
						bindingId,
						userId: owner,
						code: link.code,
						direct: true,
						bot: false,
					});
					sync = async (q) => {
						if (!q.threadId || host.hostId !== q.hostId) return false;
						const row = (await host.call("thread.get", { threadId: q.threadId })).thread as {
							placement_epoch: number;
							project_id: string | null;
							account_id: string | null;
						};
						if (
							row.placement_epoch !== q.epoch ||
							q.targetKey !== (row.project_id ? `project:${row.project_id}` : "account")
						)
							return false;
						await Effect.runPromise(gw.delivery.setHomeMoveState(q));
						return true;
					};
					const receive = (
						post: (typeof posts)[number],
						index: number,
						user: number,
						id: number,
					) => {
						const button = post.buttons[index];
						if (!button) throw new Error(`Missing button at index ${index}`);
						return gw.receivePacket({
							bindingId,
							generation: 1,
							transport: "webhook",
							method: "POST",
							url: control.url.href,
							headers: { "x-telegram-bot-api-secret-token": auth },
							receivedAt: Date.now(),
							body: new TextEncoder().encode(
								JSON.stringify({
									update_id: id,
									callback_query: {
										id: String(id),
										from: { id: user, is_bot: false },
										message: { message_id: post.id, chat: { id: user, type: "private" } },
										data: button.value,
									},
								}),
							),
						});
					};

					const published = new Map<string, typeof PublishedDecision.Type>();
					const sent = new Map<string, Promise<unknown>>();
					publish = (raw) => {
						const data = Schema.decodeUnknownSync(PublishedDecision)(raw);
						published.set(data.card.id, data);
						const sending = Effect.runPromise(
							publishHomeDecision(
								gw,
								account,
								bindingId,
								host.hostId,
								data,
								slack?.origin ?? "https://hudson.test",
								slack
									? (link) =>
											signDecisionHandoff(
												link,
												Schema.decodeUnknownSync(RoutedDecision)(raw).room,
												slack.key,
											)
									: undefined,
							).pipe(Effect.map((r) => r.state === "sent" && r.copies.length > 0)),
						);
						sent.set(
							data.card.id,
							sending.catch(() => undefined),
						);
						return sending;
					};
					let message = 0;
					return {
						posts: posts,
						slackMessages,
						pressLegacyButton: async (
							decision: string,
							index: number,
							post: (typeof posts)[number],
						) =>
							Effect.runPromise(
								Effect.gen(function* () {
									const entry = published.get(decision);
									if (!entry) throw new Error(`Missing published decision: ${decision}`);
									yield* Effect.promise(async () => sent.get(decision));
									const { scope, card, seat, createdAt } = entry;
									const spec = executiveDecisionCard(
										scope,
										seat.thread,
										card,
										`hudson://p/${scope}`,
										createdAt,
										seat,
									);
									const option = cardOptions(spec)[index];
									if (option === undefined)
										throw new Error(`Missing card option at index ${index}`);
									const optionLabel = card.options[index];
									if (optionLabel === undefined)
										throw new Error(`Missing card option label at index ${index}`);
									const value = yield* storage.transact((state) =>
										Effect.gen(function* () {
											const row = [...state.cards.values()].find(
												(r) => r.interactionId === decision && r.threadId === seat.thread,
											);
											if (!row) throw new Error(`Missing card row for decision ${decision}`);
											state.cards.set(row.outboundId, {
												...row,
												kind: "decision",
												specSealed: yield* sealCardSpec(ingressKey, account, row.outboundId, spec),
											});
											return buttonData(row.shortId, index, spec, option);
										}),
									);
									return yield* receive(
										{ ...post, buttons: [{ label: optionLabel, value }] },
										0,
										1001,
										++message,
									);
								}),
							),
						post: async (text: string) =>
							until(async () => posts.find((p) => p.text.includes(text))),
						choose: async (index: number, user = 1001, post?: (typeof posts)[number]) =>
							Effect.runPromise(
								Effect.gen(function* () {
									const targetPost = post ?? posts.at(-1);
									if (!targetPost) throw new Error("No post available to choose from");
									const result = yield* receive(targetPost, index, user, ++message);
									const [intake] = result.intakeOutcomes;
									if (user !== 1001) return false;
									if (intake?.kind !== "burst")
										throw Error(`No verified offer: ${JSON.stringify(result.cardOutcomes)}`);
									yield* gw.delivery.offerBurst(intake.burstId, (hostId, bytes) =>
										Effect.sync(() => {
											pending.push({
												burstId: intake.burstId,
												bindingId,
												hostId,
												offer: Buffer.from(bytes).toString("base64url"),
											});
										}),
									);
									return true;
								}),
							),
					};
				}).pipe(Scope.provide(scope)),
			);
		},
	};
}
