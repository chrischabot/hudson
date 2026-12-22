import { hexEncode, randomBytes } from "@hudson/protocol/crypto";
import type { NoiseStaticKey, NoiseTransportSession } from "@hudson/protocol/noise";
import {
	deriveExternalRequestId,
	EXTERNAL_TEAM_ALLOWED_TOOLS,
	frameExternalTeamContext,
	type SandboxedCheckoutEntry,
	TEAM_EXTERNAL_REQUEST_MAX_BYTES,
	TEAM_WIRE_OPAQUE_ERROR,
	type TeamAccessMode,
	type TeamPairingOfferView,
	type TeamPeerRecord,
	type TeamReplyDto,
	type TeamShareAccessDecision,
	type TeamShareRecord,
	type TeamShareTargetKind,
	type TeamThreadProjectionDto,
	type TeamWireError,
	utf8ByteLength,
} from "@hudson/protocol/team-sharing";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { HostCallError } from "../errors.ts";
import {
	makeTeamShareAuth,
	type TeamShareAuthService,
	type ThreadMetaResolver,
	writeTeamSidecarsSync,
} from "./auth.ts";
import {
	makeTeamReplyOutbox,
	type TeamOutboxEntryView,
	type TeamPeerChannel,
	type TeamRelayTransport,
	type TeamSigningIdentity,
} from "./outbox.ts";
import {
	type AcceptPairingAttemptInput,
	type ConfirmPairingInput,
	type CreateOfferResult,
	type DirectNoiseExchange,
	makeTeamSharingPairing,
	type WebRtcSignaler,
} from "./pairing.ts";
import {
	type HostTeamDispatchHooksDeps,
	makeHostTeamDispatchHooks,
	projectThreadForTeam,
	type RawTeamJournalEntry,
	type RawTeamTranscriptItem,
} from "./projection.ts";

export {
	TeamShareAuth,
	TeamShareAuthLive,
} from "./auth.ts";
export { makeHttpReviewRelayTransport } from "./outbox.ts";

interface TeamThreadSourceSnapshot {
	readonly title: string;
	readonly items: readonly RawTeamTranscriptItem[];
	readonly journal: readonly RawTeamJournalEntry[];
}

interface AdmitExternalTurnPayload {
	readonly requestId: string;
	readonly peerId: string;
	readonly shareId: string;
	readonly threadId: string;
	readonly framedPrompt: string;
	readonly deliveryMode: "queue";
	readonly turnShape: "external_team";
	readonly principal: "external_team";
	readonly allowedTools: readonly string[];
	readonly sandboxedCheckout: { readonly checkoutPath: string; readonly gitCommonDir: string };
}

interface SubmitExternalTurnInput {
	readonly peerId: string;
	readonly shareId: string;
	readonly threadId: string;
	readonly clientNonce: string;
	readonly requestText: string;
	readonly checkoutPath: string;
	readonly resolveThreadMeta?: ThreadMetaResolver;
	readonly drainGitInspections?: Effect.Effect<void, HostCallError>;
	readonly admitDelivery: (payload: AdmitExternalTurnPayload) => Effect.Effect<void, HostCallError>;
}

type SubmitExternalTurnResult =
	| { readonly ok: true; readonly requestId: string; readonly duplicate: boolean }
	| { readonly ok: false; readonly wireError: TeamWireError };

type ReadSharedThreadResult =
	| { readonly ok: true; readonly projection: TeamThreadProjectionDto }
	| { readonly ok: false; readonly wireError: TeamWireError };

interface TeamSharingStateSummary {
	readonly nowMs: number;
	readonly localEndpointId: string;
	readonly pendingOffers: readonly TeamPairingOfferView[];
	readonly peers: readonly TeamPeerRecord[];
	readonly shares: readonly TeamShareRecord[];
	readonly outbox: readonly TeamOutboxEntryView[];
	readonly sandboxedCheckouts: readonly SandboxedCheckoutEntry[];
}

interface TeamDispatchHooks {
	readonly resolveThreadMeta?: ThreadMetaResolver;
	readonly readSnapshot?: (
		threadId: string,
	) => Effect.Effect<TeamThreadSourceSnapshot, HostCallError>;
	readonly checkoutPath?: string;
	readonly resolveCheckoutPath?: (
		threadId: string,
	) => Effect.Effect<string | undefined, HostCallError>;
	readonly admitDelivery?: (
		payload: AdmitExternalTurnPayload,
	) => Effect.Effect<void, HostCallError>;
	readonly onPersistReply?: (reply: TeamReplyDto) => Effect.Effect<void, HostCallError>;
}

interface TeamSharingCarrierAdapter {
	readonly verifyOnHello: (remoteEndpoint: string) => Effect.Effect<boolean, HostCallError>;
	readonly acceptNoiseHandshake: (input: {
		readonly remoteEndpoint: string;
		readonly message1: Uint8Array;
	}) => Effect.Effect<
		{ readonly message2: Uint8Array; readonly session: NoiseTransportSession },
		HostCallError
	>;
	readonly handleHttpRequest: (
		request: Request,
		hooks?: TeamDispatchHooks,
	) => Effect.Effect<Response, never>;
	readonly pollRelayOnce: (
		hooks?: TeamDispatchHooks & { readonly relay?: TeamRelayTransport },
	) => Effect.Effect<number, HostCallError>;
}

interface TeamSharingOptions {
	readonly rootDir: string;
	readonly hostId: string;
	readonly localEndpointId: string;
	readonly staticNoiseKey: NoiseStaticKey;
	readonly signingIdentity?: TeamSigningIdentity;
	readonly relayTransport?: TeamRelayTransport;
	readonly lanDial?: (peer: TeamPeerRecord) => Effect.Effect<DirectNoiseExchange, HostCallError>;
	readonly webrtcDial?: (peer: TeamPeerRecord) => Effect.Effect<DirectNoiseExchange, HostCallError>;
	readonly webrtcSignaler?: WebRtcSignaler;
	readonly hostHooksDeps?: HostTeamDispatchHooksDeps;
}

export interface TeamSharingService {
	readonly auth: TeamShareAuthService;
	readonly createPairingOffer: (options?: {
		readonly relayUrl?: string;
		readonly peerUrl?: string;
		readonly ttlMs?: number;
	}) => Effect.Effect<CreateOfferResult, HostCallError>;
	readonly acceptPairingAttempt: (
		input: AcceptPairingAttemptInput,
	) => Effect.Effect<
		{ readonly status: "awaiting_confirmation" | "rejected" | "burned"; readonly offerId: string },
		HostCallError
	>;
	readonly confirmPairing: (
		input: ConfirmPairingInput,
	) => Effect.Effect<
		{ readonly confirmed: boolean; readonly peer?: TeamPeerRecord },
		HostCallError
	>;
	readonly revokePeer: (peerId: string, reason?: string) => Effect.Effect<void, HostCallError>;
	readonly listPeers: () => Effect.Effect<readonly TeamPeerRecord[], HostCallError>;
	readonly listOffers: () => Effect.Effect<readonly TeamPairingOfferView[], HostCallError>;
	readonly acceptDirectNoiseExchange: (input: {
		readonly remoteEndpoint: string;
		readonly message1: Uint8Array;
	}) => Effect.Effect<{ readonly message2: Uint8Array }, HostCallError>;
	readonly createShare: (input: {
		readonly shareId?: string;
		readonly targetKind: TeamShareTargetKind;
		readonly targetId: string;
		readonly delegate?: boolean;
		readonly createdBy: string;
		readonly expiresMs?: number | null;
	}) => Effect.Effect<TeamShareRecord, HostCallError>;
	readonly grantShareAccess: (input: {
		readonly shareId: string;
		readonly peerId: string;
		readonly mode: TeamAccessMode;
	}) => Effect.Effect<void, HostCallError>;
	readonly revokeShare: (shareId: string, reason?: string) => Effect.Effect<void, HostCallError>;
	readonly listShares: () => Effect.Effect<readonly TeamShareRecord[], HostCallError>;
	readonly readSharedThread: (input: {
		readonly peerId: string;
		readonly shareId: string;
		readonly threadId: string;
		readonly resolveThreadMeta?: ThreadMetaResolver;
		readonly readSnapshot: () => Effect.Effect<TeamThreadSourceSnapshot, HostCallError>;
	}) => Effect.Effect<ReadSharedThreadResult, HostCallError>;
	readonly submitExternalTurn: (
		input: SubmitExternalTurnInput,
	) => Effect.Effect<SubmitExternalTurnResult, HostCallError>;
	readonly authorizeExternalToolCall: (input: {
		readonly peerId: string;
		readonly shareId: string;
		readonly threadId: string;
		readonly toolName: string;
		readonly resolveThreadMeta?: ThreadMetaResolver;
	}) => Effect.Effect<TeamShareAccessDecision, HostCallError>;
	readonly enqueueReply: (input: {
		readonly peerId: string;
		readonly shareId: string;
		readonly threadId: string;
		readonly requestId: string;
		readonly replyText: string;
	}) => Effect.Effect<{ readonly outboxId: string }, HostCallError>;
	readonly drainOutboxParallel: () => Effect.Effect<
		{
			readonly peersDrained: number;
			readonly delivered: number;
			readonly revoked: number;
			readonly failed: number;
		},
		HostCallError,
		Scope.Scope
	>;
	readonly receiveReply: (
		raw: unknown,
		onPersistReply?: (reply: TeamReplyDto) => Effect.Effect<void, HostCallError>,
	) => Effect.Effect<TeamReplyDto, HostCallError>;
	readonly listOutbox: (
		peerId?: string,
	) => Effect.Effect<readonly TeamOutboxEntryView[], HostCallError>;
	readonly activeOutboxWorkerCount: Effect.Effect<number>;
	readonly getStateSummary: () => Effect.Effect<TeamSharingStateSummary, HostCallError>;
	readonly connectPeer: (
		peer: TeamPeerRecord,
	) => Effect.Effect<TeamPeerChannel, HostCallError, Scope.Scope>;
	readonly dispatchWireFrame: (
		input: TeamDispatchHooks & { readonly peerId: string; readonly bytes: Uint8Array },
	) => Effect.Effect<Uint8Array, HostCallError>;
	readonly makeDispatchHooks: (deps: HostTeamDispatchHooksDeps) => TeamDispatchHooks;
	readonly carrierAdapter: TeamSharingCarrierAdapter;
}

export class TeamSharing extends Context.Service<TeamSharing, TeamSharingService>()(
	"@hudson/host/TeamSharing",
) {}

const mapErr = (error: unknown) =>
	error instanceof HostCallError
		? error
		: new HostCallError({
				code: "unavailable",
				message: error instanceof Error ? error.message : String(error),
			});

export function makeTeamSharingService(
	options: TeamSharingOptions,
): Effect.Effect<TeamSharingService, HostCallError, Scope.Scope> {
	return Effect.gen(function* () {
		const auth = yield* makeTeamShareAuth({
			rootDir: options.rootDir,
			hostId: options.hostId,
		});
		const pairing = makeTeamSharingPairing({
			auth,
			localEndpointId: options.localEndpointId,
			staticNoiseKey: options.staticNoiseKey,
			...(options.signingIdentity ? { signingIdentity: options.signingIdentity } : {}),
			...(options.relayTransport ? { relayTransport: options.relayTransport } : {}),
		});
		const connectPeer = (peer: TeamPeerRecord) =>
			pairing.connectPeerChannel({
				peer,
				...(options.lanDial ? { lanDial: options.lanDial } : {}),
				...(options.webrtcDial ? { webrtcDial: options.webrtcDial } : {}),
				...(options.webrtcSignaler ? { webrtcSignaler: options.webrtcSignaler } : {}),
				...(options.relayTransport ? { relay: options.relayTransport } : {}),
			});
		const outbox = makeTeamReplyOutbox({
			auth,
			openChannel: connectPeer,
		});
		const workers = yield* outbox.startOutboxWorkers();

		const createShare: TeamSharingService["createShare"] = (input) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const shareId = input.shareId ?? `tsh_${hexEncode(randomBytes(12))}`;
				const delegateInt = input.delegate ? 1 : 0;
				const expiresMs = input.expiresMs ?? null;
				yield* auth.db
					.withDurableCommit((tx) => {
						tx.run(
							`INSERT INTO team_shares(
								share_id, target_kind, target_id, delegate, created_by, expires_ms, revoked_ms, created_ms
							) VALUES(?,?,?,?,?,?,NULL,?)`,
							shareId,
							input.targetKind,
							input.targetId,
							delegateInt,
							input.createdBy,
							expiresMs,
							nowMs,
						);
						writeTeamSidecarsSync(auth.rootDir, auth.hostId, tx);
					})
					.pipe(Effect.mapError(mapErr));
				return {
					shareId,
					targetKind: input.targetKind,
					targetId: input.targetId,
					delegate: Boolean(input.delegate),
					createdBy: input.createdBy,
					expiresMs,
					revokedMs: null,
					createdMs: nowMs,
				};
			});

		const grantShareAccess: TeamSharingService["grantShareAccess"] = (input) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				yield* auth.db
					.withDurableCommit((tx) => {
						tx.run(
							`INSERT INTO team_share_acl(share_id, peer_id, mode, granted_ms)
							 VALUES(?,?,?,?)
							 ON CONFLICT(share_id, peer_id) DO UPDATE SET
							   mode = excluded.mode,
							   granted_ms = excluded.granted_ms`,
							input.shareId,
							input.peerId,
							input.mode,
							nowMs,
						);
					})
					.pipe(Effect.mapError(mapErr));
			});

		const revokeShare: TeamSharingService["revokeShare"] = (shareId, reason = "revoked_by_owner") =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				yield* auth.db
					.withDurableCommit((tx) => {
						tx.run("UPDATE team_shares SET revoked_ms = ? WHERE share_id = ?", nowMs, shareId);
						tx.run(
							"INSERT OR REPLACE INTO team_share_revocations(revocation_id,target_kind,target_id,reason,revoked_ms) VALUES(?,?,?,?,?)",
							`rev_share_${shareId}_${nowMs}`,
							"share",
							shareId,
							reason,
							nowMs,
						);
						writeTeamSidecarsSync(auth.rootDir, auth.hostId, tx);
					})
					.pipe(Effect.mapError(mapErr));
			});

		const listShares: TeamSharingService["listShares"] = () =>
			auth.db
				.readQueryOnly((tx) =>
					tx
						.all<{
							readonly share_id: string;
							readonly target_kind: TeamShareTargetKind;
							readonly target_id: string;
							readonly delegate: number;
							readonly created_by: string;
							readonly expires_ms: number | null;
							readonly revoked_ms: number | null;
							readonly created_ms: number;
						}>("SELECT * FROM team_shares ORDER BY created_ms DESC, share_id ASC")
						.map((row) => ({
							shareId: row.share_id,
							targetKind: row.target_kind,
							targetId: row.target_id,
							delegate: row.delegate === 1,
							createdBy: row.created_by,
							expiresMs: row.expires_ms,
							revokedMs: row.revoked_ms,
							createdMs: row.created_ms,
						})),
				)
				.pipe(Effect.mapError(mapErr));

		const readSharedThread: TeamSharingService["readSharedThread"] = (input) =>
			Effect.gen(function* () {
				const verified = yield* auth.runVerifiedRead(
					{
						peerId: input.peerId,
						shareId: input.shareId,
						mode: "read",
						targetThreadId: input.threadId,
						...(input.resolveThreadMeta ? { resolveThreadMeta: input.resolveThreadMeta } : {}),
					},
					() => input.readSnapshot(),
				);
				if (!verified.ok) {
					return { ok: false, wireError: verified.wireError } as const;
				}
				const projection = projectThreadForTeam({
					shareId: input.shareId,
					threadId: input.threadId,
					title: verified.value.title,
					items: verified.value.items,
					journal: verified.value.journal,
				});
				return { ok: true, projection } as const;
			});

		const submitExternalTurn: TeamSharingService["submitExternalTurn"] = (input) =>
			Effect.gen(function* () {
				if (
					input.requestText.trim().length === 0 ||
					utf8ByteLength(input.requestText) > TEAM_EXTERNAL_REQUEST_MAX_BYTES
				) {
					return { ok: false, wireError: TEAM_WIRE_OPAQUE_ERROR } as const;
				}
				const decision = yield* auth.authorizeExternalTeamTurn({
					peerId: input.peerId,
					shareId: input.shareId,
					mode: "write",
					targetThreadId: input.threadId,
					requestText: input.requestText,
					...(input.resolveThreadMeta ? { resolveThreadMeta: input.resolveThreadMeta } : {}),
				});
				if (!decision.allowed) {
					return { ok: false, wireError: decision.wireError } as const;
				}

				const requestId = deriveExternalRequestId(
					input.peerId,
					input.shareId,
					input.threadId,
					input.clientNonce,
				);
				const nowMs = yield* Clock.currentTimeMillis;

				const existingRoute = yield* auth.db
					.readQueryOnly((tx) =>
						tx.get<{ readonly request_id: string }>(
							"SELECT request_id FROM remote_request_routes WHERE request_id = ?",
							requestId,
						),
					)
					.pipe(Effect.mapError(mapErr));
				if (existingRoute) {
					return { ok: true, requestId, duplicate: true } as const;
				}

				const sandboxedCheckout = yield* auth.fenceUnsandboxedGitAndDrain({
					checkoutPath: input.checkoutPath,
					threadId: input.threadId,
					...(input.drainGitInspections ? { drainGitInspections: input.drainGitInspections } : {}),
				});

				// invariant(07 §3.3): re-verify peer and share authorization after background Git drain and before admitting the turn.
				const postDrainDecision = yield* auth.verifyPreDispatch({
					peerId: input.peerId,
					shareId: input.shareId,
					mode: "write",
					targetThreadId: input.threadId,
					...(input.resolveThreadMeta ? { resolveThreadMeta: input.resolveThreadMeta } : {}),
				});
				if (!postDrainDecision.allowed) {
					return { ok: false, wireError: TEAM_WIRE_OPAQUE_ERROR } as const;
				}

				const framedPrompt = frameExternalTeamContext({
					kind: "external_turn",
					peer: input.peerId,
					share: input.shareId,
					body: input.requestText,
				});

				yield* auth.db
					.withDurableCommit((tx) => {
						tx.run(
							`INSERT OR IGNORE INTO remote_request_routes(
								request_id, peer_id, share_id, thread_id, state, reply_json, created_ms, updated_ms
							) VALUES(?,?,?,?,'pending',NULL,?,?)`,
							requestId,
							input.peerId,
							input.shareId,
							input.threadId,
							nowMs,
							nowMs,
						);
					})
					.pipe(Effect.mapError(mapErr));

				// invariant(07 §3.3): external team turns queue strictly via Delivery::Queue (never Steer) with TurnShape.external_team and the 6-tool allowlist.
				yield* input.admitDelivery({
					requestId,
					peerId: input.peerId,
					shareId: input.shareId,
					threadId: input.threadId,
					framedPrompt,
					deliveryMode: "queue",
					turnShape: "external_team",
					principal: "external_team",
					allowedTools: EXTERNAL_TEAM_ALLOWED_TOOLS,
					sandboxedCheckout,
				});

				return { ok: true, requestId, duplicate: false } as const;
			});

		const textEncoder = new TextEncoder();
		const textDecoder = new TextDecoder("utf-8", { fatal: true });

		const getStateSummary: TeamSharingService["getStateSummary"] = () =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const [pendingOffers, peers, shares, outboxRows] = yield* Effect.all([
					pairing.listOffers(),
					pairing.listPeers(),
					listShares(),
					outbox.listOutbox(),
				]);
				return {
					nowMs,
					localEndpointId: options.localEndpointId,
					pendingOffers,
					peers,
					shares,
					outbox: outboxRows,
					sandboxedCheckouts: auth.listSandboxedCheckouts(),
				};
			});

		const WireFrameSchema = Schema.Union([
			Schema.Struct({
				op: Schema.Literal("read_thread"),
				shareId: Schema.NonEmptyString,
				threadId: Schema.NonEmptyString,
			}),
			Schema.Struct({
				op: Schema.Literal("submit_turn"),
				shareId: Schema.NonEmptyString,
				threadId: Schema.NonEmptyString,
				clientNonce: Schema.NonEmptyString,
				requestText: Schema.NonEmptyString,
			}),
			Schema.Struct({
				op: Schema.Literal("reply"),
				payload: Schema.Unknown,
			}),
		]);

		const dispatchWireFrame: TeamSharingService["dispatchWireFrame"] = (input) =>
			Effect.gen(function* () {
				const parsed = yield* Effect.try({
					try: () =>
						Schema.decodeUnknownSync(WireFrameSchema)(JSON.parse(textDecoder.decode(input.bytes))),
					catch: () => new HostCallError({ code: "invalid", message: "Invalid wire frame." }),
				});
				if (parsed.op === "read_thread") {
					const res = yield* readSharedThread({
						peerId: input.peerId,
						shareId: parsed.shareId,
						threadId: parsed.threadId,
						...(input.resolveThreadMeta ? { resolveThreadMeta: input.resolveThreadMeta } : {}),
						readSnapshot: () =>
							input.readSnapshot
								? input.readSnapshot(parsed.threadId)
								: Effect.succeed({ title: "", items: [], journal: [] }),
					});
					return textEncoder.encode(JSON.stringify(res));
				}
				if (parsed.op === "submit_turn") {
					const resolvedCheckout = input.resolveCheckoutPath
						? yield* input.resolveCheckoutPath(parsed.threadId)
						: undefined;
					const checkoutPath = resolvedCheckout ?? input.checkoutPath;
					if (!checkoutPath || !input.admitDelivery) {
						return textEncoder.encode(
							JSON.stringify({ ok: false, wireError: TEAM_WIRE_OPAQUE_ERROR }),
						);
					}
					const res = yield* submitExternalTurn({
						peerId: input.peerId,
						shareId: parsed.shareId,
						threadId: parsed.threadId,
						clientNonce: parsed.clientNonce,
						requestText: parsed.requestText,
						checkoutPath,
						...(input.resolveThreadMeta ? { resolveThreadMeta: input.resolveThreadMeta } : {}),
						admitDelivery: input.admitDelivery,
					});
					return textEncoder.encode(JSON.stringify(res));
				}
				const reply = yield* outbox.receiveReply(parsed.payload, input.onPersistReply);
				return textEncoder.encode(JSON.stringify({ ok: true, reply }));
			}).pipe(
				Effect.catch((error) =>
					Effect.succeed(
						textEncoder.encode(
							JSON.stringify({
								ok: false,
								wireError:
									error.code === "invalid"
										? { code: "invalid", message: "Invalid request" }
										: TEAM_WIRE_OPAQUE_ERROR,
							}),
						),
					),
				),
			);

		const PairAttemptBodySchema = Schema.Struct({
			offerId: Schema.optionalKey(Schema.String),
			targetEndpoint: Schema.optionalKey(Schema.NonEmptyString),
			code: Schema.NonEmptyString,
			candidatePeerId: Schema.NonEmptyString,
			candidateEndpoint: Schema.NonEmptyString,
			candidateName: Schema.NonEmptyString,
			candidateSigningJwk: Schema.NonEmptyString,
			candidateNoiseKey: Schema.NonEmptyString,
		});

		const defaultDispatchHooks = options.hostHooksDeps
			? makeHostTeamDispatchHooks(options.hostHooksDeps)
			: undefined;

		const carrierAdapter: TeamSharingCarrierAdapter = {
			verifyOnHello: (endpointId) =>
				endpointId.trim().length === 0
					? Effect.succeed(false)
					: auth.verifyOnHello(endpointId.trim()),
			acceptNoiseHandshake: pairing.acceptDirectNoiseExchange,
			handleHttpRequest: (request, hooks) =>
				Effect.gen(function* () {
					const path = new URL(request.url).pathname;
					const endpointId = request.headers.get("x-hudson-endpoint-id")?.trim() ?? "";
					const effectiveHooks = hooks ?? defaultDispatchHooks;
					const verifyEndpoint = Effect.gen(function* () {
						if (endpointId.length === 0) return false;
						return yield* auth.verifyOnHello(endpointId);
					});
					if (request.method === "GET" && path === "/v1/team-sharing/state") {
						if (!(yield* verifyEndpoint)) {
							return new Response(null, { status: 403 });
						}
						const summary = yield* getStateSummary();
						return Response.json(summary, { headers: { "Cache-Control": "no-store" } });
					}
					if (request.method === "POST" && path === "/v1/team-sharing/pair/attempt") {
						const raw = yield* Effect.tryPromise({
							try: () => request.json() as Promise<unknown>,
							catch: () => new HostCallError({ code: "invalid", message: "Invalid JSON." }),
						});
						const body = yield* Schema.decodeUnknownEffect(PairAttemptBodySchema)(raw).pipe(
							Effect.mapError(
								() => new HostCallError({ code: "invalid", message: "Invalid pairing payload." }),
							),
						);
						if (endpointId.length > 0 && endpointId !== body.candidateEndpoint) {
							return new Response(null, { status: 403 });
						}
						const res = yield* pairing.acceptAttempt({
							...body,
							...(body.offerId !== undefined ? { offerId: body.offerId } : {}),
							...(body.targetEndpoint !== undefined ? { targetEndpoint: body.targetEndpoint } : {}),
						});
						return Response.json(res, { headers: { "Cache-Control": "no-store" } });
					}
					if (request.method === "POST" && path === "/v1/team-sharing/rpc") {
						if (!(yield* verifyEndpoint)) {
							return new Response(null, { status: 403 });
						}
						const peerId = request.headers.get("x-hudson-peer-id")?.trim() ?? "";
						if (peerId.length === 0) {
							return new Response(null, { status: 403 });
						}
						const peerMatchesEndpoint = yield* auth.db
							.readQueryOnly((tx) =>
								tx.get<{ readonly peer_id: string }>(
									"SELECT peer_id FROM team_peers WHERE peer_id = ? AND endpoint_id = ? AND state = 'active'",
									peerId,
									endpointId,
								),
							)
							.pipe(Effect.mapError(mapErr));
						if (!peerMatchesEndpoint) {
							return new Response(null, { status: 403 });
						}
						const rawBytes = yield* Effect.tryPromise({
							try: async () => new Uint8Array(await request.arrayBuffer()),
							catch: () => new HostCallError({ code: "invalid", message: "Invalid body." }),
						});
						const outBytes = yield* dispatchWireFrame({
							peerId,
							bytes: rawBytes,
							...(effectiveHooks ?? {}),
						});
						return new Response(Uint8Array.from(outBytes), {
							status: 200,
							headers: {
								"Content-Type": "application/json",
								"Cache-Control": "no-store",
							},
						});
					}
					return new Response(null, { status: 404 });
				}).pipe(
					Effect.catch((error) =>
						Effect.succeed(
							Response.json(
								{
									ok: false,
									wireError:
										error.code === "invalid"
											? { code: "invalid", message: "Invalid request" }
											: TEAM_WIRE_OPAQUE_ERROR,
								},
								{ status: error.code === "invalid" ? 400 : 404 },
							),
						),
					),
				),
			pollRelayOnce: (hooks) =>
				Effect.gen(function* () {
					const effectiveHooks = hooks ?? defaultDispatchHooks;
					const messages = yield* pairing.pollRelayMessages(hooks?.relay);
					let handled = 0;
					for (const msg of messages) {
						yield* dispatchWireFrame({
							peerId: msg.peerId,
							bytes: msg.payload,
							...(effectiveHooks ?? {}),
						});
						handled += 1;
					}
					return handled;
				}),
		};

		return {
			auth,
			createPairingOffer: pairing.createOffer,
			acceptPairingAttempt: pairing.acceptAttempt,
			confirmPairing: pairing.confirmOffer,
			revokePeer: pairing.revokePeer,
			listPeers: pairing.listPeers,
			listOffers: pairing.listOffers,
			acceptDirectNoiseExchange: (input) =>
				pairing.acceptDirectNoiseExchange(input).pipe(Effect.map(({ message2 }) => ({ message2 }))),
			createShare,
			grantShareAccess,
			revokeShare,
			listShares,
			readSharedThread,
			submitExternalTurn,
			authorizeExternalToolCall: (input) =>
				auth.authorizeExternalTeamTurn({
					peerId: input.peerId,
					shareId: input.shareId,
					mode: "write",
					targetThreadId: input.threadId,
					toolName: input.toolName,
					...(input.resolveThreadMeta ? { resolveThreadMeta: input.resolveThreadMeta } : {}),
				}),
			enqueueReply: (input) =>
				outbox.enqueueReply(input).pipe(Effect.tap(() => workers.notifyPeer(input.peerId))),
			drainOutboxParallel: outbox.drainAllParallel,
			receiveReply: outbox.receiveReply,
			listOutbox: outbox.listOutbox,
			activeOutboxWorkerCount: workers.activeCount,
			getStateSummary,
			connectPeer,
			dispatchWireFrame,
			makeDispatchHooks: makeHostTeamDispatchHooks,
			carrierAdapter,
		} satisfies TeamSharingService;
	});
}

export const TeamSharingLive = (options: TeamSharingOptions) =>
	Layer.effect(TeamSharing, makeTeamSharingService(options));
