import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import type { ReleaseTarget, StandardReleaseChannel } from "@hudson/protocol/release";
import { type SignedReleaseFiles, signRelease } from "@hudson/protocol/release-signing";
import {
	auditElectronV1Fuses,
	DESKTOP_V1_FUSE_VERSION,
	DESKTOP_V1_FUSES,
	type DesktopV1FuseAuditResult,
	type DesktopV1FuseName,
} from "./fuses-and-packaging.ts";

// external(electron/fuses wire): sentinel, then a version byte (1), a length byte, then one '0'/'1'/'r' byte per fuse in this order.
const FUSE_SENTINEL = new TextEncoder().encode("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX");
const FUSE_ORDER: readonly (DesktopV1FuseName | undefined)[] = [
	"runAsNode",
	"enableCookieEncryption",
	"enableNodeOptionsEnvironmentVariable",
	"enableNodeCliInspectArguments",
	"enableEmbeddedAsarIntegrityValidation",
	"onlyLoadAppFromAsar",
	"loadBrowserProcessSpecificV8Snapshot",
	"grantFileProtocolExtraPrivileges",
];
const ASAR_BLOCK = 4 * 1024 * 1024;
const MACOS_ENTITLEMENTS_DIR = new URL("../../../native/macos/", import.meta.url).pathname;

interface MacEntitlementsPaths {
	readonly main: string;
	readonly helper: string;
	readonly host: string;
}

function resolveMacEntitlements(): MacEntitlementsPaths {
	const paths: MacEntitlementsPaths = {
		main: join(MACOS_ENTITLEMENTS_DIR, "hudson.entitlements"),
		helper: join(MACOS_ENTITLEMENTS_DIR, "hudson-helper.entitlements"),
		host: join(MACOS_ENTITLEMENTS_DIR, "hudson-host.entitlements"),
	};
	for (const path of [paths.main, paths.helper, paths.host]) {
		if (!existsSync(path)) throw new Error(`Missing macOS entitlements file: ${path}`);
	}
	return paths;
}

function isMachOFile(filePath: string): boolean {
	const stat = lstatSync(filePath);
	if (!stat.isFile() || stat.size < 8) return false;
	const fd = openSync(filePath, "r");
	try {
		const header = Buffer.allocUnsafe(8);
		if (readSync(fd, header, 0, 8, 0) < 8) return false;
		const magic = header.readUInt32BE(0);
		if (
			magic === 0xfeedface ||
			magic === 0xcefaedfe ||
			magic === 0xfeedfacf ||
			magic === 0xcffaedfe ||
			magic === 0xcafebabf ||
			magic === 0xbfbafeca
		) {
			return true;
		}
		if (magic === 0xcafebabe || magic === 0xbebafeca) {
			const count = magic === 0xcafebabe ? header.readUInt32BE(4) : header.readUInt32LE(4);
			return count >= 1 && count <= 20;
		}
		return false;
	} finally {
		closeSync(fd);
	}
}

function walkFilesNoSymlink(
	dir: string,
	skipNames: ReadonlySet<string>,
	out: string[] = [],
): string[] {
	if (!existsSync(dir)) return out;
	for (const name of readdirSync(dir).sort()) {
		if (skipNames.has(name)) continue;
		const full = join(dir, name);
		const stat = lstatSync(full);
		if (stat.isSymbolicLink()) continue;
		if (stat.isDirectory()) walkFilesNoSymlink(full, skipNames, out);
		else if (stat.isFile()) out.push(full);
	}
	return out;
}

function sortDeepestFirst(paths: readonly string[]): string[] {
	return [...paths].sort((a, b) => {
		const depthDiff = b.split("/").length - a.split("/").length;
		return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
	});
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const run = (argv: readonly string[]) => {
	const result = Bun.spawnSync([...argv], { stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0)
		throw new Error(`${argv[0]} failed: ${new TextDecoder().decode(result.stderr).trim()}`);
	return new TextDecoder().decode(result.stdout);
};

interface AsarEntry {
	readonly files?: Record<string, AsarEntry>;
	readonly size?: number;
	readonly offset?: string;
	readonly integrity?: {
		readonly algorithm: "SHA256";
		readonly hash: string;
		readonly blockSize: number;
		readonly blocks: readonly string[];
	};
}

function writeAsar(source: string, destination: string): { readonly headerHash: string } {
	const chunks: Uint8Array[] = [];
	let offset = 0;
	const walk = (dir: string): Record<string, AsarEntry> => {
		const files: Record<string, AsarEntry> = {};
		for (const name of readdirSync(dir).sort()) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) {
				files[name] = { files: walk(path) };
				continue;
			}
			const bytes = new Uint8Array(readFileSync(path));
			const blocks: string[] = [];
			for (let start = 0; start < Math.max(bytes.byteLength, 1); start += ASAR_BLOCK)
				blocks.push(sha256(bytes.subarray(start, start + ASAR_BLOCK)));
			files[name] = {
				size: bytes.byteLength,
				offset: String(offset),
				integrity: { algorithm: "SHA256", hash: sha256(bytes), blockSize: ASAR_BLOCK, blocks },
			};
			chunks.push(bytes);
			offset += bytes.byteLength;
		}
		return files;
	};
	const header = JSON.stringify({ files: walk(source) });
	const headerBytes = new TextEncoder().encode(header);
	const aligned = (headerBytes.byteLength + 3) & ~3;
	// external(chromium Pickle): asar = size pickle (payload uint32 header length) + header pickle (payload length, string length, string, 4-byte padding) + file bytes.
	const headerPickle = new Uint8Array(8 + aligned);
	const headerView = new DataView(headerPickle.buffer);
	headerView.setUint32(0, 4 + aligned, true);
	headerView.setUint32(4, headerBytes.byteLength, true);
	headerPickle.set(headerBytes, 8);
	const sizePickle = new Uint8Array(8);
	const sizeView = new DataView(sizePickle.buffer);
	sizeView.setUint32(0, 4, true);
	sizeView.setUint32(4, headerPickle.byteLength, true);
	writeFileSync(destination, Buffer.concat([sizePickle, headerPickle, ...chunks]));
	return { headerHash: sha256(headerBytes) };
}

const fuseWire = (binary: Uint8Array) => {
	const at = Buffer.from(binary).indexOf(Buffer.from(FUSE_SENTINEL));
	if (at < 0) throw new Error("The Electron binary has no fuse wire.");
	const start = at + FUSE_SENTINEL.byteLength;
	if (binary[start] !== 1)
		throw new Error(`Unsupported Electron fuse wire version ${binary[start]}.`);
	return { start: start + 2, length: binary[start + 1] ?? 0 };
};

export function readElectronFuses(binaryPath: string): Partial<Record<DesktopV1FuseName, boolean>> {
	const binary = new Uint8Array(readFileSync(binaryPath));
	const wire = fuseWire(binary);
	const observed: Partial<Record<DesktopV1FuseName, boolean>> = {};
	FUSE_ORDER.forEach((name, index) => {
		const value = binary[wire.start + index];
		if (name !== undefined && index < wire.length && value !== 0x72)
			observed[name] = value === 0x31;
	});
	return observed;
}

function flipElectronFuses(binaryPath: string): void {
	const binary = new Uint8Array(readFileSync(binaryPath));
	const wire = fuseWire(binary);
	FUSE_ORDER.forEach((name, index) => {
		if (name === undefined || index >= wire.length) return;
		if (binary[wire.start + index] === 0x72)
			throw new Error(`The ${name} fuse was removed from this Electron.`);
		binary[wire.start + index] = DESKTOP_V1_FUSES[name] ? 0x31 : 0x30;
	});
	writeFileSync(binaryPath, binary);
}

// external(electron): SwiftShader draws WebGL where there is no graphics chip. A Mac draws through Metal, and Electron turns WebGL off there without a chip, so nothing opens it.
const dropSoftwareVulkan = (root: string) => {
	const libraries = join(
		root,
		"Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries",
	);
	for (const name of ["libvk_swiftshader.dylib", "vk_swiftshader_icd.json"])
		rmSync(join(libraries, name), { force: true });
};

// invariant(mission-control-07): the host finds the screens it serves in owner-rooms beside its own binary, so an app packaged without them installs, signs and never opens a room.
function bundleHostCli(
	resources: string,
	source: string,
	ownerRooms: string,
	bundleId: string,
): string {
	if (process.platform !== "darwin") {
		mkdirSync(join(resources, "host"), { recursive: true });
		cpSync(ownerRooms, join(resources, "host", "owner-rooms"), { recursive: true });
		const target = join(resources, "host", "hudson");
		copyFileSync(source, target);
		chmodSync(target, 0o755);
		return target;
	}
	const contents = join(resources, "host", "Hudson Host.app", "Contents");
	mkdirSync(join(contents, "MacOS"), { recursive: true });
	cpSync(ownerRooms, join(contents, "Resources", "owner-rooms"), { recursive: true });
	symlinkSync("../Resources/owner-rooms", join(contents, "MacOS", "owner-rooms"));
	const target = join(contents, "MacOS", "hudson");
	copyFileSync(source, target);
	chmodSync(target, 0o755);
	const version = run([target, "--version", "--json"]);
	writeFileSync(
		join(contents, "Info.plist"),
		`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>hudson</string>
<key>CFBundleIdentifier</key><string>${bundleId}.host</string>
<key>CFBundleName</key><string>Hudson Host</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>${(JSON.parse(version) as { readonly version: string }).version}</string>
<key>LSUIElement</key><true/>
</dict></plist>
`,
	);
	return target;
}

interface PackagedDesktop {
	readonly root: string;
	readonly executable: string;
	readonly hostCli: string;
	readonly fuses: DesktopV1FuseAuditResult;
	readonly signature: string;
}

interface PackageDesktopOptions {
	readonly electron: string;
	readonly distribution: string;
	readonly hostCli: string;
	readonly ownerRooms?: string;
	readonly outDir: string;
	readonly identity?: string;
	readonly adHoc?: boolean;
	readonly bundleId?: string;
	readonly notarizeProfile?: string;
}

function resolveMacSigningConfig(options: {
	readonly identity?: string;
	readonly adHoc?: boolean;
	readonly notarizeProfile?: string;
}): { readonly identity: string; readonly notarizeProfile?: string } {
	const rawIdentity = options.identity?.trim();
	const adHoc = options.adHoc === true;
	if (rawIdentity === "-" && !adHoc) {
		throw new Error(
			'Ad-hoc signing requires adHoc: true (--ad-hoc). Refusing implicit "-" signing identity.',
		);
	}
	if (adHoc && rawIdentity && rawIdentity !== "-") {
		throw new Error("Cannot combine adHoc: true (--ad-hoc) with a signing identity.");
	}
	if (!adHoc && !rawIdentity) {
		throw new Error(
			"macOS packaging requires a signing identity (--identity or HUDSON_CODESIGN_IDENTITY) or explicit adHoc: true (--ad-hoc).",
		);
	}
	const identity = adHoc ? "-" : (rawIdentity as string);
	const notarizeProfile = options.notarizeProfile?.trim();
	if (options.notarizeProfile !== undefined && !notarizeProfile) {
		throw new Error("notarizeProfile (--notarize-profile) must be a non-empty keychain profile.");
	}
	if (notarizeProfile && (adHoc || identity === "-")) {
		throw new Error("macOS notarization requires a non-ad-hoc Developer ID signing identity.");
	}
	return { identity, ...(notarizeProfile ? { notarizeProfile } : {}) };
}

function signMacBundleInsideOut(
	root: string,
	identity: string,
	entitlements: MacEntitlementsPaths,
): readonly string[] {
	const verifiedTargets: string[] = [];
	const signTarget = (target: string, entitlementPlist?: string) => {
		run([
			"codesign",
			"--force",
			...(identity === "-" ? [] : ["--options", "runtime", "--timestamp"]),
			...(entitlementPlist ? ["--entitlements", entitlementPlist] : []),
			"--sign",
			identity,
			target,
		]);
	};

	const contents = join(root, "Contents");
	const frameworksDir = join(contents, "Frameworks");
	const signedApps: string[] = [];

	const signFramework = (fwPath: string) => {
		const fwName = basename(fwPath, ".framework");
		const versionsDir = join(fwPath, "Versions");
		const versionMainBinaries = new Set<string>();
		if (existsSync(versionsDir)) {
			for (const ver of readdirSync(versionsDir).sort()) {
				const verDir = join(versionsDir, ver);
				if (lstatSync(verDir).isSymbolicLink() || !lstatSync(verDir).isDirectory()) continue;
				const candidate = join(verDir, fwName);
				if (existsSync(candidate) && isMachOFile(candidate)) versionMainBinaries.add(candidate);
			}
		} else {
			const candidate = join(fwPath, fwName);
			if (existsSync(candidate) && isMachOFile(candidate)) versionMainBinaries.add(candidate);
		}
		const innerMachOs = walkFilesNoSymlink(fwPath, new Set(["_CodeSignature"])).filter(
			(file) => !versionMainBinaries.has(file) && isMachOFile(file),
		);
		for (const inner of sortDeepestFirst(innerMachOs)) signTarget(inner);
		for (const mainBin of [...versionMainBinaries].sort()) signTarget(mainBin);
		signTarget(fwPath);
	};

	const signNestedApp = (appPath: string, entitlementPlist: string) => {
		const appContents = join(appPath, "Contents");
		const appFrameworks = join(appContents, "Frameworks");
		if (existsSync(appFrameworks)) {
			for (const entry of readdirSync(appFrameworks).sort()) {
				const full = join(appFrameworks, entry);
				if (lstatSync(full).isSymbolicLink()) continue;
				if (entry.endsWith(".framework")) signFramework(full);
				else if (entry.endsWith(".app")) signNestedApp(full, entitlements.helper);
				else if (isMachOFile(full)) signTarget(full);
			}
		}
		const innerMachOs = walkFilesNoSymlink(
			appContents,
			new Set(["_CodeSignature", "MacOS", "Frameworks"]),
		).filter((file) => isMachOFile(file));
		for (const inner of sortDeepestFirst(innerMachOs)) signTarget(inner);
		signTarget(appPath, entitlementPlist);
		signedApps.push(appPath);
	};

	if (existsSync(frameworksDir)) {
		const looseMachOs: string[] = [];
		const frameworkBundles: string[] = [];
		const helperApps: string[] = [];
		for (const entry of readdirSync(frameworksDir).sort()) {
			const full = join(frameworksDir, entry);
			const stat = lstatSync(full);
			if (stat.isSymbolicLink()) continue;
			if (entry.endsWith(".framework") && stat.isDirectory()) frameworkBundles.push(full);
			else if (entry.endsWith(".app") && stat.isDirectory()) helperApps.push(full);
			else if (stat.isDirectory()) {
				for (const nested of walkFilesNoSymlink(full, new Set(["_CodeSignature"]))) {
					if (isMachOFile(nested)) looseMachOs.push(nested);
				}
			} else if (isMachOFile(full)) looseMachOs.push(full);
		}
		for (const loose of sortDeepestFirst(looseMachOs)) signTarget(loose);
		for (const fw of frameworkBundles) signFramework(fw);
		for (const helper of helperApps) signNestedApp(helper, entitlements.helper);
	}

	const extraMachOs = walkFilesNoSymlink(
		contents,
		new Set(["_CodeSignature", "Frameworks", "MacOS", "host"]),
	).filter((file) => isMachOFile(file));
	for (const extra of sortDeepestFirst(extraMachOs)) signTarget(extra);

	const hostDir = join(contents, "Resources", "host");
	if (existsSync(hostDir)) {
		for (const entry of readdirSync(hostDir).sort()) {
			const full = join(hostDir, entry);
			const stat = lstatSync(full);
			if (stat.isSymbolicLink()) continue;
			if (entry.endsWith(".app") && stat.isDirectory()) signNestedApp(full, entitlements.host);
			else if (isMachOFile(full)) signTarget(full, entitlements.host);
		}
	}

	signTarget(root, entitlements.main);
	for (const bundle of [...signedApps, root]) {
		run(["codesign", "--verify", "--strict", "--verbose=2", bundle]);
		verifiedTargets.push(bundle);
	}
	return verifiedTargets;
}

function notarizeMacBundle(root: string, outDir: string, profile: string): void {
	const archive = join(
		outDir,
		`${basename(root, ".app")}-${process.pid}-${Date.now()}.notarize.zip`,
	);
	try {
		run(["ditto", "-c", "-k", "--keepParent", root, archive]);
		run(["xcrun", "notarytool", "submit", archive, "--keychain-profile", profile, "--wait"]);
	} finally {
		rmSync(archive, { force: true });
	}
	run(["xcrun", "stapler", "staple", root]);
	run(["xcrun", "stapler", "validate", root]);
}

export function packageDesktop(options: PackageDesktopOptions): PackagedDesktop {
	if (process.platform !== "darwin" && process.platform !== "linux")
		throw new Error("Desktop packaging runs on macOS and Linux.");
	const mac = process.platform === "darwin";
	if (!mac && options.notarizeProfile !== undefined) {
		throw new Error("macOS notarization is only supported on macOS.");
	}
	const signing = mac ? resolveMacSigningConfig(options) : undefined;
	const entitlements = mac ? resolveMacEntitlements() : undefined;
	if (!existsSync(options.electron)) {
		throw new Error(`Electron bundle not found: ${options.electron}`);
	}
	if (!existsSync(options.distribution)) {
		throw new Error(`Desktop distribution directory not found: ${options.distribution}`);
	}
	if (!existsSync(options.hostCli)) {
		throw new Error(`Compiled host CLI binary not found: ${options.hostCli}`);
	}
	const ownerRooms = options.ownerRooms ?? join(dirname(options.hostCli), "owner-rooms");
	if (!existsSync(join(ownerRooms, "web", "room-assets.json"))) {
		throw new Error(
			`Owner rooms not found: ${ownerRooms}. Build them with bun run build:rooms, or name them with --owner-rooms.`,
		);
	}
	mkdirSync(options.outDir, { recursive: true });
	const root = join(options.outDir, mac ? "Hudson.app" : "hudson");
	rmSync(root, { recursive: true, force: true });
	run(mac ? ["ditto", options.electron, root] : ["cp", "-R", options.electron, root]);
	const resources = mac ? join(root, "Contents", "Resources") : join(root, "resources");
	rmSync(join(resources, "default_app.asar"), { force: true });
	if (mac) dropSoftwareVulkan(root);
	const { headerHash } = writeAsar(options.distribution, join(resources, "app.asar"));
	const fuseBinary = mac
		? join(root, "Contents", "Frameworks", "Electron Framework.framework", "Electron Framework")
		: join(root, "electron");
	flipElectronFuses(fuseBinary);
	const executable = mac ? join(root, "Contents", "MacOS", "Hudson") : join(root, "electron");
	if (mac) renameSync(join(root, "Contents", "MacOS", "Electron"), executable);
	const hostCli = bundleHostCli(
		resources,
		options.hostCli,
		ownerRooms,
		options.bundleId ?? "app.hudson.desktop",
	);
	if (mac && signing && entitlements) {
		const plist = join(root, "Contents", "Info.plist");
		const set = (key: string, json: unknown) =>
			run(["plutil", "-replace", key, "-json", JSON.stringify(json), plist]);
		set("CFBundleExecutable", "Hudson");
		set("CFBundleName", "Hudson");
		set("CFBundleDisplayName", "Hudson");
		set(
			"NSMicrophoneUsageDescription",
			"Hudson uses the microphone for voice conversations and dictation when you start them.",
		);
		set("CFBundleIdentifier", options.bundleId ?? "app.hudson.desktop");
		set("CFBundleURLTypes", [{ CFBundleURLName: "Hudson", CFBundleURLSchemes: ["hudson"] }]);
		set("ElectronAsarIntegrity", {
			"Resources/app.asar": { algorithm: "SHA256", hash: headerHash },
		});
		signMacBundleInsideOut(root, signing.identity, entitlements);
		if (signing.notarizeProfile) {
			notarizeMacBundle(root, options.outDir, signing.notarizeProfile);
		}
	}
	const signature = mac
		? new TextDecoder().decode(
				Bun.spawnSync(["codesign", "-dv", "--verbose=2", root], { stdout: "pipe", stderr: "pipe" })
					.stderr,
			)
		: "";
	return {
		root,
		executable,
		hostCli,
		fuses: auditElectronV1Fuses(readElectronFuses(fuseBinary), DESKTOP_V1_FUSE_VERSION),
		signature,
	};
}

export function packDesktopArtifact(root: string, destination: string) {
	run(["tar", "-czf", destination, "-C", root, "."]);
	const bytes = new Uint8Array(readFileSync(destination));
	return { sha256: sha256(bytes), bytes: bytes.byteLength };
}

export function signDesktopRelease(input: {
	readonly origin: string;
	readonly version: string;
	readonly minFrom: string;
	readonly channel: StandardReleaseChannel;
	readonly target: ReleaseTarget;
	readonly artifact: string;
	readonly key: { readonly keyId: string; readonly privateKey: CryptoKey };
	readonly previousManifestUrl?: string;
	readonly releasedAt: string;
	readonly notes?: string;
}): Promise<SignedReleaseFiles> {
	const { artifact, ...release } = input;
	return signRelease({
		...release,
		feedChannel: `desktop-${input.channel}`,
		manifestName: "desktop-manifest.json",
		artifactName: basename(artifact),
		artifactBytes: new Uint8Array(readFileSync(artifact)),
	});
}

const USAGE = [
	"Usage:",
	"  package-desktop --electron <Electron.app|dir> --app-dir <distribution> --host-cli <hudson> --out-dir <dir> [--owner-rooms <dir>] [--identity <id> | --ad-hoc] [--bundle-id <id>] [--notarize-profile <profile>]",
	"  package-desktop <Electron.app|dir> <distribution> <hudson> <out-dir> [--identity <id> | --ad-hoc]",
].join("\n");

function parsePackageDesktopCliArgs(argv: readonly string[]): PackageDesktopOptions | "help" {
	const { values, positionals } = parseArgs({
		args: [...argv],
		allowPositionals: true,
		options: {
			electron: { type: "string" },
			"app-dir": { type: "string" },
			"host-cli": { type: "string" },
			"out-dir": { type: "string" },
			"owner-rooms": { type: "string" },
			identity: { type: "string" },
			"ad-hoc": { type: "boolean" },
			"bundle-id": { type: "string" },
			"notarize-profile": { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) return "help";
	if (positionals.length > 4) {
		throw new Error(`Unexpected positional arguments.\n${USAGE}`);
	}
	const electron = values.electron ?? positionals[0];
	const distribution = values["app-dir"] ?? positionals[1];
	const hostCli = values["host-cli"] ?? positionals[2];
	const outDir = values["out-dir"] ?? positionals[3];
	if (!electron || !distribution || !hostCli || !outDir) {
		throw new Error(`Missing required packaging arguments.\n${USAGE}`);
	}
	if (values.identity !== undefined && values["ad-hoc"]) {
		throw new Error("Cannot combine --identity and --ad-hoc.");
	}
	const envIdentity = process.env.HUDSON_CODESIGN_IDENTITY?.trim();
	const identity = values.identity ?? (values["ad-hoc"] ? undefined : envIdentity || undefined);
	return {
		electron,
		distribution,
		hostCli,
		outDir,
		...(values["owner-rooms"] !== undefined ? { ownerRooms: values["owner-rooms"] } : {}),
		...(identity !== undefined ? { identity } : {}),
		...(values["ad-hoc"] ? { adHoc: true } : {}),
		...(values["bundle-id"] !== undefined ? { bundleId: values["bundle-id"] } : {}),
		...(values["notarize-profile"] !== undefined
			? { notarizeProfile: values["notarize-profile"] }
			: {}),
	};
}

if (import.meta.main) {
	try {
		const parsed = parsePackageDesktopCliArgs(process.argv.slice(2));
		if (parsed === "help") {
			process.stdout.write(`${USAGE}\n`);
			process.exit(0);
		}
		const packaged = packageDesktop(parsed);
		if (!packaged.fuses.ok) {
			throw new Error(`Fuse audit failed: ${JSON.stringify(packaged.fuses.mismatches)}`);
		}
		process.stdout.write(
			`${JSON.stringify({ root: packaged.root, executable: packaged.executable, hostCli: packaged.hostCli, fuses: packaged.fuses })}\n`,
		);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	}
}
