import { expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemonRuntime } from "@hudson/host/daemon";
import { ensureHostLayoutSync } from "@hudson/host/layout";
import {
	activateReleaseSync,
	installReleaseBinarySync,
	makeServiceStateManager,
} from "@hudson/host/service";
import type { TrialJournalEntry } from "@hudson/protocol/release";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

const makeTempHome = () => {
	const root = mkdtempSync(join(tmpdir(), "hudson-release-tla-"));
	chmodSync(root, 0o700);
	const home = join(root, "home");
	mkdirSync(home, { mode: 0o700 });
	return { root, home };
};

const trialEntry = (
	nowMs: number,
	deadlineMs: number,
	phase: "trial" | "prepared" = "trial",
): TrialJournalEntry => ({
	trialId: "trial-tla-1",
	fromVersion: "1.0.0",
	toVersion: "1.1.0",
	phase,
	requestedBy: "cli",
	startedAtMs: nowMs,
	deadlineAtMs: deadlineMs,
	snapshotName: "host.sqlite.pre-1.1.0",
	snapshotSha256: "a".repeat(64),
	manifestSha256: "b".repeat(64),
	result: null,
});

const discoveredTrial = (daemonJson: string): unknown => {
	try {
		return (JSON.parse(readFileSync(daemonJson, "utf8")) as { trial?: unknown }).trial ?? null;
	} catch {
		return undefined;
	}
};

const runCandidate = async (
	outcome: "committed" | "rolled_back" | "launcher_gone",
	initialPhase: "trial" | "prepared" = "trial",
): Promise<{ readonly opened: boolean; readonly preparedSeen: boolean }> => {
	const { root, home } = makeTempHome();
	try {
		const { layout } = ensureHostLayoutSync(home);
		const nowMs = Date.now();
		const trial = trialEntry(nowMs, nowMs + 1_500, initialPhase);
		return await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* startDaemonRuntime({ homePath: home, version: "1.1.0", trial });
					const preparedSeen = discoveredTrial(layout.daemonJson) !== null;
					if (outcome !== "launcher_gone")
						writeFileSync(
							layout.serviceJson,
							JSON.stringify({
								pending: null,
								activeVersion: outcome === "committed" ? "1.1.0" : "1.0.0",
								activeCommit: { ...trial, phase: outcome },
							}),
						);
					for (let waited = 0; waited < 5_000; waited += 100) {
						if (discoveredTrial(layout.daemonJson) === null) return { opened: true, preparedSeen };
						yield* Effect.sleep(Duration.millis(100));
					}
					return { opened: false, preparedSeen };
				}),
			),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
};

test("a candidate whose commit signal never arrives opens once service.json records the launcher's durable commit", async () => {
	const result = await runCandidate("committed");
	expect(result.preparedSeen).toBe(true);
	expect(result.opened).toBe(true);
}, 30_000);

test("a candidate stays closed when the launcher rolled its trial back or never committed it", async () => {
	expect((await runCandidate("rolled_back")).opened).toBe(false);
	expect((await runCandidate("launcher_gone")).opened).toBe(false);
}, 60_000);

test("preparedIsTrial: candidate booted under phase=prepared stays closed until service.json durably commits", async () => {
	const blocked = await runCandidate("launcher_gone", "prepared");
	expect(blocked.preparedSeen).toBe(true);
	expect(blocked.opened).toBe(false);

	const committed = await runCandidate("committed", "prepared");
	expect(committed.preparedSeen).toBe(true);
	expect(committed.opened).toBe(true);
}, 60_000);

test("bootRecovers: from-release rollback restores pretrial snapshot and clears pending trial before opening admission", async () => {
	const { root, home } = makeTempHome();
	try {
		const { layout } = ensureHostLayoutSync(home);
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* startDaemonRuntime({ homePath: home, version: "1.0.0" });
				}),
			),
		);
		const mgr = makeServiceStateManager(layout, { activeVersion: "1.0.0" });
		await Effect.runPromise(
			mgr.stageUpdate({
				trialId: "trial-boot-recover-1",
				toVersion: "1.1.0",
				manifestSha256: "c".repeat(64),
				requestedBy: "cli",
			}),
		);
		await Effect.runPromise(mgr.beginStopping("trial-boot-recover-1"));
		await Effect.runPromise(
			mgr.createPretrialSnapshotAndStartTrial({ trialId: "trial-boot-recover-1" }),
		);
		await Effect.runPromise(mgr.markPrepared("trial-boot-recover-1"));
		writeFileSync(layout.hostDb, "CORRUPTED_CANDIDATE_DB");

		const rolled = await Effect.runPromise(
			mgr.rollbackTrial({
				trialId: "trial-boot-recover-1",
				status: "launcher_interrupted",
				reason: "From-release booted while trial was unresolved.",
				stderrTail: "",
			}),
		);
		expect(rolled.restoredSnapshotPath).toContain("host.sqlite.pre-1.1.0");
		const state = await Effect.runPromise(mgr.loadState());
		expect(state.pending).toBeNull();
		expect(state.activeVersion).toBe("1.0.0");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* startDaemonRuntime({ homePath: home, version: "1.0.0" });
					expect(discoveredTrial(layout.daemonJson)).toBeNull();
				}),
			),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 30_000);

test("activateBeforeRollback: symlink returns to fromVersion before service.json records rolled_back", async () => {
	const { root, home } = makeTempHome();
	try {
		const { layout } = ensureHostLayoutSync(home);
		installReleaseBinarySync(layout, "1.0.0", new TextEncoder().encode("#!/bin/sh\necho 1.0.0\n"));
		installReleaseBinarySync(layout, "1.1.0", new TextEncoder().encode("#!/bin/sh\necho 1.1.0\n"));
		activateReleaseSync(layout, "1.0.0");
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* startDaemonRuntime({ homePath: home, version: "1.0.0" });
				}),
			),
		);

		const mgr = makeServiceStateManager(layout, { activeVersion: "1.0.0" });
		await Effect.runPromise(
			mgr.stageUpdate({
				trialId: "trial-activate-order-1",
				toVersion: "1.1.0",
				manifestSha256: "d".repeat(64),
				requestedBy: "cli",
			}),
		);
		await Effect.runPromise(mgr.beginStopping("trial-activate-order-1"));
		await Effect.runPromise(
			mgr.createPretrialSnapshotAndStartTrial({ trialId: "trial-activate-order-1" }),
		);
		activateReleaseSync(layout, "1.1.0");
		expect(readlinkSync(join(home, "bin", "hudson"))).toBe(
			join("..", "releases", "1.1.0", "hudson"),
		);

		activateReleaseSync(layout, "1.0.0");
		const beforeRollback = await Effect.runPromise(mgr.loadState());
		expect(readlinkSync(join(home, "bin", "hudson"))).toBe(
			join("..", "releases", "1.0.0", "hudson"),
		);
		expect(beforeRollback.pending?.phase).toBe("trial");

		await Effect.runPromise(
			mgr.rollbackTrial({
				trialId: "trial-activate-order-1",
				status: "launcher_interrupted",
				reason: "Interrupted trial rolled back after symlink restore.",
				stderrTail: "",
			}),
		);
		const afterRollback = await Effect.runPromise(mgr.loadState());
		expect(afterRollback.pending).toBeNull();
		expect(afterRollback.activeCommit?.phase).toBe("rolled_back");
		expect(readlinkSync(join(home, "bin", "hudson"))).toBe(
			join("..", "releases", "1.0.0", "hudson"),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 30_000);

test("recoverRestarts: after rolling back an interrupted trial, the restored fromVersion daemon starts and opens", async () => {
	const { root, home } = makeTempHome();
	try {
		const { layout } = ensureHostLayoutSync(home);
		installReleaseBinarySync(layout, "1.0.0", new TextEncoder().encode("#!/bin/sh\necho 1.0.0\n"));
		installReleaseBinarySync(layout, "1.1.0", new TextEncoder().encode("#!/bin/sh\necho 1.1.0\n"));
		activateReleaseSync(layout, "1.0.0");
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* startDaemonRuntime({ homePath: home, version: "1.0.0" });
				}),
			),
		);

		const mgr = makeServiceStateManager(layout, { activeVersion: "1.0.0" });
		await Effect.runPromise(
			mgr.stageUpdate({
				trialId: "trial-restart-1",
				toVersion: "1.1.0",
				manifestSha256: "e".repeat(64),
				requestedBy: "cli",
			}),
		);
		await Effect.runPromise(mgr.beginStopping("trial-restart-1"));
		await Effect.runPromise(
			mgr.createPretrialSnapshotAndStartTrial({ trialId: "trial-restart-1" }),
		);
		activateReleaseSync(layout, "1.1.0");
		activateReleaseSync(layout, "1.0.0");
		await Effect.runPromise(
			mgr.rollbackTrial({
				trialId: "trial-restart-1",
				status: "launcher_interrupted",
				reason: "Launcher died before commit.",
				stderrTail: "",
			}),
		);

		const openedAfterRecovery = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* startDaemonRuntime({ homePath: home, version: "1.0.0" });
					const discovery = JSON.parse(readFileSync(layout.daemonJson, "utf8")) as {
						readonly version?: string;
						readonly trial?: unknown;
					};
					return discovery.version === "1.0.0" && (discovery.trial ?? null) === null;
				}),
			),
		);
		expect(openedAfterRecovery).toBe(true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 30_000);
