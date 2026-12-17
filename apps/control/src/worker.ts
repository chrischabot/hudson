import {
	CHANNEL_MEDIA_TICKET_DOMAIN,
	CHANNEL_MEDIA_TICKET_MAX_LIFETIME_MS,
	mediaObjectKey,
} from "@hudson/hub/blobs";
import {
	createHookPublicToken,
	hookTokenDigest,
	SMTP_REJECT_OVERSIZED,
	SMTP_REJECT_PERMANENT,
	SMTP_REJECT_UNAVAILABLE,
	SMTP_REJECT_UNKNOWN,
	verifyHookPublicToken,
} from "@hudson/hub/events";
import { verifyRegistrationInvite } from "@hudson/hub/membership";
import {
	PASSKEY_DISCOVERY_EXPIRY_SECONDS,
	PASSKEY_DISCOVERY_PACKET_BYTES,
} from "@hudson/hub/passkeys";
import { issueSignedHubTicket, verifySignedHubTicket } from "@hudson/hub/sockets";
import type { R2BucketPort } from "@hudson/hub/storage";
import { canonicalBytes, sha256Hex } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	constantTimeEqual,
	hmacSha256,
	type P256PublicJwk,
	p256JwkToPublicKey,
	randomBytes,
} from "@hudson/protocol/crypto";
import { verifyDpopProof } from "@hudson/protocol/dpop";
import { hpkeSeal } from "@hudson/protocol/hpke";
import { HUB_SUBPROTOCOL } from "@hudson/protocol/hub";
import { AccountId, HookId, HostId } from "@hudson/protocol/ids";
import {
	accountIdFromGenesis,
	GenesisBodySchema,
	verifyMembershipEntrySignature,
} from "@hudson/protocol/trust";
import { bpVersion, rpVersion, sspMajor, sspMinMinor, sspMinor } from "@hudson/protocol/version";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { type AccessEnvironment, verifyAccessGate } from "./access.ts";
import { isRequestFromAppsOrigin } from "./apps-origin.ts";
import {
	attachTrustedDpopProofHeaders,
	authorizeBareRecovery,
	authorizeControlRequest,
	authorizeDpopOnlyGuest,
	type ControlAuthEnvironment,
	checkRateLimit,
	consumeGlobalGuestDpopProof,
	type DurableObjectNamespacePort,
	denyJson,
	extractClaimsJurisdiction,
	resolveUnauthenticatedAccountNamespace,
	sanitizeForwardedHeaders,
	selectAccountNamespace,
	selectScopedNamespace,
	shardBucketName,
} from "./authorization.ts";
import { decisionHandoff } from "./decision-handoff.ts";
import { keeperDeploymentKeys, TokenSigningKeys } from "./deployment-keys.ts";
import { withMobileEnrollmentCors } from "./mobile-enrollment.ts";
import { handlePasskeyPairPage } from "./passkey-pair.ts";

export {
	AccountHubObject,
	ChannelGatewayObject,
	IngestShardObject,
	SandboxKeeperObject,
} from "./durable-objects.ts";

const TEXT_ENCODER = new TextEncoder();
const HASH_PATTERN = /^[0-9a-f]{64}$/u;
const HOOK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const CHANNEL_BINDING_ID_PATTERN = /^[A-Za-z0-9_.-]{3,128}$/u;
const EMAIL_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const EMBEDDED_ACCOUNT_PATTERN = /(acct_[a-z2-7]{26})/u;
const decodeAccountId = Schema.decodeUnknownOption(AccountId);
const decodeHookId = Schema.decodeUnknownOption(HookId);
const decodeHostId = Schema.decodeUnknownOption(HostId);
const decodeGenesisBody = Schema.decodeUnknownOption(GenesisBodySchema);

const OAUTH_CALLBACK_HTML =
	"<!doctype html><html lang=en><meta charset=utf-8><title>Hudson connector sign-in</title><p>You can close this page and return to Hudson.</p></html>";

export interface CloudflareInboundEmailMessage {
	readonly from: string;
	readonly to: string;
	readonly headers: Headers;
	readonly raw: ReadableStream<Uint8Array>;
	readonly rawSize: number;
	readonly setReject: (reason: string) => void;
}

export interface ControlWorkerEnv extends ControlAuthEnvironment, AccessEnvironment {
	readonly ACCOUNT_CREATION?: "open" | "invite" | "closed";
	readonly ACCOUNT_INVITE_KEY?: string;
	readonly HUB_MASTER_KEY?: string;
	readonly DEPLOYMENT_SIGNING_KEY?: string;
	readonly TICKET_KEY: string;
	readonly HOOK_URL_KEY?: string;
	readonly PASSKEY_DISCOVERY_KEY?: string;
	readonly KEEPER_DEPLOYMENT_KEY?: string;
	readonly DEPLOYMENT_ORIGIN?: string;
	readonly APPS_ORIGIN?: string;
	readonly ROOM_ZONE_ORIGIN?: string;
	readonly ASSETS?: { fetch(request: Request): Promise<Response> };
	readonly ROOM_INGRESS?: { fetch(request: Request): Promise<Response> };
	readonly INBOUND_EMAIL_DOMAIN?: string;
	readonly SHARD?: DurableObjectNamespacePort;
	readonly KEEPER?: DurableObjectNamespacePort;
	readonly GATEWAY?: DurableObjectNamespacePort;
	readonly CHANNELS?: DurableObjectNamespacePort;
	readonly BLOBS?: R2BucketPort;
}

function versionDescriptorResponse(status = 200): Response {
	return Response.json(
		{
			hubSubprotocol: HUB_SUBPROTOCOL,
			ssp: { major: sspMajor, minor: sspMinor, minMinor: sspMinMinor },
			rp: rpVersion,
			bp: bpVersion,
		},
		{ status, headers: { "cache-control": "no-store" } },
	);
}

function oauthCallbackHtmlResponse(status = 200): Response {
	return new Response(OAUTH_CALLBACK_HTML, {
		status,
		headers: {
			"content-type": "text/html; charset=utf-8",
			"cache-control": "no-store",
			"referrer-policy": "no-referrer",
			"content-security-policy":
				"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
			"x-content-type-options": "nosniff",
		},
	});
}

function parseByteRange(
	header: string,
	totalBytes: number,
): { readonly offset: number; readonly length: number } | undefined {
	const match = /^bytes=(\d*)-(\d*)$/u.exec(header);
	if (!match || (!match[1] && !match[2])) return undefined;
	const first = match[1];
	const last = match[2];
	const offset = first ? Number(first) : Math.max(0, totalBytes - Number(last));
	const end = first && last ? Math.min(Number(last), totalBytes - 1) : totalBytes - 1;
	if (
		!Number.isSafeInteger(offset) ||
		!Number.isSafeInteger(end) ||
		offset >= totalBytes ||
		offset > end
	) {
		return undefined;
	}
	return { offset, length: end - offset + 1 };
}

function verifyMediaTicketMac(
	accountId: string,
	secret: string,
	hash: string,
	expiresAt: number,
	suppliedTicket: string,
	nowMs: number,
): boolean {
	if (
		!HASH_PATTERN.test(hash) ||
		!Number.isSafeInteger(expiresAt) ||
		expiresAt <= nowMs ||
		expiresAt > nowMs + CHANNEL_MEDIA_TICKET_MAX_LIFETIME_MS
	) {
		return false;
	}
	const secretBytes = TEXT_ENCODER.encode(secret);
	if (secretBytes.byteLength < 32) return false;
	let suppliedBytes: Uint8Array<ArrayBuffer>;
	try {
		suppliedBytes = base64UrlDecode(suppliedTicket);
	} catch {
		return false;
	}
	const expected = hmacSha256(
		secretBytes,
		canonicalBytes([CHANNEL_MEDIA_TICKET_DOMAIN, accountId, hash, expiresAt]),
	);
	return constantTimeEqual(suppliedBytes, expected);
}

const MAX_CHANNEL_MEDIA_BYTES = 26_214_400;

function mintMediaTicketMac(
	accountId: string,
	secret: string,
	hash: string,
	expiresAt: number,
): string | null {
	const secretBytes = TEXT_ENCODER.encode(secret);
	if (secretBytes.byteLength < 32) return null;
	return base64UrlEncode(
		hmacSha256(
			secretBytes,
			canonicalBytes([CHANNEL_MEDIA_TICKET_DOMAIN, accountId, hash, expiresAt]),
		),
	);
}

function serveSignedMedia(
	request: Request,
	env: ControlWorkerEnv,
	accountId: string,
	hash: string,
	expiresParam: string | null,
	ticketParam: string | null,
): Effect.Effect<Response> {
	return Effect.gen(function* () {
		if (request.method !== "GET") {
			return new Response(null, { status: 405, headers: { Allow: "GET" } });
		}
		if (!env.HOOK_URL_KEY || !env.BLOBS) {
			return denyJson("media_unavailable", 503);
		}
		const nowMs = yield* Clock.currentTimeMillis;
		const expiresAt =
			expiresParam !== null && /^\d+$/u.test(expiresParam) ? Number(expiresParam) : -1;
		if (
			!ticketParam ||
			!verifyMediaTicketMac(accountId, env.HOOK_URL_KEY, hash, expiresAt, ticketParam, nowMs)
		) {
			return denyJson("forbidden", 403);
		}
		const key = mediaObjectKey(accountId, hash);
		const r2 = env.BLOBS;
		const obj = yield* Effect.tryPromise({
			try: () => r2.get(key),
			catch: () => null,
		}).pipe(Effect.orElseSucceed(() => null));
		if (!obj) {
			return denyJson("not_found", 404);
		}
		return new Response(obj.body, {
			status: 200,
			headers: {
				"cache-control": "private, no-store",
				"content-length": String(obj.size),
				"content-type": "application/octet-stream",
				"x-content-type-options": "nosniff",
			},
		});
	});
}

function handleRegister(request: Request, env: ControlWorkerEnv): Effect.Effect<Response> {
	return Effect.gen(function* () {
		if (request.method !== "POST") {
			return new Response(null, { status: 405, headers: { Allow: "POST" } });
		}
		if (env.AUTH_LIMIT) {
			const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
			const rate = yield* Effect.tryPromise({
				try: () =>
					env.AUTH_LIMIT?.limit({ key: `create:${ip}` }) ?? Promise.resolve({ success: true }),
				catch: () => ({ success: false }),
			}).pipe(Effect.orElseSucceed(() => ({ success: false })));
			if (!rate.success) return denyJson("rate_limited", 429);
		}
		const mode = env.ACCOUNT_CREATION ?? "open";
		if (mode === "closed") {
			return denyJson("registration_closed", 403);
		}
		if (mode === "invite") {
			const supplied = request.headers.get("Hudson-Invite");
			if (!env.ACCOUNT_INVITE_KEY || !verifyRegistrationInvite(env.ACCOUNT_INVITE_KEY, supplied)) {
				return denyJson("invite_required", 403);
			}
		}
		const input = yield* Effect.tryPromise({
			try: () => request.json() as Promise<unknown>,
			catch: () => null,
		}).pipe(Effect.orElseSucceed(() => null));
		if (
			!input ||
			typeof input !== "object" ||
			!("entries" in input) ||
			!Array.isArray(input.entries) ||
			input.entries.length === 0
		) {
			return denyJson("invalid", 400);
		}
		const genesis: unknown = input.entries[0];
		const rawBody =
			genesis && typeof genesis === "object" && "body" in genesis
				? (genesis as { readonly body: unknown }).body
				: null;
		const parsedBody = decodeGenesisBody(rawBody);
		if (
			parsedBody._tag === "None" ||
			!verifyMembershipEntrySignature(genesis, parsedBody.value.device.sig)
		) {
			return denyJson("invalid_genesis", 400);
		}
		let account: string;
		try {
			account = accountIdFromGenesis(genesis);
		} catch {
			return denyJson("invalid_genesis", 400);
		}
		const headers = sanitizeForwardedHeaders(request.headers);
		headers.set("x-hudson-account", account);
		headers.set("x-hudson-register", "1");
		headers.set("content-type", "application/json");
		const ns = selectAccountNamespace(
			request,
			env.HUB,
			"jurisdiction" in input
				? (input as { readonly jurisdiction?: unknown }).jurisdiction
				: undefined,
		);
		if (!ns) return denyJson("invalid_jurisdiction", 400);
		const regRes = yield* Effect.tryPromise({
			try: () =>
				ns.namespace.getByName(account).fetch(
					new Request(request.url, {
						method: "POST",
						headers,
						body: JSON.stringify(input),
					}),
				),
			catch: () => denyJson("hub_unavailable", 503),
		}).pipe(Effect.orElseSucceed(() => denyJson("hub_unavailable", 503)));
		if (regRes.ok && env.SHARD) {
			const shard = env.SHARD;
			yield* Effect.tryPromise({
				try: () =>
					shard.getByName(shardBucketName("acct-idx", account)).fetch(
						new Request(`https://shard.internal/__hudson/account-region/${account}`, {
							method: "PUT",
							headers: { "content-type": "application/json" },
							body: JSON.stringify({ jurisdiction: ns.jurisdiction }),
						}),
					),
				catch: () => null,
			}).pipe(Effect.ignore);
		}
		return regRes;
	});
}

function handlePasskeyDiscovery(request: Request, env: ControlWorkerEnv): Effect.Effect<Response> {
	return Effect.gen(function* () {
		if (request.method !== "POST") {
			return new Response(null, { status: 405, headers: { Allow: "POST" } });
		}
		const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
		const allowed = yield* checkRateLimit(env.AUTH_LIMIT, `passkey-discover:${ip}`);
		if (!allowed) return denyJson("rate_limited", 429);
		const key = env.PASSKEY_DISCOVERY_KEY ?? env.HOOK_URL_KEY;
		if (!key) {
			return denyJson("passkey_unavailable", 503);
		}
		const payload = yield* Effect.tryPromise({
			try: () => request.json() as Promise<unknown>,
			catch: () => null,
		}).pipe(Effect.orElseSucceed(() => null));
		const url = new URL(request.url);
		const isVerifyPath = url.pathname === "/v1/passkeys/discover/verify";
		if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
			return denyJson("passkey_unavailable", 400);
		}
		const record = payload as Record<string, unknown>;
		if (!isVerifyPath && record.discover !== true) {
			return denyJson("passkey_unavailable", 400);
		}
		const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
		const secret = TEXT_ENCODER.encode(key);
		const macFor = (prefix40: Uint8Array) =>
			hmacSha256(
				secret,
				canonicalBytes({
					domain: "hudson/passkey-discovery/v1",
					origin: url.origin,
					challenge: base64UrlEncode(prefix40),
				}),
			);

		if (
			(url.pathname === "/v1/passkeys/discover" ||
				url.pathname === "/v1/passkeys/discover/options") &&
			!("assertion" in record) &&
			!("challenge" in record)
		) {
			const packet = randomBytes(PASSKEY_DISCOVERY_PACKET_BYTES);
			new DataView(packet.buffer, packet.byteOffset, packet.byteLength).setBigUint64(
				0,
				BigInt(nowSeconds + PASSKEY_DISCOVERY_EXPIRY_SECONDS),
				false,
			);
			packet.set(macFor(packet.subarray(0, 40)), 40);
			return Response.json(
				{
					challenge: base64UrlEncode(packet),
					rpId: url.hostname,
					timeout: PASSKEY_DISCOVERY_EXPIRY_SECONDS * 1000,
					userVerification: "required",
				},
				{ status: 200, headers: { "cache-control": "no-store" } },
			);
		}

		const rec = payload as {
			readonly challenge?: unknown;
			readonly jurisdiction?: unknown;
			readonly assertion?: { readonly response?: { readonly userHandle?: unknown } };
		};
		if (
			typeof rec.challenge !== "string" ||
			typeof rec.assertion?.response?.userHandle !== "string"
		) {
			return denyJson("passkey_unavailable", 400);
		}
		let packet: Uint8Array<ArrayBuffer>;
		try {
			packet = base64UrlDecode(rec.challenge);
		} catch {
			return denyJson("passkey_unavailable", 403);
		}
		if (packet.byteLength !== PASSKEY_DISCOVERY_PACKET_BYTES) {
			return denyJson("passkey_unavailable", 403);
		}
		const expires = Number(
			new DataView(packet.buffer, packet.byteOffset, packet.byteLength).getBigUint64(0, false),
		);
		if (
			!Number.isSafeInteger(expires) ||
			expires <= nowSeconds ||
			expires > nowSeconds + PASSKEY_DISCOVERY_EXPIRY_SECONDS ||
			!constantTimeEqual(packet.subarray(40), macFor(packet.subarray(0, 40)))
		) {
			return denyJson("passkey_unavailable", 403);
		}
		let userHandleStr: string;
		try {
			userHandleStr = new TextDecoder("utf-8", { fatal: true }).decode(
				base64UrlDecode(rec.assertion.response.userHandle),
			);
		} catch {
			return denyJson("passkey_unavailable", 403);
		}
		const acctOpt = decodeAccountId(userHandleStr);
		if (acctOpt._tag === "None") {
			return denyJson("passkey_unavailable", 403);
		}
		const resolvedPkNs = yield* resolveUnauthenticatedAccountNamespace(
			request,
			env,
			acctOpt.value,
			rec.jurisdiction,
			{ requireRegistered: true },
		);
		if (!resolvedPkNs.ok) {
			return resolvedPkNs.response.status === 400
				? resolvedPkNs.response
				: denyJson("passkey_unavailable", 403);
		}
		const ns = { namespace: resolvedPkNs.namespace, jurisdiction: resolvedPkNs.jurisdiction };
		const headers = sanitizeForwardedHeaders(request.headers);
		headers.set("x-hudson-account", acctOpt.value);
		headers.set("x-hudson-passkey-expires", String(expires));
		if (ns.jurisdiction) {
			headers.set("x-hudson-account-jurisdiction", ns.jurisdiction);
		}
		headers.set("content-type", "application/json");
		const reply = yield* Effect.tryPromise({
			try: () =>
				ns.namespace.getByName(acctOpt.value).fetch(
					new Request(request.url, {
						method: "POST",
						headers,
						body: JSON.stringify(payload),
					}),
				),
			catch: () => denyJson("passkey_unavailable", 503),
		}).pipe(Effect.orElseSucceed(() => denyJson("passkey_unavailable", 503)));
		return reply.ok || reply.status >= 500 ? reply : denyJson("passkey_unavailable", 403);
	});
}

function handleSocketTicketAndUpgrade(
	request: Request,
	env: ControlWorkerEnv,
): Effect.Effect<Response> {
	return Effect.gen(function* () {
		const url = new URL(request.url);
		const ticketKey = TEXT_ENCODER.encode(env.TICKET_KEY);

		if (url.pathname === "/v1/hub/ticket") {
			return yield* authorizeControlRequest(request, env, {
				scope: "cp:hub",
				methods: ["POST"],
				bindJurisdiction: true,
				forward: (service, headers, claims) =>
					Effect.gen(function* () {
						const roles = url.searchParams.getAll("role");
						if (roles.length > 1 || (roles.length === 1 && roles[0] !== "listener")) {
							return denyJson("invalid_role", 400);
						}
						const listener = roles[0] === "listener";
						if (listener && claims.kind !== "host") {
							return denyJson("forbidden", 403);
						}
						const admitted = yield* Effect.tryPromise({
							try: () => service.fetch(new Request(request.url, { method: "POST", headers })),
							catch: () => denyJson("hub_unavailable", 503),
						}).pipe(Effect.orElseSucceed(() => denyJson("hub_unavailable", 503)));
						if (admitted.status !== 204) return admitted;
						const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
						if (claims.exp <= nowSeconds) return denyJson("invalid_token", 401);
						const jurisdiction = extractClaimsJurisdiction(claims) ?? "default";
						const issued = issueSignedHubTicket(
							{
								acct: claims.acct,
								sub: claims.sub,
								kind: claims.kind ?? "device",
								jkt: claims.cnf.jkt,
								jurisdiction,
								...(claims.epoch !== undefined ? { epoch: claims.epoch } : {}),
								...(listener ? { connectionRole: "listener" as const } : {}),
							},
							ticketKey,
							nowSeconds,
							claims.exp,
						);
						return Response.json(
							{ ticket: issued.ticket, expires_in: issued.expiresIn },
							{ status: 200, headers: { "cache-control": "no-store" } },
						);
					}),
			});
		}

		if (request.method !== "GET") {
			return new Response(null, { status: 405, headers: { Allow: "GET" } });
		}
		if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
			return denyJson("upgrade_required", 400);
		}
		const protocols = request.headers.get("sec-websocket-protocol")?.split(",");
		if (!protocols?.some((p) => p.trim() === HUB_SUBPROTOCOL)) {
			// invariant(AD-16): protocol mismatch returns 426 with version descriptor
			return versionDescriptorResponse(426);
		}
		const tickets = url.searchParams.getAll("t");
		const ticket = tickets[0];
		if (tickets.length !== 1 || !ticket) {
			return denyJson("invalid_ticket", 401);
		}
		const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
		const claims = verifySignedHubTicket(ticket, ticketKey, nowSeconds);
		if (!claims) {
			return denyJson("invalid_ticket", 401);
		}
		const bootParams = url.searchParams.getAll("boot");
		if (
			bootParams.length > 0 &&
			(bootParams.length !== 1 || bootParams[0] !== "1" || claims.kind !== "sandbox")
		) {
			return denyJson("invalid_boot", 400);
		}
		const headers = sanitizeForwardedHeaders(request.headers);
		if (bootParams.length === 1) {
			headers.set("x-hudson-boot-claim", "1");
		}
		headers.set("x-hudson-account", claims.acct);
		headers.set("x-hudson-socket-ticket", JSON.stringify(claims));
		headers.set("sec-websocket-protocol", HUB_SUBPROTOCOL);
		const strippedUrl = new URL(url.href);
		strippedUrl.search = "";
		const ns = selectAccountNamespace(request, env.HUB, claims.jurisdiction ?? "default");
		if (!ns) return denyJson("invalid_jurisdiction", 400);
		return yield* Effect.tryPromise({
			try: () =>
				ns.namespace
					.getByName(claims.acct)
					.fetch(new Request(strippedUrl.href, { method: "GET", headers })),
			catch: () => denyJson("hub_unavailable", 503),
		}).pipe(Effect.orElseSucceed(() => denyJson("hub_unavailable", 503)));
	});
}

function handlePairingRoute(request: Request, env: ControlWorkerEnv): Effect.Effect<Response> {
	return Effect.gen(function* () {
		const url = new URL(request.url);
		const path = url.pathname;
		const match = /^\/v1\/pairings\/([^/]+)(?:\/(commit|reveal|confirm|welcome|cancel))?$/u.exec(
			path,
		);
		const action = match?.[2];
		const isGuestEligible =
			(action === "commit" && request.method === "POST") ||
			(action === "reveal" && request.method === "POST") ||
			(match?.[1] !== undefined && action === undefined && request.method === "GET");

		if (isGuestEligible && !request.headers.has("authorization")) {
			const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
			const allowed = yield* checkRateLimit(env.PAIR_LIMIT ?? env.AUTH_LIMIT, `pair:${ip}`);
			if (!allowed) return denyJson("rate_limited", 429);
			if (
				action === undefined &&
				request.method === "GET" &&
				!request.headers.has("pairing-receipt")
			) {
				return denyJson("invalid_token", 401);
			}
			let bodyText: string | undefined;
			let bodyAccount: string | undefined;
			if (request.method === "POST") {
				bodyText = yield* Effect.tryPromise({
					try: () => request.text(),
					catch: () => "",
				}).pipe(Effect.orElseSucceed(() => ""));
				try {
					const parsed = JSON.parse(bodyText) as { readonly account?: unknown };
					if (typeof parsed.account === "string") {
						bodyAccount = parsed.account;
					}
				} catch {}
			}
			const accountParam = url.searchParams.get("account") ?? bodyAccount ?? "";
			const acctOpt = decodeAccountId(accountParam);
			if (acctOpt._tag === "None") {
				return denyJson("invalid_account", 400);
			}
			const headers = sanitizeForwardedHeaders(request.headers);
			const dpopHeader = request.headers.get("dpop");
			if (dpopHeader) {
				const verified = yield* verifyDpopProof({
					proof: dpopHeader,
					request: { method: request.method, url: request.url },
				}).pipe(Effect.result);
				if (verified._tag === "Failure") {
					return denyJson(verified.failure.code, 401, verified.failure.serverTime);
				}
				const globalReplayDenied = yield* consumeGlobalGuestDpopProof(env, verified.success);
				if (globalReplayDenied) return globalReplayDenied;
				attachTrustedDpopProofHeaders(headers, verified.success);
			}
			headers.set("x-hudson-account", acctOpt.value);
			headers.set("x-hudson-pairing-guest", "1");
			const resolvedPairNs = yield* resolveUnauthenticatedAccountNamespace(
				request,
				env,
				acctOpt.value,
				undefined,
				{ requireRegistered: true },
			);
			if (!resolvedPairNs.ok) return resolvedPairNs.response;
			const ns = { namespace: resolvedPairNs.namespace, jurisdiction: resolvedPairNs.jurisdiction };
			if (ns.jurisdiction) {
				headers.set("x-hudson-account-jurisdiction", ns.jurisdiction);
			}
			return yield* Effect.tryPromise({
				try: () =>
					ns.namespace.getByName(acctOpt.value).fetch(
						new Request(request.url, {
							method: request.method,
							headers,
							...(bodyText !== undefined ? { body: bodyText } : {}),
						}),
					),
				catch: () => denyJson("hub_unavailable", 503),
			}).pipe(Effect.orElseSucceed(() => denyJson("hub_unavailable", 503)));
		}

		return yield* authorizeControlRequest(request, env, {
			scope: "cp:pairings",
			methods: ["GET", "POST", "DELETE"],
			bindJurisdiction: true,
		});
	});
}

function handleDeviceCodeRoute(request: Request, env: ControlWorkerEnv): Effect.Effect<Response> {
	return Effect.gen(function* () {
		const url = new URL(request.url);
		const path = url.pathname;

		if (
			path === "/v1/device-codes/enable" ||
			path === "/v1/device-codes/disable" ||
			/^\/v1\/device-codes\/[^/]+\/(?:inspect|confirm|approve)$/u.test(path)
		) {
			return yield* authorizeControlRequest(request, env, {
				scope: "cp:membership",
				methods: ["GET", "POST"],
				bindJurisdiction: true,
			});
		}

		if (path === "/v1/device-codes") {
			if (request.method !== "POST") {
				return new Response(null, { status: 405, headers: { Allow: "POST" } });
			}
			const bodyText = yield* Effect.tryPromise({
				try: () => request.text(),
				catch: () => "",
			}).pipe(Effect.orElseSucceed(() => ""));
			let bodyAccount: string | undefined;
			try {
				const parsed = JSON.parse(bodyText) as { readonly account?: unknown };
				if (typeof parsed.account === "string") {
					bodyAccount = parsed.account;
				}
			} catch {
				return denyJson("invalid_request", 400);
			}
			const accountParam = url.searchParams.get("account") ?? bodyAccount ?? "";
			return yield* authorizeDpopOnlyGuest(request, env, accountParam, {
				bodyText,
				ratePrefix: "device-code",
			});
		}

		const pollMatch = /^\/v1\/device-codes\/([^/]+)$/u.exec(path);
		if (pollMatch?.[1]) {
			if (request.method !== "GET") {
				return new Response(null, { status: 405, headers: { Allow: "GET" } });
			}
			const accountParam = url.searchParams.get("account") ?? "";
			return yield* authorizeDpopOnlyGuest(request, env, accountParam, {
				ratePrefix: "device-code-poll",
			});
		}

		return denyJson("not_found", 404);
	});
}

function handleBlobRelay(request: Request, env: ControlWorkerEnv): Effect.Effect<Response> {
	return Effect.gen(function* () {
		const bucket = env.BLOBS;
		if (!bucket) return denyJson("blob_storage_unavailable", 501);
		const pathname = new URL(request.url).pathname;
		const match = /^\/v1\/blobs\/([^/]+)(?:\/parts\/(0|[1-9]\d*))?$/u.exec(pathname);
		const blobId = match?.[1];
		const partIndexStr = match?.[2];
		if (!blobId) return denyJson("unknown_blob", 404);
		const methods = partIndexStr !== undefined ? ["PUT"] : ["GET", "DELETE"];
		const scope = request.method === "GET" ? "cp:blob.get" : "cp:blob.put";

		return yield* authorizeControlRequest(request, env, {
			scope,
			methods,
			bindJurisdiction: true,
			forward: (service, headers) =>
				Effect.gen(function* () {
					const callHub = (body: Record<string, unknown>, isFollowUp: boolean) => {
						const forwardHeaders = new Headers(headers);
						forwardHeaders.set("content-type", "application/json");
						if (isFollowUp) {
							forwardHeaders.set("x-hudson-blob-followup", "1");
						}
						return Effect.tryPromise({
							try: () =>
								service.fetch(
									new Request(`https://hub.internal/__hudson/blobs/${blobId}`, {
										method: "POST",
										headers: forwardHeaders,
										body: JSON.stringify(body),
									}),
								),
							catch: () => denyJson("hub_unavailable", 503),
						}).pipe(Effect.orElseSucceed(() => denyJson("hub_unavailable", 503)));
					};

					const grantRes = yield* callHub({ action: "get" }, false);
					if (!grantRes.ok) return grantRes;
					const grant = yield* Effect.tryPromise({
						try: () =>
							grantRes.json() as Promise<{
								readonly blobId: string;
								readonly r2Key: string;
								readonly generation: string;
								readonly leaseId: string;
								readonly expectedBytes: number;
								readonly expectedParts: number;
								readonly uploadId?: string;
								readonly parts: readonly { readonly partNumber: number; readonly etag: string }[];
								readonly complete: boolean;
							}>,
						catch: () => undefined,
					}).pipe(Effect.orElseSucceed(() => undefined));
					if (!grant) return denyJson("unknown_blob", 404);

					if (request.method === "GET") {
						const rangeHeader = request.headers.get("range");
						const ifRangeHeader = request.headers.get("if-range");
						let honorRange = rangeHeader !== null;
						if (rangeHeader && ifRangeHeader !== null) {
							const head = yield* Effect.tryPromise({
								try: () => bucket.head(grant.r2Key),
								catch: () => null,
							}).pipe(Effect.orElseSucceed(() => null));
							if (
								!head ||
								head.customMetadata?.generation !== grant.generation ||
								head.size !== grant.expectedBytes
							) {
								return denyJson("unknown_blob", 404);
							}
							const trimmedIfRange = ifRangeHeader.trim();
							const strongEtagMatch =
								!trimmedIfRange.startsWith("W/") && trimmedIfRange === head.httpEtag;
							if (!strongEtagMatch) {
								honorRange = false;
							}
						}
						const range =
							honorRange && rangeHeader
								? parseByteRange(rangeHeader, grant.expectedBytes)
								: undefined;
						if (honorRange && rangeHeader && !range) {
							return Response.json(
								{ error: "invalid_range" },
								{
									status: 416,
									headers: {
										"cache-control": "no-store",
										"content-range": `bytes */${grant.expectedBytes}`,
									},
								},
							);
						}
						const obj = yield* Effect.tryPromise({
							try: () => bucket.get(grant.r2Key, range ? { range } : undefined),
							catch: () => null,
						}).pipe(Effect.orElseSucceed(() => null));
						if (
							!obj ||
							obj.customMetadata?.generation !== grant.generation ||
							obj.size !== grant.expectedBytes
						) {
							return denyJson("unknown_blob", 404);
						}
						const respHeaders = new Headers({
							"accept-ranges": "bytes",
							"cache-control": "private, no-store",
							"content-length": String(range?.length ?? grant.expectedBytes),
							"content-type": "application/octet-stream",
							etag: obj.httpEtag,
						});
						if (range) {
							respHeaders.set(
								"content-range",
								`bytes ${range.offset}-${range.offset + range.length - 1}/${grant.expectedBytes}`,
							);
						}
						return new Response(obj.body, { status: range ? 206 : 200, headers: respHeaders });
					}

					if (request.method === "DELETE") {
						if (grant.uploadId && !grant.complete) {
							const uploadId = grant.uploadId;
							yield* Effect.tryPromise({
								try: () => bucket.resumeMultipartUpload(grant.r2Key, uploadId).abort(),
								catch: () => undefined,
							}).pipe(Effect.ignore);
						}
						yield* Effect.tryPromise({
							try: () => bucket.delete(grant.r2Key),
							catch: () => undefined,
						}).pipe(Effect.ignore);
						return yield* callHub({ action: "deleted", lease: grant.leaseId }, true);
					}

					const partIndex = Number(partIndexStr);
					const partNumber = partIndex + 1;
					const bytes = yield* Effect.tryPromise({
						try: async () => new Uint8Array(await request.arrayBuffer()),
						catch: () => undefined,
					}).pipe(Effect.orElseSucceed(() => undefined));
					if (!bytes) return denyJson("invalid_part_length", 400);

					let upload = grant.uploadId
						? bucket.resumeMultipartUpload(grant.r2Key, grant.uploadId)
						: undefined;
					if (!upload) {
						upload = yield* Effect.tryPromise({
							try: () =>
								bucket.createMultipartUpload(grant.r2Key, {
									customMetadata: { generation: grant.generation },
								}),
							catch: () => undefined,
						}).pipe(Effect.orElseSucceed(() => undefined));
						if (!upload) return denyJson("blob_storage_unavailable", 503);
						const started = yield* callHub(
							{
								action: "upload",
								lease: grant.leaseId,
								upload: upload.uploadId,
							},
							true,
						);
						if (!started.ok) {
							const createdUpload = upload;
							yield* Effect.tryPromise({
								try: () => createdUpload.abort(),
								catch: () => undefined,
							}).pipe(Effect.ignore);
							return started;
						}
					}

					const activeUpload = upload;
					const uploaded = yield* Effect.tryPromise({
						try: () => activeUpload.uploadPart(partNumber, bytes),
						catch: () => undefined,
					}).pipe(Effect.orElseSucceed(() => undefined));
					if (!uploaded) return denyJson("blob_storage_unavailable", 503);

					const partRes = yield* callHub(
						{
							action: "part",
							lease: grant.leaseId,
							index: partIndex,
							etag: uploaded.etag,
						},
						true,
					);
					if (!partRes.ok) return partRes;
					const updatedGrant = yield* Effect.tryPromise({
						try: () =>
							partRes.json() as Promise<{
								readonly parts: readonly { readonly partNumber: number; readonly etag: string }[];
							}>,
						catch: () => ({ parts: [] }),
					}).pipe(Effect.orElseSucceed(() => ({ parts: [] })));

					if (updatedGrant.parts.length === grant.expectedParts) {
						const completed = yield* Effect.tryPromise({
							try: () => activeUpload.complete(updatedGrant.parts),
							catch: () => undefined,
						}).pipe(Effect.orElseSucceed(() => undefined));
						if (!completed || completed.size !== grant.expectedBytes) {
							return denyJson("blob_storage_unavailable", 503);
						}
						const done = yield* callHub({ action: "complete", lease: grant.leaseId }, true);
						if (!done.ok) return done;
					}
					return new Response(null, { status: 204 });
				}),
		});
	});
}

function handleConnectorOAuthCallback(
	request: Request,
	env: ControlWorkerEnv,
): Effect.Effect<Response> {
	return Effect.gen(function* () {
		if (request.method !== "GET") {
			return new Response(null, { status: 405, headers: { Allow: "GET" } });
		}
		const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
		const allowed = yield* checkRateLimit(env.AUTH_LIMIT ?? env.HOOK_LIMIT, `oauth-cb:${ip}`);
		if (!allowed) return denyJson("rate_limited", 429);
		const url = new URL(request.url);
		let account: string | undefined;
		let host: string | undefined;
		let state: string | undefined;

		if (url.pathname === "/v1/oauth/callback") {
			const rawState = url.searchParams.get("state");
			if (rawState) {
				try {
					const parsed = JSON.parse(
						new TextDecoder("utf-8", { fatal: true }).decode(base64UrlDecode(rawState)),
					) as { readonly account?: string; readonly host?: string; readonly state?: string };
					if (parsed.account && parsed.host && parsed.state) {
						account = parsed.account;
						host = parsed.host;
						state = parsed.state;
					}
				} catch {}
			}
		} else {
			const match = /^\/oauth\/([^/]+)\/([^/]+)\/([^/]+)$/u.exec(url.pathname);
			if (match?.[1] && match[2] && match[3]) {
				account = match[1];
				host = match[2];
				try {
					state = decodeURIComponent(match[3]);
				} catch {}
			}
		}

		if (
			!account ||
			!host ||
			!state ||
			decodeAccountId(account)._tag === "None" ||
			decodeHostId(host)._tag === "None" ||
			url.search.length < 2
		) {
			return oauthCallbackHtmlResponse(200);
		}

		const resolvedOAuthNs = yield* resolveUnauthenticatedAccountNamespace(
			request,
			env,
			account,
			undefined,
			{ requireRegistered: true },
		);
		if (!resolvedOAuthNs.ok) return resolvedOAuthNs.response;
		const stub = resolvedOAuthNs.namespace.getByName(account);
		const recipientRes = yield* Effect.tryPromise({
			try: () =>
				stub.fetch(
					new Request("https://account.internal/internal/connector-callback/recipient", {
						method: "POST",
						headers: {
							"x-hudson-account": account,
							"content-type": "application/json",
						},
						body: JSON.stringify({ host }),
					}),
				),
			catch: () => null,
		}).pipe(Effect.orElseSucceed(() => null));

		if (!recipientRes?.ok) {
			return oauthCallbackHtmlResponse(recipientRes && recipientRes.status >= 500 ? 503 : 200);
		}
		const record = yield* Effect.tryPromise({
			try: () =>
				recipientRes.json() as Promise<{ readonly id?: string; readonly kx?: P256PublicJwk }>,
			catch: () => null,
		}).pipe(Effect.orElseSucceed(() => null));
		if (!record?.id || !record.kx) {
			return oauthCallbackHtmlResponse(503);
		}

		const recipientKx = record.kx;
		const recipientKey = yield* Effect.tryPromise({
			try: () =>
				crypto.subtle.importKey(
					"jwk",
					{ kty: "EC", crv: "P-256", x: recipientKx.x, y: recipientKx.y },
					{ name: "ECDH", namedCurve: "P-256" },
					true,
					[],
				),
			catch: () => null,
		}).pipe(Effect.orElseSucceed(() => null));
		if (!recipientKey) return oauthCallbackHtmlResponse(503);

		const sealedBox = yield* hpkeSeal({
			recipientPublicKey: recipientKey,
			info: "hudson/connector-callback/v1",
			aad: canonicalBytes({ account, host, state }),
			plaintext: TEXT_ENCODER.encode(url.search),
			kem: "p256",
			aead: "aes-256-gcm",
		}).pipe(Effect.result);

		if (sealedBox._tag === "Failure") {
			return oauthCallbackHtmlResponse(503);
		}
		const packed = new Uint8Array(
			sealedBox.success.enc.byteLength + sealedBox.success.ciphertext.byteLength,
		);
		packed.set(sealedBox.success.enc, 0);
		packed.set(sealedBox.success.ciphertext, sealedBox.success.enc.byteLength);

		const deposited = yield* Effect.tryPromise({
			try: () =>
				stub.fetch(
					new Request("https://account.internal/internal/connector-callback", {
						method: "POST",
						headers: {
							"x-hudson-account": account,
							"content-type": "application/json",
						},
						body: JSON.stringify({
							host,
							state,
							recipient: record.id,
							sealed: base64UrlEncode(packed),
						}),
					}),
				),
			catch: () => null,
		}).pipe(Effect.orElseSucceed(() => null));

		if (deposited?.status === 429) {
			return oauthCallbackHtmlResponse(429);
		}
		return oauthCallbackHtmlResponse(!deposited || deposited.status >= 500 ? 503 : 200);
	});
}

function handleKeeperRoute(
	request: Request,
	env: ControlWorkerEnv,
	explicitAccountId?: string,
): Effect.Effect<Response> {
	return Effect.gen(function* () {
		// invariant(AD-19): fail closed if KEEPER DO binding is unconfigured; never fall back to HUB
		if (!env.KEEPER) {
			return denyJson("keeper_unavailable", 503);
		}
		const keeperNs = env.KEEPER;
		const url = new URL(request.url);
		const match =
			/^\/v1\/keeper\/([^/]+)\/([a-z]+)$/u.exec(url.pathname) ??
			/^\/v1\/accounts\/[^/]+\/keepers\/([^/]+)\/([a-z]+)$/u.exec(url.pathname);
		const keeperId = match?.[1];
		const action = match?.[2];
		if (!keeperId || !action) return denyJson("not_found", 404);

		const ownerDeviceOnly = new Set(["arm", "disarm", "destroy", "create", "resume"]);
		const sandboxOnly = new Set(["beat", "checkpoint", "appoint"]);

		return yield* authorizeControlRequest(request, env, {
			scope: "cp:keeper",
			methods: ["POST", "GET"],
			bindJurisdiction: true,
			forward: (service, headers, claims) =>
				Effect.gen(function* () {
					if (explicitAccountId !== undefined && explicitAccountId !== claims.acct) {
						return denyJson("forbidden", 403);
					}
					const embeddedAccount = EMBEDDED_ACCOUNT_PATTERN.exec(keeperId)?.[1];
					if (embeddedAccount !== undefined && embeddedAccount !== claims.acct) {
						return denyJson("forbidden", 403);
					}
					// invariant(AD-19): verify live membership authority, revocation, epoch, and DPoP replay on AccountHub before touching env.KEEPER
					const authorityRes = yield* Effect.tryPromise({
						try: () =>
							service.fetch(
								new Request("https://hub.internal/_internal/authority/check", {
									method: "POST",
									headers,
								}),
							),
						catch: () => denyJson("hub_unavailable", 503),
					}).pipe(Effect.orElseSucceed(() => denyJson("hub_unavailable", 503)));
					if (!authorityRes.ok) {
						return authorityRes;
					}
					const verifiedAuthority = yield* Effect.tryPromise({
						try: () =>
							authorityRes.json() as Promise<{
								readonly ok?: boolean;
								readonly principalId?: string;
								readonly kind?: string;
								readonly epoch?: number;
							}>,
						catch: () => null,
					}).pipe(Effect.orElseSucceed(() => null));
					if (
						!verifiedAuthority?.ok ||
						!verifiedAuthority.kind ||
						typeof verifiedAuthority.epoch !== "number"
					) {
						return denyJson("forbidden", 403);
					}
					if (
						ownerDeviceOnly.has(action) &&
						verifiedAuthority.kind !== "device" &&
						verifiedAuthority.kind !== "browser"
					) {
						return denyJson("forbidden", 403);
					}
					if (
						sandboxOnly.has(action) &&
						verifiedAuthority.kind !== "sandbox" &&
						verifiedAuthority.kind !== "host"
					) {
						return denyJson("forbidden", 403);
					}
					const scopedKeeperId = keeperId.startsWith(`${claims.acct}:`)
						? keeperId
						: `${claims.acct}:${keeperId}`;
					const keeperHeaders = new Headers(headers);
					keeperHeaders.set("x-hudson-authority-verified", "1");
					keeperHeaders.set("x-hudson-verified-kind", verifiedAuthority.kind);
					keeperHeaders.set("x-hudson-verified-epoch", String(verifiedAuthority.epoch));
					const body =
						request.method === "GET"
							? undefined
							: yield* Effect.tryPromise({
									try: () => request.arrayBuffer(),
									catch: () => new ArrayBuffer(0),
								}).pipe(Effect.orElseSucceed(() => new ArrayBuffer(0)));
					return yield* Effect.tryPromise({
						try: () =>
							keeperNs.getByName(scopedKeeperId).fetch(
								new Request(request.url, {
									method: request.method,
									headers: keeperHeaders,
									...(body !== undefined ? { body } : {}),
								}),
							),
						catch: () => denyJson("keeper_unavailable", 503),
					}).pipe(Effect.orElseSucceed(() => denyJson("keeper_unavailable", 503)));
				}),
		});
	});
}

export function handleControlFetch(
	request: Request,
	env: ControlWorkerEnv,
): Effect.Effect<Response> {
	return Effect.gen(function* () {
		const url = new URL(request.url);
		const appsCheck = isRequestFromAppsOrigin(request, env.DEPLOYMENT_ORIGIN, env.APPS_ORIGIN);
		// invariant(AD-16): control router rejects requests arriving at the apps origin AND /v1 requests carrying the apps Origin (including misconfigured/trailing-dot origins)
		if (appsCheck.atAppsHost) {
			return denyJson("apps_origin_forbidden", 403);
		}
		if (
			url.pathname.startsWith("/v1/") &&
			(appsCheck.carriesAppsOrigin || (appsCheck.misconfigured && appsCheck.unparseable))
		) {
			return denyJson("apps_origin_forbidden", 403);
		}

		return yield* withMobileEnrollmentCors(request, () =>
			Effect.gen(function* () {
				const accessDenied = yield* verifyAccessGate(request, env);
				if (accessDenied) return accessDenied;

				const path = url.pathname;
				const zone = env.ROOM_ZONE_ORIGIN && URL.parse(env.ROOM_ZONE_ORIGIN);
				if (zone && url.hostname.endsWith(`.${zone.hostname}`)) {
					let decodedPath: string;
					try {
						decodedPath = decodeURIComponent(path);
					} catch {
						return denyJson("room_route_forbidden", 400);
					}
					for (let i = 0; i < decodedPath.length; i += 1) {
						const code = decodedPath.charCodeAt(i);
						if (code < 0x20 || code === 0x7f || code === 0x5c) {
							return denyJson("room_route_forbidden", 400);
						}
					}
					const segments: string[] = [];
					for (const segment of decodedPath.split("/")) {
						if (!segment || segment === ".") continue;
						if (segment === "..") {
							if (segments.length > 0) segments.pop();
							continue;
						}
						segments.push(segment);
					}
					const canonicalPath = `/${segments.join("/")}`;
					if (
						url.protocol !== "https:" ||
						url.port !== zone.port ||
						!/^r-[0-9a-f]{48}$/u.test(url.hostname.slice(0, -zone.hostname.length - 1)) ||
						canonicalPath === "/room/bootstrap" ||
						canonicalPath.startsWith("/room/bootstrap/") ||
						!["GET", "POST"].includes(request.method)
					)
						return denyJson("room_route_forbidden", 403);
					const roomIngress = env.ROOM_INGRESS;
					if (!roomIngress) return denyJson("room_unavailable", 503);
					const headers = sanitizeForwardedHeaders(request.headers);
					headers.delete("cf-access-jwt-assertion");
					const incomingAuth = request.headers.get("authorization");
					if (incomingAuth && /^Bearer [A-Za-z0-9.]+$/u.test(incomingAuth)) {
						headers.set("authorization", incomingAuth);
					}
					headers.set("x-hudson-room-origin", url.origin);
					const canonicalUrl = new URL(url.href);
					canonicalUrl.pathname = canonicalPath;
					return yield* Effect.promise(() =>
						roomIngress
							.fetch(
								new Request(canonicalUrl.href, {
									method: request.method,
									headers,
									...(request.method === "POST" && request.body ? { body: request.body } : {}),
									redirect: "manual",
								}),
							)
							.catch(() => denyJson("room_unavailable", 503)),
					);
				}
				const assets = env.ASSETS;
				if (
					request.method === "GET" &&
					assets &&
					/^\/(?:assets\/|src\/|worker\/|chief$|today$|t\/|p\/)/u.test(path)
				)
					return yield* Effect.promise(() => assets.fetch(request));
				const handoff = decisionHandoff(
					request,
					env.DEPLOYMENT_ORIGIN,
					env.TICKET_KEY,
					env.ROOM_ZONE_ORIGIN,
				);
				if (handoff) return handoff;

				if (path === "/v1/version") {
					if (request.method !== "GET") {
						return new Response(null, { status: 405, headers: { Allow: "GET" } });
					}
					return versionDescriptorResponse(200);
				}

				if (path === "/.well-known/jwks.json") {
					if (request.method !== "GET") {
						return new Response(null, { status: 405, headers: { Allow: "GET" } });
					}
					const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
					const keys = yield* Effect.tryPromise({
						try: async () => {
							const sigKeys = await new TokenSigningKeys(env.TOKEN_SIGNING_KEY).publicKeys(
								nowSeconds,
							);
							if (env.KEEPER_DEPLOYMENT_KEY) {
								await keeperDeploymentKeys(env.KEEPER_DEPLOYMENT_KEY);
							}
							return sigKeys;
						},
						catch: () => null,
					}).pipe(Effect.orElseSucceed(() => null));
					if (!keys) return denyJson("keys_unavailable", 503);
					return Response.json(
						{ keys },
						{ status: 200, headers: { "cache-control": "public, max-age=300" } },
					);
				}

				if (path === "/v1/register") {
					return yield* handleRegister(request, env);
				}

				if (path === "/pair") {
					return handlePasskeyPairPage(request);
				}

				if (path === "/v1/passkeys/discover" || path.startsWith("/v1/passkeys/discover/")) {
					return yield* handlePasskeyDiscovery(request, env);
				}

				if (path === "/v1/token") {
					return yield* authorizeControlRequest(request, env);
				}

				if (path === "/v1/hub/ticket" || path === "/v1/ws" || path === "/v1/hub") {
					return yield* handleSocketTicketAndUpgrade(request, env);
				}

				if (path === "/v1/cmd") {
					return yield* authorizeControlRequest(request, env, {
						scope: "cp:mail",
						methods: ["POST"],
						bindJurisdiction: true,
					});
				}

				if (path === "/v1/pairings" || path.startsWith("/v1/pairings/")) {
					return yield* handlePairingRoute(request, env);
				}

				if (path === "/v1/device-codes" || path.startsWith("/v1/device-codes/")) {
					return yield* handleDeviceCodeRoute(request, env);
				}

				if (path.startsWith("/v1/blobs/")) {
					return yield* handleBlobRelay(request, env);
				}

				if (path.startsWith("/v1/keeper/")) {
					return yield* handleKeeperRoute(request, env);
				}

				if (path === "/v1/oauth/callback" || path.startsWith("/oauth/")) {
					return yield* handleConnectorOAuthCallback(request, env);
				}

				const mediaShortMatch = /^\/m\/([^/]+)$/u.exec(path);
				if (mediaShortMatch?.[1]) {
					const rawTicket = mediaShortMatch[1];
					const accountId = url.searchParams.get("account") ?? "";
					const hash = url.searchParams.get("hash") ?? "";
					const expires = url.searchParams.get("expires");
					if (decodeAccountId(accountId)._tag === "None") {
						return denyJson("forbidden", 403);
					}
					return yield* serveSignedMedia(request, env, accountId, hash, expires, rawTicket);
				}

				const accountMediaMatch = /^\/v1\/accounts\/([^/]+)\/channels\/media\/([^/]+)$/u.exec(path);
				if (accountMediaMatch?.[1] && accountMediaMatch[2]) {
					const accountId = accountMediaMatch[1];
					const hash = accountMediaMatch[2];
					if (decodeAccountId(accountId)._tag === "None") {
						return denyJson("forbidden", 403);
					}
					return yield* serveSignedMedia(
						request,
						env,
						accountId,
						hash,
						url.searchParams.get("expires"),
						url.searchParams.get("ticket"),
					);
				}

				const hookMatch = /^\/h\/([^/]+)(?:(?:\/otlp)?\/v1\/(logs|traces))?$/u.exec(path);
				if (hookMatch?.[1]) {
					const token = hookMatch[1];
					const otlpSignal = hookMatch[2];
					const hookAllowed = yield* checkRateLimit(
						env.HOOK_LIMIT,
						`hook:${hookTokenDigest(token)}`,
					);
					if (!hookAllowed) return denyJson("rate_limited", 429);
					if (request.method !== "POST" && request.method !== "GET") {
						return new Response(null, { status: 405, headers: { Allow: "POST, GET" } });
					}
					const authHeader = request.headers.get("authorization");
					const bearerMatch = authHeader?.match(/^Bearer +([^\s,]+)$/iu);
					if (otlpSignal && !bearerMatch?.[1]) {
						return denyJson("unauthorized", 401);
					}
					const headers = sanitizeForwardedHeaders(request.headers);
					headers.set("x-hudson-hook-token", token);
					if (otlpSignal) {
						headers.set("x-hudson-otlp-signal", otlpSignal);
					}
					if (bearerMatch?.[1]) {
						headers.set("x-hudson-otlp-bearer", bearerMatch[1]);
					}
					const body =
						request.method === "GET"
							? undefined
							: yield* Effect.tryPromise({
									try: () => request.arrayBuffer(),
									catch: () => new ArrayBuffer(0),
								}).pipe(Effect.orElseSucceed(() => new ArrayBuffer(0)));

					const explicitAccountParam = url.searchParams.get("account");
					if (explicitAccountParam && decodeAccountId(explicitAccountParam)._tag === "Some") {
						const resolvedHookNs = yield* resolveUnauthenticatedAccountNamespace(
							request,
							env,
							explicitAccountParam,
							undefined,
							{ requireRegistered: true },
						);
						if (!resolvedHookNs.ok) return resolvedHookNs.response;
						headers.set("x-hudson-account", explicitAccountParam);
						headers.set("x-hudson-account-jurisdiction", resolvedHookNs.jurisdiction);
						return yield* Effect.tryPromise({
							try: () =>
								resolvedHookNs.namespace.getByName(explicitAccountParam).fetch(
									new Request(request.url, {
										method: request.method,
										headers,
										...(body !== undefined ? { body } : {}),
									}),
								),
							catch: () => denyJson("ingress_unavailable", 503),
						}).pipe(Effect.orElseSucceed(() => denyJson("ingress_unavailable", 503)));
					}

					if (!HOOK_TOKEN_PATTERN.test(token)) {
						return denyJson("not_found", 404);
					}

					if (env.SHARD) {
						const shard = env.SHARD;
						const tokenDigest = hookTokenDigest(token);
						const digestStub = shard.getByName(shardBucketName("hook-idx", tokenDigest));
						const routeRes = yield* Effect.tryPromise({
							try: () =>
								digestStub.fetch(
									new Request(`https://shard.internal/__hudson/hook-route-digest/${tokenDigest}`),
								),
							catch: () => null,
						}).pipe(Effect.orElseSucceed(() => null));
						if (routeRes?.ok) {
							const route = yield* Effect.tryPromise({
								try: () =>
									routeRes.json() as Promise<{
										readonly accountId?: string;
										readonly jurisdiction?: "default" | "eu";
										readonly hookId?: string;
										readonly source?: string;
									}>,
								catch: () => null,
							}).pipe(Effect.orElseSucceed(() => null));
							if (route?.accountId && decodeAccountId(route.accountId)._tag === "Some") {
								if (route.source === "otlp" && !bearerMatch?.[1]) {
									return denyJson("unauthorized", 401);
								}
								const acctId = route.accountId;
								headers.set("x-hudson-account", acctId);
								if (route.hookId) headers.set("x-hudson-hook", route.hookId);
								const ns = selectAccountNamespace(
									request,
									env.HUB,
									route.jurisdiction ?? "default",
								);
								if (!ns) return denyJson("invalid_jurisdiction", 400);
								return yield* Effect.tryPromise({
									try: () =>
										ns.namespace.getByName(acctId).fetch(
											new Request(request.url, {
												method: request.method,
												headers,
												...(body !== undefined ? { body } : {}),
											}),
										),
									catch: () => denyJson("ingress_unavailable", 503),
								}).pipe(Effect.orElseSucceed(() => denyJson("ingress_unavailable", 503)));
							}
						}
						return denyJson("not_found", 404);
					}
					return denyJson("not_found", 404);
				}

				const channelMatch = /^\/ch\/([^/]+)$/u.exec(path);
				if (channelMatch?.[1]) {
					const bindingId = channelMatch[1];
					const chAllowed = yield* checkRateLimit(env.HOOK_LIMIT, `ch:${bindingId}`);
					if (!chAllowed) return denyJson("rate_limited", 429);
					if (!CHANNEL_BINDING_ID_PATTERN.test(bindingId)) {
						return denyJson("not_found", 404);
					}
					const headers = sanitizeForwardedHeaders(request.headers);
					headers.set("x-hudson-channel-binding", bindingId);
					const body =
						request.method === "GET"
							? undefined
							: yield* Effect.tryPromise({
									try: () => request.arrayBuffer(),
									catch: () => new ArrayBuffer(0),
								}).pipe(Effect.orElseSucceed(() => new ArrayBuffer(0)));

					const gatewayNs = env.GATEWAY ?? env.CHANNELS;
					if (gatewayNs) {
						let targetGatewayNs = gatewayNs;
						if (env.SHARD) {
							const shard = env.SHARD;
							const routeRes = yield* Effect.tryPromise({
								try: () =>
									shard
										.getByName(shardBucketName("binding-idx", bindingId))
										.fetch(
											new Request(
												`https://shard.internal/__hudson/channel-binding-route/${bindingId}`,
											),
										),
								catch: () => null,
							}).pipe(Effect.orElseSucceed(() => null));
							if (!routeRes?.ok) {
								return denyJson("not_found", 404);
							}
							const route = yield* Effect.tryPromise({
								try: () =>
									routeRes.json() as Promise<{
										readonly accountId?: string;
										readonly jurisdiction?: "default" | "eu";
									}>,
								catch: () => null,
							}).pipe(Effect.orElseSucceed(() => null));
							if (!route?.accountId) {
								return denyJson("not_found", 404);
							}
							if (route.jurisdiction === "eu") {
								targetGatewayNs = selectScopedNamespace(gatewayNs, "eu");
							}
						} else {
							const nsHint = selectAccountNamespace(request, gatewayNs);
							if (nsHint) targetGatewayNs = nsHint.namespace;
						}
						return yield* Effect.tryPromise({
							try: () =>
								targetGatewayNs.getByName(bindingId).fetch(
									new Request(request.url, {
										method: request.method,
										headers,
										...(body !== undefined ? { body } : {}),
									}),
								),
							catch: () => denyJson("channel_unavailable", 503),
						}).pipe(Effect.orElseSucceed(() => denyJson("channel_unavailable", 503)));
					}
					const explicitAccount = url.searchParams.get("account");
					if (explicitAccount && decodeAccountId(explicitAccount)._tag === "Some") {
						const resolvedChNs = yield* resolveUnauthenticatedAccountNamespace(
							request,
							env,
							explicitAccount,
							undefined,
							{ requireRegistered: true },
						);
						if (!resolvedChNs.ok) return resolvedChNs.response;
						headers.set("x-hudson-account", explicitAccount);
						headers.set("x-hudson-account-jurisdiction", resolvedChNs.jurisdiction);
						return yield* Effect.tryPromise({
							try: () =>
								resolvedChNs.namespace.getByName(explicitAccount).fetch(
									new Request(request.url, {
										method: request.method,
										headers,
										...(body !== undefined ? { body } : {}),
									}),
								),
							catch: () => denyJson("channel_unavailable", 503),
						}).pipe(Effect.orElseSucceed(() => denyJson("channel_unavailable", 503)));
					}
					return denyJson("channel_unavailable", 503);
				}

				const accountRouteMatch = /^\/v1\/accounts\/([^/]+)\/(.+)$/u.exec(path);
				if (accountRouteMatch?.[1] && accountRouteMatch[2]) {
					const accountId = accountRouteMatch[1];
					const subRoute = accountRouteMatch[2];
					if (decodeAccountId(accountId)._tag === "None") {
						return denyJson("invalid_account", 400);
					}
					if (subRoute.startsWith("keepers/")) {
						return yield* handleKeeperRoute(request, env, accountId);
					}
					const isRecoveryCandidatePath =
						subRoute === "log" ||
						subRoute === "recovery-wrap" ||
						subRoute.startsWith("keys/") ||
						subRoute.startsWith("key-wraps");
					if (
						!request.headers.has("authorization") &&
						request.headers.has("dpop") &&
						isRecoveryCandidatePath
					) {
						return yield* authorizeBareRecovery(request, env, accountId);
					}
					if (subRoute === "events" || subRoute.startsWith("events/")) {
						return yield* authorizeControlRequest(request, env, {
							account: accountId,
							scope: "cp:events",
							methods: ["GET", "POST", "DELETE"],
							bindJurisdiction: true,
							forward: (service, headers, claims) =>
								Effect.gen(function* () {
									const rawBody =
										request.method === "GET" || request.method === "HEAD"
											? undefined
											: yield* Effect.tryPromise({
													try: () => request.text(),
													catch: () => "",
												}).pipe(Effect.orElseSucceed(() => ""));
									const jurisdiction = extractClaimsJurisdiction(claims) ?? "default";

									if (
										subRoute === "events/offers" ||
										subRoute === "events/offers/ack" ||
										subRoute === "events/offers/nack" ||
										/^events\/offers\/[^/]+\/payload$/u.test(subRoute)
									) {
										return yield* Effect.tryPromise({
											try: () =>
												service.fetch(
													new Request(request.url, {
														method: request.method,
														headers,
														...(rawBody !== undefined ? { body: rawBody } : {}),
													}),
												),
											catch: () => denyJson("hub_unavailable", 503),
										}).pipe(Effect.orElseSucceed(() => denyJson("hub_unavailable", 503)));
									}

									if (subRoute === "events/email-routes" && request.method === "POST") {
										const hookKey = env.HOOK_URL_KEY?.trim();
										if (!hookKey) {
											return denyJson("misconfigured", 503);
										}
										if (!env.SHARD) {
											return denyJson("ingress_unavailable", 503);
										}
										let emailReq: {
											readonly slug?: unknown;
											readonly hookId?: unknown;
											readonly token?: unknown;
											readonly maxBodyBytes?: unknown;
										};
										try {
											emailReq = JSON.parse(rawBody ?? "") as typeof emailReq;
										} catch {
											return denyJson("invalid_request", 400);
										}
										const slug =
											typeof emailReq.slug === "string" ? emailReq.slug.trim().toLowerCase() : "";
										const hookIdOpt = decodeHookId(emailReq.hookId);
										if (!EMAIL_SLUG_PATTERN.test(slug) || hookIdOpt._tag === "None") {
											return denyJson("invalid_request", 400);
										}
										const hookId = hookIdOpt.value;
										let maxBodyBytes: number | undefined;
										if (emailReq.maxBodyBytes !== undefined) {
											if (
												typeof emailReq.maxBodyBytes !== "number" ||
												!Number.isSafeInteger(emailReq.maxBodyBytes) ||
												emailReq.maxBodyBytes < 1
											) {
												return denyJson("invalid_request", 400);
											}
											maxBodyBytes = emailReq.maxBodyBytes;
										}
										const authRes = yield* Effect.tryPromise({
											try: () =>
												service.fetch(
													new Request("https://hub.internal/_internal/authority/check", {
														method: "POST",
														headers,
													}),
												),
											catch: () => denyJson("hub_unavailable", 503),
										}).pipe(Effect.orElseSucceed(() => denyJson("hub_unavailable", 503)));
										if (!authRes.ok) return authRes;

										const keyBytes = TEXT_ENCODER.encode(hookKey);
										let effectiveToken: string;
										if (typeof emailReq.token === "string" && emailReq.token.length > 0) {
											if (!verifyHookPublicToken(keyBytes, accountId, hookId, emailReq.token)) {
												return denyJson("forbidden", 403);
											}
											effectiveToken = emailReq.token;
										} else {
											effectiveToken = createHookPublicToken(keyBytes, accountId, hookId);
										}

										const shard = env.SHARD;
										const putRes = yield* Effect.tryPromise({
											try: () =>
												shard.getByName(shardBucketName("email-idx", slug)).fetch(
													new Request(`https://shard.internal/__hudson/email-route/${slug}`, {
														method: "PUT",
														headers: { "content-type": "application/json" },
														body: JSON.stringify({
															accountId,
															jurisdiction,
															hookId,
															token: effectiveToken,
															...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
														}),
													}),
												),
											catch: () => null,
										}).pipe(Effect.orElseSucceed(() => null));
										if (!putRes) return denyJson("ingress_unavailable", 503);
										if (putRes.status === 403) return denyJson("forbidden", 403);
										if (!putRes.ok) return putRes;
										const savedRoute = yield* Effect.tryPromise({
											try: () => putRes.json() as Promise<Record<string, unknown>>,
											catch: () => ({}),
										}).pipe(Effect.orElseSucceed(() => ({})));
										const emailAddress = env.INBOUND_EMAIL_DOMAIN
											? `${slug}+${effectiveToken}@${env.INBOUND_EMAIL_DOMAIN}`
											: `${slug}+${effectiveToken}`;
										return Response.json(
											{
												...savedRoute,
												token: effectiveToken,
												emailSlug: slug,
												emailAddress,
											},
											{ status: 201, headers: { "cache-control": "no-store" } },
										);
									}

									let parsedHookInput:
										| ({
												readonly hookId?: string;
												readonly provider?: string;
												readonly token?: string;
												readonly emailSlug?: unknown;
												readonly maxBodyBytes?: number;
										  } & Record<string, unknown>)
										| undefined;
									let forwardBody = rawBody;
									let mintedToken: string | undefined;
									let effectiveToken: string | undefined;
									let normalizedEmailSlug: string | undefined;

									if (subRoute === "events" && request.method === "POST") {
										const hookKey = env.HOOK_URL_KEY?.trim();
										if (!hookKey) {
											return denyJson("misconfigured", 503);
										}
										try {
											parsedHookInput = JSON.parse(rawBody ?? "") as typeof parsedHookInput;
										} catch {
											return denyJson("invalid_request", 400);
										}
										if (
											!parsedHookInput ||
											typeof parsedHookInput !== "object" ||
											Array.isArray(parsedHookInput)
										) {
											return denyJson("invalid_request", 400);
										}
										if (parsedHookInput.emailSlug !== undefined) {
											if (typeof parsedHookInput.emailSlug !== "string") {
												return denyJson("invalid_request", 400);
											}
											const slug = parsedHookInput.emailSlug.trim().toLowerCase();
											if (!EMAIL_SLUG_PATTERN.test(slug)) {
												return denyJson("invalid_request", 400);
											}
											if (!env.SHARD) {
												return denyJson("ingress_unavailable", 503);
											}
											normalizedEmailSlug = slug;
										}
										// invariant(R11): verify cryptographic hook-token ownership or mint server-side signed token before registering
										const keyBytes = TEXT_ENCODER.encode(hookKey);
										if (
											typeof parsedHookInput.token === "string" &&
											parsedHookInput.token.length > 0
										) {
											effectiveToken = parsedHookInput.token;
											if (
												typeof parsedHookInput.hookId === "string" &&
												parsedHookInput.hookId.length > 0
											) {
												const validToken = verifyHookPublicToken(
													keyBytes,
													accountId,
													parsedHookInput.hookId,
													effectiveToken,
												);
												headers.set("x-hudson-hook-token-valid", validToken ? "1" : "0");
											}
										} else if (
											typeof parsedHookInput.hookId === "string" &&
											parsedHookInput.hookId.length > 0
										) {
											mintedToken = createHookPublicToken(
												keyBytes,
												accountId,
												parsedHookInput.hookId,
											);
											effectiveToken = mintedToken;
											headers.set("x-hudson-hook-token-valid", "1");
											forwardBody = JSON.stringify({ ...parsedHookInput, token: mintedToken });
										}

										if (env.SHARD && effectiveToken) {
											const shard = env.SHARD;
											const digest = hookTokenDigest(effectiveToken);
											const existingRes = yield* Effect.tryPromise({
												try: () =>
													shard
														.getByName(shardBucketName("hook-idx", digest))
														.fetch(
															new Request(
																`https://shard.internal/__hudson/hook-route-digest/${digest}`,
															),
														),
												catch: () => null,
											}).pipe(Effect.orElseSucceed(() => null));
											if (existingRes?.ok) {
												const existing = yield* Effect.tryPromise({
													try: () => existingRes.json() as Promise<{ readonly accountId?: string }>,
													catch: () => null,
												}).pipe(Effect.orElseSucceed(() => null));
												if (existing?.accountId && existing.accountId !== accountId) {
													return denyJson("forbidden", 403);
												}
											}
										}
										if (env.SHARD && normalizedEmailSlug) {
											const shard = env.SHARD;
											const slug = normalizedEmailSlug;
											const existingEmailRes = yield* Effect.tryPromise({
												try: () =>
													shard
														.getByName(shardBucketName("email-idx", slug))
														.fetch(
															new Request(`https://shard.internal/__hudson/email-route/${slug}`),
														),
												catch: () => null,
											}).pipe(Effect.orElseSucceed(() => null));
											if (existingEmailRes?.ok) {
												const existing = yield* Effect.tryPromise({
													try: () =>
														existingEmailRes.json() as Promise<{ readonly accountId?: string }>,
													catch: () => null,
												}).pipe(Effect.orElseSucceed(() => null));
												if (existing?.accountId && existing.accountId !== accountId) {
													return denyJson("forbidden", 403);
												}
											}
										}
									}

									const upstream = yield* Effect.tryPromise({
										try: () =>
											service.fetch(
												new Request(request.url, {
													method: request.method,
													headers,
													...(forwardBody !== undefined ? { body: forwardBody } : {}),
												}),
											),
										catch: () => denyJson("hub_unavailable", 503),
									}).pipe(Effect.orElseSucceed(() => denyJson("hub_unavailable", 503)));

									const rollbackHook = (hookId: string) => {
										const rollbackHeaders = new Headers(headers);
										rollbackHeaders.set("x-hudson-rollback", "1");
										return Effect.tryPromise({
											try: () =>
												service.fetch(
													new Request(
														`https://hub.internal/v1/accounts/${accountId}/events/${hookId}`,
														{
															method: "DELETE",
															headers: rollbackHeaders,
														},
													),
												),
											catch: () => null,
										}).pipe(Effect.ignore);
									};

									if (upstream.ok) {
										if (subRoute === "events" && request.method === "POST") {
											const created = yield* Effect.tryPromise({
												try: () =>
													upstream.clone().json() as Promise<
														{
															readonly hookId?: string;
															readonly provider?: string;
															readonly tokenDigest?: string;
															readonly sourceRevision?: number;
															readonly maxBodyBytes?: number;
														} & Record<string, unknown>
													>,
												catch: () => null,
											}).pipe(Effect.orElseSucceed(() => null));
											if (env.SHARD && created?.hookId && created.tokenDigest) {
												const shard = env.SHARD;
												const digest = created.tokenDigest;
												const hookId = created.hookId;
												const putRes = yield* Effect.tryPromise({
													try: () =>
														shard.getByName(shardBucketName("hook-idx", digest)).fetch(
															new Request(
																`https://shard.internal/__hudson/hook-route-digest/${digest}`,
																{
																	method: "PUT",
																	headers: { "content-type": "application/json" },
																	body: JSON.stringify({
																		accountId,
																		jurisdiction,
																		hookId,
																		source: created.provider,
																		...(created.sourceRevision !== undefined
																			? { sourceRevision: created.sourceRevision }
																			: {}),
																	}),
																},
															),
														),
													catch: () => null,
												}).pipe(Effect.orElseSucceed(() => null));
												if (putRes && putRes.status === 403) {
													yield* rollbackHook(hookId);
													return denyJson("forbidden", 403);
												}
												if (normalizedEmailSlug && effectiveToken) {
													const slug = normalizedEmailSlug;
													const emailToken = effectiveToken;
													const emailPutRes = yield* Effect.tryPromise({
														try: () =>
															shard.getByName(shardBucketName("email-idx", slug)).fetch(
																new Request(`https://shard.internal/__hudson/email-route/${slug}`, {
																	method: "PUT",
																	headers: { "content-type": "application/json" },
																	body: JSON.stringify({
																		accountId,
																		jurisdiction,
																		hookId,
																		token: emailToken,
																		...(created.maxBodyBytes !== undefined
																			? { maxBodyBytes: created.maxBodyBytes }
																			: {}),
																	}),
																}),
															),
														catch: () => null,
													}).pipe(Effect.orElseSucceed(() => null));
													if (emailPutRes && emailPutRes.status === 403) {
														yield* Effect.tryPromise({
															try: () =>
																shard.getByName(shardBucketName("hook-idx", digest)).fetch(
																	new Request(
																		`https://shard.internal/__hudson/hook-route-digest/${digest}`,
																		{
																			method: "DELETE",
																			headers: { "x-hudson-account": accountId },
																		},
																	),
																),
															catch: () => null,
														}).pipe(Effect.ignore);
														yield* rollbackHook(hookId);
														return denyJson("forbidden", 403);
													}
												}
											}
											if (
												created &&
												(mintedToken !== undefined || normalizedEmailSlug !== undefined)
											) {
												const emailAddress =
													normalizedEmailSlug !== undefined && effectiveToken !== undefined
														? env.INBOUND_EMAIL_DOMAIN
															? `${normalizedEmailSlug}+${effectiveToken}@${env.INBOUND_EMAIL_DOMAIN}`
															: `${normalizedEmailSlug}+${effectiveToken}`
														: undefined;
												return Response.json(
													{
														...created,
														...(mintedToken !== undefined
															? {
																	token: mintedToken,
																	hookUrl: `${url.origin}/h/${mintedToken}`,
																}
															: {}),
														...(normalizedEmailSlug !== undefined
															? { emailSlug: normalizedEmailSlug }
															: {}),
														...(emailAddress !== undefined ? { emailAddress } : {}),
													},
													{ status: 201, headers: { "cache-control": "no-store" } },
												);
											}
										} else if (env.SHARD && request.method === "DELETE") {
											const shard = env.SHARD;
											const deleted = yield* Effect.tryPromise({
												try: () =>
													upstream.clone().json() as Promise<{ readonly tokenDigest?: string }>,
												catch: () => null,
											}).pipe(Effect.orElseSucceed(() => null));
											if (deleted?.tokenDigest) {
												const digest = deleted.tokenDigest;
												yield* Effect.tryPromise({
													try: () =>
														shard.getByName(shardBucketName("hook-idx", digest)).fetch(
															new Request(
																`https://shard.internal/__hudson/hook-route-digest/${digest}`,
																{
																	method: "DELETE",
																	headers: { "x-hudson-account": accountId },
																},
															),
														),
													catch: () => null,
												}).pipe(Effect.ignore);
											}
										}
									}
									return upstream;
								}),
						});
					}
					if (subRoute === "channels" || subRoute.startsWith("channels/")) {
						return yield* authorizeControlRequest(request, env, {
							account: accountId,
							scope: "cp:channels",
							methods: ["GET", "POST", "DELETE"],
							bindJurisdiction: true,
							forward: (service, headers, claims) =>
								Effect.gen(function* () {
									if (subRoute === "channels/media" && request.method === "POST") {
										const authRes = yield* Effect.tryPromise({
											try: () =>
												service.fetch(
													new Request("https://hub.internal/_internal/authority/check", {
														method: "POST",
														headers,
													}),
												),
											catch: () => denyJson("hub_unavailable", 503),
										}).pipe(Effect.orElseSucceed(() => denyJson("hub_unavailable", 503)));
										if (!authRes.ok) return authRes;
										const verified = yield* Effect.tryPromise({
											try: () =>
												authRes.json() as Promise<{
													readonly ok?: boolean;
													readonly principalId?: string;
													readonly kind?: string;
												}>,
											catch: () => null,
										}).pipe(Effect.orElseSucceed(() => null));
										if (
											!verified?.ok ||
											!verified.principalId ||
											(verified.kind !== "host" && verified.kind !== "device")
										)
											return denyJson("forbidden", 403);
										if (!env.HOOK_URL_KEY || !env.BLOBS) return denyJson("media_unavailable", 503);
										const raw = yield* Effect.tryPromise({
											try: async () => new Uint8Array(await request.arrayBuffer()),
											catch: () => null,
										}).pipe(Effect.orElseSucceed(() => null));
										if (!raw || raw.byteLength === 0) return denyJson("invalid_request", 400);
										if (raw.byteLength > MAX_CHANNEL_MEDIA_BYTES)
											return denyJson("payload_too_large", 413);
										const hash = sha256Hex(raw);
										const expectedHash = request.headers.get("x-hudson-sha256")?.trim();
										if (expectedHash && expectedHash !== hash)
											return denyJson("hash_mismatch", 400);
										const r2Key = mediaObjectKey(accountId, hash);
										const contentType =
											request.headers.get("content-type")?.split(";")[0]?.trim() ||
											"application/octet-stream";
										const blobs = env.BLOBS;
										const stored = yield* Effect.tryPromise({
											try: () => blobs.put(r2Key, raw, { customMetadata: { contentType } }),
											catch: () => null,
										}).pipe(Effect.orElseSucceed(() => null));
										if (stored === null) return denyJson("media_unavailable", 503);
										const nowMs = yield* Clock.currentTimeMillis;
										const expiresAt = nowMs + CHANNEL_MEDIA_TICKET_MAX_LIFETIME_MS;
										const ticket = mintMediaTicketMac(accountId, env.HOOK_URL_KEY, hash, expiresAt);
										if (!ticket) return denyJson("media_unavailable", 503);
										const origin = new URL(request.url).origin;
										const mediaUrl = `${origin}/v1/accounts/${encodeURIComponent(accountId)}/channels/media/${hash}?expires=${expiresAt}&ticket=${encodeURIComponent(ticket)}`;
										return Response.json(
											{ hash, r2Key, bytes: raw.byteLength, expiresAt, url: mediaUrl },
											{ status: 201, headers: { "cache-control": "no-store" } },
										);
									}
									const gatewayNs = env.GATEWAY ?? env.CHANNELS;
									const jurisdiction = extractClaimsJurisdiction(claims) ?? "default";
									const scopedGatewayNs = gatewayNs
										? selectScopedNamespace(gatewayNs, jurisdiction)
										: undefined;

									const linkCodeMatch = /^channels\/bindings\/([^/]+)\/link-code$/u.exec(subRoute);
									const identitiesMatch = /^channels\/bindings\/([^/]+)\/identities$/u.exec(
										subRoute,
									);
									const offersMatch = /^channels\/bindings\/([^/]+)\/offers(?:\/(flush))?$/u.exec(
										subRoute,
									);
									const offerAckMatch = /^channels\/bindings\/([^/]+)\/offers\/([^/]+)\/ack$/u.exec(
										subRoute,
									);
									const decisionMatch = /^channels\/bindings\/([^/]+)\/decisions$/u.exec(subRoute);
									const epochMatch = /^channels\/bindings\/([^/]+)\/epoch$/u.exec(subRoute);
									const outputMatch = /^channels\/bindings\/([^/]+)\/output$/u.exec(subRoute);

									if (
										(decisionMatch?.[1] ||
											linkCodeMatch?.[1] ||
											identitiesMatch?.[1] ||
											offersMatch?.[1] ||
											offerAckMatch?.[1] ||
											outputMatch?.[1] ||
											epochMatch?.[1]) &&
										scopedGatewayNs
									) {
										const authRes = yield* Effect.tryPromise({
											try: () =>
												service.fetch(
													new Request("https://hub.internal/_internal/authority/check", {
														method: "POST",
														headers,
													}),
												),
											catch: () => denyJson("hub_unavailable", 503),
										}).pipe(Effect.orElseSucceed(() => denyJson("hub_unavailable", 503)));
										if (!authRes.ok) return authRes;
										const verified = yield* Effect.tryPromise({
											try: () =>
												authRes.json() as Promise<{
													readonly ok?: boolean;
													readonly principalId?: string;
													readonly kind?: string;
													readonly role?: string;
													readonly hostId?: string;
												}>,
											catch: () => null,
										}).pipe(Effect.orElseSucceed(() => null));
										if (!verified?.ok || !verified.principalId) {
											return denyJson("forbidden", 403);
										}

										const targetBindingId =
											decisionMatch?.[1] ??
											linkCodeMatch?.[1] ??
											identitiesMatch?.[1] ??
											offersMatch?.[1] ??
											offerAckMatch?.[1] ??
											outputMatch?.[1] ??
											(epochMatch?.[1] as string);
										if (!CHANNEL_BINDING_ID_PATTERN.test(targetBindingId)) {
											return denyJson("not_found", 404);
										}
										// invariant(AD-32): verify binding exists and belongs to caller's account in bounded shard index before instantiating ChannelGatewayObject
										if (env.SHARD) {
											const shard = env.SHARD;
											const routeRes = yield* Effect.tryPromise({
												try: () =>
													shard
														.getByName(shardBucketName("binding-idx", targetBindingId))
														.fetch(
															new Request(
																`https://shard.internal/__hudson/channel-binding-route/${targetBindingId}`,
															),
														),
												catch: () => null,
											}).pipe(Effect.orElseSucceed(() => null));
											if (!routeRes) {
												return denyJson("channel_unavailable", 503);
											}
											if (routeRes.status === 404) {
												return denyJson("not_found", 404);
											}
											if (!routeRes.ok) {
												return denyJson("channel_unavailable", 503);
											}
											const route = yield* Effect.tryPromise({
												try: () => routeRes.json() as Promise<{ readonly accountId?: string }>,
												catch: () => null,
											}).pipe(Effect.orElseSucceed(() => null));
											if (!route?.accountId || route.accountId !== accountId) {
												return denyJson("forbidden", 403);
											}
										}
										const gwHeaders = new Headers({
											"x-hudson-account": accountId,
											"content-type": "application/json",
										});
										if (verified.kind) {
											gwHeaders.set("x-hudson-caller-kind", verified.kind);
										}
										if (verified.role) {
											gwHeaders.set("x-hudson-caller-role", verified.role);
										}
										if (verified.hostId) {
											gwHeaders.set("x-hudson-caller-host-id", verified.hostId);
										}

										if (decisionMatch && request.method === "POST") {
											if (verified.kind !== "host" || !verified.hostId)
												return denyJson("forbidden", 403);
											return yield* Effect.tryPromise(async () =>
												scopedGatewayNs.getByName(targetBindingId).fetch(
													new Request("https://gateway.internal/_internal/decision", {
														method: "POST",
														headers: gwHeaders,
														body: await request.text(),
													}),
												),
											).pipe(Effect.orElseSucceed(() => denyJson("channel_unavailable", 503)));
										}
										if (outputMatch && request.method === "POST") {
											if (verified.kind !== "host" || !verified.hostId)
												return denyJson("forbidden", 403);
											return yield* Effect.tryPromise(async () =>
												scopedGatewayNs.getByName(targetBindingId).fetch(
													new Request("https://gateway.internal/_internal/output", {
														method: "POST",
														headers: gwHeaders,
														body: await request.text(),
													}),
												),
											).pipe(Effect.orElseSucceed(() => denyJson("channel_unavailable", 503)));
										}
										if (epochMatch?.[1] && request.method === "POST") {
											if (
												verified.kind !== "host" &&
												!(verified.kind === "device" && verified.role === "admin")
											) {
												return denyJson("forbidden", 403);
											}
											const rawText = yield* Effect.tryPromise({
												try: () => request.text(),
												catch: () => "{}",
											}).pipe(Effect.orElseSucceed(() => "{}"));
											let parsedEpochBody: {
												readonly hostId?: unknown;
												readonly epoch?: unknown;
												readonly targetKey?: unknown;
												readonly state?: unknown;
												readonly threadId?: unknown;
											} = {};
											try {
												parsedEpochBody = JSON.parse(rawText || "{}") as typeof parsedEpochBody;
											} catch {
												return denyJson("invalid_request", 400);
											}
											const requestedHostId =
												typeof parsedEpochBody.hostId === "string"
													? parsedEpochBody.hostId.trim()
													: "";
											const requestedEpoch = parsedEpochBody.epoch;
											if (
												requestedHostId.length === 0 ||
												typeof requestedEpoch !== "number" ||
												!Number.isSafeInteger(requestedEpoch) ||
												requestedEpoch < 1
											) {
												return denyJson("invalid_request", 400);
											}
											if (verified.kind === "host") {
												if (!verified.hostId || requestedHostId !== verified.hostId) {
													return denyJson("forbidden", 403);
												}
											}
											// invariant(AD-32): always look up target host enrollment on AccountHub so /epoch re-keys ChannelGatewayObject to the new host's HPKE public key
											const hostCheckRes = yield* Effect.tryPromise({
												try: () =>
													service.fetch(
														new Request(
															`https://hub.internal/_internal/hosts/${encodeURIComponent(requestedHostId)}`,
														),
													),
												catch: () => null,
											}).pipe(Effect.orElseSucceed(() => null));
											if (!hostCheckRes) return denyJson("hub_unavailable", 503);
											if (!hostCheckRes.ok) return denyJson("unknown_host", 404);
											const hostInfo = yield* Effect.tryPromise({
												try: () =>
													hostCheckRes.json() as Promise<{
														readonly ok?: boolean;
														readonly hostId?: string;
														readonly principalId?: string;
														readonly kx?: P256PublicJwk;
														readonly epoch?: number;
													}>,
												catch: () => null,
											}).pipe(Effect.orElseSucceed(() => null));
											if (!hostInfo?.ok || !hostInfo.kx) {
												return denyJson("hub_unavailable", 503);
											}
											let inboundPublicKey: string;
											try {
												inboundPublicKey = base64UrlEncode(p256JwkToPublicKey(hostInfo.kx));
											} catch {
												return denyJson("hub_unavailable", 503);
											}
											const inboundEpoch =
												typeof hostInfo.epoch === "number" &&
												Number.isSafeInteger(hostInfo.epoch) &&
												hostInfo.epoch >= 1
													? hostInfo.epoch
													: 1;

											const requestedTargetKey =
												typeof parsedEpochBody.targetKey === "string" &&
												parsedEpochBody.targetKey.trim().length > 0
													? parsedEpochBody.targetKey.trim()
													: "account";
											const requestedThreadId =
												typeof parsedEpochBody.threadId === "string" &&
												parsedEpochBody.threadId.trim().length > 0
													? parsedEpochBody.threadId.trim()
													: undefined;

											if (verified.kind === "host") {
												const verifyParams = new URLSearchParams({
													host: requestedHostId,
													epoch: String(requestedEpoch),
													target: requestedTargetKey,
												});
												if (requestedThreadId !== undefined) {
													verifyParams.set("thread", requestedThreadId);
												}
												const placementRes = yield* Effect.tryPromise({
													try: () =>
														service.fetch(
															new Request(
																`https://hub.internal/_internal/placements/verify?${verifyParams.toString()}`,
															),
														),
													catch: () => null,
												}).pipe(Effect.orElseSucceed(() => null));
												if (!placementRes) return denyJson("hub_unavailable", 503);
												const placementBody = placementRes.ok
													? yield* Effect.tryPromise({
															try: () =>
																placementRes.json() as Promise<{
																	readonly verified?: boolean;
																	readonly placement?: {
																		readonly threadId?: string;
																		readonly epoch?: number;
																	};
																}>,
															catch: () => null,
														}).pipe(Effect.orElseSucceed(() => null))
													: null;
												gwHeaders.set(
													"x-hudson-placement-verified",
													placementBody?.verified === true ? "1" : "0",
												);
												if (placementBody?.verified === true && placementBody.placement?.threadId) {
													gwHeaders.set(
														"x-hudson-placement-thread",
														placementBody.placement.threadId,
													);
												}
											}

											const forwardedBody = JSON.stringify({
												targetKey: requestedTargetKey,
												hostId: requestedHostId,
												epoch: requestedEpoch,
												...(requestedThreadId !== undefined ? { threadId: requestedThreadId } : {}),
												...(parsedEpochBody.state !== undefined
													? { state: parsedEpochBody.state }
													: {}),
												inboundPublicKey,
												inboundEpoch,
											});
											return yield* Effect.tryPromise({
												try: () =>
													scopedGatewayNs.getByName(targetBindingId).fetch(
														new Request("https://gateway.internal/_internal/epoch", {
															method: "POST",
															headers: gwHeaders,
															body: forwardedBody,
														}),
													),
												catch: () => denyJson("channel_unavailable", 503),
											}).pipe(Effect.orElseSucceed(() => denyJson("channel_unavailable", 503)));
										}

										if (linkCodeMatch?.[1] && request.method === "POST") {
											if (verified.kind !== "device" || verified.role !== "admin") {
												return denyJson("forbidden", 403);
											}
											const rawText = yield* Effect.tryPromise({
												try: () => request.text(),
												catch: () => "{}",
											}).pipe(Effect.orElseSucceed(() => "{}"));
											let parsed: { readonly requestId?: string | null } = {};
											try {
												parsed = JSON.parse(rawText || "{}") as typeof parsed;
											} catch {}
											return yield* Effect.tryPromise({
												try: () =>
													scopedGatewayNs.getByName(targetBindingId).fetch(
														new Request("https://gateway.internal/_internal/link-code", {
															method: "POST",
															headers: gwHeaders,
															body: JSON.stringify({
																bindingId: targetBindingId,
																mintedBy: verified.principalId,
																...(parsed.requestId !== undefined
																	? { requestId: parsed.requestId }
																	: {}),
															}),
														}),
													),
												catch: () => denyJson("channel_unavailable", 503),
											}).pipe(Effect.orElseSucceed(() => denyJson("channel_unavailable", 503)));
										}

										if (identitiesMatch?.[1] && request.method === "POST") {
											if (verified.kind !== "device" || verified.role !== "admin") {
												return denyJson("forbidden", 403);
											}
											const rawText = yield* Effect.tryPromise({
												try: () => request.text(),
												catch: () => "{}",
											}).pipe(Effect.orElseSucceed(() => "{}"));
											let parsed: {
												readonly platformUserId?: string;
												readonly principalKind?: "owner" | "known_contact";
												readonly principalId?: string;
												readonly display?: string | null;
											} = {};
											try {
												parsed = JSON.parse(rawText || "{}") as typeof parsed;
											} catch {
												return denyJson("invalid_request", 400);
											}
											return yield* Effect.tryPromise({
												try: () =>
													scopedGatewayNs.getByName(targetBindingId).fetch(
														new Request("https://gateway.internal/_internal/identities", {
															method: "POST",
															headers: gwHeaders,
															body: JSON.stringify({
																bindingId: targetBindingId,
																platformUserId: parsed.platformUserId,
																principalKind: parsed.principalKind ?? "owner",
																principalId: parsed.principalId ?? verified.principalId,
																...(parsed.display !== undefined
																	? { display: parsed.display }
																	: {}),
															}),
														}),
													),
												catch: () => denyJson("channel_unavailable", 503),
											}).pipe(Effect.orElseSucceed(() => denyJson("channel_unavailable", 503)));
										}

										if (
											offersMatch?.[1] &&
											(request.method === "GET" || request.method === "POST")
										) {
											if (
												verified.kind !== "host" &&
												!(verified.kind === "device" && verified.role === "admin")
											) {
												return denyJson("forbidden", 403);
											}
											const internalParams = new URLSearchParams(url.searchParams);
											if (verified.kind === "host") {
												if (!verified.hostId) {
													return denyJson("forbidden", 403);
												}
												const requestedHost = internalParams.get("host");
												if (requestedHost !== null && requestedHost !== verified.hostId) {
													return denyJson("forbidden", 403);
												}
												internalParams.set("host", verified.hostId);
											}
											const isFlush = offersMatch[2] === "flush" || request.method === "POST";
											const querySuffix = internalParams.toString();
											const internalPath = `${isFlush ? "/_internal/offers/flush" : "/_internal/offers"}${querySuffix ? `?${querySuffix}` : ""}`;
											return yield* Effect.tryPromise({
												try: () =>
													scopedGatewayNs.getByName(targetBindingId).fetch(
														new Request(`https://gateway.internal${internalPath}`, {
															method: isFlush ? "POST" : "GET",
															headers: gwHeaders,
														}),
													),
												catch: () => denyJson("channel_unavailable", 503),
											}).pipe(Effect.orElseSucceed(() => denyJson("channel_unavailable", 503)));
										}

										if (offerAckMatch?.[1] && offerAckMatch[2] && request.method === "POST") {
											if (
												verified.kind !== "host" &&
												!(verified.kind === "device" && verified.role === "admin")
											) {
												return denyJson("forbidden", 403);
											}
											const burstId = offerAckMatch[2];
											const rawText = yield* Effect.tryPromise({
												try: () => request.text(),
												catch: () => "{}",
											}).pipe(Effect.orElseSucceed(() => "{}"));
											if (verified.kind === "host") {
												if (!verified.hostId) {
													return denyJson("forbidden", 403);
												}
												let parsedAck: { readonly hostId?: unknown } = {};
												try {
													parsedAck = JSON.parse(rawText || "{}") as {
														readonly hostId?: unknown;
													};
												} catch {
													return denyJson("invalid_request", 400);
												}
												if (
													typeof parsedAck.hostId !== "string" ||
													parsedAck.hostId !== verified.hostId
												) {
													return denyJson("forbidden", 403);
												}
											}
											return yield* Effect.tryPromise({
												try: () =>
													scopedGatewayNs.getByName(targetBindingId).fetch(
														new Request(
															`https://gateway.internal/_internal/offers/${burstId}/ack`,
															{
																method: "POST",
																headers: gwHeaders,
																body: rawText,
															},
														),
													),
												catch: () => denyJson("channel_unavailable", 503),
											}).pipe(Effect.orElseSucceed(() => denyJson("channel_unavailable", 503)));
										}
									}

									const rawBody =
										request.method === "GET" || request.method === "HEAD"
											? undefined
											: yield* Effect.tryPromise({
													try: () => request.text(),
													catch: () => "",
												}).pipe(Effect.orElseSucceed(() => ""));
									let parsedInput: {
										readonly action?: string;
										readonly bindingId?: string;
										readonly credentials?: Readonly<Record<string, string>>;
									} = {};
									if (rawBody) {
										try {
											parsedInput = JSON.parse(rawBody) as typeof parsedInput;
										} catch {}
									}
									// invariant(AD-32): verify cross-account binding ownership on shard BEFORE mutating AccountHub or ChannelGateway
									if (
										request.method === "POST" &&
										parsedInput.action !== "unbind" &&
										typeof parsedInput.bindingId === "string" &&
										parsedInput.bindingId.trim().length > 0
									) {
										const candidateId = parsedInput.bindingId.trim();
										if (env.SHARD) {
											const shard = env.SHARD;
											const existingRes = yield* Effect.tryPromise({
												try: () =>
													shard
														.getByName(shardBucketName("binding-idx", candidateId))
														.fetch(
															new Request(
																`https://shard.internal/__hudson/channel-binding-route/${candidateId}`,
															),
														),
												catch: () => null,
											}).pipe(Effect.orElseSucceed(() => null));
											if (existingRes?.ok) {
												const existing = yield* Effect.tryPromise({
													try: () => existingRes.json() as Promise<{ readonly accountId?: string }>,
													catch: () => null,
												}).pipe(Effect.orElseSucceed(() => null));
												if (existing?.accountId && existing.accountId !== accountId) {
													return denyJson("forbidden", 403);
												}
											}
										}
										if (!env.SHARD && scopedGatewayNs) {
											const gwStateRes = yield* Effect.tryPromise({
												try: () =>
													scopedGatewayNs
														.getByName(candidateId)
														.fetch(new Request("https://gateway.internal/_internal/gateway/state")),
												catch: () => null,
											}).pipe(Effect.orElseSucceed(() => null));
											if (gwStateRes?.ok) {
												const gwState = yield* Effect.tryPromise({
													try: () =>
														gwStateRes.json() as Promise<{
															readonly bindings?: readonly { readonly accountId?: string }[];
														}>,
													catch: () => null,
												}).pipe(Effect.orElseSucceed(() => null));
												if (
													gwState?.bindings?.some((b) => b.accountId && b.accountId !== accountId)
												) {
													return denyJson("forbidden", 403);
												}
											}
										}
									}
									const upstream = yield* Effect.tryPromise({
										try: () =>
											service.fetch(
												new Request(request.url, {
													method: request.method,
													headers,
													...(rawBody !== undefined ? { body: rawBody } : {}),
												}),
											),
										catch: () => denyJson("hub_unavailable", 503),
									}).pipe(Effect.orElseSucceed(() => denyJson("hub_unavailable", 503)));
									if (!scopedGatewayNs || !upstream.ok) {
										return upstream;
									}
									if (request.method === "POST") {
										const saved = yield* Effect.tryPromise({
											try: () =>
												upstream.clone().json() as Promise<{
													readonly bindingId?: string;
													readonly unbound?: boolean;
													readonly platform?: string;
													readonly runtime?: string;
													readonly generation?: number;
													readonly hostId?: string;
													readonly strangerPolicy?: string;
													readonly linkAddress?: string | null;
													readonly inboundPublicKey?: string;
													readonly inboundEpoch?: number;
												}>,
											catch: () => null,
										}).pipe(Effect.orElseSucceed(() => null));
										if (saved?.unbound && saved.bindingId) {
											const bId = saved.bindingId;
											yield* Effect.tryPromise({
												try: () =>
													scopedGatewayNs.getByName(bId).fetch(
														new Request(`https://gateway.internal/_internal/bindings/${bId}`, {
															method: "DELETE",
															headers: { "x-hudson-account": accountId },
														}),
													),
												catch: () => null,
											}).pipe(Effect.ignore);
											if (env.SHARD) {
												const shard = env.SHARD;
												yield* Effect.tryPromise({
													try: () =>
														shard.getByName(shardBucketName("binding-idx", bId)).fetch(
															new Request(
																`https://shard.internal/__hudson/channel-binding-route/${bId}`,
																{
																	method: "DELETE",
																	headers: { "x-hudson-account": accountId },
																},
															),
														),
													catch: () => null,
												}).pipe(Effect.ignore);
											}
										} else if (saved?.bindingId && saved.platform) {
											const bId = saved.bindingId;
											const rollbackBinding = () => {
												const rollbackHeaders = new Headers(headers);
												rollbackHeaders.set("x-hudson-rollback", "1");
												return Effect.tryPromise({
													try: () =>
														service.fetch(
															new Request(
																`https://hub.internal/v1/accounts/${accountId}/channels/bindings/${bId}`,
																{
																	method: "DELETE",
																	headers: rollbackHeaders,
																},
															),
														),
													catch: () => null,
												}).pipe(Effect.ignore);
											};
											if (env.SHARD) {
												const shard = env.SHARD;
												const routePut = yield* Effect.tryPromise({
													try: () =>
														shard.getByName(shardBucketName("binding-idx", bId)).fetch(
															new Request(
																`https://shard.internal/__hudson/channel-binding-route/${bId}`,
																{
																	method: "PUT",
																	headers: { "content-type": "application/json" },
																	body: JSON.stringify({ accountId, jurisdiction }),
																},
															),
														),
													catch: () => null,
												}).pipe(Effect.orElseSucceed(() => null));
												if (routePut && routePut.status === 403) {
													yield* rollbackBinding();
													return denyJson("forbidden", 403);
												}
											}
											const gwPut = yield* Effect.tryPromise({
												try: () =>
													scopedGatewayNs.getByName(bId).fetch(
														new Request("https://gateway.internal/_internal/bindings", {
															method: "POST",
															headers: { "content-type": "application/json" },
															body: JSON.stringify({
																bindingId: bId,
																accountId,
																jurisdiction,
																platform: saved.platform,
																runtime: saved.runtime,
																generation: saved.generation,
																...(saved.hostId !== undefined ? { hostId: saved.hostId } : {}),
																...(saved.strangerPolicy !== undefined
																	? { strangerPolicy: saved.strangerPolicy }
																	: {}),
																...(saved.linkAddress !== undefined
																	? { linkAddress: saved.linkAddress }
																	: {}),
																...(saved.inboundPublicKey !== undefined
																	? { inboundPublicKey: saved.inboundPublicKey }
																	: {}),
																...(saved.inboundEpoch !== undefined
																	? { inboundEpoch: saved.inboundEpoch }
																	: {}),
																credentials: parsedInput.credentials ?? {},
															}),
														}),
													),
												catch: () => null,
											}).pipe(Effect.orElseSucceed(() => null));
											if (gwPut && gwPut.status === 403) {
												if (env.SHARD) {
													const shard = env.SHARD;
													yield* Effect.tryPromise({
														try: () =>
															shard.getByName(shardBucketName("binding-idx", bId)).fetch(
																new Request(
																	`https://shard.internal/__hudson/channel-binding-route/${bId}`,
																	{
																		method: "DELETE",
																		headers: { "x-hudson-account": accountId },
																	},
																),
															),
														catch: () => null,
													}).pipe(Effect.ignore);
												}
												yield* rollbackBinding();
												return denyJson("forbidden", 403);
											}
										}
									} else if (request.method === "DELETE") {
										const unbound = yield* Effect.tryPromise({
											try: () =>
												upstream.clone().json() as Promise<{ readonly bindingId?: string }>,
											catch: () => null,
										}).pipe(Effect.orElseSucceed(() => null));
										if (unbound?.bindingId) {
											const bId = unbound.bindingId;
											yield* Effect.tryPromise({
												try: () =>
													scopedGatewayNs.getByName(bId).fetch(
														new Request(`https://gateway.internal/_internal/bindings/${bId}`, {
															method: "DELETE",
															headers: { "x-hudson-account": accountId },
														}),
													),
												catch: () => null,
											}).pipe(Effect.ignore);
											if (env.SHARD) {
												const shard = env.SHARD;
												yield* Effect.tryPromise({
													try: () =>
														shard.getByName(shardBucketName("binding-idx", bId)).fetch(
															new Request(
																`https://shard.internal/__hudson/channel-binding-route/${bId}`,
																{
																	method: "DELETE",
																	headers: { "x-hudson-account": accountId },
																},
															),
														),
													catch: () => null,
												}).pipe(Effect.ignore);
											}
										}
									} else if (request.method === "GET" && subRoute === "channels") {
										const payload = yield* Effect.tryPromise({
											try: () =>
												upstream.clone().json() as Promise<{
													readonly bindings?: readonly { readonly bindingId: string }[];
													readonly notices?: readonly { readonly noticeId: string }[];
												}>,
											catch: () => null,
										}).pipe(Effect.orElseSucceed(() => null));
										if (payload?.bindings && payload.bindings.length > 0) {
											const mergedNotices: { readonly noticeId: string }[] = [
												...(payload.notices ?? []),
											];
											const seen = new Set(mergedNotices.map((n) => n.noticeId));
											for (const b of payload.bindings) {
												const gwRes = yield* Effect.tryPromise({
													try: () =>
														scopedGatewayNs
															.getByName(b.bindingId)
															.fetch(new Request("https://gateway.internal/_internal/notices")),
													catch: () => null,
												}).pipe(Effect.orElseSucceed(() => null));
												if (gwRes?.ok) {
													const gwBody = yield* Effect.tryPromise({
														try: () =>
															gwRes.json() as Promise<{
																readonly notices?: readonly { readonly noticeId: string }[];
															}>,
														catch: () => null,
													}).pipe(Effect.orElseSucceed(() => null));
													for (const n of gwBody?.notices ?? []) {
														if (!seen.has(n.noticeId)) {
															seen.add(n.noticeId);
															mergedNotices.push(n);
														}
													}
												}
											}
											return Response.json(
												{ bindings: payload.bindings, notices: mergedNotices },
												{ status: 200, headers: { "cache-control": "no-store" } },
											);
										}
									}
									return upstream;
								}),
						});
					}
					const scope = subRoute.startsWith("push")
						? "cp:push"
						: subRoute === "log" && request.method === "GET"
							? "cp:hub"
							: subRoute.startsWith("directory") || subRoute.startsWith("placements")
								? "cp:dir"
								: subRoute.startsWith("blobs")
									? request.method === "GET"
										? "cp:blob.get"
										: "cp:blob.put"
									: "cp:membership";
					return yield* authorizeControlRequest(request, env, {
						account: accountId,
						scope,
						methods: ["GET", "POST", "PUT", "DELETE"],
						bindJurisdiction: true,
					});
				}

				return denyJson("not_found", 404);
			}),
		);
	});
}

async function readBoundedStream(
	stream: ReadableStream<Uint8Array>,
	maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const next = await reader.read();
		if (next.done) break;
		total += next.value.byteLength;
		if (total > maxBytes) {
			await reader.cancel();
			return null;
		}
		chunks.push(next.value);
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

export function handleControlEmail(
	message: CloudflareInboundEmailMessage,
	env: ControlWorkerEnv,
): Effect.Effect<void, Error> {
	return Effect.gen(function* () {
		if (!env.INBOUND_EMAIL_DOMAIN || !env.SHARD || !env.HOOK_URL_KEY) {
			message.setReject(SMTP_REJECT_UNAVAILABLE);
			return;
		}
		const atIdx = message.to.lastIndexOf("@");
		if (atIdx <= 0) {
			message.setReject(SMTP_REJECT_UNKNOWN);
			return;
		}
		const localpart = message.to.slice(0, atIdx);
		const domain = message.to.slice(atIdx + 1).toLowerCase();
		if (domain !== env.INBOUND_EMAIL_DOMAIN.toLowerCase()) {
			message.setReject(SMTP_REJECT_UNKNOWN);
			return;
		}
		const plusIdx = localpart.indexOf("+");
		if (plusIdx <= 0) {
			message.setReject(SMTP_REJECT_UNKNOWN);
			return;
		}
		const slug = localpart.slice(0, plusIdx).toLowerCase();
		if (!EMAIL_SLUG_PATTERN.test(slug)) {
			message.setReject(SMTP_REJECT_UNKNOWN);
			return;
		}
		const token = localpart.slice(plusIdx + 1);
		const shard = env.SHARD;

		const routeRes = yield* Effect.tryPromise({
			try: () =>
				shard
					.getByName(shardBucketName("email-idx", slug))
					.fetch(new Request(`https://shard.internal/__hudson/email-route/${slug}`)),
			catch: () => new Error("Email route directory unavailable"),
		});
		if (routeRes.status === 404) {
			message.setReject(SMTP_REJECT_UNKNOWN);
			return;
		}
		if (!routeRes.ok) {
			return yield* Effect.fail(new Error("Email route directory temporary failure"));
		}
		const route = yield* Effect.tryPromise({
			try: () =>
				routeRes.json() as Promise<{
					readonly accountId: string;
					readonly jurisdiction?: "default" | "eu";
					readonly hookId: string;
					readonly tokenDigest?: string;
					readonly maxBodyBytes: number;
				}>,
			catch: () => new Error("Malformed email route record"),
		});
		if (
			!verifyHookPublicToken(
				TEXT_ENCODER.encode(env.HOOK_URL_KEY),
				route.accountId,
				route.hookId,
				token,
			) ||
			(typeof route.tokenDigest === "string" &&
				!constantTimeEqual(
					TEXT_ENCODER.encode(route.tokenDigest),
					TEXT_ENCODER.encode(hookTokenDigest(token)),
				))
		) {
			message.setReject(SMTP_REJECT_UNKNOWN);
			return;
		}
		if (message.rawSize > route.maxBodyBytes) {
			message.setReject(SMTP_REJECT_OVERSIZED);
			return;
		}
		const bytes = yield* Effect.tryPromise({
			try: () => readBoundedStream(message.raw, route.maxBodyBytes),
			catch: () => new Error("Failed reading email stream"),
		});
		if (bytes === null) {
			message.setReject(SMTP_REJECT_OVERSIZED);
			return;
		}
		const forwardHeaders = new Headers({
			"content-type": "message/rfc822",
			"x-hudson-account": route.accountId,
			"x-hudson-hook": route.hookId,
			"x-hudson-email-from": message.from,
			"x-hudson-email-to": message.to,
		});
		const authResults = message.headers.get("authentication-results");
		if (authResults) {
			forwardHeaders.set("authentication-results", authResults);
		}
		const targetHubNs = selectScopedNamespace(
			env.HUB,
			route.jurisdiction === "eu" ? "eu" : "default",
		);
		const delivered = yield* Effect.tryPromise({
			try: () =>
				targetHubNs.getByName(route.accountId).fetch(
					new Request(`https://account.internal/__hudson/events/email/${route.hookId}`, {
						method: "POST",
						headers: forwardHeaders,
						body: bytes,
					}),
				),
			catch: () => new Error("Account hub temporarily unavailable"),
		});
		if (delivered.status === 429 || delivered.status >= 500) {
			return yield* Effect.fail(new Error(`Temporary email delivery failure: ${delivered.status}`));
		}
		if (!delivered.ok) {
			message.setReject(SMTP_REJECT_PERMANENT);
		}
	});
}

export const controlWorker = {
	fetch(request: Request, env: ControlWorkerEnv): Promise<Response> {
		return Effect.runPromise(handleControlFetch(request, env));
	},
	email(message: CloudflareInboundEmailMessage, env: ControlWorkerEnv): Promise<void> {
		return Effect.runPromise(handleControlEmail(message, env));
	},
};

export default controlWorker;
