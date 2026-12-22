import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { RELEASE_BUILD_INPUTS } from "@hudson/host/releases";
import { parseTrustedReleaseKeys } from "@hudson/protocol/release-signing";
import { resolveCliVersion } from "./arguments.ts";
import { cliEntrypoints } from "./build-cli.ts";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const fail = (message: string): never => {
	console.error(message);
	process.exit(1);
};

const missing = RELEASE_BUILD_INPUTS.filter((name) => !process.env[name]);
if (missing.length > 0)
	fail(
		`A release build pins its update origin and release keyset; set ${missing.join(" and ")} (an HTTPS origin and a JSON array of Ed25519 public keys).`,
	);
const origin = process.env.HUDSON_RELEASE_UPDATE_ORIGIN ?? "";
const keysJson = process.env.HUDSON_RELEASE_PUBLIC_KEYS ?? "";
if (!URL.canParse(origin) || new URL(origin).protocol !== "https:")
	fail(`HUDSON_RELEASE_UPDATE_ORIGIN must be an HTTPS origin, not ${JSON.stringify(origin)}.`);
try {
	if (parseTrustedReleaseKeys(keysJson).length === 0) throw new Error("the array is empty");
} catch (error) {
	fail(
		`HUDSON_RELEASE_PUBLIC_KEYS is not a valid Ed25519 keyset: ${error instanceof Error ? error.message : String(error)}`,
	);
}

const commit =
	process.env.HUDSON_RELEASE_COMMIT ||
	Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: import.meta.dir, stderr: "ignore" })
		.stdout.toString()
		.trim();
if (!/^[0-9a-f]{40}$/u.test(commit))
	fail(
		"A release build records its commit; run it inside the repository or set HUDSON_RELEASE_COMMIT.",
	);

const outfile = resolve(process.argv[2] ?? join(import.meta.dir, "../dist/hudson"));
const healerOutfile = join(dirname(outfile), "hudson-healer");
const root = resolve(import.meta.dir, "../../..");
const release = (target: string, sourcemap?: "external") =>
	Bun.build({
		root,
		entrypoints: cliEntrypoints(root),
		compile: { outfile: target },
		bytecode: true,
		splitting: true,
		format: "esm",
		external: ["web-tree-sitter", "web-tree-sitter/*"],
		env: "HUDSON_RELEASE_*",
		define: { HUDSON_COMMIT: JSON.stringify(commit) },
		...(sourcemap !== undefined ? { sourcemap } : {}),
	});
const built = await release(outfile);
if (!built.success) fail(built.logs.map(String).join("\n"));

const healerBuilt = await Bun.build({
	root,
	entrypoints: [join(root, "apps/healer/src/main.ts")],
	compile: { outfile: healerOutfile },
	bytecode: true,
	format: "esm",
});
if (!healerBuilt.success) fail(healerBuilt.logs.map(String).join("\n"));

const staging = await mkdtemp(join(tmpdir(), "hudson-symbols-"));
try {
	const mapped = await release(join(staging, basename(outfile)), "external");
	if (!mapped.success) fail(mapped.logs.map(String).join("\n"));
	const symbols = join(dirname(outfile), "symbols");
	await rm(symbols, { recursive: true, force: true });
	await mkdir(symbols, { recursive: true });
	const maps: Record<string, string> = {};
	for (const output of mapped.outputs) {
		if (output.kind !== "sourcemap") continue;
		const bytes = await readFile(output.path);
		maps[basename(output.path)] = sha256(bytes);
		await writeFile(join(symbols, basename(output.path)), bytes);
	}
	await writeFile(
		join(symbols, "index.json"),
		`${JSON.stringify(
			{
				schemaVersion: 1,
				commit,
				executableSha256: sha256(await readFile(outfile)),
				healerSha256: sha256(await readFile(healerOutfile)),
				target: `bun-${process.platform}-${process.arch}`,
				version: resolveCliVersion(),
				maps,
			},
			null,
			2,
		)}\n`,
	);
} finally {
	await rm(staging, { recursive: true, force: true });
}
console.log(outfile);
