import { Database } from "bun:sqlite";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, randomBytes, sha256 } from "@hudson/protocol/crypto";
import {
	type LauncherServiceState,
	LauncherServiceStateSchema,
	type MacMode,
	type ReleaseTarget,
	type TrialJournalEntry,
	transitionTrialJournal,
} from "@hudson/protocol/release";
import { parseReleaseVersion } from "@hudson/protocol/version";
import { LockHeldError, PrivatePathError, StoreError } from "@hudson/store/errors";
import { atomicPublishSync, ensurePrivateDirectorySync, syncDirectorySync } from "@hudson/store/fs";
import { acquireServiceLeaseSync } from "@hudson/store/lock";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "./errors.ts";
import type { HostLayout } from "./layout.ts";

const DEFAULT_TRIAL_TIMEOUT_MS = 120_000;
export const DEFAULT_DAEMON_LOG_MAX_BYTES = 10 * 1024 * 1024;

export function rotateLogIfOversizedSync(
	logPath: string,
	maxBytes = DEFAULT_DAEMON_LOG_MAX_BYTES,
): boolean {
	if (!Number.isFinite(maxBytes) || maxBytes < 0) {
		throw new HostCallError({
			code: "invalid",
			message: `Invalid daemon log max bytes: ${String(maxBytes)}`,
		});
	}
	const parentDir = dirname(logPath);
	const parentStat = lstatSync(parentDir, { throwIfNoEntry: false });
	if (parentStat !== undefined && (parentStat.isSymbolicLink() || !parentStat.isDirectory())) {
		throw new HostCallError({
			code: "invalid",
			message: `Refusing non-directory or symlink log directory: ${parentDir}`,
		});
	}
	const stat = lstatSync(logPath, { throwIfNoEntry: false });
	if (stat === undefined) return false;
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new HostCallError({
			code: "invalid",
			message: `Refusing to rotate non-regular log path: ${logPath}`,
		});
	}
	if (stat.size <= maxBytes) return false;
	const backupPath = `${logPath}.1`;
	const backupStat = lstatSync(backupPath, { throwIfNoEntry: false });
	if (backupStat !== undefined && (backupStat.isSymbolicLink() || !backupStat.isFile())) {
		throw new HostCallError({
			code: "invalid",
			message: `Refusing to overwrite non-regular backup log path: ${backupPath}`,
		});
	}
	renameSync(logPath, backupPath);
	chmodSync(backupPath, 0o600);
	return true;
}

export function rotateDaemonLogsSync(
	logsDir: string,
	maxBytes = DEFAULT_DAEMON_LOG_MAX_BYTES,
): void {
	if (!Number.isFinite(maxBytes) || maxBytes < 0) {
		throw new HostCallError({
			code: "invalid",
			message: `Invalid daemon log max bytes: ${String(maxBytes)}`,
		});
	}
	const dirStat = lstatSync(logsDir, { throwIfNoEntry: false });
	if (dirStat === undefined) return;
	if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
		throw new HostCallError({
			code: "invalid",
			message: `Refusing non-directory or symlink log directory: ${logsDir}`,
		});
	}
	rotateLogIfOversizedSync(join(logsDir, "daemon.out.log"), maxBytes);
	rotateLogIfOversizedSync(join(logsDir, "daemon.err.log"), maxBytes);
}

interface LaunchdUnitSpec {
	readonly label: string;
	readonly mode: MacMode;
	readonly binaryPath: string;
	readonly homeDir: string;
	readonly logDir: string;
	readonly args?: readonly string[];
	readonly environment?: Readonly<Record<string, string>>;
}

interface SystemdUnitSpec {
	readonly serviceName: string;
	readonly sliceName: string;
	readonly binaryPath: string;
	readonly homeDir: string;
	readonly userMode: boolean;
	readonly args?: readonly string[];
	readonly environment?: Readonly<Record<string, string>>;
}

interface RenderedSystemdUnits {
	readonly serviceUnitName: string;
	readonly serviceUnitContent: string;
	readonly sliceUnitName: string;
	readonly sliceUnitContent: string;
}

interface ServiceSwapSnapshot {
	readonly snapshotPath: string;
	readonly snapshotName: string;
	readonly snapshotSha256: string;
}

function xmlEscape(value: string): string {
	return value
		.replace(/&/gu, "&amp;")
		.replace(/</gu, "&lt;")
		.replace(/>/gu, "&gt;")
		.replace(/"/gu, "&quot;")
		.replace(/'/gu, "&apos;");
}

function fsyncFileSync(filePath: string): void {
	const fd = openSync(filePath, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function sha256FileSync(filePath: string): string {
	return hexEncode(sha256(new Uint8Array(readFileSync(filePath))));
}

export function renderLaunchdPlist(spec: LaunchdUnitSpec): string {
	const programArguments = [
		spec.binaryPath,
		...(spec.args ?? ["daemon", "run"]),
		"--home",
		spec.homeDir,
	];
	const limitLoadToSessionType =
		spec.mode === "gui" ? "Aqua" : spec.mode === "background" ? "Background" : "System";
	const envEntries = Object.entries({
		HUDSON_HOME: spec.homeDir,
		HUDSON_SERVICE_MANAGER: "launchd",
		HUDSON_MACOS_MODE: spec.mode,
		...(spec.environment ?? {}),
	})
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(
			([key, value]) =>
				`\t\t<key>${xmlEscape(key)}</key>\n\t\t<string>${xmlEscape(value)}</string>`,
		)
		.join("\n");

	const argsXml = programArguments
		.map((arg) => `\t\t<string>${xmlEscape(arg)}</string>`)
		.join("\n");

	const slash2 = "/".repeat(2);
	const plistDoctype = `<!DOCTYPE plist PUBLIC "-${slash2}Apple${slash2}DTD PLIST 1.0${slash2}EN" "http:${slash2}www.apple.com/DTDs/PropertyList-1.0.dtd">`;

	return `<?xml version="1.0" encoding="UTF-8"?>
${plistDoctype}
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${xmlEscape(spec.label)}</string>
	<key>ProgramArguments</key>
	<array>
${argsXml}
	</array>
	<key>LimitLoadToSessionType</key>
	<string>${limitLoadToSessionType}</string>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>AbandonProcessGroup</key>
	<true/>
	<key>ProcessType</key>
	<string>${spec.mode === "gui" ? "Interactive" : "Background"}</string>
	<key>StandardOutPath</key>
	<string>${xmlEscape(join(spec.logDir, "daemon.out.log"))}</string>
	<key>StandardErrorPath</key>
	<string>${xmlEscape(join(spec.logDir, "daemon.err.log"))}</string>
	<key>EnvironmentVariables</key>
	<dict>
${envEntries}
	</dict>
</dict>
</plist>
`;
}

const SYSTEMD_CONTROL_CHAR_RE = /[\0\r\n]/u;
const SYSTEMD_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const SYSTEMD_UNIT_NAME_RE = /^[A-Za-z0-9_.:-]+$/u;
const SYSTEMD_EXEC_NEEDS_QUOTE_RE = /[\s"'\\]/u;

function assertNoSystemdControlChars(label: string, value: string): void {
	if (SYSTEMD_CONTROL_CHAR_RE.test(value)) {
		throw new HostCallError({
			code: "invalid",
			message: `Systemd ${label} contains disallowed control characters`,
		});
	}
}

function assertSafeSystemdUnitName(label: string, value: string): void {
	assertNoSystemdControlChars(label, value);
	if (
		!value ||
		value === "." ||
		value === ".." ||
		value.includes("..") ||
		!SYSTEMD_UNIT_NAME_RE.test(value)
	) {
		throw new HostCallError({
			code: "invalid",
			message: `Invalid systemd ${label}: ${value}`,
		});
	}
}

function escapeSystemdValue(value: string): string {
	return value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"').replace(/%/gu, "%%");
}

function formatSystemdExecArg(part: string): string {
	assertNoSystemdControlChars("ExecStart argument", part);
	if (part.length === 0 || SYSTEMD_EXEC_NEEDS_QUOTE_RE.test(part) || part.includes("%")) {
		return `"${escapeSystemdValue(part)}"`;
	}
	return part;
}

function assertSafeReleaseVersion(version: string): string {
	if (
		!version ||
		version.includes("/") ||
		version.includes("\\") ||
		version.includes("..") ||
		version.includes("\0") ||
		parseReleaseVersion(version) === undefined
	) {
		throw new HostCallError({
			code: "invalid",
			message: `Invalid release version: ${version}`,
		});
	}
	return version;
}

export function renderSystemdUnits(spec: SystemdUnitSpec): RenderedSystemdUnits {
	assertSafeSystemdUnitName("serviceName", spec.serviceName);
	assertSafeSystemdUnitName("sliceName", spec.sliceName);
	assertNoSystemdControlChars("binaryPath", spec.binaryPath);
	assertNoSystemdControlChars("homeDir", spec.homeDir);
	const args = [spec.binaryPath, ...(spec.args ?? ["daemon", "run"]), "--home", spec.homeDir]
		.map(formatSystemdExecArg)
		.join(" ");
	const envLines = Object.entries({
		HUDSON_HOME: spec.homeDir,
		HUDSON_SERVICE_MANAGER: "systemd",
		HUDSON_RUNNERS_SLICE: spec.sliceName,
		...(spec.environment ?? {}),
	})
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([k, v]) => {
			assertNoSystemdControlChars("environment key", k);
			if (!SYSTEMD_ENV_KEY_RE.test(k)) {
				throw new HostCallError({
					code: "invalid",
					message: `Invalid systemd environment variable name: ${k}`,
				});
			}
			assertNoSystemdControlChars(`environment value for ${k}`, v);
			return `Environment="${k}=${escapeSystemdValue(v)}"`;
		})
		.join("\n");

	const wantedBy = spec.userMode ? "default.target" : "multi-user.target";
	// invariant(UJ-21): KillMode=process ensures live runner child processes survive daemon restart/swap inside hudson-runners.slice.
	const serviceUnitContent = `[Unit]
Description=Hudson Host Daemon
After=network-online.target

[Service]
Type=simple
Slice=${spec.sliceName}
ExecStart=${args}
Restart=on-failure
RestartSec=2s
KillMode=process
TimeoutStopSec=30s
${envLines}

[Install]
WantedBy=${wantedBy}
`;

	const sliceUnitContent = `[Unit]
Description=Hudson Runner Processes Slice

[Slice]
CPUAccounting=yes
MemoryAccounting=yes
TasksAccounting=yes
`;

	return {
		serviceUnitName: spec.serviceName.endsWith(".service")
			? spec.serviceName
			: `${spec.serviceName}.service`,
		serviceUnitContent,
		sliceUnitName: spec.sliceName.endsWith(".slice") ? spec.sliceName : `${spec.sliceName}.slice`,
		sliceUnitContent,
	};
}

export function stageServiceUnitFilesSync(
	targetDir: string,
	files: Readonly<Record<string, string>>,
	options?: { readonly userMode?: boolean },
): readonly string[] {
	mkdirSync(targetDir, { recursive: true });
	const mode = options?.userMode === false ? 0o644 : 0o600;
	const written: string[] = [];
	for (const [name, content] of Object.entries(files)) {
		if (
			!name ||
			name === "." ||
			name === ".." ||
			name.includes("/") ||
			name.includes("\\") ||
			SYSTEMD_CONTROL_CHAR_RE.test(name) ||
			basename(name) !== name
		) {
			throw new HostCallError({
				code: "invalid",
				message: `Invalid service unit filename: ${name}`,
			});
		}
		const fullPath = join(targetDir, name);
		const staged = join(targetDir, `.${name}.${hexEncode(randomBytes(4))}`);
		writeFileSync(staged, content, { mode });
		chmodSync(staged, mode);
		fsyncFileSync(staged);
		renameSync(staged, fullPath);
		written.push(fullPath);
	}
	syncDirectorySync(targetDir);
	return written;
}

export const LAUNCHD_LABEL = "app.hudson.host";
export const SYSTEMD_SERVICE = "hudson-host";
const SYSTEMD_SLICE = "hudson-runners";

export type UnitManager = "launchd" | "systemd";

export function defaultUnitManager(): UnitManager | undefined {
	if (process.platform === "darwin") return "launchd";
	if (process.platform === "linux") return "systemd";
	return undefined;
}

export function defaultUnitDir(manager: UnitManager): string {
	return manager === "launchd"
		? join(homedir(), "Library", "LaunchAgents")
		: join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "systemd", "user");
}

export function renderServiceUnits(
	manager: UnitManager,
	layout: HostLayout,
	binaryPath: string,
	environment: Readonly<Record<string, string>> = {},
): Readonly<Record<string, string>> {
	if (manager === "launchd")
		return {
			[`${LAUNCHD_LABEL}.plist`]: renderLaunchdPlist({
				label: LAUNCHD_LABEL,
				mode: "gui",
				binaryPath,
				homeDir: layout.home,
				logDir: layout.logsDir,
				environment,
			}),
		};
	const units = renderSystemdUnits({
		serviceName: SYSTEMD_SERVICE,
		sliceName: SYSTEMD_SLICE,
		binaryPath,
		homeDir: layout.home,
		userMode: true,
		environment,
	});
	return {
		[units.serviceUnitName]: units.serviceUnitContent,
		[units.sliceUnitName]: units.sliceUnitContent,
	};
}

interface ManagedBinary {
	readonly link: string;
	readonly release: (version: string) => string;
}

export function managedBinary(layout: HostLayout): ManagedBinary {
	return {
		link: join(layout.home, "bin", "hudson"),
		release: (version) => join(layout.releasesDir, assertSafeReleaseVersion(version), "hudson"),
	};
}

const RELEASE_MANIFEST_DIGEST = "manifest.sha256";
const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;

export function installReleaseBinarySync(
	layout: HostLayout,
	version: string,
	bytes: Uint8Array,
	manifestSha256?: string,
): string {
	const safeVersion = assertSafeReleaseVersion(version);
	const target = managedBinary(layout).release(safeVersion);
	ensurePrivateDirectorySync(dirname(target), { stopAt: layout.home });
	const staged = `${target}.${hexEncode(randomBytes(4))}`;
	writeFileSync(staged, bytes, { mode: 0o755 });
	chmodSync(staged, 0o755);
	fsyncFileSync(staged);
	renameSync(staged, target);
	const digestPath = join(dirname(target), RELEASE_MANIFEST_DIGEST);
	if (manifestSha256 !== undefined && SHA256_HEX_RE.test(manifestSha256)) {
		const stagedDigest = `${digestPath}.${hexEncode(randomBytes(4))}`;
		writeFileSync(stagedDigest, `${manifestSha256}\n`, { mode: 0o600 });
		fsyncFileSync(stagedDigest);
		renameSync(stagedDigest, digestPath);
	} else {
		rmSync(digestPath, { force: true });
	}
	syncDirectorySync(dirname(target));
	return target;
}

export function releaseManifestSha256Sync(layout: HostLayout, version: string): string | undefined {
	try {
		const digest = readFileSync(
			join(dirname(managedBinary(layout).release(version)), RELEASE_MANIFEST_DIGEST),
			"utf8",
		).trim();
		return SHA256_HEX_RE.test(digest) ? digest : undefined;
	} catch {
		return undefined;
	}
}

export function activeReleaseSync(layout: HostLayout): string | undefined {
	try {
		return basename(dirname(readlinkSync(managedBinary(layout).link)));
	} catch {
		return undefined;
	}
}

export function activateReleaseSync(layout: HostLayout, version: string): string {
	const safeVersion = assertSafeReleaseVersion(version);
	const binary = managedBinary(layout);
	const target = binary.release(safeVersion);
	if (!existsSync(target)) throw new Error(`Release ${safeVersion} is not installed at ${target}`);
	const binDir = dirname(binary.link);
	ensurePrivateDirectorySync(binDir, { stopAt: layout.home });
	const staged = join(binDir, `.hudson.${hexEncode(randomBytes(4))}`);
	symlinkSync(join("..", "releases", safeVersion, "hudson"), staged);
	// invariant(UJ-21): the launcher swaps the active binary with one rename so a crash leaves either the old or the new link, never none.
	renameSync(staged, binary.link);
	syncDirectorySync(binDir);
	return binary.link;
}

export function removeManagedBinariesSync(layout: HostLayout): readonly string[] {
	const removed = [dirname(managedBinary(layout).link), layout.releasesDir].filter((path) =>
		existsSync(path),
	);
	for (const path of removed) rmSync(path, { recursive: true, force: true });
	return removed;
}

export function releaseTargetForHost(): ReleaseTarget {
	const os = process.platform === "win32" ? "windows" : process.platform;
	return `${os}-${process.arch}` as ReleaseTarget;
}

export interface ServiceStateManagerService {
	readonly loadState: () => Effect.Effect<LauncherServiceState, HostCallError>;
	readonly saveState: (state: LauncherServiceState) => Effect.Effect<void, HostCallError>;
	readonly stageUpdate: (params: {
		readonly trialId: string;
		readonly toVersion: string;
		readonly manifestSha256: string;
		readonly requestedBy: "client" | "cli" | "hub" | "offline";
		readonly timeoutMs?: number;
	}) => Effect.Effect<LauncherServiceState, HostCallError>;
	readonly beginStopping: (trialId: string) => Effect.Effect<LauncherServiceState, HostCallError>;
	readonly createPretrialSnapshotAndStartTrial: (params: {
		readonly trialId: string;
		readonly hostDbPath?: string;
	}) => Effect.Effect<
		{ readonly state: LauncherServiceState; readonly snapshot: ServiceSwapSnapshot },
		HostCallError
	>;
	readonly markPrepared: (trialId: string) => Effect.Effect<LauncherServiceState, HostCallError>;
	readonly commitTrial: (trialId: string) => Effect.Effect<LauncherServiceState, HostCallError>;
	readonly rollbackTrial: (params: {
		readonly trialId: string;
		readonly status: string;
		readonly reason?: string;
		readonly stderrTail: string;
		readonly hostDbPath?: string;
		readonly preserveRunners?: boolean;
	}) => Effect.Effect<
		{
			readonly state: LauncherServiceState;
			readonly restoredSnapshotPath: string | null;
			readonly runnersPreserved: boolean;
		},
		HostCallError
	>;
}

export function makeServiceStateManager(
	layout: HostLayout,
	initial: {
		readonly activeVersion: string;
		readonly channel?: string;
		readonly serviceManager?: LauncherServiceState["serviceManager"];
		readonly macosMode?: MacMode | null;
		readonly unitPath?: string | null;
		readonly installedBy?: string;
	},
): ServiceStateManagerService {
	const statePath = layout.serviceJson;
	const backupsDir = join(layout.home, "backups");

	const readOrInitStateSync = (): LauncherServiceState => {
		if (existsSync(statePath)) {
			const parsed = JSON.parse(readFileSync(statePath, "utf8")) as unknown;
			return Schema.decodeUnknownSync(LauncherServiceStateSchema)(parsed);
		}
		const fresh: LauncherServiceState = {
			schemaVersion: 1,
			launcherProtocol: 1,
			channel: initial.channel ?? "stable",
			activeVersion: initial.activeVersion,
			previousVersion: null,
			serviceManager: initial.serviceManager ?? "foreground",
			macosMode: initial.macosMode ?? null,
			unitPath: initial.unitPath ?? null,
			installedBy: initial.installedBy ?? "cli",
			lingerEnabledByHudson: false,
			pending: null,
			activeCommit: null,
		};
		ensurePrivateDirectorySync(dirname(statePath), { recursive: true });
		atomicPublishSync(statePath, canonicalJson(fresh), layout.home);
		return fresh;
	};

	const saveStateSync = (state: LauncherServiceState): void => {
		const validated = Schema.decodeUnknownSync(LauncherServiceStateSchema)(state);
		ensurePrivateDirectorySync(dirname(statePath), { recursive: true });
		atomicPublishSync(statePath, canonicalJson(validated), layout.home);
	};

	const readStateEffect = (): Effect.Effect<LauncherServiceState, HostCallError> =>
		Effect.try({
			try: () => readOrInitStateSync(),
			catch: (error) =>
				new HostCallError({
					code: "invalid",
					message: `Failed reading service.json: ${error instanceof Error ? error.message : String(error)}`,
				}),
		});

	const saveStateEffect = (state: LauncherServiceState): Effect.Effect<void, HostCallError> =>
		Effect.try({
			try: () => saveStateSync(state),
			catch: (error) =>
				new HostCallError({
					code: "invalid",
					message: `Failed persisting service.json: ${error instanceof Error ? error.message : String(error)}`,
				}),
		});

	const withExclusiveDbLease = <A>(
		dbPath: string,
		use: Effect.Effect<A, HostCallError>,
	): Effect.Effect<A, HostCallError> =>
		Effect.scoped(
			Effect.gen(function* () {
				yield* Effect.acquireRelease(
					Effect.try({
						try: () => acquireServiceLeaseSync(dbPath, "exclusive"),
						catch: (error) => {
							if (error instanceof LockHeldError) {
								return new HostCallError({
									code: "busy",
									message: "Host database is still held by a running daemon.",
								});
							}
							if (error instanceof PrivatePathError) {
								return new HostCallError({
									code: "invalid",
									message: error.message,
								});
							}
							if (error instanceof StoreError) {
								return new HostCallError({
									code: "unavailable",
									message: error.message,
								});
							}
							return new HostCallError({
								code: "unavailable",
								message: error instanceof Error ? error.message : String(error),
							});
						},
					}),
					(lease) => Effect.sync(() => lease.release()),
				);
				return yield* use;
			}),
		);

	const requirePending = (
		state: LauncherServiceState,
		trialId: string,
	): Effect.Effect<TrialJournalEntry, HostCallError> => {
		if (state.pending === null) {
			return Effect.fail(
				new HostCallError({
					code: "not_found",
					message: `No pending trial found for ${trialId}`,
				}),
			);
		}
		if (state.pending.trialId !== trialId) {
			return Effect.fail(
				new HostCallError({
					code: "invalid",
					message: `Pending trial is ${state.pending.trialId}, not ${trialId}`,
				}),
			);
		}
		return Effect.succeed(state.pending);
	};

	return {
		loadState: () => readStateEffect(),

		saveState: (state) => saveStateEffect(state),

		stageUpdate: (params) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const current = yield* readStateEffect();
				if (current.pending !== null) {
					return yield* Effect.fail(
						new HostCallError({
							code: "busy",
							message: `Another trial (${current.pending.trialId}) is already pending`,
						}),
					);
				}
				const safeToVersion = yield* Effect.try({
					try: () => assertSafeReleaseVersion(params.toVersion),
					catch: (error) =>
						error instanceof HostCallError
							? error
							: new HostCallError({
									code: "invalid",
									message: `Invalid release version: ${params.toVersion}`,
								}),
				});
				const entry: TrialJournalEntry = {
					trialId: params.trialId,
					fromVersion: current.activeVersion,
					toVersion: safeToVersion,
					phase: "staged",
					requestedBy: params.requestedBy,
					startedAtMs: nowMs,
					deadlineAtMs: nowMs + (params.timeoutMs ?? DEFAULT_TRIAL_TIMEOUT_MS),
					snapshotName: `host.sqlite.pre-${safeToVersion}`,
					manifestSha256: params.manifestSha256,
					result: null,
				};
				const next: LauncherServiceState = {
					...current,
					pending: entry,
				};
				yield* saveStateEffect(next);
				return next;
			}),

		beginStopping: (trialId) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const current = yield* readStateEffect();
				const pending = yield* requirePending(current, trialId);
				const transition = transitionTrialJournal(pending, {
					_tag: "BeginStopping",
					trialId,
					nowMs,
				});
				if (transition._tag === "Rejected") {
					return yield* Effect.fail(
						new HostCallError({
							code: "invalid",
							message: transition.message,
						}),
					);
				}
				const next: LauncherServiceState = { ...current, pending: transition.entry };
				yield* saveStateEffect(next);
				return next;
			}),

		createPretrialSnapshotAndStartTrial: (params) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const current = yield* readStateEffect();
				const pending = yield* requirePending(current, params.trialId);
				const dbPath = params.hostDbPath ?? layout.hostDb;
				if (!existsSync(dbPath)) {
					return yield* Effect.fail(
						new HostCallError({
							code: "not_found",
							message: `Cannot snapshot missing host database at ${dbPath}`,
						}),
					);
				}

				const { snapshotPath, snapshotSha256, entry } = yield* withExclusiveDbLease(
					dbPath,
					Effect.try({
						try: () => {
							if (!existsSync(dbPath)) {
								throw new HostCallError({
									code: "not_found",
									message: `Cannot snapshot missing host database at ${dbPath}`,
								});
							}
							ensurePrivateDirectorySync(backupsDir, { stopAt: layout.home });
							const safeToVersion = assertSafeReleaseVersion(pending.toVersion);
							if (pending.snapshotName !== `host.sqlite.pre-${safeToVersion}`) {
								throw new HostCallError({
									code: "invalid",
									message: `Unsafe pretrial snapshot name: ${pending.snapshotName}`,
								});
							}
							const snapshotPath = join(backupsDir, pending.snapshotName);
							const tmpPath = `${snapshotPath}.tmp-${process.pid}-${nowMs}-${hexEncode(randomBytes(4))}`;
							const cleanupTmp = () => {
								for (const ext of ["", "-wal", "-shm", "-journal"] as const) {
									rmSync(`${tmpPath}${ext}`, { force: true });
								}
							};
							cleanupTmp();
							let renamed = false;
							try {
								const sourceDb = new Database(dbPath, {
									strict: true,
									readwrite: true,
									create: false,
								});
								try {
									const cp = sourceDb
										.query<{ busy: number; log: number; checkpointed: number }, []>(
											"PRAGMA wal_checkpoint(TRUNCATE)",
										)
										.get();
									if (cp?.busy !== 0) {
										throw new HostCallError({
											code: "busy",
											message: "Host database WAL checkpoint is blocked by an active handle.",
										});
									}
									const prevUmask = process.umask(0o077);
									try {
										sourceDb.query("VACUUM INTO ?").run(tmpPath);
									} finally {
										process.umask(prevUmask);
									}
								} finally {
									sourceDb.close();
								}

								const verifyDb = new Database(tmpPath, {
									strict: true,
									readonly: true,
								});
								try {
									const rows = verifyDb
										.query<{ quick_check: string }, []>("PRAGMA quick_check")
										.all();
									if (rows.length === 0 || rows.some((row) => row.quick_check !== "ok")) {
										throw new HostCallError({
											code: "invalid",
											message: `Pretrial snapshot quick_check failed: ${JSON.stringify(rows)}`,
										});
									}
								} finally {
									verifyDb.close();
								}

								for (const ext of ["-wal", "-shm", "-journal"] as const) {
									rmSync(`${tmpPath}${ext}`, { force: true });
								}
								chmodSync(tmpPath, 0o600);
								fsyncFileSync(tmpPath);
								const snapshotSha256 = sha256FileSync(tmpPath);
								const transition = transitionTrialJournal(pending, {
									_tag: "StartTrial",
									trialId: params.trialId,
									snapshotSha256,
									nowMs,
								});
								if (transition._tag === "Rejected") {
									throw new HostCallError({
										code: "invalid",
										message: transition.message,
									});
								}
								renameSync(tmpPath, snapshotPath);
								renamed = true;
								syncDirectorySync(backupsDir);
								return { snapshotPath, snapshotSha256, entry: transition.entry };
							} finally {
								if (!renamed) {
									cleanupTmp();
								}
							}
						},
						catch: (error) =>
							error instanceof HostCallError
								? error
								: new HostCallError({
										code: "invalid",
										message: `Failed creating pretrial snapshot: ${error instanceof Error ? error.message : String(error)}`,
									}),
					}),
				);

				const next: LauncherServiceState = { ...current, pending: entry };
				yield* saveStateEffect(next);
				return {
					state: next,
					snapshot: {
						snapshotPath,
						snapshotName: pending.snapshotName,
						snapshotSha256,
					},
				};
			}),

		markPrepared: (trialId) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const current = yield* readStateEffect();
				const pending = yield* requirePending(current, trialId);
				const transition = transitionTrialJournal(pending, {
					_tag: "MarkPrepared",
					trialId,
					nowMs,
				});
				if (transition._tag === "Rejected") {
					return yield* Effect.fail(
						new HostCallError({
							code: "invalid",
							message: transition.message,
						}),
					);
				}
				const next: LauncherServiceState = { ...current, pending: transition.entry };
				yield* saveStateEffect(next);
				return next;
			}),

		commitTrial: (trialId) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const current = yield* readStateEffect();
				const pending = yield* requirePending(current, trialId);
				const transition = transitionTrialJournal(pending, {
					_tag: "Commit",
					trialId,
					nowMs,
				});
				if (transition._tag === "Rejected") {
					return yield* Effect.fail(
						new HostCallError({
							code: "invalid",
							message: transition.message,
						}),
					);
				}
				const next: LauncherServiceState = {
					...current,
					previousVersion: current.activeVersion,
					activeVersion: transition.entry.toVersion,
					pending: null,
					activeCommit: transition.entry,
				};
				yield* saveStateEffect(next);
				return next;
			}),

		rollbackTrial: (params) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const current = yield* readStateEffect();
				const pending = yield* requirePending(current, params.trialId);
				const transition = transitionTrialJournal(pending, {
					_tag: "Rollback",
					trialId: params.trialId,
					status: params.status,
					...(params.reason !== undefined ? { reason: params.reason } : {}),
					stderrTail: params.stderrTail,
					nowMs,
				});
				if (transition._tag === "Rejected") {
					return yield* Effect.fail(
						new HostCallError({
							code: "invalid",
							message: transition.message,
						}),
					);
				}

				const dbPath = params.hostDbPath ?? layout.hostDb;
				let restoredSnapshotPath: string | null = null;
				if (pending.snapshotSha256 !== undefined) {
					const safeToVersion = yield* Effect.try({
						try: () => assertSafeReleaseVersion(pending.toVersion),
						catch: (error) =>
							error instanceof HostCallError
								? error
								: new HostCallError({
										code: "invalid",
										message: `Invalid release version: ${pending.toVersion}`,
									}),
					});
					if (pending.snapshotName !== `host.sqlite.pre-${safeToVersion}`) {
						return yield* Effect.fail(
							new HostCallError({
								code: "invalid",
								message: `Unsafe pretrial snapshot name: ${pending.snapshotName}`,
							}),
						);
					}
					const snapshotPath = join(backupsDir, pending.snapshotName);
					const expectedSha256 = pending.snapshotSha256;
					restoredSnapshotPath = yield* withExclusiveDbLease(
						dbPath,
						Effect.try({
							try: () => {
								if (!existsSync(snapshotPath)) {
									throw new HostCallError({
										code: "not_found",
										message: `Pretrial snapshot missing at ${snapshotPath}`,
									});
								}
								const actualSha = sha256FileSync(snapshotPath);
								if (actualSha !== expectedSha256) {
									throw new HostCallError({
										code: "invalid",
										message: `Pretrial snapshot digest mismatch: expected ${expectedSha256}, got ${actualSha}`,
									});
								}

								const stagedRestore = `${dbPath}.rollback-tmp-${process.pid}-${nowMs}-${hexEncode(randomBytes(4))}`;
								let renamed = false;
								try {
									const prevUmask = process.umask(0o077);
									try {
										copyFileSync(snapshotPath, stagedRestore);
									} finally {
										process.umask(prevUmask);
									}
									chmodSync(stagedRestore, 0o600);
									fsyncFileSync(stagedRestore);
									for (const ext of ["-wal", "-shm", "-journal"] as const) {
										const sidecar = `${dbPath}${ext}`;
										if (existsSync(sidecar)) {
											unlinkSync(sidecar);
										}
									}
									renameSync(stagedRestore, dbPath);
									renamed = true;
									fsyncFileSync(dbPath);
									syncDirectorySync(dirname(dbPath));
									return snapshotPath;
								} finally {
									if (!renamed) {
										rmSync(stagedRestore, { force: true });
									}
								}
							},
							catch: (error) =>
								error instanceof HostCallError
									? error
									: new HostCallError({
											code: "invalid",
											message: `Failed restoring pretrial snapshot: ${error instanceof Error ? error.message : String(error)}`,
										}),
						}),
					);
				}

				const next: LauncherServiceState = {
					...current,
					pending: null,
					activeCommit: transition.entry,
				};
				yield* saveStateEffect(next);
				return {
					state: next,
					restoredSnapshotPath,
					runnersPreserved: params.preserveRunners ?? true,
				};
			}),
	};
}
