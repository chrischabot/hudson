import { expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { BASELINE_CLI_ROOT_VERBS } from "@hudson/cli";
import * as rpProtocol from "@hudson/protocol/rp";

const REPO_ROOT = resolve(import.meta.dir, "../..");

function walkFiles(dir: string, skipDirs: ReadonlySet<string>, out: string[] = []): string[] {
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			if (skipDirs.has(entry.name)) continue;
			walkFiles(join(dir, entry.name), skipDirs, out);
			continue;
		}
		if (entry.isFile()) out.push(join(dir, entry.name));
	}
	return out;
}

function runCheckInDir(cwd: string): {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
} {
	const proc = Bun.spawnSync([process.execPath, join(cwd, "scripts/check.ts")], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		exitCode: proc.exitCode,
		stdout: new TextDecoder().decode(proc.stdout),
		stderr: new TextDecoder().decode(proc.stderr),
	};
}

test("GAP-001: scripts/check.ts rejects Rule 4 comments, unlisted packages, ../vendor imports, cross-app imports, banned React imports and ambient time in an isolated temp repo", () => {
	const tempRoot = mkdtempSync(join(tmpdir(), "hh-check-guard-"));
	try {
		mkdirSync(join(tempRoot, "scripts"), { recursive: true });
		mkdirSync(join(tempRoot, "packages/protocol/src"), { recursive: true });
		for (const script of [
			"check.ts",
			"check-rules.ts",
			"check-custody-guard.ts",
			"check-model-selector-guard.ts",
			"check-test-guards.ts",
			"typecheck.ts",
		])
			writeFileSync(
				join(tempRoot, "scripts", script),
				readFileSync(join(REPO_ROOT, "scripts", script), "utf8"),
			);
		for (const own of [
			"deadcode",
			"type-escapes",
			"module-size",
			"test-waits",
			"secrets",
			"doc-refs",
			"tlc",
		])
			writeFileSync(join(tempRoot, "scripts", `${own}.ts`), "export {};\n");
		writeFileSync(
			join(tempRoot, "package.json"),
			`${JSON.stringify({ private: true, scripts: { lint: "biome check packages" } }, null, "\t")}\n`,
		);
		writeFileSync(
			join(tempRoot, "biome.json"),
			readFileSync(join(REPO_ROOT, "biome.json"), "utf8"),
		);
		writeFileSync(
			join(tempRoot, ".gitignore"),
			readFileSync(join(REPO_ROOT, ".gitignore"), "utf8"),
		);
		Bun.spawnSync(["git", "init"], { cwd: tempRoot, stdout: "ignore", stderr: "ignore" });
		symlinkSync(join(REPO_ROOT, "node_modules"), join(tempRoot, "node_modules"), "dir");
		symlinkSync(join(REPO_ROOT, "vendor"), join(tempRoot, "vendor"), "dir");

		writeFileSync(
			join(tempRoot, "packages/protocol/package.json"),
			`${JSON.stringify({ name: "@hudson/protocol", private: true, type: "module" }, null, "\t")}\n`,
		);
		writeFileSync(
			join(tempRoot, "packages/protocol/tsconfig.json"),
			[
				"{",
				'\t"compilerOptions": {',
				'\t\t"target": "ESNext",',
				'\t\t"module": "ESNext",',
				'\t\t"moduleResolution": "bundler",',
				'\t\t"types": ["bun"],',
				'\t\t"strict": true,',
				'\t\t"noEmit": true,',
				'\t\t"skipLibCheck": true',
				"\t},",
				'\t"include": ["./src/**/*.ts"]',
				"}",
				"",
			].join("\n"),
		);
		const validProtocolSrc = "export const PROTOCOL_OK = 1;\n";
		const protocolIndex = join(tempRoot, "packages/protocol/src/index.ts");
		writeFileSync(protocolIndex, validProtocolSrc);

		const clean = runCheckInDir(tempRoot);
		expect(clean.exitCode, `${clean.stdout}\n${clean.stderr}`).toBe(0);
		expect(clean.stdout).toContain("hudson-hawk check passed");

		writeFileSync(protocolIndex, "// explanatory comment\nexport const PROTOCOL_OK = 1;\n");
		const commentFail = runCheckInDir(tempRoot);
		expect(commentFail.exitCode).not.toBe(0);
		expect(commentFail.stderr).toContain("forbidden comment");
		writeFileSync(protocolIndex, validProtocolSrc);

		mkdirSync(join(tempRoot, "packages/rogue/src"), { recursive: true });
		writeFileSync(join(tempRoot, "packages/rogue/src/index.ts"), "export const ROGUE = 1;\n");
		const unlistedFail = runCheckInDir(tempRoot);
		expect(unlistedFail.exitCode).not.toBe(0);
		expect(unlistedFail.stderr).toContain('unlisted workspace package "@hudson/rogue"');
		rmSync(join(tempRoot, "packages/rogue"), { recursive: true, force: true });

		writeFileSync(
			protocolIndex,
			'import "../../../vendor/effect-ui/packages/ui/src/index.ts";\nexport const PROTOCOL_OK = 1;\n',
		);
		const vendorFail = runCheckInDir(tempRoot);
		expect(vendorFail.exitCode).not.toBe(0);
		expect(vendorFail.stderr).toContain("forbidden relative import into vendor/");
		writeFileSync(protocolIndex, validProtocolSrc);

		mkdirSync(join(tempRoot, "apps/site/src"), { recursive: true });
		writeFileSync(
			join(tempRoot, "apps/site/src/index.ts"),
			'import "@hudson/cli";\nexport const SITE_BAD = 1;\n',
		);
		const crossAppFail = runCheckInDir(tempRoot);
		expect(crossAppFail.exitCode).not.toBe(0);
		expect(crossAppFail.stderr).toContain('forbidden cross-app import "@hudson/cli"');
		rmSync(join(tempRoot, "apps/site"), { recursive: true, force: true });

		writeFileSync(protocolIndex, 'import "react";\nexport const PROTOCOL_OK = 1;\n');
		const reactFail = runCheckInDir(tempRoot);
		expect(reactFail.exitCode).not.toBe(0);
		expect(`${reactFail.stdout}\n${reactFail.stderr}`).toContain("react");
		writeFileSync(protocolIndex, validProtocolSrc);

		mkdirSync(join(tempRoot, "packages/hub/src"), { recursive: true });
		writeFileSync(join(tempRoot, "packages/hub/src/index.ts"), "export const at = Date.now();\n");
		const clockFail = runCheckInDir(tempRoot);
		expect(clockFail.exitCode).not.toBe(0);
		expect(clockFail.stderr).toContain("Date.now() bypasses Effect's Clock");
		rmSync(join(tempRoot, "packages/hub"), { recursive: true, force: true });

		mkdirSync(join(tempRoot, "packages/protocol/test"), { recursive: true });
		writeFileSync(
			join(tempRoot, "packages/protocol/test/leak.test.ts"),
			'export type Hidden = import("../src/internal.ts").Secret;\n',
		);
		const importTypeFail = runCheckInDir(tempRoot);
		expect(importTypeFail.exitCode).not.toBe(0);
		expect(importTypeFail.stderr).toContain("test must import via public entrypoint");
		rmSync(join(tempRoot, "packages/protocol/test"), { recursive: true, force: true });
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
}, 60_000);

test("GAP-002: all 44 CLI verbs in apps/cli/src/verbs and core commands match buildSite() CLI HTML output 100%", async () => {
	const outRoot = mkdtempSync(join(tmpdir(), "hh-site-cli-parity-"));
	try {
		const probeProc = Bun.spawnSync(
			[
				process.execPath,
				"-e",
				'import { CLI_VERBS } from "./apps/cli/src/verbs/registry.ts"; console.log(JSON.stringify(Object.keys(CLI_VERBS)));',
			],
			{ cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
		);
		expect(probeProc.exitCode, new TextDecoder().decode(probeProc.stderr)).toBe(0);
		const registryVerbs = JSON.parse(
			new TextDecoder().decode(probeProc.stdout),
		) as readonly string[];
		const coreVerbs = ["runner", "doctor", "sqlite-reader"];
		const allCliVerbs = [...new Set([...registryVerbs, ...coreVerbs])].sort();
		expect(BASELINE_CLI_ROOT_VERBS).toHaveLength(44);
		expect(allCliVerbs).toEqual([...BASELINE_CLI_ROOT_VERBS].sort());

		const outDir = join(outRoot, "dist");
		const buildProc = Bun.spawnSync(
			[
				process.execPath,
				join(REPO_ROOT, "apps/site/src/build.ts"),
				"--out-dir",
				outDir,
				"--origin",
				"https://docs.hudson.test",
			],
			{ cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
		);
		expect(buildProc.exitCode, new TextDecoder().decode(buildProc.stderr)).toBe(0);

		const cliHtml = readFileSync(join(outDir, "reference/cli/index.html"), "utf8");
		const renderedCmdIds = Array.from(
			cliHtml.matchAll(/<section id="cmd-([a-z0-9-]+)">/gu),
			(m) => m[1] ?? "",
		).sort();

		const expectedWithTui = [...allCliVerbs, "tui"].sort();
		expect(renderedCmdIds).toEqual(expectedWithTui);
		for (const verb of allCliVerbs) {
			expect(cliHtml).toContain(`<section id="cmd-${verb}"><h3><code>${verb}</code></h3>`);
		}
	} finally {
		rmSync(outRoot, { recursive: true, force: true });
	}
}, 30_000);

test("GAP-P3-07: every runner method belongs to exactly one mount, and a mode admits only the methods that list it", () => {
	const rpKeys = Object.keys(rpProtocol.rpMethodTable).sort();
	const mountMethods = rpProtocol.rpMountDescriptors.flatMap((mount) => mount.methods);
	expect(new Set(mountMethods).size).toBe(mountMethods.length);
	expect([...mountMethods].sort()).toEqual(rpKeys);
	for (const name of rpKeys)
		for (const mode of ["work", "view", "maint", "custody"] as const)
			expect(rpProtocol.isRpMethodAllowedInMode(name, mode)).toBe(
				rpProtocol.rpMethodTable[name]?.allowedModes.includes(mode) === true,
			);
});

test("GAP-P3-12: package/app tests use public entrypoints only, e2e avoids protocol src imports, and e2e has zero unallowlisted SQLite INSERT/UPDATE fixtures", () => {
	const skip = new Set(["node_modules", "dist", "out", "vendor", ".cache", ".scratch"]);
	const transpilerTs = new Bun.Transpiler({ loader: "ts" });
	const transpilerTsx = new Bun.Transpiler({ loader: "tsx" });
	const transpilerJs = new Bun.Transpiler({ loader: "js" });
	const transpilerJsx = new Bun.Transpiler({ loader: "jsx" });

	const scanFileImports = (file: string, source: string) => {
		const transpiler = file.endsWith(".tsx")
			? transpilerTsx
			: file.endsWith(".jsx")
				? transpilerJsx
				: file.endsWith(".mjs") || file.endsWith(".js")
					? transpilerJs
					: transpilerTs;
		return transpiler.scanImports(source.replace(/^#![^\n]*\n/u, "")).map((entry) => entry.path);
	};

	const testImportViolations: string[] = [];
	const srcBypassRe = /(?:\.\.\/)+src\/(?!index\.ts$)/u;
	for (const top of ["packages", "apps"] as const) {
		for (const pkgEntry of readdirSync(join(REPO_ROOT, top), { withFileTypes: true })) {
			if (!pkgEntry.isDirectory()) continue;
			const testDir = join(REPO_ROOT, top, pkgEntry.name, "test");
			for (const file of walkFiles(testDir, skip)) {
				if (!/\.(?:ts|tsx|js|mjs)$/u.test(file) || file.endsWith(".d.ts")) continue;
				const source = readFileSync(file, "utf8");
				for (const spec of scanFileImports(file, source)) {
					if (srcBypassRe.test(spec)) {
						testImportViolations.push(`${relative(REPO_ROOT, file)} -> ${spec}`);
					}
				}
			}
		}
	}
	expect(testImportViolations).toEqual([]);

	const protocolSrcImportViolations: string[] = [];
	const protoSrcRe = /packages\/protocol\/src\/(?:rp|ssp)\.ts$/u;
	const sqlDmlRe = new RegExp(
		`(?:${["INSERT", "INTO"].join("\\s+")}|${["UPDATE", "\\w+", "SET"].join("\\s+")})`,
		"iu",
	);
	const sqlAllowlist = new Set([
		"e2e/executive/p0/migration.test.ts",
		"e2e/executive/fixtures/order-service.ts",
		"e2e/executive/fixtures/domain-service.ts",
		"e2e/spaces/spaces.test.ts",
		"e2e/spaces/board.test.ts",
		"e2e/mission-control/damaged.test.ts",
		"e2e/mission-control/engine.ts",
		"e2e/mission-control/pace.test.ts",
		"e2e/broker/slice7-boundaries.test.ts",
		"e2e/host/custody-authority.test.ts",
		"e2e/host/sqlite-query-plan-scale.test.ts",
		"e2e/journeys/hardening-daemon-journey.test.ts",
	]);
	const sqlViolations: string[] = [];

	for (const file of walkFiles(join(REPO_ROOT, "e2e"), skip)) {
		if (!/\.(?:ts|tsx|js|mjs)$/u.test(file) || file.endsWith(".d.ts")) continue;
		const rel = relative(REPO_ROOT, file);
		const source = readFileSync(file, "utf8");
		for (const spec of scanFileImports(file, source)) {
			if (protoSrcRe.test(spec) || srcBypassRe.test(spec)) {
				protocolSrcImportViolations.push(`${rel} -> ${spec}`);
			}
		}
		if (!sqlAllowlist.has(rel) && sqlDmlRe.test(source)) {
			sqlViolations.push(rel);
		}
	}
	expect(protocolSrcImportViolations).toEqual([]);
	expect(sqlViolations).toEqual([]);
});

function gitIn(cwd: string, args: readonly string[]) {
	const proc = Bun.spawnSync(
		[
			"git",
			"-c",
			"user.name=Repo Guard",
			"-c",
			"user.email=repo-guard@example.invalid",
			"-c",
			"commit.gpgsign=false",
			...args,
		],
		{ cwd, stdout: "pipe", stderr: "pipe" },
	);
	return {
		exitCode: proc.exitCode,
		stdout: new TextDecoder().decode(proc.stdout),
		stderr: new TextDecoder().decode(proc.stderr),
	};
}

test("GAP-HOOK-01: the versioned commit-msg hook rejects non-conventional messages and accepts conventional, merge and revert ones, and install-hooks wires it idempotently only inside a checkout", () => {
	const tempRoot = mkdtempSync(join(tmpdir(), "hh-commit-msg-guard-"));
	const outside = mkdtempSync(join(tmpdir(), "hh-commit-msg-outside-"));
	try {
		mkdirSync(join(tempRoot, "scripts"), { recursive: true });
		mkdirSync(join(tempRoot, ".githooks"), { recursive: true });
		writeFileSync(
			join(tempRoot, "scripts/install-hooks.ts"),
			readFileSync(join(REPO_ROOT, "scripts/install-hooks.ts"), "utf8"),
		);
		writeFileSync(
			join(tempRoot, ".githooks/commit-msg"),
			readFileSync(join(REPO_ROOT, ".githooks/commit-msg"), "utf8"),
			{ mode: 0o644 },
		);
		expect(gitIn(tempRoot, ["init", "--initial-branch=main"]).exitCode).toBe(0);

		const install = () =>
			Bun.spawnSync([process.execPath, join(tempRoot, "scripts/install-hooks.ts")], {
				cwd: tempRoot,
				stdout: "pipe",
				stderr: "pipe",
			});
		const first = install();
		expect(first.exitCode).toBe(0);
		expect(new TextDecoder().decode(first.stderr)).toContain("core.hooksPath set to .githooks");
		expect(gitIn(tempRoot, ["config", "--local", "--get", "core.hooksPath"]).stdout.trim()).toBe(
			".githooks",
		);
		const second = install();
		expect(second.exitCode).toBe(0);
		expect(new TextDecoder().decode(second.stderr)).toBe("");

		const rejected = gitIn(tempRoot, ["commit", "--allow-empty", "-m", "Fix the retry loop"]);
		expect(rejected.exitCode).not.toBe(0);
		expect(rejected.stderr).toContain("conventional-commit format");
		expect(rejected.stderr).toContain("got:      Fix the retry loop");
		const noBlankLine = gitIn(tempRoot, [
			"commit",
			"--allow-empty",
			"-m",
			"fix(host): reuse the token\nwith a body glued to the summary",
		]);
		expect(noBlankLine.exitCode).not.toBe(0);
		expect(noBlankLine.stderr).toContain("second line must be blank");
		expect(gitIn(tempRoot, ["rev-list", "--all", "--count"]).stdout.trim()).toBe("0");

		for (const message of [
			"fix(host): reuse the fresh access token during admission",
			"feat(host,protocol,inference)!: contract every SSP method\n\nBody text.",
			"docs: describe the engineering standards",
			"Merge branch 'side' into main",
			'Revert "docs: describe the engineering standards"',
		]) {
			const accepted = gitIn(tempRoot, ["commit", "--allow-empty", "-m", message]);
			expect(accepted.exitCode, `${message}: ${accepted.stderr}`).toBe(0);
		}
		expect(gitIn(tempRoot, ["rev-list", "--all", "--count"]).stdout.trim()).toBe("5");

		writeFileSync(
			join(outside, "install-hooks.ts"),
			readFileSync(join(REPO_ROOT, "scripts/install-hooks.ts"), "utf8"),
		);
		mkdirSync(join(outside, ".githooks"));
		const detached = Bun.spawnSync([process.execPath, join(outside, "install-hooks.ts")], {
			cwd: outside,
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(detached.exitCode).toBe(0);
		expect(new TextDecoder().decode(detached.stderr)).toBe("");
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
}, 30_000);

test("GAP-READY-01: bun run ready --list maps a change to check, affected tests, prompt evals, the touched TLA+ families and the SSP contracts, and skips what the change cannot affect", () => {
	const plan = (files: readonly string[], extra: readonly string[] = []) => {
		const proc = Bun.spawnSync(
			[
				process.execPath,
				join(REPO_ROOT, "scripts/ready.ts"),
				"--list",
				"--json",
				...extra,
				"--files",
				...files,
			],
			{ cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
		);
		expect(proc.exitCode, new TextDecoder().decode(proc.stderr)).toBe(0);
		const report = JSON.parse(new TextDecoder().decode(proc.stdout)) as {
			readonly changed: { readonly files: readonly string[] };
			readonly steps: readonly {
				readonly id: string;
				readonly run: boolean;
				readonly reason: string;
				readonly command: string | null;
				readonly files: readonly string[];
			}[];
		};
		return {
			report,
			step: (id: string) => {
				const found = report.steps.find((entry) => entry.id === id);
				if (!found) throw new Error(`ready --list has no ${id} step`);
				return found;
			},
		};
	};

	const wide = plan([
		"packages/inference/src/lease.ts",
		"packages/host/src/ssp/thread.ts",
		"packages/agent/prompt/base.md",
		"specs/tla/teleport/MissionMoveTwoFaults.cfg",
	]);
	expect(wide.report.steps.map((entry) => entry.id)).toEqual([
		"check",
		"tests",
		"flake",
		"eval:prompts",
		"tlc",
		"contracts",
		"bench",
	]);
	expect(wide.step("check").command).toBe("bun run check");
	expect(wide.step("tests").run).toBe(true);
	expect(wide.step("tests").files).toContain("packages/inference/test/lease-tla-recovery.test.ts");
	expect(wide.step("tests").files.some((file) => file.startsWith("e2e/replay/"))).toBe(false);
	expect(wide.step("flake").run).toBe(false);
	expect(wide.step("eval:prompts").command).toBe("bun run eval:prompts");
	expect(wide.step("tlc").command).toBe("bun run tlc --spec SiwcLease --spec MissionMove");
	expect(wide.step("contracts").command).toBe("bun run contracts:check");
	expect(wide.step("bench").run).toBe(false);

	const specProse = plan(["specs/tla/README.md"]);
	expect(specProse.step("check").run).toBe(true);
	expect(plan(["docs/feature-map.md"]).step("tests").files).toEqual([
		"e2e/gaps/repo-guards.test.ts",
	]);
	for (const id of ["flake", "eval:prompts", "tlc", "contracts", "bench"]) {
		expect(specProse.step(id).run, `${id}: ${specProse.step(id).reason}`).toBe(false);
	}

	const releaseSource = plan(["apps/cli/src/host-lifecycle.ts"]);
	expect(releaseSource.step("tlc").command).toBe("bun run tlc --spec Release");
	expect(releaseSource.step("contracts").run).toBe(false);

	const changedTest = plan(["packages/protocol/test/arbiter-model.test.ts"], ["--repeat", "3"]);
	expect(changedTest.step("flake").command).toBe(
		"bun scripts/test.ts --rerun-each=3 packages/protocol/test/arbiter-model.test.ts",
	);
}, 60_000);

function runRatchet(cwd: string, script: string, args: readonly string[]) {
	const proc = Bun.spawnSync([process.execPath, join(cwd, "scripts", script), ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		exitCode: proc.exitCode,
		stdout: new TextDecoder().decode(proc.stdout),
		stderr: new TextDecoder().decode(proc.stderr),
	};
}

function ratchetRepo(prefix: string, script: string): string {
	const tempRoot = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(tempRoot, "scripts"), { recursive: true });
	mkdirSync(join(tempRoot, "packages/protocol/src"), { recursive: true });
	writeFileSync(
		join(tempRoot, "scripts", script),
		readFileSync(join(REPO_ROOT, "scripts", script), "utf8"),
	);
	symlinkSync(join(REPO_ROOT, "node_modules"), join(tempRoot, "node_modules"), "dir");
	return tempRoot;
}

test("GAP-RATCHET-01: scripts/type-escapes.ts rejects a new `as unknown as` and any `@ts-ignore`, ignores look-alikes in strings, refuses to grow its baseline, and demands that removed escapes leave the baseline", () => {
	const tempRoot = ratchetRepo("hh-type-escapes-guard-", "type-escapes.ts");
	try {
		const source = join(tempRoot, "packages/protocol/src/index.ts");
		const baseline = join(tempRoot, "scripts/type-escapes-baseline.json");
		const clean = [
			'export const NOTE = "x as unknown as y // @ts-ignore";',
			"export const decode = (raw: unknown) => raw as unknown as { readonly id: string };",
			"export const first = (xs: readonly number[]) => xs[0]!;",
			"",
		].join("\n");
		writeFileSync(source, clean);
		writeFileSync(
			baseline,
			`${JSON.stringify({ files: { "packages/protocol/src/index.ts": { "double-assertion": 1, "non-null": 1 } } }, null, "\t")}\n`,
		);

		const pass = runRatchet(tempRoot, "type-escapes.ts", ["--check"]);
		expect(pass.exitCode, `${pass.stdout}\n${pass.stderr}`).toBe(0);
		expect(pass.stdout).toContain("no new type escape hatches");

		writeFileSync(
			source,
			`${clean}export const widen = (raw: number) => raw as unknown as string;\n`,
		);
		const doubled = runRatchet(tempRoot, "type-escapes.ts", ["--check"]);
		expect(doubled.exitCode).not.toBe(0);
		expect(doubled.stderr).toContain(
			"packages/protocol/src/index.ts: double-assertion rose from 1 to 2 (lines 2, 4)",
		);
		expect(doubled.stderr).toContain("decode the value with Schema");
		const grow = runRatchet(tempRoot, "type-escapes.ts", ["--update-baseline"]);
		expect(grow.exitCode).not.toBe(0);
		expect(grow.stderr).toContain("refusing to grow scripts/type-escapes-baseline.json");

		writeFileSync(source, `${clean}// @ts-ignore\nexport const broken: number = "nope";\n`);
		const ignored = runRatchet(tempRoot, "type-escapes.ts", ["--check"]);
		expect(ignored.exitCode).not.toBe(0);
		expect(ignored.stderr).toContain("packages/protocol/src/index.ts:4 @ts-ignore");
		expect(ignored.stderr).toContain("`@ts-ignore` is banned");

		writeFileSync(source, clean.replace("xs[0]!", "xs[0] ?? 0"));
		const stale = runRatchet(tempRoot, "type-escapes.ts", ["--check"]);
		expect(stale.exitCode).not.toBe(0);
		expect(stale.stderr).toContain("non-null fell from 1 to 0");
		expect(stale.stderr).toContain("bun run type-escapes --update-baseline");
		const shrink = runRatchet(tempRoot, "type-escapes.ts", ["--update-baseline"]);
		expect(shrink.exitCode, shrink.stderr).toBe(0);
		expect(JSON.parse(readFileSync(baseline, "utf8"))).toEqual({
			files: { "packages/protocol/src/index.ts": { "double-assertion": 1 } },
		});
		expect(runRatchet(tempRoot, "type-escapes.ts", ["--check"]).exitCode).toBe(0);
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
}, 30_000);

test("GAP-RATCHET-03: scripts/test-waits.ts rejects a new fixed wait in a test, and leaves deadlines and polling alone", () => {
	const tempRoot = ratchetRepo("hh-test-waits-guard-", "test-waits.ts");
	try {
		const journey = join(tempRoot, "e2e/journey.test.ts");
		mkdirSync(join(tempRoot, "e2e"), { recursive: true });
		writeFileSync(join(tempRoot, "scripts/test-waits-baseline.json"), "{}\n");
		writeFileSync(
			journey,
			"while (!done()) await Bun.sleep(100);\nawait Promise.race([work(), Bun.sleep(9_000)]);\n",
		);
		const pass = runRatchet(tempRoot, "test-waits.ts", ["--check"]);
		expect(pass.exitCode, `${pass.stdout}\n${pass.stderr}`).toBe(0);
		writeFileSync(journey, "await Bun.sleep(2_000);\nawait page.waitForTimeout(500);\n");
		for (const flag of ["--check", "--update-baseline"]) {
			const wait = runRatchet(tempRoot, "test-waits.ts", [flag]);
			expect(wait.exitCode).not.toBe(0);
			expect(wait.stderr).toContain(
				"e2e/journey.test.ts now waits 2500 ms of real time, up from 0",
			);
		}
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
}, 60_000);

test("GAP-RATCHET-02: scripts/module-size.ts rejects a baselined module that grows, a new module over the cap, and a shrink left out of the baseline", () => {
	const tempRoot = ratchetRepo("hh-module-size-guard-", "module-size.ts");
	try {
		const { cap } = JSON.parse(
			readFileSync(join(REPO_ROOT, "scripts/module-size-baseline.json"), "utf8"),
		) as { readonly cap: number };
		const lines = (count: number) =>
			`${Array.from({ length: count }, (_, i) => `export const v${i} = ${i};`).join("\n")}\n`;
		const big = join(tempRoot, "packages/protocol/src/big.ts");
		const small = join(tempRoot, "packages/protocol/src/small.ts");
		const baseline = join(tempRoot, "scripts/module-size-baseline.json");
		writeFileSync(big, lines(cap + 60));
		writeFileSync(small, lines(10));
		writeFileSync(
			baseline,
			`${JSON.stringify({ cap, files: { "packages/protocol/src/big.ts": cap + 60 } }, null, "\t")}\n`,
		);

		const pass = runRatchet(tempRoot, "module-size.ts", ["--check"]);
		expect(pass.exitCode, `${pass.stdout}\n${pass.stderr}`).toBe(0);

		writeFileSync(big, lines(cap + 61));
		const grown = runRatchet(tempRoot, "module-size.ts", ["--check"]);
		expect(grown.exitCode).not.toBe(0);
		expect(grown.stderr).toContain(
			`packages/protocol/src/big.ts grew from ${cap + 60} to ${cap + 61} lines`,
		);
		expect(grown.stderr).toContain("Move the new code into a sibling module");
		const grow = runRatchet(tempRoot, "module-size.ts", ["--update-baseline"]);
		expect(grow.exitCode).not.toBe(0);
		expect(grow.stderr).toContain("refusing to grow scripts/module-size-baseline.json");
		writeFileSync(big, lines(cap + 60));

		writeFileSync(small, lines(cap + 1));
		const fresh = runRatchet(tempRoot, "module-size.ts", ["--check"]);
		expect(fresh.exitCode).not.toBe(0);
		expect(fresh.stderr).toContain(
			`packages/protocol/src/small.ts has ${cap + 1} lines, over the ${cap}-line cap for new modules`,
		);
		writeFileSync(small, lines(10));

		writeFileSync(big, lines(cap + 55));
		expect(runRatchet(tempRoot, "module-size.ts", ["--check"]).exitCode).toBe(0);

		writeFileSync(big, lines(cap + 5));
		const stale = runRatchet(tempRoot, "module-size.ts", ["--check"]);
		expect(stale.exitCode).not.toBe(0);
		expect(stale.stderr).toContain(`shrank from ${cap + 60} to ${cap + 5} lines`);
		expect(stale.stderr).toContain("bun run module-size --update-baseline");
		const shrink = runRatchet(tempRoot, "module-size.ts", ["--update-baseline"]);
		expect(shrink.exitCode, shrink.stderr).toBe(0);
		expect(JSON.parse(readFileSync(baseline, "utf8"))).toEqual({
			cap,
			files: { "packages/protocol/src/big.ts": cap + 5 },
		});
		expect(runRatchet(tempRoot, "module-size.ts", ["--check"]).exitCode).toBe(0);
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
}, 30_000);

function runRepoTool(cwd: string, script: string, args: readonly string[] = []) {
	const proc = Bun.spawnSync([process.execPath, join(cwd, "scripts", script), ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		exitCode: proc.exitCode,
		output: `${new TextDecoder().decode(proc.stdout)}\n${new TextDecoder().decode(proc.stderr)}`,
	};
}

function toolRepo(prefix: string, script: string): string {
	const tempRoot = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(tempRoot, "scripts"), { recursive: true });
	writeFileSync(
		join(tempRoot, "scripts", script),
		readFileSync(join(REPO_ROOT, "scripts", script), "utf8"),
	);
	Bun.spawnSync(["git", "init"], { cwd: tempRoot, stdout: "ignore", stderr: "ignore" });
	return tempRoot;
}

test("GAP-SECRETS-01: scripts/secrets.ts rejects a planted AWS access key without echoing it, accepts it only through an exact path-and-fingerprint allowlist entry, and fails once that entry goes stale", () => {
	const tempRoot = toolRepo("hh-secrets-guard-", "secrets.ts");
	try {
		const fakeKey = ["AKIA", "Q3EGRX7NZ5L2W4HT"].join("");
		const config = join(tempRoot, "deploy.ts");
		writeFileSync(config, 'export const region = "eu-west-1";\n');
		const clean = runRepoTool(tempRoot, "secrets.ts");
		expect(clean.exitCode, clean.output).toBe(0);

		writeFileSync(config, `export const region = "eu-west-1";\nexport const key = "${fakeKey}";\n`);
		const planted = runRepoTool(tempRoot, "secrets.ts");
		expect(planted.exitCode).not.toBe(0);
		expect(planted.output).toContain("deploy.ts:2:");
		expect(planted.output).toContain("aws-access-key");
		expect(planted.output).not.toContain(fakeKey);
		const fingerprint = /fingerprint=([0-9a-f]{16})/u.exec(planted.output)?.[1] ?? "";
		expect(fingerprint).toMatch(/^[0-9a-f]{16}$/u);

		const allowlist = join(tempRoot, "scripts/secrets-allowlist.json");
		const entry = {
			rule: "aws-access-key",
			fingerprint,
			reason: "Planted fake for the guard test.",
		};
		writeFileSync(allowlist, JSON.stringify({ entries: [{ path: "*.ts", ...entry }] }));
		const globbed = runRepoTool(tempRoot, "secrets.ts");
		expect(globbed.exitCode).not.toBe(0);
		expect(globbed.output).toContain("must name one exact file");

		writeFileSync(allowlist, JSON.stringify({ entries: [{ path: "deploy.ts", ...entry }] }));
		const allowed = runRepoTool(tempRoot, "secrets.ts");
		expect(allowed.exitCode, allowed.output).toBe(0);
		expect(allowed.output).toContain("1 allowlisted fake(s)");

		writeFileSync(config, 'export const region = "eu-west-1";\n');
		const stale = runRepoTool(tempRoot, "secrets.ts");
		expect(stale.exitCode).not.toBe(0);
		expect(stale.output).toContain("stale allowlist entry deploy.ts aws-access-key");
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
}, 30_000);

test("GAP-LICENSES-01: scripts/licenses.ts walks bun.lock into the installed store, passes permissive and dual-licensed packages, rejects a GPL dependency by name, and accepts it only through a reasoned policy exception", () => {
	const tempRoot = toolRepo("hh-licenses-guard-", "licenses.ts");
	try {
		const install = (name: string, version: string, license: string) => {
			const dir = join(tempRoot, "node_modules/.bun", `${name}@${version}`, "node_modules", name);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version, license }));
		};
		const writeLock = (deps: Readonly<Record<string, string>>) => {
			const entries = Object.entries(deps).map(
				([name, version]) => `    "${name}": ["${name}@${version}", "", {}, "sha512-AA=="],`,
			);
			writeFileSync(
				join(tempRoot, "bun.lock"),
				[
					"{",
					'  "lockfileVersion": 2,',
					'  "workspaces": {',
					'    "": {',
					'      "name": "guard-root",',
					`      "dependencies": { ${Object.keys(deps)
						.map((name) => `"${name}": "*",`)
						.join(" ")} },`,
					"    },",
					"  },",
					'  "packages": {',
					...entries,
					"  },",
					"}",
					"",
				].join("\n"),
			);
		};
		install("tiny-mit", "1.0.0", "MIT");
		install("dual-lib", "2.0.0", "(GPL-2.0 OR Apache-2.0)");
		writeLock({ "tiny-mit": "1.0.0", "dual-lib": "2.0.0" });
		const clean = runRepoTool(tempRoot, "licenses.ts");
		expect(clean.exitCode, clean.output).toBe(0);
		expect(clean.output).toContain("2 installed packages checked, 2 permissive");

		install("copyleft-core", "3.1.0", "GPL-3.0-only");
		writeLock({ "tiny-mit": "1.0.0", "dual-lib": "2.0.0", "copyleft-core": "3.1.0" });
		const gpl = runRepoTool(tempRoot, "licenses.ts");
		expect(gpl.exitCode).not.toBe(0);
		expect(gpl.output).toContain("copyleft-core@3.1.0: GPL-3.0-only (strong copyleft)");

		const policy = join(tempRoot, "scripts/license-policy.json");
		writeFileSync(
			policy,
			JSON.stringify({ exceptions: { "copyleft-core": { license: "GPL-3.0-only" } } }),
		);
		const unreasoned = runRepoTool(tempRoot, "licenses.ts");
		expect(unreasoned.exitCode).not.toBe(0);
		expect(unreasoned.output).toContain("reason must explain");

		writeFileSync(
			policy,
			JSON.stringify({
				exceptions: {
					"copyleft-core": {
						license: "GPL-3.0-only",
						reason: "Build-time code generator for the guard test; nothing it ships links it.",
					},
				},
			}),
		);
		const accepted = runRepoTool(tempRoot, "licenses.ts");
		expect(accepted.exitCode, accepted.output).toBe(0);
		expect(accepted.output).toContain("accepted by exception copyleft-core@3.1.0");
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
}, 30_000);

test("GAP-DOCREFS-01: scripts/doc-refs.ts accepts live links, anchors, repo paths, path:line references and bun run scripts, and rejects a backticked repo path that does not exist", () => {
	const tempRoot = toolRepo("hh-doc-refs-guard-", "doc-refs.ts");
	try {
		mkdirSync(join(tempRoot, "packages/real/src"), { recursive: true });
		writeFileSync(
			join(tempRoot, "packages/real/src/a.ts"),
			"export const a = 1;\nexport const b = 2;\n",
		);
		writeFileSync(
			join(tempRoot, "package.json"),
			JSON.stringify({ name: "guard-root", scripts: { "doc-refs": "bun scripts/doc-refs.ts" } }),
		);
		const guide = join(tempRoot, "GUIDE.md");
		const live = [
			"# Guide",
			"",
			"## Running the checker",
			"",
			"See [the source](packages/real/src/a.ts#L2), [this section](#running-the-checker) and `packages/real/src/a.ts:2`.",
			"Run `bun run doc-refs` or `bun run scripts/doc-refs.ts`.",
			"",
		].join("\n");
		writeFileSync(guide, live);
		const clean = runRepoTool(tempRoot, "doc-refs.ts");
		expect(clean.exitCode, clean.output).toBe(0);

		writeFileSync(guide, `${live}The handler lives in \`packages/real/src/teleport.ts\`.\n`);
		const broken = runRepoTool(tempRoot, "doc-refs.ts");
		expect(broken.exitCode).not.toBe(0);
		expect(broken.output).toContain(
			"GUIDE.md:7 broken path `packages/real/src/teleport.ts`: packages/real/src/teleport.ts does not exist",
		);
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
}, 30_000);
