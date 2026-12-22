import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeCarrierAdmission } from "@hudson/host/carrier-admission";
import { HostCallError } from "@hudson/host/errors";
import { loadOrCreateHostIdentity } from "@hudson/host/identity";
import { makeInferenceTransfer } from "@hudson/host/inference-transfer";
import { ensureHostLayoutSync } from "@hudson/host/layout";
import { makeAuthService } from "@hudson/hub/auth";
import { makeDeviceCodeService } from "@hudson/hub/device-code";
import { makeMembershipService } from "@hudson/hub/membership";
import { makePushTransports } from "@hudson/hub/push-transports";
import {
	type DurableSqlBinding,
	type DurableSqlCursor,
	type DurableStoragePort,
	initializeHubSchema,
} from "@hudson/hub/storage";
import { makeProtectedSessionStore } from "@hudson/inference/credstore";
import { deriveProfileId, OPENAI_PLAN_SCOPE } from "@hudson/inference/siwc";
import { OPENAI_ISSUER } from "@hudson/inference/types";
import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	base64UrlEncode,
	p256JwkToPublicKey,
	p256Keygen,
	x25519Keygen,
} from "@hudson/protocol/crypto";
import { hpkeSeal } from "@hudson/protocol/hpke";
import { hubHelloVersion, isHubHelloRefusal, negotiateHubHello } from "@hudson/protocol/hub-hello";
import { InferenceProfileId } from "@hudson/protocol/ids";
import { sealNotification } from "@hudson/protocol/notification-seal";
import {
	accountIdFromGenesis,
	createGenesisEntry,
	createNextMembershipEntry,
	jwkThumbprint,
	signMembershipEntry,
} from "@hudson/protocol/trust";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { withMobileEnrollmentCors } from "../../apps/control/src/mobile-enrollment.ts";

const NOTIFICATION_SERVICE_SWIFT = new URL(
	"../../apps/mobile/ios/App/NotificationService/NotificationService.swift",
	import.meta.url,
).pathname;

const tempRoots: string[] = [];
const makeTempRoot = (prefix: string) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempRoots.push(dir);
	return dir;
};

afterAll(() => {
	for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

function makeHubStorage(db: Database): DurableStoragePort {
	const sql = {
		exec<Row extends Record<string, unknown> = Record<string, unknown>>(
			statement: string,
			...bindings: readonly DurableSqlBinding[]
		): DurableSqlCursor<Row> {
			const args = bindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b));
			const rows = db.query(statement).all(...(args as never[])) as Row[];
			const written = db.query<{ n: number }, []>("SELECT changes() AS n").get()?.n ?? 0;
			return {
				toArray: () => rows,
				one: () => rows[0] as Row,
				rowsWritten: written,
				[Symbol.iterator]: () => rows[Symbol.iterator](),
			};
		},
	};
	initializeHubSchema(sql);
	return {
		sql,
		transactionSync: <T>(fn: () => T) => db.transaction(fn)(),
		getAlarm: async () => null,
		setAlarm: async () => {},
		deleteAlarm: async () => {},
	} as unknown as DurableStoragePort;
}

test("TS-to-Swift golden APNs E2EE vector compiles against NotificationService.swift via swiftc and decrypts", async () => {
	const root = makeTempRoot("hh-swift-apns-");
	const recipient = p256Keygen();
	const accountId = "acct_01J9MANT000000000000000971";
	const notificationId = "ntf_01J9MANT000000000000000971";
	const hostId = "host_01J9MANT000000000000000971";
	const threadId = "thr_01J9MANT000000000000000971";

	const sealed = await Effect.runPromise(
		sealNotification(
			accountId,
			{
				notificationId,
				hostId,
				threadId,
				threadTitle: "Release Review",
				kind: "approval",
				title: "Approve production deploy?",
				body: "Worker requests approval for release 1.2.3.",
				actionIds: ["allow", "deny"],
				requestId: "req-apns-swift-1",
			},
			[{ principalId: "dev_ios_1", kx: recipient.jwk }],
		),
	);

	let capturedApnsBody = "";
	const apnsKeyPair = await crypto.subtle.generateKey(
		{ name: "ECDSA", namedCurve: "P-256" },
		true,
		["sign", "verify"],
	);
	const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", apnsKeyPair.privateKey));
	const apnsPem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString("base64")}\n-----END PRIVATE KEY-----\n`;

	const transports = makePushTransports({
		apns: {
			teamId: "TEAM123456",
			keyId: "KEY1234567",
			privateKeyPem: apnsPem,
			topic: "com.hudson.mobile",
			origin: "https://api.sandbox.push.apple.test",
		},
		fetch: async (request) => {
			capturedApnsBody = await request.text();
			return new Response("{}", { status: 200 });
		},
	});

	const wrapForIos = sealed.wraps.dev_ios_1;
	expect(wrapForIos).toBeDefined();
	if (!wrapForIos) throw new Error("missing dev_ios_1 wrap");
	await Effect.runPromise(
		transports.send({
			jobId: "job_apns_swift_1",
			notificationId,
			transport: "apns",
			endpoint: "a".repeat(64),
			keys: {},
			title: "Hudson",
			body: "New notification",
			badge: 1,
			urgency: "urgent",
			threadId,
			collapseTag: "approval-1",
			ttlSeconds: 300,
			sealedBase64Url: base64UrlEncode(sealed.sealed),
			wrap: wrapForIos,
		}),
	);

	const apnsPayload = JSON.parse(capturedApnsBody) as {
		readonly hudson?: Record<string, unknown>;
	};
	expect(apnsPayload.hudson).toBeDefined();

	const swiftHarness = `
import Foundation

struct ProbeInput: Decodable {
    let hudsonJson: String
    let exchangeKeyBase64: String
    let accountId: String
}

@main
struct ProbeMain {
    static func main() throws {
        let args = CommandLine.arguments
        let inputData = try Data(contentsOf: URL(fileURLWithPath: args[1]))
        let input = try JSONDecoder().decode(ProbeInput.self, from: inputData)
        let hudsonObj = try JSONSerialization.jsonObject(with: Data(input.hudsonJson.utf8)) as? [String: Any]
        let keyData = Data(base64Encoded: input.exchangeKeyBase64)

        let opened = NotificationService.openNotice(
            from: hudsonObj,
            exchangeKey: keyData,
            accountId: input.accountId,
            now: 1760000000
        )
        guard let opened else {
            fputs("FAILED_TO_OPEN\\n", stderr)
            Foundation.exit(2)
        }

        let proj = NotificationService.resolveProjection(
            fallbackTitle: "Fallback",
            fallbackBody: "Fallback body",
            previewLevel: "full",
            expired: false,
            timeWillExpire: false,
            notice: opened,
            threadTitle: opened.threadTitle
        )

        let wrongAccount = NotificationService.openNotice(
            from: hudsonObj,
            exchangeKey: keyData,
            accountId: "acct_wrong_0000000000000000",
            now: 1760000000
        )

        let out: [String: Any] = [
            "notificationId": opened.notificationId,
            "hostId": opened.hostId,
            "threadId": opened.threadId ?? "",
            "title": proj.title,
            "body": proj.body,
            "categoryIdentifier": proj.categoryIdentifier,
            "usedFallback": proj.usedFallback,
            "wrongAccountRejected": wrongAccount == nil
        ]
        let outData = try JSONSerialization.data(withJSONObject: out)
        FileHandle.standardOutput.write(outData)
    }
}
`;
	const harnessPath = join(root, "ProbeMain.swift");
	const binPath = join(root, "apns-probe");
	const inputPath = join(root, "input.json");
	writeFileSync(harnessPath, swiftHarness);
	writeFileSync(
		inputPath,
		JSON.stringify({
			hudsonJson: JSON.stringify(apnsPayload.hudson),
			exchangeKeyBase64: Buffer.from(recipient.privateKey).toString("base64"),
			accountId,
		}),
	);

	const compileRes = Bun.spawnSync(
		["swiftc", "-O", "-o", binPath, NOTIFICATION_SERVICE_SWIFT, harnessPath],
		{ stdout: "pipe", stderr: "pipe" },
	);
	expect(compileRes.exitCode, compileRes.stderr.toString()).toBe(0);

	const runRes = Bun.spawnSync([binPath, inputPath], { stdout: "pipe", stderr: "pipe" });
	expect(runRes.exitCode, runRes.stderr.toString()).toBe(0);
	const swiftResult = JSON.parse(runRes.stdout.toString()) as Record<string, unknown>;
	expect(swiftResult).toEqual({
		notificationId,
		hostId,
		threadId,
		title: "Approve production deploy?",
		body: "Worker requests approval for release 1.2.3.",
		categoryIdentifier: "HUDSON_APPROVAL",
		usedFallback: false,
		wrongAccountRejected: true,
	});
}, 30_000);

test("device-code preserves custody columns on upsert, SIWC failed-admit allows clean retry, CarrierAdmission stops LAN flood, maxRecord=16 is rejected, and Capacitor CORS works", async () => {
	const db = new Database(":memory:");
	const storage = makeHubStorage(db);
	const membership = makeMembershipService(storage);
	const auth = makeAuthService(storage);
	const deviceCode = makeDeviceCodeService(storage);

	const adminSig = p256Keygen();
	const adminKx = p256Keygen();
	const adminNx = base64UrlEncode(x25519Keygen().publicKey);
	const adminPrincipal = "p_adminaaaaaaaaaaaaaaaaaaaaaaaaaa";
	const adminKid = jwkThumbprint(adminSig.jwk);
	const genesisEntry = createGenesisEntry(
		{
			origin: "https://control.hudson.test",
			rpId: "control.hudson.test",
			device: {
				principalId: adminPrincipal,
				kind: "device",
				role: "admin",
				name: "Owner Phone",
				sig: adminSig.jwk,
				kx: adminKx.jwk,
				nx: adminNx,
				capabilities: [],
				notAfter: null,
				via: "genesis",
			},
		} as Parameters<typeof createGenesisEntry>[0],
		adminSig.privateKey,
		1_760_000_000,
	);
	const accountId = accountIdFromGenesis(genesisEntry);
	await Effect.runPromise(
		membership.registerGenesis({
			entries: [genesisEntry],
			expectedAccountId: accountId,
		}),
	);

	const sbSig = p256Keygen();
	const sbKx = p256Keygen();
	const sbNx = base64UrlEncode(x25519Keygen().publicKey);
	const sandboxPrincipal = "p_sbxaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
	await Effect.runPromise(
		auth.registerDelegatedIdentity({
			accountId,
			principalId: sandboxPrincipal,
			hostId: "host_01J9MANT000000000000000972",
			sigJwk: sbSig.jwk,
			sigJkt: jwkThumbprint(sbSig.jwk),
			kxJwk: sbKx.jwk,
			nxPub: sbNx,
			notAfter: Math.floor(Date.now() / 1000) + 3_600,
			epoch: 1,
			delegatedBy: adminPrincipal,
			custodyKind: "host_kept",
			standingBootKey: "boot_key_preserved",
			keeperGeneration: 7,
		}),
	);

	await Effect.runPromise(deviceCode.setEnabled(true));
	const candSig = p256Keygen();
	const candKx = p256Keygen();
	const candNx = base64UrlEncode(x25519Keygen().publicKey);
	const created = await Effect.runPromise(
		deviceCode.createAttempt({
			candidateSigJwk: candSig.jwk,
			candidateKxJwk: candKx.jwk,
			candidateNx: candNx,
			admissionDraft: { name: "MacBook Pro" },
		}),
	);
	await Effect.runPromise(
		deviceCode.inspectAndConfirm({
			attemptId: created.attemptId,
			suppliedCode: created.userCode,
			adminPrincipal,
			adminJkt: adminKid,
		}),
	);
	const addEntry = signMembershipEntry(
		createNextMembershipEntry(genesisEntry, {
			op: "add_principal",
			ts: 1_760_000_010,
			signer: { type: "device", kid: adminKid },
			body: {
				principalId: "p_candaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				kind: "device",
				role: "member",
				name: "MacBook Pro",
				sig: candSig.jwk,
				kx: candKx.jwk,
				nx: candNx,
				capabilities: [],
				notAfter: null,
				via: "pairing",
			},
		}),
		adminSig.privateKey,
	);
	await Effect.runPromise(
		deviceCode.approveAndAppend({
			accountId,
			attemptId: created.attemptId,
			adminPrincipal,
			adminJkt: adminKid,
			signedAdmissionEntry: addEntry,
		}),
	);

	const preserved = db
		.query<
			{
				readonly custody_kind: string | null;
				readonly standing_boot_key: string | null;
				readonly keeper_generation: number | null;
			},
			[string]
		>(
			"SELECT custody_kind, standing_boot_key, keeper_generation FROM principals WHERE principal_id = ?",
		)
		.get(sandboxPrincipal);
	expect(preserved).toEqual({
		custody_kind: "host_kept",
		standing_boot_key: "boot_key_preserved",
		keeper_generation: 7,
	});
	db.close();

	const xfrRoot = makeTempRoot("hh-siwc-admit-");
	const { layout: destLayout } = ensureHostLayoutSync(join(xfrRoot, "dest"));
	const { layout: srcLayout } = ensureHostLayoutSync(join(xfrRoot, "src"));
	const kvStore = new Map<string, unknown>();
	const profId = Schema.decodeUnknownSync(InferenceProfileId)(
		deriveProfileId("cli_test_1", "sub_1", OPENAI_ISSUER),
	);
	let admitFail = true;
	let sessionCounter = 0;

	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const destIdentity = yield* loadOrCreateHostIdentity(destLayout);
				const srcIdentity = yield* loadOrCreateHostIdentity(srcLayout);
				const sessionStore = yield* makeProtectedSessionStore({ mode: "process-memory" });
				const destTransfer = yield* makeInferenceTransfer({
					identity: destIdentity,
					uplink: { controlOrigin: "https://control.hudson.test", accountId },
					sessionStore,
					registration: () => Effect.succeed(undefined),
					readKv: (key) => Effect.succeed(kvStore.get(key)),
					deleteKv: (key) =>
						Effect.sync(() => {
							kvStore.delete(key);
						}),
					install: (_record, kvEntry) =>
						Effect.sync(() => {
							if (kvEntry.value === null) kvStore.delete(kvEntry.key);
							else kvStore.set(kvEntry.key, kvEntry.value);
						}),
					admit: () =>
						admitFail
							? Effect.fail(
									new HostCallError({
										code: "unavailable",
										message: "Simulated admit outage",
									}),
								)
							: Effect.void,
					forget: () => Effect.void,
					nextId: (prefix) => {
						sessionCounter += 1;
						return `${prefix}_01J9MANT00000000000000097${sessionCounter}`;
					},
				});

				const plaintext = canonicalBytes({
					transferId: "xfr_retry_1",
					source: srcIdentity.hostId,
					record: {
						profileId: profId,
						issuer: OPENAI_ISSUER,
						clientId: "cli_test_1",
						accountSubject: "sub_1",
						accessToken: "access_token_value_1",
						refreshToken: "refresh_token_value_1",
						tokenId: "tok_1",
						scopes: [OPENAI_PLAN_SCOPE],
						expiresAtMs: Date.now() + 600_000,
						earliestRefreshAtMs: Date.now() + 60_000,
						obtainedAtMs: Date.now(),
					},
				});
				const box = yield* hpkeSeal({
					recipientPublicKey: p256JwkToPublicKey(destIdentity.kxPublicJwk),
					info: "hudson/session-transfer/v1",
					aad: canonicalBytes({
						domain: "hudson/session-transfer/v1",
						accountId,
						destination: destIdentity.hostId,
					}),
					plaintext,
				});
				const enc = base64UrlEncode(box.enc);
				const sealedBox = base64UrlEncode(box.ciphertext);

				const firstAttempt = yield* Effect.exit(
					destTransfer.import({ enc, sealed: sealedBox }, Bun.randomUUIDv7()),
				);
				expect(Exit.isFailure(firstAttempt)).toBe(true);
				expect(kvStore.has("inference_transfer:xfr_retry_1")).toBe(false);

				admitFail = false;
				const secondAttempt = yield* destTransfer.import(
					{ enc, sealed: sealedBox },
					Bun.randomUUIDv7(),
				);
				expect(secondAttempt.profileId).toBe(profId);
			}),
		),
	);

	await Effect.runPromise(
		Effect.gen(function* () {
			const admission = yield* makeCarrierAdmission({
				strangerConcurrency: 2,
				perSourceConcurrency: 2,
				strikeThreshold: 3,
			});
			const p1 = yield* admission.acquireAdmission("192.168.1.50:1234", "stranger");
			const p2 = yield* admission.acquireAdmission("192.168.1.50:1235", "stranger");
			const p3 = yield* admission.acquireAdmission("192.168.1.50:1236", "stranger");
			expect(p1).toBeDefined();
			expect(p2).toBeDefined();
			expect(p3).toBeUndefined();
			if (p1) yield* p1.release;
			if (p2) yield* p2.release;

			for (let s = 0; s < 3; s++) {
				yield* admission.recordStrike("10.0.0.99:9000");
			}
			expect(yield* admission.isBlocked("10.0.0.99:9001")).toBe(true);
		}),
	);

	const smallRecordNeg = negotiateHubHello(
		{
			account: accountId,
			nonce: "nonce-1",
			version: hubHelloVersion(),
			limits: { maxRecord: 16, maxRoutes: 8, maxMailItem: 1024, keepaliveMs: 15_000 },
		},
		accountId,
	);
	expect(isHubHelloRefusal(smallRecordNeg)).toBe(true);

	const okRecordNeg = negotiateHubHello(
		{
			account: accountId,
			nonce: "nonce-2",
			version: hubHelloVersion(),
			limits: { maxRecord: 128, maxRoutes: 8, maxMailItem: 1024, keepaliveMs: 15_000 },
		},
		accountId,
	);
	expect(isHubHelloRefusal(okRecordNeg)).toBe(false);

	for (const origin of ["capacitor://localhost", "https://localhost"]) {
		const res = await Effect.runPromise(
			withMobileEnrollmentCors(
				new Request(`https://control.hudson.test/v1/accounts/${accountId}/push`, {
					method: "POST",
					headers: { origin },
				}),
				() => Effect.succeed(new Response("{}", { status: 200 })),
			),
		);
		expect(res.headers.get("Access-Control-Allow-Origin")).toBe(origin);
	}
	const evilRes = await Effect.runPromise(
		withMobileEnrollmentCors(
			new Request(`https://control.hudson.test/v1/accounts/${accountId}/keepers/k1/arm`, {
				method: "POST",
				headers: { origin: "https://evil.invalid" },
			}),
			() => Effect.succeed(new Response("{}", { status: 200 })),
		),
	);
	expect(evilRes.headers.get("Access-Control-Allow-Origin")).toBeNull();
});
