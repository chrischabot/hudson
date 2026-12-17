import { expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_DAEMON_LOG_MAX_BYTES,
	LAUNCHD_LABEL,
	renderLaunchdPlist,
	rotateDaemonLogsSync,
	rotateLogIfOversizedSync,
} from "@hudson/host";
import { killProcessGroup } from "../process-group.ts";

const CLI = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;
const SERVICE_SHIM = new URL("./fixtures/service-manager.ts", import.meta.url).pathname;

async function runCli(
	home: string,
	userHome: string,
	args: readonly string[],
	extraEnv: Readonly<Record<string, string>> = {},
) {
	const proc = Bun.spawn([process.execPath, CLI, ...args], {
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: userHome,
			HUDSON_HOME: home,
			LANG: "en_US.UTF-8",
			...extraEnv,
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { code, stdout, stderr };
}

function registerDaemonCleanup(
	stack: AsyncDisposableStack,
	home: string,
	userHome: string,
	pathEnv?: string,
) {
	stack.defer(async () => {
		const daemonPath = join(home, "daemon.json");
		let pid: number | undefined;
		if (existsSync(daemonPath)) {
			try {
				const parsed = JSON.parse(readFileSync(daemonPath, "utf8")) as { readonly pid?: unknown };
				if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
					pid = parsed.pid;
				}
			} catch {}
		}
		await runCli(
			home,
			userHome,
			["service", "stop", "--json"],
			pathEnv !== undefined ? { PATH: pathEnv } : {},
		).catch(() => undefined);
		if (pid !== undefined) {
			try {
				killProcessGroup(pid, "SIGKILL");
			} catch {}
		}
	});
}

test("DX-05: rotateLogIfOversizedSync enforces size threshold, 0o600 backup, overwrite limit, and symlink/directory refusal", async () => {
	await using stack = new AsyncDisposableStack();
	const dir = await mkdtemp(join(tmpdir(), "hh-log-rotate-"));
	stack.defer(() => rm(dir, { recursive: true, force: true }));

	const missingPath = join(dir, "missing.log");
	expect(rotateLogIfOversizedSync(missingPath, 1024)).toBe(false);
	expect(existsSync(`${missingPath}.1`)).toBe(false);

	const smallPath = join(dir, "small.log");
	writeFileSync(smallPath, "a".repeat(64), { mode: 0o644 });
	expect(rotateLogIfOversizedSync(smallPath, 128)).toBe(false);
	expect(existsSync(`${smallPath}.1`)).toBe(false);

	const boundaryPath = join(dir, "boundary.log");
	writeFileSync(boundaryPath, "b".repeat(128), { mode: 0o644 });
	expect(rotateLogIfOversizedSync(boundaryPath, 128)).toBe(false);
	expect(existsSync(`${boundaryPath}.1`)).toBe(false);
	expect(statSync(boundaryPath).size).toBe(128);

	const logPath = join(dir, "daemon.out.log");
	writeFileSync(logPath, "first-oversized-payload", { mode: 0o644 });
	chmodSync(logPath, 0o644);
	expect(rotateLogIfOversizedSync(logPath, 10)).toBe(true);
	expect(existsSync(logPath)).toBe(false);
	expect(existsSync(`${logPath}.1`)).toBe(true);
	expect(readFileSync(`${logPath}.1`, "utf8")).toBe("first-oversized-payload");
	expect(statSync(`${logPath}.1`).mode & 0o777).toBe(0o600);

	writeFileSync(logPath, "second-oversized-payload", { mode: 0o644 });
	expect(rotateLogIfOversizedSync(logPath, 10)).toBe(true);
	expect(existsSync(logPath)).toBe(false);
	expect(readFileSync(`${logPath}.1`, "utf8")).toBe("second-oversized-payload");
	expect(existsSync(`${logPath}.2`)).toBe(false);
	expect(statSync(`${logPath}.1`).mode & 0o777).toBe(0o600);

	const victimPath = join(dir, "victim.txt");
	writeFileSync(victimPath, "untouched", { mode: 0o644 });
	const symlinkLog = join(dir, "symlink.log");
	symlinkSync(victimPath, symlinkLog);
	expect(() => rotateLogIfOversizedSync(symlinkLog, 1)).toThrow(/non-regular/);
	expect(readFileSync(victimPath, "utf8")).toBe("untouched");
	expect(lstatSync(symlinkLog).isSymbolicLink()).toBe(true);

	const backupSymlinkTarget = join(dir, "backup-victim.txt");
	writeFileSync(backupSymlinkTarget, "keep-me", { mode: 0o644 });
	const guardedLog = join(dir, "guarded.log");
	writeFileSync(guardedLog, "x".repeat(32), { mode: 0o600 });
	symlinkSync(backupSymlinkTarget, `${guardedLog}.1`);
	expect(() => rotateLogIfOversizedSync(guardedLog, 8)).toThrow(/non-regular backup/);
	expect(readFileSync(backupSymlinkTarget, "utf8")).toBe("keep-me");
	expect(existsSync(guardedLog)).toBe(true);

	const dirLog = join(dir, "dir.log");
	mkdirSync(dirLog);
	expect(() => rotateLogIfOversizedSync(dirLog, 0)).toThrow(/non-regular/);
	expect(() => rotateLogIfOversizedSync(guardedLog, -1)).toThrow(/Invalid daemon log max bytes/);

	const logsDir = join(dir, "logs");
	mkdirSync(logsDir, { mode: 0o700 });
	writeFileSync(join(logsDir, "daemon.out.log"), "o".repeat(20), { mode: 0o644 });
	writeFileSync(join(logsDir, "daemon.err.log"), "e".repeat(5), { mode: 0o644 });
	rotateDaemonLogsSync(logsDir, 10);
	expect(existsSync(join(logsDir, "daemon.out.log"))).toBe(false);
	expect(readFileSync(join(logsDir, "daemon.out.log.1"), "utf8")).toBe("o".repeat(20));
	expect(existsSync(join(logsDir, "daemon.err.log"))).toBe(true);
	expect(existsSync(join(logsDir, "daemon.err.log.1"))).toBe(false);
});

test("DX-05: hudson service start rotates oversized >10 MiB daemon logs before spawning daemon", async () => {
	await using stack = new AsyncDisposableStack();
	const root = await mkdtemp(join(tmpdir(), "hh-svc-rotate-"));
	stack.defer(() => rm(root, { recursive: true, force: true }));
	const userHome = join(root, "user-home");
	const home = join(root, "hudson-home");
	const logsDir = join(home, "logs");
	mkdirSync(userHome, { recursive: true, mode: 0o700 });
	mkdirSync(logsDir, { recursive: true, mode: 0o700 });
	chmodSync(home, 0o700);
	registerDaemonCleanup(stack, home, userHome);

	const oversizedBytes = DEFAULT_DAEMON_LOG_MAX_BYTES + 64;
	const outPath = join(logsDir, "daemon.out.log");
	const errPath = join(logsDir, "daemon.err.log");
	const outPayload = Buffer.alloc(oversizedBytes, 0x6f);
	const errPayload = Buffer.alloc(oversizedBytes, 0x65);
	writeFileSync(outPath, outPayload, { mode: 0o644 });
	writeFileSync(errPath, errPayload, { mode: 0o644 });
	chmodSync(outPath, 0o644);
	chmodSync(errPath, 0o644);

	const started = await runCli(home, userHome, ["service", "start", "--json"]);
	expect(started.code, started.stderr).toBe(0);
	const parsed = JSON.parse(started.stdout) as {
		readonly running: boolean;
		readonly pid: number | null;
	};
	expect(parsed.running).toBe(true);
	expect(typeof parsed.pid).toBe("number");

	expect(existsSync(`${outPath}.1`)).toBe(true);
	expect(existsSync(`${errPath}.1`)).toBe(true);
	expect(statSync(`${outPath}.1`).size).toBe(oversizedBytes);
	expect(statSync(`${errPath}.1`).size).toBe(oversizedBytes);
	expect(statSync(`${outPath}.1`).mode & 0o777).toBe(0o600);
	expect(statSync(`${errPath}.1`).mode & 0o777).toBe(0o600);

	expect(existsSync(outPath)).toBe(true);
	expect(existsSync(errPath)).toBe(true);
	expect(statSync(outPath).size).toBeLessThan(DEFAULT_DAEMON_LOG_MAX_BYTES);
	expect(statSync(errPath).size).toBeLessThan(DEFAULT_DAEMON_LOG_MAX_BYTES);
	expect(statSync(outPath).mode & 0o777).toBe(0o600);
	expect(statSync(errPath).mode & 0o777).toBe(0o600);
}, 60_000);

test("DX-05: hudson service start rotates oversized logs under launchd service mode with isolated launchctl shim", async () => {
	await using stack = new AsyncDisposableStack();
	const root = await mkdtemp(join(tmpdir(), "hh-launchd-rotate-"));
	stack.defer(() => rm(root, { recursive: true, force: true }));
	const userHome = join(root, "user-home");
	const home = join(root, "hudson-home");
	const logsDir = join(home, "logs");
	const fakeBin = join(root, "fakebin");
	const fakeServiceDir = join(root, "fake-service");
	const launchAgentsDir = join(userHome, "Library", "LaunchAgents");
	mkdirSync(userHome, { recursive: true, mode: 0o700 });
	mkdirSync(logsDir, { recursive: true, mode: 0o700 });
	mkdirSync(fakeBin, { recursive: true, mode: 0o755 });
	mkdirSync(fakeServiceDir, { recursive: true, mode: 0o700 });
	mkdirSync(launchAgentsDir, { recursive: true, mode: 0o700 });
	chmodSync(home, 0o700);

	const shimPath = join(fakeBin, "launchctl");
	writeFileSync(
		shimPath,
		`#!/bin/sh\nexec "${process.execPath}" "${SERVICE_SHIM}" launchctl "$@"\n`,
		{ mode: 0o755 },
	);
	chmodSync(shimPath, 0o755);

	const pathEnv = `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`;
	const shimEnv = {
		PATH: pathEnv,
		FAKE_SERVICE_DIR: fakeServiceDir,
		FAKE_UNIT_DIR: launchAgentsDir,
	};
	registerDaemonCleanup(stack, home, userHome, pathEnv);

	const statusInit = await runCli(
		home,
		userHome,
		["service", "status", "--manager", "launchd", "--json"],
		shimEnv,
	);
	expect(statusInit.code, statusInit.stderr).toBe(0);
	const initialState = JSON.parse(readFileSync(join(home, "service.json"), "utf8")) as {
		readonly activeVersion: string;
		readonly [key: string]: unknown;
	};
	const plistPath = join(launchAgentsDir, `${LAUNCHD_LABEL}.plist`);
	writeFileSync(
		plistPath,
		renderLaunchdPlist({
			label: LAUNCHD_LABEL,
			mode: "gui",
			binaryPath: process.execPath,
			homeDir: home,
			logDir: logsDir,
			args: [CLI, "daemon", "run"],
		}),
		{ mode: 0o600 },
	);
	writeFileSync(
		join(home, "service.json"),
		JSON.stringify({
			...initialState,
			serviceManager: "launchd",
			macosMode: "gui",
			unitPath: plistPath,
		}),
		{ mode: 0o600 },
	);

	const oversizedBytes = DEFAULT_DAEMON_LOG_MAX_BYTES + 64;
	const outPath = join(logsDir, "daemon.out.log");
	const errPath = join(logsDir, "daemon.err.log");
	writeFileSync(outPath, Buffer.alloc(oversizedBytes, 0x6f), { mode: 0o644 });
	writeFileSync(errPath, Buffer.alloc(oversizedBytes, 0x65), { mode: 0o644 });
	chmodSync(outPath, 0o644);
	chmodSync(errPath, 0o644);

	const started = await runCli(
		home,
		userHome,
		["service", "start", "--manager", "launchd", "--json"],
		shimEnv,
	);
	expect(started.code, started.stderr).toBe(0);
	const parsed = JSON.parse(started.stdout) as {
		readonly running: boolean;
		readonly serviceManager: string;
	};
	expect(parsed.running).toBe(true);
	expect(parsed.serviceManager).toBe("launchd");

	expect(existsSync(`${outPath}.1`)).toBe(true);
	expect(existsSync(`${errPath}.1`)).toBe(true);
	expect(statSync(`${outPath}.1`).size).toBe(oversizedBytes);
	expect(statSync(`${errPath}.1`).size).toBe(oversizedBytes);
	expect(statSync(`${outPath}.1`).mode & 0o777).toBe(0o600);
	expect(statSync(`${errPath}.1`).mode & 0o777).toBe(0o600);
	expect(existsSync(outPath)).toBe(true);
	expect(existsSync(errPath)).toBe(true);
	expect(statSync(outPath).size).toBeLessThan(DEFAULT_DAEMON_LOG_MAX_BYTES);
	expect(statSync(errPath).size).toBeLessThan(DEFAULT_DAEMON_LOG_MAX_BYTES);
}, 60_000);

test("DX-05: rotateDaemonLogsSync, rotateLogIfOversizedSync, and hudson service start refuse symlinked logsDir without mutating external target", async () => {
	await using stack = new AsyncDisposableStack();
	const root = await mkdtemp(join(tmpdir(), "hh-symlink-logsdir-"));
	stack.defer(() => rm(root, { recursive: true, force: true }));
	const userHome = join(root, "user-home");
	const home = join(root, "hudson-home");
	const victimDir = join(root, "victim-dir");
	mkdirSync(userHome, { recursive: true, mode: 0o700 });
	mkdirSync(home, { recursive: true, mode: 0o700 });
	mkdirSync(victimDir, { recursive: true, mode: 0o755 });
	registerDaemonCleanup(stack, home, userHome);

	const oversizedBytes = DEFAULT_DAEMON_LOG_MAX_BYTES + 128;
	const victimOutLog = join(victimDir, "daemon.out.log");
	writeFileSync(victimOutLog, Buffer.alloc(oversizedBytes, 0x76), { mode: 0o644 });
	chmodSync(victimOutLog, 0o644);

	const logsDir = join(home, "logs");
	symlinkSync(victimDir, logsDir);

	expect(() => rotateDaemonLogsSync(logsDir)).toThrow(/non-directory or symlink log directory/);
	expect(() => rotateLogIfOversizedSync(join(logsDir, "daemon.out.log"))).toThrow(
		/non-directory or symlink log directory/,
	);
	expect(existsSync(victimOutLog)).toBe(true);
	expect(existsSync(`${victimOutLog}.1`)).toBe(false);
	expect(statSync(victimOutLog).size).toBe(oversizedBytes);
	expect(statSync(victimOutLog).mode & 0o777).toBe(0o644);

	const started = await runCli(home, userHome, ["service", "start", "--json"]);
	expect(started.code).not.toBe(0);
	expect(lstatSync(logsDir).isSymbolicLink()).toBe(true);
	expect(existsSync(victimOutLog)).toBe(true);
	expect(existsSync(`${victimOutLog}.1`)).toBe(false);
	expect(statSync(victimOutLog).size).toBe(oversizedBytes);
	expect(statSync(victimOutLog).mode & 0o777).toBe(0o644);
}, 60_000);
