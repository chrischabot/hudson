import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import {
	auditGlobalRing6AZeroReactClosure,
	GLOBAL_RING6A_CLOSURE_TARGETS,
	measureCliVersionLatency,
} from "../../apps/cli/src/w8-and-closure.ts";
import { summarizeTimingMs } from "../../apps/workbench/src/benchmarks.ts";
import { w2History, w2Tokens } from "./dataset.ts";
import { type DesktopShell, desktopShells, runFullW8 } from "./full-w8.ts";
import {
	domWindow,
	history,
	installDom,
	requireEvidence,
	root,
	runDomScenario,
	threadId,
	tokens,
	withTempDirectory,
} from "./harness.ts";
import { evaluatePromotion, type PackagedRun, type Platform, platforms } from "./promotion.ts";
import { measureRendererWorkloads } from "./renderer-workloads.ts";

const lockedReceipt = "apps/cli/receipts/ring-6a-w1.json";
const sha256 = (contents: string | ArrayBuffer | Uint8Array) =>
	new Bun.CryptoHasher("sha256").update(contents).digest("hex");
const Quantiles = Schema.Struct({ runs: Schema.Int, p50Ms: Schema.Number, p95Ms: Schema.Number });
const LockedW1 = Schema.Struct({
	platform: Schema.String,
	artifactSha256: Schema.String,
	compiledArtifact: Schema.String,
	source: Quantiles,
	compiled: Quantiles,
});
const additionalClosures = [
	{ name: "apps/desktop/main", entryRelativePath: "apps/desktop/src/main.ts", target: "bun" },
	{
		name: "apps/desktop/preload",
		entryRelativePath: "apps/desktop/src/preload.ts",
		target: "browser",
	},
	{
		name: "apps/desktop/utility",
		entryRelativePath: "apps/desktop/src/utility-connector.ts",
		target: "bun",
	},
] as const;

function workbench(shell: DesktopShell) {
	return runDomScenario(
		Effect.gen(function* () {
			const { origin, mount } = desktopShells[shell];
			const win = yield* domWindow(origin);
			const doc = yield* installDom(win);
			const container = doc.body.appendChild(doc.createElement("main"));
			const renderer = yield* Effect.acquireRelease(
				mount(container, {
					windowId: `workbench-${shell}`,
					broadcastChannelName: crypto.randomUUID(),
				}),
				(r) => r.dispose(),
			);
			return yield* Effect.promise(() => measureRendererWorkloads(renderer, container, false));
		}),
	);
}

export async function runHeadToHead(
	options: {
		packagedRuns?: readonly PackagedRun[];
		lockedElectron?: Partial<Record<Platform, string>>;
	} = {},
) {
	return withTempDirectory(async (dir) => {
		const file = await readFile(join(root, lockedReceipt));
		const baselineDigest = sha256(file);
		requireEvidence(
			baselineDigest === "96aec47393bd197c6d22264a6b7f7e1e7bb3fc3511ae8017f324c65b674730a7",
			"Locked 6A receipt digest changed",
		);
		const locked = Schema.decodeUnknownSync(LockedW1)(JSON.parse(file.toString()));
		const compiled = join(root, locked.compiledArtifact);
		let compiledPath = compiled;
		if (!(await Bun.file(compiled).exists())) {
			compiledPath = join(dir, "hudson");
			const build = Bun.spawnSync(
				[
					process.execPath,
					"build",
					"--compile",
					"--bytecode",
					"--splitting",
					"--format=esm",
					join(root, "apps/cli/src/main.ts"),
					"--outfile",
					compiledPath,
				],
				{ cwd: dir, env: process.env },
			);
			requireEvidence(build.exitCode === 0, build.stderr.toString());
		}
		const liveCli = await measureCliVersionLatency({
			repoRoot: root,
			compiledPath,
		});
		async function measureShell(shell: DesktopShell) {
			const w8 = await runFullW8({ shell });
			return {
				W1: { rendererMountMs: summarizeTimingMs(w8.mountMs) },
				...(await workbench(shell)),
				W8: {
					tokens: w8.frames.length,
					durationMs: w8.durationMs,
					finalText: w8.frames.at(-1)?.expected,
					settled: w8.settled,
					wireSends: w8.uniqueWireSends,
					duplicateSends: w8.duplicateSendCount,
					previousLeaderFenced: w8.previousLeaderFenced,
					successorGeneration: w8.successorElectionGeneration,
					initialGeneration: w8.initialElectionGeneration,
					persistedGeneration: w8.maxElectionGeneration,
					observations: w8.frames,
					surfaceLatencyMs: Object.fromEntries(
						(["desktopA", "desktopB", "tui"] as const).map((s) => [
							s,
							summarizeTimingMs(w8.frames.map((f) => f.surfaces[s].ms)),
						]),
					),
				},
			};
		}
		const electron = await measureShell("electron");
		const closure = await auditGlobalRing6AZeroReactClosure({
			repoRoot: root,
			targets: [...GLOBAL_RING6A_CLOSURE_TARGETS, ...additionalClosures],
		});
		const host = `${process.platform}-${process.arch}`;
		const rendererWorkloads = { electron };
		const decisions = platforms.map((platform) => {
			const local: string[] = [];
			if (platform === host) {
				if (!electron.W2.passed) local.push("W2 renderer streaming failed");
				if (!electron.W7.passed) local.push("W7 viewer or teardown failed");
			}
			return evaluatePromotion(
				platform,
				options.packagedRuns ?? [],
				options.lockedElectron?.[platform],
				local,
			);
		});
		const hardwareEvidenceStatus = decisions.every((d) => d.packagedEvidenceStatus === "qualified")
			? ("qualified" as const)
			: ("hardware-required" as const);
		return {
			schemaVersion: 1,
			host,
			datasetSha256: sha256(JSON.stringify({ threadId, history, tokens, w2History, w2Tokens })),
			baseline: { path: lockedReceipt, sha256: baselineDigest, ...locked },
			cli: {
				source: liveCli.source,
				compiled: liveCli.compiled,
				artifactSha256: liveCli.artifactSha256,
				matchesLockedArtifact: liveCli.artifactSha256 === locked.artifactSha256,
				withinBudget: liveCli.withinBudget,
			},
			rendererWorkloads,
			packagedRuns: options.packagedRuns ?? [],
			closure,
			hardwareEvidenceStatus,
			hardwareRequired: [
				"matched packaged Electron whole-tree footprint/PSS and Windows private working set",
				"visible packaged cold/warm input-to-paint",
				"Windows remote-shell session",
				"interactive passkeys",
				"APNs/notification delivery",
				"installed signed update and rollback",
			],
			decisions,
		};
	});
}

export function decisionTable(report: Awaited<ReturnType<typeof runHeadToHead>>) {
	const rows = Object.entries(report.rendererWorkloads).map(
		([shell, r]) =>
			`| ${shell} | ${r.W1.rendererMountMs.p50Ms.toFixed(2)} | ${r.W2.tokenLatency.p95Ms.toFixed(2)} | ${r.W7.teardown50xLeakCheck.cycles} / ${r.W7.passed ? "pass" : "fail"} | ${r.W8.tokens} / ${r.W8.wireSends} |`,
	);
	const decisions = report.decisions.map(
		(d) =>
			`| ${d.platform} | ${d.deploymentMode} | ${d.selectedShell} | ${d.packagedEvidenceStatus} |`,
	);
	return [
		"# Ring 6B Electron qualification",
		"",
		`Host \`${report.host}\`. The locked Ring 6A receipt covers CLI launch. ADR-E08 resolves on \`ring6a-thin-electron\`; per-OS packaged qualification requires matching hardware runs.`,
		"",
		`The archived CLI binary matches the locked digest: ${report.cli.matchesLockedArtifact}. In ${report.cli.compiled.runs} launches, its measured p50/p95 was ${report.cli.compiled.p50Ms.toFixed(2)}/${report.cli.compiled.p95Ms.toFixed(2)} ms. The locked p50/p95 was ${report.baseline.compiled.p50Ms.toFixed(2)}/${report.baseline.compiled.p95Ms.toFixed(2)} ms.`,
		"",
		"## Electron renderer workloads",
		"",
		"W1 measures mount to rendered thread in two headless DOM windows. W2 measures 200 observed DOM updates on the mounted Electron shell. W7 exercises the shared viewer workload in that document. W8 checks each token in two DOMs and the TUI process. All timing values are milliseconds.",
		"",
		"| Renderer | W1 mount p50 | W2 token p95 | W7 teardown cycles / result | W8 tokens / distinct sends |",
		"|---|---:|---:|---|---|",
		...rows,
		"",
		"## ADR-E08 decisions",
		"",
		"| Target | Deployment mode | Release shell | Packaged status |",
		"|---|---|---|---|",
		...decisions,
		"",
		`Outstanding hardware evidence includes ${report.hardwareRequired.join(", ")}.`,
		"",
	].join("\n");
}

export async function writeHeadToHead(
	report: Awaited<ReturnType<typeof runHeadToHead>>,
	dest: string,
) {
	const table = decisionTable(report);
	await mkdir(dest, { recursive: true });
	for (const [name, contents] of [
		["head-to-head.json", JSON.stringify(report)],
		["decision.md", table],
	] as const) {
		const formatted = Bun.spawnSync(
			[
				process.execPath,
				"x",
				"--no-install",
				"biome",
				"format",
				"--stdin-file-path",
				join(import.meta.dir, "receipts", name),
			],
			{ cwd: root, stdin: Buffer.from(contents) },
		);
		requireEvidence(formatted.exitCode === 0, formatted.stderr.toString());
		await writeFile(join(dest, name), formatted.stdout);
	}
}

if (import.meta.main) {
	const report = await runHeadToHead();
	await writeHeadToHead(report, Bun.argv[2] ?? join(import.meta.dir, "receipts"));
	console.info(decisionTable(report));
}
