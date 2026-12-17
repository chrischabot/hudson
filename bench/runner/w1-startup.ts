const S0_NS = Bun.nanoseconds();
const S0_WALL_MS = Date.now();
const S0_CPU = process.cpuUsage();

import { chmodSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RUNS = 40;
const BUDGET_RSS_BYTES = 90 * 1024 * 1024;
const BUDGET_S3_CPU_MS = 165;
const BUDGET_S3_WALL_MS = 115;
const BUDGET_S1_FIRST_PARTY_MODULES = 10;
const BUDGET_S1_VENDOR_MODULES = 170;
const FORBIDDEN_S3_MODULE_PATTERNS = [
	/(?:^|[/\\])openai(?:[/\\]|$)/i,
	/quickjs-wasi/i,
	/photon/i,
	/(?:^|[/\\])react(?:-dom)?(?:[/\\]|$)/i,
];

interface SampleResult {
	readonly run: number;
	readonly writerEpoch: number;
	readonly s1WallMs: number;
	readonly s1StaticModules: number;
	readonly s1FirstPartyModules: number;
	readonly s1VendorModules: number;
	readonly s2WallMs: number;
	readonly s3WallMs: number;
	readonly s3CpuMs: number;
	readonly s3RssBytes: number;
	readonly s3DynamicEvalModules: number;
	readonly s3WorkspaceModules: number;
	readonly forbiddenModulesBeforeS4: readonly string[];
	readonly s4WallMs: number;
	readonly s4TurnsExecuted: number;
	readonly s4Outcome: string;
	readonly s5WallMs: number;
	readonly s5RssBytes: number;
}

function readLoadedModulePaths(): readonly string[] {
	if (typeof require === "function" && require.cache && typeof require.cache === "object") {
		return Object.keys(require.cache);
	}
	return [];
}

function isVendorModule(path: string): boolean {
	return /[/\\]node_modules[/\\]/u.test(path);
}

function findForbiddenModules(paths: readonly string[]): readonly string[] {
	const matched: string[] = [];
	for (const modPath of paths) {
		for (const pattern of FORBIDDEN_S3_MODULE_PATTERNS) {
			if (pattern.test(modPath)) {
				matched.push(modPath);
				break;
			}
		}
	}
	return matched;
}

function readRssBytes(): number {
	return typeof process.memoryUsage.rss === "function"
		? process.memoryUsage.rss()
		: process.memoryUsage().rss;
}

function parseArg(args: readonly string[], name: string): string {
	const idx = args.indexOf(name);
	const val = idx >= 0 ? args[idx + 1] : undefined;
	if (!val) {
		throw new Error(`Missing required argument ${name}`);
	}
	return val;
}

async function runChild(args: readonly string[]): Promise<void> {
	const dir = parseArg(args, "--dir");
	const threadId = parseArg(args, "--thread-id");
	const hostId = parseArg(args, "--host-id");
	const runIndex = Number(parseArg(args, "--run"));

	const [Effect, Scope, bootMod] = await Promise.all([
		import("effect/Effect"),
		import("effect/Scope"),
		import("../../packages/runner/src/boot.ts"),
	]);
	const loadedPathsAtS1 = readLoadedModulePaths();
	const s1StaticModules = loadedPathsAtS1.length;
	const s1VendorModules = loadedPathsAtS1.filter(isVendorModule).length;
	const s1FirstPartyModules = s1StaticModules - s1VendorModules;

	const scope = Effect.runSync(Scope.make());
	try {
		const bootResult = await Effect.runPromise(
			bootMod
				.dispatchRunnerBoot(
					{
						mode: "work",
						threadId,
						directory: dir,
						hostId,
						runnerInstanceId: `run_w1_${String(runIndex).padStart(4, "0")}`,
						runnerVersion: "1.0.0",
						spawnSecret: "w1-bench-secret",
						expectedPlacementEpoch: 1,
						kind: "thread",
						harness: "native",
						cwd: dir,
						model: "gpt-5-mini",
						thinkingLevel: "none",
						maxTurns: 4,
					},
					{
						processStartMs: S0_WALL_MS,
						journalConfig: {
							profile: "fast",
							skipDirtyPreflight: true,
						},
						loadNativeWork: () => Effect.succeed({ lazy: true }),
					},
				)
				.pipe(Scope.provide(scope)),
		);

		const s3Ns = Bun.nanoseconds();
		const s3CpuDelta = process.cpuUsage(S0_CPU);
		const s3WallMs = (s3Ns - S0_NS) / 1_000_000;
		const s3CpuMs = (s3CpuDelta.user + s3CpuDelta.system) / 1_000;
		const s3RssBytes = readRssBytes();
		const loadedPathsAtS3 = readLoadedModulePaths();
		const s3DynamicEvalModules = loadedPathsAtS3.length;
		const s3WorkspaceModules = loadedPathsAtS3.filter((p) => p.includes("/packages/")).length;
		const forbiddenModulesBeforeS4 = findForbiddenModules(loadedPathsAtS3);

		const s1WallMs = Math.max(
			0,
			bootResult.metrics.s1BootValidatedMs - bootResult.metrics.s0ProcessStartMs,
		);
		const s2WallMs = Math.max(
			0,
			bootResult.metrics.s2JournalOpenedMs - bootResult.metrics.s0ProcessStartMs,
		);

		const [engineMod, replayMod, toolsMod] = await Promise.all([
			import("../../packages/runner/src/engine.ts"),
			import("../../packages/inference/src/replay.ts"),
			import("../../packages/agent/src/tools.ts"),
		]);

		const usage = {
			inputTokens: 16,
			outputTokens: 8,
			cachedTokens: 0,
			reasoningTokens: 0,
			totalTokens: 24,
			estimatedPlanCredits: 0,
			replay: true,
		};
		const answerText = `W1 turn ${runIndex} complete.`;
		const cassette = replayMod.recordCassette({
			cassetteId: `w1-turn-${runIndex}`,
			mode: "ordered",
			provider: "openai",
			turns: [
				{
					events: [
						{ _tag: "ResponseStarted", responseId: `resp_w1_${runIndex}`, model: "gpt-5-mini" },
						{ _tag: "TextDelta", delta: answerText, outputIndex: 0 },
						{
							_tag: "ResponseCompleted",
							responseId: `resp_w1_${runIndex}`,
							model: "gpt-5-mini",
							stopReason: "stop",
							usage,
							response: {
								responseId: `resp_w1_${runIndex}`,
								model: "gpt-5-mini",
								provider: "openai",
								stopReason: "stop",
								text: answerText,
								toolCalls: [],
								usage,
							},
						},
					],
					usage,
				},
			],
		});

		const replayHandle = await Effect.runPromise(replayMod.makeReplayProvider(cassette));
		const toolRegistry = await Effect.runPromise(toolsMod.makeToolRegistry({ initialTools: [] }));

		const engine = await Effect.runPromise(
			engineMod
				.makeThreadEngine({
					journal: bootResult.journal,
					provider: replayHandle.provider,
					tools: toolRegistry,
					defaultModel: "gpt-5-mini",
					defaultThinkingLevel: "none",
					cwd: dir,
				})
				.pipe(Scope.provide(scope)),
		);

		await Effect.runPromise(
			engine.deliver({
				requestId: `w1-req-${runIndex}`,
				kind: "input",
				text: `W1 startup probe ${runIndex}`,
			}),
		);

		const runResult = await Effect.runPromise(engine.runPending());
		const s4WallMs = (Bun.nanoseconds() - S0_NS) / 1_000_000;

		await Effect.runPromise(engine.close);
		await Effect.runPromise(Scope.close(scope, (await import("effect/Exit")).void));

		Bun.gc(true);
		const s5WallMs = (Bun.nanoseconds() - S0_NS) / 1_000_000;
		const s5RssBytes = readRssBytes();

		const sample: SampleResult = {
			run: runIndex,
			writerEpoch: bootResult.hello.writerEpoch,
			s1WallMs: Number(s1WallMs.toFixed(3)),
			s1StaticModules,
			s1FirstPartyModules,
			s1VendorModules,
			s2WallMs: Number(s2WallMs.toFixed(3)),
			s3WallMs: Number(s3WallMs.toFixed(3)),
			s3CpuMs: Number(s3CpuMs.toFixed(3)),
			s3RssBytes,
			s3DynamicEvalModules,
			s3WorkspaceModules,
			forbiddenModulesBeforeS4,
			s4WallMs: Number(s4WallMs.toFixed(3)),
			s4TurnsExecuted: runResult.turnsExecuted,
			s4Outcome: runResult.lastOutcome ?? "unknown",
			s5WallMs: Number(s5WallMs.toFixed(3)),
			s5RssBytes,
		};
		process.stdout.write(`${JSON.stringify(sample)}\n`);
	} catch (error) {
		await Effect.runPromise(Scope.close(scope, (await import("effect/Exit")).void)).catch(() => {});
		throw error;
	}
}

function summarize(values: readonly number[]): {
	readonly p50: number;
	readonly p95: number;
	readonly max: number;
} {
	const sorted = [...values].sort((a, b) => a - b);
	const pick = (p: number): number => {
		if (sorted.length === 0) return 0;
		const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
		return Number((sorted[idx] ?? 0).toFixed(3));
	};
	return {
		p50: pick(0.5),
		p95: pick(0.95),
		max: pick(1),
	};
}

async function runParent(): Promise<void> {
	const baseDir = realpathSync(mkdtempSync(join(tmpdir(), "hudson-w1-")));
	const threadDir = join(baseDir, "thread");
	const threadId = "thr_01J1W1BENCH000000000000001";
	const hostId = "hst_01J1W1HOST0000000000000001";

	try {
		const [Effect, Scope, Exit, journalMod] = await Promise.all([
			import("effect/Effect"),
			import("effect/Scope"),
			import("effect/Exit"),
			import("../../packages/store/src/journal.ts"),
		]);

		const initScope = Effect.runSync(Scope.make());
		try {
			await Effect.runPromise(
				journalMod
					.openThreadJournal({
						directory: threadDir,
						runner: {
							hostId,
							runnerInstanceId: "run_w1_init",
							runnerVersion: "1.0.0",
						},
						expectedPlacementEpoch: 1,
						profile: "fast",
						create: true,
						init: {
							threadId,
							kind: "direct",
							role: "assistant",
							compactionProfile: "default",
							accessJson: JSON.stringify({ level: "workspace" }),
							hostId,
							placementEpoch: 1,
							placementState: "active",
							createdMs: Date.now(),
						},
					})
					.pipe(Scope.provide(initScope)),
			);
		} finally {
			await Effect.runPromise(Scope.close(initScope, Exit.void));
		}
		chmodSync(threadDir, 0o700);

		const samples: SampleResult[] = [];
		for (let i = 1; i <= RUNS; i++) {
			const proc = Bun.spawn(
				[
					process.execPath,
					import.meta.path,
					"--child",
					"--dir",
					threadDir,
					"--thread-id",
					threadId,
					"--host-id",
					hostId,
					"--run",
					String(i),
				],
				{
					stdout: "pipe",
					stderr: "pipe",
					env: { ...process.env },
				},
			);
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			if (exitCode !== 0) {
				throw new Error(`W1 child run ${i} failed (exit ${exitCode}): ${stderr}`);
			}
			const line = stdout.trim().split("\n").at(-1) ?? "";
			const parsed = JSON.parse(line) as SampleResult;
			if (parsed.s4TurnsExecuted < 1 || parsed.s4Outcome !== "done") {
				throw new Error(`W1 child run ${i} did not complete first turn: ${line}`);
			}
			samples.push(parsed);
		}

		const s1WallMs = summarize(samples.map((s) => s.s1WallMs));
		const s1StaticModules = summarize(samples.map((s) => s.s1StaticModules));
		const s1FirstPartyModules = summarize(samples.map((s) => s.s1FirstPartyModules));
		const s1VendorModules = summarize(samples.map((s) => s.s1VendorModules));
		const s2WallMs = summarize(samples.map((s) => s.s2WallMs));
		const s3WallMs = summarize(samples.map((s) => s.s3WallMs));
		const s3CpuMs = summarize(samples.map((s) => s.s3CpuMs));
		const s3RssMb = summarize(samples.map((s) => s.s3RssBytes / (1024 * 1024)));
		const s3RssBytes = summarize(samples.map((s) => s.s3RssBytes));
		const s3DynamicEvalModules = summarize(samples.map((s) => s.s3DynamicEvalModules));
		const s3WorkspaceModules = summarize(samples.map((s) => s.s3WorkspaceModules));
		const s4WallMs = summarize(samples.map((s) => s.s4WallMs));
		const s5WallMs = summarize(samples.map((s) => s.s5WallMs));
		const s5RssMb = summarize(samples.map((s) => s.s5RssBytes / (1024 * 1024)));
		const s5RssBytes = summarize(samples.map((s) => s.s5RssBytes));
		const forbiddenBeforeS4Count = samples.reduce(
			(acc, s) => acc + s.forbiddenModulesBeforeS4.length,
			0,
		);
		const monotonicEpochs = samples.every(
			(s, idx) => idx === 0 || s.writerEpoch > (samples[idx - 1]?.writerEpoch ?? 0),
		);

		const checks = {
			s3RssUnder90Mb: s3RssBytes.p95 < BUDGET_RSS_BYTES,
			s5RssUnder90Mb: s5RssBytes.p95 < BUDGET_RSS_BYTES,
			s3CpuUnder165Ms: s3CpuMs.p95 < BUDGET_S3_CPU_MS,
			s3WallUnder115Ms: s3WallMs.p95 < BUDGET_S3_WALL_MS,
			firstPartyStaticModulesWithinBudget: s1FirstPartyModules.max <= BUDGET_S1_FIRST_PARTY_MODULES,
			vendorStaticModulesWithinBudget: s1VendorModules.max <= BUDGET_S1_VENDOR_MODULES,
			zeroForbiddenModulesBeforeS4: forbiddenBeforeS4Count === 0,
			monotonicWriterEpochs: monotonicEpochs,
		};
		const allPassed = Object.values(checks).every(Boolean);

		const report = {
			benchmark: "w1-startup",
			runs: samples.length,
			waterfall: {
				s1WallMs,
				s1StaticModules,
				s1FirstPartyModules,
				s1VendorModules,
				s2WallMs,
				s3WallMs,
				s3CpuMs,
				s3RssMb,
				s3RssBytes,
				s3DynamicEvalModules,
				s3WorkspaceModules,
				s4WallMs,
				s5WallMs,
				s5RssMb,
				s5RssBytes,
				forbiddenBeforeS4Count,
				monotonicWriterEpochs: monotonicEpochs,
			},
			budgets: {
				s3RssBytesLt: BUDGET_RSS_BYTES,
				s5RssBytesLt: BUDGET_RSS_BYTES,
				s3CpuMsLt: BUDGET_S3_CPU_MS,
				s3WallMsLt: BUDGET_S3_WALL_MS,
				firstPartyStaticModulesLte: BUDGET_S1_FIRST_PARTY_MODULES,
				vendorStaticModulesLte: BUDGET_S1_VENDOR_MODULES,
				forbiddenModulesBeforeS4Eq: 0,
			},
			checks,
			allPassed,
		};

		console.log(JSON.stringify(report, null, 2));
		if (!allPassed) {
			process.exit(1);
		}
	} finally {
		rmSync(baseDir, { recursive: true, force: true });
	}
}

if (process.argv.includes("--child")) {
	try {
		await runChild(process.argv.slice(2));
	} catch (error) {
		const exitCode =
			typeof error === "object" &&
			error !== null &&
			"exitCode" in error &&
			typeof (error as { readonly exitCode?: unknown }).exitCode === "number"
				? (error as { readonly exitCode: number }).exitCode
				: 1;
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(exitCode);
	}
} else {
	const { assertNoAmbientApiKey } = await import("../../packages/inference/src/types.ts");
	const Effect = await import("effect/Effect");
	const envExit = Effect.runSyncExit(assertNoAmbientApiKey(process.env));
	if (envExit._tag === "Failure") {
		console.error(
			"Ambient OPENAI_API_KEY environment variable is forbidden; Hudson uses ChatGPT subscription sign-in only",
		);
		process.exit(78);
	}
	await runParent();
}
