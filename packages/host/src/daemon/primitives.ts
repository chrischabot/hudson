import { lstatSync } from "node:fs";
import { type TrialJournalEntry, transitionTrialJournal } from "@hudson/protocol/release";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { DaemonAdmissionError, HostCallError } from "../errors.ts";
import type { LocalSspCallHandler } from "../session.ts";
import { DEFAULT_CALL_DRAIN_MS, type ShutdownReason, WATCHDOG_TIMEOUT_MS } from "./constants.ts";

export class DaemonCalls {
	#state: "booting" | "active" | "stopping" = "booting";
	#inFlight = 0;
	#drainWaiter: Deferred.Deferred<void> | undefined;

	get state(): "booting" | "active" | "stopping" {
		return this.#state;
	}

	get activeCount(): number {
		return this.#inFlight;
	}

	start(): void {
		if (this.#state === "booting") {
			this.#state = "active";
		}
	}

	stop(): void {
		this.#state = "stopping";
	}

	run<A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E | DaemonAdmissionError> {
		const self = this;
		return Effect.gen(function* () {
			if (self.#state === "booting") {
				return yield* Effect.fail(
					new DaemonAdmissionError({
						code: "busy",
						message: "Daemon is starting and not yet accepting calls",
						retryAfterMs: 250,
					}),
				);
			}
			if (self.#state === "stopping") {
				return yield* Effect.fail(
					new DaemonAdmissionError({
						code: "shutting_down",
						message: "Daemon is shutting down",
						retryAfterMs: 500,
					}),
				);
			}
			self.#inFlight += 1;
			return yield* effect.pipe(
				Effect.ensuring(
					Effect.gen(function* () {
						self.#inFlight -= 1;
						if (self.#inFlight === 0 && self.#state === "stopping" && self.#drainWaiter) {
							yield* Deferred.succeed(self.#drainWaiter, undefined);
						}
					}),
				),
			);
		});
	}

	drain(timeoutMs = DEFAULT_CALL_DRAIN_MS): Effect.Effect<boolean> {
		const self = this;
		return Effect.gen(function* () {
			self.#state = "stopping";
			if (self.#inFlight === 0) return true;
			const waiter = yield* Deferred.make<void>();
			self.#drainWaiter = waiter;
			const res = yield* Deferred.await(waiter).pipe(
				Effect.as(true),
				Effect.timeoutOption(Duration.millis(timeoutMs)),
			);
			return res._tag === "Some";
		});
	}
}

export class DaemonControl {
	#trial: TrialJournalEntry | null;
	#shutdownReason: ShutdownReason | null = null;
	#drainingReason: string | null = null;
	#drainedToHost: string | null = null;
	#drainedAtMs: number | null = null;
	#commitDeferred: Deferred.Deferred<TrialJournalEntry, HostCallError> | undefined;

	constructor(initialTrial: TrialJournalEntry | null = null) {
		this.#trial = initialTrial;
	}

	get trial(): TrialJournalEntry | null {
		return this.#trial;
	}

	get trialPending(): boolean {
		return (
			this.#trial !== null && (this.#trial.phase === "trial" || this.#trial.phase === "prepared")
		);
	}

	get shutdownReason(): ShutdownReason | null {
		return this.#shutdownReason;
	}

	get draining(): boolean {
		return this.#drainingReason !== null;
	}

	get drainState(): {
		readonly draining: boolean;
		readonly reason: string | null;
		readonly toHost: string | null;
		readonly drainedAtMs: number | null;
	} {
		return {
			draining: this.#drainingReason !== null,
			reason: this.#drainingReason,
			toHost: this.#drainedToHost,
			drainedAtMs: this.#drainedAtMs,
		};
	}

	beginDrain(input: {
		readonly reason: string;
		readonly toHost?: string;
		readonly nowMs: number;
	}): void {
		this.#drainingReason = input.reason;
		this.#drainedToHost = input.toHost ?? null;
		this.#drainedAtMs = input.nowMs;
	}

	clearDrain(): void {
		this.#drainingReason = null;
		this.#drainedToHost = null;
		this.#drainedAtMs = null;
	}

	markPrepared(): Effect.Effect<TrialJournalEntry, HostCallError> {
		const self = this;
		return Effect.gen(function* () {
			if (!self.#trial) {
				return yield* Effect.fail(
					new HostCallError({ code: "invalid", message: "No active update trial to prepare" }),
				);
			}
			const nowMs = yield* Clock.currentTimeMillis;
			// invariant(specs/tla/release preparedIsTrial): a candidate restarted while service.json already records phase=prepared remains closed until committed unless expired.
			if (self.#trial.phase === "prepared") {
				if (nowMs > self.#trial.deadlineAtMs) {
					return yield* Effect.fail(
						new HostCallError({ code: "conflict", message: "Prepared trial deadline expired" }),
					);
				}
				return self.#trial;
			}
			const res = transitionTrialJournal(self.#trial, {
				_tag: "MarkPrepared",
				trialId: self.#trial.trialId,
				nowMs,
			});
			if (res._tag === "Rejected") {
				return yield* Effect.fail(new HostCallError({ code: "conflict", message: res.message }));
			}
			self.#trial = res.entry;
			return res.entry;
		});
	}

	commitTrial(trialId: string): Effect.Effect<TrialJournalEntry, HostCallError> {
		const self = this;
		return Effect.gen(function* () {
			if (!self.#trial) {
				return yield* Effect.fail(
					new HostCallError({ code: "invalid", message: "No active update trial to commit" }),
				);
			}
			const nowMs = yield* Clock.currentTimeMillis;
			const res = transitionTrialJournal(self.#trial, {
				_tag: "Commit",
				trialId,
				nowMs,
			});
			if (res._tag === "Rejected") {
				return yield* Effect.fail(new HostCallError({ code: "conflict", message: res.message }));
			}
			self.#trial = res.entry;
			if (self.#commitDeferred) {
				yield* Deferred.succeed(self.#commitDeferred, res.entry);
			}
			return res.entry;
		});
	}

	rollbackTrial(
		trialId: string,
		status: string,
		stderrTail = "",
		reason?: string,
	): Effect.Effect<TrialJournalEntry, HostCallError> {
		const self = this;
		return Effect.gen(function* () {
			if (!self.#trial) {
				return yield* Effect.fail(
					new HostCallError({ code: "invalid", message: "No active update trial to roll back" }),
				);
			}
			const nowMs = yield* Clock.currentTimeMillis;
			const res = transitionTrialJournal(self.#trial, {
				_tag: "Rollback",
				trialId,
				status,
				stderrTail,
				...(reason !== undefined ? { reason } : {}),
				nowMs,
			});
			if (res._tag === "Rejected") {
				return yield* Effect.fail(new HostCallError({ code: "conflict", message: res.message }));
			}
			self.#trial = res.entry;
			if (self.#commitDeferred) {
				yield* Deferred.fail(
					self.#commitDeferred,
					new HostCallError({ code: "unavailable", message: `Trial rolled back: ${status}` }),
				);
			}
			return res.entry;
		});
	}

	awaitCommit(timeoutMs = 30_000): Effect.Effect<TrialJournalEntry, HostCallError> {
		const self = this;
		return Effect.gen(function* () {
			if (!self.#trial) {
				return yield* Effect.fail(
					new HostCallError({ code: "invalid", message: "No pending trial" }),
				);
			}
			if (self.#trial.phase === "committed") return self.#trial;
			if (self.#trial.phase === "rolled_back") {
				return yield* Effect.fail(
					new HostCallError({ code: "unavailable", message: "Trial was rolled back" }),
				);
			}
			const d = self.#commitDeferred ?? (yield* Deferred.make<TrialJournalEntry, HostCallError>());
			self.#commitDeferred = d;
			const opt = yield* Deferred.await(d).pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));
			if (opt._tag === "None") {
				return yield* Effect.fail(
					new HostCallError({ code: "unavailable", message: "Trial commit timed out" }),
				);
			}
			return opt.value;
		});
	}

	requestShutdown(reason: ShutdownReason): void {
		if (this.#shutdownReason === null) {
			this.#shutdownReason = reason;
		}
	}
}

export interface DaemonMountRegistration {
	readonly calls?: Readonly<Record<string, LocalSspCallHandler>>;
	readonly rpHandlers?: Readonly<
		Record<string, (params: unknown) => Effect.Effect<Record<string, unknown>, HostCallError>>
	>;
	readonly jobs?: Readonly<Record<string, (payload: unknown) => Effect.Effect<void, unknown>>>;
	readonly onShutdown?: () => Effect.Effect<void>;
}

export class DaemonMounts {
	readonly #calls = new Map<string, LocalSspCallHandler>();
	readonly #rpHandlers = new Map<
		string,
		(params: unknown) => Effect.Effect<Record<string, unknown>, HostCallError>
	>();
	readonly #jobs = new Map<string, (payload: unknown) => Effect.Effect<void, unknown>>();
	readonly #shutdownHooks: (() => Effect.Effect<void>)[] = [];

	register(mountName: string, reg: DaemonMountRegistration): Effect.Effect<void, HostCallError> {
		return Effect.try({
			try: () => {
				if (reg.calls) {
					for (const [method, handler] of Object.entries(reg.calls)) {
						if (this.#calls.has(method)) {
							throw new HostCallError({
								code: "conflict",
								message: `Duplicate SSP method mount "${method}" from ${mountName}`,
							});
						}
						this.#calls.set(method, handler);
					}
				}
				if (reg.rpHandlers) {
					for (const [method, handler] of Object.entries(reg.rpHandlers)) {
						if (this.#rpHandlers.has(method)) {
							throw new HostCallError({
								code: "conflict",
								message: `Duplicate RP method mount "${method}" from ${mountName}`,
							});
						}
						this.#rpHandlers.set(method, handler);
					}
				}
				if (reg.jobs) {
					for (const [jobName, handler] of Object.entries(reg.jobs)) {
						if (this.#jobs.has(jobName)) {
							throw new HostCallError({
								code: "conflict",
								message: `Duplicate job mount "${jobName}" from ${mountName}`,
							});
						}
						this.#jobs.set(jobName, handler);
					}
				}
				if (reg.onShutdown) {
					this.#shutdownHooks.push(reg.onShutdown);
				}
			},
			catch: (error) =>
				error instanceof HostCallError
					? error
					: new HostCallError({
							code: "invalid",
							message: `Mount ${mountName} registration failed: ${String(error)}`,
						}),
		});
	}

	getCall(method: string): LocalSspCallHandler | undefined {
		return this.#calls.get(method);
	}

	getRpHandler(
		method: string,
	): ((params: unknown) => Effect.Effect<Record<string, unknown>, HostCallError>) | undefined {
		return this.#rpHandlers.get(method);
	}

	getJob(name: string): ((payload: unknown) => Effect.Effect<void, unknown>) | undefined {
		return this.#jobs.get(name);
	}

	disposeAll(): Effect.Effect<void> {
		const hooks = [...this.#shutdownHooks].reverse();
		this.#shutdownHooks.length = 0;
		return Effect.forEach(hooks, (h) => h().pipe(Effect.ignore), { discard: true });
	}
}

export class HostWatchdog {
	#lastPulseMonoMs = 0;
	#maxLoopDelayMs = 0;
	#pulseCount = 0;

	pulse(): Effect.Effect<{ readonly pulseCount: number; readonly expired: boolean }> {
		const self = this;
		return Effect.gen(function* () {
			const clock = yield* Clock.Clock;
			const nowMonoMs = Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n);
			let expired = false;
			if (self.#lastPulseMonoMs > 0) {
				const delta = nowMonoMs - self.#lastPulseMonoMs;
				if (delta > self.#maxLoopDelayMs) self.#maxLoopDelayMs = delta;
				if (delta >= WATCHDOG_TIMEOUT_MS) expired = true;
			}
			self.#lastPulseMonoMs = nowMonoMs;
			self.#pulseCount += 1;
			return { pulseCount: self.#pulseCount, expired };
		});
	}

	get stats(): { readonly pulseCount: number; readonly maxLoopDelayMs: number } {
		return { pulseCount: this.#pulseCount, maxLoopDelayMs: this.#maxLoopDelayMs };
	}
}

export class DaemonListeners {
	readonly #handles = new Map<
		"runner" | "daemon" | "owner",
		{ readonly path: string; readonly inode: bigint; readonly close: Effect.Effect<void> }
	>();

	register(
		kind: "runner" | "daemon" | "owner",
		handle: {
			readonly socketPath: string;
			readonly inode: bigint;
			readonly close: Effect.Effect<void>;
		},
	): void {
		this.#handles.set(kind, {
			path: handle.socketPath,
			inode: handle.inode,
			close: handle.close,
		});
	}

	inspectIntegrity(): readonly {
		readonly kind: "runner" | "daemon" | "owner";
		readonly status: "ok" | "missing" | "foreign_replacement";
	}[] {
		const results: {
			readonly kind: "runner" | "daemon" | "owner";
			readonly status: "ok" | "missing" | "foreign_replacement";
		}[] = [];
		for (const [kind, entry] of this.#handles.entries()) {
			const st = lstatSync(entry.path, { bigint: true, throwIfNoEntry: false });
			if (!st) {
				results.push({ kind, status: "missing" });
			} else if (st.ino !== entry.inode) {
				results.push({ kind, status: "foreign_replacement" });
			} else {
				results.push({ kind, status: "ok" });
			}
		}
		return results;
	}

	closeAll(): Effect.Effect<void> {
		const entries = [...this.#handles.values()].reverse();
		this.#handles.clear();
		return Effect.forEach(entries, (e) => e.close, { discard: true });
	}
}
