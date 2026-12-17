import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import vm from "node:vm";
import { isUlid } from "@hudson/protocol/ids";
import { checkCatalogueSchema } from "@hudson/protocol/schema";
import {
	BlockSchema,
	type ByteAccounting,
	ByteBoundedRing,
	buildCapabilityIndex,
	type CapabilitySearchCard,
	CoalescerError,
	computeOutboxBackoff,
	crashWindow,
	createOutboxSchema,
	createRequestLedger,
	DeadlineExceededError,
	DecisionCompiler,
	DecisionCompilerLive,
	type DecisionQuestion,
	type DecisionRequest,
	DecisionValidationError,
	type DurableSqlStorage,
	dispatchOutboxDue,
	durableSql,
	encodeUlidAt,
	encodeUlidFromBytes,
	encodeUlidFromDigest,
	encodeUlidFromParts,
	enqueueOutbox,
	executeOnce,
	HudsonUiSpecSchema,
	hudsonUiComponentNames,
	IdentityFactory,
	IdentityFactoryLive,
	lookupRequest,
	MAX_DECISION_QUESTIONS,
	MAX_UI_RENDERED_NODES,
	MAX_UI_RENDERED_TEXT_BYTES,
	MAX_UI_REPEAT_ITEMS,
	MAX_UI_SPEC_DEPTH,
	MAX_UI_SPEC_ELEMENTS,
	type Migration,
	makeCoalescer,
	makeTestIdentityFactory,
	makeTestTiming,
	migrateService,
	mintUlidSync,
	monotonicDeltaMs,
	monotonicDeltaNanos,
	OUTBOX_ABANDONMENT_HORIZON_MS,
	OutboxError,
	type OutboxItem,
	type OutboxReconcileResult,
	type OutboxRetrySchedule,
	type OutboxSettlement,
	type OutboxTarget,
	parseDecisionBatchAnswers,
	type RingFramePriority,
	rankCapabilityCards,
	resolveWorkerEntry,
	SqlError,
	type SqlExecutor,
	sqlOutboxPort,
	ThreadActivitySchema,
	ThreadSummarySchema,
	UTILITY_DECISION_CHUNK_SIZE,
	ulidFromUuid,
	validateHudsonUiSpec,
	withDeadline,
	workerEntryUrl,
} from "@hudson/shared";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";

type SqliteBinding = string | number | bigint | null | Uint8Array;

interface SqliteHarness {
	readonly db: Database;
	readonly storage: DurableSqlStorage;
	readonly exec: SqlExecutor;
	readonly inTransaction: () => boolean;
}

function toSqliteBindings(
	values: readonly (string | number | bigint | null | ArrayBuffer | Uint8Array)[],
): SqliteBinding[] {
	return values.map((v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v));
}

function createSqliteHarness(): SqliteHarness {
	const db = new Database(":memory:");
	let activeTx = false;
	let txChain: Promise<unknown> = Promise.resolve();

	const storage: DurableSqlStorage = {
		sql: {
			exec(sql, ...bindings) {
				const stmt = db.query(sql);
				const bound = toSqliteBindings(bindings);
				const rows = stmt.all(...bound) as Record<string, unknown>[];
				return rows;
			},
		},
		transaction<T>(fn: () => Promise<T>): Promise<T> {
			const run = txChain.then(async () => {
				db.run("BEGIN IMMEDIATE");
				activeTx = true;
				try {
					const result = await fn();
					db.run("COMMIT");
					activeTx = false;
					return result;
				} catch (error) {
					if (activeTx) {
						db.run("ROLLBACK");
						activeTx = false;
					}
					throw error;
				}
			});
			txChain = run.then(
				() => undefined,
				() => undefined,
			);
			return run;
		},
	};

	const exec = durableSql(storage);
	return {
		db,
		storage,
		exec,
		inTransaction: () => activeTx,
	};
}

function createCrossRealmResizableBuffer(initialBytes: number, maxByteLength: number): ArrayBuffer {
	return vm.runInNewContext(
		`new ArrayBuffer(${initialBytes}, { maxByteLength: ${maxByteLength} })`,
	) as ArrayBuffer;
}

function createCrossRealmGrowableSharedBuffer(
	initialBytes: number,
	maxByteLength: number,
): SharedArrayBuffer {
	return vm.runInNewContext(
		`new SharedArrayBuffer(${initialBytes}, { maxByteLength: ${maxByteLength} })`,
	) as SharedArrayBuffer;
}

function createCrossRealmUint8View(
	initialBytes: number,
	maxByteLength: number,
	shared: boolean,
): Uint8Array {
	const ctor = shared ? "SharedArrayBuffer" : "ArrayBuffer";
	return vm.runInNewContext(
		`(() => { const b = new ${ctor}(${initialBytes}, { maxByteLength: ${maxByteLength} }); const v = new Uint8Array(b); for (let i = 0; i < v.length; i++) v[i] = (i * 13 + 7) & 0xff; return v; })()`,
	) as Uint8Array;
}

function buildValidComponentSpec(component: (typeof hudsonUiComponentNames)[number]): unknown {
	const propsByComponent: Record<
		(typeof hudsonUiComponentNames)[number],
		Record<string, unknown>
	> = {
		Stack: { direction: "vertical", gap: "sm", align: "start", justify: "start" },
		Grid: { columns: 2, gap: "md" },
		Card: { title: "Summary", description: "Detail", surface: "salver", size: "default" },
		Separator: { orientation: "horizontal" },
		Heading: { text: "Heading", level: 2 },
		Text: { text: "Body copy", tone: "default", size: "sm", mono: false },
		Metric: { label: "Latency", value: 42, delta: "-3ms", trend: "down" },
		Badge: { label: "Ready", variant: "secondary" },
		Alert: { title: "Notice", description: "All green", tone: "success" },
		KeyValueList: { items: [{ label: "Host", value: "mac-mini", mono: true }], compact: true },
		DataTable: {
			columns: [{ key: "name", label: "Name", align: "left" }],
			rows: [{ name: "alpha" }],
			pageSize: 10,
		},
		Tabs: { defaultValue: "a", items: [{ value: "a", label: "Tab A", content: "Content A" }] },
		Accordion: { multiple: false, items: [{ value: "s1", title: "Sec 1", content: "Details" }] },
		Progress: { label: "Build", value: 65, max: 100 },
		CodeBlock: { code: "const x = 1;", language: "ts", title: "Sample" },
		Chart: {
			kind: "bar",
			title: "Counts",
			height: 200,
			data: [{ label: "Mon", value: 12 }],
		},
		Button: { label: "Confirm", variant: "default", size: "default" },
		Input: { label: "Filter", inputType: "search", bindPath: "/filter" },
		Textarea: { label: "Notes", rows: 3, bindPath: "/notes" },
		Select: {
			label: "Mode",
			options: [
				{ value: "fast", label: "Fast" },
				{ value: "deep", label: "Deep" },
			],
			bindPath: "/mode",
		},
		Switch: { label: "Enable", checked: true, bindPath: "/enabled" },
		RadioGroup: {
			label: "Channel",
			options: [
				{ value: "a", label: "A" },
				{ value: "b", label: "B" },
			],
			bindPath: "/channel",
		},
		StageTrack: {
			stages: [
				{ label: "Queued", state: "done" },
				{ label: "Running", state: "current" },
			],
		},
		TimeSpanBar: {
			startLabel: "09:00",
			endLabel: "17:00",
			blocks: [{ label: "Focus", startPct: 10, widthPct: 30, tone: "brass" }],
		},
		EmailPreview: {
			from: "owner@example.com",
			to: ["team@example.com"],
			subject: "Status",
			body: "Hello",
			state: "draft",
		},
		SplitBar: {
			segments: [{ label: "Sent", value: 80, tone: "baize" }],
			caption: "Split",
		},
		Gauge: { label: "Load", value: 45, min: 0, max: 100, zones: 3, tone: "baize" },
		CheckGrid: {
			columns: 2,
			headers: ["M", "T"],
			cells: [{ state: "done" }, { state: "active" }],
		},
		ComparisonCard: {
			options: [
				{ label: "A", title: "Option A", recommended: true },
				{ label: "B", title: "Option B" },
			],
		},
		ProvenanceFooter: { source: "hudson/check", checkedAt: "2026-12-01T00:00:00Z" },
	};

	return {
		root: "rootEl",
		elements: {
			rootEl: {
				type: component,
				props: propsByComponent[component],
			},
		},
		state: {
			filter: "",
			notes: "",
			mode: "fast",
			enabled: true,
			channel: "a",
		},
	};
}

function checkUiSpecEntryPointsParity(rawSpec: unknown): {
	readonly directOk: boolean;
	readonly schemaOk: boolean;
	readonly blockOk: boolean;
} {
	const directOk = validateHudsonUiSpec(rawSpec).ok;
	const schemaOk = Schema.decodeUnknownResult(HudsonUiSpecSchema)(rawSpec)._tag === "Success";
	const blockOk =
		Schema.decodeUnknownResult(BlockSchema)({
			kind: "ui-spec",
			key: "blk_1",
			callId: "call_1",
			title: "Spec Check",
			summary: "Parity check",
			spec: rawSpec,
		})._tag === "Success";
	return { directOk, schemaOk, blockOk };
}

describe("N1 monotonic timing invariants", () => {
	test("exact millisecond subtraction past 104.25 days (> 2^53 ns) across arbitrary baselines", () => {
		const dayNs = 86_400_000_000_000n;
		const over104DaysNs = 120n * dayNs;
		expect(over104DaysNs > 9_007_199_254_740_992n).toBe(true);

		fc.assert(
			fc.property(
				fc.bigInt({ min: 10_000_000_000_000_000n, max: 1_000_000_000_000_000_000n }),
				fc.integer({ min: 0, max: 86_400_000 }),
				fc.integer({ min: 0, max: 999_999 }),
				(baseNs, deltaMs, extraNs) => {
					const deltaNs = BigInt(deltaMs) * 1_000_000n + BigInt(extraNs);
					const endNs = baseNs + deltaNs;
					expect(monotonicDeltaNanos(baseNs, endNs)).toBe(deltaNs);
					expect(monotonicDeltaMs(baseNs, endNs)).toBe(Number(deltaNs) / 1_000_000);
					expect(monotonicDeltaMs(baseNs, baseNs + BigInt(deltaMs) * 1_000_000n)).toBe(deltaMs);
				},
			),
			{ numRuns: 200 },
		);

		const handle = makeTestTiming({
			initialWallMs: 1_700_000_000_000,
			initialMonotonicNs: over104DaysNs,
		});
		const start = handle.timing.monotonicNanos();
		Effect.runSync(handle.advanceMonotonicNanos(1_000_000n));
		expect(handle.timing.elapsedNanos(start)).toBe(1_000_000n);
		expect(handle.timing.elapsedMs(start)).toBe(1);
	});

	test("backward and forward wall-clock jumps never perturb elapsed time, sleeps, deadlines, or crash windows", async () => {
		const handle = makeTestTiming({
			initialWallMs: 1_800_000_000_000,
			initialMonotonicNs: 120n * 86_400_000_000_000n,
		});
		const startNs = handle.timing.monotonicNanos();
		const cw = crashWindow(3, 1_000);

		const program = Effect.gen(function* () {
			let sleepDone = false;
			const sleepFiber = yield* Effect.forkChild(
				handle.timing.sleep(500).pipe(
					Effect.tap(() =>
						Effect.sync(() => {
							sleepDone = true;
						}),
					),
				),
			);
			const deadlineFiber = yield* Effect.forkChild(withDeadline(Effect.never, 300));
			yield* Effect.yieldNow;

			expect(cw.record(handle.timing.monotonicNanos())).toBe(false);

			handle.advanceWallMs(-3_600_000);
			expect(handle.timing.wallMs()).toBe(1_800_000_000_000 - 3_600_000);
			expect(handle.timing.elapsedMs(startNs)).toBe(0);
			expect(sleepDone).toBe(false);

			handle.setWallMs(1_900_000_000_000);
			expect(handle.timing.elapsedMs(startNs)).toBe(0);
			expect(sleepDone).toBe(false);

			yield* handle.advanceMonotonicMs(299);
			expect(handle.timing.elapsedMs(startNs)).toBe(299);
			expect(cw.record(handle.timing.monotonicNanos())).toBe(false);
			expect(sleepDone).toBe(false);

			handle.advanceWallMs(-86_400_000);
			yield* handle.advanceMonotonicMs(1);
			const deadlineExit = yield* Fiber.await(deadlineFiber);
			expect(Exit.isFailure(deadlineExit)).toBe(true);
			if (Exit.isFailure(deadlineExit)) {
				const err = Cause.findErrorOption(deadlineExit.cause);
				expect(Option.isSome(err)).toBe(true);
				if (Option.isSome(err)) {
					expect(err.value).toBeInstanceOf(DeadlineExceededError);
					if (err.value instanceof DeadlineExceededError) {
						expect(err.value.deadlineMs).toBe(300);
						expect(err.value.elapsedMs).toBe(300);
					}
				}
			}

			expect(cw.record(handle.timing.monotonicNanos())).toBe(true);
			expect(cw.retryAfterMs(handle.timing.monotonicNanos())).toBe(700);

			yield* handle.advanceMonotonicMs(200);
			yield* Fiber.join(sleepFiber);
			expect(sleepDone).toBe(true);
			expect(handle.timing.elapsedMs(startNs)).toBe(500);
			expect(handle.pendingSleeps()).toBe(0);
		}).pipe(Effect.provide(handle.layer));

		await Effect.runPromise(program);
	});
});

describe("ByteBoundedRing CR3a properties", () => {
	test("arbitrary operation sequences preserve byte/slot bounds, control reserve, and exact zero-on-empty", () => {
		type FrameOp =
			| {
					readonly op: "push";
					readonly priority: RingFramePriority;
					readonly slabIdx: number;
					readonly sliceLen: number;
					readonly overhead: number;
			  }
			| { readonly op: "shift" }
			| { readonly op: "drain"; readonly limit: number }
			| { readonly op: "filter"; readonly parity: 0 | 1 }
			| { readonly op: "clear" };

		interface TestFrame {
			readonly seq: number;
			readonly priority: RingFramePriority;
			readonly view: Uint8Array;
			readonly overhead: number;
		}

		const opArb: fc.Arbitrary<FrameOp> = fc.oneof(
			fc.record({
				op: fc.constant("push" as const),
				priority: fc.constantFrom<RingFramePriority>("data", "control"),
				slabIdx: fc.integer({ min: 0, max: 3 }),
				sliceLen: fc.integer({ min: 4, max: 32 }),
				overhead: fc.integer({ min: 0, max: 24 }),
			}),
			fc.constant({ op: "shift" as const }),
			fc.record({ op: fc.constant("drain" as const), limit: fc.integer({ min: 0, max: 5 }) }),
			fc.record({ op: fc.constant("filter" as const), parity: fc.constantFrom<0 | 1>(0, 1) }),
			fc.constant({ op: "clear" as const }),
		);

		fc.assert(
			fc.property(
				fc.constantFrom<"reject" | "dropOldest">("reject", "dropOldest"),
				fc.constantFrom<"uniqueBacking" | "copyCompact">("uniqueBacking", "copyCompact"),
				fc.array(opArb, { minLength: 10, maxLength: 80 }),
				(overflow, slabMode, ops) => {
					const maxSlots = 8;
					const maxBytes = 512;
					const controlReserveSlots = 2;
					const controlReserveBytes = 128;

					const slabs = [
						new ArrayBuffer(64),
						new ArrayBuffer(96),
						new ArrayBuffer(128),
						new ArrayBuffer(48),
					];

					const ring = new ByteBoundedRing<TestFrame>({
						maxSlots,
						maxBytes,
						controlReserveSlots,
						controlReserveBytes,
						overflow,
						slabMode,
						compactThresholdRatio: 2,
						measure: (frame): ByteAccounting => ({
							overheadBytes: frame.overhead,
							logicalBytes: frame.overhead + frame.view.byteLength,
							buffers: [frame.view.buffer],
						}),
						compact: (frame) => {
							const copy = new Uint8Array(frame.view.byteLength);
							copy.set(frame.view);
							return { ...frame, view: copy };
						},
					});

					const assertInvariants = () => {
						expect(ring.size).toBe(ring.dataSize + ring.controlSize);
						expect(ring.size).toBeLessThanOrEqual(maxSlots);
						expect(ring.dataSize).toBeLessThanOrEqual(maxSlots - controlReserveSlots);
						expect(ring.usedBytes).toBeLessThanOrEqual(maxBytes);
						expect(ring.dataBytes).toBeLessThanOrEqual(maxBytes - controlReserveBytes);
						expect(ring.usedBytes).toBeGreaterThanOrEqual(ring.dataBytes);
						expect(ring.backingBytes).toBeGreaterThanOrEqual(0);
						if (ring.empty) {
							expect(ring.size).toBe(0);
							expect(ring.dataSize).toBe(0);
							expect(ring.controlSize).toBe(0);
							expect(ring.usedBytes).toBe(0);
							expect(ring.dataBytes).toBe(0);
							expect(ring.backingBytes).toBe(0);
							expect(ring.logicalBytes).toBe(0);
							expect(ring.uniqueBackingCount).toBe(0);
						}
					};

					let seq = 0;
					for (const op of ops) {
						if (op.op === "push") {
							const slab = slabs[op.slabIdx] as ArrayBuffer;
							const len = Math.min(op.sliceLen, slab.byteLength);
							const frame: TestFrame = {
								seq: ++seq,
								priority: op.priority,
								view: new Uint8Array(slab, 0, len),
								overhead: op.overhead,
							};
							const prevControlCount = ring.controlSize;
							const res = ring.push(frame, op.priority);
							if (op.priority === "data") {
								expect(ring.controlSize).toBe(prevControlCount);
							}
							if (!res.accepted) {
								expect(res.dropped).toBe(0);
							}
						} else if (op.op === "shift") {
							ring.shift();
						} else if (op.op === "drain") {
							ring.drain(op.limit);
						} else if (op.op === "filter") {
							ring.filterInPlace((item) => item.seq % 2 === op.parity);
						} else {
							ring.clear();
						}
						assertInvariants();
					}

					while (!ring.empty) {
						ring.shift();
						assertInvariants();
					}
					expect(ring.usedBytes).toBe(0);
					expect(ring.uniqueBackingCount).toBe(0);
				},
			),
			{ numRuns: 100 },
		);
	});

	test("cross-realm resizable ArrayBuffer and growable SharedArrayBuffer under uniqueBacking and copyCompact", () => {
		const crossResizable = createCrossRealmResizableBuffer(16, 4096);
		const crossGrowable = createCrossRealmGrowableSharedBuffer(16, 4096);

		const uniqueRing = new ByteBoundedRing<ArrayBufferLike>({
			maxSlots: 4,
			maxBytes: 8192,
			slabMode: "uniqueBacking",
		});
		const pushRes1 = uniqueRing.push(crossResizable);
		expect(pushRes1.accepted).toBe(true);
		expect(uniqueRing.usedBytes).toBe(4096);
		crossResizable.resize(1024);
		expect(uniqueRing.usedBytes).toBe(4096);

		const pushRes2 = uniqueRing.push(crossGrowable);
		expect(pushRes2.accepted).toBe(true);
		expect(uniqueRing.usedBytes).toBe(8192);
		crossGrowable.grow(2048);
		expect(uniqueRing.usedBytes).toBe(8192);

		expect(uniqueRing.shift()).toBe(crossResizable);
		expect(uniqueRing.usedBytes).toBe(4096);
		expect(uniqueRing.shift()).toBe(crossGrowable);
		expect(uniqueRing.usedBytes).toBe(0);
		expect(uniqueRing.uniqueBackingCount).toBe(0);

		const tightUnique = new ByteBoundedRing<ArrayBufferLike>({
			maxSlots: 4,
			maxBytes: 128,
			slabMode: "uniqueBacking",
		});
		expect(tightUnique.push(createCrossRealmResizableBuffer(16, 4096))).toEqual({
			accepted: false,
			dropped: 0,
			reason: "oversize",
		});
		expect(tightUnique.push(createCrossRealmGrowableSharedBuffer(16, 4096))).toEqual({
			accepted: false,
			dropped: 0,
			reason: "oversize",
		});

		const compactRing = new ByteBoundedRing<Uint8Array>({
			maxSlots: 4,
			maxBytes: 64,
			slabMode: "copyCompact",
		});
		const viewRes = createCrossRealmUint8View(16, 4096, false);
		const viewSab = createCrossRealmUint8View(16, 4096, true);
		const snapshotRes = Uint8Array.from(viewRes);
		const snapshotSab = Uint8Array.from(viewSab);

		expect(compactRing.push(viewRes).accepted).toBe(true);
		expect(compactRing.push(viewSab).accepted).toBe(true);
		expect(compactRing.usedBytes).toBe(32);

		viewRes.fill(0);
		viewSab.fill(0);
		const outRes = compactRing.shift();
		const outSab = compactRing.shift();
		expect(outRes).toBeDefined();
		expect(outSab).toBeDefined();
		expect(Array.from(outRes ?? [])).toEqual(Array.from(snapshotRes));
		expect(Array.from(outSab ?? [])).toEqual(Array.from(snapshotSab));
		expect(compactRing.usedBytes).toBe(0);
		expect(compactRing.uniqueBackingCount).toBe(0);
	});

	test("reused mutable buffers array from custom measure never aliases or corrupts ring accounting", () => {
		const sharedArray: ArrayBufferLike[] = [];
		const bufA = new ArrayBuffer(64);
		const bufB = new ArrayBuffer(128);

		const ring = new ByteBoundedRing<{ readonly id: string; readonly buf: ArrayBuffer }>({
			maxSlots: 4,
			maxBytes: 512,
			slabMode: "uniqueBacking",
			measure: (item) => {
				sharedArray.length = 0;
				sharedArray.push(item.buf, item.buf);
				return {
					overheadBytes: 8,
					logicalBytes: 8 + item.buf.byteLength,
					buffers: sharedArray,
				};
			},
		});

		expect(ring.push({ id: "a", buf: bufA }).accepted).toBe(true);
		expect(ring.usedBytes).toBe(72);

		sharedArray.length = 0;
		sharedArray.push(bufB);

		expect(ring.push({ id: "b", buf: bufB }).accepted).toBe(true);
		expect(ring.usedBytes).toBe(72 + 136);
		expect(ring.uniqueBackingCount).toBe(2);

		sharedArray.length = 0;

		expect(ring.shift()?.id).toBe("a");
		expect(ring.usedBytes).toBe(136);
		expect(ring.uniqueBackingCount).toBe(1);

		expect(ring.shift()?.id).toBe("b");
		expect(ring.usedBytes).toBe(0);
		expect(ring.backingBytes).toBe(0);
		expect(ring.uniqueBackingCount).toBe(0);
	});
});

describe("Coalesce invariants", () => {
	test("makeCoalescer commits the latest value per key across bounded, failing and interval-driven flushes", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.record({
						key: fc.constantFrom("k1", "k2", "k3", "k4"),
						value: fc.integer({ min: 0, max: 5 }),
						advance: fc.constantFrom(0, 20, 50),
						failNext: fc.boolean(),
					}),
					{ minLength: 5, maxLength: 40 },
				),
				(steps) => {
					const handle = makeTestTiming({ initialWallMs: 1_000, initialMonotonicNs: 1_000n });
					return Effect.runPromise(
						Effect.gen(function* () {
							const committed = new Map<string, number>();
							const expected = new Map<string, number>();
							const batches: number[] = [];
							let shouldFail = false;
							const scope = yield* Scope.make();
							const coalescer = yield* makeCoalescer<string, number, string>({
								maxKeys: 3,
								intervalMs: 50,
								write: (batch) =>
									Effect.suspend(() => {
										if (shouldFail) {
											shouldFail = false;
											return Effect.fail("transient write error");
										}
										batches.push(batch.size);
										for (const [k, v] of batch) committed.set(k, v);
										return Effect.void;
									}),
							}).pipe(Scope.provide(scope));

							for (const step of steps) {
								if (yield* coalescer.set(step.key, step.value)) {
									expected.set(step.key, step.value);
								}
								expect(yield* coalescer.pendingSize()).toBeLessThanOrEqual(3);
								shouldFail = step.failNext;
								yield* handle.advanceMonotonicMs(step.advance);
							}

							shouldFail = false;
							yield* coalescer.close();
							expect(yield* coalescer.isClosed()).toBe(true);
							expect(yield* coalescer.pendingSize()).toBe(0);
							expect(batches.every((size) => size >= 1 && size <= 3)).toBe(true);
							expect([...committed.entries()].sort()).toEqual([...expected.entries()].sort());
							yield* Scope.close(scope, Exit.void);
							expect(handle.pendingSleeps()).toBe(0);
						}).pipe(Effect.provide(handle.layer)),
					);
				},
			),
			{ numRuns: 80 },
		);
	});

	test("Effect makeCoalescer recovers from failing writes, drains after interrupted close, and reaches closed terminal state with zero leaked timers on failed final flush", async () => {
		const handle = makeTestTiming({ initialWallMs: 1_000, initialMonotonicNs: 1_000n });

		await Effect.runPromise(
			Effect.gen(function* () {
				const written: ReadonlyMap<string, number>[] = [];
				let attempts = 0;

				const scope = yield* Scope.make();
				const coalescer = yield* makeCoalescer<string, number, string>({
					maxKeys: 8,
					intervalMs: 100,
					write: (batch) =>
						Effect.suspend(() => {
							attempts += 1;
							if (attempts === 1) {
								return Effect.fail("disk_busy");
							}
							written.push(new Map(batch));
							return Effect.void;
						}),
				}).pipe(Scope.provide(scope));

				expect(yield* coalescer.set("a", 1)).toBe(true);
				expect(yield* coalescer.set("a", 2)).toBe(true);
				expect(yield* coalescer.set("b", 10)).toBe(true);
				expect(handle.pendingSleeps()).toBe(1);

				yield* handle.advanceMonotonicMs(100);
				expect(attempts).toBe(1);
				expect(written.length).toBe(0);
				expect(yield* coalescer.pendingSize()).toBe(2);

				yield* handle.advanceMonotonicMs(100);
				expect(attempts).toBe(2);
				expect(written.length).toBe(1);
				expect(written[0]?.get("a")).toBe(2);
				expect(written[0]?.get("b")).toBe(10);
				expect(yield* coalescer.pendingSize()).toBe(0);

				yield* Scope.close(scope, Exit.void);
				expect(yield* coalescer.isClosed()).toBe(true);
				expect(handle.pendingSleeps()).toBe(0);
			}).pipe(Effect.provide(handle.layer)),
		);

		await Effect.runPromise(
			Effect.gen(function* () {
				const writeStarted = yield* Deferred.make<void>();
				const releaseWrite = yield* Deferred.make<void>();
				const committed = new Map<string, string>();
				let callNum = 0;

				const scope = yield* Scope.make();
				const coalescer = yield* makeCoalescer<string, string>({
					maxKeys: 8,
					intervalMs: 200,
					write: (batch) =>
						Effect.gen(function* () {
							callNum += 1;
							if (callNum === 1) {
								yield* Deferred.succeed(writeStarted, undefined);
								yield* Deferred.await(releaseWrite);
							}
							for (const [k, v] of batch) {
								committed.set(k, v);
							}
						}),
				}).pipe(Scope.provide(scope));

				yield* coalescer.set("doc", "v1");
				const closeFiber = yield* Effect.forkChild(coalescer.close());
				yield* Deferred.await(writeStarted);

				yield* Fiber.interrupt(closeFiber);
				const interruptExit = yield* Fiber.await(closeFiber);
				expect(Exit.isFailure(interruptExit)).toBe(true);
				expect(yield* coalescer.isClosed()).toBe(false);
				expect(yield* coalescer.pendingSize()).toBe(1);

				yield* Deferred.succeed(releaseWrite, undefined);
				yield* Scope.close(scope, Exit.void);

				expect(committed.get("doc")).toBe("v1");
				expect(yield* coalescer.isClosed()).toBe(true);
				expect(yield* coalescer.pendingSize()).toBe(0);
				expect(handle.pendingSleeps()).toBe(0);
			}).pipe(Effect.provide(handle.layer)),
		);

		await Effect.runPromise(
			Effect.gen(function* () {
				const observedErrors: string[] = [];
				const scopeWithHandler = yield* Scope.make();
				const handledCoalescer = yield* makeCoalescer<string, number, string>({
					maxKeys: 4,
					intervalMs: 100,
					write: () => Effect.fail("permanent_io_error"),
					onError: (err) =>
						Effect.sync(() => {
							observedErrors.push(err);
						}),
				}).pipe(Scope.provide(scopeWithHandler));

				yield* handledCoalescer.set("x", 99);
				yield* Scope.close(scopeWithHandler, Exit.void);

				expect(observedErrors).toEqual(["permanent_io_error"]);
				expect(yield* handledCoalescer.isClosed()).toBe(true);
				expect(handle.pendingSleeps()).toBe(0);

				const postCloseExit = yield* Effect.exit(handledCoalescer.set("y", 1));
				expect(Exit.isFailure(postCloseExit)).toBe(true);
				if (Exit.isFailure(postCloseExit)) {
					const err = Cause.findErrorOption(postCloseExit.cause);
					expect(Option.isSome(err)).toBe(true);
					if (Option.isSome(err)) {
						expect(err.value).toBeInstanceOf(CoalescerError);
						expect(err.value.reason).toBe("closed");
					}
				}

				const scopeUnhandled = yield* Scope.make();
				const unhandledCoalescer = yield* makeCoalescer<string, number, string>({
					maxKeys: 4,
					intervalMs: 100,
					write: () => Effect.fail("fatal_final_flush"),
				}).pipe(Scope.provide(scopeUnhandled));

				yield* unhandledCoalescer.set("z", 7);
				const closeExit = yield* Effect.exit(Scope.close(scopeUnhandled, Exit.void));
				expect(Exit.isFailure(closeExit)).toBe(true);
				expect(yield* unhandledCoalescer.isClosed()).toBe(true);
				expect(handle.pendingSleeps()).toBe(0);

				const postFatalExit = yield* Effect.exit(unhandledCoalescer.set("z2", 8));
				expect(Exit.isFailure(postFatalExit)).toBe(true);
				if (Exit.isFailure(postFatalExit)) {
					const err = Cause.findErrorOption(postFatalExit.cause);
					expect(Option.isSome(err) && err.value.reason === "closed").toBe(true);
				}
			}).pipe(Effect.provide(handle.layer)),
		);
	});
});

describe("R5 and R25 SQLite durability and outbox properties", () => {
	test("durableSql rolls back on failure, defect, and interruption and drains async finalizers before interrupt returns", async () => {
		const harness = createSqliteHarness();
		try {
			await Effect.runPromise(
				harness.exec.transaction((tx) =>
					tx.run("CREATE TABLE items (id TEXT PRIMARY KEY, val INTEGER NOT NULL) STRICT"),
				),
			);

			const failExit = await Effect.runPromiseExit(
				harness.exec.transaction((tx) =>
					Effect.gen(function* () {
						yield* tx.run("INSERT INTO items (id, val) VALUES (?, ?)", "f1", 1);
						return yield* Effect.fail("domain_failure");
					}),
				),
			);
			expect(Exit.isFailure(failExit)).toBe(true);

			const defectExit = await Effect.runPromiseExit(
				harness.exec.transaction((tx) =>
					Effect.gen(function* () {
						yield* tx.run("INSERT INTO items (id, val) VALUES (?, ?)", "d1", 2);
						return yield* Effect.die(new Error("unexpected_defect"));
					}),
				),
			);
			expect(Exit.isFailure(defectExit)).toBe(true);

			const inserted = await Effect.runPromise(Deferred.make<void>());
			let finalizerCompleted = false;

			await Effect.runPromise(
				Effect.gen(function* () {
					const fiber = yield* Effect.forkChild(
						harness.exec.transaction((tx) =>
							Effect.gen(function* () {
								yield* tx.run("INSERT INTO items (id, val) VALUES (?, ?)", "i1", 3);
								yield* Deferred.succeed(inserted, undefined);
								return yield* Effect.never;
							}).pipe(
								Effect.ensuring(
									Effect.promise(async () => {
										await Promise.resolve();
										await Promise.resolve();
										finalizerCompleted = true;
									}),
								),
							),
						),
					);
					yield* Deferred.await(inserted);
					yield* Fiber.interrupt(fiber);
					expect(finalizerCompleted).toBe(true);
					expect(harness.inTransaction()).toBe(false);
				}),
			);

			const countRow = await Effect.runPromise(
				harness.exec.transaction((tx) =>
					tx.get<{ readonly cnt: number }>("SELECT COUNT(*) AS cnt FROM items"),
				),
			);
			expect(Option.isSome(countRow) && countRow.value.cnt === 0).toBe(true);
		} finally {
			harness.db.close();
		}
	});

	test("executeOnce guarantees exact idempotent commit replay, refusal replay, and digest conflict detection", async () => {
		const harness = createSqliteHarness();
		try {
			await Effect.runPromise(
				harness.exec.transaction((tx) =>
					Effect.gen(function* () {
						yield* createRequestLedger(tx, "req_ledger");
						yield* tx.run(
							"CREATE TABLE ledger_effects (id TEXT PRIMARY KEY, count INTEGER NOT NULL) STRICT",
						);
					}),
				),
			);

			let commitApplyCount = 0;
			const firstCommit = await Effect.runPromise(
				executeOnce(harness.exec, "req_ledger", "req_commit_1", "sha256:aaa", (tx) =>
					Effect.gen(function* () {
						commitApplyCount += 1;
						yield* tx.run(
							"INSERT INTO ledger_effects (id, count) VALUES (?, ?)",
							"req_commit_1",
							commitApplyCount,
						);
						return { kind: "committed" as const, value: { seq: 1, ok: true } };
					}),
				),
			);
			expect(firstCommit).toEqual({ kind: "committed", value: { seq: 1, ok: true } });

			const replayCommit = await Effect.runPromise(
				executeOnce(harness.exec, "req_ledger", "req_commit_1", "sha256:aaa", () => {
					commitApplyCount += 1;
					return Effect.succeed({ kind: "committed" as const, value: { seq: 99, ok: false } });
				}),
			);
			expect(replayCommit).toEqual({ kind: "committed", value: { seq: 1, ok: true } });
			expect(commitApplyCount).toBe(1);

			const conflict = await Effect.runPromise(
				executeOnce(harness.exec, "req_ledger", "req_commit_1", "sha256:bbb", () => {
					commitApplyCount += 1;
					return Effect.succeed({ kind: "committed" as const, value: { seq: 2, ok: true } });
				}),
			);
			expect(conflict).toEqual({
				kind: "idempotency_conflict",
				requestId: "req_commit_1",
				expectedDigest: "sha256:aaa",
				actualDigest: "sha256:bbb",
			});
			expect(commitApplyCount).toBe(1);

			let refuseApplyCount = 0;
			const firstRefuse = await Effect.runPromise(
				executeOnce<string>(harness.exec, "req_ledger", "req_refuse_1", "sha256:ref1", () => {
					refuseApplyCount += 1;
					return Effect.succeed({
						kind: "refused" as const,
						code: "quota_exceeded",
						reason: "cap reached",
						detail: { limit: 10 },
					});
				}),
			);
			expect(firstRefuse).toEqual({
				kind: "refused",
				code: "quota_exceeded",
				reason: "cap reached",
				detail: { limit: 10 },
			});

			const replayRefuse = await Effect.runPromise(
				executeOnce(harness.exec, "req_ledger", "req_refuse_1", "sha256:ref1", () => {
					refuseApplyCount += 1;
					return Effect.succeed({ kind: "committed" as const, value: "should_not_run" });
				}),
			);
			expect(replayRefuse).toEqual(firstRefuse);
			expect(refuseApplyCount).toBe(1);

			const lookupRefuse = await Effect.runPromise(
				harness.exec.transaction((tx) =>
					lookupRequest(tx, "req_ledger", "req_refuse_1", "sha256:ref1"),
				),
			);
			expect(lookupRefuse).toEqual(firstRefuse);

			let cases = 0;
			await fc.assert(
				fc.asyncProperty(
					fc.string({ minLength: 1, maxLength: 16 }),
					fc.string({ minLength: 1, maxLength: 16 }),
					fc.integer({ min: -10_000, max: 10_000 }),
					async (rawId, digest, payload) => {
						cases += 1;
						const reqId = `prop_${cases}_${rawId}`;
						let runs = 0;
						const r1 = await Effect.runPromise(
							executeOnce(harness.exec, "req_ledger", reqId, digest, () => {
								runs += 1;
								return Effect.succeed({ kind: "committed" as const, value: payload });
							}),
						);
						const r2 = await Effect.runPromise(
							executeOnce(harness.exec, "req_ledger", reqId, digest, () => {
								runs += 1;
								return Effect.succeed({ kind: "committed" as const, value: payload + 1 });
							}),
						);
						const r3 = await Effect.runPromise(
							executeOnce(harness.exec, "req_ledger", reqId, `${digest}_diff`, () => {
								runs += 1;
								return Effect.succeed({ kind: "committed" as const, value: payload + 2 });
							}),
						);
						expect(r1).toEqual({ kind: "committed", value: payload });
						expect(r2).toEqual(r1);
						expect(r3.kind).toBe("idempotency_conflict");
						expect(runs).toBe(1);
					},
				),
				{ numRuns: 30 },
			);
		} finally {
			harness.db.close();
		}
	});

	test("additive DDL guard rejects nullable/overflow arithmetic defaults and DROP while accepting provably non-null COALESCE", async () => {
		const allowedSql =
			"ALTER TABLE items ADD COLUMN score INTEGER NOT NULL DEFAULT (COALESCE(NULL, 1))";
		const harness = createSqliteHarness();
		try {
			const v1: readonly Migration[] = [
				{
					version: 1,
					apply: (tx) => tx.run("CREATE TABLE items (id TEXT PRIMARY KEY) STRICT"),
				},
			];
			expect(
				await Effect.runPromise(
					migrateService(harness.exec, v1, "svc", { release: "1.0.0", previous: null }),
				),
			).toBe(1);

			for (const forbidden of [
				"ALTER TABLE items ADD COLUMN bad1 INTEGER NOT NULL DEFAULT (1/0)",
				"ALTER TABLE items ADD COLUMN bad2 INTEGER NOT NULL DEFAULT (1%0.5)",
				"ALTER TABLE main.items ADD bad3 REAL NOT NULL DEFAULT (1e999-1e999)",
				'ALTER TABLE "items" ADD COLUMN "bad4" TEXT NOT NULL',
				"CREATE TABLE extra (id TEXT); DROP TABLE extra",
				"ALTER TABLE items RENAME COLUMN id TO key",
			]) {
				const badV2: readonly Migration[] = [
					...v1,
					{ version: 2, apply: (tx) => tx.run(forbidden) },
				];
				const badExit = await Effect.runPromiseExit(
					migrateService(harness.exec, badV2, "svc", {
						release: "1.1.0",
						previous: { release: "1.0.0", schemaVersion: 1 },
					}),
				);
				expect(Exit.isFailure(badExit)).toBe(true);
				if (Exit.isFailure(badExit)) {
					const err = Cause.findErrorOption(badExit.cause);
					expect(
						Option.isSome(err) &&
							err.value instanceof SqlError &&
							err.value.code === "forbidden_ddl",
					).toBe(true);
				}
			}

			const goodV2: readonly Migration[] = [
				...v1,
				{
					version: 2,
					apply: (tx) => tx.run(allowedSql),
				},
			];
			expect(
				await Effect.runPromise(
					migrateService(harness.exec, goodV2, "svc", {
						release: "1.1.0",
						previous: { release: "1.0.0", schemaVersion: 1 },
					}),
				),
			).toBe(2);
		} finally {
			harness.db.close();
		}
	});

	test("outbox enforces per-target single-head serialization, crash-in-sending reconciliation, 24h interrupt reconciliation before abandon, and stale-worker fencing", async () => {
		const schedule: OutboxRetrySchedule = {
			kind: "steps",
			steps: [1_000, 2_000, 5_000],
			capMs: 10_000,
			jitter: "none",
			maxAttempts: 5,
		};

		const harness = createSqliteHarness();
		try {
			await Effect.runPromise(harness.exec.transaction((tx) => createOutboxSchema(tx)));
			const port = sqlOutboxPort<{ readonly n: number }, { readonly ok: boolean }>(
				harness.exec,
				(raw) => Effect.succeed(raw as { readonly n: number }),
			);

			await Effect.runPromise(
				Effect.gen(function* () {
					yield* TestClock.setTime(10_000);
					yield* harness.exec.transaction((tx) =>
						Effect.gen(function* () {
							yield* enqueueOutbox(tx, {
								key: "a1",
								target: "target-A",
								effect: "deliver",
								payload: { n: 1 },
								createdAt: 10_000,
							});
							yield* enqueueOutbox(tx, {
								key: "a2",
								target: "target-A",
								effect: "deliver",
								payload: { n: 2 },
								createdAt: 10_000,
							});
							yield* enqueueOutbox(tx, {
								key: "b1",
								target: "target-B",
								effect: "deliver",
								payload: { n: 3 },
								createdAt: 10_000,
							});
						}),
					);

					const seenOrder: string[] = [];
					let allowA1 = false;
					const target: OutboxTarget<{ readonly n: number }, { readonly ok: boolean }> = {
						reconcile: (item) =>
							Effect.sync(() => {
								seenOrder.push(`reconcile:${item.key}`);
								if (item.key === "a1" && allowA1) {
									return { kind: "done", receipt: { ok: true } } satisfies OutboxReconcileResult<{
										readonly ok: boolean;
									}>;
								}
								return { kind: "unknown", retryAfterMs: 1_000 } satisfies OutboxReconcileResult<{
									readonly ok: boolean;
								}>;
							}),
						send: (item) =>
							Effect.sync(() => {
								seenOrder.push(`send:${item.key}`);
								if (item.key === "a1") {
									return { kind: "unknown", retryAfterMs: 1_000 } satisfies OutboxSettlement<{
										readonly ok: boolean;
									}>;
								}
								return { kind: "done", receipt: { ok: true } } satisfies OutboxSettlement<{
									readonly ok: boolean;
								}>;
							}),
					};

					const pass1 = yield* dispatchOutboxDue(port, {
						effects: new Map([["deliver", target]]),
						schedule,
						batch: 10,
						leaseMs: 5_000,
					});
					expect(pass1).toEqual({
						processed: 2,
						done: 1,
						failed: 0,
						unknown: 1,
						abandoned: 0,
						skipped: 0,
					});
					expect(seenOrder).toEqual(["send:a1", "send:b1"]);

					yield* TestClock.adjust(Duration.millis(1_000));
					const dueWhileA1Unknown = yield* port.due(11_000, 10);
					expect(dueWhileA1Unknown.map((i) => i.key)).toEqual(["a1"]);

					allowA1 = true;
					const pass2 = yield* dispatchOutboxDue(port, {
						effects: new Map([["deliver", target]]),
						schedule,
						batch: 10,
						leaseMs: 5_000,
					});
					expect(pass2.done).toBe(1);
					expect(seenOrder).toEqual(["send:a1", "send:b1", "reconcile:a1"]);

					const pass3 = yield* dispatchOutboxDue(port, {
						effects: new Map([["deliver", target]]),
						schedule,
						batch: 10,
						leaseMs: 5_000,
					});
					expect(pass3.done).toBe(1);
					expect(seenOrder).toEqual(["send:a1", "send:b1", "reconcile:a1", "send:a2"]);
				}).pipe(Effect.provide(TestClock.layer())),
			);

			await Effect.runPromise(
				Effect.gen(function* () {
					yield* TestClock.setTime(50_000);
					yield* harness.exec.transaction((tx) =>
						Effect.gen(function* () {
							yield* enqueueOutbox(tx, {
								key: "crash_done",
								target: "target-crash-1",
								effect: "deliver",
								payload: { n: 10 },
								createdAt: 50_000,
							});
							yield* enqueueOutbox(tx, {
								key: "crash_absent",
								target: "target-crash-2",
								effect: "deliver",
								payload: { n: 11 },
								createdAt: 50_000,
							});
						}),
					);

					const due = yield* port.due(50_000, 10);
					for (const item of due) {
						expect(yield* port.claim(item, 50_000, 51_000)).toBe(true);
						expect(yield* port.markSending(item)).toBe(true);
					}

					yield* TestClock.adjust(Duration.millis(2_000));
					const events: string[] = [];
					const crashTarget: OutboxTarget<{ readonly n: number }, { readonly ok: boolean }> = {
						reconcile: (item) =>
							Effect.sync(() => {
								events.push(`reconcile:${item.key}:att=${item.attempts}`);
								return item.key === "crash_done"
									? { kind: "done", receipt: { ok: true } }
									: { kind: "absent" };
							}),
						send: (item) =>
							Effect.sync(() => {
								events.push(`send:${item.key}:att=${item.attempts}`);
								return { kind: "done", receipt: { ok: true } };
							}),
					};

					const crashReport = yield* dispatchOutboxDue(port, {
						effects: new Map([["deliver", crashTarget]]),
						schedule,
						batch: 10,
						leaseMs: 5_000,
					});
					expect(crashReport.done).toBe(2);
					expect(events).toEqual([
						"reconcile:crash_done:att=1",
						"reconcile:crash_absent:att=1",
						"send:crash_absent:att=1",
					]);

					const attemptsRow = yield* harness.exec.transaction((tx) =>
						tx.get<{ readonly attempts: number; readonly state: string }>(
							"SELECT attempts, state FROM hudson_outbox WHERE key = ?",
							"crash_absent",
						),
					);
					expect(Option.isSome(attemptsRow)).toBe(true);
					if (Option.isSome(attemptsRow)) {
						expect(attemptsRow.value.attempts).toBe(2);
						expect(attemptsRow.value.state).toBe("done");
					}
				}).pipe(Effect.provide(TestClock.layer())),
			);

			await Effect.runPromise(
				Effect.gen(function* () {
					const horizon24h = 24 * 60 * 60 * 1_000;
					expect(OUTBOX_ABANDONMENT_HORIZON_MS).toBeGreaterThan(horizon24h);
					yield* TestClock.setTime(100_000);
					yield* harness.exec.transaction((tx) =>
						enqueueOutbox(tx, {
							key: "horizon_interrupt",
							target: "target-horizon",
							effect: "deliver",
							payload: { n: 99 },
							createdAt: 100_000,
						}),
					);

					const sendStarted = yield* Deferred.make<void>();
					let reconcileCalled = 0;
					let sendCalled = 0;

					const horizonTarget: OutboxTarget<{ readonly n: number }, { readonly ok: boolean }> = {
						reconcile: () =>
							Effect.sync(() => {
								reconcileCalled += 1;
								return { kind: "absent" };
							}),
						send: () =>
							Effect.gen(function* () {
								sendCalled += 1;
								yield* Deferred.succeed(sendStarted, undefined);
								return yield* Effect.never;
							}),
					};

					const fiber = yield* Effect.forkChild(
						dispatchOutboxDue(port, {
							effects: new Map([["deliver", horizonTarget]]),
							schedule,
							batch: 10,
							leaseMs: 5_000,
							abandonmentHorizonMs: horizon24h,
						}),
					);
					yield* Deferred.await(sendStarted);

					yield* TestClock.adjust(Duration.millis(horizon24h + 1_000));
					yield* Fiber.interrupt(fiber);
					const intrExit = yield* Fiber.await(fiber);
					expect(Exit.isFailure(intrExit)).toBe(true);
					expect(sendCalled).toBe(1);
					expect(reconcileCalled).toBe(0);

					const midRow = yield* harness.exec.transaction((tx) =>
						tx.get<{ readonly state: string; readonly nextAt: number | null }>(
							"SELECT state, nextAt FROM hudson_outbox WHERE key = ?",
							"horizon_interrupt",
						),
					);
					expect(Option.isSome(midRow)).toBe(true);
					if (Option.isSome(midRow)) {
						expect(midRow.value.state).toBe("unknown");
						expect(midRow.value.nextAt).toBe(100_000 + horizon24h + 1_000);
					}

					const postReport = yield* dispatchOutboxDue(port, {
						effects: new Map([["deliver", horizonTarget]]),
						schedule,
						batch: 10,
						leaseMs: 5_000,
						abandonmentHorizonMs: horizon24h,
					});
					expect(reconcileCalled).toBe(1);
					expect(sendCalled).toBe(1);
					expect(postReport.abandoned).toBe(1);

					const finalRow = yield* harness.exec.transaction((tx) =>
						tx.get<{ readonly state: string }>(
							"SELECT state FROM hudson_outbox WHERE key = ?",
							"horizon_interrupt",
						),
					);
					expect(Option.isSome(finalRow) && finalRow.value.state === "abandoned").toBe(true);
				}).pipe(Effect.provide(TestClock.layer())),
			);

			await Effect.runPromise(
				Effect.gen(function* () {
					yield* harness.exec.transaction((tx) =>
						enqueueOutbox(tx, {
							key: "fence_key",
							target: "target-fence",
							effect: "deliver",
							payload: { n: 77 },
							createdAt: 1_000,
						}),
					);

					const dueA = yield* port.due(1_000, 10);
					const itemA = dueA.find((row) => row.key === "fence_key") as OutboxItem<{
						readonly n: number;
					}>;
					expect(itemA).toBeDefined();
					expect(yield* port.claim(itemA, 1_000, 2_000)).toBe(true);
					expect(yield* port.markSending(itemA)).toBe(true);

					const dueB = yield* port.due(3_000, 10);
					const itemB = dueB.find((row) => row.key === "fence_key") as OutboxItem<{
						readonly n: number;
					}>;
					expect(itemB).toBeDefined();
					expect(itemB.revision).toBe(itemA.revision + 1);
					expect(yield* port.claim(itemB, 3_000, 5_000)).toBe(true);
					expect(yield* port.settle(itemB, { kind: "done", receipt: { ok: true } }, null)).toBe(
						true,
					);

					const staleSettled = yield* port.settle(
						itemA,
						{ kind: "failed", reason: "stale_worker" },
						null,
					);
					expect(staleSettled).toBe(false);

					const row = yield* harness.exec.transaction((tx) =>
						tx.get<{ readonly state: string; readonly result: string | null }>(
							"SELECT state, result FROM hudson_outbox WHERE key = ?",
							"fence_key",
						),
					);
					expect(Option.isSome(row)).toBe(true);
					if (Option.isSome(row)) {
						expect(row.value.state).toBe("done");
						expect(row.value.result).toBe('{"kind":"done","receipt":{"ok":true}}');
					}
				}),
			);

			expect(new OutboxError({ code: "invalid_bounds", message: "test" })._tag).toBe("OutboxError");
		} finally {
			harness.db.close();
		}
	});

	test("outbox enforces 13-day horizon permanent unknown head blocking, markSending lease/peer exclusion, retryAfterMs spacing, and probe exhaustion", async () => {
		expect(OUTBOX_ABANDONMENT_HORIZON_MS).toBe(13 * 86_400_000);

		const harness = createSqliteHarness();
		try {
			await Effect.runPromise(harness.exec.transaction((tx) => createOutboxSchema(tx)));
			const port = sqlOutboxPort<{ readonly n: number }, { readonly ok: boolean }>(
				harness.exec,
				(raw) => Effect.succeed(raw as { readonly n: number }),
			);

			await Effect.runPromise(
				Effect.gen(function* () {
					const t0 = 1_000_000;
					yield* TestClock.setTime(t0);
					yield* harness.exec.transaction((tx) =>
						Effect.gen(function* () {
							yield* enqueueOutbox(tx, {
								key: "d14_head",
								target: "target-13d-A",
								effect: "deliver",
								payload: { n: 1 },
								createdAt: t0,
							});
							yield* enqueueOutbox(tx, {
								key: "d14_next",
								target: "target-13d-A",
								effect: "deliver",
								payload: { n: 2 },
								createdAt: t0,
							});
							yield* enqueueOutbox(tx, {
								key: "d14_other_1",
								target: "target-13d-B",
								effect: "deliver",
								payload: { n: 3 },
								createdAt: t0,
							});
						}),
					);

					let reconcileCalls = 0;
					const sentKeys: string[] = [];
					const target: OutboxTarget<{ readonly n: number }, { readonly ok: boolean }> = {
						reconcile: () =>
							Effect.sync(() => {
								reconcileCalls += 1;
								return { kind: "unknown", reason: "still_inconclusive" };
							}),
						send: (item) =>
							Effect.sync(() => {
								sentKeys.push(item.key);
								if (item.key === "d14_head") {
									return { kind: "unknown", retryAfterMs: 1_000 };
								}
								return { kind: "done", receipt: { ok: true } };
							}),
					};

					const schedule: OutboxRetrySchedule = {
						kind: "steps",
						steps: [1_000],
						capMs: 5_000,
						jitter: "none",
						maxAttempts: 5,
					};

					const p1 = yield* dispatchOutboxDue(port, {
						effects: new Map([["deliver", target]]),
						schedule,
						batch: 10,
						leaseMs: 5_000,
					});
					expect(p1.done).toBe(1);
					expect(p1.unknown).toBe(1);
					expect(sentKeys).toEqual(["d14_head", "d14_other_1"]);

					yield* TestClock.adjust(Duration.millis(14 * 86_400_000));
					const p2 = yield* dispatchOutboxDue(port, {
						effects: new Map([["deliver", target]]),
						schedule,
						batch: 10,
						leaseMs: 5_000,
					});
					expect(p2.unknown).toBe(1);
					expect(reconcileCalls).toBe(1);

					const headRow = yield* harness.exec.transaction((tx) =>
						tx.get<{ readonly state: string; readonly nextAt: number | null }>(
							"SELECT state, nextAt FROM hudson_outbox WHERE key = ?",
							"d14_head",
						),
					);
					expect(Option.isSome(headRow)).toBe(true);
					if (Option.isSome(headRow)) {
						expect(headRow.value.state).toBe("unknown");
						expect(headRow.value.nextAt).toBeNull();
					}

					yield* TestClock.adjust(Duration.millis(60_000));
					const p3 = yield* dispatchOutboxDue(port, {
						effects: new Map([["deliver", target]]),
						schedule,
						batch: 10,
						leaseMs: 5_000,
					});
					expect(p3.processed).toBe(0);
					expect(reconcileCalls).toBe(1);

					const otherNow = t0 + 14 * 86_400_000 + 60_000;
					yield* harness.exec.transaction((tx) =>
						enqueueOutbox(tx, {
							key: "d14_other_2",
							target: "target-13d-B",
							effect: "deliver",
							payload: { n: 4 },
							createdAt: otherNow,
						}),
					);
					const p4 = yield* dispatchOutboxDue(port, {
						effects: new Map([["deliver", target]]),
						schedule,
						batch: 10,
						leaseMs: 5_000,
					});
					expect(p4.done).toBe(1);
					expect(sentKeys).toEqual(["d14_head", "d14_other_1", "d14_other_2"]);
					expect(reconcileCalls).toBe(1);

					const blockedNext = yield* harness.exec.transaction((tx) =>
						tx.get<{ readonly state: string }>(
							"SELECT state FROM hudson_outbox WHERE key = ?",
							"d14_next",
						),
					);
					expect(Option.isSome(blockedNext) && blockedNext.value.state === "pending").toBe(true);
				}).pipe(Effect.provide(TestClock.layer())),
			);

			await Effect.runPromise(
				Effect.gen(function* () {
					yield* TestClock.setTime(10_000);
					yield* harness.exec.transaction((tx) =>
						enqueueOutbox(tx, {
							key: "ms_expired",
							target: "target-ms-exp",
							effect: "deliver",
							payload: { n: 1 },
							createdAt: 10_000,
						}),
					);
					const expDue = yield* port.due(10_000, 10);
					const expItem = expDue.find((row) => row.key === "ms_expired") as OutboxItem<{
						readonly n: number;
					}>;
					expect(expItem).toBeDefined();
					expect(yield* port.claim(expItem, 10_000, 11_000)).toBe(true);
					yield* TestClock.adjust(Duration.millis(2_000));
					expect(yield* port.markSending(expItem, 12_000)).toBe(false);
					const expRow = yield* harness.exec.transaction((tx) =>
						tx.get<{ readonly state: string; readonly attempts: number }>(
							"SELECT state, attempts FROM hudson_outbox WHERE key = ?",
							"ms_expired",
						),
					);
					expect(Option.isSome(expRow)).toBe(true);
					if (Option.isSome(expRow)) {
						expect(expRow.value.state).toBe("pending");
						expect(expRow.value.attempts).toBe(0);
					}

					yield* TestClock.setTime(20_000);
					yield* harness.exec.transaction((tx) =>
						enqueueOutbox(tx, {
							key: "ms_low",
							target: "target-ms-prio",
							effect: "deliver",
							payload: { n: 1 },
							priority: 0,
							createdAt: 20_000,
						}),
					);
					const lowDue = yield* port.due(20_000, 10);
					const lowItem = lowDue.find((row) => row.key === "ms_low") as OutboxItem<{
						readonly n: number;
					}>;
					expect(lowItem).toBeDefined();
					expect(yield* port.claim(lowItem, 20_000, 25_000)).toBe(true);
					yield* harness.exec.transaction((tx) =>
						enqueueOutbox(tx, {
							key: "ms_high",
							target: "target-ms-prio",
							effect: "deliver",
							payload: { n: 2 },
							priority: 10,
							createdAt: 20_100,
						}),
					);
					expect(yield* port.markSending(lowItem, 20_200)).toBe(false);

					yield* TestClock.setTime(30_000);
					yield* harness.exec.transaction((tx) =>
						Effect.gen(function* () {
							yield* enqueueOutbox(tx, {
								key: "ms_peer_1",
								target: "target-ms-two",
								effect: "deliver",
								payload: { n: 1 },
								createdAt: 30_000,
							});
							yield* enqueueOutbox(tx, {
								key: "ms_peer_2",
								target: "target-ms-two",
								effect: "deliver",
								payload: { n: 2 },
								createdAt: 30_000,
							});
						}),
					);
					const peerDue = yield* port.due(30_000, 10);
					const peer1 = peerDue.find((row) => row.key === "ms_peer_1") as OutboxItem<{
						readonly n: number;
					}>;
					expect(peer1).toBeDefined();
					expect(yield* port.claim(peer1, 30_000, 35_000)).toBe(true);
					expect(yield* port.markSending(peer1, 30_100)).toBe(true);

					const peer2Snapshot: OutboxItem<{ readonly n: number }> = {
						...peer1,
						seq: peer1.seq + 1,
						key: "ms_peer_2",
						revision: 0,
						leaseUntil: 0,
						state: "pending",
					};
					expect(yield* port.claim(peer2Snapshot, 30_200, 35_200)).toBe(false);
					expect(yield* port.markSending(peer2Snapshot, 30_200)).toBe(false);

					const sendingCount = yield* harness.exec.transaction((tx) =>
						tx.get<{ readonly cnt: number }>(
							"SELECT COUNT(*) AS cnt FROM hudson_outbox WHERE target = ? AND state = 'sending'",
							"target-ms-two",
						),
					);
					expect(Option.isSome(sendingCount) && sendingCount.value.cnt === 1).toBe(true);
				}).pipe(Effect.provide(TestClock.layer())),
			);

			const retryAfterPort = sqlOutboxPort<{ readonly n: number }, { readonly ok: boolean }>(
				harness.exec,
				(raw) => Effect.succeed(raw as { readonly n: number }),
				"target-retry-after",
			);

			await Effect.runPromise(
				Effect.gen(function* () {
					const t0 = 100_000;
					yield* TestClock.setTime(t0);
					yield* harness.exec.transaction((tx) =>
						enqueueOutbox(tx, {
							key: "retry_after_key",
							target: "target-retry-after",
							effect: "deliver",
							payload: { n: 1 },
							createdAt: t0,
						}),
					);

					let sendCalls = 0;
					let reconcileCalls = 0;
					const target: OutboxTarget<{ readonly n: number }, { readonly ok: boolean }> = {
						reconcile: () =>
							Effect.sync(() => {
								reconcileCalls += 1;
								return { kind: "unknown", retryAfterMs: 8_000 };
							}),
						send: () =>
							Effect.sync(() => {
								sendCalls += 1;
								return { kind: "unknown", retryAfterMs: 8_000 };
							}),
					};
					const schedule: OutboxRetrySchedule = {
						kind: "steps",
						steps: [100],
						capMs: 30_000,
						jitter: "none",
						maxAttempts: 3,
					};
					const cappedHugeRetryAfter = yield* computeOutboxBackoff(schedule, {
						attempt: 1,
						retryAfterMs: 30 * 24 * 60 * 60 * 1_000,
					});
					expect(cappedHugeRetryAfter).toBe(30_000);

					const r1 = yield* dispatchOutboxDue(retryAfterPort, {
						effects: new Map([["deliver", target]]),
						schedule,
						batch: 10,
						leaseMs: 1_000,
					});
					expect(r1.unknown).toBe(1);
					expect(sendCalls).toBe(1);
					expect(reconcileCalls).toBe(0);

					yield* TestClock.adjust(Duration.millis(7_999));
					const rTooEarly = yield* dispatchOutboxDue(retryAfterPort, {
						effects: new Map([["deliver", target]]),
						schedule,
						batch: 10,
						leaseMs: 1_000,
					});
					expect(rTooEarly.processed).toBe(0);
					expect(sendCalls).toBe(1);
					expect(reconcileCalls).toBe(0);

					yield* TestClock.adjust(Duration.millis(1));
					const rProbe1 = yield* dispatchOutboxDue(retryAfterPort, {
						effects: new Map([["deliver", target]]),
						schedule,
						batch: 10,
						leaseMs: 1_000,
					});
					expect(rProbe1.unknown).toBe(1);
					expect(reconcileCalls).toBe(1);

					yield* TestClock.adjust(Duration.millis(7_999));
					const rTooEarly2 = yield* dispatchOutboxDue(retryAfterPort, {
						effects: new Map([["deliver", target]]),
						schedule,
						batch: 10,
						leaseMs: 1_000,
					});
					expect(rTooEarly2.processed).toBe(0);
					expect(reconcileCalls).toBe(1);

					yield* TestClock.adjust(Duration.millis(1));
					const rProbe2 = yield* dispatchOutboxDue(retryAfterPort, {
						effects: new Map([["deliver", target]]),
						schedule,
						batch: 10,
						leaseMs: 1_000,
					});
					expect(rProbe2.unknown).toBe(1);
					expect(reconcileCalls).toBe(2);

					yield* TestClock.adjust(Duration.millis(8_000));
					const rProbe3 = yield* dispatchOutboxDue(retryAfterPort, {
						effects: new Map([["deliver", target]]),
						schedule,
						batch: 10,
						leaseMs: 1_000,
					});
					expect(rProbe3.unknown).toBe(1);
					expect(reconcileCalls).toBe(3);

					const exhaustedRow = yield* harness.exec.transaction((tx) =>
						tx.get<{
							readonly state: string;
							readonly probes: number;
							readonly nextAt: number | null;
						}>("SELECT state, probes, nextAt FROM hudson_outbox WHERE key = ?", "retry_after_key"),
					);
					expect(Option.isSome(exhaustedRow)).toBe(true);
					if (Option.isSome(exhaustedRow)) {
						expect(exhaustedRow.value.state).toBe("unknown");
						expect(exhaustedRow.value.probes).toBe(3);
						expect(exhaustedRow.value.nextAt).toBeNull();
					}

					yield* TestClock.adjust(Duration.millis(60_000));
					const rAfterExhaust = yield* dispatchOutboxDue(retryAfterPort, {
						effects: new Map([["deliver", target]]),
						schedule,
						batch: 10,
						leaseMs: 1_000,
					});
					expect(rAfterExhaust.processed).toBe(0);
					expect(reconcileCalls).toBe(3);
				}).pipe(Effect.provide(TestClock.layer())),
			);
		} finally {
			harness.db.close();
		}
	});
});

describe("Discovery, decisions, worker-entry, UI catalog, and conversation properties", () => {
	test("discovery select: isolation (find-file vs find_file) and BM25 tie determinism + permutation invariance", () => {
		const hyphenCard: CapabilitySearchCard = {
			id: "cap_hyphen",
			name: "find-file",
			namespace: "fs",
			tags: ["search"],
			description: "Find files by hyphenated tool name",
		};
		const underscoreCard: CapabilitySearchCard = {
			id: "cap_underscore",
			name: "find_file",
			namespace: "fs",
			tags: ["search"],
			description: "Find files by underscored tool name",
		};
		const index = buildCapabilityIndex([hyphenCard, underscoreCard]);

		const onlyHyphen = index.search("select:find-file");
		expect(onlyHyphen.mode).toBe("select");
		expect(onlyHyphen.hits.map((h) => h.card.name)).toEqual(["find-file"]);

		const onlyUnderscore = index.search("select:find_file");
		expect(onlyUnderscore.mode).toBe("select");
		expect(onlyUnderscore.hits.map((h) => h.card.name)).toEqual(["find_file"]);

		const bothOrdered = index.search("select:find_file, find-file");
		expect(bothOrdered.hits.map((h) => h.card.name)).toEqual(["find_file", "find-file"]);

		const tieCards: CapabilitySearchCard[] = [
			{
				id: "id_z",
				name: "alpha",
				sortKey: "01",
				namespace: "ns",
				tags: ["sync"],
				description: "sync data",
			},
			{
				id: "id_a",
				name: "alpha",
				sortKey: "01",
				namespace: "ns",
				tags: ["sync"],
				description: "sync data",
			},
			{
				id: "id_m",
				name: "beta",
				sortKey: "00",
				namespace: "ns",
				tags: ["sync"],
				description: "sync data",
			},
		];
		const tieHits = rankCapabilityCards(tieCards, "sync");
		expect(tieHits.map((h) => h.card.id)).toEqual(["id_m", "id_a", "id_z"]);

		const cardPool: readonly CapabilitySearchCard[] = [
			{
				id: "c1",
				name: "git__list_pull_requests",
				namespace: "git",
				tags: ["pr", "review"],
				description: "List pull requests in a repository",
			},
			{
				id: "c2",
				name: "git__merge_pull_request",
				namespace: "git",
				tags: ["pr", "merge"],
				description: "Merge an open pull request in a repository",
			},
			{
				id: "c3",
				name: "mail__send_message",
				namespace: "mail",
				tags: ["email", "send"],
				description: "Send an email message to a recipient",
			},
			{
				id: "c4",
				name: "mail__read_inbox",
				namespace: "mail",
				tags: ["email", "inbox"],
				description: "Read recent mail messages from inbox",
			},
			{
				id: "c5",
				name: "fs__read_file",
				namespace: "fs",
				tags: ["file", "read"],
				description: "Read a file from disk",
			},
			{
				id: "c6",
				name: "fs__search_files",
				namespace: "fs",
				tags: ["file", "search"],
				description: "Search files in workspace",
			},
		];

		fc.assert(
			fc.property(
				fc.shuffledSubarray([...cardPool], {
					minLength: cardPool.length,
					maxLength: cardPool.length,
				}),
				fc.constantFrom("pr repo", "email send", "read file", "git pull request", "search"),
				(permuted, query) => {
					const baseline = rankCapabilityCards(cardPool, query).map((h) => ({
						id: h.card.id,
						exact: h.exact,
						covered: h.covered,
					}));
					const actual = rankCapabilityCards(permuted, query).map((h) => ({
						id: h.card.id,
						exact: h.exact,
						covered: h.covered,
					}));
					expect(actual).toEqual(baseline);
				},
			),
			{ numRuns: 100 },
		);
	});

	test("DecisionCompiler enforces chunk bounds and parseDecisionBatchAnswers normalizes arbitrary probabilities", async () => {
		const makeQuestions = (count: number): DecisionQuestion[] =>
			Array.from({ length: count }, (_, idx) => ({
				type: "predicate" as const,
				name: `q_${idx}`,
				instructions: `Evaluate condition ${idx}`,
			}));

		const makeReq = (count: number): DecisionRequest => ({
			type: "triage_batch",
			purpose: "triage",
			input: "shared evidence payload",
			questions: makeQuestions(count),
		});

		await Effect.runPromise(
			Effect.gen(function* () {
				const compiler = yield* DecisionCompiler;

				const compiledMax = yield* compiler.compile(makeReq(MAX_DECISION_QUESTIONS));
				expect(compiledMax.chunks.length).toBe(
					Math.ceil(MAX_DECISION_QUESTIONS / UTILITY_DECISION_CHUNK_SIZE),
				);
				for (const chunk of compiledMax.chunks) {
					expect(chunk.questions.length).toBeGreaterThanOrEqual(1);
					expect(chunk.questions.length).toBeLessThanOrEqual(UTILITY_DECISION_CHUNK_SIZE);
				}

				for (const badChunkSize of [0, -1, UTILITY_DECISION_CHUNK_SIZE + 1, 1.5]) {
					const exit = yield* Effect.exit(compiler.compile(makeReq(2), badChunkSize));
					expect(Exit.isFailure(exit)).toBe(true);
					if (Exit.isFailure(exit)) {
						const err = Cause.findErrorOption(exit.cause);
						expect(Option.isSome(err) && err.value instanceof DecisionValidationError).toBe(true);
					}
				}

				for (const badCount of [0, MAX_DECISION_QUESTIONS + 1]) {
					const exit = yield* Effect.exit(compiler.compile(makeReq(badCount)));
					expect(Exit.isFailure(exit)).toBe(true);
					if (Exit.isFailure(exit)) {
						const err = Cause.findErrorOption(exit.cause);
						expect(Option.isSome(err) && err.value instanceof DecisionValidationError).toBe(true);
					}
				}
			}).pipe(Effect.provide(DecisionCompilerLive)),
		);

		const choiceQ: DecisionQuestion = {
			type: "choice",
			name: "route",
			instructions: "Pick route",
			choices: [{ value: "fast" }, { value: "deep" }, { value: "defer" }],
		};
		const scoreQ: DecisionQuestion = {
			type: "score",
			name: "quality",
			instructions: "Rate quality",
			levels: [{ label: "low" }, { label: "mid" }, { label: "high" }],
		};
		const predQ: DecisionQuestion = {
			type: "predicate",
			name: "urgent",
			instructions: "Is urgent",
		};

		const weightArb = fc.oneof(
			fc.double({ min: -5, max: 5, noDefaultInfinity: true }),
			fc.constant(Number.NaN),
			fc.constant(Number.POSITIVE_INFINITY),
			fc.constant(0),
		);

		fc.assert(
			fc.property(
				fc.tuple(weightArb, weightArb, weightArb),
				fc.tuple(weightArb, weightArb, weightArb),
				weightArb,
				fc.boolean(),
				([c0, c1, c2], [s0, s1, s2], pVal, refused) => {
					const answers = parseDecisionBatchAnswers([choiceQ, scoreQ, predQ], {
						route: {
							refused,
							choice: "invalid_choice",
							probabilities: [
								{ value: "fast", probability: c0 },
								{ value: "deep", probability: c1 },
								{ value: "defer", probability: c2 },
							],
						},
						quality: {
							refused,
							probabilities: [
								{ value: 0, probability: s0 },
								{ value: 1, probability: s1 },
								{ value: 2, probability: s2 },
							],
						},
						urgent: { refused, probability: pVal },
					});

					expect(answers.length).toBe(3);
					if (refused) {
						expect(answers.every((a) => a.type === "refusal")).toBe(true);
						return;
					}
					const aChoice = answers[0];
					const aScore = answers[1];
					const aPred = answers[2];
					expect(aChoice?.type).toBe("choice");
					expect(aScore?.type).toBe("score");
					expect(aPred?.type).toBe("predicate");
					if (aChoice?.type === "choice") {
						const sum = aChoice.probabilities.reduce((acc, p) => acc + p.probability, 0);
						expect(Math.abs(sum - 1)).toBeLessThan(1e-9);
						expect(["fast", "deep", "defer"]).toContain(aChoice.choice);
						expect(aChoice.confidence).toBeGreaterThanOrEqual(0);
						expect(aChoice.confidence).toBeLessThanOrEqual(1);
					}
					if (aScore?.type === "score") {
						const sum = aScore.probabilities.reduce((acc, p) => acc + p.probability, 0);
						expect(Math.abs(sum - 1)).toBeLessThan(1e-9);
						expect(aScore.score).toBeGreaterThanOrEqual(0);
						expect(aScore.score).toBeLessThanOrEqual(2);
					}
					if (aPred?.type === "predicate") {
						expect(aPred.probability).toBeGreaterThanOrEqual(0);
						expect(aPred.probability).toBeLessThanOrEqual(1);
					}
				},
			),
			{ numRuns: 100 },
		);
	});

	test("WorkerEntry accepts double-dot filenames (worker..v2.ts) and rejects traversal vectors", () => {
		const sourceResolved = Effect.runSync(
			resolveWorkerEntry({
				moduleUrl: "file:///workspace/packages/host/src/main.ts",
				sourcePath: "./worker..v2.ts",
				workspaceEntry: "packages/host/src/worker..v2.ts",
			}),
		);
		expect(sourceResolved.mode).toBe("source");
		expect(sourceResolved.url.href).toBe("file:///workspace/packages/host/src/worker..v2.ts");

		const embeddedResolved = Effect.runSync(
			resolveWorkerEntry({
				moduleUrl: "file:///$bunfs/root/packages/host/src/main.ts",
				sourcePath: "./worker..v2.ts",
				workspaceEntry: "packages/host/src/worker..v2.ts",
			}),
		);
		expect(embeddedResolved.mode).toBe("embedded");
		expect(embeddedResolved.url.href).toBe("file:///$bunfs/root/packages/host/src/worker..v2.ts");

		expect(
			workerEntryUrl(
				"file:///$bunfs/root/packages/host/src/main.ts",
				"./worker..v2.ts",
				"packages/host/src/worker..v2.ts",
			).href,
		).toBe("file:///$bunfs/root/packages/host/src/worker..v2.ts");

		const badWorkspaceEntries = [
			"packages/host/../escape.ts",
			"packages/host/%2e%2e/escape.ts",
			"packages/host/%2E%2E/escape.ts",
			"packages/host/./worker.ts",
			"packages/host//worker.ts",
			"packages/host/%2f/worker.ts",
			"packages/host/a\\b.ts",
			"packages/host/a\0b.ts",
			"packages/host/worker.ts?x=1",
			"packages/host/worker.ts#frag",
		] as const;

		for (const workspaceEntry of badWorkspaceEntries) {
			const exit = Effect.runSyncExit(
				resolveWorkerEntry({
					moduleUrl: "file:///$bunfs/root/packages/host/src/main.ts",
					sourcePath: "./worker.ts",
					workspaceEntry,
				}),
			);
			expect(Exit.isFailure(exit)).toBe(true);
		}
	});

	test("30-component ui-spec validation, quotas, repeat text amplification, and pre-projection forbidden keys match across direct, schema, and transcript block entry points", () => {
		expect(hudsonUiComponentNames.length).toBe(30);

		for (const component of hudsonUiComponentNames) {
			const spec = buildValidComponentSpec(component);
			const parity = checkUiSpecEntryPointsParity(spec);
			expect(parity).toEqual({ directOk: true, schemaOk: true, blockOk: true });
		}

		const deepElements: Record<string, unknown> = {};
		for (let i = 0; i <= MAX_UI_SPEC_DEPTH; i++) {
			deepElements[`n_${i}`] =
				i < MAX_UI_SPEC_DEPTH
					? { type: "Stack", children: [`n_${i + 1}`] }
					: { type: "Text", props: { text: "leaf" } };
		}
		expect(checkUiSpecEntryPointsParity({ root: "n_0", elements: deepElements })).toEqual({
			directOk: false,
			schemaOk: false,
			blockOk: false,
		});

		const tooManyElements: Record<string, unknown> = {
			root: { type: "Stack", children: ["e_0"] },
		};
		for (let i = 0; i <= MAX_UI_SPEC_ELEMENTS; i++) {
			tooManyElements[`e_${i}`] = { type: "Text", props: { text: "x" } };
		}
		expect(checkUiSpecEntryPointsParity({ root: "root", elements: tooManyElements })).toEqual({
			directOk: false,
			schemaOk: false,
			blockOk: false,
		});

		const repeatTooManyItems = {
			root: "list",
			elements: {
				list: {
					type: "Stack",
					children: ["row"],
					repeat: { statePath: "/items" },
				},
				row: { type: "Text", props: { text: { $item: "" } } },
			},
			state: {
				items: Array.from({ length: MAX_UI_REPEAT_ITEMS + 1 }, (_, i) => `item_${i}`),
			},
		};
		expect(checkUiSpecEntryPointsParity(repeatTooManyItems)).toEqual({
			directOk: false,
			schemaOk: false,
			blockOk: false,
		});

		const repeatNodeBombChildren = Array.from({ length: 16 }, (_, i) => `c_${i}`);
		const repeatNodeBombElements: Record<string, unknown> = {
			list: {
				type: "Stack",
				children: repeatNodeBombChildren,
				repeat: { statePath: "/rows" },
			},
		};
		for (const key of repeatNodeBombChildren) {
			repeatNodeBombElements[key] = { type: "Text", props: { text: "x" } };
		}
		const repeatNodeBomb = {
			root: "list",
			elements: repeatNodeBombElements,
			state: {
				rows: Array.from({ length: Math.ceil(MAX_UI_RENDERED_NODES / 16) + 2 }, (_, i) => i),
			},
		};
		expect(checkUiSpecEntryPointsParity(repeatNodeBomb)).toEqual({
			directOk: false,
			schemaOk: false,
			blockOk: false,
		});

		const perItemText = "a".repeat(Math.ceil(MAX_UI_RENDERED_TEXT_BYTES / 100) + 64);
		const repeatTextAmplification = {
			root: "list",
			elements: {
				list: {
					type: "Stack",
					children: ["row"],
					repeat: { statePath: "/items" },
				},
				row: {
					type: "Text",
					props: { text: { $state: "/bigChunk" } },
				},
			},
			state: {
				bigChunk: perItemText,
				items: Array.from({ length: 100 }, (_, i) => i),
			},
		};
		expect(JSON.stringify(repeatTextAmplification).length).toBeLessThan(20_000);
		expect(checkUiSpecEntryPointsParity(repeatTextAmplification)).toEqual({
			directOk: false,
			schemaOk: false,
			blockOk: false,
		});

		const protoPollutedSpec = JSON.parse(
			'{"root":"r","elements":{"r":{"type":"Text","props":{"text":"ok"}}},"__proto__":{"polluted":true}}',
		) as unknown;
		const constructorKeySpec = {
			root: "r",
			elements: {
				r: { type: "Text", props: { text: "ok" } },
				constructor: { type: "Text", props: { text: "bad" } },
			},
		};
		const prototypeKeySpec = {
			root: "r",
			elements: {
				r: { type: "Text", props: { text: "ok" } },
			},
			state: {
				prototype: { evil: true },
			},
		};
		const watchElementSpec = {
			root: "r",
			elements: {
				r: { type: "Text", props: { text: "ok" }, watch: { "/a": "sendMessage" } },
			},
		};
		const watchPropsSpec = {
			root: "r",
			elements: {
				r: { type: "Text", props: { text: "ok", watch: true } },
			},
		};

		for (const forbiddenSpec of [
			protoPollutedSpec,
			constructorKeySpec,
			prototypeKeySpec,
			watchElementSpec,
			watchPropsSpec,
		]) {
			expect(checkUiSpecEntryPointsParity(forbiddenSpec)).toEqual({
				directOk: false,
				schemaOk: false,
				blockOk: false,
			});
		}
	});

	test("ThreadActivity open-enum future kinds decode and re-encode losslessly with unknown fields intact", () => {
		const knownKinds = new Set([
			"idle",
			"queued",
			"running",
			"waiting_user",
			"waiting_external",
			"sleeping",
			"suspended",
			"failed",
		]);

		const futureKindArb = fc
			.stringMatching(/^[a-z][a-z0-9_]{2,20}$/u)
			.filter((k) => !knownKinds.has(k));

		fc.assert(
			fc.property(
				futureKindArb,
				fc.integer({ min: 0, max: 1_000_000 }),
				fc.string({ minLength: 0, maxLength: 32 }),
				fc.boolean(),
				(futureKind, since, detail, nestedFlag) => {
					const wire = {
						kind: futureKind,
						since,
						detail,
						futureMeta: { flag: nestedFlag, version: 9 },
					};
					const decoded = Schema.decodeUnknownSync(ThreadActivitySchema)(wire);
					expect(typeof decoded.kind).toBe("object");
					if (typeof decoded.kind === "object" && decoded.kind !== null) {
						expect(decoded.kind).toEqual({ value: "unknown", raw: futureKind });
					}
					const rec = decoded as Readonly<Record<string, unknown>>;
					expect(rec.since).toBe(since);
					expect(rec.detail).toBe(detail);
					expect(rec.futureMeta).toEqual({ flag: nestedFlag, version: 9 });

					const reencoded = Schema.encodeSync(ThreadActivitySchema)(decoded);
					expect(reencoded).toEqual(wire);
				},
			),
			{ numRuns: 100 },
		);
	});

	test("ThreadSummarySchema passes checkCatalogueSchema and preserves harness fields and unknown top-level fields on round-trip", () => {
		expect(() => checkCatalogueSchema(ThreadSummarySchema)).not.toThrow();

		const wireSummary = {
			threadId: "thr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
			hostId: `host_${"a".repeat(26)}`,
			rev: 3,
			title: "Harness round-trip check",
			titleSource: "user",
			kind: "thread",
			workKind: "coding",
			access: { level: "workspace", additions: [] },
			lifecycle: "live",
			placement: { state: "here", arbiter: "settled", epoch: 1 },
			residency: "loaded",
			activity: { kind: "idle" },
			attention: {
				approvals: 0,
				questions: 0,
				planReviews: 0,
				secrets: 0,
				decisions: 0,
				oldestPendingAt: null,
				nextInteractionId: null,
			},
			container: { kind: "ordinary" },
			harness: {
				harness: "codex",
				effort: "high",
				lastError: {
					code: "auth_expired",
					recoverable: true,
					ctaKind: "reauthenticate",
					message: "session expired",
					at: 1_700_000_000_000,
				},
			},
			createdAt: 1_700_000_000_000,
			lastInputAt: 1_700_000_000_100,
			lastActivityAt: 1_700_000_000_200,
			latestRun: null,
			lastVisitedAt: 1_700_000_000_200,
			queued: 0,
			activeConversation: "conv_1",
			head: 5,
			pinnedAt: null,
			pinOrderKey: null,
			snoozedUntil: null,
			settledAt: null,
			futureTopField: 99,
		};

		const decoded = Schema.decodeUnknownSync(ThreadSummarySchema)(wireSummary);
		expect(decoded.harness?.harness).toBe("codex");
		expect(decoded.harness?.effort).toBe("high");
		expect(decoded.harness?.lastError?.at).toBe(1_700_000_000_000);
		expect((decoded as Record<string, unknown>).futureTopField).toBe(99);

		const encoded = Schema.encodeSync(ThreadSummarySchema)(decoded) as Record<string, unknown>;
		expect(encoded.futureTopField).toBe(99);
		const encodedHarness = encoded.harness as Record<string, unknown>;
		expect(encodedHarness.effort).toBe("high");
		const encodedLastError = encodedHarness.lastError as Record<string, unknown>;
		expect(encodedLastError.at).toBe(1_700_000_000_000);
	});
});

describe("R13 ULID identity helpers and workspace manifest hygiene", () => {
	test("Crockford ULID encoders and IdentityFactory layers produce valid, strictly monotonic ULIDs", async () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 2_000_000_000_000 }),
				fc.uint8Array({ minLength: 16, maxLength: 32 }),
				fc.uuid(),
				(tsMs, bytes, uuid) => {
					expect(isUlid(encodeUlidAt(tsMs, bytes))).toBe(true);
					expect(isUlid(encodeUlidFromParts(tsMs, bytes))).toBe(true);
					expect(isUlid(encodeUlidFromBytes(bytes))).toBe(true);
					expect(isUlid(encodeUlidFromDigest(bytes))).toBe(true);
					expect(isUlid(ulidFromUuid(uuid))).toBe(true);
				},
			),
			{ numRuns: 100 },
		);

		const fixedClockIds = await Effect.runPromise(
			Effect.gen(function* () {
				const factory = yield* IdentityFactory;
				const first = yield* factory.ulid();
				const second = yield* factory.ulid();
				const third = factory.ulidSync();
				return [first, second, third] as const;
			}).pipe(
				Effect.provide(makeTestIdentityFactory({ nowMs: () => 1_700_000_000_000, seed: 42 })),
			),
		);
		for (const id of fixedClockIds) {
			expect(isUlid(id)).toBe(true);
		}
		expect(fixedClockIds[0] < fixedClockIds[1]).toBe(true);
		expect(fixedClockIds[1] < fixedClockIds[2]).toBe(true);

		const liveIds = await Effect.runPromise(
			Effect.gen(function* () {
				const factory = yield* IdentityFactory;
				return [yield* factory.ulid(), yield* factory.ulid(), mintUlidSync()] as const;
			}).pipe(Effect.provide(IdentityFactoryLive)),
		);
		for (const id of liveIds) {
			expect(isUlid(id)).toBe(true);
		}
		expect(liveIds[0] < liveIds[1]).toBe(true);

		expect(isUlid(encodeUlidAt(2 ** 48 - 1))).toBe(true);
		expect(isUlid(encodeUlidFromParts(2 ** 48 - 1, 1n))).toBe(true);
		expect(() => encodeUlidAt(2 ** 48)).toThrow(RangeError);
		expect(() => encodeUlidAt(-1)).toThrow(RangeError);
		expect(() => encodeUlidAt(Number.NaN)).toThrow(RangeError);
		expect(() => encodeUlidAt(Number.POSITIVE_INFINITY)).toThrow(RangeError);
		expect(() => encodeUlidFromParts(2 ** 48, 1n)).toThrow(RangeError);
		expect(() => encodeUlidFromParts(-1, 1n)).toThrow(RangeError);
		expect(() => encodeUlidFromParts(Number.NaN, 1n)).toThrow(RangeError);
	});

	test("every root workspaces.catalog entry is used and no workspace duplicates @hudson/* in dependencies and devDependencies", () => {
		const repoRoot = resolve(import.meta.dir, "../../..");
		const rootPkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
			readonly workspaces: {
				readonly catalog: Readonly<Record<string, string>>;
			};
			readonly dependencies?: Readonly<Record<string, string>>;
			readonly devDependencies?: Readonly<Record<string, string>>;
		};

		const manifestPaths: string[] = [
			join(repoRoot, "package.json"),
			join(repoRoot, "e2e", "package.json"),
		];
		for (const group of ["packages", "apps"] as const) {
			for (const entry of readdirSync(join(repoRoot, group), { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				const candidate = join(repoRoot, group, entry.name, "package.json");
				if (existsSync(candidate)) manifestPaths.push(candidate);
			}
		}
		for (const entry of readdirSync(join(repoRoot, "vendor", "effect-ui", "packages"), {
			withFileTypes: true,
		})) {
			if (!entry.isDirectory()) continue;
			const candidate = join(
				repoRoot,
				"vendor",
				"effect-ui",
				"packages",
				entry.name,
				"package.json",
			);
			if (existsSync(candidate)) manifestPaths.push(candidate);
		}

		const referencedCatalogKeys = new Set<string>();
		const duplicatedWorkspaceDeps: string[] = [];

		for (const manifestPath of manifestPaths) {
			const pkg = JSON.parse(readFileSync(manifestPath, "utf8")) as {
				readonly name?: string;
				readonly dependencies?: Readonly<Record<string, string>>;
				readonly devDependencies?: Readonly<Record<string, string>>;
				readonly peerDependencies?: Readonly<Record<string, string>>;
				readonly optionalDependencies?: Readonly<Record<string, string>>;
			};
			for (const section of [
				pkg.dependencies,
				pkg.devDependencies,
				pkg.peerDependencies,
				pkg.optionalDependencies,
			]) {
				if (!section) continue;
				for (const [dep, version] of Object.entries(section)) {
					if (version === "catalog:") referencedCatalogKeys.add(dep);
				}
			}
			const deps = pkg.dependencies ?? {};
			const devDeps = pkg.devDependencies ?? {};
			for (const dep of Object.keys(devDeps)) {
				if (dep.startsWith("@hudson/") && Object.hasOwn(deps, dep)) {
					duplicatedWorkspaceDeps.push(`${manifestPath}:${dep}`);
				}
			}
		}

		const unusedCatalogKeys = Object.keys(rootPkg.workspaces.catalog).filter(
			(key) => !referencedCatalogKeys.has(key),
		);
		expect(unusedCatalogKeys).toEqual([]);
		expect(duplicatedWorkspaceDeps).toEqual([]);
	});
});
