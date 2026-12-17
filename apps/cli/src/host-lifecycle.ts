import { spawn } from "node:child_process";
import {
	closeSync,
	constants,
	cpSync,
	existsSync,
	fchmodSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { loadOrCreateHostIdentity } from "@hudson/host/identity";
import type { HostLayout } from "@hudson/host/layout";
import {
	checkSignedRelease,
	installedRelease,
	type OfferedRelease,
	type ReadSignedAdvisoriesOptions,
	readResponseBytesCapped,
	readSignedAdvisories,
} from "@hudson/host/releases";
import {
	readInstallerReceiptSync,
	recordInstallerReceipt,
	recordInstallerRemoval,
	type SignedInstallerReceipt,
	uninstallHost,
} from "@hudson/host/removal";
import {
	activateReleaseSync,
	activeReleaseSync,
	defaultUnitDir,
	installReleaseBinarySync,
	LAUNCHD_LABEL,
	makeServiceStateManager,
	managedBinary,
	releaseTargetForHost,
	removeManagedBinariesSync,
	renderServiceUnits,
	rotateDaemonLogsSync,
	SYSTEMD_SERVICE,
	stageServiceUnitFilesSync,
	type UnitManager,
} from "@hudson/host/service";
import { canonicalBytes, sha256Hex } from "@hudson/protocol/canonical";
import type { LauncherServiceState } from "@hudson/protocol/release";
import {
	matchAdvisories,
	parseTrustedReleaseKeys,
	validateReleaseArtifactUrl,
	verifySignedRelease,
	verifySignedReleaseManifest,
} from "@hudson/protocol/release-signing";
import { ensurePrivateDirectorySync, readProcessIdentitySync } from "@hudson/store/fs";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ownerCall } from "./verbs/audit.ts";

const DaemonRecord = Schema.Struct({
	pid: Schema.Number,
	version: Schema.String,
	ownerSock: Schema.String,
	ownerToken: Schema.String,
	bootId: Schema.optionalKey(Schema.String),
	processStart: Schema.optionalKey(Schema.String),
	trial: Schema.optionalKey(Schema.Struct({ trialId: Schema.String, phase: Schema.String })),
});
type DaemonRecord = typeof DaemonRecord.Type;

const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect);
const now = () => run(Clock.currentTimeMillis);

const alive = (pid: number): boolean => {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

function matchesDaemonIdentity(record: DaemonRecord): boolean {
	if (!alive(record.pid)) return false;
	if (record.bootId === undefined && record.processStart === undefined) return true;
	try {
		const ident = readProcessIdentitySync(record.pid);
		if (record.bootId !== undefined && ident.bootId !== record.bootId) return false;
		if (record.processStart !== undefined && ident.processStart !== record.processStart)
			return false;
		return true;
	} catch {
		return false;
	}
}

function signalIfAlive(pid: number, sig: NodeJS.Signals): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, sig);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
		throw error;
	}
}

export function readDaemonRecord(layout: HostLayout): DaemonRecord | undefined {
	try {
		return Schema.decodeUnknownSync(DaemonRecord)(
			JSON.parse(readFileSync(layout.daemonJson, "utf8")),
		);
	} catch {
		return undefined;
	}
}

async function answering(layout: HostLayout, expected: { version?: string; pid?: number }) {
	const record = readDaemonRecord(layout);
	if (
		record === undefined ||
		(expected.version !== undefined && record.version !== expected.version) ||
		(expected.pid !== undefined && record.pid !== expected.pid)
	)
		return undefined;
	return ownerCall(layout, "host.identity", {}, 2000).then(
		() => record,
		() => undefined,
	);
}

interface StartedDaemon {
	readonly pid?: number;
	readonly exited: Promise<number | null>;
}

const commandFor = (layout: HostLayout): readonly string[] => {
	const managed = managedBinary(layout).link;
	if (existsSync(managed)) return [managed];
	return Bun.main.includes("$bunfs") ? [process.execPath] : [process.execPath, Bun.main];
};

function ctl(argv: readonly string[]): void {
	const result = Bun.spawnSync([...argv], { stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0)
		throw new Error(`${argv.join(" ")} failed: ${result.stderr.toString().trim()}`);
}

const launchdDomain = () => `gui/${process.getuid?.() ?? 0}`;

function bootstrapLaunchd(plist: string): void {
	const domain = launchdDomain();
	const bootstrap = ["launchctl", "bootstrap", domain, plist];
	const first = Bun.spawnSync(bootstrap, { stdout: "pipe", stderr: "pipe" });
	if (first.exitCode === 0) return;
	const unloaded = Bun.spawnSync(["launchctl", "bootout", `${domain}/${LAUNCHD_LABEL}`], {
		stdout: "pipe",
		stderr: "pipe",
	});
	if (unloaded.exitCode !== 0)
		throw new Error(`${bootstrap.join(" ")} failed: ${first.stderr.toString().trim()}`);
	ctl(bootstrap);
}

function stopManagedServiceForTrial(state: LauncherServiceState): void {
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

export function startDaemon(
	layout: HostLayout,
	state: LauncherServiceState,
	restart = false,
): StartedDaemon {
	ensurePrivateDirectorySync(layout.logsDir, { recursive: true, stopAt: layout.home });
	rotateDaemonLogsSync(layout.logsDir);
	if (state.serviceManager === "launchd") {
		const kickstart = [
			"launchctl",
			"kickstart",
			...(restart ? ["-k"] : []),
			`${launchdDomain()}/${LAUNCHD_LABEL}`,
		];
		const result = Bun.spawnSync(kickstart, { stdout: "pipe", stderr: "pipe" });
		if (result.exitCode !== 0) {
			if (state.unitPath !== null && existsSync(state.unitPath)) {
				bootstrapLaunchd(state.unitPath);
			} else {
				throw new Error(`${kickstart.join(" ")} failed: ${result.stderr.toString().trim()}`);
			}
		}
		return { exited: new Promise(() => {}) };
	}
	if (state.serviceManager === "systemd") {
		ctl(["systemctl", "--user", restart ? "restart" : "start", `${SYSTEMD_SERVICE}.service`]);
		return { exited: new Promise(() => {}) };
	}
	const [file, ...prefix] = commandFor(layout);
	const logFlags =
		constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;
	const out = openSync(join(layout.logsDir, "daemon.out.log"), logFlags, 0o600);
	let err: number | undefined;
	try {
		fchmodSync(out, 0o600);
		err = openSync(join(layout.logsDir, "daemon.err.log"), logFlags, 0o600);
		fchmodSync(err, 0o600);
		const child = spawn(
			file ?? process.execPath,
			[...prefix, "daemon", "run", "--home", layout.home],
			{
				detached: true,
				stdio: ["ignore", out, err],
				env: { ...process.env, HUDSON_HOME: layout.home },
			},
		);
		const exited = new Promise<number | null>((resolve) => {
			child.once("exit", (code) => resolve(code ?? -1));
			child.once("error", () => resolve(-1));
		});
		child.unref();
		return { ...(child.pid !== undefined ? { pid: child.pid } : {}), exited };
	} finally {
		closeSync(out);
		if (err !== undefined) closeSync(err);
	}
}

export async function waitForDaemon(
	layout: HostLayout,
	started: StartedDaemon,
	version: string,
	timeoutMs: number,
): Promise<DaemonRecord | string> {
	let exitCode: number | null | undefined;
	void started.exited.then((code) => {
		exitCode = code;
	});
	const deadline = performance.now() + timeoutMs;
	while (performance.now() < deadline) {
		const record = await answering(layout, {
			version,
			...(started.pid !== undefined ? { pid: started.pid } : {}),
		});
		if (record !== undefined) return record;
		if (exitCode !== undefined)
			return `the daemon exited with code ${exitCode} before it was ready`;
		await Bun.sleep(100);
	}
	return `the daemon did not report version ${version} within ${timeoutMs} ms`;
}

async function waitForPrepared(
	layout: HostLayout,
	started: StartedDaemon,
	version: string,
	trialId: string,
	timeoutMs: number,
): Promise<DaemonRecord | string> {
	let exitCode: number | null | undefined;
	void started.exited.then((code) => {
		exitCode = code;
	});
	const deadline = performance.now() + timeoutMs;
	while (performance.now() < deadline) {
		const record = readDaemonRecord(layout);
		if (
			record?.version === version &&
			record.trial?.trialId === trialId &&
			(started.pid === undefined || record.pid === started.pid) &&
			alive(record.pid)
		)
			return record;
		if (exitCode !== undefined)
			return `the daemon exited with code ${exitCode} before it was ready`;
		await Bun.sleep(100);
	}
	return `the daemon did not prepare trial ${trialId} within ${timeoutMs} ms`;
}

export async function stopDaemon(
	layout: HostLayout,
	signal: "SIGTERM" | "SIGUSR2",
): Promise<boolean> {
	const record = readDaemonRecord(layout);
	if (record === undefined || !matchesDaemonIdentity(record)) {
		rmSync(layout.daemonJson, { force: true });
		return false;
	}
	if (!signalIfAlive(record.pid, signal)) {
		rmSync(layout.daemonJson, { force: true });
		return false;
	}
	const deadline = performance.now() + 30_000;
	while (matchesDaemonIdentity(record) && performance.now() < deadline) await Bun.sleep(50);
	if (matchesDaemonIdentity(record)) signalIfAlive(record.pid, "SIGKILL");
	const killDeadline = performance.now() + 10_000;
	while (matchesDaemonIdentity(record) && performance.now() < killDeadline) await Bun.sleep(20);
	if (matchesDaemonIdentity(record)) {
		throw new Error(`Daemon process ${record.pid} did not exit within 10000 ms after SIGKILL.`);
	}
	rmSync(layout.daemonJson, { force: true });
	return true;
}

const tail = (path: string) =>
	existsSync(path) ? readFileSync(path, "utf8").slice(-2000).trim() : "";

interface TrialOutcome {
	readonly outcome: "applied" | "rolled_back";
	readonly trialId: string;
	readonly fromVersion: string;
	readonly toVersion: string;
	readonly activeVersion: string;
	readonly reason?: string;
	readonly restoredSnapshot?: string | null;
}

export async function runTrial(
	layout: HostLayout,
	version: string,
	toVersion: string,
	manifestSha256: string,
	timeoutMs: number,
): Promise<TrialOutcome> {
	const mgr = makeServiceStateManager(layout, { activeVersion: version });
	const state = await run(mgr.loadState());
	const fromVersion = activeReleaseSync(layout) ?? state.activeVersion;
	const trialId = `trial-${fromVersion}-${toVersion}-${await now()}`;
	await run(mgr.stageUpdate({ trialId, toVersion, manifestSha256, requestedBy: "cli", timeoutMs }));
	await run(mgr.beginStopping(trialId));
	// invariant(UJ-21): SIGUSR2 asks the old daemon for a swap shutdown, which detaches live runners instead of stopping them.
	await stopDaemon(layout, "SIGUSR2");
	stopManagedServiceForTrial(state);
	await run(mgr.createPretrialSnapshotAndStartTrial({ trialId }));
	activateReleaseSync(layout, toVersion);
	const candidate = startDaemon(layout, state, true);
	const prepared = await waitForPrepared(layout, candidate, toVersion, trialId, timeoutMs);
	// invariant(specs/tla/release): a journal refusal of markPrepared or commitTrial (e.g. the trial deadline passed) must take the rollback path, never leave the host stopped with a pending trial.
	const ready =
		typeof prepared === "string"
			? prepared
			: await run(mgr.markPrepared(trialId))
					.then(() => run(mgr.commitTrial(trialId)))
					.then(
						() => prepared,
						(error: unknown) =>
							`The trial journal refused the commit: ${error instanceof Error ? error.message : String(error)}`,
					);
	if (typeof ready !== "string") {
		signalIfAlive(ready.pid, "SIGUSR1");
		const open = await waitForDaemon(
			layout,
			{ pid: ready.pid, exited: candidate.exited },
			toVersion,
			timeoutMs,
		);
		if (typeof open === "string")
			throw new Error(
				`Hudson ${toVersion} committed its trial but did not open for calls: ${open}. Run hudson update rollback to return to ${fromVersion}.`,
			);
		return { outcome: "applied", trialId, fromVersion, toVersion, activeVersion: toVersion };
	}
	if (candidate.pid !== undefined) {
		if (alive(candidate.pid)) signalIfAlive(candidate.pid, "SIGKILL");
		const exited = await Promise.race([
			candidate.exited.then(() => true),
			Bun.sleep(10_000).then(() => false),
		]);
		if (!exited) {
			throw new Error(
				`Candidate daemon ${candidate.pid} did not exit within 10000 ms after SIGKILL.`,
			);
		}
	}
	await stopDaemon(layout, "SIGTERM");
	stopManagedServiceForTrial(state);
	// invariant(specs/tla/release activateBeforeRollback): switch the release back before journaling the rollback so every crash point leaves a pending trial for recovery.
	activateReleaseSync(layout, fromVersion);
	const rolledBack = await run(
		mgr.rollbackTrial({
			trialId,
			status: "candidate_failed",
			reason: ready,
			stderrTail: tail(join(layout.logsDir, "daemon.err.log")),
		}),
	);
	const previous = await waitForDaemon(
		layout,
		startDaemon(layout, state, true),
		fromVersion,
		timeoutMs,
	);
	return {
		outcome: "rolled_back",
		trialId,
		fromVersion,
		toVersion,
		activeVersion: fromVersion,
		reason:
			typeof previous === "string" ? `${ready}; restarting ${fromVersion}: ${previous}` : ready,
		restoredSnapshot: rolledBack.restoredSnapshotPath,
	};
}

export async function recoverInterruptedTrial(
	layout: HostLayout,
	version: string,
	timeoutMs = 60_000,
) {
	const mgr = makeServiceStateManager(layout, { activeVersion: version });
	const state = await run(mgr.loadState());
	if (state.pending === null) return undefined;
	const { trialId, fromVersion } = state.pending;
	await stopDaemon(layout, "SIGTERM");
	stopManagedServiceForTrial(state);
	// invariant(specs/tla/release activateBeforeRollback): switch the release back before journaling the rollback so every crash point leaves a pending trial for recovery.
	const restorable = existsSync(managedBinary(layout).release(fromVersion));
	if (restorable) activateReleaseSync(layout, fromVersion);
	const restored = await run(
		mgr.rollbackTrial({
			trialId,
			status: "launcher_interrupted",
			reason: "The launcher stopped before the trial finished.",
			stderrTail: "",
		}),
	);
	// invariant(specs/tla/release recoverRestarts): recovery booted the service out, so it must start the restored release again or the host stays down.
	const restarted = restorable
		? await waitForDaemon(layout, startDaemon(layout, state, true), fromVersion, timeoutMs)
		: `Release ${fromVersion} is not installed.`;
	return {
		trialId,
		restoredSnapshot: restored.restoredSnapshotPath,
		...(typeof restarted === "string" ? { restartFailed: restarted } : {}),
	};
}

const OWNER_ROOM_SURFACES = ["web", "desktop", "mobile"] as const;

function hasOwnerRoomAssetsSync(dir: string): boolean {
	return OWNER_ROOM_SURFACES.some((surface) => existsSync(join(dir, surface, "room-assets.json")));
}

function stageOwnerRoomsSync(
	layout: HostLayout,
	version: string,
	options: {
		readonly explicitDir?: string | undefined;
		readonly fallbackDirs?: readonly (string | undefined)[];
	},
): boolean {
	const destination = join(layout.releasesDir, version, "owner-rooms");
	const resolvedDestination = resolve(destination);
	if (options.explicitDir !== undefined) {
		if (!existsSync(options.explicitDir) || !hasOwnerRoomAssetsSync(options.explicitDir)) {
			throw new Error(`Owner rooms directory ${options.explicitDir} is missing room-assets.json.`);
		}
		if (resolve(options.explicitDir) !== resolvedDestination) {
			cpSync(realpathSync(options.explicitDir), destination, { recursive: true, force: true });
		}
		return true;
	}
	for (const candidate of options.fallbackDirs ?? []) {
		if (candidate === undefined || !existsSync(candidate)) continue;
		if (!hasOwnerRoomAssetsSync(candidate)) {
			throw new Error(`Owner rooms directory ${candidate} is missing room-assets.json.`);
		}
		if (resolve(candidate) !== resolvedDestination) {
			cpSync(realpathSync(candidate), destination, { recursive: true, force: true });
		}
		return true;
	}
	return false;
}

const fetchBytes = async (url: string, maxBytes: number) => {
	const response = await fetch(url, { redirect: "error" });
	if (response.status >= 300 && response.status < 400) {
		await response.body?.cancel().catch(() => {});
		throw new Error(`${url} returned redirect HTTP ${response.status}`);
	}
	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		throw new Error(`${url} returned HTTP ${response.status}`);
	}
	return readResponseBytesCapped(response, url, maxBytes);
};

export async function checkForRelease(input: {
	readonly origin: string;
	readonly channel: string;
	readonly keysJson: string;
	readonly currentVersion: string;
	readonly advisories?: ReadSignedAdvisoriesOptions;
}) {
	const source = {
		origin: input.origin,
		channel: input.channel,
		keys: parseTrustedReleaseKeys(input.keysJson),
	};
	return run(
		Effect.all([
			checkSignedRelease(source, input.currentVersion),
			readSignedAdvisories(source, input.advisories).pipe(
				Effect.map((items) => matchAdvisories(items, [installedRelease(input.currentVersion)])),
			),
		]),
	).then(([offered, advisories]) => ({ offered, advisories }));
}

export async function downloadVerifiedRelease(
	layout: HostLayout,
	offered: OfferedRelease,
	input: {
		readonly origin?: string;
		readonly channel: string;
		readonly keysJson: string;
		readonly currentVersion: string;
		readonly ownerRoomsDir?: string;
	},
) {
	const trustedPublicKeys = parseTrustedReleaseKeys(input.keysJson);
	const target = releaseTargetForHost();
	const verifiedManifest = await run(
		verifySignedReleaseManifest({
			manifest: offered.manifest,
			signature: offered.signature,
			trustedPublicKeys,
			expectedChannel: input.channel,
			currentVersion: input.currentVersion,
			target,
		}),
	);
	if (offered.artifactUrl !== undefined && offered.artifactUrl !== verifiedManifest.artifact.url) {
		throw new Error("Offered artifact URL does not match the signed release manifest.");
	}
	const allowedOrigin = input.origin ?? offered.origin ?? new URL(offered.feed.current).origin;
	await run(validateReleaseArtifactUrl(verifiedManifest.artifact.url, allowedOrigin));
	const bytes = await fetchBytes(verifiedManifest.artifact.url, verifiedManifest.artifact.bytes);
	const verified = await run(
		verifySignedRelease({
			manifest: offered.manifest,
			signature: offered.signature,
			trustedPublicKeys,
			expectedChannel: input.channel,
			currentVersion: input.currentVersion,
			target,
			bundleBytes: bytes,
		}),
	);
	const manifestSha256 = sha256Hex(canonicalBytes(verified.manifest));
	installReleaseBinarySync(layout, verified.manifest.version, bytes, manifestSha256);
	const active = activeReleaseSync(layout);
	const execOwnerRooms = existsSync(process.execPath)
		? join(dirname(realpathSync(process.execPath)), "owner-rooms")
		: undefined;
	stageOwnerRoomsSync(layout, verified.manifest.version, {
		explicitDir: input.ownerRoomsDir,
		fallbackDirs: [
			active ? join(layout.releasesDir, active, "owner-rooms") : undefined,
			execOwnerRooms,
		],
	});
	return {
		version: verified.manifest.version,
		manifestSha256,
		verifiedKeyId: verified.verifiedKeyId,
	};
}

interface UnitInstall {
	readonly manager: UnitManager;
	readonly unitDir: string;
	readonly files: readonly string[];
	readonly installerReceipt: SignedInstallerReceipt;
}

export function installerReceiptStatus(layout: HostLayout) {
	if (!existsSync(layout.identityJson)) return null;
	const identity = Effect.runSync(loadOrCreateHostIdentity(layout));
	const status = readInstallerReceiptSync(layout, identity);
	return status === undefined ? null : { ...status.receipt.payload, verified: status.verified };
}

const unitHome = (text: string): string | undefined =>
	/<key>HUDSON_HOME<\/key>\s*<string>([^<]*)<\/string>/u.exec(text)?.[1] ??
	/Environment="HUDSON_HOME=([^"]*)"/u.exec(text)?.[1];

const unitBelongsElsewhere = (layout: HostLayout, manager: UnitManager, path: string) => {
	if (!existsSync(path)) return undefined;
	const installed = unitHome(readFileSync(path, "utf8"));
	const name = basename(path);
	const ours = unitHome(
		renderServiceUnits(manager, layout, managedBinary(layout).link)[name] ?? "",
	);
	return installed !== undefined && installed !== ours ? installed : undefined;
};

export async function installService(
	layout: HostLayout,
	version: string,
	manager: UnitManager,
	unitDir: string | undefined,
	binary: Uint8Array,
	ownerRoomsDir?: string,
): Promise<UnitInstall> {
	const dir = unitDir ?? defaultUnitDir(manager);
	const unitName = Object.keys(renderServiceUnits(manager, layout, managedBinary(layout).link))[0];
	const other = unitName ? unitBelongsElsewhere(layout, manager, join(dir, unitName)) : undefined;
	if (other !== undefined)
		throw new Error(
			`The Hudson service in ${dir} already runs the Hudson home at ${other}. Uninstall it from that home first with HUDSON_HOME=${other} hudson service uninstall.`,
		);
	await stopDaemon(layout, "SIGTERM");
	installReleaseBinarySync(layout, version, binary);
	stageOwnerRoomsSync(layout, version, { fallbackDirs: [ownerRoomsDir] });
	const link = activateReleaseSync(layout, version);
	const environment = Object.fromEntries(
		["HUDSON_UPDATE_ORIGIN", "HUDSON_UPDATE_PUBLIC_KEYS"].flatMap((name) => {
			const value = process.env[name];
			return value ? [[name, value]] : [];
		}),
	);
	const files = stageServiceUnitFilesSync(
		dir,
		renderServiceUnits(manager, layout, link, environment),
	);
	ensurePrivateDirectorySync(layout.logsDir, { recursive: true, stopAt: layout.home });
	rotateDaemonLogsSync(layout.logsDir);
	if (manager === "launchd") bootstrapLaunchd(files[0] ?? "");
	else {
		ctl(["systemctl", "--user", "daemon-reload"]);
		ctl(["systemctl", "--user", "enable", "--now", `${SYSTEMD_SERVICE}.service`]);
	}
	const mgr = makeServiceStateManager(layout, { activeVersion: version });
	const state = await run(mgr.loadState());
	await run(
		mgr.saveState({
			...state,
			activeVersion: version,
			serviceManager: manager,
			macosMode: manager === "launchd" ? "gui" : null,
			unitPath: files[0] ?? null,
			installedBy: "cli",
		}),
	);
	const identity = await run(loadOrCreateHostIdentity(layout));
	const installerReceipt = await run(
		recordInstallerReceipt(layout, identity, { version, binary, serviceManager: manager }),
	);
	return { manager, unitDir: dir, files, installerReceipt };
}

export async function uninstallService(layout: HostLayout, version: string, purgedData = false) {
	const mgr = makeServiceStateManager(layout, { activeVersion: version });
	const state = await run(mgr.loadState());
	const manager = state.serviceManager;
	const installer = existsSync(layout.identityJson)
		? await run(
				Effect.flatMap(loadOrCreateHostIdentity(layout), (identity) =>
					recordInstallerRemoval(layout, identity, { purgedData }),
				),
			)
		: { receipt: undefined, removal: undefined };
	const receipt = installer.receipt
		? { ...installer.receipt.receipt.payload, verified: installer.receipt.verified }
		: null;
	if ((manager !== "launchd" && manager !== "systemd") || state.unitPath === null)
		return {
			manager,
			removed: [],
			installerReceipt: receipt,
			installerRemoval: installer.removal ?? null,
		};
	const unitDir = join(state.unitPath, "..");
	const names = Object.keys(renderServiceUnits(manager, layout, managedBinary(layout).link));
	if (unitBelongsElsewhere(layout, manager, state.unitPath) !== undefined) {
		await run(
			mgr.saveState({ ...state, serviceManager: "detached", macosMode: null, unitPath: null }),
		);
		return {
			manager,
			removed: [],
			installerReceipt: receipt,
			installerRemoval: installer.removal ?? null,
		};
	}
	if (manager === "launchd") ctl(["launchctl", "bootout", `${launchdDomain()}/${LAUNCHD_LABEL}`]);
	else ctl(["systemctl", "--user", "disable", "--now", `${SYSTEMD_SERVICE}.service`]);
	const removed = names.map((name) => join(unitDir, name)).filter((path) => existsSync(path));
	for (const path of removed) rmSync(path, { force: true });
	if (manager === "systemd") ctl(["systemctl", "--user", "daemon-reload"]);
	await run(
		mgr.saveState({ ...state, serviceManager: "detached", macosMode: null, unitPath: null }),
	);
	return {
		manager,
		removed,
		installerReceipt: receipt,
		installerRemoval: installer.removal ?? null,
	};
}

export async function uninstallHudson(
	layout: HostLayout,
	version: string,
	options: {
		readonly dryRun: boolean;
		readonly purge: boolean;
		readonly confirmLiveThreads: boolean;
	},
) {
	const plan = await run(uninstallHost({ layout, dryRun: true, purge: options.purge }));
	const managed = [join(layout.home, "bin"), layout.releasesDir].filter((path) => existsSync(path));
	const daemon = readDaemonRecord(layout);
	if (options.dryRun)
		return { ...plan, managedBinaries: managed, daemonRunning: daemon !== undefined };
	const stopped = await stopDaemon(layout, "SIGTERM");
	const service = await uninstallService(layout, version, options.purge);
	const binaries = removeManagedBinariesSync(layout);
	const removal = await run(
		uninstallHost({
			layout,
			dryRun: false,
			purge: options.purge,
			confirmLiveThreads: options.confirmLiveThreads,
		}),
	);
	rmSync(layout.serviceJson, { force: true });
	return { ...removal, daemonStopped: stopped, service, managedBinaries: binaries };
}
