import {
	type OpenedChannelOffer,
	openChannelOffer,
	type RenderedOwnerEnvelope,
	renderChannelHomeInput,
} from "@hudson/channels/delivery";
import { ChannelError } from "@hudson/channels/profiles";
import type { ChannelTarget } from "@hudson/channels/storage";
import { EventTargetIdSchema } from "@hudson/events/ids";
import {
	type DraftContext,
	EventIngressError,
	ingressRequest,
	makeEventIngressRegistry,
	type VerifiedSource,
} from "@hudson/events/sources";
import {
	decodeCborEffect,
	decodeEventDraftEffect,
	decodeForwardedRequest,
	openInboundPayloadEffect,
	type ReceivedEventDraft,
	ReceivedEventDraftSchema,
} from "@hudson/events/wire";
import { canonicalJson } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	constantTimeEqual,
	derivedKey,
	hexEncode,
	type P256PublicJwk,
	sha256,
	toOwnedBytes,
	zeroize,
} from "@hudson/protocol/crypto";
import { createDpopProof, type DpopSigner } from "@hudson/protocol/dpop";
import type { EventId, EventSourceId } from "@hudson/protocol/ids";
import { encodeUlidFromDigest } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { DeliveryLedgerService } from "./deliveries.ts";
import { HostCallError, type HostStoreError } from "./errors.ts";
import type { LocalBlobStoreService } from "./session.ts";
import type { HostStoreWorkerService } from "./store.ts";

const DEFAULT_DPOP_REFRESH_SKEW_SECONDS = 30;
export const DEFAULT_EVENT_POLL_LIMIT = 50;
export const DEFAULT_EDGE_UPLINK_POLL_INTERVAL_MS = 5_000;
const DEFAULT_EDGE_REQUEST_TIMEOUT_MS = 15_000;

const EVENT_BLOB_OFFLOAD_THRESHOLD_BYTES = 16_384;
const EVENT_UTF8_PREVIEW_MAX_BYTES = 65_536;
const DEFAULT_TRANSIENT_NACK_RETRY_MS = 30_000;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const SHA256_HEX_RE = /^[0-9a-f]{64}$/iu;

export type EdgeFetchPort = (request: Request) => Promise<Response>;

export type HostInboundKeyResolver =
	| CryptoKeyPair
	| CryptoKey
	| Uint8Array
	| ((epoch: number) => Effect.Effect<CryptoKeyPair | CryptoKey | Uint8Array, HostCallError>);

interface CachedDpopAccessToken {
	readonly accessToken: string;
	readonly tokenType: "DPoP";
	readonly issuedAtMs: number;
	readonly expiresAtMs: number;
}

interface RemoteEventOffer {
	readonly eventId: string;
	readonly hookId: string;
	readonly sourceId: string;
	readonly targetId: string;
	readonly hostId: string;
	readonly threadId?: string;
	readonly placementEpoch?: number;
	readonly groupId: string;
	readonly urgency: string;
	readonly payloadKind: "sealed_inline" | "r2_offload" | "raw_inline";
	readonly verifiedDigest?: string;
	readonly payloadBase64Url?: string;
	readonly r2Key?: string;
	readonly byteLength: number;
	readonly sha256: string;
}

interface RemoteChannelOffer {
	readonly burstId: string;
	readonly bindingId: string;
	readonly hostId: string;
	readonly offer: string;
}

interface ResolvedEventTarget {
	readonly threadId: string;
	readonly placementEpoch?: number;
}

interface EventOfferFailure {
	readonly eventId: string;
	readonly reason: string;
}

interface PollEventsReport {
	readonly polled: number;
	readonly opened: number;
	readonly admitted: number;
	readonly acked: number;
	readonly nacked?: number;
	readonly rejected?: number;
	readonly folded?: number;
	readonly failed: readonly EventOfferFailure[];
}

interface ChannelOfferFailure {
	readonly burstId: string;
	readonly reason: string;
}

interface PollChannelOffersReport {
	readonly polled: number;
	readonly opened: number;
	readonly admitted: number;
	readonly fenced: number;
	readonly acked: number;
	readonly failed: readonly ChannelOfferFailure[];
}

interface SyncChannelBindingEpochInput {
	readonly bindingId: string;
	readonly targetKey?: string;
	readonly threadId?: string;
	readonly epoch?: number;
	readonly state?: "moving" | "settled";
}

interface SyncChannelBindingEpochResult {
	readonly bindingId: string;
	readonly targetKey: string;
	readonly hostId: string;
	readonly epoch: number;
	readonly state: "moving" | "settled";
}

interface PollChannelOffersInput {
	readonly bindingId: string;
	readonly flush?: boolean;
	readonly transcripts?: ReadonlyMap<string, string>;
}

interface AuthorizedFetchInput {
	readonly method: "GET" | "POST" | "PUT" | "DELETE";
	readonly path: string;
	readonly query?: Readonly<Record<string, string | number | undefined>>;
	readonly body?: unknown;
	readonly headers?: Readonly<Record<string, string>>;
}

export interface HostEdgeUplinkOptions {
	readonly admitRoomOffer?: (
		scope: string,
		offer: {
			thread: string;
			epoch?: number;
			room: boolean;
			source: string;
			id: string;
			subject: string;
			severity: ReceivedEventDraft["severity"];
			group: string;
			offerDigest: string;
			externalId: string;
			excerpt: string;
			evidenceDigest: string;
			verification: "hub" | "host" | "none";
			profileDigest?: string;
			signature?: string;
			facts?: {
				provider: string;
				type: string;
				sourceKind: string;
				provenance: string;
				entity?: string;
				actor?: string;
				typed: Readonly<Record<string, string | number | boolean>>;
			};
		},
	) => Effect.Effect<boolean, HostCallError>;
	readonly answerExecutiveCard?: (
		offer: OpenedChannelOffer,
		thread: string,
		epoch: number,
		key: string,
	) => Effect.Effect<string, HostCallError>;
	readonly controlOrigin: string;
	readonly accountId: string;
	readonly hostId: string;
	readonly hostPrincipalId: string;
	readonly dpopPublicKey: P256PublicJwk;
	readonly dpopSigner: DpopSigner;
	readonly hostKxPrivateKey: HostInboundKeyResolver;
	readonly jurisdiction?: "default" | "eu";
	readonly tokenRefreshSkewSeconds?: number;
	readonly store: HostStoreWorkerService;
	readonly deliveries: DeliveryLedgerService;
	readonly blobs?: LocalBlobStoreService;
	readonly requestTimeoutMs?: number;
	readonly fetchPort?: EdgeFetchPort;
	readonly resolveEventTarget?: (
		offer: RemoteEventOffer,
		draft: ReceivedEventDraft,
	) => Effect.Effect<ResolvedEventTarget | undefined, HostCallError | HostStoreError>;
	readonly resolveChannelTarget?: (
		offer: OpenedChannelOffer,
	) => Effect.Effect<ResolvedEventTarget | undefined, HostCallError | HostStoreError>;
	readonly resolveHostWebhookCredentials?: (params: {
		readonly hookId: string;
		readonly sourceId: string;
		readonly provider: string;
	}) => Effect.Effect<readonly VerifiedSource[], HostCallError>;
	readonly onWebhookEvent?: (draft: ReceivedEventDraft) => Effect.Effect<void>;
}

export interface HostEdgeUplinkService {
	readonly exchangeToken: (options?: {
		readonly forceRefresh?: boolean;
	}) => Effect.Effect<CachedDpopAccessToken, HostCallError>;
	readonly authorizedFetch: (input: AuthorizedFetchInput) => Effect.Effect<Response, HostCallError>;
	readonly pollAndAdmitEvents: (options?: {
		readonly limit?: number;
	}) => Effect.Effect<PollEventsReport, HostCallError | HostStoreError>;
	readonly syncChannelBindingEpoch: (
		input: SyncChannelBindingEpochInput,
	) => Effect.Effect<SyncChannelBindingEpochResult, HostCallError | HostStoreError>;
	readonly pollAndAdmitChannelOffers: (
		input: PollChannelOffersInput,
	) => Effect.Effect<PollChannelOffersReport, HostCallError | HostStoreError>;
}

function makeDerivedEventId(offerEventId: string, idx: number): EventId {
	const keyMaterial = derivedKey("hudson/event-draft-id/v1", offerEventId, String(idx));
	const digest = sha256(utf8Encoder.encode(keyMaterial));
	return `ev_${encodeUlidFromDigest(digest)}` as EventId;
}

function eventDedupKvKey(hookId: string, deliveryId: string): string {
	return `ev_dedup:${hookId}:${deliveryId}`;
}

function urgencyRank(urgency: string): number {
	switch (urgency) {
		case "immediate":
			return 4;
		case "expedite":
			return 3;
		case "routine":
			return 2;
		case "digest":
			return 1;
		case "silent":
			return 0;
		default:
			return 2;
	}
}

function pickHigherUrgency(left: string, right: string): string {
	return urgencyRank(right) > urgencyRank(left) ? right : left;
}

function priorityForUrgency(urgency: string): number {
	if (urgency === "immediate") return 10;
	if (urgency === "expedite") return 5;
	return 0;
}

function stripTrailingSlash(origin: string): string {
	return origin.replace(/\/+$/u, "");
}

function buildUrl(
	origin: string,
	path: string,
	query?: Readonly<Record<string, string | number | undefined>>,
): string {
	const base = stripTrailingSlash(origin);
	const normalizedPath = path.startsWith("/") ? path : `/${path}`;
	const url = new URL(`${base}${normalizedPath}`);
	if (query !== undefined) {
		for (const [key, value] of Object.entries(query)) {
			if (value !== undefined) {
				url.searchParams.set(key, String(value));
			}
		}
	}
	return url.toString();
}

function resolveInboundKey(
	resolver: HostInboundKeyResolver,
	epoch: number,
): Effect.Effect<CryptoKeyPair | CryptoKey | Uint8Array, HostCallError> {
	if (typeof resolver === "function") {
		return resolver(epoch);
	}
	return Effect.succeed(resolver);
}

function serializeEventDraftForDelivery(
	draft: ReceivedEventDraft,
	blobHash?: string,
): Record<string, unknown> {
	const base: Record<string, unknown> = {
		eventId: draft.eventId,
		targetId: draft.targetId,
		sourceId: draft.sourceId,
		sourceKind: draft.sourceKind,
		provider: draft.provider,
		type: draft.type,
		externalId: draft.externalId,
		fingerprint: draft.fingerprint,
		severity: draft.severity,
		urgency: draft.urgency,
		title: draft.title,
		typed: draft.typed,
		occurredAt: draft.occurredAt,
		receivedAt: draft.receivedAt,
		provenance: draft.provenance,
	};
	if (draft.entity !== undefined) base.entity = draft.entity;
	if (draft.actor !== undefined) base.actor = draft.actor;
	if (draft.principal !== undefined) base.principal = draft.principal;
	if (draft.url !== undefined) base.url = draft.url;
	if (draft.resolves !== undefined) base.resolves = draft.resolves;
	if (draft.payload.inline !== undefined) {
		const inline = toOwnedBytes(draft.payload.inline);
		const digest = hexEncode(sha256(inline));
		if (blobHash !== undefined) {
			base.payload = {
				encoding: "blob",
				blobHash,
				sha256: digest,
				byteLength: inline.byteLength,
				inlineByteLength: inline.byteLength,
			};
		} else {
			let text: string | undefined;
			if (inline.byteLength <= EVENT_UTF8_PREVIEW_MAX_BYTES) {
				try {
					text = utf8Decoder.decode(inline);
				} catch {}
			}
			base.payload = {
				encoding: "base64url",
				dataBase64Url: base64UrlEncode(inline),
				sha256: digest,
				byteLength: inline.byteLength,
				inlineByteLength: inline.byteLength,
				...(text !== undefined ? { text, utf8Preview: text } : {}),
			};
		}
	} else if (draft.payload.r2Key !== undefined) {
		base.payload = {
			r2Key: draft.payload.r2Key,
			...(draft.payload.sha256 !== undefined ? { sha256: draft.payload.sha256 } : {}),
		};
	} else if (draft.payload.sealed !== undefined) {
		const sealed = toOwnedBytes(draft.payload.sealed);
		base.payload = {
			encoding: "base64url",
			dataBase64Url: base64UrlEncode(sealed),
			sha256: hexEncode(sha256(sealed)),
			sealedByteLength: sealed.byteLength,
		};
	}
	return base;
}

function serializeChannelDeliveryPayload(
	offer: OpenedChannelOffer,
	rendered: RenderedOwnerEnvelope,
): Record<string, unknown> {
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
		...(offer.command !== undefined ? { command: offer.command } : {}),
	};
}

function readThreadEpochFromStore(
	store: HostStoreWorkerService,
	threadId: string,
): Effect.Effect<number | undefined, HostStoreError> {
	return store.read((tx) => {
		const row = tx.get<{ readonly placement_epoch: number }>(
			"SELECT placement_epoch FROM threads WHERE thread_id = ?",
			threadId,
		);
		return row?.placement_epoch;
	});
}

function eventRoomTarget(target: string) {
	const value = target === "chief" ? "account" : target.replace(/^project:/u, "");
	const decoded = Schema.decodeUnknownOption(EventTargetIdSchema)(value);
	return decoded._tag === "Some" ? decoded.value : undefined;
}
function resolveDefaultEventTargetFromStore(
	store: HostStoreWorkerService,
	offer: RemoteEventOffer,
): Effect.Effect<ResolvedEventTarget | undefined, HostStoreError> {
	return store.read((tx) => {
		if (offer.threadId !== undefined && offer.threadId.length > 0) {
			const row = tx.get<{ readonly thread_id: string; readonly placement_epoch: number }>(
				"SELECT thread_id, placement_epoch FROM threads WHERE thread_id = ?",
				offer.threadId,
			);
			return row ? { threadId: row.thread_id, placementEpoch: row.placement_epoch } : undefined;
		}

		const directThreadId = offer.targetId.startsWith("thread:")
			? offer.targetId.slice("thread:".length)
			: offer.targetId;
		const direct = tx.get<{ readonly thread_id: string; readonly placement_epoch: number }>(
			"SELECT thread_id, placement_epoch FROM threads WHERE thread_id = ?",
			directThreadId,
		);
		if (direct) {
			return { threadId: direct.thread_id, placementEpoch: direct.placement_epoch };
		}

		const projectId = eventRoomTarget(offer.targetId);
		if (projectId && projectId !== "account") {
			const projRow = tx.get<{ readonly thread_id: string; readonly placement_epoch: number }>(
				`SELECT thread_id, placement_epoch FROM threads
				 WHERE project_id = ? AND placement_state = 'here'
				 ORDER BY updated_ms DESC LIMIT 1`,
				projectId,
			);
			if (projRow) {
				return { threadId: projRow.thread_id, placementEpoch: projRow.placement_epoch };
			}
		}

		if (projectId === "account") {
			const chiefRow = tx.get<{ readonly thread_id: string; readonly placement_epoch: number }>(
				`SELECT thread_id, placement_epoch FROM threads
				 WHERE kind = 'chief' AND placement_state = 'here'
				 ORDER BY updated_ms DESC LIMIT 1`,
			);
			if (chiefRow) {
				return { threadId: chiefRow.thread_id, placementEpoch: chiefRow.placement_epoch };
			}
		}

		return undefined;
	});
}

function resolveDefaultChannelTargetFromStore(
	store: HostStoreWorkerService,
	target: ChannelTarget,
	cardThreadId?: string,
): Effect.Effect<ResolvedEventTarget | undefined, HostStoreError> {
	return store.read((tx) => {
		// invariant(AD-32): never fall back to an arbitrary thread; only admit channel input to the exact matching local Chief or project manager thread
		if (target.kind === "manager") {
			const projRow = tx.get<{ readonly thread_id: string; readonly placement_epoch: number }>(
				`SELECT thread_id, placement_epoch FROM threads
				 WHERE project_id = ? AND placement_state = 'here' AND (? IS NULL OR thread_id = ?)
				 ORDER BY updated_ms DESC LIMIT 1`,
				target.projectId,
				cardThreadId ?? null,
				cardThreadId ?? null,
			);
			return projRow
				? { threadId: projRow.thread_id, placementEpoch: projRow.placement_epoch }
				: undefined;
		}

		const chiefRow = tx.get<{ readonly thread_id: string; readonly placement_epoch: number }>(
			`SELECT thread_id, placement_epoch FROM threads
			 WHERE kind = 'chief' AND placement_state = 'here' AND (? IS NULL OR thread_id = ?)
			 ORDER BY updated_ms DESC LIMIT 1`,
			cardThreadId ?? null,
			cardThreadId ?? null,
		);
		return chiefRow
			? { threadId: chiefRow.thread_id, placementEpoch: chiefRow.placement_epoch }
			: undefined;
	});
}

function resolveBindingEpochFromStore(
	store: HostStoreWorkerService,
	targetKey: string,
	threadId?: string,
): Effect.Effect<number | undefined, HostStoreError> {
	return store.read((tx) => {
		if (threadId !== undefined) {
			const row = tx.get<{ readonly placement_epoch: number }>(
				"SELECT placement_epoch FROM threads WHERE thread_id = ?",
				threadId,
			);
			return row?.placement_epoch;
		}
		if (targetKey.startsWith("project:")) {
			const projectId = targetKey.slice("project:".length);
			const row = tx.get<{ readonly placement_epoch: number }>(
				`SELECT placement_epoch FROM threads
				 WHERE project_id = ? AND placement_state = 'here'
				 ORDER BY updated_ms DESC LIMIT 1`,
				projectId,
			);
			if (row) return row.placement_epoch;
		}
		if (targetKey.startsWith("thread:")) {
			const tid = targetKey.slice("thread:".length);
			const row = tx.get<{ readonly placement_epoch: number }>(
				"SELECT placement_epoch FROM threads WHERE thread_id = ?",
				tid,
			);
			if (row) return row.placement_epoch;
		}
		const chiefRow = tx.get<{ readonly placement_epoch: number }>(
			`SELECT placement_epoch FROM threads
			 WHERE kind = 'chief' AND placement_state = 'here'
			 ORDER BY updated_ms DESC LIMIT 1`,
		);
		if (chiefRow) return chiefRow.placement_epoch;

		const anyLocal = tx.get<{ readonly placement_epoch: number }>(
			`SELECT placement_epoch FROM threads
			 WHERE placement_state = 'here'
			 ORDER BY updated_ms DESC LIMIT 1`,
		);
		return anyLocal?.placement_epoch;
	});
}

interface EdgeSessionOptions {
	readonly controlOrigin: string;
	readonly accountId: string;
	readonly principalId: string;
	readonly dpopPublicKey: P256PublicJwk;
	readonly dpopSigner: DpopSigner;
	readonly jurisdiction?: "default" | "eu";
	readonly tokenRefreshSkewSeconds?: number;
	readonly requestTimeoutMs?: number;
	readonly fetchPort?: EdgeFetchPort;
}

export interface EdgeSession {
	readonly runFetch: (request: Request) => Effect.Effect<Response, HostCallError>;
	readonly exchangeToken: HostEdgeUplinkService["exchangeToken"];
	readonly authorizedFetch: HostEdgeUplinkService["authorizedFetch"];
}

export function edgeUrl(
	origin: string,
	path: string,
	query?: Readonly<Record<string, string | number | undefined>>,
): string {
	return buildUrl(origin, path, query);
}

export function makeEdgeSession(options: EdgeSessionOptions): EdgeSession {
	const fetchPort: EdgeFetchPort = options.fetchPort ?? ((request) => globalThis.fetch(request));
	const controlOrigin = stripTrailingSlash(options.controlOrigin);
	const refreshSkewSeconds = Math.max(
		1,
		options.tokenRefreshSkewSeconds ?? DEFAULT_DPOP_REFRESH_SKEW_SECONDS,
	);
	const requestTimeoutMs = Math.max(1, options.requestTimeoutMs ?? DEFAULT_EDGE_REQUEST_TIMEOUT_MS);
	const tokenRef = Ref.makeUnsafe<CachedDpopAccessToken | null>(null);
	const tokenSem = Semaphore.makeUnsafe(1);

	const runFetch = (request: Request): Effect.Effect<Response, HostCallError> =>
		Effect.suspend(() => {
			// invariant(P2-18): bound every edge HTTP call with an explicit AbortSignal.timeout combined with any caller signal
			const timeoutSignal = AbortSignal.timeout(requestTimeoutMs);
			const signal = request.signal
				? AbortSignal.any([request.signal, timeoutSignal])
				: timeoutSignal;
			const boundedRequest = new Request(request, { signal });
			return Effect.tryPromise({
				try: () =>
					new Promise<Response>((resolveResponse, rejectResponse) => {
						const onAbort = () => {
							rejectResponse(signal.reason ?? new Error("Edge request timed out"));
						};
						if (signal.aborted) {
							onAbort();
							return;
						}
						signal.addEventListener("abort", onAbort, { once: true });
						fetchPort(boundedRequest).then(
							(response) => {
								signal.removeEventListener("abort", onAbort);
								resolveResponse(response);
							},
							(error) => {
								signal.removeEventListener("abort", onAbort);
								rejectResponse(error);
							},
						);
					}),
				catch: (error) => {
					const timedOut =
						timeoutSignal.aborted ||
						signal.aborted ||
						(error instanceof Error &&
							(error.name === "TimeoutError" || error.name === "AbortError"));
					if (timedOut) {
						return new HostCallError({
							code: "unavailable",
							message: "Edge request timed out",
						});
					}
					return new HostCallError({
						code: "unavailable",
						message: `Edge HTTP request failed for ${request.method} ${request.url}: ${error instanceof Error ? error.message : String(error)}`,
					});
				},
			});
		});

	const exchangeToken: HostEdgeUplinkService["exchangeToken"] = (opts) =>
		tokenSem.withPermits(1)(
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				if (opts?.forceRefresh !== true) {
					const cached = yield* Ref.get(tokenRef);
					if (cached !== null) {
						const lifetimeMs = Math.max(0, cached.expiresAtMs - cached.issuedAtMs);
						const effectiveSkewMs = Math.min(
							refreshSkewSeconds * 1_000,
							Math.floor(lifetimeMs / 2),
						);
						if (nowMs < cached.expiresAtMs - effectiveSkewMs) {
							return cached;
						}
					}
				}

				const tokenUrl = buildUrl(
					controlOrigin,
					"/v1/token",
					options.jurisdiction === "eu" ? { jurisdiction: "eu" } : undefined,
				);
				const proof = yield* createDpopProof(
					{
						request: { method: "POST", url: tokenUrl },
						publicKey: options.dpopPublicKey,
					},
					options.dpopSigner,
				).pipe(
					Effect.mapError(
						(error) =>
							new HostCallError({
								code: "not_authorised",
								message: `Failed creating DPoP proof for token exchange: ${error.message}`,
							}),
					),
				);

				const response = yield* runFetch(
					new Request(tokenUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							dpop: proof,
						},
						body: JSON.stringify({
							account: options.accountId,
							principal: options.principalId,
						}),
					}),
				);

				if (!response.ok) {
					const errText = yield* Effect.tryPromise({
						try: () => response.text(),
						catch: () => "",
					}).pipe(Effect.orElseSucceed(() => ""));
					return yield* Effect.fail(
						new HostCallError({
							code:
								response.status === 401 || response.status === 403
									? "not_authorised"
									: "unavailable",
							message: `DPoP token exchange failed with HTTP ${response.status}${errText ? `: ${errText}` : ""}`,
						}),
					);
				}

				const parsed = yield* Effect.tryPromise({
					try: () =>
						response.json() as Promise<{
							readonly access_token?: unknown;
							readonly token_type?: unknown;
							readonly expires_in?: unknown;
						}>,
					catch: (error) =>
						new HostCallError({
							code: "invalid",
							message: `Malformed token exchange response JSON: ${error instanceof Error ? error.message : String(error)}`,
						}),
				});

				if (typeof parsed.access_token !== "string" || parsed.access_token.length === 0) {
					return yield* Effect.fail(
						new HostCallError({
							code: "invalid",
							message: "Token exchange response missing access_token",
						}),
					);
				}
				const expiresInSeconds =
					typeof parsed.expires_in === "number" &&
					Number.isFinite(parsed.expires_in) &&
					parsed.expires_in > 0
						? parsed.expires_in
						: 900;

				const issuedNowMs = yield* Clock.currentTimeMillis;
				const nextToken: CachedDpopAccessToken = {
					accessToken: parsed.access_token,
					tokenType: "DPoP",
					issuedAtMs: issuedNowMs,
					expiresAtMs: issuedNowMs + Math.floor(expiresInSeconds * 1_000),
				};
				yield* Ref.set(tokenRef, nextToken);
				return nextToken;
			}),
		);

	const executeAuthorizedRequest = (
		input: AuthorizedFetchInput,
		token: CachedDpopAccessToken,
	): Effect.Effect<Response, HostCallError> =>
		Effect.gen(function* () {
			const url = buildUrl(controlOrigin, input.path, input.query);
			const proof = yield* createDpopProof(
				{
					request: { method: input.method, url },
					publicKey: options.dpopPublicKey,
					accessToken: token.accessToken,
				},
				options.dpopSigner,
			).pipe(
				Effect.mapError(
					(error) =>
						new HostCallError({
							code: "not_authorised",
							message: `Failed creating DPoP proof for ${input.method} ${input.path}: ${error.message}`,
						}),
				),
			);

			const headers = new Headers(input.headers);
			headers.set("authorization", `DPoP ${token.accessToken}`);
			headers.set("dpop", proof);
			let body: string | Uint8Array<ArrayBuffer> | undefined;
			if (input.body !== undefined) {
				if (input.body instanceof Uint8Array) {
					if (!headers.has("content-type")) {
						headers.set("content-type", "application/octet-stream");
					}
					body = toOwnedBytes(input.body);
				} else {
					if (!headers.has("content-type")) {
						headers.set("content-type", "application/json");
					}
					body = typeof input.body === "string" ? input.body : JSON.stringify(input.body);
				}
			}

			return yield* runFetch(
				new Request(url, {
					method: input.method,
					headers,
					...(body !== undefined ? { body } : {}),
				}),
			);
		});

	const authorizedFetch: HostEdgeUplinkService["authorizedFetch"] = (input) =>
		Effect.gen(function* () {
			const prior = yield* Ref.get(tokenRef);
			const token = yield* exchangeToken();
			const response = yield* executeAuthorizedRequest(input, token);
			if (response.status === 401 && prior !== null && prior.accessToken === token.accessToken) {
				const refreshed = yield* exchangeToken({ forceRefresh: true });
				return yield* executeAuthorizedRequest(input, refreshed);
			}
			return response;
		});

	return { runFetch, exchangeToken, authorizedFetch };
}

export function makeHostEdgeUplink(options: HostEdgeUplinkOptions): HostEdgeUplinkService {
	const controlOrigin = stripTrailingSlash(options.controlOrigin);
	const { exchangeToken, authorizedFetch } = makeEdgeSession({
		controlOrigin,
		accountId: options.accountId,
		principalId: options.hostPrincipalId,
		dpopPublicKey: options.dpopPublicKey,
		dpopSigner: options.dpopSigner,
		...(options.jurisdiction !== undefined ? { jurisdiction: options.jurisdiction } : {}),
		...(options.tokenRefreshSkewSeconds !== undefined
			? { tokenRefreshSkewSeconds: options.tokenRefreshSkewSeconds }
			: {}),
		...(options.requestTimeoutMs !== undefined
			? { requestTimeoutMs: options.requestTimeoutMs }
			: {}),
		...(options.fetchPort !== undefined ? { fetchPort: options.fetchPort } : {}),
	});

	const pollAndAdmitEvents: HostEdgeUplinkService["pollAndAdmitEvents"] = (pollOptions) =>
		Effect.gen(function* () {
			const limit = Math.max(1, pollOptions?.limit ?? DEFAULT_EVENT_POLL_LIMIT);
			const response = yield* authorizedFetch({
				method: "GET",
				path: `/v1/accounts/${encodeURIComponent(options.accountId)}/events/offers`,
				query: { host: options.hostId, limit },
			});
			if (!response.ok) {
				return yield* Effect.fail(
					new HostCallError({
						code:
							response.status === 401 || response.status === 403 ? "not_authorised" : "unavailable",
						message: `Event offers poll failed with HTTP ${response.status}`,
					}),
				);
			}

			const payload = yield* Effect.tryPromise({
				try: () => response.json() as Promise<unknown>,
				catch: (error) =>
					new HostCallError({
						code: "invalid",
						message: `Malformed event offers response JSON: ${error instanceof Error ? error.message : String(error)}`,
					}),
			});
			const offers: readonly RemoteEventOffer[] = Array.isArray(payload)
				? (payload as readonly RemoteEventOffer[])
				: payload !== null &&
						typeof payload === "object" &&
						"offers" in payload &&
						Array.isArray((payload as { readonly offers?: unknown }).offers)
					? (payload as { readonly offers: readonly RemoteEventOffer[] }).offers
					: [];

			let opened = 0;
			let admitted = 0;
			let folded = 0;
			const ackEventIds: string[] = [];
			const failed: EventOfferFailure[] = [];
			const nackItems: Array<
				| { readonly eventId: string; readonly permanent: true }
				| { readonly eventId: string; readonly permanent: false; readonly retryAfterMs: number }
			> = [];

			interface OfferProcessingFailure {
				readonly permanent: boolean;
				readonly message: string;
			}

			interface StagedEventDraft {
				readonly offer: RemoteEventOffer;
				readonly draftIdx: number;
				readonly draft: ReceivedEventDraft;
				readonly serializedDraft: Record<string, unknown>;
				readonly threadId: string;
				readonly admissionEpoch: number;
				readonly urgency: string;
			}

			type OfferStageOutcome =
				| {
						readonly kind: "ignored";
						readonly dedupKeys: readonly string[];
				  }
				| {
						readonly kind: "ready";
						readonly staged: readonly StagedEventDraft[];
						readonly dedupKeys: readonly string[];
				  };

			const failOffer = (
				permanent: boolean,
				message: string,
			): Effect.Effect<never, OfferProcessingFailure> => Effect.fail({ permanent, message });

			const batchSeenDedupKeys = new Set<string>();
			const pendingDedupKeys: Array<{ readonly key: string; readonly eventId: string }> = [];
			const admittedEventTargetKvKey = (
				eventId: string,
				threadId: string,
				draftIdx: number,
			): string => `event_admitted_target:${options.accountId}:${eventId}:${threadId}:${draftIdx}`;

			const alreadyAdmittedTarget = (
				eventId: string,
				threadId: string,
				draftIdx: number,
			): Effect.Effect<boolean, { readonly permanent: false; readonly message: string }> =>
				options.store
					.read((tx) => {
						const row = tx.get<{ readonly key: string }>(
							"SELECT key FROM kv WHERE key = ?",
							admittedEventTargetKvKey(eventId, threadId, draftIdx),
						);
						return row !== undefined;
					})
					.pipe(
						Effect.mapError((error) => ({ permanent: false as const, message: error.message })),
					);

			const stagedOfferOrder: Array<{
				readonly eventId: string;
				readonly dedupKeys: readonly string[];
			}> = [];
			const foldGroups = new Map<string, StagedEventDraft[]>();
			const admittedEventKvKey = (eventId: string): string =>
				`event_admitted:${options.accountId}:${eventId}`;

			for (const offer of offers) {
				// invariant(P1-7): if an offer's eventId was already durably admitted on an earlier poll whose ACK failed, skip re-admission and re-ACK it directly so changed fold batches never duplicate already-admitted events.
				const alreadyAdmitted = yield* options.store
					.read(
						(tx) =>
							tx.get<{ readonly key: string }>(
								"SELECT key FROM kv WHERE key = ?",
								admittedEventKvKey(offer.eventId),
							) !== undefined,
					)
					.pipe(Effect.orElseSucceed(() => false));
				if (alreadyAdmitted) {
					ackEventIds.push(offer.eventId);
					continue;
				}
				const stepResult = yield* Effect.gen(function* () {
					let sealedBytes: Uint8Array<ArrayBuffer>;
					const fetchOffloadedPayload = (): Effect.Effect<
						Uint8Array<ArrayBuffer>,
						OfferProcessingFailure
					> =>
						Effect.gen(function* () {
							const blobRes = yield* authorizedFetch({
								method: "GET",
								path: `/v1/accounts/${encodeURIComponent(options.accountId)}/events/offers/${encodeURIComponent(offer.eventId)}/payload`,
								query: { host: options.hostId },
							}).pipe(Effect.mapError((error) => ({ permanent: false, message: error.message })));
							if (!blobRes.ok) {
								return yield* failOffer(
									false,
									`R2 payload fetch for ${offer.eventId} failed with HTTP ${blobRes.status}`,
								);
							}
							const rawBuf = yield* Effect.tryPromise({
								try: () => blobRes.arrayBuffer(),
								catch: (error) => ({
									permanent: false,
									message: `Failed reading R2 payload bytes for ${offer.eventId}: ${error instanceof Error ? error.message : String(error)}`,
								}),
							});
							return toOwnedBytes(new Uint8Array(rawBuf));
						});

					const openSealedBox = (
						boxBytes: Uint8Array<ArrayBuffer>,
					): Effect.Effect<Uint8Array<ArrayBuffer>, OfferProcessingFailure> =>
						Effect.gen(function* () {
							let envelopeEpoch = 0;
							const boxHeader = yield* decodeCborEffect(boxBytes).pipe(
								Effect.mapError((error) => ({
									permanent: true,
									message: `Invalid sealed CBOR header for ${offer.eventId}: ${error.message}`,
								})),
							);
							if (
								boxHeader !== null &&
								typeof boxHeader === "object" &&
								"epoch" in boxHeader &&
								typeof (boxHeader as { readonly epoch?: unknown }).epoch === "number"
							) {
								envelopeEpoch = (boxHeader as { readonly epoch: number }).epoch;
							}
							const recipientKey = yield* resolveInboundKey(
								options.hostKxPrivateKey,
								envelopeEpoch,
							).pipe(Effect.mapError((error) => ({ permanent: false, message: error.message })));
							return yield* openInboundPayloadEffect({
								recipientKey,
								context: { accountId: options.accountId, sourceId: offer.sourceId },
								sealed: boxBytes,
							}).pipe(
								Effect.mapError((error) => ({
									permanent: false,
									message: `HPKE decryption failed for event ${offer.eventId}: ${error.message}`,
								})),
							);
						});

					if (offer.payloadKind === "sealed_inline") {
						if (typeof offer.payloadBase64Url !== "string" || offer.payloadBase64Url.length === 0) {
							return yield* failOffer(
								true,
								`Inline sealed offer ${offer.eventId} missing payloadBase64Url`,
							);
						}
						sealedBytes = yield* Effect.try({
							try: () => base64UrlDecode(offer.payloadBase64Url as string),
							catch: (error) => ({
								permanent: true,
								message: `Failed decoding base64url payload for ${offer.eventId}: ${error instanceof Error ? error.message : String(error)}`,
							}),
						});
					} else if (offer.payloadKind === "r2_offload") {
						if (typeof offer.payloadBase64Url === "string" && offer.payloadBase64Url.length > 0) {
							sealedBytes = yield* Effect.try({
								try: () => base64UrlDecode(offer.payloadBase64Url as string),
								catch: (error) => ({
									permanent: true,
									message: `Failed decoding base64url payload for ${offer.eventId}: ${error instanceof Error ? error.message : String(error)}`,
								}),
							});
						} else {
							sealedBytes = yield* fetchOffloadedPayload();
						}
					} else {
						return yield* failOffer(
							true,
							`Unsupported event offer payloadKind: ${offer.payloadKind}`,
						);
					}

					const expectedDigest = offer.sha256.toLowerCase();
					if (!SHA256_HEX_RE.test(expectedDigest)) {
						return yield* failOffer(
							true,
							`Invalid SHA-256 digest metadata on event offer ${offer.eventId}`,
						);
					}
					const actualDigest = hexEncode(sha256(sealedBytes));
					// invariant(AD-31): verify fetched sealed payload SHA-256 in constant time before HPKE opening
					if (
						!constantTimeEqual(utf8Encoder.encode(actualDigest), utf8Encoder.encode(expectedDigest))
					) {
						return yield* failOffer(true, `SHA-256 mismatch on event offer ${offer.eventId}`);
					}

					const decodedOuter = yield* decodeCborEffect(sealedBytes).pipe(
						Effect.mapError((error) => ({
							permanent: true,
							message: `Invalid event offer CBOR for ${offer.eventId}: ${error.message}`,
						})),
					);
					const isOuterHpkeBox =
						decodedOuter !== null &&
						typeof decodedOuter === "object" &&
						"enc" in decodedOuter &&
						"ciphertext" in decodedOuter;

					let draftsToAdmit: readonly ReceivedEventDraft[];
					let offerDedupKeys: readonly string[] = [];
					let ignoredOffer = false;
					let hostVerified = false;
					let profileDigest: string | undefined;

					if (isOuterHpkeBox) {
						const plaintext = yield* openSealedBox(sealedBytes);
						const decodedDraft = yield* decodeEventDraftEffect(plaintext).pipe(
							Effect.mapError((error) => ({
								permanent: true,
								message: `Invalid EventDraft CBOR for event ${offer.eventId}: ${error.message}`,
							})),
						);
						if (typeof decodedDraft.typed.signalProfileDigest === "string")
							profileDigest = decodedDraft.typed.signalProfileDigest;
						draftsToAdmit = [decodedDraft];
					} else {
						const rawDraft = yield* decodeEventDraftEffect(sealedBytes).pipe(
							Effect.mapError((error) => ({
								permanent: true,
								message: `Invalid EventDraft CBOR for event ${offer.eventId}: ${error.message}`,
							})),
						);
						let openedInner: Uint8Array<ArrayBuffer> | undefined;
						if (typeof rawDraft.typed.signalProfileDigest === "string")
							profileDigest = rawDraft.typed.signalProfileDigest;
						if (rawDraft.payload.sealed !== undefined) {
							openedInner = yield* openSealedBox(toOwnedBytes(rawDraft.payload.sealed));
						} else if (typeof rawDraft.payload.r2Key === "string") {
							const expectedInnerShaRaw =
								typeof rawDraft.payload.sha256 === "string"
									? rawDraft.payload.sha256
									: typeof rawDraft.typed.payloadSha256 === "string"
										? rawDraft.typed.payloadSha256
										: undefined;
							// invariant(AD-31): verify offloaded R2 sealed box SHA-256 in constant time before HPKE opening
							if (!expectedInnerShaRaw || !SHA256_HEX_RE.test(expectedInnerShaRaw)) {
								return yield* failOffer(
									true,
									`Missing or invalid offloaded payload SHA-256 digest on event ${offer.eventId}`,
								);
							}
							const offloadedBox = yield* fetchOffloadedPayload();
							const actualInnerSha = hexEncode(sha256(offloadedBox));
							if (
								!constantTimeEqual(
									utf8Encoder.encode(actualInnerSha),
									utf8Encoder.encode(expectedInnerShaRaw.toLowerCase()),
								)
							) {
								return yield* failOffer(
									true,
									`Offloaded R2 payload SHA-256 mismatch on event ${offer.eventId}`,
								);
							}
							openedInner = yield* openSealedBox(offloadedBox);
						}

						if (
							rawDraft.type === "webhook.forwarded" &&
							rawDraft.typed.verificationMode === "host"
						) {
							if (openedInner === undefined) {
								return yield* failOffer(
									true,
									`Host-verified event ${offer.eventId} missing sealed forwarded request`,
								);
							}
							const forwarded = yield* Effect.try({
								try: () => decodeForwardedRequest(openedInner),
								catch: (error) => ({
									permanent: true,
									message: `Invalid forwarded webhook receipt on event ${offer.eventId}: ${error instanceof Error ? error.message : String(error)}`,
								}),
							});
							// invariant(AD-31): forwarded raw proof receivedAt must match draft receivedAt verbatim
							if (forwarded.receivedAt !== rawDraft.receivedAt) {
								return yield* failOffer(
									true,
									`Forwarded webhook timestamp mismatch on event ${offer.eventId}`,
								);
							}
							if (!options.resolveHostWebhookCredentials) {
								return yield* failOffer(
									false,
									`Host webhook credential resolver not configured for host-verified hook ${offer.hookId}`,
								);
							}
							const resolvedCreds = yield* options
								.resolveHostWebhookCredentials({
									hookId: offer.hookId,
									sourceId: offer.sourceId,
									provider: rawDraft.provider,
								})
								.pipe(Effect.mapError((error) => ({ permanent: false, message: error.message })));
							if (resolvedCreds.length === 0) {
								return yield* failOffer(
									false,
									`No host webhook credentials configured for host-verified hook ${offer.hookId}`,
								);
							}
							const clonedCreds: VerifiedSource[] = resolvedCreds.map((cred) => ({
								...cred,
								secret: toOwnedBytes(new Uint8Array(cred.secret)),
							}));
							const hostOutcome = yield* Effect.gen(function* () {
								const forwardedHeaders = new Headers();
								for (const [k, v] of forwarded.headers) {
									forwardedHeaders.append(k, v);
								}
								const forwardedReq = new Request(forwarded.url, {
									method: forwarded.method,
									headers: forwardedHeaders,
								});
								const ingressReq = ingressRequest(
									forwardedReq,
									forwarded.body,
									forwarded.receivedAt,
								);
								const targetDecoded = Schema.decodeUnknownOption(EventTargetIdSchema)(
									rawDraft.targetId,
								);
								const targetId: DraftContext["targetId"] =
									targetDecoded._tag === "Some" ? targetDecoded.value : "account";
								let draftCounter = 0;
								const draftCtx: DraftContext = {
									targetId,
									sourceId: offer.sourceId as EventSourceId,
									sourceKind: "webhook",
									provenance: rawDraft.provider === "token" ? "token_only" : "signed",
									newEventId: () => {
										const idx = draftCounter;
										draftCounter += 1;
										if (idx === 0) return offer.eventId as EventId;
										return makeDerivedEventId(offer.eventId, idx);
									},
									async payload(bytes) {
										return { inline: toOwnedBytes(bytes) };
									},
								};
								const hostRegistry = makeEventIngressRegistry();
								const outcome = yield* hostRegistry.handleRequest({
									provider: rawDraft.provider,
									request: ingressReq,
									credentials: clonedCreds,
									context: draftCtx,
									isDuplicate: (identity) => {
										const keys = [
											eventDedupKvKey(offer.hookId, identity.deliveryId),
											...(identity.extraKeys ?? []).map((extra) =>
												eventDedupKvKey(offer.hookId, extra),
											),
										];
										for (const key of keys) {
											if (batchSeenDedupKeys.has(key)) {
												return Effect.succeed(true);
											}
										}
										return options.store
											.read((tx) => {
												for (const key of keys) {
													const row = tx.get<{ readonly key: string }>(
														"SELECT key FROM kv WHERE key = ?",
														key,
													);
													if (row !== undefined) return true;
												}
												return false;
											})
											.pipe(
												Effect.mapError(
													(error) =>
														new EventIngressError({
															code: "transient_failure",
															status: 503,
															message: error.message,
														}),
												),
											);
									},
								});
								if (outcome.kind === "unauthorized") {
									return yield* failOffer(
										true,
										`Host webhook signature verification failed for event ${offer.eventId}`,
									);
								}
								if (outcome.kind === "handshake" || outcome.kind === "duplicate") {
									return {
										ignored: true as const,
										drafts: [] as readonly ReceivedEventDraft[],
										dedupKeys: [] as readonly string[],
									};
								}
								if (outcome.kind === "transient_failure") {
									return yield* failOffer(
										false,
										`Host webhook verification transiently unavailable for event ${offer.eventId}`,
									);
								}
								if (outcome.kind !== "accepted") {
									return yield* failOffer(
										true,
										`Host webhook normalization rejected event ${offer.eventId} (${outcome.kind})`,
									);
								}
								const identity = outcome.delivery.identity;
								const dedupKeys =
									identity !== null
										? [
												eventDedupKvKey(offer.hookId, identity.deliveryId),
												...(identity.extraKeys ?? []).map((extra) =>
													eventDedupKvKey(offer.hookId, extra),
												),
											]
										: [];
								if (outcome.delivery.drafts.length === 0) {
									return {
										ignored: true as const,
										drafts: [] as readonly ReceivedEventDraft[],
										dedupKeys,
									};
								}
								const parsedDrafts = yield* Effect.try({
									try: () =>
										outcome.delivery.drafts.map((d) =>
											Schema.decodeUnknownSync(ReceivedEventDraftSchema)(d),
										),
									catch: (error) => ({
										permanent: true,
										message: `Host webhook draft validation failed for event ${offer.eventId}: ${error instanceof Error ? error.message : String(error)}`,
									}),
								});
								return {
									ignored: false as const,
									drafts: parsedDrafts,
									dedupKeys,
								};
							}).pipe(
								Effect.ensuring(
									Effect.sync(() => {
										for (const cred of clonedCreds) {
											zeroize(cred.secret);
										}
									}),
								),
							);
							hostVerified = rawDraft.provider !== "token";
							ignoredOffer = hostOutcome.ignored;
							draftsToAdmit = hostOutcome.drafts;
							offerDedupKeys = hostOutcome.dedupKeys;
						} else if (openedInner !== undefined) {
							draftsToAdmit = [{ ...rawDraft, payload: { inline: openedInner } }];
						} else {
							draftsToAdmit = [rawDraft];
						}
					}

					if (ignoredOffer || draftsToAdmit.length === 0) {
						return {
							kind: "ignored",
							dedupKeys: offerDedupKeys,
						} satisfies OfferStageOutcome;
					}

					const stagedForOffer: StagedEventDraft[] = [];
					for (let draftIdx = 0; draftIdx < draftsToAdmit.length; draftIdx++) {
						const draft = draftsToAdmit[draftIdx];
						if (!draft) continue;
						const resolvedTarget = options.resolveEventTarget
							? yield* options
									.resolveEventTarget(offer, draft)
									.pipe(Effect.mapError((error) => ({ permanent: false, message: error.message })))
							: yield* resolveDefaultEventTargetFromStore(options.store, offer).pipe(
									Effect.mapError((error) => ({ permanent: false, message: error.message })),
								);
						if (resolvedTarget === undefined) {
							return yield* failOffer(
								false,
								`No local thread resolved for event ${offer.eventId} (target ${offer.targetId})`,
							);
						}

						const liveEpoch =
							resolvedTarget.placementEpoch ??
							(yield* readThreadEpochFromStore(options.store, resolvedTarget.threadId).pipe(
								Effect.mapError((error) => ({ permanent: false, message: error.message })),
							));
						if (liveEpoch === undefined || liveEpoch < 1) {
							return yield* failOffer(
								false,
								`Live placement epoch unavailable for thread ${resolvedTarget.threadId}`,
							);
						}

						const admissionEpoch =
							offer.placementEpoch !== undefined ? offer.placementEpoch : liveEpoch;
						// invariant(P1-6): persist large inline event bodies to LocalBlobStore and inline all others losslessly BEFORE admission & ACK
						let blobHash: string | undefined;
						if (
							draft.payload.inline !== undefined &&
							options.blobs !== undefined &&
							draft.payload.inline.byteLength > EVENT_BLOB_OFFLOAD_THRESHOLD_BYTES
						) {
							const published = yield* options.blobs
								.publish(toOwnedBytes(draft.payload.inline), "application/octet-stream")
								.pipe(Effect.mapError((error) => ({ permanent: false, message: error.message })));
							blobHash = published.sha256;
						}
						if (yield* alreadyAdmittedTarget(offer.eventId, resolvedTarget.threadId, draftIdx)) {
							continue;
						}
						if (options.admitRoomOffer) {
							const target = eventRoomTarget(offer.targetId);
							const roomTarget = offer.threadId ? undefined : target;
							const room = !!roomTarget;
							const hubVerified =
								offer.verifiedDigest === actualDigest &&
								draft.eventId === offer.eventId &&
								draft.sourceId === offer.sourceId &&
								draft.targetId === target;
							const scope = roomTarget
								? roomTarget === "account"
									? options.accountId
									: roomTarget
								: yield* options.store
										.read(
											(tx) =>
												tx.get<{ scope: string | null }>(
													"SELECT coalesce(project_id,account_id) AS scope FROM threads WHERE thread_id=?",
													resolvedTarget.threadId,
												)?.scope,
										)
										.pipe(Effect.mapError((e) => ({ permanent: false, message: e.message })));
							if (
								scope &&
								(yield* options
									.admitRoomOffer(scope, {
										thread: resolvedTarget.threadId,
										...(!room || offer.placementEpoch !== undefined
											? { epoch: admissionEpoch }
											: {}),
										room,
										source: offer.sourceId,
										id: `${offer.eventId}/${draftIdx}`,
										group:
											draft.fingerprint.length <= 128
												? draft.fingerprint
												: `sha256:${hexEncode(sha256(utf8Encoder.encode(draft.fingerprint)))}`,
										subject: draft.title,
										severity: draft.severity,
										offerDigest: actualDigest,
										verification: hostVerified ? "host" : hubVerified ? "hub" : "none",
										externalId: draft.externalId,
										excerpt: new TextDecoder().decode(
											draft.payload.inline?.subarray(0, 2048) ?? new Uint8Array(),
										),
										evidenceDigest:
											blobHash ?? hexEncode(sha256(draft.payload.inline ?? sealedBytes)),
										...(profileDigest ? { profileDigest } : {}),
										...(typeof draft.typed.roomSignature === "string"
											? { signature: draft.typed.roomSignature }
											: {}),
										facts: {
											provider: draft.provider.slice(0, 128),
											type: draft.type.slice(0, 256),
											sourceKind: draft.sourceKind.value,
											provenance: draft.provenance.value,
											...(draft.entity ? { entity: draft.entity.slice(0, 512) } : {}),
											...(draft.actor ? { actor: draft.actor.slice(0, 256) } : {}),
											typed: draft.typed,
										},
									})
									.pipe(Effect.mapError((e) => ({ permanent: false, message: e.message }))))
							)
								continue;
						}
						const serializedDraft = serializeEventDraftForDelivery(draft, blobHash);
						stagedForOffer.push({
							offer,
							draftIdx,
							draft,
							serializedDraft,
							threadId: resolvedTarget.threadId,
							admissionEpoch,
							urgency:
								typeof draft.urgency === "string"
									? pickHigherUrgency(offer.urgency, draft.urgency)
									: offer.urgency,
						});
					}

					if (stagedForOffer.length === 0) {
						return {
							kind: "ignored",
							dedupKeys: [admittedEventKvKey(offer.eventId), ...offerDedupKeys],
						} satisfies OfferStageOutcome;
					}

					return {
						kind: "ready",
						staged: stagedForOffer,
						dedupKeys: offerDedupKeys,
					} satisfies OfferStageOutcome;
				}).pipe(Effect.result);

				if (stepResult._tag === "Success") {
					opened += 1;
					const outcome = stepResult.success;
					for (const key of outcome.dedupKeys) {
						batchSeenDedupKeys.add(key);
					}
					if (outcome.kind === "ignored") {
						for (const key of outcome.dedupKeys) {
							pendingDedupKeys.push({ key, eventId: offer.eventId });
						}
						ackEventIds.push(offer.eventId);
					} else {
						stagedOfferOrder.push({
							eventId: offer.eventId,
							dedupKeys: outcome.dedupKeys,
						});
						for (const staged of outcome.staged) {
							const foldKey = `${staged.threadId}\0${staged.offer.groupId}\0${staged.admissionEpoch}`;
							const existing = foldGroups.get(foldKey);
							if (existing) {
								existing.push(staged);
							} else {
								foldGroups.set(foldKey, [staged]);
							}
						}
					}
				} else {
					failed.push({
						eventId: offer.eventId,
						reason: stepResult.failure.message,
					});
					if (stepResult.failure.permanent) {
						nackItems.push({ eventId: offer.eventId, permanent: true });
					} else {
						nackItems.push({
							eventId: offer.eventId,
							permanent: false,
							retryAfterMs: DEFAULT_TRANSIENT_NACK_RETRY_MS,
						});
					}
				}
			}

			const stagedOfferById = new Map(stagedOfferOrder.map((entry) => [entry.eventId, entry]));
			const eventGroupCounts = new Map<string, number>();
			for (const items of foldGroups.values()) {
				const seenInGroup = new Set<string>();
				for (const it of items) {
					if (!seenInGroup.has(it.offer.eventId)) {
						seenInGroup.add(it.offer.eventId);
						eventGroupCounts.set(
							it.offer.eventId,
							(eventGroupCounts.get(it.offer.eventId) ?? 0) + 1,
						);
					}
				}
			}
			const atomicallyMarkedEventIds = new Set<string>();
			const failedStagedOffers = new Map<string, string>();
			for (const items of foldGroups.values()) {
				const head = items[0];
				const tail = items[items.length - 1];
				if (!head || !tail) continue;

				let winningUrgency = head.urgency;
				for (let i = 1; i < items.length; i++) {
					const current = items[i];
					if (current) {
						winningUrgency = pickHigherUrgency(winningUrgency, current.urgency);
					}
				}
				const interactive = winningUrgency === "immediate";
				const priority = priorityForUrgency(winningUrgency);

				let requestId: string;
				let deliveryPayload: Record<string, unknown>;
				if (items.length === 1) {
					requestId =
						head.draftIdx === 0
							? `ev_${derivedKey("hudson/event-offer/v1", options.accountId, head.offer.eventId)}`
							: `ev_${derivedKey("hudson/event-offer/v1", options.accountId, head.offer.eventId, String(head.draftIdx))}`;
					deliveryPayload = {
						eventId: head.offer.eventId,
						groupId: head.offer.groupId,
						urgency: winningUrgency,
						targetId: head.offer.targetId,
						draft: head.serializedDraft,
					};
				} else {
					const sortedMembers = items.map((it) => `${it.offer.eventId}:${it.draftIdx}`).sort();
					requestId = `ev_${derivedKey(
						"hudson/event-fold/v1",
						options.accountId,
						head.threadId,
						head.offer.groupId,
						...sortedMembers,
					)}`;
					deliveryPayload = {
						eventId: tail.offer.eventId,
						eventIds: [...new Set(items.map((it) => it.offer.eventId))],
						groupId: tail.offer.groupId,
						urgency: winningUrgency,
						targetId: tail.offer.targetId,
						foldedCount: items.length,
						draft: tail.serializedDraft,
						events: items.map((it) => ({
							eventId: it.offer.eventId,
							hookId: it.offer.hookId,
							sourceId: it.offer.sourceId,
							targetId: it.offer.targetId,
							groupId: it.offer.groupId,
							urgency: it.urgency,
							draft: it.serializedDraft,
						})),
					};
				}

				const admitNowMs = yield* Clock.currentTimeMillis;
				const groupEventIds = [...new Set(items.map((it) => it.offer.eventId))];
				const singleGroupEventIds: string[] = [];
				const atomicKvWrites: Array<{ readonly key: string; readonly valueJson: string }> = [];
				for (const it of items) {
					atomicKvWrites.push({
						key: admittedEventTargetKvKey(it.offer.eventId, head.threadId, it.draftIdx),
						valueJson: canonicalJson({
							eventId: it.offer.eventId,
							threadId: head.threadId,
							draftIdx: it.draftIdx,
							recordedAtMs: admitNowMs,
						}),
					});
				}
				for (const eventId of groupEventIds) {
					if ((eventGroupCounts.get(eventId) ?? 0) === 1) {
						singleGroupEventIds.push(eventId);
						const markerValue = canonicalJson({ eventId, recordedAtMs: admitNowMs });
						atomicKvWrites.push({ key: admittedEventKvKey(eventId), valueJson: markerValue });
						const stagedMeta = stagedOfferById.get(eventId);
						if (stagedMeta) {
							for (const key of stagedMeta.dedupKeys) {
								atomicKvWrites.push({ key, valueJson: markerValue });
							}
						}
					}
				}

				const admitRes = yield* options.deliveries
					.admit({
						threadId: head.threadId,
						requestId,
						kind: "wake",
						placementEpoch: head.admissionEpoch,
						interactive,
						priority,
						sender: {
							origin: "event",
							hookId: tail.offer.hookId,
							sourceId: tail.offer.sourceId,
							provider: tail.draft.provider,
						},
						payload: deliveryPayload,
						kvWrites: atomicKvWrites,
					})
					.pipe(Effect.result);

				if (admitRes._tag === "Success") {
					if (options.onWebhookEvent) yield* options.onWebhookEvent(tail.draft).pipe(Effect.ignore);
					for (const eventId of singleGroupEventIds) atomicallyMarkedEventIds.add(eventId);
					if (items.length > 1) folded += items.length - 1;
				} else {
					for (const it of items) {
						if (!failedStagedOffers.has(it.offer.eventId))
							failedStagedOffers.set(it.offer.eventId, admitRes.failure.message);
					}
				}
			}

			for (const stagedOffer of stagedOfferOrder) {
				const failReason = failedStagedOffers.get(stagedOffer.eventId);
				if (failReason !== undefined) {
					failed.push({ eventId: stagedOffer.eventId, reason: failReason });
					nackItems.push({
						eventId: stagedOffer.eventId,
						permanent: false,
						retryAfterMs: DEFAULT_TRANSIENT_NACK_RETRY_MS,
					});
				} else {
					admitted += 1;
					ackEventIds.push(stagedOffer.eventId);
					if (!atomicallyMarkedEventIds.has(stagedOffer.eventId)) {
						pendingDedupKeys.push({
							key: admittedEventKvKey(stagedOffer.eventId),
							eventId: stagedOffer.eventId,
						});
						for (const key of stagedOffer.dedupKeys) {
							pendingDedupKeys.push({ key, eventId: stagedOffer.eventId });
						}
					}
				}
			}

			if (pendingDedupKeys.length > 0) {
				// invariant(P2-14): persist host-verified webhook delivery dedup keys durably in host.sqlite BEFORE acknowledging offers to the hub
				yield* options.store.write((tx, writeNowMs) => {
					for (const entry of pendingDedupKeys) {
						tx.run(
							`INSERT INTO kv(key, value_json, revision, updated_ms)
							 VALUES(?, ?, 1, ?)
							 ON CONFLICT(key) DO UPDATE SET
							   value_json = excluded.value_json,
							   revision = kv.revision + 1,
							   updated_ms = excluded.updated_ms`,
							entry.key,
							canonicalJson({ eventId: entry.eventId, recordedAtMs: writeNowMs }),
							writeNowMs,
						);
					}
				});
			}

			let acked = 0;
			if (ackEventIds.length > 0) {
				const ackRes = yield* authorizedFetch({
					method: "POST",
					path: `/v1/accounts/${encodeURIComponent(options.accountId)}/events/offers/ack`,
					body: { hostId: options.hostId, eventIds: ackEventIds },
				});
				if (!ackRes.ok) {
					return yield* Effect.fail(
						new HostCallError({
							code: "unavailable",
							message: `Event offers ACK failed with HTTP ${ackRes.status}`,
						}),
					);
				}
				acked = ackEventIds.length;
			}

			let nacked = 0;
			const rejected = nackItems.filter((item) => item.permanent).length;
			if (nackItems.length > 0) {
				const nackRes = yield* authorizedFetch({
					method: "POST",
					path: `/v1/accounts/${encodeURIComponent(options.accountId)}/events/offers/nack`,
					body: { hostId: options.hostId, items: nackItems },
				}).pipe(Effect.result);
				if (nackRes._tag === "Success" && nackRes.success.ok) {
					nacked = nackItems.length;
				}
			}

			return {
				polled: offers.length,
				opened,
				admitted,
				acked,
				nacked,
				rejected,
				folded,
				failed,
			};
		});

	const syncChannelBindingEpoch: HostEdgeUplinkService["syncChannelBindingEpoch"] = (input) =>
		Effect.gen(function* () {
			const targetKey = input.targetKey ?? "account";
			const state = input.state ?? "settled";
			const epoch =
				input.epoch !== undefined
					? input.epoch
					: yield* resolveBindingEpochFromStore(options.store, targetKey, input.threadId);
			if (epoch === undefined || !Number.isSafeInteger(epoch) || epoch < 1) {
				return yield* Effect.fail(
					new HostCallError({
						code: "invalid",
						message: `Live placement epoch must be >= 1 to sync binding ${input.bindingId}`,
					}),
				);
			}

			const response = yield* authorizedFetch({
				method: "POST",
				path: `/v1/accounts/${encodeURIComponent(options.accountId)}/channels/bindings/${encodeURIComponent(input.bindingId)}/epoch`,
				body: {
					targetKey,
					hostId: options.hostId,
					epoch,
					state,
					...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
				},
			});
			if (!response.ok) {
				return yield* Effect.fail(
					new HostCallError({
						code:
							response.status === 401 || response.status === 403 ? "not_authorised" : "unavailable",
						message: `Channel binding epoch sync failed with HTTP ${response.status}`,
					}),
				);
			}
			return {
				bindingId: input.bindingId,
				targetKey,
				hostId: options.hostId,
				epoch,
				state,
			};
		});

	const pollAndAdmitChannelOffers: HostEdgeUplinkService["pollAndAdmitChannelOffers"] = (input) =>
		Effect.gen(function* () {
			const isFlush = input.flush === true;
			const response = yield* authorizedFetch({
				method: isFlush ? "POST" : "GET",
				path: `/v1/accounts/${encodeURIComponent(options.accountId)}/channels/bindings/${encodeURIComponent(input.bindingId)}/offers${isFlush ? "/flush" : ""}`,
				query: { host: options.hostId },
			});
			if (!response.ok) {
				return yield* Effect.fail(
					new HostCallError({
						code:
							response.status === 401 || response.status === 403 ? "not_authorised" : "unavailable",
						message: `Channel offers poll failed with HTTP ${response.status}`,
					}),
				);
			}

			const payload = yield* Effect.tryPromise({
				try: () => response.json() as Promise<unknown>,
				catch: (error) =>
					new HostCallError({
						code: "invalid",
						message: `Malformed channel offers response JSON: ${error instanceof Error ? error.message : String(error)}`,
					}),
			});
			const offers: readonly RemoteChannelOffer[] = Array.isArray(payload)
				? (payload as readonly RemoteChannelOffer[])
				: payload !== null &&
						typeof payload === "object" &&
						"offers" in payload &&
						Array.isArray((payload as { readonly offers?: unknown }).offers)
					? (payload as { readonly offers: readonly RemoteChannelOffer[] }).offers
					: [];

			let opened = 0;
			let admitted = 0;
			let fenced = 0;
			let acked = 0;
			const failed: ChannelOfferFailure[] = [];

			for (const item of offers) {
				const stepResult = yield* Effect.gen(function* () {
					const rawBytes = yield* Effect.try({
						try: () => base64UrlDecode(item.offer),
						catch: (error) =>
							new HostCallError({
								code: "invalid",
								message: `Failed decoding channel offer ${item.burstId}: ${error instanceof Error ? error.message : String(error)}`,
							}),
					});

					const openedOffer = yield* openChannelOffer({
						bytes: rawBytes,
						accountId: options.accountId,
						resolveInboundKey: (epoch) =>
							resolveInboundKey(options.hostKxPrivateKey, epoch).pipe(
								Effect.mapError(
									(error) =>
										new ChannelError({
											code: "crypto_failed",
											message: error.message,
										}),
								),
							),
					}).pipe(
						Effect.mapError(
							(error) =>
								new HostCallError({
									code: error.code === "unauthorized" ? "not_authorised" : "invalid",
									message: `Failed opening channel offer ${item.burstId}: ${error.message}`,
								}),
						),
					);
					opened += 1;

					const resolvedTarget = options.resolveChannelTarget
						? yield* options.resolveChannelTarget(openedOffer)
						: yield* resolveDefaultChannelTargetFromStore(
								options.store,
								openedOffer.target,
								openedOffer.executive?.thread,
							);
					if (resolvedTarget === undefined) {
						return yield* Effect.fail(
							new HostCallError({
								code: "unknown_thread",
								message: `No local thread resolved for channel offer ${item.burstId}`,
							}),
						);
					}

					const liveEpoch =
						resolvedTarget.placementEpoch ??
						(yield* readThreadEpochFromStore(options.store, resolvedTarget.threadId));
					if (liveEpoch === undefined || liveEpoch < 1) {
						return yield* Effect.fail(
							new HostCallError({
								code: "unknown_thread",
								message: `Live placement epoch unavailable for thread ${resolvedTarget.threadId}`,
							}),
						);
					}

					// invariant(AD-32): fence stale channel offers whose home epoch trails the host's live placement_epoch
					if (openedOffer.epoch < liveEpoch) {
						return yield* Effect.fail(
							new HostCallError({
								code: "fenced",
								message: `Channel offer ${item.burstId} epoch ${openedOffer.epoch} is stale against live host epoch ${liveEpoch}`,
							}),
						);
					}

					const rendered = renderChannelHomeInput({
						offer: openedOffer,
						threadId: resolvedTarget.threadId,
						...(input.transcripts !== undefined ? { transcripts: input.transcripts } : {}),
					});

					const requestId = `ch_${derivedKey("hudson/channel-offer/v1", options.accountId, openedOffer.bindingId, openedOffer.burstId)}`;
					if (openedOffer.executive) {
						if (
							!options.answerExecutiveCard ||
							!rendered.ownerChannelVerified ||
							openedOffer.executive.thread !== resolvedTarget.threadId ||
							openedOffer.epoch !== liveEpoch ||
							openedOffer.bindingId !== input.bindingId
						)
							return yield* new HostCallError({
								code: "forbidden",
								message: "The paired decision is outside the current room.",
							});
						return {
							burstId: item.burstId,
							submissionId: yield* options.answerExecutiveCard(
								openedOffer,
								resolvedTarget.threadId,
								liveEpoch,
								requestId,
							),
						};
					}
					const admission = yield* options.deliveries.admit({
						threadId: resolvedTarget.threadId,
						requestId,
						kind: "input",
						placementEpoch: liveEpoch,
						interactive: true,
						sender: {
							origin: "channel",
							platform: openedOffer.platform,
							bindingId: openedOffer.bindingId,
							conversationId: openedOffer.conversationId,
							principalKind: openedOffer.principal.kind,
							ownerChannelVerified: rendered.ownerChannelVerified,
							...(openedOffer.senderId !== undefined ? { senderId: openedOffer.senderId } : {}),
						},
						payload: serializeChannelDeliveryPayload(openedOffer, rendered),
					});

					return {
						burstId: item.burstId,
						submissionId: admission.delivery.delivery_id,
					};
				}).pipe(Effect.result);

				if (stepResult._tag === "Success") {
					admitted += 1;
					const ackRes = yield* authorizedFetch({
						method: "POST",
						path: `/v1/accounts/${encodeURIComponent(options.accountId)}/channels/bindings/${encodeURIComponent(input.bindingId)}/offers/${encodeURIComponent(stepResult.success.burstId)}/ack`,
						body: {
							hostId: options.hostId,
							state: "consumed",
							submissionId: stepResult.success.submissionId,
						},
					});
					if (ackRes.ok) {
						acked += 1;
					} else {
						failed.push({
							burstId: item.burstId,
							reason: `Channel offer ACK failed with HTTP ${ackRes.status}`,
						});
					}
				} else if (
					stepResult.failure._tag === "HostCallError" &&
					(stepResult.failure.code === "fenced" || stepResult.failure.code === "stale_owner")
				) {
					fenced += 1;
				} else {
					failed.push({
						burstId: item.burstId,
						reason: stepResult.failure.message,
					});
				}
			}

			return {
				polled: offers.length,
				opened,
				admitted,
				fenced,
				acked,
				failed,
			};
		});

	return {
		exchangeToken,
		authorizedFetch,
		pollAndAdmitEvents,
		syncChannelBindingEpoch,
		pollAndAdmitChannelOffers,
	};
}
