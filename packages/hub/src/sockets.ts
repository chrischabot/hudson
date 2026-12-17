import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	base64UrlEncode,
	constantTimeEqual,
	hmacSha256,
	p256Verify,
	randomBytes,
	sha256,
	toOwnedBytes,
} from "@hudson/protocol/crypto";
import {
	type DecodedHubControl,
	decodeHubAttachment,
	decodeHubBinaryFrame,
	decodeHubControl,
	encodeHubAttachment,
	encodeHubBinaryFrame,
	encodeHubControl,
	HUB_ATTACHMENT_MAX_BYTES,
	HUB_PENDING_LIFETIME_MS,
	HUB_SUBPROTOCOL,
	type HubBinaryFrame,
	type HubControlFrame,
	type HubRouteTuple,
	type HubWebSocketAttachment,
	hubBinaryKinds,
	hubCloseCodes,
	hubLimits,
	hubPlanLimits,
	OversizedMailPutError,
	relayHubDataFrameInPlace,
} from "@hudson/protocol/hub";
import { hubHelloVersion } from "@hudson/protocol/hub-hello";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { ActorKind, AuthServiceApi, ResolvedPrincipalAuthority } from "./auth.ts";
import { type HubError, hubError } from "./errors.ts";
import { type DurableObjectPort, execRun, queryOne, type WebSocketPort } from "./storage.ts";

const HUB_TICKET_MAX_TTL_SECONDS = 60;
const HUB_TICKET_DOMAIN = "hudson/hub-ticket/v1";
const HUB_AUTH_DOMAIN = "hudson/hub-auth/v1";
const TEXT_ENCODER = new TextEncoder();

export interface HubTicketClaims {
	readonly jti?: string;
	readonly acct: string;
	readonly sub: string;
	readonly kind: ActorKind;
	readonly jkt: string;
	readonly hostId?: string;
	readonly epoch?: number;
	readonly pendingResume?: { readonly expectEpoch: number };
	readonly connectionRole?: "listener";
	readonly jurisdiction?: "default" | "eu";
	readonly iat: number;
	readonly exp: number;
}

interface ReadySummary {
	readonly head: { readonly seq: number; readonly hash: string };
	readonly dirRev: number;
	readonly attestations: readonly unknown[];
	readonly shells?: number;
	readonly mail?: number;
	readonly held?: number;
}

interface HubSocketsHooks {
	readonly accountId: string;
	readonly plan?: "free" | "paid";
	readonly blobRelayAvailable?: boolean;
	readonly auth: AuthServiceApi;
	readonly buildReady: (
		authority: ResolvedPrincipalAuthority,
		attachment: HubWebSocketAttachment,
	) => Effect.Effect<ReadySummary, HubError>;
	readonly onBinaryFrame?: (
		ws: WebSocketPort,
		attachment: HubWebSocketAttachment,
		frame: HubBinaryFrame,
	) => Effect.Effect<void, HubError>;
	readonly onControlFrame?: (
		ws: WebSocketPort,
		attachment: HubWebSocketAttachment,
		frame: DecodedHubControl,
	) => Effect.Effect<void, HubError>;
	readonly onListenerText?: (
		ws: WebSocketPort,
		attachment: HubWebSocketAttachment,
		raw: string,
	) => Effect.Effect<void, HubError>;
	readonly onPeerDisconnected?: (
		attachment: HubWebSocketAttachment,
		code: number,
	) => Effect.Effect<void>;
	readonly onReady?: (
		ws: WebSocketPort,
		attachment: HubWebSocketAttachment,
	) => Effect.Effect<void, HubError>;
}

export interface HubSocketsServiceApi {
	readonly acceptSocket: (params: {
		readonly ws: WebSocketPort;
		readonly ticket: HubTicketClaims;
		readonly bootClaim?: boolean;
	}) => Effect.Effect<HubWebSocketAttachment, HubError>;
	readonly handleMessage: (
		ws: WebSocketPort,
		message: string | ArrayBuffer | Uint8Array,
	) => Effect.Effect<void, HubError>;
	readonly handleClose: (ws: WebSocketPort, code: number) => Effect.Effect<void>;
	readonly handleError: (ws: WebSocketPort) => Effect.Effect<void>;
	readonly rebuildRoutesFromWebSockets: () => Map<
		WebSocketPort,
		Map<number, { readonly peer: WebSocketPort; readonly peerRid: number }>
	>;
	readonly evictPrincipals: (principalIds: readonly string[]) => Effect.Effect<number>;
	readonly expirePendingConnections: () => Effect.Effect<number>;
	readonly getAttachment: (ws: WebSocketPort) => HubWebSocketAttachment | undefined;
	readonly setAttachment: (ws: WebSocketPort, attachment: HubWebSocketAttachment) => void;
	readonly listReadyPeers: () => readonly {
		readonly ws: WebSocketPort;
		readonly attachment: HubWebSocketAttachment;
	}[];
	readonly sendControl: (ws: WebSocketPort, frame: HubControlFrame) => void;
}

export function issueSignedHubTicket(
	claims: Omit<HubTicketClaims, "iat" | "exp">,
	ticketKey: Uint8Array,
	nowSeconds: number,
	accessExpSeconds: number,
): { readonly ticket: string; readonly expiresIn: number } {
	const ttl = Math.min(HUB_TICKET_MAX_TTL_SECONDS, Math.max(0, accessExpSeconds - nowSeconds));
	if (ttl <= 0) {
		throw hubError("expired", 401, "Access token already expired");
	}
	if (claims.connectionRole === "listener" && claims.kind !== "host") {
		throw hubError("forbidden", 403, "Only hosts may request the listener role");
	}
	const full: HubTicketClaims = {
		...claims,
		jti: claims.jti ?? base64UrlEncode(randomBytes(16)),
		iat: nowSeconds,
		exp: nowSeconds + ttl,
	};
	const payload = TEXT_ENCODER.encode(JSON.stringify(full));
	const mac = hmacSha256(ticketKey, canonicalBytes([HUB_TICKET_DOMAIN, base64UrlEncode(payload)]));
	return {
		ticket: `${base64UrlEncode(payload)}.${base64UrlEncode(mac)}`,
		expiresIn: ttl,
	};
}

export function verifySignedHubTicket(
	ticket: string,
	ticketKey: Uint8Array,
	nowSeconds: number,
): HubTicketClaims | undefined {
	const dot = ticket.indexOf(".");
	if (dot <= 0 || dot !== ticket.lastIndexOf(".")) return undefined;
	const encodedPayload = ticket.slice(0, dot);
	const encodedMac = ticket.slice(dot + 1);
	if (!encodedPayload || !encodedMac) return undefined;
	const expectedMac = hmacSha256(ticketKey, canonicalBytes([HUB_TICKET_DOMAIN, encodedPayload]));
	let suppliedMac: Uint8Array;
	let payloadBytes: Uint8Array;
	try {
		const decodeB64 = (s: string) => {
			const pad = (4 - (s.length % 4)) % 4;
			const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat(pad));
			const out = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
			return out;
		};
		suppliedMac = decodeB64(encodedMac);
		payloadBytes = decodeB64(encodedPayload);
	} catch {
		return undefined;
	}
	if (!constantTimeEqual(suppliedMac, expectedMac)) return undefined;
	let parsed: HubTicketClaims;
	try {
		parsed = JSON.parse(
			new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes),
		) as HubTicketClaims;
	} catch {
		return undefined;
	}
	if (
		typeof parsed.acct !== "string" ||
		typeof parsed.sub !== "string" ||
		typeof parsed.jkt !== "string" ||
		typeof parsed.exp !== "number" ||
		typeof parsed.iat !== "number" ||
		parsed.exp <= nowSeconds ||
		parsed.exp - parsed.iat > HUB_TICKET_MAX_TTL_SECONDS
	) {
		return undefined;
	}
	if (
		parsed.jti !== undefined &&
		(typeof parsed.jti !== "string" || parsed.jti.length === 0 || parsed.jti.length > 128)
	) {
		return undefined;
	}
	if (
		parsed.jurisdiction !== undefined &&
		parsed.jurisdiction !== "default" &&
		parsed.jurisdiction !== "eu"
	) {
		return undefined;
	}
	if (parsed.connectionRole === "listener" && parsed.kind !== "host") {
		return undefined;
	}
	return parsed;
}

function readAttachment(ws: WebSocketPort): HubWebSocketAttachment | undefined {
	const raw = ws.deserializeAttachment();
	if (raw === undefined || raw === null) return undefined;
	try {
		if (raw instanceof Uint8Array) {
			return decodeHubAttachment(raw);
		}
		if (raw instanceof ArrayBuffer) {
			return decodeHubAttachment(new Uint8Array(raw));
		}
		const encoded = TEXT_ENCODER.encode(JSON.stringify(raw));
		return decodeHubAttachment(encoded);
	} catch {
		return undefined;
	}
}

function writeAttachment(ws: WebSocketPort, attachment: HubWebSocketAttachment): void {
	// invariant(AD-13): hibernation attachments stay strictly <= 16,384 bytes
	const encoded = encodeHubAttachment(attachment);
	if (encoded.byteLength > HUB_ATTACHMENT_MAX_BYTES) {
		throw hubError("payload_too_large", 413, "WebSocket hibernation attachment exceeded 16 KiB");
	}
	ws.serializeAttachment(encoded);
}

function authChallengeBytes(
	accountId: string,
	principalId: string,
	nonce: string,
): Uint8Array<ArrayBuffer> {
	return canonicalBytes({
		domain: HUB_AUTH_DOMAIN,
		account: accountId,
		principal: principalId,
		nonce,
	});
}

function toAttachmentKind(kind: ActorKind): HubWebSocketAttachment["kind"] {
	return kind === "container" ? "host" : kind;
}

function allocateRouteId(routes: readonly HubRouteTuple[]): number | undefined {
	const used = new Set<number>();
	for (const [rid] of routes) used.add(rid);
	for (let candidate = 1; candidate <= hubLimits.maxRouteId; candidate++) {
		if (!used.has(candidate)) return candidate;
	}
	return undefined;
}

export function makeHubSocketsService(
	durableObject: DurableObjectPort,
	hooks: HubSocketsHooks,
): HubSocketsServiceApi {
	const routeCache = new Map<
		WebSocketPort,
		Map<number, { readonly peer: WebSocketPort; readonly peerRid: number }>
	>();
	let routeCacheHydrated = false;

	const rebuildRoutesFromWebSockets = (): Map<
		WebSocketPort,
		Map<number, { readonly peer: WebSocketPort; readonly peerRid: number }>
	> => {
		// invariant(AD-13): cold wake reconstructs ONLY matching reciprocal route tuples from serialized attachments
		routeCache.clear();
		const byConn = new Map<
			string,
			{ readonly ws: WebSocketPort; readonly attachment: HubWebSocketAttachment }
		>();
		for (const ws of durableObject.getWebSockets()) {
			const att = readAttachment(ws);
			if (att && att.state === "ready") {
				byConn.set(att.conn, { ws, attachment: att });
			}
		}
		for (const { ws, attachment } of byConn.values()) {
			const map = new Map<number, { readonly peer: WebSocketPort; readonly peerRid: number }>();
			for (const [rid, peerConn, peerRid] of attachment.routes) {
				const peerEntry = byConn.get(peerConn);
				if (!peerEntry) continue;
				const hasReciprocal = peerEntry.attachment.routes.some(
					([pRid, backConn, backRid]) =>
						pRid === peerRid && backConn === attachment.conn && backRid === rid,
				);
				if (hasReciprocal) {
					map.set(rid, { peer: peerEntry.ws, peerRid });
				}
			}
			routeCache.set(ws, map);
		}
		routeCacheHydrated = true;
		return routeCache;
	};

	const ensureRoutesHydrated = () => {
		if (!routeCacheHydrated) {
			rebuildRoutesFromWebSockets();
		}
	};

	const removeRouteBothEnds = (
		ws: WebSocketPort,
		rid: number,
		reason: number,
		notifyPeer: boolean,
	): void => {
		ensureRoutesHydrated();
		const att = readAttachment(ws);
		const localRoutes = routeCache.get(ws);
		const target = localRoutes?.get(rid);
		localRoutes?.delete(rid);
		if (att) {
			const nextLocal = att.routes.filter(([r]) => r !== rid);
			try {
				writeAttachment(ws, { ...att, routes: nextLocal });
			} catch {}
		}
		if (target) {
			const peerRoutes = routeCache.get(target.peer);
			peerRoutes?.delete(target.peerRid);
			const peerAtt = readAttachment(target.peer);
			if (peerAtt) {
				const nextPeer = peerAtt.routes.filter(([r]) => r !== target.peerRid);
				try {
					writeAttachment(target.peer, { ...peerAtt, routes: nextPeer });
				} catch {}
			}
			if (notifyPeer) {
				try {
					target.peer.send(encodeHubBinaryFrame({ kind: "CLOSE", rid: target.peerRid, reason }));
				} catch {}
			}
		}
	};

	const closeAndCleanup = (ws: WebSocketPort, code: number, reason: string): void => {
		ensureRoutesHydrated();
		const localRoutes = routeCache.get(ws);
		if (localRoutes) {
			for (const rid of [...localRoutes.keys()]) {
				removeRouteBothEnds(ws, rid, 0, true);
			}
			routeCache.delete(ws);
		}
		try {
			ws.close(code, reason);
		} catch {}
	};

	const transitionToReady = (
		ws: WebSocketPort,
		attachment: HubWebSocketAttachment,
		authority: ResolvedPrincipalAuthority,
	): Effect.Effect<void, HubError> =>
		Effect.gen(function* () {
			const readyHeader = yield* hooks.buildReady(authority, attachment);
			const readyAttachment: HubWebSocketAttachment = {
				state: "ready",
				principal: attachment.principal,
				kind: attachment.kind,
				...(attachment.hostId !== undefined ? { hostId: attachment.hostId } : {}),
				jkt: attachment.jkt,
				conn: attachment.conn,
				epoch: authority.epoch,
				acceptedAt: attachment.acceptedAt,
				deliveredHead: readyHeader.head.seq,
				...(attachment.connectionRole !== undefined
					? { connectionRole: attachment.connectionRole }
					: {}),
				routes: [],
			};
			for (const existingWs of durableObject.getWebSockets()) {
				if (existingWs === ws) continue;
				const other = readAttachment(existingWs);
				if (
					other &&
					other.state === "ready" &&
					other.hostId !== undefined &&
					other.hostId === readyAttachment.hostId &&
					other.connectionRole === readyAttachment.connectionRole
				) {
					closeAndCleanup(existingWs, hubCloseCodes.replaced, "replaced");
				}
			}
			writeAttachment(ws, readyAttachment);
			routeCache.set(ws, new Map());
			const headerObj: Record<string, unknown> = {
				head: readyHeader.head,
				dirRev: readyHeader.dirRev,
				attestations: readyHeader.attestations,
				...(readyHeader.shells !== undefined ? { shells: readyHeader.shells } : {}),
				...(readyHeader.mail !== undefined ? { mail: readyHeader.mail } : {}),
				...(readyHeader.held !== undefined ? { held: readyHeader.held } : {}),
			};
			ws.send(encodeHubBinaryFrame({ kind: "READY", header: headerObj }));
			if (hooks.onReady) yield* hooks.onReady(ws, readyAttachment);
		});

	const handleOpenFrame = (
		ws: WebSocketPort,
		senderAtt: HubWebSocketAttachment,
		rid: number,
		targetId: string,
	): Effect.Effect<void, HubError> =>
		Effect.gen(function* () {
			ensureRoutesHydrated();
			if (senderAtt.routes.length >= hubLimits.maxRoutes) {
				ws.send(encodeHubBinaryFrame({ kind: "REFUSED", rid, reason: 4 }));
				return;
			}
			if (senderAtt.routes.some(([existingRid]) => existingRid === rid)) {
				ws.send(encodeHubBinaryFrame({ kind: "REFUSED", rid, reason: 4 }));
				return;
			}
			const senderAuth = yield* hooks.auth
				.resolveLiveAuthority({
					accountId: hooks.accountId,
					principalId: senderAtt.principal,
					thumbprint: senderAtt.jkt,
					...(senderAtt.epoch !== undefined ? { expectedEpoch: senderAtt.epoch } : {}),
				})
				.pipe(Effect.result);
			if (senderAuth._tag === "Failure") {
				closeAndCleanup(ws, hubCloseCodes.revoked, "authority_revoked");
				return;
			}

			let targetWs: WebSocketPort | undefined;
			let targetAtt: HubWebSocketAttachment | undefined;
			for (const candidate of durableObject.getWebSockets()) {
				if (candidate === ws) continue;
				const att = readAttachment(candidate);
				if (
					att &&
					att.state === "ready" &&
					att.connectionRole !== "listener" &&
					(att.hostId === targetId || att.principal === targetId)
				) {
					targetWs = candidate;
					targetAtt = att;
					break;
				}
			}
			if (!targetWs || !targetAtt) {
				ws.send(encodeHubBinaryFrame({ kind: "REFUSED", rid, reason: 1 }));
				return;
			}
			const targetAuth = yield* hooks.auth
				.resolveLiveAuthority({
					accountId: hooks.accountId,
					principalId: targetAtt.principal,
					thumbprint: targetAtt.jkt,
					...(targetAtt.epoch !== undefined ? { expectedEpoch: targetAtt.epoch } : {}),
				})
				.pipe(Effect.result);
			if (targetAuth._tag === "Failure") {
				closeAndCleanup(targetWs, hubCloseCodes.revoked, "authority_revoked");
				ws.send(encodeHubBinaryFrame({ kind: "REFUSED", rid, reason: 2 }));
				return;
			}
			const peerRid = allocateRouteId(targetAtt.routes);
			if (peerRid === undefined || targetAtt.routes.length >= hubLimits.maxRoutes) {
				ws.send(encodeHubBinaryFrame({ kind: "REFUSED", rid, reason: 4 }));
				return;
			}

			const nextSenderAtt: HubWebSocketAttachment = {
				...senderAtt,
				routes: [...senderAtt.routes, [rid, targetAtt.conn, peerRid]],
			};
			const nextTargetAtt: HubWebSocketAttachment = {
				...targetAtt,
				routes: [...targetAtt.routes, [peerRid, senderAtt.conn, rid]],
			};

			// invariant(AD-13): save both attachments atomically; roll back first if second fails
			writeAttachment(ws, nextSenderAtt);
			try {
				writeAttachment(targetWs, nextTargetAtt);
			} catch (error) {
				writeAttachment(ws, senderAtt);
				ws.send(encodeHubBinaryFrame({ kind: "REFUSED", rid, reason: 4 }));
				return yield* Effect.fail(
					error instanceof Error && error.name === "HubError"
						? (error as HubError)
						: hubError("storage_error", 500, "Failed to persist peer route attachment"),
				);
			}

			let senderMap = routeCache.get(ws);
			if (!senderMap) {
				senderMap = new Map();
				routeCache.set(ws, senderMap);
			}
			let targetMap = routeCache.get(targetWs);
			if (!targetMap) {
				targetMap = new Map();
				routeCache.set(targetWs, targetMap);
			}
			senderMap.set(rid, { peer: targetWs, peerRid });
			targetMap.set(peerRid, { peer: ws, peerRid: rid });

			// invariant(AD-13): OPEN_FOR_PEER always precedes OPENED
			targetWs.send(
				encodeHubBinaryFrame({
					kind: "OPEN_FOR_PEER",
					rid: peerRid,
					principal: senderAtt.principal,
					principalKind: senderAtt.kind,
				}),
			);
			ws.send(encodeHubBinaryFrame({ kind: "OPENED", rid }));
		});

	return {
		acceptSocket(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const nowSeconds = Math.floor(nowMs / 1000);
				if (params.ticket.acct !== hooks.accountId) {
					return yield* Effect.fail(hubError("forbidden", 403, "Ticket account mismatch"));
				}
				if (params.ticket.exp <= nowSeconds) {
					return yield* Effect.fail(hubError("expired", 401, "Socket upgrade ticket expired"));
				}
				if (params.ticket.connectionRole === "listener" && params.ticket.kind !== "host") {
					return yield* Effect.fail(hubError("forbidden", 403, "Listener role is host-only"));
				}
				if (params.bootClaim && params.ticket.kind !== "sandbox") {
					return yield* Effect.fail(
						hubError("invalid_request", 400, "boot=1 requires sandbox principal"),
					);
				}
				const authority = yield* hooks.auth.resolveLiveAuthority({
					accountId: hooks.accountId,
					principalId: params.ticket.sub,
					thumbprint: params.ticket.jkt,
					...(params.ticket.epoch !== undefined ? { expectedEpoch: params.ticket.epoch } : {}),
				});
				if (authority.kind !== params.ticket.kind) {
					return yield* Effect.fail(
						hubError("forbidden", 403, "Ticket principal kind does not match live authority"),
					);
				}
				if (params.ticket.connectionRole === "listener" && authority.kind !== "host") {
					return yield* Effect.fail(
						hubError("forbidden", 403, "Listener role requires live host authority"),
					);
				}
				if (params.bootClaim && authority.kind !== "sandbox") {
					return yield* Effect.fail(
						hubError("forbidden", 403, "boot=1 requires live sandbox authority"),
					);
				}
				const ticketId =
					typeof params.ticket.jti === "string" && params.ticket.jti.length > 0
						? params.ticket.jti
						: base64UrlEncode(sha256(canonicalBytes(params.ticket)));
				const ticketKey = `ws_ticket:${ticketId}`;
				// invariant(AD-13): hub WebSocket upgrade tickets are strictly single-use and consumed atomically in DO SQLite
				const ticketConsumed = durableObject.storage.transactionSync(() => {
					execRun(
						durableObject.storage.sql,
						`DELETE FROM dpop_nonces WHERE kind = 'ws_ticket' AND expires_at <= ?`,
						nowSeconds,
					);
					const existing = queryOne<{ key: string }>(
						durableObject.storage.sql,
						`SELECT key FROM dpop_nonces WHERE key = ? AND kind = 'ws_ticket'`,
						ticketKey,
					);
					if (existing) return false;
					execRun(
						durableObject.storage.sql,
						`INSERT INTO dpop_nonces (key, kind, thumbprint, method, uri, expires_at, consumed)
						 VALUES (?, 'ws_ticket', ?, 'GET', '/v1/ws', ?, 1)`,
						ticketKey,
						params.ticket.jkt,
						Math.max(params.ticket.exp, nowSeconds + HUB_TICKET_MAX_TTL_SECONDS),
					);
					return true;
				});
				if (!ticketConsumed) {
					return yield* Effect.fail(
						hubError("ticket_replayed", 401, "Socket upgrade ticket has already been used"),
					);
				}
				const connId = `conn_${base64UrlEncode(randomBytes(12))}`;
				const authNonce = base64UrlEncode(randomBytes(24));
				const attachment: HubWebSocketAttachment = {
					state: "pending",
					principal: authority.principal,
					kind: toAttachmentKind(authority.kind),
					...(authority.hostId !== undefined ? { hostId: authority.hostId } : {}),
					jkt: authority.thumbprint,
					conn: connId,
					epoch: authority.epoch,
					acceptedAt: nowMs,
					...(params.ticket.connectionRole !== undefined
						? { connectionRole: params.ticket.connectionRole }
						: {}),
					authNonce,
					...(params.bootClaim ? { bootRequested: true as const } : {}),
					ticket: { ...params.ticket },
					routes: [],
				};
				const tags = [
					params.ticket.connectionRole === "listener" ? "listener" : authority.kind,
					`p:${authority.principal}`,
				];
				durableObject.acceptWebSocket(params.ws, tags);
				durableObject.setWebSocketAutoResponse({ request: "ping", response: "pong" });
				writeAttachment(params.ws, attachment);

				const planCfg = hubPlanLimits[hooks.plan ?? "paid"];
				const helloHeader: Record<string, unknown> = {
					account: hooks.accountId,
					nonce: authNonce,
					time: nowMs,
					subprotocol: HUB_SUBPROTOCOL,
					version: hubHelloVersion(),
					limits: {
						maxRecord: hubLimits.maxRecord,
						maxRoutes: hubLimits.maxRoutes,
						maxMailItem: hubLimits.maxMailItem,
						keepaliveMs: planCfg.keepaliveMs,
					},
					blobs: hooks.blobRelayAvailable ?? true,
				};
				params.ws.send(encodeHubBinaryFrame({ kind: "HELLO", header: helloHeader }));
				return attachment;
			});
		},

		handleMessage(ws, message) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const attachment = readAttachment(ws);
				if (!attachment) {
					closeAndCleanup(ws, hubCloseCodes.protocol, "missing_attachment");
					return;
				}
				if (
					(attachment.state === "pending" ||
						attachment.state === "boot" ||
						attachment.state === "resume") &&
					nowMs - attachment.acceptedAt >= HUB_PENDING_LIFETIME_MS
				) {
					closeAndCleanup(ws, hubCloseCodes.authentication, "auth_timeout");
					return;
				}
				if (attachment.state === "pending") {
					if (typeof message === "string") {
						closeAndCleanup(ws, hubCloseCodes.protocol, "expected_binary_auth");
						return;
					}
					const view = message instanceof Uint8Array ? message : new Uint8Array(message);
					if (view.byteLength !== 65 || view[0] !== hubBinaryKinds.AUTH) {
						closeAndCleanup(ws, hubCloseCodes.authentication, "invalid_auth_frame");
						return;
					}
					const authority = yield* hooks.auth
						.resolveLiveAuthority({
							accountId: hooks.accountId,
							principalId: attachment.principal,
							thumbprint: attachment.jkt,
							...(attachment.epoch !== undefined ? { expectedEpoch: attachment.epoch } : {}),
						})
						.pipe(Effect.result);
					if (authority._tag === "Failure") {
						closeAndCleanup(ws, hubCloseCodes.revoked, "authority_revoked");
						return;
					}
					const resolvedAuth = authority.success;
					const challenge = authChallengeBytes(
						hooks.accountId,
						attachment.principal,
						attachment.authNonce,
					);
					const sigValid = p256Verify(
						resolvedAuth.sigJwk,
						challenge,
						toOwnedBytes(view.subarray(1, 65)),
					);
					if (!sigValid) {
						closeAndCleanup(ws, hubCloseCodes.authentication, "invalid_auth_signature");
						return;
					}
					if (attachment.bootRequested && resolvedAuth.standingBootKey) {
						const bootNonce = base64UrlEncode(randomBytes(24));
						const bootAtt: HubWebSocketAttachment = {
							state: "boot",
							principal: attachment.principal,
							kind: attachment.kind,
							...(attachment.hostId !== undefined ? { hostId: attachment.hostId } : {}),
							jkt: attachment.jkt,
							conn: attachment.conn,
							epoch: resolvedAuth.epoch,
							acceptedAt: attachment.acceptedAt,
							bootNonce,
							routes: [],
						};
						writeAttachment(ws, bootAtt);
						ws.send(JSON.stringify({ t: "boot.challenge", nonce: bootNonce }));
						return;
					}
					if (resolvedAuth.pendingResume) {
						const resumeAtt: HubWebSocketAttachment = {
							state: "resume",
							principal: attachment.principal,
							kind: attachment.kind,
							...(attachment.hostId !== undefined ? { hostId: attachment.hostId } : {}),
							jkt: attachment.jkt,
							conn: attachment.conn,
							epoch: resolvedAuth.epoch,
							acceptedAt: attachment.acceptedAt,
							pendingResume: resolvedAuth.pendingResume,
							routes: [],
						};
						writeAttachment(ws, resumeAtt);
						ws.send(
							JSON.stringify({
								t: "resume.required",
								expectEpoch: resolvedAuth.pendingResume.expectEpoch,
							}),
						);
						return;
					}
					yield* transitionToReady(ws, attachment, resolvedAuth);
					return;
				}

				if (attachment.state === "boot") {
					if (typeof message !== "string" || !attachment.hostId) {
						closeAndCleanup(ws, hubCloseCodes.authentication, "expected_boot_proof");
						return;
					}
					let parsed: {
						readonly t?: string;
						readonly signature?: string;
						readonly generation?: number;
					};
					try {
						parsed = JSON.parse(message) as typeof parsed;
					} catch {
						closeAndCleanup(ws, hubCloseCodes.protocol, "invalid_boot_json");
						return;
					}
					if (
						parsed.t !== "boot.proof" ||
						typeof parsed.signature !== "string" ||
						typeof parsed.generation !== "number"
					) {
						closeAndCleanup(ws, hubCloseCodes.authentication, "invalid_boot_proof");
						return;
					}
					const verified = yield* hooks.auth.verifyStandingBootProof({
						accountId: hooks.accountId,
						hostId: attachment.hostId,
						nonce: attachment.bootNonce,
						signature: parsed.signature,
						generation: parsed.generation,
					});
					if (!verified) {
						closeAndCleanup(ws, hubCloseCodes.authentication, "boot_proof_rejected");
						return;
					}
					const authority = yield* hooks.auth.resolveLiveAuthority({
						accountId: hooks.accountId,
						principalId: attachment.principal,
						thumbprint: attachment.jkt,
					});
					yield* transitionToReady(ws, attachment, authority);
					return;
				}

				if (attachment.state === "resume") {
					if (typeof message !== "string") {
						closeAndCleanup(ws, hubCloseCodes.protocol, "expected_resume_claim");
						return;
					}
					let parsed: { readonly t?: string; readonly epoch?: number };
					try {
						parsed = JSON.parse(message) as typeof parsed;
					} catch {
						closeAndCleanup(ws, hubCloseCodes.protocol, "invalid_resume_json");
						return;
					}
					if (
						parsed.t !== "sandbox.resume" ||
						parsed.epoch !== attachment.pendingResume.expectEpoch
					) {
						closeAndCleanup(ws, hubCloseCodes.authentication, "resume_epoch_mismatch");
						return;
					}
					yield* hooks.auth.advancePrincipalEpoch({
						principalId: attachment.principal,
						nextEpoch: parsed.epoch,
					});
					const authority = yield* hooks.auth.resolveLiveAuthority({
						accountId: hooks.accountId,
						principalId: attachment.principal,
						thumbprint: attachment.jkt,
					});
					yield* transitionToReady(ws, attachment, authority);
					return;
				}

				if (attachment.connectionRole === "listener") {
					if (typeof message !== "string") {
						closeAndCleanup(ws, hubCloseCodes.protocol, "listener_text_only");
						return;
					}
					if (hooks.onListenerText) {
						yield* hooks.onListenerText(ws, attachment, message);
					}
					return;
				}

				if (typeof message === "string") {
					let decoded: DecodedHubControl;
					try {
						decoded = decodeHubControl(message);
					} catch {
						closeAndCleanup(ws, hubCloseCodes.protocol, "invalid_control_frame");
						return;
					}
					if (decoded.kind === "owned" && decoded.frame.t === "focus") {
						const updated: HubWebSocketAttachment = {
							...attachment,
							focus: {
								thread: decoded.frame.thread,
								visible: decoded.frame.visible,
								at: nowMs,
							},
						};
						try {
							writeAttachment(ws, updated);
						} catch {
							closeAndCleanup(ws, 1009, "message_too_big");
							return;
						}
					} else if (decoded.kind === "owned" && decoded.frame.t === "presence.report") {
						const updated: HubWebSocketAttachment = {
							...attachment,
							presence: {
								state: decoded.frame.state,
								idleSeconds: decoded.frame.idleSeconds,
								at: nowMs,
							},
						};
						try {
							writeAttachment(ws, updated);
						} catch {
							closeAndCleanup(ws, 1009, "message_too_big");
							return;
						}
					}
					if (hooks.onControlFrame) {
						yield* hooks.onControlFrame(ws, attachment, decoded);
					}
					return;
				}

				// invariant(B2/ADR-E09): preserve exact Uint8Array view byteOffset/byteLength without reading backing ArrayBuffer from offset 0
				const view = message instanceof Uint8Array ? message : new Uint8Array(message);
				if (view.byteLength >= 2 && view[0] === hubBinaryKinds.DATA) {
					if (view.byteLength - 2 > hubLimits.maxRecord) {
						closeAndCleanup(ws, 1009, "message_too_big");
						return;
					}
					ensureRoutesHydrated();
					const rid = view[1];
					if (rid === undefined || rid > hubLimits.maxRouteId) {
						closeAndCleanup(ws, hubCloseCodes.protocol, "invalid_data_rid");
						return;
					}
					const route = routeCache.get(ws)?.get(rid);
					if (!route) {
						ws.send(encodeHubBinaryFrame({ kind: "CLOSE", rid, reason: 1 }));
						return;
					}
					let rewritten: Uint8Array;
					try {
						rewritten = relayHubDataFrameInPlace(view, route.peerRid);
					} catch {
						closeAndCleanup(ws, 1009, "message_too_big");
						return;
					}
					route.peer.send(rewritten);
					return;
				}

				let frame: HubBinaryFrame;
				try {
					frame = decodeHubBinaryFrame(view, "toHub");
				} catch (error) {
					if (error instanceof OversizedMailPutError) {
						closeAndCleanup(ws, 1009, "message_too_big");
						return;
					}
					closeAndCleanup(ws, hubCloseCodes.protocol, "invalid_binary_frame");
					return;
				}

				if (frame.kind === "OPEN") {
					yield* handleOpenFrame(ws, attachment, frame.rid, frame.target);
					return;
				}
				if (frame.kind === "CLOSE") {
					removeRouteBothEnds(ws, frame.rid, frame.reason, true);
					return;
				}
				if (hooks.onBinaryFrame) {
					yield* hooks.onBinaryFrame(ws, attachment, frame);
				}
			});
		},

		handleClose(ws, code) {
			return Effect.gen(function* () {
				const att = readAttachment(ws);
				ensureRoutesHydrated();
				const localRoutes = routeCache.get(ws);
				if (localRoutes) {
					for (const rid of [...localRoutes.keys()]) {
						removeRouteBothEnds(ws, rid, 0, true);
					}
					routeCache.delete(ws);
				}
				if (att && hooks.onPeerDisconnected) {
					yield* hooks.onPeerDisconnected(att, code);
				}
			});
		},

		handleError(ws) {
			return Effect.sync(() => {
				closeAndCleanup(ws, hubCloseCodes.protocol, "socket_error");
			});
		},

		rebuildRoutesFromWebSockets,

		evictPrincipals(principalIds) {
			return Effect.sync(() => {
				const revoked = new Set(principalIds);
				let closed = 0;
				for (const ws of durableObject.getWebSockets()) {
					const att = readAttachment(ws);
					if (att && revoked.has(att.principal)) {
						closeAndCleanup(ws, hubCloseCodes.revoked, "revoked");
						closed++;
					}
				}
				return closed;
			});
		},

		expirePendingConnections() {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				let expired = 0;
				for (const ws of durableObject.getWebSockets()) {
					const att = readAttachment(ws);
					if (
						att &&
						(att.state === "pending" || att.state === "boot" || att.state === "resume") &&
						nowMs - att.acceptedAt >= HUB_PENDING_LIFETIME_MS
					) {
						closeAndCleanup(ws, hubCloseCodes.authentication, "auth_timeout");
						expired++;
					}
				}
				return expired;
			});
		},

		getAttachment(ws) {
			return readAttachment(ws);
		},

		setAttachment(ws, attachment) {
			writeAttachment(ws, attachment);
		},

		listReadyPeers() {
			const peers: { readonly ws: WebSocketPort; readonly attachment: HubWebSocketAttachment }[] =
				[];
			for (const ws of durableObject.getWebSockets()) {
				const att = readAttachment(ws);
				if (att && att.state === "ready") {
					peers.push({ ws, attachment: att });
				}
			}
			return peers;
		},

		sendControl(ws, frame) {
			ws.send(encodeHubControl({ kind: "owned", frame }));
		},
	};
}
