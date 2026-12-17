import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectId } from "@hudson/protocol/ids";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as fc from "fast-check";
import {
	type ApplyRequest,
	DEFAULT_REINSTATE_WINDOW_MS,
	openProjectHomeScoped,
	type ProjectGrantClaims,
	type ProjectHomeService,
	type ProjectOutcome,
	STAFF_SEAT_STATES,
	type StaffSeatState,
} from "../src/index.ts";

const seed = Number(process.env.FC_SEED ?? 0x5eed0003);
const PROJECT_ID = Schema.decodeSync(ProjectId)("proj_01J1ABCDEFGHJKMNPQRSTVWXYZ");
const HOST_ID = "host_primary";
const START_MS = 1_765_000_000_000;
const DAY_MS = 86_400_000;
const SEATS = ["st_a", "st_b", "st_c", "st_d"] as const;
const WORK = ["wk_1", "wk_2"] as const;
const AREAS = ["alpha", "beta", "gamma", "delta"] as const;
const ROLES = ["backend-engineer", "designer", "reviewer"] as const;
// invariant(BP04 §AD-26): the seat lifecycle exactly as specified; the model checks the home against this table, not against the exported one
const SPEC_SEAT_TRANSITIONS: Readonly<Record<StaffSeatState, readonly StaffSeatState[]>> = {
	proposed: ["onboarding", "rejected"],
	onboarding: ["active", "retiring"],
	rejected: [],
	active: ["paused", "retiring", "replacing"],
	paused: ["active", "retiring"],
	replacing: ["active"],
	retiring: ["retired"],
	retired: ["active", "archived"],
	archived: [],
};
const PENDING_STATES: readonly StaffSeatState[] = [
	"proposed",
	"onboarding",
	"active",
	"paused",
	"replacing",
];

const createdDirs: string[] = [];
afterAll(() => {
	for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true });
});

function privateHomePath(): string {
	const dir = mkdtempSync(join(tmpdir(), "hudson-seat-model-"));
	chmodSync(dir, 0o700);
	createdDirs.push(dir);
	const inner = join(dir, "home");
	mkdirSync(inner, { mode: 0o700 });
	return join(inner, "project.sqlite");
}

function neighbourSeat(seat: string): string {
	const index = SEATS.indexOf(seat as (typeof SEATS)[number]);
	return SEATS[(index + 1) % SEATS.length] ?? SEATS[0];
}

type ActorKind = "owner" | "mgrA" | "mgrB" | "staffOwn" | "staffOther";

interface Actor {
	readonly seat: "owner" | "manager" | "staff";
	readonly actorId: string;
	readonly seatId?: string;
}

function resolveActor(kind: ActorKind, targetSeat: string): Actor {
	switch (kind) {
		case "owner":
			return { seat: "owner", actorId: "owner_1" };
		case "mgrA":
			return { seat: "manager", actorId: "mgr_a" };
		case "mgrB":
			return { seat: "manager", actorId: "mgr_b" };
		case "staffOwn":
			return { seat: "staff", actorId: `staff_${targetSeat}`, seatId: targetSeat };
		case "staffOther": {
			const other = neighbourSeat(targetSeat);
			return { seat: "staff", actorId: `staff_${other}`, seatId: other };
		}
	}
}

function grantFor(actor: Actor): ProjectGrantClaims {
	return {
		issuer: "hudson:host:primary",
		actorId: actor.actorId,
		seat: actor.seat,
		...(actor.seatId !== undefined ? { seatId: actor.seatId } : {}),
		threadId: "thr_01J1ABCDEFGHJKMNPQRSTVWXYZ",
		projectId: PROJECT_ID,
		hostId: HOST_ID,
		homeEpoch: 1,
		audience: ["owner", "manager", "*"],
		allowedOps: ["*"],
	};
}

interface SeatModel {
	readonly state: StaffSeatState;
	readonly role: string;
	readonly generation: number;
	readonly version: number;
	readonly areas: readonly string[];
	readonly pauseOwner: string | null;
	readonly reinstateUntil: number | null;
}

interface HandoverModel {
	readonly seat: string;
	readonly toGeneration: number;
	readonly artifact: string | null;
	readonly state: "open" | "completed" | "cancelled";
}

interface WorkModel {
	readonly status: string;
	readonly version: number;
	readonly revision: number;
	readonly assignee: string | null;
}

interface Receipt {
	readonly request: ModelRequest;
	readonly outcome: Extract<ProjectOutcome, { status: "ok" }>;
}

interface Model {
	seats: ReadonlyMap<string, SeatModel>;
	handovers: ReadonlyMap<string, HandoverModel>;
	claims: ReadonlyMap<string, string>;
	work: ReadonlyMap<string, WorkModel>;
	opSeq: number;
	nowMs: number;
	receipts: readonly Receipt[];
	nextRequest: number;
}

interface ModelRequest {
	readonly requestId: string;
	readonly actor: Actor;
	readonly op: "staff_propose" | "staff_transition" | "work_create" | "work_assign";
	readonly args: Readonly<Record<string, unknown>>;
}

type Predicted =
	| { readonly status: "ok"; readonly result: Record<string, unknown> }
	| { readonly status: "refused"; readonly code: string };

interface Step {
	readonly predicted: Predicted;
	readonly next: Model;
}

function refuse(model: Model, code: string): Step {
	return { predicted: { status: "refused", code }, next: model };
}

function withSeat(model: Model, id: string, seat: SeatModel): Model {
	const seats = new Map(model.seats);
	seats.set(id, seat);
	return { ...model, seats };
}

function claimConflict(model: Model, seatId: string, areas: readonly string[]): boolean {
	return areas.some((area) => {
		const owner = model.claims.get(area);
		return owner !== undefined && owner !== seatId;
	});
}

function predict(model: Model, request: ModelRequest): Step {
	const a = request.args;
	const actor = request.actor;
	const committed = (next: Model, result: Record<string, unknown>): Step => ({
		predicted: { status: "ok", result },
		next: { ...next, opSeq: model.opSeq + 1 },
	});
	switch (request.op) {
		case "staff_propose": {
			if (actor.seat === "staff") return refuse(model, "wrong_seat");
			const seatId = String(a.seatId);
			const role = String(a.roleId);
			if (!(ROLES as readonly string[]).includes(role)) return refuse(model, "invalid_role");
			if (model.seats.has(seatId)) return refuse(model, "conflict");
			const areas = (a.areas as readonly string[]).map((area) => area.trim().toLowerCase());
			if (claimConflict(model, seatId, areas)) return refuse(model, "area_conflict");
			if (typeof a.maxSeats === "number") {
				const pending = [...model.seats.values()].filter((s) =>
					PENDING_STATES.includes(s.state),
				).length;
				if (pending >= a.maxSeats) return refuse(model, "owner_limit");
			}
			return committed(
				withSeat(model, seatId, {
					state: "proposed",
					role,
					generation: 1,
					version: 1,
					areas,
					pauseOwner: null,
					reinstateUntil: null,
				}),
				{ seatId, state: "proposed", version: 1 },
			);
		}
		case "staff_transition": {
			const seatId = String(a.seatId);
			const seat = model.seats.get(seatId);
			if (seat === undefined) return refuse(model, "unknown_seat");
			const to = String(a.toState) as StaffSeatState;
			const handoverId = typeof a.handoverId === "string" ? a.handoverId : undefined;
			if (actor.seat === "staff") {
				const ownHandover =
					actor.seatId === seatId &&
					((seat.state === "active" && to === "replacing") ||
						(seat.state === "replacing" &&
							to === "active" &&
							handoverId !== undefined &&
							handoverId.length > 0));
				if (!ownHandover) return refuse(model, "wrong_seat");
			}
			if (a.expectedVersion !== seat.version) return refuse(model, "stale_version");
			if (seat.state === "archived" || seat.state === "rejected") {
				return refuse(model, "seat_closed");
			}
			if (!SPEC_SEAT_TRANSITIONS[seat.state].includes(to)) {
				return refuse(model, "invalid_transition");
			}
			if (seat.state === "paused" && to === "active") {
				const resumer =
					seat.pauseOwner === null || seat.pauseOwner === actor.actorId || actor.seat === "owner";
				if (!resumer) return refuse(model, "wrong_seat");
			}
			if (seat.state === "retired" && to === "active") {
				if (seat.reinstateUntil !== null && model.nowMs > seat.reinstateUntil) {
					return refuse(model, "reinstate_expired");
				}
			}
			let claims = new Map(model.claims);
			let handovers = new Map(model.handovers);
			let generation = seat.generation;
			let pauseOwner = seat.pauseOwner;
			let reinstateUntil = seat.reinstateUntil;
			const claimAll = (): boolean => {
				if (claimConflict({ ...model, claims }, seatId, seat.areas)) return false;
				for (const area of seat.areas) claims.set(area, seatId);
				return true;
			};
			const releaseAll = () => {
				claims = new Map([...claims].filter(([, owner]) => owner !== seatId));
			};
			const cancelOpen = () => {
				handovers = new Map(
					[...handovers].map(([id, h]) => [
						id,
						h.seat === seatId && h.state === "open" ? { ...h, state: "cancelled" as const } : h,
					]),
				);
			};
			if (seat.state === "proposed" && to === "onboarding" && !claimAll()) {
				return refuse(model, "area_conflict");
			}
			if (to === "paused") pauseOwner = actor.actorId;
			if (to === "active") {
				pauseOwner = null;
				reinstateUntil = null;
				if (seat.state === "retired" && !claimAll()) return refuse(model, "area_conflict");
				if (seat.state === "replacing") {
					if (a.cancelReplacement === true) {
						cancelOpen();
					} else {
						if (handoverId === undefined || handoverId.length === 0) {
							return refuse(model, "missing_handover");
						}
						const handover = handovers.get(handoverId);
						if (
							handover === undefined ||
							handover.seat !== seatId ||
							handover.toGeneration !== seat.generation
						) {
							return refuse(model, "invalid_handover");
						}
						const artifact =
							typeof a.handoverArtifactRef === "string" ? a.handoverArtifactRef : handover.artifact;
						if (artifact === null) return refuse(model, "missing_handover_artifact");
						handovers.set(handoverId, { ...handover, artifact, state: "completed" });
					}
				}
			}
			if (to === "replacing") {
				generation = seat.generation + 1;
				if (handoverId !== undefined && handoverId.length > 0) {
					if (handovers.has(handoverId)) return refuse(model, "conflict");
					handovers.set(handoverId, {
						seat: seatId,
						toGeneration: generation,
						artifact: typeof a.handoverArtifactRef === "string" ? a.handoverArtifactRef : null,
						state: "open",
					});
				}
			}
			if (to === "retired") {
				releaseAll();
				reinstateUntil = model.nowMs + DEFAULT_REINSTATE_WINDOW_MS;
			}
			if (to === "archived" || to === "rejected") releaseAll();
			const nextSeat: SeatModel = {
				...seat,
				state: to,
				generation,
				version: seat.version + 1,
				pauseOwner,
				reinstateUntil,
			};
			return committed(
				{ ...withSeat(model, seatId, nextSeat), claims, handovers },
				{ seatId, state: to, generation, version: nextSeat.version },
			);
		}
		case "work_create": {
			const id = String(a.workItemId);
			if (model.work.has(id)) return refuse(model, "conflict");
			const work = new Map(model.work);
			work.set(id, { status: "queued", version: 1, revision: 1, assignee: null });
			return committed({ ...model, work }, { workItemId: id, status: "queued", version: 1 });
		}
		case "work_assign": {
			if (actor.seat === "staff") return refuse(model, "wrong_seat");
			const id = String(a.workItemId);
			const item = model.work.get(id);
			if (item === undefined) return refuse(model, "unknown_work_item");
			if (a.expectedVersion !== item.version) return refuse(model, "stale_version");
			const seatId = String(a.seatId);
			const seat = model.seats.get(seatId);
			if (seat === undefined) return refuse(model, "unknown_seat");
			if (seat.state !== "active") return refuse(model, "inactive_assignee");
			const next: WorkModel = {
				status: "in_progress",
				version: item.version + 1,
				revision: item.revision + 1,
				assignee: seatId,
			};
			const work = new Map(model.work);
			work.set(id, next);
			return committed(
				{ ...model, work },
				{
					workItemId: id,
					assigneeSeatId: seatId,
					revision: next.revision,
					version: next.version,
				},
			);
		}
	}
}

interface Real {
	home: ProjectHomeService;
	scope: Scope.Closeable;
	readonly path: string;
	readonly clock: { nowMs: number };
	lastSnapshot?: Snapshot;
}

function fixedClock(state: { nowMs: number }): Clock.Clock {
	return {
		currentTimeMillisUnsafe: () => state.nowMs,
		currentTimeMillis: Effect.sync(() => state.nowMs),
		currentTimeNanosUnsafe: () => BigInt(state.nowMs) * 1_000_000n,
		currentTimeNanos: Effect.sync(() => BigInt(state.nowMs) * 1_000_000n),
		monotonicTimeNanosUnsafe: () => process.hrtime.bigint(),
		monotonicTimeNanos: Effect.sync(() => process.hrtime.bigint()),
		sleep: (duration) =>
			Effect.promise(
				() =>
					new Promise<void>((resolve) => {
						setTimeout(resolve, Duration.toMillis(duration));
					}),
			),
	};
}

async function openHome(
	path: string,
	clock: { nowMs: number },
): Promise<{ home: ProjectHomeService; scope: Scope.Closeable }> {
	const scope = await Effect.runPromise(Scope.make());
	const home = await Effect.runPromise(
		openProjectHomeScoped(path).pipe(
			Scope.provide(scope),
			Effect.provideService(Clock.Clock, fixedClock(clock)),
		),
	);
	return { home, scope };
}

async function closeHome(real: Real): Promise<void> {
	await Effect.runPromise(Scope.close(real.scope, Exit.void));
}

function toApply(request: ModelRequest): ApplyRequest {
	return {
		requestId: request.requestId,
		op: request.op,
		args: { ...request.args },
		grant: grantFor(request.actor),
	};
}

async function send(real: Real, request: ModelRequest): Promise<ProjectOutcome> {
	return Effect.runPromise(real.home.apply(toApply(request)));
}

function matches(predicted: Predicted, observed: ProjectOutcome, opSeq: number): boolean {
	if (predicted.status === "refused") {
		return observed.status === "refused" && observed.code === predicted.code;
	}
	if (observed.status !== "ok" || observed.replayed || observed.opSeq !== opSeq) return false;
	return Object.entries(predicted.result).every(
		([key, value]) => JSON.stringify(observed.result[key]) === JSON.stringify(value),
	);
}

function describeOutcome(outcome: ProjectOutcome): string {
	return outcome.status === "refused"
		? `refused:${outcome.code}`
		: `${outcome.status}:${JSON.stringify(outcome.result)}`;
}

function apply(model: Model, request: ModelRequest, observed: ProjectOutcome): void {
	const step = predict(model, request);
	if (!matches(step.predicted, observed, model.opSeq + 1)) {
		throw new Error(
			`${request.op} ${JSON.stringify(request.args)} by ${request.actor.actorId}: expected ${JSON.stringify(step.predicted)}, observed ${describeOutcome(observed)}`,
		);
	}
	Object.assign(model, step.next);
	if (observed.status === "ok") {
		model.receipts = [...model.receipts, { request, outcome: observed }];
	}
}

interface SeatSnapshot {
	readonly state: StaffSeatState;
	readonly role: string;
	readonly generation: number;
	readonly version: number;
	readonly pauseOwner: string | null;
	readonly reinstateUntil: number | null;
}

interface Snapshot {
	readonly headSeq: number;
	readonly seats: ReadonlyMap<string, SeatSnapshot>;
	readonly work: ReadonlyMap<string, WorkModel>;
}

async function snapshot(real: Real): Promise<Snapshot> {
	const staff = await Effect.runPromise(
		real.home.read({ view: "staff", callerAudience: ["owner"], limit: 100 }),
	);
	const seats = new Map<string, SeatSnapshot>();
	for (const raw of staff.page.items) {
		const row = raw as Record<string, unknown>;
		const id = String(row.id);
		const profile = await Effect.runPromise(
			real.home.read({ view: "staff_profile", id, callerAudience: ["owner"] }),
		);
		const detail = profile.page.items[0] as Record<string, unknown>;
		seats.set(id, {
			state: row.state as StaffSeatState,
			role: String(row.role),
			generation: Number(row.generation),
			version: Number(row.version),
			pauseOwner: (detail.pause_owner_id as string | null) ?? null,
			reinstateUntil: (detail.reinstate_until as number | null) ?? null,
		});
	}
	const workPage = await Effect.runPromise(
		real.home.read({ view: "work", callerAudience: ["owner"], limit: 100 }),
	);
	const work = new Map<string, WorkModel>();
	for (const raw of workPage.page.items) {
		const row = raw as Record<string, unknown>;
		work.set(String(row.id), {
			status: String(row.status),
			version: Number(row.version),
			revision: Number(row.revision),
			assignee: (row.assignee_seat_id as string | null) ?? null,
		});
	}
	return { headSeq: staff.headSeq, seats, work };
}

const TERMINAL: readonly StaffSeatState[] = ["archived", "rejected"];

async function verify(model: Model, real: Real): Promise<void> {
	const snap = await snapshot(real);
	expect(snap.headSeq).toBe(model.opSeq);
	expect([...snap.seats.keys()].sort()).toEqual([...model.seats.keys()].sort());
	for (const [id, seat] of model.seats) {
		expect({ id, ...snap.seats.get(id) }).toEqual({
			id,
			state: seat.state,
			role: seat.role,
			generation: seat.generation,
			version: seat.version,
			pauseOwner: seat.pauseOwner,
			reinstateUntil: seat.reinstateUntil,
		});
	}
	expect(Object.fromEntries(snap.work)).toEqual(Object.fromEntries(model.work));
	const areaOwners = new Map<string, string>();
	for (const [id, seat] of model.seats) {
		if (!["onboarding", "active", "paused", "replacing", "retiring"].includes(seat.state)) continue;
		for (const area of seat.areas) {
			expect(areaOwners.get(area) ?? id).toBe(id);
			areaOwners.set(area, id);
		}
	}
	const previous = real.lastSnapshot;
	if (previous !== undefined) {
		expect(snap.headSeq).toBeGreaterThanOrEqual(previous.headSeq);
		for (const [id, before] of previous.seats) {
			const after = snap.seats.get(id);
			expect(after).toBeDefined();
			if (after === undefined) continue;
			if (TERMINAL.includes(before.state)) expect(after).toEqual(before);
			if (after.version === before.version) {
				expect(after).toEqual(before);
				continue;
			}
			expect(after.version).toBeGreaterThan(before.version);
			expect(after.generation).toBeGreaterThanOrEqual(before.generation);
			if (after.version === before.version + 1) {
				expect(SPEC_SEAT_TRANSITIONS[before.state]).toContain(after.state);
				expect(after.generation).toBe(
					after.state === "replacing" ? before.generation + 1 : before.generation,
				);
			}
		}
		for (const [id, before] of previous.work) {
			const after = snap.work.get(id);
			expect(after).toBeDefined();
			if (after === undefined || after.assignee === null || after.assignee === before.assignee) {
				continue;
			}
			const seatBefore = previous.seats.get(after.assignee);
			const seatAfter = snap.seats.get(after.assignee);
			if (seatBefore !== undefined && seatBefore.version === seatAfter?.version) {
				expect(seatAfter.state).toBe("active");
			}
		}
	}
	real.lastSnapshot = snap;
}

interface Pick {
	readonly index: number;
	readonly known: boolean;
}

function resolvePick<T extends string>(
	pool: readonly T[],
	existing: Iterable<string>,
	pick: Pick,
): T {
	const known = [...existing].sort() as T[];
	const source = pick.known && known.length > 0 ? known : pool;
	return source[pick.index % source.length] as T;
}

function liveSeats(model: Model): readonly string[] {
	const live = [...model.seats]
		.filter(([, seat]) => seat.state !== "archived" && seat.state !== "rejected")
		.map(([id]) => id);
	return live.length > 0 ? live : [...model.seats.keys()];
}

interface TransitionSpec {
	readonly seat: Pick;
	readonly actor: ActorKind;
	readonly legal: boolean;
	readonly pick: number;
	readonly versionDelta: number;
	readonly handover: "own" | "stale" | "foreign" | "reused" | "none";
	readonly artifact: boolean;
	readonly cancel: boolean;
}

function mintRequestId(model: Model): string {
	model.nextRequest += 1;
	return `req_${model.nextRequest}`;
}

function buildTransition(model: Model, spec: TransitionSpec, requestId: string): ModelRequest {
	const seatId = resolvePick(SEATS, liveSeats(model), spec.seat);
	const seat = model.seats.get(seatId);
	const state = seat?.state ?? "proposed";
	const legalTargets = SPEC_SEAT_TRANSITIONS[state];
	const toState =
		spec.legal && legalTargets.length > 0
			? legalTargets[spec.pick % legalTargets.length]
			: STAFF_SEAT_STATES[spec.pick % STAFF_SEAT_STATES.length];
	const generation = seat?.generation ?? 1;
	let handoverId: string | undefined;
	const issued = [...model.handovers.keys()].sort();
	if (toState === "replacing") {
		handoverId =
			spec.handover === "none"
				? undefined
				: spec.handover === "reused" && issued.length > 0
					? issued[spec.pick % issued.length]
					: `ho_${seatId}_${generation + 1}`;
	} else if (spec.handover === "own") {
		handoverId = `ho_${seatId}_${generation}`;
	} else if (spec.handover === "stale") {
		handoverId = `ho_${seatId}_${generation - 1}`;
	} else if (spec.handover === "reused" && issued.length > 0) {
		handoverId = issued[spec.pick % issued.length];
	} else if (spec.handover === "foreign") {
		const other = neighbourSeat(seatId);
		handoverId = `ho_${other}_${model.seats.get(other)?.generation ?? 1}`;
	}
	return {
		requestId,
		actor: resolveActor(spec.actor, seatId),
		op: "staff_transition",
		args: {
			seatId,
			expectedVersion: (seat?.version ?? 1) + spec.versionDelta,
			toState,
			...(handoverId !== undefined ? { handoverId } : {}),
			...(spec.artifact && handoverId !== undefined
				? { handoverArtifactRef: `art_${handoverId}_${requestId}` }
				: {}),
			...(spec.cancel ? { cancelReplacement: true } : {}),
		},
	};
}

interface AssignSpec {
	readonly work: Pick;
	readonly seat: Pick;
	readonly actor: ActorKind;
	readonly versionDelta: number;
}

function buildAssign(model: Model, spec: AssignSpec, requestId: string): ModelRequest {
	const seatId = resolvePick(SEATS, liveSeats(model), spec.seat);
	const workItemId = resolvePick(WORK, model.work.keys(), spec.work);
	return {
		requestId,
		actor: resolveActor(spec.actor, seatId),
		op: "work_assign",
		args: {
			workItemId,
			expectedVersion: (model.work.get(workItemId)?.version ?? 1) + spec.versionDelta,
			seatId,
			runId: `run_${requestId}`,
		},
	};
}

abstract class HomeCommand implements fc.AsyncCommand<Model, Real> {
	protected label = "";
	check(_model: Readonly<Model>): boolean {
		return true;
	}
	abstract execute(model: Model, real: Real): Promise<void>;
	async run(model: Model, real: Real): Promise<void> {
		await this.execute(model, real);
		await verify(model, real);
	}
	toString(): string {
		return this.label;
	}
}

class ProposeCommand extends HomeCommand {
	constructor(
		readonly seat: string,
		readonly role: string,
		readonly areas: readonly string[],
		readonly maxSeats: number | undefined,
		readonly actor: ActorKind,
	) {
		super();
	}
	async execute(model: Model, real: Real): Promise<void> {
		const request: ModelRequest = {
			requestId: mintRequestId(model),
			actor: resolveActor(this.actor, this.seat),
			op: "staff_propose",
			args: {
				seatId: this.seat,
				roleId: this.role,
				areas: this.areas,
				...(this.maxSeats !== undefined ? { maxSeats: this.maxSeats } : {}),
			},
		};
		this.label = `propose(${JSON.stringify(request.args)}, ${request.actor.actorId})`;
		apply(model, request, await send(real, request));
	}
}

class TransitionCommand extends HomeCommand {
	constructor(readonly spec: TransitionSpec) {
		super();
	}
	override check(model: Readonly<Model>): boolean {
		return !this.spec.seat.known || model.seats.size > 0;
	}
	async execute(model: Model, real: Real): Promise<void> {
		const request = buildTransition(model, this.spec, mintRequestId(model));
		this.label = `transition(${JSON.stringify(request.args)}, ${request.actor.actorId})`;
		apply(model, request, await send(real, request));
	}
}

class WorkCreateCommand extends HomeCommand {
	constructor(
		readonly work: string,
		readonly actor: ActorKind,
	) {
		super();
	}
	async execute(model: Model, real: Real): Promise<void> {
		const request: ModelRequest = {
			requestId: mintRequestId(model),
			actor: resolveActor(this.actor, SEATS[0]),
			op: "work_create",
			args: { workItemId: this.work, title: `Work ${this.work}`, brief: "Model-driven item" },
		};
		this.label = `workCreate(${this.work}, ${request.actor.actorId})`;
		apply(model, request, await send(real, request));
	}
}

class WorkAssignCommand extends HomeCommand {
	constructor(readonly spec: AssignSpec) {
		super();
	}
	override check(model: Readonly<Model>): boolean {
		return !this.spec.seat.known || (model.seats.size > 0 && model.work.size > 0);
	}
	async execute(model: Model, real: Real): Promise<void> {
		const request = buildAssign(model, this.spec, mintRequestId(model));
		this.label = `workAssign(${JSON.stringify(request.args)}, ${request.actor.actorId})`;
		apply(model, request, await send(real, request));
	}
}

class ReplayCommand extends HomeCommand {
	constructor(
		readonly index: number,
		readonly mode: "same" | "otherArgs" | "otherActor",
	) {
		super();
	}
	override check(model: Readonly<Model>): boolean {
		return model.receipts.length > 0;
	}
	async execute(model: Model, real: Real): Promise<void> {
		const receipt = model.receipts[this.index % model.receipts.length];
		if (receipt === undefined) return;
		const original = receipt.request;
		const request: ModelRequest =
			this.mode === "same"
				? original
				: this.mode === "otherArgs"
					? { ...original, args: { ...original.args, note: "changed" } }
					: {
							...original,
							actor:
								original.actor.actorId === "mgr_b"
									? { seat: "manager", actorId: "mgr_a" }
									: { seat: "manager", actorId: "mgr_b" },
						};
		this.label = `replay(${this.mode}, ${original.requestId})`;
		const observed = await send(real, request);
		if (this.mode === "same") {
			expect(observed.status).toBe("ok");
			if (observed.status !== "ok") return;
			expect(observed.replayed).toBe(true);
			expect(observed.opSeq).toBe(receipt.outcome.opSeq);
			expect(observed.result).toEqual(receipt.outcome.result);
		} else {
			expect(observed.status).toBe("refused");
			if (observed.status === "refused") expect(observed.code).toBe("idempotency_conflict");
		}
	}
}

class AdvanceTimeCommand extends HomeCommand {
	constructor(readonly days: number) {
		super();
	}
	async execute(model: Model, real: Real): Promise<void> {
		this.label = `advance(${this.days}d)`;
		model.nowMs += this.days * DAY_MS;
		real.clock.nowMs = model.nowMs;
	}
}

class ReopenCommand extends HomeCommand {
	async execute(_model: Model, real: Real): Promise<void> {
		this.label = "reopen";
		await closeHome(real);
		const reopened = await openHome(real.path, real.clock);
		real.home = reopened.home;
		real.scope = reopened.scope;
	}
}

type RaceSpec =
	| { readonly kind: "transition"; readonly spec: TransitionSpec }
	| { readonly kind: "assign"; readonly spec: AssignSpec };

function permutations<T>(items: readonly T[]): T[][] {
	if (items.length <= 1) return [[...items]];
	return items.flatMap((item, index) =>
		permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
			item,
			...rest,
		]),
	);
}

class RaceCommand extends HomeCommand {
	constructor(
		readonly seat: Pick,
		readonly attempts: readonly RaceSpec[],
		readonly scheduler: fc.Scheduler,
	) {
		super();
	}
	override check(model: Readonly<Model>): boolean {
		return model.seats.size > 0;
	}
	async execute(model: Model, real: Real): Promise<void> {
		const requests = this.attempts.map((attempt) =>
			attempt.kind === "transition"
				? buildTransition(model, { ...attempt.spec, seat: this.seat }, mintRequestId(model))
				: buildAssign(model, { ...attempt.spec, seat: this.seat }, mintRequestId(model)),
		);
		this.label = `race(${requests
			.map((r) => `${r.requestId}:${r.op}${JSON.stringify(r.args)}@${r.actor.actorId}`)
			.join(" | ")})`;
		const pending = requests.map((request) =>
			this.scheduler
				.schedule(Promise.resolve(request.requestId), request.requestId)
				.then(() => send(real, request)),
		);
		await this.scheduler.waitAll();
		const observed = await Promise.all(pending);
		const order = requests.map((_, index) => index);
		for (const permutation of permutations(order)) {
			let candidate: Model = model;
			let consistent = true;
			for (const index of permutation) {
				const request = requests[index];
				const outcome = observed[index];
				if (request === undefined || outcome === undefined) {
					consistent = false;
					break;
				}
				const step = predict(candidate, request);
				if (!matches(step.predicted, outcome, candidate.opSeq + 1)) {
					consistent = false;
					break;
				}
				candidate = {
					...step.next,
					receipts:
						outcome.status === "ok"
							? [...candidate.receipts, { request, outcome }]
							: candidate.receipts,
				};
			}
			if (consistent) {
				const winners = new Map<string, number>();
				requests.forEach((request, index) => {
					if (observed[index]?.status !== "ok") return;
					const subject = `${request.op}:${String(request.args.workItemId ?? request.args.seatId)}`;
					winners.set(subject, (winners.get(subject) ?? 0) + 1);
				});
				for (const count of winners.values()) expect(count).toBe(1);
				Object.assign(model, candidate);
				return;
			}
		}
		throw new Error(
			`race outcomes are not linearizable: ${observed.map(describeOutcome).join(" | ")}`,
		);
	}
}

const seatArb = fc.constantFrom(...SEATS);
const pickArb: fc.Arbitrary<Pick> = fc.record({
	index: fc.nat({ max: 11 }),
	known: fc.oneof(
		{ weight: 8, arbitrary: fc.constant(true) },
		{ weight: 1, arbitrary: fc.constant(false) },
	),
});
const actorArb = fc.oneof(
	{ weight: 8, arbitrary: fc.constantFrom<ActorKind>("owner", "mgrA", "mgrB") },
	{ weight: 1, arbitrary: fc.constantFrom<ActorKind>("staffOwn", "staffOther") },
);
const versionDeltaArb = fc.oneof(
	{ weight: 8, arbitrary: fc.constant(0) },
	{ weight: 1, arbitrary: fc.constantFrom(-1, 1) },
);
const transitionSpecArb: fc.Arbitrary<TransitionSpec> = fc.record({
	seat: pickArb,
	actor: actorArb,
	legal: fc.oneof(
		{ weight: 5, arbitrary: fc.constant(true) },
		{ weight: 1, arbitrary: fc.constant(false) },
	),
	pick: fc.oneof(
		{ weight: 2, arbitrary: fc.constant(0) },
		{ weight: 3, arbitrary: fc.nat({ max: 17 }) },
	),
	versionDelta: versionDeltaArb,
	handover: fc.oneof(
		{ weight: 6, arbitrary: fc.constant("own" as const) },
		{
			weight: 1,
			arbitrary: fc.constantFrom(
				"stale" as const,
				"foreign" as const,
				"reused" as const,
				"none" as const,
			),
		},
	),
	artifact: fc.boolean(),
	cancel: fc.oneof(
		{ weight: 5, arbitrary: fc.constant(false) },
		{ weight: 1, arbitrary: fc.constant(true) },
	),
});
const assignSpecArb: fc.Arbitrary<AssignSpec> = fc.record({
	work: pickArb,
	seat: pickArb,
	actor: actorArb,
	versionDelta: versionDeltaArb,
});

const commandArbs = [
	fc
		.record({
			seat: seatArb,
			role: fc.oneof(
				{ weight: 8, arbitrary: fc.constantFrom<string>(...ROLES) },
				{ weight: 1, arbitrary: fc.constant("no-such-role") },
			),
			areas: fc.uniqueArray(fc.constantFrom(...AREAS), { minLength: 1, maxLength: 2 }),
			maxSeats: fc.option(fc.constantFrom(1, 2, 3), { nil: undefined }),
			actor: actorArb,
		})
		.map((r) => new ProposeCommand(r.seat, r.role, r.areas, r.maxSeats, r.actor)),
	...Array.from({ length: 6 }, () => transitionSpecArb.map((spec) => new TransitionCommand(spec))),
	fc
		.record({ work: fc.constantFrom(...WORK), actor: actorArb })
		.map((r) => new WorkCreateCommand(r.work, r.actor)),
	assignSpecArb.map((spec) => new WorkAssignCommand(spec)),
	fc
		.record({
			index: fc.nat({ max: 40 }),
			mode: fc.constantFrom(
				"same" as const,
				"same" as const,
				"otherArgs" as const,
				"otherActor" as const,
			),
		})
		.map((r) => new ReplayCommand(r.index, r.mode)),
	fc.constantFrom(1, 31).map((days) => new AdvanceTimeCommand(days)),
	fc.constant(null).map(() => new ReopenCommand()),
	fc
		.record({
			seat: pickArb,
			attempts: fc.array(
				fc.oneof(
					{
						weight: 3,
						arbitrary: transitionSpecArb.map((spec) => ({ kind: "transition" as const, spec })),
					},
					{
						weight: 1,
						arbitrary: assignSpecArb.map((spec) => ({ kind: "assign" as const, spec })),
					},
				),
				{ minLength: 2, maxLength: 3 },
			),
			scheduler: fc.scheduler(),
		})
		.map((r) => new RaceCommand(r.seat, r.attempts, r.scheduler)),
];

async function setupReal(): Promise<{ model: Model; real: Real }> {
	const clock = { nowMs: START_MS };
	const path = privateHomePath();
	const opened = await openHome(path, clock);
	const init = await Effect.runPromise(
		opened.home.apply({
			requestId: "req_init",
			op: "project_init",
			args: { projectId: PROJECT_ID, name: "Seat Model" },
			grant: grantFor({ seat: "owner", actorId: "owner_1" }),
		}),
	);
	expect(init.status).toBe("ok");
	return {
		model: {
			seats: new Map(),
			handovers: new Map(),
			claims: new Map(),
			work: new Map(),
			opSeq: 1,
			nowMs: START_MS,
			receipts: [],
			nextRequest: 0,
		},
		real: { home: opened.home, scope: opened.scope, path, clock },
	};
}

function stepTo(pick: number, overrides: Partial<TransitionSpec> = {}): TransitionCommand {
	return new TransitionCommand({
		seat: { index: 0, known: true },
		actor: "owner",
		legal: true,
		pick,
		versionDelta: 0,
		handover: "own",
		artifact: true,
		cancel: false,
		...overrides,
	});
}

describe("project seat and work lifecycle model", () => {
	test("ProjectHome seat/work operations match the AD-26 seat state machine under sequential and racing CAS submissions", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.commands(commandArbs, { maxCommands: 80, size: "max" }),
				async (commands) => {
					const setup = await setupReal();
					try {
						await fc.asyncModelRun(() => setup, commands);
					} finally {
						await closeHome(setup.real);
					}
				},
			),
			{
				seed,
				numRuns: 35,
				examples: [
					[[new WorkCreateCommand("wk_1", "owner"), new WorkCreateCommand("wk_1", "mgrA")]],
					[
						[
							new ProposeCommand("st_a", "backend-engineer", ["alpha"], undefined, "owner"),
							stepTo(0),
							stepTo(0),
							stepTo(2),
							stepTo(0, { cancel: true }),
							stepTo(2, { handover: "reused" }),
						],
					],
					[
						[
							new ProposeCommand("st_a", "backend-engineer", ["alpha"], undefined, "owner"),
							new ProposeCommand("st_b", "designer", ["beta"], undefined, "owner"),
							stepTo(0),
							stepTo(0),
							stepTo(2),
							stepTo(1, { legal: false, pick: STAFF_SEAT_STATES.indexOf("retiring") }),
						],
					],
					[
						[
							new ProposeCommand("st_a", "backend-engineer", ["alpha"], undefined, "owner"),
							new ProposeCommand("st_a", "designer", ["beta"], undefined, "mgrB"),
						],
					],
				],
			},
		);
	}, 120_000);
});
