import { accessSync, existsSync, constants as fsConstants, readFileSync } from "node:fs";
import type { DesktopCarrier } from "@hudson/platform/desktop-ipc";
import { sha256Hex } from "@hudson/protocol/canonical";
import {
	type ReleaseTarget,
	type StandardReleaseChannel,
	type TrialJournalEntry,
	transitionTrialJournal,
} from "@hudson/protocol/release";
import {
	type TrustedEd25519ReleaseKey,
	type VerifiedRelease,
	verifySignedRelease,
} from "@hudson/protocol/release-signing";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

export const DESKTOP_V1_FUSE_VERSION = "v1" as const;

export const DESKTOP_V1_FUSES = {
	runAsNode: false,
	enableCookieEncryption: true,
	enableNodeOptionsEnvironmentVariable: false,
	enableNodeCliInspectArguments: false,
	enableEmbeddedAsarIntegrityValidation: true,
	onlyLoadAppFromAsar: true,
	loadBrowserProcessSpecificV8Snapshot: false,
	grantFileProtocolExtraPrivileges: false,
} as const;

type DesktopV1FuseMap = typeof DESKTOP_V1_FUSES;
export type DesktopV1FuseName = keyof DesktopV1FuseMap;

interface DesktopV1FuseMismatch {
	readonly fuse: DesktopV1FuseName;
	readonly expected: boolean;
	readonly observed: boolean | undefined;
}

export interface DesktopV1FuseAuditResult {
	readonly ok: boolean;
	readonly version: string;
	readonly checkedCount: number;
	readonly mismatches: readonly DesktopV1FuseMismatch[];
}

export function auditElectronV1Fuses(
	observed: Partial<Record<DesktopV1FuseName, boolean>>,
	version: string = DESKTOP_V1_FUSE_VERSION,
): DesktopV1FuseAuditResult {
	const entries = Object.entries(DESKTOP_V1_FUSES) as ReadonlyArray<
		readonly [DesktopV1FuseName, boolean]
	>;
	const mismatches: DesktopV1FuseMismatch[] = [];
	for (const [fuse, expected] of entries) {
		const actual = observed[fuse];
		if (actual !== expected) {
			mismatches.push({ fuse, expected, observed: actual });
		}
	}
	return {
		ok: version === DESKTOP_V1_FUSE_VERSION && mismatches.length === 0,
		version,
		checkedCount: entries.length,
		mismatches,
	};
}

export const DESKTOP_POSIX_HOST_TARGETS = [
	"darwin-arm64",
	"darwin-x64",
	"linux-arm64",
	"linux-x64",
] as const;

export const DESKTOP_WINDOWS_REMOTE_TARGET = "windows-x64" as const;

type DesktopTargetClassification = "posix-host-bundle" | "remote-shell";

interface DesktopPackagingTargetSpec {
	readonly target: ReleaseTarget;
	readonly classification: DesktopTargetClassification;
	readonly localHostBundled: boolean;
	readonly supportedCarriers: readonly DesktopCarrier[];
	readonly usesWebView2: boolean;
	readonly installerFormats: readonly string[];
}

export const DESKTOP_PACKAGING_TARGET_MATRIX: Readonly<
	Record<ReleaseTarget, DesktopPackagingTargetSpec>
> = {
	"darwin-arm64": {
		target: "darwin-arm64",
		classification: "posix-host-bundle",
		localHostBundled: true,
		supportedCarriers: ["unix", "ssh", "hub"],
		usesWebView2: false,
		installerFormats: ["dmg", "zip"],
	},
	"darwin-x64": {
		target: "darwin-x64",
		classification: "posix-host-bundle",
		localHostBundled: true,
		supportedCarriers: ["unix", "ssh", "hub"],
		usesWebView2: false,
		installerFormats: ["dmg", "zip"],
	},
	"linux-arm64": {
		target: "linux-arm64",
		classification: "posix-host-bundle",
		localHostBundled: true,
		supportedCarriers: ["unix", "ssh", "hub"],
		usesWebView2: false,
		installerFormats: ["AppImage", "deb", "rpm"],
	},
	"linux-x64": {
		target: "linux-x64",
		classification: "posix-host-bundle",
		localHostBundled: true,
		supportedCarriers: ["unix", "ssh", "hub"],
		usesWebView2: false,
		installerFormats: ["AppImage", "deb", "rpm"],
	},
	"windows-x64": {
		target: "windows-x64",
		classification: "remote-shell",
		localHostBundled: false,
		supportedCarriers: ["hub"],
		usesWebView2: false,
		installerFormats: ["nsis"],
	},
};

interface PackagedWasmAssetSpec {
	readonly name: "quickjs" | "photon";
	readonly path: string;
	readonly eagerLoad: false;
}

interface ResolvedPackagedDesktopHelpers {
	readonly target: ReleaseTarget;
	readonly targetSpec: DesktopPackagingTargetSpec;
	readonly resourcesDir: string;
	readonly ambientPathIgnored: true;
	readonly observedEnvPath: string;
	readonly hudsonHostBinary: string | null;
	readonly hudsonAskpass: string | null;
	readonly hudsonBrowseBinary: string | null;
	readonly mv3ExtensionDir: string | null;
	readonly mv3ExtensionManifest: string | null;
	readonly vendoredRipgrepBinary: string | null;
	readonly wasmAssets: readonly PackagedWasmAssetSpec[];
	readonly requiredFiles: readonly string[];
	readonly requiredExecutables: readonly string[];
}

function joinPosix(base: string, ...parts: readonly string[]): string {
	const cleanedBase = base.replace(/\/+$/u, "");
	const cleanedParts = parts.map((p) => p.replace(/^\/+|\/+$/gu, "")).filter((p) => p.length > 0);
	return [cleanedBase, ...cleanedParts].join("/");
}

export function resolvePackagedDesktopHelpers(options: {
	readonly resourcesDir: string;
	readonly target: ReleaseTarget;
	readonly env?: Readonly<Record<string, string | undefined>>;
}): ResolvedPackagedDesktopHelpers {
	const targetSpec = DESKTOP_PACKAGING_TARGET_MATRIX[options.target];
	const resourcesDir = options.resourcesDir.replace(/\/+$/u, "");
	const observedEnvPath = options.env?.PATH ?? "";
	const wasmAssets: readonly PackagedWasmAssetSpec[] = [
		{
			name: "quickjs",
			path: joinPosix(resourcesDir, "wasm", "quickjs.wasm"),
			eagerLoad: false,
		},
		{
			name: "photon",
			path: joinPosix(resourcesDir, "wasm", "photon.wasm"),
			eagerLoad: false,
		},
	];

	if (!targetSpec.localHostBundled) {
		return {
			target: options.target,
			targetSpec,
			resourcesDir,
			ambientPathIgnored: true,
			observedEnvPath,
			hudsonHostBinary: null,
			hudsonAskpass: null,
			hudsonBrowseBinary: null,
			mv3ExtensionDir: null,
			mv3ExtensionManifest: null,
			vendoredRipgrepBinary: null,
			wasmAssets,
			requiredFiles: wasmAssets.map((a) => a.path),
			requiredExecutables: [],
		};
	}

	const isDarwin = options.target.startsWith("darwin-");
	const hudsonHostBinary = isDarwin
		? joinPosix(resourcesDir, "host", "Hudson Host.app", "Contents", "MacOS", "hudson")
		: joinPosix(resourcesDir, "host", "hudson");
	const hudsonAskpass = isDarwin
		? joinPosix(resourcesDir, "host", "Hudson Host.app", "Contents", "MacOS", "hudson-askpass")
		: joinPosix(resourcesDir, "host", "hudson-askpass");
	const hudsonBrowseBinary = joinPosix(resourcesDir, "bin", "hudson-browse");
	const mv3ExtensionDir = joinPosix(resourcesDir, "extensions", "hudson-mv3");
	const mv3ExtensionManifest = joinPosix(mv3ExtensionDir, "manifest.json");
	const vendoredRipgrepBinary = joinPosix(resourcesDir, "bin", "rg");

	const requiredExecutables = [
		hudsonHostBinary,
		hudsonAskpass,
		hudsonBrowseBinary,
		vendoredRipgrepBinary,
	];
	const requiredFiles = [
		...requiredExecutables,
		mv3ExtensionManifest,
		...wasmAssets.map((a) => a.path),
	];

	return {
		target: options.target,
		targetSpec,
		resourcesDir,
		ambientPathIgnored: true,
		observedEnvPath,
		hudsonHostBinary,
		hudsonAskpass,
		hudsonBrowseBinary,
		mv3ExtensionDir,
		mv3ExtensionManifest,
		vendoredRipgrepBinary,
		wasmAssets,
		requiredFiles,
		requiredExecutables,
	};
}

export interface PackagedAssetProbe {
	readonly exists: (filePath: string) => boolean;
	readonly isExecutable: (filePath: string) => boolean;
	readonly readText?: (filePath: string) => string | null;
}

function createNodePackagedAssetProbe(): PackagedAssetProbe {
	return {
		exists: (filePath) => existsSync(filePath),
		isExecutable: (filePath) => {
			try {
				accessSync(filePath, fsConstants.X_OK);
				return true;
			} catch {
				return false;
			}
		},
		readText: (filePath) => {
			try {
				return readFileSync(filePath, "utf8");
			} catch {
				return null;
			}
		},
	};
}

interface InMemoryPackagedAssetEntry {
	readonly executable?: boolean;
	readonly content?: string;
}

export function createInMemoryPackagedAssetProbe(
	entries: Readonly<Record<string, InMemoryPackagedAssetEntry>>,
): PackagedAssetProbe {
	return {
		exists: (filePath) => Object.hasOwn(entries, filePath),
		isExecutable: (filePath) => entries[filePath]?.executable === true,
		readText: (filePath) => entries[filePath]?.content ?? null,
	};
}

interface OfflinePackagedLayoutIssue {
	readonly code: "missing_file" | "not_executable" | "invalid_mv3_manifest";
	readonly path: string;
	readonly message: string;
}

export interface OfflinePackagedLayoutReport {
	readonly ok: boolean;
	readonly target: ReleaseTarget;
	readonly classification: DesktopTargetClassification;
	readonly emptyPathVerified: boolean;
	readonly helpers: ResolvedPackagedDesktopHelpers;
	readonly issues: readonly OfflinePackagedLayoutIssue[];
}

export function verifyOfflinePackagedLayout(options: {
	readonly resourcesDir: string;
	readonly target: ReleaseTarget;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly probe?: PackagedAssetProbe;
}): OfflinePackagedLayoutReport {
	// invariant(G-04/G-05/G-06): resolve and verify all packaged binaries, MV3 extension, ripgrep, and WASM strictly inside resourcesDir with zero PATH dependency.
	const env = options.env ?? { PATH: "" };
	const helpers = resolvePackagedDesktopHelpers({
		resourcesDir: options.resourcesDir,
		target: options.target,
		env,
	});
	const probe = options.probe ?? createNodePackagedAssetProbe();
	const issues: OfflinePackagedLayoutIssue[] = [];

	for (const filePath of helpers.requiredFiles) {
		if (!probe.exists(filePath)) {
			issues.push({
				code: "missing_file",
				path: filePath,
				message: `Required packaged asset missing: ${filePath}`,
			});
		}
	}

	for (const execPath of helpers.requiredExecutables) {
		if (probe.exists(execPath) && !probe.isExecutable(execPath)) {
			issues.push({
				code: "not_executable",
				path: execPath,
				message: `Required packaged helper is not executable: ${execPath}`,
			});
		}
	}

	if (helpers.mv3ExtensionManifest !== null && probe.exists(helpers.mv3ExtensionManifest)) {
		const rawManifest = probe.readText?.(helpers.mv3ExtensionManifest);
		if (rawManifest !== null && rawManifest !== undefined) {
			try {
				const parsed = JSON.parse(rawManifest) as { readonly manifest_version?: unknown };
				if (parsed.manifest_version !== 3) {
					issues.push({
						code: "invalid_mv3_manifest",
						path: helpers.mv3ExtensionManifest,
						message: `MV3 browser extension manifest_version must be 3, found ${String(parsed.manifest_version)}.`,
					});
				}
			} catch {
				issues.push({
					code: "invalid_mv3_manifest",
					path: helpers.mv3ExtensionManifest,
					message: "MV3 browser extension manifest.json is not valid JSON.",
				});
			}
		}
	}

	return {
		ok: issues.length === 0,
		target: options.target,
		classification: helpers.targetSpec.classification,
		emptyPathVerified: (env.PATH ?? "") === "" && helpers.ambientPathIgnored,
		helpers,
		issues,
	};
}

type DesktopUpdateErrorCode =
	| "invalid_manifest"
	| "invalid_signature"
	| "channel_mismatch"
	| "downgrade_rejected"
	| "missing_target_artifact"
	| "digest_mismatch"
	| "size_mismatch"
	| "stage_failed"
	| "health_check_failed";

export class DesktopUpdateError extends Data.TaggedError("DesktopUpdateError")<{
	readonly code: DesktopUpdateErrorCode;
	readonly message: string;
	readonly detail?: string;
}> {}

interface VerifySignedDesktopUpdateInput {
	readonly manifest: unknown;
	readonly signature: Uint8Array | string;
	readonly trustedPublicKeys: readonly TrustedEd25519ReleaseKey[];
	readonly expectedChannel: StandardReleaseChannel;
	readonly currentVersion: string;
	readonly target: ReleaseTarget;
	readonly bundleBytes: Uint8Array;
}

export function verifySignedDesktopUpdate(
	input: VerifySignedDesktopUpdateInput,
): Effect.Effect<VerifiedRelease, DesktopUpdateError> {
	return verifySignedRelease(input).pipe(
		Effect.mapError(
			(error) =>
				new DesktopUpdateError({
					code: error.code === "invalid_feed" ? "invalid_manifest" : error.code,
					message: error.message,
					...(error.detail !== undefined ? { detail: error.detail } : {}),
				}),
		),
	);
}

interface InstalledDesktopRelease {
	readonly version: string;
	readonly sha256: string;
	readonly bytes: Uint8Array;
	readonly installedAtMs: number;
}

export interface DesktopReleaseStorePort {
	readonly getActiveRelease: () => Effect.Effect<InstalledDesktopRelease>;
	readonly stageCandidate: (
		version: string,
		bytes: Uint8Array,
	) => Effect.Effect<void, DesktopUpdateError>;
	readonly activateCandidate: (
		version: string,
		sha256: string,
		nowMs: number,
	) => Effect.Effect<InstalledDesktopRelease, DesktopUpdateError>;
	readonly rollbackCandidate: (
		failedVersion: string,
		previous: InstalledDesktopRelease,
	) => Effect.Effect<InstalledDesktopRelease>;
	readonly saveJournal: (entry: TrialJournalEntry) => Effect.Effect<void>;
	readonly getJournal: () => Effect.Effect<TrialJournalEntry | null>;
}

export function createInMemoryDesktopReleaseStore(
	initial: InstalledDesktopRelease,
): DesktopReleaseStorePort {
	let active: InstalledDesktopRelease = {
		...initial,
		bytes: new Uint8Array(initial.bytes),
	};
	const staged = new Map<string, Uint8Array>();
	let journal: TrialJournalEntry | null = null;

	return {
		getActiveRelease: () => Effect.sync(() => active),
		stageCandidate: (version, bytes) =>
			Effect.sync(() => {
				staged.set(version, new Uint8Array(bytes));
			}),
		activateCandidate: (version, sha256, nowMs) =>
			Effect.gen(function* () {
				const candidateBytes = staged.get(version);
				if (candidateBytes === undefined) {
					return yield* Effect.fail(
						new DesktopUpdateError({
							code: "stage_failed",
							message: `Candidate ${version} is not staged.`,
						}),
					);
				}
				active = {
					version,
					sha256,
					bytes: new Uint8Array(candidateBytes),
					installedAtMs: nowMs,
				};
				staged.delete(version);
				return active;
			}),
		rollbackCandidate: (failedVersion, previous) =>
			Effect.sync(() => {
				staged.delete(failedVersion);
				active = {
					...previous,
					bytes: new Uint8Array(previous.bytes),
				};
				return active;
			}),
		saveJournal: (entry) =>
			Effect.sync(() => {
				journal = entry;
			}),
		getJournal: () => Effect.sync(() => journal),
	};
}

export interface ApplySignedUpdateWithRollbackInput {
	readonly store: DesktopReleaseStorePort;
	readonly manifest: unknown;
	readonly signature: Uint8Array | string;
	readonly trustedPublicKeys: readonly TrustedEd25519ReleaseKey[];
	readonly expectedChannel: StandardReleaseChannel;
	readonly target: ReleaseTarget;
	readonly bundleBytes: Uint8Array;
	readonly trialDeadlineMs?: number;
	readonly healthCheck?: (verified: VerifiedRelease) => Effect.Effect<boolean, DesktopUpdateError>;
}

export interface DesktopUpdateApplyResult {
	readonly outcome: "applied" | "rolled_back";
	readonly activeVersion: string;
	readonly previousVersion: string;
	readonly candidateVersion: string;
	readonly verifiedKeyId?: string;
	readonly errorCode?: DesktopUpdateErrorCode;
	readonly reason?: string;
	readonly journal: TrialJournalEntry;
}

function extractCandidateVersion(manifest: unknown, fallback: string): string {
	if (
		manifest !== null &&
		typeof manifest === "object" &&
		"version" in manifest &&
		typeof (manifest as { readonly version?: unknown }).version === "string"
	) {
		return (manifest as { readonly version: string }).version;
	}
	return fallback;
}

function advanceJournalOrKeep(
	entry: TrialJournalEntry,
	event: Parameters<typeof transitionTrialJournal>[1],
): TrialJournalEntry {
	const next = transitionTrialJournal(entry, event);
	return next._tag === "Applied" ? next.entry : entry;
}

export function applySignedUpdateWithRollback(
	input: ApplySignedUpdateWithRollbackInput,
): Effect.Effect<DesktopUpdateApplyResult> {
	return Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis;
		const previous = yield* input.store.getActiveRelease();
		const candidateVersion = extractCandidateVersion(input.manifest, previous.version);
		const snapshotSha256 = sha256Hex(previous.bytes);
		const manifestSha256 = sha256Hex(JSON.stringify(input.manifest ?? {}));
		const deadlineAtMs = nowMs + (input.trialDeadlineMs ?? 60_000);
		const trialId = `trial-${previous.version}-${candidateVersion}-${nowMs}`;

		let journal: TrialJournalEntry = {
			trialId,
			fromVersion: previous.version,
			toVersion: candidateVersion,
			phase: "staged",
			requestedBy: "offline",
			startedAtMs: nowMs,
			deadlineAtMs,
			snapshotName: `host.sqlite.pre-${candidateVersion}`,
			manifestSha256,
			result: null,
		};
		yield* input.store.saveJournal(journal);

		const rollbackWithError = (
			error: DesktopUpdateError,
		): Effect.Effect<DesktopUpdateApplyResult> =>
			Effect.gen(function* () {
				const rollbackNow = yield* Clock.currentTimeMillis;
				yield* input.store.rollbackCandidate(candidateVersion, previous);
				journal = advanceJournalOrKeep(journal, {
					_tag: "Rollback",
					trialId,
					nowMs: rollbackNow,
					status: error.code,
					reason: error.message,
					stderrTail: error.detail ?? "",
				});
				yield* input.store.saveJournal(journal);
				return {
					outcome: "rolled_back" as const,
					activeVersion: previous.version,
					previousVersion: previous.version,
					candidateVersion,
					errorCode: error.code,
					reason: error.message,
					journal,
				};
			});

		const verifiedResult = yield* verifySignedDesktopUpdate({
			manifest: input.manifest,
			signature: input.signature,
			trustedPublicKeys: input.trustedPublicKeys,
			expectedChannel: input.expectedChannel,
			currentVersion: previous.version,
			target: input.target,
			bundleBytes: input.bundleBytes,
		}).pipe(Effect.result);

		if (verifiedResult._tag === "Failure") {
			return yield* rollbackWithError(verifiedResult.failure);
		}
		const verified = verifiedResult.success;

		const stageResult = yield* input.store
			.stageCandidate(verified.manifest.version, input.bundleBytes)
			.pipe(Effect.result);
		if (stageResult._tag === "Failure") {
			return yield* rollbackWithError(stageResult.failure);
		}

		const trialNow = yield* Clock.currentTimeMillis;
		journal = advanceJournalOrKeep(journal, { _tag: "BeginStopping", trialId, nowMs: trialNow });
		journal = advanceJournalOrKeep(journal, {
			_tag: "StartTrial",
			trialId,
			snapshotSha256,
			nowMs: trialNow,
		});
		yield* input.store.saveJournal(journal);

		if (input.healthCheck !== undefined) {
			const healthResult = yield* input.healthCheck(verified).pipe(Effect.result);
			if (healthResult._tag === "Failure") {
				return yield* rollbackWithError(healthResult.failure);
			}
			if (!healthResult.success) {
				return yield* rollbackWithError(
					new DesktopUpdateError({
						code: "health_check_failed",
						message: `Candidate ${verified.manifest.version} failed post-stage health check.`,
					}),
				);
			}
		}

		const preparedAtMs = yield* Clock.currentTimeMillis;
		journal = advanceJournalOrKeep(journal, { _tag: "MarkPrepared", trialId, nowMs: preparedAtMs });
		yield* input.store.saveJournal(journal);

		const activateResult = yield* input.store
			.activateCandidate(verified.manifest.version, verified.computedSha256, preparedAtMs)
			.pipe(Effect.result);
		if (activateResult._tag === "Failure") {
			return yield* rollbackWithError(activateResult.failure);
		}

		const committedAtMs = yield* Clock.currentTimeMillis;
		journal = advanceJournalOrKeep(journal, { _tag: "Commit", trialId, nowMs: committedAtMs });
		yield* input.store.saveJournal(journal);

		return {
			outcome: "applied" as const,
			activeVersion: activateResult.success.version,
			previousVersion: previous.version,
			candidateVersion: verified.manifest.version,
			verifiedKeyId: verified.verifiedKeyId,
			journal,
		};
	});
}

const DESKTOP_INSTALLER_FORMATS: Readonly<Record<ReleaseTarget, readonly string[]>> = {
	"darwin-arm64": ["dmg", "pkg", "zip"],
	"darwin-x64": ["dmg", "pkg", "zip"],
	"linux-arm64": ["deb", "rpm", "AppImage", "systemd"],
	"linux-x64": ["deb", "rpm", "AppImage", "systemd"],
	"windows-x64": ["msi", "nsis"],
};

export interface DesktopInstallerPlan {
	readonly target: ReleaseTarget;
	readonly version: string;
	readonly channel: StandardReleaseChannel;
	readonly bundleId: string;
	readonly formats: readonly string[];
	readonly fuseAudit: DesktopV1FuseAuditResult;
	readonly signingMode: "apple-developer-id" | "authenticode" | "gpg-package";
	readonly requiresNotarization: boolean;
	readonly localHostBundled: boolean;
	readonly artifacts: readonly string[];
}

export function createDesktopInstallerPlan(options: {
	readonly target: ReleaseTarget;
	readonly version: string;
	readonly channel?: StandardReleaseChannel;
	readonly bundleId?: string;
}): DesktopInstallerPlan {
	const channel = options.channel ?? "stable";
	const bundleId = options.bundleId ?? "app.hudson.desktop";
	const formats = DESKTOP_INSTALLER_FORMATS[options.target];
	const targetSpec = DESKTOP_PACKAGING_TARGET_MATRIX[options.target];
	const fuseAudit = auditElectronV1Fuses(DESKTOP_V1_FUSES, DESKTOP_V1_FUSE_VERSION);
	const isMac = options.target.startsWith("darwin-");
	const isWin = options.target.startsWith("windows-");
	const artifacts = formats.map((fmt) => {
		if (fmt === "systemd") return `hudson-${options.version}-${options.target}-systemd.tar.gz`;
		if (fmt === "nsis") return `Hudson-Setup-${options.version}-${options.target}.exe`;
		return `Hudson-${options.version}-${options.target}.${fmt}`;
	});
	return {
		target: options.target,
		version: options.version,
		channel,
		bundleId,
		formats,
		fuseAudit,
		signingMode: isMac ? "apple-developer-id" : isWin ? "authenticode" : "gpg-package",
		requiresNotarization: isMac,
		localHostBundled: targetSpec.localHostBundled,
		artifacts,
	};
}
