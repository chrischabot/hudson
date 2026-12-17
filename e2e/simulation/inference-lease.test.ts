import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	computeTokenId,
	LEASE_MAX_TTL_MS,
	LEASE_RENEW_BEFORE_MS,
	LEASE_RENEW_JITTER_MS,
	LeaseError,
	RUNNER_MIN_VALIDITY_MS,
} from "@hudson/inference";
import {
	type CredentialLesseeService,
	type LeaseRevocationNotice,
	makeCredentialCustodian,
	makeCredentialLessee,
	openGrant,
	type SealedLeaseGrant,
} from "@hudson/inference/lease";
import { p256Keygen } from "@hudson/protocol/crypto";
import {
	CredentialLeaseId,
	HostId,
	InferenceProfileId,
	PrincipalId,
	ThreadId,
} from "@hudson/protocol/ids";
import { sspClockSkewMs } from "@hudson/protocol/ssp";
import { encodeUlidFromParts } from "@hudson/shared/identity";
import type { SqlExecutor } from "@hudson/shared/sql";
import { bunSqliteToSqlExecutor, openSqliteDatabase } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type { ClockDomain } from "./kit/clock.ts";
import { HEALTHY_LINK, RpcTimeout, SimNetwork } from "./kit/network.ts";
import type { SimRandom } from "./kit/random.ts";
import {
	assertDeterministic,
	runSimulation,
	type SimInvariant,
	type SimulationSpec,
	soakTimeoutMs,
} from "./kit/runner.ts";
import type { SimWorld } from "./kit/world.ts";

const CUSTODIAN = "custodian";
const RIVAL = "rival";
const HOST = Schema.decodeSync(HostId)("host_abcdefghijklmnopqrstuvwxyz");
const PROFILE = Schema.decodeSync(InferenceProfileId)("prof_abcdefghijklmnopqrstuvwxyz");
const RPC_TIMEOUT_MS = 20_000;
const RENEW_HORIZON_MS = LEASE_RENEW_BEFORE_MS + LEASE_RENEW_JITTER_MS;
const MAX_DRIFT = 0.001;
const SKEW_POLICY_MS = sspClockSkewMs.blockTokenIssuance;
const HEALTHY_MAX_DELAY_MS = 5_000;
const RECOVERY_MS = 120_000;
const UNREACHABLE_AFTER_MS = 90_000;

const ulid = (n: number) => encodeUlidFromParts(1_700_000_000_000, BigInt(n));

interface ProviderToken {
	readonly tokenId: string;
	readonly accessToken: string;
	readonly generation: number;
	readonly trueExpiresAt: number;
}

class SimOAuthProvider {
	readonly byTokenId = new Map<string, ProviderToken>();
	readonly byGeneration = new Map<number, ProviderToken>();
	current: ProviderToken | undefined;
	readonly #sim: SimWorld;
	readonly #random: SimRandom;

	constructor(sim: SimWorld, random: SimRandom) {
		this.#sim = sim;
		this.#random = random;
	}

	refresh(): ProviderToken {
		const generation = (this.current?.generation ?? 0) + 1;
		const accessToken = `at_sim_gen_${generation}`;
		const token: ProviderToken = {
			tokenId: computeTokenId(accessToken),
			accessToken,
			generation,
			trueExpiresAt:
				this.#sim.now() +
				this.#random.weighted([
					[this.#random.between(20, 60), 2],
					[this.#random.between(90, 300), 1],
				] as const) *
					60_000,
		};
		this.current = token;
		this.byTokenId.set(token.tokenId, token);
		this.byGeneration.set(generation, token);
		this.#sim.trace.record("provider.refresh", {
			generation,
			ttlMin: (token.trueExpiresAt - this.#sim.now()) / 60_000,
		});
		return token;
	}

	lend(minValidityMs: number, rejectedTokenId: string | undefined): ProviderToken {
		const current = this.current;
		if (
			!current ||
			current.trueExpiresAt - this.#sim.now() < minValidityMs ||
			(rejectedTokenId !== undefined && rejectedTokenId === current.tokenId)
		) {
			return this.refresh();
		}
		return current;
	}
}

interface Enrolment {
	readonly principal: PrincipalId;
	readonly publicJwk: ReturnType<typeof p256Keygen>["jwk"];
	readonly privateKey: Uint8Array;
	readonly epoch: number;
}

interface LesseeIncarnation {
	readonly n: number;
	readonly name: string;
	readonly leaseId: CredentialLeaseId;
	readonly thread: ThreadId;
	readonly enrolment: Enrolment;
	readonly domain: ClockDomain;
	readonly scope: Scope.Closeable;
	readonly service: CredentialLesseeService;
	readonly startedAt: number;
	revokedApplied: boolean;
	lastServedGeneration: number;
	snapshot?: Effect.Success<ReturnType<CredentialLesseeService["state"]>>;
}

interface CustodianIncarnation {
	readonly n: number;
	readonly domain: ClockDomain;
	readonly scope: Scope.Closeable;
	readonly service: Effect.Success<ReturnType<typeof makeCredentialCustodian>>;
}

interface LeaseWorld {
	readonly sim: SimWorld;
	readonly root: string;
	readonly network: SimNetwork;
	readonly provider: SimOAuthProvider;
	readonly random: SimRandom;
	readonly enrolments: Map<string, Enrolment>;
	readonly lessees: Map<string, LesseeIncarnation>;
	readonly goodSince: Map<string, number | null>;
	readonly violations: string[];
	readonly grantTokens: Map<string, string>;
	readonly grantHistory: Map<string, SealedLeaseGrant[]>;
	readonly custodianRevoked: Set<string>;
	readonly hostRevoked: Set<string>;
	readonly installedHigh: Map<string, number>;
	custodian: CustodianIncarnation;
	rival: LesseeIncarnation;
	fenced: boolean;
	nextLease: number;
	nextIncarnation: number;
}

const RECIPIENTS = [
	{ name: "runner-a", principal: Schema.decodeSync(PrincipalId)("p_abcdefghijklmnopqrst") },
	{ name: "runner-b", principal: Schema.decodeSync(PrincipalId)("p_bcdefghijklmnopqrstu") },
] as const;

function linkIsGood(world: LeaseWorld, name: string): boolean {
	for (const [from, to] of [
		[name, CUSTODIAN],
		[CUSTODIAN, name],
	] as const) {
		const faults = world.network.faults(from, to);
		if (faults.partitioned || faults.drop > 0 || faults.maxDelayMs > HEALTHY_MAX_DELAY_MS)
			return false;
	}
	return true;
}

function clockWithinPolicy(world: LeaseWorld, lessee: LesseeIncarnation): boolean {
	const skew =
		lessee.domain.currentTimeMillisUnsafe() - world.custodian.domain.currentTimeMillisUnsafe();
	return Math.abs(skew) <= SKEW_POLICY_MS;
}

function refreshGoodness(world: LeaseWorld): void {
	const now = world.sim.now();
	for (const recipient of RECIPIENTS) {
		const lessee = world.lessees.get(recipient.name);
		const good =
			!world.fenced &&
			lessee !== undefined &&
			!lessee.revokedApplied &&
			linkIsGood(world, recipient.name) &&
			clockWithinPolicy(world, lessee);
		const since = world.goodSince.get(recipient.name) ?? null;
		if (!good) world.goodSince.set(recipient.name, null);
		else if (since === null) world.goodSince.set(recipient.name, now);
	}
}

function resetGoodness(world: LeaseWorld, name?: string): void {
	for (const recipient of RECIPIENTS) {
		if (name === undefined || recipient.name === name) world.goodSince.set(recipient.name, null);
	}
	refreshGoodness(world);
}

const grantKey = (leaseId: string, generation: number) => `${leaseId}#${generation}`;
const hostLeaseKey = (name: string, leaseId: string) => `${name}/${leaseId}`;

async function openHostDb(
	world: LeaseWorld,
	file: string,
	scope: Scope.Closeable,
	domain: ClockDomain,
): Promise<SqlExecutor> {
	const connection = await world.sim.run(
		openSqliteDatabase(join(world.root, file), "service").pipe(Scope.provide(scope)),
		domain,
	);
	return bunSqliteToSqlExecutor(connection);
}

function unresolved<A>(): Promise<A> {
	return new Promise<A>(() => undefined);
}

type CustodianReply =
	| { readonly kind: "granted"; readonly grant: SealedLeaseGrant }
	| { readonly kind: "refused"; readonly code: LeaseError["code"]; readonly message: string };

async function custodianIssue(
	world: LeaseWorld,
	asked: {
		readonly leaseId: CredentialLeaseId;
		readonly principal: PrincipalId;
		readonly thread: ThreadId;
	},
	rejectedTokenId: string | undefined,
): Promise<CustodianReply> {
	const incarnation = world.custodian;
	const exit = await Effect.runPromiseWith(world.sim.context(incarnation.domain))(
		Effect.exit(
			incarnation.service.issueGrant({
				leaseId: asked.leaseId,
				hostId: HOST,
				recipientId: asked.principal,
				profileId: PROFILE,
				threads: [asked.thread],
				minValidityMs: RENEW_HORIZON_MS,
				requestedTtlMs: LEASE_MAX_TTL_MS - 5_000,
				...(rejectedTokenId !== undefined ? { rejectedTokenId } : {}),
			}),
		),
	);
	if (!incarnation.domain.alive) return unresolved();
	if (Exit.isSuccess(exit)) {
		if (world.fenced)
			world.violations.push(
				`custodian issued generation ${exit.value.generation} for ${asked.leaseId} while the profile was fenced`,
			);
		if (world.custodianRevoked.has(asked.leaseId))
			world.violations.push(
				`custodian#${incarnation.n} issued generation ${exit.value.generation} for ${asked.leaseId} after revoking it`,
			);
		const enrolment = world.enrolments.get(asked.principal) as Enrolment;
		const opened = await Effect.runPromiseWith(world.sim.context(incarnation.domain))(
			openGrant(
				{
					leaseId: asked.leaseId,
					hostId: HOST,
					recipientId: asked.principal,
					profileId: PROFILE,
				},
				enrolment.privateKey,
				exit.value,
			),
		);
		world.grantTokens.set(grantKey(asked.leaseId, exit.value.generation), opened.tokenId);
		const history = world.grantHistory.get(asked.leaseId) ?? [];
		history.push(exit.value);
		world.grantHistory.set(asked.leaseId, history);
		world.sim.trace.record("custodian.grant", {
			lease: asked.leaseId.slice(-6),
			generation: exit.value.generation,
			credential: world.provider.byTokenId.get(opened.tokenId)?.generation,
			expiresInS: exit.value.aad.expiresInS,
		});
		return { kind: "granted", grant: exit.value };
	}
	const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
	const error = failure?._tag === "Fail" ? failure.error : undefined;
	if (!(error instanceof LeaseError)) throw new Error(`custodian died: ${String(exit.cause)}`);
	world.sim.trace.record("custodian.refuse", {
		lease: asked.leaseId.slice(-6),
		code: error.code,
		message: error.message,
	});
	return { kind: "refused", code: error.code, message: error.message };
}

function requestRenewalPort(world: LeaseWorld, holder: () => LesseeIncarnation) {
	return (request: { readonly reason: string; readonly rejectedTokenId?: string }) =>
		Effect.callback<SealedLeaseGrant | null, LeaseError>((resume) => {
			const lessee = holder();
			let live = true;
			world.network
				.rpc(
					lessee.name,
					CUSTODIAN,
					() =>
						custodianIssue(
							world,
							{
								leaseId: lessee.leaseId,
								principal: lessee.enrolment.principal,
								thread: lessee.thread,
							},
							request.rejectedTokenId,
						),
					{
						timeoutMs: RPC_TIMEOUT_MS,
					},
				)
				.then(
					(reply) => {
						if (!live || !lessee.domain.alive) return;
						if (reply.kind === "granted") resume(Effect.succeed(reply.grant));
						else resume(Effect.fail(new LeaseError({ code: reply.code, message: reply.message })));
					},
					(error: unknown) => {
						if (!live || !lessee.domain.alive) return;
						if (error instanceof RpcTimeout) resume(Effect.succeed(null));
						else resume(Effect.die(error));
					},
				);
			return Effect.sync(() => {
				live = false;
			});
		});
}

function newEnrolment(principal: PrincipalId, epoch: number): Enrolment {
	const keys = p256Keygen();
	return { principal, publicJwk: keys.jwk, privateKey: keys.privateKey, epoch };
}

function skewedDomain(world: LeaseWorld, random: SimRandom, label: string): ClockDomain {
	return world.sim.clock.domain({
		label,
		offsetMs: random.between(-SKEW_POLICY_MS / 2, SKEW_POLICY_MS / 2),
		rate: 1 + (random.float() * 2 - 1) * MAX_DRIFT,
	});
}

async function bootLessee(
	world: LeaseWorld,
	name: string,
	enrolment: Enrolment,
	leaseId: CredentialLeaseId,
	thread: ThreadId,
	random: SimRandom,
): Promise<LesseeIncarnation> {
	const domain = skewedDomain(world, random, `${name}#${world.nextIncarnation}`);
	const scope = await world.sim.run(Scope.make(), domain);
	const db = await openHostDb(world, `${name}.sqlite`, scope, domain);
	const box: { current?: LesseeIncarnation } = {};
	const service = await world.sim.run(
		makeCredentialLessee({
			db,
			leaseId,
			custodianHostId: HOST,
			recipientId: enrolment.principal,
			profileId: PROFILE,
			placementEpoch: enrolment.epoch,
			recipientKey: enrolment.privateKey,
			jitterSeed: random.between(1, 2 ** 30),
			requestRenewal: requestRenewalPort(world, () => box.current as LesseeIncarnation),
			onAvailabilityChange: (state) =>
				Effect.sync(() => world.sim.trace.record("lessee.availability", { name, state })),
			onGrantInstalled: (info) =>
				Effect.sync(() => {
					const key = hostLeaseKey(name, leaseId);
					const high = world.installedHigh.get(key) ?? 0;
					if (world.hostRevoked.has(key))
						world.violations.push(
							`${name} installed generation ${info.generation} of revoked ${leaseId}`,
						);
					if (info.generation <= high)
						world.violations.push(
							`${name} installed generation ${info.generation} of ${leaseId} after generation ${high}`,
						);
					world.installedHigh.set(key, Math.max(high, info.generation));
					world.sim.trace.record("lessee.installed", { name, generation: info.generation });
				}),
		}).pipe(Scope.provide(scope)),
		domain,
	);
	const incarnation: LesseeIncarnation = {
		n: world.nextIncarnation++,
		name,
		leaseId,
		thread,
		enrolment,
		domain,
		scope,
		service,
		startedAt: world.sim.now(),
		revokedApplied: false,
		lastServedGeneration: 0,
	};
	box.current = incarnation;
	const booted = await world.sim.run(service.state(), domain);
	if (booted.admission === "revoked") incarnation.revokedApplied = true;
	world.sim.trace.record("lessee.boot", {
		name,
		n: incarnation.n,
		lease: leaseId.slice(-6),
		epoch: enrolment.epoch,
		recovered: `${booted.admission}:g${booted.generation}`,
	});
	return incarnation;
}

async function stopLessee(world: LeaseWorld, lessee: LesseeIncarnation): Promise<void> {
	lessee.domain.kill();
	await world.sim.run(Scope.close(lessee.scope, Exit.void), lessee.domain);
}

async function bootCustodian(
	world: LeaseWorld,
	random: SimRandom,
	n: number,
): Promise<CustodianIncarnation> {
	const domain = skewedDomain(world, random, `custodian#${n}`);
	const scope = await world.sim.run(Scope.make(), domain);
	const db = await openHostDb(world, "custodian.sqlite", scope, domain);
	const service = await world.sim.run(
		makeCredentialCustodian({
			db,
			verifyRecipientPlacement: ({ recipientId }) =>
				Effect.sync(() => {
					const enrolment = world.enrolments.get(recipientId);
					if (!enrolment) return { kind: "denied" as const, code: "unauthorized" as const };
					return {
						kind: "admitted" as const,
						publicKey: enrolment.publicJwk,
						revision: `rev-${enrolment.epoch}`,
						membershipSeq: enrolment.epoch,
						placementEpoch: enrolment.epoch,
					};
				}),
			credentialSource: {
				getAccessToken: ({ minValidityMs, rejectedTokenId }) =>
					Effect.sync(() => {
						const token = world.provider.lend(minValidityMs, rejectedTokenId);
						return {
							accessToken: Redacted.make(token.accessToken),
							tokenId: token.tokenId,
							generation: token.generation,
							expiresAtMs:
								domain.currentTimeMillisUnsafe() + (token.trueExpiresAt - world.sim.now()),
						};
					}),
			},
			isProfileAllowed: () => Effect.sync(() => !world.fenced),
			onRevocationNotice: (notice) => Effect.sync(() => broadcastRevocation(world, notice)),
		}),
		domain,
	);
	world.sim.trace.record("custodian.boot", { n });
	return { n, domain, scope, service };
}

function broadcastRevocation(world: LeaseWorld, notice: LeaseRevocationNotice): void {
	for (const lease of notice.leases ?? []) world.custodianRevoked.add(lease.leaseId);
	for (const target of [...world.lessees.values(), world.rival]) {
		const outcome = world.network.send(CUSTODIAN, target.name, () => {
			if (!target.domain.alive) return;
			Effect.runPromiseWith(world.sim.context(target.domain))(
				Effect.exit(target.service.revoke(HOST, notice)),
			).then((exit) => {
				const applied = Exit.isSuccess(exit) && exit.value;
				world.sim.trace.record("lessee.revoke", { name: target.name, n: target.n, applied });
				if (Exit.isFailure(exit))
					world.violations.push(
						`${target.name} failed to fence a revocation: ${String(exit.cause)}`,
					);
				if (applied) {
					target.revokedApplied = true;
					world.hostRevoked.add(hostLeaseKey(target.name, target.leaseId));
				}
			});
		});
		world.sim.trace.record("revocation.notice", { to: target.name, outcome: outcome.outcome });
	}
}

async function callToken(
	world: LeaseWorld,
	lessee: LesseeIncarnation,
	random: SimRandom,
): Promise<void> {
	const challenge =
		lessee.snapshot?.tokenId && random.chance(0.1) ? lessee.snapshot.tokenId : undefined;
	const wasRevoked = lessee.revokedApplied;
	const exit = await world.sim.exit(
		lessee.service.token({
			binding: {
				hostId: HOST,
				threadId: lessee.thread,
				profileId: PROFILE,
				placementEpoch: lessee.enrolment.epoch,
				role: "runner",
			},
			...(challenge ? { rejectedTokenId: challenge } : {}),
		}),
		lessee.domain,
	);
	if (Exit.isFailure(exit)) {
		const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
		world.sim.trace.record("token", {
			name: lessee.name,
			n: lessee.n,
			challenge: challenge !== undefined,
			error: failure?._tag === "Fail" ? failure.error.code : "defect",
		});
		if (failure?._tag !== "Fail")
			world.violations.push(`${lessee.name} token() died: ${String(exit.cause)}`);
		return;
	}
	const grant = exit.value;
	const token = world.provider.byTokenId.get(grant.tokenId);
	world.sim.trace.record("token", {
		name: lessee.name,
		n: lessee.n,
		generation: grant.generation,
		challenge: challenge !== undefined,
	});
	if (lessee.name === RIVAL) {
		world.violations.push(
			`an impersonating rival was served generation ${grant.generation} for ${lessee.leaseId}`,
		);
		return;
	}
	if (!token) {
		world.violations.push(
			`${lessee.name} served a token the provider never issued (${grant.tokenId})`,
		);
		return;
	}
	const trueRemaining = token.trueExpiresAt - world.sim.now();
	const floor = RUNNER_MIN_VALIDITY_MS - RPC_TIMEOUT_MS - 2 * MAX_DRIFT * LEASE_MAX_TTL_MS;
	if (trueRemaining < floor) {
		world.violations.push(
			`${lessee.name} served generation ${grant.generation} with only ${trueRemaining}ms of true validity left (floor ${floor}ms)`,
		);
	}
	if (grant.expiresAtMs - lessee.domain.currentTimeMillisUnsafe() < RUNNER_MIN_VALIDITY_MS) {
		world.violations.push(
			`${lessee.name} served a grant claiming less than the 60s minimum validity`,
		);
	}
	if (grant.generation < lessee.lastServedGeneration) {
		world.violations.push(
			`${lessee.name} served generation ${grant.generation} after ${lessee.lastServedGeneration}`,
		);
	}
	if (
		wasRevoked ||
		lessee.revokedApplied ||
		world.hostRevoked.has(hostLeaseKey(lessee.name, lessee.leaseId))
	) {
		world.violations.push(
			`${lessee.name} served generation ${grant.generation} after applying a revocation`,
		);
	}
	lessee.lastServedGeneration = Math.max(lessee.lastServedGeneration, grant.generation);
}

function replayableGrants(world: LeaseWorld, lessee: LesseeIncarnation): SealedLeaseGrant[] {
	const key = hostLeaseKey(lessee.name, lessee.leaseId);
	const high = world.installedHigh.get(key) ?? 0;
	const revoked = world.hostRevoked.has(key);
	return (world.grantHistory.get(lessee.leaseId) ?? []).filter(
		(grant) => revoked || grant.generation <= high,
	);
}

function activeLessees(world: LeaseWorld): LesseeIncarnation[] {
	return RECIPIENTS.map((recipient) => world.lessees.get(recipient.name)).filter(
		(lessee): lessee is LesseeIncarnation => lessee !== undefined,
	);
}

const actions: SimulationSpec<LeaseWorld>["actions"] = [
	{
		name: "advance",
		weight: 30,
		run: async (world, random) => {
			const ms = random.weighted([
				[random.between(1_000, 60_000), 3],
				[random.between(60_000, 20 * 60_000), 3],
				[random.between(20 * 60_000, 90 * 60_000), 1],
			] as const);
			world.sim.trace.record("advance", { ms });
			await world.sim.advance(ms);
		},
	},
	{
		name: "token",
		weight: 16,
		run: async (world, random) => {
			await callToken(world, random.pick(activeLessees(world)), random);
		},
	},
	{
		name: "link-faults",
		weight: 7,
		run: async (world, random) => {
			const name = random.pick(RECIPIENTS).name;
			const faults = {
				drop: random.pick([0, 0, 0.2, 0.5, 0.9]),
				duplicate: random.pick([0, 0.2]),
				minDelayMs: 1,
				maxDelayMs: random.pick([25, 2_000, 15_000, 40_000]),
			};
			world.network.setBoth(name, CUSTODIAN, faults);
			world.sim.trace.record("link.faults", { name, ...faults });
			refreshGoodness(world);
		},
	},
	{
		name: "partition",
		weight: 4,
		run: async (world, random) => {
			const name = random.pick(RECIPIENTS).name;
			world.network.partition(name, CUSTODIAN);
			world.sim.trace.record("partition", { name });
			refreshGoodness(world);
		},
	},
	{
		name: "heal",
		weight: 7,
		run: async (world) => {
			world.network.heal();
			world.sim.trace.record("heal");
			refreshGoodness(world);
		},
	},
	{
		name: "wall-step",
		weight: 4,
		run: async (world, random) => {
			const lessee = random.pick(activeLessees(world));
			const delta = random.pick([-1, 1]) * random.between(1_000, 3_600_000);
			lessee.domain.stepWall(delta);
			world.sim.trace.record("wall.step", { name: lessee.name, delta });
		},
	},
	{
		name: "custodian-crash",
		weight: 2,
		run: async (world, random) => {
			const old = world.custodian;
			old.domain.kill();
			await world.sim.run(Scope.close(old.scope, Exit.void), old.domain);
			world.sim.trace.record("custodian.crash", { n: old.n });
			world.custodian = await bootCustodian(world, random, old.n + 1);
			resetGoodness(world);
		},
	},
	{
		name: "lessee-restart",
		weight: 2,
		run: async (world, random) => {
			const old = random.pick(activeLessees(world));
			await stopLessee(world, old);
			const next = await bootLessee(
				world,
				old.name,
				old.enrolment,
				old.leaseId,
				old.thread,
				random,
			);
			if (world.hostRevoked.has(hostLeaseKey(old.name, old.leaseId)) && !next.revokedApplied)
				world.violations.push(
					`${old.name} forgot the revocation of ${old.leaseId} across a restart`,
				);
			world.lessees.set(old.name, next);
			resetGoodness(world, old.name);
			await callToken(world, next, random);
		},
	},
	{
		name: "replay-grant",
		weight: (world) =>
			activeLessees(world).some((lessee) => replayableGrants(world, lessee).length > 0) ? 3 : 0,
		run: async (world, random) => {
			const candidates = activeLessees(world).filter(
				(lessee) => replayableGrants(world, lessee).length > 0,
			);
			const lessee = random.pick(candidates);
			const grant = random.pick(replayableGrants(world, lessee));
			const key = hostLeaseKey(lessee.name, lessee.leaseId);
			const high = world.installedHigh.get(key) ?? 0;
			const revoked = world.hostRevoked.has(key);
			const exit = await world.sim.exit(lessee.service.installGrant(HOST, grant), lessee.domain);
			const failure = Exit.isFailure(exit)
				? exit.cause.reasons.find((reason) => reason._tag === "Fail")
				: undefined;
			world.sim.trace.record("replay", {
				name: lessee.name,
				generation: grant.generation,
				high,
				revoked,
				outcome: Exit.isSuccess(exit)
					? exit.value
					: failure?._tag === "Fail"
						? failure.error.code
						: "defect",
			});
			if (Exit.isSuccess(exit) && (revoked || grant.generation <= high))
				world.violations.push(
					`${lessee.name} reinstalled replayed generation ${grant.generation} of ${lessee.leaseId} (high ${high}, revoked ${revoked})`,
				);
		},
	},
	{
		name: "rival-attempt",
		weight: 2,
		run: async (world, random) => {
			await callToken(world, world.rival, random);
		},
	},
	{
		name: "revoke-profile",
		weight: (world) => (world.fenced ? 0 : 1),
		run: async (world) => {
			world.fenced = true;
			const notices = await world.sim.run(
				world.custodian.service.revokeProfile(PROFILE, "signout"),
				world.custodian.domain,
			);
			world.sim.trace.record("revoke.profile", { notices: notices.length });
			refreshGoodness(world);
		},
	},
	{
		name: "re-enrol",
		weight: (world) => (world.fenced ? 3 : 0),
		run: async (world, random) => {
			await reEnrol(world, random);
		},
	},
];

function newLeaseId(world: LeaseWorld): CredentialLeaseId {
	return Schema.decodeSync(CredentialLeaseId)(`cl_${ulid(1_000 + world.nextLease++)}`);
}

async function reEnrol(world: LeaseWorld, random: SimRandom): Promise<void> {
	world.fenced = false;
	world.sim.trace.record("re-enrol");
	for (const recipient of RECIPIENTS) {
		const old = world.lessees.get(recipient.name) as LesseeIncarnation;
		await stopLessee(world, old);
		const next = await bootLessee(
			world,
			recipient.name,
			old.enrolment,
			newLeaseId(world),
			old.thread,
			random,
		);
		world.lessees.set(recipient.name, next);
	}
	await stopLessee(world, world.rival);
	const a = world.lessees.get(RECIPIENTS[0].name) as LesseeIncarnation;
	world.rival = await bootLessee(
		world,
		RIVAL,
		{ ...a.enrolment, privateKey: p256Keygen().privateKey },
		a.leaseId,
		a.thread,
		random,
	);
	resetGoodness(world);
	for (const lessee of activeLessees(world)) await callToken(world, lessee, random);
}

const invariants: readonly SimInvariant<LeaseWorld>[] = [
	{
		name: "every served token is genuine, unexpired in true time, monotonic and never follows a revocation",
		check: (world) => world.violations[0],
	},
	{
		name: "a lessee on a healthy link renews before its token expires",
		check: (world) => {
			const now = world.sim.now();
			for (const lessee of activeLessees(world)) {
				const since = world.goodSince.get(lessee.name);
				if (since === null || since === undefined) continue;
				if (now - Math.max(since, lessee.startedAt) < RECOVERY_MS) continue;
				const tokenId = lessee.snapshot?.tokenId ?? null;
				const token = tokenId === null ? undefined : world.provider.byTokenId.get(tokenId);
				const remaining = token ? token.trueExpiresAt - now : 0;
				if (remaining < RUNNER_MIN_VALIDITY_MS) {
					return `${lessee.name} has been on a healthy link for ${Math.round((now - since) / 1000)}s but holds ${token ? `generation ${token.generation} with ${remaining}ms left` : "no token"} (availability=${lessee.snapshot?.availability})`;
				}
			}
			return undefined;
		},
	},
	{
		name: "a lessee on a healthy link keeps a lease it can serve from",
		check: (world) => {
			const now = world.sim.now();
			for (const lessee of activeLessees(world)) {
				const since = world.goodSince.get(lessee.name);
				if (since === null || since === undefined) continue;
				if (now - Math.max(since, lessee.startedAt) < RECOVERY_MS) continue;
				const remaining = lessee.snapshot?.remainingMonotonicMs ?? 0;
				if (remaining < RUNNER_MIN_VALIDITY_MS) {
					return `${lessee.name} has been on a healthy link for ${Math.round((now - since) / 1000)}s but its lease has ${remaining}ms left at generation ${lessee.snapshot?.generation}`;
				}
			}
			return undefined;
		},
	},
	{
		name: "a lessee whose token expired reports the authority unreachable instead of available",
		check: (world) => {
			const now = world.sim.now();
			for (const lessee of activeLessees(world)) {
				const snapshot = lessee.snapshot;
				if (!snapshot || snapshot.generation === 0 || snapshot.admission === "revoked") continue;
				const tokenId = world.grantTokens.get(grantKey(lessee.leaseId, snapshot.generation));
				const token = tokenId === undefined ? undefined : world.provider.byTokenId.get(tokenId);
				if (!token)
					return `${lessee.name} installed generation ${snapshot.generation} that the custodian never granted`;
				const expiredSince = Math.max(token.trueExpiresAt, lessee.startedAt);
				if (now - expiredSince > UNREACHABLE_AFTER_MS && snapshot.availability === "available") {
					return `${lessee.name} still reports available ${Math.round((now - expiredSince) / 1000)}s after generation ${token.generation} expired`;
				}
			}
			return undefined;
		},
	},
	{
		name: "an impersonating rival never installs a grant",
		check: (world) => {
			const snapshot = world.rival.snapshot;
			if (snapshot && snapshot.generation > 0)
				return `rival installed generation ${snapshot.generation}`;
			return undefined;
		},
	},
];

const finalInvariants: readonly SimInvariant<LeaseWorld>[] = [
	{
		name: "after healing every lessee holds a valid token",
		check: (world) => {
			const now = world.sim.now();
			for (const lessee of activeLessees(world)) {
				const token = lessee.snapshot?.tokenId
					? world.provider.byTokenId.get(lessee.snapshot.tokenId)
					: undefined;
				if (!token || token.trueExpiresAt - now < RUNNER_MIN_VALIDITY_MS) {
					return `${lessee.name} has no valid token after healing (availability=${lessee.snapshot?.availability}, admission=${lessee.snapshot?.admission})`;
				}
				if (lessee.snapshot?.availability !== "available") {
					return `${lessee.name} reports ${lessee.snapshot?.availability} after healing`;
				}
			}
			return undefined;
		},
	},
];

const spec: SimulationSpec<LeaseWorld> = {
	name: "inference lease renewal under skew, drift, dropped renewals, replays and restarts",
	file: import.meta.path,
	defaultRuns: 5,
	pinnedSeeds: [
		0x1a62_3df0_0239_47b0n,
		0x1865_44c4_77bc_d674n,
		0x5e2c_0b37_d6ad_7d06n,
		0xb6ba_c52a_61e2_c51dn,
		0x4e4a_fda7_dd70_b525n,
	],
	steps: (random) => random.between(60, 110),
	simOf: (world) => world.sim,
	setup: async (sim) => {
		const random = sim.random.fork("lease");
		const world = {
			sim,
			root: realpathSync(mkdtempSync(join(tmpdir(), "hudson-sim-lease-"))),
			random,
			network: new SimNetwork(sim, random.fork("network")),
			provider: new SimOAuthProvider(sim, random.fork("provider")),
			enrolments: new Map(),
			lessees: new Map(),
			goodSince: new Map(),
			violations: [],
			grantTokens: new Map(),
			grantHistory: new Map(),
			custodianRevoked: new Set(),
			hostRevoked: new Set(),
			installedHigh: new Map(),
			fenced: false,
			nextLease: 0,
			nextIncarnation: 1,
		} as unknown as LeaseWorld;
		world.network.setDefaults(HEALTHY_LINK);
		world.custodian = await bootCustodian(world, random.fork("custodian"), 1);
		for (const [index, recipient] of RECIPIENTS.entries()) {
			const enrolment = newEnrolment(recipient.principal, 1);
			world.enrolments.set(recipient.principal, enrolment);
			const thread = Schema.decodeSync(ThreadId)(`thr_${ulid(10 + index)}`);
			world.lessees.set(
				recipient.name,
				await bootLessee(world, recipient.name, enrolment, newLeaseId(world), thread, random),
			);
		}
		const a = world.lessees.get(RECIPIENTS[0].name) as LesseeIncarnation;
		world.rival = await bootLessee(
			world,
			RIVAL,
			{ ...a.enrolment, privateKey: p256Keygen().privateKey },
			a.leaseId,
			a.thread,
			random,
		);
		resetGoodness(world);
		for (const lessee of activeLessees(world)) await callToken(world, lessee, random);
		return world;
	},
	actions,
	observe: async (world) => {
		for (const lessee of [...activeLessees(world), world.rival]) {
			const state = await world.sim.run(lessee.service.state(), lessee.domain);
			lessee.snapshot = state;
			if (state.admission === "revoked") {
				lessee.revokedApplied = true;
				world.hostRevoked.add(hostLeaseKey(lessee.name, lessee.leaseId));
			}
		}
		refreshGoodness(world);
		world.sim.trace.record("lessees", {
			states: [...activeLessees(world), world.rival].map(
				(lessee) =>
					`${lessee.name}#${lessee.n}:${lessee.snapshot?.admission}:${lessee.snapshot?.availability}:g${lessee.snapshot?.generation}`,
			),
		});
	},
	invariants,
	finale: async (world) => {
		world.network.heal();
		for (const lessee of activeLessees(world)) {
			const skew =
				lessee.domain.currentTimeMillisUnsafe() - world.custodian.domain.currentTimeMillisUnsafe();
			if (Math.abs(skew) <= SKEW_POLICY_MS / 2) continue;
			lessee.domain.stepWall(-skew);
			world.sim.trace.record("wall.sync", { name: lessee.name, delta: -skew });
		}
		if (world.fenced) await reEnrol(world, world.random.fork("finale"));
		refreshGoodness(world);
		for (const lessee of activeLessees(world)) {
			if (lessee.revokedApplied) {
				const next = await bootLessee(
					world,
					lessee.name,
					lessee.enrolment,
					newLeaseId(world),
					lessee.thread,
					world.random.fork(`finale-${lessee.name}`),
				);
				await stopLessee(world, lessee);
				world.lessees.set(lessee.name, next);
				await callToken(world, next, world.random.fork(`finale-token-${lessee.name}`));
			}
		}
		resetGoodness(world);
		await world.sim.advance(RECOVERY_MS + LEASE_MAX_TTL_MS);
	},
	finalInvariants,
	teardown: async (world) => {
		for (const lessee of [...activeLessees(world), world.rival])
			await stopLessee(world, lessee).catch(() => undefined);
		world.custodian.domain.kill();
		await world.sim
			.run(Scope.close(world.custodian.scope, Exit.void), world.custodian.domain)
			.catch(() => undefined);
		rmSync(world.root, { recursive: true, force: true });
	},
};

test(
	"leases renew before expiry on healthy links, expire cleanly otherwise, and never outlive a delivered revocation",
	async () => {
		const runs = await runSimulation(spec);
		expect(runs.length).toBeGreaterThan(0);
	},
	soakTimeoutMs(spec.defaultRuns, 12_000),
);

test("one seed fully determines the lease simulation trace", async () => {
	const digest = await assertDeterministic(spec, 0x5eed_1ea5_0000_0001n);
	expect(digest).toMatch(/^[0-9a-f]{64}$/u);
}, 60_000);
