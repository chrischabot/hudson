import { expect, test } from "bun:test";
import { type ControlWorkerEnv, handleControlFetch } from "@hudson/control";
import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	base64UrlEncode,
	concatBytes,
	hmacSha256,
	p256Keygen,
	p256Sign,
	randomBytes,
	sha256,
	signatureToDer,
} from "@hudson/protocol/crypto";
import { createDpopProof } from "@hudson/protocol/dpop";
import {
	accountIdFromGenesis,
	createGenesisEntry,
	createNextMembershipEntry,
	jwkThumbprint,
	signMembershipEntry,
} from "@hudson/protocol/trust";
import * as Effect from "effect/Effect";
import { chromium } from "playwright";
import { startControlPlane } from "../edge/control-plane.ts";

test("control-plane /pair?passkey completes real WebAuthn passkey pairing in browser and desktop IPC modes", async () => {
	await using clean = new AsyncDisposableStack();
	const cp = await startControlPlane(clean, {
		PASSKEY_DISCOVERY_KEY: "passkey-e2e-discovery-secret-at-least-32-bytes",
	});
	const port = new URL(cp.origin).port;
	const localhostOrigin = `http://localhost:${port}`;

	const adminSig = p256Keygen();
	const adminKx = p256Keygen();
	const nowSec = Math.floor(Date.now() / 1000);
	const genesis = createGenesisEntry(
		{
			origin: localhostOrigin,
			rpId: "localhost",
			device: {
				principalId: "p_aaaaaaaaaaaaaaaaaaaa",
				kind: "device",
				role: "admin",
				name: "Owner device",
				sig: adminSig.jwk,
				kx: adminKx.jwk,
				nx: base64UrlEncode(randomBytes(32)),
				capabilities: ["admin"],
				notAfter: null,
				via: "genesis",
			},
		},
		adminSig.privateKey,
		nowSec,
	);
	const accountId = accountIdFromGenesis(genesis);

	const regRes = await fetch(`${localhostOrigin}/v1/register`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ entries: [genesis] }),
	});
	expect(regRes.status).toBe(201);

	const browser = await chromium.launch();
	clean.defer(() => browser.close());
	const context = await browser.newContext();
	clean.defer(() => context.close());
	const page = await context.newPage();

	const cdp = await context.newCDPSession(page);
	await cdp.send("WebAuthn.enable");
	const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
		options: {
			protocol: "ctap2",
			transport: "internal",
			hasResidentKey: true,
			hasUserVerification: true,
			isUserVerified: true,
		},
	});
	clean.defer(async () => {
		await cdp
			.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId })
			.catch(() => undefined);
	});

	const pairResp = await page.goto(
		`${localhostOrigin}/pair?register-passkey&account=${encodeURIComponent(accountId)}`,
	);
	expect(pairResp?.status()).toBe(200);
	expect(pairResp?.headers()["content-security-policy"]).toContain("script-src 'nonce-");

	await page.getByRole("button", { name: "Create passkey" }).click();
	await page.locator('body[data-passkey-state="registered"]').waitFor({ timeout: 10000 });
	const credId = await page.locator("body").getAttribute("data-cred-id");
	const publicKeyJwk = await page.locator("body").getAttribute("data-public-key-jwk");
	if (!credId || !publicKeyJwk) throw new Error("Missing passkey registration output");

	const tokenUrl = `${localhostOrigin}/v1/token`;
	const tokenDpop = await Effect.runPromise(
		createDpopProof(
			{ request: { method: "POST", url: tokenUrl }, publicKey: adminSig.jwk },
			adminSig.privateKey,
		),
	);
	const tokenRes = await fetch(tokenUrl, {
		method: "POST",
		headers: { "content-type": "application/json", dpop: tokenDpop },
		body: JSON.stringify({ account: accountId, principal: "p_aaaaaaaaaaaaaaaaaaaa" }),
	});
	expect(tokenRes.status).toBe(200);
	const { access_token: accessToken } = (await tokenRes.json()) as {
		readonly access_token: string;
	};

	const logUrl = `${localhostOrigin}/v1/accounts/${accountId}/log`;
	const enrollEntry = signMembershipEntry(
		createNextMembershipEntry(genesis, {
			ts: nowSec + 1,
			op: "passkey_grant",
			signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
			body: {
				action: "enroll",
				credId,
				rpId: "localhost",
				publicKey: JSON.parse(publicKeyJwk) as JsonWebKey,
				transports: ["internal"],
			},
		}),
		adminSig.privateKey,
	);
	const enrollDpop = await Effect.runPromise(
		createDpopProof(
			{ request: { method: "POST", url: logUrl }, publicKey: adminSig.jwk, accessToken },
			adminSig.privateKey,
		),
	);
	const enrollRes = await fetch(logUrl, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `DPoP ${accessToken}`,
			dpop: enrollDpop,
		},
		body: JSON.stringify({ entries: [enrollEntry] }),
	});
	expect(enrollRes.status).toBe(200);

	await page.goto(`${localhostOrigin}/pair?passkey`);
	await page.getByRole("button", { name: "Continue with passkey" }).click();
	await page
		.locator('body[data-passkey-state="verified"], body[data-passkey-state="error"]')
		.waitFor({ timeout: 10000 });
	expect(await page.locator("#status").textContent()).toBe("Passkey verified");
	expect(await page.locator("body").getAttribute("data-passkey-state")).toBe("verified");
	expect(await page.locator("body").getAttribute("data-account")).toBe(accountId);
	expect(await page.locator("body").getAttribute("data-cred-id")).toBe(credId);

	const desktopOptionsRes = await fetch(`${localhostOrigin}/v1/passkeys/discover/options`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-hudson-account": accountId },
		body: JSON.stringify({ discover: true }),
	});
	expect(desktopOptionsRes.status).toBe(200);
	const desktopOptions = (await desktopOptionsRes.json()) as Record<string, unknown>;

	let capturedResult: Record<string, unknown> | undefined;
	await page.exposeFunction("__hudsonTestDesktopInvoke", (channel: string, payload?: unknown) => {
		if (channel === "hudson:passkey:options") {
			return { kind: "passkey", ...desktopOptions };
		}
		if (channel === "hudson:passkey:result") {
			capturedResult = payload as Record<string, unknown>;
			return null;
		}
		throw new Error(`Unexpected IPC channel: ${channel}`);
	});
	await page.addInitScript(() => {
		(
			window as unknown as {
				hudsonDesktop: { invoke: (c: string, p?: unknown) => Promise<unknown> };
			}
		).hudsonDesktop = {
			invoke: (c: string, p?: unknown) =>
				(
					window as unknown as {
						__hudsonTestDesktopInvoke: (c: string, p?: unknown) => Promise<unknown>;
					}
				).__hudsonTestDesktopInvoke(c, p),
		};
	});

	await page.goto(`${localhostOrigin}/pair?passkey`);
	await page
		.locator('body[data-passkey-state="verified"], body[data-passkey-state="error"]')
		.waitFor({ timeout: 10000 });
	expect(await page.locator("#status").textContent()).toBe("Passkey verified");
	const proof = capturedResult?.proof;
	if (!proof) throw new Error("Missing captured desktop passkey proof");

	const verifyRes = await fetch(`${localhostOrigin}/v1/passkeys/discover/verify`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-hudson-account": accountId },
		body: JSON.stringify(proof),
	});
	expect(verifyRes.status).toBe(200);
	const verified = (await verifyRes.json()) as {
		readonly verified: boolean;
		readonly account: string;
		readonly credId: string;
	};
	expect(verified).toMatchObject({ verified: true, account: accountId, credId });
}, 30000);

test("bare-recovery POST and PUT forward intact body bytes and return 400 invalid_request when body read fails", async () => {
	await using clean = new AsyncDisposableStack();
	const cp = await startControlPlane(clean);
	const port = new URL(cp.origin).port;
	const localhostOrigin = `http://localhost:${port}`;

	const adminSig = p256Keygen();
	const adminKx = p256Keygen();
	const recoverySig = p256Keygen();
	const recoveryKx = p256Keygen();
	const nextRecoverySig = p256Keygen();
	const nextRecoveryKx = p256Keygen();
	const nowSec = Math.floor(Date.now() / 1000);
	const genesis = createGenesisEntry(
		{
			origin: localhostOrigin,
			rpId: "localhost",
			device: {
				principalId: "p_bbbbbbbbbbbbbbbbbbbb",
				kind: "device",
				role: "admin",
				name: "Owner device",
				sig: adminSig.jwk,
				kx: adminKx.jwk,
				nx: base64UrlEncode(randomBytes(32)),
				capabilities: ["admin"],
				notAfter: null,
				via: "genesis",
			},
			recovery: {
				sig: recoverySig.jwk,
				kx: recoveryKx.jwk,
			},
		},
		adminSig.privateKey,
		nowSec,
	);
	const accountId = accountIdFromGenesis(genesis);

	const regRes = await fetch(`${localhostOrigin}/v1/register`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ entries: [genesis] }),
	});
	expect(regRes.status).toBe(201);

	const recoveryKid = jwkThumbprint(recoverySig.jwk);
	const recoveryEntry = signMembershipEntry(
		createNextMembershipEntry(genesis, {
			ts: nowSec + 1,
			op: "recovery_set",
			signer: { type: "recovery", kid: recoveryKid },
			body: {
				sig: nextRecoverySig.jwk,
				kx: nextRecoveryKx.jwk,
			},
		}),
		recoverySig.privateKey,
	);

	const logUrl = `${localhostOrigin}/v1/accounts/${accountId}/log`;
	const postDpop = await Effect.runPromise(
		createDpopProof(
			{ request: { method: "POST", url: logUrl }, publicKey: recoverySig.jwk },
			recoverySig.privateKey,
		),
	);
	const postPayload = JSON.stringify({ entries: [recoveryEntry] });
	const postRes = await fetch(logUrl, {
		method: "POST",
		headers: { "content-type": "application/json", dpop: postDpop },
		body: postPayload,
	});
	expect(postRes.status).toBe(200);
	const postBody = (await postRes.json()) as { readonly head: { readonly seq: number } };
	expect(postBody.head.seq).toBe(1);

	const tokenUrl = `${localhostOrigin}/v1/token`;
	const tokenDpop = await Effect.runPromise(
		createDpopProof(
			{ request: { method: "POST", url: tokenUrl }, publicKey: adminSig.jwk },
			adminSig.privateKey,
		),
	);
	const tokenRes = await fetch(tokenUrl, {
		method: "POST",
		headers: { "content-type": "application/json", dpop: tokenDpop },
		body: JSON.stringify({ account: accountId, principal: "p_bbbbbbbbbbbbbbbbbbbb" }),
	});
	expect(tokenRes.status).toBe(200);
	const { access_token: adminToken } = (await tokenRes.json()) as {
		readonly access_token: string;
	};
	const logGetDpop = await Effect.runPromise(
		createDpopProof(
			{
				request: { method: "GET", url: logUrl },
				publicKey: adminSig.jwk,
				accessToken: adminToken,
			},
			adminSig.privateKey,
		),
	);
	const logGetRes = await fetch(logUrl, {
		method: "GET",
		headers: { authorization: `DPoP ${adminToken}`, dpop: logGetDpop },
	});
	expect(logGetRes.status).toBe(200);
	const logGetBody = (await logGetRes.json()) as {
		readonly entries: ReadonlyArray<{ readonly seq: number; readonly op: string }>;
	};
	expect(logGetBody.entries).toHaveLength(2);
	expect(logGetBody.entries[1]).toMatchObject({ seq: 1, op: "recovery_set" });

	const putUrl = `${localhostOrigin}/v1/accounts/${accountId}/key-wraps/1/${encodeURIComponent(recoveryKid)}`;
	const putPayload = JSON.stringify({
		kind: "recovery",
		wrapped: base64UrlEncode(randomBytes(48)),
	});
	const putDpop = await Effect.runPromise(
		createDpopProof(
			{ request: { method: "PUT", url: putUrl }, publicKey: nextRecoverySig.jwk },
			nextRecoverySig.privateKey,
		),
	);
	const forwardedBodies: Array<{ readonly method: string; readonly bytes: Uint8Array }> = [];
	const hubJurisdiction = cp.env.HUB.jurisdiction;
	const spyEnv: ControlWorkerEnv = {
		...cp.env,
		HUB: {
			getByName(name) {
				const stub = cp.env.HUB.getByName(name);
				return {
					async fetch(req) {
						const clone = req.clone();
						forwardedBodies.push({
							method: req.method,
							bytes: new Uint8Array(await clone.arrayBuffer()),
						});
						return stub.fetch(req);
					},
				};
			},
			...(hubJurisdiction
				? {
						jurisdiction(j) {
							const jNs = hubJurisdiction(j);
							return {
								getByName(name) {
									const stub = jNs.getByName(name);
									return {
										async fetch(req) {
											const clone = req.clone();
											forwardedBodies.push({
												method: req.method,
												bytes: new Uint8Array(await clone.arrayBuffer()),
											});
											return stub.fetch(req);
										},
									};
								},
							};
						},
					}
				: {}),
		},
	};

	const putForwardRes = await Effect.runPromise(
		handleControlFetch(
			new Request(putUrl, {
				method: "PUT",
				headers: { "content-type": "application/json", dpop: putDpop },
				body: putPayload,
			}),
			spyEnv,
		),
	);
	expect(putForwardRes.status).toBe(403);
	expect(forwardedBodies).toHaveLength(1);
	expect(forwardedBodies[0]?.method).toBe("PUT");
	expect(new TextDecoder().decode(forwardedBodies[0]?.bytes)).toBe(putPayload);

	const forwardedCountBeforeAbort = forwardedBodies.length;
	const abortedPostDpop = await Effect.runPromise(
		createDpopProof(
			{ request: { method: "POST", url: logUrl }, publicKey: nextRecoverySig.jwk },
			nextRecoverySig.privateKey,
		),
	);
	const abortedPostReq = new Request(logUrl, {
		method: "POST",
		headers: { "content-type": "application/json", dpop: abortedPostDpop },
		body: new ReadableStream<Uint8Array>({
			pull() {
				throw new Error("aborted post body");
			},
		}),
	});
	const abortedPostRes = await Effect.runPromise(handleControlFetch(abortedPostReq, spyEnv));
	expect(abortedPostRes.status).toBe(400);
	expect(await abortedPostRes.json()).toEqual({ error: "invalid_request" });

	const abortedPutDpop = await Effect.runPromise(
		createDpopProof(
			{ request: { method: "PUT", url: putUrl }, publicKey: nextRecoverySig.jwk },
			nextRecoverySig.privateKey,
		),
	);
	const abortedPutReq = new Request(putUrl, {
		method: "PUT",
		headers: { "content-type": "application/json", dpop: abortedPutDpop },
		body: new ReadableStream<Uint8Array>({
			pull() {
				throw new Error("aborted put body");
			},
		}),
	});
	const abortedPutRes = await Effect.runPromise(handleControlFetch(abortedPutReq, spyEnv));
	expect(abortedPutRes.status).toBe(400);
	expect(await abortedPutRes.json()).toEqual({ error: "invalid_request" });
	expect(forwardedBodies).toHaveLength(forwardedCountBeforeAbort);
});

test("passkey discover/verify enforces replay, rpId, origin, expiry, signature, signCount, userVerification, and revocation", async () => {
	await using clean = new AsyncDisposableStack();
	const discoverySecret = "passkey-e2e-rejection-secret-at-least-32-bytes";
	const cp = await startControlPlane(clean, {
		PASSKEY_DISCOVERY_KEY: discoverySecret,
	});
	const port = new URL(cp.origin).port;
	const localhostOrigin = `http://localhost:${port}`;

	const adminSig = p256Keygen();
	const adminKx = p256Keygen();
	const nowSec = Math.floor(Date.now() / 1000);
	const genesis = createGenesisEntry(
		{
			origin: localhostOrigin,
			rpId: "localhost",
			device: {
				principalId: "p_cccccccccccccccccccc",
				kind: "device",
				role: "admin",
				name: "Owner device",
				sig: adminSig.jwk,
				kx: adminKx.jwk,
				nx: base64UrlEncode(randomBytes(32)),
				capabilities: ["admin"],
				notAfter: null,
				via: "genesis",
			},
		},
		adminSig.privateKey,
		nowSec,
	);
	const accountId = accountIdFromGenesis(genesis);
	const regRes = await fetch(`${localhostOrigin}/v1/register`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ entries: [genesis] }),
	});
	expect(regRes.status).toBe(201);

	const tokenUrl = `${localhostOrigin}/v1/token`;
	const tokenDpop = await Effect.runPromise(
		createDpopProof(
			{ request: { method: "POST", url: tokenUrl }, publicKey: adminSig.jwk },
			adminSig.privateKey,
		),
	);
	const tokenRes = await fetch(tokenUrl, {
		method: "POST",
		headers: { "content-type": "application/json", dpop: tokenDpop },
		body: JSON.stringify({ account: accountId, principal: "p_cccccccccccccccccccc" }),
	});
	expect(tokenRes.status).toBe(200);
	const { access_token: accessToken } = (await tokenRes.json()) as {
		readonly access_token: string;
	};

	const pkKey = p256Keygen();
	const credId = `cred_${base64UrlEncode(randomBytes(16))}`;
	const logUrl = `${localhostOrigin}/v1/accounts/${accountId}/log`;
	const enrollEntry = signMembershipEntry(
		createNextMembershipEntry(genesis, {
			ts: nowSec + 1,
			op: "passkey_grant",
			signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
			body: {
				action: "enroll",
				credId,
				rpId: "localhost",
				publicKey: pkKey.jwk,
				transports: ["internal"],
			},
		}),
		adminSig.privateKey,
	);
	const enrollDpop = await Effect.runPromise(
		createDpopProof(
			{ request: { method: "POST", url: logUrl }, publicKey: adminSig.jwk, accessToken },
			adminSig.privateKey,
		),
	);
	const enrollRes = await fetch(logUrl, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `DPoP ${accessToken}`,
			dpop: enrollDpop,
		},
		body: JSON.stringify({ entries: [enrollEntry] }),
	});
	expect(enrollRes.status).toBe(200);

	const nextChallenge = async () => {
		const res = await fetch(`${localhostOrigin}/v1/passkeys/discover/options`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ discover: true }),
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as { readonly challenge: string };
		return body.challenge;
	};

	const encoder = new TextEncoder();
	const userHandleB64 = base64UrlEncode(encoder.encode(accountId));
	const buildVerifyBody = (opts: {
		readonly challenge: string;
		readonly rpId?: string;
		readonly origin?: string;
		readonly flags?: number;
		readonly signCount: number;
		readonly tamperSig?: boolean;
	}) => {
		const authData = new Uint8Array(37);
		authData.set(sha256(encoder.encode(opts.rpId ?? "localhost")), 0);
		authData[32] = opts.flags ?? 0x05;
		new DataView(authData.buffer).setUint32(33, opts.signCount, false);
		const clientDataBytes = encoder.encode(
			JSON.stringify({
				type: "webauthn.get",
				challenge: opts.challenge,
				origin: opts.origin ?? localhostOrigin,
			}),
		);
		const sigDer = signatureToDer(
			p256Sign(pkKey.privateKey, concatBytes(authData, sha256(clientDataBytes))),
		);
		if (opts.tamperSig) {
			const lastIdx = sigDer.length - 1;
			sigDer[lastIdx] = (sigDer[lastIdx] ?? 0) ^ 0x01;
		}
		return {
			discover: true,
			challenge: opts.challenge,
			credId,
			assertion: {
				id: credId,
				response: {
					authenticatorData: base64UrlEncode(authData),
					clientDataJSON: base64UrlEncode(clientDataBytes),
					signature: base64UrlEncode(sigDer),
					userHandle: userHandleB64,
				},
			},
		};
	};

	const submitVerify = (payload: Record<string, unknown>) =>
		fetch(`${localhostOrigin}/v1/passkeys/discover/verify`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(payload),
		});

	const baselineChallenge = await nextChallenge();
	const baselinePayload = buildVerifyBody({ challenge: baselineChallenge, signCount: 5 });
	const baselineRes = await submitVerify(baselinePayload);
	expect(baselineRes.status).toBe(200);
	expect(await baselineRes.json()).toMatchObject({
		verified: true,
		account: accountId,
		credId,
		newSignCount: 5,
	});

	const replayRes = await submitVerify(baselinePayload);
	expect(replayRes.status).toBe(403);

	const wrongRpChallenge = await nextChallenge();
	const wrongRpRes = await submitVerify(
		buildVerifyBody({ challenge: wrongRpChallenge, rpId: "evil.example", signCount: 6 }),
	);
	expect(wrongRpRes.status).toBe(403);

	const wrongOriginChallenge = await nextChallenge();
	const wrongOriginRes = await submitVerify(
		buildVerifyBody({
			challenge: wrongOriginChallenge,
			origin: "https://evil.example",
			signCount: 6,
		}),
	);
	expect(wrongOriginRes.status).toBe(403);

	const expiredPacket = randomBytes(72);
	new DataView(
		expiredPacket.buffer,
		expiredPacket.byteOffset,
		expiredPacket.byteLength,
	).setBigUint64(0, BigInt(Math.floor(Date.now() / 1000) - 10), false);
	expiredPacket.set(
		hmacSha256(
			encoder.encode(discoverySecret),
			canonicalBytes({
				domain: "hudson/passkey-discovery/v1",
				origin: localhostOrigin,
				challenge: base64UrlEncode(expiredPacket.subarray(0, 40)),
			}),
		),
		40,
	);
	const expiredChallenge = base64UrlEncode(expiredPacket);
	const expiredRes = await submitVerify(
		buildVerifyBody({ challenge: expiredChallenge, signCount: 6 }),
	);
	expect(expiredRes.status).toBe(403);

	const tamperedChallenge = await nextChallenge();
	const tamperedRes = await submitVerify(
		buildVerifyBody({ challenge: tamperedChallenge, signCount: 6, tamperSig: true }),
	);
	expect(tamperedRes.status).toBe(403);

	const rollbackLowerChallenge = await nextChallenge();
	const rollbackLowerRes = await submitVerify(
		buildVerifyBody({ challenge: rollbackLowerChallenge, signCount: 4 }),
	);
	expect(rollbackLowerRes.status).toBe(403);

	const rollbackEqualChallenge = await nextChallenge();
	const rollbackEqualRes = await submitVerify(
		buildVerifyBody({ challenge: rollbackEqualChallenge, signCount: 5 }),
	);
	expect(rollbackEqualRes.status).toBe(403);

	const unverifiedChallenge = await nextChallenge();
	const unverifiedRes = await submitVerify(
		buildVerifyBody({ challenge: unverifiedChallenge, flags: 0x01, signCount: 6 }),
	);
	expect(unverifiedRes.status).toBe(403);

	const revokeEntry = signMembershipEntry(
		createNextMembershipEntry(enrollEntry, {
			ts: nowSec + 2,
			op: "passkey_grant",
			signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
			body: {
				action: "revoke",
				credId,
			},
		}),
		adminSig.privateKey,
	);
	const revokeDpop = await Effect.runPromise(
		createDpopProof(
			{ request: { method: "POST", url: logUrl }, publicKey: adminSig.jwk, accessToken },
			adminSig.privateKey,
		),
	);
	const revokeRes = await fetch(logUrl, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `DPoP ${accessToken}`,
			dpop: revokeDpop,
		},
		body: JSON.stringify({ entries: [revokeEntry] }),
	});
	expect(revokeRes.status).toBe(200);

	const postRevokeChallenge = await nextChallenge();
	const postRevokeRes = await submitVerify(
		buildVerifyBody({ challenge: postRevokeChallenge, signCount: 7 }),
	);
	expect(postRevokeRes.status).toBe(403);
});
