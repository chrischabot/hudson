import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { makeChannelAdapter } from "@hudson/channels";
import {
	decodeCbor,
	decodeForwardedRequest,
	type EventDraft,
	openInboundPayloadEffect,
	sealInboundPayloadEffect,
} from "@hudson/events/wire";
import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	concatBytes,
	hexEncode,
	hmacSha256,
	p256Keygen,
	p256Sign,
	randomBytes,
	sha256,
	signatureToDer,
} from "@hudson/protocol/crypto";
import { createDpopProof, jkt } from "@hudson/protocol/dpop";
import { generateHpkeKeyPair } from "@hudson/protocol/hpke";
import {
	decodeHubBinaryFrame,
	encodeHubBinaryFrame,
	encodeHubDataFrame,
	HUB_ATTACHMENT_MAX_BYTES,
	HUB_PENDING_LIFETIME_MS,
	type HubShellRecord,
	hubCloseCodes,
	hubLimits,
	mailAckCodes,
	R11_GITHUB_STAGE_THRESHOLD_BYTES,
	R11_OFFLOAD_THRESHOLD_BYTES,
} from "@hudson/protocol/hub";
import type { KeeperMachineState } from "@hudson/protocol/keeper";
import {
	accountIdFromGenesis,
	createGenesisEntry,
	createNextMembershipEntry,
	hostIdFromSigningKey,
	jwkThumbprint,
	signMembershipEntry,
} from "@hudson/protocol/trust";
import { makeTestTiming } from "@hudson/shared/timing";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as fc from "fast-check";
import {
	AccountHub,
	computeRegistrationInvite,
	createHookPublicToken,
	type DurableObjectPort,
	type DurableSqlBinding,
	type DurableSqlCursor,
	type DurableStoragePort,
	type FlyGrantPayload,
	type FlyProviderPort,
	HUB_SCHEMA_TABLES,
	type InMemoryWebSocketPort,
	issueSignedHubTicket,
	makeChannelBindingStore,
	makeHubChannelGateway,
	makeInMemoryWebSocketPair,
	makeMemoryR2Bucket,
	makePushTransports,
	SMTP_REJECT_OVERSIZED,
	SMTP_REJECT_UNKNOWN,
	verifyHookPublicToken,
	verifySignedHubTicket,
	type WebSocketPort,
	type WebSocketUpgradeResponse,
} from "../src/index.ts";

class MutableClock {
	readonly handle: ReturnType<typeof makeTestTiming>;
	constructor(initialMs: number) {
		this.handle = makeTestTiming({ initialWallMs: initialMs });
	}
	get nowMs(): number {
		return this.handle.clock.currentTimeMillisUnsafe();
	}
	advance(ms: number) {
		this.handle.advanceWallMs(ms);
	}
	layer(): Layer.Layer<never> {
		return Layer.succeed(Clock.Clock, this.handle.clock);
	}
}

interface FakeSocket extends WebSocketPort {
	readonly sent: (string | Uint8Array)[];
	closedCode: number | undefined;
	closedReason: string | undefined;
	failNextAttachment: boolean;
}

function makeFakeWebSocket(): FakeSocket {
	let attachment: unknown;
	const sock: FakeSocket = {
		readyState: 1,
		sent: [],
		closedCode: undefined,
		closedReason: undefined,
		failNextAttachment: false,
		send(message) {
			if (typeof message === "string") {
				sock.sent.push(message);
			} else if (message instanceof Uint8Array) {
				const copy = new Uint8Array(message.byteLength);
				copy.set(message);
				sock.sent.push(copy);
			} else {
				sock.sent.push(new Uint8Array(message.slice(0)));
			}
		},
		close(code, reason) {
			sock.closedCode = code;
			sock.closedReason = reason;
			(sock as { readyState: number }).readyState = 3;
		},
		serializeAttachment(value) {
			if (sock.failNextAttachment) {
				sock.failNextAttachment = false;
				throw new Error("Simulated DO attachment storage failure");
			}
			attachment = value;
		},
		deserializeAttachment() {
			return attachment;
		},
	};
	return sock;
}

function makeSqliteDurableObject(): {
	readonly db: Database;
	readonly durableObject: DurableObjectPort;
	readonly getAlarmTime: () => number | null;
	readonly sockets: Set<FakeSocket>;
} {
	const db = new Database(":memory:");
	const kv = new Map<string, unknown>();
	const sockets = new Set<FakeSocket>();
	let alarmTime: number | null = null;
	let txDepth = 0;

	const exec = <Row extends Record<string, unknown>>(
		statement: string,
		...bindings: readonly DurableSqlBinding[]
	): DurableSqlCursor<Row> => {
		const stmt = db.query(statement);
		const normalized = bindings.map((b) =>
			b instanceof ArrayBuffer ? new Uint8Array(b) : b,
		) as Parameters<typeof stmt.all>;
		const trimmed = statement.trimStart().toUpperCase();
		const isRead =
			trimmed.startsWith("SELECT") || trimmed.startsWith("PRAGMA") || trimmed.startsWith("WITH");
		let rows: Row[] = [];
		let rowsWritten = 0;
		if (isRead) {
			rows = stmt.all(...normalized) as Row[];
		} else {
			const res = stmt.run(...normalized);
			rowsWritten = res.changes;
		}
		return {
			rowsWritten,
			toArray: () => rows,
			one: () => {
				const first = rows[0];
				if (!first) throw new Error("Expected at least one row");
				return first;
			},
			[Symbol.iterator]: () => rows[Symbol.iterator](),
		};
	};

	const storage: DurableStoragePort = {
		sql: { exec },
		transactionSync<T>(fn: () => T): T {
			if (txDepth > 0) {
				const sp = `sp_${txDepth}`;
				db.exec(`SAVEPOINT ${sp}`);
				txDepth++;
				try {
					const result = fn();
					txDepth--;
					db.exec(`RELEASE SAVEPOINT ${sp}`);
					return result;
				} catch (error) {
					txDepth--;
					db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
					db.exec(`RELEASE SAVEPOINT ${sp}`);
					throw error;
				}
			}
			db.exec("BEGIN IMMEDIATE");
			txDepth++;
			try {
				const result = fn();
				txDepth--;
				db.exec("COMMIT");
				return result;
			} catch (error) {
				txDepth--;
				db.exec("ROLLBACK");
				throw error;
			}
		},
		async get<T>(key: string) {
			return kv.get(key) as T | undefined;
		},
		async put<T>(key: string, value: T) {
			kv.set(key, value);
		},
		async delete(key: string) {
			return kv.delete(key);
		},
		async list<T>(options?: { readonly prefix?: string; readonly limit?: number }) {
			const out = new Map<string, T>();
			for (const [k, v] of kv) {
				if (options?.prefix && !k.startsWith(options.prefix)) continue;
				out.set(k, v as T);
				if (options?.limit !== undefined && out.size >= options.limit) break;
			}
			return out;
		},
		async getAlarm() {
			return alarmTime;
		},
		async setAlarm(scheduledTime: number) {
			alarmTime = scheduledTime;
		},
		async deleteAlarm() {
			alarmTime = null;
		},
	};

	const durableObject: DurableObjectPort = {
		storage,
		acceptWebSocket(ws) {
			sockets.add(ws as FakeSocket);
		},
		getWebSockets() {
			return [...sockets].filter((s) => s.readyState === 1);
		},
		setWebSocketAutoResponse() {},
		getWebSocketAutoResponseTimestamp() {
			return null;
		},
		async blockConcurrencyWhile(callback) {
			return callback();
		},
	};

	return {
		db,
		durableObject,
		getAlarmTime: () => alarmTime,
		sockets,
	};
}

function makeTestIdentity(prefix: "p" | "host", nowSec: number) {
	const sig = p256Keygen();
	const kx = p256Keygen();
	const nx = base64UrlEncode(randomBytes(32));
	const id =
		prefix === "host"
			? hostIdFromSigningKey(sig.jwk)
			: `p_${base64UrlEncode(sha256(canonicalBytes(sig.jwk)))
					.toLowerCase()
					.replace(/[^a-z2-7]/gu, "a")
					.slice(0, 20)}`;
	return { sig, kx, nx, id, kid: jwkThumbprint(sig.jwk), nowSec };
}

function createSignedGenesisFixture(nowSec: number) {
	const admin = makeTestIdentity("p", nowSec);
	const recovery = makeTestIdentity("p", nowSec);
	const genesis = createGenesisEntry(
		{
			origin: "https://hub.hudson.test",
			rpId: "hub.hudson.test",
			device: {
				principalId: admin.id,
				kind: "device",
				role: "admin",
				name: "Owner Mac",
				sig: admin.sig.jwk,
				kx: admin.kx.jwk,
				nx: admin.nx,
				capabilities: ["admin"],
				notAfter: null,
				via: "genesis",
			},
			recovery: {
				sig: recovery.sig.jwk,
				kx: recovery.kx.jwk,
			},
		},
		admin.sig.privateKey,
		nowSec,
	);
	const accountId = accountIdFromGenesis(genesis);
	return { admin, recovery, genesis, accountId };
}

describe("@hudson/hub E2E invariants", () => {
	test("1. Clean-slate STRICT v1 schema registers all 30 tables and rolls back atomically on fault", async () => {
		const { db, durableObject } = makeSqliteDurableObject();
		const r2 = makeMemoryR2Bucket();
		const hub = new AccountHub(durableObject, {
			accountId: "acct_aaaaaaaaaaaaaaaaaaaaaaaaaa",
			masterSecret: randomBytes(32),
			r2,
		});

		const tables = db
			.query<{ name: string }, []>(
				`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
			)
			.all()
			.map((r) => r.name);
		for (const required of HUB_SCHEMA_TABLES) {
			expect(tables).toContain(required);
		}

		expect(() =>
			durableObject.storage.transactionSync(() => {
				durableObject.storage.sql.exec(
					`INSERT INTO account_meta (key, value) VALUES ('fault_probe', '1')`,
				);
				throw new Error("Simulated crash mid-transaction");
			}),
		).toThrow("Simulated crash mid-transaction");

		const probe = durableObject.storage.sql
			.exec<{ value: string }>(`SELECT value FROM account_meta WHERE key = 'fault_probe'`)
			.toArray();
		expect(probe).toHaveLength(0);
		expect(hub.account.accountId).toBe("acct_aaaaaaaaaaaaaaaaaaaaaaaaaa");
	});

	test("2. Genesis registration, membership chain, attestations, revocation -> live peer eviction, retirement & erasure", async () => {
		const clock = new MutableClock(1_760_000_000_000);
		const nowSec = Math.floor(clock.nowMs / 1000);
		const { admin, genesis, accountId } = createSignedGenesisFixture(nowSec);
		const hostIdent = makeTestIdentity("p", nowSec);
		const hostId = hostIdFromSigningKey(hostIdent.sig.jwk);
		const { durableObject } = makeSqliteDurableObject();
		const hub = new AccountHub(durableObject, {
			accountId,
			masterSecret: randomBytes(32),
		});

		const run = <A, E>(eff: Effect.Effect<A, E>) =>
			Effect.runPromise(eff.pipe(Effect.provide(clock.layer())));

		const inviteSecret = "super-secret-invite-seed-key";
		const wrongInvite = await run(
			hub.account.membership
				.registerGenesis({
					entries: [genesis],
					invitePolicy: {
						mode: "invite",
						inviteSecret,
						suppliedInvite: "wrong-invite",
					},
				})
				.pipe(Effect.result),
		);
		expect(wrongInvite._tag).toBe("Failure");

		const boot = await run(
			hub.account.membership.registerGenesis({
				entries: [genesis],
				expectedAccountId: accountId,
				invitePolicy: {
					mode: "invite",
					inviteSecret,
					suppliedInvite: computeRegistrationInvite(inviteSecret),
				},
			}),
		);
		expect(boot.accountId).toBe(accountId);
		expect(boot.head.seq).toBe(0);

		const addHostDraft = createNextMembershipEntry(genesis, {
			ts: nowSec + 1,
			op: "add_principal",
			signer: { type: "device", kid: admin.kid },
			body: {
				principalId: hostIdent.id,
				kind: "host",
				role: "host",
				name: "Mac Studio",
				sig: hostIdent.sig.jwk,
				kx: hostIdent.kx.jwk,
				nx: hostIdent.nx,
				capabilities: ["host"],
				notAfter: null,
				via: "pairing",
				hostId,
			},
		});
		const addHost = signMembershipEntry(addHostDraft, admin.sig.privateKey);
		const appended = await run(
			hub.account.membership.appendEntries({ accountId, entries: [addHost] }),
		);
		expect(appended.head.seq).toBe(1);

		const attPayload = canonicalBytes({
			domain: "hudson/head-attestation/v1",
			account: accountId,
			principal: admin.id,
			seq: appended.head.seq,
			hash: appended.head.hash,
			ts: nowSec + 2,
		});
		const attSig = base64UrlEncode(p256Sign(admin.sig.privateKey, attPayload));
		const att = await run(
			hub.account.membership.recordAttestation({
				accountId,
				principalId: admin.id,
				seq: appended.head.seq,
				hash: appended.head.hash,
				ts: nowSec + 2,
				sig: attSig,
			}),
		);
		expect(att.seq).toBe(1);

		const ticketKey = randomBytes(32);
		const hostTicket = issueSignedHubTicket(
			{
				acct: accountId,
				sub: hostIdent.id,
				kind: "host",
				jkt: jkt(hostIdent.sig.jwk),
				hostId,
			},
			ticketKey,
			nowSec + 2,
			nowSec + 900,
		);
		const hostWs = makeFakeWebSocket();
		const pendingAtt = await run(
			hub.account.sockets.acceptSocket({
				ws: hostWs,
				ticket: {
					acct: accountId,
					sub: hostIdent.id,
					kind: "host",
					jkt: jkt(hostIdent.sig.jwk),
					hostId,
					iat: nowSec + 2,
					exp: nowSec + 62,
				},
			}),
		);
		expect(hostTicket.expiresIn).toBeLessThanOrEqual(60);
		expect(pendingAtt.state).toBe("pending");

		await run(
			hub.account.push.upsertSubscription({
				subId: "sub_host_1",
				principalId: hostIdent.id,
				transport: "webpush",
				endpoint: "https://push.example/sub1",
				keys: { p256dh: "k", auth: "a" },
			}),
		);

		const revokeDraft = createNextMembershipEntry(addHost, {
			ts: nowSec + 3,
			op: "revoke_principal",
			signer: { type: "device", kid: admin.kid },
			body: { principalId: hostIdent.id, reason: "retired" },
		});
		const revokeEntry = signMembershipEntry(revokeDraft, admin.sig.privateKey);
		const revRes = await run(
			hub.account.membership.appendEntries({ accountId, entries: [revokeEntry] }),
		);
		expect(revRes.revokedPrincipals).toContain(hostIdent.id);
		expect(hostWs.closedCode).toBe(hubCloseCodes.revoked);
		const activeSubs = await run(hub.account.push.listActiveSubscriptions());
		expect(activeSubs).toHaveLength(0);

		const host2 = makeTestIdentity("p", nowSec + 4);
		const host2Id = hostIdFromSigningKey(host2.sig.jwk);
		const addHost2 = signMembershipEntry(
			createNextMembershipEntry(revokeEntry, {
				ts: nowSec + 4,
				op: "add_principal",
				signer: { type: "device", kid: admin.kid },
				body: {
					principalId: host2.id,
					kind: "host",
					role: "host",
					name: "Linux Box",
					sig: host2.sig.jwk,
					kx: host2.kx.jwk,
					nx: host2.nx,
					capabilities: ["host"],
					notAfter: null,
					via: "pairing",
					hostId: host2Id,
				},
			}),
			admin.sig.privateKey,
		);
		await run(hub.account.membership.appendEntries({ accountId, entries: [addHost2] }));

		const erasure1 = await run(hub.account.membership.requestAccountErasure({ accountId }));
		expect(erasure1.status).toBe("pending_offline");
		const erasure2 = await run(
			hub.account.membership.recordHostErasureObservation({ accountId, hostId: host2Id }),
		);
		expect(erasure2.status).toBe("erased");

		await run(hub.account.membership.archiveAccount(accountId));
		expect(await run(hub.account.membership.isArchived(accountId))).toBe(true);
	});

	test("3. DPoP replay/nonce, WebAuthn passkeys, pairings (3-mismatch cancel), typed device codes (5-miss + atomic approve), recovery & sealed registry", async () => {
		const clock = new MutableClock(1_760_000_000_000);
		const nowSec = Math.floor(clock.nowMs / 1000);
		const { admin, recovery, genesis, accountId } = createSignedGenesisFixture(nowSec);
		const { durableObject } = makeSqliteDurableObject();
		const hub = new AccountHub(durableObject, {
			accountId,
			masterSecret: randomBytes(32),
		});
		const run = <A, E>(eff: Effect.Effect<A, E>) =>
			Effect.runPromise(eff.pipe(Effect.provide(clock.layer())));

		await run(hub.account.membership.registerGenesis({ entries: [genesis] }));

		const tokenUrl = "https://hub.hudson.test/v1/token";
		const nonce = await run(
			hub.account.auth.issueNonce({
				thumbprint: jkt(admin.sig.jwk),
				method: "POST",
				uri: tokenUrl,
			}),
		);
		const proof = await run(
			createDpopProof(
				{
					request: { method: "POST", url: tokenUrl },
					publicKey: admin.sig.jwk,
					nonce,
				},
				admin.sig.privateKey,
			),
		);
		const exchanged = await run(
			hub.account.auth.exchangeToken({
				accountId,
				principalId: admin.id,
				proof,
				request: { method: "POST", url: tokenUrl },
				requireNonce: true,
			}),
		);
		expect(exchanged.authority.principal).toBe(admin.id);

		const replayRes = await run(
			hub.account.auth
				.exchangeToken({
					accountId,
					principalId: admin.id,
					proof,
					request: { method: "POST", url: tokenUrl },
					requireNonce: true,
				})
				.pipe(Effect.result),
		);
		expect(replayRes._tag).toBe("Failure");

		const passkeyPair = p256Keygen();
		const credId = base64UrlEncode(randomBytes(16));
		const enrollPasskey = signMembershipEntry(
			createNextMembershipEntry(genesis, {
				ts: nowSec + 1,
				op: "passkey_grant",
				signer: { type: "device", kid: admin.kid },
				body: {
					action: "enroll",
					credId,
					publicKey: passkeyPair.jwk,
					rpId: "hub.hudson.test",
					transports: ["internal"],
				},
			}),
			admin.sig.privateKey,
		);
		const afterPasskey = await run(
			hub.account.membership.appendEntries({ accountId, entries: [enrollPasskey] }),
		);

		const discoverySecret = randomBytes(32);
		const opts = await run(
			hub.account.passkeys.createDiscoveryOptions({
				origin: "https://hub.hudson.test",
				rpId: "hub.hudson.test",
				secret: discoverySecret,
			}),
		);
		const verifiedPkt = await run(
			hub.account.passkeys.verifyDiscoveryPacket({
				challenge: opts.challenge,
				origin: "https://hub.hudson.test",
				secret: discoverySecret,
			}),
		);
		expect(verifiedPkt.challenge).toBe(opts.challenge);

		const wrongOriginPkt = await run(
			hub.account.passkeys
				.verifyDiscoveryPacket({
					challenge: opts.challenge,
					origin: "https://evil.example",
					secret: discoverySecret,
				})
				.pipe(Effect.result),
		);
		expect(wrongOriginPkt._tag).toBe("Failure");

		const authData = new Uint8Array(37);
		authData.set(sha256(new TextEncoder().encode("hub.hudson.test")), 0);
		authData[32] = 0x05;
		new DataView(authData.buffer).setUint32(33, 7, false);
		const clientDataBytes = new TextEncoder().encode(
			JSON.stringify({
				type: "webauthn.get",
				challenge: opts.challenge,
				origin: "https://hub.hudson.test",
			}),
		);
		const assertionSig = signatureToDer(
			p256Sign(passkeyPair.privateKey, concatBytes(authData, sha256(clientDataBytes))),
		);
		const assertionResult = await run(
			hub.account.passkeys.verifyAndRecordAssertion({
				accountId,
				origin: "https://hub.hudson.test",
				rpId: "hub.hudson.test",
				challenge: opts.challenge,
				expiresAt: verifiedPkt.expiresAt,
				credId,
				assertion: {
					id: credId,
					rawId: credId,
					type: "public-key",
					response: {
						clientDataJSON: base64UrlEncode(clientDataBytes),
						authenticatorData: base64UrlEncode(authData),
						signature: base64UrlEncode(assertionSig),
					},
				},
			}),
		);
		expect(assertionResult.newSignCount).toBe(7);

		const replayedAssertion = await run(
			hub.account.passkeys
				.verifyAndRecordAssertion({
					accountId,
					origin: "https://hub.hudson.test",
					rpId: "hub.hudson.test",
					challenge: opts.challenge,
					expiresAt: verifiedPkt.expiresAt,
					credId,
					assertion: {
						id: credId,
						rawId: credId,
						type: "public-key",
						response: {
							clientDataJSON: base64UrlEncode(clientDataBytes),
							authenticatorData: base64UrlEncode(authData),
							signature: base64UrlEncode(assertionSig),
						},
					},
				})
				.pipe(Effect.result),
		);
		expect(replayedAssertion._tag).toBe("Failure");

		const exchange = await run(
			hub.account.passkeys.issueDesktopExchangeCode({
				challenge: opts.challenge,
				principalId: admin.id,
				credId,
				sealed: "sealed-desktop-payload",
			}),
		);
		const consumed1 = await run(hub.account.passkeys.consumeDesktopExchangeCode(exchange.code));
		expect(consumed1.sealed).toBe("sealed-desktop-payload");
		const consumed2 = await run(
			hub.account.passkeys.consumeDesktopExchangeCode(exchange.code).pipe(Effect.result),
		);
		expect(consumed2._tag).toBe("Failure");

		const openedPair = await run(
			hub.account.pairings.open({
				kind: "device",
				creatorPrincipal: admin.id,
				creatorJkt: jkt(admin.sig.jwk),
			}),
		);
		expect(openedPair.expiresAt - openedPair.createdAt).toBe(120);
		await run(
			hub.account.pairings.commit({
				pairingId: openedPair.pairingId,
				commitment: "commit-digest-1",
				mac: "mac-1",
			}),
		);
		const guestDev = makeTestIdentity("p", nowSec + 2);
		const platform = { os: "ios", arch: "arm64", version: "18.0" };
		const revealed = await run(
			hub.account.pairings.reveal({
				pairingId: openedPair.pairingId,
				sigJwk: guestDev.sig.jwk,
				kxJwk: guestDev.kx.jwk,
				nx: guestDev.nx,
				platform,
			}),
		);
		expect(revealed.state).toBe("revealed");
		const badSeqWelcome = await run(
			hub.account.pairings
				.welcome({
					pairingId: openedPair.pairingId,
					creatorPrincipal: admin.id,
					admittedSeq: afterPasskey.head.seq,
					expectedSigJwk: guestDev.sig.jwk,
					expectedKxJwk: guestDev.kx.jwk,
					expectedPlatform: platform,
					sealedWelcome: "sealed-welcome-blob",
				})
				.pipe(Effect.result),
		);
		expect(badSeqWelcome._tag).toBe("Failure");
		const addGuestDevEntry = signMembershipEntry(
			createNextMembershipEntry(enrollPasskey, {
				ts: nowSec + 3,
				op: "add_principal",
				signer: { type: "device", kid: jwkThumbprint(admin.sig.jwk) },
				body: {
					principalId: guestDev.id,
					kind: "device",
					role: "member",
					name: "Paired Phone",
					sig: guestDev.sig.jwk,
					kx: guestDev.kx.jwk,
					nx: guestDev.nx,
					capabilities: [],
					notAfter: null,
					via: "pairing",
				},
			}),
			admin.sig.privateKey,
		);
		const afterGuestAdmit = await run(
			hub.account.membership.appendEntries({
				accountId,
				entries: [addGuestDevEntry],
			}),
		);
		const welcomed = await run(
			hub.account.pairings.welcome({
				pairingId: openedPair.pairingId,
				creatorPrincipal: admin.id,
				admittedSeq: afterGuestAdmit.head.seq,
				expectedSigJwk: guestDev.sig.jwk,
				expectedKxJwk: guestDev.kx.jwk,
				expectedPlatform: platform,
				sealedWelcome: "sealed-welcome-blob",
			}),
		);
		expect(welcomed.state).toBe("welcomed");

		const mismatchPair = await run(
			hub.account.pairings.open({
				kind: "device",
				creatorPrincipal: admin.id,
				creatorJkt: jkt(admin.sig.jwk),
			}),
		);
		for (let i = 0; i < 3; i++) {
			const m = await run(
				hub.account.pairings.confirm({
					pairingId: mismatchPair.pairingId,
					creatorPrincipal: admin.id,
					requestId: `req-${i}`,
					matched: false,
				}),
			);
			if (i === 2) expect(m.state).toBe("cancelled");
		}

		await run(hub.account.deviceCodes.setEnabled(true));
		const cand1 = makeTestIdentity("p", nowSec + 5);
		const dc1 = await run(
			hub.account.deviceCodes.createAttempt({
				candidateSigJwk: cand1.sig.jwk,
				candidateKxJwk: cand1.kx.jwk,
				candidateNx: cand1.nx,
				admissionDraft: { name: "MacBook" },
			}),
		);
		for (let i = 0; i < 5; i++) {
			const miss = await run(
				hub.account.deviceCodes
					.inspectAndConfirm({
						attemptId: dc1.attemptId,
						suppliedCode: "ZZZZ-ZZZZ",
						adminPrincipal: admin.id,
						adminJkt: jkt(admin.sig.jwk),
					})
					.pipe(Effect.result),
			);
			expect(miss._tag).toBe("Failure");
		}
		const pollCancelled = await run(
			hub.account.deviceCodes.poll({
				attemptId: dc1.attemptId,
				candidateJkt: jkt(cand1.sig.jwk),
			}),
		);
		expect(pollCancelled.status).toBe(410);

		const cand2 = makeTestIdentity("p", nowSec + 6);
		const dc2 = await run(
			hub.account.deviceCodes.createAttempt({
				candidateSigJwk: cand2.sig.jwk,
				candidateKxJwk: cand2.kx.jwk,
				candidateNx: cand2.nx,
				admissionDraft: { name: "iPhone" },
			}),
		);
		const pollPending = await run(
			hub.account.deviceCodes.poll({
				attemptId: dc2.attemptId,
				candidateJkt: jkt(cand2.sig.jwk),
			}),
		);
		expect(pollPending.status).toBe(202);

		await run(
			hub.account.deviceCodes.inspectAndConfirm({
				attemptId: dc2.attemptId,
				suppliedCode: dc2.userCode,
				adminPrincipal: admin.id,
				adminJkt: jkt(admin.sig.jwk),
			}),
		);
		const dcAdmission = signMembershipEntry(
			createNextMembershipEntry(addGuestDevEntry, {
				ts: nowSec + 6,
				op: "add_principal",
				signer: { type: "device", kid: admin.kid },
				body: {
					principalId: cand2.id,
					kind: "device",
					role: "member",
					name: "iPhone",
					sig: cand2.sig.jwk,
					kx: cand2.kx.jwk,
					nx: cand2.nx,
					capabilities: ["client"],
					notAfter: null,
					via: "device_code",
				},
			}),
			admin.sig.privateKey,
		);
		const approved = await run(
			hub.account.deviceCodes.approveAndAppend({
				accountId,
				attemptId: dc2.attemptId,
				adminPrincipal: admin.id,
				adminJkt: jkt(admin.sig.jwk),
				signedAdmissionEntry: dcAdmission,
			}),
		);
		expect(approved.seq).toBe(3);
		const pollApproved = await run(
			hub.account.deviceCodes.poll({
				attemptId: dc2.attemptId,
				candidateJkt: jkt(cand2.sig.jwk),
			}),
		);
		expect(pollApproved.status).toBe(200);

		await run(
			hub.account.recovery.putKeyWrap({
				epoch: 1,
				recipientId: "recovery",
				recipientKind: "recovery",
				wrappedBlob: new Uint8Array([1, 2, 3, 4, 5]),
			}),
		);
		const recProof = await run(
			createDpopProof(
				{
					request: { method: "GET", url: `https://hub.hudson.test/v1/accounts/${accountId}/log` },
					publicKey: recovery.sig.jwk,
				},
				recovery.sig.privateKey,
			),
		);
		const recovered = await run(
			hub.account.recovery.authenticateBareDpopRecovery({
				accountId,
				proof: recProof,
				request: { method: "GET", url: `https://hub.hudson.test/v1/accounts/${accountId}/log` },
			}),
		);
		expect(recovered.entries.length).toBe(4);
		expect(recovered.wraps.length).toBe(1);

		await run(
			hub.account.sealedRegistry.sealProviderDeposit({
				accountId,
				selector: "provider:fly",
				actorId: admin.id,
				plaintext: new TextEncoder().encode("fly-secret-token"),
			}),
		);
		const openedDeposit = await run(
			hub.account.sealedRegistry.openProviderDeposit({
				accountId,
				selector: "provider:fly",
			}),
		);
		expect(new TextDecoder().decode(openedDeposit)).toBe("fly-secret-token");
	});

	test("4. WebSocket hibernation (<=16 KiB attachment, reciprocal route rebuild, B2 zero-copy nonzero-offset DATA rid rewrite, OPEN rollback & UJ-07 offline mail)", async () => {
		const clock = new MutableClock(1_760_000_000_000);
		const nowSec = Math.floor(clock.nowMs / 1000);
		const { admin, genesis, accountId } = createSignedGenesisFixture(nowSec);
		const hostIdent = makeTestIdentity("p", nowSec);
		const hostId = hostIdFromSigningKey(hostIdent.sig.jwk);
		const { durableObject } = makeSqliteDurableObject();
		const hub = new AccountHub(durableObject, {
			accountId,
			masterSecret: randomBytes(32),
		});
		const run = <A, E>(eff: Effect.Effect<A, E>) =>
			Effect.runPromise(eff.pipe(Effect.provide(clock.layer())));

		await run(hub.account.membership.registerGenesis({ entries: [genesis] }));
		const addHost = signMembershipEntry(
			createNextMembershipEntry(genesis, {
				ts: nowSec + 1,
				op: "add_principal",
				signer: { type: "device", kid: admin.kid },
				body: {
					principalId: hostIdent.id,
					kind: "host",
					role: "host",
					name: "Studio",
					sig: hostIdent.sig.jwk,
					kx: hostIdent.kx.jwk,
					nx: hostIdent.nx,
					capabilities: ["host"],
					notAfter: null,
					via: "pairing",
					hostId,
				},
			}),
			admin.sig.privateKey,
		);
		await run(hub.account.membership.appendEntries({ accountId, entries: [addHost] }));

		const connectPeer = async (
			principalId: string,
			kind: "device" | "host",
			keyPair: ReturnType<typeof p256Keygen>,
			peerHostId?: string,
		) => {
			const ws = makeFakeWebSocket();
			await run(
				hub.account.sockets.acceptSocket({
					ws,
					ticket: {
						acct: accountId,
						sub: principalId,
						kind,
						jkt: jkt(keyPair.jwk),
						...(peerHostId !== undefined ? { hostId: peerHostId } : {}),
						iat: nowSec + 2,
						exp: nowSec + 62,
					},
				}),
			);
			const helloRaw = ws.sent[0] as Uint8Array;
			const hello = decodeHubBinaryFrame(helloRaw, "toPeer");
			expect(hello.kind).toBe("HELLO");
			const nonce = (hello as Extract<typeof hello, { kind: "HELLO" }>).header.nonce as string;
			const challenge = canonicalBytes({
				domain: "hudson/hub-auth/v1",
				account: accountId,
				principal: principalId,
				nonce,
			});
			const sig = p256Sign(keyPair.privateKey, challenge);
			await run(
				hub.account.sockets.handleMessage(
					ws,
					encodeHubBinaryFrame({ kind: "AUTH", signature: sig }),
				),
			);
			const readyRaw = ws.sent[1] as Uint8Array;
			const ready = decodeHubBinaryFrame(readyRaw, "toPeer");
			expect(ready.kind).toBe("READY");
			ws.sent.length = 0;
			return ws;
		};

		const phoneWs = await connectPeer(admin.id, "device", admin.sig);
		const hostWs = await connectPeer(hostIdent.id, "host", hostIdent.sig, hostId);

		hostWs.failNextAttachment = true;
		const rollbackRes = await run(
			hub.account.sockets
				.handleMessage(phoneWs, encodeHubBinaryFrame({ kind: "OPEN", rid: 9, target: hostId }))
				.pipe(Effect.result),
		);
		expect(rollbackRes._tag).toBe("Failure");
		expect(hub.account.sockets.getAttachment(phoneWs)?.routes).toHaveLength(0);
		phoneWs.sent.length = 0;

		await run(
			hub.account.sockets.handleMessage(
				phoneWs,
				encodeHubBinaryFrame({ kind: "OPEN", rid: 7, target: hostId }),
			),
		);
		const hostOpen = decodeHubBinaryFrame(hostWs.sent[0] as Uint8Array, "toPeer");
		const phoneOpened = decodeHubBinaryFrame(phoneWs.sent[0] as Uint8Array, "toPeer");
		expect(hostOpen.kind).toBe("OPEN_FOR_PEER");
		expect(phoneOpened.kind).toBe("OPENED");
		const peerRid = (hostOpen as Extract<typeof hostOpen, { kind: "OPEN_FOR_PEER" }>).rid;
		expect(peerRid).toBe(1);

		const rawPhoneAttachment = phoneWs.deserializeAttachment() as Uint8Array;
		expect(rawPhoneAttachment.byteLength).toBeLessThanOrEqual(HUB_ATTACHMENT_MAX_BYTES);

		const coldHub = new AccountHub(durableObject, {
			accountId,
			masterSecret: randomBytes(32),
		});
		const rebuilt = coldHub.account.sockets.rebuildRoutesFromWebSockets();
		expect(rebuilt.get(phoneWs)?.get(7)?.peer).toBe(hostWs);
		expect(rebuilt.get(hostWs)?.get(peerRid)?.peer).toBe(phoneWs);

		hostWs.sent.length = 0;
		const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x42]);
		const frame = encodeHubDataFrame(7, payload);
		const padded = new Uint8Array(16 + frame.byteLength + 16);
		padded.fill(0xaa);
		padded.set(frame, 16);
		const nonzeroView = padded.subarray(16, 16 + frame.byteLength);
		await run(coldHub.account.sockets.handleMessage(phoneWs, nonzeroView));

		expect(padded[15]).toBe(0xaa);
		expect(padded[16 + frame.byteLength]).toBe(0xaa);
		expect(nonzeroView[1]).toBe(peerRid);
		const relayed = hostWs.sent[0] as Uint8Array;
		expect(relayed[0]).toBe(0x05);
		expect(relayed[1]).toBe(peerRid);
		expect(Array.from(relayed.subarray(2))).toEqual([0xde, 0xad, 0xbe, 0xef, 0x42]);

		await run(
			coldHub.account.sockets.handleMessage(
				phoneWs,
				encodeHubBinaryFrame({ kind: "CLOSE", rid: 7, reason: 0 }),
			),
		);
		expect(coldHub.account.sockets.getAttachment(phoneWs)?.routes).toHaveLength(0);
		expect(coldHub.account.sockets.getAttachment(hostWs)?.routes).toHaveLength(0);

		const sealedCmd = randomBytes(96);
		const queuedMail = await run(
			coldHub.account.mailbox.putMail({
				hostId,
				requestId: "req-offline-1",
				senderPrincipal: admin.id,
				audience: "host",
				sealed: sealedCmd,
				isHostOnline: false,
			}),
		);
		expect(queuedMail.kind).toBe("queued");
		if (queuedMail.kind === "queued") expect(queuedMail.wakeNeeded).toBe(true);
		const offered = await run(
			coldHub.account.mailbox.offerPendingForHost({ hostId, connId: "conn-wake-1" }),
		);
		expect(offered).toHaveLength(1);
		const receipt = await run(
			coldHub.account.mailbox.ackMail({
				hostId,
				connId: "conn-wake-1",
				requestId: "req-offline-1",
				status: mailAckCodes.applied,
			}),
		);
		expect(receipt.code).toBe(mailAckCodes.applied);
	});

	test("5. Directory snapshot/page/delta/tombstones, placement epoch-fenced repoint, and blob grants/kept blobs", async () => {
		const clock = new MutableClock(1_760_000_000_000);
		const { durableObject } = makeSqliteDurableObject();
		const hub = new AccountHub(durableObject, {
			accountId: "acct_bbbbbbbbbbbbbbbbbbbbbbbbbb",
			masterSecret: randomBytes(32),
		});
		const run = <A, E>(eff: Effect.Effect<A, E>) =>
			Effect.runPromise(eff.pipe(Effect.provide(clock.layer())));

		const shells: HubShellRecord[] = [];
		for (let i = 0; i < 65; i++) {
			shells.push({
				thread: `thr_${String(i).padStart(4, "0")}`,
				host: "host_aaaaaaaaaaaaaaaaaaaaaaaaaa",
				rev: 1,
				epoch: 1,
				class: 0,
				sortMinute: 1000 + i,
				keyEpoch: 1,
				tkid: 1,
				keyWrap: new Uint8Array([1, 2, 3]),
				sealed: new Uint8Array([4, 5, 6, 7]),
			});
		}
		const putRes = await run(
			hub.account.directory.putShells({
				ownerHostId: "host_aaaaaaaaaaaaaaaaaaaaaaaaaa",
				shells,
			}),
		);
		expect(putRes.dirRev).toBe(65);

		const snap = await run(hub.account.directory.subscribe({}));
		expect(snap.kind).toBe("snapshot");
		if (snap.kind === "snapshot") {
			expect(snap.shells).toHaveLength(50);
			expect(snap.remainderByHost.host_aaaaaaaaaaaaaaaaaaaaaaaaaa).toBe(15);
		}

		const lastSnapShell = snap.shells[snap.shells.length - 1];
		if (!lastSnapShell) throw new Error("Expected snapshot shell");
		const page2 = await run(
			hub.account.directory.pageHost({
				hostId: "host_aaaaaaaaaaaaaaaaaaaaaaaaaa",
				beforeSortMinute: lastSnapShell.sortMinute,
				beforeThreadId: lastSnapShell.thread,
				limit: 50,
			}),
		);
		expect(page2.shells).toHaveLength(15);
		expect(page2.remaining).toBe(0);

		const delta = await run(hub.account.directory.subscribe({ since: 63 }));
		expect(delta.kind).toBe("delta");
		if (delta.kind === "delta") {
			expect(delta.shells).toHaveLength(2);
		}

		await run(hub.account.directory.recordKeeperLossRev());
		const afterLoss = await run(hub.account.directory.subscribe({ since: 63 }));
		expect(afterLoss.kind).toBe("snapshot");

		await run(
			hub.account.placement.seedPlacement({
				threadId: "thr_move_1",
				hostId: "host_source",
				epoch: 1,
			}),
		);
		await run(
			hub.account.mailbox.putMail({
				hostId: "host_source",
				requestId: "req-repoint-1",
				senderPrincipal: "p_owner",
				audience: "host",
				threadId: "thr_move_1",
				placementEpoch: 1,
				sealed: randomBytes(64),
			}),
		);
		const claimKey = p256Keygen();
		const claimBytes = canonicalBytes({
			domain: "hudson/placement-claim/v1",
			threadId: "thr_move_1",
			hostId: "host_dest",
			epoch: 1,
			action: "retarget",
		});
		const moved = await run(
			hub.account.placement.transitionPlacement({
				threadId: "thr_move_1",
				expectedEpoch: 1,
				action: "retarget",
				targetHostId: "host_dest",
				claim: {
					threadId: "thr_move_1",
					hostId: "host_dest",
					epoch: 1,
					action: "retarget",
					signerJwk: claimKey.jwk,
					signature: base64UrlEncode(p256Sign(claimKey.privateKey, claimBytes)),
				},
			}),
		);
		expect(moved.placement.epoch).toBe(2);
		expect(moved.placement.hostId).toBe("host_dest");
		expect(moved.repointedMail).toBe(1);
		expect(await run(hub.account.mailbox.countPendingForHost("host_dest"))).toBe(1);

		const staleAttempt = await run(
			hub.account.placement
				.transitionPlacement({
					threadId: "thr_move_1",
					expectedEpoch: 1,
					action: "release",
				})
				.pipe(Effect.result),
		);
		expect(staleAttempt._tag).toBe("Failure");

		const kept = await run(
			hub.account.blobs.retainKeptBlob({
				hostId: "host_source",
				threadId: "thr_move_1",
				placementEpoch: 1,
				r2Key: "exports/old",
				byteLength: 1024,
				sha256: "a".repeat(64),
			}),
		);
		expect(kept.placementEpoch).toBe(1);
		const released = await run(
			hub.account.blobs.releaseKeptBlobsBelowEpoch({ threadId: "thr_move_1", minEpoch: 2 }),
		);
		expect(released).toHaveLength(1);
	});

	test("6. UJ-14 10,000-event IngestShard flood, GitHub webhook verification + R2 staging/offload, and Inbound Email SMTP rejections", async () => {
		const clock = new MutableClock(1_760_000_000_000);
		const { durableObject } = makeSqliteDurableObject();
		const r2 = makeMemoryR2Bucket();
		const accountId = "acct_cccccccccccccccccccccccccc";
		const workerKey = randomBytes(32);
		const hub = new AccountHub(durableObject, {
			accountId,
			masterSecret: randomBytes(32),
			r2,
		});
		const run = <A, E>(eff: Effect.Effect<A, E>) =>
			Effect.runPromise(eff.pipe(Effect.provide(clock.layer())));

		const hookId = "hk_01J00000000000000000000001";
		const sourceId = "src_01J00000000000000000000001";
		const targetId = "proj_01J00000000000000000000001";
		const hostId = "host_cccccccccccccccccccccccccc";
		const token = createHookPublicToken(workerKey, accountId, hookId);
		expect(verifyHookPublicToken(workerKey, accountId, hookId, token)).toBe(true);
		expect(
			verifyHookPublicToken(
				workerKey,
				accountId,
				hookId,
				`${token.slice(0, -4)}${token.at(-4) === "A" ? "B" : "A"}${token.slice(-3)}`,
			),
		).toBe(false);

		await run(
			hub.account.eventIntake.registerHook({
				hookId,
				sourceId,
				targetId,
				hostId,
				provider: "github",
				token,
			}),
		);

		const recipientKp = await run(generateHpkeKeyPair("p256"));
		const secretBytes = new TextEncoder().encode("gh-webhook-secret-xyz");
		const bigBodyObj = {
			action: "opened",
			repository: { full_name: "hudson/core" },
			issue: {
				number: 42,
				title: "Large payload test",
				body: "X".repeat(R11_GITHUB_STAGE_THRESHOLD_BYTES + 4096),
			},
			sender: { login: "octocat" },
		};
		const bigRaw = new TextEncoder().encode(JSON.stringify(bigBodyObj));
		const sigHex = hexEncode(hmacSha256(secretBytes, bigRaw));
		const ghReq = new Request(`https://hub.hudson.test/h/${token}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-github-event": "issues",
				"x-github-delivery": "dlv-big-1",
				"x-hub-signature-256": `sha256=${sigHex}`,
			},
		});

		const intakeRes = await run(
			hub.account.eventIntake.receiveWebhook({
				accountId,
				hookId,
				token,
				request: ghReq,
				rawBody: bigRaw,
				credentials: [{ secret: secretBytes, config: {} }],
				recipientPublicKey: recipientKp.publicKey,
			}),
		);
		expect(intakeRes.disposition).toBe("accepted");
		expect(intakeRes.stagedR2Key).toBeDefined();
		expect(bigRaw.byteLength).toBeGreaterThan(R11_OFFLOAD_THRESHOLD_BYTES);

		const dupRes = await run(
			hub.account.eventIntake.receiveWebhook({
				accountId,
				hookId,
				token,
				request: ghReq,
				rawBody: bigRaw,
				credentials: [{ secret: secretBytes, config: {} }],
				recipientPublicKey: recipientKp.publicKey,
			}),
		);
		expect(dupRes.disposition).toBe("duplicate");

		let wakeCount = 0;
		for (let i = 0; i < 10_000; i++) {
			const folded = await run(
				hub.account.ingestShard.foldDelivery({
					shardId: `shard:${hookId}`,
					hookId,
					sourceRevision: 1,
					groupId: `eg_group_${i % 5}`,
					urgency: i === 5000 ? "immediate" : "routine",
					title: `Event #${i}`,
				}),
			);
			if (folded.wakeRequired) wakeCount++;
		}
		expect(wakeCount).toBe(1);
		const packet = await run(
			hub.account.ingestShard.flushPacket({ shardId: `shard:${hookId}`, hookId }),
		);
		expect(packet).toBeDefined();
		expect(packet?.eventCount).toBe(10_000);
		expect(packet?.cborBytes.byteLength).toBeGreaterThan(0);

		if (!packet) throw new Error("Expected flushed shard packet");
		const rcpt1 = await run(
			hub.account.ingestShard.recordPacketReceipt({
				hookId,
				receiptKey: packet.receiptKey,
				sourceRevision: 1,
			}),
		);
		expect(rcpt1.duplicate).toBe(false);
		const rcpt2 = await run(
			hub.account.ingestShard.recordPacketReceipt({
				hookId,
				receiptKey: packet.receiptKey,
				sourceRevision: 1,
			}),
		);
		expect(rcpt2.duplicate).toBe(true);

		const mailHookId = "hk_01J00000000000000000000002";
		const mailToken = createHookPublicToken(workerKey, accountId, mailHookId);
		await run(
			hub.account.eventIntake.registerHook({
				hookId: mailHookId,
				sourceId: "src_01J00000000000000000000002",
				targetId,
				hostId,
				provider: "email",
				sourceKind: "email",
				token: mailToken,
			}),
		);
		await run(
			hub.account.emailRoutes.registerRoute({
				slug: "InboxSlug",
				accountId,
				hookId: mailHookId,
				token: mailToken,
				maxBodyBytes: 512,
			}),
		);

		const unknownMail = await run(
			hub.account.emailRoutes.receiveRoutedEmail({
				domain: "mail.hudson.test",
				workerKey,
				envelope: {
					from: "sender@example.com",
					to: "missing+bad@mail.hudson.test",
					headers: new Headers(),
				},
				rawMime: new TextEncoder().encode("From: a@b.com\r\n\r\nHi"),
				rawSize: 20,
				recipientPublicKey: recipientKp.publicKey,
			}),
		);
		expect(unknownMail.accepted).toBe(false);
		if (!unknownMail.accepted) expect(unknownMail.rejectText).toBe(SMTP_REJECT_UNKNOWN);

		const bigMail = await run(
			hub.account.emailRoutes.receiveRoutedEmail({
				domain: "mail.hudson.test",
				workerKey,
				envelope: {
					from: "sender@example.com",
					to: `inboxslug+${mailToken}@mail.hudson.test`,
					headers: new Headers(),
				},
				rawMime: new Uint8Array(1024),
				rawSize: 1024,
				recipientPublicKey: recipientKp.publicKey,
			}),
		);
		expect(bigMail.accepted).toBe(false);
		if (!bigMail.accepted) expect(bigMail.rejectText).toBe(SMTP_REJECT_OVERSIZED);

		const validMail = await run(
			hub.account.emailRoutes.receiveRoutedEmail({
				domain: "mail.hudson.test",
				workerKey,
				envelope: {
					from: "sender@example.com",
					to: `inboxslug+${mailToken}@mail.hudson.test`,
					headers: new Headers({
						"authentication-results": "mx.cloudflare.net; spf=pass; dkim=pass",
					}),
				},
				rawMime: new TextEncoder().encode("From: sender@example.com\r\nSubject: Hello\r\n\r\nBody"),
				rawSize: 55,
				recipientPublicKey: recipientKp.publicKey,
			}),
		);
		expect(validMail.accepted).toBe(true);
	});

	test("7. ChannelGateway, PushService (quiet/urgent/collapse/disable), SandboxKeeper lifecycle, and DurableAlarm recovery-first & exhaustion", async () => {
		const quietTimeMs = Date.UTC(2026, 11, 2, 23, 30, 0);
		const clock = new MutableClock(quietTimeMs);
		const { durableObject, getAlarmTime } = makeSqliteDurableObject();
		const r2 = makeMemoryR2Bucket();
		const accountId = "acct_dddddddddddddddddddddddddd";
		const hub = new AccountHub(durableObject, {
			accountId,
			masterSecret: randomBytes(32),
			r2,
		});
		const run = <A, E>(eff: Effect.Effect<A, E>) =>
			Effect.runPromise(eff.pipe(Effect.provide(clock.layer())));

		const mediaSecret = "channel-media-signing-secret-at-least-32-bytes";
		const hpkeKp = await run(generateHpkeKeyPair("p256"));
		const adminActor = {
			account: accountId,
			principal: "p_aaaaaaaaaaaaaaaaaaaa",
			kind: "device" as const,
			role: "admin",
			thumbprint: "thumb",
			sigJwk: p256Keygen().jwk,
			kxJwk: p256Keygen().jwk,
			nxPub: "nx",
			epoch: 1,
			scope: "cp:channels",
			mseq: 0,
		};

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const gw = yield* makeHubChannelGateway({
						accountId,
						ingressKey: randomBytes(32),
						mediaSigningSecret: mediaSecret,
						inboundPublicKey: () => Effect.succeed({ key: hpkeKp.publicKey, epoch: 1 }),
						hostFor: () => Effect.succeed("host_1"),
						managerNamed: () => Effect.succeed(null),
						r2,
					});
					const nonAdmin = yield* gw
						.registerBindingAsOwner({
							actor: { ...adminActor, role: "member" },
							input: {
								bindingId: "bnd_01J00000000000000000000001",
								platform: "telegram",
								runtime: "gateway",
								generation: 1,
								credentials: { botToken: "tok" },
							},
							acquireAdapter: (b) => Effect.succeed(makeChannelAdapter(b)),
						})
						.pipe(Effect.result);
					expect(nonAdmin._tag).toBe("Failure");

					const reg = yield* gw.registerBindingAsOwner({
						actor: adminActor,
						input: {
							bindingId: "bnd_01J00000000000000000000001",
							platform: "telegram",
							runtime: "gateway",
							generation: 1,
							credentials: { botToken: "tok" },
						},
						acquireAdapter: (b) => Effect.succeed(makeChannelAdapter(b)),
					});
					expect(reg.platform).toBe("telegram");

					const media = yield* gw.uploadAndMintMedia({
						actor: adminActor,
						origin: "https://hub.hudson.test",
						bytes: new TextEncoder().encode("hello-media-bytes"),
					});
					const verifiedKey = yield* gw.verifyMediaTicket({
						hash: media.hash,
						query: new URL(media.url).searchParams,
					});
					expect(verifiedKey).toBe(`att/${accountId}/${media.hash}`);
				}).pipe(Effect.provide(clock.layer())),
			),
		);

		await run(
			hub.account.push.upsertSubscription({
				subId: "sub_apns_1",
				principalId: adminActor.principal,
				transport: "apns",
				endpoint: "apns://device-1",
				keys: {},
			}),
		);
		await run(
			hub.account.push.upsertSubscription({
				subId: "sub_web_gone",
				principalId: adminActor.principal,
				transport: "webpush",
				endpoint: "https://push.example/gone",
				keys: {},
			}),
		);
		const quiet = { start: "22:00", end: "07:00", timezone: "UTC" };
		const deferred = await run(
			hub.account.push.admitNotification({
				notificationId: "ntf_quiet_1",
				threadId: "thr_1",
				kind: "agent",
				urgency: "normal",
				collapseTag: "thr_1",
				title: "Update",
				body: "Routine work",
				sealed: randomBytes(32),
				quietHours: quiet,
			}),
		);
		expect(deferred.disposition).toBe("deferred_quiet");

		const collapsed = await run(
			hub.account.push.admitNotification({
				notificationId: "ntf_quiet_2",
				threadId: "thr_1",
				kind: "agent",
				urgency: "urgent",
				collapseTag: "thr_1",
				title: "Urgent",
				body: "Needs attention",
				sealed: randomBytes(32),
				quietHours: quiet,
			}),
		);
		expect(collapsed.disposition).toBe("collapsed");
		expect(collapsed.foldCount).toBe(2);
		expect(collapsed.deliverAfter).toBe(quietTimeMs);

		const deliverRes = await run(
			hub.account.push.deliverDueJobs({
				send: (payload) =>
					Effect.succeed(
						payload.endpoint.includes("gone") ? { status: 410, disabled: true } : { status: 200 },
					),
			}),
		);
		expect(deliverRes.delivered).toBe(1);
		expect(deliverRes.disabledSubs).toBe(1);

		const keeperId = "kpr_01J00000000000000000000001";
		const keeperKeys = await run(generateHpkeKeyPair("p256"));
		const grantPayload: FlyGrantPayload = {
			provider: "fly",
			token: "fly-tok-1",
			appName: "hudson-sbx",
			region: "iad",
			machineId: "11223344556677",
			volumeId: "vol_1",
			ownerLabel: "owner-1",
			sandboxLabel: "sbx-1",
		};
		const sealedGrant = await run(
			hub.account.sealedRegistry.sealKeeperGrant({
				recipientPublicKey: keeperKeys.publicKey,
				accountId,
				keeperId,
				provider: "fly",
				plaintext: new TextEncoder().encode(JSON.stringify(grantPayload)),
			}),
		);
		const openedGrant = await run(
			hub.account.keeper.openProviderGrant({
				recipientKey: keeperKeys.privateKey,
				accountId,
				keeperId,
				sealedGrant,
			}),
		);
		expect(openedGrant.appName).toBe("hudson-sbx");

		const initialKeeper: KeeperMachineState = {
			accountId,
			sandboxId: "sbx_01J00000000000000000000001",
			hostId: "host_dddddddddddddddddddddddddd",
			keeperId,
			provider: "fly",
			keptBy: "self",
			sessionStore: "disk",
			pauseWhileLimited: true,
			handle: { provider: "fly", id: "11223344556677" },
			epoch: 1,
			generation: 1,
			state: "running",
			substate: "busy",
			recipe: {
				stopped: "resume",
				missing: "checkpoint",
				spec: {
					image: { kind: "oci", ref: "ghcr.io/hudson/sandbox:v1" },
					cpu: 2,
					memoryMb: 4096,
					diskGb: 20,
					region: "iad",
					labels: {
						accountId,
						sandboxId: "sbx_01J00000000000000000000001",
						epoch: 1,
						purpose: "thread",
					},
					egress: { mode: "full" },
					lease: { ttlMs: 3_600_000, onExpiry: "pause" },
				},
			},
			grantSealed: {
				enc: base64UrlEncode(sealedGrant.subarray(0, 65)),
				sealed: base64UrlEncode(sealedGrant.subarray(65)),
			},
			sessionStartedAtMs: quietTimeMs,
			maxSessionMs: null,
			lastBeatAtMs: quietTimeMs,
			lastCheckpoint: null,
			lastRelayExportAtMs: null,
			turnoverNotified85ForEpoch: null,
			nextAppointment: null,
			providerLast: { atMs: quietTimeMs, state: "running" },
			budget: {
				currency: "USD",
				budgetMinor: 5000,
				spentMinor: 0,
				alerted80AtMs: null,
				paused100AtMs: null,
			},
			releaseAuthorizedAtMs: null,
			lossGap: null,
			receipts: {},
		};
		await run(hub.account.keeper.armSandbox({ keeperId, state: initialKeeper }));
		const flyProvider: FlyProviderPort = {
			inspect: () => Effect.succeed({ state: "running", diskIntact: true }),
			start: () => Effect.succeed({ handle: { provider: "fly", id: "11223344556677" } }),
			pause: () => Effect.succeed({ paused: true }),
			resume: () => Effect.succeed({ handle: { provider: "fly", id: "11223344556677" } }),
			resize: () => Effect.succeed({ receipt: "rsz-1" }),
			capture: () => Effect.succeed({ checkpointId: "chk_1" }),
			restore: () =>
				Effect.succeed({
					handle: { provider: "fly", id: "aabbccddeeff00" },
					restoredFrom: "checkpoint",
				}),
			destroy: () => Effect.succeed({ destroyed: true }),
		};
		const captureJob = await run(
			hub.account.keeper.enqueueJob({
				keeperId,
				kind: "capture",
				effectKey: "eff-capture-1",
				sourceEpoch: 1,
				targetEpoch: 1,
			}),
		);
		const captured = await run(
			hub.account.keeper.executeJob({
				jobId: captureJob.jobId,
				grant: openedGrant,
				provider: flyProvider,
			}),
		);
		expect(captured.status).toBe("completed");
		expect(captured.result?.checkpointId).toBe("chk_1");

		const restoreJob = await run(
			hub.account.keeper.enqueueJob({
				keeperId,
				kind: "restore",
				effectKey: "eff-restore-2",
				sourceEpoch: 1,
				targetEpoch: 2,
				payload: { checkpointId: "chk_1" },
			}),
		);
		const restored = await run(
			hub.account.keeper.executeJob({
				jobId: restoreJob.jobId,
				grant: openedGrant,
				provider: flyProvider,
			}),
		);
		expect(restored.status).toBe("completed");
		expect(restored.result?.restoredFrom).toBe("checkpoint");

		const executionOrder: string[] = [];
		let recoveryDone = false;
		hub.account.alarm.registerRecovery({
			name: "recovery-first",
			nextDueAt: () => (recoveryDone ? undefined : quietTimeMs - 10),
			run: () =>
				Effect.sync(() => {
					recoveryDone = true;
					executionOrder.push("recovery");
				}),
		});
		hub.account.alarm.registerJob("ordered.job", {
			kind: "transactional",
			run: (item) => {
				executionOrder.push(`job:${item.ref}`);
				return undefined;
			},
		});
		hub.account.alarm.registerJob("always.fail", {
			kind: "external",
			run: () => Effect.fail(new Error("boom")),
		});

		await run(
			hub.account.alarm.schedule({ kind: "ordered.job", ref: "b", dueAt: quietTimeMs - 1 }),
		);
		await run(
			hub.account.alarm.schedule({ kind: "ordered.job", ref: "a", dueAt: quietTimeMs - 5 }),
		);
		const alarmReport = await run(hub.account.alarm.runAlarm({ retryCount: 0 }));
		expect(alarmReport.recoveryRuns).toBe(1);
		expect(executionOrder).toEqual(["recovery", "job:a", "job:b"]);

		await run(hub.account.alarm.schedule({ kind: "always.fail", ref: "f1", dueAt: quietTimeMs }));
		const nativeRetry = await run(
			hub.account.alarm.runAlarm({ retryCount: 2 }).pipe(Effect.result),
		);
		expect(nativeRetry._tag).toBe("Failure");
		const exhausted = await run(hub.account.alarm.runAlarm({ retryCount: 6 }));
		expect(exhausted.exhaustedRescheduled).toBe(1);
		expect(getAlarmTime()).toBe(quietTimeMs + 60_000);
	});

	test("8. Property & Workerd edge bundle purity: zero Node/Bun builtins in @hudson/hub", async () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 127 }),
				fc.integer({ min: 1, max: 127 }),
				fc.integer({ min: 1, max: 32 }),
				fc.uint8Array({ minLength: 1, maxLength: 128 }),
				(fromRid, toRid, offset, payload) => {
					const frame = encodeHubDataFrame(fromRid, payload);
					const buf = new Uint8Array(offset + frame.byteLength + 8);
					buf.fill(0x55);
					buf.set(frame, offset);
					const view = buf.subarray(offset, offset + frame.byteLength);
					view[1] = toRid;
					expect(buf[offset - 1]).toBe(0x55);
					expect(buf[offset + frame.byteLength]).toBe(0x55);
					expect(view[0]).toBe(0x05);
					expect(view[1]).toBe(toRid);
					expect(view.subarray(2)).toEqual(payload);
				},
			),
			{ numRuns: 50 },
		);

		const res = await Bun.build({
			entrypoints: [`${import.meta.dir}/../src/index.ts`],
			target: "browser",
			external: ["node:*", "bun:*"],
		});
		expect(res.success).toBe(true);
		const firstOut = res.outputs[0];
		if (!firstOut) throw new Error("Expected bundle output");
		const bundledText = await firstOut.text();
		const forbiddenBuiltins = [
			...bundledText.matchAll(/(?:from|import|require\s*\()\s*["']((?:node:|bun:)[^"']+)["']/gu),
		].map((m) => m[1]);
		expect(forbiddenBuiltins).toEqual([]);
	});

	test("9. Loop-1 adversarial regressions: DPoP replay, live authority on every route, real 101 WS upgrade, bare-DPoP restriction, oversized frame 1009, presence.report, boot/resume 30s timeout, malformed header JSON", async () => {
		const clock = new MutableClock(1_760_000_000_000);
		const nowSec = Math.floor(clock.nowMs / 1000);
		const { durableObject } = makeSqliteDurableObject();
		const run = <A, E>(eff: Effect.Effect<A, E>) =>
			Effect.runPromise(eff.pipe(Effect.provide(clock.layer())));

		const admin = makeTestIdentity("p", nowSec);
		const member = makeTestIdentity("p", nowSec);
		const hostIdent = makeTestIdentity("p", nowSec);
		const hostId = hostIdFromSigningKey(hostIdent.sig.jwk);
		const recoveryKey = p256Keygen();
		const recoveryKx = p256Keygen();
		const recoveryKid = jwkThumbprint(recoveryKey.jwk);

		const genesis = createGenesisEntry(
			{
				origin: "https://hub.example",
				rpId: "hub.example",
				device: {
					principalId: admin.id,
					kind: "device",
					role: "admin",
					name: "Admin",
					sig: admin.sig.jwk,
					kx: admin.kx.jwk,
					nx: admin.nx,
					capabilities: ["admin"],
					notAfter: null,
					via: "genesis",
				},
				recovery: {
					sig: recoveryKey.jwk,
					kx: recoveryKx.jwk,
				},
			},
			admin.sig.privateKey,
			nowSec,
		);
		const accountId = accountIdFromGenesis(genesis);
		const addMember = signMembershipEntry(
			createNextMembershipEntry(genesis, {
				ts: nowSec + 1,
				op: "add_principal",
				signer: { type: "device", kid: admin.kid },
				body: {
					principalId: member.id,
					kind: "device",
					role: "admin",
					name: "Second Admin",
					sig: member.sig.jwk,
					kx: member.kx.jwk,
					nx: member.nx,
					capabilities: ["admin"],
					notAfter: null,
					via: "pairing",
				},
			}),
			admin.sig.privateKey,
		);
		const addHost = signMembershipEntry(
			createNextMembershipEntry(addMember, {
				ts: nowSec + 2,
				op: "add_principal",
				signer: { type: "device", kid: admin.kid },
				body: {
					principalId: hostIdent.id,
					kind: "host",
					role: "host",
					name: "Host",
					sig: hostIdent.sig.jwk,
					kx: hostIdent.kx.jwk,
					nx: hostIdent.nx,
					capabilities: ["host"],
					notAfter: null,
					via: "pairing",
					hostId,
				},
			}),
			admin.sig.privateKey,
		);

		const createdPairs: {
			readonly client: InMemoryWebSocketPort;
			readonly server: InMemoryWebSocketPort;
		}[] = [];
		const hub = new AccountHub(durableObject, {
			accountId,
			masterSecret: randomBytes(32),
			webSocketPairFactory: () => {
				const pair = makeInMemoryWebSocketPair();
				createdPairs.push(pair);
				return pair;
			},
		});
		const hubFetch = (req: Request) => run(hub.handleFetch(req));

		await run(
			hub.account.membership.registerGenesis({ entries: [genesis], expectedAccountId: accountId }),
		);
		await run(hub.account.membership.appendEntries({ accountId, entries: [addMember, addHost] }));

		const proofHeaders = (
			principalId: string,
			thumbprint: string,
			jti: string,
			method: string,
			uri: string,
		) => {
			const iat = Math.floor(clock.nowMs / 1000);
			const proof = {
				thumbprint,
				jti,
				method,
				uri,
				iat,
				expiresAt: iat + 300,
			};
			return {
				"content-type": "application/json",
				"x-hudson-account": accountId,
				"x-hudson-principal": principalId,
				"x-hudson-proof": JSON.stringify(proof),
				"x-hudson-dpop-jti": jti,
				"x-hudson-dpop-iat": String(iat),
				"x-hudson-dpop-htm": method,
				"x-hudson-dpop-htu": uri,
				"x-hudson-dpop-thumbprint": thumbprint,
			};
		};

		const badProofJson = await hubFetch(
			new Request("https://hub.example/v1/cmd", {
				method: "POST",
				headers: {
					"x-hudson-account": accountId,
					"x-hudson-principal": admin.id,
					"x-hudson-proof": "{not-valid-json",
				},
				body: JSON.stringify({ host: hostId, requestId: "r-bad", sealed: "AA" }),
			}),
		);
		expect(badProofJson.status).toBe(401);

		const badTicketJson = await hubFetch(
			new Request("https://hub.example/v1/ws", {
				method: "GET",
				headers: {
					"x-hudson-account": accountId,
					"x-hudson-socket-ticket": "{not-json",
				},
			}),
		);
		expect(badTicketJson.status).toBe(401);

		const cmdReq1 = new Request("https://hub.example/v1/cmd", {
			method: "POST",
			headers: proofHeaders(
				admin.id,
				admin.kid,
				"jti-cmd-replay-1",
				"POST",
				"https://hub.example/v1/cmd",
			),
			body: JSON.stringify({
				host: hostId,
				requestId: "cmd-r1",
				sealed: base64UrlEncode(randomBytes(32)),
			}),
		});
		expect((await hubFetch(cmdReq1)).status).toBe(202);
		const cmdReplay = await hubFetch(
			new Request("https://hub.example/v1/cmd", {
				method: "POST",
				headers: proofHeaders(
					admin.id,
					admin.kid,
					"jti-cmd-replay-1",
					"POST",
					"https://hub.example/v1/cmd",
				),
				body: JSON.stringify({
					host: hostId,
					requestId: "cmd-r2",
					sealed: base64UrlEncode(randomBytes(32)),
				}),
			}),
		);
		expect(cmdReplay.status).toBe(401);
		expect(((await cmdReplay.json()) as { readonly error: string }).error).toBe("dpop_replay");

		const pairRes1 = await hubFetch(
			new Request("https://hub.example/v1/pairings", {
				method: "POST",
				headers: proofHeaders(
					admin.id,
					admin.kid,
					"jti-pair-replay-1",
					"POST",
					"https://hub.example/v1/pairings",
				),
				body: JSON.stringify({ kind: "device" }),
			}),
		);
		expect(pairRes1.status).toBe(201);
		const pairReplay = await hubFetch(
			new Request("https://hub.example/v1/pairings", {
				method: "POST",
				headers: proofHeaders(
					admin.id,
					admin.kid,
					"jti-pair-replay-1",
					"POST",
					"https://hub.example/v1/pairings",
				),
				body: JSON.stringify({ kind: "device" }),
			}),
		);
		expect(pairReplay.status).toBe(401);
		expect(((await pairReplay.json()) as { readonly error: string }).error).toBe("dpop_replay");

		const putPrincipalWrap = await hubFetch(
			new Request(`https://hub.example/v1/accounts/${accountId}/key-wraps/1/${admin.id}`, {
				method: "PUT",
				headers: proofHeaders(
					admin.id,
					admin.kid,
					"jti-kw-prin",
					"PUT",
					`https://hub.example/v1/accounts/${accountId}/key-wraps/1/${admin.id}`,
				),
				body: JSON.stringify({ kind: "principal", wrapped: base64UrlEncode(randomBytes(40)) }),
			}),
		);
		expect(putPrincipalWrap.status).toBe(200);
		const putRecoveryWrap = await hubFetch(
			new Request(`https://hub.example/v1/accounts/${accountId}/key-wraps/1/${recoveryKid}`, {
				method: "PUT",
				headers: proofHeaders(
					admin.id,
					admin.kid,
					"jti-kw-rec",
					"PUT",
					`https://hub.example/v1/accounts/${accountId}/key-wraps/1/${recoveryKid}`,
				),
				body: JSON.stringify({ kind: "recovery", wrapped: base64UrlEncode(randomBytes(40)) }),
			}),
		);
		expect(putRecoveryWrap.status).toBe(200);

		const recoveryHeaders = (jti: string, method: string, uri: string) => {
			const iat = Math.floor(clock.nowMs / 1000);
			return {
				"x-hudson-account": accountId,
				"x-hudson-recovery": "1",
				"x-hudson-proof": JSON.stringify({
					thumbprint: recoveryKid,
					jti,
					method,
					uri,
					iat,
					expiresAt: iat + 300,
				}),
				"x-hudson-dpop-jti": jti,
				"x-hudson-dpop-iat": String(iat),
				"x-hudson-dpop-htm": method,
				"x-hudson-dpop-htu": uri,
				"x-hudson-dpop-thumbprint": recoveryKid,
			};
		};

		const recLogUrl = `https://hub.example/v1/accounts/${accountId}/log`;
		expect(
			(
				await hubFetch(
					new Request(recLogUrl, { headers: recoveryHeaders("rec-jti-1", "GET", recLogUrl) }),
				)
			).status,
		).toBe(200);
		const recLogReplay = await hubFetch(
			new Request(recLogUrl, { headers: recoveryHeaders("rec-jti-1", "GET", recLogUrl) }),
		);
		expect(recLogReplay.status).toBe(401);
		expect(((await recLogReplay.json()) as { readonly error: string }).error).toBe("dpop_replay");

		const recWrapUrl = `https://hub.example/v1/accounts/${accountId}/recovery-wrap`;
		expect(
			(
				await hubFetch(
					new Request(recWrapUrl, { headers: recoveryHeaders("rec-jti-2", "GET", recWrapUrl) }),
				)
			).status,
		).toBe(200);

		const recAllowedKeyUrl = `https://hub.example/v1/accounts/${accountId}/key-wraps/1/${recoveryKid}`;
		expect(
			(
				await hubFetch(
					new Request(recAllowedKeyUrl, {
						headers: recoveryHeaders("rec-jti-3", "GET", recAllowedKeyUrl),
					}),
				)
			).status,
		).toBe(200);

		const recDeniedPrinWrapUrl = `https://hub.example/v1/accounts/${accountId}/key-wraps/1/${admin.id}`;
		expect(
			(
				await hubFetch(
					new Request(recDeniedPrinWrapUrl, {
						headers: recoveryHeaders("rec-jti-4", "GET", recDeniedPrinWrapUrl),
					}),
				)
			).status,
		).toBe(403);

		const recDeniedWriteLog = await hubFetch(
			new Request(recLogUrl, {
				method: "POST",
				headers: recoveryHeaders("rec-jti-5", "POST", recLogUrl),
				body: JSON.stringify({ entries: [] }),
			}),
		);
		expect(recDeniedWriteLog.status).toBe(403);

		const revokeMember = signMembershipEntry(
			createNextMembershipEntry(addHost, {
				ts: nowSec + 4,
				op: "revoke_principal",
				signer: { type: "device", kid: admin.kid },
				body: { principalId: member.id, reason: "compromised" },
			}),
			admin.sig.privateKey,
		);
		await run(hub.account.membership.appendEntries({ accountId, entries: [revokeMember] }));

		const revokedCases: readonly {
			readonly method: string;
			readonly url: string;
			readonly body: unknown;
		}[] = [
			{
				method: "POST",
				url: "https://hub.example/v1/device-codes/enable",
				body: { enabled: true },
			},
			{
				method: "PUT",
				url: `https://hub.example/v1/accounts/${accountId}/key-wraps/2/${member.id}`,
				body: { wrapped: base64UrlEncode(randomBytes(24)) },
			},
			{ method: "POST", url: "https://hub.example/v1/pairings", body: { kind: "device" } },
			{
				method: "POST",
				url: `https://hub.example/v1/accounts/${accountId}/log`,
				body: { entries: [] },
			},
			{
				method: "POST",
				url: "https://hub.example/v1/cmd",
				body: { host: hostId, requestId: "rev-1", sealed: "AA" },
			},
		];
		for (const [idx, reqSpec] of revokedCases.entries()) {
			const res = await hubFetch(
				new Request(reqSpec.url, {
					method: reqSpec.method,
					headers: proofHeaders(
						member.id,
						member.kid,
						`jti-revoked-${idx}`,
						reqSpec.method,
						reqSpec.url,
					),
					body: JSON.stringify(reqSpec.body),
				}),
			);
			expect(res.status).toBe(403);
		}

		const forgedListenerTicket = {
			acct: accountId,
			sub: admin.id,
			kind: "host",
			jkt: admin.kid,
			connectionRole: "listener",
			iat: nowSec,
			exp: nowSec + 60,
		};
		const forgedListenerRes = await hubFetch(
			new Request("https://hub.example/v1/ws", {
				headers: {
					"x-hudson-account": accountId,
					"x-hudson-socket-ticket": JSON.stringify(forgedListenerTicket),
				},
			}),
		);
		expect(forgedListenerRes.status).toBe(403);

		const realTicket = {
			acct: accountId,
			sub: admin.id,
			kind: "device",
			jkt: admin.kid,
			iat: nowSec,
			exp: nowSec + 60,
		};
		const upgradeRes = (await hubFetch(
			new Request("https://hub.example/v1/ws", {
				headers: {
					"x-hudson-account": accountId,
					"x-hudson-socket-ticket": JSON.stringify(realTicket),
				},
			}),
		)) as WebSocketUpgradeResponse;
		expect(upgradeRes.status).toBe(101);
		const pair = createdPairs[createdPairs.length - 1];
		if (!pair) throw new Error("Expected WebSocketPair");
		expect(upgradeRes.webSocket).toBe(pair.client);
		const helloFrame = decodeHubBinaryFrame(pair.client.received[0] as Uint8Array, "toPeer");
		expect(helloFrame.kind).toBe("HELLO");
		const authNonce = (helloFrame as Extract<typeof helloFrame, { kind: "HELLO" }>).header
			.nonce as string;
		const authSig = p256Sign(
			admin.sig.privateKey,
			canonicalBytes({
				domain: "hudson/hub-auth/v1",
				account: accountId,
				principal: admin.id,
				nonce: authNonce,
			}),
		);
		await run(
			hub.account.sockets.handleMessage(
				pair.server,
				encodeHubBinaryFrame({ kind: "AUTH", signature: authSig }),
			),
		);
		const readyFrame = decodeHubBinaryFrame(pair.client.received[1] as Uint8Array, "toPeer");
		expect(readyFrame.kind).toBe("READY");

		await run(
			hub.account.sockets.handleMessage(
				pair.server,
				JSON.stringify({ t: "presence.report", state: "idle", idleSeconds: 45 }),
			),
		);
		const afterPresence = hub.account.sockets.getAttachment(pair.server);
		expect(afterPresence?.presence).toEqual({
			state: "idle",
			idleSeconds: 45,
			at: clock.nowMs,
		});

		const oversizedFocus = JSON.stringify({
			t: "focus",
			thread: `thr_${"a".repeat(20_000)}`,
			visible: true,
		});
		await expect(
			Effect.runPromise(
				hub.account.sockets
					.handleMessage(pair.server, oversizedFocus)
					.pipe(Effect.provide(clock.layer())),
			),
		).resolves.toBeUndefined();
		expect(pair.server.closedCode).toBe(1009);
		expect(hub.account.sockets.getAttachment(pair.server)?.presence?.state).toBe("idle");

		const replayedUpgrade = await hubFetch(
			new Request("https://hub.example/v1/ws", {
				headers: {
					"x-hudson-account": accountId,
					"x-hudson-socket-ticket": JSON.stringify(realTicket),
				},
			}),
		);
		expect(replayedUpgrade.status).toBe(401);

		const realTicket2 = {
			...realTicket,
			jti: "ws_ticket_unique_2",
		};
		const upgradeRes2 = (await hubFetch(
			new Request("https://hub.example/v1/ws", {
				headers: {
					"x-hudson-account": accountId,
					"x-hudson-socket-ticket": JSON.stringify(realTicket2),
				},
			}),
		)) as WebSocketUpgradeResponse;
		expect(upgradeRes2.status).toBe(101);
		const pair2 = createdPairs[createdPairs.length - 1];
		if (!pair2) throw new Error("Expected second WebSocketPair");
		const hello2 = decodeHubBinaryFrame(pair2.client.received[0] as Uint8Array, "toPeer");
		const nonce2 = (hello2 as Extract<typeof hello2, { kind: "HELLO" }>).header.nonce as string;
		const authSig2 = p256Sign(
			admin.sig.privateKey,
			canonicalBytes({
				domain: "hudson/hub-auth/v1",
				account: accountId,
				principal: admin.id,
				nonce: nonce2,
			}),
		);
		await run(
			hub.account.sockets.handleMessage(
				pair2.server,
				encodeHubBinaryFrame({ kind: "AUTH", signature: authSig2 }),
			),
		);
		const oversizedData = new Uint8Array(2 + hubLimits.maxRecord + 1);
		oversizedData[0] = 0x05;
		oversizedData[1] = 1;
		await expect(
			Effect.runPromise(
				hub.account.sockets
					.handleMessage(pair2.server, oversizedData)
					.pipe(Effect.provide(clock.layer())),
			),
		).resolves.toBeUndefined();
		expect(pair2.server.closedCode).toBe(1009);

		const sandboxSig = p256Keygen();
		const sandboxKx = p256Keygen();
		const bootKey = p256Keygen();
		const sandboxId = "p_dddddddddddddddddddd";
		const sandboxHostId = hostIdFromSigningKey(sandboxSig.jwk);
		await run(
			hub.account.auth.registerDelegatedIdentity({
				accountId,
				principalId: sandboxId,
				hostId: sandboxHostId,
				custodyKind: "self_kept",
				delegatedBy: admin.id,
				sigJwk: sandboxSig.jwk,
				sigJkt: jwkThumbprint(sandboxSig.jwk),
				kxJwk: sandboxKx.jwk,
				nxPub: base64UrlEncode(randomBytes(32)),
				epoch: 1,
				notAfter: nowSec + 3600,
				standingBootKey: JSON.stringify(bootKey.jwk),
				keeperGeneration: 1,
			}),
		);
		const bootWs = makeFakeWebSocket();
		await run(
			hub.account.sockets.acceptSocket({
				ws: bootWs,
				bootClaim: true,
				ticket: {
					acct: accountId,
					sub: sandboxId,
					kind: "sandbox",
					jkt: jwkThumbprint(sandboxSig.jwk),
					hostId: sandboxHostId,
					iat: nowSec,
					exp: nowSec + 60,
				},
			}),
		);
		const bootHello = decodeHubBinaryFrame(bootWs.sent[0] as Uint8Array, "toPeer");
		const bootAuthNonce = (bootHello as Extract<typeof bootHello, { kind: "HELLO" }>).header
			.nonce as string;
		const bootAuthSig = p256Sign(
			sandboxSig.privateKey,
			canonicalBytes({
				domain: "hudson/hub-auth/v1",
				account: accountId,
				principal: sandboxId,
				nonce: bootAuthNonce,
			}),
		);
		await run(
			hub.account.sockets.handleMessage(
				bootWs,
				encodeHubBinaryFrame({ kind: "AUTH", signature: bootAuthSig }),
			),
		);
		expect(hub.account.sockets.getAttachment(bootWs)?.state).toBe("boot");

		await run(hub.account.auth.setPendingResumeEpoch({ principalId: sandboxId, expectEpoch: 2 }));
		const resumeWs = makeFakeWebSocket();
		await run(
			hub.account.sockets.acceptSocket({
				ws: resumeWs,
				ticket: {
					jti: "resume_ticket_unique_1",
					acct: accountId,
					sub: sandboxId,
					kind: "sandbox",
					jkt: jwkThumbprint(sandboxSig.jwk),
					hostId: sandboxHostId,
					iat: nowSec,
					exp: nowSec + 60,
				},
			}),
		);
		const resumeHello = decodeHubBinaryFrame(resumeWs.sent[0] as Uint8Array, "toPeer");
		const resumeAuthNonce = (resumeHello as Extract<typeof resumeHello, { kind: "HELLO" }>).header
			.nonce as string;
		const resumeAuthSig = p256Sign(
			sandboxSig.privateKey,
			canonicalBytes({
				domain: "hudson/hub-auth/v1",
				account: accountId,
				principal: sandboxId,
				nonce: resumeAuthNonce,
			}),
		);
		await run(
			hub.account.sockets.handleMessage(
				resumeWs,
				encodeHubBinaryFrame({ kind: "AUTH", signature: resumeAuthSig }),
			),
		);
		expect(hub.account.sockets.getAttachment(resumeWs)?.state).toBe("resume");

		clock.advance(HUB_PENDING_LIFETIME_MS + 100);
		const expiredCount = await run(hub.account.sockets.expirePendingConnections());
		expect(expiredCount).toBeGreaterThanOrEqual(2);
		expect(bootWs.closedCode).toBe(hubCloseCodes.authentication);
		expect(resumeWs.closedCode).toBe(hubCloseCodes.authentication);
	});

	test("10. Loop-2 E2E adversarial regressions: /_internal/authority/check, single-use signed WS tickets, pairing admittedSeq verification, hook ID schema validation, OTLP bearer verification, persisted non-zero channel HPKE key", async () => {
		const clock = new MutableClock(1_760_000_000_000);
		const nowSec = Math.floor(clock.nowMs / 1000);
		const { durableObject } = makeSqliteDurableObject();
		const run = <A, E>(eff: Effect.Effect<A, E>) =>
			Effect.runPromise(eff.pipe(Effect.provide(clock.layer())));

		const admin = makeTestIdentity("p", nowSec);
		const genesis = createGenesisEntry(
			{
				device: {
					principalId: admin.id,
					kind: "device",
					role: "admin",
					name: "Admin Laptop",
					sig: admin.sig.jwk,
					kx: admin.kx.jwk,
					nx: admin.nx,
					capabilities: [],
					notAfter: null,
					via: "genesis",
				},
				origin: "https://hub.hudson.test",
				rpId: "hub.hudson.test",
			},
			admin.sig.privateKey,
			nowSec,
		);
		const accountId = accountIdFromGenesis(genesis);
		const member = makeTestIdentity("p", nowSec + 1);
		const addMember = signMembershipEntry(
			createNextMembershipEntry(genesis, {
				ts: nowSec + 1,
				op: "add_principal",
				signer: { type: "device", kid: admin.kid },
				body: {
					principalId: member.id,
					kind: "device",
					role: "member",
					name: "Member Phone",
					sig: member.sig.jwk,
					kx: member.kx.jwk,
					nx: member.nx,
					capabilities: [],
					notAfter: null,
					via: "pairing",
				},
			}),
			admin.sig.privateKey,
		);

		const hub = new AccountHub(durableObject, {
			accountId,
			masterSecret: randomBytes(32),
			webSocketPairFactory: makeInMemoryWebSocketPair,
		});
		const hubFetch = (req: Request) => run(hub.handleFetch(req));
		await run(hub.account.membership.registerGenesis({ entries: [genesis] }));
		await run(hub.account.membership.appendEntries({ accountId, entries: [addMember] }));

		const authHeaders = (
			principalId: string,
			thumbprint: string,
			jti: string,
			epoch?: number,
		): Headers => {
			const proof = {
				thumbprint,
				jti,
				method: "POST",
				uri: "https://hub.internal/_internal/authority/check",
				iat: nowSec,
				expiresAt: nowSec + 300,
			};
			const h = new Headers({
				"x-hudson-account": accountId,
				"x-hudson-principal": principalId,
				"x-hudson-proof": JSON.stringify(proof),
				"x-hudson-dpop-jti": proof.jti,
				"x-hudson-dpop-iat": String(proof.iat),
				"x-hudson-dpop-htm": proof.method,
				"x-hudson-dpop-htu": proof.uri,
				"x-hudson-dpop-thumbprint": proof.thumbprint,
			});
			if (epoch !== undefined) {
				h.set("x-hudson-token-epoch", String(epoch));
			}
			return h;
		};

		const checkOk = await hubFetch(
			new Request("https://hub.internal/_internal/authority/check", {
				method: "POST",
				headers: authHeaders(member.id, member.kid, "jti-auth-check-1"),
			}),
		);
		expect(checkOk.status).toBe(200);
		const checkBody = (await checkOk.json()) as {
			readonly ok: boolean;
			readonly principalId: string;
			readonly kind: string;
			readonly epoch: number;
		};
		expect(checkBody.ok).toBe(true);
		expect(checkBody.principalId).toBe(member.id);
		expect(checkBody.kind).toBe("device");
		expect(checkBody.epoch).toBe(1);

		const checkReplay = await hubFetch(
			new Request("https://hub.internal/_internal/authority/check", {
				method: "POST",
				headers: authHeaders(member.id, member.kid, "jti-auth-check-1"),
			}),
		);
		expect(checkReplay.status).toBe(401);
		expect(((await checkReplay.json()) as { readonly error: string }).error).toBe("dpop_replay");

		await run(hub.account.auth.advancePrincipalEpoch({ principalId: member.id, nextEpoch: 2 }));
		const checkStaleEpoch = await hubFetch(
			new Request("https://hub.internal/_internal/authority/check", {
				method: "POST",
				headers: authHeaders(member.id, member.kid, "jti-auth-check-2", 1),
			}),
		);
		expect(checkStaleEpoch.status).toBe(409);

		const revokeMember = signMembershipEntry(
			createNextMembershipEntry(addMember, {
				ts: nowSec + 2,
				op: "revoke_principal",
				signer: { type: "device", kid: admin.kid },
				body: { principalId: member.id, reason: "compromised" },
			}),
			admin.sig.privateKey,
		);
		await run(hub.account.membership.appendEntries({ accountId, entries: [revokeMember] }));
		const checkRevoked = await hubFetch(
			new Request("https://hub.internal/_internal/authority/check", {
				method: "POST",
				headers: authHeaders(member.id, member.kid, "jti-auth-check-3"),
			}),
		);
		expect(checkRevoked.status).toBe(403);
		expect(((await checkRevoked.json()) as { readonly error: string }).error).toBe("revoked");

		const ticketKey = new TextEncoder().encode("ticket-signing-key-32-bytes-minimum");
		const signed = issueSignedHubTicket(
			{
				acct: accountId,
				sub: admin.id,
				kind: "device",
				jkt: admin.kid,
				jurisdiction: "eu",
			},
			ticketKey,
			nowSec,
			nowSec + 600,
		);
		const verifiedTicket = verifySignedHubTicket(signed.ticket, ticketKey, nowSec);
		expect(verifiedTicket).toBeDefined();
		expect(verifiedTicket?.jurisdiction).toBe("eu");
		expect(typeof verifiedTicket?.jti).toBe("string");

		const ws1 = await hubFetch(
			new Request("https://hub.internal/v1/ws", {
				headers: {
					"x-hudson-account": accountId,
					"x-hudson-socket-ticket": JSON.stringify(verifiedTicket),
				},
			}),
		);
		expect(ws1.status).toBe(101);
		const ws2 = await hubFetch(
			new Request("https://hub.internal/v1/ws", {
				headers: {
					"x-hudson-account": accountId,
					"x-hudson-socket-ticket": JSON.stringify(verifiedTicket),
				},
			}),
		);
		expect(ws2.status).toBe(401);
		expect(((await ws2.json()) as { readonly error: string }).error).toBe("ticket_replayed");

		const guest = makeTestIdentity("p", nowSec + 3);
		const opened = await run(
			hub.account.pairings.open({
				kind: "device",
				creatorPrincipal: admin.id,
				creatorJkt: admin.kid,
			}),
		);
		await run(
			hub.account.pairings.commit({
				pairingId: opened.pairingId,
				commitment: "c1",
				mac: "m1",
			}),
		);
		const pairPlatform = { os: "ios", arch: "arm64", version: "18.0" };
		await run(
			hub.account.pairings.reveal({
				pairingId: opened.pairingId,
				sigJwk: guest.sig.jwk,
				kxJwk: guest.kx.jwk,
				nx: guest.nx,
				platform: pairPlatform,
			}),
		);
		const welcomeGenesis = await run(
			hub.account.pairings
				.welcome({
					pairingId: opened.pairingId,
					creatorPrincipal: admin.id,
					admittedSeq: 0,
					expectedSigJwk: guest.sig.jwk,
					expectedKxJwk: guest.kx.jwk,
					expectedPlatform: pairPlatform,
					sealedWelcome: "sealed-w",
				})
				.pipe(Effect.result),
		);
		expect(welcomeGenesis._tag).toBe("Failure");
		if (welcomeGenesis._tag === "Failure") {
			expect(welcomeGenesis.failure.status).toBe(403);
		}
		const welcomeUnrelated = await run(
			hub.account.pairings
				.welcome({
					pairingId: opened.pairingId,
					creatorPrincipal: admin.id,
					admittedSeq: addMember.seq,
					expectedSigJwk: guest.sig.jwk,
					expectedKxJwk: guest.kx.jwk,
					expectedPlatform: pairPlatform,
					sealedWelcome: "sealed-w",
				})
				.pipe(Effect.result),
		);
		expect(welcomeUnrelated._tag).toBe("Failure");
		if (welcomeUnrelated._tag === "Failure") {
			expect(welcomeUnrelated.failure.status).toBe(403);
		}

		const badTarget = await run(
			hub.account.eventIntake
				.registerHook({
					hookId: "hk_01J00000000000000000000099",
					sourceId: "src_01J00000000000000000000099",
					targetId: "tgt_01J00000000000000000000099",
					hostId: "host_aaaaaaaaaaaaaaaaaaaaaaaaaa",
					provider: "token",
					token: "tok-bad-target",
				})
				.pipe(Effect.result),
		);
		expect(badTarget._tag).toBe("Failure");
		if (badTarget._tag === "Failure") {
			expect(badTarget.failure.status).toBe(400);
		}

		const otlpToken = "otlp-hook-public-token-123";
		const registeredOtlp = await run(
			hub.account.eventIntake.registerHook({
				hookId: "hk_01J00000000000000000000098",
				sourceId: "src_01J00000000000000000000098",
				targetId: "proj_01J00000000000000000000098",
				hostId: "host_aaaaaaaaaaaaaaaaaaaaaaaaaa",
				provider: "otlp",
				token: otlpToken,
				config: { secret: "exact-otlp-bearer-secret" },
			}),
		);
		expect(registeredOtlp.sourceKind).toBe("otlp");

		for (const path of [`/h/${otlpToken}/v1/logs`, `/h/${otlpToken}`]) {
			const noBearer = await hubFetch(
				new Request(`https://hub.internal${path}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ resourceLogs: [] }),
				}),
			);
			expect(noBearer.status).toBe(401);

			const wrongBearer = await hubFetch(
				new Request(`https://hub.internal${path}`, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						authorization: "Bearer WRONG",
					},
					body: JSON.stringify({ resourceLogs: [] }),
				}),
			);
			expect(wrongBearer.status).toBe(401);

			const goodBearer = await hubFetch(
				new Request(`https://hub.internal${path}`, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						authorization: "Bearer exact-otlp-bearer-secret",
					},
					body: JSON.stringify({ resourceLogs: [] }),
				}),
			);
			expect(goodBearer.status).toBe(202);
		}

		const keyInfo1 = await run(hub.account.channelBindings.loadOrCreateInboundKey());
		expect(keyInfo1.publicKey.byteLength).toBe(65);
		expect(keyInfo1.publicKey[0]).toBe(0x04);
		expect(keyInfo1.publicKey.some((b) => b !== 0)).toBe(true);
		const reloadedStore = makeChannelBindingStore(
			durableObject.storage,
			hub.account.sealedRegistry,
			accountId,
		);
		const keyInfo2 = await run(reloadedStore.loadOrCreateInboundKey());
		expect(keyInfo2.publicKeyBase64Url).toBe(keyInfo1.publicKeyBase64Url);
		const privBytes = await run(
			hub.account.sealedRegistry.openProviderDeposit({
				accountId,
				selector: `channel_gateway_inbound:epoch:${keyInfo1.epoch}`,
			}),
		);
		const sealedInbound = await run(
			sealInboundPayloadEffect({
				recipientPublicKey: base64UrlDecode(keyInfo1.publicKeyBase64Url),
				context: { accountId, sourceId: "bnd_01J00000000000000000000001" },
				epoch: keyInfo1.epoch,
				body: new TextEncoder().encode("real-hpke-channel-msg"),
			}),
		);
		const openedInbound = await run(
			openInboundPayloadEffect({
				recipientKey: privBytes,
				context: { accountId, sourceId: "bnd_01J00000000000000000000001" },
				sealed: sealedInbound,
			}),
		);
		expect(new TextDecoder().decode(openedInbound)).toBe("real-hpke-channel-msg");
	});

	test("11. Ring-4 Gate fixes: EventQueue HTTP offers/ACK/R2 payload, fresh link-code re-minting, stale hook secret cleanup, email route jurisdiction & cross-account 403", async () => {
		const clock = new MutableClock(1_760_200_000_000);
		const nowSec = Math.floor(clock.nowMs / 1000);
		const run = <A, E>(eff: Effect.Effect<A, E>) =>
			Effect.runPromise(eff.pipe(Effect.provide(clock.layer())));
		const { durableObject } = makeSqliteDurableObject();
		const r2 = makeMemoryR2Bucket();

		const adminSig = p256Keygen();
		const adminKx = p256Keygen();
		const adminId = "p_aaaaaaaaaaaaaaaaaaaa";
		const genesis = createGenesisEntry(
			{
				origin: "https://hub.example",
				rpId: "hub.example",
				device: {
					principalId: adminId,
					kind: "device",
					role: "admin",
					name: "Admin",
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
		const hub = new AccountHub(durableObject, {
			accountId,
			masterSecret: randomBytes(32),
			r2,
			webSocketPairFactory: makeInMemoryWebSocketPair,
		});
		const hubFetch = (req: Request) => run(hub.handleFetch(req));
		await run(hub.account.membership.registerGenesis({ entries: [genesis] }));

		const hostSig = p256Keygen();
		const hostKx = p256Keygen();
		const hostPrinId = "p_bbbbbbbbbbbbbbbbbbbb";
		const hostId = hostIdFromSigningKey(hostSig.jwk);
		const otherHostSig = p256Keygen();
		const otherHostKx = p256Keygen();
		const otherHostPrinId = "p_cccccccccccccccccccc";
		const otherHostId = hostIdFromSigningKey(otherHostSig.jwk);

		const addHost1 = signMembershipEntry(
			createNextMembershipEntry(genesis, {
				ts: nowSec + 1,
				op: "add_principal",
				signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
				body: {
					principalId: hostPrinId,
					kind: "host",
					role: "host",
					name: "Host 1",
					sig: hostSig.jwk,
					kx: hostKx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: ["host"],
					notAfter: null,
					via: "pairing",
					hostId,
				},
			}),
			adminSig.privateKey,
		);
		const addHost2 = signMembershipEntry(
			createNextMembershipEntry(addHost1, {
				ts: nowSec + 2,
				op: "add_principal",
				signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
				body: {
					principalId: otherHostPrinId,
					kind: "host",
					role: "host",
					name: "Host 2",
					sig: otherHostSig.jwk,
					kx: otherHostKx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: ["host"],
					notAfter: null,
					via: "pairing",
					hostId: otherHostId,
				},
			}),
			adminSig.privateKey,
		);
		await run(hub.account.membership.appendEntries({ accountId, entries: [addHost1, addHost2] }));

		const makeAuthedHeaders = (
			principalId: string,
			sig: ReturnType<typeof p256Keygen>,
			method: string,
			url: string,
		) => {
			const proof = {
				thumbprint: jwkThumbprint(sig.jwk),
				jti: base64UrlEncode(randomBytes(12)),
				method,
				uri: url,
				iat: nowSec,
				expiresAt: nowSec + 60,
			};
			return {
				"x-hudson-account": accountId,
				"x-hudson-principal": principalId,
				"x-hudson-proof": JSON.stringify(proof),
				"x-hudson-dpop-jti": proof.jti,
				"x-hudson-dpop-iat": String(proof.iat),
				"x-hudson-dpop-htm": proof.method,
				"x-hudson-dpop-htu": proof.uri,
				"x-hudson-dpop-thumbprint": proof.thumbprint,
			};
		};

		const hookId = "hk_01J00000000000000000000101";
		const hookTok = "hook-public-token-ring4-inline-and-r2-offload";
		await run(
			hub.account.eventIntake.registerHook({
				hookId,
				sourceId: "src_01J00000000000000000000101",
				targetId: "account",
				hostId,
				provider: "token",
				verificationMode: "host",
				token: hookTok,
				config: { secret: "initial-secret-abc" },
			}),
		);
		expect((await run(hub.account.eventIntake.openHookSecrets(hookId))).secret).toBe(
			"initial-secret-abc",
		);
		await run(
			hub.account.eventIntake.registerHook({
				hookId,
				sourceId: "src_01J00000000000000000000101",
				targetId: "account",
				hostId,
				provider: "token",
				verificationMode: "host",
				token: hookTok,
				config: { note: "no-secret-now" },
			}),
		);
		expect(await run(hub.account.eventIntake.openHookSecrets(hookId))).toEqual({});

		const inlineDelivery = await hubFetch(
			new Request(`https://hub.internal/h/${hookTok}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ hello: "inline" }),
			}),
		);
		expect(inlineDelivery.status).toBe(202);

		const largePayload = JSON.stringify({ blob: "Z".repeat(R11_OFFLOAD_THRESHOLD_BYTES + 4096) });
		const r2Delivery = await hubFetch(
			new Request(`https://hub.internal/h/${hookTok}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: largePayload,
			}),
		);
		expect(r2Delivery.status).toBe(202);

		const offersUrl = `https://hub.internal/v1/accounts/${accountId}/events/offers?host=${hostId}&limit=10`;
		const wrongHostOffers = await hubFetch(
			new Request(offersUrl, {
				method: "GET",
				headers: makeAuthedHeaders(otherHostPrinId, otherHostSig, "GET", offersUrl),
			}),
		);
		expect(wrongHostOffers.status).toBe(403);

		const hostOffersRes = await hubFetch(
			new Request(offersUrl, {
				method: "GET",
				headers: makeAuthedHeaders(hostPrinId, hostSig, "GET", offersUrl),
			}),
		);
		expect(hostOffersRes.status).toBe(200);
		const offersBody = (await hostOffersRes.json()) as {
			readonly hostId: string;
			readonly offers: readonly {
				readonly eventId: string;
				readonly payloadKind: string;
				readonly payloadBase64Url?: string;
				readonly r2Key?: string;
			}[];
		};
		expect(offersBody.hostId).toBe(hostId);
		expect(offersBody.offers.length).toBe(2);
		const inlineOffer = offersBody.offers.find((o) => o.payloadKind === "sealed_inline");
		const r2Offer = offersBody.offers.find((o) => o.payloadKind === "r2_offload");
		expect(inlineOffer?.payloadBase64Url).toBeTruthy();
		expect(r2Offer?.r2Key).toBeTruthy();
		if (!inlineOffer || !r2Offer) throw new Error("Expected both inline and R2 offers");

		const r2PayloadUrl = `https://hub.internal/v1/accounts/${accountId}/events/offers/${r2Offer.eventId}/payload?host=${hostId}`;
		const r2PayloadRes = await hubFetch(
			new Request(r2PayloadUrl, {
				method: "GET",
				headers: makeAuthedHeaders(hostPrinId, hostSig, "GET", r2PayloadUrl),
			}),
		);
		expect(r2PayloadRes.status).toBe(200);
		const r2SealedBytes = new Uint8Array(await r2PayloadRes.arrayBuffer());
		const openedR2 = await run(
			openInboundPayloadEffect({
				recipientKey: hostKx.privateKey,
				context: { accountId, sourceId: "src_01J00000000000000000000101" },
				sealed: r2SealedBytes,
			}),
		);
		const forwardedR2 = decodeForwardedRequest(openedR2);
		expect(forwardedR2.method).toBe("POST");
		expect(new TextDecoder().decode(forwardedR2.body)).toBe(largePayload);

		const ackUrl = `https://hub.internal/v1/accounts/${accountId}/events/offers/ack`;
		const ackRes = await hubFetch(
			new Request(ackUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...makeAuthedHeaders(hostPrinId, hostSig, "POST", ackUrl),
				},
				body: JSON.stringify({
					hostId,
					eventIds: [inlineOffer.eventId, r2Offer.eventId],
				}),
			}),
		);
		expect(ackRes.status).toBe(200);
		const ackJson = (await ackRes.json()) as { readonly ackedCount: number };
		expect(ackJson.ackedCount).toBe(2);
		expect(await run(hub.account.eventQueue.countHeldForHost(hostId))).toBe(0);

		const savedRoute = await run(
			hub.account.emailRoutes.registerRoute({
				slug: "alerts-eu",
				accountId,
				jurisdiction: "eu",
				hookId,
				token: hookTok,
			}),
		);
		expect(savedRoute.jurisdiction).toBe("eu");
		const resolvedRoute = await run(hub.account.emailRoutes.resolveRoute("alerts-eu"));
		expect(resolvedRoute?.jurisdiction).toBe("eu");
		const foreignEmailRoute = await run(
			hub.account.emailRoutes
				.registerRoute({
					slug: "alerts-eu",
					accountId: "acct_zzzzzzzzzzzzzzzzzzzzzzzzzz",
					jurisdiction: "default",
					hookId,
					token: hookTok,
				})
				.pipe(Effect.result),
		);
		expect(foreignEmailRoute._tag).toBe("Failure");
		if (foreignEmailRoute._tag === "Failure") {
			expect(foreignEmailRoute.failure.status).toBe(403);
		}

		const gw = await run(
			Effect.scoped(
				makeHubChannelGateway({
					accountId,
					ingressKey: randomBytes(32),
					mediaSigningSecret: "media-secret-for-ring4-test-at-least-32-bytes",
					inboundPublicKey: () => Effect.succeed({ key: hostKx.publicKey, epoch: 1 }),
					hostFor: () => Effect.succeed(hostId),
					managerNamed: () => Effect.succeed(null),
					storage: durableObject.storage,
				}).pipe(
					Effect.flatMap((gateway) =>
						Effect.gen(function* () {
							const adminAuthority = yield* hub.account.auth.resolveLiveAuthority({
								accountId,
								principalId: adminId,
								thumbprint: jwkThumbprint(adminSig.jwk),
							});
							yield* gateway.registerBindingAsOwner({
								actor: adminAuthority,
								input: {
									bindingId: "bnd_link_remint",
									platform: "telegram",
									runtime: "gateway",
									generation: 1,
									strangerPolicy: "pairing",
									credentials: { botToken: "tok" },
								},
								acquireAdapter: (binding) => Effect.succeed(makeChannelAdapter(binding)),
							});
							const first = yield* gateway.mintLinkCode({
								bindingId: "bnd_link_remint",
								mintedBy: adminId,
							});
							const second = yield* gateway.mintLinkCode({
								bindingId: "bnd_link_remint",
								mintedBy: adminId,
							});
							return { first, second };
						}),
					),
				),
			),
		);
		expect(gw.first.code).toBeTruthy();
		expect(gw.second.code).toBeTruthy();
		expect(gw.second.code).not.toBe(gw.first.code);
	});

	test("12. Ring-4 hardening: P1-7 real email & OTLP event_queue offers, P1-8 nack/backoff anti-HOL & permanent drop, P2-23 R2 delete on ACK, P2-10 placement ownership, P2-12 64-callback cap, P1-5/P2-9 internal host/placement endpoints", async () => {
		const clock = new MutableClock(Date.UTC(2026, 11, 2, 16, 0, 0));
		const nowSec = Math.floor(clock.nowMs / 1000);
		const run = <A, E>(eff: Effect.Effect<A, E>) =>
			Effect.runPromise(eff.pipe(Effect.provide(clock.layer())));
		const { durableObject } = makeSqliteDurableObject();
		const r2 = makeMemoryR2Bucket();

		const adminSig = p256Keygen();
		const adminKx = p256Keygen();
		const adminId = "p_aaaaaaaaaaaaaaaaaaaa";
		const genesis = createGenesisEntry(
			{
				origin: "https://hub.example",
				rpId: "hub.example",
				device: {
					principalId: adminId,
					kind: "device",
					role: "admin",
					name: "Admin",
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

		const hostASig = p256Keygen();
		const hostAKx = p256Keygen();
		const hostAId = hostIdFromSigningKey(hostASig.jwk);
		const hostAPrinId = "p_bbbbbbbbbbbbbbbbbbbb";
		const addHostA = signMembershipEntry(
			createNextMembershipEntry(genesis, {
				ts: nowSec + 1,
				op: "add_principal",
				signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
				body: {
					principalId: hostAPrinId,
					kind: "host",
					role: "host",
					hostId: hostAId,
					name: "Host A",
					sig: hostASig.jwk,
					kx: hostAKx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: ["host"],
					notAfter: null,
					via: "pairing",
				},
			}),
			adminSig.privateKey,
		);

		const hostBSig = p256Keygen();
		const hostBKx = p256Keygen();
		const hostBId = hostIdFromSigningKey(hostBSig.jwk);
		const hostBPrinId = "p_cccccccccccccccccccc";
		const addHostB = signMembershipEntry(
			createNextMembershipEntry(addHostA, {
				ts: nowSec + 2,
				op: "add_principal",
				signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
				body: {
					principalId: hostBPrinId,
					kind: "host",
					role: "host",
					hostId: hostBId,
					name: "Host B",
					sig: hostBSig.jwk,
					kx: hostBKx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: ["host"],
					notAfter: null,
					via: "pairing",
				},
			}),
			adminSig.privateKey,
		);

		const hub = new AccountHub(durableObject, {
			accountId,
			masterSecret: randomBytes(32),
			r2,
		});
		const hubFetch = (req: Request) => run(hub.handleFetch(req));
		await run(hub.account.membership.registerGenesis({ entries: [genesis] }));
		await run(hub.account.membership.appendEntries({ accountId, entries: [addHostA, addHostB] }));

		let jtiSeq = 0;
		const makeAuthedHeaders = (
			principalId: string,
			sig: ReturnType<typeof p256Keygen>,
			method: string,
			uri: string,
		): Record<string, string> => {
			const proof = {
				thumbprint: jwkThumbprint(sig.jwk),
				jti: `r4-jti-${++jtiSeq}`,
				method,
				uri,
				iat: Math.floor(clock.nowMs / 1000),
				expiresAt: Math.floor(clock.nowMs / 1000) + 300,
			};
			return {
				"x-hudson-account": accountId,
				"x-hudson-principal": principalId,
				"x-hudson-proof": JSON.stringify(proof),
				"x-hudson-dpop-jti": proof.jti,
				"x-hudson-dpop-iat": String(proof.iat),
				"x-hudson-dpop-htm": proof.method,
				"x-hudson-dpop-htu": proof.uri,
				"x-hudson-dpop-thumbprint": proof.thumbprint,
			};
		};

		const hostInfoRes = await hubFetch(
			new Request(`https://hub.internal/_internal/hosts/${encodeURIComponent(hostAId)}`),
		);
		expect(hostInfoRes.status).toBe(200);
		const hostInfo = (await hostInfoRes.json()) as {
			readonly ok: boolean;
			readonly hostId: string;
			readonly principalId: string;
			readonly kx: { readonly x: string; readonly y: string };
			readonly epoch: number;
		};
		expect(hostInfo.ok).toBe(true);
		expect(hostInfo.hostId).toBe(hostAId);
		expect(hostInfo.principalId).toBe(hostAPrinId);
		expect(hostInfo.kx.x).toBe(hostAKx.jwk.x);
		expect(hostInfo.kx.y).toBe(hostAKx.jwk.y);
		expect(hostInfo.epoch).toBe(1);

		const emailHookId = "hk_01J00000000000000000000401";
		const emailSourceId = "src_01J00000000000000000000401";
		await run(
			hub.account.eventIntake.registerHook({
				hookId: emailHookId,
				sourceId: emailSourceId,
				targetId: "account",
				hostId: hostAId,
				provider: "email",
				token: "tok-email-p1-7-real",
			}),
		);
		const rawMime = new TextEncoder().encode(
			"From: pager@ops.example\r\nTo: alerts+tok@mail.hudson.test\r\nSubject: Prod CPU 99%\r\nMessage-ID: <msg-cpu-99@ops.example>\r\n\r\nDeploy alert: prod CPU 99%",
		);
		const emailPostRes = await hubFetch(
			new Request(`https://hub.internal/__hudson/events/email/${emailHookId}`, {
				method: "POST",
				headers: {
					"content-type": "message/rfc822",
					"x-hudson-email-from": "pager@ops.example",
					"x-hudson-email-to": "alerts+tok@mail.hudson.test",
					"authentication-results": "mx.cloudflare.net; spf=pass; dkim=pass",
				},
				body: rawMime,
			}),
		);
		expect(emailPostRes.status).toBe(202);
		const emailPostJson = (await emailPostRes.json()) as {
			readonly eventIds: readonly string[];
		};
		expect(emailPostJson.eventIds.length).toBe(1);

		const otlpHookId = "hk_01J00000000000000000000402";
		const otlpSourceId = "src_01J00000000000000000000402";
		const otlpToken = "tok-otlp-p1-7-real-123456";
		await run(
			hub.account.eventIntake.registerHook({
				hookId: otlpHookId,
				sourceId: otlpSourceId,
				targetId: "account",
				hostId: hostAId,
				provider: "otlp",
				token: otlpToken,
				config: { secret: "otlp-real-secret-42" },
			}),
		);
		const otlpLogRes = await hubFetch(
			new Request(`https://hub.internal/h/${otlpToken}/v1/logs`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer otlp-real-secret-42",
				},
				body: JSON.stringify({
					resourceLogs: [
						{
							resource: {
								attributes: [{ key: "service.name", value: { stringValue: "billing-api" } }],
							},
							scopeLogs: [
								{
									logRecords: [
										{
											severityNumber: 17,
											body: { stringValue: "Database pool exhausted" },
										},
									],
								},
							],
						},
					],
				}),
			}),
		);
		expect(otlpLogRes.status).toBe(202);
		const otlpLogJson = (await otlpLogRes.json()) as { readonly eventIds: readonly string[] };
		expect(otlpLogJson.eventIds.length).toBe(1);

		const otlpLargeStr = "X".repeat(R11_OFFLOAD_THRESHOLD_BYTES + 2048);
		const otlpLargeRes = await hubFetch(
			new Request(`https://hub.internal/h/${otlpToken}/v1/logs`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer otlp-real-secret-42",
				},
				body: JSON.stringify({
					resourceLogs: [
						{
							resource: {
								attributes: [{ key: "service.name", value: { stringValue: "large-svc" } }],
							},
							scopeLogs: [
								{
									logRecords: [
										{
											severityNumber: 17,
											body: { stringValue: otlpLargeStr },
										},
									],
								},
							],
						},
					],
				}),
			}),
		);
		expect(otlpLargeRes.status).toBe(202);

		const offersUrl = `https://hub.internal/v1/accounts/${accountId}/events/offers?host=${hostAId}&limit=10`;
		const offersRes = await hubFetch(
			new Request(offersUrl, {
				method: "GET",
				headers: makeAuthedHeaders(hostAPrinId, hostASig, "GET", offersUrl),
			}),
		);
		expect(offersRes.status).toBe(200);
		const offersPayload = (await offersRes.json()) as {
			readonly offers: readonly {
				readonly eventId: string;
				readonly sourceId: string;
				readonly payloadKind: string;
				readonly payloadBase64Url?: string;
				readonly r2Key?: string;
			}[];
		};
		expect(offersPayload.offers.length).toBe(3);

		const emailOffer = offersPayload.offers.find((o) => o.sourceId === emailSourceId);
		expect(emailOffer?.payloadKind).toBe("sealed_inline");
		if (!emailOffer?.payloadBase64Url) throw new Error("Expected email offer");
		const emailDraft = decodeCbor(base64UrlDecode(emailOffer.payloadBase64Url)) as EventDraft;
		expect(emailDraft.sourceKind).toBe("email");
		expect(emailDraft.provider).toBe("email");
		expect(emailDraft.title).toBe("Prod CPU 99%");
		if (!emailDraft.payload.sealed) throw new Error("Expected sealed email payload");
		const openedEmail = await run(
			openInboundPayloadEffect({
				recipientKey: hostAKx.privateKey,
				context: { accountId, sourceId: emailSourceId },
				sealed: emailDraft.payload.sealed,
			}),
		);
		expect(new TextDecoder().decode(openedEmail)).toContain("Deploy alert: prod CPU 99%");

		const otlpInlineOffer = offersPayload.offers.find(
			(o) => o.sourceId === otlpSourceId && o.payloadKind === "sealed_inline",
		);
		if (!otlpInlineOffer?.payloadBase64Url) throw new Error("Expected OTLP inline offer");
		const otlpDraft = decodeCbor(base64UrlDecode(otlpInlineOffer.payloadBase64Url)) as EventDraft;
		expect(otlpDraft.sourceKind).toBe("otlp");
		expect(otlpDraft.provider).toBe("otlp");
		if (!otlpDraft.payload.sealed) throw new Error("Expected sealed OTLP payload");
		const openedOtlp = await run(
			openInboundPayloadEffect({
				recipientKey: hostAKx.privateKey,
				context: { accountId, sourceId: otlpSourceId },
				sealed: otlpDraft.payload.sealed,
			}),
		);
		expect(new TextDecoder().decode(openedOtlp)).toContain("Database pool exhausted");

		const otlpR2Offer = offersPayload.offers.find(
			(o) => o.sourceId === otlpSourceId && o.payloadKind === "r2_offload",
		);
		expect(otlpR2Offer?.r2Key).toBeTruthy();
		if (!otlpR2Offer?.r2Key) throw new Error("Expected OTLP R2 offer");
		expect(await r2.head(otlpR2Offer.r2Key)).not.toBeNull();

		const nackUrl = `https://hub.internal/v1/accounts/${accountId}/events/offers/nack`;
		const wrongHostNack = await hubFetch(
			new Request(nackUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...makeAuthedHeaders(hostBPrinId, hostBSig, "POST", nackUrl),
				},
				body: JSON.stringify({
					hostId: hostAId,
					items: [{ eventId: emailOffer.eventId, retryAfterMs: 10_000 }],
				}),
			}),
		);
		expect(wrongHostNack.status).toBe(403);

		const transientNack = await hubFetch(
			new Request(nackUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...makeAuthedHeaders(hostAPrinId, hostASig, "POST", nackUrl),
				},
				body: JSON.stringify({
					hostId: hostAId,
					items: [{ eventId: emailOffer.eventId, retryAfterMs: 10_000 }],
				}),
			}),
		);
		expect(transientNack.status).toBe(200);
		expect(await transientNack.json()).toEqual({
			hostId: hostAId,
			requeuedCount: 1,
			droppedCount: 0,
		});

		const limit1Url = `https://hub.internal/v1/accounts/${accountId}/events/offers?host=${hostAId}&limit=1`;
		const noHolOffer = await hubFetch(
			new Request(limit1Url, {
				method: "GET",
				headers: makeAuthedHeaders(hostAPrinId, hostASig, "GET", limit1Url),
			}),
		);
		expect(noHolOffer.status).toBe(200);
		const noHolJson = (await noHolOffer.json()) as {
			readonly offers: readonly { readonly eventId: string }[];
		};
		expect(noHolJson.offers.length).toBe(1);
		expect(noHolJson.offers[0]?.eventId).not.toBe(emailOffer.eventId);

		const ackUrl = `https://hub.internal/v1/accounts/${accountId}/events/offers/ack`;
		const ackR2Res = await hubFetch(
			new Request(ackUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...makeAuthedHeaders(hostAPrinId, hostASig, "POST", ackUrl),
				},
				body: JSON.stringify({
					hostId: hostAId,
					eventIds: [otlpInlineOffer.eventId, otlpR2Offer.eventId],
				}),
			}),
		);
		expect(ackR2Res.status).toBe(200);
		expect(await r2.head(otlpR2Offer.r2Key)).toBeNull();

		clock.advance(10_000);
		const afterBackoff = await hubFetch(
			new Request(offersUrl, {
				method: "GET",
				headers: makeAuthedHeaders(hostAPrinId, hostASig, "GET", offersUrl),
			}),
		);
		const afterBackoffJson = (await afterBackoff.json()) as {
			readonly offers: readonly { readonly eventId: string }[];
		};
		expect(afterBackoffJson.offers.map((o) => o.eventId)).toEqual([emailOffer.eventId]);

		const permNackRes = await hubFetch(
			new Request(nackUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...makeAuthedHeaders(hostAPrinId, hostASig, "POST", nackUrl),
				},
				body: JSON.stringify({
					hostId: hostAId,
					items: [{ eventId: emailOffer.eventId, permanent: true }],
				}),
			}),
		);
		expect(permNackRes.status).toBe(200);
		expect(await permNackRes.json()).toEqual({
			hostId: hostAId,
			requeuedCount: 0,
			droppedCount: 1,
		});
		expect(await run(hub.account.eventQueue.countHeldForHost(hostAId))).toBe(0);

		const placementsUrl = `https://hub.internal/v1/accounts/${accountId}/placements`;
		const seedA = await hubFetch(
			new Request(placementsUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...makeAuthedHeaders(hostAPrinId, hostASig, "POST", placementsUrl),
				},
				body: JSON.stringify({ threadId: "thr_p2_10_a", hostId: hostAId, epoch: 1 }),
			}),
		);
		expect(seedA.status).toBe(201);

		const hostBMismatchedHost = await hubFetch(
			new Request(placementsUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...makeAuthedHeaders(hostBPrinId, hostBSig, "POST", placementsUrl),
				},
				body: JSON.stringify({ threadId: "thr_p2_10_spoof", hostId: hostAId, epoch: 1 }),
			}),
		);
		expect(hostBMismatchedHost.status).toBe(403);

		const hostBHijackExisting = await hubFetch(
			new Request(placementsUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...makeAuthedHeaders(hostBPrinId, hostBSig, "POST", placementsUrl),
				},
				body: JSON.stringify({ threadId: "thr_p2_10_a", hostId: hostBId, epoch: 5 }),
			}),
		);
		expect(hostBHijackExisting.status).toBe(403);

		const verifyA1 = await hubFetch(
			new Request(
				`https://hub.internal/_internal/placements/verify?host=${encodeURIComponent(hostAId)}&epoch=1&thread=thr_p2_10_a`,
			),
		);
		expect(verifyA1.status).toBe(200);
		expect(((await verifyA1.json()) as { readonly verified: boolean }).verified).toBe(true);

		const verifyB5 = await hubFetch(
			new Request(
				`https://hub.internal/_internal/placements/verify?host=${encodeURIComponent(hostBId)}&epoch=5&thread=thr_p2_10_a`,
			),
		);
		expect(verifyB5.status).toBe(200);
		expect(((await verifyB5.json()) as { readonly verified: boolean }).verified).toBe(false);

		const sampleSealed = new Uint8Array([1, 2, 3, 4]);
		for (let i = 0; i < 64; i++) {
			const cb = await run(
				hub.account.mailbox.putConnectorCallback({
					hostId: hostAId,
					state: `cb-state-${i}`,
					recipientId: hostAPrinId,
					sealed: sampleSealed,
				}),
			);
			expect(cb.accepted).toBe(true);
		}
		const dupCb = await run(
			hub.account.mailbox.putConnectorCallback({
				hostId: hostAId,
				state: "cb-state-0",
				recipientId: hostAPrinId,
				sealed: sampleSealed,
			}),
		);
		expect(dupCb.accepted).toBe(true);
		const overflowCb = await run(
			hub.account.mailbox
				.putConnectorCallback({
					hostId: hostAId,
					state: "cb-state-65",
					recipientId: hostAPrinId,
					sealed: sampleSealed,
				})
				.pipe(Effect.result),
		);
		expect(overflowCb._tag).toBe("Failure");
		if (overflowCb._tag === "Failure") {
			expect(overflowCb.failure.status).toBe(429);
		}
	});

	test("13. Plan 015 security invariants: WebPush SSRF & redirect block, sub_id ownership, GET /push scoping, event-hook & key-wrap authz", async () => {
		const { db, durableObject } = makeSqliteDurableObject();
		const clock = new MutableClock(1_760_600_000_000);
		const run = <A, E>(eff: Effect.Effect<A, E>) =>
			Effect.runPromise(eff.pipe(Effect.provide(clock.layer())));
		const nowSec = Math.floor(clock.nowMs / 1000);

		const adminSig = p256Keygen();
		const adminKx = p256Keygen();
		const adminPrinId = "p_admin_015_0000000001";
		const genesis = createGenesisEntry(
			{
				origin: "https://hub.internal",
				rpId: "hub.internal",
				device: {
					principalId: adminPrinId,
					kind: "device",
					role: "admin",
					name: "Admin",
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

		const memberSig = p256Keygen();
		const memberKx = p256Keygen();
		const memberPrinId = "p_member_015_000000001";
		const addMember = signMembershipEntry(
			createNextMembershipEntry(genesis, {
				ts: nowSec + 1,
				op: "add_principal",
				signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
				body: {
					principalId: memberPrinId,
					kind: "device",
					role: "member",
					name: "Member Phone",
					sig: memberSig.jwk,
					kx: memberKx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: ["read"],
					notAfter: null,
					via: "pairing",
				},
			}),
			adminSig.privateKey,
		);

		const hostASig = p256Keygen();
		const hostAKx = p256Keygen();
		const hostAId = hostIdFromSigningKey(hostASig.jwk);
		const hostAPrinId = "p_host_a_015_000000001";
		const addHostA = signMembershipEntry(
			createNextMembershipEntry(addMember, {
				ts: nowSec + 2,
				op: "add_principal",
				signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
				body: {
					principalId: hostAPrinId,
					kind: "host",
					role: "host",
					hostId: hostAId,
					name: "Host A",
					sig: hostASig.jwk,
					kx: hostAKx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: ["host"],
					notAfter: null,
					via: "pairing",
				},
			}),
			adminSig.privateKey,
		);

		const hostBSig = p256Keygen();
		const hostBKx = p256Keygen();
		const hostBId = hostIdFromSigningKey(hostBSig.jwk);
		const hostBPrinId = "p_host_b_015_000000001";
		const addHostB = signMembershipEntry(
			createNextMembershipEntry(addHostA, {
				ts: nowSec + 3,
				op: "add_principal",
				signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
				body: {
					principalId: hostBPrinId,
					kind: "host",
					role: "host",
					hostId: hostBId,
					name: "Host B",
					sig: hostBSig.jwk,
					kx: hostBKx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: ["host"],
					notAfter: null,
					via: "pairing",
				},
			}),
			adminSig.privateKey,
		);

		const vapid = p256Keygen();
		const hub = new AccountHub(durableObject, {
			accountId,
			masterSecret: randomBytes(32),
			pushProviders: {
				webPush: {
					vapidPublicKey: base64UrlEncode(vapid.publicKey),
					vapidPrivateKey: base64UrlEncode(vapid.privateKey),
					subject: "mailto:push@hudson.invalid",
				},
			},
		});
		const hubFetch = (req: Request) => run(hub.handleFetch(req));
		await run(hub.account.membership.registerGenesis({ entries: [genesis] }));
		await run(
			hub.account.membership.appendEntries({
				accountId,
				entries: [addMember, addHostA, addHostB],
			}),
		);

		const sandboxSig = p256Keygen();
		const sandboxKx = p256Keygen();
		const sandboxPrinId = "p_sbox_a_015_000000001";
		await run(
			hub.account.auth.registerDelegatedIdentity({
				accountId,
				principalId: sandboxPrinId,
				hostId: hostAId,
				custodyKind: "host_kept",
				delegatedBy: hostAPrinId,
				sigJwk: sandboxSig.jwk,
				sigJkt: jwkThumbprint(sandboxSig.jwk),
				kxJwk: sandboxKx.jwk,
				nxPub: base64UrlEncode(randomBytes(32)),
				epoch: 1,
				notAfter: nowSec + 3600,
			}),
		);

		let jtiSeq = 0;
		const authedHeaders = (
			principalId: string,
			sig: ReturnType<typeof p256Keygen>,
			method: string,
			uri: string,
		): Record<string, string> => {
			const proof = {
				thumbprint: jwkThumbprint(sig.jwk),
				jti: `p015-jti-${++jtiSeq}`,
				method,
				uri,
				iat: Math.floor(clock.nowMs / 1000),
				expiresAt: Math.floor(clock.nowMs / 1000) + 300,
			};
			return {
				"x-hudson-account": accountId,
				"x-hudson-principal": principalId,
				"x-hudson-proof": JSON.stringify(proof),
				"x-hudson-dpop-jti": proof.jti,
				"x-hudson-dpop-iat": String(proof.iat),
				"x-hudson-dpop-htm": proof.method,
				"x-hudson-dpop-htu": proof.uri,
				"x-hudson-dpop-thumbprint": proof.thumbprint,
			};
		};

		const pushUrl = `https://hub.internal/v1/accounts/${accountId}/push`;
		const badPayloads: readonly unknown[] = [
			{ subId: "sub_bad_t1", transport: "sms", endpoint: "https://push.example/1", keys: {} },
			{ subId: "sub_bad_t2", transport: "webhook", endpoint: "https://push.example/1", keys: {} },
			{ subId: "sub_bad_t3", transport: 123, endpoint: "https://push.example/1", keys: {} },
			{ subId: "", transport: "webpush", endpoint: "https://push.example/1", keys: {} },
			{ subId: "sub_bad_k1", transport: "webpush", endpoint: "https://push.example/1", keys: [] },
			{
				subId: "sub_bad_k2",
				transport: "webpush",
				endpoint: "https://push.example/1",
				keys: { p256dh: 42 },
			},
		];
		for (const payload of badPayloads) {
			for (const method of ["POST", "PUT"] as const) {
				const res = await hubFetch(
					new Request(pushUrl, {
						method,
						headers: {
							"content-type": "application/json",
							...authedHeaders(memberPrinId, memberSig, method, pushUrl),
						},
						body: JSON.stringify(payload),
					}),
				);
				expect(res.status).toBe(400);
			}
		}

		const ssrfEndpoints = [
			"http://push.example/sub",
			"https://user:pass@push.example/sub",
			"https://push.example:8443/sub",
			"https://127.0.0.1/sub",
			"https://169.254.169.254/latest/meta-data",
			"https://10.0.0.1/sub",
			"https://172.16.0.1/sub",
			"https://192.168.1.1/sub",
			"https://100.64.0.1/sub",
			"https://0.0.0.0/sub",
			"https://224.0.0.1/sub",
			"https://[::1]/sub",
			"https://[fe80::1]/sub",
			"https://localhost/sub",
			"https://localhost./sub",
			"https://sub.localhost/sub",
			"https://metadata.google.internal/sub",
			"https://metadata/sub",
			"https://instance-data/sub",
			"https://push.local/sub",
			"https://push.internal/sub",
			"https://1.168.192.in-addr.arpa/sub",
			"https://singlelabel/sub",
			"https://0x7f000001/sub",
			"https://2130706433/sub",
		];
		for (const endpoint of ssrfEndpoints) {
			const res = await hubFetch(
				new Request(pushUrl, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						...authedHeaders(memberPrinId, memberSig, "POST", pushUrl),
					},
					body: JSON.stringify({
						subId: "sub_ssrf_probe",
						transport: "webpush",
						endpoint,
						keys: {},
					}),
				}),
			);
			expect(res.status, endpoint).toBe(400);
		}

		const allowlistedStorage = makeSqliteDurableObject();
		const allowlistedHub = new AccountHub(allowlistedStorage.durableObject, {
			accountId,
			masterSecret: randomBytes(32),
			pushEndpointPolicy: {
				allowedWebPushHosts: ["fcm.googleapis.com", "push.example"],
				allowedTestOrigins: ["http://127.0.0.1:41234"],
			},
		});
		await run(allowlistedHub.account.membership.registerGenesis({ entries: [genesis] }));
		const allowedFcm = await run(
			allowlistedHub.handleFetch(
				new Request(pushUrl, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						...authedHeaders(adminPrinId, adminSig, "POST", pushUrl),
					},
					body: JSON.stringify({
						subId: "sub_fcm_ok",
						transport: "webpush",
						endpoint: "https://fcm.googleapis.com/fcm/send/abc",
						keys: {},
					}),
				}),
			),
		);
		expect(allowedFcm.status).toBe(200);
		const allowedLoopback = await run(
			allowlistedHub.handleFetch(
				new Request(pushUrl, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						...authedHeaders(adminPrinId, adminSig, "POST", pushUrl),
					},
					body: JSON.stringify({
						subId: "sub_loop_ok",
						transport: "webpush",
						endpoint: "http://127.0.0.1:41234/wp/browser",
						keys: {},
					}),
				}),
			),
		);
		expect(allowedLoopback.status).toBe(200);
		const disallowedHost = await run(
			allowlistedHub.handleFetch(
				new Request(pushUrl, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						...authedHeaders(adminPrinId, adminSig, "POST", pushUrl),
					},
					body: JSON.stringify({
						subId: "sub_host_blocked",
						transport: "webpush",
						endpoint: "https://evil.example/wp/sub",
						keys: {},
					}),
				}),
			),
		);
		expect(disallowedHost.status).toBe(400);
		const disallowedPort = await run(
			allowlistedHub.handleFetch(
				new Request(pushUrl, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						...authedHeaders(adminPrinId, adminSig, "POST", pushUrl),
					},
					body: JSON.stringify({
						subId: "sub_port_blocked",
						transport: "webpush",
						endpoint: "http://127.0.0.1:49999/wp/browser",
						keys: {},
					}),
				}),
			),
		);
		expect(disallowedPort.status).toBe(400);

		const browserEcdh = (await crypto.subtle.generateKey(
			{ name: "ECDH", namedCurve: "P-256" },
			true,
			["deriveBits"],
		)) as CryptoKeyPair;
		const browserPub = new Uint8Array(await crypto.subtle.exportKey("raw", browserEcdh.publicKey));
		const browserAuth = randomBytes(16);
		const validKeys = {
			p256dh: base64UrlEncode(browserPub),
			auth: base64UrlEncode(browserAuth),
		};

		const adminSubRes = await hubFetch(
			new Request(pushUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...authedHeaders(adminPrinId, adminSig, "POST", pushUrl),
				},
				body: JSON.stringify({
					subId: "sub_shared_015",
					transport: "webpush",
					endpoint: "https://push.example/admin-sub",
					keys: validKeys,
				}),
			}),
		);
		expect(adminSubRes.status).toBe(200);

		for (const [prinId, sig] of [
			[memberPrinId, memberSig],
			[hostAPrinId, hostASig],
			[sandboxPrinId, sandboxSig],
		] as const) {
			for (const method of ["POST", "PUT"] as const) {
				const hijack = await hubFetch(
					new Request(pushUrl, {
						method,
						headers: {
							"content-type": "application/json",
							...authedHeaders(prinId, sig, method, pushUrl),
						},
						body: JSON.stringify({
							subId: "sub_shared_015",
							transport: "webpush",
							endpoint: "https://push.example/hijacked",
							keys: validKeys,
						}),
					}),
				);
				expect(hijack.status).toBe(403);
			}
		}

		clock.advance(1_000);
		const memberSubRes = await hubFetch(
			new Request(pushUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...authedHeaders(memberPrinId, memberSig, "POST", pushUrl),
				},
				body: JSON.stringify({
					subId: "sub_member_015",
					transport: "webpush",
					endpoint: "https://push.example/member-sub",
					keys: validKeys,
				}),
			}),
		);
		expect(memberSubRes.status).toBe(200);

		const memberListRes = await hubFetch(
			new Request(pushUrl, {
				method: "GET",
				headers: authedHeaders(memberPrinId, memberSig, "GET", pushUrl),
			}),
		);
		expect(memberListRes.status).toBe(200);
		const memberSubs = (
			(await memberListRes.json()) as {
				readonly subscriptions: readonly { readonly subId: string; readonly endpoint: string }[];
			}
		).subscriptions;
		expect(memberSubs.map((s) => s.subId)).toEqual(["sub_member_015"]);

		const sandboxListRes = await hubFetch(
			new Request(pushUrl, {
				method: "GET",
				headers: authedHeaders(sandboxPrinId, sandboxSig, "GET", pushUrl),
			}),
		);
		expect(sandboxListRes.status).toBe(200);
		expect(
			((await sandboxListRes.json()) as { readonly subscriptions: readonly unknown[] })
				.subscriptions,
		).toEqual([]);

		const adminListRes = await hubFetch(
			new Request(pushUrl, {
				method: "GET",
				headers: authedHeaders(adminPrinId, adminSig, "GET", pushUrl),
			}),
		);
		expect(adminListRes.status).toBe(200);
		const adminSubs = (
			(await adminListRes.json()) as {
				readonly subscriptions: readonly { readonly subId: string; readonly endpoint: string }[];
			}
		).subscriptions;
		expect(adminSubs.map((s) => s.subId)).toEqual(["sub_shared_015", "sub_member_015"]);
		expect(adminSubs.find((s) => s.subId === "sub_shared_015")?.endpoint).toBe(
			"https://push.example/admin-sub",
		);

		let seenRedirectMode: RequestRedirect | undefined;
		let redirectTargetFetched = false;
		const redirectServer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				const reqUrl = new URL(req.url);
				if (reqUrl.pathname === "/secret-target") {
					redirectTargetFetched = true;
					return new Response("ok", { status: 200 });
				}
				return new Response(null, {
					status: 302,
					headers: { location: `${reqUrl.origin}/secret-target` },
				});
			},
		});
		try {
			const redirectOrigin = `http://127.0.0.1:${redirectServer.port}`;
			const transportWithSpy = makePushTransports({
				webPush: {
					vapidPublicKey: base64UrlEncode(vapid.publicKey),
					vapidPrivateKey: base64UrlEncode(vapid.privateKey),
					subject: "mailto:push@hudson.invalid",
				},
				endpointPolicy: { allowedTestOrigins: [redirectOrigin] },
				fetch: (req) => {
					seenRedirectMode = req.redirect;
					return globalThis.fetch(req);
				},
			});
			const redirectResult = await run(
				transportWithSpy
					.send({
						jobId: "pj_redir",
						notificationId: "ntf_redir",
						transport: "webpush",
						endpoint: `${redirectOrigin}/wp/302`,
						keys: validKeys,
						title: "Hudson",
						body: "Check",
						badge: 1,
						urgency: "normal",
						ttlSeconds: 60,
					})
					.pipe(Effect.result),
			);
			expect(seenRedirectMode).toBe("error");
			expect(redirectTargetFetched).toBe(false);
			expect(redirectResult._tag).toBe("Failure");
			if (redirectResult._tag === "Failure") {
				expect(redirectResult.failure.status).toBe(503);
			}
		} finally {
			redirectServer.stop(true);
		}

		let poisonedFetchCalled = false;
		db.query(
			`INSERT INTO push_subscriptions (
				sub_id, principal_id, transport, endpoint, keys_json, disabled, disabled_reason, created_at, updated_at
			) VALUES (?, ?, 'webpush', ?, ?, 0, NULL, ?, ?)`,
		).run(
			"sub_poisoned_legacy",
			memberPrinId,
			"http://169.254.169.254/latest/meta-data",
			JSON.stringify(validKeys),
			clock.nowMs,
			clock.nowMs,
		);
		await run(
			hub.account.push.admitNotification({
				notificationId: "ntf_poison_check",
				kind: "system_attention",
				urgency: "urgent",
				title: "Hudson",
				body: "Check",
			}),
		);
		const guardTransport = makePushTransports({
			webPush: {
				vapidPublicKey: base64UrlEncode(vapid.publicKey),
				vapidPrivateKey: base64UrlEncode(vapid.privateKey),
				subject: "mailto:push@hudson.invalid",
			},
			fetch: async (req) => {
				if (req.url.includes("169.254.169.254")) {
					poisonedFetchCalled = true;
				}
				return new Response(null, { status: 201 });
			},
		});
		const deliverPoisonRes = await run(hub.account.push.deliverDueJobs(guardTransport));
		expect(poisonedFetchCalled).toBe(false);
		expect(deliverPoisonRes.disabledSubs).toBe(1);
		const poisonedRow = db
			.query<{ disabled: number; disabled_reason: string | null }, [string]>(
				"SELECT disabled, disabled_reason FROM push_subscriptions WHERE sub_id = ?",
			)
			.get("sub_poisoned_legacy");
		expect(poisonedRow?.disabled).toBe(1);

		const wrapBytes = base64UrlEncode(randomBytes(40));
		for (const [prinId, sig] of [
			[memberPrinId, memberSig],
			[hostAPrinId, hostASig],
			[sandboxPrinId, sandboxSig],
		] as const) {
			for (const prefix of ["keys", "key-wraps"] as const) {
				for (const targetId of [prinId, adminPrinId] as const) {
					const url = `https://hub.internal/v1/accounts/${accountId}/${prefix}/2/${targetId}`;
					const res = await hubFetch(
						new Request(url, {
							method: "PUT",
							headers: {
								"content-type": "application/json",
								...authedHeaders(prinId, sig, "PUT", url),
							},
							body: JSON.stringify({ kind: "principal", wrapped: wrapBytes }),
						}),
					);
					expect(res.status).toBe(403);
				}
			}
		}

		for (const prefix of ["keys", "key-wraps"] as const) {
			const url = `https://hub.internal/v1/accounts/${accountId}/${prefix}/2/${memberPrinId}`;
			const res = await hubFetch(
				new Request(url, {
					method: "PUT",
					headers: {
						"content-type": "application/json",
						...authedHeaders(adminPrinId, adminSig, "PUT", url),
					},
					body: JSON.stringify({ kind: "principal", wrapped: wrapBytes }),
				}),
			);
			expect(res.status).toBe(200);
		}

		const eventsUrl = `https://hub.internal/v1/accounts/${accountId}/events`;
		const hookAId = "hk_01J00000000000000000000601";
		const hookAToken = "tok-hook-a-015-secret-123456";
		const regHostA = await hubFetch(
			new Request(eventsUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...authedHeaders(hostAPrinId, hostASig, "POST", eventsUrl),
				},
				body: JSON.stringify({
					hookId: hookAId,
					sourceId: "src_01J00000000000000000000601",
					targetId: "account",
					hostId: hostAId,
					provider: "otlp",
					token: hookAToken,
					config: { secret: "hook-a-secret" },
				}),
			}),
		);
		expect(regHostA.status).toBe(201);

		const getHostA = await hubFetch(
			new Request(`${eventsUrl}?host=${encodeURIComponent(hostAId)}`, {
				method: "GET",
				headers: authedHeaders(
					hostAPrinId,
					hostASig,
					"GET",
					`${eventsUrl}?host=${encodeURIComponent(hostAId)}`,
				),
			}),
		);
		expect(getHostA.status).toBe(200);

		const getAdminA = await hubFetch(
			new Request(`${eventsUrl}?host=${encodeURIComponent(hostAId)}`, {
				method: "GET",
				headers: authedHeaders(
					adminPrinId,
					adminSig,
					"GET",
					`${eventsUrl}?host=${encodeURIComponent(hostAId)}`,
				),
			}),
		);
		expect(getAdminA.status).toBe(200);

		for (const [prinId, sig] of [
			[hostBPrinId, hostBSig],
			[sandboxPrinId, sandboxSig],
			[memberPrinId, memberSig],
		] as const) {
			const badPost = await hubFetch(
				new Request(eventsUrl, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						...authedHeaders(prinId, sig, "POST", eventsUrl),
					},
					body: JSON.stringify({
						hookId: "hk_01J00000000000000000000699",
						sourceId: "src_01J00000000000000000000699",
						targetId: "account",
						hostId: hostAId,
						provider: "github",
						token: "tok-bad-cross-host",
					}),
				}),
			);
			expect(badPost.status).toBe(403);

			const getUri = `${eventsUrl}?host=${encodeURIComponent(hostAId)}`;
			const badGet = await hubFetch(
				new Request(getUri, {
					method: "GET",
					headers: authedHeaders(prinId, sig, "GET", getUri),
				}),
			);
			expect(badGet.status).toBe(403);

			const delPathUri = `${eventsUrl}/${hookAId}`;
			const badDelPath = await hubFetch(
				new Request(delPathUri, {
					method: "DELETE",
					headers: authedHeaders(prinId, sig, "DELETE", delPathUri),
				}),
			);
			expect(badDelPath.status).toBe(403);

			const delQueryUri = `${eventsUrl}?hookId=${encodeURIComponent(hookAId)}`;
			const badDelQuery = await hubFetch(
				new Request(delQueryUri, {
					method: "DELETE",
					headers: authedHeaders(prinId, sig, "DELETE", delQueryUri),
				}),
			);
			expect(badDelQuery.status).toBe(403);
		}

		const hijackHookRes = await hubFetch(
			new Request(eventsUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...authedHeaders(hostBPrinId, hostBSig, "POST", eventsUrl),
				},
				body: JSON.stringify({
					hookId: hookAId,
					sourceId: "src_01J00000000000000000000601",
					targetId: "account",
					hostId: hostBId,
					provider: "github",
					token: "tok-hijack-host-b",
				}),
			}),
		);
		expect(hijackHookRes.status).toBe(403);

		const hookAStillWorks = await hubFetch(
			new Request(`https://hub.internal/h/${hookAToken}/v1/logs`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer hook-a-secret",
				},
				body: JSON.stringify({
					resourceLogs: [
						{
							resource: { attributes: [{ key: "service.name", value: { stringValue: "svc" } }] },
							scopeLogs: [
								{
									logRecords: [{ severityNumber: 17, body: { stringValue: "still active" } }],
								},
							],
						},
					],
				}),
			}),
		);
		expect(hookAStillWorks.status).toBe(202);

		const nonExistentHookUri = `${eventsUrl}/hk_01J00000000000000000000999`;
		const sandboxMissingDel = await hubFetch(
			new Request(nonExistentHookUri, {
				method: "DELETE",
				headers: authedHeaders(sandboxPrinId, sandboxSig, "DELETE", nonExistentHookUri),
			}),
		);
		expect(sandboxMissingDel.status).toBe(403);
		const memberMissingDel = await hubFetch(
			new Request(nonExistentHookUri, {
				method: "DELETE",
				headers: authedHeaders(memberPrinId, memberSig, "DELETE", nonExistentHookUri),
			}),
		);
		expect(memberMissingDel.status).toBe(403);
		const hostBMissingDel = await hubFetch(
			new Request(nonExistentHookUri, {
				method: "DELETE",
				headers: authedHeaders(hostBPrinId, hostBSig, "DELETE", nonExistentHookUri),
			}),
		);
		expect(hostBMissingDel.status).toBe(404);

		const hostADelUri = `${eventsUrl}/${hookAId}`;
		const hostADel = await hubFetch(
			new Request(hostADelUri, {
				method: "DELETE",
				headers: authedHeaders(hostAPrinId, hostASig, "DELETE", hostADelUri),
			}),
		);
		expect(hostADel.status).toBe(200);

		const hostBProbeDeleted = await hubFetch(
			new Request(hostADelUri, {
				method: "DELETE",
				headers: authedHeaders(hostBPrinId, hostBSig, "DELETE", hostADelUri),
			}),
		);
		expect(hostBProbeDeleted.status).toBe(403);

		const hostADelAgain = await hubFetch(
			new Request(hostADelUri, {
				method: "DELETE",
				headers: authedHeaders(hostAPrinId, hostASig, "DELETE", hostADelUri),
			}),
		);
		expect(hostADelAgain.status).toBe(404);
	});
});
