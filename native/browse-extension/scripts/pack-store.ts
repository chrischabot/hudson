import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { deflateRawSync } from "node:zlib";
import { env as inherited, hash, spawnSync } from "bun";

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");
const release = join(root, "release");

const NAME = "Hudson Browse";
const PERMISSIONS = [
	"alarms",
	"debugger",
	"notifications",
	"scripting",
	"storage",
	"tabGroups",
	"tabs",
	"webNavigation",
];
const HOST_PERMISSIONS = ["<all_urls>"];
const ICON_SIZES = ["16", "32", "48", "128"];
const PACKED_EXTENSIONS = new Set([".html", ".js", ".css", ".png", ".svg", ".json", ".woff2"]);
const EXCLUDED_FILES = new Set(["relay-pairing.json"]);
const DOS_DATE = (1 << 5) | 1;
const DOS_TIME = 0;

type Manifest = {
	manifest_version?: unknown;
	name?: unknown;
	description?: unknown;
	version?: unknown;
	key?: unknown;
	icons?: Record<string, string>;
	action?: { default_icon?: Record<string, string> };
	background?: { service_worker?: unknown };
	options_ui?: { page?: unknown };
	permissions?: unknown;
	host_permissions?: unknown;
};

function fail(message: string): never {
	console.error(`pack-store: ${message}`);
	process.exit(1);
}

function sourceDateEpoch() {
	const given = process.env.SOURCE_DATE_EPOCH?.trim();
	if (given) {
		if (!/^\d+$/.test(given)) fail(`SOURCE_DATE_EPOCH must be whole seconds, got ${given}`);
		return given;
	}
	const log = spawnSync(["git", "log", "-1", "--format=%ct", "--", "."], {
		cwd: root,
		env: inherited,
		stdout: "pipe",
		stderr: "pipe",
	});
	const epoch = log.stdout.toString().trim();
	if (log.exitCode !== 0 || !/^\d+$/.test(epoch))
		fail("set SOURCE_DATE_EPOCH: no git commit dates this extension");
	return epoch;
}

function build(epoch: string) {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(inherited))
		if (
			value !== undefined &&
			name !== "OPENCODE_BROWSER_BUILD" &&
			name !== "OPENCODE_BROWSER_TEST_HOOKS"
		)
			env[name] = value;
	env.SOURCE_DATE_EPOCH = epoch;
	const vite = join(root, "node_modules", ".bin", "vite");
	for (const args of [["build"], ["build", "-c", "vite.content.config.ts"]]) {
		const run = spawnSync([vite, ...args, "--logLevel", "warn"], {
			cwd: root,
			env,
			stdout: "inherit",
			stderr: "inherit",
		});
		if (run.exitCode !== 0) fail(`vite ${args.join(" ")} exited with ${run.exitCode}`);
	}
}

function exists(path: string) {
	try {
		return statSync(join(dist, path)).isFile();
	} catch {
		return false;
	}
}

function sameSet(actual: unknown, expected: string[]) {
	return (
		Array.isArray(actual) &&
		actual.length === expected.length &&
		[...actual].sort().every((value, index) => value === [...expected].sort()[index])
	);
}

function validate(manifest: Manifest) {
	if (manifest.manifest_version !== 3) fail("manifest_version must be 3");
	if (manifest.name !== NAME) fail(`name must be "${NAME}", got ${JSON.stringify(manifest.name)}`);
	if (typeof manifest.description !== "string" || manifest.description.length === 0)
		fail("description is missing");
	if (manifest.description.length > 132)
		fail(`description is ${manifest.description.length} characters; the store allows 132`);
	if (typeof manifest.version !== "string" || !/^\d+(\.\d+){0,3}$/.test(manifest.version))
		fail(`version ${JSON.stringify(manifest.version)} is not a Chrome version string`);
	for (const size of ICON_SIZES) {
		const icon = manifest.icons?.[size];
		if (!icon || !exists(icon)) fail(`icon ${size} is missing from dist`);
	}
	for (const [size, icon] of Object.entries(manifest.action?.default_icon ?? {}))
		if (!exists(icon)) fail(`toolbar icon ${size} (${icon}) is missing from dist`);
	const worker = manifest.background?.service_worker;
	if (typeof worker !== "string" || !exists(worker)) fail("background service worker is missing");
	const options = manifest.options_ui?.page;
	if (typeof options !== "string" || !exists(options)) fail("options page is missing");
	if (!sameSet(manifest.permissions, PERMISSIONS))
		fail(
			`permissions must be exactly ${PERMISSIONS.join(", ")}; got ${JSON.stringify(manifest.permissions)}`,
		);
	if (!sameSet(manifest.host_permissions, HOST_PERMISSIONS))
		fail(`host_permissions must be exactly ${HOST_PERMISSIONS.join(", ")}`);
}

function files(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) return files(path);
		return entry.isFile() ? [relative(dist, path).split(sep).join("/")] : [];
	});
}

function packable(path: string) {
	const name = path.slice(path.lastIndexOf("/") + 1);
	if (EXCLUDED_FILES.has(name) || name.startsWith(".")) return false;
	const dot = name.lastIndexOf(".");
	return dot > 0 && PACKED_EXTENSIONS.has(name.slice(dot));
}

function u16(value: number) {
	const bytes = Buffer.alloc(2);
	bytes.writeUInt16LE(value);
	return bytes;
}

function u32(value: number) {
	const bytes = Buffer.alloc(4);
	bytes.writeUInt32LE(value >>> 0);
	return bytes;
}

function zip(entries: { path: string; data: Buffer }[]) {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const { path, data } of entries) {
		const name = Buffer.from(path, "utf8");
		const deflated = deflateRawSync(data, { level: 9 });
		const stored = deflated.length >= data.length;
		const body = stored ? data : deflated;
		const method = stored ? 0 : 8;
		const crc = hash.crc32(data);
		const shared = Buffer.concat([
			u16(20),
			u16(0x0800),
			u16(method),
			u16(DOS_TIME),
			u16(DOS_DATE),
			u32(crc),
			u32(body.length),
			u32(data.length),
			u16(name.length),
			u16(0),
		]);
		const local = Buffer.concat([u32(0x04034b50), shared, name, body]);
		centrals.push(
			Buffer.concat([
				u32(0x02014b50),
				u16(0x0314),
				shared,
				u16(0),
				u16(0),
				u16(0),
				u32((0o100644 << 16) >>> 0),
				u32(offset),
				name,
			]),
		);
		locals.push(local);
		offset += local.length;
	}
	const central = Buffer.concat(centrals);
	const end = Buffer.concat([
		u32(0x06054b50),
		u16(0),
		u16(0),
		u16(entries.length),
		u16(entries.length),
		u32(central.length),
		u32(offset),
		u16(0),
	]);
	return Buffer.concat([...locals, central, end]);
}

const epoch = sourceDateEpoch();
if (!process.argv.includes("--no-build")) build(epoch);

const manifest = JSON.parse(readFileSync(join(dist, "manifest.json"), "utf8")) as Manifest;
validate(manifest);
const { key: _key, ...storeManifest } = manifest;

const background = readFileSync(join(dist, String(manifest.background?.service_worker)), "utf8");
if (background.includes("__opencodeBrowserTest")) fail("the build carries test hooks");

const paths = files(dist)
	.filter((path) => path !== "manifest.json" && packable(path))
	.sort();
const skipped = files(dist).filter((path) => path !== "manifest.json" && !packable(path));
if (skipped.length) console.log(`pack-store: left out ${skipped.sort().join(", ")}`);

const entries = [
	{ path: "manifest.json", data: Buffer.from(`${JSON.stringify(storeManifest, null, "\t")}\n`) },
	...paths.map((path) => ({ path, data: readFileSync(join(dist, path)) })),
];
const archive = zip(entries);
mkdirSync(release, { recursive: true });
const output = join(release, `hudson-browse-${manifest.version}.zip`);
writeFileSync(output, archive);
const digest = createHash("sha256").update(archive).digest("hex");
writeFileSync(`${output}.sha256`, `${digest}  hudson-browse-${manifest.version}.zip\n`);
console.log(`${relative(root, output)}  ${entries.length} files, ${archive.length} bytes`);
console.log(`sha256 ${digest}`);
console.log(`SOURCE_DATE_EPOCH ${epoch}`);
