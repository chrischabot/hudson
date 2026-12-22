import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import type { AccountScopeKey, OutboxWirePort, TranscriptEntry } from "@hudson/client";
import { createSqliteClientPersistence } from "@hudson/client/persistence-sqlite";
import { sha256Hex } from "@hudson/protocol/canonical";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { resolveCliVersion } from "./arguments.ts";
import { compileCli } from "./build-cli.ts";
import { followThreadFeed, type ThreadFeedEvent, threadFeedKey } from "./thread-feed.ts";

interface BunBuildMetafileInputLike {
	readonly bytes?: number;
}

interface BunBuildMetafileOutputLike {
	readonly bytes?: number;
	readonly entryPoint?: string;
	readonly inputs?: Readonly<Record<string, { readonly bytesInOutput?: number }>>;
	readonly imports?: readonly {
		readonly path: string;
		readonly kind?: string;
	}[];
}

interface BunBuildMetafileLike {
	readonly inputs?: Readonly<Record<string, BunBuildMetafileInputLike>>;
	readonly outputs?: Readonly<Record<string, BunBuildMetafileOutputLike>>;
}

interface BunBuildArtifactLike {
	readonly path: string;
	readonly kind: "entry-point" | "chunk" | "asset" | "sourcemap" | "bytecode";
	readonly size: number;
	readonly text: () => Promise<string>;
}

interface BunBuildResultLike {
	readonly success: boolean;
	readonly outputs: readonly BunBuildArtifactLike[];
	readonly logs: readonly unknown[];
	readonly metafile?: BunBuildMetafileLike;
}

interface BunBuildApi {
	readonly build: (config: Record<string, unknown>) => Promise<BunBuildResultLike>;
}

function getBunBuildApi(): BunBuildApi {
	const g: unknown = Reflect.get(globalThis, "Bun");
	if (typeof g === "object" && g !== null && typeof Reflect.get(g, "build") === "function")
		return { build: Reflect.get(g, "build") as BunBuildApi["build"] };
	throw new Error("Bun.build is unavailable in this runtime.");
}

function normalizeArtifactKey(path: string): string {
	const normalized = path.replaceAll("\\", "/").replace(/^\.\//u, "");
	const lastSlash = normalized.lastIndexOf("/");
	return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
}

function collectStaticClosure(
	entryKey: string | undefined,
	outputs: Readonly<Record<string, BunBuildMetafileOutputLike>>,
): ReadonlySet<string> {
	const visited = new Set<string>();
	if (entryKey === undefined) return visited;
	const byBasename = new Map<string, string>();
	for (const key of Object.keys(outputs)) {
		byBasename.set(normalizeArtifactKey(key), key);
	}
	const queue: string[] = [entryKey];
	while (queue.length > 0) {
		const current = queue.shift();
		if (current === undefined || visited.has(current)) continue;
		visited.add(current);
		const meta = outputs[current];
		if (meta?.imports === undefined) continue;
		for (const imp of meta.imports) {
			if (imp.kind === "dynamic-import") continue;
			const resolvedKey = outputs[imp.path]
				? imp.path
				: byBasename.get(normalizeArtifactKey(imp.path));
			if (resolvedKey !== undefined && !visited.has(resolvedKey)) {
				queue.push(resolvedKey);
			}
		}
	}
	return visited;
}

interface LaunchSamples {
	readonly runs: number;
	readonly minMs: number;
	readonly p50Ms: number;
	readonly p95Ms: number;
	readonly maxMs: number;
	readonly samplesMs: readonly number[];
}
interface W1CliVersionLatencyReport extends LaunchSamples {
	readonly source: LaunchSamples;
	readonly compiled: LaunchSamples;
	readonly artifactSha256: string;
	readonly p50BudgetMs: number;
	readonly p95BudgetMs: number;
	readonly withinBudget: boolean;
	readonly tuiExcludedFromColdClosure: boolean;
	readonly coldClosureInputsCount: number;
	readonly stdoutSample: string;
}

export async function measureCliVersionLatency(options?: {
	readonly repoRoot?: string;
	readonly runs?: number;
	readonly compiledPath?: string;
	readonly p50BudgetMs?: number;
	readonly p95BudgetMs?: number;
}): Promise<W1CliVersionLatencyReport> {
	const repoRoot = options?.repoRoot ?? resolve(import.meta.dir, "../../..");
	const runs = options?.runs ?? 50;
	if (!Number.isSafeInteger(runs) || runs < 1)
		throw new RangeError("runs must be a positive integer");
	const p50BudgetMs = options?.p50BudgetMs ?? 30;
	const p95BudgetMs = options?.p95BudgetMs ?? 40;
	const cliMainPath = resolve(repoRoot, "apps/cli/src/main.ts");

	const dir = mkdtempSync(join(tmpdir(), "hudson-w1-"));
	const compiledPath = options?.compiledPath ? resolve(options.compiledPath) : join(dir, "hudson");
	let artifactSha256: string;
	let stdoutSample = "";
	const sourceTimes: number[] = [];
	const compiledTimes: number[] = [];
	const launch = (args: string[], samples: number[]) => {
		const start = performance.now();
		const result = Bun.spawnSync([...args, "--version"], { cwd: dir, timeout: 5000 });
		samples.push(performance.now() - start);
		const output = result.stdout.toString().trim();
		if (
			result.exitCode !== 0 ||
			result.stderr.length ||
			!output.startsWith("Hudson ") ||
			(stdoutSample && stdoutSample.split("\n")[0] !== output.split("\n")[0])
		) {
			throw new Error(`Invalid version response: ${output} ${result.stderr}`);
		}
		stdoutSample = output;
	};
	try {
		if (!options?.compiledPath) {
			compileCli(repoRoot, compiledPath);
		}
		artifactSha256 = new Bun.CryptoHasher("sha256")
			.update(await Bun.file(compiledPath).arrayBuffer())
			.digest("hex");
		for (let i = 0; i < runs; i++) {
			launch([process.execPath, cliMainPath], sourceTimes);
			launch([compiledPath], compiledTimes);
		}
		const tui = Bun.spawnSync([compiledPath, "tui", "--headless", "--json"], {
			cwd: dir,
			timeout: 5000,
		});
		if (tui.exitCode !== 0 || tui.stderr.length)
			throw new Error(`Compiled TUI failed: ${tui.stderr}`);
		const session = JSON.parse(tui.stdout.toString());
		if (
			session.headless !== true ||
			session.restoredPhase !== "restored" ||
			!(session.frameLines > 1) ||
			!session.frame.includes("Hudson")
		)
			throw new Error("Invalid compiled TUI frame");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	const summarize = (samplesMs: number[]): LaunchSamples => {
		const sorted = [...samplesMs].sort((a, b) => a - b);
		const quantile = (p: number) => sorted[Math.max(0, Math.ceil(p * runs) - 1)] as number;
		return {
			runs,
			minMs: quantile(0),
			p50Ms: quantile(0.5),
			p95Ms: quantile(0.95),
			maxMs: quantile(1),
			samplesMs,
		};
	};
	const source = summarize(sourceTimes);
	const compiled = summarize(compiledTimes);
	const build = await getBunBuildApi().build({
		entrypoints: [cliMainPath],
		target: "bun",
		format: "esm",
		splitting: true,
		minify: true,
		metafile: true,
		external: ["@opentui/core-*", "web-tree-sitter", "web-tree-sitter/*"],
	});

	if (!build.success) {
		throw new Error(`Bun.build on apps/cli/src/main.ts failed: ${JSON.stringify(build.logs)}`);
	}

	const metaOutputs = build.metafile?.outputs ?? {};
	const mainKey = Object.entries(metaOutputs).find(([, meta]) => {
		const ep = meta.entryPoint?.replaceAll("\\", "/");
		return ep !== undefined && (ep === "main.ts" || ep.endsWith("/main.ts"));
	})?.[0];
	if (mainKey === undefined) {
		throw new Error("Could not locate apps/cli/src/main.ts entry output in Bun.build metafile.");
	}
	const coldClosure = collectStaticClosure(mainKey, metaOutputs);
	const coldInputs = new Set<string>();
	let tuiInColdClosure = false;

	for (const outputKey of coldClosure) {
		const outputMeta = metaOutputs[outputKey];
		for (const [inputPath, stats] of Object.entries(outputMeta?.inputs ?? {})) {
			if ((stats.bytesInOutput ?? 0) <= 0) continue;
			coldInputs.add(inputPath);
			const normalized = inputPath.replaceAll("\\", "/");
			if (
				normalized.includes("packages/ui-tui/") ||
				normalized.includes("@hudson/ui-tui") ||
				normalized.includes("@effect/ui-opentui") ||
				normalized.includes("@opentui/core")
			) {
				tuiInColdClosure = true;
			}
		}
	}

	return {
		...compiled,
		source,
		compiled,
		artifactSha256,
		p50BudgetMs,
		p95BudgetMs,
		withinBudget: [compiled, source].every((s) => s.p50Ms < p50BudgetMs && s.p95Ms < p95BudgetMs),
		tuiExcludedFromColdClosure: !tuiInColdClosure,
		coldClosureInputsCount: coldInputs.size,
		stdoutSample,
	};
}

interface GlobalClosureTargetSpec {
	readonly name: string;
	readonly entryRelativePath: string;
	readonly target: "browser" | "bun";
	readonly external?: readonly string[];
}

const GLOBAL_RING6A_CLOSURE_TARGETS: readonly GlobalClosureTargetSpec[] = Object.freeze([
	{ name: "apps/web/main", entryRelativePath: "apps/web/src/main.ts", target: "browser" },
	{ name: "apps/web/worker", entryRelativePath: "apps/web/worker/main.ts", target: "browser" },
	{
		name: "apps/desktop/renderer",
		entryRelativePath: "apps/desktop/src/renderer.ts",
		target: "browser",
	},
	{ name: "apps/mobile/main", entryRelativePath: "apps/mobile/src/main.ts", target: "browser" },
	{
		name: "apps/workbench/index",
		entryRelativePath: "apps/workbench/src/index.ts",
		target: "browser",
	},
	{
		name: "apps/cli/main",
		entryRelativePath: "apps/cli/src/main.ts",
		target: "bun",
		external: ["@opentui/core-*", "web-tree-sitter", "web-tree-sitter/*"],
	},
	{
		name: "packages/ui-tui/index",
		entryRelativePath: "packages/ui-tui/src/index.ts",
		target: "bun",
		external: ["@opentui/core-*", "web-tree-sitter", "web-tree-sitter/*"],
	},
]);

interface GlobalClosureViolation {
	readonly target: string;
	readonly artifact: string;
	readonly packageName: string;
	readonly bytes: number;
	readonly detail: string;
}

interface GlobalClosureTargetReport {
	readonly name: string;
	readonly entryRelativePath: string;
	readonly target: "browser" | "bun";
	readonly success: boolean;
	readonly chunkCount: number;
	readonly totalRawBytes: number;
	readonly forbiddenBytes: number;
	readonly violations: readonly GlobalClosureViolation[];
}

interface GlobalZeroReactClosureReport {
	readonly passed: boolean;
	readonly targetsAudited: number;
	readonly totalChunks: number;
	readonly totalRawBytes: number;
	readonly forbiddenBytes: number;
	readonly results: readonly GlobalClosureTargetReport[];
	readonly violations: readonly GlobalClosureViolation[];
}

function buildGlobalForbiddenMatchers(): readonly {
	readonly label: string;
	readonly pathPattern: RegExp;
}[] {
	// invariant(BP05-Ring6A): construct forbidden module matchers dynamically so this audit file never embeds literal forbidden package specifiers.
	const r = ["r", "e", "a", "c", "t"].join("");
	const rd = [r, "-", "dom"].join("");
	const baseUiScope = ["@", "base-ui"].join("");
	const baseUi = [baseUiScope, "/", r].join("");
	const shadcnScope = ["@", "shadcn"].join("");
	const shadcn = [shadcnScope, "/", r].join("");
	const streamdown = ["stream", "down"].join("");
	const tanstackScope = ["@", "tan", "stack"].join("");
	const lucide = ["lucide", "-", r].join("");
	const pierreReact = ["@", "pierre", "/", "diffs", "/", r].join("");
	const zustand = ["zu", "stand"].join("");

	return [
		{ label: r, pathPattern: new RegExp(`(?:^|[/\\\\])node_modules[/\\\\]${r}[/\\\\]`, "i") },
		{ label: rd, pathPattern: new RegExp(`(?:^|[/\\\\])node_modules[/\\\\]${rd}[/\\\\]`, "i") },
		{
			label: baseUi,
			pathPattern: new RegExp(`(?:^|[/\\\\])node_modules[/\\\\]${baseUiScope}[/\\\\]`, "i"),
		},
		{
			label: shadcn,
			pathPattern: new RegExp(`(?:^|[/\\\\])node_modules[/\\\\]${shadcnScope}[/\\\\]`, "i"),
		},
		{
			label: streamdown,
			pathPattern: new RegExp(`(?:^|[/\\\\])node_modules[/\\\\]${streamdown}[/\\\\]`, "i"),
		},
		{
			label: `${tanstackScope}/*`,
			pathPattern: new RegExp(`(?:^|[/\\\\])node_modules[/\\\\]${tanstackScope}[/\\\\]`, "i"),
		},
		{
			label: lucide,
			pathPattern: new RegExp(`(?:^|[/\\\\])node_modules[/\\\\]${lucide}[/\\\\]`, "i"),
		},
		{
			label: pierreReact,
			pathPattern: new RegExp(`@pierre[/\\\\]diffs[/\\\\]${r}(?:[/\\\\.]|$)`, "i"),
		},
		{
			label: zustand,
			pathPattern: new RegExp(`(?:^|[/\\\\])node_modules[/\\\\]${zustand}[/\\\\]`, "i"),
		},
	];
}

function buildGlobalForbiddenRuntimeSignatures(): readonly string[] {
	const r = ["r", "e", "a", "c", "t"].join("");
	return [
		["__SECRET_INTERNALS", "_DO_NOT_USE_OR_YOU_WILL_BE_FIRED"].join(""),
		["__CLIENT_INTERNALS", "_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE"].join(""),
		[r, ".transitional.element"].join(""),
		[r, "-dom/client"].join(""),
	];
}

export async function auditGlobalRing6AZeroReactClosure(options?: {
	readonly repoRoot?: string;
	readonly targets?: readonly GlobalClosureTargetSpec[];
}): Promise<GlobalZeroReactClosureReport> {
	const repoRoot = options?.repoRoot ?? resolve(import.meta.dir, "../../..");
	const targets = options?.targets ?? GLOBAL_RING6A_CLOSURE_TARGETS;
	const bunBuild = getBunBuildApi();
	const forbiddenPackages = buildGlobalForbiddenMatchers();
	const forbiddenSignatures = buildGlobalForbiddenRuntimeSignatures();

	const results: GlobalClosureTargetReport[] = [];
	const allViolations: GlobalClosureViolation[] = [];
	let totalChunks = 0;
	let totalRawBytes = 0;
	let totalForbiddenBytes = 0;

	for (const spec of targets) {
		const entryPath = resolve(repoRoot, spec.entryRelativePath);
		const build = await bunBuild.build({
			entrypoints: [entryPath],
			target: spec.target,
			format: "esm",
			splitting: true,
			minify: true,
			metafile: true,
			...(spec.external !== undefined ? { external: [...spec.external] } : {}),
		});

		const violations: GlobalClosureViolation[] = [];
		let targetRawBytes = 0;
		let targetForbiddenBytes = 0;

		if (!build.success) {
			violations.push({
				target: spec.name,
				artifact: spec.entryRelativePath,
				packageName: "build",
				bytes: 0,
				detail: `Bun.build failed for ${spec.entryRelativePath}: ${JSON.stringify(build.logs)}`,
			});
		}

		const metaInputs = build.metafile?.inputs ?? {};
		const metaOutputs = build.metafile?.outputs ?? {};

		for (const [inputPath, meta] of Object.entries(metaInputs)) {
			for (const forbidden of forbiddenPackages) {
				if (forbidden.pathPattern.test(inputPath)) {
					const bytes = meta.bytes ?? 1;
					targetForbiddenBytes += bytes;
					violations.push({
						target: spec.name,
						artifact: inputPath,
						packageName: forbidden.label,
						bytes,
						detail: `Forbidden package '${forbidden.label}' found in metafile input '${inputPath}'.`,
					});
				}
			}
		}

		for (const [outputKey, outputMeta] of Object.entries(metaOutputs)) {
			for (const [inputPath, stats] of Object.entries(outputMeta.inputs ?? {})) {
				const bytes = stats.bytesInOutput ?? 0;
				if (bytes <= 0) continue;
				for (const forbidden of forbiddenPackages) {
					if (forbidden.pathPattern.test(inputPath)) {
						targetForbiddenBytes += bytes;
						violations.push({
							target: spec.name,
							artifact: outputKey,
							packageName: forbidden.label,
							bytes,
							detail: `Chunk '${outputKey}' emitted ${bytes} bytes of '${forbidden.label}' via '${inputPath}'.`,
						});
					}
				}
			}
		}

		for (const artifact of build.outputs) {
			targetRawBytes += artifact.size;
			if (!artifact.path.endsWith(".js") && !artifact.path.endsWith(".mjs")) continue;
			const text = await artifact.text();
			for (const sig of forbiddenSignatures) {
				if (text.includes(sig)) {
					targetForbiddenBytes += sig.length;
					violations.push({
						target: spec.name,
						artifact: artifact.path,
						packageName: sig,
						bytes: sig.length,
						detail: `Runtime signature '${sig}' detected in emitted chunk '${artifact.path}'.`,
					});
				}
			}
		}

		totalChunks += build.outputs.length;
		totalRawBytes += targetRawBytes;
		totalForbiddenBytes += targetForbiddenBytes;
		allViolations.push(...violations);
		results.push({
			name: spec.name,
			entryRelativePath: spec.entryRelativePath,
			target: spec.target,
			success: build.success,
			chunkCount: build.outputs.length,
			totalRawBytes: targetRawBytes,
			forbiddenBytes: targetForbiddenBytes,
			violations,
		});
	}

	return {
		passed:
			allViolations.length === 0 && totalForbiddenBytes === 0 && results.every((r) => r.success),
		targetsAudited: results.length,
		totalChunks,
		totalRawBytes,
		forbiddenBytes: totalForbiddenBytes,
		results,
		violations: allViolations,
	};
}

interface DesktopModuleLike {
	readonly createInMemoryWebLockHub: () => unknown;
	readonly mountDesktopRenderer: (
		container: HTMLElement,
		options: Readonly<Record<string, unknown>>,
	) => Effect.Effect<{
		readonly windowId: string;
		readonly mounted: {
			readonly controller: {
				readonly outbox: {
					readonly enqueue: (
						req: Readonly<Record<string, unknown>>,
					) => Effect.Effect<unknown, unknown>;
				};
				readonly instrumentation: {
					readonly snapshotCounts: () => Readonly<Record<string, number>>;
					readonly totalRowViews: () => number;
					readonly reset: () => void;
				};
				readonly appendStreamingToken: (
					threadId: string,
					delta: string,
					options?: { readonly rowKey?: string; readonly streaming?: boolean },
				) => { readonly markdown: string; readonly streaming: boolean };
				readonly ingestThreadEntries: (
					threadId: string,
					entries: readonly TranscriptEntry[],
				) => Effect.Effect<readonly string[]>;
			};
			readonly refresh: () => void;
		};
		readonly multiWindow: {
			readonly receivedMessages: () => Effect.Effect<
				readonly { kind: string; requestId?: string }[]
			>;
		};
		readonly dispatchOutboxIfLeader: (
			wire: OutboxWirePort,
			options?: { readonly leaseTtlMs?: number; readonly allowMailboxFallback?: boolean },
		) => Effect.Effect<
			{
				readonly leader: boolean;
				readonly skipped: boolean;
				readonly dispatched: number;
				readonly applied: number;
			},
			unknown
		>;
		readonly dispose: () => Effect.Effect<void>;
	}>;
}

interface HappyDomWindowLike {
	readonly document: Document;
	readonly happyDOM: { close: () => Promise<void> };
	readonly setTimeout: (callback: () => void, ms: number) => unknown;
	readonly getComputedStyle: (el: Element) => CSSStyleDeclaration;
	readonly [key: string]: unknown;
}

interface HappyDomModuleLike {
	readonly Window: new (options?: {
		readonly url?: string;
		readonly width?: number;
		readonly height?: number;
	}) => HappyDomWindowLike;
}

async function withDynamicHappyDom<A>(
	happyDomModule: HappyDomModuleLike,
	url: string,
	fn: (win: HappyDomWindowLike, doc: Document) => Promise<A>,
): Promise<A> {
	const win = new happyDomModule.Window({ url, width: 1440, height: 900 });
	const keys = [
		"window",
		"scheduler",
		"document",
		"CSS",
		"CSSStyleSheet",
		"DOMMatrix",
		"HTMLElement",
		"HTMLIFrameElement",
		"Element",
		"Node",
		"SVGElement",
		"ShadowRoot",
		"HTMLButtonElement",
		"HTMLInputElement",
		"HTMLTextAreaElement",
		"HTMLCanvasElement",
		"HTMLImageElement",
		"KeyboardEvent",
		"PointerEvent",
		"MouseEvent",
		"FocusEvent",
		"Event",
		"CustomEvent",
		"MessageEvent",
		"ResizeObserver",
		"MutationObserver",
		"DOMParser",
		"Comment",
		"Text",
		"DocumentFragment",
		"customElements",
		"requestAnimationFrame",
		"cancelAnimationFrame",
		"getComputedStyle",
		"history",
	] as const;

	const prev = new Map<string, PropertyDescriptor | undefined>();
	const g = globalThis as Record<string, unknown>;

	for (const k of keys) {
		prev.set(k, Object.getOwnPropertyDescriptor(g, k));
		const val =
			k === "window"
				? win
				: k === "scheduler"
					? { postTask: (task: () => void) => win.setTimeout(task, 0) }
					: k === "getComputedStyle"
						? (el: Element) => win.getComputedStyle(el)
						: win[k];
		if (val !== undefined) {
			Object.defineProperty(g, k, {
				value: val,
				configurable: true,
				writable: true,
			});
		}
	}

	try {
		return await fn(win, win.document);
	} finally {
		for (const k of keys) {
			const desc = prev.get(k);
			if (desc === undefined) {
				delete g[k];
			} else {
				Object.defineProperty(g, k, desc);
			}
		}
		await win.happyDOM.close();
	}
}

function renderedLiveText(frame: string): string | undefined {
	const marker = "[LIVE*] ";
	const line = frame.split("\n").find((row) => row.includes(marker));
	if (!line) return undefined;
	const text = line.slice(line.indexOf(marker) + marker.length);
	return text.split("│", 1)[0]?.trimEnd();
}

interface W8CrossSurfaceReport {
	readonly passed: boolean;
	readonly surfaces: readonly ["desktop-window-1", "desktop-window-2", "hudson-tui"];
	readonly threadId: string;
	readonly sharedSqliteBasename: string;
	readonly enqueuedCount: number;
	readonly desktopWindow1Dispatched: number;
	readonly desktopWindow2Skipped: boolean;
	readonly tuiDispatched: number;
	readonly uniqueWireSendCount: number;
	readonly duplicateSendCount: number;
	readonly maxElectionGeneration: number;
	readonly initialElectionGeneration: number;
	readonly successorElectionGeneration: number;
	readonly previousLeaderFenced: boolean;
	readonly fencedWireSends: number;
	readonly tuiPid: number;
	readonly broadcastReceipts: number;
	readonly settledRowCount: number;
	readonly settledRowRerendersWindow1: number;
	readonly settledRowRerendersWindow2: number;
	readonly settledDomNodesStableWindow1: boolean;
	readonly settledDomNodesStableWindow2: boolean;
	readonly streamTokensDelivered: number;
	readonly convergedText: string;
	readonly convergedTextHash: string;
	readonly tuiFrameUpdated: boolean;
	readonly tuiResizedFrameUpdated: boolean;
	readonly allSurfacesConverged: boolean;
	readonly durationMs: number;
}

export async function runW8CrossSurfaceBenchmark(options?: {
	readonly repoRoot?: string;
}): Promise<W8CrossSurfaceReport> {
	const startedAt = performance.now();
	const repoRoot = options?.repoRoot ?? resolve(import.meta.dir, "../../..");
	const workDir = mkdtempSync(join(tmpdir(), "hudson-w8-6a-"));
	const sharedDbPath = join(workDir, "shared-client.sqlite");

	try {
		const desktopUrl = pathToFileURL(resolve(repoRoot, "apps/desktop/src/index.ts")).href;
		const happyDomUrl = pathToFileURL(
			resolve(repoRoot, "apps/desktop/node_modules/happy-dom/lib/index.js"),
		).href;

		const [desktopMod, happyDomMod] = await Promise.all([
			import(desktopUrl) as Promise<DesktopModuleLike>,
			import(happyDomUrl) as Promise<HappyDomModuleLike>,
		]);

		const threadId = "thr_01J9W8CR0SSSRFACE000000001";
		const hostId = "host_w8desktopandtuishared00001";
		const scope: AccountScopeKey = {
			accountId: "acct_default",
			principalId: "prin_tui",
		};

		const settledEntries: readonly TranscriptEntry[] = [
			{
				entryId: 1,
				kind: "user",
				createdAt: 1_760_000_000_000,
				text: "Summarize Ring 6A readiness across desktop and TUI.",
			},
			{
				entryId: 2,
				kind: "assistant",
				createdAt: 1_760_000_001_000,
				text: "Settled history row committed before live streaming begins.",
			},
		];

		const streamTokens = [
			"Hudson ",
			"Ring ",
			"6A ",
			"streams ",
			"identically ",
			"across ",
			"three ",
			"surfaces.",
		] as const;
		const expectedConvergedText = streamTokens.join("");

		const sentRequestIds: string[] = [];
		const uniqueSent = new Set<string>();
		const duplicateRequestIds: string[] = [];

		const sharedWire: OutboxWirePort = {
			send: (record) =>
				Effect.sync(() => {
					sentRequestIds.push(record.requestId);
					if (uniqueSent.has(record.requestId)) {
						duplicateRequestIds.push(record.requestId);
					} else {
						uniqueSent.add(record.requestId);
					}
					return { kind: "applied" as const, receipt: { ok: true, requestId: record.requestId } };
				}),
			reconcile: (record) =>
				Effect.sync(() =>
					uniqueSent.has(record.requestId)
						? { kind: "applied" as const }
						: { kind: "absent" as const },
				),
		};

		const url = `https://hudson.local/t/${threadId}`;
		const report = await withDynamicHappyDom(happyDomMod, url, async (_, doc1) =>
			withDynamicHappyDom(happyDomMod, url, async (_, doc2) =>
				Effect.runPromise(
					Effect.scoped(
						Effect.gen(function* () {
							const locks = desktopMod.createInMemoryWebLockHub();
							const mount = (doc: Document, windowId: string) =>
								Effect.gen(function* () {
									const container = doc.createElement("div");
									doc.body.appendChild(container);
									const persistence = yield* createSqliteClientPersistence(sharedDbPath);
									const desk = yield* Effect.acquireRelease(
										desktopMod.mountDesktopRenderer(container, {
											windowId,
											locks,
											appOptions: {
												scope,
												windowId,
												initialHref: `/t/${threadId}`,
												persistence,
												workspace: { activeThreadId: threadId },
												rootDocument: doc,
											},
										}),
										(handle) => handle.dispose(),
									);
									return {
										desk,
										persistence,
										container,
										seen: { seq: 0, text: "", nodes: [] as Element[] },
									};
								});
							const windows = [
								yield* mount(doc1, "desktop-window-1"),
								yield* mount(doc2, "desktop-window-2"),
							] as const;
							const [first, second] = windows;
							const lockName = `hudson:outbox:${scope.accountId}::${scope.principalId}`;
							const initial = yield* first.persistence.acquireLease(
								lockName,
								first.desk.windowId,
								15000,
							);
							if (initial?.electionGeneration !== 1)
								throw new Error("Initial SQLite leader did not acquire generation 1");
							for (const { desk } of windows) {
								yield* desk.mounted.controller.outbox.enqueue({
									requestId: `req_${desk.windowId}`,
									hostId,
									threadId,
									operationKind: "thread.message",
									targetKey: threadId,
									payload: {
										thread: threadId,
										content: [{ type: "text", text: desk.windowId }],
										attachments: [],
										whenBusy: "followUp",
									},
								});
							}
							yield* first.persistence.releaseLease(initial);
							const proc = yield* Effect.acquireRelease(
								Effect.sync(() =>
									Bun.spawn(
										[
											process.execPath,
											resolve(repoRoot, "apps/cli/src/main.ts"),
											"tui",
											"--db",
											sharedDbPath,
											"--thread",
											threadId,
											"--follow",
											"--resize",
											"88x28",
											"--headless",
											"--json",
											"--submit",
											"Message from Hudson TUI",
										],
										{
											cwd: workDir,
											stdin: "ignore",
											stdout: "pipe",
											stderr: "pipe",
											timeout: 12000,
										},
									),
								),
								(child) =>
									Effect.promise(async () => {
										if (child.exitCode === null) child.kill("SIGKILL");
										await child.exited;
									}),
							);
							const errors = new Response(proc.stderr).text();
							const output = createInterface({
								input: Readable.from(proc.stdout),
								crlfDelay: Infinity,
							});
							yield* Effect.addFinalizer(() => Effect.sync(() => output.close()));
							const lines = output[Symbol.asyncIterator]();
							const next = async () => {
								const line = await lines.next();
								if (line.done) throw new Error(`Premature TUI exit: ${await errors}`);
								return JSON.parse(line.value);
							};
							const ready = yield* Effect.promise(next);
							if (
								ready.event !== "ready" ||
								ready.pid !== proc.pid ||
								ready.lease.role !== "leader" ||
								ready.lease.lockName !== lockName ||
								!Number.isSafeInteger(ready.lease.electionGeneration) ||
								ready.lease.electionGeneration < 2
							)
								throw new Error("Missing TUI lease handoff");
							const queued = yield* first.persistence.listOutbox(scope);
							const row = queued[0];
							if (!row) throw new Error("Missing outbox head");
							const staleWrite = yield* Effect.flip(
								first.persistence.casOutbox(
									scope,
									row.requestId,
									row.revision,
									{ status: "sending" },
									initial,
								),
							);
							const fenced =
								!(yield* first.persistence.verifyLease(initial)) &&
								staleWrite.message.includes("Lease fence failed");
							const sendsBefore = sentRequestIds.length;
							yield* first.desk.dispatchOutboxIfLeader(sharedWire);
							const fencedWireSends = sentRequestIds.length - sendsBefore;
							const skipped = yield* second.desk.dispatchOutboxIfLeader(sharedWire);

							return yield* Effect.promise(async () => {
								const abort = new AbortController();
								const observations = windows.map((w) => w.seen);
								const readers = windows.map(({ persistence, desk, container, seen }) =>
									followThreadFeed(
										persistence,
										scope,
										threadId,
										abort.signal,
										async (event, seq) => {
											const controller = desk.mounted.controller;
											if (event.kind === "history") {
												await Effect.runPromise(
													controller.ingestThreadEntries(threadId, event.entries),
												);
												desk.mounted.refresh();
												await Bun.sleep(0);
												seen.nodes = [
													...container.querySelectorAll('[data-slot="settled-row-wrapper"]'),
												];
												controller.instrumentation.reset();
											} else if (event.kind === "delta") {
												controller.appendStreamingToken(threadId, event.text, {
													rowKey: "live",
													streaming: true,
												});
												await Bun.sleep(0);
												seen.text =
													container.querySelector('[data-row-kind="live-tail"]')?.textContent ?? "";
											}
											seen.seq = seq;
										},
									),
								);
								const readersDone = Promise.all(readers);
								void readersDone.catch(() => {});
								try {
									let seq = 0;
									const publish = async (event: ThreadFeedEvent) => {
										await Effect.runPromise(
											first.persistence.saveQuery(scope, threadFeedKey(threadId, ++seq), event),
										);
										const frame = await next();
										if (event.kind !== "end" && (frame.event !== "frame" || frame.seq !== seq))
											throw new Error("Out-of-order TUI frame");
										const deadline = performance.now() + 2500;
										while (observations.some((o) => o.seq !== seq)) {
											if (performance.now() >= deadline)
												throw new Error(`Desktop consumers stalled at ${seq}`);
											await Promise.race([readersDone, Bun.sleep(5)]);
										}
										return frame;
									};
									await publish({ kind: "history", entries: settledEntries });
									let expected = "";
									for (const token of streamTokens) {
										expected += token;
										const frame = await publish({ kind: "delta", text: token });
										if (
											renderedLiveText(frame.frame) !== expected.trimEnd() ||
											observations.some((o) => o.text.trimEnd() !== expected.trimEnd())
										)
											throw new Error(
												`Frame divergence at ${seq}: ${JSON.stringify(observations.map((o) => o.text))} vs ${JSON.stringify(frame.frame)}`,
											);
									}
									const last = await publish({ kind: "end" });
									await readersDone;
									if ((await proc.exited) !== 0 || (await errors).length)
										throw new Error("TUI did not exit cleanly");
									const dispatched = await Effect.runPromise(
										first.desk.dispatchOutboxIfLeader(sharedWire),
									);
									const deadline = performance.now() + 1000;
									let receipts = new Set<string | undefined>();
									do {
										await Bun.sleep(5);
										receipts = new Set(
											(await Effect.runPromise(second.desk.multiWindow.receivedMessages()))
												.filter((m) => m.kind === "outbox.receipt")
												.map((m) => m.requestId),
										);
									} while (receipts.size < queued.length && performance.now() < deadline);
									const count = (w: typeof first) =>
										w.desk.mounted.controller.instrumentation.totalRowViews();
									const stable = (w: typeof first) => {
										const prior = w.seen.nodes;
										const after = w.container.querySelectorAll('[data-slot="settled-row-wrapper"]');
										return (
											prior.length >= 2 &&
											prior.length === after.length &&
											prior.every((n, j) => n === after[j])
										);
									};
									const tuiFrameUpdated = renderedLiveText(last.frame) === expected;
									const tuiResizedFrameUpdated = renderedLiveText(last.resizedFrame) === expected;
									const allSurfacesConverged =
										tuiFrameUpdated && observations.every((o) => o.text === expected);
									using inspect = new Database(sharedDbPath, { readonly: true });
									const maxElectionGeneration =
										inspect
											.query<{ generation: number }, [string]>(
												"SELECT election_generation AS generation FROM leases WHERE lock_name = ?",
											)
											.get(lockName)?.generation ?? 0;
									const passed =
										maxElectionGeneration >= ready.lease.electionGeneration &&
										fenced &&
										fencedWireSends === 0 &&
										skipped.skipped &&
										queued.length === 3 &&
										queued.every(
											(row) => uniqueSent.has(row.requestId) && receipts.has(row.requestId),
										) &&
										uniqueSent.size === 3 &&
										!duplicateRequestIds.length &&
										receipts.size === 3 &&
										windows.every((w) => count(w) === 0 && stable(w)) &&
										tuiResizedFrameUpdated &&
										allSurfacesConverged;
									return {
										passed,
										surfaces: ["desktop-window-1", "desktop-window-2", "hudson-tui"] as const,
										threadId,
										sharedSqliteBasename: "shared-client.sqlite",
										enqueuedCount: queued.length,
										desktopWindow1Dispatched: dispatched.dispatched,
										desktopWindow2Skipped: skipped.skipped,
										tuiDispatched:
											(await Effect.runPromise(first.persistence.listOutbox(scope))).filter(
												(r) => r.status === "applied",
											).length - dispatched.applied,
										uniqueWireSendCount: uniqueSent.size,
										duplicateSendCount: duplicateRequestIds.length,
										initialElectionGeneration: initial.electionGeneration,
										successorElectionGeneration: ready.lease.electionGeneration,
										maxElectionGeneration,
										previousLeaderFenced: fenced,
										fencedWireSends,
										tuiPid: proc.pid,
										broadcastReceipts: receipts.size,
										settledRowCount: first.seen.nodes.length,
										settledRowRerendersWindow1: count(first),
										settledRowRerendersWindow2: count(second),
										settledDomNodesStableWindow1: stable(first),
										settledDomNodesStableWindow2: stable(second),
										streamTokensDelivered: streamTokens.length,
										convergedText: first.seen.text,
										convergedTextHash: sha256Hex(expectedConvergedText),
										tuiFrameUpdated,
										tuiResizedFrameUpdated,
										allSurfacesConverged,
										durationMs: performance.now() - startedAt,
									};
								} finally {
									abort.abort();
									await Promise.allSettled(readers);
								}
							});
						}),
					),
				),
			),
		);
		return report;
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
}

interface Ring6ABaselineReceipt {
	readonly schemaVersion: 1;
	readonly ring: "6A";
	readonly version: string;
	readonly recordedAtIso: string;
	readonly w1CliVersionLatency: W1CliVersionLatencyReport;
	readonly w8CrossSurface: W8CrossSurfaceReport;
	readonly globalZeroReactClosure: GlobalZeroReactClosureReport;
	readonly passed: boolean;
}

export async function generateRing6ABaselineReceipt(options?: {
	readonly repoRoot?: string;
	readonly versionRuns?: number;
}): Promise<Ring6ABaselineReceipt> {
	const repoRoot = options?.repoRoot ?? resolve(import.meta.dir, "../../..");
	const nowMs = await Effect.runPromise(Clock.currentTimeMillis);
	const w1CliVersionLatency = await measureCliVersionLatency({
		repoRoot,
		runs: Math.max(50, options?.versionRuns ?? 50),
	});
	const w8CrossSurface = await runW8CrossSurfaceBenchmark({ repoRoot });
	const globalZeroReactClosure = await auditGlobalRing6AZeroReactClosure({ repoRoot });

	return {
		schemaVersion: 1,
		ring: "6A",
		version: resolveCliVersion(),
		recordedAtIso: new Date(nowMs).toISOString(),
		w1CliVersionLatency,
		w8CrossSurface,
		globalZeroReactClosure,
		passed:
			w1CliVersionLatency.withinBudget &&
			w1CliVersionLatency.tuiExcludedFromColdClosure &&
			w8CrossSurface.passed &&
			globalZeroReactClosure.passed,
	};
}
