import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	constantTimeEqual,
	hkdfSha256,
	p256PublicKeyFromPrivate,
	p256PublicKeyToJwk,
	randomBytes,
} from "@hudson/protocol/crypto";
import { createDpopProof, type DpopSigner } from "@hudson/protocol/dpop";
import {
	type HostInvitation,
	PAIRING_WELCOME_INFO,
	pairingCommitment,
	pairingMac,
	pairingWelcomeMac,
	parseHostInvitation,
} from "@hudson/protocol/host-invitation";
import { hpkeOpen } from "@hudson/protocol/hpke";
import {
	accountIdFromGenesis,
	createNextMembershipEntry,
	jwkThumbprint,
	membershipEntryHash,
	signMembershipEntry,
	type VerifiedMembershipState,
	verifyMembershipChain,
} from "@hudson/protocol/trust";
import { normalizeControlPlaneOrigin } from "@hudson/shared/discovery";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "./errors.ts";
import type { HostIdentityRecord } from "./identity.ts";
import type { HostLayout } from "./layout.ts";
import { type EdgeFetchPort, edgeUrl, makeEdgeSession } from "./uplink.ts";

const RECOVERY_KEY_INFO = new TextEncoder().encode("hudson/recovery-key/v1");

export const HostUplinkConfig = Schema.Struct({
	v: Schema.Literal(1),
	controlOrigin: Schema.String,
	accountId: Schema.String,
	jurisdiction: Schema.optionalKey(Schema.Literal("eu")),
	hostId: Schema.String,
	hostPrincipalId: Schema.String,
	head: Schema.Struct({ seq: Schema.Number, hash: Schema.String }),
	via: Schema.Literals(["typed-code", "pairing", "document", "recovery"]),
	enrolledAt: Schema.Number,
});
export type HostUplinkConfig = typeof HostUplinkConfig.Type;

export interface EnrollmentContext {
	readonly layout: HostLayout;
	readonly identity: HostIdentityRecord;
	readonly name: string;
	readonly output: (line: string) => void;
	readonly fetchPort?: EdgeFetchPort;
}

const fail = (message: string, code: HostCallError["code"] = "invalid") =>
	Effect.fail(new HostCallError({ code, message }));

function uplinkConfigPath(layout: HostLayout): string {
	return join(layout.configDir, "uplink.json");
}

export function readUplinkConfig(layout: HostLayout): HostUplinkConfig | undefined {
	const path = uplinkConfigPath(layout);
	if (!existsSync(path)) return undefined;
	return Schema.decodeUnknownSync(Schema.fromJsonString(HostUplinkConfig))(
		readFileSync(path, "utf8"),
	);
}

function writeUplinkConfig(layout: HostLayout, config: HostUplinkConfig): void {
	const path = uplinkConfigPath(layout);
	const staged = `${path}.${process.pid}.tmp`;
	writeFileSync(staged, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
	chmodSync(staged, 0o600);
	renameSync(staged, path);
}

export function hostNoiseStaticKey(identity: HostIdentityRecord) {
	return { privateKey: identity.x25519PrivateKey, publicKey: identity.x25519PublicKey };
}

function recoveryKeyFromCode(code: string) {
	const normalized = code.replace(/[\s-]/gu, "").toUpperCase();
	if (normalized.length < 20) throw new Error("Recovery code is too short");
	const privateKey = hkdfSha256(
		new TextEncoder().encode(normalized),
		undefined,
		RECOVERY_KEY_INFO,
		32,
	);
	return { privateKey, jwk: p256PublicKeyToJwk(p256PublicKeyFromPrivate(privateKey)) };
}

function controlOriginOf(origin: string) {
	return normalizeControlPlaneOrigin(origin).pipe(
		Effect.mapError((error) => new HostCallError({ code: "invalid", message: error.message })),
	);
}

function assertSameAccount(layout: HostLayout, account: string) {
	const current = readUplinkConfig(layout);
	return current && current.accountId !== account
		? fail("This host already belongs to another account", "conflict")
		: Effect.void;
}

function admissionBody(ctx: EnrollmentContext, via: string) {
	return {
		principalId: ctx.identity.principalId,
		kind: "host",
		role: "host",
		name: ctx.name,
		sig: ctx.identity.signingPublicJwk,
		kx: ctx.identity.kxPublicJwk,
		nx: base64UrlEncode(hostNoiseStaticKey(ctx.identity).publicKey),
		capabilities: [],
		notAfter: null,
		via,
		hostId: ctx.identity.hostId,
	};
}

function refused(response: Response, what: string, code: HostCallError["code"] = "unavailable") {
	return Effect.promise(() =>
		response
			.json()
			.then((body: { readonly error?: unknown; readonly message?: unknown }) =>
				typeof body.message === "string"
					? `: ${body.message.slice(0, 200)}`
					: typeof body.error === "string"
						? `: ${body.error.slice(0, 80)}`
						: "",
			)
			.catch(() => ""),
	).pipe(Effect.flatMap((detail) => fail(`${what} (HTTP ${response.status}${detail})`, code)));
}

function readJson(response: Response) {
	return Effect.tryPromise({
		try: () => response.json() as Promise<Record<string, unknown>>,
		catch: () => new HostCallError({ code: "invalid", message: "Malformed control plane reply" }),
	});
}

function guestFetch(
	ctx: EnrollmentContext,
	method: "GET" | "POST",
	url: string,
	body?: unknown,
	headers: Readonly<Record<string, string>> = {},
) {
	return Effect.gen(function* () {
		const proof = yield* createDpopProof(
			{ request: { method, url }, publicKey: ctx.identity.signingPublicJwk },
			ctx.identity.signingPrivateKey,
		).pipe(
			Effect.mapError((e) => new HostCallError({ code: "not_authorised", message: e.message })),
		);
		const request = new Request(url, {
			method,
			redirect: "error",
			headers: {
				dpop: proof,
				...headers,
				...(body !== undefined ? { "content-type": "application/json" } : {}),
			},
			...(body !== undefined ? { body: canonicalJson(body) } : {}),
		});
		return yield* Effect.tryPromise({
			try: () => (ctx.fetchPort ?? globalThis.fetch)(request),
			catch: (error) =>
				new HostCallError({
					code: "unavailable",
					message: `Control plane unreachable: ${error instanceof Error ? error.message : String(error)}`,
				}),
		});
	});
}

export function verifyHostAdmission(
	identity: HostIdentityRecord,
	account: string,
	origin: string,
	entries: readonly unknown[],
	nowSeconds: number,
): Effect.Effect<VerifiedMembershipState, HostCallError> {
	return Effect.gen(function* () {
		const state = yield* Effect.try({
			try: () => {
				if (entries.length === 0 || accountIdFromGenesis(entries[0]) !== account)
					throw new Error("The signed log names a different account");
				return verifyMembershipChain(membershipEntryHash(entries[0]), entries, {
					now: nowSeconds,
				});
			},
			catch: (error) =>
				new HostCallError({
					code: "invalid",
					message: `Membership log failed verification: ${error instanceof Error ? error.message : String(error)}`,
				}),
		});
		if (state.origin !== null && state.origin !== origin)
			return yield* fail("The control plane differs from the signed log");
		const principal = state.principals.get(identity.principalId);
		if (
			!principal ||
			principal.revoked ||
			principal.record.kind !== "host" ||
			principal.record.hostId !== identity.hostId ||
			jwkThumbprint(principal.record.sig) !== jwkThumbprint(identity.signingPublicJwk)
		)
			return yield* fail("The signed log does not admit this host", "not_authorised");
		return state;
	});
}

function completeEnrollment(
	ctx: EnrollmentContext,
	origin: string,
	account: string,
	jurisdiction: "eu" | undefined,
	via: HostUplinkConfig["via"],
) {
	return Effect.gen(function* () {
		const session = makeEdgeSession({
			controlOrigin: origin,
			accountId: account,
			principalId: ctx.identity.principalId,
			dpopPublicKey: ctx.identity.signingPublicJwk,
			dpopSigner: ctx.identity.signingPrivateKey,
			...(jurisdiction !== undefined ? { jurisdiction } : {}),
			...(ctx.fetchPort !== undefined ? { fetchPort: ctx.fetchPort } : {}),
		});
		const response = yield* session.authorizedFetch({
			method: "GET",
			path: `/v1/accounts/${encodeURIComponent(account)}/log`,
		});
		if (!response.ok)
			return yield* refused(response, "Could not read the membership log", "unavailable");
		const body = yield* readJson(response);
		const nowMs = yield* Clock.currentTimeMillis;
		const state = yield* verifyHostAdmission(
			ctx.identity,
			account,
			origin,
			Array.isArray(body.entries) ? body.entries : [],
			Math.floor(nowMs / 1000),
		);
		const config: HostUplinkConfig = {
			v: 1,
			controlOrigin: origin,
			accountId: account,
			...(jurisdiction !== undefined ? { jurisdiction } : {}),
			hostId: ctx.identity.hostId,
			hostPrincipalId: ctx.identity.principalId,
			head: { seq: state.head.seq, hash: state.head.hash },
			via,
			enrolledAt: nowMs,
		};
		yield* Effect.try({
			try: () => writeUplinkConfig(ctx.layout, config),
			catch: (error) =>
				new HostCallError({
					code: "unavailable",
					message: `Could not persist uplink config: ${error instanceof Error ? error.message : String(error)}`,
				}),
		});
		ctx.output(`Enrolled ${ctx.name} (${ctx.identity.hostId}) in ${account}`);
		return config;
	});
}

export function enrollWithDeviceCode(
	ctx: EnrollmentContext,
	input: { readonly origin: string; readonly account: string; readonly jurisdiction?: "eu" },
): Effect.Effect<HostUplinkConfig, HostCallError> {
	return Effect.gen(function* () {
		const origin = yield* controlOriginOf(input.origin);
		yield* assertSameAccount(ctx.layout, input.account);
		const scope = {
			account: input.account,
			...(input.jurisdiction !== undefined ? { jurisdiction: input.jurisdiction } : {}),
		};
		const start = edgeUrl(origin, "/v1/device-codes", scope);
		const opened = yield* guestFetch(ctx, "POST", start, {
			account: input.account,
			sig: ctx.identity.signingPublicJwk,
			kx: ctx.identity.kxPublicJwk,
			nx: admissionBody(ctx, "typed-code").nx,
			admission: admissionBody(ctx, "typed-code"),
		});
		if (opened.status === 403)
			return yield* fail("Typed device codes are disabled for this account", "forbidden");
		if (opened.status !== 201)
			return yield* refused(opened, "Could not start typed device-code enrollment", "unavailable");
		const created = yield* readJson(opened);
		const attempt = created.attemptId;
		const code = created.userCode;
		const expiresAt = created.expiresAt;
		if (typeof attempt !== "string" || typeof code !== "string" || typeof expiresAt !== "number")
			return yield* fail("Invalid typed device-code response");
		ctx.output(`Control plane: ${origin}`);
		ctx.output(`Host request: ${attempt}`);
		ctx.output(`Device code: ${code}`);
		ctx.output("Type this code in an enrolled Hudson client to approve the host.");
		const deadlineMs = expiresAt < 1e12 ? expiresAt * 1000 : expiresAt;
		const poll = edgeUrl(origin, `/v1/device-codes/${encodeURIComponent(attempt)}`, scope);
		for (;;) {
			if ((yield* Clock.currentTimeMillis) >= deadlineMs)
				return yield* fail("Typed device code expired", "unavailable");
			yield* Effect.sleep(Duration.seconds(1));
			const response = yield* guestFetch(ctx, "GET", poll);
			if (response.status === 202 || response.status === 429) continue;
			if (response.status === 410 || response.status === 404)
				return yield* fail("Typed device code expired or was cancelled", "unavailable");
			if (response.status !== 200)
				return yield* refused(
					response,
					"Could not finish typed device-code enrollment",
					"unavailable",
				);
			const outcome = yield* readJson(response);
			if (outcome.state !== "approved") return yield* fail("Invalid typed device-code approval");
			return yield* completeEnrollment(
				ctx,
				origin,
				input.account,
				input.jurisdiction,
				"typed-code",
			);
		}
	});
}

export function joinWithInvitation(
	ctx: EnrollmentContext,
	raw: string,
): Effect.Effect<HostUplinkConfig, HostCallError> {
	return Effect.gen(function* () {
		const invite: HostInvitation = yield* Effect.try({
			try: () => parseHostInvitation(raw),
			catch: (error) =>
				new HostCallError({
					code: "invalid",
					message: error instanceof Error ? error.message : String(error),
				}),
		});
		yield* assertSameAccount(ctx.layout, invite.account);
		const scope = { account: invite.account };
		const base = `/v1/pairings/${encodeURIComponent(invite.pairing)}`;
		const keys = {
			sig: ctx.identity.signingPublicJwk,
			kx: ctx.identity.kxPublicJwk,
			nx: admissionBody(ctx, "pairing").nx,
			platform: "cli",
			principal: ctx.identity.principalId,
			hostId: ctx.identity.hostId,
		};
		const commitment = pairingCommitment(invite.pairing, keys);
		const committed = yield* guestFetch(
			ctx,
			"POST",
			edgeUrl(invite.origin, `${base}/commit`, scope),
			{
				account: invite.account,
				commitment,
				mac: pairingMac(invite.secret, invite.pairing, commitment),
			},
		);
		if (committed.status === 410) return yield* fail("Host invitation expired", "unavailable");
		if (!committed.ok)
			return yield* refused(committed, "Host invitation request failed", "unavailable");
		const revealed = yield* guestFetch(
			ctx,
			"POST",
			edgeUrl(invite.origin, `${base}/reveal`, scope),
			{
				account: invite.account,
				sig: keys.sig,
				kx: keys.kx,
				nx: keys.nx,
				platform: keys.platform,
				principal: keys.principal,
				hostId: keys.hostId,
			},
		);
		if (!revealed.ok)
			return yield* refused(revealed, "Host invitation request failed", "unavailable");
		const receipt = (yield* readJson(revealed)).receiptToken;
		if (typeof receipt !== "string") return yield* fail("Invalid host invitation response");
		ctx.output(`Waiting for ${invite.account} to approve ${ctx.name}.`);
		const view = edgeUrl(invite.origin, base, scope);
		for (;;) {
			const response = yield* guestFetch(ctx, "GET", view, undefined, {
				"pairing-receipt": receipt,
			});
			if (response.status === 410) return yield* fail("Host invitation expired", "unavailable");
			if (!response.ok)
				return yield* refused(response, "Host invitation request failed", "unavailable");
			const state = yield* readJson(response);
			if (state.state === "cancelled" || state.state === "rejected")
				return yield* fail("Host invitation was cancelled", "conflict");
			if (state.state === "unavailable")
				return yield* fail("Host invitation expired", "unavailable");
			if (state.state === "welcomed" && typeof state.sealedWelcome === "string") {
				const sealed = base64UrlDecode(state.sealedWelcome);
				const opened = yield* hpkeOpen({
					recipientKey: ctx.identity.kxPrivateKey,
					info: PAIRING_WELCOME_INFO,
					box: { enc: sealed.subarray(0, 65), ciphertext: sealed.subarray(65) },
				}).pipe(
					Effect.mapError(
						() =>
							new HostCallError({ code: "invalid", message: "Host welcome could not be opened" }),
					),
				);
				const welcome = JSON.parse(new TextDecoder().decode(opened)) as {
					readonly head?: { readonly seq: number; readonly hash: string };
					readonly mac?: string;
				};
				const enc = new TextEncoder();
				if (
					!welcome.head ||
					typeof welcome.mac !== "string" ||
					!constantTimeEqual(
						enc.encode(welcome.mac),
						enc.encode(pairingWelcomeMac(invite.secret, invite.pairing, welcome.head)),
					)
				)
					return yield* fail("Host welcome failed verification", "not_authorised");
				invite.secret.fill(0);
				return yield* completeEnrollment(ctx, invite.origin, invite.account, undefined, "pairing");
			}
			yield* Effect.sleep(Duration.millis(500));
		}
	});
}

export function enrollFromDocument(
	ctx: EnrollmentContext,
	document: unknown,
	reset: boolean,
): Effect.Effect<HostUplinkConfig, HostCallError> {
	return Effect.gen(function* () {
		const doc = yield* Schema.decodeUnknownEffect(
			Schema.Struct({
				account: Schema.String,
				control_plane: Schema.Struct({
					origin: Schema.String,
					jurisdiction: Schema.optionalKey(Schema.Literal("eu")),
				}),
				log: Schema.Array(Schema.Unknown),
			}),
		)(document).pipe(
			Effect.mapError(
				() => new HostCallError({ code: "invalid", message: "Invalid enrollment document" }),
			),
		);
		const origin = yield* controlOriginOf(doc.control_plane.origin);
		if (!reset) yield* assertSameAccount(ctx.layout, doc.account);
		const nowMs = yield* Clock.currentTimeMillis;
		yield* verifyHostAdmission(
			ctx.identity,
			doc.account,
			origin,
			doc.log,
			Math.floor(nowMs / 1000),
		);
		return yield* completeEnrollment(
			ctx,
			origin,
			doc.account,
			doc.control_plane.jurisdiction,
			"document",
		);
	});
}

export function recoverHostEnrollment(
	ctx: EnrollmentContext,
	input: { readonly origin: string; readonly account: string; readonly code: string },
): Effect.Effect<HostUplinkConfig, HostCallError> {
	return Effect.gen(function* () {
		const origin = yield* controlOriginOf(input.origin);
		const recovery = yield* Effect.try({
			try: () => recoveryKeyFromCode(input.code),
			catch: (error) =>
				new HostCallError({
					code: "invalid",
					message: error instanceof Error ? error.message : String(error),
				}),
		});
		const signer: DpopSigner = recovery.privateKey;
		const logUrl = edgeUrl(origin, `/v1/accounts/${encodeURIComponent(input.account)}/log`);
		const recoveryFetch = (method: "GET" | "POST", body?: unknown) =>
			Effect.gen(function* () {
				const proof = yield* createDpopProof(
					{ request: { method, url: logUrl }, publicKey: recovery.jwk },
					signer,
				).pipe(
					Effect.mapError((e) => new HostCallError({ code: "not_authorised", message: e.message })),
				);
				return yield* Effect.tryPromise({
					try: () =>
						(ctx.fetchPort ?? globalThis.fetch)(
							new Request(logUrl, {
								method,
								redirect: "error",
								headers: {
									dpop: proof,
									...(body !== undefined ? { "content-type": "application/json" } : {}),
								},
								...(body !== undefined ? { body: JSON.stringify(body) } : {}),
							}),
						),
					catch: () =>
						new HostCallError({ code: "unavailable", message: "Control plane unreachable" }),
				});
			});
		const read = yield* recoveryFetch("GET");
		if (read.status === 401 || read.status === 403)
			return yield* fail("The recovery code does not match this account", "not_authorised");
		if (!read.ok) return yield* refused(read, "Could not read the membership log", "unavailable");
		const entries = (yield* readJson(read)).entries;
		if (!Array.isArray(entries) || entries.length === 0)
			return yield* fail("The control plane returned an empty membership log");
		const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
		const state = yield* Effect.try({
			try: () =>
				verifyMembershipChain(membershipEntryHash(entries[0]), entries, { now: nowSeconds }),
			catch: (error) =>
				new HostCallError({
					code: "invalid",
					message: `Membership log failed verification: ${error instanceof Error ? error.message : String(error)}`,
				}),
		});
		if (accountIdFromGenesis(entries[0]) !== input.account)
			return yield* fail("The signed log names a different account");
		if (!state.recovery || state.recovery.kid !== jwkThumbprint(recovery.jwk))
			return yield* fail("The recovery code does not match this account", "not_authorised");
		const existing = state.principals.get(ctx.identity.principalId);
		if (!existing || existing.revoked) {
			const entry = signMembershipEntry(
				createNextMembershipEntry(entries[entries.length - 1], {
					op: "add_principal",
					ts: nowSeconds,
					signer: { type: "recovery", kid: state.recovery.kid },
					body: { ...admissionBody(ctx, "recovery"), nonce: base64UrlEncode(randomBytes(16)) },
				}),
				recovery.privateKey,
			);
			const appended = yield* recoveryFetch("POST", { entries: [entry] });
			if (!appended.ok)
				return yield* refused(
					appended,
					"The control plane refused the recovery admission",
					"conflict",
				);
		}
		recovery.privateKey.fill(0);
		return yield* completeEnrollment(ctx, origin, input.account, undefined, "recovery");
	});
}
