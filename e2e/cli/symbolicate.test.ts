import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../..");
let scratch = "";

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

const hudson = (...args: string[]) => {
	const run = Bun.spawnSync([process.execPath, join(REPO, "apps/cli/src/main.ts"), ...args], {
		env: { PATH: "/usr/bin:/bin", HUDSON_HOME: join(scratch, "home") },
		stdout: "pipe",
		stderr: "pipe",
	});
	return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
};

beforeAll(async () => {
	scratch = await mkdtemp(join(tmpdir(), "hh-symbolicate-"));
}, 30000);

afterAll(async () => {
	await rm(scratch, { recursive: true, force: true });
}, 30000);

test(
	"hudson symbolicate rewrites a release crash's compiled frames from the release's checksummed source maps",
	async () => {
		const source = join(scratch, "crash.ts");
		await writeFile(
			source,
			'function deep(n: number): never {\n\tif (n === 0) throw new Error("boom from source");\n\treturn deep(n - 1);\n}\ndeep(2);\n',
		);
		const mapped = await Bun.build({
			entrypoints: [source],
			compile: { outfile: join(scratch, "mapped", "crash") },
			sourcemap: "external",
			minify: true,
		});
		const shipped = await Bun.build({
			entrypoints: [source],
			compile: { outfile: join(scratch, "release", "crash") },
			minify: true,
		});
		expect([mapped.success, shipped.success]).toEqual([true, true]);

		const crashed = Bun.spawnSync([join(scratch, "release", "crash")], {
			env: { NO_COLOR: "1" },
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(crashed.exitCode).toBe(1);
		const stderr = crashed.stderr.toString();
		expect(Bun.stripANSI(stderr)).toContain("at e (/$bunfs/root/crash:");

		const executableSha256 = sha256(await readFile(join(scratch, "release", "crash")));
		const map = await readFile(join(scratch, "mapped", "crash.map"));
		const symbols = join(scratch, "reports", "symbols");
		await mkdir(symbols, { recursive: true });
		await writeFile(join(symbols, "crash.map"), map);
		await writeFile(
			join(symbols, "index.json"),
			JSON.stringify({
				schemaVersion: 1,
				commit: "a".repeat(40),
				executableSha256,
				target: "bun-darwin-arm64",
				version: "1.2.3",
				maps: { "crash.map": sha256(map) },
			}),
		);
		const record = join(scratch, "reports", "CRASH.json");
		await writeFile(record, JSON.stringify({ buildId: executableSha256, stderr }));

		const resolved = hudson("symbolicate", record);
		expect({ code: resolved.code, err: resolved.err }).toEqual({ code: 0, err: "" });
		expect(resolved.out).toContain("error: boom from source\n");
		expect(resolved.out).toMatch(
			/\n {6}at e \((?:\.\.\/)*\S*crash\.ts:2:25\)\n {6}at (?:\.\.\/)*\S*crash\.ts:5:1\n/u,
		);
		expect(resolved.out).not.toContain("/$bunfs/root/");

		const elsewhere = join(scratch, "elsewhere.json");
		await writeFile(elsewhere, JSON.stringify({ buildId: executableSha256, stderr }));
		expect(hudson("symbolicate", elsewhere, "--symbols", symbols).out).toBe(resolved.out);

		await writeFile(record, JSON.stringify({ buildId: "f".repeat(64), stderr }));
		expect(hudson("symbolicate", record)).toEqual({
			code: 1,
			out: "",
			err: "Source maps belong to a different Hudson build\n",
		});

		await writeFile(record, JSON.stringify({ buildId: "a".repeat(40), stderr }));
		await writeFile(join(symbols, "crash.map"), Buffer.concat([map, Buffer.from(" ")]));
		expect(hudson("symbolicate", record)).toEqual({
			code: 1,
			out: "",
			err: "Source map checksum mismatch: crash.map\n",
		});

		expect(hudson("symbolicate").code).toBe(64);
		expect(hudson("symbolicate", record, "--symbols").err).toBe(
			"Usage: hudson symbolicate CRASH.json [--symbols DIR]\n",
		);
	},
	{ timeout: 120000 },
);

test(
	"a release Hudson that crashes writes a crash record, and hudson symbolicate resolves its frames with the symbols the release build emitted",
	async () => {
		const release = join(scratch, "shipped");
		const binary = join(release, "hudson");
		const home = join(scratch, "crash-home");
		const env = { PATH: "/usr/bin:/bin", HUDSON_HOME: home };
		const built = Bun.spawnSync(
			[process.execPath, join(REPO, "apps/cli/src/build-release.ts"), binary],
			{
				cwd: REPO,
				env: {
					...env,
					HUDSON_RELEASE_UPDATE_ORIGIN: "https://updates.example",
					HUDSON_RELEASE_PUBLIC_KEYS: JSON.stringify([Buffer.alloc(32, 7).toString("base64url")]),
				},
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		expect({ code: built.exitCode, err: built.stderr.toString() }).toEqual({ code: 0, err: "" });
		const commit = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: REPO })
			.stdout.toString()
			.trim();
		const index = JSON.parse(await readFile(join(release, "symbols", "index.json"), "utf8")) as {
			readonly commit: string;
			readonly executableSha256: string;
			readonly maps: Readonly<Record<string, string>>;
		};
		expect(index.commit).toBe(commit);
		expect(index.executableSha256).toBe(sha256(await readFile(binary)));
		expect(index.maps["hudson.map"]).toMatch(/^[0-9a-f]{64}$/u);

		const crashes = join(home, "crashes");
		const crash = (args: readonly string[], process: string) => {
			const run = Bun.spawnSync([binary, ...args], {
				env: { ...env, HUDSON_INDUCE_CRASH: process },
				stdout: "pipe",
				stderr: "pipe",
			});
			const err = run.stderr.toString();
			expect(run.exitCode).toBe(1);
			const written = /Hudson wrote a crash record to (\S+);/u.exec(err)?.[1];
			expect(written?.startsWith(`${crashes}/`)).toBe(true);
			expect(written?.endsWith(`-${process}.json`)).toBe(true);
			return written ?? "";
		};
		const cliCrash = crash(["status"], "cli");
		const daemonCrash = crash(["daemon", "run"], "daemon");

		const record = JSON.parse(await readFile(cliCrash, "utf8")) as {
			readonly schemaVersion: number;
			readonly process: string;
			readonly buildId: string;
			readonly exitCode: number;
			readonly stderr: string;
		};
		expect(record).toMatchObject({
			schemaVersion: 1,
			process: "cli",
			buildId: commit,
			exitCode: 1,
		});
		expect(record.stderr).toContain(
			"Hudson induced this cli crash because HUDSON_INDUCE_CRASH is set.",
		);
		expect(record.stderr).toContain("/$bunfs/root/");

		for (const written of [cliCrash, daemonCrash]) {
			const resolved = Bun.spawnSync(
				[binary, "symbolicate", written, "--symbols", join(release, "symbols")],
				{ env, stdout: "pipe", stderr: "pipe" },
			);
			expect({ code: resolved.exitCode, err: resolved.stderr.toString() }).toEqual({
				code: 0,
				err: "",
			});
			expect(resolved.stdout.toString()).toMatch(
				/\n {4}at \S+ \((?:\.\.\/)*packages\/telemetry\/src\/crash-record\.ts:\d+:\d+\)\n/u,
			);
		}

		const doctor = Bun.spawnSync([binary, "doctor"], { env, stdout: "pipe", stderr: "pipe" });
		expect(doctor.stdout.toString()).toContain("crashes.recent  2 crash records; newest: ");
	},
	{ timeout: 600000 },
);
