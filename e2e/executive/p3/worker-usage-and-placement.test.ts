import { expect, test } from "bun:test";
import { base64UrlEncode, p256Keygen, p256PublicKeyToJwk } from "@hudson/protocol/crypto";
import { sspMethodTable } from "@hudson/protocol/ssp";
import {
	accountIdFromGenesis,
	createGenesisEntry,
	createNextMembershipEntry,
	hostIdFromSigningKey,
	jwkThumbprint,
	membershipEntryHash,
	signMembershipEntry,
} from "@hudson/protocol/trust";
import * as Schema from "effect/Schema";
import { executive, homeOps } from "../driver/executive.ts";
import { startHost, until } from "../driver/host.ts";
import { projectId } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

test("SYS-32: worker run usage reaches the project Home ledger automatically and run_observed validates work grants across restarts", async () => {
	await using stack = new AsyncDisposableStack();
	const { home, hosts } = await executive(stack, {
		hosts: 2,
		script: () => "Worker task completed cleanly.",
	});
	const workerHost = hosts[1];
	if (!workerHost) throw new Error("Expected second host");
	const ops = homeOps(home, projectId);
	await expect(
		home.call("project.op", { projectId, op: "no_such_operation", args: {} }),
	).rejects.toThrow(/Unknown Project Home operation: no_such_operation/u);

	const remoteWorkerThread = "thr_01J9MANT000000000000000W32";
	await workerHost.call("thread.create", {
		threadId: remoteWorkerThread,
		projectId,
		title: "Remote worker run usage",
		role: "assistant",
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});
	await workerHost.call("thread.submit", {
		thread: remoteWorkerThread,
		text: "Complete the build check and summarize.",
	});

	const readUsage = async () =>
		(await home.call("project.read", { projectId, view: "usage" })) as {
			readonly rows: readonly {
				readonly id: string;
				readonly actorId: string;
				readonly currency: string;
				readonly runs: number;
				readonly tokensIn: number;
				readonly tokensOut: number;
				readonly spendMinor: number;
			}[];
		};

	const autoUsage = await until(async () => {
		const page = await readUsage();
		return page.rows.find((row) => row.actorId === remoteWorkerThread && row.tokensIn > 0);
	}, 45_000);
	expect(autoUsage.runs).toBeGreaterThanOrEqual(1);
	expect(autoUsage.tokensIn).toBeGreaterThan(0);
	expect(autoUsage.tokensOut).toBeGreaterThan(0);

	const staffThreadId = "thr_01J9MANT000000000000000S32";
	await home.call("thread.create", {
		threadId: staffThreadId,
		projectId,
		title: "Staff engineer",
		role: "staff",
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});
	const proposed = await ops.result<{ seatId: string; version: number }>("staff_propose", {
		seatId: "stf_01J9MANT000000000000000S32",
		roleId: "backend-engineer",
		hostId: home.hostId,
	});
	const onboarded = await ops.result<{ version: number }>("staff_transition", {
		seatId: proposed.seatId,
		expectedVersion: proposed.version,
		toState: "onboarding",
		threadId: staffThreadId,
		hostId: home.hostId,
	});
	await ops.op("staff_transition", {
		seatId: proposed.seatId,
		expectedVersion: onboarded.version,
		toState: "active",
		threadId: staffThreadId,
		hostId: home.hostId,
	});

	const workItemId = "wi_01J9MANT000000000000000W32";
	const workRunId = "run-work-usage-1";
	const createdWork = await ops.result<{ version: number }>("work_create", {
		workItemId,
		title: "Measure worker run usage",
		brief: "Record monotonic usage for this work item",
	});
	const assigned = await ops.result<{ grantToken: string }>("work_assign", {
		workItemId,
		expectedVersion: createdWork.version,
		seatId: proposed.seatId,
		runId: workRunId,
	});
	expect(typeof assigned.grantToken).toBe("string");

	const runObservedContract = sspMethodTable.run_observed;
	const observedParams = {
		projectId,
		threadId: staffThreadId,
		grantToken: assigned.grantToken,
		runId: workRunId,
		usedByTriggerAndModel: [
			{
				trigger: "turn",
				model: "gpt-5.2-codex",
				credits: 1.5,
				requests: 2,
				failedRequests: 0,
				inputTokens: 1500,
				cachedInputTokens: 200,
				outputTokens: 600,
			},
		],
		committedSpend: [
			{
				window: "run" as const,
				from: "2026-12-06T10:00:00Z",
				currency: "EUR",
				minor: 30,
				unpriced: 0,
				observedAt: Date.now(),
				revision: 1,
				threadId: staffThreadId,
				runId: workRunId,
			},
		],
		phase: "ended" as const,
		final: true as const,
		facts: {
			startedAt: Date.now() - 1_000,
			endedAt: Date.now(),
			outcome: "completed",
			workItemId,
		},
	};
	expect(Schema.is(runObservedContract.params as Schema.Codec<unknown>)(observedParams)).toBe(true);
	const observedResult = await home.call("run_observed", observedParams);
	expect(Schema.is(runObservedContract.result as Schema.Codec<unknown>)(observedResult)).toBe(true);
	const { projectTotals } = Schema.decodeUnknownSync(
		Schema.Struct({
			projectTotals: Schema.Struct({
				projectId: Schema.String,
				credits: Schema.Finite,
				tokens: Schema.Int,
			}),
		}),
	)(observedResult);
	expect(projectTotals.projectId).toBe(projectId);
	expect(projectTotals.credits).toBeGreaterThanOrEqual(1.5);
	expect(projectTotals.tokens).toBeGreaterThanOrEqual(2100);

	await expect(
		home.call("run_observed", {
			...observedParams,
			grantToken: "eyJhbGciOiJFUzI1NiJ9.eyJmb3JnZWQiOnRydWV9.Zm9yZ2Vk",
		}),
	).rejects.toThrow(/grant|forbidden/iu);

	await home.halt();
	await home.restart();
	const afterRestart = await readUsage();
	expect(afterRestart.rows.find((row) => row.actorId === remoteWorkerThread)).toMatchObject({
		actorId: remoteWorkerThread,
		tokensIn: autoUsage.tokensIn,
		tokensOut: autoUsage.tokensOut,
	});
	expect(
		afterRestart.rows.find((row) => row.actorId === proposed.seatId && row.currency === "EUR"),
	).toMatchObject({
		runs: 1,
		tokensIn: 1500,
		tokensOut: 600,
		spendMinor: 30,
	});
}, 180_000);

test("SYS-32: host.membership.initialize, host.placement.freeze, and host.placement.commit validate signed membership chains and survive restarts", async () => {
	await using stack = new AsyncDisposableStack();
	const model = startResponses(() => "Unused.");
	stack.defer(() => model.endpoint.stop(true));
	const host = await startHost(model.endpoint.url.origin);
	stack.defer(host.stop);

	const identity = (await host.call("host.identity")) as {
		readonly hostId: string;
		readonly principalId: string;
		readonly signingPublicJwk: { kty: "EC"; crv: "P-256"; x: string; y: string };
		readonly kxPublicJwk: { kty: "EC"; crv: "P-256"; x: string; y: string };
		readonly x25519PublicKeyB64: string;
	};

	const buildSignedLog = (admitHost: boolean, origin: string | null = null) => {
		const adminSig = p256Keygen();
		const adminKx = p256Keygen();
		const adminSigJwk = p256PublicKeyToJwk(adminSig.publicKey);
		const adminKxJwk = p256PublicKeyToJwk(adminKx.publicKey);
		const adminKid = jwkThumbprint(adminSigJwk);
		const nowSec = Math.floor(Date.now() / 1000);
		const genesis = createGenesisEntry(
			{
				origin,
				rpId: null,
				device: {
					principalId: `prn_${"a".repeat(26)}`,
					kind: "device",
					role: "admin",
					name: "Owner device",
					sig: adminSigJwk,
					kx: adminKxJwk,
					nx: base64UrlEncode(new Uint8Array(32).fill(7)),
					capabilities: [],
					notAfter: null,
					via: "local",
				},
			},
			adminSig.privateKey,
			nowSec,
		);
		const account = accountIdFromGenesis(genesis);
		const genesisHash = membershipEntryHash(genesis);

		const otherSig = p256Keygen();
		const otherSigJwk = p256PublicKeyToJwk(otherSig.publicKey);
		const secondDraft = createNextMembershipEntry(genesis, {
			op: "add_principal",
			ts: nowSec + 1,
			signer: { type: "device", kid: adminKid },
			body: admitHost
				? {
						principalId: identity.principalId,
						kind: "host",
						role: "host",
						name: "Local host",
						sig: identity.signingPublicJwk,
						kx: identity.kxPublicJwk,
						nx: identity.x25519PublicKeyB64,
						capabilities: [],
						notAfter: null,
						via: "local",
						hostId: identity.hostId,
					}
				: {
						principalId: `prn_${"z".repeat(26)}`,
						kind: "host",
						role: "host",
						name: "Other host",
						sig: otherSigJwk,
						nx: base64UrlEncode(new Uint8Array(32).fill(9)),
						capabilities: [],
						notAfter: null,
						via: "local",
						hostId: hostIdFromSigningKey(otherSigJwk),
					},
		});
		const second = signMembershipEntry(secondDraft, adminSig.privateKey);
		const head = { seq: second.seq, hash: membershipEntryHash(second) };
		return { account, genesisHash, log: [genesis, second] as const, head };
	};

	const threadId = "thr_01J9MANT000000000000000P32";
	await host.call("thread.create", { threadId, title: "Local placement thread" });

	const wrongHost = buildSignedLog(false);
	await expect(
		host.call("host.membership.initialize", {
			account: wrongHost.account,
			genesis_hash: wrongHost.genesisHash,
			log: wrongHost.log,
		}),
	).rejects.toThrow(/does not admit this host/iu);

	const local = buildSignedLog(true);
	const initParams = {
		account: local.account,
		genesis_hash: local.genesisHash,
		log: local.log,
	};
	expect(
		Schema.is(sspMethodTable["host.membership.initialize"].params as Schema.Codec<unknown>)(
			initParams,
		),
	).toBe(true);
	const initResult = await host.call("host.membership.initialize", initParams);
	expect(
		Schema.is(sspMethodTable["host.membership.initialize"].result as Schema.Codec<unknown>)(
			initResult,
		),
	).toBe(true);
	expect(initResult).toEqual({ head: local.head });

	expect(await host.call("host.membership.initialize", initParams)).toEqual({ head: local.head });

	const otherAccount = buildSignedLog(true);
	await expect(
		host.call("host.membership.initialize", {
			account: otherAccount.account,
			genesis_hash: otherAccount.genesisHash,
			log: otherAccount.log,
		}),
	).rejects.toThrow(/already initialized/iu);

	await host.halt();
	await host.restart();
	const entriesAfterRestart = (await host.call("log.entries", { after: 0 })) as {
		head: { seq: number; hash: string };
		entries: { seq: number }[];
	};
	expect(entriesAfterRestart.head).toEqual(local.head);
	expect(entriesAfterRestart.entries.map((entry) => entry.seq)).toEqual([1]);

	const freezeId = Bun.randomUUIDv7();
	const freezeParams = {
		id: freezeId,
		head: local.head,
		entries: [...local.log],
		account: local.account,
	};
	expect(
		Schema.is(sspMethodTable["host.placement.freeze"].params as Schema.Codec<unknown>)(
			freezeParams,
		),
	).toBe(true);
	const frozen = (await host.call("host.placement.freeze", freezeParams)) as {
		rows: { resourceId: string; state: string; hostId: string; epoch: number }[];
	};
	expect(
		Schema.is(sspMethodTable["host.placement.freeze"].result as Schema.Codec<unknown>)(frozen),
	).toBe(true);
	expect(frozen.rows).toContainEqual({
		resourceId: threadId,
		state: "settled",
		hostId: identity.hostId,
		epoch: 1,
	});

	await host.halt();
	await host.restart();
	expect(await host.call("host.placement.freeze", freezeParams)).toEqual(frozen);
	await expect(
		host.call("host.placement.freeze", { ...freezeParams, id: Bun.randomUUIDv7() }),
	).rejects.toThrow(/already active/iu);

	const locator = {
		origin: "https://hub.example.test",
		account: local.account,
	};
	await expect(
		host.call("host.placement.commit", {
			id: freezeId,
			head: local.head,
			entries: [...local.log],
			locator,
			rows: frozen.rows.length + 1,
		}),
	).rejects.toThrow(/does not match frozen placement count/iu);

	const commitParams = {
		id: freezeId,
		head: local.head,
		entries: [...local.log],
		locator,
		rows: frozen.rows.length,
	};
	expect(
		Schema.is(sspMethodTable["host.placement.commit"].params as Schema.Codec<unknown>)(
			commitParams,
		),
	).toBe(true);
	const committed = await host.call("host.placement.commit", commitParams);
	expect(
		Schema.is(sspMethodTable["host.placement.commit"].result as Schema.Codec<unknown>)(committed),
	).toBe(true);
	expect(committed).toEqual({});

	await host.halt();
	await host.restart();
	expect(await host.call("host.placement.commit", commitParams)).toEqual({});
	await expect(
		host.call("host.placement.commit", { ...commitParams, id: Bun.randomUUIDv7() }),
	).rejects.toThrow(/already committed/iu);
}, 180_000);
