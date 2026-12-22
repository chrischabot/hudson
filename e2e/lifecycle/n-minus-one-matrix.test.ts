import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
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
import { openHostStoreWorker } from "@hudson/host/store";
import {
	LauncherServiceStateSchema,
	ReleaseFeedSchema,
	ReleaseManifestSchema,
	SignedReleaseManifestEnvelopeSchema,
	TrialJournalEntrySchema,
	transitionTrialJournal,
} from "@hudson/protocol/release";
import {
	generateReleaseKeyPairEd25519,
	type SignedReleaseFiles,
	signRelease,
} from "@hudson/protocol/release-signing";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
	applySignedUpdateWithRollback,
	createInMemoryDesktopReleaseStore,
} from "../../apps/desktop/src/fuses-and-packaging.ts";

const HEALER_ENTRY = new URL("../../apps/healer/src/main.ts", import.meta.url).pathname;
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

function decodeSignedEnvelope(files: SignedReleaseFiles) {
	return Schema.decodeUnknownSync(SignedReleaseManifestEnvelopeSchema)(JSON.parse(files.manifest));
}

test("N-1 <-> N <-> N+1 Schema.StructWithRest preserves unknown future fields across ReleaseManifest, ReleaseFeed, TrialJournalEntry, and LauncherServiceState", async () => {
	const digest = "a".repeat(64);
	const manifestInput = {
		version: "1.2.0",
		channel: "stable",
		minFrom: "1.0.0",
		releasedAt: "2026-12-20T00:00:00.000Z",
		artefacts: [
			{
				target: "darwin-arm64" as const,
				url: "https://releases.hudson.example.invalid/1.2.0/hudson.tar.gz",
				sha256: digest,
				bytes: 4096,
			},
		],
		notes: "N+1 release",
		futureManifestCapability: "delta-zstd",
		futureCohortMap: { beta: 25 },
	};
	const decodedManifest = Schema.decodeUnknownSync(ReleaseManifestSchema)(manifestInput);
	expect((decodedManifest as Record<string, unknown>).futureManifestCapability).toBe("delta-zstd");
	expect((decodedManifest as Record<string, unknown>).futureCohortMap).toEqual({ beta: 25 });

	const feedInput = {
		channel: "stable",
		current: "https://releases.hudson.example.invalid/1.2.0/manifest.json",
		previous: "https://releases.hudson.example.invalid/1.1.0/manifest.json",
		rollout: { percent: 100, startedAt: "2026-12-20T00:00:00.000Z" },
		futureCdnPointer: "cdn://edge-v2",
	};
	const decodedFeed = Schema.decodeUnknownSync(ReleaseFeedSchema)(feedInput);
	expect((decodedFeed as Record<string, unknown>).futureCdnPointer).toBe("cdn://edge-v2");

	const stateInput = {
		schemaVersion: 1 as const,
		launcherProtocol: 1 as const,
		channel: "stable",
		activeVersion: "1.1.0",
		previousVersion: "1.0.0",
		serviceManager: "launchd" as const,
		macosMode: "gui" as const,
		unitPath: "/tmp/app.hudson.host.plist",
		installedBy: "installer",
		lingerEnabledByHudson: false,
		futureServiceExtension: { mode: "canary", weight: 10 },
		pending: {
			trialId: "trial_matrix_rest",
			fromVersion: "1.1.0",
			toVersion: "1.2.0",
			phase: "prepared" as const,
			requestedBy: "offline" as const,
			startedAtMs: 1_760_000_000_000,
			deadlineAtMs: 1_760_000_300_000,
			preparedAtMs: 1_760_000_010_000,
			snapshotName: "host.sqlite.pre-1.2.0",
			snapshotSha256: digest,
			manifestSha256: digest,
			result: null,
			futureRolloutStage: "soak-v2",
		},
		activeCommit: null,
	};
	const decodedState = Schema.decodeUnknownSync(LauncherServiceStateSchema)(stateInput);
	expect((decodedState as Record<string, unknown>).futureServiceExtension).toEqual({
		mode: "canary",
		weight: 10,
	});
	const decodedTrial = Schema.decodeUnknownSync(TrialJournalEntrySchema)(stateInput.pending);
	expect((decodedTrial as Record<string, unknown>).futureRolloutStage).toBe("soak-v2");

	const rolledBack = transitionTrialJournal(decodedTrial, {
		_tag: "Rollback",
		trialId: "trial_matrix_rest",
		status: "health_check_failed",
		reason: "N+1 failed canary probe",
		stderrTail: "",
		nowMs: 1_760_000_020_000,
	});
	expect(rolledBack._tag).toBe("Applied");
	if (rolledBack._tag === "Applied") {
		expect((rolledBack.entry as Record<string, unknown>).futureRolloutStage).toBe("soak-v2");
	}
});

test("Real N-1 -> N upgrade -> SIGKILL mid-swap rollback to N -> re-upgrade to N+1 preserves SQLite integrity and N+1 metadata", async () => {
	const root = makeTempRoot("hh-n-minus-one-matrix-");
	const home = join(root, "home");
	const releasesDir = join(home, "releases");
	const backupsDir = join(home, "backups");
	const binDir = join(home, "bin");
	const fakeBinDir = join(root, "fakebin");
	const managerDir = join(root, "manager");
	const unitDir = join(root, "units");
	for (const dir of [home, releasesDir, backupsDir, binDir, fakeBinDir, managerDir, unitDir]) {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	}
	chmodSync(home, 0o700);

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

	const keys = await generateReleaseKeyPairEd25519("key-matrix-1");
	const trustedKeys = [{ keyId: keys.keyId, publicKey: keys.publicKey }] as const;
	const target = "darwin-arm64" as const;

	const nMinus1Bytes = new TextEncoder().encode("hudson-binary-1.0.0");
	const nBytes = new TextEncoder().encode("hudson-binary-1.1.0");
	const nPlus1BadBytes = new TextEncoder().encode("hudson-binary-1.2.0-bad");
	const nPlus1GoodBytes = new TextEncoder().encode("hudson-binary-1.2.1-good");

	for (const [ver, bytes] of [
		["1.0.0", nMinus1Bytes],
		["1.1.0", nBytes],
		["1.2.0", nPlus1BadBytes],
		["1.2.1", nPlus1GoodBytes],
	] as const) {
		const relDir = join(releasesDir, ver);
		mkdirSync(relDir, { recursive: true });
		writeFileSync(join(relDir, "hudson"), bytes);
	}
	symlinkSync(join("..", "releases", "1.0.0", "hudson"), join(binDir, "hudson"));

	const sqlitePath = join(home, "host.sqlite");
	const initialSchemaVersion = await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const worker = yield* openHostStoreWorker({ databasePath: sqlitePath });
				const row = yield* worker.read((tx) =>
					tx.get<{ readonly version: number }>(
						"SELECT version FROM hudson_host_schema WHERE component = 'hudson.host'",
					),
				);
				return row?.version ?? 0;
			}),
		),
	);
	expect(initialSchemaVersion).toBeGreaterThanOrEqual(1);

	const goodSqliteBytes = new Uint8Array(readFileSync(sqlitePath));

	const releaseStore = createInMemoryDesktopReleaseStore({
		version: "1.0.0",
		sha256: sha256Hex(nMinus1Bytes),
		bytes: nMinus1Bytes,
		installedAtMs: 1_760_000_000_000,
	});

	const signed110 = decodeSignedEnvelope(
		await signRelease({
			origin: "https://releases.hudson.example.invalid",
			version: "1.1.0",
			minFrom: "1.0.0",
			channel: "stable",
			feedChannel: "desktop-stable",
			manifestName: "desktop-manifest.json",
			target,
			artifactName: "hudson-1.1.0.tar.gz",
			artifactBytes: nBytes,
			releasedAt: "2026-12-10T00:00:00.000Z",
			key: { keyId: keys.keyId, privateKey: keys.privateKey },
		}),
	);

	const upgradeToN = await Effect.runPromise(
		applySignedUpdateWithRollback({
			store: releaseStore,
			manifest: signed110.manifest,
			signature: signed110.signature,
			trustedPublicKeys: trustedKeys,
			expectedChannel: "stable",
			target,
			bundleBytes: nBytes,
			healthCheck: () => Effect.succeed(true),
		}),
	);
	expect(upgradeToN.outcome).toBe("applied");
	expect(upgradeToN.activeVersion).toBe("1.1.0");
	expect(upgradeToN.previousVersion).toBe("1.0.0");

	rmSync(join(binDir, "hudson"), { force: true });
	symlinkSync(join("..", "releases", "1.2.0", "hudson"), join(binDir, "hudson"));
	const pre120SnapshotName = "host.sqlite.pre-1.2.0";
	const pre120Sha = sha256Hex(goodSqliteBytes);
	writeFileSync(join(backupsDir, pre120SnapshotName), goodSqliteBytes);
	writeFileSync(sqlitePath, "CORRUPTED_MID_SWAP_SQLITE_FOR_1_2_0");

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
		activeVersion: "1.1.0",
		previousVersion: "1.0.0",
		serviceManager: process.platform === "darwin" ? "launchd" : "systemd",
		macosMode: process.platform === "darwin" ? "gui" : null,
		unitPath,
		installedBy: "installer",
		lingerEnabledByHudson: false,
		futureMatrixFlag: "keep-across-rollback",
		pending: {
			trialId: "trial_n_plus_1_crash",
			fromVersion: "1.1.0",
			toVersion: "1.2.0",
			phase: "prepared",
			requestedBy: "client",
			startedAtMs: nowMs - 5_000,
			deadlineAtMs: nowMs + 120_000,
			preparedAtMs: nowMs - 2_000,
			launcherPid: doomedLauncher.pid,
			snapshotName: pre120SnapshotName,
			snapshotSha256: pre120Sha,
			manifestSha256: sha256Hex(nPlus1BadBytes),
			result: null,
			futureTrialPayload: { canary: true },
		},
		activeCommit: null,
	};
	writeFileSync(join(home, "service.json"), JSON.stringify(serviceState));

	const healerProc = Bun.spawn([process.execPath, HEALER_ENTRY, "--home", home, "--json"], {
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
	const [healerStdout, healerStderr, healerCode] = await Promise.all([
		new Response(healerProc.stdout).text(),
		new Response(healerProc.stderr).text(),
		healerProc.exited,
	]);
	expect(healerCode, healerStderr).toBe(0);
	const healerOutcome = JSON.parse(healerStdout.trim()) as {
		readonly action: string;
		readonly activatedFromVersion?: string;
	};
	expect(healerOutcome.action).toBe("Rollback");
	expect(healerOutcome.activatedFromVersion).toBe("1.1.0");
	expect(lstatSync(join(binDir, "hudson")).isSymbolicLink()).toBe(true);
	expect(readlinkSync(join(binDir, "hudson"))).toBe(join("..", "releases", "1.1.0", "hudson"));
	expect(existsSync(sqlitePath)).toBe(true);
	expect(sha256Hex(new Uint8Array(readFileSync(sqlitePath)))).toBe(pre120Sha);

	const restoredService = JSON.parse(readFileSync(join(home, "service.json"), "utf8")) as Record<
		string,
		unknown
	>;
	const decodedRestored = Schema.decodeUnknownSync(LauncherServiceStateSchema)(restoredService);
	expect(decodedRestored.activeVersion).toBe("1.1.0");
	expect((decodedRestored as Record<string, unknown>).futureMatrixFlag).toBe(
		"keep-across-rollback",
	);

	const integrity = await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const worker = yield* openHostStoreWorker({ databasePath: sqlitePath });
				const row = yield* worker.read((tx) =>
					tx.get<{ readonly integrity_check: string }>("PRAGMA integrity_check"),
				);
				return row?.integrity_check ?? "";
			}),
		),
	);
	expect(integrity).toBe("ok");

	const signed120Fail = decodeSignedEnvelope(
		await signRelease({
			origin: "https://releases.hudson.example.invalid",
			version: "1.2.0",
			minFrom: "1.1.0",
			channel: "stable",
			feedChannel: "desktop-stable",
			manifestName: "desktop-manifest.json",
			target,
			artifactName: "hudson-1.2.0.tar.gz",
			artifactBytes: nPlus1BadBytes,
			releasedAt: "2026-12-15T00:00:00.000Z",
			key: { keyId: keys.keyId, privateKey: keys.privateKey },
		}),
	);
	const failedInMemoryUpgrade = await Effect.runPromise(
		applySignedUpdateWithRollback({
			store: releaseStore,
			manifest: signed120Fail.manifest,
			signature: signed120Fail.signature,
			trustedPublicKeys: trustedKeys,
			expectedChannel: "stable",
			target,
			bundleBytes: nPlus1BadBytes,
			healthCheck: () => Effect.succeed(false),
		}),
	);
	expect(failedInMemoryUpgrade.outcome).toBe("rolled_back");
	expect(failedInMemoryUpgrade.activeVersion).toBe("1.1.0");
	expect(failedInMemoryUpgrade.errorCode).toBe("health_check_failed");

	const signed121Good = decodeSignedEnvelope(
		await signRelease({
			origin: "https://releases.hudson.example.invalid",
			version: "1.2.1",
			minFrom: "1.1.0",
			channel: "stable",
			feedChannel: "desktop-stable",
			manifestName: "desktop-manifest.json",
			target,
			artifactName: "hudson-1.2.1.tar.gz",
			artifactBytes: nPlus1GoodBytes,
			releasedAt: "2026-12-20T00:00:00.000Z",
			key: { keyId: keys.keyId, privateKey: keys.privateKey },
		}),
	);
	const reUpgrade = await Effect.runPromise(
		applySignedUpdateWithRollback({
			store: releaseStore,
			manifest: signed121Good.manifest,
			signature: signed121Good.signature,
			trustedPublicKeys: trustedKeys,
			expectedChannel: "stable",
			target,
			bundleBytes: nPlus1GoodBytes,
			healthCheck: () => Effect.succeed(true),
		}),
	);
	expect(reUpgrade.outcome).toBe("applied");
	expect(reUpgrade.activeVersion).toBe("1.2.1");
	expect(reUpgrade.previousVersion).toBe("1.1.0");

	const signedMinFromTooHigh = decodeSignedEnvelope(
		await signRelease({
			origin: "https://releases.hudson.example.invalid",
			version: "2.0.0",
			minFrom: "1.9.0",
			channel: "stable",
			feedChannel: "desktop-stable",
			manifestName: "desktop-manifest.json",
			target,
			artifactName: "hudson-2.0.0.tar.gz",
			artifactBytes: nPlus1GoodBytes,
			releasedAt: "2026-12-21T00:00:00.000Z",
			key: { keyId: keys.keyId, privateKey: keys.privateKey },
		}),
	);
	const minFromRejected = await Effect.runPromise(
		applySignedUpdateWithRollback({
			store: releaseStore,
			manifest: signedMinFromTooHigh.manifest,
			signature: signedMinFromTooHigh.signature,
			trustedPublicKeys: trustedKeys,
			expectedChannel: "stable",
			target,
			bundleBytes: nPlus1GoodBytes,
		}),
	);
	expect(minFromRejected.outcome).toBe("rolled_back");
	expect(minFromRejected.activeVersion).toBe("1.2.1");
	expect(minFromRejected.errorCode).toBe("downgrade_rejected");

	const tamperedBytes = new TextEncoder().encode("hudson-binary-1.2.1-evil");
	const tamperedRejected = await Effect.runPromise(
		applySignedUpdateWithRollback({
			store: releaseStore,
			manifest: signed121Good.manifest,
			signature: signed121Good.signature,
			trustedPublicKeys: trustedKeys,
			expectedChannel: "stable",
			target,
			bundleBytes: tamperedBytes,
		}),
	);
	expect(tamperedRejected.outcome).toBe("rolled_back");
	expect(tamperedRejected.activeVersion).toBe("1.2.1");
	expect(tamperedRejected.errorCode).toBe("digest_mismatch");
}, 60_000);
