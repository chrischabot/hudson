import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArbiterOp, ArbiterTransitionResult } from "@hudson/protocol/arbiter";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";
import {
	applyPlacementArbiterOpTx,
	openHostStoreWorker,
	type PlacementArbiterSeed,
	placementArbiterKey,
	readPlacementArbiterTx,
	TELEPORT_MOVE_DEADLINE_MS,
	viewPlacementArbiter,
} from "../src/index.ts";

const seed = Number(process.env.FC_SEED ?? 0x5eed0007);
const PROJECT = "proj_01J9MANT000000000000000020";
const THREAD = "thr_01J9MANT000000000000000777";
const SOURCE = "host_source";
const DESTINATION = "host_destination";
const STRANGER = "host_stranger";
const DIGEST = "a".repeat(64);
const START_MS = 1_800_000_000_000;
const KEY = placementArbiterKey(PROJECT, THREAD);
const MIGS = ["mig-a", "mig-b"] as const;
const STEPS = [
	"Preflight",
	"Begin",
	"QuiesceCarry",
	"Snapshot",
	"Transfer",
	"Verify",
	"MarkReleasing",
	"Commit",
	"Activate",
	"Cancel",
] as const;
type Step = (typeof STEPS)[number];

interface Action {
	readonly mig: 0 | 1;
	readonly step: Step;
	readonly stranger: boolean;
	readonly elapsedMs: number;
}

const actor = (step: Step): string =>
	step === "Transfer" || step === "Verify" || step === "Activate" ? DESTINATION : SOURCE;

function buildOp(action: Action, epoch: number, nowMs: number): ArbiterOp {
	const migId = MIGS[action.mig];
	const base = {
		accountId: PROJECT,
		threadId: THREAD,
		requestId: `${migId}:${action.step}`,
		caller: { kind: "host" as const, hostId: action.stranger ? STRANGER : actor(action.step) },
		nowMs,
		migId,
	};
	const sourceEpoch = epoch;
	switch (action.step) {
		case "Preflight":
		case "Begin":
			return {
				...base,
				_tag: action.step,
				sourceHostId: SOURCE,
				destinationHostId: DESTINATION,
				expectedEpoch: sourceEpoch,
				deadlineMs: nowMs + TELEPORT_MOVE_DEADLINE_MS,
			};
		case "QuiesceCarry":
			return {
				...base,
				_tag: "QuiesceCarry",
				expectedEpoch: sourceEpoch,
				watermarkSeq: 0,
				carryDigest: DIGEST,
			};
		case "Snapshot":
		case "Verify":
		case "MarkReleasing":
			return { ...base, _tag: action.step, expectedEpoch: sourceEpoch, snapshotDigest: DIGEST };
		case "Transfer":
			return {
				...base,
				_tag: "Transfer",
				expectedEpoch: sourceEpoch,
				snapshotDigest: DIGEST,
				route: "direct_daemon",
				bytesTransferred: 4096,
			};
		case "Commit":
			return {
				...base,
				_tag: "Commit",
				expectedEpoch: sourceEpoch,
				snapshotDigest: DIGEST,
				verifiedByHostId: DESTINATION,
			};
		case "Activate":
			return { ...base, _tag: "Activate", expectedEpoch: sourceEpoch + 1, activationHeadSeq: 0 };
		case "Cancel":
			return { ...base, _tag: "Cancel", expectedEpoch: sourceEpoch, reason: "cancelled" };
	}
}

const actionArb: fc.Arbitrary<Action> = fc.record({
	mig: fc.constantFrom(0 as const, 1 as const),
	step: fc.constantFrom(...STEPS),
	stranger: fc.constant(false),
	elapsedMs: fc.oneof(
		fc.integer({ min: 0, max: 5_000 }),
		fc.constant(TELEPORT_MOVE_DEADLINE_MS + 1),
	),
});

const scriptArb = fc.array(
	fc.oneof(
		{ weight: 4, arbitrary: actionArb },
		{
			weight: 1,
			arbitrary: actionArb.map((a) => ({ ...a, stranger: true })),
		},
	),
	{ minLength: 4, maxLength: 40 },
);

async function run(actions: readonly Action[], placed: PlacementArbiterSeed) {
	const dir = mkdtempSync(join(tmpdir(), "hh-placement-arbiter-"));
	try {
		return await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* openHostStoreWorker({ databasePath: join(dir, "host.sqlite") });
					let nowMs = START_MS;
					const outcomes: {
						readonly action: Action;
						readonly sent: ArbiterOp;
						readonly res: ArbiterTransitionResult;
						readonly heldBefore: boolean;
						readonly epochBefore: number;
						readonly ownerBefore: string | null;
					}[] = [];
					for (const action of actions) {
						nowMs += action.elapsedMs;
						const before = yield* store.read((tx) => readPlacementArbiterTx(tx, KEY));
						const row = before?.row ?? null;
						const epoch = row?.epoch ?? placed.epoch;
						const ownerBefore =
							row === null ? placed.hostId : row.state === "stored" ? null : row.hostId;
						const sourceEpoch =
							action.step === "Activate" && row?.state === "settled" && row.activation
								? row.epoch - 1
								: epoch;
						const migId = MIGS[action.mig];
						const heldBefore =
							(row?.state === "settled" && row.preflight?.migId === migId) ||
							(row?.state === "migrating" && row.migration.migId === migId);
						const sent = buildOp(action, sourceEpoch, nowMs);
						const at = nowMs;
						const res = yield* store.write((tx) =>
							applyPlacementArbiterOpTx(tx, KEY, placed, sent, at),
						);
						if (res === undefined) throw new Error("seeded arbiter returned no decision");
						const after = yield* store.read((tx) => readPlacementArbiterTx(tx, KEY));
						if (res._tag === "Applied") expect(after).toEqual(res.state);
						else if (before !== undefined) expect(after).toEqual(before);
						outcomes.push({ action, sent, res, heldBefore, epochBefore: epoch, ownerBefore });
					}
					return outcomes;
				}),
			),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("durable placement arbiter at the mission home", () => {
	test("retries replay, strangers never own the thread and ownership moves one arbiter step at a time", async () => {
		await fc.assert(
			fc.asyncProperty(scriptArb, async (actions) => {
				const placed = { accountId: PROJECT, threadId: THREAD, hostId: SOURCE, epoch: 1 };
				const outcomes = await run(actions, placed);
				const applied = new Map<string, true>();
				for (const { action, sent, res, heldBefore, epochBefore, ownerBefore } of outcomes) {
					const view = viewPlacementArbiter(res, MIGS[action.mig]);
					const key = `${sent.caller.kind === "host" ? sent.caller.hostId : ""}|${sent.requestId}`;
					const stillTimed = sent._tag !== "Preflight" && sent._tag !== "Begin";
					if (applied.has(key) && (stillTimed || heldBefore)) expect(res._tag).not.toBe("Rejected");
					if (res._tag === "Applied") applied.set(key, true);
					if (action.stranger) expect(res._tag).not.toBe("Applied");
					expect(
						view.hostId === null || view.hostId === SOURCE || view.hostId === DESTINATION,
					).toBe(true);
					expect(view.epoch).toBeGreaterThanOrEqual(epochBefore);
					if (view.epoch > epochBefore) {
						expect(view.epoch).toBe(epochBefore + 1);
						expect(
							res._tag === "Applied" && (sent._tag === "Commit" || sent._tag === "Cancel"),
						).toBe(true);
						expect(view.hostId === DESTINATION || view.hostId === ownerBefore).toBe(true);
					}
				}
			}),
			{ seed, numRuns: 120, endOnFailure: true },
		);
	}, 120_000);

	test("an arbiter left behind by mission routing is reseeded only while it holds no move", async () => {
		const atSource = { accountId: PROJECT, threadId: THREAD, hostId: SOURCE, epoch: 1 };
		const atDestination = { accountId: PROJECT, threadId: THREAD, hostId: DESTINATION, epoch: 2 };
		const preflight = (migId: string, sourceHostId: string, expectedEpoch: number, nowMs: number) =>
			({
				_tag: "Preflight",
				accountId: PROJECT,
				threadId: THREAD,
				requestId: `${migId}:m0`,
				caller: { kind: "host", hostId: sourceHostId },
				nowMs,
				migId,
				sourceHostId,
				destinationHostId: sourceHostId === SOURCE ? DESTINATION : SOURCE,
				expectedEpoch,
				deadlineMs: nowMs + TELEPORT_MOVE_DEADLINE_MS,
			}) as const;
		const cancel = (migId: string, nowMs: number) =>
			({
				_tag: "Cancel",
				accountId: PROJECT,
				threadId: THREAD,
				requestId: `${migId}:cancel`,
				caller: { kind: "host", hostId: SOURCE },
				nowMs,
				migId,
				expectedEpoch: 1,
			}) as const;
		const dir = mkdtempSync(join(tmpdir(), "hh-placement-arbiter-reseed-"));
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const held = yield* openHostStoreWorker({ databasePath: join(dir, "held.sqlite") });
						const reserved = yield* held.write((tx) =>
							applyPlacementArbiterOpTx(
								tx,
								KEY,
								atSource,
								preflight("mig-held", SOURCE, 1, START_MS),
								START_MS,
							),
						);
						expect(reserved?._tag).toBe("Applied");
						const overruled = yield* held.write((tx) =>
							applyPlacementArbiterOpTx(
								tx,
								KEY,
								atDestination,
								preflight("mig-next", DESTINATION, 2, START_MS + 10),
								START_MS + 10,
							),
						);
						expect(overruled?._tag).toBe("Rejected");
						expect((yield* held.read((tx) => readPlacementArbiterTx(tx, KEY)))?.row).toMatchObject({
							hostId: SOURCE,
							epoch: 1,
							preflight: { migId: "mig-held" },
						});

						const idle = yield* openHostStoreWorker({ databasePath: join(dir, "idle.sqlite") });
						for (const [op, nowMs] of [
							[preflight("mig-a", SOURCE, 1, START_MS), START_MS],
							[cancel("mig-a", START_MS + 10), START_MS + 10],
						] as const) {
							const res = yield* idle.write((tx) =>
								applyPlacementArbiterOpTx(tx, KEY, atSource, op, nowMs),
							);
							expect(res?._tag).toBe("Applied");
						}
						const reseeded = yield* idle.write((tx) =>
							applyPlacementArbiterOpTx(
								tx,
								KEY,
								atDestination,
								preflight("mig-next", DESTINATION, 2, START_MS + 20),
								START_MS + 20,
							),
						);
						expect(reseeded?._tag).toBe("Applied");
						const state = yield* idle.read((tx) => readPlacementArbiterTx(tx, KEY));
						expect(state?.row).toMatchObject({
							state: "settled",
							hostId: DESTINATION,
							epoch: 2,
							preflight: { migId: "mig-next" },
						});
						expect(state?.cancelledMigIds).toHaveProperty("mig-a");
						expect(Object.keys(state?.receipts ?? {})).toHaveLength(3);
					}),
				),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
