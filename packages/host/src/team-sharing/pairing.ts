import {
	base64UrlDecode,
	base64UrlEncode,
	constantTimeEqual,
	hexEncode,
	randomBytes,
	sha256,
} from "@hudson/protocol/crypto";
import {
	acceptNoiseResponder,
	NoiseError,
	type NoiseStaticKey,
	type NoiseTransportSession,
	openScopedNoiseInitiator,
} from "@hudson/protocol/noise";
import { lanPeerAddress } from "@hudson/protocol/noise-carrier";
import {
	buildTeamNoisePrologue,
	encodeTeamPairUri,
	generateTeamPairingCode,
	TEAM_PAIR_MAX_FAILED_ATTEMPTS,
	TEAM_PAIR_RATE_LIMIT_WINDOW_MS,
	TEAM_PAIR_TTL_MS,
	type TeamPairingOfferView,
	type TeamPeerRecord,
	type TeamTransportKind,
	verifyTeamPairingCode,
} from "@hudson/protocol/team-sharing";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import { HostCallError } from "../errors.ts";
import {
	assertPeerCapacitySync,
	type TeamShareAuthService,
	writeTeamSidecarsSync,
} from "./auth.ts";
import {
	openRelayChannel,
	pollRelayMessages,
	type TeamPeerChannel,
	type TeamRelayTransport,
	type TeamSigningIdentity,
} from "./outbox.ts";

const TEXT_ENCODER = new TextEncoder();

export interface CreateOfferResult {
	readonly offerId: string;
	readonly code: string;
	readonly uri: string;
	readonly expiresAtMs: number;
}

export interface AcceptPairingAttemptInput {
	readonly offerId?: string;
	readonly targetEndpoint?: string;
	readonly code: string;
	readonly candidatePeerId: string;
	readonly candidateEndpoint: string;
	readonly candidateName: string;
	readonly candidateSigningJwk: string;
	readonly candidateNoiseKey: string;
}

export interface ConfirmPairingInput {
	readonly offerId: string;
	readonly decision: "allow" | "deny";
	readonly transportHint?: TeamTransportKind;
	readonly lanUrl?: string | null;
	readonly relayUrl?: string | null;
}

export interface DirectNoiseExchange {
	readonly exchange: (message1: Uint8Array) => Effect.Effect<Uint8Array, HostCallError>;
	readonly sendCiphertext: (bytes: Uint8Array) => Effect.Effect<void, HostCallError>;
	readonly receiveCiphertext: () => Effect.Effect<Uint8Array | undefined, HostCallError>;
}

export type WebRtcSignaler = (
	peer: TeamPeerRecord,
	sdpOffer: string,
) => Effect.Effect<{ readonly sdpAnswer: string }, HostCallError>;

interface OfferRow {
	readonly offer_id: string;
	readonly code_sha256: string;
	readonly endpoint_id: string;
	readonly noise_public_key: string;
	readonly relay_url: string | null;
	readonly state: TeamPairingOfferView["state"];
	readonly candidate_peer_id: string | null;
	readonly candidate_endpoint: string | null;
	readonly candidate_name: string | null;
	readonly candidate_sig_jwk: string | null;
	readonly candidate_nx: string | null;
	readonly failed_attempts: number;
	readonly expires_ms: number;
}

interface PeerRow {
	readonly peer_id: string;
	readonly endpoint_id: string;
	readonly display_name: string;
	readonly signing_public_jwk: string;
	readonly noise_public_key: string;
	readonly transport_hint: TeamTransportKind;
	readonly lan_url: string | null;
	readonly relay_url: string | null;
	readonly state: "active" | "revoked";
	readonly added_ms: number;
	readonly revoked_ms: number | null;
	readonly host_id: string;
}

function rowToPeerRecord(row: PeerRow): TeamPeerRecord {
	return {
		peerId: row.peer_id,
		endpointId: row.endpoint_id,
		displayName: row.display_name,
		signingPublicJwk: row.signing_public_jwk,
		noisePublicKey: row.noise_public_key,
		transportHint: row.transport_hint,
		lanUrl: row.lan_url,
		relayUrl: row.relay_url,
		state: row.state,
		addedMs: row.added_ms,
		revokedMs: row.revoked_ms,
		hostId: row.host_id,
	};
}

function hashPairingCode(code: string): Uint8Array {
	return sha256(TEXT_ENCODER.encode(`hudson/team-pair-code/v1:${code}`));
}

const mapErr = (error: unknown) =>
	error instanceof HostCallError
		? error
		: new HostCallError({
				code: "unavailable",
				message: error instanceof Error ? error.message : String(error),
			});

function isValidLanEndpoint(lanUrl: string | null): boolean {
	if (!lanUrl) return false;
	const parsed = URL.parse(lanUrl);
	if (!parsed) return false;
	if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:" && parsed.protocol !== "http:") {
		return false;
	}
	return lanPeerAddress(parsed.hostname);
}

export function makeTeamSharingPairing(deps: {
	readonly auth: TeamShareAuthService;
	readonly localEndpointId: string;
	readonly staticNoiseKey: NoiseStaticKey;
	readonly signingIdentity?: TeamSigningIdentity;
	readonly relayTransport?: TeamRelayTransport;
}) {
	const { auth, localEndpointId, staticNoiseKey } = deps;
	const localNoisePublicKey = base64UrlEncode(staticNoiseKey.publicKey);
	const failedByPeerRef = Ref.makeUnsafe<ReadonlyMap<string, readonly number[]>>(new Map());

	const createOffer = (options?: {
		readonly relayUrl?: string;
		readonly peerUrl?: string;
		readonly ttlMs?: number;
	}): Effect.Effect<CreateOfferResult, HostCallError> =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			const code = generateTeamPairingCode();
			const offerId = `tpo_${hexEncode(randomBytes(12))}`;
			const expiresAtMs = nowMs + (options?.ttlMs ?? TEAM_PAIR_TTL_MS);
			const codeDigest = hexEncode(hashPairingCode(code));
			const relayUrl = options?.relayUrl ?? null;
			const peerUrl = options?.peerUrl;

			yield* auth.db
				.withDurableCommit((tx) => {
					tx.run(
						`INSERT INTO team_pairing_offers(
							offer_id, code_sha256, endpoint_id, noise_public_key, relay_url,
							state, failed_attempts, expires_ms, created_ms, updated_ms
						) VALUES(?,?,?,?,?,'open',0,?,?,?)`,
						offerId,
						codeDigest,
						localEndpointId,
						localNoisePublicKey,
						relayUrl,
						expiresAtMs,
						nowMs,
						nowMs,
					);
				})
				.pipe(Effect.mapError(mapErr));

			return {
				offerId,
				code,
				uri: encodeTeamPairUri({
					endpoint: localEndpointId,
					code,
					offer: offerId,
					nx: localNoisePublicKey,
					...(relayUrl ? { relay: relayUrl } : {}),
					...(peerUrl ? { peerUrl } : {}),
				}),
				expiresAtMs,
			};
		});

	const acceptAttempt = (
		input: AcceptPairingAttemptInput,
	): Effect.Effect<
		{ readonly status: "awaiting_confirmation" | "rejected" | "burned"; readonly offerId: string },
		HostCallError
	> =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			const windowStart = nowMs - TEAM_PAIR_RATE_LIMIT_WINDOW_MS;
			const attemptsMap = yield* Ref.get(failedByPeerRef);
			const recentFails = (attemptsMap.get(input.candidatePeerId) ?? []).filter(
				(ts) => ts > windowStart,
			);
			const requestedOfferId = input.offerId?.trim() ?? "";
			const fallbackOfferId = requestedOfferId || input.code;
			if (recentFails.length >= TEAM_PAIR_MAX_FAILED_ATTEMPTS) {
				return { status: "burned" as const, offerId: fallbackOfferId };
			}

			const attemptResult = yield* auth.db
				.withDurableCommit((tx) => {
					const presentedDigest = hexEncode(hashPairingCode(input.code));
					const presentedBytes = TEXT_ENCODER.encode(presentedDigest);
					const validFormat = verifyTeamPairingCode(input.code, input.code);
					const matchesOfferCode = (row: OfferRow) => {
						const expectedBytes = TEXT_ENCODER.encode(row.code_sha256);
						return (
							validFormat &&
							expectedBytes.byteLength === presentedBytes.byteLength &&
							constantTimeEqual(expectedBytes, presentedBytes)
						);
					};

					const directOffer =
						requestedOfferId.length > 0
							? tx.get<OfferRow>(
									"SELECT * FROM team_pairing_offers WHERE offer_id = ?",
									requestedOfferId,
								)
							: undefined;

					if (directOffer !== undefined) {
						if (directOffer.state !== "open") {
							return { outcome: "rejected" as const, offerId: directOffer.offer_id };
						}
						if (directOffer.expires_ms <= nowMs) {
							tx.run(
								"UPDATE team_pairing_offers SET state = 'expired', updated_ms = ? WHERE offer_id = ?",
								nowMs,
								directOffer.offer_id,
							);
							return { outcome: "rejected" as const, offerId: directOffer.offer_id };
						}
						if (!matchesOfferCode(directOffer)) {
							const nextFails = directOffer.failed_attempts + 1;
							const nextState = nextFails >= TEAM_PAIR_MAX_FAILED_ATTEMPTS ? "burned" : "open";
							tx.run(
								"UPDATE team_pairing_offers SET failed_attempts = ?, state = ?, updated_ms = ? WHERE offer_id = ?",
								nextFails,
								nextState,
								nowMs,
								directOffer.offer_id,
							);
							return {
								outcome: nextState === "burned" ? ("burned" as const) : ("failed" as const),
								offerId: directOffer.offer_id,
							};
						}
						tx.run(
							`UPDATE team_pairing_offers
							 SET state = 'awaiting_confirmation',
							     candidate_peer_id = ?,
							     candidate_endpoint = ?,
							     candidate_name = ?,
							     candidate_sig_jwk = ?,
							     candidate_nx = ?,
							     updated_ms = ?
							 WHERE offer_id = ? AND state = 'open'`,
							input.candidatePeerId,
							input.candidateEndpoint,
							input.candidateName,
							input.candidateSigningJwk,
							input.candidateNoiseKey,
							nowMs,
							directOffer.offer_id,
						);
						return { outcome: "awaiting_confirmation" as const, offerId: directOffer.offer_id };
					}

					if (requestedOfferId.length > 0 && !/^\d{6}$/u.test(requestedOfferId)) {
						return { outcome: "rejected" as const, offerId: requestedOfferId };
					}

					const lookupEndpoint = input.targetEndpoint ?? localEndpointId;
					const openOffers = tx.all<OfferRow>(
						"SELECT * FROM team_pairing_offers WHERE endpoint_id = ? AND state = 'open' ORDER BY created_ms DESC",
						lookupEndpoint,
					);
					let matchedOffer: OfferRow | undefined;
					let anyExpiredOrLive = false;
					let burnedAny = false;
					for (const candidate of openOffers) {
						if (candidate.expires_ms <= nowMs) {
							tx.run(
								"UPDATE team_pairing_offers SET state = 'expired', updated_ms = ? WHERE offer_id = ?",
								nowMs,
								candidate.offer_id,
							);
							continue;
						}
						anyExpiredOrLive = true;
						if (matchesOfferCode(candidate)) {
							matchedOffer = candidate;
						}
					}
					if (!matchedOffer) {
						if (!anyExpiredOrLive) {
							return { outcome: "rejected" as const, offerId: fallbackOfferId };
						}
						for (const candidate of openOffers) {
							if (candidate.expires_ms <= nowMs) continue;
							const nextFails = candidate.failed_attempts + 1;
							const nextState = nextFails >= TEAM_PAIR_MAX_FAILED_ATTEMPTS ? "burned" : "open";
							if (nextState === "burned") burnedAny = true;
							tx.run(
								"UPDATE team_pairing_offers SET failed_attempts = ?, state = ?, updated_ms = ? WHERE offer_id = ?",
								nextFails,
								nextState,
								nowMs,
								candidate.offer_id,
							);
						}
						return {
							outcome: burnedAny ? ("burned" as const) : ("failed" as const),
							offerId: openOffers[0]?.offer_id ?? fallbackOfferId,
						};
					}

					tx.run(
						`UPDATE team_pairing_offers
						 SET state = 'awaiting_confirmation',
						     candidate_peer_id = ?,
						     candidate_endpoint = ?,
						     candidate_name = ?,
						     candidate_sig_jwk = ?,
						     candidate_nx = ?,
						     updated_ms = ?
						 WHERE offer_id = ? AND state = 'open'`,
						input.candidatePeerId,
						input.candidateEndpoint,
						input.candidateName,
						input.candidateSigningJwk,
						input.candidateNoiseKey,
						nowMs,
						matchedOffer.offer_id,
					);
					return { outcome: "awaiting_confirmation" as const, offerId: matchedOffer.offer_id };
				})
				.pipe(Effect.mapError(mapErr));

			if (attemptResult.outcome === "failed" || attemptResult.outcome === "burned") {
				const next = new Map(attemptsMap);
				next.set(input.candidatePeerId, [...recentFails, nowMs]);
				yield* Ref.set(failedByPeerRef, next);
				return {
					status: attemptResult.outcome === "burned" ? ("burned" as const) : ("rejected" as const),
					offerId: attemptResult.offerId,
				};
			}
			if (attemptResult.outcome === "rejected") {
				return { status: "rejected" as const, offerId: attemptResult.offerId };
			}
			return { status: "awaiting_confirmation" as const, offerId: attemptResult.offerId };
		});

	const confirmOffer = (
		input: ConfirmPairingInput,
	): Effect.Effect<
		{ readonly confirmed: boolean; readonly peer?: TeamPeerRecord },
		HostCallError
	> =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			const result = yield* auth.db
				.withDurableCommit((tx) => {
					const offer = tx.get<OfferRow>(
						"SELECT * FROM team_pairing_offers WHERE offer_id = ?",
						input.offerId,
					);
					if (offer?.state !== "awaiting_confirmation") {
						throw new HostCallError({
							code: "conflict",
							message: "Pairing offer is not awaiting confirmation.",
						});
					}
					if (offer.expires_ms <= nowMs) {
						tx.run(
							"UPDATE team_pairing_offers SET state = 'expired', updated_ms = ? WHERE offer_id = ?",
							nowMs,
							offer.offer_id,
						);
						throw new HostCallError({ code: "invalid", message: "Pairing offer expired." });
					}

					const consumed = tx.run(
						"UPDATE team_pairing_offers SET state = 'consumed', updated_ms = ? WHERE offer_id = ? AND state = 'awaiting_confirmation'",
						nowMs,
						offer.offer_id,
					);
					if (consumed.changes !== 1) {
						throw new HostCallError({
							code: "conflict",
							message: "Pairing offer was already consumed.",
						});
					}

					if (input.decision === "deny") {
						return { confirmed: false as const };
					}

					if (
						!offer.candidate_peer_id ||
						!offer.candidate_endpoint ||
						!offer.candidate_name ||
						!offer.candidate_sig_jwk ||
						!offer.candidate_nx
					) {
						throw new HostCallError({
							code: "invalid",
							message: "Pairing offer is missing candidate identity.",
						});
					}

					assertPeerCapacitySync(tx);
					const transportHint: TeamTransportKind =
						input.transportHint ?? (input.lanUrl ? "lan" : input.relayUrl ? "relay" : "webrtc");
					tx.run(
						`INSERT INTO team_peers(
							peer_id, endpoint_id, display_name, signing_public_jwk, noise_public_key,
							transport_hint, lan_url, relay_url, state, added_ms, revoked_ms, host_id
						) VALUES(?,?,?,?,?,?,?,?,'active',?,NULL,?)
						ON CONFLICT(peer_id) DO UPDATE SET
							endpoint_id = excluded.endpoint_id,
							display_name = excluded.display_name,
							signing_public_jwk = excluded.signing_public_jwk,
							noise_public_key = excluded.noise_public_key,
							transport_hint = excluded.transport_hint,
							lan_url = excluded.lan_url,
							relay_url = excluded.relay_url,
							state = 'active',
							revoked_ms = NULL`,
						offer.candidate_peer_id,
						offer.candidate_endpoint,
						offer.candidate_name,
						offer.candidate_sig_jwk,
						offer.candidate_nx,
						transportHint,
						input.lanUrl ?? null,
						input.relayUrl ?? offer.relay_url,
						nowMs,
						auth.hostId,
					);
					writeTeamSidecarsSync(auth.rootDir, auth.hostId, tx);
					const row = tx.get<PeerRow>(
						"SELECT * FROM team_peers WHERE peer_id = ?",
						offer.candidate_peer_id,
					);
					if (!row) {
						throw new HostCallError({ code: "unavailable", message: "Failed to persist peer." });
					}
					return { confirmed: true as const, peer: rowToPeerRecord(row) };
				})
				.pipe(Effect.mapError(mapErr));

			yield* auth.refreshPeerEndpoints;
			if (result.confirmed && result.peer) {
				const postOk = yield* auth.verifyPostInsert(result.peer.peerId, result.peer.endpointId);
				if (!postOk) {
					return yield* new HostCallError({
						code: "forbidden",
						message: "Peer authorization was revoked during pairing confirmation.",
					});
				}
			}
			return result;
		});

	const revokePeer = (
		peerId: string,
		reason = "revoked_by_owner",
	): Effect.Effect<void, HostCallError> =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			yield* auth.db
				.withDurableCommit((tx) => {
					tx.run(
						"UPDATE team_peers SET state = 'revoked', revoked_ms = ? WHERE peer_id = ?",
						nowMs,
						peerId,
					);
					tx.run(
						"INSERT OR REPLACE INTO team_share_revocations(revocation_id,target_kind,target_id,reason,revoked_ms) VALUES(?,?,?,?,?)",
						`rev_peer_${peerId}_${nowMs}`,
						"peer",
						peerId,
						reason,
						nowMs,
					);
					writeTeamSidecarsSync(auth.rootDir, auth.hostId, tx);
				})
				.pipe(Effect.mapError(mapErr));
			yield* auth.refreshPeerEndpoints;
		});

	const listPeers = (): Effect.Effect<readonly TeamPeerRecord[], HostCallError> =>
		auth.db
			.readQueryOnly((tx) =>
				tx
					.all<PeerRow>("SELECT * FROM team_peers ORDER BY added_ms DESC, peer_id ASC")
					.map(rowToPeerRecord),
			)
			.pipe(Effect.mapError(mapErr));

	const listOffers = (): Effect.Effect<readonly TeamPairingOfferView[], HostCallError> =>
		auth.db
			.readQueryOnly((tx) =>
				tx
					.all<OfferRow>("SELECT * FROM team_pairing_offers ORDER BY created_ms DESC")
					.map((row) => ({
						offerId: row.offer_id,
						endpointId: row.endpoint_id,
						noisePublicKey: row.noise_public_key,
						relayUrl: row.relay_url,
						state: row.state,
						expiresAtMs: row.expires_ms,
						...(row.candidate_peer_id ? { candidatePeerId: row.candidate_peer_id } : {}),
						...(row.candidate_name ? { candidateName: row.candidate_name } : {}),
					})),
			)
			.pipe(Effect.mapError(mapErr));

	const acceptDirectNoiseExchange = (input: {
		readonly remoteEndpoint: string;
		readonly message1: Uint8Array;
	}): Effect.Effect<
		{ readonly message2: Uint8Array; readonly session: NoiseTransportSession },
		HostCallError
	> =>
		Effect.gen(function* () {
			const allowedOnHello = yield* auth.verifyOnHello(input.remoteEndpoint);
			if (!allowedOnHello) {
				return yield* new HostCallError({
					code: "forbidden",
					message: "Peer is not authorized for team sharing.",
				});
			}
			const peer = yield* auth.db
				.readQueryOnly((tx) =>
					tx.get<PeerRow>(
						"SELECT * FROM team_peers WHERE endpoint_id = ? AND state = 'active'",
						input.remoteEndpoint,
					),
				)
				.pipe(Effect.mapError(mapErr));
			if (!peer) {
				return yield* new HostCallError({ code: "forbidden", message: "Unknown team peer." });
			}

			const pending = yield* acceptNoiseResponder({
				staticKey: staticNoiseKey,
				message1: input.message1,
				prologue: buildTeamNoisePrologue(input.remoteEndpoint, localEndpointId),
			}).pipe(Effect.mapError(mapErr));

			const presented = base64UrlEncode(pending.remoteStaticPublicKey);
			const expectedBytes = TEXT_ENCODER.encode(peer.noise_public_key);
			const presentedBytes = TEXT_ENCODER.encode(presented);
			if (
				expectedBytes.byteLength !== presentedBytes.byteLength ||
				!constantTimeEqual(expectedBytes, presentedBytes)
			) {
				pending.discard();
				return yield* new HostCallError({
					code: "forbidden",
					message: "Peer Noise static key mismatch.",
				});
			}

			const postAllowed = yield* auth.verifyPostInsert(peer.peer_id, peer.endpoint_id);
			if (!postAllowed) {
				pending.discard();
				return yield* new HostCallError({
					code: "forbidden",
					message: "Peer revoked prior to welcome.",
				});
			}

			const responded = yield* pending.respond(new Uint8Array(0)).pipe(Effect.mapError(mapErr));
			return { message2: responded.message2, session: responded.session };
		});

	const openNoiseChannel = (
		transport: "lan" | "webrtc",
		peer: TeamPeerRecord,
		wire: DirectNoiseExchange,
	): Effect.Effect<TeamPeerChannel, HostCallError, Scope.Scope> =>
		Effect.gen(function* () {
			const { session } = yield* openScopedNoiseInitiator({
				staticKey: staticNoiseKey,
				responderStaticPublicKey: base64UrlDecode(peer.noisePublicKey),
				prologue: buildTeamNoisePrologue(localEndpointId, peer.endpointId),
				exchange: (message1) =>
					wire.exchange(message1).pipe(
						Effect.mapError(
							(err) =>
								new NoiseError({
									code: "handshake_failed",
									message: err.message,
									cause: err,
								}),
						),
					),
			}).pipe(Effect.mapError(mapErr));

			return {
				transport,
				handshakeHash: session.handshakeHash,
				sendFrame: (bytes) =>
					session.seal(bytes).pipe(Effect.mapError(mapErr), Effect.flatMap(wire.sendCiphertext)),
				receiveFrame: () =>
					wire
						.receiveCiphertext()
						.pipe(
							Effect.flatMap((cipher) =>
								cipher
									? session.open(cipher).pipe(Effect.mapError(mapErr))
									: Effect.succeed(undefined),
							),
						),
			};
		});

	const openWebRtcChannel = (
		peer: TeamPeerRecord,
		webrtcDial?: (peer: TeamPeerRecord) => Effect.Effect<DirectNoiseExchange, HostCallError>,
		webrtcSignaler?: WebRtcSignaler,
	): Effect.Effect<TeamPeerChannel, HostCallError, Scope.Scope> =>
		Effect.gen(function* () {
			if (webrtcDial) {
				const wire = yield* webrtcDial(peer);
				return yield* openNoiseChannel("webrtc", peer, wire);
			}
			if (!webrtcSignaler) {
				return yield* new HostCallError({
					code: "unavailable",
					message: "WebRTC signaling channel is not configured; falling back to relay.",
				});
			}
			// invariant(AGENTS.md Rule 3): load werift lazily only when an active WebRTC signaler is configured.
			const werift = yield* Effect.tryPromise({
				try: () => import("werift"),
				catch: () =>
					new HostCallError({ code: "unavailable", message: "WebRTC transport unavailable." }),
			});
			const pc = yield* Effect.acquireRelease(
				Effect.sync(() => new werift.RTCPeerConnection({})),
				(conn) => Effect.promise(() => conn.close().catch(() => {})),
			);
			const dc = pc.createDataChannel("hudson-team");
			const queue: Uint8Array[] = [];
			const waiters: Array<(frame: Uint8Array | undefined) => void> = [];
			dc.onMessage.subscribe((msg) => {
				const bytes = msg instanceof Uint8Array ? msg : TEXT_ENCODER.encode(String(msg));
				const waiter = waiters.shift();
				if (waiter) waiter(bytes);
				else queue.push(bytes);
			});
			const offer = yield* Effect.tryPromise({
				try: () => pc.createOffer(),
				catch: mapErr,
			});
			yield* Effect.tryPromise({
				try: () => pc.setLocalDescription(offer),
				catch: mapErr,
			});
			const { sdpAnswer } = yield* webrtcSignaler(peer, offer.sdp);
			yield* Effect.tryPromise({
				try: () => pc.setRemoteDescription({ type: "answer", sdp: sdpAnswer }),
				catch: mapErr,
			});
			const receiveBytes = () =>
				Effect.callback<Uint8Array | undefined>((resume) => {
					const buffered = queue.shift();
					if (buffered) {
						resume(Effect.succeed(buffered));
						return;
					}
					const handler = (frame: Uint8Array | undefined) => resume(Effect.succeed(frame));
					waiters.push(handler);
					return Effect.sync(() => {
						const idx = waiters.indexOf(handler);
						if (idx >= 0) waiters.splice(idx, 1);
					});
				});
			const wire: DirectNoiseExchange = {
				exchange: (message1) =>
					Effect.sync(() => dc.send(Buffer.from(message1))).pipe(
						Effect.andThen(receiveBytes()),
						Effect.flatMap((msg2) =>
							msg2
								? Effect.succeed(msg2)
								: Effect.fail(
										new HostCallError({ code: "unavailable", message: "WebRTC closed." }),
									),
						),
					),
				sendCiphertext: (bytes) => Effect.sync(() => dc.send(Buffer.from(bytes))),
				receiveCiphertext: receiveBytes,
			};
			return yield* openNoiseChannel("webrtc", peer, wire);
		});

	const connectPeerChannel = (input: {
		readonly peer: TeamPeerRecord;
		readonly lanDial?: (peer: TeamPeerRecord) => Effect.Effect<DirectNoiseExchange, HostCallError>;
		readonly webrtcDial?: (
			peer: TeamPeerRecord,
		) => Effect.Effect<DirectNoiseExchange, HostCallError>;
		readonly webrtcSignaler?: WebRtcSignaler;
		readonly relay?: TeamRelayTransport;
	}): Effect.Effect<TeamPeerChannel, HostCallError, Scope.Scope> =>
		Effect.gen(function* () {
			if (input.lanDial && isValidLanEndpoint(input.peer.lanUrl)) {
				const lanResult = yield* Effect.result(
					input
						.lanDial(input.peer)
						.pipe(Effect.flatMap((wire) => openNoiseChannel("lan", input.peer, wire))),
				);
				if (lanResult._tag === "Success") return lanResult.success;
			}
			if (input.webrtcDial || input.webrtcSignaler) {
				const rtcResult = yield* Effect.result(
					openWebRtcChannel(input.peer, input.webrtcDial, input.webrtcSignaler),
				);
				if (rtcResult._tag === "Success") return rtcResult.success;
			}
			return yield* openRelayChannel(
				input.peer,
				deps.signingIdentity,
				input.relay ?? deps.relayTransport,
			);
		});

	return {
		createOffer,
		acceptAttempt,
		confirmOffer,
		revokePeer,
		listPeers,
		listOffers,
		acceptDirectNoiseExchange,
		connectPeerChannel,
		pollRelayMessages: (relayOverride?: TeamRelayTransport) =>
			Effect.gen(function* () {
				const peers = yield* listPeers();
				const relay = relayOverride ?? deps.relayTransport;
				return yield* pollRelayMessages({
					peers,
					signing: deps.signingIdentity,
					...(relay ? { relayTransport: relay } : {}),
				});
			}),
	};
}
