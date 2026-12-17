import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import {
	BROWSER_FRAME_FEATURE,
	connectBrokerDuplex,
	decodeBrowserFrameBytesV1,
	deterministicUlid,
	extractPageFact,
	issueBrokerSessionTicket,
	type LiveViewFrameHeader,
	makeBrokerRuntime,
	makeInMemoryComputerHelper,
	makeInMemoryDuplexPair,
	makeLiveViewHub,
	type PageEvidence,
} from "../../packages/broker/src/index.ts";
import { BP_PROTOCOL_VERSION } from "../../packages/protocol/src/bp.ts";

function percentile(sorted: Float64Array, p: number): number {
	if (sorted.length === 0) return 0;
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
	return sorted[idx] ?? 0;
}

function summarizeMs(samples: Float64Array): {
	readonly p50Ms: number;
	readonly p95Ms: number;
	readonly maxMs: number;
} {
	const copy = new Float64Array(samples);
	copy.sort();
	return {
		p50Ms: Number(percentile(copy, 0.5).toFixed(4)),
		p95Ms: Number(percentile(copy, 0.95).toFixed(4)),
		maxMs: Number((copy[copy.length - 1] ?? 0).toFixed(4)),
	};
}

function makeSyntheticJpeg(sizeBytes: number): Uint8Array<ArrayBuffer> {
	const buf = new Uint8Array(new ArrayBuffer(sizeBytes));
	buf[0] = 0xff;
	buf[1] = 0xd8;
	buf[2] = 0xff;
	buf[3] = 0xe0;
	for (let i = 4; i < sizeBytes - 2; i++) {
		buf[i] = (i * 31 + 17) & 0xff;
	}
	buf[sizeBytes - 2] = 0xff;
	buf[sizeBytes - 1] = 0xd9;
	return buf;
}

async function benchLiveViewFrames(): Promise<{
	readonly binary: {
		readonly frames: number;
		readonly p50Ms: number;
		readonly p95Ms: number;
		readonly maxMs: number;
		readonly wireBytesAvg: number;
	};
	readonly legacy: {
		readonly frames: number;
		readonly p50Ms: number;
		readonly p95Ms: number;
		readonly maxMs: number;
		readonly wireBytesAvg: number;
	};
	readonly coalescing: {
		readonly published: number;
		readonly delivered: number;
		readonly coalesced: number;
		readonly controlsOrdered: boolean;
		readonly liveBuffersAfterDisconnect: number;
		readonly activeCapturesAfterDisconnect: number;
	};
}> {
	const FRAME_COUNT = 600;
	const jpeg = makeSyntheticJpeg(24 * 1024);

	const runMode = async (mode: "binary" | "legacy") => {
		const hub = await Effect.runPromise(makeLiveViewHub());
		let wireBytesTotal = 0;
		const latencies = new Float64Array(FRAME_COUNT);
		const receivedSeqs: number[] = [];

		const viewer = await Effect.runPromise(
			hub.attachViewer({
				viewerId: `viewer-${mode}`,
				tabId: "tab_w7",
				peerFeatures: mode === "binary" ? [BROWSER_FRAME_FEATURE] : [],
				onMessage: (msg) => {
					if (msg.kind === "frame") {
						receivedSeqs.push(msg.frame.header.seq);
						if (msg.frame.mode === "binary") {
							wireBytesTotal += msg.frame.payload.byteLength;
							decodeBrowserFrameBytesV1(msg.frame.payload);
						} else {
							wireBytesTotal +=
								msg.frame.dataBase64.length + JSON.stringify(msg.frame.header).length;
						}
					}
				},
			}),
		);

		for (let i = 0; i < FRAME_COUNT; i++) {
			const header: LiveViewFrameHeader = {
				seq: i + 1,
				tabId: "tab_w7",
				width: 1280,
				height: 720,
				timestampMs: 1_700_000_000_000 + i * 100,
				mimeType: "image/jpeg",
				byteLength: jpeg.byteLength,
				url: "https://shop.example/checkout",
				title: "Checkout",
				controlState: "agent",
			};
			const t0 = Bun.nanoseconds();
			await Effect.runPromise(hub.publishFrame(header, jpeg));
			await Effect.runPromise(viewer.ackFrame(i + 1));
			const t1 = Bun.nanoseconds();
			latencies[i] = (t1 - t0) / 1_000_000;
		}

		await Effect.runPromise(viewer.disconnect());
		const postStats = await Effect.runPromise(hub.stats());
		if (postStats.liveFrameBuffers !== 0 || postStats.activeCaptures !== 0) {
			throw new Error(
				`Live view cleanup failed for ${mode}: liveBuffers=${postStats.liveFrameBuffers}, activeCaptures=${postStats.activeCaptures}`,
			);
		}
		if (receivedSeqs.length !== FRAME_COUNT) {
			throw new Error(`Expected ${FRAME_COUNT} frames for ${mode}, got ${receivedSeqs.length}`);
		}
		return {
			frames: FRAME_COUNT,
			...summarizeMs(latencies),
			wireBytesAvg: Math.round(wireBytesTotal / FRAME_COUNT),
		};
	};

	const binary = await runMode("binary");
	const legacy = await runMode("legacy");

	const coalHub = await Effect.runPromise(makeLiveViewHub());
	const deliveredFrames: number[] = [];
	const deliveredControls: number[] = [];
	const slowViewer = await Effect.runPromise(
		coalHub.attachViewer({
			viewerId: "slow-viewer",
			tabId: "tab_coal",
			peerFeatures: [BROWSER_FRAME_FEATURE],
			onMessage: (msg) => {
				if (msg.kind === "frame") deliveredFrames.push(msg.frame.header.seq);
				else deliveredControls.push(msg.event.seq);
			},
		}),
	);

	for (let i = 1; i <= 20; i++) {
		await Effect.runPromise(
			coalHub.publishFrame(
				{
					seq: i,
					tabId: "tab_coal",
					width: 1280,
					height: 720,
					timestampMs: 1_700_000_000_000 + i * 100,
					mimeType: "image/jpeg",
					byteLength: jpeg.byteLength,
				},
				jpeg,
			),
		);
		if (i === 5 || i === 10 || i === 15) {
			await Effect.runPromise(
				coalHub.publishControl({
					seq: i,
					tabId: "tab_coal",
					kind: i === 10 ? "handoff_begin" : "owner_control",
					timestampMs: 1_700_000_000_000 + i * 100,
				}),
			);
		}
	}
	await Effect.runPromise(slowViewer.ackFrame(1));
	await Effect.runPromise(slowViewer.ackFrame(20));
	const beforeDisconnect = await Effect.runPromise(coalHub.stats());
	await Effect.runPromise(slowViewer.disconnect());
	const afterDisconnect = await Effect.runPromise(coalHub.stats());

	return {
		binary,
		legacy,
		coalescing: {
			published: 20,
			delivered: deliveredFrames.length,
			coalesced: beforeDisconnect.coalescedFrames,
			controlsOrdered:
				deliveredControls.length === 3 &&
				deliveredControls[0] === 5 &&
				deliveredControls[1] === 10 &&
				deliveredControls[2] === 15,
			liveBuffersAfterDisconnect: afterDisconnect.liveFrameBuffers,
			activeCapturesAfterDisconnect: afterDisconnect.activeCaptures,
		},
	};
}

function benchPageFactPredicate(): {
	readonly samples: number;
	readonly p50Ms: number;
	readonly p95Ms: number;
	readonly maxMs: number;
	readonly budgetPassed: boolean;
} {
	const corpus: readonly PageEvidence[] = [
		{
			controls: ["Back", "Place order", "Cancel"],
			fields: new Map([
				["Merchant", "Acme Outdoor Gear"],
				["Order Total", "$149.99"],
				["Card Number", ""],
			]),
		},
		{
			controls: ["Annuler", "Confirmer le paiement"],
			fields: new Map([
				["Marchand", "Boutique Paris"],
				["Montant total", "89,50 EUR"],
			]),
		},
		{
			controls: ["Discard", "Send email"],
			fields: new Map([
				["To", "finance@example.com"],
				["Subject", "Invoice approval"],
			]),
			channel: "email",
		},
		{
			controls: ["Save draft", "Preview"],
			fields: new Map([["Title", "Weekly Notes"]]),
		},
	];

	for (let i = 0; i < 100; i++) {
		const ev = corpus[i % corpus.length];
		if (ev) extractPageFact(ev);
	}

	const N = 1_000;
	const latencies = new Float64Array(N);
	for (let i = 0; i < N; i++) {
		const ev = corpus[i % corpus.length];
		if (!ev) continue;
		const t0 = Bun.nanoseconds();
		extractPageFact(ev);
		const t1 = Bun.nanoseconds();
		latencies[i] = (t1 - t0) / 1_000_000;
	}
	const stats = summarizeMs(latencies);
	return {
		samples: N,
		...stats,
		budgetPassed: stats.p95Ms < 3.0,
	};
}

async function benchComputerBridgeOverhead(): Promise<{
	readonly warmups: number;
	readonly pairedCalls: number;
	readonly direct: { readonly p50Ms: number; readonly p95Ms: number; readonly maxMs: number };
	readonly broker: { readonly p50Ms: number; readonly p95Ms: number; readonly maxMs: number };
	readonly addedOverhead: {
		readonly p50Ms: number;
		readonly p95Ms: number;
		readonly maxMs: number;
	};
	readonly helperDeath: {
		readonly unknownScriptAfterSend: boolean;
		readonly replayed: boolean;
	};
	readonly budgetPassed: boolean;
}> {
	const WARMUPS = 20;
	const PAIRED_CALLS = 200;
	const tmpDir = mkdtempSync(join(tmpdir(), "hudson-w7-bench-"));
	const threadId = `thr_${deterministicUlid("w7-thread")}`;
	const runnerId = `rnr_${deterministicUlid("w7-runner")}`;
	let simulateDeath = false;
	let deathDispatchCount = 0;
	const helper = makeInMemoryComputerHelper({
		host: "local",
		epoch: 1,
		onCall: (_tid, tool, args) => {
			if (simulateDeath) {
				deathDispatchCount += 1;
				return Effect.fail({
					lostAfterSend: true,
					message: "codex-cu helper died after receiving script",
				});
			}
			return Effect.succeed({
				result: {
					state: "completed",
					content: [{ type: "text", text: JSON.stringify({ tool, args }) }],
					structured: {
						tool,
						scriptBytes: typeof args.script === "string" ? args.script.length : 0,
					},
					isError: false,
					untrusted: false,
				},
			});
		},
	});
	const payloadArgs = { script: "return 1 + 1;" };

	try {
		return await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const runtime = yield* makeBrokerRuntime({
						dataDir: tmpDir,
						computer: { helper },
					});
					const pair = makeInMemoryDuplexPair();
					yield* runtime.server.attachDuplex(pair.server);
					const client = yield* connectBrokerDuplex(pair.client);
					const ticket = issueBrokerSessionTicket(
						runtime.ticketKey,
						runtime.brokerEpoch,
						threadId,
						runnerId,
					);
					yield* client.hello({
						protocol: [BP_PROTOCOL_VERSION],
						ticket,
						threadId,
						runnerInstanceId: runnerId,
					});

					for (let i = 0; i < WARMUPS; i++) {
						yield* helper.call(threadId, "js", payloadArgs);
						yield* client.call("computer.call", {
							threadId,
							callId: `warmup_${i}`,
							tool: "js",
							args: payloadArgs,
							argsDigest: `w_${i}`,
						});
					}

					const directSamples = new Float64Array(PAIRED_CALLS);
					const brokerSamples = new Float64Array(PAIRED_CALLS);
					const overheadSamples = new Float64Array(PAIRED_CALLS);

					for (let i = 0; i < PAIRED_CALLS; i++) {
						const d0 = Bun.nanoseconds();
						yield* helper.call(threadId, "js", payloadArgs);
						const d1 = Bun.nanoseconds();

						const b0 = Bun.nanoseconds();
						yield* client.call("computer.call", {
							threadId,
							callId: `pair_${i}`,
							tool: "js",
							args: payloadArgs,
							argsDigest: `p_${i}`,
						});
						const b1 = Bun.nanoseconds();

						const dMs = (d1 - d0) / 1_000_000;
						const bMs = (b1 - b0) / 1_000_000;
						directSamples[i] = dMs;
						brokerSamples[i] = bMs;
						overheadSamples[i] = Math.max(0, bMs - dMs);
					}

					simulateDeath = true;
					const deathCall1 = yield* client.call("computer.call", {
						threadId,
						callId: "death_after_send_1",
						tool: "js",
						args: { script: "clickSubmit();" },
						argsDigest: "death_1",
					});
					const deathCall2 = yield* client.call("computer.call", {
						threadId,
						callId: "death_after_send_1",
						tool: "js",
						args: { script: "clickSubmit();" },
						argsDigest: "death_1",
					});
					const unknownScriptAfterSend =
						(deathCall1.result as { state?: string }).state === "unknown" &&
						(deathCall2.result as { state?: string }).state === "unknown";
					const replayed = deathDispatchCount > 1;

					const direct = summarizeMs(directSamples);
					const broker = summarizeMs(brokerSamples);
					const addedOverhead = summarizeMs(overheadSamples);
					return {
						warmups: WARMUPS,
						pairedCalls: PAIRED_CALLS,
						direct,
						broker,
						addedOverhead,
						helperDeath: {
							unknownScriptAfterSend,
							replayed,
						},
						budgetPassed: addedOverhead.p95Ms < 5.0 && unknownScriptAfterSend && !replayed,
					};
				}),
			),
		);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
}

async function main(): Promise<void> {
	const liveView = await benchLiveViewFrames();
	const pageFact = benchPageFactPredicate();
	const computerBridge = await benchComputerBridgeOverhead();

	const report = {
		benchmark: "W7-broker-browse",
		liveView,
		pageFact,
		computerBridge,
		allBudgetsPassed:
			liveView.coalescing.controlsOrdered &&
			liveView.coalescing.liveBuffersAfterDisconnect === 0 &&
			liveView.coalescing.activeCapturesAfterDisconnect === 0 &&
			pageFact.budgetPassed &&
			computerBridge.budgetPassed,
	};

	console.log(JSON.stringify(report, null, 2));
	if (!report.allBudgetsPassed) {
		process.exit(1);
	}
}

await main();
