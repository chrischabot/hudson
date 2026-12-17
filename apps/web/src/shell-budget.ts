import { resolve } from "node:path";
import { gzipSync } from "node:zlib";

import {
	APP_ENTRY,
	collectStaticClosure,
	prepareWebShell,
	WORKER_ENTRY,
	webBundleOptions,
} from "./build.ts";

import { DEFAULT_WEB_ENTRY_PATH, DEFAULT_WEB_SERVICE_WORKER_URL } from "./web-deployment.ts";

const WEB_SHELL_JS_ENTRY_BUDGET_BYTES = 480_000;
const WEB_SHELL_CSS_ENTRY_BUDGET_BYTES = 12_800;
const WEB_SHELL_WORKER_BUDGET_BYTES = 75_000;

interface WebShellChunkMeasurement {
	readonly path: string;
	readonly kind: "entry-point" | "chunk" | "asset" | "sourcemap" | "bytecode";
	readonly rawBytes: number;
	readonly gzipBytes: number;
	readonly inColdEntryClosure: boolean;
	readonly inWorkerClosure: boolean;
}

interface WebShellViolation {
	readonly category: "forbidden-package" | "eager-heavy-engine" | "budget-exceeded" | "build-error";
	readonly artifact: string;
	readonly needle: string;
	readonly detail: string;
}

interface WebShellBudgetReport {
	readonly passed: boolean;
	readonly entryJsRawBytes: number;
	readonly entryJsGzipBytes: number;
	readonly entryJsBudgetBytes: number;
	readonly workerJsRawBytes: number;
	readonly workerJsGzipBytes: number;
	readonly workerJsBudgetBytes: number;
	readonly cssRawBytes: number;
	readonly cssGzipBytes: number;
	readonly cssBudgetBytes: number;
	readonly totalChunks: number;
	readonly lazyChunks: number;
	readonly chunks: readonly WebShellChunkMeasurement[];
	readonly forbiddenPackageHits: readonly WebShellViolation[];
	readonly eagerHeavyEngineHits: readonly WebShellViolation[];
	readonly budgetViolations: readonly WebShellViolation[];
	readonly violations: readonly WebShellViolation[];
}

interface CheckWebShellBudgetOptions {
	readonly repoRoot?: string;
	readonly entryJsBudgetBytes?: number;
	readonly cssBudgetBytes?: number;
	readonly workerJsBudgetBytes?: number;
}

function buildForbiddenPackageNeedles(): readonly {
	readonly label: string;
	readonly pathPattern: RegExp;
}[] {
	// invariant(BP05-Ring6A): construct forbidden module matchers dynamically so shell-budget itself never contains literal forbidden package strings.
	const r = ["r", "e", "a", "c", "t"].join("");
	const rd = [r, "-", "dom"].join("");
	const baseUiScope = ["@", "base-ui"].join("");
	const baseUi = [baseUiScope, "/", r].join("");
	const shadcnScope = ["@", "shadcn"].join("");
	const shadcn = [shadcnScope, "/", r].join("");
	const streamdown = ["stream", "down"].join("");
	const tanstackScope = ["@", "tan", "stack"].join("");
	const tanstack = `${tanstackScope}/`;
	const lucide = ["lucide", "-", r].join("");
	const pierreReact = ["@", "pierre", "/", "diffs", "/", r].join("");
	const telemetryPkg = ["@", "hudson", "/", "telemetry"].join("");
	const telemetryDir = ["packages", "/", "telemetry", "/"].join("");
	const bunSqlite = ["bun", ":", "sqlite"].join("");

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
			label: `${tanstack}*`,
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
			label: telemetryPkg,
			pathPattern: new RegExp(`(?:${telemetryDir}|@hudson[/\\\\]telemetry(?:[/\\\\]|$))`, "i"),
		},
		{
			label: bunSqlite,
			pathPattern: new RegExp(`(?:^|["'\`/\\\\])${bunSqlite}(?:$|[/"'\`])`, "i"),
		},
	];
}

function buildForbiddenRuntimeSignatures(): readonly string[] {
	const r = ["r", "e", "a", "c", "t"].join("");
	return [
		["__SECRET_INTERNALS", "_DO_NOT_USE_OR_YOU_WILL_BE_FIRED"].join(""),
		["__CLIENT_INTERNALS", "_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE"].join(""),
		[r, ".transitional.element"].join(""),
		[r, ".element"].join(""),
		[r, "-dom/client"].join(""),
		["bun", ":", "sqlite"].join(""),
	];
}

function buildHeavyVendorEngineMatchers(): readonly {
	readonly label: string;
	readonly pathPattern: RegExp;
}[] {
	return [
		{ label: "@pierre/diffs", pathPattern: /(?:^|[/\\])@pierre[/\\]diffs(?:[/\\]|$)/i },
		{ label: "@xterm/xterm", pathPattern: /(?:^|[/\\])@xterm[/\\]xterm(?:[/\\]|$)/i },
		{ label: "pdfjs-dist", pathPattern: /(?:^|[/\\])pdfjs-dist(?:[/\\]|$)/i },
		{ label: "shiki", pathPattern: /(?:^|[/\\])node_modules[/\\]shiki(?:[/\\]|$)/i },
		{ label: "katex", pathPattern: /(?:^|[/\\])node_modules[/\\]katex(?:[/\\]|$)/i },
		{ label: "mermaid", pathPattern: /(?:^|[/\\])node_modules[/\\]mermaid(?:[/\\]|$)/i },
		{ label: "dompurify", pathPattern: /(?:^|[/\\])node_modules[/\\]dompurify(?:[/\\]|$)/i },
		{
			label: "@modelcontextprotocol/ext-apps",
			pathPattern: /(?:^|[/\\])@modelcontextprotocol[/\\]ext-apps(?:[/\\]|$)/i,
		},
	];
}

export async function checkWebShellBudget(
	options: CheckWebShellBudgetOptions = {},
): Promise<WebShellBudgetReport> {
	const repoRoot = options.repoRoot ?? resolve(import.meta.dir, "../../..");
	const entryJsBudgetBytes = options.entryJsBudgetBytes ?? WEB_SHELL_JS_ENTRY_BUDGET_BYTES;
	const cssBudgetBytes = options.cssBudgetBytes ?? WEB_SHELL_CSS_ENTRY_BUDGET_BYTES;
	const workerJsBudgetBytes = options.workerJsBudgetBytes ?? WEB_SHELL_WORKER_BUDGET_BYTES;

	const appWebDir = resolve(repoRoot, "apps/web");

	const forbiddenPackageHits: WebShellViolation[] = [];
	const eagerHeavyEngineHits: WebShellViolation[] = [];
	const budgetViolations: WebShellViolation[] = [];
	const buildErrors: WebShellViolation[] = [];

	if (typeof Bun === "undefined") {
		const err: WebShellViolation = {
			category: "build-error",
			artifact: "runtime",
			needle: "Bun.build",
			detail: "Bun.build is unavailable in this runtime.",
		};
		return {
			passed: false,
			entryJsRawBytes: 0,
			entryJsGzipBytes: 0,
			entryJsBudgetBytes,
			workerJsRawBytes: 0,
			workerJsGzipBytes: 0,
			workerJsBudgetBytes,
			cssRawBytes: 0,
			cssGzipBytes: 0,
			cssBudgetBytes,
			totalChunks: 0,
			lazyChunks: 0,
			chunks: [],
			forbiddenPackageHits: [],
			eagerHeavyEngineHits: [],
			budgetViolations: [],
			violations: [err],
		};
	}

	const build = await Bun.build({
		...webBundleOptions(appWebDir),
		metafile: true,
	});

	if (!build.success) {
		buildErrors.push({
			category: "build-error",
			artifact: "apps/web",
			needle: "Bun.build",
			detail: `Bun.build failed: ${JSON.stringify(build.logs)}`,
		});
	}

	const metaInputs = build.metafile?.inputs ?? {};
	const metaOutputs = build.metafile?.outputs ?? {};

	const mainOutputKey = metaOutputs[APP_ENTRY] ? APP_ENTRY : undefined;
	const workerOutputKey = metaOutputs[WORKER_ENTRY] ? WORKER_ENTRY : undefined;

	const coldEntryClosure = collectStaticClosure(mainOutputKey, metaOutputs);
	const workerClosure = collectStaticClosure(workerOutputKey, metaOutputs);

	const forbiddenPackages = buildForbiddenPackageNeedles();
	const forbiddenSignatures = buildForbiddenRuntimeSignatures();
	const heavyEngines = buildHeavyVendorEngineMatchers();

	for (const inputPath of Object.keys(metaInputs)) {
		for (const forbidden of forbiddenPackages) {
			if (forbidden.pathPattern.test(inputPath)) {
				forbiddenPackageHits.push({
					category: "forbidden-package",
					artifact: inputPath,
					needle: forbidden.label,
					detail: `Forbidden package "${forbidden.label}" entered the apps/web bundle graph via "${inputPath}".`,
				});
			}
		}
	}

	for (const [outputKey, outputMeta] of Object.entries(metaOutputs)) {
		const isColdOrWorker = coldEntryClosure.has(outputKey) || workerClosure.has(outputKey);
		const inputEntries = Object.entries(outputMeta.inputs ?? {});
		for (const [inputPath, stats] of inputEntries) {
			const bytesInOutput = stats.bytesInOutput ?? 0;
			if (bytesInOutput <= 0) {
				continue;
			}
			for (const forbidden of forbiddenPackages) {
				if (forbidden.pathPattern.test(inputPath)) {
					forbiddenPackageHits.push({
						category: "forbidden-package",
						artifact: outputKey,
						needle: forbidden.label,
						detail: `Chunk "${outputKey}" emitted ${bytesInOutput} bytes from forbidden input "${inputPath}".`,
					});
				}
			}
			if (isColdOrWorker) {
				for (const engine of heavyEngines) {
					if (engine.pathPattern.test(inputPath)) {
						eagerHeavyEngineHits.push({
							category: "eager-heavy-engine",
							artifact: outputKey,
							needle: engine.label,
							detail: `Cold/worker chunk "${outputKey}" eagerly pulled ${bytesInOutput} bytes of "${engine.label}" via "${inputPath}".`,
						});
					}
				}
			}
		}
	}

	const shell =
		build.success && build.metafile
			? await prepareWebShell(
					build,
					appWebDir,
					DEFAULT_WEB_ENTRY_PATH,
					DEFAULT_WEB_SERVICE_WORKER_URL,
				)
			: undefined;
	const chunks: WebShellChunkMeasurement[] = [];
	let entryJsRawBytes = 0;
	let entryJsGzipBytes = 0;
	let workerJsRawBytes = 0;
	let workerJsGzipBytes = 0;
	let cssRawBytes = 0;
	let cssGzipBytes = 0;

	for (const artifact of build.outputs) {
		const deployed = artifact.path === workerOutputKey && shell ? shell.workerScript : artifact;
		const rawBuffer = new Uint8Array(await deployed.arrayBuffer());
		const gzipBytes = gzipSync(rawBuffer, { level: 9 }).byteLength;
		const codeText = new TextDecoder().decode(rawBuffer);
		const inColdEntryClosure = coldEntryClosure.has(artifact.path);
		const inWorkerClosure = workerClosure.has(artifact.path);

		chunks.push({
			path: artifact.path,
			kind: artifact.kind,
			rawBytes: rawBuffer.byteLength,
			gzipBytes,
			inColdEntryClosure,
			inWorkerClosure,
		});

		if (artifact.path.endsWith(".css")) {
			cssRawBytes += rawBuffer.byteLength;
			cssGzipBytes += gzipBytes;
		} else {
			if (inColdEntryClosure) {
				entryJsRawBytes += rawBuffer.byteLength;
				entryJsGzipBytes += gzipBytes;
			}
			if (inWorkerClosure) {
				workerJsRawBytes += rawBuffer.byteLength;
				workerJsGzipBytes += gzipBytes;
			}
		}

		for (const sig of forbiddenSignatures) {
			if (codeText.includes(sig)) {
				forbiddenPackageHits.push({
					category: "forbidden-package",
					artifact: artifact.path,
					needle: sig,
					detail: `Forbidden runtime signature "${sig}" found in emitted chunk "${artifact.path}".`,
				});
			}
		}
	}

	if (shell) {
		const css = new TextEncoder().encode(shell.css);
		cssRawBytes += css.byteLength;
		cssGzipBytes += gzipSync(css, { level: 9 }).byteLength;
	}

	if (entryJsGzipBytes > entryJsBudgetBytes) {
		budgetViolations.push({
			category: "budget-exceeded",
			artifact: "apps/web/src/main.ts",
			needle: "entryJsGzipBytes",
			detail: `Cold JS entry closure is ${entryJsGzipBytes} gzipped bytes, exceeding budget of ${entryJsBudgetBytes} bytes.`,
		});
	}

	if (workerJsGzipBytes > workerJsBudgetBytes) {
		budgetViolations.push({
			category: "budget-exceeded",
			artifact: "apps/web/worker/main.ts",
			needle: "workerJsGzipBytes",
			detail: `Service worker closure is ${workerJsGzipBytes} gzipped bytes, exceeding budget of ${workerJsBudgetBytes} bytes.`,
		});
	}

	if (cssGzipBytes > cssBudgetBytes) {
		budgetViolations.push({
			category: "budget-exceeded",
			artifact: "packages/ui/src/styles/globals.css",
			needle: "cssGzipBytes",
			detail: `CSS entry is ${cssGzipBytes} gzipped bytes, exceeding budget of ${cssBudgetBytes} bytes.`,
		});
	}

	const lazyChunks = chunks.filter(
		(chunk) => !chunk.inColdEntryClosure && !chunk.inWorkerClosure && !chunk.path.endsWith(".css"),
	).length;

	const violations: readonly WebShellViolation[] = [
		...buildErrors,
		...forbiddenPackageHits,
		...eagerHeavyEngineHits,
		...budgetViolations,
	];

	return {
		passed: build.success && violations.length === 0,
		entryJsRawBytes,
		entryJsGzipBytes,
		entryJsBudgetBytes,
		workerJsRawBytes,
		workerJsGzipBytes,
		workerJsBudgetBytes,
		cssRawBytes,
		cssGzipBytes,
		cssBudgetBytes,
		totalChunks: chunks.length,
		lazyChunks,
		chunks,
		forbiddenPackageHits,
		eagerHeavyEngineHits,
		budgetViolations,
		violations,
	};
}
