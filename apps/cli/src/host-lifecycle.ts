import { spawn } from "node:child_process";
import {
	chmodSync,
	closeSync,
	constants,
	cpSync,
	existsSync,
	fchmodSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { loadOrCreateHostIdentity } from "@hudson/host/identity";
import type { HostLayout } from "@hudson/host/layout";
import * as rel from "@hudson/host/releases";
import * as rem from "@hudson/host/removal";
import * as svc from "@hudson/host/service";
import { canonicalBytes, sha256Hex } from "@hudson/protocol/canonical";
import type { LauncherServiceState } from "@hudson/protocol/release";
import * as sig from "@hudson/protocol/release-signing";
import { armExitWatchSync } from "@hudson/store/exit-watch";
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
	const managed = svc.managedBinary(layout).link;
	if (existsSync(managed)) return [managed];
	return Bun.main.includes("$bunfs") ? [process.execPath] : [process.execPath, Bun.main];
};
function ctl(argv: readonly string[]): void {
	const result = Bun.spawnSync([...argv], { stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0)
		throw new Error(`${argv.join(" ")} failed: ${result.stderr.toString().trim()}`);
}
const launchdDomain = () => `gui/${process.getuid?.() ?? 0}`;
const ctlBestEffort = (argv: readonly string[]): number =>
	Bun.spawnSync([...argv], { stdout: "pipe", stderr: "pipe" }).exitCode ?? 1;
function bootstrapLaunchd(plist: string): void {
	const domain = launchdDomain();
	const bootstrap = ["launchctl", "bootstrap", domain, plist];
	const first = Bun.spawnSync(bootstrap, { stdout: "pipe", stderr: "pipe" });
	if (first.exitCode === 0) return;
	if (ctlBestEffort(["launchctl", "bootout", `${domain}/${svc.LAUNCHD_LABEL}`]) !== 0)
		throw new Error(`${bootstrap.join(" ")} failed: ${first.stderr.toString().trim()}`);
	ctl(bootstrap);
}
function stopManagedServiceForTrial(state: LauncherServiceState): void {
	if (state.unitPath === null) return;
	if (state.serviceManager === "launchd")
		ctlBestEffort(["launchctl", "bootout", `${launchdDomain()}/${svc.LAUNCHD_LABEL}`]);
	else if (state.serviceManager === "systemd")
		ctlBestEffort(["systemctl", "--user", "stop", `${svc.SYSTEMD_SERVICE}.service`]);
}
export function startDaemon(
	layout: HostLayout,
	state: LauncherServiceState,
	restart = false,
): StartedDaemon {
	ensurePrivateDirectorySync(layout.logsDir, { recursive: true, stopAt: layout.home });
	svc.rotateDaemonLogsSync(layout.logsDir);
	if (state.serviceManager === "launchd") {
		const kickstart = [
			"launchctl",
			"kickstart",
			...(restart ? ["-k"] : []),
			`${launchdDomain()}/${svc.LAUNCHD_LABEL}`,
		];
		const result = Bun.spawnSync(kickstart, { stdout: "pipe", stderr: "pipe" });
		if (result.exitCode !== 0) {
			if (state.unitPath !== null && existsSync(state.unitPath)) bootstrapLaunchd(state.unitPath);
			else throw new Error(`${kickstart.join(" ")} failed: ${result.stderr.toString().trim()}`);
		}
		return { exited: new Promise(() => {}) };
	}
	if (state.serviceManager === "systemd") {
		ctl(["systemctl", "--user", restart ? "restart" : "start", `${svc.SYSTEMD_SERVICE}.service`]);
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
		const exited = new Promise<number | null>((r) => {
			child.once("exit", (c) => r(c ?? -1));
			child.once("error", () => r(-1));
		});
		child.unref();
		return { ...(child.pid !== undefined ? { pid: child.pid } : {}), exited };
	} finally {
		closeSync(out);
		if (err !== undefined) closeSync(err);
	}
}

async function pollUntil<T>(
	started: StartedDaemon,
	timeoutMs: number,
	check: () => Promise<T | undefined>,
	timeoutMessage: string,
): Promise<T | string> {
	let exitCode: number | null | undefined;
	void started.exited.then((code) => {
		exitCode = code;
	});
	const deadline = performance.now() + timeoutMs;
	while (performance.now() < deadline) {
		const hit = await check();
		if (hit !== undefined) return hit;
		if (exitCode !== undefined)
			return `the daemon exited with code ${exitCode} before it was ready`;
		await Bun.sleep(100);
	}
	return timeoutMessage;
}

export const waitForDaemon = (
	layout: HostLayout,
	started: StartedDaemon,
	version: string,
	timeoutMs: number,
) =>
	pollUntil(
		started,
		timeoutMs,
		() =>
			answering(layout, { version, ...(started.pid !== undefined ? { pid: started.pid } : {}) }),
		`the daemon did not report version ${version} within ${timeoutMs} ms`,
	);

const waitForPrepared = (
	layout: HostLayout,
	started: StartedDaemon,
	version: string,
	trialId: string,
	timeoutMs: number,
) =>
	pollUntil(
		started,
		timeoutMs,
		async () => {
			const record = readDaemonRecord(layout);
			return record?.version === version &&
				record.trial?.trialId === trialId &&
				(started.pid === undefined || record.pid === started.pid) &&
				alive(record.pid)
				? record
				: undefined;
		},
		`the daemon did not prepare trial ${trialId} within ${timeoutMs} ms`,
	);

export async function stopDaemon(
	layout: HostLayout,
	signal: "SIGTERM" | "SIGUSR2",
): Promise<boolean> {
	const record = readDaemonRecord(layout);
	if (record === undefined) {
		rmSync(layout.daemonJson, { force: true });
		return false;
	}
	const watch = armExitWatchSync(record);
	if (watch.status === "already_exited") {
		rmSync(layout.daemonJson, { force: true });
		return false;
	}
	try {
		if (!signalIfAlive(record.pid, signal)) {
			rmSync(layout.daemonJson, { force: true });
			return false;
		}
		if ((await watch.waitPromise(30_000)) === "timeout") {
			signalIfAlive(record.pid, "SIGKILL");
			if ((await watch.waitPromise(10_000)) === "timeout") {
				throw new Error(`Daemon process ${record.pid} did not exit within 10000 ms after SIGKILL.`);
			}
		}
		rmSync(layout.daemonJson, { force: true });
		return true;
	} finally {
		watch.close();
	}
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

async function rollbackAndRestartTrial(
	layout: HostLayout,
	mgr: ReturnType<typeof svc.makeServiceStateManager>,
	state: LauncherServiceState,
	fromVersion: string,
	timeoutMs: number,
	input: {
		readonly trialId: string;
		readonly status: "candidate_failed" | "launcher_interrupted";
		readonly reason: string;
		readonly stderrTail: string;
	},
) {
	await stopDaemon(layout, "SIGTERM");
	stopManagedServiceForTrial(state);
	// invariant(specs/tla/release activateBeforeRollback): switch the release back before journaling the rollback so every crash point leaves a pending trial for recovery.
	const restorable = existsSync(svc.managedBinary(layout).release(fromVersion));
	if (restorable) svc.activateReleaseSync(layout, fromVersion);
	const rolledBack = await run(mgr.rollbackTrial(input));
	// invariant(specs/tla/release recoverRestarts): recovery booted the service out, so it must start the restored release again or the host stays down.
	const previous = restorable
		? await waitForDaemon(layout, startDaemon(layout, state, true), fromVersion, timeoutMs)
		: `Release ${fromVersion} is not installed.`;
	return { rolledBack, previous };
}

export async function runTrial(
	layout: HostLayout,
	version: string,
	toVersion: string,
	manifestSha256: string,
	timeoutMs: number,
): Promise<TrialOutcome> {
	const mgr = svc.makeServiceStateManager(layout, { activeVersion: version });
	const state = await run(mgr.loadState());
	const fromVersion = svc.activeReleaseSync(layout) ?? state.activeVersion;
	const trialId = `trial-${fromVersion}-${toVersion}-${await now()}`;
	const staged = await run(
		mgr.stageUpdate({ trialId, toVersion, manifestSha256, requestedBy: "cli", timeoutMs }),
	);
	let launcherIdent: { readonly bootId: string; readonly processStart: string } | undefined;
	try {
		launcherIdent = readProcessIdentitySync(process.pid);
	} catch {}
	await run(
		mgr.saveState({
			...staged,
			pending: staged.pending
				? {
						...staged.pending,
						launcherPid: process.pid,
						...(launcherIdent
							? {
									launcherBootId: launcherIdent.bootId,
									launcherProcessStart: launcherIdent.processStart,
								}
							: {}),
					}
				: null,
		}),
	);
	await run(mgr.beginStopping(trialId));
	// invariant(UJ-21): SIGUSR2 asks the old daemon for a swap shutdown, which detaches live runners instead of stopping them.
	await stopDaemon(layout, "SIGUSR2");
	stopManagedServiceForTrial(state);
	await run(mgr.createPretrialSnapshotAndStartTrial({ trialId }));
	svc.activateReleaseSync(layout, toVersion);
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
		if (
			!(await Promise.race([
				candidate.exited.then(() => true),
				Bun.sleep(10_000).then(() => false),
			]))
		)
			throw new Error(
				`Candidate daemon ${candidate.pid} did not exit within 10000 ms after SIGKILL.`,
			);
	}
	const { rolledBack, previous } = await rollbackAndRestartTrial(
		layout,
		mgr,
		state,
		fromVersion,
		timeoutMs,
		{
			trialId,
			status: "candidate_failed",
			reason: ready,
			stderrTail: tail(join(layout.logsDir, "daemon.err.log")),
		},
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
	const mgr = svc.makeServiceStateManager(layout, { activeVersion: version });
	const state = await run(mgr.loadState());
	if (state.pending === null) return undefined;
	const { trialId, fromVersion } = state.pending;
	const { rolledBack, previous } = await rollbackAndRestartTrial(
		layout,
		mgr,
		state,
		fromVersion,
		timeoutMs,
		{
			trialId,
			status: "launcher_interrupted",
			reason: "The launcher stopped before the trial finished.",
			stderrTail: "",
		},
	);
	return {
		trialId,
		restoredSnapshot: rolledBack.restoredSnapshotPath,
		...(typeof previous === "string" ? { restartFailed: previous } : {}),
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
	const dst = join(layout.releasesDir, version, "owner-rooms");
	const dirs =
		options.explicitDir !== undefined ? [options.explicitDir] : (options.fallbackDirs ?? []);
	for (const candidate of dirs) {
		if (candidate === undefined || (!options.explicitDir && !existsSync(candidate))) continue;
		if (!existsSync(candidate) || !hasOwnerRoomAssetsSync(candidate))
			throw new Error(`Owner rooms directory ${candidate} is missing room-assets.json.`);
		if (resolve(candidate) !== resolve(dst))
			cpSync(realpathSync(candidate), dst, { recursive: true, force: true });
		return true;
	}
	return false;
}

const fetchBytes = async (url: string, maxBytes: number) => {
	const response = await fetch(url, { redirect: "error" });
	if ((response.status >= 300 && response.status < 400) || !response.ok) {
		await response.body?.cancel().catch(() => {});
		throw new Error(
			`${url} returned ${response.status >= 300 && response.status < 400 ? "redirect " : ""}HTTP ${response.status}`,
		);
	}
	return rel.readResponseBytesCapped(response, url, maxBytes);
};

export async function checkForRelease(input: {
	readonly origin: string;
	readonly channel: string;
	readonly keysJson: string;
	readonly currentVersion: string;
	readonly advisories?: rel.ReadSignedAdvisoriesOptions;
}) {
	const source = {
		origin: input.origin,
		channel: input.channel,
		keys: sig.parseTrustedReleaseKeys(input.keysJson),
	};
	const [offered, advisories] = await run(
		Effect.all([
			rel.checkSignedRelease(source, input.currentVersion),
			rel
				.readSignedAdvisories(source, input.advisories)
				.pipe(
					Effect.map((items) =>
						sig.matchAdvisories(items, [rel.installedRelease(input.currentVersion)]),
					),
				),
		]),
	);
	return { offered, advisories };
}

export async function downloadVerifiedRelease(
	layout: HostLayout,
	offered: rel.OfferedRelease,
	input: {
		readonly origin?: string;
		readonly channel: string;
		readonly keysJson: string;
		readonly currentVersion: string;
		readonly ownerRoomsDir?: string;
	},
) {
	const trustedPublicKeys = sig.parseTrustedReleaseKeys(input.keysJson);
	const target = svc.releaseTargetForHost();
	const verifiedManifest = await run(
		sig.verifySignedReleaseManifest({
			manifest: offered.manifest,
			signature: offered.signature,
			trustedPublicKeys,
			expectedChannel: input.channel,
			currentVersion: input.currentVersion,
			target,
		}),
	);
	if (offered.artifactUrl !== undefined && offered.artifactUrl !== verifiedManifest.artifact.url)
		throw new Error("Offered artifact URL does not match the signed release manifest.");
	const allowedOrigin = input.origin ?? offered.origin ?? new URL(offered.feed.current).origin;
	await run(sig.validateReleaseArtifactUrl(verifiedManifest.artifact.url, allowedOrigin));
	const bytes = await fetchBytes(verifiedManifest.artifact.url, verifiedManifest.artifact.bytes);
	const verified = await run(
		sig.verifySignedRelease({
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
	svc.installReleaseBinarySync(layout, verified.manifest.version, bytes, manifestSha256);
	const active = svc.activeReleaseSync(layout);
	const execOwnerRooms = existsSync(process.execPath)
		? join(dirname(realpathSync(process.execPath)), "owner-rooms")
		: undefined;
	stageOwnerRoomsSync(layout, verified.manifest.version, {
		fallbackDirs: [
			active ? join(layout.releasesDir, active, "owner-rooms") : undefined,
			execOwnerRooms,
		],
		explicitDir: input.ownerRoomsDir,
	});
	return {
		version: verified.manifest.version,
		manifestSha256,
		verifiedKeyId: verified.verifiedKeyId,
	};
}

interface UnitInstall {
	readonly manager: svc.UnitManager;
	readonly unitDir: string;
	readonly files: readonly string[];
	readonly installerReceipt: rem.SignedInstallerReceipt;
}

export function installerReceiptStatus(layout: HostLayout) {
	if (!existsSync(layout.identityJson)) return null;
	const identity = Effect.runSync(loadOrCreateHostIdentity(layout));
	const status = rem.readInstallerReceiptSync(layout, identity);
	return status === undefined ? null : { ...status.receipt.payload, verified: status.verified };
}

const unitHome = (text: string): string | undefined =>
	/<key>HUDSON_HOME<\/key>\s*<string>([^<]*)<\/string>/u.exec(text)?.[1] ??
	/Environment="HUDSON_HOME=([^"]*)"/u.exec(text)?.[1];

const unitBelongsElsewhere = (layout: HostLayout, manager: svc.UnitManager, path: string) => {
	if (!existsSync(path)) return undefined;
	const installed = unitHome(readFileSync(path, "utf8"));
	const ours = unitHome(
		svc.renderServiceUnits(manager, layout, svc.managedBinary(layout).link)[basename(path)] ?? "",
	);
	return installed !== undefined && installed !== ours ? installed : undefined;
};

const HEALER_LAUNCHD = "app.hudson.healer";
const HEALER_SYSTEMD = "hudson-healer";

function fnv1aSecond(key: string): number {
	let h = 0xcbf29ce484222325n;
	for (const b of new TextEncoder().encode(key))
		h = BigInt.asUintN(64, (h ^ BigInt(b)) * 0x100000001b3n);
	return Number(h % 3600n);
}

export function renderHealerUnits(
	manager: svc.UnitManager,
	layout: HostLayout,
	healerPath: string,
): Readonly<Record<string, string>> {
	if (manager === "launchd") {
		const slash2 = "/".repeat(2);
		const xml = (v: string) =>
			v
				.replace(/&/gu, "&amp;")
				.replace(/</gu, "&lt;")
				.replace(/>/gu, "&gt;")
				.replace(/"/gu, "&quot;")
				.replace(/'/gu, "&apos;");
		return {
			[`${HEALER_LAUNCHD}.plist`]: `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-${slash2}Apple${slash2}DTD PLIST 1.0${slash2}EN" "http:${slash2}www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n\t<key>Label</key><string>${HEALER_LAUNCHD}</string>\n\t<key>ProgramArguments</key><array><string>${xml(healerPath)}</string><string>--home</string><string>${xml(layout.home)}</string></array>\n\t<key>LimitLoadToSessionType</key><string>Aqua</string>\n\t<key>RunAtLoad</key><true/>\n\t<key>StartInterval</key><integer>3600</integer>\n\t<key>StandardOutPath</key><string>${xml(join(layout.logsDir, "healer.out.log"))}</string>\n\t<key>StandardErrorPath</key><string>${xml(join(layout.logsDir, "healer.err.log"))}</string>\n\t<key>EnvironmentVariables</key><dict><key>HUDSON_HOME</key><string>${xml(layout.home)}</string></dict>\n</dict>\n</plist>\n`,
		};
	}
	const escSystemd = (v: string) =>
		v.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"').replace(/%/gu, "%%");
	const sec = fnv1aSecond(`${hostname()}\n${layout.home}`);
	const mm = String(Math.floor(sec / 60)).padStart(2, "0");
	const ss = String(sec % 60).padStart(2, "0");
	return {
		[`${HEALER_SYSTEMD}.service`]: `[Unit]\nDescription=Hudson Self-Healer\n\n[Service]\nType=oneshot\nExecStart="${escSystemd(healerPath)}" --home "${escSystemd(layout.home)}"\nEnvironment="HUDSON_HOME=${escSystemd(layout.home)}"\n`,
		[`${HEALER_SYSTEMD}.timer`]: `[Unit]\nDescription=Hudson Self-Healer Timer\n\n[Timer]\nOnCalendar=*:${mm}:${ss}\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n`,
	};
}

function installHealerUnits(
	manager: svc.UnitManager,
	layout: HostLayout,
	version: string,
	link: string,
	dir: string,
	ownerRoomsDir?: string,
): void {
	const healerSrc = [
		join(dirname(realpathSync(process.execPath)), "hudson-healer"),
		...(ownerRoomsDir ? [join(dirname(ownerRoomsDir), "hudson-healer")] : []),
	].find(existsSync);
	if (healerSrc === undefined) return;
	const healerDst = join(layout.releasesDir, version, "hudson-healer");
	cpSync(healerSrc, healerDst, { force: true });
	chmodSync(healerDst, 0o755);
	const healerLink = join(dirname(link), "hudson-healer");
	symlinkSync(join("..", "releases", version, "hudson-healer"), `${healerLink}.tmp`);
	renameSync(`${healerLink}.tmp`, healerLink);
	const hFiles = svc.stageServiceUnitFilesSync(dir, renderHealerUnits(manager, layout, healerLink));
	if (manager === "launchd") {
		ctlBestEffort(["launchctl", "bootout", `${launchdDomain()}/${HEALER_LAUNCHD}`]);
		ctl(["launchctl", "bootstrap", launchdDomain(), hFiles[0] ?? ""]);
	} else {
		ctl(["systemctl", "--user", "daemon-reload"]);
		ctl(["systemctl", "--user", "enable", "--now", `${HEALER_SYSTEMD}.timer`]);
	}
}

export async function installService(
	layout: HostLayout,
	version: string,
	manager: svc.UnitManager,
	unitDir: string | undefined,
	binary: Uint8Array,
	ownerRoomsDir?: string,
): Promise<UnitInstall> {
	const dir = unitDir ?? svc.defaultUnitDir(manager);
	const unitName = Object.keys(
		svc.renderServiceUnits(manager, layout, svc.managedBinary(layout).link),
	)[0];
	const other = unitName ? unitBelongsElsewhere(layout, manager, join(dir, unitName)) : undefined;
	if (other !== undefined)
		throw new Error(
			`The Hudson service in ${dir} already runs the Hudson home at ${other}. Uninstall it from that home first with HUDSON_HOME=${other} hudson service uninstall.`,
		);
	await stopDaemon(layout, "SIGTERM");
	svc.installReleaseBinarySync(layout, version, binary);
	stageOwnerRoomsSync(layout, version, { fallbackDirs: [ownerRoomsDir] });
	const link = svc.activateReleaseSync(layout, version);
	const env = Object.fromEntries(
		["HUDSON_UPDATE_ORIGIN", "HUDSON_UPDATE_PUBLIC_KEYS"].flatMap((n) =>
			process.env[n] ? [[n, process.env[n]]] : [],
		),
	);
	const files = svc.stageServiceUnitFilesSync(
		dir,
		svc.renderServiceUnits(manager, layout, link, env),
	);
	ensurePrivateDirectorySync(layout.logsDir, { recursive: true, stopAt: layout.home });
	svc.rotateDaemonLogsSync(layout.logsDir);
	if (manager === "launchd") bootstrapLaunchd(files[0] ?? "");
	else {
		ctl(["systemctl", "--user", "daemon-reload"]);
		ctl(["systemctl", "--user", "enable", "--now", `${svc.SYSTEMD_SERVICE}.service`]);
	}
	installHealerUnits(manager, layout, version, link, dir, ownerRoomsDir);
	const mgr = svc.makeServiceStateManager(layout, { activeVersion: version });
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
		rem.recordInstallerReceipt(layout, identity, { version, binary, serviceManager: manager }),
	);
	return { manager, unitDir: dir, files, installerReceipt };
}

export async function uninstallService(layout: HostLayout, version: string, purgedData = false) {
	const mgr = svc.makeServiceStateManager(layout, { activeVersion: version });
	const state = await run(mgr.loadState());
	const manager = state.serviceManager;
	const installer = existsSync(layout.identityJson)
		? await run(
				Effect.flatMap(loadOrCreateHostIdentity(layout), (id) =>
					rem.recordInstallerRemoval(layout, id, { purgedData }),
				),
			)
		: { receipt: undefined, removal: undefined };
	const receipt = installer.receipt
		? { ...installer.receipt.receipt.payload, verified: installer.receipt.verified }
		: null;
	const done = (removed: string[] = []) => ({
		manager,
		removed,
		installerReceipt: receipt,
		installerRemoval: installer.removal ?? null,
	});
	if ((manager !== "launchd" && manager !== "systemd") || state.unitPath === null) return done();
	const unitDir = join(state.unitPath, "..");
	const saveDetached = () =>
		run(mgr.saveState({ ...state, serviceManager: "detached", macosMode: null, unitPath: null }));
	if (unitBelongsElsewhere(layout, manager, state.unitPath) !== undefined) {
		await saveDetached();
		return done();
	}
	ctl(
		manager === "launchd"
			? ["launchctl", "bootout", `${launchdDomain()}/${svc.LAUNCHD_LABEL}`]
			: ["systemctl", "--user", "disable", "--now", `${svc.SYSTEMD_SERVICE}.service`],
	);
	const healerUnits = Object.keys(
		renderHealerUnits(
			manager,
			layout,
			join(dirname(svc.managedBinary(layout).link), "hudson-healer"),
		),
	)
		.map((n) => join(unitDir, n))
		.filter(existsSync);
	if (healerUnits.length > 0) {
		ctlBestEffort(
			manager === "launchd"
				? ["launchctl", "bootout", `${launchdDomain()}/${HEALER_LAUNCHD}`]
				: ["systemctl", "--user", "disable", "--now", `${HEALER_SYSTEMD}.timer`],
		);
		for (const p of healerUnits) rmSync(p, { force: true });
	}
	const removed = Object.keys(
		svc.renderServiceUnits(manager, layout, svc.managedBinary(layout).link),
	)
		.map((name) => join(unitDir, name))
		.filter(existsSync);
	for (const path of removed) rmSync(path, { force: true });
	if (manager === "systemd") ctl(["systemctl", "--user", "daemon-reload"]);
	await saveDetached();
	return done(removed);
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
	const plan = await run(rem.uninstallHost({ layout, dryRun: true, purge: options.purge }));
	const managed = [join(layout.home, "bin"), layout.releasesDir].filter(existsSync);
	const daemon = readDaemonRecord(layout);
	if (options.dryRun)
		return { ...plan, managedBinaries: managed, daemonRunning: daemon !== undefined };
	const stopped = await stopDaemon(layout, "SIGTERM");
	const service = await uninstallService(layout, version, options.purge);
	const binaries = svc.removeManagedBinariesSync(layout);
	const removal = await run(rem.uninstallHost({ layout, ...options, dryRun: false }));
	rmSync(layout.serviceJson, { force: true });
	return { ...removal, daemonStopped: stopped, service, managedBinaries: binaries };
}
