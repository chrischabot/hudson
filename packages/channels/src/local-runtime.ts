import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	randomBytes,
	toOwnedBytes,
} from "@hudson/protocol/crypto";
import { openObject } from "@hudson/protocol/hpke";
import type { DecideEffect } from "@hudson/shared/decisions";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import {
	CARRIER_REQUEST_TIMEOUT_MS,
	type CarrierFetch,
	type LocalMacMessagesTransport,
	makeChannelAdapter,
	pollTelegramUpdates,
} from "./adapters.ts";
import {
	type BindingRecord,
	CarrierFailure,
	type CarrierPacket,
	type StrangerPolicy,
} from "./algebra.ts";
import type { AcceptedCardAnswer } from "./card-answer.ts";
import {
	type ChannelHomeService,
	makeChannelHome,
	type OpenedChannelOffer,
	type RenderedOwnerEnvelope,
} from "./delivery.ts";
import { type ChannelGatewayService, makeChannelGateway } from "./gateway.ts";
import { type ListenerIdentity, makeChannelListener } from "./listener.ts";
import { acquireSqliteChannelStorage } from "./local.ts";
import type { MirrorFrame } from "./mirror.ts";
import { gatewayNoticeDispatcher } from "./notice-dispatch.ts";
import type {
	AgentNoticeInput,
	MorningBriefingDispatchResult,
	NoticePreferencesInput,
} from "./notifications.ts";
import { OUTBOX_ABANDONMENT_MS } from "./outbox.ts";
import { ChannelError, type ChannelPlatform, channelProfile } from "./profiles.ts";
import type { ChannelTarget, NoticeRecord } from "./storage.ts";
import type { StreamAcceptResult } from "./streams.ts";

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();
const OUTBOX_LANE_CONCURRENCY = 4;
const UNDECIDED = { answers: [], transport: "utility_responses", chunks: 0 } as const;
const RETRYABLE_CHANNEL_ERRORS = new Set<string>([
	"storage_failed",
	"crypto_failed",
	"destination_unavailable",
	"rate_limited",
	"cas_conflict",
	"carrier_ambiguous",
	"carrier_transport",
]);
const RETRYABLE_CARRIER_FAILURES = new Set<string>([
	"unavailable",
	"throttled",
	"ambiguous",
	"transport_error",
]);

function isRetryableReceiveFailure(failure: ChannelError | CarrierFailure): boolean {
	if (failure._tag === "ChannelError") {
		return RETRYABLE_CHANNEL_ERRORS.has(failure.code);
	}
	return (
		RETRYABLE_CARRIER_FAILURES.has(failure.code) ||
		(failure.statusCode !== undefined && (failure.statusCode >= 500 || failure.statusCode === 429))
	);
}

interface LocalChannelHomePorts {
	readonly epochFor: (target: ChannelTarget) => Effect.Effect<number, ChannelError>;
	readonly threadFor: (target: ChannelTarget) => Effect.Effect<string, ChannelError>;
	readonly managerNamed: (name: string) => Effect.Effect<string | null, ChannelError>;
	readonly insertDelivery: (params: {
		readonly threadId: string;
		readonly burstId: string;
		readonly offer: OpenedChannelOffer;
		readonly rendered: RenderedOwnerEnvelope;
	}) => Effect.Effect<{ readonly submissionId: string; readonly settled?: boolean }, ChannelError>;
}

interface LocalChannelRuntimeConfig {
	readonly accountId: string;
	readonly hostId: string;
	readonly directory: string;
	readonly inboundPublicKey: Uint8Array<ArrayBuffer>;
	readonly inboundPrivateKey: Uint8Array<ArrayBuffer>;
	readonly home: LocalChannelHomePorts;
	readonly fetch?: CarrierFetch;
	readonly imsgCommand?: readonly string[];
	readonly decide?: DecideEffect<unknown>;
	readonly onCardAnswer?: (answer: AcceptedCardAnswer, bindingId: string) => Effect.Effect<void>;
	readonly sweepIntervalMs?: number;
	readonly telegramPollTimeoutSec?: number;
	readonly imsgRpcTimeoutMs?: number;
}

export interface LocalBindingInput {
	readonly bindingId: string;
	readonly platform: ChannelPlatform;
	readonly label: string;
	readonly secrets: Readonly<Record<string, string>>;
	readonly strangerPolicy?: StrangerPolicy;
	readonly status?: "active" | "paused";
}

export interface LocalBindingView {
	readonly bindingId: string;
	readonly platform: ChannelPlatform;
	readonly label: string;
	readonly runtime: "local";
	readonly status: string;
	readonly strangerPolicy: string;
	readonly listenerLive: boolean;
	readonly createdAt: number;
	readonly updatedAt: number;
}

export interface LocalChannelRuntime {
	readonly gateway: ChannelGatewayService;
	readonly home: ChannelHomeService;
	readonly upsertBinding: (
		input: LocalBindingInput,
	) => Effect.Effect<LocalBindingView, ChannelError | CarrierFailure>;
	readonly removeBinding: (bindingId: string) => Effect.Effect<boolean, ChannelError>;
	readonly bindings: () => Effect.Effect<readonly LocalBindingView[], ChannelError>;
	readonly owns: (bindingId: string) => Effect.Effect<boolean, ChannelError>;
	readonly deliver: (params: {
		readonly bindingId: string;
		readonly fromThreadId?: string;
		readonly frame: MirrorFrame;
	}) => Effect.Effect<StreamAcceptResult, ChannelError | CarrierFailure>;
	readonly notify: (input: AgentNoticeInput) => Effect.Effect<
		{
			readonly noticeId: string;
			readonly seq: number;
			readonly disposition: NoticeRecord["disposition"];
		},
		ChannelError
	>;
	readonly setPreferences: (
		input: NoticePreferencesInput,
	) => Effect.Effect<{ readonly applied: boolean }, ChannelError>;
	readonly notices: () => Effect.Effect<readonly NoticeRecord[], ChannelError>;
	readonly briefing: (input: {
		readonly occurrenceKey: string;
		readonly markdown: string;
		readonly fromThreadId: string;
	}) => Effect.Effect<MorningBriefingDispatchResult, ChannelError>;
	readonly sweep: () => Effect.Effect<void>;
}

interface BindingWorker {
	readonly scope: Scope.Closeable;
	readonly generation: number;
	live: boolean;
}

interface ImsgClient {
	readonly call: (method: string, params: object) => Effect.Effect<unknown, CarrierFailure>;
	readonly messages: Queue.Queue<Record<string, unknown>, CarrierFailure>;
}

const carrierError = (platform: ChannelPlatform, message: string) =>
	new CarrierFailure({ code: "unavailable", message, platform });

function loadIngressKey(directory: string): Uint8Array<ArrayBuffer> {
	const path = join(directory, "ingress.key");
	if (existsSync(path)) return toOwnedBytes(base64UrlDecode(readFileSync(path, "utf8").trim()));
	const key = toOwnedBytes(randomBytes(32));
	writeFileSync(path, base64UrlEncode(key), { mode: 0o600, flag: "wx" });
	chmodSync(path, 0o600);
	return key;
}

function packetFrom(binding: BindingRecord, frame: Record<string, unknown>): CarrierPacket {
	return {
		bindingId: binding.bindingId,
		generation: binding.generation,
		method: frame.method === "POST" || frame.method === "GET" ? frame.method : "EVENT",
		url: String(frame.url ?? ""),
		headers: (frame.headers ?? {}) as Readonly<Record<string, string>>,
		body: toOwnedBytes(base64UrlDecode(String(frame.body ?? ""))),
		receivedAt: Number(frame.receivedAt ?? 0),
		transport: frame.transport as CarrierPacket["transport"],
	};
}

function frameOf(packet: CarrierPacket): Record<string, unknown> {
	return {
		method: packet.method,
		url: packet.url,
		headers: packet.headers,
		body: base64UrlEncode(packet.body),
		receivedAt: packet.receivedAt,
		transport: packet.transport,
	};
}

function imsgPacketBody(m: Record<string, unknown>): Record<string, unknown> {
	const chatGuid = String(m.chat_guid ?? "");
	const attachments = Array.isArray(m.attachments)
		? (m.attachments as Record<string, unknown>[])
		: [];
	const text = [
		typeof m.text === "string" ? m.text : "",
		...attachments.map(
			(a) =>
				`[Attachment ${String(a.transfer_name || a.mime_type || "file")}${a.missing ? " unavailable" : " on the signed-in Mac"}]`,
		),
	]
		.filter(Boolean)
		.join("\n");
	const reply = m.reply_to_guid ?? m.thread_originator_guid;
	return {
		guid: typeof m.guid === "string" && m.guid ? m.guid : String(m.id),
		sender: m.sender,
		...(typeof m.sender_name === "string" ? { displayName: m.sender_name } : {}),
		chatGuid,
		senderVerified: true,
		isGroup: typeof m.is_group === "boolean" ? m.is_group : !chatGuid.includes(";-;"),
		text,
		isFromMe: m.is_from_me === true,
		...(typeof reply === "string" && reply ? { replyToGuid: reply } : {}),
		attachments: [],
	};
}

function startImsgClient(
	command: readonly string[],
	rpcTimeoutMs = 1_500,
): Effect.Effect<ImsgClient, CarrierFailure, Scope.Scope> {
	return Effect.gen(function* () {
		const timeoutMs = Math.max(1, rpcTimeoutMs);
		const messages = yield* Queue.unbounded<Record<string, unknown>, CarrierFailure>();
		const pending = new Map<number, (outcome: { ok: boolean; value: unknown }) => void>();
		let nextId = 1;
		let closed = false;
		let stdoutDone = false;
		let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;
		let procRef: Bun.Subprocess<"pipe", "pipe", "ignore"> | undefined;

		const clearExitDrainTimer = () => {
			if (exitDrainTimer !== undefined) {
				clearTimeout(exitDrainTimer);
				exitDrainTimer = undefined;
			}
		};

		const rejectPending = (reason: string) => {
			closed = true;
			const waiters = [...pending.values()];
			pending.clear();
			for (const settle of waiters) settle({ ok: false, value: reason });
		};

		const teardown = (reason: string) => {
			rejectPending(reason);
			Queue.failCauseUnsafe(messages, Cause.fail(carrierError("imessage", reason)));
			if (procRef && procRef.exitCode === null && !procRef.killed) {
				try {
					procRef.kill();
				} catch {}
			}
		};

		const child = yield* Effect.acquireRelease(
			Effect.try({
				try: () => {
					const proc = Bun.spawn([...command], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
					procRef = proc;
					return proc;
				},
				catch: (error) =>
					carrierError(
						"imessage",
						`Failed starting imsg: ${error instanceof Error ? error.message : String(error)}`,
					),
			}),
			() =>
				Effect.sync(() => {
					stdoutDone = true;
					clearExitDrainTimer();
					teardown("imsg stopped");
					Queue.shutdownUnsafe(messages);
				}),
		);

		void child.exited.then(() => {
			rejectPending("imsg exited");
			if (!stdoutDone && exitDrainTimer === undefined) {
				exitDrainTimer = setTimeout(() => {
					exitDrainTimer = undefined;
					teardown("imsg exited");
				}, 50);
			}
		});

		void (async () => {
			const streamDecoder = new TextDecoder("utf-8", { fatal: false });
			let buffered = "";
			const reader = child.stdout.getReader();
			try {
				for (;;) {
					const { value: chunk, done } = await reader.read();
					if (done) {
						buffered += streamDecoder.decode();
						break;
					}
					buffered += streamDecoder.decode(chunk, { stream: true });
					for (
						let newline = buffered.indexOf("\n");
						newline >= 0;
						newline = buffered.indexOf("\n")
					) {
						const line = buffered.slice(0, newline).trim();
						buffered = buffered.slice(newline + 1);
						if (!line) continue;
						let frame: Record<string, unknown>;
						try {
							frame = JSON.parse(line) as Record<string, unknown>;
						} catch {
							continue;
						}
						if (typeof frame.id === "number" && pending.has(frame.id)) {
							const settle = pending.get(frame.id);
							pending.delete(frame.id);
							settle?.(
								frame.error === undefined
									? { ok: true, value: frame.result }
									: { ok: false, value: frame.error },
							);
						} else if (frame.method === "message") {
							const message = (frame.params as { message?: unknown } | undefined)?.message;
							if (message && typeof message === "object")
								Queue.offerUnsafe(messages, message as Record<string, unknown>);
						}
					}
				}
			} catch {
			} finally {
				stdoutDone = true;
				clearExitDrainTimer();
				teardown("imsg exited");
				try {
					reader.releaseLock();
				} catch {}
			}
		})();

		const call = (method: string, params: object) =>
			Effect.suspend(() => {
				if (closed || child.exitCode !== null || child.killed) {
					return Effect.fail(carrierError("imessage", "imsg client is closed"));
				}
				return Effect.tryPromise({
					try: (signal) =>
						new Promise<unknown>((resolve, reject) => {
							if (closed || child.exitCode !== null || child.killed) {
								reject(carrierError("imessage", "imsg client is closed"));
								return;
							}
							const id = nextId++;
							let settled = false;
							let timer: ReturnType<typeof setTimeout> | undefined;
							const finish = (fn: () => void) => {
								if (settled) return;
								settled = true;
								if (timer !== undefined) {
									clearTimeout(timer);
									timer = undefined;
								}
								pending.delete(id);
								signal.removeEventListener("abort", onAbort);
								fn();
							};
							const onAbort = () => {
								finish(() => reject(carrierError("imessage", `imsg ${method} aborted`)));
							};
							timer = setTimeout(() => {
								finish(() => {
									teardown("imsg rpc timeout");
									reject(carrierError("imessage", `imsg ${method} timed out`));
								});
							}, timeoutMs);
							signal.addEventListener("abort", onAbort, { once: true });
							pending.set(id, (outcome) => {
								finish(() =>
									outcome.ok
										? resolve(outcome.value)
										: reject(new Error(JSON.stringify(outcome.value))),
								);
							});
							try {
								child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
								child.stdin.flush();
							} catch (error) {
								finish(() => {
									teardown("imsg stdin write failed");
									reject(
										carrierError(
											"imessage",
											`imsg ${method} failed: ${error instanceof Error ? error.message : String(error)}`,
										),
									);
								});
							}
						}),
					catch: (error) =>
						error instanceof CarrierFailure
							? error
							: new CarrierFailure({
									code: "ambiguous",
									message: `imsg ${method} failed: ${error instanceof Error ? error.message : String(error)}`,
									platform: "imessage",
								}),
				});
			});
		return { call, messages };
	});
}

function imsgTransport(resolveClient: () => ImsgClient | undefined): LocalMacMessagesTransport {
	return {
		send: ({ conversation, text }) => {
			const client = resolveClient();
			if (!client) {
				return Effect.fail(carrierError("imessage", "imsg client is not connected"));
			}
			return client
				.call("send", {
					chat_guid: conversation.startsWith("imessage:") ? conversation.slice(9) : conversation,
					text,
				})
				.pipe(
					Effect.map((result) => {
						const guid = (result as { guid?: unknown } | null)?.guid;
						return typeof guid === "string" && guid ? [guid] : [];
					}),
				);
		},
		openDM: (userId) => Effect.succeed(`imessage:any;-;${userId}`),
	};
}

export function startLocalChannelRuntime(
	config: LocalChannelRuntimeConfig,
): Effect.Effect<LocalChannelRuntime, ChannelError, Scope.Scope> {
	return Effect.gen(function* () {
		mkdirSync(config.directory, { recursive: true, mode: 0o700 });
		const ingressKey = loadIngressKey(config.directory);
		const storage = yield* acquireSqliteChannelStorage(join(config.directory, "channels.sqlite"));
		const runtimeScope = yield* Effect.scope;
		const workers = new Map<string, BindingWorker>();
		const imsgClients = new Map<string, ImsgClient>();
		const listener = makeChannelListener(storage);
		const target = (t?: ChannelTarget): ChannelTarget => t ?? { kind: "chief" };

		const gateway = yield* makeChannelGateway(storage, {
			accountId: config.accountId,
			ingressKey,
			inboundPublicKey: (t) =>
				config.home
					.epochFor(target(t))
					.pipe(Effect.map((epoch) => ({ key: config.inboundPublicKey, epoch }))),
			hostFor: () => Effect.succeed(config.hostId),
			managerNamed: config.home.managerNamed,
		});
		const home = makeChannelHome({
			accountId: config.accountId,
			storage,
			resolveInboundKey: () => Effect.succeed(config.inboundPrivateKey),
			currentEpoch: config.home.epochFor,
			threadFor: config.home.threadFor,
			insertDelivery: config.home.insertDelivery,
		});
		yield* gateway.delivery.setHostConnected(config.hostId, true);

		const decide: DecideEffect<never> | undefined = config.decide
			? (request) =>
					(config.decide as DecideEffect<unknown>)(request).pipe(
						Effect.orElseSucceed(() => UNDECIDED),
					)
			: undefined;
		const adapterFor = (bindingId: string) =>
			gateway.adapters.get(bindingId).pipe(Effect.orElseSucceed(() => undefined));

		const openCredentials = (record: BindingRecord) =>
			openObject({
				key: ingressKey,
				aad: canonicalBytes([config.accountId, "binding-credentials", record.bindingId]),
				sealed: record.credentialsSealed,
			}).pipe(
				Effect.map((bytes) => JSON.parse(utf8Decoder.decode(bytes)) as Record<string, string>),
				Effect.mapError(
					(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
				),
			);

		const identityOf = (binding: BindingRecord): ListenerIdentity => ({
			accountId: config.accountId,
			hostId: config.hostId,
			bindingId: binding.bindingId,
			generation: binding.generation,
		});

		const receive = (binding: BindingRecord, packet: CarrierPacket) =>
			gateway.receivePacket(packet, decide ? { decide } : undefined).pipe(
				Effect.tap((outcome) =>
					Effect.forEach(outcome.cardOutcomes, (card) =>
						card.kind === "accepted" && config.onCardAnswer
							? config.onCardAnswer(card.answer, binding.bindingId)
							: Effect.void,
					),
				),
				Effect.asVoid,
			);

		const drainQueue = (binding: BindingRecord) =>
			Effect.gen(function* () {
				const identity = identityOf(binding);
				for (;;) {
					const frame = yield* listener.nextInFlight(identity);
					if (!frame) return;
					let acked = false;
					yield* Effect.gen(function* () {
						const parsedBase = yield* Effect.result(
							Effect.try({
								try: () => {
									const raw = JSON.parse(frame.payloadJson) as unknown;
									if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
										throw new Error("Invalid queued frame payload");
									}
									return packetFrom(binding, raw as Record<string, unknown>);
								},
								catch: (error) =>
									new ChannelError({
										code: "invalid_packet",
										message: error instanceof Error ? error.message : String(error),
									}),
							}),
						);
						if (parsedBase._tag === "Failure") {
							yield* listener.acknowledgeFrame({ identity, eventId: frame.eventId });
							acked = true;
							return;
						}
						const basePacket = parsedBase.success;
						const packet =
							binding.platform === "slack" && basePacket.transport === "socket"
								? {
										...basePacket,
										headers: {
											...basePacket.headers,
											"x-slack-socket-token":
												binding.credentials.socketForwardingSecret ??
												binding.credentials.appToken ??
												"",
										},
									}
								: basePacket;
						const outcome = yield* Effect.result(receive(binding, packet));
						if (outcome._tag === "Failure" && isRetryableReceiveFailure(outcome.failure)) {
							return yield* Effect.fail(outcome.failure);
						}
						yield* listener.acknowledgeFrame({ identity, eventId: frame.eventId });
						acked = true;
					}).pipe(
						Effect.onExit(() =>
							acked ? Effect.void : listener.releaseInFlight({ identity, eventId: frame.eventId }),
						),
					);
				}
			});

		const enqueue = (
			binding: BindingRecord,
			eventId: string,
			packet: CarrierPacket,
			cursor?: string,
		) =>
			listener.enqueueWithCursor({
				identity: identityOf(binding),
				eventId,
				kind: "event",
				payload: frameOf(packet),
				...(cursor !== undefined ? { nextCursor: cursor } : {}),
			});

		const withBackoff = <E>(worker: BindingWorker, step: Effect.Effect<void, E>) =>
			Effect.gen(function* () {
				let attempt = 0;
				for (;;) {
					const outcome = yield* Effect.exit(step);
					if (Exit.isSuccess(outcome)) {
						worker.live = true;
						attempt = 0;
						continue;
					}
					if (Exit.hasInterrupts(outcome)) return;
					worker.live = false;
					attempt += 1;
					yield* Effect.sleep(listener.computeReconnectDelayMs(attempt));
				}
			});

		const telegramLoop = (binding: BindingRecord, worker: BindingWorker) =>
			withBackoff(
				worker,
				Effect.gen(function* () {
					yield* drainQueue(binding);
					const cursor = yield* listener.currentCursor(identityOf(binding));
					const polled = yield* pollTelegramUpdates({
						binding,
						...(cursor !== null ? { offset: Number(cursor) } : {}),
						timeoutSec: config.telegramPollTimeoutSec ?? 25,
						limit: 100,
						...(config.fetch ? { fetch: config.fetch } : {}),
						...(binding.credentials.apiBaseUrl
							? { apiBaseUrl: binding.credentials.apiBaseUrl }
							: {}),
					});
					for (const packet of polled.packets) {
						const update = JSON.parse(utf8Decoder.decode(packet.body)) as { update_id?: number };
						yield* enqueue(
							binding,
							`tg:${update.update_id}`,
							packet,
							update.update_id !== undefined ? String(update.update_id + 1) : undefined,
						);
					}
					yield* drainQueue(binding);
				}),
			);

		const slackLoop = (binding: BindingRecord, worker: BindingWorker) =>
			withBackoff(
				worker,
				Effect.gen(function* () {
					yield* drainQueue(binding);
					const apiBase = (binding.credentials.apiBaseUrl ?? "https://slack.com/api").replace(
						/\/$/u,
						"",
					);
					const fetchImpl = config.fetch ?? fetch;
					const opened = yield* Effect.tryPromise({
						try: async (signal) => {
							const response = await fetchImpl(`${apiBase}/apps.connections.open`, {
								method: "POST",
								headers: { authorization: `Bearer ${binding.credentials.appToken ?? ""}` },
								signal,
							});
							return (await response.json()) as { ok?: boolean; url?: string; error?: string };
						},
						catch: (error) => carrierError("slack", String(error)),
					}).pipe(
						Effect.timeoutOrElse({
							duration: CARRIER_REQUEST_TIMEOUT_MS,
							orElse: () => Effect.fail(carrierError("slack", "Socket Mode open timed out")),
						}),
					);
					if (!opened.ok || !opened.url)
						return yield* Effect.fail(
							carrierError("slack", opened.error ?? "Socket Mode open failed"),
						);
					const frames = yield* Queue.unbounded<string | null>();
					const socket = yield* Effect.acquireRelease(
						Effect.sync(() => new WebSocket(String(opened.url))),
						(ws) => Effect.sync(() => ws.close()),
					);
					socket.onmessage = (event) => Queue.offerUnsafe(frames, String(event.data));
					socket.onclose = () => Queue.offerUnsafe(frames, null);
					socket.onerror = () => Queue.offerUnsafe(frames, null);
					for (;;) {
						const raw = yield* Queue.take(frames);
						if (raw === null)
							return yield* Effect.fail(carrierError("slack", "Socket Mode connection closed"));
						const envelope = JSON.parse(raw) as {
							type?: string;
							envelope_id?: string;
							payload?: Record<string, unknown>;
						};
						if (envelope.type === "disconnect")
							return yield* Effect.fail(carrierError("slack", "Socket Mode asked to reconnect"));
						if (!envelope.envelope_id || !envelope.payload) continue;
						const form = envelope.type === "interactive" || envelope.type === "slash_commands";
						const body = form
							? envelope.type === "interactive"
								? new URLSearchParams({ payload: JSON.stringify(envelope.payload) }).toString()
								: new URLSearchParams(
										Object.entries(envelope.payload).map(([k, v]) => [k, String(v)]),
									).toString()
							: JSON.stringify(envelope.payload);
						const now = yield* Clock.currentTimeMillis;
						yield* enqueue(binding, `slack:${envelope.envelope_id}`, {
							bindingId: binding.bindingId,
							generation: binding.generation,
							method: "EVENT",
							url: `${apiBase}/socket`,
							headers: {
								"content-type": form ? "application/x-www-form-urlencoded" : "application/json",
							},
							body: toOwnedBytes(utf8Encoder.encode(body)),
							receivedAt: now,
							transport: "socket",
						});
						socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
						yield* drainQueue(binding);
					}
				}).pipe(Effect.scoped),
			);

		const imessageLoop = (binding: BindingRecord, worker: BindingWorker) =>
			withBackoff(
				worker,
				Effect.gen(function* () {
					yield* drainQueue(binding);
					const client = yield* startImsgClient(
						config.imsgCommand ?? ["imsg", "rpc"],
						config.imsgRpcTimeoutMs,
					);
					imsgClients.set(binding.bindingId, client);
					yield* Effect.addFinalizer(() =>
						Effect.sync(() => {
							if (imsgClients.get(binding.bindingId) === client) {
								imsgClients.delete(binding.bindingId);
							}
						}),
					);
					const cursor = yield* listener.currentCursor(identityOf(binding));
					yield* client.call("watch.subscribe", {
						attachments: true,
						...(cursor !== null ? { since_rowid: Number(cursor) } : {}),
					});
					worker.live = true;
					for (;;) {
						const message = yield* Queue.take(client.messages).pipe(
							Effect.mapError(() => carrierError("imessage", "imsg exited")),
						);
						const now = yield* Clock.currentTimeMillis;
						const body = imsgPacketBody(message);
						yield* enqueue(
							binding,
							`imsg:${String(body.guid)}`,
							{
								bindingId: binding.bindingId,
								generation: binding.generation,
								method: "EVENT",
								url: "imsg://watch",
								headers: { "content-type": "application/json" },
								body: toOwnedBytes(utf8Encoder.encode(JSON.stringify(body))),
								receivedAt: now,
								transport: "listener",
							},
							typeof message.id === "number" ? String(message.id) : undefined,
						);
						yield* drainQueue(binding);
					}
				}).pipe(Effect.scoped),
			);

		const stopWorker = (bindingId: string) =>
			Effect.gen(function* () {
				const worker = workers.get(bindingId);
				workers.delete(bindingId);
				imsgClients.delete(bindingId);
				if (worker) yield* Scope.close(worker.scope, Exit.void);
			});

		const activate = (record: BindingRecord, credentials: Readonly<Record<string, string>>) =>
			Effect.gen(function* () {
				yield* stopWorker(record.bindingId);
				const scope = yield* Scope.fork(runtimeScope);
				const worker: BindingWorker = { scope, generation: record.generation, live: false };
				workers.set(record.bindingId, worker);
				return yield* Effect.gen(function* () {
					const registered = yield* gateway.registerBinding(
						{
							bindingId: record.bindingId,
							platform: record.platform,
							runtime: "local",
							generation: record.generation,
							strangerPolicy: record.strangerPolicy,
							credentials,
							linkAddress: record.linkAddress,
						},
						(binding) =>
							Effect.succeed(
								makeChannelAdapter(binding, {
									...(config.fetch ? { fetch: config.fetch } : {}),
									...(credentials.apiBaseUrl ? { apiBaseUrl: credentials.apiBaseUrl } : {}),
									...(record.platform === "imessage"
										? { localMacTransport: imsgTransport(() => imsgClients.get(record.bindingId)) }
										: {}),
								}),
							),
					);
					if (record.status !== "active") return registered;
					const live: BindingRecord = { ...registered, credentials };
					const loop =
						record.platform === "telegram"
							? telegramLoop(live, worker)
							: record.platform === "slack"
								? slackLoop(live, worker)
								: record.platform === "imessage"
									? imessageLoop(live, worker)
									: undefined;
					if (loop) {
						yield* listener.bindSession(identityOf(live));
						yield* Effect.forkIn(loop, scope);
					}
					return registered;
				}).pipe(
					Effect.onError(() =>
						Effect.gen(function* () {
							if (workers.get(record.bindingId) === worker) {
								workers.delete(record.bindingId);
								imsgClients.delete(record.bindingId);
							}
							yield* Scope.close(scope, Exit.void);
						}),
					),
				);
			});

		const viewOf = (record: BindingRecord): LocalBindingView => ({
			bindingId: record.bindingId,
			platform: record.platform,
			label: record.credentials.label ?? record.platform,
			runtime: "local",
			status: record.status,
			strangerPolicy: record.strangerPolicy,
			listenerLive: workers.get(record.bindingId)?.live ?? false,
			createdAt: record.createdAt,
			updatedAt: record.updatedAt,
		});

		const localRecords = () =>
			storage.read((state) =>
				Effect.succeed(
					[...state.bindings.values()].filter(
						(b) => b.runtime === "local" && b.status !== "revoked",
					),
				),
			);

		yield* storage.transact((state) =>
			Effect.sync(() => {
				let scrubbed = false;
				const nextQueue = state.listenerQueue.map((frame) => {
					if (!frame.payloadJson.toLowerCase().includes("x-slack-socket-token")) return frame;
					try {
						const parsed = JSON.parse(frame.payloadJson) as Record<string, unknown>;
						const headers = parsed.headers;
						if (!headers || typeof headers !== "object" || Array.isArray(headers)) return frame;
						const cleanedHeaders: Record<string, unknown> = {};
						let rowChanged = false;
						for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
							if (k.toLowerCase() === "x-slack-socket-token") {
								rowChanged = true;
								continue;
							}
							cleanedHeaders[k] = v;
						}
						if (!rowChanged) return frame;
						scrubbed = true;
						return {
							...frame,
							payloadJson: JSON.stringify({ ...parsed, headers: cleanedHeaders }),
						};
					} catch {
						return frame;
					}
				});
				if (scrubbed) state.listenerQueue = nextQueue;
			}),
		);

		for (const record of yield* localRecords()) {
			const credentials = yield* openCredentials(record);
			yield* activate(record, credentials).pipe(
				Effect.catch((error) =>
					Effect.logWarning(
						`Channel binding ${record.bindingId} failed to start: ${error.message}`,
					),
				),
			);
		}

		const upsertBinding: LocalChannelRuntime["upsertBinding"] = (input) =>
			Effect.gen(function* () {
				const prior = yield* storage.read((state) =>
					Effect.succeed(state.bindings.get(input.bindingId)),
				);
				if (prior && prior.platform !== input.platform)
					return yield* new ChannelError({
						code: "binding_changed",
						message: "A binding keeps its platform.",
					});
				const priorCredentials = prior ? yield* openCredentials(prior) : {};
				const credentials = { ...priorCredentials, ...input.secrets, label: input.label };
				const now = yield* Clock.currentTimeMillis;
				const registered = yield* activate(
					{
						bindingId: input.bindingId,
						accountId: config.accountId,
						platform: input.platform,
						runtime: "local",
						status: input.status ?? "active",
						generation: (prior?.generation ?? 0) + 1,
						strangerPolicy: input.strangerPolicy ?? prior?.strangerPolicy ?? "pairing",
						profile: prior?.profile ?? channelProfile(input.platform),
						credentialsSealed: new Uint8Array(0),
						credentials,
						linkAddress: prior?.linkAddress ?? null,
						createdAt: prior?.createdAt ?? now,
						updatedAt: now,
					},
					credentials,
				);
				if ((input.status ?? "active") === "paused")
					yield* storage.transact((state) =>
						Effect.sync(() => {
							const cur = state.bindings.get(input.bindingId);
							if (cur) state.bindings.set(input.bindingId, { ...cur, status: "paused" });
						}),
					);
				return viewOf({ ...registered, status: input.status ?? "active" });
			});

		const removeBinding: LocalChannelRuntime["removeBinding"] = (bindingId) =>
			Effect.gen(function* () {
				const exists = yield* storage.read((state) =>
					Effect.succeed(state.bindings.get(bindingId)?.runtime === "local"),
				);
				if (!exists) return false;
				yield* stopWorker(bindingId);
				yield* gateway.unbindBinding(bindingId);
				return true;
			});

		const deliver: LocalChannelRuntime["deliver"] = (params) =>
			Effect.gen(function* () {
				const accepted = yield* gateway.streams.accept({
					bindingId: params.bindingId,
					...(params.fromThreadId ? { fromThreadId: params.fromThreadId } : {}),
					frame: params.frame,
					adapterFor,
				});
				if (accepted.appliedRevision >= accepted.receivedRevision) return accepted;
				const adapter = yield* adapterFor(params.bindingId);
				if (!adapter || params.frame.t === "post") return accepted;
				return yield* gateway.streams.reconcileInterrupted({
					outboundId: accepted.outboundId,
					adapter,
				});
			});

		const dispatchNotice = gatewayNoticeDispatcher(gateway);

		const drainNotices = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const due = yield* storage.read((state) =>
				Effect.succeed(
					[...state.noticeGroups.values()]
						.filter((g) => g.dueAt !== null && g.dueAt <= now && g.sent < g.wanted)
						.map((g) => g.groupId),
				),
			);
			for (const groupId of due) yield* gateway.notifications.drainGroup(groupId, dispatchNotice);
		});

		const offerBursts = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const due = yield* storage.read((state) =>
				Effect.succeed(
					[...state.bursts.values()].filter(
						(b) => (b.state === "collecting" || b.state === "offered") && b.dueAt <= now,
					),
				),
			);
			for (const { burstId, targetKind, targetId } of due) {
				const burstTarget: ChannelTarget =
					targetKind === "manager"
						? { kind: "manager", projectId: targetId ?? "" }
						: { kind: "chief" };
				const epoch = yield* config.home.epochFor(burstTarget).pipe(Effect.option);
				if (epoch._tag === "None") continue;
				// invariant(AD-32 home epoch fence): a local gateway shares its host with the home, so the home's placement epoch is the settled move state the offer is fenced against
				yield* gateway.delivery
					.setHomeMoveState({
						targetKey: burstTarget.kind === "manager" ? burstTarget.projectId : "account",
						hostId: config.hostId,
						epoch: epoch.value,
						state: "settled",
					})
					.pipe(Effect.catch(() => Effect.void));
				let acked: { hostId: string; state: "delivered" | "consumed" | "failed" } | undefined;
				yield* gateway.delivery.offerBurst(burstId, (hostId, bytes) =>
					home.admitOffer(bytes).pipe(
						Effect.tap((admission) =>
							Effect.sync(() => {
								acked = { hostId, state: admission.ack.state };
							}),
						),
						Effect.asVoid,
					),
				);
				if (acked)
					yield* gateway.delivery.acknowledgeBurst({
						hostId: acked.hostId,
						burstId,
						state: acked.state,
					});
			}
		});

		const sendIntakeReplies = Effect.gen(function* () {
			for (const reply of yield* gateway.delivery.pendingIntakeReplies()) {
				yield* gateway.outbox.post({
					outboundId: reply.outboundId,
					bindingId: reply.bindingId,
					conversationId: reply.conversationId,
					markdown: reply.markdown,
				});
				const outcome = yield* gateway.outbox.run(reply.outboundId, adapterFor);
				if (outcome.state === "sent" || outcome.state === "abandoned")
					yield* gateway.delivery.markIntakeReplySent(reply.outboundId);
			}
		});

		const outboxLanes = new Set<string>();

		const retryOutboxRow = (outboundId: string) =>
			gateway.outbox
				.run(outboundId, adapterFor)
				.pipe(
					Effect.catch((error) =>
						Effect.logWarning(`Channel outbox retry of ${outboundId} failed: ${error.message}`),
					),
				);

		const retryOutbox = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const due = yield* storage.read((state) =>
				Effect.succeed(
					[...state.outboxLedger.values()]
						.filter(
							(row) =>
								(row.state === "queued" && (row.nextAttemptAt ?? 0) <= now) ||
								(row.state === "sending" && (row.sendingLeaseExpiresAt ?? 0) <= now),
						)
						.sort(
							(a, b) =>
								a.createdAt - b.createdAt ||
								(a.outboundId < b.outboundId ? -1 : a.outboundId > b.outboundId ? 1 : 0),
						),
				),
			);
			// invariant(N9): expiry needs no carrier call, so rows past the 24 h window are abandoned ahead of every carrier lane and never wait behind a hanging carrier
			yield* Effect.forEach(
				due.filter((row) => now >= row.createdAt + OUTBOX_ABANDONMENT_MS),
				(row) => retryOutboxRow(row.outboundId),
				{ discard: true },
			);
			const lanes = new Map<string, Map<string, string[]>>();
			for (const row of due) {
				if (now >= row.createdAt + OUTBOX_ABANDONMENT_MS) continue;
				const bindingId = row.deliveredBindingId ?? row.bindingId;
				// invariant(N9): one lane per binding at a time, so a sweep never re-claims a row an unfinished lane still owns
				if (outboxLanes.has(bindingId)) continue;
				const conversations = lanes.get(bindingId) ?? new Map<string, string[]>();
				lanes.set(bindingId, conversations);
				const conversationId = row.deliveredConversationId ?? row.conversationId;
				const queue = conversations.get(conversationId) ?? [];
				conversations.set(conversationId, queue);
				queue.push(row.outboundId);
			}
			for (const [bindingId, conversations] of lanes) {
				outboxLanes.add(bindingId);
				yield* Effect.forkIn(
					Effect.forEach(
						conversations.values(),
						(queue) => Effect.forEach(queue, retryOutboxRow, { discard: true }),
						{ concurrency: OUTBOX_LANE_CONCURRENCY, discard: true },
					).pipe(Effect.ensuring(Effect.sync(() => outboxLanes.delete(bindingId)))),
					runtimeScope,
				);
			}
		});

		const repairStreams = Effect.gen(function* () {
			const behind = yield* storage.read((state) =>
				Effect.succeed(
					[...state.streams.values()].filter(
						(s) => s.kind === "stream" && s.appliedRevision < s.receivedRevision,
					),
				),
			);
			for (const stream of behind) {
				const adapter = yield* adapterFor(stream.bindingId);
				if (adapter)
					yield* gateway.streams.reconcileInterrupted({ outboundId: stream.outboundId, adapter });
			}
		});

		const step = (name: string, effect: Effect.Effect<void, ChannelError | CarrierFailure>) =>
			effect.pipe(
				Effect.catch((error) =>
					Effect.logWarning(`Channel ${name} sweep failed: ${error.message}`),
				),
			);

		const sweep: LocalChannelRuntime["sweep"] = () =>
			Effect.gen(function* () {
				yield* step("offer", offerBursts);
				yield* step("reply", sendIntakeReplies);
				yield* step("outbox", retryOutbox);
				yield* step("stream", repairStreams);
				yield* step("notice", drainNotices);
			});

		yield* Effect.forkIn(
			Effect.forever(
				Effect.gen(function* () {
					yield* sweep();
					yield* Effect.sleep(config.sweepIntervalMs ?? 250);
				}),
			),
			runtimeScope,
		);

		return {
			gateway,
			home,
			upsertBinding,
			removeBinding,
			bindings: () => localRecords().pipe(Effect.map((records) => records.map(viewOf))),
			owns: (bindingId) =>
				storage.read((state) => {
					const record = state.bindings.get(bindingId);
					return Effect.succeed(record?.runtime === "local" && record.status !== "revoked");
				}),
			deliver,
			notify: (input) =>
				storage
					.read((state) => Effect.succeed(state.notices.get(input.noticeId)?.at))
					.pipe(
						// invariant(AD-32 notice idempotency): a replayed notice keeps the time it was first recorded, so the retry carries the same content digest
						Effect.map((firstAt) => (firstAt === undefined ? input : { ...input, at: firstAt })),
						Effect.flatMap((stable) =>
							gateway.notifications.recordNotice(stable, decide ? { decide } : undefined),
						),
						Effect.tap((recorded) =>
							recorded.groupId !== null && recorded.dueAt !== null && recorded.dueAt <= input.at
								? gateway.notifications
										.drainGroup(recorded.groupId, dispatchNotice)
										.pipe(Effect.catch(() => Effect.void))
								: Effect.void,
						),
						Effect.flatMap((recorded) =>
							storage.read((state) =>
								Effect.succeed({
									noticeId: recorded.noticeId,
									seq: state.notices.get(recorded.noticeId)?.seq ?? state.noticeSeq,
									disposition: recorded.disposition,
								}),
							),
						),
					),
			setPreferences: (input) =>
				gateway.notifications
					.projectPreferences(input)
					.pipe(Effect.map((result) => ({ applied: result.applied }))),
			notices: () =>
				storage.read((state) =>
					Effect.succeed([...state.notices.values()].sort((a, b) => b.seq - a.seq)),
				),
			briefing: (input) =>
				gateway.notifications.dispatchMorningBriefing(
					{
						occurrenceKey: input.occurrenceKey,
						markdown: input.markdown,
						fromThreadId: input.fromThreadId,
					},
					dispatchNotice,
				),
			sweep,
		} satisfies LocalChannelRuntime;
	});
}
