import { afterAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { constantTimeEqual } from "@hudson/protocol/crypto";
import { sspMethodNames } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import {
	buildSite,
	CLI_COMMANDS,
	CLI_SWITCHES,
	CONFIG_VARIABLES,
	checkSiteLinks,
	computeSha256Hex,
	formatSha256Sums,
	generateReleaseSigningKeyPair,
	INTERACTIVE_CLI_COMMANDS,
	listExistingFilesRelative,
	parseSha256Sums,
	parseSiteBuildCliArgs,
	runPythonLinkChecker,
	type SiteReleasesManifest,
	signReleaseBytes,
	sspMethodAnchor,
	verifyReleaseBytes,
	verifySha256Hex,
	WINDOWS_REMOTE_SHELL_NOTE,
} from "../src/index.ts";

const FIXED_TIME_MS = Date.UTC(2026, 11, 3, 8, 0, 0);
const tempRoots: string[] = [];

function makeFixedClockLayer(fixedMs: number): Layer.Layer<TestClock.TestClock> {
	return Layer.effectDiscard(TestClock.setTime(fixedMs)).pipe(
		Layer.provideMerge(TestClock.layer()),
	);
}

async function createTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempRoots.push(dir);
	return dir;
}

async function snapshotDirectoryBytes(dir: string): Promise<ReadonlyMap<string, Uint8Array>> {
	const files = await listExistingFilesRelative(dir);
	const snapshot = new Map<string, Uint8Array>();
	for (const file of files) {
		const content = await readFile(join(dir, file));
		snapshot.set(file, new Uint8Array(content));
	}
	return snapshot;
}

function expectSnapshotsByteEqual(
	left: ReadonlyMap<string, Uint8Array>,
	right: ReadonlyMap<string, Uint8Array>,
): void {
	expect([...left.keys()].sort()).toEqual([...right.keys()].sort());
	for (const [path, leftBytes] of left) {
		const rightBytes = right.get(path);
		expect(rightBytes).toBeDefined();
		if (rightBytes) {
			expect(constantTimeEqual(leftBytes, rightBytes)).toBe(true);
		}
	}
}

async function listStageLeftovers(parentDir: string): Promise<readonly string[]> {
	const entries = await readdir(parentDir);
	return entries.filter(
		(name) => name.startsWith(".site-build-") || name.startsWith(".site-swap-"),
	);
}

function makeSyntheticArtifacts(version: string) {
	const enc = new TextEncoder();
	return [
		{
			filename: `hudson-${version}-darwin-arm64.tar.gz`,
			target: "darwin-arm64" as const,
			bytes: enc.encode(`synthetic-archive:${version}:darwin-arm64`),
		},
		{
			filename: `hudson-${version}-darwin-x64.tar.gz`,
			target: "darwin-x64" as const,
			bytes: enc.encode(`synthetic-archive:${version}:darwin-x64`),
		},
		{
			filename: `hudson-${version}-linux-arm64.tar.gz`,
			target: "linux-arm64" as const,
			bytes: enc.encode(`synthetic-archive:${version}:linux-arm64`),
		},
		{
			filename: `hudson-${version}-linux-x64.tar.gz`,
			target: "linux-x64" as const,
			bytes: enc.encode(`synthetic-archive:${version}:linux-x64`),
		},
	];
}

async function runSubprocess(
	cmd: readonly string[],
	env?: Record<string, string>,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
	const proc = Bun.spawn([...cmd], {
		stdout: "pipe",
		stderr: "pipe",
		...(env !== undefined ? { env } : {}),
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

afterAll(async () => {
	for (const dir of tempRoots) {
		await rm(dir, { recursive: true, force: true });
	}
});

describe("apps/site Ring 6A docs and release installer pipeline (BP05 Suite 7)", () => {
	test("builds full site from @hudson/protocol/ssp with Ed25519-signed SHA256SUMS, releases.json, install.sh, and rejects tampered release bundles", async () => {
		const root = await createTempDir("hudson-site-full-");
		const outDir = join(root, "dist");
		const stageParent = join(root, "stages");
		const keys = generateReleaseSigningKeyPair();
		const rogueKeys = generateReleaseSigningKeyPair();
		const artifacts = makeSyntheticArtifacts("0.2.0");

		const result = await Effect.runPromise(
			buildSite({
				outDir,
				stageParentDir: stageParent,
				version: "0.2.0",
				channel: "stable",
				origin: "https://hudson.example",
				releaseArtifacts: artifacts,
				signingKey: keys,
			}).pipe(Effect.provide(makeFixedClockLayer(FIXED_TIME_MS))),
		);

		expect(result.mode).toBe("build");
		expect(result.minor).toBe("0.2");
		expect(result.reference.sspMethodCount).toBe(sspMethodNames.length);
		expect(result.reference.cliCommandCount).toBe(CLI_COMMANDS.length);
		expect(await listStageLeftovers(stageParent)).toEqual([]);

		const sspHtml = await readFile(join(outDir, "reference/ssp/index.html"), "utf8");
		const sspRegistryRaw = await readFile(join(outDir, "reference/ssp/registry.json"), "utf8");
		const versionProtocolRaw = await readFile(join(outDir, "v/0.2/protocol.json"), "utf8");
		expect(versionProtocolRaw).toBe(sspRegistryRaw);
		const sspRegistry = JSON.parse(sspRegistryRaw) as {
			readonly methodCount: number;
			readonly methods: readonly { readonly name: string; readonly anchor: string }[];
		};
		expect(sspRegistry.methodCount).toBe(sspMethodNames.length);
		for (const sampleMethod of ["directory.page", "thread.submit", "thread.move"] as const) {
			expect(sspHtml).toContain(`id="${sspMethodAnchor(sampleMethod)}"`);
			expect(sspRegistry.methods.some((entry) => entry.name === sampleMethod)).toBe(true);
		}

		const cliHtml = await readFile(join(outDir, "reference/cli/index.html"), "utf8");
		for (const command of CLI_COMMANDS) {
			expect(cliHtml).toContain(`id="cmd-${command.name}"`);
		}
		for (const sw of CLI_SWITCHES) {
			expect(cliHtml).toContain(`id="${sw.anchor}"`);
		}

		const configHtml = await readFile(join(outDir, "reference/config/index.html"), "utf8");
		expect(configHtml).toContain("ADR-E08");
		expect(configHtml).toContain("hudson/release-manifest/v1");

		const releasesManifest = JSON.parse(
			await readFile(join(outDir, "releases.json"), "utf8"),
		) as SiteReleasesManifest;
		expect(releasesManifest.current.version).toBe("0.2.0");
		expect(releasesManifest.current.artifacts.length).toBe(4);
		expect(releasesManifest.platforms.supported).toEqual([
			"darwin-arm64",
			"darwin-x64",
			"linux-arm64",
			"linux-x64",
		]);
		expect(releasesManifest.platforms.windowsNote).toBe(WINDOWS_REMOTE_SHELL_NOTE);

		const sumsBytes = await readFile(join(outDir, "downloads/SHA256SUMS"));
		const sigBytes = await readFile(join(outDir, "downloads/SHA256SUMS.sig"));
		const pemText = await readFile(join(outDir, "downloads/hudson-release.pem"), "utf8");
		expect(sigBytes.byteLength).toBe(64);
		expect(verifyReleaseBytes(sumsBytes, sigBytes, pemText)).toBe(true);
		expect(verifyReleaseBytes(sumsBytes, sigBytes, rogueKeys.publicKeyPem)).toBe(false);
		expect(verifyReleaseBytes(sumsBytes, sigBytes.subarray(0, 63), pemText)).toBe(false);
		expect(verifyReleaseBytes(sumsBytes, new Uint8Array(65), pemText)).toBe(false);
		expect(verifyReleaseBytes(sumsBytes, sigBytes, "not-a-valid-pem")).toBe(false);

		const tamperedSums = new Uint8Array(sumsBytes);
		tamperedSums[0] = (tamperedSums[0] ?? 0) ^ 0xff;
		expect(verifyReleaseBytes(tamperedSums, sigBytes, pemText)).toBe(false);

		const parsedSums = parseSha256Sums(sumsBytes);
		expect(parsedSums.size).toBe(4);
		for (const artifact of artifacts) {
			const stagedBytes = await readFile(join(outDir, "downloads", artifact.filename));
			const expectedHex = parsedSums.get(artifact.filename) ?? "";
			expect(verifySha256Hex(stagedBytes, expectedHex)).toBe(true);
		}

		const installScript = await readFile(join(outDir, "install.sh"), "utf8");
		expect(installScript).toContain("#!/bin/sh");
		expect(installScript).toContain("darwin-arm64");
		expect(installScript).toContain("darwin-x64");
		expect(installScript).toContain("linux-arm64");
		expect(installScript).toContain("linux-x64");
		expect(installScript).toContain("openssl pkeyutl -verify");
		expect(installScript).toContain(WINDOWS_REMOTE_SHELL_NOTE);

		const externalReleaseDir = join(root, "external-release");
		await mkdir(externalReleaseDir, { recursive: true });
		const archiveName = "hudson-0.2.0-linux-x64.tar.gz";
		const archiveBytes = new TextEncoder().encode("real-release-bytes");
		await writeFile(join(externalReleaseDir, archiveName), archiveBytes);
		const sumsText = formatSha256Sums([
			{ filename: archiveName, sha256: computeSha256Hex(archiveBytes) },
		]);
		const rawSums = new TextEncoder().encode(sumsText);
		const rawSig = signReleaseBytes(rawSums, keys.privateKeyPem);
		await writeFile(join(externalReleaseDir, "SHA256SUMS"), rawSums);
		await writeFile(join(externalReleaseDir, "SHA256SUMS.sig"), rawSig);

		const badSigExit = await Effect.runPromiseExit(
			buildSite({
				outDir: join(root, "bad-sig-dist"),
				stageParentDir: stageParent,
				version: "0.2.0",
				origin: "https://hudson.example",
				releaseDir: externalReleaseDir,
				publicKeyPem: rogueKeys.publicKeyPem,
			}).pipe(Effect.provide(makeFixedClockLayer(FIXED_TIME_MS))),
		);
		expect(Exit.isFailure(badSigExit)).toBe(true);
		expect(await listStageLeftovers(stageParent)).toEqual([]);

		await writeFile(join(externalReleaseDir, archiveName), new TextEncoder().encode("tampered"));
		const badHashExit = await Effect.runPromiseExit(
			buildSite({
				outDir: join(root, "bad-hash-dist"),
				stageParentDir: stageParent,
				version: "0.2.0",
				origin: "https://hudson.example",
				releaseDir: externalReleaseDir,
				publicKeyPem: keys.publicKeyPem,
			}).pipe(Effect.provide(makeFixedClockLayer(FIXED_TIME_MS))),
		);
		expect(Exit.isFailure(badHashExit)).toBe(true);
		expect(await listStageLeftovers(stageParent)).toEqual([]);
	});

	test("rebuilding a minor-version site in --check mode preserves previous registry and installer bytes unchanged and leaves zero leftover stage files on both pass and drift", async () => {
		const root = await createTempDir("hudson-site-check-");
		const siteV01Dir = join(root, "site-v01");
		const siteV02Dir = join(root, "site-v02");
		const stageParent = join(root, "stage-parent");
		const keysV01 = generateReleaseSigningKeyPair();
		const keysV02 = generateReleaseSigningKeyPair();

		await Effect.runPromise(
			buildSite({
				outDir: siteV01Dir,
				stageParentDir: stageParent,
				version: "0.1.0",
				channel: "stable",
				origin: "https://hudson.example",
				releaseArtifacts: makeSyntheticArtifacts("0.1.0"),
				signingKey: keysV01,
			}).pipe(Effect.provide(makeFixedClockLayer(FIXED_TIME_MS - 86_400_000))),
		);

		const v01BeforeSnapshot = await snapshotDirectoryBytes(siteV01Dir);
		const v01ProtocolBefore = await readFile(join(siteV01Dir, "v/0.1/protocol.json"));
		const v01SumsBefore = await readFile(join(siteV01Dir, "downloads/v/0.1/SHA256SUMS"));
		const v01SigBefore = await readFile(join(siteV01Dir, "downloads/v/0.1/SHA256SUMS.sig"));
		const v01ArchiveBefore = await readFile(
			join(siteV01Dir, "downloads/v/0.1/hudson-0.1.0-darwin-arm64.tar.gz"),
		);

		const v02Build = await Effect.runPromise(
			buildSite({
				outDir: siteV02Dir,
				stageParentDir: stageParent,
				previousSiteDir: siteV01Dir,
				version: "0.2.0",
				channel: "stable",
				origin: "https://hudson.example",
				releaseArtifacts: makeSyntheticArtifacts("0.2.0"),
				signingKey: keysV02,
			}).pipe(Effect.provide(makeFixedClockLayer(FIXED_TIME_MS))),
		);

		expect(v02Build.preservedMinors).toEqual(["0.1"]);
		expect(v02Build.manifest.previousVersions.map((entry) => entry.version)).toEqual(["0.1.0"]);
		expect(
			constantTimeEqual(await readFile(join(siteV02Dir, "v/0.1/protocol.json")), v01ProtocolBefore),
		).toBe(true);
		expect(
			constantTimeEqual(
				await readFile(join(siteV02Dir, "downloads/v/0.1/SHA256SUMS")),
				v01SumsBefore,
			),
		).toBe(true);
		expect(
			constantTimeEqual(
				await readFile(join(siteV02Dir, "downloads/v/0.1/SHA256SUMS.sig")),
				v01SigBefore,
			),
		).toBe(true);
		expect(
			constantTimeEqual(
				await readFile(join(siteV02Dir, "downloads/v/0.1/hudson-0.1.0-darwin-arm64.tar.gz")),
				v01ArchiveBefore,
			),
		).toBe(true);
		expect(await listStageLeftovers(stageParent)).toEqual([]);

		const v02BeforeCheck = await snapshotDirectoryBytes(siteV02Dir);

		const checkResult = await Effect.runPromise(
			buildSite({
				outDir: siteV02Dir,
				stageParentDir: stageParent,
				previousSiteDir: siteV01Dir,
				version: "0.2.0",
				channel: "stable",
				origin: "https://hudson.example",
				releaseArtifacts: makeSyntheticArtifacts("0.2.0"),
				signingKey: keysV02,
				check: true,
			}).pipe(Effect.provide(makeFixedClockLayer(FIXED_TIME_MS))),
		);

		expect(checkResult.mode).toBe("check");
		expect(await listStageLeftovers(stageParent)).toEqual([]);
		expectSnapshotsByteEqual(v02BeforeCheck, await snapshotDirectoryBytes(siteV02Dir));
		expectSnapshotsByteEqual(v01BeforeSnapshot, await snapshotDirectoryBytes(siteV01Dir));

		await writeFile(join(siteV02Dir, "install.sh"), "#!/bin/sh\necho drifted\n", "utf8");
		const v02DriftedSnapshot = await snapshotDirectoryBytes(siteV02Dir);

		const driftError = await Effect.runPromise(
			buildSite({
				outDir: siteV02Dir,
				stageParentDir: stageParent,
				previousSiteDir: siteV01Dir,
				version: "0.2.0",
				channel: "stable",
				origin: "https://hudson.example",
				releaseArtifacts: makeSyntheticArtifacts("0.2.0"),
				signingKey: keysV02,
				check: true,
			}).pipe(Effect.flip, Effect.provide(makeFixedClockLayer(FIXED_TIME_MS))),
		);

		expect(driftError.code).toBe("check_drift");
		expect(driftError.drift?.changedFiles).toEqual(["install.sh"]);
		expect(await listStageLeftovers(stageParent)).toEqual([]);
		expectSnapshotsByteEqual(v02DriftedSnapshot, await snapshotDirectoryBytes(siteV02Dir));
		expectSnapshotsByteEqual(v01BeforeSnapshot, await snapshotDirectoryBytes(siteV01Dir));

		const staleRegistryPath = join(root, "stale-protocol.json");
		await writeFile(staleRegistryPath, '{"schemaVersion":1,"methods":[]}\n', "utf8");
		const staleExit = await Effect.runPromiseExit(
			buildSite({
				outDir: siteV02Dir,
				stageParentDir: stageParent,
				version: "0.2.0",
				origin: "https://hudson.example",
				protocolRegistryPath: staleRegistryPath,
				check: true,
			}).pipe(Effect.provide(makeFixedClockLayer(FIXED_TIME_MS))),
		);
		expect(Exit.isFailure(staleExit)).toBe(true);
		expect(await listStageLeftovers(stageParent)).toEqual([]);
	});

	test("both checkSiteLinks and python3 check-links.py pass on the built site and fail cleanly on planted broken links and anchors", async () => {
		const root = await createTempDir("hudson-site-links-");
		const outDir = join(root, "dist");
		const keys = generateReleaseSigningKeyPair();
		const pythonScript = resolve(import.meta.dirname, "../check-links.py");

		await Effect.runPromise(
			buildSite({
				outDir,
				version: "0.2.0",
				channel: "stable",
				origin: "https://hudson.example",
				releaseArtifacts: makeSyntheticArtifacts("0.2.0"),
				signingKey: keys,
				verifyWithPython: true,
			}).pipe(Effect.provide(makeFixedClockLayer(FIXED_TIME_MS))),
		);

		const tsReport = await Effect.runPromise(checkSiteLinks(outDir));
		expect(tsReport.pagesChecked).toBeGreaterThanOrEqual(10);
		expect(tsReport.errors).toEqual([]);

		const pyReport = await Effect.runPromise(
			runPythonLinkChecker(outDir, { scriptPath: pythonScript }),
		);
		expect(pyReport.exitCode).toBe(0);
		expect(pyReport.stdout).toContain("pages checked");

		const landingPath = join(outDir, "index.html");
		const originalLanding = await readFile(landingPath, "utf8");

		await writeFile(
			landingPath,
			originalLanding.replace("</main>", '<a href="/missing-page/">Broken</a></main>'),
			"utf8",
		);
		const tsMissingExit = await Effect.runPromiseExit(checkSiteLinks(outDir));
		const pyMissingExit = await Effect.runPromiseExit(
			runPythonLinkChecker(outDir, { scriptPath: pythonScript }),
		);
		expect(Exit.isFailure(tsMissingExit)).toBe(true);
		expect(Exit.isFailure(pyMissingExit)).toBe(true);

		await writeFile(
			landingPath,
			originalLanding.replace(
				"</main>",
				'<a href="/reference/ssp/#method-does-not-exist">Broken anchor</a></main>',
			),
			"utf8",
		);
		const tsAnchorExit = await Effect.runPromiseExit(checkSiteLinks(outDir));
		const pyAnchorExit = await Effect.runPromiseExit(
			runPythonLinkChecker(outDir, { scriptPath: pythonScript }),
		);
		expect(Exit.isFailure(tsAnchorExit)).toBe(true);
		expect(Exit.isFailure(pyAnchorExit)).toBe(true);
	});

	test("the same release builds the same site, byte for byte", async () => {
		const root = await createTempDir("hudson-site-cleanroom-");
		const outA = join(root, "dist-a");
		const outB = join(root, "dist-b");
		const keys = generateReleaseSigningKeyPair();
		const artifacts = makeSyntheticArtifacts("0.2.0");

		await Effect.runPromise(
			buildSite({
				outDir: outA,
				version: "0.2.0",
				channel: "stable",
				origin: "https://hudson.example",
				releaseArtifacts: artifacts,
				signingKey: keys,
			}).pipe(Effect.provide(makeFixedClockLayer(FIXED_TIME_MS))),
		);
		await Effect.runPromise(
			buildSite({
				outDir: outB,
				version: "0.2.0",
				channel: "stable",
				origin: "https://hudson.example",
				releaseArtifacts: artifacts,
				signingKey: keys,
			}).pipe(Effect.provide(makeFixedClockLayer(FIXED_TIME_MS))),
		);

		const snapA = await snapshotDirectoryBytes(outA);
		const snapB = await snapshotDirectoryBytes(outB);
		expectSnapshotsByteEqual(snapA, snapB);
	});

	test("generated install.sh verifies Ed25519 signatures and SHA256SUMS under stock macOS LibreSSL PATH and rejects tampered signatures and archives", async () => {
		const hostTarget =
			process.platform === "darwin"
				? process.arch === "arm64"
					? ("darwin-arm64" as const)
					: ("darwin-x64" as const)
				: process.arch === "arm64"
					? ("linux-arm64" as const)
					: ("linux-x64" as const);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const root = yield* Effect.promise(() => createTempDir("hudson-site-install-live-"));
					const archiveStageDir = join(root, "archive-stage");
					const outDir = join(root, "dist");
					const archivePath = join(root, `hudson-0.2.0-${hostTarget}.tar.gz`);
					const binSource = join(archiveStageDir, "hudson");

					yield* Effect.promise(async () => {
						await mkdir(archiveStageDir, { recursive: true });
						await writeFile(binSource, '#!/bin/sh\nprintf "hudson 0.2.0\\n"\n', "utf8");
						await chmod(binSource, 0o755);
					});

					const tarResult = yield* Effect.promise(() =>
						runSubprocess(["tar", "-czf", archivePath, "-C", archiveStageDir, "hudson"]),
					);
					expect(tarResult.exitCode).toBe(0);

					const archiveBytes = yield* Effect.promise(() => readFile(archivePath));
					const keys = generateReleaseSigningKeyPair();
					const artifacts = (
						["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"] as const
					).map((target) => ({
						filename: `hudson-0.2.0-${target}.tar.gz`,
						target,
						bytes: new Uint8Array(archiveBytes),
					}));

					yield* buildSite({
						outDir,
						version: "0.2.0",
						channel: "stable",
						origin: "https://hudson.example",
						releaseArtifacts: artifacts,
						signingKey: keys,
					}).pipe(Effect.provide(makeFixedClockLayer(FIXED_TIME_MS)));

					const server = yield* Effect.acquireRelease(
						Effect.sync(() =>
							Bun.serve({
								hostname: "127.0.0.1",
								port: 0,
								async fetch(req) {
									const url = new URL(req.url);
									const relPath = url.pathname.replace(/^\/+/u, "");
									const filePath = resolve(outDir, relPath);
									if (!filePath.startsWith(`${outDir}/`) && filePath !== outDir) {
										return new Response("Forbidden", { status: 403 });
									}
									const file = Bun.file(filePath);
									if (!(await file.exists())) {
										return new Response("Not Found", { status: 404 });
									}
									return new Response(file);
								},
							}),
						),
						(srv) =>
							Effect.sync(() => {
								srv.stop(true);
							}),
					);

					const origin = `http://127.0.0.1:${server.port}`;
					yield* Effect.promise(async () => {
						const stockPath = "/usr/bin:/bin";
						const installScriptPath = join(outDir, "install.sh");
						const tmpDir = join(root, "installer-tmp");
						await mkdir(tmpDir);
						const install = (binDir: string, path = stockPath) =>
							runSubprocess([
								"/usr/bin/env",
								"-i",
								`PATH=${path}`,
								`HOME=${root}`,
								`TMPDIR=${tmpDir}`,
								`HUDSON_SITE_ORIGIN=${origin}`,
								`HUDSON_BIN_DIR=${binDir}`,
								"/bin/sh",
								installScriptPath,
							]);

						const validBinDir = join(root, "installed-bin");
						const validRun = await install(validBinDir);
						expect(validRun.exitCode, validRun.stderr).toBe(0);
						expect(validRun.stdout).toContain("Installed Hudson 0.2.0");
						const installedExec = await runSubprocess([join(validBinDir, "hudson"), "--version"]);
						expect(installedExec.exitCode).toBe(0);
						expect(installedExec.stdout.trim()).toBe("hudson 0.2.0");
						expect(await readdir(tmpDir)).toEqual([]);

						for (const runtime of ["bun", "node"]) {
							const executable = Bun.which(runtime);
							if (executable === null) continue;
							const runtimeDir = join(root, runtime);
							await mkdir(runtimeDir);
							await symlink(executable, join(runtimeDir, runtime));
							const result = await install(
								join(root, `installed-${runtime}`),
								`${runtimeDir}:${stockPath}`,
							);
							expect(result.exitCode, result.stderr).toBe(0);
						}

						const versionDir = join(outDir, "downloads", "v", "0.2");
						const archive = `hudson-0.2.0-${hostTarget}.tar.gz`;
						const sums = await readFile(join(versionDir, "SHA256SUMS"));
						const signature = await readFile(join(versionDir, "SHA256SUMS.sig"));
						const changedSignature = Buffer.from(signature);
						changedSignature[0] = (changedSignature[0] ?? 0) ^ 0xff;
						const noncanonicalScalar = Buffer.from(signature);
						let carry = (1n << 252n) + 27742317777372353535851937790883648493n;
						for (let i = 32; i < 64; i++) {
							carry += BigInt(noncanonicalScalar.readUInt8(i));
							noncanonicalScalar.writeUInt8(Number(carry & 255n), i);
							carry >>= 8n;
						}
						const invalidPoint = Buffer.from(signature);
						invalidPoint.fill(0xff, 0, 32);
						const signatureError = "Ed25519 signature verification failed";
						const cases = [
							[archive, Buffer.concat([archiveBytes, Buffer.of(0)]), "SHA-256 checksum mismatch"],
							["SHA256SUMS", Buffer.concat([sums, Buffer.from("\n")]), signatureError],
							["SHA256SUMS.sig", changedSignature, signatureError],
							["SHA256SUMS.sig", noncanonicalScalar, signatureError],
							["SHA256SUMS.sig", invalidPoint, signatureError],
						] as const;
						const rejectedBinDir = join(root, "rejected-bin");
						await mkdir(rejectedBinDir);
						for (const [filename, bytes, error] of cases) {
							const file = join(versionDir, filename);
							const original = await readFile(file);
							await writeFile(file, bytes);
							const result = await install(rejectedBinDir);
							expect(result.exitCode).not.toBe(0);
							expect(result.stderr).toContain(error);
							expect(await readdir(rejectedBinDir)).toEqual([]);
							expect(await readdir(tmpDir)).toEqual([]);
							await writeFile(file, original);
						}
						if (process.platform === "darwin") {
							const swiftTools = join(root, "swift-tools");
							await mkdir(swiftTools);
							for (const tool of [
								"awk",
								"cat",
								"chmod",
								"curl",
								"mkdir",
								"mktemp",
								"mv",
								"rm",
								"shasum",
								"swift",
								"tar",
								"uname",
							]) {
								const executable = Bun.which(tool, { PATH: stockPath });
								if (executable === null) throw new Error(`Missing macOS tool: ${tool}`);
								await symlink(executable, join(swiftTools, tool));
							}
							const result = await install(join(root, "swift-install"), swiftTools);
							expect(result.exitCode, result.stderr).toBe(0);
							await writeFile(join(versionDir, "SHA256SUMS.sig"), changedSignature);
							const rejected = await install(rejectedBinDir, swiftTools);
							expect(rejected.exitCode).not.toBe(0);
							expect(rejected.stderr).toContain(signatureError);
							expect(await readdir(rejectedBinDir)).toEqual([]);
						}
					});
				}),
			),
		);
	}, 60_000);

	test("rendered lifecycle, CLI reference, and config pages accurately document uninstall --purge, CLI verbs, and HUDSON_SITE_ORIGIN", async () => {
		const root = await createTempDir("hudson-site-docs-");
		const outDir = join(root, "dist");
		const keys = generateReleaseSigningKeyPair();

		await Effect.runPromise(
			buildSite({
				outDir,
				version: "0.2.0",
				channel: "stable",
				origin: "https://docs.hudson.test///",
				releaseArtifacts: makeSyntheticArtifacts("0.2.0"),
				signingKey: keys,
			}).pipe(Effect.provide(makeFixedClockLayer(FIXED_TIME_MS))),
		);

		const lifecycleHtml = await readFile(join(outDir, "data-lifecycle/index.html"), "utf8");
		expect(lifecycleHtml).not.toContain("deletes only the host service registration file");
		expect(lifecycleHtml).not.toContain(
			"Thread databases, identity keys, configuration and the binary stay in place",
		);
		expect(lifecycleHtml).toContain("hudson uninstall</code> (without <code>--purge</code>)");
		expect(lifecycleHtml).toContain("service.json");
		expect(lifecycleHtml).toContain("hudson uninstall --purge --yes");
		expect(lifecycleHtml).toContain("permanently and recursively deletes the entire Hudson home");
		expect(lifecycleHtml).toContain(
			"thread databases, identity keys, audit logs, and configuration",
		);
		expect(lifecycleHtml).toContain("hudson export account");
		expect(lifecycleHtml).toContain("hudson uninstall --purge --dry-run");
		expect(lifecycleHtml).toContain('href="/reference/cli/#cmd-uninstall"');

		const cliHtml = await readFile(join(outDir, "reference/cli/index.html"), "utf8");
		const cliMd = await readFile(join(outDir, "reference/cli/commands.md"), "utf8");
		expect(cliHtml).not.toContain("delete the host service registration file");
		expect(cliMd).not.toContain("delete the host service registration file");

		for (const cmd of INTERACTIVE_CLI_COMMANDS) {
			expect(cliHtml).toContain(`id="cmd-${cmd.name}"`);
			expect(cliMd).toContain(`\`${cmd.name}\``);
		}
		expect(cliHtml).toContain('id="cmd-tui"');
		expect(cliHtml).toContain('id="category-interactive-terminal"');
		expect(cliHtml).toContain("hudson service &lt;install|uninstall|start|stop|restart|status&gt;");
		expect(cliMd).toContain("hudson service <install|uninstall|start|stop|restart|status>");
		expect(cliHtml).toContain("hudson uninstall [--dry-run] [--purge] [--yes] [--json]");
		expect(cliMd).toContain("hudson uninstall [--dry-run] [--purge] [--yes] [--json]");

		expect(cliHtml).not.toContain('id="cmd-mail"');

		const configHtml = await readFile(join(outDir, "reference/config/index.html"), "utf8");
		const configMd = await readFile(join(outDir, "reference/config/channels.md"), "utf8");
		const expectedConfigVars = [
			"HUDSON_HOME",
			"HUDSON_RELEASE_CHANNEL",
			"HUDSON_SERVICE_MANAGER",
			"HUDSON_UPDATE_ORIGIN",
			"HUDSON_UPDATE_PUBLIC_KEYS",
			"HUDSON_APP_ORIGIN",
			"HUDSON_LAN_LISTEN",
			"HUDSON_RTC_ICE_SERVERS",
			"HUDSON_ROOM_ZONE_ORIGIN",
			"HUDSON_ROOM_INGRESS_PORT",
			"HUDSON_BROKER_HEALTH_INTERVAL_MS",
			"HUDSON_BROKER_PROBE_TIMEOUT_MS",
			"HUDSON_BROKER_SYNC_RETRY_MS",
			"HUDSON_BROKER_CONNECT_TIMEOUT_MS",
			"HUDSON_BROKER_ALLOW_PRIVATE_MCP_URLS",
			"HUDSON_STT_ENDPOINT",
			"HUDSON_STT_MODEL",
			"HUDSON_STT_ALLOW_LOCAL",
			"HUDSON_WHISPER_BIN",
			"HUDSON_WHISPER_MODEL",
			"HUDSON_BROWSE_BIN",
			"HUDSON_RESOURCES_DIR",
			"HUDSON_CLI",
			"HUDSON_WHITEBOARD_MODEL",
			"HUDSON_WHITEBOARD_VOICE_MODEL",
			"HUDSON_CODESIGN_IDENTITY",
			"HUDSON_SITE_ORIGIN",
			"HUDSON_BIN_DIR",
			"HUDSON_VERSION",
			"HUDSON_MACOS_MODE",
			"HUDSON_RUNNERS_SLICE",
		] as const;
		for (const envName of expectedConfigVars) {
			const anchorId = `env-${envName.toLowerCase().replaceAll("_", "-")}`;
			expect(configHtml).toContain(`id="${anchorId}"`);
			expect(configHtml).toContain(envName);
			expect(configMd).toContain(`\`${envName}\``);
		}
		expect(configHtml).toContain("Output-only: generated into macOS launchd plist");
		expect(configMd).toContain("Output-only: generated into macOS launchd plist");
		expect(configHtml).toContain("Output-only: generated into Linux systemd unit");
		expect(configMd).toContain("Output-only: generated into Linux systemd unit");
		expect(configHtml).not.toContain("HUDSON_DOCS_ORIGIN");
		expect(configHtml).not.toContain("HUDSON_TAURI_RELEASE_DIR");
		expect(configMd).not.toContain("HUDSON_TAURI_RELEASE_DIR");
		expect(configHtml).not.toContain("https://hudson.example");
		expect(configMd).toContain("Published origin: `https://docs.hudson.test`");
		expect(configMd).not.toContain("https://hudson.example");
	});

	test("buildSite and parseSiteBuildCliArgs require explicit origin or HUDSON_SITE_ORIGIN and normalize trailing slashes", async () => {
		const root = await createTempDir("hudson-site-origin-");
		const keys = generateReleaseSigningKeyPair();
		const prevOrigin = process.env.HUDSON_SITE_ORIGIN;

		try {
			delete process.env.HUDSON_SITE_ORIGIN;
			const missingOriginErr = await Effect.runPromise(
				buildSite({
					outDir: join(root, "missing-dist"),
					version: "0.2.0",
					releaseArtifacts: makeSyntheticArtifacts("0.2.0"),
					signingKey: keys,
				}).pipe(Effect.flip, Effect.provide(makeFixedClockLayer(FIXED_TIME_MS))),
			);
			expect(missingOriginErr.code).toBe("invalid_origin");

			const blankOriginErr = await Effect.runPromise(
				buildSite({
					outDir: join(root, "blank-dist"),
					version: "0.2.0",
					origin: "  ///  ",
					releaseArtifacts: makeSyntheticArtifacts("0.2.0"),
					signingKey: keys,
				}).pipe(Effect.flip, Effect.provide(makeFixedClockLayer(FIXED_TIME_MS))),
			);
			expect(blankOriginErr.code).toBe("invalid_origin");

			const cliNoEnv = parseSiteBuildCliArgs(["--out-dir", join(root, "cli-dist")]);
			expect(cliNoEnv.origin).toBeUndefined();

			process.env.HUDSON_SITE_ORIGIN = "https://env.hudson.test///";
			const cliFromEnv = parseSiteBuildCliArgs(["--out-dir", join(root, "cli-env-dist")]);
			expect(cliFromEnv.origin).toBe("https://env.hudson.test");

			const envOutDir = join(root, "env-dist");
			const envBuild = await Effect.runPromise(
				buildSite({
					outDir: envOutDir,
					version: "0.2.0",
					releaseArtifacts: makeSyntheticArtifacts("0.2.0"),
					signingKey: keys,
				}).pipe(Effect.provide(makeFixedClockLayer(FIXED_TIME_MS))),
			);
			expect(envBuild.manifest.origin).toBe("https://env.hudson.test");

			const cliExplicit = parseSiteBuildCliArgs([
				"--origin",
				"https://flag.hudson.test/",
				"--out-dir",
				join(root, "cli-flag-dist"),
			]);
			expect(cliExplicit.origin).toBe("https://flag.hudson.test");
		} finally {
			if (prevOrigin === undefined) {
				delete process.env.HUDSON_SITE_ORIGIN;
			} else {
				process.env.HUDSON_SITE_ORIGIN = prevOrigin;
			}
		}
	});

	test(".env.example lists exactly the settings the site documents, all empty", async () => {
		const repoRoot = resolve(import.meta.dir, "../../..");
		const envExample = await readFile(join(repoRoot, ".env.example"), "utf8");
		const envAssignments = envExample
			.split(/\r?\n/u)
			.map((line) => line.trim())
			.filter((line) => line.length > 0 && !line.startsWith("#"));
		expect(envAssignments.length).toBeGreaterThan(0);

		const envKeys: string[] = [];
		for (const assignment of envAssignments) {
			const eqIdx = assignment.indexOf("=");
			expect(eqIdx).toBeGreaterThan(0);
			const key = assignment.slice(0, eqIdx);
			const val = assignment.slice(eqIdx + 1);
			expect(key).toMatch(/^HUDSON_[A-Z0-9_]+$/u);
			expect(val.trim()).toBe("");
			envKeys.push(key);
		}
		expect(envExample).not.toMatch(/BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY|sk-[A-Za-z0-9]{16,}/u);

		const expectedEnvKeys = CONFIG_VARIABLES.filter(
			(variable) => !variable.summary.startsWith("Output-only:"),
		)
			.map((variable) => variable.name)
			.sort();
		expect([...new Set(envKeys)].sort()).toEqual(expectedEnvKeys);
	});
});
