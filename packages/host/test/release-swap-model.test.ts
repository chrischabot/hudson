import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ensureHostLayoutSync, type HostLayout } from "@hudson/host/layout";
import {
	activateReleaseSync,
	activeReleaseSync,
	installReleaseBinarySync,
	makeServiceStateManager,
	managedBinary,
	type ServiceStateManagerService,
} from "@hudson/host/service";
import type { LauncherServiceState, TrialPhase } from "@hudson/protocol/release";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as fc from "fast-check";

const seed = Number(process.env.FC_SEED ?? 0x5eed0004);
const VERSIONS = ["1.0.0", "1.1.0", "1.2.0", "2.0.0"] as const;
const INITIAL_VERSION = "1.0.0";
const START_MS = 1_700_000_000_000;
const MANIFEST_SHA = "ab".repeat(32);

interface PendingModel {
	readonly trialId: string;
	readonly from: string;
	readonly to: string;
	readonly phase: TrialPhase;
	readonly deadline: number;
	readonly snapshotRows?: ReadonlyMap<string, string>;
}

interface LastTrialModel {
	readonly trialId: string;
	readonly from: string;
	readonly to: string;
	readonly phase: "committed" | "rolled_back";
	readonly status: string;
}

interface Model {
	nowMs: number;
	link: string;
	active: string;
	previous: string | null;
	channel: string;
	pending: PendingModel | null;
	rows: Map<string, string>;
	lastTrial: LastTrialModel | null;
	trialSeq: number;
}

interface Real {
	readonly root: string;
	readonly layout: HostLayout;
	readonly binaries: ReadonlyMap<string, Uint8Array>;
	mgr: ServiceStateManagerService;
	nowMs: number;
}

const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const fileSha = (path: string): string => sha256Hex(new Uint8Array(readFileSync(path)));

function manualClock(real: Real): Clock.Clock {
	return {
		currentTimeMillisUnsafe: () => real.nowMs,
		currentTimeMillis: Effect.sync(() => real.nowMs),
		currentTimeNanosUnsafe: () => BigInt(real.nowMs) * 1_000_000n,
		currentTimeNanos: Effect.sync(() => BigInt(real.nowMs) * 1_000_000n),
		monotonicTimeNanosUnsafe: () => BigInt(real.nowMs) * 1_000_000n,
		monotonicTimeNanos: Effect.sync(() => BigInt(real.nowMs) * 1_000_000n),
		sleep: () => Effect.void,
	};
}

function call<A, E>(real: Real, effect: Effect.Effect<A, E>): Promise<Result.Result<A, E>> {
	return Effect.runPromise(
		Effect.result(effect).pipe(Effect.provideService(Clock.Clock, manualClock(real))),
	);
}

async function mustSucceed<A, E>(real: Real, effect: Effect.Effect<A, E>): Promise<A> {
	const result = await call(real, effect);
	if (Result.isFailure(result)) {
		throw new Error(`expected success, got ${JSON.stringify(result.failure)}`);
	}
	return result.success;
}

async function mustFail<A, E>(real: Real, effect: Effect.Effect<A, E>): Promise<E> {
	const result = await call(real, effect);
	if (Result.isSuccess(result)) {
		throw new Error(`expected failure, got ${JSON.stringify(result.success)}`);
	}
	return result.failure;
}

function openHostDb(path: string): Database {
	const db = new Database(path, { strict: true, create: true });
	db.exec("PRAGMA journal_mode = WAL");
	db.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)");
	return db;
}

function daemonWrite(real: Real, key: string, value: string, crash: boolean): void {
	const path = real.layout.hostDb;
	const db = openHostDb(path);
	if (!crash) {
		db.query("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)").run(key, value);
		db.close();
		return;
	}
	db.exec("PRAGMA wal_autocheckpoint = 0");
	db.query("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)").run(key, value);
	const frozen = join(real.root, "crash-image");
	rmSync(frozen, { recursive: true, force: true });
	mkdirSync(frozen, { mode: 0o700 });
	copyFileSync(path, join(frozen, "main"));
	copyFileSync(`${path}-wal`, join(frozen, "wal"));
	db.close();
	copyFileSync(join(frozen, "main"), path);
	copyFileSync(join(frozen, "wal"), `${path}-wal`);
	rmSync(`${path}-shm`, { force: true });
}

function readLogicalRows(real: Real): Map<string, string> {
	const scratch = join(real.root, "inspect");
	rmSync(scratch, { recursive: true, force: true });
	mkdirSync(scratch, { mode: 0o700 });
	const copy = join(scratch, "host.sqlite");
	copyFileSync(real.layout.hostDb, copy);
	if (existsSync(`${real.layout.hostDb}-wal`)) {
		copyFileSync(`${real.layout.hostDb}-wal`, `${copy}-wal`);
	}
	const db = new Database(copy, { strict: true });
	try {
		const rows = db
			.query<{ key: string; value: string }, []>("SELECT key, value FROM kv ORDER BY key")
			.all();
		return new Map(rows.map((row) => [row.key, row.value]));
	} finally {
		db.close();
		rmSync(scratch, { recursive: true, force: true });
	}
}

function loadStateFromDisk(real: Real): LauncherServiceState {
	return JSON.parse(readFileSync(real.layout.serviceJson, "utf8")) as LauncherServiceState;
}

function expectedLink(model: Model): string {
	const pending = model.pending;
	if (pending !== null && (pending.phase === "trial" || pending.phase === "prepared")) {
		return pending.to;
	}
	return model.active;
}

function assertConsistent(model: Model, real: Real): void {
	const binary = managedBinary(real.layout);
	expect(readlinkSync(binary.link)).toBe(join("..", "releases", model.link, "hudson"));
	expect(activeReleaseSync(real.layout)).toBe(model.link);
	expect(readdirSync(dirname(binary.link))).toEqual(["hudson"]);
	expect(model.link).toBe(expectedLink(model));
	const runnable = realpathSync(binary.link);
	expect(runnable).toBe(realpathSync(binary.release(model.link)));
	expect(fileSha(runnable)).toBe(sha256Hex(real.binaries.get(model.link) ?? new Uint8Array()));
	for (const [version, bytes] of real.binaries) {
		expect(fileSha(binary.release(version))).toBe(sha256Hex(bytes));
	}

	const state = loadStateFromDisk(real);
	expect(state.activeVersion).toBe(model.active);
	expect(state.previousVersion).toBe(model.previous);
	expect(state.channel).toBe(model.channel);
	if (model.pending === null) {
		expect(state.pending).toBeNull();
		expect(model.link).toBe(state.activeVersion);
	} else {
		expect(state.pending).not.toBeNull();
		expect(state.pending?.trialId).toBe(model.pending.trialId);
		expect(state.pending?.fromVersion).toBe(model.pending.from);
		expect(state.pending?.toVersion).toBe(model.pending.to);
		expect(state.pending?.phase).toBe(model.pending.phase);
		expect(state.pending?.deadlineAtMs).toBe(model.pending.deadline);
		expect(state.pending?.snapshotName).toBe(`host.sqlite.pre-${model.pending.to}`);
		expect(state.pending?.fromVersion).toBe(state.activeVersion);
		if (model.pending.snapshotRows !== undefined) {
			const snapshotPath = join(real.layout.home, "backups", `host.sqlite.pre-${model.pending.to}`);
			expect(state.pending?.snapshotSha256).toBe(fileSha(snapshotPath));
		} else {
			expect(state.pending?.snapshotSha256).toBeUndefined();
		}
	}
	if (model.lastTrial === null) {
		expect(state.activeCommit ?? null).toBeNull();
	} else {
		expect(state.activeCommit?.trialId).toBe(model.lastTrial.trialId);
		expect(state.activeCommit?.fromVersion).toBe(model.lastTrial.from);
		expect(state.activeCommit?.toVersion).toBe(model.lastTrial.to);
		expect(state.activeCommit?.phase).toBe(model.lastTrial.phase);
		expect(state.activeCommit?.result?.status).toBe(model.lastTrial.status);
	}
	expect(readLogicalRows(real)).toEqual(model.rows);
}

type Cmd = fc.AsyncCommand<Model, Real>;

class DaemonWrite implements Cmd {
	constructor(
		readonly key: string,
		readonly value: string,
		readonly crash: boolean,
	) {}
	check(): boolean {
		return true;
	}
	async run(model: Model, real: Real): Promise<void> {
		daemonWrite(real, this.key, this.value, this.crash);
		model.rows.set(this.key, this.value);
		assertConsistent(model, real);
	}
	toString(): string {
		return `DaemonWrite(${this.key}=${this.value}${this.crash ? ", SIGKILL" : ""})`;
	}
}

class AdvanceClock implements Cmd {
	constructor(readonly ms: number) {}
	check(): boolean {
		return true;
	}
	async run(model: Model, real: Real): Promise<void> {
		model.nowMs += this.ms;
		real.nowMs += this.ms;
		assertConsistent(model, real);
	}
	toString(): string {
		return `AdvanceClock(${this.ms})`;
	}
}

class Stage implements Cmd {
	constructor(
		readonly to: string,
		readonly timeoutMs: number,
	) {}
	check(model: Readonly<Model>): boolean {
		return model.pending === null && this.to !== model.active;
	}
	async run(model: Model, real: Real): Promise<void> {
		const trialId = `trial-${model.active}-${this.to}-${model.trialSeq}`;
		model.trialSeq += 1;
		await mustSucceed(
			real,
			real.mgr.stageUpdate({
				trialId,
				toVersion: this.to,
				manifestSha256: MANIFEST_SHA,
				requestedBy: "cli",
				timeoutMs: this.timeoutMs,
			}),
		);
		model.pending = {
			trialId,
			from: model.active,
			to: this.to,
			phase: "staged",
			deadline: model.nowMs + this.timeoutMs,
		};
		assertConsistent(model, real);
	}
	toString(): string {
		return `Stage(${this.to}, timeout=${this.timeoutMs})`;
	}
}

class StageWhileBusy implements Cmd {
	constructor(readonly to: string) {}
	check(model: Readonly<Model>): boolean {
		return model.pending !== null;
	}
	async run(model: Model, real: Real): Promise<void> {
		const error = await mustFail(
			real,
			real.mgr.stageUpdate({
				trialId: `trial-intruder-${model.trialSeq}`,
				toVersion: this.to,
				manifestSha256: MANIFEST_SHA,
				requestedBy: "hub",
			}),
		);
		expect(error.code).toBe("busy");
		assertConsistent(model, real);
	}
	toString(): string {
		return `StageWhileBusy(${this.to})`;
	}
}

class BeginStopping implements Cmd {
	check(model: Readonly<Model>): boolean {
		return model.pending !== null;
	}
	async run(model: Model, real: Real): Promise<void> {
		const pending = model.pending as PendingModel;
		if (pending.phase === "staged") {
			await mustSucceed(real, real.mgr.beginStopping(pending.trialId));
			model.pending = { ...pending, phase: "stopping" };
		} else {
			await mustFail(real, real.mgr.beginStopping(pending.trialId));
		}
		assertConsistent(model, real);
	}
	toString(): string {
		return "BeginStopping";
	}
}

class StartTrial implements Cmd {
	check(model: Readonly<Model>): boolean {
		return model.pending !== null;
	}
	async run(model: Model, real: Real): Promise<void> {
		const pending = model.pending as PendingModel;
		if (pending.phase === "stopping") {
			const started = await mustSucceed(
				real,
				real.mgr.createPretrialSnapshotAndStartTrial({ trialId: pending.trialId }),
			);
			expect(started.snapshot.snapshotSha256).toBe(fileSha(started.snapshot.snapshotPath));
			activateReleaseSync(real.layout, pending.to);
			model.pending = { ...pending, phase: "trial", snapshotRows: new Map(model.rows) };
			model.link = pending.to;
		} else {
			await mustFail(
				real,
				real.mgr.createPretrialSnapshotAndStartTrial({ trialId: pending.trialId }),
			);
		}
		assertConsistent(model, real);
	}
	toString(): string {
		return "StartTrial";
	}
}

class MarkPrepared implements Cmd {
	check(model: Readonly<Model>): boolean {
		return model.pending !== null;
	}
	async run(model: Model, real: Real): Promise<void> {
		const pending = model.pending as PendingModel;
		if (pending.phase === "trial" && model.nowMs <= pending.deadline) {
			await mustSucceed(real, real.mgr.markPrepared(pending.trialId));
			model.pending = { ...pending, phase: "prepared" };
		} else {
			await mustFail(real, real.mgr.markPrepared(pending.trialId));
		}
		assertConsistent(model, real);
	}
	toString(): string {
		return "MarkPrepared";
	}
}

class Commit implements Cmd {
	check(model: Readonly<Model>): boolean {
		return model.pending !== null;
	}
	async run(model: Model, real: Real): Promise<void> {
		const pending = model.pending as PendingModel;
		if (pending.phase === "prepared" && model.nowMs <= pending.deadline) {
			const state = await mustSucceed(real, real.mgr.commitTrial(pending.trialId));
			expect(state.activeVersion).toBe(pending.to);
			model.previous = model.active;
			model.active = pending.to;
			model.pending = null;
			model.lastTrial = {
				trialId: pending.trialId,
				from: pending.from,
				to: pending.to,
				phase: "committed",
				status: "committed",
			};
		} else {
			await mustFail(real, real.mgr.commitTrial(pending.trialId));
		}
		assertConsistent(model, real);
	}
	toString(): string {
		return "Commit";
	}
}

class Rollback implements Cmd {
	constructor(
		readonly status: "candidate_failed" | "crashed" | "timeout" | "launcher_interrupted",
	) {}
	check(model: Readonly<Model>): boolean {
		return model.pending !== null;
	}
	async run(model: Model, real: Real): Promise<void> {
		const pending = model.pending as PendingModel;
		const recordedSha = loadStateFromDisk(real).pending?.snapshotSha256;
		const rolled = await mustSucceed(
			real,
			real.mgr.rollbackTrial({
				trialId: pending.trialId,
				status: this.status,
				reason: `${this.status} during ${pending.phase}`,
				stderrTail: "",
			}),
		);
		expect(rolled.runnersPreserved).toBe(true);
		expect(rolled.state.activeVersion).toBe(pending.from);
		expect(rolled.state.activeVersion).toBe(model.active);
		if (pending.snapshotRows !== undefined) {
			expect(rolled.restoredSnapshotPath).not.toBeNull();
			expect(recordedSha).toBeDefined();
			expect(fileSha(real.layout.hostDb)).toBe(recordedSha as string);
			expect(fileSha(rolled.restoredSnapshotPath as string)).toBe(recordedSha as string);
			for (const ext of ["-wal", "-shm", "-journal"]) {
				expect(existsSync(`${real.layout.hostDb}${ext}`)).toBe(false);
			}
			model.rows = new Map(pending.snapshotRows);
		} else {
			expect(rolled.restoredSnapshotPath).toBeNull();
		}
		activateReleaseSync(real.layout, pending.from);
		model.link = pending.from;
		model.pending = null;
		model.lastTrial = {
			trialId: pending.trialId,
			from: pending.from,
			to: pending.to,
			phase: "rolled_back",
			status: this.status,
		};
		assertConsistent(model, real);
	}
	toString(): string {
		return `Rollback(${this.status})`;
	}
}

class NextStep implements Cmd {
	check(model: Readonly<Model>): boolean {
		return model.pending !== null;
	}
	run(model: Model, real: Real): Promise<void> {
		const phase = (model.pending as PendingModel).phase;
		const step: Cmd =
			phase === "staged"
				? new BeginStopping()
				: phase === "stopping"
					? new StartTrial()
					: phase === "trial"
						? new MarkPrepared()
						: new Commit();
		return step.run(model, real);
	}
	toString(): string {
		return "NextStep";
	}
}

class ForeignTrialCall implements Cmd {
	constructor(readonly op: "stopping" | "start" | "prepare" | "commit" | "rollback") {}
	check(): boolean {
		return true;
	}
	async run(model: Model, real: Real): Promise<void> {
		const bogus = "trial-foreign";
		const mgr = real.mgr;
		const effect =
			this.op === "stopping"
				? mgr.beginStopping(bogus)
				: this.op === "start"
					? mgr.createPretrialSnapshotAndStartTrial({ trialId: bogus })
					: this.op === "prepare"
						? mgr.markPrepared(bogus)
						: this.op === "commit"
							? mgr.commitTrial(bogus)
							: mgr.rollbackTrial({ trialId: bogus, status: "crashed", stderrTail: "" });
		const error = await mustFail(real, effect as Effect.Effect<unknown, { readonly code: string }>);
		expect(error.code).toBe(model.pending === null ? "not_found" : "invalid");
		assertConsistent(model, real);
	}
	toString(): string {
		return `ForeignTrialCall(${this.op})`;
	}
}

class ChangeChannel implements Cmd {
	constructor(readonly channel: string) {}
	check(): boolean {
		return true;
	}
	async run(model: Model, real: Real): Promise<void> {
		const current = await mustSucceed(real, real.mgr.loadState());
		await mustSucceed(real, real.mgr.saveState({ ...current, channel: this.channel }));
		model.channel = this.channel;
		assertConsistent(model, real);
	}
	toString(): string {
		return `ChangeChannel(${this.channel})`;
	}
}

class RestartLauncher implements Cmd {
	check(): boolean {
		return true;
	}
	async run(model: Model, real: Real): Promise<void> {
		real.mgr = makeServiceStateManager(real.layout, { activeVersion: "9.9.9", channel: "nightly" });
		const loaded = await mustSucceed(real, real.mgr.loadState());
		expect(loaded.activeVersion).toBe(model.active);
		assertConsistent(model, real);
	}
	toString(): string {
		return "RestartLauncher";
	}
}

const versionArb = fc.constantFrom(...VERSIONS);
const commandArbs = [
	fc
		.tuple(fc.constantFrom("a", "b", "c", "d"), fc.string({ maxLength: 6 }), fc.boolean())
		.map(([key, value, crash]) => new DaemonWrite(key, value, crash)),
	fc.constantFrom(1, 1_000, 30_000, 200_000).map((ms) => new AdvanceClock(ms)),
	fc
		.tuple(versionArb, fc.constantFrom(5_000, 60_000, 120_000))
		.map(([to, timeoutMs]) => new Stage(to, timeoutMs)),
	fc
		.tuple(versionArb, fc.constantFrom(5_000, 60_000, 120_000))
		.map(([to, timeoutMs]) => new Stage(to, timeoutMs)),
	versionArb.map((to) => new StageWhileBusy(to)),
	fc.constant(new BeginStopping()),
	fc.constant(new StartTrial()),
	fc.constant(new MarkPrepared()),
	fc.constant(new Commit()),
	fc.constant(new NextStep()),
	fc.constant(new NextStep()),
	fc.constant(new NextStep()),
	fc.constant(new NextStep()),
	fc
		.constantFrom("candidate_failed", "crashed", "timeout", "launcher_interrupted")
		.map((status) => new Rollback(status as Rollback["status"])),
	fc
		.constantFrom("stopping", "start", "prepare", "commit", "rollback")
		.map((op) => new ForeignTrialCall(op as ForeignTrialCall["op"])),
	fc.constantFrom("stable", "beta", "nightly").map((channel) => new ChangeChannel(channel)),
	fc.constant(new RestartLauncher()),
];

function setup(): { model: Model; real: Real } {
	const root = mkdtempSync(join(tmpdir(), "hudson-release-model-"));
	chmodSync(root, 0o700);
	const home = join(root, "home");
	mkdirSync(home, { mode: 0o700 });
	const { layout } = ensureHostLayoutSync(home);
	const binaries = new Map<string, Uint8Array>();
	for (const version of VERSIONS) {
		const bytes = new Uint8Array(
			Buffer.from(`#!/bin/sh\necho hudson ${version} ${sha256Hex(Buffer.from(version))}\n`),
		);
		installReleaseBinarySync(layout, version, bytes);
		binaries.set(version, bytes);
	}
	activateReleaseSync(layout, INITIAL_VERSION);
	const db = openHostDb(layout.hostDb);
	db.close();
	const real: Real = {
		root,
		layout,
		binaries,
		mgr: makeServiceStateManager(layout, { activeVersion: INITIAL_VERSION }),
		nowMs: START_MS,
	};
	const model: Model = {
		nowMs: START_MS,
		link: INITIAL_VERSION,
		active: INITIAL_VERSION,
		previous: null,
		channel: "stable",
		pending: null,
		rows: new Map(),
		lastTrial: null,
		trialSeq: 0,
	};
	return { model, real };
}

describe("release swap and pretrial rollback model (R20, UJ-21)", () => {
	test("launcher journal, active binary link and host.sqlite stay consistent with the trial model", async () => {
		await fc.assert(
			fc.asyncProperty(fc.commands(commandArbs, { maxCommands: 60, size: "max" }), async (cmds) => {
				const env = setup();
				try {
					await mustSucceed(env.real, env.real.mgr.loadState());
					assertConsistent(env.model, env.real);
					await fc.asyncModelRun(() => env, cmds);
				} finally {
					rmSync(env.real.root, { recursive: true, force: true });
				}
			}),
			{ seed, numRuns: 45 },
		);
	}, 60_000);
});
