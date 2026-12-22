import { afterAll, expect, test } from "bun:test";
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
import { makeRunAdmission, type RunAdmissionService } from "@hudson/host/admission";
import { ensureHostLayoutSync } from "@hudson/host/layout";
import {
	DEFAULT_POWER_INHIBITOR_LINGER_MS,
	makePowerInhibitor,
	PowerInhibitor,
	PowerInhibitorLive,
	type PowerInhibitorOptions,
	type PowerInhibitorProcess,
	type PowerInhibitorService,
	type PowerInhibitorSpawner,
	type PowerInhibitorStatus,
	powerInhibitorCommand,
} from "@hudson/host/power-inhibitor";
import { openHostStoreWorker } from "@hudson/host/store";
import {
	LauncherServiceStateSchema,
	TrialJournalEntrySchema,
	transitionTrialJournal,
} from "@hudson/protocol/release";
import {
	acquireExitWatch,
	armExitWatchSync,
	type ExitWatchArmResult,
	type ExitWatchOutcome,
	type ExitWatchTarget,
} from "@hudson/store/exit-watch";
import { readProcessIdentitySync } from "@hudson/store/fs";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { renderHealerUnits, stopDaemon } from "../../apps/cli/src/host-lifecycle.ts";

const HEALER_ENTRY = new URL("../../apps/healer/src/main.ts", import.meta.url).pathname;
const HEALER_PKG_JSON = new URL("../../apps/healer/package.json", import.meta.url).pathname;
const MANAGER_FIXTURE = new URL("./fixtures/service-manager.ts", import.meta.url).pathname;

const tempRoots: string[] = [];
const makeTempRoot = (prefix: string) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempRoots.push(dir);
	return dir;
};

afterAll(() => {
	for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

test("N+1 -> N rollback schemas retain unknown fields across LauncherServiceStateSchema and TrialJournalEntrySchema", () => {
	const digest = "a".repeat(64);
	const nPlusOnePayload = {
		schemaVersion: 1,
		launcherProtocol: 1,
		channel: "stable",
		activeVersion: "1.0.0",
		previousVersion: null,
		serviceManager: "launchd",
		macosMode: "gui",
		unitPath: "/tmp/app.hudson.host.plist",
		installedBy: "installer",
		lingerEnabledByHudson: false,
		futureServiceFlag: "preserve-me",
		futureCluster: { region: "us-west", weight: 42 },
		pending: {
			trialId: "trial_n1_1",
			fromVersion: "1.0.0",
			toVersion: "1.1.0",
			phase: "prepared",
			requestedBy: "client",
			startedAtMs: 1_760_000_000_000,
			deadlineAtMs: 1_760_000_300_000,
			preparedAtMs: 1_760_000_010_000,
			snapshotName: "host.sqlite.pre-1.1.0",
			snapshotSha256: digest,
			manifestSha256: digest,
			result: null,
			futureTrialTag: "n-plus-one-tag",
			futureHints: [1, 2, 3],
		},
		activeCommit: null,
	};

	const decodedState = Schema.decodeUnknownSync(LauncherServiceStateSchema)(nPlusOnePayload);
	expect((decodedState as Record<string, unknown>).futureServiceFlag).toBe("preserve-me");
	expect((decodedState as Record<string, unknown>).futureCluster).toEqual({
		region: "us-west",
		weight: 42,
	});
	expect(decodedState.pending).not.toBeNull();

	const decodedTrial = Schema.decodeUnknownSync(TrialJournalEntrySchema)(nPlusOnePayload.pending);
	expect((decodedTrial as Record<string, unknown>).futureTrialTag).toBe("n-plus-one-tag");
	expect((decodedTrial as Record<string, unknown>).futureHints).toEqual([1, 2, 3]);

	const rolledBack = transitionTrialJournal(decodedTrial, {
		_tag: "Rollback",
		trialId: "trial_n1_1",
		status: "healer_interrupted",
		reason: "SIGKILL mid-swap",
		stderrTail: "",
		nowMs: 1_760_000_020_000,
	});
	expect(rolledBack._tag).toBe("Applied");
	if (rolledBack._tag === "Applied") {
		expect(rolledBack.entry.phase).toBe("rolled_back");
		expect((rolledBack.entry as Record<string, unknown>).futureTrialTag).toBe("n-plus-one-tag");
		expect((rolledBack.entry as Record<string, unknown>).futureHints).toEqual([1, 2, 3]);
	}

	const reencoded = JSON.parse(
		JSON.stringify(Schema.encodeSync(LauncherServiceStateSchema)(decodedState)),
	) as Record<string, unknown>;
	expect(reencoded.futureServiceFlag).toBe("preserve-me");
	expect((reencoded.pending as Record<string, unknown>).futureTrialTag).toBe("n-plus-one-tag");
});

test("core-free apps/healer recovers from a real SIGKILL mid-swap crash, restores host.sqlite and symlink, and preserves unknown N+1 fields", async () => {
	const pkg = JSON.parse(readFileSync(HEALER_PKG_JSON, "utf8")) as {
		readonly dependencies?: Readonly<Record<string, string>>;
	};
	expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual(["@hudson/protocol", "effect"]);

	const root = makeTempRoot("hh-healer-sigkill-");
	const home = join(root, "home");
	const releasesDir = join(home, "releases");
	const relOld = join(releasesDir, "1.0.0");
	const relNew = join(releasesDir, "1.1.0");
	const backupsDir = join(home, "backups");
	const fakeBinDir = join(root, "fakebin");
	const managerDir = join(root, "manager");
	const unitDir = join(root, "units");
	mkdirSync(relOld, { recursive: true });
	mkdirSync(relNew, { recursive: true });
	mkdirSync(backupsDir, { recursive: true });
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

	const binDir = join(home, "bin");
	mkdirSync(binDir, { recursive: true });
	writeFileSync(join(relOld, "hudson"), "binary-1.0.0");
	writeFileSync(join(relNew, "hudson"), "binary-1.1.0");
	symlinkSync(join("..", "releases", "1.1.0", "hudson"), join(binDir, "hudson"));

	const pretrialBytes = Buffer.from("SQLITE_PRETRIAL_GOOD_STATE_1_0_0", "utf8");
	const snapshotName = "host.sqlite.pre-1.1.0";
	const snapshotSha256 = sha256Hex(pretrialBytes);
	writeFileSync(join(backupsDir, snapshotName), pretrialBytes);
	writeFileSync(join(home, "host.sqlite"), "CORRUPTED_MID_SWAP_STATE_1_1_0");

	const doomedLauncher = Bun.spawn([process.execPath, "-e", "await new Promise(() => {})"], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	doomedLauncher.kill("SIGKILL");
	await doomedLauncher.exited;

	const nowMs = Date.now();
	const serviceState = {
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
		futureServiceToken: "keep-after-healer",
		pending: {
			trialId: "trial_sigkill_1",
			fromVersion: "1.0.0",
			toVersion: "1.1.0",
			phase: "prepared",
			requestedBy: "client",
			startedAtMs: nowMs - 5_000,
			deadlineAtMs: nowMs + 120_000,
			preparedAtMs: nowMs - 2_000,
			launcherPid: doomedLauncher.pid,
			snapshotName,
			snapshotSha256,
			manifestSha256: "b".repeat(64),
			result: null,
			futureTrialField: "keep-in-commit",
		},
		activeCommit: null,
	};
	writeFileSync(join(home, "service.json"), JSON.stringify(serviceState));

	const proc = Bun.spawn([process.execPath, HEALER_ENTRY, "--home", home, "--json"], {
		cwd: root,
		env: {
			PATH: `${fakeBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
			FAKE_SERVICE_DIR: managerDir,
			FAKE_UNIT_DIR: unitDir,
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (exitCode !== 0) {
		throw new Error(`Healer failed (${exitCode}): ${stderr}`);
	}

	const result = JSON.parse(stdout.trim()) as {
		readonly action: string;
		readonly decision: { readonly status?: string };
		readonly activatedFromVersion?: string;
		readonly restartedManaged?: boolean;
	};
	expect(result.action).toBe("Rollback");
	expect(result.decision.status).toBe("healer_interrupted");
	expect(result.activatedFromVersion).toBe("1.0.0");
	expect(result.restartedManaged).toBe(true);

	const activeBinLink = join(home, "bin", "hudson");
	expect(lstatSync(activeBinLink).isSymbolicLink()).toBe(true);
	expect(readlinkSync(activeBinLink)).toBe(join("..", "releases", "1.0.0", "hudson"));
	expect(readFileSync(join(home, "host.sqlite"), "utf8")).toBe("SQLITE_PRETRIAL_GOOD_STATE_1_0_0");

	const updatedService = JSON.parse(readFileSync(join(home, "service.json"), "utf8")) as Record<
		string,
		unknown
	>;
	expect(updatedService.pending).toBeNull();
	expect(updatedService.futureServiceToken).toBe("keep-after-healer");
	const activeCommit = updatedService.activeCommit as Record<string, unknown>;
	expect(activeCommit.phase).toBe("rolled_back");
	expect(activeCommit.futureTrialField).toBe("keep-in-commit");
});

test("apps/healer renders LaunchAgent RunAtLoad and FNV-1a jittered systemd timers, waits during store.migration.json, and rolls back expired trials", async () => {
	const root = makeTempRoot("hh-healer-hardening-");
	const homeA = join(root, "home-a");
	const homeB = join(root, "home-b");
	mkdirSync(homeA, { recursive: true, mode: 0o700 });
	mkdirSync(homeB, { recursive: true, mode: 0o700 });
	chmodSync(homeA, 0o700);
	chmodSync(homeB, 0o700);

	const runHealer = async (args: readonly string[]) => {
		const proc = Bun.spawn([process.execPath, HEALER_ENTRY, ...args], {
			cwd: root,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (code !== 0) throw new Error(`Healer failed (${code}): ${stderr}`);
		return JSON.parse(stdout.trim()) as Record<string, unknown>;
	};

	const launchdRendered = await runHealer([
		"--home",
		homeA,
		"--render-units",
		"launchd",
		"--healer-path",
		join(homeA, "bin", "hudson-healer"),
	]);
	const plist = (launchdRendered.units as Record<string, string>)["app.hudson.healer.plist"] ?? "";
	expect(plist).toContain("<key>RunAtLoad</key><true/>");
	expect(plist).toContain("<key>StartInterval</key><integer>3600</integer>");

	const systemdA = await runHealer([
		"--home",
		homeA,
		"--render-units",
		"systemd",
		"--healer-path",
		join(homeA, "bin", "hudson-healer"),
	]);
	const systemdB = await runHealer([
		"--home",
		homeB,
		"--render-units",
		"systemd",
		"--healer-path",
		join(homeB, "bin", "hudson-healer"),
	]);
	const timerA = (systemdA.units as Record<string, string>)["hudson-healer.timer"] ?? "";
	const timerB = (systemdB.units as Record<string, string>)["hudson-healer.timer"] ?? "";
	expect(timerA).toContain("Persistent=true");
	expect(timerA).toMatch(/OnCalendar=\*:\d{2}:\d{2}/u);
	expect(systemdA.onCalendar).not.toBe(systemdB.onCalendar);
	expect(timerA).toContain(`OnCalendar=${String(systemdA.onCalendar)}`);
	expect(timerB).toContain(`OnCalendar=${String(systemdB.onCalendar)}`);

	const layoutA = ensureHostLayoutSync(homeA).layout;
	const hostLaunchdUnits = renderHealerUnits(
		"launchd",
		layoutA,
		join(homeA, "bin", "hudson-healer"),
	);
	expect(hostLaunchdUnits["app.hudson.healer.plist"]).toContain("<key>RunAtLoad</key><true/>");
	const hostSystemdUnits = renderHealerUnits(
		"systemd",
		layoutA,
		join(homeA, "bin", "hudson-healer"),
	);
	expect(hostSystemdUnits["hudson-healer.timer"]).toContain("Persistent=true");

	writeFileSync(join(homeA, "store.migration.json"), JSON.stringify({ startedAtMs: Date.now() }));
	const unitPath = join(root, "app.hudson.host.plist");
	writeFileSync(unitPath, "<plist/>");
	const nowMs = Date.now();
	writeFileSync(
		join(homeA, "service.json"),
		JSON.stringify({
			schemaVersion: 1,
			launcherProtocol: 1,
			channel: "stable",
			activeVersion: "1.0.0",
			previousVersion: null,
			serviceManager: "launchd",
			macosMode: "gui",
			unitPath,
			installedBy: "installer",
			lingerEnabledByHudson: false,
			pending: null,
			activeCommit: null,
		}),
	);
	const blockedByMigration = await runHealer(["--home", homeA, "--dry-run", "--json"]);
	expect(blockedByMigration.action).toBe("Noop");
	expect((blockedByMigration.decision as Record<string, unknown>).reason).toBe(
		"store_migration_in_progress",
	);

	rmSync(join(homeA, "store.migration.json"), { force: true });
	mkdirSync(join(homeA, "releases", "1.0.0"), { recursive: true });
	mkdirSync(join(homeA, "bin"), { recursive: true });
	mkdirSync(join(homeA, "backups"), { recursive: true });
	writeFileSync(join(homeA, "releases", "1.0.0", "hudson"), "binary-1.0.0");
	const snapBytes = Buffer.from("PRETRIAL_SNAP_BYTES", "utf8");
	writeFileSync(join(homeA, "backups", "host.sqlite.pre-1.1.0"), snapBytes);
	writeFileSync(
		join(homeA, "service.json"),
		JSON.stringify({
			schemaVersion: 1,
			launcherProtocol: 1,
			channel: "stable",
			activeVersion: "1.0.0",
			previousVersion: null,
			serviceManager: "detached",
			macosMode: null,
			unitPath: null,
			installedBy: "cli",
			lingerEnabledByHudson: false,
			pending: {
				trialId: "trial_timeout_1",
				fromVersion: "1.0.0",
				toVersion: "1.1.0",
				phase: "trial",
				requestedBy: "cli",
				startedAtMs: nowMs - 200_000,
				deadlineAtMs: nowMs - 10_000,
				snapshotName: "host.sqlite.pre-1.1.0",
				snapshotSha256: sha256Hex(snapBytes),
				manifestSha256: "c".repeat(64),
				result: null,
			},
			activeCommit: null,
		}),
	);
	const timedOut = await runHealer(["--home", homeA, "--no-restart", "--json"]);
	expect(timedOut.action).toBe("Rollback");
	expect((timedOut.decision as Record<string, unknown>).status).toBe("healer_timeout");
});

test("kernel ExitWatch eliminates pre-exit / PID-reuse races and drives stopDaemon without polling", async () => {
	const root = makeTempRoot("hh-exit-watch-");
	const deadChild = Bun.spawn([process.execPath, "-e", "process.exit(0)"], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	await deadChild.exited;
	const deadWatch = armExitWatchSync({ pid: deadChild.pid });
	expect(deadWatch.status).toBe("already_exited");

	const liveChild = Bun.spawn([process.execPath, "-e", "await new Promise(() => {})"], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	const liveIdent = readProcessIdentitySync(liveChild.pid);
	const targetMismatch: ExitWatchTarget = {
		pid: liveChild.pid,
		bootId: liveIdent.bootId,
		processStart: "wrong-start-timestamp",
	};
	const mismatchWatch: ExitWatchArmResult = armExitWatchSync(targetMismatch);
	expect(mismatchWatch.status).toBe("already_exited");
	if (mismatchWatch.status === "already_exited") {
		expect(mismatchWatch.reason).toBe("identity_mismatch");
	}

	const outcome: ExitWatchOutcome = await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const watch = yield* acquireExitWatch(liveIdent);
				expect(watch.status).toBe("armed");
				if (watch.status !== "armed") throw new Error("Expected armed ExitWatch");
				process.kill(liveChild.pid, "SIGTERM");
				return yield* watch.wait(5_000);
			}),
		),
	);
	expect(outcome).toBe("exited");
	await liveChild.exited;

	const { layout } = ensureHostLayoutSync(join(root, "home"));
	const daemonProc = Bun.spawn([process.execPath, "-e", "await new Promise(() => {})"], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	const daemonIdent = readProcessIdentitySync(daemonProc.pid);
	writeFileSync(
		layout.daemonJson,
		JSON.stringify({
			pid: daemonProc.pid,
			version: "1.0.0",
			ownerSock: layout.ownerSock,
			ownerToken: "tok",
			bootId: daemonIdent.bootId,
			processStart: daemonIdent.processStart,
		}),
	);
	expect(await stopDaemon(layout, "SIGTERM")).toBe(true);
	await daemonProc.exited;

	const bystander = Bun.spawn([process.execPath, "-e", "await new Promise(() => {})"], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	writeFileSync(
		layout.daemonJson,
		JSON.stringify({
			pid: bystander.pid,
			version: "1.0.0",
			ownerSock: layout.ownerSock,
			ownerToken: "tok",
			bootId: "stale-boot-id",
			processStart: "stale-start",
		}),
	);
	expect(await stopDaemon(layout, "SIGTERM")).toBe(false);
	expect(() => process.kill(bystander.pid, 0)).not.toThrow();
	bystander.kill("SIGKILL");
	await bystander.exited;
});

test("PowerInhibitor binds to RunAdmissionService, enforces 30s TestClock linger without respawn churn, and cleans up spawned child on scope exit", async () => {
	expect(powerInhibitorCommand("darwin", 4242)).toEqual(["caffeinate", "-i", "-w", "4242"]);
	expect(powerInhibitorCommand("linux", 4242)?.[0]).toBe("systemd-inhibit");

	const root = makeTempRoot("hh-power-inhibitor-");
	const { layout } = ensureHostLayoutSync(join(root, "home"));

	const spawned: Array<{
		readonly argv: readonly string[];
		killed: boolean;
		readonly proc: PowerInhibitorProcess;
	}> = [];
	const testSpawner: PowerInhibitorSpawner = (argv): PowerInhibitorProcess => {
		let resolveExit: (code: number | null) => void = () => {};
		const exited = new Promise<number | null>((resolve) => {
			resolveExit = resolve;
		});
		const record = {
			argv,
			killed: false,
			proc: {
				pid: 80_000 + spawned.length,
				kill: () => {
					if (!record.killed) {
						record.killed = true;
						resolveExit(0);
					}
				},
				exited,
			},
		};
		spawned.push(record);
		return record.proc;
	};

	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				yield* TestClock.setTime(1_000_000);
				const store = yield* openHostStoreWorker({ databasePath: layout.hostDb });
				const admission: RunAdmissionService = makeRunAdmission(store);
				const inhibitor: PowerInhibitorService = yield* PowerInhibitor;

				yield* admission.beginTransferInhibit("tx-power-1");
				yield* inhibitor.syncAdmission(admission);
				const s1: PowerInhibitorStatus = yield* inhibitor.status();
				expect(s1.active).toBe(true);
				expect(s1.lingering).toBe(false);
				expect(s1.spawnCount).toBe(1);

				yield* admission.endTransferInhibit("tx-power-1");
				yield* inhibitor.syncAdmission(admission);
				const s2 = yield* inhibitor.status();
				expect(s2.active).toBe(true);
				expect(s2.lingering).toBe(true);

				yield* TestClock.adjust(Duration.millis(DEFAULT_POWER_INHIBITOR_LINGER_MS - 1_000));
				expect(spawned[0]?.killed).toBe(false);

				yield* Effect.scoped(
					inhibitor.acquireActivity("run-reacquire").pipe(
						Effect.andThen(
							Effect.gen(function* () {
								const s3 = yield* inhibitor.status();
								expect(s3.active).toBe(true);
								expect(s3.lingering).toBe(false);
								expect(s3.spawnCount).toBe(1);
							}),
						),
					),
				);

				yield* TestClock.adjust(Duration.millis(DEFAULT_POWER_INHIBITOR_LINGER_MS - 1));
				expect((yield* inhibitor.status()).active).toBe(true);
				expect(spawned[0]?.killed).toBe(false);

				yield* TestClock.adjust(Duration.millis(1));
				const s4 = yield* inhibitor.status();
				expect(s4.active).toBe(false);
				expect(s4.lingering).toBe(false);
				expect(spawned[0]?.killed).toBe(true);
			}),
		).pipe(
			Effect.provide(PowerInhibitorLive({ spawn: testSpawner })),
			Effect.provide(TestClock.layer()),
		),
	);

	const realSpawned = await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const inhibitorOpts: PowerInhibitorOptions = {
					spawn: () => {
						const p = Bun.spawn([process.execPath, "-e", "await new Promise(() => {})"], {
							stdin: "ignore",
							stdout: "ignore",
							stderr: "ignore",
						});
						return {
							pid: p.pid,
							kill: (sig) => p.kill(sig),
							exited: p.exited,
						};
					},
				};
				const inhibitor = yield* makePowerInhibitor(inhibitorOpts);
				yield* inhibitor.beginActivity("real-proc");
				const st = yield* inhibitor.status();
				expect(st.inhibitorPid).not.toBeNull();
				return st.inhibitorPid as number;
			}),
		),
	);
	const reaperWatch = armExitWatchSync({ pid: realSpawned });
	if (reaperWatch.status === "armed") {
		expect(await reaperWatch.waitPromise(5_000)).toBe("exited");
		reaperWatch.close();
	}
});
