import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const specsRoot = join(root, "specs", "tla");
const parityManifestPath = join(specsRoot, "parity-manifest.json");
const cacheDir = join(root, ".cache", "tla");

const TLA_TOOLS = {
	version: "1.7.4",
	url: "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar",
	sha256: "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88",
	bytes: 2_274_532,
} as const;

const RUN_TIMEOUT_MS = 5 * 60_000;

interface Model {
	readonly spec: string;
	readonly module: string;
	readonly name: string;
	readonly dir: string;
	readonly cfgPath: string;
	readonly expected: string | undefined;
	readonly temporalProperties: readonly string[];
}

type Outcome =
	| { readonly kind: "pass" }
	| { readonly kind: "invariant" | "action"; readonly property: string }
	| { readonly kind: "temporal" }
	| { readonly kind: "deadlock" }
	| { readonly kind: "error"; readonly message: string };

interface RunResult {
	readonly model: Model;
	readonly outcome: Outcome;
	readonly ok: boolean;
	readonly verdict: string;
	readonly seconds: number;
	readonly states: string;
	readonly output: string;
}

const sha256 = (bytes: Uint8Array): string =>
	new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

const ensureJar = async (): Promise<string> => {
	const jarPath = join(cacheDir, `tla2tools-${TLA_TOOLS.version}.jar`);
	if (existsSync(jarPath) && sha256(readFileSync(jarPath)) === TLA_TOOLS.sha256) return jarPath;
	mkdirSync(cacheDir, { recursive: true });
	process.stderr.write(`Downloading tla2tools ${TLA_TOOLS.version} from ${TLA_TOOLS.url}\n`);
	const response = await fetch(TLA_TOOLS.url, { redirect: "follow" });
	if (!response.ok) throw new Error(`tla2tools download failed with HTTP ${response.status}`);
	const bytes = new Uint8Array(await response.arrayBuffer());
	const digest = sha256(bytes);
	if (digest !== TLA_TOOLS.sha256 || bytes.byteLength !== TLA_TOOLS.bytes)
		throw new Error(
			`tla2tools ${TLA_TOOLS.version} failed verification: sha256 ${digest}, ${bytes.byteLength} bytes; expected ${TLA_TOOLS.sha256}, ${TLA_TOOLS.bytes} bytes`,
		);
	const staged = `${jarPath}.${process.pid}.partial`;
	writeFileSync(staged, bytes);
	renameSync(staged, jarPath);
	return jarPath;
};

const javaWorks = (candidate: string): boolean => {
	const probe = spawnSync(candidate, ["-version"], { encoding: "utf8", timeout: 20_000 });
	return probe.status === 0 && /version "?\d/u.test(`${probe.stderr}${probe.stdout}`);
};

const javaHomeFromMacos = (): string | undefined => {
	if (process.platform !== "darwin" || !existsSync("/usr/libexec/java_home")) return undefined;
	const probe = spawnSync("/usr/libexec/java_home", [], { encoding: "utf8", timeout: 20_000 });
	const home = probe.status === 0 ? probe.stdout.trim() : "";
	return home.length > 0 ? join(home, "bin", "java") : undefined;
};

const resolveJava = (): string => {
	const candidates = [
		process.env.JAVA,
		process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "java") : undefined,
		javaHomeFromMacos(),
		"/opt/homebrew/opt/openjdk@21/bin/java",
		"/opt/homebrew/opt/openjdk/bin/java",
		"/usr/local/opt/openjdk@21/bin/java",
		"/usr/local/opt/openjdk/bin/java",
		Bun.which("java") ?? undefined,
	];
	for (const candidate of candidates) {
		if (candidate !== undefined && existsSync(candidate) && javaWorks(candidate)) return candidate;
	}
	throw new Error(
		"No working Java runtime found. Install a JDK 11 or newer (for example `brew install openjdk@21`) or set JAVA or JAVA_HOME.",
	);
};

const cfgSection = (text: string, keywords: readonly string[]): string[] => {
	const lines = text.split("\n").map((line) => line.replace(/\\\*.*$/u, "").trim());
	const sectionKeywords =
		/^(CONSTANTS?|INVARIANTS?|PROPERTY|PROPERTIES|SPECIFICATION|INIT|NEXT|SYMMETRY|VIEW|CONSTRAINTS?|ACTION_CONSTRAINTS?|CHECK_DEADLOCK|ALIAS|POSTCONDITION)\b/u;
	const out: string[] = [];
	let inside = false;
	for (const line of lines) {
		const keyword = sectionKeywords.exec(line)?.[1];
		if (keyword !== undefined) {
			inside = keywords.includes(keyword);
			const rest = line.slice(keyword.length).trim();
			if (inside && rest.length > 0) out.push(...rest.split(/\s+/u));
			continue;
		}
		if (inside && line.length > 0) out.push(...line.split(/\s+/u));
	}
	return out;
};

const discoverModels = (): Model[] => {
	if (!existsSync(specsRoot)) return [];
	const models: Model[] = [];
	for (const spec of readdirSync(specsRoot).sort()) {
		const dir = join(specsRoot, spec);
		if (!statSync(dir).isDirectory()) continue;
		const files = readdirSync(dir);
		const modules = files
			.filter((file) => file.endsWith(".tla"))
			.map((file) => basename(file, ".tla"))
			.sort((a, b) => b.length - a.length);
		for (const cfg of files.filter((file) => file.endsWith(".cfg")).sort()) {
			const name = basename(cfg, ".cfg");
			const module = modules.find((candidate) => name.startsWith(candidate));
			if (module === undefined)
				throw new Error(`${relative(root, join(dir, cfg))} has no matching .tla module`);
			const text = readFileSync(join(dir, cfg), "utf8");
			const expected = /^\\\*\s*expect-violation:\s*(\S+)\s*$/mu.exec(text)?.[1];
			models.push({
				spec,
				module,
				name,
				dir,
				cfgPath: join(dir, cfg),
				expected,
				temporalProperties: cfgSection(text, ["PROPERTY", "PROPERTIES"]),
			});
		}
	}
	return models;
};

const classify = (output: string, exitCode: number | null): Outcome => {
	const invariant = /Error: Invariant (\S+) is violated/u.exec(output);
	if (invariant?.[1] !== undefined) return { kind: "invariant", property: invariant[1] };
	const action = /Error: Action property (\S+) is violated/u.exec(output);
	if (action?.[1] !== undefined) return { kind: "action", property: action[1] };
	if (/Error: Temporal properties were violated/u.test(output)) return { kind: "temporal" };
	if (/Error: Deadlock reached/u.test(output)) return { kind: "deadlock" };
	if (exitCode === 0 && /Model checking completed\. No error has been found\./u.test(output))
		return { kind: "pass" };
	const firstError = output.split("\n").find((line) => /Error|Exception|error:/u.test(line));
	return {
		kind: "error",
		message: firstError?.trim() ?? `TLC exited with code ${String(exitCode)} and no verdict`,
	};
};

const describeOutcome = (outcome: Outcome): string => {
	switch (outcome.kind) {
		case "pass":
			return "no violation";
		case "invariant":
		case "action":
			return `${outcome.kind} ${outcome.property} violated`;
		case "temporal":
			return "temporal property violated";
		case "deadlock":
			return "deadlock";
		case "error":
			return `TLC error: ${outcome.message}`;
	}
};

const judge = (
	model: Model,
	outcome: Outcome,
): { readonly ok: boolean; readonly verdict: string } => {
	const observed = describeOutcome(outcome);
	if (model.expected === undefined) return { ok: outcome.kind === "pass", verdict: observed };
	const matches =
		((outcome.kind === "invariant" || outcome.kind === "action") &&
			outcome.property === model.expected) ||
		(outcome.kind === "temporal" &&
			model.temporalProperties.length === 1 &&
			model.temporalProperties[0] === model.expected) ||
		(outcome.kind === "deadlock" && model.expected === "Deadlock");
	return {
		ok: matches,
		verdict: matches
			? `expected ${model.expected} violation found`
			: `expected ${model.expected} violation, got ${observed}`,
	};
};

const runModel = (java: string, jar: string, model: Model): RunResult => {
	const metadir = mkdtempSync(join(tmpdir(), `tlc-${model.name}-`));
	const started = performance.now();
	try {
		const run = spawnSync(
			java,
			[
				"-XX:+UseParallelGC",
				"-cp",
				jar,
				"tlc2.TLC",
				"-workers",
				"auto",
				"-metadir",
				metadir,
				"-config",
				basename(model.cfgPath),
				`${model.module}.tla`,
			],
			{ cwd: model.dir, encoding: "utf8", timeout: RUN_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
		);
		const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
		const outcome: Outcome =
			run.error !== undefined
				? { kind: "error", message: run.error.message }
				: classify(output, run.status);
		const states = /([\d,]+) distinct states found/u.exec(output)?.[1]?.replaceAll(",", "") ?? "?";
		return {
			model,
			outcome,
			...judge(model, outcome),
			seconds: (performance.now() - started) / 1_000,
			states,
			output,
		};
	} finally {
		rmSync(metadir, { recursive: true, force: true });
	}
};

interface ParityEntry {
	readonly cfg: string;
	readonly violation: string;
	readonly testFile: string;
	readonly match: string;
}

const checkParity = (models: readonly Model[]): boolean => {
	if (!existsSync(parityManifestPath)) {
		process.stderr.write("tlc-parity: missing specs/tla/parity-manifest.json\n");
		return false;
	}
	const parsed = JSON.parse(readFileSync(parityManifestPath, "utf8")) as {
		readonly witnesses?: readonly ParityEntry[];
	};
	const witnesses = parsed.witnesses ?? [];
	const byCfg = new Map<string, ParityEntry>();
	let ok = true;
	for (const entry of witnesses) {
		if (byCfg.has(entry.cfg)) {
			process.stderr.write(`tlc-parity: duplicate manifest entry for ${entry.cfg}\n`);
			ok = false;
			continue;
		}
		byCfg.set(entry.cfg, entry);
		const testPath = join(root, entry.testFile);
		if (!existsSync(testPath)) {
			process.stderr.write(`tlc-parity: ${entry.cfg} references missing test ${entry.testFile}\n`);
			ok = false;
			continue;
		}
		const testSource = readFileSync(testPath, "utf8");
		if (!testSource.includes(entry.match)) {
			process.stderr.write(
				`tlc-parity: ${entry.cfg} match "${entry.match}" not found in ${entry.testFile}\n`,
			);
			ok = false;
		}
	}
	const expectedCfgs = new Set<string>();
	for (const model of models) {
		if (model.expected === undefined) continue;
		const relCfg = relative(root, model.cfgPath);
		expectedCfgs.add(relCfg);
		const entry = byCfg.get(relCfg);
		if (!entry) {
			process.stderr.write(
				`tlc-parity: negative witness ${relCfg} (${model.expected}) has no entry in specs/tla/parity-manifest.json\n`,
			);
			ok = false;
		} else if (entry.violation !== model.expected) {
			process.stderr.write(
				`tlc-parity: ${relCfg} expects ${model.expected} but manifest declares ${entry.violation}\n`,
			);
			ok = false;
		}
	}
	for (const cfg of byCfg.keys()) {
		if (!expectedCfgs.has(cfg)) {
			process.stderr.write(
				`tlc-parity: stale manifest entry ${cfg} has no negative-witness .cfg\n`,
			);
			ok = false;
		}
	}
	if (ok) {
		process.stdout.write(
			`tlc-parity: ${expectedCfgs.size}/${expectedCfgs.size} TLA+ witnesses verified against real-code reproductions.\n`,
		);
	}
	return ok;
};

const parseArgs = (argv: readonly string[]) => {
	const specs: string[] = [];
	let verbose = false;
	let list = false;
	let parity = false;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--spec") {
			const value = argv[i + 1];
			if (value === undefined) throw new Error("--spec needs a spec, module or config name");
			specs.push(value.toLowerCase());
			i += 1;
		} else if (arg?.startsWith("--spec=")) specs.push(arg.slice("--spec=".length).toLowerCase());
		else if (arg === "--verbose") verbose = true;
		else if (arg === "--list") list = true;
		else if (arg === "--check-parity") parity = true;
		else if (arg === "--help" || arg === "-h") {
			process.stdout.write(
				"Usage: bun scripts/tlc.ts [--spec <spec|Module|Config>]... [--list] [--check-parity] [--verbose]\n",
			);
			process.exit(0);
		} else throw new Error(`Unknown argument ${String(arg)}`);
	}
	return { specs, verbose, list, parity };
};

const main = async (): Promise<number> => {
	const { specs, verbose, list, parity } = parseArgs(process.argv.slice(2));
	const allModels = discoverModels();
	if (parity) return checkParity(allModels) ? 0 : 1;
	const models = allModels.filter(
		(model) =>
			specs.length === 0 ||
			specs.some(
				(wanted) =>
					model.spec.toLowerCase() === wanted ||
					model.module.toLowerCase() === wanted ||
					model.name.toLowerCase() === wanted,
			),
	);
	if (models.length === 0) {
		process.stderr.write(
			`No TLA+ models matched${specs.length > 0 ? ` ${specs.join(", ")}` : ""}.\n`,
		);
		return 1;
	}
	if (list) {
		for (const model of models)
			process.stdout.write(
				`${relative(root, model.cfgPath)}${model.expected ? `  expects ${model.expected} violation` : ""}\n`,
			);
		return 0;
	}
	const jar = await ensureJar();
	const java = resolveJava();
	const results: RunResult[] = [];
	for (const model of models) {
		const result = runModel(java, jar, model);
		results.push(result);
		process.stdout.write(
			`${result.ok ? "ok  " : "FAIL"} ${model.spec}/${model.name}  ${result.verdict}  (${result.states} states, ${result.seconds.toFixed(1)} s)\n`,
		);
		if (!result.ok || verbose) process.stdout.write(`${result.output.trimEnd()}\n\n`);
	}
	const failed = results.filter((result) => !result.ok);
	process.stdout.write(
		`\n${results.length - failed.length}/${results.length} TLA+ models behaved as declared.\n`,
	);
	return failed.length === 0 ? 0 : 1;
};

main().then(
	(code) => process.exit(code),
	(error: unknown) => {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	},
);
