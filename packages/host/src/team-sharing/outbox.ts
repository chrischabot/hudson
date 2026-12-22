import { canonicalJson } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	hexEncode,
	type P256PublicJwk,
	randomBytes,
} from "@hudson/protocol/crypto";
import {
	openEnvelope,
	type ReviewEnvelope,
	ReviewEnvelope as ReviewEnvelopeSchema,
	sealEnvelope,
	signTake,
} from "@hudson/protocol/shared-review";
import {
	TEAM_REPLY_MAX_BYTES,
	type TeamPeerRecord,
	type TeamReplyDto,
	TeamReplyDtoSchema,
	type TeamTransportKind,
	utf8ByteLength,
} from "@hudson/protocol/team-sharing";
import { jwkThumbprint } from "@hudson/protocol/trust";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { HostCallError } from "../errors.ts";
import type { TeamShareAuthService } from "./auth.ts";

export interface TeamRelayTransport {
	readonly put: (
		envelope: ReviewEnvelope,
	) => Effect.Effect<{ readonly accepted: true }, HostCallError>;
	readonly take: (
		request: unknown,
	) => Effect.Effect<{ readonly envelopes: readonly ReviewEnvelope[] }, HostCallError>;
}

export interface TeamSigningIdentity {
	readonly signingPublicJwk: P256PublicJwk;
	readonly kxPublicJwk: P256PublicJwk;
	readonly kxPrivateKey: Uint8Array;
	readonly sign: (message: Uint8Array) => Uint8Array;
}

export interface TeamPeerChannel {
	readonly transport: TeamTransportKind;
	readonly sendFrame: (bytes: Uint8Array) => Effect.Effect<void, HostCallError>;
	readonly receiveFrame: () => Effect.Effect<Uint8Array | undefined, HostCallError>;
	readonly handshakeHash?: Uint8Array;
}

const TEXT_ENCODER = new TextEncoder();
const MAX_OUTBOX_ATTEMPTS = 8;

interface OutboxSqlRow {
	readonly outbox_id: string;
	readonly peer_id: string;
	readonly share_id: string;
	readonly thread_id: string;
	readonly request_id: string;
	readonly reply_json: string;
	readonly state: "pending" | "sending" | "delivered" | "revoked" | "failed";
	readonly attempts: number;
	readonly next_at_ms: number;
	readonly created_ms: number;
	readonly updated_ms: number;
}

export interface TeamOutboxEntryView {
	readonly outboxId: string;
	readonly peerId: string;
	readonly shareId: string;
	readonly threadId: string;
	readonly requestId: string;
	readonly state: OutboxSqlRow["state"];
	readonly attempts: number;
	readonly nextAtMs: number;
}

type PeerChannelOpener = (
	peer: TeamPeerRecord,
) => Effect.Effect<TeamPeerChannel, HostCallError, Scope.Scope>;

const mapErr = (error: unknown) =>
	error instanceof HostCallError
		? error
		: new HostCallError({
				code: "unavailable",
				message: error instanceof Error ? error.message : String(error),
			});

function parsePeerJwkPair(rawJson: string) {
	const JwkSchema = Schema.Struct({
		kty: Schema.Literal("EC"),
		crv: Schema.Literal("P-256"),
		x: Schema.String,
		y: Schema.String,
	});
	const parsedIdentity = JSON.parse(rawJson) as unknown;
	const decodedPair = Schema.decodeUnknownOption(Schema.Struct({ sig: JwkSchema, kx: JwkSchema }))(
		parsedIdentity,
	);
	const sig: P256PublicJwk =
		decodedPair._tag === "Some"
			? decodedPair.value.sig
			: Schema.decodeUnknownSync(JwkSchema)(parsedIdentity);
	const kx: P256PublicJwk = decodedPair._tag === "Some" ? decodedPair.value.kx : sig;
	return { sig, kx };
}

export function makeHttpReviewRelayTransport(baseUrl: string): TeamRelayTransport {
	const normalized = baseUrl.replace(/\/+$/u, "");
	return {
		put: (envelope) =>
			Effect.tryPromise({
				try: async () => {
					const response = await fetch(`${normalized}/v1/reviews/put`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(envelope),
					});
					if (!response.ok) {
						throw new HostCallError({
							code: response.status === 429 ? "overloaded" : "unavailable",
							message: `Relay put failed (${response.status})`,
						});
					}
					return { accepted: true as const };
				},
				catch: mapErr,
			}),
		take: (request) =>
			Effect.tryPromise({
				try: async () => {
					const response = await fetch(`${normalized}/v1/reviews/take`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(request),
					});
					if (!response.ok) {
						throw new HostCallError({
							code: response.status === 429 ? "overloaded" : "unavailable",
							message: `Relay take failed (${response.status})`,
						});
					}
					const body = (await response.json()) as { readonly envelopes?: readonly unknown[] };
					const envelopes = (body.envelopes ?? []).map((item) =>
						Schema.decodeUnknownSync(ReviewEnvelopeSchema)(item),
					);
					return { envelopes };
				},
				catch: mapErr,
			}),
	};
}

export function openRelayChannel(
	peer: TeamPeerRecord,
	signing: TeamSigningIdentity | undefined,
	relayTransport?: TeamRelayTransport,
): Effect.Effect<TeamPeerChannel, HostCallError> {
	return Effect.gen(function* () {
		const relay =
			relayTransport ?? (peer.relayUrl ? makeHttpReviewRelayTransport(peer.relayUrl) : undefined);
		if (!relay) {
			return yield* new HostCallError({
				code: "unavailable",
				message: "No mounted review-relay fallback configured for team peer.",
			});
		}
		if (!signing) {
			return yield* new HostCallError({
				code: "unavailable",
				message: "Local signing identity is required for review-relay envelopes.",
			});
		}
		const { sig: peerSigJwk, kx: peerKxJwk } = parsePeerJwkPair(peer.signingPublicJwk);
		const inbox: Uint8Array[] = [];
		const seenMarks = new Set<string>();

		return {
			transport: "relay",
			sendFrame: (bytes) =>
				Effect.gen(function* () {
					const nowMs = yield* Clock.currentTimeMillis;
					const envelope = yield* sealEnvelope({
						to: { sig: peerSigJwk, kx: peerKxJwk },
						from: signing.signingPublicJwk,
						live: false,
						at: nowMs,
						message: { payloadB64: base64UrlEncode(bytes) },
						sign: signing.sign,
					}).pipe(Effect.mapError(mapErr));
					yield* relay.put(envelope);
				}),
			receiveFrame: () =>
				Effect.gen(function* () {
					const queued = inbox.shift();
					if (queued) return queued;
					const nowMs = yield* Clock.currentTimeMillis;
					const takeReq = signTake(
						{
							key: signing.signingPublicJwk,
							at: nowMs,
							nonce: `tk_${hexEncode(randomBytes(16))}`,
							live: false,
							done: [...seenMarks].slice(-64),
							waitMs: 0,
						},
						signing.sign,
					);
					const { envelopes } = yield* relay.take(takeReq);
					for (const env of envelopes) {
						if (seenMarks.has(env.signature)) continue;
						seenMarks.add(env.signature);
						if (jwkThumbprint(env.from) !== jwkThumbprint(peerSigJwk)) continue;
						const opened = yield* openEnvelope(env, signing.kxPrivateKey).pipe(
							Effect.mapError(mapErr),
						);
						if (
							opened &&
							typeof opened === "object" &&
							"payloadB64" in opened &&
							typeof (opened as { readonly payloadB64?: unknown }).payloadB64 === "string"
						) {
							inbox.push(base64UrlDecode((opened as { readonly payloadB64: string }).payloadB64));
						}
					}
					return inbox.shift();
				}),
		};
	});
}

export function pollRelayMessages(input: {
	readonly peers: readonly TeamPeerRecord[];
	readonly signing: TeamSigningIdentity | undefined;
	readonly relayTransport?: TeamRelayTransport;
}): Effect.Effect<
	readonly { readonly peerId: string; readonly payload: Uint8Array }[],
	HostCallError
> {
	return Effect.gen(function* () {
		const { peers, signing, relayTransport } = input;
		if (!relayTransport || !signing) return [];
		const byThumbprint = new Map<string, TeamPeerRecord>();
		for (const peer of peers) {
			if (peer.state !== "active") continue;
			try {
				const { sig } = parsePeerJwkPair(peer.signingPublicJwk);
				byThumbprint.set(jwkThumbprint(sig), peer);
			} catch {}
		}
		if (byThumbprint.size === 0) return [];
		const nowMs = yield* Clock.currentTimeMillis;
		const takeReq = signTake(
			{
				key: signing.signingPublicJwk,
				at: nowMs,
				nonce: `tk_${hexEncode(randomBytes(16))}`,
				live: false,
				done: [],
				waitMs: 0,
			},
			signing.sign,
		);
		const { envelopes } = yield* relayTransport.take(takeReq);
		const out: { readonly peerId: string; readonly payload: Uint8Array }[] = [];
		const acked: string[] = [];
		for (const env of envelopes) {
			const senderPeer = byThumbprint.get(jwkThumbprint(env.from));
			if (!senderPeer) continue;
			const opened = yield* openEnvelope(env, signing.kxPrivateKey).pipe(Effect.result);
			if (
				opened._tag === "Success" &&
				opened.success &&
				typeof opened.success === "object" &&
				"payloadB64" in opened.success &&
				typeof (opened.success as { readonly payloadB64?: unknown }).payloadB64 === "string"
			) {
				out.push({
					peerId: senderPeer.peerId,
					payload: base64UrlDecode((opened.success as { readonly payloadB64: string }).payloadB64),
				});
				acked.push(env.signature);
			}
		}
		if (acked.length > 0) {
			const ackReq = signTake(
				{
					key: signing.signingPublicJwk,
					at: yield* Clock.currentTimeMillis,
					nonce: `tk_${hexEncode(randomBytes(16))}`,
					live: false,
					done: acked.slice(-64),
					waitMs: 0,
				},
				signing.sign,
			);
			yield* relayTransport.take(ackReq).pipe(Effect.ignore);
		}
		return out;
	});
}

export function makeTeamReplyOutbox(deps: {
	readonly auth: TeamShareAuthService;
	readonly openChannel: PeerChannelOpener;
	readonly maxAttempts?: number;
}) {
	const { auth, openChannel } = deps;
	const maxAttempts = deps.maxAttempts ?? MAX_OUTBOX_ATTEMPTS;
	const peerLocks = new Map<string, Semaphore.Semaphore>();
	const lockForPeer = (peerId: string): Semaphore.Semaphore => {
		let sem = peerLocks.get(peerId);
		if (!sem) {
			sem = Semaphore.makeUnsafe(1);
			peerLocks.set(peerId, sem);
		}
		return sem;
	};

	const enqueueReply = (input: {
		readonly peerId: string;
		readonly shareId: string;
		readonly threadId: string;
		readonly requestId: string;
		readonly replyText: string;
	}): Effect.Effect<{ readonly outboxId: string }, HostCallError> =>
		Effect.gen(function* () {
			if (utf8ByteLength(input.replyText) > TEAM_REPLY_MAX_BYTES) {
				return yield* new HostCallError({
					code: "too_large",
					message: `Team reply exceeds ${TEAM_REPLY_MAX_BYTES} byte limit.`,
				});
			}
			const nowMs = yield* Clock.currentTimeMillis;
			const dto: TeamReplyDto = Schema.decodeUnknownSync(TeamReplyDtoSchema)({
				requestId: input.requestId,
				peerId: input.peerId,
				shareId: input.shareId,
				threadId: input.threadId,
				replyText: input.replyText,
				settledAtMs: nowMs,
			});
			const outboxId = `tro_${hexEncode(randomBytes(12))}`;
			const replyJson = canonicalJson(dto);
			yield* auth.db
				.withDurableCommit((tx) => {
					tx.run(
						`INSERT INTO team_reply_outbox(
							outbox_id, peer_id, share_id, thread_id, request_id, reply_json,
							state, attempts, next_at_ms, created_ms, updated_ms
						) VALUES(?,?,?,?,?,?,'pending',0,?,?,?)`,
						outboxId,
						dto.peerId,
						dto.shareId,
						dto.threadId,
						dto.requestId,
						replyJson,
						nowMs,
						nowMs,
						nowMs,
					);
				})
				.pipe(Effect.mapError(mapErr));
			return { outboxId };
		});

	const markOutboxState = (
		outboxId: string,
		state: OutboxSqlRow["state"],
		attempts: number,
		nextAtMs: number,
	) =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			yield* auth.db
				.withDurableCommit((tx) => {
					tx.run(
						"UPDATE team_reply_outbox SET state = ?, attempts = ?, next_at_ms = ?, updated_ms = ? WHERE outbox_id = ?",
						state,
						attempts,
						nextAtMs,
						nowMs,
						outboxId,
					);
				})
				.pipe(Effect.mapError(mapErr));
		});

	const drainPeer = (
		peerId: string,
	): Effect.Effect<
		{ readonly delivered: number; readonly revoked: number; readonly failed: number },
		HostCallError
	> =>
		lockForPeer(peerId).withPermit(
			Effect.gen(function* () {
				let delivered = 0;
				let revoked = 0;
				let failed = 0;
				const nowMs = yield* Clock.currentTimeMillis;
				const staleSendingBefore = nowMs - 30_000;
				const rows = yield* auth.db
					.withDurableCommit((tx) => {
						const due = tx.all<OutboxSqlRow>(
							`SELECT * FROM team_reply_outbox
							 WHERE peer_id = ?
							   AND next_at_ms <= ?
							   AND (state = 'pending' OR (state = 'sending' AND updated_ms <= ?))
							 ORDER BY created_ms ASC, outbox_id ASC`,
							peerId,
							nowMs,
							staleSendingBefore,
						);
						const claimed: OutboxSqlRow[] = [];
						for (const row of due) {
							const res = tx.run(
								`UPDATE team_reply_outbox
								 SET state = 'sending', updated_ms = ?
								 WHERE outbox_id = ?
								   AND (state = 'pending' OR (state = 'sending' AND updated_ms <= ?))`,
								nowMs,
								row.outbox_id,
								staleSendingBefore,
							);
							if (res.changes === 1) claimed.push(row);
						}
						return claimed;
					})
					.pipe(Effect.mapError(mapErr));

				for (const row of rows) {
					// invariant(07 §3.3): double-check authorization before dial and again right before writing the encrypted frame.
					const preDialAuthorized = yield* auth.isReplyAuthorized(
						row.peer_id,
						row.share_id,
						row.thread_id,
					);
					if (!preDialAuthorized) {
						yield* markOutboxState(row.outbox_id, "revoked", row.attempts, row.next_at_ms);
						revoked += 1;
						continue;
					}

					const peerRow = yield* auth.db
						.readQueryOnly((tx) =>
							tx.get<{
								readonly peer_id: string;
								readonly endpoint_id: string;
								readonly display_name: string;
								readonly signing_public_jwk: string;
								readonly noise_public_key: string;
								readonly transport_hint: TeamPeerRecord["transportHint"];
								readonly lan_url: string | null;
								readonly relay_url: string | null;
								readonly state: "active" | "revoked";
								readonly added_ms: number;
								readonly revoked_ms: number | null;
								readonly host_id: string;
							}>("SELECT * FROM team_peers WHERE peer_id = ? AND state = 'active'", row.peer_id),
						)
						.pipe(Effect.mapError(mapErr));

					if (!peerRow) {
						yield* markOutboxState(row.outbox_id, "revoked", row.attempts, row.next_at_ms);
						revoked += 1;
						continue;
					}

					const peer: TeamPeerRecord = {
						peerId: peerRow.peer_id,
						endpointId: peerRow.endpoint_id,
						displayName: peerRow.display_name,
						signingPublicJwk: peerRow.signing_public_jwk,
						noisePublicKey: peerRow.noise_public_key,
						transportHint: peerRow.transport_hint,
						lanUrl: peerRow.lan_url,
						relayUrl: peerRow.relay_url,
						state: peerRow.state,
						addedMs: peerRow.added_ms,
						revokedMs: peerRow.revoked_ms,
						hostId: peerRow.host_id,
					};

					const sendOutcome = yield* Effect.scoped(
						Effect.gen(function* () {
							const channel = yield* openChannel(peer);
							const preWriteAuthorized = yield* auth.isReplyAuthorized(
								row.peer_id,
								row.share_id,
								row.thread_id,
							);
							if (!preWriteAuthorized) {
								return "revoked" as const;
							}
							yield* channel.sendFrame(TEXT_ENCODER.encode(row.reply_json));
							return "delivered" as const;
						}),
					).pipe(Effect.result);

					if (sendOutcome._tag === "Success") {
						if (sendOutcome.success === "revoked") {
							yield* markOutboxState(row.outbox_id, "revoked", row.attempts, row.next_at_ms);
							revoked += 1;
						} else {
							yield* markOutboxState(row.outbox_id, "delivered", row.attempts, row.next_at_ms);
							delivered += 1;
						}
					} else {
						const nextAttempts = row.attempts + 1;
						const failNowMs = yield* Clock.currentTimeMillis;
						if (nextAttempts >= maxAttempts) {
							yield* markOutboxState(row.outbox_id, "failed", nextAttempts, failNowMs);
							failed += 1;
						} else {
							const delayMs = Math.min(60_000, 1_000 * 2 ** nextAttempts);
							yield* markOutboxState(row.outbox_id, "pending", nextAttempts, failNowMs + delayMs);
						}
					}
				}

				return { delivered, revoked, failed };
			}),
		);

	const drainAllParallel = (): Effect.Effect<
		{
			readonly peersDrained: number;
			readonly delivered: number;
			readonly revoked: number;
			readonly failed: number;
		},
		HostCallError,
		Scope.Scope
	> =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			const peerIds = yield* auth.db
				.readQueryOnly((tx) =>
					tx
						.all<{ readonly peer_id: string }>(
							`SELECT DISTINCT peer_id FROM team_reply_outbox
							 WHERE state IN ('pending', 'sending') AND next_at_ms <= ?`,
							nowMs,
						)
						.map((r) => r.peer_id),
				)
				.pipe(Effect.mapError(mapErr));

			if (peerIds.length === 0) {
				return { peersDrained: 0, delivered: 0, revoked: 0, failed: 0 };
			}

			const workers = yield* FiberSet.make<
				{
					readonly delivered: number;
					readonly revoked: number;
					readonly failed: number;
				},
				HostCallError
			>();
			const fibers: Fiber.Fiber<
				{ readonly delivered: number; readonly revoked: number; readonly failed: number },
				HostCallError
			>[] = [];
			for (const peerId of peerIds) {
				const fiber = yield* FiberSet.run(workers, drainPeer(peerId));
				fibers.push(fiber);
			}
			const results = yield* Fiber.awaitAll(fibers);
			let delivered = 0;
			let revoked = 0;
			let failed = 0;
			for (const exit of results) {
				if (Exit.isSuccess(exit)) {
					delivered += exit.value.delivered;
					revoked += exit.value.revoked;
					failed += exit.value.failed;
				}
			}
			return { peersDrained: peerIds.length, delivered, revoked, failed };
		});

	const startOutboxWorkers = (): Effect.Effect<
		{
			readonly notifyPeer: (peerId: string) => Effect.Effect<void>;
			readonly activeCount: Effect.Effect<number>;
		},
		never,
		Scope.Scope
	> =>
		Effect.gen(function* () {
			const fiberSet = yield* FiberSet.make<void, never>();
			const activePeersRef = yield* Ref.make<ReadonlySet<string>>(new Set());

			const notifyPeer = (peerId: string) =>
				Effect.gen(function* () {
					const active = yield* Ref.get(activePeersRef);
					if (active.has(peerId)) return;
					yield* Ref.update(activePeersRef, (set) => {
						const next = new Set(set);
						next.add(peerId);
						return next;
					});
					yield* FiberSet.run(
						fiberSet,
						drainPeer(peerId).pipe(
							Effect.ignore,
							Effect.ensuring(
								Ref.update(activePeersRef, (set) => {
									const next = new Set(set);
									next.delete(peerId);
									return next;
								}),
							),
						),
					);
				});

			return {
				notifyPeer,
				activeCount: FiberSet.size(fiberSet),
			};
		});

	const receiveReply = (
		raw: unknown,
		onPersistReply?: (reply: TeamReplyDto) => Effect.Effect<void, HostCallError>,
	): Effect.Effect<TeamReplyDto, HostCallError> =>
		Effect.gen(function* () {
			const dto = yield* Schema.decodeUnknownEffect(TeamReplyDtoSchema)(raw, {
				onExcessProperty: "error",
			}).pipe(
				Effect.mapError(
					() => new HostCallError({ code: "invalid", message: "Invalid team reply payload." }),
				),
			);
			const nowMs = yield* Clock.currentTimeMillis;
			if (onPersistReply) {
				yield* onPersistReply(dto);
			}
			// invariant(07 §3.3): durably commit the reply payload before marking remote_request_routes.state = 'delivered'.
			yield* auth.db
				.withDurableCommit((tx) => {
					const replyJson = canonicalJson(dto);
					const existing = tx.get<{ readonly request_id: string }>(
						"SELECT request_id FROM remote_request_routes WHERE request_id = ?",
						dto.requestId,
					);
					if (existing) {
						tx.run(
							"UPDATE remote_request_routes SET reply_json = ?, updated_ms = ? WHERE request_id = ?",
							replyJson,
							nowMs,
							dto.requestId,
						);
						tx.run(
							"UPDATE remote_request_routes SET state = 'delivered', updated_ms = ? WHERE request_id = ?",
							nowMs,
							dto.requestId,
						);
					} else {
						tx.run(
							`INSERT INTO remote_request_routes(
								request_id, peer_id, share_id, thread_id, state, reply_json, created_ms, updated_ms
							) VALUES(?,?,?,?,'delivered',?,?,?)`,
							dto.requestId,
							dto.peerId,
							dto.shareId,
							dto.threadId,
							replyJson,
							nowMs,
							nowMs,
						);
					}
				})
				.pipe(Effect.mapError(mapErr));
			return dto;
		});

	const listOutbox = (
		peerId?: string,
	): Effect.Effect<readonly TeamOutboxEntryView[], HostCallError> =>
		auth.db
			.readQueryOnly((tx) =>
				(peerId
					? tx.all<OutboxSqlRow>(
							"SELECT * FROM team_reply_outbox WHERE peer_id = ? ORDER BY created_ms DESC",
							peerId,
						)
					: tx.all<OutboxSqlRow>("SELECT * FROM team_reply_outbox ORDER BY created_ms DESC")
				).map((row) => ({
					outboxId: row.outbox_id,
					peerId: row.peer_id,
					shareId: row.share_id,
					threadId: row.thread_id,
					requestId: row.request_id,
					state: row.state,
					attempts: row.attempts,
					nextAtMs: row.next_at_ms,
				})),
			)
			.pipe(Effect.mapError(mapErr));

	return {
		enqueueReply,
		drainPeer,
		drainAllParallel,
		startOutboxWorkers,
		receiveReply,
		listOutbox,
	};
}
