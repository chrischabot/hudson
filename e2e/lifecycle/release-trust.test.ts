import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { RELEASE_TRUST_MISSING } from "@hudson/host/releases";
import { toolSession } from "../runner/tool-session.ts";

const REPO = resolve(import.meta.dir, "../..");
const KEY = JSON.stringify([Buffer.alloc(32, 7).toString("base64url")]);
let scratch = "";
let server: ReturnType<typeof Bun.serve> | undefined;
const requested: string[] = [];

beforeAll(async () => {
	scratch = await mkdtemp(join(tmpdir(), "hh-release-trust-"));
	const tls = join(scratch, "tls");
	const openssl = Bun.spawnSync(
		[
			"openssl",
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-days",
			"1",
			"-subj",
			"/CN=127.0.0.1",
			"-keyout",
			`${tls}.key`,
			"-out",
			`${tls}.crt`,
		],
		{ stdout: "ignore", stderr: "pipe" },
	);
	if (openssl.exitCode !== 0) throw new Error(openssl.stderr.toString());
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		tls: { cert: Bun.file(`${tls}.crt`), key: Bun.file(`${tls}.key`) },
		fetch: (request) => {
			requested.push(new URL(request.url).pathname);
			return new Response("missing", { status: 404 });
		},
	});
});

afterAll(async () => {
	await server?.stop(true);
	await rm(scratch, { recursive: true, force: true });
});

const run = async (argv: readonly string[], env: Record<string, string>) => {
	const child = Bun.spawn([...argv], {
		cwd: REPO,
		env: { PATH: "/usr/bin:/bin", HUDSON_HOME: join(scratch, "home"), ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, out, err] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { code, out, err };
};

const buildRelease = (outfile: string, env: Record<string, string>) =>
	run([process.execPath, join(REPO, "apps/cli/src/build-release.ts"), outfile], env);

test("a release build refuses to compile without a valid pinned HTTPS origin and Ed25519 keyset", async () => {
	const outfile = join(scratch, "refused");
	const missing = await buildRelease(outfile, {});
	expect(missing.code).toBe(1);
	expect(missing.err).toContain("set HUDSON_RELEASE_UPDATE_ORIGIN and HUDSON_RELEASE_PUBLIC_KEYS");

	const plain = await buildRelease(outfile, {
		HUDSON_RELEASE_UPDATE_ORIGIN: "http://updates.example",
		HUDSON_RELEASE_PUBLIC_KEYS: KEY,
	});
	expect(plain.code).toBe(1);
	expect(plain.err).toContain("HUDSON_RELEASE_UPDATE_ORIGIN must be an HTTPS origin");

	const empty = await buildRelease(outfile, {
		HUDSON_RELEASE_UPDATE_ORIGIN: "https://updates.example",
		HUDSON_RELEASE_PUBLIC_KEYS: "[]",
	});
	expect(empty.code).toBe(1);
	expect(empty.err).toContain("HUDSON_RELEASE_PUBLIC_KEYS is not a valid Ed25519 keyset");
	expect(existsSync(outfile)).toBe(false);
});

test(
	"an unpinned build refuses to update until HUDSON_UPDATE_ORIGIN and HUDSON_UPDATE_PUBLIC_KEYS are set",
	async () => {
		const origin = `https://127.0.0.1:${server?.port}`;
		const unpinned = await run(
			[process.execPath, join(REPO, "apps/cli/src/main.ts"), "update", "check"],
			{
				HUDSON_UPDATE_ORIGIN: origin,
			},
		);
		expect(unpinned.code).toBe(1);
		expect(unpinned.err).toBe(`${RELEASE_TRUST_MISSING}\n`);
		expect(requested).toEqual([]);
	},
	{ timeout: 60000 },
);

test(
	"a release binary keeps its pinned updates and runs Code Mode from a separate workspace",
	async () => {
		const binary = join(scratch, "hudson");
		const built = await buildRelease(binary, {
			HUDSON_RELEASE_UPDATE_ORIGIN: `https://127.0.0.1:${server?.port}`,
			HUDSON_RELEASE_PUBLIC_KEYS: KEY,
		});
		expect(built.err).toBe("");
		expect(built.code).toBe(0);

		const pinned = await run([binary, "update", "check"], { NODE_TLS_REJECT_UNAUTHORIZED: "0" });
		expect(pinned.err).toContain("feed.json returned HTTP 404");
		expect(pinned.code).toBe(1);
		expect(requested).toContain("/channels/stable/feed.json");

		const marker = `Release 🧭 ${crypto.randomUUID()}`;
		const { outputs } = await toolSession(
			[{ name: "exec", args: { source: 'return (await tools.read({path:"release.txt"})).text;' } }],
			{
				runner: binary,
				prepare: async (dir) => writeFile(join(dir, "release.txt"), marker),
			},
		);
		expect(outputs).toEqual([`     1\t${marker}`]);
	},
	{ timeout: 240000 },
);
