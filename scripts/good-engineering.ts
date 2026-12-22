import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const statePath = join(root, ".good-engineering", "state.json");

function runJson(script: string, ...args: readonly string[]): unknown {
	const proc = Bun.spawnSync([process.execPath, join(root, "scripts", script), ...args], {
		cwd: root,
		stdout: "pipe",
		stderr: "pipe",
	});
	if (proc.exitCode !== 0) {
		throw new Error(`${script} failed: ${new TextDecoder().decode(proc.stderr)}`);
	}
	return JSON.parse(new TextDecoder().decode(proc.stdout));
}

function lineCount(path: string): number {
	if (!existsSync(path)) return 0;
	const text = readFileSync(path, "utf8");
	return text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

function computeTelemetry() {
	const modSize = runJson("module-size.ts", "--json") as {
		readonly files: readonly { readonly file: string; readonly lines: number }[];
		readonly scanned: number;
	};
	const dead = runJson("deadcode.ts", "--json") as {
		readonly exports: readonly unknown[];
		readonly files: readonly unknown[];
		readonly dependencies: readonly unknown[];
		readonly testOnlyExports?: readonly unknown[];
	};
	const typeEscapesBaseline = existsSync(join(root, "scripts", "type-escapes-baseline.json"))
		? (JSON.parse(readFileSync(join(root, "scripts", "type-escapes-baseline.json"), "utf8")) as {
				readonly files?: Readonly<Record<string, Record<string, number>>>;
			})
		: {};
	let typeEscapeTotal = 0;
	for (const entry of Object.values(typeEscapesBaseline.files ?? {})) {
		for (const count of Object.values(entry)) {
			if (typeof count === "number") typeEscapeTotal += count;
		}
	}
	const waitsBaseline = existsSync(join(root, "scripts", "test-waits-baseline.json"))
		? (JSON.parse(
				readFileSync(join(root, "scripts", "test-waits-baseline.json"), "utf8"),
			) as Record<string, number>)
		: {};
	const fixedWaitTotalMs = Object.values(waitsBaseline).reduce((sum, ms) => sum + ms, 0);
	const parity = existsSync(join(root, "specs", "tla", "parity-manifest.json"))
		? (JSON.parse(readFileSync(join(root, "specs", "tla", "parity-manifest.json"), "utf8")) as {
				readonly witnesses?: readonly unknown[];
			})
		: { witnesses: [] };

	const oversizedModuleCount = modSize.files.filter((f) => f.lines > 800).length;
	const agentProseTotalLines = lineCount(join(root, "AGENTS.md"));
	return {
		agent_prose_total_lines: agentProseTotalLines,
		oversized_module_count: oversizedModuleCount,
		scanned_source_files: modSize.scanned,
		type_escape_total: typeEscapeTotal,
		dead_exports: dead.exports.length,
		dead_files: dead.files.length,
		test_only_exports: dead.testOnlyExports?.length ?? 0,
		fixed_wait_total_ms: fixedWaitTotalMs,
		tla_parity_witnesses: parity.witnesses?.length ?? 0,
		computed_at: new Date().toISOString(),
	};
}

const telemetry = computeTelemetry();
if (process.argv.includes("--write")) {
	const existing = existsSync(statePath)
		? (JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>)
		: {};
	const existingBaselines =
		existing.baselines && typeof existing.baselines === "object"
			? (existing.baselines as Record<string, unknown>)
			: {};
	const next = {
		...existing,
		baselines: {
			...existingBaselines,
			...telemetry,
		},
	};
	writeFileSync(statePath, `${JSON.stringify(next, null, 2)}\n`);
	console.log(`good-engineering: refreshed ${statePath} from live telemetry.`);
} else {
	console.log(JSON.stringify(telemetry, null, 2));
}
