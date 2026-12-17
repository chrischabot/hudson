import { EventTargetIdSchema } from "@hudson/events/ids";
import {
	type DraftContext,
	defaultMaxBodyBytesForProvider,
	type EmailRoutingEnvelope,
	EventIngressError,
	type EventIngressRegistryService,
	email,
	emailRoutingRequest,
	ingressRequest,
	makeEventIngressRegistry,
	normaliseDelivery,
	otlp,
	type VerifiedSource,
} from "@hudson/events/sources";
import {
	type EventDraft,
	encodeCbor,
	encodeForwardedRequest,
	HOOK_DEDUP_TTL_MS,
	SourceKindSchema,
	sealInboundPayloadEffect,
} from "@hudson/events/wire";
import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	type CryptoBytes,
	constantTimeEqual,
	hexEncode,
	hmacSha256,
	randomBytes,
	sha256,
	toOwnedBytes,
	zeroize,
} from "@hudson/protocol/crypto";
import type { VerifiedDpopProof } from "@hudson/protocol/dpop";
import {
	hubLimits,
	R11_GITHUB_STAGE_THRESHOLD_BYTES,
	R11_OFFLOAD_THRESHOLD_BYTES,
} from "@hudson/protocol/hub";
import { type EventId, EventSourceId, HookId, HostId, PositiveInt } from "@hudson/protocol/ids";
import { encodeUlidAt } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { AuthServiceApi } from "./auth.ts";
import { HubError, hubError, hubErrorResponse, jsonNoStore } from "./errors.ts";
import type { SealedRegistryService } from "./sealed-registry.ts";
import {
	type DurableStoragePort,
	execRun,
	fromSqlBlob,
	queryAll,
	queryOne,
	type R2BucketPort,
	runTx,
	toSqlBlob,
} from "./storage.ts";

const HOOK_TOKEN_DOMAIN = "hudson/hook-token/v1";
const HOOK_TOKEN_NONCE_BYTES = 16;
const HOOK_TOKEN_TAG_BYTES = 16;
const HOOK_TOKEN_TOTAL_BYTES = HOOK_TOKEN_NONCE_BYTES + HOOK_TOKEN_TAG_BYTES;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });
const HOOK_SECRET_CONFIG_KEYS: ReadonlySet<string> = new Set([
	"secret",
	"bearerToken",
	"signingSecret",
	"webhookSecret",
	"apiKey",
	"privateKey",
	"tokenSecret",
]);

function signalProfile(config: Readonly<Record<string, unknown>>) {
	return typeof config.signalProfileDigest === "string"
		? { signalProfileDigest: config.signalProfileDigest }
		: {};
}

function splitHookConfigSecrets(config: Readonly<Record<string, unknown>> | undefined): {
	readonly publicConfig: Record<string, unknown>;
	readonly secretConfig: Record<string, string>;
} {
	const publicConfig: Record<string, unknown> = {};
	const secretConfig: Record<string, string> = {};
	if (!config) return { publicConfig, secretConfig };
	for (const [key, value] of Object.entries(config)) {
		if (HOOK_SECRET_CONFIG_KEYS.has(key)) {
			if (typeof value === "string" && value.length > 0) {
				secretConfig[key] = value;
			}
		} else {
			publicConfig[key] = value;
		}
	}
	return { publicConfig, secretConfig };
}

export const SMTP_REJECT_UNAVAILABLE = "Inbound email is unavailable";
export const SMTP_REJECT_UNKNOWN = "550 5.1.1 Unknown recipient";
export const SMTP_REJECT_OVERSIZED = "552 5.3.4 Message exceeds maximum size";
export const SMTP_REJECT_PERMANENT = "550 5.7.1 Message rejected";

export function createHookPublicToken(
	workerKey: Uint8Array,
	accountId: string,
	hookId: string,
): string {
	const nonce = randomBytes(HOOK_TOKEN_NONCE_BYTES);
	const fullMac = hmacSha256(
		workerKey,
		canonicalBytes([HOOK_TOKEN_DOMAIN, accountId, hookId, base64UrlEncode(nonce)]),
	);
	const tokenBytes = new Uint8Array(HOOK_TOKEN_TOTAL_BYTES);
	tokenBytes.set(nonce, 0);
	tokenBytes.set(fullMac.subarray(0, HOOK_TOKEN_TAG_BYTES), HOOK_TOKEN_NONCE_BYTES);
	return base64UrlEncode(tokenBytes);
}

export function verifyHookPublicToken(
	workerKey: Uint8Array,
	accountId: string,
	hookId: string,
	token: string,
): boolean {
	let raw: Uint8Array<ArrayBuffer>;
	try {
		raw = base64UrlDecode(token);
	} catch {
		return false;
	}
	if (raw.byteLength !== HOOK_TOKEN_TOTAL_BYTES) return false;
	const nonce = raw.subarray(0, HOOK_TOKEN_NONCE_BYTES);
	const tag = raw.subarray(HOOK_TOKEN_NONCE_BYTES, HOOK_TOKEN_TOTAL_BYTES);
	const expectedFull = hmacSha256(
		workerKey,
		canonicalBytes([HOOK_TOKEN_DOMAIN, accountId, hookId, base64UrlEncode(nonce)]),
	);
	return constantTimeEqual(tag, expectedFull.subarray(0, HOOK_TOKEN_TAG_BYTES));
}

export function hookTokenDigest(token: string): string {
	return base64UrlEncode(sha256(TEXT_ENCODER.encode(token)));
}

interface EventHookRecord {
	readonly hookId: string;
	readonly sourceId: string;
	readonly targetId: string;
	readonly hostId: string;
	readonly provider: string;
	readonly sourceKind: EventDraft["sourceKind"];
	readonly verificationMode: "gateway" | "host";
	readonly sourceRevision: number;
	readonly tokenDigest: string;
	readonly config: Readonly<Record<string, unknown>>;
	readonly maxBodyBytes: number;
	readonly active: boolean;
}

interface EventIntakeResult {
	readonly disposition:
		| "accepted"
		| "duplicate"
		| "handshake"
		| "unauthorized"
		| "payload_too_large"
		| "malformed";
	readonly status: number;
	readonly response?: Response;
	readonly deliveryId?: string;
	readonly eventIds?: readonly string[];
	readonly stagedR2Key?: string;
	readonly offloadedR2Keys?: readonly string[];
}

interface QueuedEventOffer {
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
	readonly payloadBlob?: CryptoBytes;
	readonly r2Key?: string;
	readonly byteLength: number;
	readonly sha256: string;
}

interface ShardPacket {
	readonly shardId: string;
	readonly hookId: string;
	readonly packetSeq: number;
	readonly sourceRevision: number;
	readonly eventCount: number;
	readonly groupSummaries: Readonly<
		Record<
			string,
			{
				readonly count: number;
				readonly latestAt: number;
				readonly urgency: string;
				readonly sampleTitle: string;
			}
		>
	>;
	readonly cborBytes: CryptoBytes;
	readonly receiptKey: string;
}

interface SentinelCheckJob {
	readonly jobId: string;
	readonly sourceId: string;
	readonly generation: number;
	readonly attempts: number;
	readonly lastCheckedAt: number;
	readonly coverageGap?: { readonly fromAt: number; readonly toAt: number };
}

interface EmailRouteRecord {
	readonly slug: string;
	readonly accountId: string;
	readonly jurisdiction: "default" | "eu";
	readonly hookId: string;
	readonly tokenDigest: string;
	readonly maxBodyBytes: number;
	readonly active: boolean;
}

export interface EventIntakeServiceApi {
	readonly registerHook: (params: {
		readonly hookId: string;
		readonly sourceId: string;
		readonly targetId: string;
		readonly hostId: string;
		readonly provider: string;
		readonly sourceKind?: EventDraft["sourceKind"];
		readonly verificationMode?: "gateway" | "host";
		readonly token: string;
		readonly tokenVerified?: boolean;
		readonly config?: Readonly<Record<string, unknown>>;
		readonly maxBodyBytes?: number;
	}) => Effect.Effect<EventHookRecord, HubError>;
	readonly getHook: (hookId: string) => Effect.Effect<EventHookRecord | undefined, HubError>;
	readonly getHookByTokenDigest: (
		tokenDigest: string,
	) => Effect.Effect<EventHookRecord | undefined, HubError>;
	readonly deleteHook: (
		hookId: string,
	) => Effect.Effect<
		{ readonly hookId: string; readonly tokenDigest: string } | undefined,
		HubError
	>;
	readonly openHookSecrets: (
		hookId: string,
	) => Effect.Effect<Readonly<Record<string, string>>, HubError>;
	readonly verifyOtlpBearer: (params: {
		readonly hook: EventHookRecord;
		readonly request: Request;
	}) => Effect.Effect<boolean, HubError>;
	readonly receiveWebhook: (params: {
		readonly accountId: string;
		readonly hookId: string;
		readonly token: string;
		readonly request: Request;
		readonly rawBody: Uint8Array;
		readonly credentials: readonly VerifiedSource[];
		readonly recipientPublicKey: CryptoKey | Uint8Array;
		readonly threadId?: string;
		readonly placementEpoch?: number;
		readonly signal?: AbortSignal;
	}) => Effect.Effect<EventIntakeResult, HubError>;
	readonly ingestEmail: (params: {
		readonly accountId: string;
		readonly hook: EventHookRecord;
		readonly envelope: EmailRoutingEnvelope;
		readonly rawMime: Uint8Array;
		readonly recipientPublicKey: CryptoKey | Uint8Array;
		readonly threadId?: string;
		readonly placementEpoch?: number;
		readonly signal?: AbortSignal;
	}) => Effect.Effect<
		{
			readonly duplicate: boolean;
			readonly deliveryId: string;
			readonly eventIds: readonly string[];
			readonly offloadedR2Keys?: readonly string[];
		},
		HubError
	>;
	readonly ingestOtlp: (params: {
		readonly accountId: string;
		readonly hook: EventHookRecord;
		readonly request: Request;
		readonly rawBody: Uint8Array;
		readonly signal: "logs" | "traces";
		readonly recipientPublicKey?: CryptoKey | Uint8Array;
		readonly threadId?: string;
		readonly placementEpoch?: number;
		readonly abortSignal?: AbortSignal;
	}) => Effect.Effect<
		{
			readonly eventIds: readonly string[];
			readonly offloadedR2Keys?: readonly string[];
		},
		HubError
	>;
}

export interface IngestShardServiceApi {
	readonly foldDelivery: (params: {
		readonly shardId: string;
		readonly hookId: string;
		readonly sourceRevision: number;
		readonly groupId: string;
		readonly urgency: string;
		readonly title: string;
		readonly cutoffEpoch?: number;
	}) => Effect.Effect<{ readonly pendingCount: number; readonly wakeRequired: boolean }, HubError>;
	readonly flushPacket: (params: {
		readonly shardId: string;
		readonly hookId: string;
	}) => Effect.Effect<ShardPacket | undefined, HubError>;
	readonly recordPacketReceipt: (params: {
		readonly hookId: string;
		readonly receiptKey: string;
		readonly sourceRevision: number;
	}) => Effect.Effect<{ readonly duplicate: boolean }, HubError>;
}

export interface EventQueueServiceApi {
	readonly offerForHost: (params: {
		readonly hostId: string;
		readonly connId?: string;
		readonly maxCount?: number;
		readonly maxBytes?: number;
	}) => Effect.Effect<readonly QueuedEventOffer[], HubError>;
	readonly getOfferForHost: (params: {
		readonly hostId: string;
		readonly eventId: string;
	}) => Effect.Effect<QueuedEventOffer | undefined, HubError>;
	readonly ackEvents: (params: {
		readonly hostId: string;
		readonly connId?: string;
		readonly eventIds: readonly string[];
	}) => Effect.Effect<number, HubError>;
	readonly nackEvents: (params: {
		readonly hostId: string;
		readonly items: readonly {
			readonly eventId: string;
			readonly retryAfterMs?: number;
			readonly permanent?: boolean;
		}[];
	}) => Effect.Effect<{ readonly requeuedCount: number; readonly droppedCount: number }, HubError>;
	readonly countHeldForHost: (hostId: string) => Effect.Effect<number, HubError>;
	readonly repointThreadEvents: (params: {
		readonly threadId: string;
		readonly toHostId: string;
		readonly nextEpoch: number;
	}) => Effect.Effect<number, HubError>;
	readonly expireEvents: () => Effect.Effect<number, HubError>;
	readonly drainPendingR2Deletes: () => Effect.Effect<
		{ readonly deleted: number; readonly remaining: number },
		HubError
	>;
	readonly nextPendingR2DeleteDueAt: () => number | undefined;
}

export interface SentinelServiceApi {
	readonly scheduleCheck: (params: {
		readonly sourceId: string;
		readonly generation: number;
	}) => Effect.Effect<SentinelCheckJob, HubError>;
	readonly recordAttempt: (params: {
		readonly jobId: string;
		readonly generation: number;
		readonly gapFromAt?: number;
	}) => Effect.Effect<SentinelCheckJob, HubError>;
}

export interface InboundEmailRoutesServiceApi {
	readonly registerRoute: (params: {
		readonly slug: string;
		readonly accountId: string;
		readonly jurisdiction?: "default" | "eu";
		readonly hookId: string;
		readonly token: string;
		readonly maxBodyBytes?: number;
	}) => Effect.Effect<EmailRouteRecord, HubError>;
	readonly resolveRoute: (slug: string) => Effect.Effect<EmailRouteRecord | undefined, HubError>;
	readonly receiveRoutedEmail: (params: {
		readonly domain: string;
		readonly workerKey: Uint8Array;
		readonly envelope: EmailRoutingEnvelope;
		readonly rawMime: Uint8Array;
		readonly rawSize: number;
		readonly recipientPublicKey: CryptoKey | Uint8Array;
	}) => Effect.Effect<
		| { readonly accepted: true; readonly eventIds: readonly string[] }
		| { readonly accepted: false; readonly rejectText: string; readonly temporary: boolean },
		HubError
	>;
}

interface HookRow extends Record<string, unknown> {
	readonly hook_id: string;
	readonly source_id: string;
	readonly target_id: string;
	readonly host_id: string;
	readonly provider: string;
	readonly source_kind: string;
	readonly verification_mode: string;
	readonly source_revision: number;
	readonly token_digest: string;
	readonly config_json: string;
	readonly max_body_bytes: number;
	readonly active: number;
}

interface EventQueueRow extends Record<string, unknown> {
	readonly event_id: string;
	readonly hook_id: string;
	readonly source_id: string;
	readonly target_id: string;
	readonly host_id: string;
	readonly thread_id: string | null;
	readonly placement_epoch: number | null;
	readonly group_id: string;
	readonly urgency: string;
	readonly payload_kind: string;
	readonly payload_blob: unknown;
	readonly r2_key: string | null;
	readonly byte_length: number;
	readonly sha256: string;
}

interface ShardRow extends Record<string, unknown> {
	readonly shard_id: string;
	readonly hook_id: string;
	readonly source_revision: number;
	readonly pending_count: number;
	readonly packet_seq: number;
	readonly cutoff_epoch: number;
	readonly accumulator_json: string;
	readonly last_flush_at: number;
	readonly updated_at: number;
}

interface EmailRouteRow extends Record<string, unknown> {
	readonly slug: string;
	readonly account_id: string;
	readonly jurisdiction: string;
	readonly hook_id: string;
	readonly token_digest: string;
	readonly max_body_bytes: number;
	readonly active: number;
}

function makeEventUlid(nowMs: number): EventId {
	return `ev_${encodeUlidAt(nowMs)}` as EventId;
}

function rowToHook(row: HookRow): EventHookRecord {
	return {
		hookId: row.hook_id,
		sourceId: row.source_id,
		targetId: row.target_id,
		hostId: row.host_id,
		provider: row.provider,
		sourceKind: row.source_kind as EventDraft["sourceKind"],
		verificationMode: row.verification_mode === "host" ? "host" : "gateway",
		sourceRevision: row.source_revision,
		tokenDigest: row.token_digest,
		config: JSON.parse(row.config_json) as Readonly<Record<string, unknown>>,
		maxBodyBytes: row.max_body_bytes,
		active: row.active === 1,
	};
}

const RegisterHookInputSchema = Schema.Struct({
	hookId: HookId,
	sourceId: EventSourceId,
	targetId: EventTargetIdSchema,
	hostId: HostId,
	provider: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
	sourceKind: Schema.optionalKey(SourceKindSchema),
	verificationMode: Schema.optionalKey(Schema.Literals(["gateway", "host"])),
	token: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
	maxBodyBytes: Schema.optionalKey(PositiveInt),
});

const decodeRegisterHookInput = Schema.decodeUnknownOption(RegisterHookInputSchema);

export function makeEventIntakeService(
	storage: DurableStoragePort,
	sealedRegistry: SealedRegistryService,
	options: {
		readonly accountId?: string;
		readonly r2?: R2BucketPort;
		readonly ingressRegistry?: EventIngressRegistryService;
	} = {},
): EventIntakeServiceApi {
	const registry = options.ingressRegistry ?? makeEventIngressRegistry();
	const ownerAccountId = options.accountId ?? "account";

	const openHookSecrets = (
		hookId: string,
	): Effect.Effect<Readonly<Record<string, string>>, HubError> =>
		Effect.gen(function* () {
			const opened = yield* sealedRegistry
				.openProviderDeposit({
					accountId: ownerAccountId,
					selector: `event_hook_secret:${hookId}`,
				})
				.pipe(Effect.orElseSucceed(() => undefined));
			if (!opened) return {};
			return yield* Effect.sync(() => {
				try {
					const parsed = JSON.parse(TEXT_DECODER.decode(opened)) as Record<string, unknown>;
					const out: Record<string, string> = {};
					for (const [key, value] of Object.entries(parsed)) {
						if (typeof value === "string" && value.length > 0) {
							out[key] = value;
						}
					}
					return out;
				} catch {
					return {};
				}
			}).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						zeroize(opened);
					}),
				),
			);
		});

	return {
		registerHook(params) {
			return Effect.gen(function* () {
				const parsed = decodeRegisterHookInput(params);
				if (parsed._tag === "None") {
					return yield* Effect.fail(
						hubError(
							"invalid_request",
							400,
							"Invalid event hook fields: hookId, sourceId, targetId, hostId, provider, or token failed schema validation",
						),
					);
				}
				const validated = parsed.value;
				const profileDigest = params.config?.signalProfileDigest;
				if (
					profileDigest !== undefined &&
					(typeof profileDigest !== "string" || !/^[0-9a-f]{64}$/u.test(profileDigest))
				)
					return yield* Effect.fail(
						hubError(
							"invalid_request",
							400,
							"A signal hook requires the digest returned by Home enrollment.",
						),
					);
				if (params.tokenVerified === false) {
					return yield* Effect.fail(
						hubError("forbidden", 403, "Hook token is not signed for this account and hook"),
					);
				}
				const nowMs = yield* Clock.currentTimeMillis;
				const maxBody =
					validated.maxBodyBytes ?? defaultMaxBodyBytesForProvider(validated.provider);
				const sourceKind =
					validated.sourceKind ??
					(validated.provider === "otlp"
						? "otlp"
						: validated.provider === "email"
							? "email"
							: "webhook");
				const mode = validated.verificationMode ?? "gateway";
				const digest = hookTokenDigest(validated.token);
				const { publicConfig, secretConfig } = splitHookConfigSecrets(params.config);
				// invariant(R11): hook signing and OTLP bearer secrets are sealed in SealedRegistry and stripped from event_hooks.config_json
				if (Object.keys(secretConfig).length > 0) {
					const plaintext = toOwnedBytes(TEXT_ENCODER.encode(JSON.stringify(secretConfig)));
					yield* sealedRegistry
						.sealProviderDeposit({
							accountId: ownerAccountId,
							selector: `event_hook_secret:${validated.hookId}`,
							actorId: ownerAccountId,
							plaintext,
						})
						.pipe(
							Effect.ensuring(
								Effect.sync(() => {
									zeroize(plaintext);
								}),
							),
						);
				} else {
					yield* sealedRegistry
						.deleteEntry("provider_deposit", `event_hook_secret:${validated.hookId}`)
						.pipe(Effect.ignore);
				}
				return yield* runTx(storage, () => {
					const existing = queryOne<{ source_revision: number }>(
						storage.sql,
						`SELECT source_revision FROM event_hooks WHERE hook_id = ?`,
						validated.hookId,
					);
					const nextRev = (existing?.source_revision ?? 0) + 1;
					execRun(
						storage.sql,
						`INSERT OR REPLACE INTO event_hooks (
							hook_id, source_id, target_id, host_id, provider, source_kind, verification_mode,
							source_revision, token_digest, config_json, max_body_bytes, active, created_at, updated_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
						validated.hookId,
						validated.sourceId,
						validated.targetId,
						validated.hostId,
						validated.provider,
						sourceKind,
						mode,
						nextRev,
						digest,
						JSON.stringify(publicConfig),
						maxBody,
						nowMs,
						nowMs,
					);
					const row = queryOne<HookRow>(
						storage.sql,
						`SELECT * FROM event_hooks WHERE hook_id = ?`,
						validated.hookId,
					);
					if (!row) throw hubError("storage_error", 500, "Failed to persist event hook");
					return rowToHook(row);
				});
			});
		},

		getHook(hookId) {
			return runTx(storage, () => {
				const row = queryOne<HookRow>(
					storage.sql,
					`SELECT * FROM event_hooks WHERE hook_id = ?`,
					hookId,
				);
				return row ? rowToHook(row) : undefined;
			});
		},

		getHookByTokenDigest(tokenDigest) {
			return runTx(storage, () => {
				const row = queryOne<HookRow>(
					storage.sql,
					`SELECT * FROM event_hooks WHERE token_digest = ? AND active = 1`,
					tokenDigest,
				);
				return row ? rowToHook(row) : undefined;
			});
		},

		deleteHook(hookId) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const deleted = yield* runTx(storage, () => {
					const row = queryOne<{ hook_id: string; token_digest: string }>(
						storage.sql,
						`SELECT hook_id, token_digest FROM event_hooks WHERE hook_id = ? AND active = 1`,
						hookId,
					);
					if (!row) return undefined;
					execRun(
						storage.sql,
						`UPDATE event_hooks SET active = 0, updated_at = ? WHERE hook_id = ?`,
						nowMs,
						hookId,
					);
					return { hookId: row.hook_id, tokenDigest: row.token_digest };
				});
				if (deleted) {
					yield* sealedRegistry
						.deleteEntry("provider_deposit", `event_hook_secret:${hookId}`)
						.pipe(Effect.ignore);
				}
				return deleted;
			});
		},

		openHookSecrets,

		verifyOtlpBearer(params) {
			return Effect.gen(function* () {
				const sealedSecrets = yield* openHookSecrets(params.hook.hookId);
				const expectedSecretStr =
					sealedSecrets.secret ??
					sealedSecrets.bearerToken ??
					(typeof params.hook.config.secret === "string" && params.hook.config.secret.length > 0
						? params.hook.config.secret
						: typeof params.hook.config.bearerToken === "string" &&
								params.hook.config.bearerToken.length > 0
							? params.hook.config.bearerToken
							: undefined);
				if (!expectedSecretStr) {
					return false;
				}
				const secretBytes = toOwnedBytes(TEXT_ENCODER.encode(expectedSecretStr));
				return yield* Effect.gen(function* () {
					const nowMs = yield* Clock.currentTimeMillis;
					const trustedBearer = params.request.headers.get("x-hudson-otlp-bearer");
					const authHeaders = new Headers();
					if (trustedBearer !== null) {
						authHeaders.set("authorization", `Bearer ${trustedBearer}`);
					} else {
						const rawAuth = params.request.headers.get("authorization");
						if (rawAuth !== null) {
							authHeaders.set("authorization", rawAuth);
						}
					}
					const syntheticReq = new Request(params.request.url, {
						method: params.request.method,
						headers: authHeaders,
					});
					const req = ingressRequest(syntheticReq, new Uint8Array(0), nowMs);
					return yield* Effect.tryPromise({
						try: () =>
							otlp.verify(
								req,
								{ secret: secretBytes, config: params.hook.config },
								new AbortController().signal,
							),
						catch: () => hubError("unauthorized", 401, "OTLP bearer verification failed"),
					});
				}).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							zeroize(secretBytes);
						}),
					),
				);
			});
		},

		receiveWebhook(params) {
			// invariant(R11): provider secret buffers are zeroed immediately after verification via Effect.ensuring
			const clonedCreds: VerifiedSource[] = params.credentials.map((cred) => ({
				...cred,
				secret: toOwnedBytes(cred.secret),
			}));

			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const hook = yield* runTx(storage, () => {
					const row = queryOne<HookRow>(
						storage.sql,
						`SELECT * FROM event_hooks WHERE hook_id = ? AND active = 1`,
						params.hookId,
					);
					return row ? rowToHook(row) : undefined;
				});
				if (!hook) {
					return yield* Effect.fail(hubError("not_found", 404, "Event hook not found"));
				}
				const suppliedDigest = hookTokenDigest(params.token);
				if (
					!constantTimeEqual(
						TEXT_ENCODER.encode(hook.tokenDigest),
						TEXT_ENCODER.encode(suppliedDigest),
					)
				) {
					return { disposition: "unauthorized", status: 401 } as const;
				}
				if (params.rawBody.byteLength > hook.maxBodyBytes) {
					return { disposition: "payload_too_large", status: 413 } as const;
				}

				const rawOwned = toOwnedBytes(params.rawBody);
				let stagedR2Key: string | undefined;
				if (
					hook.provider === "github" &&
					rawOwned.byteLength > R11_GITHUB_STAGE_THRESHOLD_BYTES &&
					options.r2
				) {
					const stagingId = `stg_${base64UrlEncode(randomBytes(12))}`;
					const expiresAt = nowMs + 900_000;
					const sealedStage = yield* sealedRegistry.sealStagingPayload({
						accountId: params.accountId,
						hookId: hook.hookId,
						stagingId,
						plaintext: rawOwned,
						expiresAt,
					});
					stagedR2Key = `staging/${params.accountId}/${hook.hookId}/${stagingId}`;
					const r2 = options.r2;
					yield* Effect.tryPromise({
						try: () =>
							r2.put(stagedR2Key as string, sealedStage, {
								customMetadata: {
									expiresAt: String(expiresAt),
									hookId: hook.hookId,
								},
							}),
						catch: (error) =>
							hubError(
								"storage_error",
								503,
								error instanceof Error ? error.message : String(error),
							),
					});
				}

				if (hook.verificationMode === "host") {
					const eventId = makeEventUlid(nowMs);
					// invariant(AD-31): host-verified webhooks seal the complete forwarded HTTP request (method, url, signature headers, raw body, receivedAt) inside an unverified EventDraft
					const forwardedBytes = encodeForwardedRequest(params.request, rawOwned, nowMs);
					const sealedBytes = yield* sealInboundPayloadEffect({
						recipientPublicKey: params.recipientPublicKey,
						context: {
							accountId: params.accountId,
							sourceId: hook.sourceId,
						},
						epoch: params.placementEpoch ?? 1,
						body: forwardedBytes,
					}).pipe(Effect.mapError((error) => hubError("crypto_error", 500, error.message)));
					const sealedDigestHex = hexEncode(sha256(sealedBytes));
					let r2Key: string | null = null;
					let payloadKind: "sealed_inline" | "r2_offload" = "sealed_inline";
					let draftPayload: EventDraft["payload"] = { sealed: sealedBytes };
					if (sealedBytes.byteLength > R11_OFFLOAD_THRESHOLD_BYTES && options.r2) {
						r2Key = `events/${params.accountId}/${eventId}`;
						const r2 = options.r2;
						yield* Effect.tryPromise({
							try: () => r2.put(r2Key as string, sealedBytes),
							catch: (error) =>
								hubError(
									"storage_error",
									503,
									error instanceof Error ? error.message : String(error),
								),
						});
						payloadKind = "r2_offload";
						draftPayload = { r2Key, sha256: sealedDigestHex };
					}
					const hostVerifyDraft: EventDraft = {
						eventId,
						targetId: hook.targetId as DraftContext["targetId"],
						sourceId: hook.sourceId as EventSourceId,
						sourceKind: hook.sourceKind,
						provider: hook.provider,
						type: "webhook.forwarded",
						externalId: eventId,
						fingerprint: `host-verify:${hook.hookId}:${eventId}`,
						severity: 2,
						urgency: "routine",
						title: `Host-verified ${hook.provider} webhook`,
						typed: {
							...signalProfile(hook.config),
							verificationMode: "host",
							hookId: hook.hookId,
							payloadSha256: sealedDigestHex,
						},
						occurredAt: nowMs,
						receivedAt: nowMs,
						provenance: "token_only",
						payload: draftPayload,
					};
					const encodedDraft = encodeCbor(hostVerifyDraft);
					const draftDigestHex = hexEncode(sha256(encodedDraft));
					yield* runTx(storage, () => {
						execRun(
							storage.sql,
							`INSERT INTO event_queue (
								event_id, hook_id, source_id, target_id, host_id, thread_id, placement_epoch,
								group_id, urgency, payload_kind, payload_blob, r2_key, byte_length, sha256,
								state, offered_conn, created_at, expires_at
							) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'routine', ?, ?, ?, ?, ?, 'queued', NULL, ?, ?)`,
							eventId,
							hook.hookId,
							hook.sourceId,
							hook.targetId,
							hook.hostId,
							params.threadId ?? null,
							params.placementEpoch ?? null,
							`eg_${base64UrlEncode(sha256(TEXT_ENCODER.encode(hook.sourceId))).slice(0, 26)}`,
							payloadKind,
							toSqlBlob(encodedDraft),
							r2Key,
							encodedDraft.byteLength,
							draftDigestHex,
							nowMs,
							nowMs + HOOK_DEDUP_TTL_MS,
						);
					});
					return {
						disposition: "accepted" as const,
						status: 202,
						eventIds: [eventId],
						...(stagedR2Key !== undefined ? { stagedR2Key } : {}),
						...(r2Key !== null ? { offloadedR2Keys: [r2Key] } : {}),
					};
				}

				const offloadedR2Keys: string[] = [];
				const req = ingressRequest(params.request, rawOwned, nowMs);
				const context: DraftContext = {
					targetId: hook.targetId as DraftContext["targetId"],
					sourceId: hook.sourceId as EventSourceId,
					sourceKind: hook.sourceKind,
					provenance: hook.provider === "token" ? "token_only" : "signed",
					newEventId: () => makeEventUlid(nowMs),
					async payload(bytes) {
						const packed = await Effect.runPromise(
							sealInboundPayloadEffect({
								recipientPublicKey: params.recipientPublicKey,
								context: {
									accountId: params.accountId,
									sourceId: hook.sourceId,
								},
								epoch: params.placementEpoch ?? 1,
								body: bytes,
							}),
						);
						if (packed.byteLength > R11_OFFLOAD_THRESHOLD_BYTES && options.r2) {
							const key = `events/${params.accountId}/${hook.hookId}/${base64UrlEncode(randomBytes(12))}`;
							const packedSha = hexEncode(sha256(packed));
							await options.r2.put(key, packed);
							offloadedR2Keys.push(key);
							return { r2Key: key, sha256: packedSha };
						}
						return { sealed: packed };
					},
				};

				const outcome = yield* registry.handleRequest({
					provider: hook.provider,
					request: req,
					credentials: clonedCreds,
					context,
					maxBodyBytes: hook.maxBodyBytes,
					...(params.signal !== undefined ? { signal: params.signal } : {}),
					isDuplicate: (identity) =>
						runTx(storage, () => {
							const existing = queryOne<{ delivery_id: string }>(
								storage.sql,
								`SELECT delivery_id FROM event_deliveries
								 WHERE hook_id = ? AND delivery_id = ? AND expires_at > ?`,
								hook.hookId,
								identity.deliveryId,
								nowMs,
							);
							return existing !== undefined;
						}).pipe(Effect.orElseSucceed(() => false)),
				});

				if (outcome.kind === "handshake") {
					return {
						disposition: "handshake" as const,
						status: outcome.response.status,
						response: outcome.response,
					};
				}
				if (outcome.kind === "unauthorized") {
					return { disposition: "unauthorized" as const, status: 401 };
				}
				if (outcome.kind === "payload_too_large") {
					return { disposition: "payload_too_large" as const, status: 413 };
				}
				if (outcome.kind === "duplicate") {
					return {
						disposition: "duplicate" as const,
						status: outcome.status,
						deliveryId: outcome.deliveryId,
					};
				}
				if (outcome.kind !== "accepted") {
					return { disposition: "malformed" as const, status: outcome.status };
				}

				const deliveryId =
					outcome.delivery.identity?.deliveryId ??
					`dlv_${base64UrlEncode(sha256(rawOwned)).slice(0, 24)}`;
				const receiptId = `rcpt_${base64UrlEncode(randomBytes(12))}`;
				const eventIds: string[] = [];

				yield* runTx(storage, () => {
					const currentHook = queryOne<{ source_revision: number; active: number }>(
						storage.sql,
						`SELECT source_revision, active FROM event_hooks WHERE hook_id = ?`,
						hook.hookId,
					);
					if (currentHook?.active !== 1 || currentHook.source_revision !== hook.sourceRevision) {
						throw hubError("conflict", 409, "Hook source revision changed during intake");
					}
					execRun(
						storage.sql,
						`INSERT OR IGNORE INTO event_deliveries
							(hook_id, delivery_id, receipt_id, source_revision, status, received_at, expires_at)
						 VALUES (?, ?, ?, ?, 'accepted', ?, ?)`,
						hook.hookId,
						deliveryId,
						receiptId,
						hook.sourceRevision,
						nowMs,
						nowMs + HOOK_DEDUP_TTL_MS,
					);
					for (const parsed of outcome.delivery.drafts) {
						const draft = { ...parsed, typed: { ...parsed.typed, ...signalProfile(hook.config) } };
						eventIds.push(draft.eventId);
						const encodedDraft = encodeCbor(draft);
						const isR2 = typeof draft.payload.r2Key === "string";
						const payloadKind = isR2 ? "r2_offload" : "sealed_inline";
						const r2Key = draft.payload.r2Key ?? null;
						const byteLen = encodedDraft.byteLength;
						const digestHex = hexEncode(sha256(encodedDraft));
						const groupId = `eg_${base64UrlEncode(sha256(TEXT_ENCODER.encode(draft.fingerprint))).slice(0, 26)}`;
						execRun(
							storage.sql,
							`INSERT INTO event_queue (
								event_id, hook_id, source_id, target_id, host_id, thread_id, placement_epoch,
								group_id, urgency, payload_kind, payload_blob, r2_key, byte_length, sha256,
								state, offered_conn, created_at, expires_at
							) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, ?, ?)`,
							draft.eventId,
							hook.hookId,
							hook.sourceId,
							hook.targetId,
							hook.hostId,
							params.threadId ?? null,
							params.placementEpoch ?? null,
							groupId,
							draft.urgency,
							payloadKind,
							toSqlBlob(encodedDraft),
							r2Key,
							byteLen,
							digestHex,
							nowMs,
							nowMs + HOOK_DEDUP_TTL_MS,
						);
						if (draft.provenance === "signed" && hook.provider !== "token")
							execRun(
								storage.sql,
								"INSERT INTO event_verified_offers VALUES(?,?)",
								draft.eventId,
								digestHex,
							);
					}
				});

				return {
					disposition: "accepted" as const,
					status: outcome.status,
					deliveryId,
					eventIds,
					...(stagedR2Key !== undefined ? { stagedR2Key } : {}),
					...(offloadedR2Keys.length > 0 ? { offloadedR2Keys } : {}),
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
		},

		ingestEmail(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const { hook } = params;
				if (params.rawMime.byteLength > hook.maxBodyBytes) {
					return yield* Effect.fail(
						hubError("payload_too_large", 413, "Email body exceeds maximum size"),
					);
				}
				const signal = params.signal ?? new AbortController().signal;
				const rawOwned = toOwnedBytes(params.rawMime);
				const routingReq = emailRoutingRequest(params.envelope, rawOwned, nowMs);
				const verifiedAuth: VerifiedSource = {
					secret: new Uint8Array(0),
					config: hook.config,
				};
				const identity = yield* Effect.tryPromise({
					try: () => email.identity(routingReq, verifiedAuth, signal),
					catch: (error) => {
						if (error instanceof HubError) return error;
						if (error instanceof EventIngressError) {
							return hubError(
								error.code === "payload_too_large" ? "payload_too_large" : "invalid_request",
								error.status,
								error.message,
							);
						}
						return hubError(
							"invalid_request",
							400,
							error instanceof Error ? error.message : String(error),
						);
					},
				});
				const deliveryKeys = [identity.deliveryId, ...(identity.extraKeys ?? [])];
				const isDup = yield* runTx(storage, () => {
					for (const key of deliveryKeys) {
						const existing = queryOne<{ delivery_id: string }>(
							storage.sql,
							`SELECT delivery_id FROM event_deliveries
							 WHERE hook_id = ? AND delivery_id = ? AND expires_at > ?`,
							hook.hookId,
							key,
							nowMs,
						);
						if (existing !== undefined) return true;
					}
					return false;
				});
				if (isDup) {
					return { duplicate: true, deliveryId: identity.deliveryId, eventIds: [] };
				}

				const offloadedR2Keys: string[] = [];
				const context: DraftContext = {
					targetId: hook.targetId as DraftContext["targetId"],
					sourceId: hook.sourceId as EventSourceId,
					sourceKind: "email",
					provenance: "signed",
					newEventId: () => makeEventUlid(nowMs),
					async payload(bytes) {
						const packed = await Effect.runPromise(
							sealInboundPayloadEffect({
								recipientPublicKey: params.recipientPublicKey,
								context: {
									accountId: params.accountId,
									sourceId: hook.sourceId,
								},
								epoch: params.placementEpoch ?? 1,
								body: bytes,
							}),
						);
						if (packed.byteLength > R11_OFFLOAD_THRESHOLD_BYTES && options.r2) {
							const key = `events/${params.accountId}/${hook.hookId}/${base64UrlEncode(randomBytes(12))}`;
							const packedSha = hexEncode(sha256(packed));
							await options.r2.put(key, packed);
							offloadedR2Keys.push(key);
							return { r2Key: key, sha256: packedSha };
						}
						return { sealed: packed };
					},
				};

				const drafts = yield* Effect.tryPromise({
					try: () => normaliseDelivery(email, routingReq, verifiedAuth, context, signal),
					catch: (error) => {
						if (error instanceof HubError) return error;
						if (error instanceof EventIngressError) {
							return hubError(
								error.code === "payload_too_large" ? "payload_too_large" : "invalid_request",
								error.status,
								error.message,
							);
						}
						return hubError(
							"invalid_request",
							400,
							error instanceof Error ? error.message : String(error),
						);
					},
				});

				const receiptId = `rcpt_${base64UrlEncode(randomBytes(12))}`;
				const eventIds: string[] = [];
				yield* runTx(storage, () => {
					const currentHook = queryOne<{ source_revision: number; active: number }>(
						storage.sql,
						`SELECT source_revision, active FROM event_hooks WHERE hook_id = ?`,
						hook.hookId,
					);
					if (currentHook?.active !== 1 || currentHook.source_revision !== hook.sourceRevision) {
						throw hubError("conflict", 409, "Hook source revision changed during intake");
					}
					for (const key of deliveryKeys) {
						execRun(
							storage.sql,
							`INSERT OR IGNORE INTO event_deliveries
								(hook_id, delivery_id, receipt_id, source_revision, status, received_at, expires_at)
							 VALUES (?, ?, ?, ?, 'accepted', ?, ?)`,
							hook.hookId,
							key,
							receiptId,
							hook.sourceRevision,
							nowMs,
							nowMs + HOOK_DEDUP_TTL_MS,
						);
					}
					for (const draft of drafts) {
						eventIds.push(draft.eventId);
						const encodedDraft = encodeCbor(draft);
						const isR2 = typeof draft.payload.r2Key === "string";
						const payloadKind = isR2 ? "r2_offload" : "sealed_inline";
						const r2Key = isR2 ? draft.payload.r2Key : null;
						const byteLen = encodedDraft.byteLength;
						const digestHex = hexEncode(sha256(encodedDraft));
						const groupId = `eg_${base64UrlEncode(sha256(TEXT_ENCODER.encode(draft.fingerprint))).slice(0, 26)}`;
						execRun(
							storage.sql,
							`INSERT INTO event_queue (
								event_id, hook_id, source_id, target_id, host_id, thread_id, placement_epoch,
								group_id, urgency, payload_kind, payload_blob, r2_key, byte_length, sha256,
								state, offered_conn, next_attempt_at, attempt_count, created_at, expires_at
							) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, 0, 0, ?, ?)`,
							draft.eventId,
							hook.hookId,
							hook.sourceId,
							hook.targetId,
							hook.hostId,
							params.threadId ?? null,
							params.placementEpoch ?? null,
							groupId,
							draft.urgency,
							payloadKind,
							toSqlBlob(encodedDraft),
							r2Key,
							byteLen,
							digestHex,
							nowMs,
							nowMs + HOOK_DEDUP_TTL_MS,
						);
					}
				});

				return {
					duplicate: false,
					deliveryId: identity.deliveryId,
					eventIds,
					...(offloadedR2Keys.length > 0 ? { offloadedR2Keys } : {}),
				};
			});
		},

		ingestOtlp(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const { hook } = params;
				if (params.rawBody.byteLength > hook.maxBodyBytes) {
					return yield* Effect.fail(hubError("payload_too_large", 413, "OTLP body exceeds limit"));
				}
				const abortSignal = params.abortSignal ?? new AbortController().signal;
				const rawOwned = toOwnedBytes(params.rawBody);
				const reqUrl = new URL(params.request.url);
				if (!reqUrl.pathname.endsWith("/v1/logs") && !reqUrl.pathname.endsWith("/v1/traces")) {
					reqUrl.pathname = `${reqUrl.pathname.replace(/\/+$/u, "")}/v1/${params.signal}`;
				}
				const syntheticReq = new Request(reqUrl.href, {
					method: params.request.method,
					headers: params.request.headers,
				});
				const req = ingressRequest(syntheticReq, rawOwned, nowMs);
				const verifiedAuth: VerifiedSource = {
					secret: new Uint8Array(0),
					config: {
						...hook.config,
						max_body: hook.maxBodyBytes,
					},
				};
				const offloadedR2Keys: string[] = [];
				const context: DraftContext = {
					targetId: hook.targetId as DraftContext["targetId"],
					sourceId: hook.sourceId as EventSourceId,
					sourceKind: "otlp",
					provenance: "signed",
					newEventId: () => makeEventUlid(nowMs),
					async payload(bytes) {
						if (!params.recipientPublicKey) {
							throw hubError("unavailable", 503, "Target host noise enrollment not found");
						}
						const packed = await Effect.runPromise(
							sealInboundPayloadEffect({
								recipientPublicKey: params.recipientPublicKey,
								context: {
									accountId: params.accountId,
									sourceId: hook.sourceId,
								},
								epoch: params.placementEpoch ?? 1,
								body: bytes,
							}),
						);
						if (packed.byteLength > R11_OFFLOAD_THRESHOLD_BYTES && options.r2) {
							const key = `events/${params.accountId}/${hook.hookId}/${base64UrlEncode(randomBytes(12))}`;
							const packedSha = hexEncode(sha256(packed));
							await options.r2.put(key, packed);
							offloadedR2Keys.push(key);
							return { r2Key: key, sha256: packedSha };
						}
						return { sealed: packed };
					},
				};

				const drafts = yield* Effect.tryPromise({
					try: () => normaliseDelivery(otlp, req, verifiedAuth, context, abortSignal),
					catch: (error) => {
						if (error instanceof HubError) return error;
						if (error instanceof EventIngressError) {
							return hubError(
								error.code === "payload_too_large" ? "payload_too_large" : "invalid_request",
								error.status,
								error.message,
							);
						}
						return hubError(
							"invalid_request",
							400,
							error instanceof Error ? error.message : String(error),
						);
					},
				});

				const eventIds: string[] = [];
				if (drafts.length > 0) {
					yield* runTx(storage, () => {
						const currentHook = queryOne<{ source_revision: number; active: number }>(
							storage.sql,
							`SELECT source_revision, active FROM event_hooks WHERE hook_id = ?`,
							hook.hookId,
						);
						if (currentHook?.active !== 1 || currentHook.source_revision !== hook.sourceRevision) {
							throw hubError("conflict", 409, "Hook source revision changed during intake");
						}
						for (const draft of drafts) {
							eventIds.push(draft.eventId);
							const encodedDraft = encodeCbor(draft);
							const isR2 = typeof draft.payload.r2Key === "string";
							const payloadKind = isR2 ? "r2_offload" : "sealed_inline";
							const r2Key = isR2 ? draft.payload.r2Key : null;
							const byteLen = encodedDraft.byteLength;
							const digestHex = hexEncode(sha256(encodedDraft));
							const groupId = `eg_${base64UrlEncode(sha256(TEXT_ENCODER.encode(draft.fingerprint))).slice(0, 26)}`;
							execRun(
								storage.sql,
								`INSERT INTO event_queue (
									event_id, hook_id, source_id, target_id, host_id, thread_id, placement_epoch,
									group_id, urgency, payload_kind, payload_blob, r2_key, byte_length, sha256,
									state, offered_conn, next_attempt_at, attempt_count, created_at, expires_at
								) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, 0, 0, ?, ?)`,
								draft.eventId,
								hook.hookId,
								hook.sourceId,
								hook.targetId,
								hook.hostId,
								params.threadId ?? null,
								params.placementEpoch ?? null,
								groupId,
								draft.urgency,
								payloadKind,
								toSqlBlob(encodedDraft),
								r2Key,
								byteLen,
								digestHex,
								nowMs,
								nowMs + HOOK_DEDUP_TTL_MS,
							);
						}
					});
				}

				return {
					eventIds,
					...(offloadedR2Keys.length > 0 ? { offloadedR2Keys } : {}),
				};
			});
		},
	};
}

export function makeIngestShardService(storage: DurableStoragePort): IngestShardServiceApi {
	return {
		foldDelivery(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					const row = queryOne<ShardRow>(
						storage.sql,
						`SELECT * FROM shard_state WHERE shard_id = ?`,
						params.shardId,
					);
					type GroupAcc = Record<
						string,
						{ count: number; latestAt: number; urgency: string; sampleTitle: string }
					>;
					const acc: GroupAcc = row ? (JSON.parse(row.accumulator_json) as GroupAcc) : {};
					const prevGroup = acc[params.groupId];
					acc[params.groupId] = {
						count: (prevGroup?.count ?? 0) + 1,
						latestAt: nowMs,
						urgency:
							prevGroup?.urgency === "immediate" || params.urgency === "immediate"
								? "immediate"
								: params.urgency,
						sampleTitle: params.title.slice(0, 120),
					};
					const nextPending = (row?.pending_count ?? 0) + 1;
					const packetSeq = row?.packet_seq ?? 0;
					const lastFlushAt = row?.last_flush_at ?? nowMs;
					const cutoffEpoch = params.cutoffEpoch ?? row?.cutoff_epoch ?? 0;
					execRun(
						storage.sql,
						`INSERT OR REPLACE INTO shard_state (
							shard_id, hook_id, source_revision, pending_count, packet_seq,
							cutoff_epoch, accumulator_json, last_flush_at, updated_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
						params.shardId,
						params.hookId,
						params.sourceRevision,
						nextPending,
						packetSeq,
						cutoffEpoch,
						JSON.stringify(acc),
						lastFlushAt,
						nowMs,
					);
					// invariant(UJ-14): a 10,000-event flood folds into one pending shard accumulator and triggers a bounded single wake
					const wakeRequired = (row?.pending_count ?? 0) === 0;
					return { pendingCount: nextPending, wakeRequired };
				});
			});
		},

		flushPacket(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					const row = queryOne<ShardRow>(
						storage.sql,
						`SELECT * FROM shard_state WHERE shard_id = ? AND hook_id = ?`,
						params.shardId,
						params.hookId,
					);
					if (!row || row.pending_count === 0) return undefined;
					const groupSummaries = JSON.parse(row.accumulator_json) as Readonly<
						Record<
							string,
							{
								readonly count: number;
								readonly latestAt: number;
								readonly urgency: string;
								readonly sampleTitle: string;
							}
						>
					>;
					const nextSeq = row.packet_seq + 1;
					const receiptKey = `pkt:${params.shardId}:${nextSeq}`;
					const packetBody = {
						shardId: params.shardId,
						hookId: params.hookId,
						packetSeq: nextSeq,
						sourceRevision: row.source_revision,
						eventCount: row.pending_count,
						groupSummaries,
					};
					const cborBytes = toOwnedBytes(encodeCbor(packetBody));
					execRun(
						storage.sql,
						`UPDATE shard_state
						 SET pending_count = 0, packet_seq = ?, accumulator_json = '{}',
						     last_flush_at = ?, updated_at = ?
						 WHERE shard_id = ?`,
						nextSeq,
						nowMs,
						nowMs,
						params.shardId,
					);
					return {
						...packetBody,
						cborBytes,
						receiptKey,
					};
				});
			});
		},

		recordPacketReceipt(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					const existing = queryOne<{ delivery_id: string }>(
						storage.sql,
						`SELECT delivery_id FROM event_deliveries WHERE hook_id = ? AND delivery_id = ?`,
						params.hookId,
						params.receiptKey,
					);
					if (existing) return { duplicate: true };
					execRun(
						storage.sql,
						`INSERT INTO event_deliveries
							(hook_id, delivery_id, receipt_id, source_revision, status, received_at, expires_at)
						 VALUES (?, ?, ?, ?, 'packet_accepted', ?, ?)`,
						params.hookId,
						params.receiptKey,
						params.receiptKey,
						params.sourceRevision,
						nowMs,
						nowMs + HOOK_DEDUP_TTL_MS,
					);
					return { duplicate: false };
				});
			});
		},
	};
}

export function makeEventQueueService(
	storage: DurableStoragePort,
	options: {
		readonly r2?: R2BucketPort;
		readonly onPendingR2Deletes?: () => Effect.Effect<void>;
	} = {},
): EventQueueServiceApi {
	const nextPendingR2DeleteDueAt = (): number | undefined => {
		const row = queryOne<{ next_due: number | null }>(
			storage.sql,
			`SELECT MIN(next_attempt_at) AS next_due FROM pending_r2_deletes`,
		);
		return typeof row?.next_due === "number" ? row.next_due : undefined;
	};
	const enqueuePendingR2DeletesSync = (keys: readonly string[], nowMs: number): void => {
		for (const key of keys) {
			execRun(
				storage.sql,
				`INSERT OR IGNORE INTO pending_r2_deletes (r2_key, attempts, next_attempt_at, created_at)
				 VALUES (?, 0, ?, ?)`,
				key,
				nowMs,
				nowMs,
			);
		}
	};

	const drainPendingR2Deletes = (): Effect.Effect<
		{ readonly deleted: number; readonly remaining: number },
		HubError
	> =>
		Effect.gen(function* () {
			const r2 = options.r2;
			if (!r2) {
				const remaining = yield* runTx(storage, () => {
					const row = queryOne<{ c: number }>(
						storage.sql,
						`SELECT COUNT(*) AS c FROM pending_r2_deletes`,
					);
					return row?.c ?? 0;
				});
				return { deleted: 0, remaining };
			}
			const nowMs = yield* Clock.currentTimeMillis;
			const dueRows = yield* runTx(storage, () =>
				queryAll<{ r2_key: string; attempts: number }>(
					storage.sql,
					`SELECT r2_key, attempts FROM pending_r2_deletes
					 WHERE next_attempt_at <= ?
					 ORDER BY next_attempt_at ASC, created_at ASC
					 LIMIT 64`,
					nowMs,
				),
			);
			let deleted = 0;
			// invariant(P2-1): keep R2 cleanup keys in durable pending_r2_deletes until r2.delete actually succeeds so transient R2 failures retry with backoff instead of permanently orphaning objects.
			for (const row of dueRows) {
				const outcome = yield* Effect.tryPromise({
					try: () => r2.delete(row.r2_key),
					catch: (error) => error,
				}).pipe(Effect.result);
				if (outcome._tag === "Success") {
					yield* runTx(storage, () => {
						execRun(storage.sql, `DELETE FROM pending_r2_deletes WHERE r2_key = ?`, row.r2_key);
					});
					deleted += 1;
				} else {
					const nextAttempts = row.attempts + 1;
					const backoffMs = Math.min(300_000, 1_000 * 2 ** Math.min(8, nextAttempts - 1));
					yield* runTx(storage, () => {
						execRun(
							storage.sql,
							`UPDATE pending_r2_deletes SET attempts = ?, next_attempt_at = ? WHERE r2_key = ?`,
							nextAttempts,
							nowMs + backoffMs,
							row.r2_key,
						);
					});
				}
			}
			const remaining = yield* runTx(storage, () => {
				const row = queryOne<{ c: number }>(
					storage.sql,
					`SELECT COUNT(*) AS c FROM pending_r2_deletes`,
				);
				return row?.c ?? 0;
			});
			if (remaining > 0 && options.onPendingR2Deletes) {
				yield* options.onPendingR2Deletes().pipe(Effect.ignore);
			}
			return { deleted, remaining };
		});

	const deleteOffloadedKeys = (): Effect.Effect<void> =>
		drainPendingR2Deletes().pipe(Effect.asVoid, Effect.ignore);

	const rowToOffer = (row: EventQueueRow): QueuedEventOffer => ({
		...(typeof row.verified_digest === "string" ? { verifiedDigest: row.verified_digest } : {}),
		eventId: row.event_id,
		hookId: row.hook_id,
		sourceId: row.source_id,
		targetId: row.target_id,
		hostId: row.host_id,
		...(row.thread_id !== null ? { threadId: row.thread_id } : {}),
		...(row.placement_epoch !== null ? { placementEpoch: row.placement_epoch } : {}),
		groupId: row.group_id,
		urgency: row.urgency,
		payloadKind: row.payload_kind as QueuedEventOffer["payloadKind"],
		...(row.payload_blob !== null ? { payloadBlob: fromSqlBlob(row.payload_blob) } : {}),
		...(row.r2_key !== null ? { r2Key: row.r2_key } : {}),
		byteLength: row.byte_length,
		sha256: row.sha256,
	});

	return {
		offerForHost(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const connId = params.connId ?? "http";
				const maxCount = Math.min(
					params.maxCount ?? hubLimits.maxEventCount,
					hubLimits.maxEventCount,
				);
				const maxBytes = Math.min(
					params.maxBytes ?? hubLimits.maxEventOffer,
					hubLimits.maxEventOffer,
				);
				return yield* runTx(storage, () => {
					// invariant(AD-31): filter out backed-off events and order by next_attempt_at so transient failures never head-of-line block healthy hooks
					const rows = queryAll<EventQueueRow>(
						storage.sql,
						`SELECT *, (SELECT digest FROM event_verified_offers v WHERE v.event_id=event_queue.event_id) AS verified_digest FROM event_queue
						 WHERE host_id = ? AND state IN ('queued', 'offered') AND expires_at > ? AND next_attempt_at <= ?
						 ORDER BY next_attempt_at ASC, created_at ASC
						 LIMIT ?`,
						params.hostId,
						nowMs,
						nowMs,
						maxCount,
					);
					const offers: QueuedEventOffer[] = [];
					let budget = 0;
					for (const row of rows) {
						if (offers.length > 0 && budget + row.byte_length > maxBytes) break;
						budget += row.byte_length;
						execRun(
							storage.sql,
							`UPDATE event_queue SET state = 'offered', offered_conn = ? WHERE event_id = ?`,
							connId,
							row.event_id,
						);
						offers.push(rowToOffer(row));
					}
					return offers;
				});
			});
		},

		getOfferForHost(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					const row = queryOne<EventQueueRow>(
						storage.sql,
						`SELECT *, (SELECT digest FROM event_verified_offers v WHERE v.event_id=event_queue.event_id) AS verified_digest FROM event_queue
						 WHERE event_id = ? AND host_id = ? AND expires_at > ?`,
						params.eventId,
						params.hostId,
						nowMs,
					);
					return row ? rowToOffer(row) : undefined;
				});
			});
		},

		ackEvents(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const { acked } = yield* runTx(storage, () => {
					let count = 0;
					const keys: string[] = [];
					for (const eventId of params.eventIds) {
						if (params.connId !== undefined) {
							const row = queryOne<{ r2_key: string | null }>(
								storage.sql,
								`SELECT r2_key FROM event_queue
								 WHERE event_id = ? AND host_id = ? AND state = 'offered' AND offered_conn = ?`,
								eventId,
								params.hostId,
								params.connId,
							);
							const deleted = execRun(
								storage.sql,
								`DELETE FROM event_queue
								 WHERE event_id = ? AND host_id = ? AND state = 'offered' AND offered_conn = ?`,
								eventId,
								params.hostId,
								params.connId,
							);
							if (deleted > 0) {
								count += deleted;
								if (row?.r2_key) keys.push(row.r2_key);
							}
						} else {
							const row = queryOne<{ r2_key: string | null }>(
								storage.sql,
								`SELECT r2_key FROM event_queue
								 WHERE event_id = ? AND host_id = ? AND state = 'offered'`,
								eventId,
								params.hostId,
							);
							const deleted = execRun(
								storage.sql,
								`DELETE FROM event_queue
								 WHERE event_id = ? AND host_id = ? AND state = 'offered'`,
								eventId,
								params.hostId,
							);
							if (deleted > 0) {
								count += deleted;
								if (row?.r2_key) keys.push(row.r2_key);
							}
						}
					}
					if (keys.length > 0) {
						enqueuePendingR2DeletesSync(keys, nowMs);
					}
					return { acked: count };
				});
				yield* deleteOffloadedKeys();
				return acked;
			});
		},

		nackEvents(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const { requeuedCount, droppedCount } = yield* runTx(storage, () => {
					let requeued = 0;
					let dropped = 0;
					const keys: string[] = [];
					for (const item of params.items) {
						const row = queryOne<{ attempt_count: number; r2_key: string | null }>(
							storage.sql,
							`SELECT attempt_count, r2_key FROM event_queue
							 WHERE event_id = ? AND host_id = ?`,
							item.eventId,
							params.hostId,
						);
						if (!row) continue;
						if (item.permanent === true) {
							const deleted = execRun(
								storage.sql,
								`DELETE FROM event_queue WHERE event_id = ? AND host_id = ?`,
								item.eventId,
								params.hostId,
							);
							if (deleted > 0) {
								dropped += deleted;
								if (row.r2_key) keys.push(row.r2_key);
							}
						} else {
							const nextAttempt = row.attempt_count + 1;
							const requestedDelay =
								typeof item.retryAfterMs === "number" &&
								Number.isFinite(item.retryAfterMs) &&
								item.retryAfterMs >= 0
									? Math.floor(item.retryAfterMs)
									: undefined;
							const delay = Math.min(
								300_000,
								requestedDelay ?? Math.min(300_000, 1000 * 2 ** Math.min(nextAttempt, 8)),
							);
							const updated = execRun(
								storage.sql,
								`UPDATE event_queue
								 SET state = 'queued', offered_conn = NULL, attempt_count = ?, next_attempt_at = ?
								 WHERE event_id = ? AND host_id = ?`,
								nextAttempt,
								nowMs + delay,
								item.eventId,
								params.hostId,
							);
							requeued += updated;
						}
					}
					if (keys.length > 0) {
						enqueuePendingR2DeletesSync(keys, nowMs);
					}
					return { requeuedCount: requeued, droppedCount: dropped };
				});
				yield* deleteOffloadedKeys();
				return { requeuedCount, droppedCount };
			});
		},

		countHeldForHost(hostId) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					const row = queryOne<{ count: number }>(
						storage.sql,
						`SELECT COUNT(*) AS count FROM event_queue WHERE host_id = ? AND expires_at > ?`,
						hostId,
						nowMs,
					);
					return row?.count ?? 0;
				});
			});
		},

		repointThreadEvents(params) {
			return runTx(storage, () =>
				execRun(
					storage.sql,
					`UPDATE event_queue
					 SET host_id = ?, placement_epoch = ?, state = 'queued', offered_conn = NULL, next_attempt_at = 0
					 WHERE thread_id = ? AND (placement_epoch IS NULL OR placement_epoch < ?)`,
					params.toHostId,
					params.nextEpoch,
					params.threadId,
					params.nextEpoch,
				),
			);
		},

		expireEvents() {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const { expired } = yield* runTx(storage, () => {
					const expiringRows = queryAll<{ r2_key: string | null }>(
						storage.sql,
						`SELECT r2_key FROM event_queue WHERE expires_at <= ? AND r2_key IS NOT NULL`,
						nowMs,
					);
					const keys = expiringRows
						.map((r) => r.r2_key)
						.filter((k): k is string => typeof k === "string");
					if (keys.length > 0) {
						enqueuePendingR2DeletesSync(keys, nowMs);
					}
					const count = execRun(
						storage.sql,
						`DELETE FROM event_queue WHERE expires_at <= ?`,
						nowMs,
					);
					execRun(storage.sql, `DELETE FROM event_deliveries WHERE expires_at <= ?`, nowMs);
					return { expired: count };
				});
				yield* deleteOffloadedKeys();
				return expired;
			});
		},

		drainPendingR2Deletes,
		nextPendingR2DeleteDueAt,
	};
}

export function makeSentinelService(storage: DurableStoragePort): SentinelServiceApi {
	return {
		scheduleCheck(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const jobId = `snt_${params.sourceId}`;
				return yield* runTx(storage, () => {
					const job: SentinelCheckJob = {
						jobId,
						sourceId: params.sourceId,
						generation: params.generation,
						attempts: 0,
						lastCheckedAt: nowMs,
					};
					execRun(
						storage.sql,
						`INSERT OR REPLACE INTO account_meta (key, value) VALUES (?, ?)`,
						`sentinel:${jobId}`,
						JSON.stringify(job),
					);
					return job;
				});
			});
		},

		recordAttempt(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					const row = queryOne<{ value: string }>(
						storage.sql,
						`SELECT value FROM account_meta WHERE key = ?`,
						`sentinel:${params.jobId}`,
					);
					if (!row) {
						throw hubError("not_found", 404, "Sentinel job not found");
					}
					const current = JSON.parse(row.value) as SentinelCheckJob;
					if (params.generation < current.generation) {
						throw hubError("fenced", 409, "Sentinel generation fenced");
					}
					const next: SentinelCheckJob = {
						...current,
						generation: params.generation,
						attempts: current.attempts + 1,
						lastCheckedAt: nowMs,
						...(params.gapFromAt !== undefined
							? { coverageGap: { fromAt: params.gapFromAt, toAt: nowMs } }
							: {}),
					};
					execRun(
						storage.sql,
						`INSERT OR REPLACE INTO account_meta (key, value) VALUES (?, ?)`,
						`sentinel:${params.jobId}`,
						JSON.stringify(next),
					);
					return next;
				});
			});
		},
	};
}

export function makeInboundEmailRoutesService(
	storage: DurableStoragePort,
	intake: EventIntakeServiceApi,
): InboundEmailRoutesServiceApi {
	return {
		registerRoute(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const slug = params.slug.trim().toLowerCase();
				const jurisdiction: "default" | "eu" = params.jurisdiction === "eu" ? "eu" : "default";
				const digest = hookTokenDigest(params.token);
				const maxBody = params.maxBodyBytes ?? 1_048_576;
				return yield* runTx(storage, () => {
					// invariant(R11): email route slug ownership is bound to its creating account
					const existing = queryOne<{ account_id: string }>(
						storage.sql,
						`SELECT account_id FROM email_routes WHERE slug = ? AND active = 1`,
						slug,
					);
					if (existing && existing.account_id !== params.accountId) {
						throw hubError("forbidden", 403, "Email route belongs to another account");
					}
					execRun(
						storage.sql,
						`INSERT OR REPLACE INTO email_routes
							(slug, account_id, jurisdiction, hook_id, token_digest, max_body_bytes, active, created_at)
						 VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
						slug,
						params.accountId,
						jurisdiction,
						params.hookId,
						digest,
						maxBody,
						nowMs,
					);
					return {
						slug,
						accountId: params.accountId,
						jurisdiction,
						hookId: params.hookId,
						tokenDigest: digest,
						maxBodyBytes: maxBody,
						active: true,
					};
				});
			});
		},

		resolveRoute(slug) {
			return runTx(storage, () => {
				const row = queryOne<EmailRouteRow>(
					storage.sql,
					`SELECT * FROM email_routes WHERE slug = ? AND active = 1`,
					slug.trim().toLowerCase(),
				);
				if (!row) return undefined;
				return {
					slug: row.slug,
					accountId: row.account_id,
					jurisdiction: row.jurisdiction === "eu" ? "eu" : "default",
					hookId: row.hook_id,
					tokenDigest: row.token_digest,
					maxBodyBytes: row.max_body_bytes,
					active: row.active === 1,
				};
			});
		},

		receiveRoutedEmail(params) {
			return Effect.gen(function* () {
				const to = params.envelope.to.trim();
				const atIdx = to.lastIndexOf("@");
				if (atIdx <= 0) {
					return { accepted: false, rejectText: SMTP_REJECT_UNKNOWN, temporary: false } as const;
				}
				const localpart = to.slice(0, atIdx);
				const hostPart = to.slice(atIdx + 1).toLowerCase();
				if (hostPart !== params.domain.toLowerCase()) {
					return { accepted: false, rejectText: SMTP_REJECT_UNKNOWN, temporary: false } as const;
				}
				const plusIdx = localpart.indexOf("+");
				if (plusIdx <= 0) {
					return { accepted: false, rejectText: SMTP_REJECT_UNKNOWN, temporary: false } as const;
				}
				const slug = localpart.slice(0, plusIdx).toLowerCase();
				const token = localpart.slice(plusIdx + 1);
				const route = yield* makeInboundEmailRoutesService(storage, intake).resolveRoute(slug);
				if (!route) {
					return { accepted: false, rejectText: SMTP_REJECT_UNKNOWN, temporary: false } as const;
				}
				if (
					!verifyHookPublicToken(params.workerKey, route.accountId, route.hookId, token) ||
					!constantTimeEqual(
						TEXT_ENCODER.encode(route.tokenDigest),
						TEXT_ENCODER.encode(hookTokenDigest(token)),
					)
				) {
					return { accepted: false, rejectText: SMTP_REJECT_UNKNOWN, temporary: false } as const;
				}
				if (params.rawSize > route.maxBodyBytes || params.rawMime.byteLength > route.maxBodyBytes) {
					return { accepted: false, rejectText: SMTP_REJECT_OVERSIZED, temporary: false } as const;
				}

				const hook = yield* intake.getHook(route.hookId);
				if (hook?.provider !== "email" || !hook.active) {
					return { accepted: false, rejectText: SMTP_REJECT_UNKNOWN, temporary: false } as const;
				}
				const ingested = yield* intake.ingestEmail({
					accountId: route.accountId,
					hook,
					envelope: params.envelope,
					rawMime: params.rawMime,
					recipientPublicKey: params.recipientPublicKey,
				});
				return { accepted: true, eventIds: ingested.eventIds } as const;
			});
		},
	};
}

interface HookRouteRecord {
	readonly accountId: string;
	readonly jurisdiction?: "default" | "eu";
	readonly hookId: string;
	readonly source?: string;
	readonly sourceRevision?: number;
}

export function handleIngestShardHttpRequest(params: {
	readonly storage: DurableStoragePort;
	readonly shard: IngestShardServiceApi;
	readonly emailRoutes: InboundEmailRoutesServiceApi;
	readonly auth?: AuthServiceApi;
	readonly request: Request;
}): Effect.Effect<Response> {
	return Effect.gen(function* () {
		const url = new URL(params.request.url);
		const path = url.pathname;

		if (path === "/__hudson/dpop/consume" && params.request.method === "POST") {
			if (!params.auth) {
				return hubErrorResponse(hubError("unavailable", 503, "Shard replay store unavailable"));
			}
			const body = (yield* Effect.tryPromise({
				try: () => params.request.json(),
				catch: () => hubError("invalid_request", 400, "Invalid DPoP consume JSON"),
			})) as { readonly proof?: VerifiedDpopProof };
			const proof = body.proof;
			if (
				!proof ||
				typeof proof.jti !== "string" ||
				!proof.jti ||
				typeof proof.thumbprint !== "string" ||
				!proof.thumbprint ||
				typeof proof.method !== "string" ||
				typeof proof.uri !== "string" ||
				typeof proof.iat !== "number" ||
				typeof proof.expiresAt !== "number"
			) {
				return hubErrorResponse(hubError("invalid_dpop", 401, "Malformed DPoP proof payload"));
			}
			yield* params.auth.consumeDpopProof({ proof, requireNonce: false });
			return new Response(null, { status: 204 });
		}

		const emailRouteMatch = /^\/__hudson\/email-route\/([^/]+)$/u.exec(path);
		if (emailRouteMatch?.[1]) {
			const slug = emailRouteMatch[1];
			if (params.request.method === "GET") {
				const route = yield* params.emailRoutes.resolveRoute(slug);
				if (!route) return hubErrorResponse(hubError("not_found", 404, "Email route not found"));
				return jsonNoStore(route, 200);
			}
			if (params.request.method === "PUT") {
				const body = (yield* Effect.tryPromise({
					try: () => params.request.json(),
					catch: () => hubError("invalid_request", 400, "Invalid email route JSON"),
				})) as {
					readonly accountId?: string;
					readonly jurisdiction?: "default" | "eu";
					readonly hookId?: string;
					readonly token?: string;
					readonly maxBodyBytes?: number;
				};
				if (!body.accountId || !body.hookId || !body.token) {
					return hubErrorResponse(
						hubError("invalid_request", 400, "Missing accountId, hookId, or token"),
					);
				}
				const saved = yield* params.emailRoutes.registerRoute({
					slug,
					accountId: body.accountId,
					...(body.jurisdiction === "eu" || body.jurisdiction === "default"
						? { jurisdiction: body.jurisdiction }
						: {}),
					hookId: body.hookId,
					token: body.token,
					...(body.maxBodyBytes !== undefined ? { maxBodyBytes: body.maxBodyBytes } : {}),
				});
				return jsonNoStore(saved, 200);
			}
			if (params.request.method === "DELETE") {
				const callerAccount =
					params.request.headers.get("x-hudson-account") ?? url.searchParams.get("account");
				const normalizedSlug = slug.trim().toLowerCase();
				const outcome = yield* runTx(params.storage, () => {
					const existing = queryOne<{ account_id: string }>(
						params.storage.sql,
						`SELECT account_id FROM email_routes WHERE slug = ? AND active = 1`,
						normalizedSlug,
					);
					if (existing && (!callerAccount || existing.account_id !== callerAccount)) {
						return { forbidden: true as const };
					}
					execRun(params.storage.sql, `DELETE FROM email_routes WHERE slug = ?`, normalizedSlug);
					return { forbidden: false as const };
				});
				if (outcome.forbidden) {
					return hubErrorResponse(
						hubError("forbidden", 403, "Cannot delete another account's email route"),
					);
				}
				return jsonNoStore({ deleted: true }, 200);
			}
		}

		const accountRegionMatch = /^\/__hudson\/account-region\/([^/]+)$/u.exec(path);
		if (accountRegionMatch?.[1]) {
			const acctId = accountRegionMatch[1];
			const metaKey = `account_region:${acctId}`;
			if (params.request.method === "GET") {
				const raw = yield* runTx(
					params.storage,
					() =>
						queryOne<{ value: string }>(
							params.storage.sql,
							`SELECT value FROM account_meta WHERE key = ?`,
							metaKey,
						)?.value,
				);
				if (!raw) return hubErrorResponse(hubError("not_found", 404, "Account region not found"));
				const parsed = yield* Effect.try({
					try: () =>
						JSON.parse(raw) as {
							readonly accountId: string;
							readonly jurisdiction: "default" | "eu";
						},
					catch: () => hubError("storage_error", 500, "Corrupt account region record"),
				});
				return jsonNoStore(parsed, 200);
			}
			if (params.request.method === "PUT") {
				const body = (yield* Effect.tryPromise({
					try: () => params.request.json(),
					catch: () => hubError("invalid_request", 400, "Invalid account region JSON"),
				})) as { readonly jurisdiction?: "default" | "eu" };
				if (body.jurisdiction !== "default" && body.jurisdiction !== "eu") {
					return hubErrorResponse(hubError("invalid_request", 400, "Invalid jurisdiction"));
				}
				const outcome = yield* runTx(params.storage, () => {
					const existingRaw = queryOne<{ value: string }>(
						params.storage.sql,
						`SELECT value FROM account_meta WHERE key = ?`,
						metaKey,
					)?.value;
					if (existingRaw) {
						try {
							const existing = JSON.parse(existingRaw) as {
								readonly accountId: string;
								readonly jurisdiction: "default" | "eu";
							};
							if (existing.jurisdiction !== body.jurisdiction) {
								return { conflict: true as const, record: existing };
							}
							return { conflict: false as const, record: existing };
						} catch {}
					}
					const record = { accountId: acctId, jurisdiction: body.jurisdiction as "default" | "eu" };
					execRun(
						params.storage.sql,
						`INSERT OR REPLACE INTO account_meta (key, value) VALUES (?, ?)`,
						metaKey,
						JSON.stringify(record),
					);
					return { conflict: false as const, record };
				});
				if (outcome.conflict) {
					return hubErrorResponse(
						hubError("conflict", 409, "Account region is already registered"),
					);
				}
				return jsonNoStore(outcome.record, 200);
			}
		}

		const bindingRouteMatch = /^\/__hudson\/channel-binding-route\/([^/]+)$/u.exec(path);
		if (bindingRouteMatch?.[1]) {
			const bindingId = bindingRouteMatch[1];
			const metaKey = `channel_binding_route:${bindingId}`;
			if (params.request.method === "GET") {
				const raw = yield* runTx(
					params.storage,
					() =>
						queryOne<{ value: string }>(
							params.storage.sql,
							`SELECT value FROM account_meta WHERE key = ?`,
							metaKey,
						)?.value,
				);
				if (!raw) {
					return hubErrorResponse(hubError("not_found", 404, "Channel binding route not found"));
				}
				const parsed = yield* Effect.try({
					try: () =>
						JSON.parse(raw) as {
							readonly bindingId: string;
							readonly accountId: string;
							readonly jurisdiction: "default" | "eu";
						},
					catch: () => hubError("storage_error", 500, "Corrupt channel binding route record"),
				});
				return jsonNoStore(parsed, 200);
			}
			if (params.request.method === "PUT") {
				const body = (yield* Effect.tryPromise({
					try: () => params.request.json(),
					catch: () => hubError("invalid_request", 400, "Invalid channel binding route JSON"),
				})) as {
					readonly accountId?: string;
					readonly jurisdiction?: "default" | "eu";
				};
				if (!body.accountId) {
					return hubErrorResponse(hubError("invalid_request", 400, "Missing accountId"));
				}
				const jurisdiction: "default" | "eu" = body.jurisdiction === "eu" ? "eu" : "default";
				const ownerAccount = body.accountId;
				// invariant(AD-32): channel binding route ownership is bound to its creating account
				const outcome = yield* runTx(params.storage, () => {
					const existingRaw = queryOne<{ value: string }>(
						params.storage.sql,
						`SELECT value FROM account_meta WHERE key = ?`,
						metaKey,
					)?.value;
					if (existingRaw) {
						try {
							const existing = JSON.parse(existingRaw) as { readonly accountId?: string };
							if (existing.accountId && existing.accountId !== ownerAccount) {
								return { forbidden: true as const };
							}
						} catch {}
					}
					const record = { bindingId, accountId: ownerAccount, jurisdiction };
					execRun(
						params.storage.sql,
						`INSERT OR REPLACE INTO account_meta (key, value) VALUES (?, ?)`,
						metaKey,
						JSON.stringify(record),
					);
					return { forbidden: false as const, record };
				});
				if (outcome.forbidden) {
					return hubErrorResponse(
						hubError("forbidden", 403, "Channel binding belongs to another account"),
					);
				}
				return jsonNoStore(outcome.record, 200);
			}
			if (params.request.method === "DELETE") {
				const callerAccount =
					params.request.headers.get("x-hudson-account") ?? url.searchParams.get("account");
				const outcome = yield* runTx(params.storage, () => {
					const existingRaw = queryOne<{ value: string }>(
						params.storage.sql,
						`SELECT value FROM account_meta WHERE key = ?`,
						metaKey,
					)?.value;
					if (existingRaw) {
						try {
							const existing = JSON.parse(existingRaw) as { readonly accountId?: string };
							if (existing.accountId && (!callerAccount || existing.accountId !== callerAccount)) {
								return { forbidden: true as const };
							}
						} catch {}
					}
					execRun(params.storage.sql, `DELETE FROM account_meta WHERE key = ?`, metaKey);
					return { forbidden: false as const };
				});
				if (outcome.forbidden) {
					return hubErrorResponse(
						hubError("forbidden", 403, "Cannot delete another account's channel binding route"),
					);
				}
				return jsonNoStore({ deleted: true }, 200);
			}
		}

		const hookRouteDigestMatch = /^\/__hudson\/hook-route-digest\/([^/]+)$/u.exec(path);
		const hookRouteMatch = /^\/__hudson\/hook-route\/([^/]+)$/u.exec(path);
		if (hookRouteDigestMatch?.[1] || hookRouteMatch?.[1]) {
			const tokenDigest = hookRouteDigestMatch?.[1]
				? hookRouteDigestMatch[1]
				: hookTokenDigest(hookRouteMatch?.[1] as string);
			const metaKey = `hook_route:${tokenDigest}`;
			if (params.request.method === "GET") {
				const raw = yield* runTx(
					params.storage,
					() =>
						queryOne<{ value: string }>(
							params.storage.sql,
							`SELECT value FROM account_meta WHERE key = ?`,
							metaKey,
						)?.value,
				);
				if (!raw) return hubErrorResponse(hubError("not_found", 404, "Hook route not found"));
				const parsed = yield* Effect.try({
					try: () => JSON.parse(raw) as HookRouteRecord,
					catch: () => hubError("storage_error", 500, "Corrupt hook route record"),
				});
				return jsonNoStore(parsed, 200);
			}
			if (params.request.method === "PUT") {
				const body = (yield* Effect.tryPromise({
					try: () => params.request.json(),
					catch: () => hubError("invalid_request", 400, "Invalid hook route JSON"),
				})) as {
					readonly accountId?: string;
					readonly jurisdiction?: "default" | "eu";
					readonly hookId?: string;
					readonly source?: string;
					readonly sourceRevision?: number;
				};
				if (!body.accountId || !body.hookId) {
					return hubErrorResponse(hubError("invalid_request", 400, "Missing accountId or hookId"));
				}
				const jurisdiction =
					body.jurisdiction === "eu" || body.jurisdiction === "default"
						? body.jurisdiction
						: "default";
				const record: HookRouteRecord = {
					accountId: body.accountId,
					jurisdiction,
					hookId: body.hookId,
					...(typeof body.source === "string" && body.source.length > 0
						? { source: body.source }
						: {}),
					...(body.sourceRevision !== undefined ? { sourceRevision: body.sourceRevision } : {}),
				};
				// invariant(R11): hook shard route cannot be overwritten by a different account
				const outcome = yield* runTx(params.storage, () => {
					const existingRaw = queryOne<{ value: string }>(
						params.storage.sql,
						`SELECT value FROM account_meta WHERE key = ?`,
						metaKey,
					)?.value;
					if (existingRaw) {
						try {
							const existing = JSON.parse(existingRaw) as HookRouteRecord;
							if (existing.accountId && existing.accountId !== record.accountId) {
								return { forbidden: true as const };
							}
						} catch {}
					}
					execRun(
						params.storage.sql,
						`INSERT OR REPLACE INTO account_meta (key, value) VALUES (?, ?)`,
						metaKey,
						JSON.stringify(record),
					);
					return { forbidden: false as const };
				});
				if (outcome.forbidden) {
					return hubErrorResponse(
						hubError("forbidden", 403, "Hook route belongs to another account"),
					);
				}
				return jsonNoStore(record, 200);
			}
			if (params.request.method === "DELETE") {
				const callerAccount =
					params.request.headers.get("x-hudson-account") ?? url.searchParams.get("account");
				// invariant(R11): hook shard route deletion requires ownership match
				const outcome = yield* runTx(params.storage, () => {
					const existingRaw = queryOne<{ value: string }>(
						params.storage.sql,
						`SELECT value FROM account_meta WHERE key = ?`,
						metaKey,
					)?.value;
					if (existingRaw) {
						try {
							const existing = JSON.parse(existingRaw) as HookRouteRecord;
							if (existing.accountId && (!callerAccount || existing.accountId !== callerAccount)) {
								return { forbidden: true as const };
							}
						} catch {}
					}
					execRun(params.storage.sql, `DELETE FROM account_meta WHERE key = ?`, metaKey);
					return { forbidden: false as const };
				});
				if (outcome.forbidden) {
					return hubErrorResponse(
						hubError("forbidden", 403, "Cannot delete another account's hook route"),
					);
				}
				return jsonNoStore({ deleted: true }, 200);
			}
		}

		const hookMatch = /^\/h\/([^/]+)(?:(?:\/otlp)?\/v1\/(logs|traces))?$/u.exec(path);
		if (hookMatch?.[1]) {
			const token = hookMatch[1];
			const otlpSignal = hookMatch[2];
			const tokenDigest = hookTokenDigest(token);
			const rawRoute = yield* runTx(
				params.storage,
				() =>
					queryOne<{ value: string }>(
						params.storage.sql,
						`SELECT value FROM account_meta WHERE key = ?`,
						`hook_route:${tokenDigest}`,
					)?.value,
			);
			if (!rawRoute) {
				return hubErrorResponse(hubError("not_found", 404, "Unknown event hook"));
			}
			const route = yield* Effect.try({
				try: () => JSON.parse(rawRoute) as HookRouteRecord,
				catch: () => hubError("storage_error", 500, "Corrupt hook route record"),
			});
			const folded = yield* params.shard.foldDelivery({
				shardId: `hook:${tokenDigest.slice(0, 16)}`,
				hookId: route.hookId,
				sourceRevision: route.sourceRevision ?? 1,
				groupId: otlpSignal ? `otlp:${otlpSignal}` : `hook:${route.hookId}`,
				urgency: "routine",
				title: otlpSignal ? `OTLP ${otlpSignal}` : `Webhook ${route.hookId}`,
			});
			return jsonNoStore(
				{
					accepted: true,
					accountId: route.accountId,
					hookId: route.hookId,
					...(otlpSignal !== undefined ? { signal: otlpSignal } : {}),
					pendingCount: folded.pendingCount,
					wakeRequired: folded.wakeRequired,
				},
				202,
			);
		}

		return hubErrorResponse(hubError("not_found", 404, `Unknown shard route: ${path}`));
	}).pipe(Effect.catch((error) => Effect.succeed(hubErrorResponse(error))));
}
