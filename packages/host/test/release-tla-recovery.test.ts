import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemonRuntime } from "@hudson/host/daemon";
import { ensureHostLayoutSync } from "@hudson/host/layout";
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

const trialEntry = (nowMs: number, deadlineMs: number): TrialJournalEntry => ({
	trialId: "trial-tla-1",
	fromVersion: "1.0.0",
	toVersion: "1.1.0",
	phase: "trial",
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
): Promise<{ readonly opened: boolean; readonly preparedSeen: boolean }> => {
	const { root, home } = makeTempHome();
	try {
		const { layout } = ensureHostLayoutSync(home);
		const nowMs = Date.now();
		const trial = trialEntry(nowMs, nowMs + 1_500);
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
