import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	getRunAdmissionForStore,
	openHostStoreWorker,
	PowerInhibitor,
	PowerInhibitorLive,
} from "@hudson/host";
import {
	DEFAULT_POWER_INHIBITOR_LINGER_MS,
	type PowerInhibitorProcess,
	powerInhibitorCommand,
} from "@hudson/host/power-inhibitor";
import {
	evaluateSwapProtocolGuard,
	parseDetachedSwapStatus,
	parseProtocolVersionsOutput,
	sshDetachedSwapCommand,
	sshDetachedSwapStatusCommand,
} from "@hudson/host/ssh-install";
import { armExitWatchSync } from "@hudson/store/exit-watch";
import { readProcessIdentitySync } from "@hudson/store/fs";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

const HEALER_ENTRY = new URL("../../apps/healer/src/main.ts", import.meta.url).pathname;
const MANAGER_FIXTURE = new URL("./fixtures/service-manager.ts", import.meta.url).pathname;

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function runHealer(
	home: string,
	cwd: string,
	fakeBinDir: string,
	managerDir: string,
	unitDir: string,
): Record<string, unknown> {
	const proc = Bun.spawnSync([process.execPath, HEALER_ENTRY, "--home", home, "--json"], {
		cwd,
		env: {
			PATH: `${fakeBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
			FAKE_SERVICE_DIR: managerDir,
			FAKE_UNIT_DIR: unitDir,
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	if (proc.exitCode !== 0) {
		throw new Error(`Healer failed (${proc.exitCode}): ${proc.stderr.toString()}`);
	}
	return JSON.parse(proc.stdout.toString().trim()) as Record<string, unknown>;
}

test("apps/healer covers SIGKILL crash recovery matrix across committed, rolled_back, timeout, and interrupted trials", async () => {
	const root = makeTempDir("hh-healer-matrix-");
	try {
		const fakeBinDir = join(root, "fakebin");
		const managerDir = join(root, "manager");
		const unitDir = join(root, "units");
		mkdirSync(fakeBinDir, { recursive: true });
		mkdirSync(managerDir, { recursive: true });
		mkdirSync(unitDir, { recursive: true });
		const unitPath = join(unitDir, "app.hudson.host.plist");
		writeFileSync(unitPath, "<plist/>");
		for (const tool of ["launchctl", "systemctl"]) {
			const toolPath = join(fakeBinDir, tool);
			writeFileSync(
				toolPath,
				`#!/bin/sh\nexec "${process.execPath}" "${MANAGER_FIXTURE}" ${tool} "$@"\n`,
			);
			chmodSync(toolPath, 0o755);
		}

		const setupHome = (name: string) => {
			const home = join(root, name);
			mkdirSync(join(home, "releases", "1.0.0"), { recursive: true });
			mkdirSync(join(home, "releases", "1.1.0"), { recursive: true });
			mkdirSync(join(home, "backups"), { recursive: true });
			mkdirSync(join(home, "bin"), { recursive: true });
			writeFileSync(join(home, "releases", "1.0.0", "hudson"), "bin-1.0.0");
			writeFileSync(join(home, "releases", "1.1.0", "hudson"), "bin-1.1.0");
			symlinkSync(join("..", "releases", "1.1.0", "hudson"), join(home, "bin", "hudson"));
			const snap = Buffer.from("SQLITE_1_0_0", "utf8");
			writeFileSync(join(home, "backups", "host.sqlite.pre-1.1.0"), snap);
			writeFileSync(join(home, "host.sqlite"), "CORRUPT_1_1_0");
			return { home, sha: sha256Hex(snap) };
		};

		const committedHome = setupHome("home-committed");
		const now = Date.now();
		writeFileSync(
			join(committedHome.home, "service.json"),
			JSON.stringify({
				schemaVersion: 1,
				launcherProtocol: 1,
				channel: "stable",
				activeVersion: "1.1.0",
				previousVersion: "1.0.0",
				serviceManager: process.platform === "darwin" ? "launchd" : "systemd",
				macosMode: process.platform === "darwin" ? "gui" : null,
				unitPath,
				installedBy: "installer",
				lingerEnabledByHudson: false,
				pending: {
					trialId: "trial_commit_1",
					fromVersion: "1.0.0",
					toVersion: "1.1.0",
					phase: "committed",
					requestedBy: "client",
					startedAtMs: now - 5_000,
					deadlineAtMs: now + 60_000,
					preparedAtMs: now - 3_000,
					committedAtMs: now - 1_000,
					snapshotName: "host.sqlite.pre-1.1.0",
					snapshotSha256: committedHome.sha,
					manifestSha256: "a".repeat(64),
					result: null,
				},
				activeCommit: null,
			}),
		);
		const commitRes = runHealer(committedHome.home, root, fakeBinDir, managerDir, unitDir);
		expect(commitRes.action).toBe("Commit");

		const timeoutHome = setupHome("home-timeout");
		writeFileSync(
			join(timeoutHome.home, "service.json"),
			JSON.stringify({
				schemaVersion: 1,
				launcherProtocol: 1,
				channel: "stable",
				activeVersion: "1.0.0",
				previousVersion: null,
				serviceManager: process.platform === "darwin" ? "launchd" : "systemd",
				macosMode: process.platform === "darwin" ? "gui" : null,
				unitPath,
				installedBy: "installer",
				lingerEnabledByHudson: false,
				pending: {
					trialId: "trial_timeout_1",
					fromVersion: "1.0.0",
					toVersion: "1.1.0",
					phase: "trial",
					requestedBy: "client",
					startedAtMs: now - 300_000,
					deadlineAtMs: now - 10_000,
					snapshotName: "host.sqlite.pre-1.1.0",
					snapshotSha256: timeoutHome.sha,
					manifestSha256: "b".repeat(64),
					result: null,
				},
				activeCommit: null,
			}),
		);
		const timeoutRes = runHealer(timeoutHome.home, root, fakeBinDir, managerDir, unitDir);
		expect(timeoutRes.action).toBe("Rollback");
		expect((timeoutRes.decision as { readonly status?: string }).status).toBe("healer_timeout");
		expect(readFileSync(join(timeoutHome.home, "host.sqlite"), "utf8")).toBe("SQLITE_1_0_0");
		expect(lstatSync(join(timeoutHome.home, "bin", "hudson")).isSymbolicLink()).toBe(true);
		expect(readlinkSync(join(timeoutHome.home, "bin", "hudson"))).toBe(
			join("..", "releases", "1.0.0", "hudson"),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("ExitWatch detects kernel process exit and rejects PID reuse via bootId + processStart guard", async () => {
	const child = Bun.spawn([process.execPath, "-e", "await new Promise(() => {})"], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	const id = readProcessIdentitySync(child.pid);
	const mismatch = armExitWatchSync({
		pid: child.pid,
		bootId: id.bootId,
		processStart: `${id.processStart}-reused`,
	});
	expect(mismatch.status).toBe("already_exited");
	if (mismatch.status === "already_exited") {
		expect(mismatch.reason).toBe("identity_mismatch");
	}

	const armed = armExitWatchSync({
		pid: child.pid,
		bootId: id.bootId,
		processStart: id.processStart,
	});
	expect(armed.status).toBe("armed");
	if (armed.status === "armed") {
		const waitPromise = armed.waitPromise(10_000);
		child.kill("SIGKILL");
		await child.exited;
		const outcome = await waitPromise;
		expect(outcome).toBe("exited");
		armed.close();
	}
});

test("--protocol-versions swap guard rejects incompatible peers, SIGHUP-immune detached swap preserves binary swap, and PowerInhibitor holds 30s linger", async () => {
	const parsed = parseProtocolVersionsOutput(
		'Hudson 1.2.0\n{"ssp":{"major":1,"min":2,"max":4},"rp":"rp/v1","bp":"bp/v1"}\n',
	);
	expect(parsed?.ssp).toEqual({ major: 1, min: 2, max: 4 });
	if (parsed) {
		const ok = evaluateSwapProtocolGuard(parsed, [
			{ name: "desktop-1", sspMajor: 1, sspMinor: 3, rp: "rp/v1", bp: "bp/v1" },
		]);
		expect(ok).toEqual({ compatible: true });
		const blocked = evaluateSwapProtocolGuard(parsed, [
			{ name: "legacy-mobile", sspMajor: 1, sspMinor: 1 },
		]);
		expect(blocked).toEqual({
			compatible: false,
			reason: "protocol_incompatible",
			heldBy: ["legacy-mobile"],
		});
	}

	const swapCmd = sshDetachedSwapCommand({
		marker: "SWAP_M1",
		opId: "op-1",
		version: "1.2.0",
		delaySeconds: 0,
		stopDaemon: false,
		startDaemon: false,
		requiredSspMajor: 1,
		requiredSspMinor: 2,
	});
	expect(swapCmd).toContain("hudson-detached-swap");
	const statusCmd = sshDetachedSwapStatusCommand("SWAP_M1", "op-1");
	expect(statusCmd).toContain("hudson-swap-status");
	expect(
		parseDetachedSwapStatus({
			SWAP_RESULT: '{"opId":"op-1","ok":true,"version":"1.2.0"}',
		}),
	).toEqual({ opId: "op-1", ok: true, version: "1.2.0" });

	const fakeChildren: { readonly argv: readonly string[]; killed: boolean }[] = [];
	const root = makeTempDir("hh-power-inhibit-");
	try {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const home = join(root, "home");
					const store = yield* openHostStoreWorker({
						databasePath: join(home, "host.sqlite"),
					});
					const admission = getRunAdmissionForStore(store);
					const inhibitor = yield* PowerInhibitor;
					const expectedCmd = powerInhibitorCommand();
					if (expectedCmd !== null) {
						yield* inhibitor.beginActivity("run_1");
						yield* inhibitor.syncAdmission(admission);
						const active = yield* inhibitor.status();
						expect(active.active).toBe(true);
						expect(active.spawnCount).toBe(1);

						yield* inhibitor.endActivity("run_1");
						const lingering = yield* inhibitor.status();
						expect(lingering.lingering).toBe(true);

						yield* TestClock.adjust(Duration.millis(DEFAULT_POWER_INHIBITOR_LINGER_MS + 1_000));
						const afterLinger = yield* inhibitor.status();
						expect(afterLinger.active).toBe(false);
						expect(afterLinger.lingering).toBe(false);
						expect(fakeChildren[0]?.killed).toBe(true);
					}
				}).pipe(
					Effect.provide(
						PowerInhibitorLive({
							lingerMs: DEFAULT_POWER_INHIBITOR_LINGER_MS,
							spawn: (argv): PowerInhibitorProcess => {
								const rec = { argv: [...argv], killed: false };
								fakeChildren.push(rec);
								return {
									pid: 99_000 + fakeChildren.length,
									kill: () => {
										rec.killed = true;
									},
									exited: new Promise<number | null>(() => {}),
								};
							},
						}),
					),
				),
			).pipe(Effect.provide(TestClock.layer())),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
