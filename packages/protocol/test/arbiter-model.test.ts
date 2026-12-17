import { describe, expect, test } from "bun:test";
import {
	ARBITER_FOLLOWUP_DEADLINE_MS,
	type ArbiterCaller,
	type ArbiterOp,
	type ArbiterState,
	ArbiterStateSchema,
	type ArbiterTransitionResult,
	applyArbiterOp,
	arbiterCasKey,
	arbiterOpFingerprint,
	arbiterOpReceiptKey,
	type PlacementRow,
} from "@hudson/protocol/arbiter";
import * as Schema from "effect/Schema";
import * as fc from "fast-check";

const seed = Number(process.env.FC_SEED ?? 0x5eed0005);
const ACCOUNT = "acct-model";
const THREAD = "thr-model";
const HOSTS = ["host-a", "host-b", "host-c"] as const;
const MIGS = ["mig-0", "mig-1", "mig-2", "mig-3"] as const;
const DIGESTS = ["a".repeat(64), "b".repeat(64), "c".repeat(64)] as const;
const DEADLINE_SPAN_MS = 300_000;
const decodeState = Schema.decodeUnknownSync(ArbiterStateSchema);

type Tag =
	| "Advance"
	| "Preflight"
	| "Begin"
	| "QuiesceCarry"
	| "Snapshot"
	| "Transfer"
	| "Verify"
	| "MarkReleasing"
	| "Commit"
	| "Activate"
	| "CleanUp"
	| "Observe"
	| "Cancel"
	| "Deadline"
	| "SourceStatus"
	| "Reclaim"
	| "Register";

interface Pick {
	readonly host: number;
	readonly dst: number;
	readonly mig: number;
	readonly digest: number;
	readonly bytes: number;
	readonly released: boolean;
	readonly stage: "first" | "second";
	readonly device: boolean;
	readonly wrongCaller: boolean;
	readonly wrongDigest: boolean;
	readonly staleEpoch: boolean;
	readonly otherMig: boolean;
}

interface Real {
	state: ArbiterState;
	nowMs: number;
	requestSeq: number;
}

interface Model {
	readonly epochOwner: Map<number, string | null>;
	readonly issued: ArbiterOp[];
	readonly cancelled: Set<string>;
	readonly committed: Map<string, { readonly epoch: number; readonly host: string }>;
	readonly appliedTags: Map<string, number>;
	lastEpoch: number;
	applied: number;
	commits: number;
	cancels: number;
}

const rowOwner = (row: PlacementRow | null): string | null =>
	row === null || row.state === "stored" ? null : row.hostId;

const otherHost = (host: string, offset: number): string => {
	const idx = HOSTS.indexOf(host as (typeof HOSTS)[number]);
	return HOSTS[(idx + 1 + (offset % (HOSTS.length - 1))) % HOSTS.length] as string;
};

function hostCaller(hostId: string): ArbiterCaller {
	return { kind: "host", hostId };
}

function nextRequestId(real: Real, tag: string): string {
	real.requestSeq += 1;
	return `req-${tag}-${real.requestSeq}`;
}

function buildOp(tag: Exclude<Tag, "Advance">, pick: Pick, real: Real): ArbiterOp {
	const row = real.state.row;
	const owner = rowOwner(row) ?? (HOSTS[pick.host] as string);
	const epoch =
		row === null ? 1 : row.epoch + (pick.staleEpoch ? (pick.host % 2 === 0 ? -1 : 1) : 0);
	const activeMig =
		row?.state === "migrating"
			? row.migration.migId
			: row?.state === "settled" && row.preflight !== undefined
				? row.preflight.migId
				: row?.state === "settled" && row.activation !== undefined
					? row.activation.migId
					: row?.state === "settled" && row.completedMigration !== undefined
						? row.completedMigration.migId
						: undefined;
	const migId =
		pick.otherMig || activeMig === undefined || tag === "Preflight" || tag === "Reclaim"
			? (MIGS[pick.mig] as string)
			: activeMig;
	const destination =
		row?.state === "migrating" && row.migration.destinationHostId !== null
			? row.migration.destinationHostId
			: row?.state === "settled" && row.preflight?.destinationHostId
				? row.preflight.destinationHostId
				: otherHost(owner, pick.dst);
	const activeDigest =
		row?.state === "migrating" && row.migration.snapshotDigest !== undefined
			? row.migration.snapshotDigest
			: undefined;
	const snapshotDigest =
		pick.wrongDigest || activeDigest === undefined
			? (DIGESTS[pick.digest] as string)
			: activeDigest;
	const sourceCaller = hostCaller(pick.wrongCaller ? otherHost(owner, pick.dst) : owner);
	const destinationCaller = hostCaller(pick.wrongCaller ? owner : destination);
	const base = {
		accountId: ACCOUNT,
		threadId: THREAD,
		requestId: nextRequestId(real, tag),
		nowMs: real.nowMs,
	};
	const safeEpoch = Math.max(1, epoch);
	switch (tag) {
		case "Register":
			return { ...base, _tag: "Register", caller: sourceCaller, hostId: owner };
		case "Preflight":
			return {
				...base,
				_tag: "Preflight",
				caller: sourceCaller,
				migId,
				sourceHostId: owner,
				destinationHostId: otherHost(owner, pick.dst),
				expectedEpoch: safeEpoch,
				deadlineMs: real.nowMs + DEADLINE_SPAN_MS,
			};
		case "Begin":
			return {
				...base,
				_tag: "Begin",
				caller: sourceCaller,
				migId,
				sourceHostId: owner,
				destinationHostId: destination,
				expectedEpoch: safeEpoch,
				deadlineMs: real.nowMs + DEADLINE_SPAN_MS,
			};
		case "QuiesceCarry":
			return {
				...base,
				_tag: "QuiesceCarry",
				caller: sourceCaller,
				migId,
				expectedEpoch: safeEpoch,
				watermarkSeq: pick.bytes % 50,
				carryDigest: DIGESTS[pick.digest] as string,
			};
		case "Snapshot":
			return {
				...base,
				_tag: "Snapshot",
				caller: sourceCaller,
				migId,
				expectedEpoch: safeEpoch,
				snapshotDigest: pick.wrongDigest ? (DIGESTS[pick.digest] as string) : snapshotDigest,
			};
		case "Transfer":
			return {
				...base,
				_tag: "Transfer",
				caller: pick.device ? { kind: "device", principalId: "owner-device" } : sourceCaller,
				migId,
				expectedEpoch: safeEpoch,
				snapshotDigest,
				route: "direct_daemon",
				bytesTransferred: pick.bytes,
			};
		case "Verify":
			return {
				...base,
				_tag: "Verify",
				caller: destinationCaller,
				migId,
				expectedEpoch: safeEpoch,
				snapshotDigest,
			};
		case "MarkReleasing":
			return {
				...base,
				_tag: "MarkReleasing",
				caller: sourceCaller,
				migId,
				expectedEpoch: safeEpoch,
				snapshotDigest,
			};
		case "Commit":
			return {
				...base,
				_tag: "Commit",
				caller: sourceCaller,
				migId,
				expectedEpoch: safeEpoch,
				snapshotDigest,
				verifiedByHostId: pick.wrongCaller ? owner : destination,
			};
		case "Activate":
			return {
				...base,
				_tag: "Activate",
				caller: hostCaller(pick.wrongCaller ? otherHost(owner, pick.dst) : owner),
				migId,
				expectedEpoch: safeEpoch,
				activationHeadSeq: pick.bytes % 100,
			};
		case "CleanUp": {
			const recorded =
				row?.state === "settled" && row.completedMigration?.migId === migId
					? row.completedMigration.sourceHostId
					: undefined;
			const source = recorded ?? otherHost(owner, pick.dst);
			return {
				...base,
				_tag: "CleanUp",
				caller: hostCaller(pick.device ? owner : source),
				migId,
				expectedEpoch: safeEpoch,
				sourceHostId: pick.wrongCaller ? owner : source,
				drainedRows: pick.bytes % 20,
			};
		}
		case "Observe":
			return {
				...base,
				_tag: "Observe",
				caller: hostCaller(owner),
				migId,
				expectedEpoch: safeEpoch,
			};
		case "Cancel":
			return {
				...base,
				_tag: "Cancel",
				caller: pick.device ? { kind: "device", principalId: "owner-device" } : sourceCaller,
				migId,
				expectedEpoch: safeEpoch,
				reason: "model_cancel",
			};
		case "Deadline":
			return {
				...base,
				_tag: "Deadline",
				caller: pick.wrongCaller ? sourceCaller : { kind: "timer" },
				migId,
				expectedEpoch: safeEpoch,
				stage: pick.stage,
			};
		case "SourceStatus":
			return {
				...base,
				_tag: "SourceStatus",
				caller: sourceCaller,
				migId,
				expectedEpoch: safeEpoch,
				released: pick.released,
			};
		case "Reclaim":
			return {
				...base,
				_tag: "Reclaim",
				caller: pick.device ? { kind: "device", principalId: "owner-device" } : sourceCaller,
				migId,
				expectedEpoch: safeEpoch,
				destinationHostId: otherHost(owner, pick.dst),
				confirmedLoss: "host_lost_confirmed",
			};
	}
}

function nextCanonicalTag(state: ArbiterState): Exclude<Tag, "Advance"> {
	const row = state.row;
	if (row === null) return "Register";
	if (row.state === "settled") {
		if (row.activation !== undefined) return "Activate";
		if (row.preflight !== undefined) return "Begin";
		if (
			row.completedMigration !== undefined &&
			row.completedMigration.sourceHostId !== undefined &&
			row.sourceRetention?.migId !== row.completedMigration.migId
		) {
			return "CleanUp";
		}
		if (
			row.completedMigration !== undefined &&
			row.sourceRetention !== undefined &&
			row.observedAtMs === undefined
		) {
			return "Observe";
		}
		return "Preflight";
	}
	if (row.state === "stored") return "Cancel";
	const migration = row.migration;
	if (migration.phase === "releasing") return "Commit";
	if (migration.phase === "verified") return "MarkReleasing";
	switch (migration.teleportPhase) {
		case "M1_Intent":
			return "QuiesceCarry";
		case "M2_QuiesceCarry":
			return "Snapshot";
		case "M3_Snapshot":
			return "Transfer";
		default:
			return "Verify";
	}
}

const BUMP_WITHOUT_OWNER_CHANGE = new Set<ArbiterOp["_tag"]>([
	"Cancel",
	"Deadline",
	"SourceStatus",
]);
const OWNER_CHANGING = new Set<ArbiterOp["_tag"]>(["Commit", "Adopt", "Reclaim"]);

function step(model: Model, real: Real, op: ArbiterOp): ArbiterTransitionResult {
	const prev = real.state;
	const key = arbiterOpReceiptKey(op);
	const fingerprint = arbiterOpFingerprint(op);
	const prior = prev.receipts[key];
	const res = applyArbiterOp(prev, op);
	model.issued.push(op);

	if (prior !== undefined) {
		if (prior.fingerprint === fingerprint) {
			expect(res._tag).toBe("Replayed");
			if (res._tag === "Replayed") expect(res.receipt).toEqual(prior);
		} else {
			expect(res._tag).toBe("Rejected");
			if (res._tag === "Rejected") expect(res.code).toBe("conflict");
		}
	}
	if (res._tag !== "Applied") {
		expect(res.state).toBe(prev);
		return res;
	}

	const next = res.state;
	expect(res.previous).toBe(prev);
	expect(next.receipts[key]).toEqual({ key, fingerprint, appliedAtMs: op.nowMs });
	decodeState(next);
	model.applied += 1;
	const coverageTag =
		op._tag === "Deadline"
			? `Deadline:${op.stage}`
			: op._tag === "SourceStatus"
				? `SourceStatus:${op.released}`
				: op._tag;
	model.appliedTags.set(coverageTag, (model.appliedTags.get(coverageTag) ?? 0) + 1);

	const prevRow = prev.row;
	const nextRow = next.row;
	expect(nextRow).not.toBeNull();
	if (nextRow === null) return res;
	expect(nextRow.accountId).toBe(ACCOUNT);
	expect(nextRow.threadId).toBe(THREAD);

	for (const migId of model.cancelled) {
		expect(next.cancelledMigIds?.[migId]).toBeDefined();
	}
	for (const migId of Object.keys(next.cancelledMigIds ?? {})) {
		model.cancelled.add(migId);
	}

	const prevOwner = rowOwner(prevRow);
	const nextOwner = rowOwner(nextRow);
	if (prevRow !== null) {
		const delta = nextRow.epoch - prevRow.epoch;
		expect(delta === 0 || delta === 1).toBe(true);
		if (prevOwner !== nextOwner || prevRow.state === "stored" || nextRow.state === "stored") {
			if (prevOwner !== nextOwner) {
				expect(delta).toBe(1);
				expect(OWNER_CHANGING.has(op._tag)).toBe(true);
			}
		}
		if (delta === 1 && prevOwner === nextOwner) {
			expect(BUMP_WITHOUT_OWNER_CHANGE.has(op._tag)).toBe(true);
			expect(prevRow.state).toBe("migrating");
			if (prevRow.state === "migrating") {
				expect(prevRow.migration.phase).not.toBe("releasing");
				expect(next.cancelledMigIds?.[prevRow.migration.migId]).toBe(op.nowMs);
			}
			expect(nextRow.state).toBe("settled");
			if (nextRow.state === "settled") expect(nextRow.teleportPhase).toBe("M0_Preflight");
			model.cancels += 1;
		}
		if (op._tag === "Deadline" || op._tag === "SourceStatus") {
			expect(nextOwner).toBe(prevOwner);
		}
		if (prevRow.state === "settled" && prevRow.preflight !== undefined && op._tag === "Cancel") {
			expect(delta).toBe(0);
			expect(nextOwner).toBe(prevOwner);
		}
		if (prevRow.state === "migrating" && prevRow.migration.phase === "releasing") {
			if (nextRow.state === "migrating") {
				expect(nextRow.migration).toEqual(prevRow.migration);
			} else {
				expect(op._tag).toBe("Commit");
			}
		}
		if (op._tag === "Commit") {
			expect(prevRow.state).toBe("migrating");
			if (prevRow.state === "migrating") {
				expect(prevRow.migration.phase).toBe("releasing");
				expect(prevRow.migration.snapshotDigest).toBe(op.snapshotDigest);
				expect(nextOwner).toBe(prevRow.migration.destinationHostId);
				expect(key).toBe(
					arbiterCasKey({
						migId: op.migId,
						accountId: op.accountId,
						threadId: op.threadId,
						expectedEpoch: op.expectedEpoch,
						snapshotDigest: op.snapshotDigest,
					}),
				);
			}
			expect(delta).toBe(1);
			if (nextRow.state === "settled") {
				expect(nextRow.activation?.migId).toBe(op.migId);
				expect(nextRow.teleportPhase).toBe("M6_HandOver");
			}
			expect(model.cancelled.has(op.migId)).toBe(false);
			model.committed.set(op.migId, { epoch: nextRow.epoch, host: nextOwner ?? "" });
			model.commits += 1;
		}
		if (op._tag === "Begin") {
			expect(model.cancelled.has(op.migId)).toBe(false);
			expect(delta).toBe(0);
		}
	}

	const recordedOwner = model.epochOwner.get(nextRow.epoch);
	if (recordedOwner === undefined) {
		model.epochOwner.set(nextRow.epoch, nextOwner);
	} else {
		expect(nextOwner).toBe(recordedOwner);
	}
	expect(nextRow.epoch).toBeGreaterThanOrEqual(model.lastEpoch);
	model.lastEpoch = nextRow.epoch;
	real.state = next;
	return res;
}

class OpCommand implements fc.Command<Model, Real> {
	constructor(
		readonly tag: Tag,
		readonly pick: Pick,
	) {}
	check(): boolean {
		return true;
	}
	run(model: Model, real: Real): void {
		if (this.tag !== "Advance") {
			step(model, real, buildOp(this.tag, this.pick, real));
			return;
		}
		const row = real.state.row;
		if (row?.state === "migrating" && this.pick.stage === "second") {
			const migration = row.migration;
			if (migration.phase === "verified") {
				if (migration.secondDeadlineMs === undefined) {
					real.nowMs = Math.max(real.nowMs, migration.deadlineMs);
					step(model, real, buildOp("Deadline", { ...cleanPick(this.pick), stage: "first" }, real));
				} else if (!migration.overdue && this.pick.released) {
					real.nowMs = Math.max(real.nowMs, migration.secondDeadlineMs);
					step(
						model,
						real,
						buildOp("Deadline", { ...cleanPick(this.pick), stage: "second" }, real),
					);
				} else {
					step(
						model,
						real,
						buildOp(
							"SourceStatus",
							{ ...cleanPick(this.pick), released: this.pick.released },
							real,
						),
					);
				}
				return;
			}
			if (migration.phase === "intent" && this.pick.digest === 0) {
				real.nowMs = Math.max(real.nowMs, migration.deadlineMs);
				step(model, real, buildOp("Deadline", { ...cleanPick(this.pick), stage: "first" }, real));
				return;
			}
		}
		step(model, real, buildOp(nextCanonicalTag(real.state), cleanPick(this.pick), real));
	}
	toString(): string {
		return `${this.tag}(${JSON.stringify(this.pick)})`;
	}
}

class ReplayCommand implements fc.Command<Model, Real> {
	constructor(
		readonly index: number,
		readonly freshRequest: boolean,
		readonly laterMs: number,
	) {}
	check(model: Readonly<Model>): boolean {
		return model.issued.length > 0;
	}
	run(model: Model, real: Real): void {
		const original = model.issued[this.index % model.issued.length] as ArbiterOp;
		const replay: ArbiterOp = this.freshRequest
			? { ...original, requestId: nextRequestId(real, "replay"), nowMs: real.nowMs + this.laterMs }
			: { ...original, nowMs: real.nowMs + this.laterMs };
		const before = real.state;
		const originalKey = arbiterOpReceiptKey(original);
		const hadReceipt = before.receipts[originalKey] !== undefined;
		const res = step(model, real, replay);
		if (
			hadReceipt &&
			(!this.freshRequest || original._tag === "Commit") &&
			before.receipts[originalKey]?.fingerprint === arbiterOpFingerprint(original)
		) {
			expect(res._tag).toBe("Replayed");
			expect(real.state).toBe(before);
		}
	}
	toString(): string {
		return `Replay(${this.index},fresh=${this.freshRequest},+${this.laterMs})`;
	}
}

class TimeCommand implements fc.Command<Model, Real> {
	constructor(readonly deltaMs: number) {}
	check(): boolean {
		return true;
	}
	run(_model: Model, real: Real): void {
		real.nowMs += this.deltaMs;
	}
	toString(): string {
		return `Time(+${this.deltaMs})`;
	}
}

function cleanPick(pick: Pick): Pick {
	return {
		...pick,
		device: false,
		wrongCaller: false,
		wrongDigest: false,
		staleEpoch: false,
		otherMig: false,
		released: true,
		stage: "first",
	};
}

const rare = fc.integer({ min: 0, max: 9 }).map((n) => n === 0);
const pickArb: fc.Arbitrary<Pick> = fc.record({
	host: fc.integer({ min: 0, max: HOSTS.length - 1 }),
	dst: fc.integer({ min: 0, max: 5 }),
	mig: fc.integer({ min: 0, max: MIGS.length - 1 }),
	digest: fc.integer({ min: 0, max: DIGESTS.length - 1 }),
	bytes: fc.integer({ min: 0, max: 4096 }),
	released: fc.boolean(),
	stage: fc.constantFrom("first" as const, "second" as const),
	device: rare,
	wrongCaller: rare,
	wrongDigest: rare,
	staleEpoch: rare,
	otherMig: rare,
});

const SPECIFIC_TAGS: readonly Tag[] = [
	"Preflight",
	"Begin",
	"QuiesceCarry",
	"Snapshot",
	"Transfer",
	"Verify",
	"MarkReleasing",
	"Commit",
	"Activate",
	"CleanUp",
	"Observe",
	"Cancel",
	"Deadline",
	"SourceStatus",
	"Reclaim",
	"Register",
];

const advanceArb = pickArb.map((p): fc.Command<Model, Real> => new OpCommand("Advance", p));
const specificArb = fc
	.tuple(fc.constantFrom(...SPECIFIC_TAGS), pickArb)
	.map(([tag, p]): fc.Command<Model, Real> => new OpCommand(tag, p));
const replayArb = fc
	.tuple(fc.nat(), fc.boolean(), fc.constantFrom(0, 1, 5_000))
	.map(([i, fresh, later]): fc.Command<Model, Real> => new ReplayCommand(i, fresh, later));
const timeArb = fc
	.constantFrom(1, 1, 1_000, 1_000, DEADLINE_SPAN_MS + 1, ARBITER_FOLLOWUP_DEADLINE_MS + 1)
	.map((d): fc.Command<Model, Real> => new TimeCommand(d));

const commandArbs: fc.Arbitrary<fc.Command<Model, Real>>[] = [
	...Array.from({ length: 12 }, () => advanceArb),
	specificArb,
	specificArb,
	specificArb,
	replayArb,
	replayArb,
	timeArb,
];

function initialReal(): Real {
	const empty: ArbiterState = { accountId: ACCOUNT, threadId: THREAD, row: null, receipts: {} };
	const registered = applyArbiterOp(empty, {
		_tag: "Register",
		accountId: ACCOUNT,
		threadId: THREAD,
		requestId: "reg",
		caller: hostCaller(HOSTS[0]),
		hostId: HOSTS[0],
		nowMs: 1_000,
	});
	if (registered._tag !== "Applied") throw new Error("register failed");
	return { state: registered.state, nowMs: 1_000, requestSeq: 0 };
}

function initialModel(): Model {
	return {
		epochOwner: new Map([[1, HOSTS[0]]]),
		issued: [],
		cancelled: new Set(),
		committed: new Map(),
		appliedTags: new Map(),
		lastEpoch: 1,
		applied: 0,
		commits: 0,
		cancels: 0,
	};
}

describe("arbiter placement CAS model (AD-21 M0-M9)", () => {
	test("random interleavings of contending migrations, stale callers, deadlines and replays keep one owner per epoch", () => {
		let commits = 0;
		let cancels = 0;
		const coverage = new Map<string, number>();
		fc.assert(
			fc.property(fc.commands(commandArbs, { maxCommands: 150, size: "max" }), (cmds) => {
				const model = initialModel();
				const real = initialReal();
				fc.modelRun(() => ({ model, real }), cmds);
				commits += model.commits;
				cancels += model.cancels;
				for (const [tag, n] of model.appliedTags) coverage.set(tag, (coverage.get(tag) ?? 0) + n);
			}),
			{ seed, numRuns: 200, endOnFailure: true },
		);
		expect(commits).toBeGreaterThan(0);
		expect(cancels).toBeGreaterThan(0);
		for (const tag of [
			"Preflight",
			"Begin",
			"Commit",
			"Activate",
			"CleanUp",
			"Observe",
			"Cancel",
			"Deadline:first",
			"Deadline:second",
			"SourceStatus:true",
			"SourceStatus:false",
			"Reclaim",
		]) {
			expect([tag, coverage.get(tag) ?? 0]).not.toEqual([tag, 0]);
		}
	}, 20_000);

	test("an abandoned preflight reservation expires at its move deadline and stops blocking later moves", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: DEADLINE_SPAN_MS }),
				fc.integer({ min: 0, max: 2 * DEADLINE_SPAN_MS }),
				fc.constantFrom("Preflight" as const, "Begin" as const, "Deadline" as const),
				(span, elapsed, contender) => {
					const model = initialModel();
					const real = initialReal();
					const reservedAt = real.nowMs;
					const deadlineMs = reservedAt + span;
					const reserve = step(model, real, {
						_tag: "Preflight",
						accountId: ACCOUNT,
						threadId: THREAD,
						requestId: "reserve-abandoned",
						caller: hostCaller("host-a"),
						migId: "mig-0",
						sourceHostId: "host-a",
						destinationHostId: "host-b",
						expectedEpoch: 1,
						deadlineMs,
						nowMs: reservedAt,
					});
					expect(reserve._tag).toBe("Applied");
					real.nowMs = reservedAt + elapsed;
					const expired = real.nowMs >= deadlineMs;
					const next: ArbiterOp =
						contender === "Deadline"
							? {
									_tag: "Deadline",
									accountId: ACCOUNT,
									threadId: THREAD,
									requestId: "deadline-abandoned",
									caller: { kind: "timer" },
									migId: "mig-0",
									expectedEpoch: 1,
									stage: "first",
									nowMs: real.nowMs,
								}
							: {
									_tag: contender,
									accountId: ACCOUNT,
									threadId: THREAD,
									requestId: `contend-${contender}`,
									caller: hostCaller("host-a"),
									migId: "mig-1",
									sourceHostId: "host-a",
									destinationHostId: "host-c",
									expectedEpoch: 1,
									deadlineMs: real.nowMs + DEADLINE_SPAN_MS,
									nowMs: real.nowMs,
								};
					const res = step(model, real, next);
					expect(res._tag).toBe(expired ? "Applied" : "Rejected");
					if (res._tag === "Rejected") {
						expect(res.code).toBe(contender === "Deadline" ? "early_deadline" : "conflict");
						const row = real.state.row;
						expect(row?.state === "settled" ? row.preflight?.migId : undefined).toBe("mig-0");
						return;
					}
					expect(real.state.cancelledMigIds?.["mig-0"]).toBe(real.nowMs);
					expect(real.state.row?.epoch).toBe(1);
					expect(rowOwner(real.state.row)).toBe("host-a");
					const late = step(model, real, {
						_tag: "Begin",
						accountId: ACCOUNT,
						threadId: THREAD,
						requestId: "late-begin",
						caller: hostCaller("host-a"),
						migId: "mig-0",
						sourceHostId: "host-a",
						destinationHostId: "host-b",
						expectedEpoch: 1,
						deadlineMs: real.nowMs + DEADLINE_SPAN_MS,
						nowMs: real.nowMs,
					});
					expect(late._tag).toBe("Rejected");
					if (late._tag === "Rejected") expect(["conflict", "wrong_state"]).toContain(late.code);
				},
			),
			{ seed, numRuns: 300, endOnFailure: true },
		);
	});

	test("concurrent commit attempts for one handover resolve through the 5-field CAS key", () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.record({
						requestId: fc.constantFrom("r1", "r2", "r3"),
						verifier: fc.constantFrom("host-b", "host-c"),
						digest: fc.constantFrom(...DIGESTS),
						epoch: fc.constantFrom(1, 2),
						nowMs: fc.integer({ min: 10_000, max: 20_000 }),
					}),
					{ minLength: 1, maxLength: 12 },
				),
				(attempts) => {
					const model = initialModel();
					const real = initialReal();
					for (const tag of [
						"Begin",
						"QuiesceCarry",
						"Snapshot",
						"Transfer",
						"Verify",
						"MarkReleasing",
					] as const) {
						const res = step(
							model,
							real,
							buildOp(
								tag,
								{
									host: 0,
									dst: 0,
									mig: 0,
									digest: 0,
									bytes: 10,
									released: true,
									stage: "first",
									device: false,
									wrongCaller: false,
									wrongDigest: false,
									staleEpoch: false,
									otherMig: false,
								},
								real,
							),
						);
						expect(res._tag).toBe("Applied");
					}
					const released = real.state;
					let winner: string | undefined;
					for (const attempt of attempts) {
						const op: ArbiterOp = {
							_tag: "Commit",
							accountId: ACCOUNT,
							threadId: THREAD,
							requestId: attempt.requestId,
							caller: hostCaller("host-a"),
							migId: "mig-0",
							expectedEpoch: attempt.epoch,
							snapshotDigest: attempt.digest,
							verifiedByHostId: attempt.verifier,
							nowMs: attempt.nowMs,
						};
						const res = step(model, real, op);
						const valid =
							attempt.epoch === 1 && attempt.digest === DIGESTS[0] && attempt.verifier === "host-b";
						if (winner === undefined) {
							expect(res._tag).toBe(valid ? "Applied" : "Rejected");
							if (res._tag === "Applied") winner = arbiterOpReceiptKey(op);
						} else if (arbiterOpReceiptKey(op) === winner && valid) {
							expect(res._tag).toBe("Replayed");
						} else {
							expect(res._tag).toBe("Rejected");
						}
					}
					const row = real.state.row;
					if (winner === undefined) {
						expect(real.state).toBe(released);
					} else {
						expect(row?.state).toBe("settled");
						expect(row?.epoch).toBe(2);
						expect(rowOwner(row ?? null)).toBe("host-b");
						expect(Object.keys(real.state.receipts).filter((k) => k === winner)).toHaveLength(1);
					}
				},
			),
			{ seed, numRuns: 300, endOnFailure: true },
		);
	}, 20_000);
});
