import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type InteractionId, PreauthorisationId, ThreadId } from "@hudson/protocol/ids";
import { encodeUlidFromParts } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";
import {
	computeActionDigest,
	derivePolicyEffectKey,
	type HeldCall,
	type HeldConfirmCard,
	HeldError,
	type HeldRecord,
	type HeldWaitResult,
	makePolicyHeldService,
	type PolicyHeldService,
	type Preauthorisation,
} from "../src/index.ts";

const seed = Number(process.env.FC_SEED ?? 0x5eed0001);
const numRuns = Number(process.env.FC_RUNS ?? 250);

const BASE_MS = 1_800_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_EXPIRY_MS = 7 * DAY_MS;
const THREAD = Schema.decodeSync(ThreadId)(`thr_${encodeUlidFromParts(BASE_MS, 2n)}`);
const UNKNOWN_ID = `int_${encodeUlidFromParts(BASE_MS - 1, 999n)}` as InteractionId;

type Status = "open" | "allowed" | "denied" | "expired" | "cancelled";
type Decision = "allow_once" | "allow_always" | "deny";
type Mode = Decision | "expire" | "cancel";
type Outcome = Effect.Success<ReturnType<PolicyHeldService["answer"]>>;

interface Slot {
	readonly task: number;
	readonly callId: string;
	readonly preauth: boolean;
}

const SLOTS: readonly Slot[] = Array.from({ length: 8 }, (_, index) => ({
	task: 11 + Math.floor(index / 2),
	callId: `tc_${index}`,
	preauth: index % 3 !== 2,
}));

const ACTORS = [
	{ by: "owner", via: "app" },
	{ by: "owner", via: "channel" },
	{ by: "manager", via: "app" },
	{ by: " ", via: "app" },
] as const;

const REQUEST_IDS = ["req_a", "req_b", "req_c", " "] as const;

function fixture(slotIndex: number, variant: number): { call: HeldCall; card: HeldConfirmCard } {
	const slot = SLOTS[slotIndex] as Slot;
	const args = { path: `/srv/${slot.callId}/${variant}` };
	const tool = slotIndex % 2 === 0 ? "deploy" : "shell";
	const digest = computeActionDigest(tool, args, {
		thread: THREAD,
		conversation: "1",
		agent: "agent_main",
	}).digest;
	const preauth: Preauthorisation | undefined = slot.preauth
		? {
				id: Schema.decodeSync(PreauthorisationId)(
					`pa_${encodeUlidFromParts(BASE_MS, BigInt(100 + slotIndex))}`,
				),
				kind: "action",
				scope: { kind: "thread", thread: THREAD },
				statement: `Always allow ${slot.callId}`,
				pattern: `tool.${tool} ${args.path}`,
				source: { kind: "settings" },
				createdAt: "2027-01-15T00:00:00.000Z",
			}
		: undefined;
	return {
		call: {
			thread: THREAD,
			agent: "agent_main",
			tool,
			args,
			normalised: args,
			digest,
			effectKey: derivePolicyEffectKey(THREAD, String(slot.task), digest),
			replay: "unrepeatable",
			callId: slot.callId,
			conversation: 1,
			task: slot.task,
		},
		card: {
			why: "risky",
			reason: "Confirm the irreversible step",
			title: `Run ${slot.callId}`,
			fields: [{ label: "Path", value: args.path }],
			...(preauth !== undefined ? { allowAlways: { label: preauth.statement, preauth } } : {}),
		},
	};
}

type Resolution =
	| { readonly kind: "approval"; readonly decision: Decision; readonly note?: string }
	| { readonly kind: "cancel"; readonly note?: string }
	| null;

interface ModelHold {
	readonly id: InteractionId;
	readonly slot: number;
	readonly variant: number;
	readonly preauth: boolean;
	readonly createdMs: number;
	readonly expiresMs: number;
	status: Status;
	revision: number;
	answerId?: string;
	resolvedBy?: string;
	resolvedVia?: string;
	resolvedMs?: number;
	deliveredMs?: number;
	resolution?: Resolution;
}

type WaiterState =
	| { readonly kind: "pending" }
	| { readonly kind: "settled"; readonly status: Status }
	| { readonly kind: "shutdown" };

interface Model {
	now: number;
	readonly holds: ModelHold[];
	readonly grants: InteractionId[];
	readonly waiters: { readonly hold: number; state: WaiterState }[];
}

type RealWaiterState =
	| { readonly kind: "pending" }
	| { readonly kind: "ok"; readonly result: HeldWaitResult }
	| { readonly kind: "err"; readonly error: unknown };

interface Real {
	readonly dir: string;
	readonly dbPath: string;
	readonly runtime: ManagedRuntime.ManagedRuntime<TestClock.TestClock, never>;
	readonly scheduler: fc.Scheduler;
	readonly conns: Database[];
	readonly services: PolicyHeldService[];
	readonly trail: { readonly id: string; readonly status: Status; readonly revision: number }[];
	readonly grants: { readonly cause: string; readonly interaction: string }[];
	readonly waiters: { state: RealWaiterState }[];
}

interface ResolveRequest {
	readonly mode: Mode;
	readonly revision?: number;
	readonly requestId: string;
	readonly by: string;
	readonly via: string;
	readonly note?: string;
}

interface Expected {
	readonly applied: boolean;
	readonly duplicate?: boolean;
	readonly reason?: string;
	readonly status?: Status;
	readonly revision?: number;
	readonly granted?: boolean;
}

function terminalFor(mode: Mode): Status {
	switch (mode) {
		case "expire":
			return "expired";
		case "cancel":
			return "cancelled";
		case "deny":
			return "denied";
		default:
			return "allowed";
	}
}

function sameResolution(a: Resolution | undefined, b: Resolution): boolean {
	return JSON.stringify(a ?? null) === JSON.stringify(b);
}

function predictResolve(
	hold: ModelHold | undefined,
	now: number,
	request: ResolveRequest,
): { readonly expected: Expected; readonly next?: ModelHold } {
	if (hold === undefined) return { expected: { applied: false, reason: "not_found" } };
	const due = hold.status === "open" && now >= hold.expiresMs;
	const effective: Mode = due && request.mode !== "cancel" ? "expire" : request.mode;
	const by = effective === "expire" ? "scheduler" : request.by;
	const via = effective === "expire" ? "lapsed" : request.via;
	const note = effective === "deny" || effective === "cancel" ? request.note : undefined;
	const resolution: Resolution =
		effective === "expire"
			? null
			: effective === "cancel"
				? { kind: "cancel", ...(note !== undefined ? { note } : {}) }
				: { kind: "approval", decision: effective, ...(note !== undefined ? { note } : {}) };
	const answerId = effective === "expire" ? `lapse:${hold.id}` : request.requestId;
	const expectedRevision = request.revision ?? hold.revision;
	if (
		hold.status !== "open" ||
		hold.revision !== expectedRevision ||
		(effective === "expire" && now < hold.expiresMs)
	) {
		const duplicate =
			hold.answerId === answerId &&
			hold.revision === expectedRevision + 1 &&
			hold.resolvedBy === by &&
			hold.resolvedVia === via &&
			sameResolution(hold.resolution, resolution);
		if (duplicate) {
			return {
				expected: {
					applied: true,
					duplicate: true,
					status: hold.status,
					revision: hold.revision,
					granted: effective === "allow_always",
				},
			};
		}
		return {
			expected: {
				applied: false,
				reason: hold.status === "open" ? "stale" : "already_resolved",
				status: hold.status,
				revision: hold.revision,
			},
		};
	}
	if (effective === "allow_always" && !hold.preauth) {
		return {
			expected: {
				applied: false,
				reason: "unavailable_preauth",
				status: hold.status,
				revision: hold.revision,
			},
		};
	}
	const status = terminalFor(effective);
	const next: ModelHold = {
		...hold,
		status,
		revision: hold.revision + 1,
		answerId,
		resolvedBy: by,
		resolvedVia: via,
		resolvedMs: now,
		resolution,
		...(status === "allowed" ? {} : { deliveredMs: now }),
	};
	if (effective !== request.mode) {
		return {
			expected: { applied: false, reason: "already_resolved", status, revision: next.revision },
			next,
		};
	}
	return {
		expected: {
			applied: true,
			duplicate: false,
			status,
			revision: next.revision,
			granted: effective === "allow_always",
		},
		next,
	};
}

function validationError(request: ResolveRequest): string | undefined {
	if (request.requestId.trim().length === 0) return "invalid_decision";
	if (request.revision !== undefined && request.revision < 1) return "invalid_decision";
	if (request.by.trim().length === 0 || request.via.trim().length === 0) return "invalid_actor";
	return undefined;
}

function applyNext(model: Model, index: number, next: ModelHold | undefined): void {
	if (next === undefined) return;
	model.holds[index] = next;
	if (next.resolution !== null && next.resolution?.kind === "approval") {
		if (next.resolution.decision === "allow_always") model.grants.push(next.id);
	}
}

function settleWaiters(model: Model, index: number): void {
	const hold = model.holds[index] as ModelHold;
	if (hold.status === "open") return;
	for (const waiter of model.waiters) {
		if (waiter.hold === index && waiter.state.kind === "pending") {
			waiter.state = { kind: "settled", status: hold.status };
		}
	}
}

async function flush(): Promise<void> {
	for (let i = 0; i < 4; i += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

function run<A, E>(real: Real, effect: Effect.Effect<A, E>): Promise<A> {
	return real.runtime.runPromise(effect);
}

function heldErrorCode(error: unknown): string | undefined {
	return error instanceof HeldError ? error.code : undefined;
}

function compareOutcome(
	actual: Outcome,
	expected: Expected,
	persisted: HeldRecord | undefined,
	label: string,
): void {
	expect({ label, applied: actual.applied }).toEqual({ label, applied: expected.applied });
	if (actual.applied) {
		expect({ label, duplicate: actual.duplicate }).toEqual({
			label,
			duplicate: expected.duplicate ?? false,
		});
		expect({ label, granted: actual.grantedPreauth !== undefined }).toEqual({
			label,
			granted: expected.granted ?? false,
		});
		if (actual.grantedPreauth !== undefined) {
			expect(actual.grantedPreauth.source).toEqual({ kind: "card", interaction: actual.record.id });
		}
	} else {
		expect<unknown>({ label, reason: actual.reason }).toEqual({ label, reason: expected.reason });
	}
	expect({ label, status: actual.status, revision: actual.revision }).toEqual({
		label,
		status: expected.status,
		revision: expected.revision,
	});
	if (actual.record !== undefined && persisted !== undefined) {
		expect({
			label,
			status: actual.record.status,
			revision: actual.record.revision,
			answerId: actual.record.answerId,
			resolvedBy: actual.record.resolvedBy,
		}).toEqual({
			label,
			status: persisted.status,
			revision: persisted.revision,
			answerId: persisted.answerId,
			resolvedBy: persisted.resolvedBy,
		});
	}
}

function viewOf(record: HeldRecord) {
	return {
		id: record.id,
		status: record.status,
		revision: record.revision,
		createdMs: record.createdMs,
		expiresMs: record.expiresMs,
		answerId: record.answerId,
		resolvedBy: record.resolvedBy,
		resolvedVia: record.resolvedVia,
		resolvedMs: record.resolvedMs,
		deliveredMs: record.deliveredMs,
		decision: record.resolution?.decision,
		note: record.resolution?.note ?? record.cancelReason,
		preauth: record.preauth !== undefined,
	};
}

function modelView(hold: ModelHold) {
	const resolution = hold.resolution;
	return {
		id: hold.id,
		status: hold.status,
		revision: hold.revision,
		createdMs: hold.createdMs,
		expiresMs: hold.expiresMs,
		answerId: hold.answerId,
		resolvedBy: hold.resolvedBy,
		resolvedVia: hold.resolvedVia,
		resolvedMs: hold.resolvedMs,
		deliveredMs: hold.deliveredMs,
		decision:
			resolution !== null && resolution?.kind === "approval" ? resolution.decision : undefined,
		note: resolution !== null && resolution !== undefined ? resolution.note : undefined,
		preauth: hold.preauth,
	};
}

async function checkAll(model: Model, real: Real): Promise<void> {
	await flush();
	for (const [index, hold] of model.holds.entries()) {
		for (const service of real.services) {
			const stored = await run(real, service.get(hold.id));
			expect(Option.isSome(stored)).toBe(true);
			if (Option.isSome(stored)) {
				expect({ index, ...viewOf(stored.value) }).toEqual({ index, ...modelView(hold) });
			}
		}
		expect(hold.revision).toBe(hold.status === "open" ? 1 : 2);
		if (hold.status === "allowed" || hold.status === "denied") {
			expect(hold.resolvedMs as number).toBeLessThan(hold.expiresMs);
		}
	}
	const open = model.holds
		.filter((hold) => hold.status === "open")
		.sort((a, b) => a.createdMs - b.createdMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	for (const service of real.services) {
		const listed = await run(real, service.listOpen(THREAD));
		expect(listed.map((record) => record.id)).toEqual(open.map((hold) => hold.id));
		const next = await run(real, service.nextExpiryMs);
		expect(Option.getOrUndefined(next)).toEqual(
			open.length === 0 ? undefined : Math.min(...open.map((hold) => hold.expiresMs)),
		);
	}
	const resolvedIds = model.holds.filter((hold) => hold.status !== "open").map((hold) => hold.id);
	const trailIds = real.trail.map((entry) => entry.id);
	expect(new Set(trailIds).size).toBe(trailIds.length);
	expect([...trailIds].sort()).toEqual([...resolvedIds].sort());
	for (const entry of real.trail) {
		const hold = model.holds.find((candidate) => candidate.id === entry.id) as ModelHold;
		expect({ id: entry.id, status: entry.status, revision: entry.revision }).toEqual({
			id: hold.id,
			status: hold.status,
			revision: hold.revision,
		});
	}
	expect(real.grants.map((grant) => grant.cause).sort()).toEqual([...model.grants].sort());
	for (const grant of real.grants) expect(grant.interaction).toBe(grant.cause);
	expect(real.waiters.length).toBe(model.waiters.length);
	for (const [index, waiter] of model.waiters.entries()) {
		const actual = (real.waiters[index] as { state: RealWaiterState }).state;
		const view =
			actual.kind === "pending"
				? { kind: "pending" }
				: actual.kind === "ok"
					? { kind: "settled", status: actual.result.status }
					: heldErrorCode(actual.error) === "shutdown"
						? { kind: "shutdown" }
						: { kind: "error", error: String(actual.error) };
		expect<unknown>({ waiter: index, ...view }).toEqual({ waiter: index, ...waiter.state });
		if (actual.kind === "ok") {
			const hold = model.holds[waiter.hold] as ModelHold;
			expect(actual.result.record.id).toBe(hold.id);
		}
	}
}

function holdIndex(model: Model, ref: number): number {
	return ref % model.holds.length;
}

class HoldCommand implements fc.AsyncCommand<Model, Real> {
	constructor(
		readonly slot: number,
		readonly variant: number,
		readonly ttl: number | undefined,
		readonly instance: number,
	) {}
	check(): boolean {
		return true;
	}
	async run(model: Model, real: Real): Promise<void> {
		const { call, card } = fixture(this.slot, this.variant);
		const existingIndex = model.holds.findLastIndex((hold) => hold.slot === this.slot);
		const existing = existingIndex === -1 ? undefined : model.holds[existingIndex];
		const service = real.services[this.instance] as PolicyHeldService;
		const result = await run(
			real,
			Effect.result(
				service.createHold(
					call,
					card,
					this.ttl !== undefined ? { expiresMs: model.now + this.ttl } : undefined,
				),
			),
		);
		if (existing !== undefined && existing.variant !== this.variant) {
			expect(result._tag).toBe("Failure");
			if (result._tag === "Failure") expect(result.failure.code).toBe("digest_mismatch");
		} else if (existing !== undefined) {
			expect(result._tag).toBe("Success");
			if (result._tag === "Success") {
				expect(result.success.record.id).toBe(existing.id);
				expect(result.success.record.status).toBe(existing.status);
				expect(result.success.result.isError).toBe(
					existing.status === "denied" ||
						existing.status === "expired" ||
						existing.status === "cancelled",
				);
			}
		} else {
			expect(result._tag).toBe("Success");
			if (result._tag === "Success") {
				const record = result.success.record;
				expect(record.status).toBe("open");
				expect(record.revision).toBe(1);
				expect(result.success.result.isError).toBe(false);
				model.holds.push({
					id: record.id,
					slot: this.slot,
					variant: this.variant,
					preauth: (SLOTS[this.slot] as Slot).preauth,
					createdMs: model.now,
					expiresMs: model.now + (this.ttl ?? DEFAULT_EXPIRY_MS),
					status: "open",
					revision: 1,
				});
			}
		}
		await checkAll(model, real);
	}
	toString(): string {
		return `hold(slot=${this.slot}, variant=${this.variant}, ttl=${this.ttl}, via=${this.instance})`;
	}
}

class ResolveCommand implements fc.AsyncCommand<Model, Real> {
	constructor(
		readonly ref: number,
		readonly unknown: boolean,
		readonly mode: Mode,
		readonly revisionMode: "current" | "stale" | "ahead" | "omit",
		readonly requestId: string,
		readonly actor: number,
		readonly note: string | undefined,
		readonly instance: number,
	) {}
	check(model: Model): boolean {
		return this.unknown || model.holds.length > 0;
	}
	request(model: Model): { index: number; request: ResolveRequest } {
		const index = this.unknown ? -1 : holdIndex(model, this.ref);
		const hold = index === -1 ? undefined : model.holds[index];
		const current = hold?.revision ?? 1;
		const actor = ACTORS[this.actor] as { by: string; via: string };
		const isAnswer = this.mode !== "expire" && this.mode !== "cancel";
		const revision =
			this.revisionMode === "omit" && !isAnswer
				? undefined
				: this.revisionMode === "stale"
					? current - 1
					: this.revisionMode === "ahead"
						? current + 1
						: current;
		const id = hold?.id ?? UNKNOWN_ID;
		const request: ResolveRequest =
			this.mode === "expire"
				? {
						mode: "expire",
						...(revision !== undefined ? { revision } : {}),
						requestId: `lapse:${id}`,
						by: "scheduler",
						via: "lapsed",
					}
				: this.mode === "cancel"
					? {
							mode: "cancel",
							requestId: `cancel:${id}`,
							by: "system",
							via: "cancelled",
							...(this.note !== undefined ? { note: this.note } : {}),
						}
					: {
							mode: this.mode,
							revision: revision as number,
							requestId: this.requestId,
							by: actor.by,
							via: actor.via,
							...(this.note !== undefined ? { note: this.note } : {}),
						};
		return { index, request };
	}
	async run(model: Model, real: Real): Promise<void> {
		const { index, request } = this.request(model);
		const hold = index === -1 ? undefined : model.holds[index];
		const id = hold?.id ?? UNKNOWN_ID;
		const outcome = await run(real, Effect.result(invoke(real, this.instance, id, request)));
		const invalid =
			request.mode === "expire" || request.mode === "cancel" ? undefined : validationError(request);
		if (invalid !== undefined) {
			expect(outcome._tag).toBe("Failure");
			if (outcome._tag === "Failure") expect<string>(outcome.failure.code).toBe(invalid);
			await checkAll(model, real);
			return;
		}
		expect(outcome._tag).toBe("Success");
		if (outcome._tag !== "Success") return;
		const { expected, next } = predictResolve(hold, model.now, request);
		if (index !== -1) applyNext(model, index, next);
		const persisted =
			index === -1
				? undefined
				: Option.getOrUndefined(await run(real, (real.services[0] as PolicyHeldService).get(id)));
		compareOutcome(outcome.success, expected, persisted, this.toString());
		if (index !== -1 && this.instance === 0) settleWaiters(model, index);
		await checkAll(model, real);
	}
	toString(): string {
		const target = this.unknown ? "unknown" : `#${this.ref}`;
		return `resolve(${target}, ${this.mode}, rev=${this.revisionMode}, req=${JSON.stringify(this.requestId)}, actor=${this.actor}, note=${JSON.stringify(this.note)}, via=${this.instance})`;
	}
}

function invoke(
	real: Real,
	instance: number,
	id: InteractionId,
	request: ResolveRequest,
): Effect.Effect<Outcome, HeldError> {
	const service = real.services[instance] as PolicyHeldService;
	if (request.mode === "expire") return service.expire(id, request.revision);
	if (request.mode === "cancel") return service.cancel(id, request.note);
	return service.answer(
		{
			id,
			revision: request.revision as number,
			requestId: request.requestId,
			answer: request.mode,
			...(request.note !== undefined ? { note: request.note } : {}),
		},
		{ by: request.by, via: request.via },
	);
}

interface RaceAttempt {
	readonly mode: Mode;
	readonly requestId: string;
	readonly actor: number;
	readonly instance: number;
}

function permutations<T>(items: readonly T[]): T[][] {
	if (items.length <= 1) return [items.slice()];
	return items.flatMap((item, index) =>
		permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
			item,
			...rest,
		]),
	);
}

function matches(actual: Outcome, expected: Expected): boolean {
	if (actual.applied !== expected.applied) return false;
	if (actual.status !== expected.status || actual.revision !== expected.revision) return false;
	if (actual.applied) {
		return (
			actual.duplicate === (expected.duplicate ?? false) &&
			(actual.grantedPreauth !== undefined) === (expected.granted ?? false)
		);
	}
	return actual.reason === expected.reason;
}

class RaceCommand implements fc.AsyncCommand<Model, Real> {
	constructor(
		readonly ref: number,
		readonly attempts: readonly RaceAttempt[],
	) {}
	check(model: Model): boolean {
		return model.holds.length > 0;
	}
	requestFor(hold: ModelHold, attempt: RaceAttempt): ResolveRequest {
		const actor = ACTORS[attempt.actor] as { by: string; via: string };
		if (attempt.mode === "expire") {
			return {
				mode: "expire",
				revision: hold.revision,
				requestId: `lapse:${hold.id}`,
				by: "scheduler",
				via: "lapsed",
			};
		}
		if (attempt.mode === "cancel") {
			return { mode: "cancel", requestId: `cancel:${hold.id}`, by: "system", via: "cancelled" };
		}
		return {
			mode: attempt.mode,
			revision: hold.revision,
			requestId: attempt.requestId,
			by: actor.by,
			via: actor.via,
		};
	}
	async run(model: Model, real: Real): Promise<void> {
		const index = holdIndex(model, this.ref);
		const before = model.holds[index] as ModelHold;
		const requests = this.attempts.map((attempt) => this.requestFor(before, attempt));
		const outcomes: Outcome[] = new Array(this.attempts.length);
		const running = this.attempts.map((attempt, position) =>
			real.scheduler.schedule(Promise.resolve(position), `attempt ${position}`).then(async () => {
				const result = await run(
					real,
					invoke(real, attempt.instance, before.id, requests[position] as ResolveRequest),
				);
				outcomes[position] = result;
			}),
		);
		await real.scheduler.waitAll();
		await Promise.all(running);
		const orders = permutations(this.attempts.map((_, position) => position));
		let chosen: { order: number[]; holds: ModelHold[] } | undefined;
		for (const order of orders) {
			let hold = before;
			const trace: ModelHold[] = [];
			let consistent = true;
			for (const position of order) {
				const { expected, next } = predictResolve(
					hold,
					model.now,
					requests[position] as ResolveRequest,
				);
				if (!matches(outcomes[position] as Outcome, expected)) {
					consistent = false;
					break;
				}
				if (next !== undefined) {
					hold = next;
					trace.push(next);
				}
			}
			if (consistent) {
				chosen = { order, holds: trace };
				break;
			}
		}
		expect({
			race: this.toString(),
			linearizable: chosen !== undefined,
			outcomes: outcomes.map((outcome) => ({
				applied: outcome.applied,
				status: outcome.status,
				revision: outcome.revision,
				...(outcome.applied ? { duplicate: outcome.duplicate } : { reason: outcome.reason }),
			})),
		}).toMatchObject({ linearizable: true });
		const winners = outcomes.filter((outcome) => outcome.applied && !outcome.duplicate);
		expect(winners.length).toBeLessThanOrEqual(1);
		const final = Option.getOrUndefined(
			await run(real, (real.services[0] as PolicyHeldService).get(before.id)),
		) as HeldRecord;
		for (const outcome of outcomes) {
			if (outcome.record !== undefined && outcome.record.status !== "open") {
				expect<unknown>({
					status: outcome.record.status,
					revision: outcome.record.revision,
					answerId: outcome.record.answerId,
				}).toEqual({ status: final.status, revision: final.revision, answerId: final.answerId });
			}
		}
		for (const next of chosen?.holds ?? []) applyNext(model, index, next);
		const primaryObservedTerminal = outcomes.some(
			(outcome, position) =>
				(this.attempts[position] as RaceAttempt).instance === 0 &&
				outcome.record !== undefined &&
				outcome.record.status !== "open",
		);
		if (primaryObservedTerminal) settleWaiters(model, index);
		await checkAll(model, real);
	}
	toString(): string {
		return `race(#${this.ref}, ${this.attempts
			.map(
				(attempt) =>
					`${attempt.mode}/${attempt.requestId}/actor${attempt.actor}/via${attempt.instance}`,
			)
			.join(" | ")})`;
	}
}

class ExpireDueCommand implements fc.AsyncCommand<Model, Real> {
	constructor(readonly instance: number) {}
	check(): boolean {
		return true;
	}
	async run(model: Model, real: Real): Promise<void> {
		const due = model.holds
			.map((hold, index) => ({ hold, index }))
			.filter(({ hold }) => hold.status === "open" && hold.expiresMs <= model.now)
			.sort(
				(a, b) =>
					a.hold.expiresMs - b.hold.expiresMs ||
					(a.hold.id < b.hold.id ? -1 : a.hold.id > b.hold.id ? 1 : 0),
			);
		const expired = await run(
			real,
			(real.services[this.instance] as PolicyHeldService).expireDue(),
		);
		expect(expired.map((record) => record.id)).toEqual(due.map(({ hold }) => hold.id));
		for (const { hold, index } of due) {
			const { next } = predictResolve(hold, model.now, {
				mode: "expire",
				revision: hold.revision,
				requestId: `lapse:${hold.id}`,
				by: "scheduler",
				via: "lapsed",
			});
			applyNext(model, index, next);
			if (this.instance === 0) settleWaiters(model, index);
		}
		await checkAll(model, real);
	}
	toString(): string {
		return `expireDue(via=${this.instance})`;
	}
}

class WaitCommand implements fc.AsyncCommand<Model, Real> {
	constructor(readonly ref: number) {}
	check(model: Model): boolean {
		return model.holds.length > 0;
	}
	async run(model: Model, real: Real): Promise<void> {
		const index = holdIndex(model, this.ref);
		const hold = model.holds[index] as ModelHold;
		const slot: { state: RealWaiterState } = { state: { kind: "pending" } };
		real.waiters.push(slot);
		run(real, (real.services[0] as PolicyHeldService).waitFor(hold.id)).then(
			(result) => {
				slot.state = { kind: "ok", result };
			},
			(error: unknown) => {
				slot.state = { kind: "err", error };
			},
		);
		model.waiters.push({ hold: index, state: { kind: "pending" } });
		if (hold.status === "open" && model.now >= hold.expiresMs) {
			const { next } = predictResolve(hold, model.now, {
				mode: "expire",
				revision: hold.revision,
				requestId: `lapse:${hold.id}`,
				by: "scheduler",
				via: "lapsed",
			});
			applyNext(model, index, next);
		}
		settleWaiters(model, index);
		await checkAll(model, real);
	}
	toString(): string {
		return `waitFor(#${this.ref})`;
	}
}

class AdvanceCommand implements fc.AsyncCommand<Model, Real> {
	constructor(readonly ms: number) {}
	check(): boolean {
		return true;
	}
	async run(model: Model, real: Real): Promise<void> {
		await run(real, TestClock.adjust(this.ms));
		model.now += this.ms;
		const waited = new Set(
			model.waiters
				.filter((waiter) => waiter.state.kind === "pending")
				.map((waiter) => waiter.hold),
		);
		for (const index of [...waited].sort((a, b) => a - b)) {
			const hold = model.holds[index] as ModelHold;
			if (hold.expiresMs > model.now) continue;
			if (hold.status === "open") {
				const { next } = predictResolve(hold, hold.expiresMs, {
					mode: "expire",
					revision: hold.revision,
					requestId: `lapse:${hold.id}`,
					by: "scheduler",
					via: "lapsed",
				});
				applyNext(model, index, next);
			}
			settleWaiters(model, index);
		}
		await checkAll(model, real);
	}
	toString(): string {
		return `advance(${this.ms}ms)`;
	}
}

class MarkDeliveredCommand implements fc.AsyncCommand<Model, Real> {
	constructor(
		readonly ref: number,
		readonly stale: boolean,
		readonly instance: number,
	) {}
	check(model: Model): boolean {
		return model.holds.length > 0;
	}
	async run(model: Model, real: Real): Promise<void> {
		const index = holdIndex(model, this.ref);
		const hold = model.holds[index] as ModelHold;
		const revision = this.stale ? hold.revision - 1 : hold.revision;
		const marked = await run(
			real,
			(real.services[this.instance] as PolicyHeldService).markDelivered(hold.id, revision),
		);
		const expected =
			hold.status === "allowed" && hold.revision === revision && hold.deliveredMs === undefined;
		expect(marked).toBe(expected);
		if (expected) model.holds[index] = { ...hold, deliveredMs: model.now };
		await checkAll(model, real);
	}
	toString(): string {
		return `markDelivered(#${this.ref}, stale=${this.stale}, via=${this.instance})`;
	}
}

class ReopenCommand implements fc.AsyncCommand<Model, Real> {
	check(): boolean {
		return true;
	}
	async run(model: Model, real: Real): Promise<void> {
		await run(real, (real.services[0] as PolicyHeldService).dispose);
		(real.conns[0] as Database).close();
		const conn = openConnection(real.dbPath);
		real.conns[0] = conn;
		real.services[0] = await run(real, makeService(conn, real));
		for (const waiter of model.waiters) {
			if (waiter.state.kind === "pending") waiter.state = { kind: "shutdown" };
		}
		await checkAll(model, real);
	}
	toString(): string {
		return "reopen(primary)";
	}
}

function openConnection(path: string): Database {
	const db = new Database(path, { create: true, strict: true });
	db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF; PRAGMA busy_timeout = 2000;");
	return db;
}

function makeService(db: Database, real: Pick<Real, "trail" | "grants">) {
	return makePolicyHeldService({
		db,
		onHoldResolvedInTx: (_tx, record) => {
			real.trail.push({ id: record.id, status: record.status, revision: record.revision });
		},
		onStandingGrantInTx: (_tx, grant, cause) => {
			real.grants.push({
				cause,
				interaction: grant.source.kind === "card" ? grant.source.interaction : "",
			});
		},
	});
}

const slotArb = fc.integer({ min: 0, max: SLOTS.length - 1 });
const instanceArb = fc.constantFrom(0, 0, 1);
const refArb = fc.nat({ max: 31 });
const modeArb = fc.constantFrom<Mode>(
	"allow_once",
	"allow_always",
	"deny",
	"allow_once",
	"deny",
	"expire",
	"cancel",
);
const noteArb = fc.option(fc.constantFrom("not today", "use staging", "ok‮"), {
	nil: undefined,
});

const holdArb = fc
	.record({
		slot: slotArb,
		variant: fc.constantFrom(0, 0, 0, 1),
		ttl: fc.constantFrom<number | undefined>(undefined, 0, 1, 1_000, 60_000, DAY_MS),
		instance: instanceArb,
	})
	.map(({ slot, variant, ttl, instance }) => new HoldCommand(slot, variant, ttl, instance));
const resolveArb = fc
	.record({
		ref: refArb,
		unknown: fc.integer({ min: 0, max: 15 }).map((value) => value === 0),
		mode: modeArb,
		revisionMode: fc.constantFrom<"current" | "stale" | "ahead" | "omit">(
			"current",
			"current",
			"current",
			"stale",
			"ahead",
			"omit",
		),
		requestId: fc.constantFrom(...REQUEST_IDS),
		actor: fc.constantFrom(0, 0, 1, 2, 3),
		note: noteArb,
		instance: instanceArb,
	})
	.map(
		(value) =>
			new ResolveCommand(
				value.ref,
				value.unknown,
				value.mode,
				value.revisionMode,
				value.requestId,
				value.actor,
				value.note,
				value.instance,
			),
	);
const raceArb = fc
	.record({
		ref: refArb,
		attempts: fc.array(
			fc.record({
				mode: modeArb,
				requestId: fc.constantFrom("req_a", "req_b", "req_c"),
				actor: fc.constantFrom(0, 1, 2),
				instance: fc.constantFrom(0, 1),
			}),
			{ minLength: 2, maxLength: 3 },
		),
	})
	.map(({ ref, attempts }) => new RaceCommand(ref, attempts));
const expireDueArb = instanceArb.map((instance) => new ExpireDueCommand(instance));
const waitArb = refArb.map((ref) => new WaitCommand(ref));
const advanceArb = fc
	.constantFrom(1, 999, 1_000, 59_000, 60_000, DAY_MS, DEFAULT_EXPIRY_MS)
	.map((ms) => new AdvanceCommand(ms));
const markDeliveredArb = fc
	.record({ ref: refArb, stale: fc.boolean(), instance: instanceArb })
	.map(({ ref, stale, instance }) => new MarkDeliveredCommand(ref, stale, instance));
const reopenArb = fc.constant(new ReopenCommand());

const commandArbs = [
	holdArb,
	holdArb,
	holdArb,
	resolveArb,
	resolveArb,
	resolveArb,
	resolveArb,
	raceArb,
	raceArb,
	waitArb,
	waitArb,
	advanceArb,
	advanceArb,
	expireDueArb,
	markDeliveredArb,
	reopenArb,
];

async function runScenario(
	scheduler: fc.Scheduler,
	commands: Iterable<fc.AsyncCommand<Model, Real>>,
): Promise<void> {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "hudson-held-model-")));
	const dbPath = join(dir, "thread.sqlite");
	const runtime = ManagedRuntime.make(TestClock.layer({ warningDelay: "1 hour" }));
	const partial = {
		trail: [] as Real["trail"][number][],
		grants: [] as Real["grants"][number][],
	};
	const conns = [openConnection(dbPath), openConnection(dbPath)];
	const real: Real = {
		dir,
		dbPath,
		runtime,
		scheduler,
		conns,
		services: [],
		trail: partial.trail,
		grants: partial.grants,
		waiters: [],
	};
	try {
		await runtime.runPromise(TestClock.setTime(BASE_MS));
		for (const conn of conns) real.services.push(await runtime.runPromise(makeService(conn, real)));
		const model: Model = { now: BASE_MS, holds: [], grants: [], waiters: [] };
		await fc.asyncModelRun(() => ({ model, real }), commands);
		await new AdvanceCommand(DEFAULT_EXPIRY_MS + DAY_MS).run(model, real);
		await new ExpireDueCommand(1).run(model, real);
		expect(model.holds.every((hold) => hold.status !== "open")).toBe(true);
		expect(model.waiters.every((waiter) => waiter.state.kind !== "pending")).toBe(true);
	} finally {
		for (const service of real.services) await runtime.runPromise(service.dispose);
		await runtime.dispose();
		for (const conn of real.conns) conn.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("policy held-call lifecycle model", () => {
	test("held calls resolve exactly once through CAS across connections, waiters and a controlled clock", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.scheduler(),
				fc.commands(commandArbs, { maxCommands: 32, size: "max" }),
				(s, cmds) => runScenario(s, cmds),
			),
			{ seed, numRuns, endOnFailure: true },
		);
	}, 60_000);
});
