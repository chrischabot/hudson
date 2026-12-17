import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeTokenId, type LeaseError } from "@hudson/inference";
import {
	makeCredentialCustodian,
	makeCredentialLessee,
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
import { encodeUlidFromParts } from "@hudson/shared/identity";
import { bunSqliteToSqlExecutor, openSqliteDatabase } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as fc from "fast-check";

const HOST = Schema.decodeSync(HostId)("host_abcdefghijklmnopqrstuvwxyz");
const PROFILE = Schema.decodeSync(InferenceProfileId)("prof_abcdefghijklmnopqrstuvwxyz");
const RECIPIENT = Schema.decodeSync(PrincipalId)("p_abcdefghijklmnopqrst");
const THREAD = Schema.decodeSync(ThreadId)(`thr_${encodeUlidFromParts(1_700_000_000_000, 7n)}`);
const LEASE = Schema.decodeSync(CredentialLeaseId)(
	`cl_${encodeUlidFromParts(1_700_000_000_000, 9n)}`,
);
const KEYS = p256Keygen();
const BINDING = {
	hostId: HOST,
	threadId: THREAD,
	profileId: PROFILE,
	placementEpoch: 1,
	role: "runner",
} as const;

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const tempDatabase = (name: string) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "hudson-lease-tla-")));
	roots.push(root);
	return join(root, name);
};

interface Authority {
	generation: number;
	expiresAtMs: number;
	fenced: boolean;
}

const custodianOn = (path: string, authority: Authority) =>
	Effect.gen(function* () {
		const db = bunSqliteToSqlExecutor(yield* openSqliteDatabase(path, "service"));
		return yield* makeCredentialCustodian({
			db,
			verifyRecipientPlacement: () =>
				Effect.succeed({
					kind: "admitted" as const,
					publicKey: KEYS.jwk,
					revision: "rev-1",
					membershipSeq: 1,
					placementEpoch: 1,
				}),
			credentialSource: {
				getAccessToken: () =>
					Effect.sync(() => {
						const accessToken = `at_lease_gen_${authority.generation}`;
						return {
							accessToken: Redacted.make(accessToken),
							tokenId: computeTokenId(accessToken),
							generation: authority.generation,
							expiresAtMs: authority.expiresAtMs,
						};
					}),
			},
			isProfileAllowed: () => Effect.sync(() => !authority.fenced),
		});
	});

const lesseeOn = (path: string) =>
	Effect.gen(function* () {
		const db = bunSqliteToSqlExecutor(yield* openSqliteDatabase(path, "service"));
		return yield* makeCredentialLessee({
			db,
			leaseId: LEASE,
			custodianHostId: HOST,
			recipientId: RECIPIENT,
			profileId: PROFILE,
			placementEpoch: 1,
			recipientKey: KEYS.privateKey,
			enableBackgroundTasks: false,
		});
	});

const issue = (
	custodian: Effect.Success<ReturnType<typeof makeCredentialCustodian>>,
	requestedTtlMs: number,
) =>
	custodian.issueGrant({
		leaseId: LEASE,
		hostId: HOST,
		recipientId: RECIPIENT,
		profileId: PROFILE,
		threads: [THREAD],
		requestedTtlMs,
	});

const outcome = <A>(effect: Effect.Effect<A, LeaseError>) =>
	effect.pipe(
		Effect.match({
			onFailure: (error) => error.code,
			onSuccess: (value) => (typeof value === "string" ? value : "ok"),
		}),
	);

test("a renewal before the session rotates installs and extends the lease, while an older credential is refused", async () => {
	const authority: Authority = {
		generation: 4,
		expiresAtMs: Date.now() + 6 * 3_600_000,
		fenced: false,
	};
	await Effect.runPromise(
		Effect.gen(function* () {
			const custodian = yield* custodianOn(tempDatabase("custodian.sqlite"), authority);
			const lessee = yield* lesseeOn(tempDatabase("lessee.sqlite"));
			const first = yield* issue(custodian, 15 * 60_000);
			expect(yield* lessee.installGrant(HOST, first)).toBe("ok");
			const firstRemaining = (yield* lessee.state()).remainingMonotonicMs;

			const renewed = yield* issue(custodian, 55 * 60_000);
			expect(renewed.generation).toBe(first.generation + 1);
			expect(yield* lessee.installGrant(HOST, renewed)).toBe("ok");
			const after = yield* lessee.state();
			expect(after.generation).toBe(renewed.generation);
			expect(after.remainingMonotonicMs).toBeGreaterThan(firstRemaining + 30 * 60_000);
			expect((yield* lessee.token({ binding: BINDING })).tokenId).toBe(
				computeTokenId("at_lease_gen_4"),
			);
			expect(yield* outcome(lessee.installGrant(HOST, first))).toBe("generation_stale");

			authority.generation = 3;
			expect(yield* outcome(issue(custodian, 55 * 60_000))).toBe("generation_stale");
			authority.generation = 5;
			const rotated = yield* issue(custodian, 55 * 60_000);
			expect(yield* lessee.installGrant(HOST, rotated)).toBe("ok");
			expect((yield* custodian.getLease(LEASE))?.credentialGeneration).toBe(5);
		}).pipe(Effect.scoped),
	);
});

test("a restarted custodian continues the lease generation and keeps every revocation fence", async () => {
	const authority: Authority = {
		generation: 2,
		expiresAtMs: Date.now() + 3 * 3_600_000,
		fenced: false,
	};
	const path = tempDatabase("custodian.sqlite");
	await Effect.runPromise(
		Effect.gen(function* () {
			const before = yield* Effect.scoped(
				Effect.gen(function* () {
					const custodian = yield* custodianOn(path, authority);
					yield* issue(custodian, 30 * 60_000);
					return yield* issue(custodian, 30 * 60_000);
				}),
			);
			expect(before.generation).toBe(2);

			yield* Effect.scoped(
				Effect.gen(function* () {
					const custodian = yield* custodianOn(path, authority);
					expect((yield* issue(custodian, 30 * 60_000)).generation).toBe(3);
					const notices = yield* custodian.revokeProfile(PROFILE, "signout");
					expect(notices[0]?.leases).toEqual([{ leaseId: LEASE, generation: 3 }]);
					yield* custodian.revokePrincipal(RECIPIENT, 1);
				}),
			);

			yield* Effect.scoped(
				Effect.gen(function* () {
					const custodian = yield* custodianOn(path, authority);
					expect(yield* outcome(issue(custodian, 30 * 60_000))).toBe("revoked");
					const record = yield* custodian.getLease(LEASE);
					expect(record?.generation).toBe(3);
					expect(record?.revokedAtMs).not.toBeNull();
					expect(yield* custodian.revokePrincipal(RECIPIENT, 1)).toEqual([]);
				}),
			);
		}),
	);
});

test("a restarted lessee refuses replayed grants, and a revoked one refuses even grants it never saw", async () => {
	const authority: Authority = {
		generation: 1,
		expiresAtMs: Date.now() + 3 * 3_600_000,
		fenced: false,
	};
	const lesseePath = tempDatabase("lessee.sqlite");
	await Effect.runPromise(
		Effect.gen(function* () {
			const custodian = yield* custodianOn(tempDatabase("custodian.sqlite"), authority);
			const g1 = yield* issue(custodian, 30 * 60_000);
			const g2 = yield* issue(custodian, 30 * 60_000);
			yield* Effect.scoped(
				Effect.gen(function* () {
					const lessee = yield* lesseeOn(lesseePath);
					expect(yield* lessee.installGrant(HOST, g1)).toBe("ok");
					expect(yield* lessee.installGrant(HOST, g2)).toBe("ok");
				}),
			);

			const delayed = yield* Effect.scoped(
				Effect.gen(function* () {
					const lessee = yield* lesseeOn(lesseePath);
					expect((yield* lessee.state()).generation).toBe(2);
					expect(yield* outcome(lessee.installGrant(HOST, g2))).toBe("generation_stale");
					expect(yield* outcome(lessee.installGrant(HOST, g1))).toBe("generation_stale");
					const g3 = yield* issue(custodian, 30 * 60_000);
					expect(yield* lessee.installGrant(HOST, g3)).toBe("ok");
					const g4 = yield* issue(custodian, 30 * 60_000);
					const [notice] = yield* custodian.revokeProfile(PROFILE, "signout");
					if (!notice) throw new Error("expected a lease revocation notice");
					expect(yield* lessee.revoke(HOST, notice)).toBe(true);
					return g4;
				}),
			);

			yield* Effect.scoped(
				Effect.gen(function* () {
					const lessee = yield* lesseeOn(lesseePath);
					const state = yield* lessee.state();
					expect(state.admission).toBe("revoked");
					expect(state.availability).toBe("revoked");
					expect(yield* outcome(lessee.installGrant(HOST, delayed))).toBe("revoked");
					expect(yield* outcome(lessee.installGrant(HOST, g2))).toBe("revoked");
					const served = yield* lessee
						.token({ binding: BINDING })
						.pipe(Effect.match({ onFailure: (error) => error.code, onSuccess: () => "served" }));
					expect(served).toBe("revoked");
				}),
			);
		}).pipe(Effect.scoped),
	);
});

const deliveredLate = <A, E, R>(lateByMs: number, effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const live = yield* Clock.Clock;
		const late: Clock.Clock = {
			monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
			monotonicTimeNanos: live.monotonicTimeNanos,
			sleep: (duration) => live.sleep(duration),
			currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe() + lateByMs,
			currentTimeMillis: Effect.sync(() => live.currentTimeMillisUnsafe() + lateByMs),
			currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe() + BigInt(lateByMs) * 1_000_000n,
			currentTimeNanos: Effect.sync(
				() => live.currentTimeNanosUnsafe() + BigInt(lateByMs) * 1_000_000n,
			),
		};
		return yield* Effect.provideService(effect, Clock.Clock, late);
	});

test("a grant delivered after its issued expiry is refused, and a late one keeps only what is left of its lifetime", async () => {
	const authority: Authority = {
		generation: 1,
		expiresAtMs: Date.now() + 3 * 3_600_000,
		fenced: false,
	};
	await Effect.runPromise(
		Effect.gen(function* () {
			const custodian = yield* custodianOn(tempDatabase("custodian.sqlite"), authority);
			const stale = yield* issue(custodian, 30 * 60_000);
			const fresh = yield* issue(custodian, 30 * 60_000);

			yield* deliveredLate(
				31 * 60_000,
				Effect.gen(function* () {
					const lessee = yield* lesseeOn(tempDatabase("lessee.sqlite"));
					expect(yield* outcome(lessee.installGrant(HOST, stale))).toBe("expired");
					const state = yield* lessee.state();
					expect(state.generation).toBe(0);
					expect(state.remainingMonotonicMs).toBe(0);
				}),
			);

			yield* deliveredLate(
				10 * 60_000,
				Effect.gen(function* () {
					const lessee = yield* lesseeOn(tempDatabase("lessee.sqlite"));
					expect(yield* lessee.installGrant(HOST, fresh)).toBe("ok");
					const remaining = (yield* lessee.state()).remainingMonotonicMs;
					expect(remaining).toBeGreaterThan(19 * 60_000);
					expect(remaining).toBeLessThanOrEqual(20 * 60_000);
				}),
			);
		}).pipe(Effect.scoped),
	);
});

type Step =
	| { readonly kind: "issue"; readonly rotate: boolean }
	| { readonly kind: "deliver"; readonly pick: number }
	| { readonly kind: "restart-lessee" }
	| { readonly kind: "restart-custodian" }
	| { readonly kind: "revoke" };

const step: fc.Arbitrary<Step> = fc.oneof(
	{
		weight: 3,
		arbitrary: fc.boolean().map((rotate) => ({ kind: "issue" as const, rotate })),
	},
	{
		weight: 5,
		arbitrary: fc.nat({ max: 63 }).map((pick) => ({ kind: "deliver" as const, pick })),
	},
	{ weight: 2, arbitrary: fc.constant({ kind: "restart-lessee" as const }) },
	{ weight: 1, arbitrary: fc.constant({ kind: "restart-custodian" as const }) },
	{ weight: 1, arbitrary: fc.constant({ kind: "revoke" as const }) },
);

const openIn = <A, E>(make: Effect.Effect<A, E, Scope.Scope>) =>
	Effect.gen(function* () {
		const scope = yield* Scope.make();
		const value = yield* make.pipe(Scope.provide(scope));
		return { value, scope };
	});

test("across restarts on both sides a lease installs only strictly newer grants and nothing after its revocation", async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(step, { minLength: 4, maxLength: 24 }), async (steps) => {
			const authority: Authority = {
				generation: 1,
				expiresAtMs: Date.now() + 3 * 3_600_000,
				fenced: false,
			};
			const custodianPath = tempDatabase("custodian.sqlite");
			const lesseePath = tempDatabase("lessee.sqlite");
			const sent: SealedLeaseGrant[] = [];
			let installedHigh = 0;
			let revoked = false;
			await Effect.runPromise(
				Effect.gen(function* () {
					let custodian = yield* openIn(custodianOn(custodianPath, authority));
					let lessee = yield* openIn(lesseeOn(lesseePath));
					const closeAll = Effect.suspend(() =>
						Effect.all([
							Scope.close(custodian.scope, Exit.void),
							Scope.close(lessee.scope, Exit.void),
						]),
					);
					yield* Effect.gen(function* () {
						for (const next of steps) {
							if (next.kind === "issue") {
								if (next.rotate) authority.generation += 1;
								const issued = yield* Effect.result(issue(custodian.value, 30 * 60_000));
								if (issued._tag === "Success") {
									expect(revoked).toBe(false);
									expect(issued.success.generation).toBe(sent.length + 1);
									sent.push(issued.success);
								} else {
									expect(revoked).toBe(true);
									expect(issued.failure.code).toBe("revoked");
								}
							} else if (next.kind === "deliver") {
								const grant = sent[next.pick % Math.max(sent.length, 1)];
								if (grant === undefined) continue;
								const result = yield* outcome(lessee.value.installGrant(HOST, grant));
								if (result === "ok") {
									expect(revoked).toBe(false);
									expect(grant.generation).toBeGreaterThan(installedHigh);
									installedHigh = grant.generation;
								} else {
									expect(result).toBe(revoked ? "revoked" : "generation_stale");
									expect(revoked || grant.generation <= installedHigh).toBe(true);
								}
							} else if (next.kind === "restart-lessee") {
								yield* Scope.close(lessee.scope, Exit.void);
								lessee = yield* openIn(lesseeOn(lesseePath));
								const state = yield* lessee.value.state();
								expect(state.generation).toBe(installedHigh);
								expect(state.admission === "revoked").toBe(revoked);
							} else if (next.kind === "restart-custodian") {
								yield* Scope.close(custodian.scope, Exit.void);
								custodian = yield* openIn(custodianOn(custodianPath, authority));
							} else if (!revoked) {
								const notices = yield* custodian.value.revokeProfile(PROFILE, "signout");
								for (const notice of notices) {
									expect(yield* lessee.value.revoke(HOST, notice)).toBe(true);
									revoked = true;
								}
							}
						}
					}).pipe(Effect.ensuring(closeAll));
				}),
			);
		}),
		{ numRuns: 25 },
	);
});
