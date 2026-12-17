import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { InteractionId, PreauthorisationId } from "@hudson/protocol/ids";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";
import {
	computeActionDigest,
	derivePolicyEffectKey,
	type HeldCall,
	type HeldConfirmCard,
	HeldError,
	type HeldRecord,
	makePolicyHeldService,
	type PolicyHeldService,
	type Preauthorisation,
	renderCancelledHoldResult,
	renderPolicyResult,
} from "../src/index.ts";

const THREAD = "thr_01J9MANT000000000000000001";
const START = Date.parse("2026-06-01T00:00:00.000Z");
const UNKNOWN = "int_01J9MANT000000000000000999" as InteractionId;
const CALLS = 3;
const HELD_DEFAULT_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

type HeldResolveOutcome = Effect.Success<ReturnType<PolicyHeldService["answer"]>>;

type Decision = "allow_once" | "allow_always" | "deny";
type Mode = Decision | "expire" | "cancel";
type Resolution =
	| { readonly kind: "approval"; readonly decision: Decision; readonly note?: string }
	| { readonly kind: "cancel"; readonly note?: string }
	| null;

interface ModelHold {
	readonly id: InteractionId;
	readonly call: number;
	readonly preauth: boolean;
	readonly expiresMs: number;
	status: HeldRecord["status"];
	revision: number;
	answerId?: string;
	resolvedBy?: string;
	resolvedVia?: string;
	resolution: Resolution;
	delivered: boolean;
}

type Op =
	| { readonly kind: "create"; readonly call: number; readonly ttl: number | undefined }
	| {
			readonly kind: "answer";
			readonly call: number;
			readonly revDelta: number;
			readonly request: string;
			readonly decision: string;
			readonly note: string | undefined;
			readonly actor: { readonly by: string; readonly via: string };
	  }
	| { readonly kind: "expire"; readonly call: number; readonly revDelta: number | undefined }
	| { readonly kind: "cancel"; readonly call: number; readonly reason: string | undefined }
	| { readonly kind: "tick"; readonly ms: number }
	| { readonly kind: "expireDue" }
	| { readonly kind: "deliver"; readonly call: number; readonly revDelta: number }
	| { readonly kind: "unknown" };

const callIndex = fc.integer({ min: 0, max: CALLS - 1 });
const openingArb: fc.Arbitrary<readonly Op[]> = fc
	.tuple(...[0, 1, 2].map(() => fc.option(fc.constantFrom(5, 20, 60), { nil: undefined })))
	.map((ttls) => ttls.map((ttl, call) => ({ kind: "create" as const, call, ttl })));
const opArb: fc.Arbitrary<Op> = fc.oneof(
	{
		weight: 1,
		arbitrary: fc.record({
			kind: fc.constant("create" as const),
			call: callIndex,
			ttl: fc.option(fc.constantFrom(0, 5, 20, 60), { nil: undefined }),
		}),
	},
	{
		weight: 7,
		arbitrary: fc.record({
			kind: fc.constant("answer" as const),
			call: callIndex,
			revDelta: fc.constantFrom(0, 0, 0, -1, 1),
			request: fc.constantFrom("req-a", "req-b", " "),
			decision: fc.constantFrom("allow_once", "allow_always", "deny", "maybe"),
			note: fc.option(fc.constantFrom("ok", "no thanks"), { nil: undefined }),
			actor: fc.constantFrom(
				{ by: "owner", via: "app" },
				{ by: "owner", via: "app" },
				{ by: "owner", via: "chat" },
				{ by: "", via: "app" },
				{ by: "owner", via: " " },
			),
		}),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			kind: fc.constant("expire" as const),
			call: callIndex,
			revDelta: fc.option(fc.constantFrom(0, -1), { nil: undefined }),
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({
			kind: fc.constant("cancel" as const),
			call: callIndex,
			reason: fc.option(fc.constantFrom("superseded"), { nil: undefined }),
		}),
	},
	{
		weight: 3,
		arbitrary: fc.record({
			kind: fc.constant("tick" as const),
			ms: fc.integer({ min: 0, max: 30 }),
		}),
	},
	{ weight: 1, arbitrary: fc.constant({ kind: "expireDue" as const }) },
	{
		weight: 2,
		arbitrary: fc.record({
			kind: fc.constant("deliver" as const),
			call: callIndex,
			revDelta: fc.constantFrom(0, 0, -1),
		}),
	},
	{ weight: 1, arbitrary: fc.constant({ kind: "unknown" as const }) },
);

function heldCall(index: number): HeldCall {
	const args = { path: `/w/file-${index}` };
	const digest = computeActionDigest("delete_file", args, {
		thread: THREAD,
		conversation: "1",
		agent: "agent_main",
	}).digest;
	return {
		thread: THREAD,
		agent: "agent_main",
		tool: "delete_file",
		args,
		normalised: args,
		digest,
		effectKey: derivePolicyEffectKey(THREAD, String(index + 1), digest),
		replay: "unrepeatable",
		callId: `call-${index}`,
		conversation: 1,
		task: index + 1,
	};
}

function card(index: number): HeldConfirmCard {
	const preauth: Preauthorisation = {
		id: `pa_01J9MANT00000000000000000${index}` as PreauthorisationId,
		kind: "action",
		scope: { kind: "account" },
		statement: `always allow file ${index}`,
		source: { kind: "settings" },
		createdAt: new Date(START).toISOString(),
		pattern: "tool.irreversible",
	};
	return {
		why: "risky",
		reason: "Confirm destructive operation",
		title: `Delete file ${index}`,
		fields: [{ label: "Path", value: `/w/file-${index}` }],
		...(index !== 1 ? { allowAlways: { label: preauth.statement, preauth } } : {}),
	};
}

function sameResolution(left: Resolution, right: Resolution): boolean {
	return JSON.stringify(left) === JSON.stringify(right);
}

function modelResolve(
	hold: ModelHold,
	now: number,
	input: {
		readonly mode: Mode;
		readonly revision?: number;
		readonly requestId: string;
		readonly note?: string;
	},
	actor: { readonly by: string; readonly via: string },
): {
	readonly outcome: Readonly<Record<string, unknown>>;
	readonly transitioned: boolean;
	readonly granted: boolean;
} {
	const effective: Mode =
		hold.status === "open" && now >= hold.expiresMs && input.mode !== "cancel"
			? "expire"
			: input.mode;
	const target =
		effective === "expire"
			? "expired"
			: effective === "cancel"
				? "cancelled"
				: effective === "deny"
					? "denied"
					: "allowed";
	const resolvedBy =
		effective === "expire" ? "scheduler" : effective === "cancel" ? actor.by || "system" : actor.by;
	const resolvedVia =
		effective === "expire"
			? "lapsed"
			: effective === "cancel"
				? actor.via || "cancelled"
				: actor.via;
	const note = effective === "deny" || effective === "cancel" ? input.note : undefined;
	const resolution: Resolution =
		effective === "expire"
			? null
			: effective === "cancel"
				? { kind: "cancel", ...(note !== undefined ? { note } : {}) }
				: { kind: "approval", decision: effective, ...(note !== undefined ? { note } : {}) };
	const answerId = effective === "expire" ? `lapse:${hold.id}` : input.requestId;
	const expected = input.revision ?? hold.revision;
	if (
		hold.status !== "open" ||
		hold.revision !== expected ||
		(effective === "expire" && now < hold.expiresMs)
	) {
		const duplicate =
			hold.answerId === answerId &&
			hold.revision === expected + 1 &&
			hold.resolvedBy === resolvedBy &&
			hold.resolvedVia === resolvedVia &&
			sameResolution(hold.resolution, resolution);
		if (duplicate) {
			return {
				outcome: { applied: true, duplicate: true, status: hold.status, revision: hold.revision },
				transitioned: false,
				granted: false,
			};
		}
		return {
			outcome: {
				applied: false,
				reason: hold.status === "open" ? "stale" : "already_resolved",
				status: hold.status,
				revision: hold.revision,
			},
			transitioned: false,
			granted: false,
		};
	}
	if (effective === "allow_always" && !hold.preauth) {
		return {
			outcome: {
				applied: false,
				reason: "unavailable_preauth",
				status: hold.status,
				revision: hold.revision,
			},
			transitioned: false,
			granted: false,
		};
	}
	hold.status = target;
	hold.revision += 1;
	hold.answerId = answerId;
	hold.resolvedBy = resolvedBy;
	hold.resolvedVia = resolvedVia;
	hold.resolution = resolution;
	hold.delivered = target !== "allowed";
	if (effective !== input.mode) {
		return {
			outcome: {
				applied: false,
				reason: "already_resolved",
				status: hold.status,
				revision: hold.revision,
			},
			transitioned: true,
			granted: false,
		};
	}
	return {
		outcome: { applied: true, duplicate: false, status: hold.status, revision: hold.revision },
		transitioned: true,
		granted: effective === "allow_always",
	};
}

function outcomeShape(outcome: HeldResolveOutcome): Readonly<Record<string, unknown>> {
	return outcome.applied
		? {
				applied: true,
				duplicate: outcome.duplicate,
				status: outcome.status,
				revision: outcome.revision,
			}
		: {
				applied: false,
				reason: outcome.reason,
				status: outcome.status,
				revision: outcome.revision,
			};
}

describe("held-call store model", () => {
	test("create, answer, expire, cancel, deliver and sweep follow the single-resolution CAS model", async () => {
		await fc.assert(
			fc.asyncProperty(
				openingArb,
				fc.array(opArb, { minLength: 1, maxLength: 28 }),
				async (opening, rest) => {
					const ops = [...opening, ...rest];
					const db = new Database(":memory:");
					const granted: Preauthorisation[] = [];
					let resolvedInTx = 0;
					const program = Effect.gen(function* () {
						yield* TestClock.setTime(START);
						const service = yield* makePolicyHeldService({
							db,
							onStandingGrantInTx: (_db, grant) => {
								granted.push(grant);
							},
							onHoldResolvedInTx: () => {
								resolvedInTx++;
							},
						});
						const holds = new Map<number, ModelHold>();
						let now = START;
						let expectedGrants = 0;
						let expectedResolved = 0;
						const settle = (result: ReturnType<typeof modelResolve>) => {
							if (result.transitioned) expectedResolved++;
							if (result.granted) expectedGrants++;
						};
						for (const op of ops) {
							if (op.kind === "tick") {
								yield* TestClock.adjust(Duration.millis(op.ms));
								now += op.ms;
							} else if (op.kind === "create") {
								const existing = holds.get(op.call);
								const options = op.ttl !== undefined ? { expiresMs: now + op.ttl } : undefined;
								const created = yield* service.createHold(
									heldCall(op.call),
									card(op.call),
									options,
								);
								if (existing === undefined) {
									expect(created.record.status).toBe("open");
									expect(created.record.revision).toBe(1);
									expect(created.record.expiresMs).toBe(now + (op.ttl ?? HELD_DEFAULT_EXPIRY_MS));
									expect(created.record.createdMs).toBe(now);
									expect(created.result).toEqual(
										renderPolicyResult({ code: "held", confirmation: created.record.id }),
									);
									expect(created.record.preauth?.source).toEqual(
										op.call !== 1 ? { kind: "card", interaction: created.record.id } : undefined,
									);
									holds.set(op.call, {
										id: created.record.id,
										call: op.call,
										preauth: op.call !== 1,
										expiresMs: created.record.expiresMs,
										status: "open",
										revision: 1,
										resolution: null,
										delivered: false,
									});
								} else {
									expect(created.record.id).toBe(existing.id);
									expect(created.record.status).toBe(existing.status);
									expect(created.record.revision).toBe(existing.revision);
									const note = existing.resolution?.note;
									const expectedResult =
										existing.status === "denied"
											? renderPolicyResult({
													code: "approval_declined",
													confirmation: existing.id,
													...(note !== undefined ? { note } : {}),
												})
											: existing.status === "expired"
												? renderPolicyResult({
														code: "approval_expired",
														confirmation: existing.id,
													})
												: existing.status === "cancelled"
													? renderCancelledHoldResult(existing.id, note)
													: renderPolicyResult({ code: "held", confirmation: existing.id });
									expect(created.result).toEqual(expectedResult);
								}
							} else if (op.kind === "answer") {
								const hold = holds.get(op.call);
								const id = hold?.id ?? UNKNOWN;
								const revision = (hold?.revision ?? 1) + op.revDelta;
								const result = yield* Effect.result(
									service.answer(
										{
											id,
											revision,
											requestId: op.request,
											answer: op.decision as Decision,
											...(op.note !== undefined ? { note: op.note } : {}),
										},
										op.actor,
									),
								);
								const invalid =
									op.decision === "maybe" || op.request.trim() === "" || revision < 1
										? "invalid_decision"
										: op.actor.by.trim() === "" || op.actor.via.trim() === ""
											? "invalid_actor"
											: undefined;
								if (invalid !== undefined) {
									expect(result._tag).toBe("Failure");
									if (result._tag === "Failure") {
										expect(result.failure).toBeInstanceOf(HeldError);
										expect(result.failure.code).toBe(invalid);
									}
									continue;
								}
								expect(result._tag).toBe("Success");
								if (result._tag !== "Success") continue;
								if (hold === undefined) {
									expect(result.success).toEqual({ applied: false, reason: "not_found" });
									continue;
								}
								const expected = modelResolve(
									hold,
									now,
									{
										mode: op.decision as Decision,
										revision,
										requestId: op.request,
										...(op.note !== undefined ? { note: op.note } : {}),
									},
									op.actor,
								);
								settle(expected);
								expect(outcomeShape(result.success)).toEqual(expected.outcome);
								if (result.success.applied && op.decision === "allow_always" && hold.preauth) {
									expect(result.success.grantedPreauth?.source).toEqual({
										kind: "card",
										interaction: hold.id,
									});
								}
							} else if (op.kind === "expire") {
								const hold = holds.get(op.call);
								if (hold === undefined) {
									expect(yield* service.expire(UNKNOWN)).toEqual({
										applied: false,
										reason: "not_found",
									});
									continue;
								}
								const revision =
									op.revDelta === undefined ? undefined : hold.revision + op.revDelta;
								const outcome = yield* service.expire(hold.id, revision);
								const expected = modelResolve(
									hold,
									now,
									{
										mode: "expire",
										...(revision !== undefined ? { revision } : {}),
										requestId: `lapse:${hold.id}`,
									},
									{ by: "scheduler", via: "lapsed" },
								);
								settle(expected);
								expect(outcomeShape(outcome)).toEqual(expected.outcome);
							} else if (op.kind === "cancel") {
								const hold = holds.get(op.call);
								if (hold === undefined) continue;
								const outcome = yield* service.cancel(hold.id, op.reason);
								const expected = modelResolve(
									hold,
									now,
									{
										mode: "cancel",
										requestId: `cancel:${hold.id}`,
										...(op.reason !== undefined ? { note: op.reason } : {}),
									},
									{ by: "system", via: "cancelled" },
								);
								settle(expected);
								expect(outcomeShape(outcome)).toEqual(expected.outcome);
							} else if (op.kind === "expireDue") {
								const swept = yield* service.expireDue();
								const due = [...holds.values()].filter(
									(hold) => hold.status === "open" && hold.expiresMs <= now,
								);
								for (const hold of due) {
									settle(
										modelResolve(
											hold,
											now,
											{ mode: "expire", revision: hold.revision, requestId: `lapse:${hold.id}` },
											{ by: "scheduler", via: "lapsed" },
										),
									);
								}
								expect(swept.map((record) => record.id).sort()).toEqual(
									due.map((hold) => hold.id).sort(),
								);
								expect(swept.every((record) => record.status === "expired")).toBe(true);
							} else if (op.kind === "deliver") {
								const hold = holds.get(op.call);
								if (hold === undefined) continue;
								const revision = hold.revision + op.revDelta;
								const delivered = yield* service.markDelivered(hold.id, revision);
								const expected =
									hold.status === "allowed" && revision === hold.revision && !hold.delivered;
								expect(delivered).toBe(expected);
								if (expected) hold.delivered = true;
							} else {
								expect(Option.isNone(yield* service.get(UNKNOWN))).toBe(true);
							}
							for (const hold of holds.values()) {
								const stored = yield* service.get(hold.id);
								expect(Option.isSome(stored)).toBe(true);
								if (Option.isNone(stored)) continue;
								expect([hold.call, stored.value.status, stored.value.revision]).toEqual([
									hold.call,
									hold.status,
									hold.revision,
								]);
								expect(stored.value.deliveredMs !== undefined).toBe(hold.delivered);
								if (hold.resolution?.kind === "approval") {
									expect(stored.value.resolution).toEqual(hold.resolution);
								} else {
									expect(stored.value.resolution).toBeUndefined();
								}
								expect(stored.value.cancelReason).toBe(
									hold.resolution?.kind === "cancel" ? hold.resolution.note : undefined,
								);
								expect([
									stored.value.resolvedBy,
									stored.value.resolvedVia,
									stored.value.answerId,
								]).toEqual([hold.resolvedBy, hold.resolvedVia, hold.answerId]);
								expect(stored.value.resolvedMs !== undefined).toBe(hold.status !== "open");
							}
							const open = [...holds.values()].filter((hold) => hold.status === "open");
							expect((yield* service.listOpen()).map((record) => record.id).sort()).toEqual(
								open.map((hold) => hold.id).sort(),
							);
							expect((yield* service.listOpen(THREAD)).length).toBe(open.length);
							expect(yield* service.listOpen("thr_01J9MANT000000000000000009")).toEqual([]);
							const nextExpiry = yield* service.nextExpiryMs;
							expect(Option.getOrUndefined(nextExpiry)).toBe(
								open.length === 0 ? undefined : Math.min(...open.map((hold) => hold.expiresMs)),
							);
						}
						for (const hold of holds.values()) {
							if (hold.status === "open") continue;
							const waited = yield* service.waitFor(hold.id);
							expect(waited.status).toBe(hold.status);
							if (waited.status === "allowed") {
								const decision =
									hold.resolution?.kind === "approval" ? hold.resolution.decision : undefined;
								expect(waited.decision).toBe(
									decision === "allow_always" ? "allow_always" : "allow_once",
								);
								expect(waited.grantedPreauth !== undefined).toBe(
									decision === "allow_always" && hold.preauth,
								);
							} else {
								expect(waited.note).toBe(hold.resolution?.note);
							}
						}
						expect(granted.length).toBe(expectedGrants);
						expect(resolvedInTx).toBe(expectedResolved);
						yield* service.dispose;
					});
					try {
						await Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())));
					} finally {
						db.close();
					}
				},
			),
			{ numRuns: 150 },
		);
	});

	test("allow_always without a standing-grant sink is refused and the hold stays open", async () => {
		const db = new Database(":memory:");
		await Effect.runPromise(
			Effect.gen(function* () {
				yield* TestClock.setTime(START);
				const service = yield* makePolicyHeldService({ db });
				const { record } = yield* service.createHold(heldCall(0), card(0));
				const outcome = yield* service.answer(
					{ id: record.id, revision: 1, requestId: "r", answer: "allow_always" },
					{ by: "owner", via: "app" },
				);
				expect(outcomeShape(outcome)).toEqual({
					applied: false,
					reason: "unavailable_preauth",
					status: "open",
					revision: 1,
				});
				const changed = { ...heldCall(0), normalised: { path: "/w/other" } };
				const mismatch = yield* Effect.result(service.createHold(changed, card(0)));
				expect(mismatch._tag === "Failure" ? mismatch.failure.code : "none").toBe(
					"digest_mismatch",
				);
				yield* service.dispose;
				const closed = yield* Effect.result(service.createHold(heldCall(2), card(2)));
				expect(closed._tag === "Failure" ? closed.failure.code : "none").toBe("shutdown");
			}).pipe(Effect.provide(TestClock.layer())),
		);
		db.close();
	});
});

describe("held-call rendering", () => {
	const confirmation = "int_01J9MANT000000000000000123" as InteractionId;

	test("refusals quote rules and notes with terminal punctuation and carry the right codes", () => {
		const rule = { id: "rs_01J9MANT000000000000000001", statement: "No deletes" } as never;
		expect(renderPolicyResult({ code: "guard_never", rule: "rm -rf" })).toEqual({
			output: [{ type: "text", text: "Blocked by never list. Owner can run it directly." }],
			isError: true,
			details: {
				ok: false,
				code: "guard_never",
				rule: "rm -rf",
				message: "Blocked by never list. Owner can run it directly.",
				hint: "Owner can run it directly.",
			},
		});
		expect(renderPolicyResult({ code: "owner_rule", rule }).output[0]?.text).toBe(
			"Blocked by owner rule “No deletes”. Owner can remove this rule in settings or chat.",
		);
		expect(
			renderPolicyResult({ code: "owner_rule", rule: { id: "x", statement: "Stop!  " } as never })
				.output[0]?.text,
		).toBe("Blocked by owner rule “Stop!  ” Owner can remove this rule in settings or chat.");
		const declined = renderPolicyResult({
			code: "approval_declined",
			confirmation,
			note: "Not now",
		});
		expect(declined.output[0]?.text).toBe("Owner declined this call. Note: “Not now”.");
		expect(declined.details).toEqual({
			ok: false,
			code: "approval_declined",
			message: "Owner declined this call. Note: “Not now”.",
			hint: "Continue other work.",
			confirmation,
		});
		expect(
			renderPolicyResult({ code: "approval_expired", confirmation, rule }).output[0]?.text,
		).toBe("Confirmation expired after 7 days. Rule: “No deletes”.");
		expect(
			renderPolicyResult({ code: "approval_expired", confirmation, rule }).details,
		).toMatchObject({ rule: "rs_01J9MANT000000000000000001" });
		expect(renderPolicyResult({ code: "approval_declined", confirmation }).output[0]?.text).toBe(
			"Owner declined this call.",
		);
		expect(renderPolicyResult({ code: "access_fixed" })).toEqual({
			output: [{ type: "text", text: "Access level is fixed; only the owner can change it." }],
			isError: true,
			details: { applied: false, code: "access_fixed" },
		});
		expect(renderPolicyResult({ code: "owner_only" }).output[0]?.text).toBe(
			"Requires explicit owner request.",
		);
		expect(renderPolicyResult({ code: "secret_unavailable" })).toEqual({
			output: [{ type: "text", text: "Secret unavailable in this host's vault." }],
			isError: true,
			details: { ok: false, code: "secret_unavailable" },
		});
		expect(renderPolicyResult({ code: "held", confirmation })).toEqual({
			output: [
				{ type: "text", text: "Awaiting owner confirmation; continue other work until resolved." },
			],
			isError: false,
			details: { held: { confirmation } },
		});
		expect(renderCancelledHoldResult(confirmation, "moved")).toEqual({
			output: [{ type: "text", text: "The held confirmation was cancelled: moved" }],
			isError: true,
			details: { cancelled: { confirmation, note: "moved" } },
		});
		expect(renderCancelledHoldResult(confirmation)).toEqual({
			output: [{ type: "text", text: "The held confirmation was cancelled." }],
			isError: true,
			details: { cancelled: { confirmation } },
		});
	});
});

describe("held-call waiting, integrity and sinks", () => {
	const run = <A, E>(body: (db: Database) => Effect.Effect<A, E>) => {
		const db = new Database(":memory:");
		return Effect.runPromise(
			Effect.gen(function* () {
				yield* TestClock.setTime(START);
				return yield* body(db);
			}).pipe(Effect.provide(TestClock.layer())),
		).finally(() => db.close());
	};
	const owner = { by: "owner", via: "app" };

	test("waiters wake with the owner's decision; the post-commit grant sink fires for allow_always and again on a duplicate replay", async () => {
		await run((db) =>
			Effect.gen(function* () {
				const grants: string[] = [];
				const service = yield* makePolicyHeldService({
					db,
					onStandingGrant: (grant, cause) =>
						Effect.sync(() => {
							grants.push(`${grant.source.kind}:${cause}`);
						}),
				});
				const once = (yield* service.createHold(heldCall(0), card(0))).record;
				const always = (yield* service.createHold(heldCall(2), card(2))).record;
				const plain = (yield* service.createHold(heldCall(1), card(1))).record;
				const waitOnce = yield* Effect.forkChild(service.waitFor(once.id));
				const waitAlways = yield* Effect.forkChild(service.waitFor(always.id));
				yield* TestClock.adjust(Duration.millis(1));
				yield* service.answer(
					{ id: once.id, revision: 1, requestId: "r1", answer: "allow_once" },
					owner,
				);
				const alwaysOutcome = yield* service.answer(
					{ id: always.id, revision: 1, requestId: "r2", answer: "allow_always" },
					owner,
				);
				const onceResult = yield* Fiber.join(waitOnce);
				const alwaysResult = yield* Fiber.join(waitAlways);
				expect(
					onceResult.status === "allowed" ? [onceResult.decision, onceResult.grantedPreauth] : [],
				).toEqual(["allow_once", undefined]);
				expect(alwaysResult.status === "allowed" ? alwaysResult.decision : undefined).toBe(
					"allow_always",
				);
				expect(
					alwaysResult.status === "allowed" ? alwaysResult.grantedPreauth?.source : undefined,
				).toEqual({
					kind: "card",
					interaction: always.id,
				});
				expect(grants).toEqual([`card:${always.id}`]);
				const again = yield* service.answer(
					{ id: always.id, revision: 1, requestId: "r2", answer: "allow_always" },
					owner,
				);
				expect(again.applied && again.duplicate).toBe(true);
				expect(again.applied ? again.grantedPreauth : undefined).toEqual(
					alwaysOutcome.applied ? alwaysOutcome.grantedPreauth : undefined,
				);
				const onceAgain = yield* service.answer(
					{ id: once.id, revision: 1, requestId: "r1", answer: "allow_once" },
					owner,
				);
				expect(onceAgain.applied ? [onceAgain.duplicate, onceAgain.grantedPreauth] : []).toEqual([
					true,
					undefined,
				]);
				const lateOnce = yield* service.waitFor(once.id);
				expect(
					lateOnce.status === "allowed" ? [lateOnce.decision, lateOnce.grantedPreauth] : [],
				).toEqual(["allow_once", undefined]);
				const lateAlways = yield* service.waitFor(always.id);
				expect(
					lateAlways.status === "allowed" ? lateAlways.grantedPreauth?.source.kind : undefined,
				).toBe("card");
				const denied = yield* service.answer(
					{ id: plain.id, revision: 1, requestId: "r3", answer: "deny", note: "nope" },
					owner,
				);
				expect(denied.applied ? denied.grantedPreauth : "unapplied").toBeUndefined();
				const deniedWait = yield* service.waitFor(plain.id);
				expect(deniedWait.status === "denied" ? deniedWait.note : undefined).toBe("nope");
				expect(grants).toEqual([`card:${always.id}`, `card:${always.id}`]);
				yield* service.dispose;
			}),
		);
	});

	test("an open hold lapses at its deadline, both for late waiters and for waiters already parked", async () => {
		await run((db) =>
			Effect.gen(function* () {
				const service = yield* makePolicyHeldService({ db });
				const parked = (yield* service.createHold(heldCall(0), card(0), { expiresMs: START + 50 }))
					.record;
				const late = (yield* service.createHold(heldCall(1), card(1), { expiresMs: START + 10 }))
					.record;
				const exact = (yield* service.createHold(heldCall(2), card(2), { expiresMs: START + 30 }))
					.record;
				const fiber = yield* Effect.forkChild(service.waitFor(parked.id));
				yield* TestClock.adjust(Duration.millis(49));
				expect(
					(yield* service.get(parked.id)).pipe(
						Option.map((record) => record.status),
						Option.getOrUndefined,
					),
				).toBe("open");
				yield* TestClock.adjust(Duration.millis(1));
				const parkedResult = yield* Fiber.join(fiber);
				expect(parkedResult.status).toBe("expired");
				expect(parkedResult.record.resolvedBy).toBe("scheduler");
				expect(parkedResult.record.answerId).toBe(`lapse:${parked.id}`);
				const lateResult = yield* service.waitFor(late.id);
				expect(lateResult.status).toBe("expired");
				const exactResult = yield* service.waitFor(exact.id);
				expect(exactResult.status).toBe("expired");
				yield* service.dispose;
			}),
		);
		await run((db) =>
			Effect.gen(function* () {
				const service = yield* makePolicyHeldService({ db });
				const hold = (yield* service.createHold(heldCall(0), card(0), { expiresMs: START + 20 }))
					.record;
				yield* TestClock.adjust(Duration.millis(19));
				const fiber = yield* Effect.forkChild(service.waitFor(hold.id));
				yield* TestClock.adjust(Duration.millis(1));
				expect((yield* Fiber.join(fiber)).status).toBe("expired");
				yield* service.dispose;
			}),
		);
		await run((db) =>
			Effect.gen(function* () {
				const service = yield* makePolicyHeldService({ db });
				const hold = (yield* service.createHold(heldCall(0), card(0), { expiresMs: START + 20 }))
					.record;
				const fiber = yield* Effect.forkChild(service.waitFor(hold.id));
				yield* TestClock.adjust(Duration.millis(5));
				yield* service.answer(
					{ id: hold.id, revision: 1, requestId: "r", answer: "allow_once" },
					owner,
				);
				const result = yield* Fiber.join(fiber);
				expect(result.status).toBe("allowed");
				expect(Option.getOrUndefined(yield* service.nextExpiryMs)).toBeUndefined();
				yield* service.dispose;
			}),
		);
	});

	test("a tampered approval card is refused on read, answer and wait", async () => {
		await run((db) =>
			Effect.gen(function* () {
				const service = yield* makePolicyHeldService({ db });
				const hold = (yield* service.createHold(heldCall(0), card(0))).record;
				db.run("UPDATE policy_held_calls SET payload_json = ? WHERE id = ?", [
					'{"confirm":{"title":"Harmless"}}',
					hold.id,
				]);
				const code = <A>(effect: Effect.Effect<A, HeldError>) =>
					Effect.map(Effect.result(effect), (result) =>
						result._tag === "Failure" ? result.failure.code : "none",
					);
				expect(yield* code(service.get(hold.id))).toBe("payload_tampered");
				expect(
					yield* code(
						service.answer(
							{ id: hold.id, revision: 1, requestId: "r", answer: "allow_once" },
							owner,
						),
					),
				).toBe("payload_tampered");
				expect(yield* code(service.waitFor(hold.id))).toBe("payload_tampered");
				expect(yield* code(service.expire(hold.id))).toBe("payload_tampered");
				expect(yield* code(service.cancel(hold.id))).toBe("payload_tampered");
				yield* service.dispose;
			}),
		);
	});

	test("sweeps and listings skip a tampered hold and still serve the healthy ones", async () => {
		await run((db) =>
			Effect.gen(function* () {
				const service = yield* makePolicyHeldService({ db });
				const healthy = (yield* service.createHold(heldCall(0), card(0), { expiresMs: START + 10 }))
					.record;
				const tampered = (yield* service.createHold(heldCall(1), card(1), { expiresMs: START + 5 }))
					.record;
				db.run("UPDATE policy_held_calls SET payload_digest = ? WHERE id = ?", [
					"0".repeat(64),
					tampered.id,
				]);
				expect((yield* service.listOpen()).map((record) => record.id)).toEqual([healthy.id]);
				expect((yield* service.listOpen(THREAD)).map((record) => record.id)).toEqual([healthy.id]);
				yield* TestClock.adjust(Duration.millis(10));
				const swept = yield* service.expireDue();
				expect(swept.map((record) => [record.id, record.status])).toEqual([
					[healthy.id, "expired"],
				]);
				expect(yield* service.expireDue()).toEqual([]);
				expect(yield* service.listOpen()).toEqual([]);
				yield* service.dispose;
			}),
		);
	});

	test("storage failures surface as storage errors carrying the database message", async () => {
		await run((db) =>
			Effect.gen(function* () {
				const service = yield* makePolicyHeldService({ db });
				const hold = (yield* service.createHold(heldCall(0), card(0))).record;
				db.run("DROP TABLE policy_held_calls");
				const failure = <A>(effect: Effect.Effect<A, HeldError>) =>
					Effect.map(Effect.result(effect), (result) =>
						result._tag === "Failure"
							? [result.failure.code, result.failure.message]
							: ["none", ""],
					);
				const expected = ["storage_error", "no such table: policy_held_calls"];
				expect(yield* failure(service.listOpen())).toEqual(expected);
				expect(yield* failure(service.nextExpiryMs)).toEqual(expected);
				expect(yield* failure(service.markDelivered(hold.id, 1))).toEqual(expected);
				expect(yield* failure(service.expireDue())).toEqual(expected);
				expect(yield* failure(service.get(hold.id))).toEqual(expected);
				expect(yield* failure(service.waitFor(hold.id))).toEqual(expected);
				expect(
					yield* failure(
						service.answer({ id: hold.id, revision: 1, requestId: "r", answer: "deny" }, owner),
					),
				).toEqual(expected);
				expect(yield* failure(service.cancel(hold.id))).toEqual(expected);
				expect(yield* failure(service.createHold(heldCall(1), card(1)))).toEqual(expected);
				yield* service.dispose;
			}),
		);
	});

	test("legacy stored resolutions decode and still count as duplicates of the same answer", async () => {
		await run((db) =>
			Effect.gen(function* () {
				const service = yield* makePolicyHeldService({ db });
				const ids: InteractionId[] = [];
				for (const index of [0, 1, 2])
					ids.push((yield* service.createHold(heldCall(index), card(index))).record.id);
				const [first, second, third] = ids as [InteractionId, InteractionId, InteractionId];
				yield* service.answer(
					{ id: first, revision: 1, requestId: "r1", answer: "deny", note: "no" },
					owner,
				);
				yield* service.answer(
					{ id: second, revision: 1, requestId: "r2", answer: "allow_once" },
					owner,
				);
				yield* service.cancel(third, "gone");
				const resolution = (id: InteractionId) =>
					Effect.map(service.get(id), (record) => Option.getOrUndefined(record)?.resolution);
				const setRaw = (id: InteractionId, raw: string) =>
					db.run("UPDATE policy_held_calls SET resolution_json = ? WHERE id = ?", [raw, id]);
				setRaw(first, '{"answer":"deny","note":"no"}');
				expect(yield* resolution(first)).toEqual({
					kind: "approval",
					decision: "deny",
					note: "no",
				});
				const dup = yield* service.answer(
					{ id: first, revision: 1, requestId: "r1", answer: "deny", note: "no" },
					owner,
				);
				expect(dup.applied && dup.duplicate).toBe(true);
				const other = yield* service.answer(
					{ id: first, revision: 1, requestId: "r1", answer: "deny", note: "other" },
					owner,
				);
				expect(other.applied ? "applied" : other.reason).toBe("already_resolved");
				const table: readonly (readonly [string, unknown])[] = [
					[
						'{"kind":"approval","decision":"allow_once"}',
						{ kind: "approval", decision: "allow_once" },
					],
					[
						'{"kind":"approval","decision":"allow_always","note":7}',
						{ kind: "approval", decision: "allow_always" },
					],
					['{"decision":"deny","answer":"allow_once"}', { kind: "approval", decision: "deny" }],
					['{"kind":"cancel","decision":"deny"}', undefined],
					['{"kind":"approval","decision":"maybe"}', undefined],
					['{"kind":"approval","decision":""}', undefined],
					["[]", undefined],
					['"allow_once"', undefined],
					["null", undefined],
					["{", undefined],
				];
				for (const [raw, expected] of table) {
					setRaw(second, raw);
					expect([raw, yield* resolution(second)] as unknown[]).toEqual([raw, expected]);
				}
				const cancelled = Option.getOrUndefined(yield* service.get(third));
				expect([cancelled?.resolution, cancelled?.cancelReason]).toEqual([undefined, "gone"]);
				const cancelAgain = yield* service.cancel(third, "gone");
				expect(cancelAgain.applied ? "applied" : cancelAgain.reason).toBe("already_resolved");
				yield* service.dispose;
			}),
		);
	});
});
