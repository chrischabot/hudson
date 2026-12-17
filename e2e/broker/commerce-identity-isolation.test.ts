import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	deriveHostIdFromSigningJwk,
	derivePrincipalIdFromJwk,
	ensureHostLayoutSync,
	startDaemonRuntime,
} from "@hudson/host";
import { decodeEnvelope } from "@hudson/protocol/codec";
import {
	base64UrlDecode,
	base64UrlEncode,
	p256Keygen,
	p256Verify,
	x25519Keygen,
} from "@hudson/protocol/crypto";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { RP_PROTOCOL_VERSION } from "@hudson/protocol/rp";
import { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR, sspSessionDefaults } from "@hudson/protocol/ssp";
import { jwkThumbprint } from "@hudson/protocol/trust";
import { IdentityFactoryLive, mintPrefixedId, mintUuidv7 } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

type RpcResponse =
	| { readonly ok: true; readonly result: unknown }
	| { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

interface RawClient {
	readonly call: (
		method: string,
		params?: Record<string, unknown>,
		body?: Uint8Array<ArrayBuffer>,
	) => Promise<RpcResponse>;
	readonly close: () => void;
}

const toOwnedBytes = (text: string): Uint8Array<ArrayBuffer> => {
	const encoded = new TextEncoder().encode(text);
	const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
	out.set(encoded);
	return out;
};

function connectRawSsp(socketPath: string, authToken: string): Promise<RawClient> {
	return new Promise((resolveClient, rejectClient) => {
		const decoder = new FrameDecoder();
		const socket = connect(socketPath);
		let nextId = 1;
		const pending = new Map<number, (res: RpcResponse) => void>();

		socket.on("error", rejectClient);
		socket.on("connect", () => {
			socket.write(
				encodeFramedEnvelope({
					t: "hello",
					protocol: SSP_PROTOCOL_MAJOR,
					minor: SSP_PROTOCOL_MINOR,
					role: "client",
					auth: authToken,
					features: [],
					compression: [],
					calls: sspSessionDefaults.calls,
					limits: sspSessionDefaults.limits,
					time: Date.now(),
				}),
			);
		});
		socket.on("data", (chunk: Buffer) => {
			const bytes = new Uint8Array(new ArrayBuffer(chunk.byteLength));
			bytes.set(chunk);
			decoder.push(bytes, (rawFrame) => {
				const env = decodeEnvelope(rawFrame);
				const hdr = env.header as Record<string, unknown>;
				if (hdr.t === "hello.ack") {
					resolveClient({
						call: (method, params = {}, body) =>
							new Promise((resolveCall) => {
								const id = nextId++;
								pending.set(id, resolveCall);
								socket.write(
									encodeFramedEnvelope(
										{
											t: "call",
											id,
											method,
											params,
											requestId: Effect.runSync(mintUuidv7),
										},
										body,
									),
								);
							}),
						close: () => {
							socket.end();
						},
					});
					return;
				}
				if (hdr.t === "res" && typeof hdr.id === "number") {
					const cb = pending.get(hdr.id);
					if (cb) {
						pending.delete(hdr.id);
						if (hdr.ok === true) {
							cb({ ok: true, result: hdr.result });
						} else {
							const err = (hdr.error ?? {}) as Record<string, unknown>;
							cb({
								ok: false,
								error: {
									code: String(err.code ?? "unavailable"),
									message: String(err.message ?? "SSP call failed"),
								},
							});
						}
					}
					return;
				}
				if (hdr.t === "bye") {
					rejectClient(new Error(`SSP bye: ${String(hdr.reason)}`));
				}
			});
		});
	});
}

function connectRawRp(
	socketPath: string,
	helloParams: Record<string, unknown>,
): Promise<RawClient> {
	return new Promise((resolveClient, rejectClient) => {
		const decoder = new FrameDecoder();
		const socket: Socket = connect(socketPath);
		let nextId = 1;
		const pending = new Map<number, (res: RpcResponse) => void>();

		socket.on("error", rejectClient);
		socket.on("connect", () => {
			const helloId = nextId++;
			pending.set(helloId, (res) => {
				if (!res.ok) {
					rejectClient(new Error(`RP hello failed: ${res.error.code}: ${res.error.message}`));
					return;
				}
				resolveClient({
					call: (method, params = {}, body) =>
						new Promise((resolveCall) => {
							const id = nextId++;
							pending.set(id, resolveCall);
							socket.write(encodeFramedEnvelope({ jsonrpc: "2.0", id, method, params }, body));
						}),
					close: () => {
						socket.end();
					},
				});
			});
			socket.write(
				encodeFramedEnvelope({
					jsonrpc: "2.0",
					id: helloId,
					method: "runner.hello",
					params: helloParams,
				}),
			);
		});
		socket.on("data", (chunk: Buffer) => {
			const bytes = new Uint8Array(new ArrayBuffer(chunk.byteLength));
			bytes.set(chunk);
			decoder.push(bytes, (rawFrame) => {
				const env = decodeEnvelope(rawFrame);
				const hdr = env.header as Record<string, unknown>;
				if (typeof hdr.method === "string" && typeof hdr.id === "number") {
					socket.write(encodeFramedEnvelope({ jsonrpc: "2.0", id: hdr.id, result: { ok: true } }));
					return;
				}
				if (typeof hdr.id === "number") {
					const cb = pending.get(hdr.id);
					if (!cb) return;
					pending.delete(hdr.id);
					if (hdr.ok === true || hdr.error === undefined) {
						cb({ ok: true, result: hdr.result });
					} else {
						const err = (hdr.error ?? {}) as Record<string, unknown>;
						const data = (err.data ?? {}) as Record<string, unknown>;
						cb({
							ok: false,
							error: {
								code: String(data.code ?? err.code ?? "unavailable"),
								message: String(err.message ?? "RP call failed"),
							},
						});
					}
				}
			});
		});
	});
}

describe("commerce.identity key isolation, ownerOnly gating, RFC 9421 validation & legacy migration", () => {
	let root = "";
	let home = "";
	let scope: Scope.Closeable;
	let runtime: Effect.Success<ReturnType<typeof startDaemonRuntime>>;
	let ownerSsp: RawClient;
	let daemonSsp: RawClient;
	let rp: RawClient;

	beforeAll(async () => {
		root = mkdtempSync(join(tmpdir(), "hh-p003-"));
		chmodSync(root, 0o700);
		home = join(root, "home");
		mkdirSync(home, { mode: 0o700 });

		scope = Effect.runSync(Scope.make());
		runtime = await Effect.runPromise(
			startDaemonRuntime({
				homePath: home,
				version: "1.0.0",
				autoSpawnRunners: false,
			}).pipe(Effect.provide(IdentityFactoryLive), Scope.provide(scope)),
		);

		const discovery = JSON.parse(readFileSync(runtime.layout.daemonJson, "utf8")) as {
			readonly ownerSock: string;
			readonly ownerToken: string;
			readonly daemonSock: string;
			readonly token: string;
		};
		ownerSsp = await connectRawSsp(discovery.ownerSock, discovery.ownerToken);
		daemonSsp = await connectRawSsp(discovery.daemonSock, discovery.token);

		const threadId = Effect.runSync(mintPrefixedId("thr_"));
		const created = await ownerSsp.call("thread.create", {
			threadId,
			title: "Commerce isolation thread",
		});
		expect(created.ok).toBe(true);

		const spawned = await Effect.runPromise(
			runtime.runners.spawnRunner({
				threadId,
				mode: "work",
				placementEpoch: 1,
				directoryPath: join(runtime.layout.threadsDir, threadId),
			}),
		);
		rp = await connectRawRp(runtime.layout.runnerSock, {
			runnerInstanceId: spawned.record.runner_instance_id,
			threadId,
			secret: spawned.secret,
			mode: "work",
			pid: spawned.record.pid,
			identity: {
				bootId: spawned.record.boot_id,
				processStart: spawned.record.process_start,
			},
			version: "1.0.0",
			rp: [RP_PROTOCOL_VERSION],
			writerEpoch: spawned.record.writer_epoch,
			placementEpoch: spawned.record.placement_epoch,
			wake: { active: false },
		});
	}, 90_000);

	afterAll(async () => {
		rp?.close();
		daemonSsp?.close();
		ownerSsp?.close();
		if (scope) await Effect.runPromise(Scope.close(scope, Exit.void));
		if (root) rmSync(root, { recursive: true, force: true });
	}, 90_000);

	test(
		"uses dedicated P-256 commerce key distinct from host primary signing key on SSP & RP",
		async () => {
			expect("commerceSigningPrivateKey" in runtime.identity).toBe(false);
			expect(runtime.identity.commerceSigningKeyThumbprint).not.toBe(
				runtime.identity.signingKeyThumbprint,
			);

			const ownerProfile = await ownerSsp.call("commerce.identity.get", {});
			const daemonProfile = await daemonSsp.call("commerce.identity.get", {});
			const rpProfile = await rp.call("commerce.identity.get", {});
			expect(ownerProfile.ok).toBe(true);
			expect(daemonProfile.ok).toBe(true);
			expect(rpProfile.ok).toBe(true);
			if (!ownerProfile.ok || !daemonProfile.ok || !rpProfile.ok) return;

			const profile = ownerProfile.result as {
				readonly keyId: string;
				readonly directoryUrl: string;
			};
			expect(profile).toEqual(daemonProfile.result as typeof profile);
			expect(profile).toEqual(rpProfile.result as typeof profile);
			expect(profile.keyId).toBe(runtime.identity.commerceSigningKeyThumbprint);
			expect(profile.keyId).not.toBe(runtime.identity.signingKeyThumbprint);
			expect(
				profile.directoryUrl.endsWith(`/jwks/${runtime.identity.commerceSigningKeyThumbprint}`),
			).toBe(true);

			for (const alg of ["ecdsa-p256-sha256", "es256"] as const) {
				const sigBase = [
					'"@method": POST',
					'"@authority": merchant.example',
					'"@path": /checkout',
					'"@query-param";name="item": jacket',
					'"content-digest": sha-256=:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:',
					`"@signature-params": ("@method" "@authority" "@path" "@query-param";name="item" "content-digest");created=1700000000;expires=1700000300;nonce="n-1";alg="${alg}";keyid="${profile.keyId}";tag="web-bot-auth"`,
				].join("\n");
				const body = toOwnedBytes(sigBase);

				const ownerSig = await ownerSsp.call("commerce.identity.sign", {}, body);
				const rpSig = await rp.call("commerce.identity.sign", {}, body);
				expect(ownerSig.ok).toBe(true);
				expect(rpSig.ok).toBe(true);
				if (!ownerSig.ok || !rpSig.ok) return;

				for (const res of [ownerSig.result, rpSig.result]) {
					const rawSig = base64UrlDecode(String((res as { readonly signature: string }).signature));
					expect(runtime.identity.verifyCommerceEs256(body, rawSig)).toBe(true);
					expect(p256Verify(runtime.identity.commerceSigningPublicJwk, body, rawSig, "raw")).toBe(
						true,
					);
					expect(runtime.identity.verifyEs256(body, rawSig)).toBe(false);
					expect(p256Verify(runtime.identity.signingPublicJwk, body, rawSig, "raw")).toBe(false);
				}
			}
		},
		{ timeout: 90_000 },
	);

	test(
		"rejects non-owner daemon.sock SSP caller for commerce.identity.sign with forbidden",
		async () => {
			const validBody = toOwnedBytes(
				`"@authority": merchant.example\n"@signature-params": ("@authority");created=1700000000;keyid="${runtime.identity.commerceSigningKeyThumbprint}";tag="web-bot-auth"`,
			);
			const denied = await daemonSsp.call("commerce.identity.sign", {}, validBody);
			expect(denied).toMatchObject({ ok: false, error: { code: "forbidden" } });
		},
		{ timeout: 90_000 },
	);

	test(
		"rejects arbitrary non-RFC-9421 payloads and malformed signature bases with invalid on SSP & RP",
		async () => {
			const keyId = runtime.identity.commerceSigningKeyThumbprint;
			const invalidCases: readonly {
				readonly name: string;
				readonly body?: Uint8Array<ArrayBuffer> | undefined;
			}[] = [
				{ name: "empty body", body: undefined },
				{ name: "compact JWT", body: toOwnedBytes("eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiIxIn0") },
				{
					name: "canonical JSON array",
					body: toOwnedBytes('["hudson/mission/request",{"threadId":"thr_1"}]'),
				},
				{ name: "JSON object", body: toOwnedBytes('{"@authority":"merchant.example"}') },
				{
					name: "missing @signature-params",
					body: toOwnedBytes('"@authority": merchant.example\n"@path": /checkout'),
				},
				{
					name: "trailing newline",
					body: toOwnedBytes(
						`"@authority": merchant.example\n"@signature-params": ("@authority");created=1700000000;keyid="${keyId}"\n`,
					),
				},
				{
					name: "CRLF injection",
					body: toOwnedBytes(
						`"@authority": merchant.example\r\n"@signature-params": ("@authority");created=1700000000;keyid="${keyId}"`,
					),
				},
				{
					name: "NUL byte",
					body: toOwnedBytes(
						`"@authority": merchant.example\u0000\n"@signature-params": ("@authority");created=1700000000;keyid="${keyId}"`,
					),
				},
				{
					name: "UTF-8 BOM",
					body: toOwnedBytes(
						`\uFEFF"@authority": merchant.example\n"@signature-params": ("@authority");created=1700000000;keyid="${keyId}"`,
					),
				},
				{
					name: "missing created",
					body: toOwnedBytes(
						`"@authority": merchant.example\n"@signature-params": ("@authority");keyid="${keyId}"`,
					),
				},
				{
					name: "missing keyid",
					body: toOwnedBytes(
						'"@authority": merchant.example\n"@signature-params": ("@authority");created=1700000000',
					),
				},
				{
					name: "wrong keyid (primary host thumbprint)",
					body: toOwnedBytes(
						`"@authority": merchant.example\n"@signature-params": ("@authority");created=1700000000;keyid="${runtime.identity.signingKeyThumbprint}"`,
					),
				},
				{
					name: "wrong alg rs256",
					body: toOwnedBytes(
						`"@authority": merchant.example\n"@signature-params": ("@authority");created=1700000000;alg="rs256";keyid="${keyId}"`,
					),
				},
				{
					name: "wrong alg hs256",
					body: toOwnedBytes(
						`"@authority": merchant.example\n"@signature-params": ("@authority");created=1700000000;alg="hs256";keyid="${keyId}"`,
					),
				},
				{
					name: "wrong alg none",
					body: toOwnedBytes(
						`"@authority": merchant.example\n"@signature-params": ("@authority");created=1700000000;alg="none";keyid="${keyId}"`,
					),
				},
				{
					name: "wrong alg ed25519",
					body: toOwnedBytes(
						`"@authority": merchant.example\n"@signature-params": ("@authority");created=1700000000;alg="ed25519";keyid="${keyId}"`,
					),
				},
				{
					name: "mismatched covered components",
					body: toOwnedBytes(
						`"@authority": merchant.example\n"@signature-params": ("@authority" "@path");created=1700000000;keyid="${keyId}"`,
					),
				},
				{
					name: "duplicate covered components",
					body: toOwnedBytes(
						`"@authority": a.example\n"@authority": b.example\n"@signature-params": ("@authority" "@authority");created=1700000000;keyid="${keyId}"`,
					),
				},
				{
					name: "@query-param without name",
					body: toOwnedBytes(
						`"@query-param": jacket\n"@signature-params": ("@query-param");created=1700000000;keyid="${keyId}"`,
					),
				},
				{
					name: "expires before created",
					body: toOwnedBytes(
						`"@authority": merchant.example\n"@signature-params": ("@authority");created=1700000100;expires=1700000050;keyid="${keyId}"`,
					),
				},
				{
					name: "unknown derived component",
					body: toOwnedBytes(
						`"@evil": value\n"@signature-params": ("@evil");created=1700000000;keyid="${keyId}"`,
					),
				},
			];

			for (const item of invalidCases) {
				const sspErr = await ownerSsp.call("commerce.identity.sign", {}, item.body);
				expect({ case: item.name, transport: "ssp", res: sspErr }).toMatchObject({
					case: item.name,
					transport: "ssp",
					res: { ok: false, error: { code: "invalid" } },
				});
				const rpErr = await rp.call("commerce.identity.sign", {}, item.body);
				expect({ case: item.name, transport: "rp", res: rpErr }).toMatchObject({
					case: item.name,
					transport: "rp",
					res: { ok: false, error: { code: "invalid" } },
				});
			}
		},
		{ timeout: 90_000 },
	);

	test(
		"lazily migrates pre-Plan-003 identity.json at 0o600 and preserves commerce keyId across restart",
		async () => {
			const legacyRoot = mkdtempSync(join(tmpdir(), "hh-p003-legacy-"));
			chmodSync(legacyRoot, 0o700);
			const legacyHome = join(legacyRoot, "home");
			const { layout } = ensureHostLayoutSync(legacyHome);

			const signingPair = p256Keygen();
			const kxPair = p256Keygen();
			const { publicKey, privateKey } = generateKeyPairSync("ed25519");
			const xPair = x25519Keygen();
			const legacyHostId = deriveHostIdFromSigningJwk(signingPair.jwk);
			const legacyPrincipalId = derivePrincipalIdFromJwk(signingPair.jwk);
			const legacyThumbprint = jwkThumbprint(signingPair.jwk);

			const legacyIdentity = {
				schemaVersion: 1 as const,
				hostId: legacyHostId,
				principalId: legacyPrincipalId,
				signingPrivateKeyB64: base64UrlEncode(signingPair.privateKey),
				signingPublicJwk: signingPair.jwk,
				kxPrivateKeyB64: base64UrlEncode(kxPair.privateKey),
				kxPublicJwk: kxPair.jwk,
				ed25519PrivateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
				ed25519PublicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
				x25519PrivateKeyB64: base64UrlEncode(xPair.privateKey),
				x25519PublicKeyB64: base64UrlEncode(xPair.publicKey),
				createdAtMs: 1_700_000_000_000,
			};
			writeFileSync(layout.identityJson, `${JSON.stringify(legacyIdentity, null, 2)}\n`, {
				mode: 0o600,
			});
			chmodSync(layout.identityJson, 0o600);

			let preRestartBody: Uint8Array<ArrayBuffer> = new Uint8Array(new ArrayBuffer(0));
			let preRestartSig: Uint8Array = new Uint8Array(0);
			let migratedKeyId = "";
			let migratedJwk: typeof signingPair.jwk = signingPair.jwk;

			const scope1 = Effect.runSync(Scope.make());
			try {
				const rt1 = await Effect.runPromise(
					startDaemonRuntime({
						homePath: legacyHome,
						version: "1.0.0",
						autoSpawnRunners: false,
					}).pipe(Effect.provide(IdentityFactoryLive), Scope.provide(scope1)),
				);
				expect(rt1.identity.hostId).toBe(legacyHostId);
				expect(rt1.identity.principalId).toBe(legacyPrincipalId);
				expect(rt1.identity.signingKeyThumbprint).toBe(legacyThumbprint);
				expect(rt1.identity.commerceSigningKeyThumbprint).not.toBe(legacyThumbprint);
				migratedKeyId = rt1.identity.commerceSigningKeyThumbprint;
				migratedJwk = rt1.identity.commerceSigningPublicJwk;

				expect(statSync(layout.identityJson).mode & 0o777).toBe(0o600);
				const persisted = JSON.parse(readFileSync(layout.identityJson, "utf8")) as Record<
					string,
					unknown
				>;
				expect(persisted.hostId).toBe(legacyHostId);
				expect(persisted.signingPrivateKeyB64).toBe(legacyIdentity.signingPrivateKeyB64);
				expect(persisted.signingPublicJwk).toEqual(legacyIdentity.signingPublicJwk);
				expect(typeof persisted.commerceSigningPrivateKeyB64).toBe("string");
				expect(persisted.commerceSigningPublicJwk).toEqual(migratedJwk);

				const disc1 = JSON.parse(readFileSync(rt1.layout.daemonJson, "utf8")) as {
					readonly ownerSock: string;
					readonly ownerToken: string;
				};
				const client1 = await connectRawSsp(disc1.ownerSock, disc1.ownerToken);
				try {
					const profile1 = await client1.call("commerce.identity.get", {});
					expect(profile1).toMatchObject({ ok: true, result: { keyId: migratedKeyId } });

					preRestartBody = toOwnedBytes(
						`"@authority": merchant.example\n"@signature-params": ("@authority");created=1700000000;keyid="${migratedKeyId}";tag="web-bot-auth"`,
					);
					const signed1 = await client1.call("commerce.identity.sign", {}, preRestartBody);
					expect(signed1.ok).toBe(true);
					if (!signed1.ok) return;
					preRestartSig = base64UrlDecode(
						String((signed1.result as { readonly signature: string }).signature),
					);
				} finally {
					client1.close();
				}
			} finally {
				await Effect.runPromise(Scope.close(scope1, Exit.void));
			}

			const scope2 = Effect.runSync(Scope.make());
			try {
				const rt2 = await Effect.runPromise(
					startDaemonRuntime({
						homePath: legacyHome,
						version: "1.0.0",
						autoSpawnRunners: false,
					}).pipe(Effect.provide(IdentityFactoryLive), Scope.provide(scope2)),
				);
				expect(rt2.identity.hostId).toBe(legacyHostId);
				expect(rt2.identity.signingKeyThumbprint).toBe(legacyThumbprint);
				expect(rt2.identity.commerceSigningKeyThumbprint).toBe(migratedKeyId);
				expect(rt2.identity.commerceSigningPublicJwk).toEqual(migratedJwk);
				expect(statSync(layout.identityJson).mode & 0o777).toBe(0o600);
				expect(rt2.identity.verifyCommerceEs256(preRestartBody, preRestartSig)).toBe(true);
				expect(p256Verify(migratedJwk, preRestartBody, preRestartSig, "raw")).toBe(true);
				expect(rt2.identity.verifyEs256(preRestartBody, preRestartSig)).toBe(false);

				const disc2 = JSON.parse(readFileSync(rt2.layout.daemonJson, "utf8")) as {
					readonly ownerSock: string;
					readonly ownerToken: string;
				};
				const client2 = await connectRawSsp(disc2.ownerSock, disc2.ownerToken);
				try {
					const profile2 = await client2.call("commerce.identity.get", {});
					expect(profile2).toMatchObject({ ok: true, result: { keyId: migratedKeyId } });
				} finally {
					client2.close();
				}
			} finally {
				await Effect.runPromise(Scope.close(scope2, Exit.void));
				rmSync(legacyRoot, { recursive: true, force: true });
			}
		},
		{ timeout: 90_000 },
	);
});
