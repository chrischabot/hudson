import { canonicalBytes } from "@hudson/protocol/canonical";
import { base64UrlEncode, type P256PublicJwk, p256Sign } from "@hudson/protocol/crypto";
import {
	decodeHubBinaryFrame,
	encodeHubBinaryFrame,
	HUB_SUBPROTOCOL,
	type HubBinaryFrame,
	type HubShellRecord,
	hubCloseCodes,
	MAILBOX_LIFETIME_SECONDS,
	type MailAckStatus,
	mailAckCodes,
} from "@hudson/protocol/hub";
import {
	HUB_MIN_RECORD_BYTES,
	isHubHelloRefusal,
	type NegotiatedHubHello,
	negotiateHubHello,
} from "@hudson/protocol/hub-hello";
import { openMailCommand, verifyMailCommand } from "@hudson/protocol/mail-command";
import { NOISE_MAX_PLAINTEXT_BYTES, NOISE_TAG_BYTES } from "@hudson/protocol/noise";
import { sealNotification } from "@hudson/protocol/notification-seal";
import {
	membershipEntryHash,
	type VerifiedMembershipState,
	type VerifiedPrincipal,
} from "@hudson/protocol/trust";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { verifyHostAdmission } from "./enrollment.ts";
import { HostCallError } from "./errors.ts";
import type { HostIdentityRecord } from "./identity.ts";
import {
	isLiveDevice,
	type LocalSspTarget,
	makeNoiseBridge,
	type NoiseBridge,
	noiseRouteClose,
} from "./noise-bridge.ts";
import type { LocalSspCallHandler } from "./session.ts";
import type { EdgeSession } from "./uplink.ts";

const HUB_AUTH_DOMAIN = "hudson/hub-auth/v1";
const MAX_SOCKET_BACKLOG_BYTES = 1 << 20;
const CONTROL_QUEUE_CAP = 256;
const DATA_QUEUE_CAP = 1024;
const MAX_CONCURRENT_PEER_HANDLERS = 16;
const RECONNECT_FLOOR_MS = 1_000;
const RECONNECT_CEILING_MS = 30_000;
const HOST_SENT_METHODS = new Set(["policy.settings.put", "sandbox.provider.replica"]);

interface HubPeerOptions {
	readonly session: EdgeSession;
	readonly controlOrigin: string;
	readonly accountId: string;
	readonly identity: HostIdentityRecord;
	readonly dispatch: LocalSspCallHandler;
	readonly sockets: { readonly owner: LocalSspTarget; readonly daemon: LocalSspTarget };
	readonly onEventsHeld?: () => Effect.Effect<void>;
	readonly onChannelsOffered?: (bindingId: string) => Effect.Effect<void>;
	readonly onReady?: () => Effect.Effect<void>;
	readonly onMembership?: (state: VerifiedMembershipState) => Effect.Effect<void>;
	readonly webSocket?: (url: string, protocols: readonly string[]) => WebSocket;
}

type HubPeerState = "connecting" | "ready" | "offline";

interface HubPeerStatus {
	readonly state: HubPeerState;
	readonly sinceMs: number;
	readonly lastCloseCode?: number;
	readonly sspMinor?: number;
	readonly relayRoutes: number;
}

interface HubPushInput {
	readonly notificationId: string;
	readonly threadId: string;
	readonly kind: "question" | "approval" | "agent";
	readonly urgency: "urgent" | "normal" | "low";
	readonly title: string;
	readonly body: string;
	readonly link?: string;
}

interface HubDirectoryRecipients {
	readonly keyEpoch: number;
	readonly recipients: readonly { readonly principalId: string; readonly kx: P256PublicJwk }[];
}

interface MemberHost {
	readonly hostId: string;
	readonly kx: P256PublicJwk;
}

export interface HubPeerService {
	readonly status: Effect.Effect<HubPeerStatus>;
	readonly cachedMembership: Effect.Effect<VerifiedMembershipState | undefined>;
	readonly principal: (principalId: string) => Effect.Effect<VerifiedPrincipal | undefined>;
	readonly directoryRecipients: Effect.Effect<HubDirectoryRecipients, HostCallError>;
	readonly memberHosts: (refresh: boolean) => Effect.Effect<readonly MemberHost[], HostCallError>;
	readonly putShells: (shells: readonly HubShellRecord[]) => Effect.Effect<void, HostCallError>;
	readonly push: (
		input: HubPushInput,
	) => Effect.Effect<{ readonly admitted: boolean; readonly disposition?: string }, HostCallError>;
}

function websocketUrl(origin: string, ticket: string): string {
	const url = new URL("/v1/hub", origin);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	url.searchParams.set("t", ticket);
	return url.href;
}

const transient = new Set(["busy", "unavailable", "shutting_down", "overloaded", "stale_owner"]);

function ackStatusFor(error: HostCallError): MailAckStatus | undefined {
	if (transient.has(error.code)) return undefined;
	if (error.code === "idempotency_conflict") return mailAckCodes.duplicate;
	if (error.code === "conflict") return mailAckCodes.already_resolved;
	if (error.code === "forbidden" || error.code === "not_authorised") return mailAckCodes.forbidden;
	return mailAckCodes.invalid;
}

export function startHubPeer(
	options: HubPeerOptions,
): Effect.Effect<HubPeerService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const status = yield* Ref.make<HubPeerStatus>({
			state: "connecting",
			sinceMs: yield* Clock.currentTimeMillis,
			relayRoutes: 0,
		});
		const membership = yield* Ref.make<VerifiedMembershipState | undefined>(undefined);
		const refreshLock = Semaphore.makeUnsafe(1);
		const readySend = yield* Ref.make<((frame: HubBinaryFrame) => void) | undefined>(undefined);
		const directoryAcks = new Map<number, Deferred.Deferred<void>>();
		let nextPut = 1;
		const factory =
			options.webSocket ??
			((url: string, protocols: readonly string[]) => new WebSocket(url, [...protocols]));

		const refreshMembership = refreshLock.withPermit(
			Effect.gen(function* () {
				const response = yield* options.session.authorizedFetch({
					method: "GET",
					path: `/v1/accounts/${encodeURIComponent(options.accountId)}/log`,
				});
				if (!response.ok)
					return yield* new HostCallError({
						code: "unavailable",
						message: `Membership log unavailable (HTTP ${response.status})`,
					});
				const body = (yield* Effect.tryPromise({
					try: () => response.json() as Promise<{ readonly entries?: readonly unknown[] }>,
					catch: () => new HostCallError({ code: "invalid", message: "Malformed membership log" }),
				})) as { readonly entries?: readonly unknown[] };
				const entries = body.entries ?? [];
				const state = yield* verifyHostAdmission(
					options.identity,
					options.accountId,
					options.controlOrigin,
					entries,
					Math.floor((yield* Clock.currentTimeMillis) / 1000),
				);
				const prior = yield* Ref.get(membership);
				if (prior !== undefined) {
					const pinned = entries[prior.head.seq];
					if (
						state.head.seq < prior.head.seq ||
						pinned === undefined ||
						membershipEntryHash(pinned) !== prior.head.hash
					)
						return yield* new HostCallError({
							code: "conflict",
							message: "Membership log forked from the verified head",
						});
				}
				yield* Ref.set(membership, state);
				if (options.onMembership) yield* options.onMembership(state).pipe(Effect.ignore);
				return state;
			}),
		);

		const principalFor = (principalId: string) =>
			Effect.gen(function* () {
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				const state = yield* Ref.get(membership);
				const principal = state?.principals.get(principalId);
				if (!isLiveDevice(principal)) return undefined;
				if (principal.record.notAfter !== null && nowSeconds >= principal.record.notAfter)
					return undefined;
				return principal;
			});

		const isActive = (principal: VerifiedPrincipal, nowSeconds: number) =>
			!principal.revoked &&
			(principal.record.notAfter === null || nowSeconds < principal.record.notAfter);

		const senderFor = (principalId: string, method: string) =>
			Effect.gen(function* () {
				const device = yield* principalFor(principalId);
				if (device || !HOST_SENT_METHODS.has(method)) return device;
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				const principal = (yield* Ref.get(membership))?.principals.get(principalId);
				return principal?.record.kind === "host" &&
					principal.record.principalId !== options.identity.principalId &&
					isActive(principal, nowSeconds)
					? principal
					: undefined;
			});

		const connectOnce = Effect.scoped(
			Effect.gen(function* () {
				const clock = yield* Clock.Clock;
				const runFork = yield* FiberSet.makeRuntime();
				const handlerSem = Semaphore.makeUnsafe(MAX_CONCURRENT_PEER_HANDLERS);
				const ticketResponse = yield* options.session.authorizedFetch({
					method: "POST",
					path: "/v1/hub/ticket",
				});
				if (!ticketResponse.ok)
					return yield* new HostCallError({
						code: "unavailable",
						message: `Hub ticket refused (HTTP ${ticketResponse.status})`,
					});
				const { ticket } = yield* Effect.tryPromise({
					try: () => ticketResponse.json() as Promise<{ readonly ticket: string }>,
					catch: () => new HostCallError({ code: "invalid", message: "Malformed hub ticket" }),
				});
				const closed = yield* Deferred.make<number>();
				const controlQueue = yield* Queue.bounded<string | HubBinaryFrame>(CONTROL_QUEUE_CAP);
				const dataQueue =
					yield* Queue.bounded<
						Extract<HubBinaryFrame, { readonly kind: "DATA" | "OPEN_FOR_PEER" | "MAIL_ITEM" }>
					>(DATA_QUEUE_CAP);
				let hello: NegotiatedHubHello | undefined;
				let lastHeardMs = yield* Clock.currentTimeMillis;
				const closeSocket = (socket: WebSocket, code: number, reason: string) => {
					try {
						socket.close(code, reason);
					} catch {}
					Deferred.doneUnsafe(closed, Exit.succeed(code));
				};
				const ws = yield* Effect.acquireRelease(
					Effect.sync(() => {
						const socket = factory(websocketUrl(options.controlOrigin, ticket), [HUB_SUBPROTOCOL]);
						socket.binaryType = "arraybuffer";
						socket.onmessage = (event) => {
							lastHeardMs = clock.currentTimeMillisUnsafe();
							if (typeof event.data === "string") {
								if (!Queue.offerUnsafe(controlQueue, event.data))
									closeSocket(socket, hubCloseCodes.protocol, "control backlog");
								return;
							}
							let frame: HubBinaryFrame;
							try {
								frame = decodeHubBinaryFrame(new Uint8Array(event.data as ArrayBuffer), "toPeer");
							} catch {
								closeSocket(socket, hubCloseCodes.protocol, "malformed");
								return;
							}
							const routed =
								frame.kind === "DATA" ||
								frame.kind === "OPEN_FOR_PEER" ||
								frame.kind === "MAIL_ITEM"
									? Queue.offerUnsafe(dataQueue, frame)
									: Queue.offerUnsafe(controlQueue, frame);
							if (!routed) closeSocket(socket, hubCloseCodes.protocol, "queue backlog");
						};
						socket.onclose = (event) => Deferred.doneUnsafe(closed, Exit.succeed(event.code));
						socket.onerror = () => Deferred.doneUnsafe(closed, Exit.succeed(1006));
						return socket;
					}),
					(socket) =>
						Effect.sync(() => {
							try {
								socket.close(1000);
							} catch {}
						}),
				);
				const send = (frame: HubBinaryFrame) => {
					if (ws.readyState === WebSocket.OPEN) ws.send(encodeHubBinaryFrame(frame));
				};
				const close = (code: number, reason: string) =>
					Effect.sync(() => closeSocket(ws, code, reason));
				const routes = new Map<number, NoiseBridge>();

				const publishRoutes = Ref.update(status, (s) => ({ ...s, relayRoutes: routes.size }));
				const dropRoute = (rid: number) =>
					Effect.suspend(() => {
						routes.delete(rid);
						return publishRoutes;
					});

				const backlogDrained = Effect.gen(function* () {
					while (ws.readyState === WebSocket.OPEN && ws.bufferedAmount > MAX_SOCKET_BACKLOG_BYTES)
						yield* Effect.sleep(Duration.millis(10));
				});

				const onOpenForPeer = (rid: number, principalId: string, principalKind: string) =>
					Effect.gen(function* () {
						const principal =
							principalKind === "device" ? yield* principalFor(principalId) : undefined;
						if (!principal) {
							send({ kind: "CLOSE", rid, reason: noiseRouteClose.forbidden });
							return;
						}
						routes.set(
							rid,
							makeNoiseBridge(options, {
								principal,
								plaintextLimit: () =>
									Math.max(
										1,
										Math.min(
											NOISE_MAX_PLAINTEXT_BYTES,
											Math.max(
												HUB_MIN_RECORD_BYTES,
												hello?.limits.maxRecord ?? HUB_MIN_RECORD_BYTES,
											) - NOISE_TAG_BYTES,
										),
									),
								send: (record) =>
									Effect.sync(() => send({ kind: "DATA", rid, record })).pipe(
										Effect.andThen(backlogDrained),
									),
								closed: (reason) =>
									Effect.sync(() => send({ kind: "CLOSE", rid, reason })).pipe(
										Effect.andThen(dropRoute(rid)),
									),
								runFork,
							}),
						);
						yield* publishRoutes;
					});

				const settleMail = (requestId: string, ackStatus: MailAckStatus) =>
					Effect.sync(() => send({ kind: "MAIL_ACK", requestId, status: ackStatus }));

				const onMail = (requestId: string, sealed: Uint8Array) =>
					Effect.gen(function* () {
						const command = yield* openMailCommand(options.identity.kxPrivateKey, sealed);
						if (!command || command.requestId !== requestId)
							return yield* settleMail(requestId, mailAckCodes.invalid);
						const principal = yield* senderFor(command.device, command.method);
						if (
							!principal ||
							!verifyMailCommand(
								options.accountId,
								options.identity.hostId,
								command,
								principal.record.sig,
							)
						)
							return yield* settleMail(requestId, mailAckCodes.forbidden);
						if (
							principal.record.kind === "host" &&
							command.method === "sandbox.provider.replica" &&
							(command.params as { readonly sourceHostId?: unknown }).sourceHostId !==
								principal.record.hostId
						)
							return yield* settleMail(requestId, mailAckCodes.forbidden);
						const nowMs = yield* Clock.currentTimeMillis;
						if (nowMs - command.issuedAt > MAILBOX_LIFETIME_SECONDS * 1000)
							return yield* settleMail(requestId, mailAckCodes.expired);
						const outcome = yield* options
							.dispatch({
								id: 0,
								method: command.method,
								params: command.params,
								requestId: command.requestId,
								isOwnerSocket:
									principal.record.role === "admin" || principal.record.kind === "host",
								peerUid: process.getuid?.() ?? 0,
								signal: new AbortController().signal,
							})
							.pipe(Effect.result);
						if (outcome._tag === "Success")
							return yield* settleMail(requestId, mailAckCodes.applied);
						const ackStatus = ackStatusFor(outcome.failure);
						if (ackStatus !== undefined) yield* settleMail(requestId, ackStatus);
					});

				const onControlBinary = (frame: HubBinaryFrame) =>
					Effect.gen(function* () {
						if (!hello) {
							if (frame.kind !== "HELLO") return yield* close(hubCloseCodes.protocol, "hello");
							const negotiated = negotiateHubHello(frame.header, options.accountId);
							if (isHubHelloRefusal(negotiated))
								return yield* close(negotiated.closeCode, negotiated.reason);
							hello = negotiated;
							send({
								kind: "AUTH",
								signature: p256Sign(
									options.identity.signingPrivateKey,
									canonicalBytes({
										domain: HUB_AUTH_DOMAIN,
										account: options.accountId,
										principal: options.identity.principalId,
										nonce: negotiated.nonce,
									}),
								),
							});
							return;
						}
						switch (frame.kind) {
							case "READY": {
								const nowMs = yield* Clock.currentTimeMillis;
								yield* Ref.set(readySend, send);
								yield* Ref.set(status, {
									state: "ready",
									sinceMs: nowMs,
									sspMinor: hello.sspMinor,
									relayRoutes: routes.size,
								});
								const head = frame.header.head as { readonly seq?: number } | undefined;
								const known = (yield* Ref.get(membership))?.head.seq;
								if (known === undefined || (head?.seq !== undefined && head.seq > known))
									runFork(refreshMembership.pipe(Effect.ignore));
								if (
									typeof frame.header.held === "number" &&
									frame.header.held > 0 &&
									options.onEventsHeld
								)
									runFork(options.onEventsHeld());
								if (options.onReady) runFork(options.onReady());
								return;
							}
							case "DIR_ACK": {
								const ack = directoryAcks.get(frame.put);
								directoryAcks.delete(frame.put);
								if (ack) Deferred.doneUnsafe(ack, Exit.void);
								return;
							}
							case "CLOSE": {
								const route = routes.get(frame.rid);
								if (route) yield* route.close(frame.reason, false);
								return yield* dropRoute(frame.rid);
							}
							default:
								return;
						}
					});

				const onDataFrame = (
					frame: Extract<HubBinaryFrame, { readonly kind: "DATA" | "OPEN_FOR_PEER" | "MAIL_ITEM" }>,
				) => {
					if (!hello) return close(hubCloseCodes.protocol, "hello");
					if (frame.kind === "DATA") {
						return routes.get(frame.rid)?.receive(frame.record) ?? Effect.void;
					}
					if (frame.kind === "OPEN_FOR_PEER") {
						runFork(
							handlerSem.withPermits(1)(
								onOpenForPeer(frame.rid, frame.principal, frame.principalKind),
							),
						);
						return Effect.void;
					}
					runFork(handlerSem.withPermits(1)(onMail(frame.requestId, frame.sealed)));
					return Effect.void;
				};

				const onText = (text: string) =>
					Effect.sync(() => {
						if (text === "pong") return;
						let parsed: { readonly t?: unknown; readonly bindingId?: unknown };
						try {
							parsed = JSON.parse(text) as { readonly t?: unknown; readonly bindingId?: unknown };
						} catch {
							return;
						}
						if (parsed.t === "log.head" || parsed.t === "principal.retired")
							runFork(refreshMembership.pipe(Effect.ignore));
						if ((parsed.t === "mail.pending" || parsed.t === "events.held") && options.onEventsHeld)
							runFork(options.onEventsHeld());
						if (
							parsed.t === "channels.offered" &&
							typeof parsed.bindingId === "string" &&
							options.onChannelsOffered
						)
							runFork(options.onChannelsOffered(parsed.bindingId));
					});

				yield* Effect.forkScoped(
					Effect.forever(
						Queue.take(controlQueue).pipe(
							Effect.flatMap((message) =>
								(typeof message === "string" ? onText(message) : onControlBinary(message)).pipe(
									Effect.catchDefect(() => close(hubCloseCodes.protocol, "malformed")),
									Effect.catch(() => Effect.void),
								),
							),
						),
					),
				);

				yield* Effect.forkScoped(
					Effect.forever(
						Queue.take(dataQueue).pipe(
							Effect.flatMap((frame) =>
								onDataFrame(frame).pipe(
									Effect.catchDefect(() => close(hubCloseCodes.protocol, "malformed")),
									Effect.catch(() => Effect.void),
								),
							),
						),
					),
				);

				yield* Effect.forkScoped(
					Effect.forever(
						Effect.gen(function* () {
							const interval = hello?.limits.keepaliveMs ?? 25_000;
							yield* Effect.sleep(Duration.millis(interval));
							const now = yield* Clock.currentTimeMillis;
							if (now - lastHeardMs > interval * 3) {
								yield* close(hubCloseCodes.keepalive, "keepalive");
								return;
							}
							if (ws.readyState === WebSocket.OPEN) ws.send("ping");
						}),
					),
				);

				yield* Effect.addFinalizer(() =>
					Effect.forEach(
						[...routes.values()],
						(route) => route.close(noiseRouteClose.normal, false),
						{ discard: true },
					),
				);

				const code = yield* Deferred.await(closed);
				yield* Ref.set(readySend, undefined);
				return { code, reachedReady: (yield* Ref.get(status)).state === "ready" };
			}),
		);

		const loop = Effect.gen(function* () {
			let attempt = 0;
			for (;;) {
				yield* Ref.update(status, (s) => ({ ...s, state: "connecting" as const }));
				const outcome = yield* connectOnce.pipe(Effect.result);
				const nowMs = yield* Clock.currentTimeMillis;
				const code = outcome._tag === "Success" ? outcome.success.code : undefined;
				if (outcome._tag === "Success" && outcome.success.reachedReady) attempt = 0;
				yield* Ref.set(status, {
					state: "offline",
					sinceMs: nowMs,
					...(code !== undefined ? { lastCloseCode: code } : {}),
					relayRoutes: 0,
				});
				const delay = Math.min(RECONNECT_CEILING_MS, RECONNECT_FLOOR_MS * 2 ** attempt);
				attempt = Math.min(attempt + 1, 8);
				yield* Effect.sleep(Duration.millis(delay * (0.75 + Math.random() * 0.5)));
			}
		});

		const directoryRecipients: HubPeerService["directoryRecipients"] = Effect.gen(function* () {
			const state = (yield* Ref.get(membership)) ?? (yield* refreshMembership);
			return {
				keyEpoch: state.head.seq,
				recipients: [...state.principals.values()].flatMap((principal) =>
					isLiveDevice(principal) && principal.record.kx
						? [{ principalId: principal.record.principalId, kx: principal.record.kx }]
						: [],
				),
			};
		});

		const memberHosts: HubPeerService["memberHosts"] = (refresh) =>
			Effect.gen(function* () {
				const cached = yield* Ref.get(membership);
				const state = refresh || cached === undefined ? yield* refreshMembership : cached;
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				return [...state.principals.values()].flatMap((principal) => {
					const { hostId, kx, kind, principalId } = principal.record;
					return kind === "host" &&
						hostId !== undefined &&
						kx !== undefined &&
						principalId !== options.identity.principalId &&
						isActive(principal, nowSeconds)
						? [{ hostId, kx }]
						: [];
				});
			});

		const putShells: HubPeerService["putShells"] = (shells) =>
			Effect.gen(function* () {
				const send = yield* Ref.get(readySend);
				if (!send)
					return yield* new HostCallError({
						code: "unavailable",
						message: "The hub is not connected",
					});
				const put = nextPut++;
				const ack = yield* Deferred.make<void>();
				directoryAcks.set(put, ack);
				send({ kind: "DIR_PUT", put, shells });
				yield* Deferred.await(ack).pipe(
					Effect.timeout(Duration.seconds(10)),
					Effect.mapError(
						() =>
							new HostCallError({
								code: "unavailable",
								message: "The hub did not acknowledge the directory update",
							}),
					),
					Effect.ensuring(Effect.sync(() => directoryAcks.delete(put))),
				);
			});

		const push: HubPeerService["push"] = (input) =>
			Effect.gen(function* () {
				const { recipients } = yield* directoryRecipients;
				if (recipients.length === 0) return { admitted: false };
				const sealed = yield* sealNotification(
					options.accountId,
					{
						notificationId: input.notificationId,
						hostId: options.identity.hostId,
						threadId: input.threadId,
						kind: input.kind,
						title: input.title,
						body: input.body,
						...(input.link ? { link: input.link } : {}),
					},
					recipients,
				).pipe(
					Effect.mapError(
						(error) => new HostCallError({ code: "unavailable", message: error.message }),
					),
				);
				const response = yield* options.session.authorizedFetch({
					method: "POST",
					path: `/v1/accounts/${encodeURIComponent(options.accountId)}/push/notify`,
					body: {
						header: {
							notificationId: input.notificationId,
							threadId: input.threadId,
							kind: input.kind,
							urgency: input.urgency,
							collapseTag: input.threadId,
							wraps: sealed.wraps,
						},
						sealed: base64UrlEncode(sealed.sealed),
					},
				});
				const reply = (yield* Effect.tryPromise({
					try: () => response.json() as Promise<Record<string, unknown>>,
					catch: () => new HostCallError({ code: "invalid", message: "Malformed push reply" }),
				})) as { readonly admitted?: boolean; readonly disposition?: string };
				if (!response.ok)
					return yield* new HostCallError({
						code: "unavailable",
						message: `Push was refused (HTTP ${response.status})`,
					});
				return {
					admitted: reply.admitted === true,
					...(reply.disposition ? { disposition: reply.disposition } : {}),
				};
			});

		yield* Effect.forkScoped(loop);
		return {
			status: Ref.get(status),
			cachedMembership: Ref.get(membership),
			principal: principalFor,
			directoryRecipients,
			memberHosts,
			putShells,
			push,
		};
	});
}
