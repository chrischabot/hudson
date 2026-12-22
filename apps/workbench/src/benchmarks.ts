import * as BrowserHost from "@effect/ui/html/BrowserHost";
import * as Html from "@effect/ui/html/Html";
import { createRowRenderInstrumentation, createThreadViewData, mountHudsonApp } from "@hudson/app";
import {
	buildRowsFullHistory,
	buildRowsWindowed,
	createThreadLeaseManager,
	DESKTOP_MAX_COLD_SLOTS,
	DESKTOP_MAX_WARM_LEASES,
	type TranscriptEntry,
	TwoSidedDepIndex,
} from "@hudson/client";
import {
	BrowserFrameViewer,
	clearMarkdownParserCache,
	createBrowserFrameController,
	createDiffViewerController,
	createHtmlRenderController,
	createMcpAppController,
	createPdfViewerController,
	createTerminalViewerController,
	diffLines,
	HtmlRenderFrame,
	type ImageBitmapLike,
	loadPdfJs,
	loadPierreDiffs,
	loadXtermBundle,
	McpAppViewer,
	type ObjectUrlApi,
	PdfViewer,
	resolveCachedMarkdownSnapshot,
	TerminalViewer,
	type ViewerResourceStats,
} from "@hudson/elements";
import { canonicalJson } from "@hudson/protocol/canonical";
import type { TranscriptRow } from "@hudson/shared/conversation";
import { createConnectedViewerHost, type ViewerPlacement } from "@hudson/ui";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
	createBreakUiWorkspaceData,
	estimateTranscriptEntryBytes,
	generateMixedHeightTranscript,
} from "./fixtures.ts";

interface TimingSummaryMs {
	readonly count: number;
	readonly p50Ms: number;
	readonly p95Ms: number;
	readonly maxMs: number;
	readonly totalMs: number;
}

function computePercentile(sortedSamples: readonly number[], percentile: number): number {
	if (sortedSamples.length === 0) return 0;
	const clamped = Math.max(0, Math.min(1, percentile));
	const idx = Math.min(
		sortedSamples.length - 1,
		Math.max(0, Math.ceil(clamped * sortedSamples.length) - 1),
	);
	return sortedSamples[idx] ?? 0;
}

function summarizeTimingMs(samples: readonly number[]): TimingSummaryMs {
	if (samples.length === 0) {
		return { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, totalMs: 0 };
	}
	const sorted = [...samples].sort((a, b) => a - b);
	let total = 0;
	for (const s of sorted) total += s;
	return {
		count: sorted.length,
		p50Ms: Number(computePercentile(sorted, 0.5).toFixed(4)),
		p95Ms: Number(computePercentile(sorted, 0.95).toFixed(4)),
		maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(4)),
		totalMs: Number(total.toFixed(4)),
	};
}

type W2MeasurementMode = "browser-raf" | "headless-dom-flush";

interface W2StreamingBenchmarkOptions {
	readonly container: HTMLElement;
	readonly rootDocument: Document;
	readonly targetWindow?: Window | undefined;
	readonly settledRowCount?: number | undefined;
	readonly tokenCount?: number | undefined;
	readonly measurementMode?: "auto" | W2MeasurementMode | undefined;
}

interface W2PhaseBreakdown {
	readonly updateMs: TimingSummaryMs;
	readonly viewMs: TimingSummaryMs;
	readonly flushMs: TimingSummaryMs;
}

interface W2StreamingBenchmarkResult {
	readonly measurementMode: W2MeasurementMode;
	readonly settledRowCount: number;
	readonly tokenCount: number;
	readonly tokenLatency: TimingSummaryMs;
	readonly phaseBreakdown: W2PhaseBreakdown;
	readonly headlessFlushMs: TimingSummaryMs | null;
	readonly rafFrameDeltaMs: TimingSummaryMs | null;
	readonly frameDropCount: number | null;
	readonly settledRowRerendersDuringStream: number;
	readonly liveTailTextLength: number;
	readonly liveTailUpdateObserved: boolean;
	readonly targetRowKey: string;
	readonly targetRowViewsAfterInvalidation: number;
	readonly otherSettledRowMaxViewsAfterInvalidation: number;
	readonly passed: boolean;
}

function hasRealBrowserRaf(win: Window | null | undefined): boolean {
	if (win === null || win === undefined) return false;
	if ("happyDOM" in win) return false;
	const raf = win.requestAnimationFrame;
	if (typeof raf !== "function") return false;
	try {
		return Function.prototype.toString.call(raf).includes("[native code]");
	} catch {
		return false;
	}
}

async function flushMicrotasks(mounted?: { readonly refresh: () => void }): Promise<void> {
	mounted?.refresh();
	await Promise.resolve().then(() => undefined);
}

function awaitRealRaf(win: Window): Promise<number> {
	return new Promise<number>((resolve) => {
		win.requestAnimationFrame((timestamp) => {
			resolve(timestamp);
		});
	});
}

export async function runW2StreamingBenchmark(
	options: W2StreamingBenchmarkOptions,
): Promise<W2StreamingBenchmarkResult> {
	const settledRowCount = Math.max(4, options.settledRowCount ?? 50);
	const tokenCount = Math.max(10, options.tokenCount ?? 200);
	const threadId = "t-bench-w2";
	const instrumentation = createRowRenderInstrumentation();
	const baseWorkspace = createBreakUiWorkspaceData("demo");
	const baseAt = 1_763_424_000_000;
	const hostWin =
		options.targetWindow ??
		options.rootDocument.defaultView ??
		(typeof globalThis.window !== "undefined" ? globalThis.window : null);
	const requestedMode = options.measurementMode ?? "auto";
	const measurementMode: W2MeasurementMode =
		requestedMode === "auto"
			? hasRealBrowserRaf(hostWin)
				? "browser-raf"
				: "headless-dom-flush"
			: requestedMode;

	const settledRows: TranscriptRow[] = [];
	for (let i = 0; i < settledRowCount; i += 1) {
		if (i % 2 === 0) {
			settledRows.push({
				kind: "user",
				key: `w2-user-${i}`,
				turn: `w2-turn-${i}`,
				entryId: i + 1,
				at: baseAt + i * 1_000,
				author: { kind: "owner", deviceId: "dev-bench", deviceName: "MacBook Pro" },
				text: `Settled prompt #${i} verifying zero re-renders on streaming tail updates.`,
				attachments: [],
				status: "placed",
				delivery: "start",
				anchor: true,
			});
		} else {
			settledRows.push({
				kind: "response",
				key: `w2-resp-${i}`,
				turn: `w2-turn-${i - 1}`,
				entryId: i + 1,
				at: baseAt + i * 1_000,
				streaming: false,
				model: "standard",
				final: true,
				blocks: [
					{
						kind: "text",
						key: `w2-text-${i}`,
						markdown: `Settled response #${i} with \`inline code\` and **bold** formatting.`,
						state: "done",
					},
				],
				footer: {
					copyText: `Settled response #${i}`,
					sources: [],
					files: [],
					canRetry: false,
					canFork: true,
					canRewind: true,
				},
			});
		}
	}

	const threadView = createThreadViewData({
		threadId,
		title: "W2 Streaming Latency Thread",
		rows: settledRows,
		running: true,
		scrollerMode: "standard",
	});

	const mounted = await Effect.runPromise(
		mountHudsonApp(options.container, {
			initialHref: `/t/${threadId}`,
			rootDocument: options.rootDocument,
			instrumentation,
			workspace: {
				...baseWorkspace,
				activeThreadId: threadId,
				threads: {
					...baseWorkspace.threads,
					[threadId]: threadView,
				},
			},
		}),
	);

	try {
		await flushMicrotasks();
		const beforeStreamCounts = new Map<string, number>();
		for (const row of settledRows) {
			beforeStreamCounts.set(row.key, instrumentation.getRowViewCount(row.key));
		}

		const updateSamplesMs: number[] = [];
		const viewSamplesMs: number[] = [];
		const flushSamplesMs: number[] = [];
		const totalSamplesMs: number[] = [];
		const rafDeltaSamplesMs: number[] = [];
		let frameDrops = 0;
		let prevRafTimestamp: number | null = null;

		for (let t = 0; t < tokenCount; t += 1) {
			const delta = t % 12 === 0 ? `\n- Token batch ${t} tok${t} ` : `tok${t} `;
			// invariant(BP05-W2): performance.now() measures phase latencies (update, view, flush) without faking compositor rAF in headless DOM
			const tUpdateStart = performance.now();
			mounted.controller.appendStreamingToken(threadId, delta, {
				rowKey: "w2-live-tail",
				streaming: true,
			});
			const tUpdateEnd = performance.now();

			await flushMicrotasks();
			const tViewEnd = performance.now();

			let tFlushEnd = tViewEnd;
			if (measurementMode === "browser-raf" && hostWin !== null) {
				const rafTs = await awaitRealRaf(hostWin);
				tFlushEnd = performance.now();
				if (prevRafTimestamp !== null) {
					const frameDelta = Math.max(0, rafTs - prevRafTimestamp);
					rafDeltaSamplesMs.push(frameDelta);
					if (frameDelta > 16.67) {
						frameDrops += 1;
					}
				}
				prevRafTimestamp = rafTs;
			} else {
				const liveNode = options.container.querySelector('[data-row-kind="live-tail"]');
				void liveNode?.getAttribute("data-tail-revision");
				tFlushEnd = performance.now();
			}

			const updateDur = tUpdateEnd - tUpdateStart;
			const viewDur = tViewEnd - tUpdateEnd;
			const flushDur = tFlushEnd - tViewEnd;
			updateSamplesMs.push(updateDur);
			viewSamplesMs.push(viewDur);
			flushSamplesMs.push(flushDur);
			totalSamplesMs.push(updateDur + viewDur + flushDur);
		}

		let settledRowRerendersDuringStream = 0;
		for (const row of settledRows) {
			const before = beforeStreamCounts.get(row.key) ?? 0;
			const after = instrumentation.getRowViewCount(row.key);
			settledRowRerendersDuringStream += Math.max(0, after - before);
		}

		const liveTailNode = options.container.querySelector('[data-row-kind="live-tail"]');
		const liveTailText = liveTailNode?.textContent ?? "";
		const liveTailUpdateObserved =
			liveTailText.includes("tok0") && liveTailText.includes(`tok${tokenCount - 1}`);

		const targetRow = settledRows[settledRows.length - 1] as TranscriptRow;
		const updatedTargetRow: TranscriptRow =
			targetRow.kind === "response"
				? {
						...targetRow,
						footer: {
							copyText: "Updated by right-side hudson.run_end",
							sources: [],
							files: [
								{
									path: "apps/workbench/src/benchmarks.ts",
									status: "modified",
									additions: 12,
									deletions: 0,
								},
							],
							canRetry: true,
							canFork: true,
							canRewind: true,
						},
					}
				: targetRow;

		mounted.controller.invalidateSettledRow(threadId, targetRow.key, updatedTargetRow);
		await flushMicrotasks(mounted);

		const targetRowViewsAfterInvalidation = instrumentation.getRowViewCount(targetRow.key);
		let otherSettledRowMaxViewsAfterInvalidation = 0;
		for (const row of settledRows) {
			if (row.key === targetRow.key) continue;
			const views = instrumentation.getRowViewCount(row.key);
			if (views > otherSettledRowMaxViewsAfterInvalidation) {
				otherSettledRowMaxViewsAfterInvalidation = views;
			}
		}

		const tokenLatency = summarizeTimingMs(totalSamplesMs);
		const updateMs = summarizeTimingMs(updateSamplesMs);
		const viewMs = summarizeTimingMs(viewSamplesMs);
		const flushMs = summarizeTimingMs(flushSamplesMs);
		const passed =
			settledRowRerendersDuringStream === 0 &&
			liveTailUpdateObserved &&
			targetRowViewsAfterInvalidation === (beforeStreamCounts.get(targetRow.key) ?? 1) + 1 &&
			otherSettledRowMaxViewsAfterInvalidation <= 1;

		return {
			measurementMode,
			settledRowCount,
			tokenCount,
			tokenLatency,
			phaseBreakdown: {
				updateMs,
				viewMs,
				flushMs,
			},
			headlessFlushMs: measurementMode === "headless-dom-flush" ? flushMs : null,
			rafFrameDeltaMs:
				measurementMode === "browser-raf" ? summarizeTimingMs(rafDeltaSamplesMs) : null,
			frameDropCount: measurementMode === "browser-raf" ? frameDrops : null,
			settledRowRerendersDuringStream,
			liveTailTextLength: liveTailText.length,
			liveTailUpdateObserved,
			targetRowKey: targetRow.key,
			targetRowViewsAfterInvalidation,
			otherSettledRowMaxViewsAfterInvalidation,
			passed,
		};
	} finally {
		await Effect.runPromise(mounted.dispose());
	}
}

interface W3CellParityReport {
	readonly windowSize: number;
	readonly targetPayloadBytes: number;
	readonly actualPayloadBytes: number;
	readonly fullHistoryBytes: number;
	readonly retainedWindowBytes: number;
	readonly memoryReductionRatio: number;
	readonly entryCount: number;
	readonly buildLatency: TimingSummaryMs;
	readonly residentMetaCount: number;
	readonly dependencyRevision: number;
	readonly activeDependencyCount: number;
	readonly markdownCacheCount: number;
	readonly parsedMarkdownBlocks: number;
	readonly cutsVerified: number;
	readonly allCutsMatchedOracle: boolean;
	readonly mismatchDetails: readonly string[];
}

interface W3ThreadSwitchRetentionReport {
	readonly switches: number;
	readonly switchLatency: TimingSummaryMs;
	readonly warmLeases: number;
	readonly coldSlots: number;
	readonly totalLeases: number;
	readonly heapBeforeBytes: number;
	readonly heapAfterBytes: number;
	readonly heapDeltaBytes: number;
	readonly retainedBytesPerSwitch: number;
	readonly boundedWithinDesktopLimits: boolean;
}

interface W3TranscriptWindowBenchmarkOptions {
	readonly entryCount?: number | undefined;
	readonly windowSizes?: readonly number[] | undefined;
	readonly payloadTiersBytes?: readonly number[] | undefined;
	readonly threadSwitchCount?: number | undefined;
}

interface W3TranscriptWindowBenchmarkResult {
	readonly cells: readonly W3CellParityReport[];
	readonly threadSwitchRetention: W3ThreadSwitchRetentionReport;
	readonly passed: boolean;
}

function sliceOracleRowsForWindow(
	oracleRows: readonly TranscriptRow[],
	windowEntries: readonly TranscriptEntry[],
): readonly TranscriptRow[] {
	if (windowEntries.length === 0) return [];
	const firstEntry = windowEntries[0] as TranscriptEntry;
	const lastEntry = windowEntries[windowEntries.length - 1] as TranscriptEntry;
	const loId = firstEntry.entryId;
	const hiId = lastEntry.entryId;
	const loAt = firstEntry.createdAt;
	const hiAt = lastEntry.createdAt;

	const entryIdSet = new Set<number>();
	for (const e of windowEntries) {
		entryIdSet.add(e.entryId);
	}

	const matched: TranscriptRow[] = [];
	for (const row of oracleRows) {
		if (row.kind === "day-divider") {
			if (row.at >= loAt && row.at <= hiAt) {
				matched.push(row);
			}
			continue;
		}
		if (row.kind === "unread-marker") {
			if (row.entryId !== undefined && row.entryId >= loId && row.entryId <= hiId) {
				matched.push(row);
			}
			continue;
		}
		if (row.kind === "gap") {
			if (row.upTo >= loId && row.after <= hiId) {
				matched.push(row);
			}
			continue;
		}
		if ("entryId" in row && typeof row.entryId === "number") {
			if (entryIdSet.has(row.entryId)) {
				matched.push(row);
			}
		}
	}
	return matched;
}

function compareWindowToOracle(
	cutName: string,
	windowRows: readonly TranscriptRow[],
	oracleRows: readonly TranscriptRow[],
	windowEntries: readonly TranscriptEntry[],
): string | null {
	const expectedRows = sliceOracleRowsForWindow(oracleRows, windowEntries);
	if (windowRows.length !== expectedRows.length) {
		return `${cutName}: row count mismatch (window=${windowRows.length}, oracle=${expectedRows.length})`;
	}
	for (let i = 0; i < windowRows.length; i += 1) {
		const actualRow = windowRows[i] as TranscriptRow;
		const expectedRow = expectedRows[i] as TranscriptRow;
		// invariant(BP05-W3): compare full canonical TranscriptRow objects (all blocks, payloads, metadata, entryIds, order) against full-history oracle
		const actualCanonical = canonicalJson(actualRow);
		const expectedCanonical = canonicalJson(expectedRow);
		if (actualCanonical !== expectedCanonical) {
			return `${cutName}[${i}] (${actualRow.key} vs ${expectedRow.key}): full canonical row mismatch (actualLen=${actualCanonical.length}, expectedLen=${expectedCanonical.length})`;
		}
	}
	return null;
}

function measureWindowPayloadBytes(slice: readonly TranscriptEntry[]): number {
	let total = 0;
	for (const entry of slice) {
		total += estimateTranscriptEntryBytes(entry);
	}
	return total;
}

function triggerOptionalGc(): void {
	const bunObj = (globalThis as { readonly Bun?: { readonly gc?: (sync?: boolean) => void } }).Bun;
	if (typeof bunObj?.gc === "function") {
		bunObj.gc(true);
	}
}

const MARKDOWN_PARSER_CACHE_CAP = 256;

export async function runW3TranscriptWindowBenchmark(
	options: W3TranscriptWindowBenchmarkOptions = {},
): Promise<W3TranscriptWindowBenchmarkResult> {
	const entryCount = options.entryCount ?? 2_500;
	const windowSizes = options.windowSizes ?? [80, 120, 200];
	const payloadTiersBytes = options.payloadTiersBytes ?? [
		1 * 1024 * 1024,
		2 * 1024 * 1024,
		4 * 1024 * 1024,
	];
	const threadSwitchCount = options.threadSwitchCount ?? 1_000;

	const cells: W3CellParityReport[] = [];

	for (const targetPayloadBytes of payloadTiersBytes) {
		const generated = generateMixedHeightTranscript({
			entryCount,
			targetPayloadBytes,
		});
		const entries = generated.entries;
		const fullOracle = buildRowsFullHistory(entries, {
			lastVisitedAt: generated.lastVisitedAt,
		});
		const depIndex = new TwoSidedDepIndex({
			conversationId: `conv-w3-${targetPayloadBytes}`,
			historyGeneration: 1,
		});
		depIndex.ingest(entries);

		for (const windowSize of windowSizes) {
			clearMarkdownParserCache();
			const samplesMs: number[] = [];
			const mismatchDetails: string[] = [];
			const activeMarkdownCacheKeys = new Set<string>();
			let parsedMarkdownBlocks = 0;
			let maxWindowDependencyCount = 0;
			let maxRetainedWindowBytes = 0;

			const tailSlice = entries.slice(Math.max(0, entries.length - windowSize));
			const headSlice = entries.slice(0, Math.min(entries.length, windowSize));
			const midStart = Math.max(0, Math.floor(entries.length / 2) - Math.floor(windowSize / 2));
			const midSlice = entries.slice(midStart, Math.min(entries.length, midStart + windowSize));

			const cuts: ReadonlyArray<{
				readonly name: string;
				readonly slice: readonly TranscriptEntry[];
			}> = [
				{ name: "tail-append", slice: tailSlice },
				{ name: "head-prepend", slice: headSlice },
				{ name: "mid-search-jump", slice: midSlice },
			];

			for (const cut of cuts) {
				const first = cut.slice[0] as TranscriptEntry;
				const last = cut.slice[cut.slice.length - 1] as TranscriptEntry;
				const sliceBytes = measureWindowPayloadBytes(cut.slice);
				if (sliceBytes > maxRetainedWindowBytes) {
					maxRetainedWindowBytes = sliceBytes;
				}
				const t0 = performance.now();
				const summary = depIndex.summarizeWindow(
					first.entryId,
					last.entryId,
					generated.lastVisitedAt,
				);
				const cutDepCount =
					Object.keys(summary.right.settledCalls).length +
					Object.keys(summary.right.settledOpeners).length +
					Object.keys(summary.right.settledTasks).length +
					Object.keys(summary.right.settledInteractions).length +
					(summary.left.knownCallIdsBeforeLo?.length ?? 0);
				if (cutDepCount > maxWindowDependencyCount) {
					maxWindowDependencyCount = cutDepCount;
				}
				const rows = buildRowsWindowed(cut.slice, summary, {
					lastVisitedAt: generated.lastVisitedAt,
				});
				for (const row of rows) {
					if (row.kind === "response") {
						for (const block of row.blocks) {
							if (block.kind === "text") {
								const snap = resolveCachedMarkdownSnapshot(
									block.key,
									block.markdown,
									row.streaming,
								);
								activeMarkdownCacheKeys.add(block.key);
								parsedMarkdownBlocks += snap.blocks.length;
							}
						}
					}
				}
				samplesMs.push(performance.now() - t0);

				const diff = compareWindowToOracle(cut.name, rows, fullOracle, cut.slice);
				if (diff !== null) {
					mismatchDetails.push(diff);
				}
			}

			const lastExisting = entries[entries.length - 1] as TranscriptEntry;
			const openOpenerId = lastExisting.entryId + 1;
			const openCallId = `call-late-open-${targetPayloadBytes}-${windowSize}`;
			const openWindowTail: readonly TranscriptEntry[] = [
				{
					entryId: openOpenerId,
					kind: "user",
					createdAt: lastExisting.createdAt + 1_000,
					text: "Open turn waiting on late right-side tool_result and hudson.run_end",
					authorName: "Studio Mac",
				},
				{
					entryId: openOpenerId + 1,
					kind: "tool_call",
					createdAt: lastExisting.createdAt + 1_500,
					callId: openCallId,
					toolName: "workspace_check",
					input: { target: "workbench" },
					openerEntryId: openOpenerId,
				},
				{
					entryId: openOpenerId + 2,
					kind: "assistant",
					createdAt: lastExisting.createdAt + 2_000,
					text: "Running verification before late run_end arrives.",
					streaming: true,
					openerEntryId: openOpenerId,
				},
			];
			const lateEntries: readonly TranscriptEntry[] = [
				{
					entryId: openOpenerId + 3,
					kind: "tool_result",
					createdAt: lastExisting.createdAt + 3_000,
					callId: openCallId,
					ok: true,
					summary: "Late right-side tool result arrived after eviction",
					output: "late-ok",
				},
				{
					entryId: openOpenerId + 4,
					kind: "hudson.run_end",
					createdAt: lastExisting.createdAt + 4_000,
					openerEntryId: openOpenerId,
					outcome: "answered",
					filesChanged: 3,
				},
			];
			const baseWithOpen = [...entries, ...openWindowTail];
			const extendedEntries = [...baseWithOpen, ...lateEntries];
			const extendedOracle = buildRowsFullHistory(extendedEntries, {
				lastVisitedAt: generated.lastVisitedAt,
			});
			const extendedIndex = new TwoSidedDepIndex({
				conversationId: `conv-w3-late-${targetPayloadBytes}-${windowSize}`,
				historyGeneration: 1,
			});
			extendedIndex.ingest(baseWithOpen);
			const revBefore = extendedIndex.dependencyRevision;
			extendedIndex.ingest(lateEntries);
			const revAfter = extendedIndex.dependencyRevision;

			const lateWindowSlice = baseWithOpen.slice(Math.max(0, baseWithOpen.length - windowSize));
			const lateCutFirst = lateWindowSlice[0] as TranscriptEntry;
			const lateCutLast = lateWindowSlice[lateWindowSlice.length - 1] as TranscriptEntry;
			const tLate = performance.now();
			const lateSummary = extendedIndex.summarizeWindow(
				lateCutFirst.entryId,
				lateCutLast.entryId,
				generated.lastVisitedAt,
			);
			const lateRows = buildRowsWindowed(lateWindowSlice, lateSummary, {
				lastVisitedAt: generated.lastVisitedAt,
			});
			samplesMs.push(performance.now() - tLate);

			if (revAfter <= revBefore) {
				mismatchDetails.push(
					`eviction-late-right-side: dependencyRevision did not bump (${revBefore} -> ${revAfter})`,
				);
			}
			const lateDiff = compareWindowToOracle(
				"eviction-late-right-side",
				lateRows,
				extendedOracle,
				lateWindowSlice,
			);
			if (lateDiff !== null) {
				mismatchDetails.push(lateDiff);
			}

			const fullHistoryBytes = generated.totalPayloadBytes;
			const memoryReductionRatio =
				fullHistoryBytes > 0
					? Number((1 - maxRetainedWindowBytes / fullHistoryBytes).toFixed(4))
					: 0;

			cells.push({
				windowSize,
				targetPayloadBytes,
				actualPayloadBytes: fullHistoryBytes,
				fullHistoryBytes,
				retainedWindowBytes: maxRetainedWindowBytes,
				memoryReductionRatio,
				entryCount: entries.length,
				buildLatency: summarizeTimingMs(samplesMs),
				residentMetaCount: depIndex.residentMetaCount,
				dependencyRevision: depIndex.dependencyRevision,
				activeDependencyCount: maxWindowDependencyCount,
				markdownCacheCount: Math.min(MARKDOWN_PARSER_CACHE_CAP, activeMarkdownCacheKeys.size),
				parsedMarkdownBlocks,
				cutsVerified: 4,
				allCutsMatchedOracle: mismatchDetails.length === 0,
				mismatchDetails,
			});
		}
	}

	const switchResult = await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const leaseManager = yield* createThreadLeaseManager({
					shell: "desktop",
					metered: false,
					direct: true,
				});
				const registry = AtomRegistry.make();
				const switchSamplesMs: number[] = [];
				let previousThreadId: string | null = null;

				triggerOptionalGc();
				const heapBeforeBytes = process.memoryUsage().heapUsed;

				for (let i = 0; i < threadSwitchCount; i += 1) {
					const threadId = `thread-switch-${i % 120}`;
					const t0 = performance.now();
					if (previousThreadId !== null) {
						yield* leaseManager.release(previousThreadId, "win-main");
					}
					yield* leaseManager.acquire("host-local", threadId, "win-main", "focused");
					previousThreadId = threadId;
					switchSamplesMs.push(performance.now() - t0);
				}

				const leasesMap = yield* SubscriptionRef.get(leaseManager.leases);
				let warmLeases = 0;
				let coldSlots = 0;
				for (const lease of leasesMap.values()) {
					if (lease.tier === "warm") warmLeases += 1;
					if (lease.tier === "cold") coldSlots += 1;
				}
				registry.dispose();
				clearMarkdownParserCache();

				triggerOptionalGc();
				const heapAfterBytes = process.memoryUsage().heapUsed;
				const heapDeltaBytes = heapAfterBytes - heapBeforeBytes;
				const retainedBytesPerSwitch = Number(
					(Math.max(0, heapDeltaBytes) / Math.max(1, threadSwitchCount)).toFixed(2),
				);

				const boundedWithinDesktopLimits =
					warmLeases <= DESKTOP_MAX_WARM_LEASES &&
					coldSlots <= DESKTOP_MAX_COLD_SLOTS &&
					leasesMap.size <= 1 + DESKTOP_MAX_WARM_LEASES + DESKTOP_MAX_COLD_SLOTS;

				return {
					switches: threadSwitchCount,
					switchLatency: summarizeTimingMs(switchSamplesMs),
					warmLeases,
					coldSlots,
					totalLeases: leasesMap.size,
					heapBeforeBytes,
					heapAfterBytes,
					heapDeltaBytes,
					retainedBytesPerSwitch,
					boundedWithinDesktopLimits,
				} satisfies W3ThreadSwitchRetentionReport;
			}),
		),
	);

	const passed =
		cells.every((c) => c.allCutsMatchedOracle && c.memoryReductionRatio > 0.8) &&
		switchResult.boundedWithinDesktopLimits;

	return {
		cells,
		threadSwitchRetention: switchResult,
		passed,
	};
}

interface W7ViewerBenchSection {
	readonly passed: boolean;
	readonly timing: TimingSummaryMs;
	readonly details: Readonly<Record<string, number | string | boolean>>;
}

interface W7TeardownLeakReport {
	readonly cycles: number;
	readonly totalControllersDisposed: number;
	readonly completedPdfRenders: number;
	readonly leakedObservers: number;
	readonly leakedListeners: number;
	readonly leakedObjectUrls: number;
	readonly leakedAbortControllers: number;
	readonly leakedWorkers: number;
	readonly undisposedControllers: number;
	readonly leakedWindowListeners: number;
	readonly leakedInstrumentedObjectUrls: number;
	readonly leakedInstrumentedObservers: number;
	readonly passed: boolean;
}

interface W7ViewersBenchmarkOptions {
	readonly rootDocument: Document;
	readonly targetWindow: Window;
	readonly teardownCycles?: number | undefined;
}

interface W7ViewersBenchmarkResult {
	readonly browserFrameBitmap: W7ViewerBenchSection;
	readonly browserFrameHtmlImageFallback: W7ViewerBenchSection;
	readonly pierreDiff50Files: W7ViewerBenchSection;
	readonly pdf50PagesCancellation: W7ViewerBenchSection;
	readonly terminalPtyFloodAndWebglFallback: W7ViewerBenchSection;
	readonly mcpAppPlacementContinuity: W7ViewerBenchSection;
	readonly teardown50xLeakCheck: W7TeardownLeakReport;
	readonly passed: boolean;
}

// external(ITU-T.81): minimal valid 1x1 baseline JFIF JPEG bitstream with SOI, APP0, DQT, SOF0, DHT, SOS, entropy payload, and EOI
const BASE_VALID_1X1_JPEG_BYTES = new Uint8Array([
	0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48,
	0x00, 0x48, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43, 0x00, 0x03, 0x02, 0x02, 0x03, 0x02, 0x02, 0x03,
	0x03, 0x03, 0x03, 0x04, 0x03, 0x03, 0x04, 0x05, 0x08, 0x05, 0x05, 0x04, 0x04, 0x05, 0x0a, 0x07,
	0x07, 0x06, 0x08, 0x0c, 0x0a, 0x0c, 0x0c, 0x0b, 0x0a, 0x0b, 0x0b, 0x0d, 0x0e, 0x12, 0x10, 0x0d,
	0x0e, 0x11, 0x0e, 0x0b, 0x0b, 0x10, 0x16, 0x10, 0x11, 0x13, 0x14, 0x15, 0x15, 0x15, 0x0c, 0x0f,
	0x17, 0x18, 0x16, 0x14, 0x18, 0x12, 0x14, 0x15, 0x14, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01,
	0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xc4, 0x00, 0x14, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00,
	0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x09, 0xff, 0xc4, 0x00, 0x14,
	0x10, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
	0x00, 0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xd2, 0xcf, 0x20, 0xff,
	0xd9,
]);

function makeValidJpegFrameBytes(frameIndex: number): Uint8Array {
	const commentPayload = new TextEncoder().encode(`hudson-frame-${frameIndex}`);
	const comSegmentLen = commentPayload.byteLength + 2;
	const out = new Uint8Array(BASE_VALID_1X1_JPEG_BYTES.byteLength + 2 + comSegmentLen);
	out.set(BASE_VALID_1X1_JPEG_BYTES.subarray(0, 2), 0);
	out[2] = 0xff;
	out[3] = 0xfe;
	out[4] = (comSegmentLen >>> 8) & 0xff;
	out[5] = comSegmentLen & 0xff;
	out.set(commentPayload, 6);
	out.set(BASE_VALID_1X1_JPEG_BYTES.subarray(2), 6 + commentPayload.byteLength);
	return out;
}

function buildMinimalValidMultiPagePdf(pageCount: number): Uint8Array {
	const pages = Math.max(1, Math.trunc(pageCount));
	const encoder = new TextEncoder();
	const parts: string[] = ["%PDF-1.4\n"];
	const offsets: number[] = [0];
	let byteOffset = parts[0]?.length ?? 0;

	const pushObj = (body: string) => {
		offsets.push(byteOffset);
		const text = `${offsets.length - 1} 0 obj\n${body}\nendobj\n`;
		parts.push(text);
		byteOffset += text.length;
	};

	pushObj("<< /Type /Catalog /Pages 2 0 R >>");
	const kids = Array.from({ length: pages }, (_, i) => `${i + 3} 0 R`).join(" ");
	pushObj(`<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`);
	for (let i = 0; i < pages; i += 1) {
		pushObj("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>");
	}

	const xrefOffset = byteOffset;
	parts.push(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
	for (let i = 1; i < offsets.length; i += 1) {
		parts.push(`${String(offsets[i] ?? 0).padStart(10, "0")} 00000 n \n`);
	}
	parts.push(
		`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
	);
	return encoder.encode(parts.join(""));
}

function attachHeadlessCanvas2dContext(canvas: HTMLCanvasElement, win: Window): void {
	if (typeof canvas.getContext === "function" && canvas.getContext("2d") !== null) {
		return;
	}
	const DomMatrixCtor = (
		win as {
			readonly DOMMatrix?: new () => unknown;
		}
	).DOMMatrix;
	const noop2dContext: Record<string, unknown> = {
		canvas,
		save() {},
		restore() {},
		scale() {},
		translate() {},
		transform() {},
		setTransform() {},
		resetTransform() {},
		clearRect() {},
		fillRect() {},
		strokeRect() {},
		beginPath() {},
		closePath() {},
		moveTo() {},
		lineTo() {},
		bezierCurveTo() {},
		quadraticCurveTo() {},
		rect() {},
		arc() {},
		clip() {},
		fill() {},
		stroke() {},
		fillText() {},
		strokeText() {},
		measureText: () => ({ width: 0 }),
		drawImage() {},
		createImageData: (w: number, h: number) => ({
			width: w,
			height: h,
			data: new Uint8ClampedArray(w * h * 4),
		}),
		getImageData: (_x: number, _y: number, w: number, h: number) => ({
			width: w,
			height: h,
			data: new Uint8ClampedArray(w * h * 4),
		}),
		putImageData() {},
		setLineDash() {},
		getLineDash: () => [],
		getTransform: () => (DomMatrixCtor !== undefined ? new DomMatrixCtor() : {}),
	};
	Object.defineProperty(canvas, "getContext", {
		value: () => noop2dContext,
		configurable: true,
	});
}

function makeTrackedObjectUrlApi() {
	let seq = 0;
	const active = new Set<string>();
	const api: ObjectUrlApi = {
		createObjectURL: () => {
			seq += 1;
			const url = `blob:hudson-bench-${seq}`;
			active.add(url);
			return url;
		},
		revokeObjectURL: (url) => {
			active.delete(url);
		},
	};
	return { api, activeCount: () => active.size };
}

function makeHeadlessJpegImageElement(doc: Document): HTMLImageElement {
	const img = doc.createElement("img");
	let onLoadHandler: (() => void) | null = null;
	Object.defineProperty(img, "naturalWidth", { value: 1, configurable: true });
	Object.defineProperty(img, "naturalHeight", { value: 1, configurable: true });
	Object.defineProperty(img, "onload", {
		get: () => onLoadHandler,
		set: (fn: (() => void) | null) => {
			onLoadHandler = fn;
		},
		configurable: true,
	});
	Object.defineProperty(img, "src", {
		set: () => {
			queueMicrotask(() => {
				onLoadHandler?.();
			});
		},
		configurable: true,
	});
	return img;
}

function accumulateLeakStats(
	stats: ViewerResourceStats,
	totals: {
		observers: number;
		listeners: number;
		objectUrls: number;
		abortControllers: number;
		workers: number;
		undisposed: number;
	},
): void {
	totals.observers += stats.activeObservers;
	totals.listeners += stats.activeListeners;
	totals.objectUrls += stats.activeObjectUrls;
	totals.abortControllers += stats.activeAbortControllers;
	totals.workers += stats.activeWorkers;
	if (!stats.disposed) totals.undisposed += 1;
}

interface TeardownMountBundle {
	readonly htmlCtrl: ReturnType<typeof createHtmlRenderController>;
	readonly browserCtrl: ReturnType<typeof createBrowserFrameController>;
	readonly mcpCtrl: ReturnType<typeof createMcpAppController>;
	readonly pdfCtrl: ReturnType<typeof createPdfViewerController>;
	readonly termCtrl: ReturnType<typeof createTerminalViewerController>;
}

const teardownBundleRegistry = new Map<string, TeardownMountBundle>();

const W7TeardownFiveViewersRoot = Html.component({
	name: "W7TeardownFiveViewersRoot",
	props: Schema.Struct({
		bundleId: Schema.String,
	}),
	model: Schema.Null,
	message: Schema.Never,
}).make({
	init: () => null,
	update: ($) => $.model,
	view: (h) => {
		const bundle = teardownBundleRegistry.get(h.props.bundleId);
		if (bundle === undefined) {
			return h.div.attr("data-slot", "w7-teardown-empty");
		}
		return h.div
			.attrs({
				"data-slot": "w7-teardown-bundle",
				"data-bundle-id": h.props.bundleId,
			})
			.children(
				HtmlRenderFrame(h, {
					viewerId: bundle.htmlCtrl.viewerId,
					title: "Teardown HTML Render",
					sandboxOrigin: "https://sandbox.hudson.local",
					html: "<p>Teardown check</p>",
					controller: bundle.htmlCtrl,
				}),
				BrowserFrameViewer(h, {
					viewerId: bundle.browserCtrl.viewerId,
					url: "https://hudson.local/preview",
					controller: bundle.browserCtrl,
				}),
				McpAppViewer(h, {
					viewerId: bundle.mcpCtrl.viewerId,
					title: "Teardown MCP App",
					server: "hudson",
					controller: bundle.mcpCtrl,
				}),
				PdfViewer(h, {
					viewerId: bundle.pdfCtrl.viewerId,
					title: "Teardown PDF",
					page: 1,
					pageCount: 1,
					zoom: 1,
					controller: bundle.pdfCtrl,
				}),
				TerminalViewer(h, {
					viewerId: bundle.termCtrl.viewerId,
					title: "Teardown Terminal",
					ptyId: bundle.termCtrl.ptyId,
					controller: bundle.termCtrl,
				}),
			);
	},
});

export async function runW7ViewersBenchmark(
	options: W7ViewersBenchmarkOptions,
): Promise<W7ViewersBenchmarkResult> {
	const doc = options.rootDocument;
	const win = options.targetWindow;
	const teardownCycles = Math.max(1, options.teardownCycles ?? 50);

	const bitmapSamplesMs: number[] = [];
	let bitmapsCreated = 0;
	let bitmapsClosed = 0;
	let verifiedJpegHeadersBitmap = 0;
	const bitmapCanvas = doc.createElement("canvas");
	const hasNativeCanvas = bitmapCanvas.getContext("2d") !== null;
	attachHeadlessCanvas2dContext(bitmapCanvas, win);
	const bitmapUrlTracker = makeTrackedObjectUrlApi();
	const bitmapWindow: {
		readonly createImageBitmap?: (source: Blob) => Promise<ImageBitmapLike>;
	} = win;
	const nativeCreateImageBitmap = bitmapWindow.createImageBitmap;
	const bitmapCtrl = createBrowserFrameController({
		viewerId: "bench-browser-bitmap",
		canvas: bitmapCanvas,
		urlApi: bitmapUrlTracker.api,
		createOffscreenCanvasFn: null,
		createImageBitmapFn: async (blob): Promise<ImageBitmapLike> => {
			const buf = new Uint8Array(await blob.arrayBuffer());
			if (
				buf.length > 4 &&
				buf[0] === 0xff &&
				buf[1] === 0xd8 &&
				buf[buf.length - 2] === 0xff &&
				buf[buf.length - 1] === 0xd9
			) {
				verifiedJpegHeadersBitmap += 1;
			}
			bitmapsCreated += 1;
			if (hasNativeCanvas && typeof nativeCreateImageBitmap === "function") {
				const realBitmap = await nativeCreateImageBitmap.call(win, blob);
				const origClose = realBitmap.close.bind(realBitmap);
				Object.defineProperty(realBitmap, "close", {
					configurable: true,
					value: () => {
						bitmapsClosed += 1;
						origClose();
					},
				});
				return realBitmap;
			}
			return {
				width: 1,
				height: 1,
				close: () => {
					bitmapsClosed += 1;
				},
			};
		},
	});
	for (let f = 0; f < 30; f += 1) {
		const t0 = performance.now();
		await bitmapCtrl.submitFrame(makeValidJpegFrameBytes(f), "image/jpeg");
		bitmapSamplesMs.push(performance.now() - t0);
	}
	const bitmapStats = bitmapCtrl.getStats();
	bitmapCtrl.dispose();
	const browserFrameBitmap: W7ViewerBenchSection = {
		passed:
			bitmapStats.decodedFrames === 30 &&
			bitmapStats.lastDecodePath === "image-bitmap" &&
			bitmapsCreated === 30 &&
			bitmapsClosed === 30 &&
			verifiedJpegHeadersBitmap === 30 &&
			bitmapUrlTracker.activeCount() === 0,
		timing: summarizeTimingMs(bitmapSamplesMs),
		details: {
			decodedFrames: bitmapStats.decodedFrames,
			bitmapsCreated,
			bitmapsClosed,
			verifiedJpegHeaders: verifiedJpegHeadersBitmap,
			lastDecodePath: bitmapStats.lastDecodePath ?? "none",
		},
	};

	const fallbackSamplesMs: number[] = [];
	const fallbackUrlTracker = makeTrackedObjectUrlApi();
	const fallbackCanvas = doc.createElement("canvas");
	attachHeadlessCanvas2dContext(fallbackCanvas, win);
	const fallbackCtrl = createBrowserFrameController({
		viewerId: "bench-browser-fallback",
		canvas: fallbackCanvas,
		urlApi: fallbackUrlTracker.api,
		createImageBitmapFn: null,
		createImageElementFn: () => makeHeadlessJpegImageElement(doc),
	});
	for (let f = 0; f < 15; f += 1) {
		const t0 = performance.now();
		await fallbackCtrl.submitFrame(makeValidJpegFrameBytes(f), "image/jpeg");
		fallbackSamplesMs.push(performance.now() - t0);
	}
	const fallbackStats = fallbackCtrl.getStats();
	fallbackCtrl.dispose();
	const browserFrameHtmlImageFallback: W7ViewerBenchSection = {
		passed:
			fallbackStats.decodedFrames === 15 &&
			fallbackStats.lastDecodePath === "html-image-fallback" &&
			fallbackStats.activeObjectUrls === 0 &&
			fallbackStats.createdObjectUrls === 15 &&
			fallbackStats.revokedObjectUrls === 15 &&
			fallbackUrlTracker.activeCount() === 0,
		timing: summarizeTimingMs(fallbackSamplesMs),
		details: {
			decodedFrames: fallbackStats.decodedFrames,
			createdObjectUrls: fallbackStats.createdObjectUrls,
			revokedObjectUrls: fallbackStats.revokedObjectUrls,
			activeObjectUrls: fallbackStats.activeObjectUrls,
		},
	};

	const diffSamplesMs: number[] = [];
	let pierreEngineCount = 0;
	let pierreHunksParsed = 0;
	let totalDiffLinesComputed = 0;
	let totalFilesDisposed = 0;
	const pierreMod = await loadPierreDiffs();
	const diffHost = doc.createElement("div");
	doc.body.appendChild(diffHost);
	try {
		for (let i = 0; i < 50; i += 1) {
			const beforeLines = Array.from(
				{ length: 48 },
				(_, k) => `export const file_${i}_line_${k} = ${k};`,
			).join("\n");
			const afterLines = Array.from({ length: 48 }, (_, k) =>
				k === 6 || k === 24 || k === 41
					? `export const file_${i}_line_${k} = ${k + 100};`
					: `export const file_${i}_line_${k} = ${k};`,
			).join("\n");
			const ctrl = createDiffViewerController({
				viewerId: `bench-diff-${i}`,
				fileName: `packages/module-${i}/src/file-${i}.ts`,
				before: beforeLines,
				after: afterLines,
				initialMode: i % 2 === 0 ? "unified" : "split",
			});
			const t0 = performance.now();
			const computed = diffLines(beforeLines, afterLines);
			const parsed = pierreMod.parseDiffFromFile(
				{ name: `packages/module-${i}/src/file-${i}.ts`, contents: beforeLines },
				{ name: `packages/module-${i}/src/file-${i}.ts`, contents: afterLines },
			);
			const engine = await ctrl.mount(diffHost);
			diffSamplesMs.push(performance.now() - t0);
			totalDiffLinesComputed += computed.length;
			pierreHunksParsed += parsed.hunks.length;
			if (engine === "pierre") pierreEngineCount += 1;
			if (ctrl.dispose()) totalFilesDisposed += 1;
		}
	} finally {
		diffHost.remove();
	}
	const pierreDiff50Files: W7ViewerBenchSection = {
		passed:
			pierreEngineCount === 50 &&
			totalFilesDisposed === 50 &&
			pierreHunksParsed >= 150 &&
			totalDiffLinesComputed > 0,
		timing: summarizeTimingMs(diffSamplesMs),
		details: {
			filesRendered: pierreEngineCount,
			pierreEngineCount,
			pierreHunksParsed,
			totalDiffLinesComputed,
			cleanupsRun: totalFilesDisposed,
		},
	};

	const pdfSamplesMs: number[] = [];
	const pdfCanvas = doc.createElement("canvas");
	attachHeadlessCanvas2dContext(pdfCanvas, win);
	await loadPdfJs();
	const pdf50Bytes = buildMinimalValidMultiPagePdf(50);
	const pdfCtrl = createPdfViewerController({
		viewerId: "bench-pdf-50",
		canvas: pdfCanvas,
		initialPage: 1,
		initialZoom: 1,
	});
	const loadedPageCount = await pdfCtrl.loadFromBytes(pdf50Bytes);
	const pendingRenders: Promise<boolean>[] = [];
	for (let page = 1; page <= 50; page += 1) {
		const t0 = performance.now();
		pendingRenders.push(pdfCtrl.renderPage(page, page % 2 === 0 ? 1.25 : 1));
		pdfSamplesMs.push(performance.now() - t0);
	}
	await Promise.all(pendingRenders);
	const pdfStats = pdfCtrl.getStats();
	pdfCtrl.dispose();
	const pdfRes = pdfCtrl.getResourceStats();
	const pdf50PagesCancellation: W7ViewerBenchSection = {
		passed:
			loadedPageCount === 50 &&
			pdfStats.pageCount === 50 &&
			pdfStats.currentPage === 50 &&
			pdfStats.abortedRenders >= 40 &&
			pdfStats.completedRenders === 1 &&
			pdfStats.committedHistory.length === 1 &&
			pdfStats.committedHistory[0]?.page === 50 &&
			pdfRes.activeAbortControllers === 0 &&
			pdfRes.disposed,
		timing: summarizeTimingMs(pdfSamplesMs),
		details: {
			loadedPageCount,
			pageCount: pdfStats.pageCount,
			startedRenders: pdfStats.startedRenders,
			completedRenders: pdfStats.completedRenders,
			abortedRenders: pdfStats.abortedRenders,
			pdfBytesLength: pdf50Bytes.byteLength,
		},
	};

	const termSamplesMs: number[] = [];
	const realXtermBundle = await loadXtermBundle();
	const termCtrl = createTerminalViewerController({
		viewerId: "bench-terminal-pty",
		ptyId: "pty-bench-1",
		rootDocument: doc,
		enableWebgl: true,
		loadBundle: async () => realXtermBundle,
	});
	doc.body.appendChild(termCtrl.element);
	const initialRenderer = await termCtrl.init();
	const encoder = new TextEncoder();
	for (let chunk = 0; chunk < 500; chunk += 1) {
		const payload = encoder.encode(
			`[pty-flood] line-${chunk} status=ok payload=0123456789abcdef\r\n`,
		);
		const t0 = performance.now();
		termCtrl.write(payload);
		termSamplesMs.push(performance.now() - t0);
	}
	let foundTailLine = termCtrl.search("line-499");
	for (let attempt = 0; attempt < 20 && !foundTailLine; attempt += 1) {
		await Effect.runPromise(Effect.sleep(Duration.millis(5)));
		foundTailLine = termCtrl.search("line-499");
	}
	if (initialRenderer === "webgl") {
		termCtrl.triggerWebglContextLossForRecovery();
	}
	const recoveredRenderer = termCtrl.getRendererKind();
	const fallbackReason = termCtrl.getWebglFallbackReason();
	const scrollbackLines = termCtrl.getScrollback().length;
	const termDisposed = termCtrl.dispose();
	termCtrl.element.remove();
	const termRes = termCtrl.getResourceStats();
	const terminalPtyFloodAndWebglFallback: W7ViewerBenchSection = {
		passed:
			recoveredRenderer === "dom" &&
			fallbackReason !== null &&
			fallbackReason.length > 0 &&
			foundTailLine &&
			scrollbackLines >= 500 &&
			termDisposed &&
			termRes.disposed &&
			termRes.activeObservers === 0,
		timing: summarizeTimingMs(termSamplesMs),
		details: {
			initialRenderer,
			recoveredRenderer,
			fallbackReason: fallbackReason ?? "none",
			scrollbackLines,
			foundTailLine,
		},
	};

	const mcpSamplesMs: number[] = [];
	const viewerHost = createConnectedViewerHost({
		rootDocument: doc,
		hostId: "bench-mcp-host",
	});
	let routedToolArg: string | null = null;
	const mcpCtrl = createMcpAppController({
		viewerId: "bench-mcp-app",
		resourceUri: "mcp://hudson/bench-widget",
		title: "Benchmark MCP App",
		sandboxOrigin: "https://sandbox.hudson.local",
		rootDocument: doc,
		targetWindow: win,
		onToolCall: async (name, args) => {
			routedToolArg = `${name}:${String(args.step ?? "")}`;
			return { ok: true, step: args.step };
		},
	});
	await mcpCtrl.connect();
	const originalIframeRef = mcpCtrl.iframe;
	const placements: readonly ViewerPlacement[] = ["dock", "parked", "maximised", "sheet", "dock"];
	let placementContinuityOk = true;
	let rpcCallsVerified = 0;

	for (let i = 0; i < placements.length; i += 1) {
		const placement = placements[i] as ViewerPlacement;
		const t0 = performance.now();
		const state = mcpCtrl.attachToHost(viewerHost, placement, {
			left: 20,
			top: 20,
			width: 480,
			height: 320,
		});
		const reply = await mcpCtrl.handleIncomingMessage(
			{
				jsonrpc: "2.0",
				id: i + 1,
				method: "tools/call",
				params: { name: "bench_ping", arguments: { step: placement } },
			},
			{ origin: "null", source: mcpCtrl.iframe.contentWindow },
		);
		mcpSamplesMs.push(performance.now() - t0);
		if (state.placement !== placement || mcpCtrl.iframe !== originalIframeRef) {
			placementContinuityOk = false;
		}
		if (
			reply !== null &&
			reply.error === undefined &&
			routedToolArg === `bench_ping:${placement}`
		) {
			rpcCallsVerified += 1;
		}
	}
	const mcpStatsBeforeDispose = mcpCtrl.getStats();
	viewerHost.disposeAll();
	mcpCtrl.dispose();
	const mcpAppPlacementContinuity: W7ViewerBenchSection = {
		passed:
			placementContinuityOk &&
			mcpStatsBeforeDispose.handshakeCount === 1 &&
			mcpStatsBeforeDispose.disposeCount === 0 &&
			rpcCallsVerified === placements.length,
		timing: summarizeTimingMs(mcpSamplesMs),
		details: {
			placementsVisited: placements.length,
			handshakeCount: mcpStatsBeforeDispose.handshakeCount,
			disposeCountDuringMoves: mcpStatsBeforeDispose.disposeCount,
			rpcCallsVerified,
		},
	};

	const leakTotals = {
		observers: 0,
		listeners: 0,
		objectUrls: 0,
		abortControllers: 0,
		workers: 0,
		undisposed: 0,
	};
	let totalControllersDisposed = 0;
	let completedPdfRenders = 0;

	let activeWindowListeners = 0;
	const origAddEventListener = win.addEventListener.bind(win);
	const origRemoveEventListener = win.removeEventListener.bind(win);
	const trackedListenerKeys = new Map<string, Set<EventListenerOrEventListenerObject>>();
	const patchedAddEventListener = (
		type: string,
		listener: EventListenerOrEventListenerObject,
		opts?: boolean | AddEventListenerOptions,
	) => {
		let set = trackedListenerKeys.get(type);
		if (set === undefined) {
			set = new Set();
			trackedListenerKeys.set(type, set);
		}
		const signal = typeof opts === "object" && opts !== null ? opts.signal : undefined;
		if (!signal?.aborted && !set.has(listener)) {
			set.add(listener);
			activeWindowListeners += 1;
			if (signal !== undefined) {
				signal.addEventListener(
					"abort",
					() => {
						if (set?.delete(listener)) {
							activeWindowListeners = Math.max(0, activeWindowListeners - 1);
						}
					},
					{ once: true },
				);
			}
		}
		return origAddEventListener(type, listener, opts);
	};
	const patchedRemoveEventListener = (
		type: string,
		listener: EventListenerOrEventListenerObject,
		opts?: boolean | EventListenerOptions,
	) => {
		const set = trackedListenerKeys.get(type);
		if (set?.delete(listener)) {
			activeWindowListeners = Math.max(0, activeWindowListeners - 1);
		}
		return origRemoveEventListener(type, listener, opts);
	};

	const origCreateObjectURL = URL.createObjectURL.bind(URL);
	const origRevokeObjectURL = URL.revokeObjectURL.bind(URL);
	const instrumentedUrls = new Set<string>();
	let urlCounter = 0;
	const patchedCreateObjectURL = (_obj: Blob | MediaSource) => {
		urlCounter += 1;
		const u = `blob:w7-instrumented-${urlCounter}`;
		instrumentedUrls.add(u);
		return u;
	};
	const patchedRevokeObjectURL = (u: string) => {
		instrumentedUrls.delete(u);
	};

	const OrigResizeObserver = globalThis.ResizeObserver;
	let activeResizeObservers = 0;
	class InstrumentedResizeObserver implements ResizeObserver {
		readonly #observed = new Set<Element>();
		readonly #inner: ResizeObserver | null;
		constructor(callback: ResizeObserverCallback) {
			this.#inner =
				typeof OrigResizeObserver === "function" ? new OrigResizeObserver(callback) : null;
		}
		observe(target: Element, opts?: ResizeObserverOptions): void {
			if (!this.#observed.has(target)) {
				this.#observed.add(target);
				activeResizeObservers += 1;
			}
			this.#inner?.observe(target, opts);
		}
		unobserve(target: Element): void {
			if (this.#observed.delete(target)) {
				activeResizeObservers = Math.max(0, activeResizeObservers - 1);
			}
			this.#inner?.unobserve(target);
		}
		disconnect(): void {
			activeResizeObservers = Math.max(0, activeResizeObservers - this.#observed.size);
			this.#observed.clear();
			this.#inner?.disconnect();
		}
	}

	const teardownContainer = doc.createElement("div");
	doc.body.appendChild(teardownContainer);
	const singlePagePdfBytes = buildMinimalValidMultiPagePdf(1);
	const origMatchMedia = typeof win.matchMedia === "function" ? win.matchMedia.bind(win) : null;
	const isHappyDomWindow = "happyDOM" in win;
	const teardownXtermBundle = {
		...realXtermBundle,
		createTerminal: () => {
			const term = realXtermBundle.createTerminal();
			const origDispose = term.dispose.bind(term);
			return {
				...term,
				open: (el: HTMLElement) => term.open(el),
				write: (data: string | Uint8Array) => term.write(data),
				loadAddon: (addon: unknown) => term.loadAddon(addon),
				onData: (listener: (data: string) => void) => term.onData(listener),
				dispose: () => {
					// external(@xterm/xterm@5.5.0): CoreBrowserService instantiates ScreenDprMonitor without register(), leaving one window resize listener unless disposed explicitly
					const coreHolder = term as {
						readonly _core?: {
							readonly _coreBrowserService?: {
								readonly _screenDprMonitor?: { readonly dispose?: () => void };
							};
						};
					};
					coreHolder._core?._coreBrowserService?._screenDprMonitor?.dispose?.();
					origDispose();
				},
			};
		},
	};

	Object.defineProperty(win, "addEventListener", {
		value: patchedAddEventListener,
		configurable: true,
		writable: true,
	});
	Object.defineProperty(win, "removeEventListener", {
		value: patchedRemoveEventListener,
		configurable: true,
		writable: true,
	});
	if (isHappyDomWindow && origMatchMedia !== null) {
		// external(happy-dom@21.0.4): MediaQueryList.removeListener does not detach its internal window resize listener
		Object.defineProperty(win, "matchMedia", {
			value: (query: string) => {
				const listeners = new Set<() => void>();
				return {
					matches: false,
					media: query,
					onchange: null,
					addListener: (fn: () => void) => {
						listeners.add(fn);
					},
					removeListener: (fn: () => void) => {
						listeners.delete(fn);
					},
					addEventListener: (_type: string, fn: () => void) => {
						listeners.add(fn);
					},
					removeEventListener: (_type: string, fn: () => void) => {
						listeners.delete(fn);
					},
					dispatchEvent: () => false,
				};
			},
			configurable: true,
			writable: true,
		});
	}
	Object.defineProperty(URL, "createObjectURL", {
		value: patchedCreateObjectURL,
		configurable: true,
		writable: true,
	});
	Object.defineProperty(URL, "revokeObjectURL", {
		value: patchedRevokeObjectURL,
		configurable: true,
		writable: true,
	});
	Object.defineProperty(globalThis, "ResizeObserver", {
		value: InstrumentedResizeObserver,
		configurable: true,
		writable: true,
	});

	try {
		for (let cycle = 0; cycle < teardownCycles; cycle += 1) {
			const bundleId = `w7-td-bundle-${cycle}`;
			const htmlCtrl = createHtmlRenderController({
				viewerId: `td-html-${cycle}`,
				sandboxOrigin: "https://sandbox.hudson.local",
				targetWindow: win,
			});
			const browserCtrl = createBrowserFrameController({
				viewerId: `td-browser-${cycle}`,
				createImageBitmapFn: null,
				createImageElementFn: () => makeHeadlessJpegImageElement(doc),
			});
			const mcpCtrl = createMcpAppController({
				viewerId: `td-mcp-${cycle}`,
				resourceUri: `mcp://hudson/td-${cycle}`,
				title: `Teardown MCP ${cycle}`,
				sandboxOrigin: "https://sandbox.hudson.local",
				rootDocument: doc,
				targetWindow: win,
			});
			const pdfCtrl = createPdfViewerController({
				viewerId: `td-pdf-${cycle}`,
				initialPage: 1,
				initialZoom: 1,
			});
			await pdfCtrl.loadFromBytes(singlePagePdfBytes);
			const termCtrl = createTerminalViewerController({
				viewerId: `td-term-${cycle}`,
				ptyId: `td-pty-${cycle}`,
				rootDocument: doc,
				enableWebgl: false,
				loadBundle: async () => teardownXtermBundle,
			});

			teardownBundleRegistry.set(bundleId, {
				htmlCtrl,
				browserCtrl,
				mcpCtrl,
				pdfCtrl,
				termCtrl,
			});

			const cycleScope = await Effect.runPromise(Scope.make());
			await Effect.runPromise(
				BrowserHost.mountEffect(W7TeardownFiveViewersRoot, { bundleId }, teardownContainer).pipe(
					Effect.provideService(Scope.Scope, cycleScope),
				),
			);

			for (const slot of ["pdf-canvas", "browser-frame-canvas"]) {
				const canvas = teardownContainer.querySelector<HTMLCanvasElement>(`[data-slot="${slot}"]`);
				if (!canvas) throw new Error(`Missing mounted ${slot}`);
				attachHeadlessCanvas2dContext(canvas, win);
			}

			await browserCtrl.submitFrame(makeValidJpegFrameBytes(cycle), "image/jpeg");
			await mcpCtrl.connect();
			await termCtrl.init();
			termCtrl.write(`cycle-${cycle}\r\n`);

			if (await pdfCtrl.rendered) completedPdfRenders++;
			await Effect.runPromise(Scope.close(cycleScope, Exit.void));
			teardownBundleRegistry.delete(bundleId);

			for (const ctrl of [htmlCtrl, browserCtrl, mcpCtrl, pdfCtrl, termCtrl] as const) {
				accumulateLeakStats(ctrl.getResourceStats(), leakTotals);
				totalControllersDisposed += 1;
			}
		}
	} finally {
		teardownContainer.remove();
		Object.defineProperty(win, "addEventListener", {
			value: origAddEventListener,
			configurable: true,
			writable: true,
		});
		Object.defineProperty(win, "removeEventListener", {
			value: origRemoveEventListener,
			configurable: true,
			writable: true,
		});
		if (isHappyDomWindow && origMatchMedia !== null) {
			Object.defineProperty(win, "matchMedia", {
				value: origMatchMedia,
				configurable: true,
				writable: true,
			});
		}
		Object.defineProperty(URL, "createObjectURL", {
			value: origCreateObjectURL,
			configurable: true,
			writable: true,
		});
		Object.defineProperty(URL, "revokeObjectURL", {
			value: origRevokeObjectURL,
			configurable: true,
			writable: true,
		});
		Object.defineProperty(globalThis, "ResizeObserver", {
			value: OrigResizeObserver,
			configurable: true,
			writable: true,
		});
	}

	const teardown50xLeakCheck: W7TeardownLeakReport = {
		cycles: teardownCycles,
		totalControllersDisposed,
		completedPdfRenders,
		leakedObservers: leakTotals.observers,
		leakedListeners: leakTotals.listeners,
		leakedObjectUrls: leakTotals.objectUrls,
		leakedAbortControllers: leakTotals.abortControllers,
		leakedWorkers: leakTotals.workers,
		undisposedControllers: leakTotals.undisposed,
		leakedWindowListeners: activeWindowListeners,
		leakedInstrumentedObjectUrls: instrumentedUrls.size,
		leakedInstrumentedObservers: activeResizeObservers,
		passed:
			completedPdfRenders === teardownCycles &&
			leakTotals.observers === 0 &&
			leakTotals.listeners === 0 &&
			leakTotals.objectUrls === 0 &&
			leakTotals.abortControllers === 0 &&
			leakTotals.workers === 0 &&
			leakTotals.undisposed === 0 &&
			activeWindowListeners === 0 &&
			instrumentedUrls.size === 0 &&
			activeResizeObservers === 0,
	};

	const passed =
		browserFrameBitmap.passed &&
		browserFrameHtmlImageFallback.passed &&
		pierreDiff50Files.passed &&
		pdf50PagesCancellation.passed &&
		terminalPtyFloodAndWebglFallback.passed &&
		mcpAppPlacementContinuity.passed &&
		teardown50xLeakCheck.passed;

	return {
		browserFrameBitmap,
		browserFrameHtmlImageFallback,
		pierreDiff50Files,
		pdf50PagesCancellation,
		terminalPtyFloodAndWebglFallback,
		mcpAppPlacementContinuity,
		teardown50xLeakCheck,
		passed,
	};
}
