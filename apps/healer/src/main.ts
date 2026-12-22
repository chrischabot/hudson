import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	copyFileSync,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import {
	type LauncherServiceState,
	LauncherServiceStateSchema,
	transitionTrialJournal,
} from "@hudson/protocol/release";
import { parseReleaseVersion } from "@hudson/protocol/version";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { decideTrialRecovery, type HealerHostFacts, type TrialRecoveryDecision } from "./decide.ts";
import {
	computeHealerOnCalendar,
	HEALER_LAUNCHD_LABEL,
	HEALER_SYSTEMD_SERVICE,
	renderHealerUnits,
} from "./timers.ts";

const LAUNCHD_LABEL = "app.hudson.host";
const SYSTEMD_SERVICE = "hudson-host";

const DaemonRecordSchema = Schema.Struct({
	pid: Schema.Number,
	version: Schema.String,
	bootId: Schema.optionalKey(Schema.String),
	processStart: Schema.optionalKey(Schema.String),
});
type DaemonRecord = typeof DaemonRecordSchema.Type;

function assertSafeVersion(version: string): string {
	if (
		!version ||
		version.includes("/") ||
		version.includes("\\") ||
		version.includes("..") ||
		version.includes("\0") ||
		parseReleaseVersion(version) === undefined
	) {
		throw new Error(`Invalid release version: ${version}`);
	}
	return version;
}

function pidAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function readProcessIdentity(pid: number): { bootId: string; processStart: string } | undefined {
	if (!pidAlive(pid)) return undefined;
	try {
		if (process.platform === "linux") {
			const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
			const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
			const closeParen = statText.lastIndexOf(")");
			const processStart = statText
				.slice(closeParen + 1)
				.trim()
				.split(/\s+/u)[19];
			if (closeParen === -1 || !processStart || !bootId) return undefined;
			return { bootId, processStart };
		}
		if (process.platform === "darwin") {
			const env = { LC_ALL: "C", TZ: "UTC" };
			const bootId = execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
				env,
				encoding: "utf8",
				timeout: 2000,
			}).trim();
			const processStart = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
				env,
				encoding: "utf8",
				timeout: 2000,
			}).trim();
			if (!bootId || !processStart) return undefined;
			return { bootId, processStart };
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function matchesDaemonIdentity(record: DaemonRecord): boolean {
	if (!pidAlive(record.pid)) return false;
	if (record.bootId === undefined && record.processStart === undefined) return true;
	const ident = readProcessIdentity(record.pid);
	if (!ident) return false;
	if (record.bootId !== undefined && ident.bootId !== record.bootId) return false;
	if (record.processStart !== undefined && ident.processStart !== record.processStart) return false;
	return true;
}

function readDaemonRecord(homeDir: string): DaemonRecord | undefined {
	const path = join(homeDir, "daemon.json");
	if (!existsSync(path)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		return Schema.decodeUnknownSync(DaemonRecordSchema)(raw);
	} catch {
		return undefined;
	}
}

function fsyncFile(filePath: string): void {
	const fd = openSync(filePath, constants.O_RDONLY);
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function fsyncDir(dirPath: string): void {
	const fd = openSync(dirPath, constants.O_RDONLY | constants.O_DIRECTORY);
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function atomicWriteJson(targetPath: string, data: string): void {
	const dir = dirname(targetPath);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = join(dir, `.healer-${randomBytes(6).toString("hex")}.tmp`);
	let renamed = false;
	try {
		writeFileSync(tmp, data, { mode: 0o600 });
		chmodSync(tmp, 0o600);
		fsyncFile(tmp);
		renameSync(tmp, targetPath);
		renamed = true;
		fsyncDir(dir);
	} finally {
		if (!renamed) rmSync(tmp, { force: true });
	}
}

function sha256File(filePath: string): string {
	const hash = createHash("sha256");
	hash.update(readFileSync(filePath));
	return hash.digest("hex");
}

function launchdDomain(): string {
	return `gui/${process.getuid?.() ?? 0}`;
}

function stopManagedService(state: LauncherServiceState): void {
	if (state.unitPath === null) return;
	if (state.serviceManager === "launchd") {
		Bun.spawnSync(["launchctl", "bootout", `${launchdDomain()}/${LAUNCHD_LABEL}`], {
			stdout: "pipe",
			stderr: "pipe",
		});
		return;
	}
	if (state.serviceManager === "systemd") {
		Bun.spawnSync(["systemctl", "--user", "stop", `${SYSTEMD_SERVICE}.service`], {
			stdout: "pipe",
			stderr: "pipe",
		});
	}
}

function startManagedService(state: LauncherServiceState): void {
	if (state.unitPath === null) return;
	if (state.serviceManager === "launchd") {
		const domain = launchdDomain();
		const kick = Bun.spawnSync(["launchctl", "kickstart", "-k", `${domain}/${LAUNCHD_LABEL}`], {
			stdout: "pipe",
			stderr: "pipe",
		});
		if (kick.exitCode !== 0 && existsSync(state.unitPath)) {
			Bun.spawnSync(["launchctl", "bootstrap", domain, state.unitPath], {
				stdout: "pipe",
				stderr: "pipe",
			});
		}
		return;
	}
	if (state.serviceManager === "systemd") {
		Bun.spawnSync(["systemctl", "--user", "restart", `${SYSTEMD_SERVICE}.service`], {
			stdout: "pipe",
			stderr: "pipe",
		});
	}
}

async function stopRunningDaemon(homeDir: string): Promise<void> {
	const record = readDaemonRecord(homeDir);
	const daemonJson = join(homeDir, "daemon.json");
	if (record === undefined || !matchesDaemonIdentity(record)) {
		rmSync(daemonJson, { force: true });
		return;
	}
	try {
		process.kill(record.pid, "SIGTERM");
	} catch {}
	const termDeadline = Date.now() + 5_000;
	while (matchesDaemonIdentity(record) && Date.now() < termDeadline) {
		await Bun.sleep(50);
	}
	if (matchesDaemonIdentity(record)) {
		try {
			process.kill(record.pid, "SIGKILL");
		} catch {}
		const killDeadline = Date.now() + 5_000;
		while (matchesDaemonIdentity(record) && Date.now() < killDeadline) {
			await Bun.sleep(20);
		}
	}
	rmSync(daemonJson, { force: true });
}

function activateFromRelease(homeDir: string, fromVersion: string): boolean {
	const safe = assertSafeVersion(fromVersion);
	const releaseBin = join(homeDir, "releases", safe, "hudson");
	const st = lstatSync(releaseBin, { throwIfNoEntry: false });
	if (!st?.isFile()) return false;
	const binDir = join(homeDir, "bin");
	mkdirSync(binDir, { recursive: true, mode: 0o700 });
	const staged = join(binDir, `.hudson.${randomBytes(4).toString("hex")}`);
	symlinkSync(join("..", "releases", safe, "hudson"), staged);
	// invariant(specs/tla/release activateBeforeRollback): swap symlink atomically back to fromVersion before journaling rollback.
	renameSync(staged, join(binDir, "hudson"));
	fsyncDir(binDir);
	return true;
}

function restorePretrialSnapshot(
	homeDir: string,
	snapshotName: string,
	expectedSha256: string,
): string | null {
	if (
		snapshotName.includes("/") ||
		snapshotName.includes("\\") ||
		snapshotName.includes("..") ||
		snapshotName.includes("\0")
	) {
		throw new Error(`Unsafe pretrial snapshot name: ${snapshotName}`);
	}
	const snapshotPath = join(homeDir, "backups", snapshotName);
	if (!existsSync(snapshotPath)) {
		throw new Error(`Pretrial snapshot missing at ${snapshotPath}`);
	}
	const actualSha = sha256File(snapshotPath);
	if (actualSha !== expectedSha256) {
		throw new Error(
			`Pretrial snapshot digest mismatch: expected ${expectedSha256}, got ${actualSha}`,
		);
	}
	const dbPath = join(homeDir, "host.sqlite");
	const staged = `${dbPath}.healer-restore-${process.pid}-${randomBytes(4).toString("hex")}`;
	let renamed = false;
	try {
		const prevUmask = process.umask(0o077);
		try {
			copyFileSync(snapshotPath, staged);
		} finally {
			process.umask(prevUmask);
		}
		chmodSync(staged, 0o600);
		fsyncFile(staged);
		for (const ext of ["-wal", "-shm", "-journal"] as const) {
			const sidecar = `${dbPath}${ext}`;
			if (existsSync(sidecar)) unlinkSync(sidecar);
		}
		renameSync(staged, dbPath);
		renamed = true;
		fsyncFile(dbPath);
		fsyncDir(homeDir);
		return snapshotPath;
	} finally {
		if (!renamed) rmSync(staged, { force: true });
	}
}

async function healHost(options: {
	readonly homeDir: string;
	readonly dryRun?: boolean;
	readonly restartManaged?: boolean;
	readonly nowMs?: number;
}): Promise<{
	readonly action: TrialRecoveryDecision["_tag"];
	readonly decision: TrialRecoveryDecision;
	readonly activatedFromVersion?: string;
	readonly restoredSnapshotPath?: string | null;
	readonly restartedManaged?: boolean;
}> {
	const homeDir = resolve(options.homeDir);
	const serviceJsonPath = join(homeDir, "service.json");
	if (!existsSync(serviceJsonPath)) {
		const decision: TrialRecoveryDecision = { _tag: "Noop", reason: "service_json_missing" };
		return { action: decision._tag, decision };
	}

	const rawState = JSON.parse(readFileSync(serviceJsonPath, "utf8")) as unknown;
	const state = Schema.decodeUnknownSync(LauncherServiceStateSchema)(rawState);
	const nowMs = options.nowMs ?? (await Effect.runPromise(Clock.currentTimeMillis));
	const daemon = readDaemonRecord(homeDir);
	const daemonAlive = daemon !== undefined && matchesDaemonIdentity(daemon);

	const rawLauncherPid =
		state.pending !== null && typeof state.pending.launcherPid === "number"
			? state.pending.launcherPid
			: undefined;
	let launcherAlive: boolean | null = null;
	if (rawLauncherPid !== undefined) {
		const rawBoot =
			state.pending !== null && typeof state.pending.launcherBootId === "string"
				? state.pending.launcherBootId
				: undefined;
		const rawStart =
			state.pending !== null && typeof state.pending.launcherProcessStart === "string"
				? state.pending.launcherProcessStart
				: state.pending !== null && typeof state.pending.launcherStartedAt === "string"
					? state.pending.launcherStartedAt
					: undefined;
		const ident = readProcessIdentity(rawLauncherPid);
		if (!ident) {
			launcherAlive = false;
		} else if (
			(rawBoot !== undefined && ident.bootId !== rawBoot) ||
			(rawStart !== undefined && ident.processStart !== rawStart)
		) {
			launcherAlive = false;
		} else {
			launcherAlive = true;
		}
	}

	const facts: HealerHostFacts = {
		daemonAlive,
		daemonVersion: daemonAlive && daemon ? daemon.version : null,
		launcherAlive,
		unitExists: state.unitPath !== null && existsSync(state.unitPath),
		migrating: existsSync(join(homeDir, "store.migration.json")),
	};

	const decision = decideTrialRecovery(state, facts, nowMs);

	if (options.dryRun || decision._tag === "Noop" || decision._tag === "Wait") {
		return { action: decision._tag, decision };
	}

	if (decision._tag === "Commit" || decision._tag === "Abandon") {
		if (state.pending !== null) {
			const settled: LauncherServiceState = {
				...state,
				...(decision._tag === "Commit" ? { activeVersion: state.pending.toVersion } : {}),
				pending: null,
				activeCommit: state.pending,
			};
			const validatedSettled = Schema.decodeUnknownSync(LauncherServiceStateSchema)(settled);
			atomicWriteJson(serviceJsonPath, canonicalJson(validatedSettled));
		}
		return { action: decision._tag, decision };
	}

	if (decision._tag === "RestartManaged") {
		if (options.restartManaged !== false) {
			startManagedService(state);
			return { action: decision._tag, decision, restartedManaged: true };
		}
		return { action: decision._tag, decision, restartedManaged: false };
	}

	const pending = state.pending;
	if (pending === null) {
		return { action: "Noop", decision: { _tag: "Noop", reason: "no_pending_trial" } };
	}

	await stopRunningDaemon(homeDir);
	stopManagedService(state);

	const activated = activateFromRelease(homeDir, pending.fromVersion);
	const restoredSnapshotPath =
		pending.snapshotSha256 !== undefined
			? restorePretrialSnapshot(homeDir, pending.snapshotName, pending.snapshotSha256)
			: null;

	const errLogPath = join(homeDir, "logs", "daemon.err.log");
	const stderrTail = existsSync(errLogPath)
		? readFileSync(errLogPath, "utf8").slice(-2000).trim()
		: "";

	const transition = transitionTrialJournal(pending, {
		_tag: "Rollback",
		trialId: pending.trialId,
		status: decision.status,
		reason: decision.reason,
		stderrTail,
		nowMs,
	});
	if (transition._tag === "Rejected") {
		throw new Error(transition.message);
	}

	const nextState: LauncherServiceState = {
		...state,
		pending: null,
		activeCommit: transition.entry,
	};
	const validated = Schema.decodeUnknownSync(LauncherServiceStateSchema)(nextState);
	atomicWriteJson(serviceJsonPath, canonicalJson(validated));

	let restartedManaged = false;
	if (
		options.restartManaged !== false &&
		activated &&
		(state.serviceManager === "launchd" || state.serviceManager === "systemd")
	) {
		startManagedService(state);
		restartedManaged = true;
	}

	return {
		action: decision._tag,
		decision,
		...(activated ? { activatedFromVersion: pending.fromVersion } : {}),
		restoredSnapshotPath,
		restartedManaged,
	};
}

function parseCliArgs(argv: readonly string[]): {
	readonly homeDir: string;
	readonly dryRun: boolean;
	readonly json: boolean;
	readonly restartManaged: boolean;
	readonly renderUnits: "launchd" | "systemd" | undefined;
	readonly healerPath: string | undefined;
} {
	let homeDir = process.env.HUDSON_HOME ?? join(homedir(), ".hudson");
	let dryRun = false;
	let json = false;
	let restartManaged = true;
	let renderUnits: "launchd" | "systemd" | undefined;
	let healerPath: string | undefined;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--home" && argv[i + 1] !== undefined) {
			homeDir = argv[i + 1] as string;
			i += 1;
		} else if (arg?.startsWith("--home=")) {
			homeDir = arg.slice("--home=".length);
		} else if (arg === "--render-units" && argv[i + 1] !== undefined) {
			const mgr = argv[i + 1];
			if (mgr === "launchd" || mgr === "systemd") renderUnits = mgr;
			i += 1;
		} else if (arg === "--healer-path" && argv[i + 1] !== undefined) {
			healerPath = argv[i + 1];
			i += 1;
		} else if (arg === "--dry-run") {
			dryRun = true;
		} else if (arg === "--json") {
			json = true;
		} else if (arg === "--no-restart") {
			restartManaged = false;
		}
	}
	return { homeDir, dryRun, json, restartManaged, renderUnits, healerPath };
}

if (import.meta.main) {
	const args = parseCliArgs(process.argv.slice(2));
	if (args.renderUnits !== undefined) {
		const resolvedHome = resolve(args.homeDir);
		const units = renderHealerUnits({
			manager: args.renderUnits,
			healerPath: args.healerPath ?? join(resolvedHome, "bin", "hudson-healer"),
			homeDir: resolvedHome,
		});
		const schedule = computeHealerOnCalendar(resolvedHome);
		process.stdout.write(
			`${JSON.stringify({
				label: args.renderUnits === "launchd" ? HEALER_LAUNCHD_LABEL : HEALER_SYSTEMD_SERVICE,
				...schedule,
				units,
			})}\n`,
		);
		process.exit(0);
	}
	healHost({
		homeDir: args.homeDir,
		dryRun: args.dryRun,
		restartManaged: args.restartManaged,
	}).then(
		(outcome) => {
			if (args.json) {
				process.stdout.write(`${JSON.stringify(outcome)}\n`);
			}
		},
		(error: unknown) => {
			process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			process.exit(1);
		},
	);
}
