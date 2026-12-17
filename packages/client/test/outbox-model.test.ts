import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteClientPersistence } from "@hudson/client/persistence-sqlite";
import { canonicalJson } from "@hudson/protocol/canonical";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as fc from "fast-check";
import {
	type AccountScopeKey,
	type ClientPersistenceService,
	createDurableOutbox,
	type DurableOutboxService,
	makeSyntheticThreadKey,
	NO_DELIVERY_DRAFT_RESTORE_THRESHOLD,
	type OutboxOperationKind,
	type OutboxReconcileOutcome,
	type OutboxRecordStatus,
	type OutboxSendOutcome,
	type OutboxWirePort,
	PersistenceError,
	type StoredOutboxRecord,
} from "../src/index.ts";

const SEED = Number(process.env.FC_SEED ?? 0x5eed0002);
const NUM_RUNS = Number(process.env.FC_RUNS ?? 80);
const HOST_ID = "host_model";
const ACCOUNT: AccountScopeKey = { accountId: "acct_model", principalId: "principal_model" };
const LEASE_TTL_MS = 5_000;
const OWNER_A = "tab-a";
const OWNER_B = "tab-b";

type IntentKind = "message" | "interrupt" | "answer" | "visit";
type LinkMode = "up" | "down" | "lossy" | "nack";

interface Intent {
	readonly rid: string;
	readonly index: number;
	readonly kind: IntentKind;
	readonly thread: number;
	readonly poison: boolean;
	payload: { readonly text: string; readonly n: number };
	cancelled: boolean;
}

interface Model {
	readonly intents: Intent[];
}

interface Delivery {
	readonly rid: string;
	readonly payloadJson: string;
	readonly dispatchId: number;
	readonly resentAfterClientApplied: boolean;
}

interface FakeHost {
	readonly applied: Map<string, string>;
	readonly rejected: Set<string>;
	readonly nacks: Map<string, number>;
	readonly deliveries: Delivery[];
	readonly violations: string[];
}

interface Link {
	readonly id: number;
	mode: LinkMode;
}

interface RunningDispatch {
	readonly id: number;
	readonly ownerId: string;
	readonly incarnation: number;
	readonly clientAppliedAtStart: ReadonlySet<string>;
	fiber: Fiber.Fiber<unknown, unknown> | undefined;
	exit: Exit.Exit<unknown, unknown> | undefined;
	waiting: number;
	wireCalls: number;
	superseded: boolean;
}

interface Real {
	readonly dir: string;
	readonly dbPath: string;
	readonly clock: { nowMs: number; readonly service: Clock.Clock };
	readonly host: FakeHost;
	readonly scheduler: fc.Scheduler;
	readonly intents: Intent[];
	readonly dispatches: RunningDispatch[];
	readonly terminal: Map<string, { readonly status: OutboxRecordStatus; readonly issued: number }>;
	readonly issued: Map<string, number>;
	link: Link;
	nextLinkId: number;
	nextDispatchId: number;
	incarnation: number;
	scope: Scope.Closeable;
	persistence: ClientPersistenceService;
	outbox: DurableOutboxService;
}

const tempDirs: string[] = [];

afterAll(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeClock(startMs: number): Real["clock"] {
	const state = { nowMs: startMs } as { nowMs: number; service: Clock.Clock };
	state.service = {
		currentTimeMillisUnsafe: () => state.nowMs,
		currentTimeMillis: Effect.sync(() => state.nowMs),
		currentTimeNanosUnsafe: () => BigInt(state.nowMs) * 1_000_000n,
		currentTimeNanos: Effect.sync(() => BigInt(state.nowMs) * 1_000_000n),
		monotonicTimeNanosUnsafe: () => BigInt(state.nowMs) * 1_000_000n,
		monotonicTimeNanos: Effect.sync(() => BigInt(state.nowMs) * 1_000_000n),
		sleep: (duration) =>
			Effect.promise(
				() => new Promise<void>((resolve) => setTimeout(resolve, Duration.toMillis(duration))),
			),
	};
	return state;
}

function runWith<A, E>(real: Real, effect: Effect.Effect<A, E>): Promise<A> {
	return Effect.runPromise(effect.pipe(Effect.provideService(Clock.Clock, real.clock.service)));
}

function operationKind(kind: IntentKind): OutboxOperationKind {
	switch (kind) {
		case "message":
			return "thread.message";
		case "interrupt":
			return "thread.interrupt";
		case "answer":
			return "interaction.answer";
		case "visit":
			return "thread.visit";
	}
}

function threadKeyOf(intent: Intent): string {
	return makeSyntheticThreadKey(`thr_${intent.thread}`);
}

function orderedStreamOf(intent: Intent): string | null {
	if (intent.kind === "answer") return null;
	return `${intent.kind === "visit" ? "visit" : "thread"}:${intent.thread}`;
}

function intentByRid(intents: readonly Intent[], rid: string): Intent {
	const intent = intents.find((candidate) => candidate.rid === rid);
	if (intent === undefined) throw new Error(`unknown requestId ${rid}`);
	return intent;
}

function nacksOf(host: FakeHost, rid: string): number {
	return host.nacks.get(rid) ?? 0;
}

function checkApplicationOrder(real: Real, intent: Intent): void {
	const stream = orderedStreamOf(intent);
	if (stream === null) return;
	for (const earlier of real.intents) {
		if (earlier.index >= intent.index || earlier.cancelled) continue;
		if (orderedStreamOf(earlier) !== stream) continue;
		if (real.host.rejected.has(earlier.rid)) {
			real.host.violations.push(
				`${intent.rid} applied after rejected head ${earlier.rid} on stream ${stream}`,
			);
		} else if (
			!real.host.applied.has(earlier.rid) &&
			nacksOf(real.host, earlier.rid) < NO_DELIVERY_DRAFT_RESTORE_THRESHOLD
		) {
			real.host.violations.push(
				`${intent.rid} applied before earlier ${earlier.rid} on stream ${stream}`,
			);
		}
	}
}

function deliverToHost(
	real: Real,
	link: Link,
	dispatch: RunningDispatch,
	record: StoredOutboxRecord,
): OutboxSendOutcome {
	if (link.mode === "down") return { kind: "unknown", reason: "lost in transit" };
	const intent = intentByRid(real.intents, record.requestId);
	real.host.deliveries.push({
		rid: record.requestId,
		payloadJson: record.payloadJson,
		dispatchId: dispatch.id,
		resentAfterClientApplied: dispatch.clientAppliedAtStart.has(record.requestId),
	});
	if (link.mode === "nack") {
		real.host.nacks.set(record.requestId, nacksOf(real.host, record.requestId) + 1);
		return { kind: "unknown", connectedNoDelivery: true, reason: "connected, no delivery" };
	}
	if (intent.poison) {
		real.host.rejected.add(record.requestId);
		return link.mode === "lossy"
			? { kind: "unknown", reason: "ack lost" }
			: { kind: "rejected", reason: "poison" };
	}
	if (!real.host.applied.has(record.requestId)) {
		checkApplicationOrder(real, intent);
		real.host.applied.set(record.requestId, record.payloadJson);
	}
	return link.mode === "lossy"
		? { kind: "unknown", reason: "ack lost" }
		: { kind: "applied", receipt: { requestId: record.requestId } };
}

function noteWireCall(real: Real, dispatch: RunningDispatch): void {
	dispatch.wireCalls += 1;
	if (dispatch.superseded) {
		real.host.violations.push(
			`superseded dispatcher ${dispatch.ownerId}#${dispatch.id} issued a wire call after cutover`,
		);
	}
	for (const other of real.dispatches) {
		if (
			other !== dispatch &&
			other.exit === undefined &&
			!other.superseded &&
			other.ownerId !== dispatch.ownerId &&
			other.incarnation === dispatch.incarnation &&
			other.wireCalls > 0
		) {
			real.host.violations.push(
				`dispatchers ${other.ownerId}#${other.id} and ${dispatch.ownerId}#${dispatch.id} both hold the outbox`,
			);
		}
	}
}

function wireFor(real: Real, link: Link, dispatch: RunningDispatch): OutboxWirePort {
	return {
		send: (record) =>
			Effect.suspend(() => {
				noteWireCall(real, dispatch);
				real.issued.set(record.requestId, (real.issued.get(record.requestId) ?? 0) + 1);
				if (link.mode === "down") {
					return Effect.succeed<OutboxSendOutcome>({ kind: "unknown", reason: "offline" });
				}
				return Effect.promise(() => {
					dispatch.waiting += 1;
					return real.scheduler
						.schedule(Promise.resolve(), `deliver ${record.requestId} via link ${link.id}`)
						.then(() => {
							dispatch.waiting -= 1;
							return deliverToHost(real, link, dispatch, record);
						});
				});
			}),
		reconcile: (record) =>
			Effect.sync((): OutboxReconcileOutcome => {
				noteWireCall(real, dispatch);
				if (link.mode === "down") return { kind: "unknown" };
				if (real.host.applied.has(record.requestId)) {
					return { kind: "applied", receipt: { requestId: record.requestId } };
				}
				if (real.host.rejected.has(record.requestId)) {
					return { kind: "rejected", reason: "poison" };
				}
				return { kind: "absent" };
			}),
	};
}

async function openStore(real: Real): Promise<void> {
	const scope = Effect.runSync(Scope.make());
	const persistence = await runWith(
		real,
		Scope.provide(scope)(createSqliteClientPersistence(real.dbPath)),
	);
	real.scope = scope;
	real.persistence = persistence;
	real.outbox = await runWith(real, createDurableOutbox(ACCOUNT, persistence));
}

async function settleFibers(real: Real): Promise<void> {
	for (let tick = 0; tick < 5_000; tick++) {
		const busy = real.dispatches.some((d) => d.exit === undefined && d.waiting === 0);
		if (!busy) return;
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	throw new Error("dispatch fibers never reached a wire gate or exit");
}

async function startDispatch(real: Real, ownerId: string): Promise<RunningDispatch> {
	const rows = await runWith(real, real.persistence.listOutbox(ACCOUNT));
	const dispatch: RunningDispatch = {
		id: real.nextDispatchId++,
		ownerId,
		incarnation: real.incarnation,
		clientAppliedAtStart: new Set(
			rows.filter((row) => row.status === "applied").map((row) => row.requestId),
		),
		fiber: undefined,
		exit: undefined,
		waiting: 0,
		wireCalls: 0,
		superseded: false,
	};
	for (const earlier of real.dispatches) {
		if (
			earlier.exit === undefined &&
			earlier.ownerId === ownerId &&
			earlier.incarnation === real.incarnation
		) {
			earlier.superseded = true;
		}
	}
	real.dispatches.push(dispatch);
	const program = real.outbox
		.dispatchOnce(`${ownerId}@${real.incarnation}`, wireFor(real, real.link, dispatch), {
			leaseTtlMs: LEASE_TTL_MS,
		})
		.pipe(
			Effect.onExit((exit) =>
				Effect.sync(() => {
					dispatch.exit = exit;
				}),
			),
			Effect.provideService(Clock.Clock, real.clock.service),
		);
	dispatch.fiber = Effect.runFork(program);
	await settleFibers(real);
	return dispatch;
}

async function drainDeliveries(real: Real): Promise<void> {
	while (real.scheduler.count() > 0) {
		await real.scheduler.waitOne();
		await settleFibers(real);
	}
	await settleFibers(real);
}

async function checkInvariants(model: Model, real: Real): Promise<void> {
	expect(real.host.violations).toEqual([]);
	const live = model.intents.filter((intent) => !intent.cancelled);
	const rows = await runWith(real, real.persistence.listOutbox(ACCOUNT));
	expect(rows.map((row) => row.requestId)).toEqual(live.map((intent) => intent.rid));
	for (const row of rows) {
		const intent = intentByRid(model.intents, row.requestId);
		expect(row.payloadJson).toBe(canonicalJson(intent.payload));
		expect(row.operationKind).toBe(operationKind(intent.kind));
		const delivered = real.host.deliveries.some((d) => d.rid === row.requestId);
		const issuedCount = real.issued.get(row.requestId) ?? 0;
		const settled = real.terminal.get(row.requestId);
		if (settled !== undefined) {
			expect({ rid: row.requestId, status: row.status }).toEqual({
				rid: row.requestId,
				status: settled.status,
			});
			if (settled.status !== "applied") {
				expect({ rid: row.requestId, issued: issuedCount }).toEqual({
					rid: row.requestId,
					issued: settled.issued,
				});
			}
		} else if (row.status === "applied" || row.status === "rejected" || row.status === "failed") {
			real.terminal.set(row.requestId, { status: row.status, issued: issuedCount });
		}
		switch (row.status) {
			case "queued":
				expect(delivered).toBe(false);
				break;
			case "applied":
				expect(real.host.applied.has(row.requestId)).toBe(true);
				break;
			case "rejected":
				expect(real.host.rejected.has(row.requestId)).toBe(true);
				break;
			case "failed": {
				expect(real.host.applied.has(row.requestId)).toBe(false);
				expect(nacksOf(real.host, row.requestId)).toBeGreaterThanOrEqual(
					NO_DELIVERY_DRAFT_RESTORE_THRESHOLD,
				);
				const draft = await runWith(real, real.persistence.getDraft(ACCOUNT, threadKeyOf(intent)));
				expect(draft?.text ?? "").toContain(intent.payload.text);
				break;
			}
			case "uncertain":
			case "sending":
				break;
			case "conflict":
				throw new Error(`host never reports conflict, yet ${row.requestId} is in conflict`);
		}
		if (row.status === "applied" || row.status === "rejected" || row.status === "failed") {
			const receipt = await runWith(
				real,
				real.outbox.getUiReceipt(operationKind(intent.kind), threadKeyOf(intent), row.requestId),
			);
			expect(receipt?.status).toBe(row.status);
		}
	}
	for (const delivery of real.host.deliveries) {
		const intent = intentByRid(model.intents, delivery.rid);
		expect(intent.cancelled).toBe(false);
		expect(delivery.payloadJson).toBe(canonicalJson(intent.payload));
		expect(delivery.resentAfterClientApplied).toBe(false);
	}
	for (const [rid, payloadJson] of real.host.applied) {
		expect(payloadJson).toBe(canonicalJson(intentByRid(model.intents, rid).payload));
	}
	for (const dispatch of real.dispatches) {
		if (dispatch.exit === undefined || Exit.isSuccess(dispatch.exit)) continue;
		if (Exit.hasInterrupts(dispatch.exit)) {
			expect(dispatch.incarnation).toBeLessThan(real.incarnation);
			continue;
		}
		const error = Option.getOrUndefined(Exit.findErrorOption(dispatch.exit));
		expect(error).toBeInstanceOf(PersistenceError);
		expect((error as PersistenceError).code).toBe("lease_lost");
		expect(
			real.dispatches.some(
				(later) =>
					later.id > dispatch.id &&
					later.ownerId === dispatch.ownerId &&
					later.incarnation === dispatch.incarnation,
			),
		).toBe(true);
	}
}

function liveIntent(model: Model, pick: number): Intent | undefined {
	const live = model.intents.filter((intent) => !intent.cancelled);
	return live.length === 0 ? undefined : live[pick % live.length];
}

class EnqueueCommand implements fc.AsyncCommand<Model, Real> {
	constructor(
		readonly kind: IntentKind,
		readonly thread: number,
		readonly poison: boolean,
		readonly text: string,
	) {}
	check(): boolean {
		return true;
	}
	async run(model: Model, real: Real): Promise<void> {
		const index = model.intents.length;
		const intent: Intent = {
			rid: `req_${index}`,
			index,
			kind: this.kind,
			thread: this.thread,
			poison: this.poison,
			payload: { text: this.text, n: index },
			cancelled: false,
		};
		model.intents.push(intent);
		const record = await runWith(
			real,
			real.outbox.enqueue({
				requestId: intent.rid,
				hostId: HOST_ID,
				threadId: `thr_${intent.thread}`,
				operationKind: operationKind(intent.kind),
				targetKey: threadKeyOf(intent),
				payload: intent.payload,
			}),
		);
		expect(record.requestId).toBe(intent.rid);
		expect(record.status).toBe("queued");
		expect(record.revision).toBe(1);
		expect(record.lane).toBe(intent.kind === "visit" ? "visit" : "thread");
		await checkInvariants(model, real);
	}
	toString(): string {
		return `enqueue(${this.kind}, thr_${this.thread}${this.poison ? ", poison" : ""}, ${JSON.stringify(this.text)})`;
	}
}

class DuplicateEnqueueCommand implements fc.AsyncCommand<Model, Real> {
	constructor(
		readonly pick: number,
		readonly text: string,
	) {}
	check(model: Readonly<Model>): boolean {
		return model.intents.some((intent) => !intent.cancelled);
	}
	async run(model: Model, real: Real): Promise<void> {
		const intent = liveIntent(model, this.pick);
		if (intent === undefined) return;
		const record = await runWith(
			real,
			real.outbox.enqueue({
				requestId: intent.rid,
				hostId: HOST_ID,
				threadId: `thr_${intent.thread}`,
				operationKind: operationKind(intent.kind),
				targetKey: threadKeyOf(intent),
				payload: { text: `dup ${this.text}`, n: -1 },
			}),
		);
		expect(record.requestId).toBe(intent.rid);
		expect(record.payloadJson).toBe(canonicalJson(intent.payload));
		await checkInvariants(model, real);
	}
	toString(): string {
		return `duplicateEnqueue(#${this.pick})`;
	}
}

class EditCommand implements fc.AsyncCommand<Model, Real> {
	constructor(
		readonly pick: number,
		readonly text: string,
	) {}
	check(model: Readonly<Model>): boolean {
		return model.intents.some((intent) => !intent.cancelled);
	}
	async run(model: Model, real: Real): Promise<void> {
		const intent = liveIntent(model, this.pick);
		if (intent === undefined) return;
		const nextPayload = { text: `${this.text} edited`, n: intent.index };
		const result = await runWith(real, real.outbox.editQueued(intent.rid, nextPayload));
		if (result.updated) {
			expect(real.host.deliveries.some((d) => d.rid === intent.rid)).toBe(false);
			intent.payload = nextPayload;
		} else {
			expect(result.record?.status).not.toBe("queued");
		}
		await checkInvariants(model, real);
	}
	toString(): string {
		return `edit(#${this.pick}, ${JSON.stringify(this.text)})`;
	}
}

class CancelCommand implements fc.AsyncCommand<Model, Real> {
	constructor(readonly pick: number) {}
	check(model: Readonly<Model>): boolean {
		return model.intents.some((intent) => !intent.cancelled);
	}
	async run(model: Model, real: Real): Promise<void> {
		const intent = liveIntent(model, this.pick);
		if (intent === undefined) return;
		const result = await runWith(real, real.outbox.cancel(intent.rid));
		if (result.cancelled) {
			expect(real.host.deliveries.some((d) => d.rid === intent.rid)).toBe(false);
			intent.cancelled = true;
		} else {
			expect(result.record?.status).not.toBe("queued");
		}
		await checkInvariants(model, real);
	}
	toString(): string {
		return `cancel(#${this.pick})`;
	}
}

class SetLinkModeCommand implements fc.AsyncCommand<Model, Real> {
	constructor(readonly mode: LinkMode) {}
	check(): boolean {
		return true;
	}
	async run(_model: Model, real: Real): Promise<void> {
		real.link.mode = this.mode;
	}
	toString(): string {
		return `link(${this.mode})`;
	}
}

class DispatchCommand implements fc.AsyncCommand<Model, Real> {
	constructor(readonly ownerId: string) {}
	check(): boolean {
		return true;
	}
	async run(model: Model, real: Real): Promise<void> {
		await startDispatch(real, this.ownerId);
		await checkInvariants(model, real);
	}
	toString(): string {
		return `dispatch(${this.ownerId})`;
	}
}

class DispatchBurstCommand implements fc.AsyncCommand<Model, Real> {
	constructor(
		readonly passes: number,
		readonly mode: LinkMode | null,
	) {}
	check(): boolean {
		return true;
	}
	async run(model: Model, real: Real): Promise<void> {
		if (this.mode !== null) real.link.mode = this.mode;
		for (let pass = 0; pass < this.passes; pass++) {
			await startDispatch(real, OWNER_A);
			await drainDeliveries(real);
			await checkInvariants(model, real);
		}
	}
	toString(): string {
		return `dispatchAndDrain(x${this.passes}${this.mode === null ? "" : `, ${this.mode}`})`;
	}
}

class CutoverCommand implements fc.AsyncCommand<Model, Real> {
	check(): boolean {
		return true;
	}
	async run(model: Model, real: Real): Promise<void> {
		real.link = { id: real.nextLinkId++, mode: "up" };
		await startDispatch(real, OWNER_A);
		await checkInvariants(model, real);
	}
	toString(): string {
		return "cutoverToNewLink";
	}
}

class DeliverCommand implements fc.AsyncCommand<Model, Real> {
	check(): boolean {
		return true;
	}
	async run(model: Model, real: Real): Promise<void> {
		if (real.scheduler.count() === 0) return;
		await real.scheduler.waitOne();
		await settleFibers(real);
		await checkInvariants(model, real);
	}
	toString(): string {
		return "deliverOneInFlight";
	}
}

class CrashRestartCommand implements fc.AsyncCommand<Model, Real> {
	check(): boolean {
		return true;
	}
	async run(model: Model, real: Real): Promise<void> {
		await Effect.runPromise(Scope.close(real.scope, Exit.void));
		for (const dispatch of real.dispatches) {
			if (dispatch.exit === undefined && dispatch.fiber !== undefined) {
				await Effect.runPromise(Fiber.interrupt(dispatch.fiber));
			}
		}
		real.incarnation += 1;
		real.clock.nowMs += LEASE_TTL_MS + 1;
		real.link = { id: real.nextLinkId++, mode: real.link.mode };
		await openStore(real);
		await checkInvariants(model, real);
	}
	toString(): string {
		return "crashAndRestart";
	}
}

const textArb = fc.string({
	minLength: 1,
	maxLength: 6,
	unit: fc.constantFrom("a", "b", "c", "x"),
});

const enqueueArb = fc
	.record({
		kind: fc.constantFrom<IntentKind>("message", "message", "interrupt", "answer", "visit"),
		thread: fc.integer({ min: 0, max: 2 }),
		poisonRoll: fc.integer({ min: 0, max: 11 }),
		text: textArb,
	})
	.map((r) => new EnqueueCommand(r.kind, r.thread, r.poisonRoll === 0, r.text));

const deliverArb = fc.constant(new DeliverCommand());
const dispatchArb = fc
	.constantFrom(OWNER_A, OWNER_A, OWNER_A, OWNER_B)
	.map((owner) => new DispatchCommand(owner));

const commandArbs: fc.Arbitrary<fc.AsyncCommand<Model, Real>>[] = [
	enqueueArb,
	enqueueArb,
	enqueueArb,
	enqueueArb,
	fc.tuple(fc.nat(), textArb).map(([pick, text]) => new DuplicateEnqueueCommand(pick, text)),
	fc.tuple(fc.nat(), textArb).map(([pick, text]) => new EditCommand(pick, text)),
	fc.nat().map((pick) => new CancelCommand(pick)),
	fc
		.constantFrom<LinkMode>("up", "up", "down", "lossy", "nack", "nack")
		.map((mode) => new SetLinkModeCommand(mode)),
	dispatchArb,
	dispatchArb,
	dispatchArb,
	fc
		.tuple(fc.integer({ min: 1, max: 8 }), fc.constantFrom<LinkMode | null>(null, null, "nack"))
		.map(([passes, mode]) => new DispatchBurstCommand(passes, mode)),
	fc.constant(new CutoverCommand()),
	fc.constant(new CutoverCommand()),
	deliverArb,
	deliverArb,
	deliverArb,
	deliverArb,
	fc.constant(new CrashRestartCommand()),
];

async function setup(scheduler: fc.Scheduler): Promise<{ model: Model; real: Real }> {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "hudson-outbox-model-")));
	tempDirs.push(dir);
	const model: Model = { intents: [] };
	const real = {
		dir,
		dbPath: join(dir, "hudson-user.sqlite"),
		clock: makeClock(1_800_000_000_000),
		host: {
			applied: new Map(),
			rejected: new Set(),
			nacks: new Map(),
			deliveries: [],
			violations: [],
		},
		scheduler,
		intents: model.intents,
		dispatches: [],
		terminal: new Map(),
		issued: new Map(),
		link: { id: 0, mode: "up" },
		nextLinkId: 1,
		nextDispatchId: 0,
		incarnation: 0,
	} as unknown as Real;
	await openStore(real);
	return { model, real };
}

async function finalQuiescence(model: Model, real: Real): Promise<void> {
	await drainDeliveries(real);
	real.link = { id: real.nextLinkId++, mode: "up" };
	const live = model.intents.filter((intent) => !intent.cancelled);
	let previous = "";
	for (let pass = 0; pass < live.length * 2 + 6; pass++) {
		await startDispatch(real, OWNER_A);
		await drainDeliveries(real);
		const rows = await runWith(real, real.persistence.listOutbox(ACCOUNT));
		const signature = rows.map((row) => `${row.requestId}:${row.status}`).join(",");
		if (signature === previous) break;
		previous = signature;
	}
	await checkInvariants(model, real);
	const rows = await runWith(real, real.persistence.listOutbox(ACCOUNT));
	const statusOf = new Map(rows.map((row) => [row.requestId, row.status]));
	const blockedStreams = new Set<string>();
	for (const intent of live) {
		const stream = orderedStreamOf(intent);
		const status = statusOf.get(intent.rid);
		if (stream !== null && blockedStreams.has(stream)) {
			expect({ rid: intent.rid, status }).toEqual({ rid: intent.rid, status: "queued" });
			continue;
		}
		if (status === "failed") {
			expect(nacksOf(real.host, intent.rid)).toBeGreaterThanOrEqual(
				NO_DELIVERY_DRAFT_RESTORE_THRESHOLD,
			);
			continue;
		}
		if (intent.poison) {
			expect({ rid: intent.rid, status }).toEqual({ rid: intent.rid, status: "rejected" });
			if (stream !== null) blockedStreams.add(stream);
			continue;
		}
		expect({ rid: intent.rid, status }).toEqual({ rid: intent.rid, status: "applied" });
		expect(real.host.applied.has(intent.rid)).toBe(true);
	}
}

async function teardown(real: Real): Promise<void> {
	await drainDeliveries(real);
	for (const dispatch of real.dispatches) {
		if (dispatch.exit === undefined && dispatch.fiber !== undefined) {
			await Effect.runPromise(Fiber.interrupt(dispatch.fiber));
		}
	}
	await Effect.runPromise(Scope.close(real.scope, Exit.void));
	rmSync(real.dir, { recursive: true, force: true });
}

describe("durable outbox and link cutover model", () => {
	test("no loss, receiver-dedupable redelivery, per-stream order and fenced cutover under arbitrary link faults and crashes", async () => {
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
						await teardown(real);
					}
				},
			),
			{ seed: SEED, numRuns: NUM_RUNS },
		);
	}, 60_000);
});
