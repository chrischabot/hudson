import { expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { generateReleaseKeyPairEd25519 } from "@hudson/protocol/release-signing";
import { buildDesktopRoom } from "../../apps/desktop/src/build-owner-room.ts";
import {
	auditElectronV1Fuses,
	DESKTOP_V1_FUSE_VERSION,
} from "../../apps/desktop/src/fuses-and-packaging.ts";
import { packageDesktop, readElectronFuses } from "../../apps/desktop/src/package-desktop.ts";

const PACKAGE_DESKTOP_SCRIPT = new URL("../../apps/desktop/src/package-desktop.ts", import.meta.url)
	.pathname;
const BUILD_OWNER_ROOM_SCRIPT = new URL(
	"../../apps/desktop/src/build-owner-room.ts",
	import.meta.url,
).pathname;
const roomsBeside = (root: string) => {
	mkdirSync(join(root, "owner-rooms/web"), { recursive: true });
	writeFileSync(join(root, "owner-rooms/web/room-assets.json"), '{"outputFiles":[]}');
};
const CLI_MAIN = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;

async function electronRuntime(dir: string) {
	if (process.env.HUDSON_ELECTRON_EXECUTABLE) {
		return join(process.env.HUDSON_ELECTRON_EXECUTABLE, "../../..");
	}
	const cache = join(homedir(), "Library/Caches/electron");
	for (const hash of existsSync(cache) ? await readdir(cache) : []) {
		const archive = join(cache, hash, `electron-v45.3.4-darwin-${process.arch}.zip`);
		if (existsSync(archive) && (await Bun.spawn(["ditto", "-xk", archive, dir]).exited) === 0) {
			return join(dir, "Electron.app");
		}
	}
	throw new Error("Install the workspace Electron runtime or set HUDSON_ELECTRON_EXECUTABLE.");
}

function runScript(
	script: string,
	args: readonly string[],
	envOverrides: Readonly<Record<string, string>> = {},
) {
	const proc = Bun.spawnSync([process.execPath, script, ...args], {
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			...envOverrides,
		},
	});
	return {
		exitCode: proc.exitCode,
		stdout: new TextDecoder().decode(proc.stdout),
		stderr: new TextDecoder().decode(proc.stderr),
	};
}

test("Plan 033: package-desktop fails closed when signing identity and --ad-hoc are both omitted or invalid", async () => {
	await using stack = new AsyncDisposableStack();
	const root = await mkdtemp(join(tmpdir(), "hh-pack-fail-closed-"));
	stack.defer(() => rm(root, { recursive: true, force: true }));

	const electronStub = join(root, "Electron.app");
	const appDirStub = join(root, "dist");
	const hostCliStub = join(root, "hudson");
	const outDir = join(root, "out");
	mkdirSync(electronStub, { recursive: true });
	mkdirSync(appDirStub, { recursive: true });
	writeFileSync(hostCliStub, "#!/bin/sh\nexit 0\n");

	const helpRes = runScript(PACKAGE_DESKTOP_SCRIPT, ["--help"]);
	expect(helpRes.exitCode).toBe(0);
	expect(helpRes.stdout).toContain("--ad-hoc");
	expect(helpRes.stdout).toContain("--notarize-profile");

	if (process.platform !== "darwin") return;

	const missingBoth = runScript(
		PACKAGE_DESKTOP_SCRIPT,
		[
			"--electron",
			electronStub,
			"--app-dir",
			appDirStub,
			"--host-cli",
			hostCliStub,
			"--out-dir",
			outDir,
		],
		{ HUDSON_CODESIGN_IDENTITY: "" },
	);
	expect(missingBoth.exitCode).not.toBe(0);
	expect(missingBoth.stderr).toContain("--identity");
	expect(missingBoth.stderr).toContain("--ad-hoc");

	const adHocWithNotarize = runScript(
		PACKAGE_DESKTOP_SCRIPT,
		[
			"--electron",
			electronStub,
			"--app-dir",
			appDirStub,
			"--host-cli",
			hostCliStub,
			"--out-dir",
			outDir,
			"--ad-hoc",
			"--notarize-profile",
			"hudson-notary",
		],
		{ HUDSON_CODESIGN_IDENTITY: "" },
	);
	expect(adHocWithNotarize.exitCode).not.toBe(0);
	expect(adHocWithNotarize.stderr).toContain("non-ad-hoc");

	const adHocAndIdentity = runScript(PACKAGE_DESKTOP_SCRIPT, [
		"--electron",
		electronStub,
		"--app-dir",
		appDirStub,
		"--host-cli",
		hostCliStub,
		"--out-dir",
		outDir,
		"--ad-hoc",
		"--identity",
		"Developer ID Application: Example",
	]);
	expect(adHocAndIdentity.exitCode).not.toBe(0);
	expect(adHocAndIdentity.stderr).toContain("Cannot combine");

	expect(() =>
		packageDesktop({
			electron: electronStub,
			distribution: appDirStub,
			hostCli: hostCliStub,
			outDir,
		}),
	).toThrow("signing identity");
	expect(() =>
		packageDesktop({
			electron: electronStub,
			distribution: appDirStub,
			hostCli: hostCliStub,
			outDir,
			adHoc: true,
		}),
	).toThrow("bun run build:rooms");

	expect(() =>
		packageDesktop({
			electron: electronStub,
			distribution: appDirStub,
			hostCli: hostCliStub,
			outDir,
			identity: "-",
		}),
	).toThrow("adHoc: true");
});

test("Plan 033: package-desktop CLI signs macOS bundle inside-out without --deep, renames executable to Hudson, keeps 8 fuses, and applies per-binary entitlements", async () => {
	if (process.platform !== "darwin") return;
	await using stack = new AsyncDisposableStack();
	const root = await mkdtemp(join(tmpdir(), "hh-pack-inside-out-"));
	stack.defer(() => rm(root, { recursive: true, force: true }));

	const electronApp = await electronRuntime(root);
	const distribution = await buildDesktopRoom(join(root, "distribution"), { version: "0.9.1" });
	const hostCli = join(root, "hudson");
	roomsBeside(root);
	expect(
		Bun.spawnSync([
			process.execPath,
			"build",
			"--compile",
			CLI_MAIN,
			"--define",
			'HUDSON_VERSION="0.9.1"',
			"--outfile",
			hostCli,
		]).exitCode,
	).toBe(0);

	const fakeBin = join(root, "fakebin");
	mkdirSync(fakeBin, { recursive: true });
	const codesignLog = join(root, "codesign-calls.jsonl");
	const codesignShim = join(fakeBin, "codesign");
	writeFileSync(
		codesignShim,
		`#!/bin/sh\nprintf '%s\\n' "$(${process.execPath} -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@")" >> "${codesignLog}"\nexec /usr/bin/codesign "$@"\n`,
	);
	chmodSync(codesignShim, 0o755);

	const outDir = join(root, "out");
	const cliResult = runScript(
		PACKAGE_DESKTOP_SCRIPT,
		[
			"--electron",
			electronApp,
			"--app-dir",
			distribution,
			"--host-cli",
			hostCli,
			"--out-dir",
			outDir,
			"--ad-hoc",
		],
		{
			HUDSON_CODESIGN_IDENTITY: "",
			PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
		},
	);
	expect(cliResult.exitCode, cliResult.stderr).toBe(0);
	const summary = JSON.parse(cliResult.stdout) as {
		readonly root: string;
		readonly executable: string;
		readonly hostCli: string;
		readonly fuses: { readonly ok: boolean; readonly version: string };
	};
	expect(summary.executable).toBe(join(summary.root, "Contents/MacOS/Hudson"));
	expect(existsSync(summary.executable)).toBe(true);
	expect(existsSync(join(summary.root, "Contents/MacOS/Electron"))).toBe(false);
	expect(summary.fuses).toMatchObject({ ok: true, version: "v1" });

	const recordedCalls = readFileSync(codesignLog, "utf8")
		.trim()
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as readonly string[]);
	const signCalls = recordedCalls.filter((argv) => argv.includes("--sign"));
	expect(signCalls.length).toBeGreaterThanOrEqual(10);
	for (const argv of recordedCalls) {
		expect(argv).not.toContain("--deep");
	}
	const signedTargets = signCalls.map((argv) => argv[argv.length - 1] ?? "");
	const indexOfTarget = (suffix: string) =>
		signedTargets.findIndex((target) => target.endsWith(suffix));
	const outerAppIndex = signedTargets.indexOf(summary.root);
	const frameworkRootIndex = indexOfTarget("Contents/Frameworks/Electron Framework.framework");
	const libraryIndex = indexOfTarget("Libraries/libffmpeg.dylib");
	const helperRendererIndex = indexOfTarget("Contents/Frameworks/Electron Helper (Renderer).app");
	const hostAppIndex = indexOfTarget("Contents/Resources/host/Hudson Host.app");
	expect(libraryIndex).toBeGreaterThanOrEqual(0);
	expect(frameworkRootIndex).toBeGreaterThan(libraryIndex);
	expect(helperRendererIndex).toBeGreaterThan(frameworkRootIndex);
	expect(hostAppIndex).toBeGreaterThan(helperRendererIndex);
	expect(outerAppIndex).toBe(signedTargets.length - 1);
	expect(outerAppIndex).toBeGreaterThan(hostAppIndex);
	expect(
		readdirSync(
			join(summary.root, "Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries"),
		),
	).toEqual(["libffmpeg.dylib"]);

	expect(
		Bun.spawnSync([
			"plutil",
			"-extract",
			"CFBundleExecutable",
			"raw",
			"-o",
			"-",
			join(summary.root, "Contents/Info.plist"),
		])
			.stdout.toString()
			.trim(),
	).toBe("Hudson");
	const fuseBinary = join(
		summary.root,
		"Contents/Frameworks/Electron Framework.framework/Electron Framework",
	);
	expect(
		auditElectronV1Fuses(readElectronFuses(fuseBinary), DESKTOP_V1_FUSE_VERSION),
	).toMatchObject({
		ok: true,
		version: "v1",
		mismatches: [],
	});

	const readEntitlements = (target: string) =>
		Bun.spawnSync(["/usr/bin/codesign", "-d", "--entitlements", ":-", target], {
			stdout: "pipe",
			stderr: "pipe",
		}).stdout.toString();
	expect(readEntitlements(summary.root)).toContain("com.apple.security.cs.allow-jit");
	expect(readEntitlements(summary.root)).not.toContain(
		"com.apple.security.cs.allow-unsigned-executable-memory",
	);
	expect(
		readEntitlements(join(summary.root, "Contents/Resources/host/Hudson Host.app")),
	).not.toContain("com.apple.security.cs.allow-jit");
	expect(
		readEntitlements(join(summary.root, "Contents/Resources/host/Hudson Host.app")),
	).not.toContain("com.apple.security.cs.allow-unsigned-executable-memory");
}, 120_000);

test("Plan 033: build-owner-room supports StandardReleaseChannel and self-update flags while rejecting dev channel and malformed inputs", async () => {
	await using stack = new AsyncDisposableStack();
	const root = await mkdtemp(join(tmpdir(), "hh-build-room-flags-"));
	stack.defer(() => rm(root, { recursive: true, force: true }));

	const keyPair = await generateReleaseKeyPairEd25519("desktop-release-key-1");
	const rawPublic = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
	const releaseKeys = [
		{ keyId: keyPair.keyId, publicKey: Buffer.from(rawPublic).toString("base64") },
	];
	const releaseKeysJson = JSON.stringify(releaseKeys);

	const nightlyDir = join(root, "nightly");
	const nightlyRes = runScript(BUILD_OWNER_ROOM_SCRIPT, [
		nightlyDir,
		"--version",
		"1.2.3",
		"--channel",
		"nightly",
		"--update-origin",
		"https://updates.hudson.example",
		"--release-keys",
		releaseKeysJson,
	]);
	expect(nightlyRes.exitCode, nightlyRes.stderr).toBe(0);
	expect(nightlyRes.stderr).toBe("");
	expect(JSON.parse(readFileSync(join(nightlyDir, "package.json"), "utf8"))).toMatchObject({
		version: "1.2.3",
	});
	expect(JSON.parse(readFileSync(join(nightlyDir, "desktop.json"), "utf8"))).toEqual({
		channel: "nightly",
		updateOrigin: "https://updates.hudson.example",
		releaseKeys,
	});

	const keysFile = join(root, "release-keys.json");
	writeFileSync(keysFile, releaseKeysJson);
	const betaDir = join(root, "beta");
	const betaRes = runScript(BUILD_OWNER_ROOM_SCRIPT, [
		"--out-dir",
		betaDir,
		"--version",
		"2.0.0-beta.1",
		"--channel",
		"beta",
		"--update-origin",
		"https://updates.hudson.example/",
		"--release-keys-file",
		keysFile,
	]);
	expect(betaRes.exitCode, betaRes.stderr).toBe(0);
	expect(JSON.parse(readFileSync(join(betaDir, "desktop.json"), "utf8"))).toEqual({
		channel: "beta",
		updateOrigin: "https://updates.hudson.example",
		releaseKeys,
	});

	const warnDir = join(root, "warn-no-updates");
	const warnRes = runScript(BUILD_OWNER_ROOM_SCRIPT, [warnDir]);
	expect(warnRes.exitCode, warnRes.stderr).toBe(0);
	expect(warnRes.stderr).toContain("self-update is disabled");
	expect(JSON.parse(readFileSync(join(warnDir, "desktop.json"), "utf8"))).toEqual({
		channel: "stable",
	});

	const devRes = runScript(BUILD_OWNER_ROOM_SCRIPT, [join(root, "dev"), "--channel", "dev"]);
	expect(devRes.exitCode).not.toBe(0);
	expect(devRes.stderr).toContain("stable, beta, nightly");

	const unpairedOriginRes = runScript(BUILD_OWNER_ROOM_SCRIPT, [
		join(root, "unpaired"),
		"--update-origin",
		"https://updates.hudson.example",
	]);
	expect(unpairedOriginRes.exitCode).not.toBe(0);
	expect(unpairedOriginRes.stderr).toContain("both updateOrigin and releaseKeys");

	const badVersionRes = runScript(BUILD_OWNER_ROOM_SCRIPT, [
		join(root, "bad-ver"),
		"--version",
		"1.2",
	]);
	expect(badVersionRes.exitCode).not.toBe(0);
	expect(badVersionRes.stderr).toContain("Invalid semantic version");

	const badOriginRes = runScript(BUILD_OWNER_ROOM_SCRIPT, [
		join(root, "bad-origin"),
		"--update-origin",
		"https://user:pass@updates.hudson.example",
		"--release-keys",
		releaseKeysJson,
	]);
	expect(badOriginRes.exitCode).not.toBe(0);
	expect(badOriginRes.stderr).toContain("credentials");

	await expect(
		buildDesktopRoom(join(root, "prog-dev"), { channel: "dev" as never }),
	).rejects.toThrow("Invalid release channel");
});

test("Plan 033: package-desktop handles --notarize-profile with xcrun notarytool/stapler, cleans temporary archive, and fails closed on empty or failing notarization", async () => {
	if (process.platform !== "darwin") return;
	await using stack = new AsyncDisposableStack();
	const root = await mkdtemp(join(tmpdir(), "hh-pack-notarize-"));
	stack.defer(() => rm(root, { recursive: true, force: true }));

	const electronApp = await electronRuntime(root);
	const distribution = await buildDesktopRoom(join(root, "distribution"), { version: "0.9.1" });
	const hostCli = join(root, "hudson");
	roomsBeside(root);
	writeFileSync(
		hostCli,
		'#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo \'{"version":"0.9.1"}\'\nfi\n',
		{
			mode: 0o755,
		},
	);

	const emptyProfileRes = runScript(
		PACKAGE_DESKTOP_SCRIPT,
		[
			"--electron",
			electronApp,
			"--app-dir",
			distribution,
			"--host-cli",
			hostCli,
			"--out-dir",
			join(root, "out-empty"),
			"--identity",
			"Developer ID Application: Hudson Test (TEAM123456)",
			"--notarize-profile",
			"   ",
		],
		{ HUDSON_CODESIGN_IDENTITY: "" },
	);
	expect(emptyProfileRes.exitCode).not.toBe(0);
	expect(emptyProfileRes.stderr).toContain("non-empty keychain profile");

	const fakeBin = join(root, "fakebin");
	mkdirSync(fakeBin, { recursive: true });
	const codesignLog = join(root, "codesign-calls.jsonl");
	const xcrunLog = join(root, "xcrun-calls.jsonl");
	const codesignShim = join(fakeBin, "codesign");
	writeFileSync(
		codesignShim,
		`#!/bin/sh\nprintf '%s\\n' "$(${process.execPath} -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@")" >> "${codesignLog}"\nexit 0\n`,
	);
	chmodSync(codesignShim, 0o755);

	const xcrunShim = join(fakeBin, "xcrun");
	writeFileSync(
		xcrunShim,
		`#!/bin/sh\n${process.execPath} -e '
import { appendFileSync, existsSync, statSync } from "node:fs";
const args = process.argv.slice(1);
const submitArchiveExists = args[0] === "notarytool" && args[1] === "submit" ? existsSync(args[2]) && statSync(args[2]).size > 0 : null;
appendFileSync("${xcrunLog}", JSON.stringify({ args, submitArchiveExists }) + "\\n");
if (process.env.FAKE_XCRUN_FAIL === "1" && args[0] === "notarytool") process.exit(1);
' -- "$@"\n`,
	);
	chmodSync(xcrunShim, 0o755);

	const dittoShim = join(fakeBin, "ditto");
	writeFileSync(
		dittoShim,
		'#!/bin/sh\nif [ "$1" = "-c" ]; then\n  shift\n  exec /usr/bin/ditto -c --zlibCompressionLevel 0 "$@"\nfi\nexec /usr/bin/ditto "$@"\n',
		{ mode: 0o755 },
	);

	const outDir = join(root, "out-ok");
	const okRes = runScript(
		PACKAGE_DESKTOP_SCRIPT,
		[
			"--electron",
			electronApp,
			"--app-dir",
			distribution,
			"--host-cli",
			hostCli,
			"--out-dir",
			outDir,
			"--identity",
			"Developer ID Application: Hudson Test (TEAM123456)",
			"--notarize-profile",
			"hudson-notary-profile",
		],
		{
			HUDSON_CODESIGN_IDENTITY: "",
			PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
		},
	);
	expect(okRes.exitCode, okRes.stderr).toBe(0);
	const summary = JSON.parse(okRes.stdout) as { readonly root: string };

	const xcrunCalls = readFileSync(xcrunLog, "utf8")
		.trim()
		.split("\n")
		.map(
			(line) =>
				JSON.parse(line) as {
					readonly args: readonly string[];
					readonly submitArchiveExists: boolean | null;
				},
		);
	expect(xcrunCalls).toHaveLength(3);
	expect(xcrunCalls[0]?.args.slice(0, 2)).toEqual(["notarytool", "submit"]);
	expect(xcrunCalls[0]?.args[2]).toEndWith(".notarize.zip");
	expect(xcrunCalls[0]?.args.slice(3)).toEqual([
		"--keychain-profile",
		"hudson-notary-profile",
		"--wait",
	]);
	expect(xcrunCalls[0]?.submitArchiveExists).toBe(true);
	expect(xcrunCalls[1]?.args).toEqual(["stapler", "staple", summary.root]);
	expect(xcrunCalls[2]?.args).toEqual(["stapler", "validate", summary.root]);
	expect((await readdir(outDir)).filter((entry) => entry.endsWith(".notarize.zip"))).toEqual([]);

	const codesignCalls = readFileSync(codesignLog, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as readonly string[]);
	expect(
		codesignCalls.some(
			(argv) =>
				argv.includes("--options") &&
				argv.includes("runtime") &&
				argv.includes("--timestamp") &&
				argv.includes("Developer ID Application: Hudson Test (TEAM123456)"),
		),
	).toBe(true);

	const outFailDir = join(root, "out-fail");
	const failRes = runScript(
		PACKAGE_DESKTOP_SCRIPT,
		[
			"--electron",
			electronApp,
			"--app-dir",
			distribution,
			"--host-cli",
			hostCli,
			"--out-dir",
			outFailDir,
			"--identity",
			"Developer ID Application: Hudson Test (TEAM123456)",
			"--notarize-profile",
			"hudson-notary-profile",
		],
		{
			HUDSON_CODESIGN_IDENTITY: "",
			FAKE_XCRUN_FAIL: "1",
			PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
		},
	);
	expect(failRes.exitCode).not.toBe(0);
	expect(failRes.stderr).toContain("xcrun failed");
	expect((await readdir(outFailDir)).filter((entry) => entry.endsWith(".notarize.zip"))).toEqual(
		[],
	);
}, 60_000);
