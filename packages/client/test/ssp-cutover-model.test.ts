import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as fc from "fast-check";
import {
	type CarrierKind,
	createSspSessionPool,
	SspCutoverError,
	type SspSessionPoolService,
	type SspSubFrame,
	type SspSubscriptionRecord,
	type SspWireAdapter,
} from "../src/index.ts";

const SEED = Number(process.env.FC_SEED ?? 0x5eed0002);
const NUM_RUNS = Number(process.env.FC_RUNS ?? 5000);
const TOPICS = ["thread/a", "thread/b", "thread/c", "directory"] as const;
const MAX_CALLS = 2;

interface Model {
	readonly logs: Map<string, string[]>;
	readonly subscribed: Set<string>;
	staging: boolean;
	mutations: number;
}

interface RouteState {
	established: boolean;
	seq: number;
	deliveredUpto: number;
	subscribedCursor: string | null;
	dropped: boolean;
}

interface SentFrame {
	readonly sid: number;
	readonly seq: number;
	readonly kind: SspSubFrame["kind"];
}

interface FakeAdapter {
	readonly adapter: SspWireAdapter;
	readonly id: string;
	readonly routes: Map<number, RouteState>;
	readonly sent: SentFrame[];
	readonly acks: { readonly sid: number; readonly seq: number }[];
	readonly mutationCalls: string[];
	closes: number;
	usedAfterClose: string[];
}

interface MutationRun {
	readonly requestId: string;
	exit: Exit.Exit<unknown, unknown> | undefined;
}

interface Real {
	readonly pool: SspSessionPoolService;
	readonly scheduler: fc.Scheduler;
	readonly adapters: FakeAdapter[];
	readonly subs: Map<string, SspSubscriptionRecord<string[]>>;
	readonly currentSid: Map<string, number>;
	readonly lastLength: Map<string, number>;
	readonly mutations: MutationRun[];
	readonly fibers: Fiber.Fiber<unknown, unknown>[];
	active: FakeAdapter;
	candidate: FakeAdapter | undefined;
	handle: Effect.Success<ReturnType<SspSessionPoolService["beginCutover"]>> | undefined;
	nextAdapter: number;
}

function makeAdapter(
	real: { readonly scheduler: fc.Scheduler; readonly currentSid: Map<string, number> },
	index: number,
): FakeAdapter {
	const carriers: readonly CarrierKind[] = ["unix", "ssh", "lan", "rtc", "hub"];
	const fake: FakeAdapter = {
		id: `adapter_${index}`,
		routes: new Map(),
		sent: [],
		acks: [],
		mutationCalls: [],
		closes: 0,
		usedAfterClose: [],
		adapter: undefined as unknown as SspWireAdapter,
	};
	const guard = (what: string) => {
		if (fake.closes > 0) fake.usedAfterClose.push(what);
	};
	(fake as { adapter: SspWireAdapter }).adapter = {
		id: fake.id,
		carrier: carriers[index % carriers.length] ?? "unix",
		hello: (_bytes, features) => Effect.succeed({ features, maxCalls: MAX_CALLS }),
		subscribe: (sid, topic, cursor) =>
			Effect.sync(() => {
				guard(`subscribe ${sid}`);
				fake.routes.set(sid, {
					established: false,
					seq: 0,
					deliveredUpto: 0,
					subscribedCursor: cursor,
					dropped: false,
				});
				real.currentSid.set(topic, sid);
			}),
		unsubscribe: (sid) =>
			Effect.sync(() => {
				fake.routes.delete(sid);
			}),
		call: (_method, _params, options) =>
			Effect.suspend(() => {
				guard(`call ${options.requestId ?? "read"}`);
				const requestId = options.requestId ?? "read";
				fake.mutationCalls.push(requestId);
				return Effect.promise(() =>
					real.scheduler
						.schedule(Promise.resolve(), `${fake.id} answers ${requestId}`)
						.then(() => ({ requestId, servedBy: fake.id })),
				);
			}),
		ack: (sid, seq) =>
			Effect.sync(() => {
				fake.acks.push({ sid, seq });
			}),
		close: () =>
			Effect.sync(() => {
				fake.closes += 1;
			}),
	};
	return fake;
}

const fold = (prev: string[], frame: SspSubFrame): string[] => {
	if (frame.kind === "SNAP") return [...(frame.state as string[])];
	if (frame.kind === "UPDATE") return [...prev, frame.delta as string];
	return prev;
};

async function settle(): Promise<void> {
	for (let tick = 0; tick < 12; tick++) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

async function deliverOn(
	real: Real,
	model: Model,
	fake: FakeAdapter,
	frame: SspSubFrame,
): Promise<Exit.Exit<void, SspCutoverError>> {
	fake.sent.push({ sid: frame.sid, seq: frame.seq, kind: frame.kind });
	const active = await Effect.runPromise(real.pool.activeAdapterId());
	if (active === fake.id) {
		return Effect.runPromise(Effect.exit(real.pool.deliverActiveFrame(frame)));
	}
	if (real.candidate === fake && real.handle !== undefined) {
		const exit = await Effect.runPromise(Effect.exit(real.handle.deliverCandidateFrame(frame)));
		await syncStage(real, model);
		return exit;
	}
	return Exit.void;
}

async function syncStage(real: Real, model: Model): Promise<void> {
	if (real.candidate === undefined) return;
	const active = await Effect.runPromise(real.pool.activeAdapterId());
	if (active === real.candidate.id) {
		for (const topic of model.subscribed) {
			const sid = real.currentSid.get(topic);
			const resumed = sid !== undefined && real.candidate.routes.get(sid)?.established === true;
			expect({ topic, resumedBeforeSwap: resumed }).toEqual({ topic, resumedBeforeSwap: true });
		}
		const previous = real.active;
		real.active = real.candidate;
		real.candidate = undefined;
		real.handle = undefined;
		model.staging = false;
		expect(previous.closes).toBe(1);
		expect(real.active.closes).toBe(0);
		return;
	}
	if (real.candidate.closes > 0) {
		real.candidate = undefined;
		real.handle = undefined;
		model.staging = false;
	}
}

function nextFrame(
	model: Model,
	topic: string,
	route: RouteState,
	sid: number,
	preferContinued: boolean,
): SspSubFrame | null {
	const log = model.logs.get(topic) ?? [];
	if (!route.established) {
		route.established = true;
		route.seq += 1;
		if (preferContinued && route.subscribedCursor !== null) {
			route.deliveredUpto = Number(route.subscribedCursor);
			return { kind: "CONTINUED", sid, seq: route.seq };
		}
		route.deliveredUpto = log.length;
		return { kind: "SNAP", sid, seq: route.seq, state: [...log], cursor: String(log.length) };
	}
	if (route.deliveredUpto >= log.length) return null;
	const delta = log[route.deliveredUpto] as string;
	route.deliveredUpto += 1;
	route.seq += 1;
	return { kind: "UPDATE", sid, seq: route.seq, delta, cursor: String(route.deliveredUpto) };
}

async function checkInvariants(model: Model, real: Real): Promise<void> {
	const activeId = await Effect.runPromise(real.pool.activeAdapterId());
	expect(activeId).toBe(real.active.id);
	expect(real.active.closes).toBe(0);
	for (const fake of real.adapters) {
		expect({ adapter: fake.id, usedAfterClose: fake.usedAfterClose }).toEqual({
			adapter: fake.id,
			usedAfterClose: [],
		});
		expect(fake.closes).toBeLessThanOrEqual(1);
		for (const ack of fake.acks) {
			expect(
				fake.sent.some((s) => s.sid === ack.sid && s.seq === ack.seq && s.kind === "UPDATE"),
			).toBe(true);
		}
	}
	for (const topic of model.subscribed) {
		const record = real.subs.get(topic);
		if (record === undefined) throw new Error(`missing subscription for ${topic}`);
		const snapshot = await Effect.runPromise(SubscriptionRef.get(record.snapshotRef));
		const folded = await Effect.runPromise(SynchronizedRef.get(record.foldRef));
		expect(snapshot).toEqual(folded);
		const log = model.logs.get(topic) ?? [];
		expect({ topic, state: snapshot }).toEqual({ topic, state: log.slice(0, snapshot.length) });
		expect(snapshot.length).toBeGreaterThanOrEqual(real.lastLength.get(topic) ?? 0);
		real.lastLength.set(topic, snapshot.length);
		const sid = real.currentSid.get(topic);
		const route = sid === undefined ? undefined : real.active.routes.get(sid);
		if (!model.staging && route?.established && !route.dropped) {
			expect({ topic, applied: snapshot.length }).toEqual({ topic, applied: route.deliveredUpto });
		}
	}
	const issued = new Map<string, number>();
	for (const fake of real.adapters) {
		for (const requestId of fake.mutationCalls) {
			issued.set(requestId, (issued.get(requestId) ?? 0) + 1);
		}
	}
	for (const [requestId, count] of issued) {
		expect({ requestId, count }).toEqual({ requestId, count: 1 });
	}
	for (const run of real.mutations) {
		if (run.exit === undefined) continue;
		expect(Exit.isSuccess(run.exit)).toBe(true);
		if (Exit.isSuccess(run.exit)) {
			const value = run.exit.value as { requestId: string; servedBy: string };
			expect(value.requestId).toBe(run.requestId);
			const server = real.adapters.find((fake) => fake.id === value.servedBy);
			expect(server?.mutationCalls).toContain(run.requestId);
		}
	}
}

class SubscribeCommand implements fc.AsyncCommand<Model, Real> {
	constructor(readonly topicIndex: number) {}
	check(model: Readonly<Model>): boolean {
		return model.subscribed.size < TOPICS.length;
	}
	async run(model: Model, real: Real): Promise<void> {
		const topic = TOPICS.map(
			(_, i) => TOPICS[(i + this.topicIndex) % TOPICS.length] as string,
		).find((candidate) => !model.subscribed.has(candidate));
		if (topic === undefined) return;
		if (!model.logs.has(topic)) model.logs.set(topic, []);
		const record = await Effect.runPromise(
			real.pool.subscribe<string[]>({ topic, initial: [], fold }),
		);
		model.subscribed.add(topic);
		real.subs.set(topic, record);
		real.lastLength.set(topic, 0);
		expect(real.currentSid.get(topic)).toBe(record.sid);
		if (real.candidate !== undefined) {
			expect(real.candidate.routes.has(record.sid)).toBe(true);
		}
		await checkInvariants(model, real);
	}
	toString(): string {
		return `subscribe(${this.topicIndex})`;
	}
}

class UnsubscribeCommand implements fc.AsyncCommand<Model, Real> {
	constructor(readonly pick: number) {}
	check(model: Readonly<Model>): boolean {
		return model.subscribed.size > 0;
	}
	async run(model: Model, real: Real): Promise<void> {
		const topics = [...model.subscribed];
		const topic = topics[this.pick % topics.length] as string;
		const record = real.subs.get(topic);
		if (record === undefined) return;
		await Effect.runPromise(record.unsubscribe());
		model.subscribed.delete(topic);
		real.subs.delete(topic);
		real.currentSid.delete(topic);
		await syncStage(real, model);
		await checkInvariants(model, real);
	}
	toString(): string {
		return `unsubscribe(#${this.pick})`;
	}
}

class EmitCommand implements fc.AsyncCommand<Model, Real> {
	constructor(readonly topicIndex: number) {}
	check(): boolean {
		return true;
	}
	async run(model: Model, _real: Real): Promise<void> {
		const topic = TOPICS[this.topicIndex % TOPICS.length] as string;
		const log = model.logs.get(topic) ?? [];
		log.push(`${topic}#${log.length}`);
		model.logs.set(topic, log);
	}
	toString(): string {
		return `emit(${TOPICS[this.topicIndex % TOPICS.length]})`;
	}
}

class RouteDeliverCommand implements fc.AsyncCommand<Model, Real> {
	constructor(
		readonly onCandidate: boolean,
		readonly pick: number,
		readonly preferContinued: boolean,
	) {}
	check(model: Readonly<Model>): boolean {
		return model.subscribed.size > 0 && (!this.onCandidate || model.staging);
	}
	async run(model: Model, real: Real): Promise<void> {
		const fake = this.onCandidate ? real.candidate : real.active;
		if (fake === undefined) return;
		const topics = [...model.subscribed];
		const topic = topics[this.pick % topics.length] as string;
		const sid = real.currentSid.get(topic);
		if (sid === undefined) return;
		const route = fake.routes.get(sid);
		if (route === undefined) return;
		const frame = nextFrame(model, topic, route, sid, this.onCandidate && this.preferContinued);
		if (frame === null) return;
		const exit = await deliverOn(real, model, fake, frame);
		expect(Exit.isSuccess(exit)).toBe(true);
		await settle();
		await checkInvariants(model, real);
	}
	toString(): string {
		return `deliver(${this.onCandidate ? "candidate" : "active"}, #${this.pick}${this.preferContinued ? ", continued" : ""})`;
	}
}

class DropActiveFrameCommand implements fc.AsyncCommand<Model, Real> {
	constructor(readonly pick: number) {}
	check(model: Readonly<Model>): boolean {
		return model.subscribed.size > 0;
	}
	async run(model: Model, real: Real): Promise<void> {
		const topics = [...model.subscribed];
		const topic = topics[this.pick % topics.length] as string;
		const sid = real.currentSid.get(topic);
		const route = sid === undefined ? undefined : real.active.routes.get(sid);
		const log = model.logs.get(topic) ?? [];
		if (route === undefined || !route.established || route.deliveredUpto >= log.length) return;
		route.deliveredUpto += 1;
		route.seq += 1;
		route.dropped = true;
		await checkInvariants(model, real);
	}
	toString(): string {
		return `dropActiveFrame(#${this.pick})`;
	}
}

class DuplicateActiveFrameCommand implements fc.AsyncCommand<Model, Real> {
	constructor(readonly pick: number) {}
	check(model: Readonly<Model>): boolean {
		return model.subscribed.size > 0;
	}
	async run(model: Model, real: Real): Promise<void> {
		const topics = [...model.subscribed];
		const topic = topics[this.pick % topics.length] as string;
		const sid = real.currentSid.get(topic);
		const route = sid === undefined ? undefined : real.active.routes.get(sid);
		if (sid === undefined || route === undefined || !route.established || route.deliveredUpto === 0)
			return;
		const lastUpdate = [...real.active.sent]
			.reverse()
			.find((s) => s.sid === sid && s.kind === "UPDATE");
		if (lastUpdate === undefined || lastUpdate.seq !== route.seq) return;
		const log = model.logs.get(topic) ?? [];
		const frame: SspSubFrame = {
			kind: "UPDATE",
			sid,
			seq: route.seq,
			delta: log[route.deliveredUpto - 1],
			cursor: String(route.deliveredUpto),
		};
		const exit = await deliverOn(real, model, real.active, frame);
		expect(Exit.isSuccess(exit)).toBe(true);
		await checkInvariants(model, real);
	}
	toString(): string {
		return `duplicateActiveFrame(#${this.pick})`;
	}
}

class BeginCutoverCommand implements fc.AsyncCommand<Model, Real> {
	check(model: Readonly<Model>): boolean {
		return !model.staging;
	}
	async run(model: Model, real: Real): Promise<void> {
		const candidate = makeAdapter(real, real.nextAdapter++);
		real.adapters.push(candidate);
		real.candidate = candidate;
		model.staging = true;
		real.handle = await Effect.runPromise(real.pool.beginCutover(candidate.adapter));
		for (const topic of model.subscribed) {
			const sid = real.currentSid.get(topic);
			expect(sid !== undefined && candidate.routes.has(sid)).toBe(true);
		}
		await syncStage(real, model);
		await checkInvariants(model, real);
	}
	toString(): string {
		return "beginCutover";
	}
}

class FailCandidateCommand implements fc.AsyncCommand<Model, Real> {
	check(model: Readonly<Model>): boolean {
		return model.staging;
	}
	async run(model: Model, real: Real): Promise<void> {
		const candidate = real.candidate;
		const handle = real.handle;
		if (candidate === undefined || handle === undefined) return;
		const activeBefore = real.active.id;
		await Effect.runPromise(handle.failCandidate("candidate carrier closed during resume"));
		const awaited = await Effect.runPromise(Effect.exit(handle.awaitCutover()));
		expect(Exit.isFailure(awaited)).toBe(true);
		expect(candidate.closes).toBe(1);
		await syncStage(real, model);
		expect(real.active.id).toBe(activeBefore);
		await settle();
		await checkInvariants(model, real);
	}
	toString(): string {
		return "failCandidate";
	}
}

class CandidateProtocolViolationCommand implements fc.AsyncCommand<Model, Real> {
	constructor(readonly pick: number) {}
	check(model: Readonly<Model>): boolean {
		return model.staging && model.subscribed.size > 0;
	}
	async run(model: Model, real: Real): Promise<void> {
		const candidate = real.candidate;
		if (candidate === undefined) return;
		const topics = [...model.subscribed];
		const topic = topics[this.pick % topics.length] as string;
		const sid = real.currentSid.get(topic);
		const route = sid === undefined ? undefined : candidate.routes.get(sid);
		if (sid === undefined || route === undefined || route.established) return;
		const activeBefore = real.active.id;
		const exit = await deliverOn(real, model, candidate, {
			kind: "UPDATE",
			sid,
			seq: route.seq + 1,
			delta: "bogus",
		});
		const error = Option.getOrUndefined(Exit.findErrorOption(exit));
		expect(error).toBeInstanceOf(SspCutoverError);
		expect((error as SspCutoverError).code).toBe("update_before_resume");
		expect(candidate.closes).toBe(1);
		expect(real.active.id).toBe(activeBefore);
		await settle();
		await checkInvariants(model, real);
	}
	toString(): string {
		return `candidateUpdateBeforeResume(#${this.pick})`;
	}
}

class MutateCommand implements fc.AsyncCommand<Model, Real> {
	check(): boolean {
		return true;
	}
	async run(model: Model, real: Real): Promise<void> {
		const requestId = `mut_${model.mutations++}`;
		const run: MutationRun = { requestId, exit: undefined };
		real.mutations.push(run);
		real.fibers.push(
			Effect.runFork(
				real.pool.mutate("thread.message", { requestId }, requestId).pipe(
					Effect.onExit((exit) =>
						Effect.sync(() => {
							run.exit = exit;
						}),
					),
				),
			),
		);
		await settle();
		await checkInvariants(model, real);
	}
	toString(): string {
		return "mutate";
	}
}

class AnswerOneCallCommand implements fc.AsyncCommand<Model, Real> {
	check(): boolean {
		return true;
	}
	async run(model: Model, real: Real): Promise<void> {
		if (real.scheduler.count() === 0) return;
		await real.scheduler.waitOne();
		await settle();
		await checkInvariants(model, real);
	}
	toString(): string {
		return "answerOneCall";
	}
}

const pickArb = fc.nat({ max: 7 });

const commandArbs: fc.Arbitrary<fc.AsyncCommand<Model, Real>>[] = [
	pickArb.map((i) => new SubscribeCommand(i)),
	pickArb.map((i) => new SubscribeCommand(i)),
	pickArb.map((i) => new UnsubscribeCommand(i)),
	pickArb.map((i) => new EmitCommand(i)),
	pickArb.map((i) => new EmitCommand(i)),
	pickArb.map((i) => new EmitCommand(i)),
	fc.tuple(pickArb, fc.boolean()).map(([i, c]) => new RouteDeliverCommand(false, i, c)),
	fc.tuple(pickArb, fc.boolean()).map(([i, c]) => new RouteDeliverCommand(false, i, c)),
	fc.tuple(pickArb, fc.boolean()).map(([i, c]) => new RouteDeliverCommand(true, i, c)),
	fc.tuple(pickArb, fc.boolean()).map(([i, c]) => new RouteDeliverCommand(true, i, c)),
	fc.tuple(pickArb, fc.boolean()).map(([i, c]) => new RouteDeliverCommand(true, i, c)),
	pickArb.map((i) => new DropActiveFrameCommand(i)),
	pickArb.map((i) => new DuplicateActiveFrameCommand(i)),
	fc.constant(new BeginCutoverCommand()),
	fc.constant(new BeginCutoverCommand()),
	fc.constant(new FailCandidateCommand()),
	pickArb.map((i) => new CandidateProtocolViolationCommand(i)),
	fc.constant(new MutateCommand()),
	fc.constant(new MutateCommand()),
	fc.constant(new AnswerOneCallCommand()),
	fc.constant(new AnswerOneCallCommand()),
];

async function setup(scheduler: fc.Scheduler): Promise<{ model: Model; real: Real }> {
	const pool = await Effect.runPromise(createSspSessionPool());
	const partial = { scheduler, currentSid: new Map<string, number>() };
	const initial = makeAdapter(partial, 0);
	await Effect.runPromise(pool.attachInitial(initial.adapter));
	const real: Real = {
		pool,
		scheduler,
		adapters: [initial],
		subs: new Map(),
		currentSid: partial.currentSid,
		lastLength: new Map(),
		mutations: [],
		fibers: [],
		active: initial,
		candidate: undefined,
		handle: undefined,
		nextAdapter: 1,
	};
	const model: Model = { logs: new Map(), subscribed: new Set(), staging: false, mutations: 0 };
	return { model, real };
}

async function finalQuiescence(model: Model, real: Real): Promise<void> {
	if (model.staging && real.candidate !== undefined) {
		for (const topic of model.subscribed) {
			const candidate = real.candidate;
			if (candidate === undefined) break;
			const sid = real.currentSid.get(topic);
			const route = sid === undefined ? undefined : candidate.routes.get(sid);
			if (sid === undefined || route === undefined || route.established) continue;
			const frame = nextFrame(model, topic, route, sid, false);
			if (frame !== null) {
				const exit = await deliverOn(real, model, candidate, frame);
				expect(Exit.isSuccess(exit)).toBe(true);
			}
		}
		await settle();
		await checkInvariants(model, real);
		expect({ stagingAfterResume: model.staging as boolean }).toEqual({ stagingAfterResume: false });
	}
	for (const topic of model.subscribed) {
		const log = model.logs.get(topic) ?? [];
		log.push(`${topic}#${log.length}`);
		model.logs.set(topic, log);
	}
	for (let round = 0; round < 4; round++) {
		for (const topic of model.subscribed) {
			for (let guard = 0; guard < 200; guard++) {
				const sid = real.currentSid.get(topic);
				const route = sid === undefined ? undefined : real.active.routes.get(sid);
				if (sid === undefined || route === undefined) break;
				const frame = nextFrame(model, topic, route, sid, false);
				if (frame === null) break;
				const exit = await deliverOn(real, model, real.active, frame);
				expect(Exit.isSuccess(exit)).toBe(true);
			}
		}
		await settle();
	}
	while (real.scheduler.count() > 0) {
		await real.scheduler.waitOne();
		await settle();
	}
	await checkInvariants(model, real);
	for (const topic of model.subscribed) {
		const record = real.subs.get(topic);
		if (record === undefined) throw new Error(`missing subscription for ${topic}`);
		const snapshot = await Effect.runPromise(SubscriptionRef.get(record.snapshotRef));
		expect({ topic, state: snapshot }).toEqual({ topic, state: model.logs.get(topic) ?? [] });
	}
	for (const run of real.mutations) {
		expect({ requestId: run.requestId, settled: run.exit !== undefined }).toEqual({
			requestId: run.requestId,
			settled: true,
		});
	}
}

describe("SspSessionPool zero-drop cutover model", () => {
	test("folded snapshots stay a gap-free prefix of the server log, failed candidates leave the old port live, and mutations are issued exactly once across cutovers", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.scheduler(),
				fc.commands(commandArbs, { maxCommands: 60, size: "max" }),
				async (scheduler, commands) => {
					const { model, real } = await setup(scheduler);
					try {
						await fc.asyncModelRun(() => ({ model, real }), commands);
						await finalQuiescence(model, real);
					} finally {
						while (scheduler.count() > 0) {
							await scheduler.waitOne();
							await settle();
						}
						for (const fiber of real.fibers) await Effect.runPromise(Fiber.interrupt(fiber));
					}
				},
			),
			{ seed: SEED, numRuns: NUM_RUNS },
		);
	}, 60_000);
});
