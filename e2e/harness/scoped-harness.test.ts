import { describe, expect, test } from "bun:test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { createCrashFixture, withScopedTestHarness } from "./scoped-harness.ts";

describe("Slice 8 Scoped TestHarness and GC-pinned CrashFixture", () => {
	test("withScopedTestHarness interrupts forked fibers and runs acquireRelease finalizers cleanly", async () => {
		const events: string[] = [];
		const started = Effect.runSync(Deferred.make<void>());

		await withScopedTestHarness((harness) =>
			Effect.gen(function* () {
				yield* harness.acquire(
					Effect.sync(() => {
						events.push("acquired");
						return "resource-1";
					}),
					() =>
						Effect.sync(() => {
							events.push("released");
						}),
				);
				yield* harness.fork(
					Effect.gen(function* () {
						yield* Deferred.succeed(started, undefined);
						yield* Effect.never;
					}).pipe(
						Effect.onInterrupt(() =>
							Effect.sync(() => {
								events.push("fiber-interrupted");
							}),
						),
					),
				);
				yield* Deferred.await(started);
			}),
		);

		expect(events).toContain("acquired");
		expect(events).toContain("fiber-interrupted");
		expect(events).toContain("released");
	});

	test("createCrashFixture pins handle on globalThis across Bun.gc(true) until release", () => {
		let readyCalled = false;
		const sentinel = { tag: "sqlite-crash-handle" };
		const weak = new WeakRef(sentinel);
		const fixture = createCrashFixture(sentinel, () => {
			readyCalled = true;
		});
		expect(readyCalled).toBe(true);
		Bun.gc(true);
		expect(weak.deref()).toBe(sentinel);
		fixture.release();
	});
});
