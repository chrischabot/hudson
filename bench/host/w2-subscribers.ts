import { makeChannelPublisher, type Subscriber } from "../../packages/host/src/session.ts";
import { decodeEnvelope } from "../../packages/protocol/src/codec.ts";
import { FrameDecoder } from "../../packages/protocol/src/frame.ts";
import { sspFlowLimits } from "../../packages/protocol/src/ssp.ts";

const THREAD_COUNT = 10;
const BASELINE_SUBSCRIBERS = 1;
const TARGET_SUBSCRIBERS = 65;
const MARGINAL_RSS_BUDGET_BYTES = 32 * 1024;
const FANOUT_COUNTS = [1, 10, 50] as const;
const WARMUP_ROUNDS = 200;
const PUBLISH_ROUNDS = 1600;
const BURST_PUBLISHES_PER_SAMPLE = 8;
const ISOLATION_TRIALS = 5;

function percentile(values: readonly number[], p: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return sorted[idx] ?? 0;
}

function median(values: readonly number[]): number {
	return percentile(values, 50);
}

function measureMarginalRssPerSubscriber(): {
	readonly trials: readonly number[];
	readonly medianBytesPerSubscriber: number;
	readonly heapDeltaBytesPerSubscriber: number;
	readonly retainedAfterDisconnect: number;
} {
	const trials: number[] = [];
	const heapTrials: number[] = [];
	let retainedAfterDisconnect = 0;
	const payload = new TextEncoder().encode(
		JSON.stringify({ kind: "delta", text: "stream token payload for subscriber fanout" }),
	);

	for (let trial = 0; trial < 5; trial++) {
		const publisher = makeChannelPublisher("epoch-w2-rss");
		const channels: string[] = [];
		for (let t = 0; t < THREAD_COUNT; t++) {
			channels.push(`thread:t-${t}`);
			publisher.publish(`thread:t-${t}`, payload);
		}

		const baselineSubs: Subscriber[] = [];
		for (let i = 0; i < BASELINE_SUBSCRIBERS; i++) {
			const ch = channels[i % THREAD_COUNT];
			if (ch === undefined) continue;
			const { subscriber } = publisher.subscribe({
				sid: i + 1,
				channel: ch,
				sink: {
					write: (_frame, logicalBytes) => logicalBytes,
					writeParts: (_header, _body, logicalBytes) => logicalBytes,
				},
			});
			baselineSubs.push(subscriber);
		}

		Bun.gc(true);
		const rssBefore = process.memoryUsage.rss();
		const heapBefore = process.memoryUsage().heapUsed;

		const addedSubs: Subscriber[] = [];
		for (let i = BASELINE_SUBSCRIBERS; i < TARGET_SUBSCRIBERS; i++) {
			const ch = channels[i % THREAD_COUNT];
			if (ch === undefined) continue;
			const { subscriber } = publisher.subscribe({
				sid: i + 1,
				channel: ch,
				sink: {
					write: (_frame, logicalBytes) => logicalBytes,
					writeParts: (_header, _body, logicalBytes) => logicalBytes,
				},
			});
			addedSubs.push(subscriber);
		}

		for (let r = 0; r < 20; r++) {
			const ch = channels[r % THREAD_COUNT];
			if (ch === undefined) continue;
			const rev = publisher.publish(ch, payload);
			for (const sub of addedSubs) {
				if (sub.channel === ch) {
					publisher.ack(sub.id, rev.seq, sub.generation);
				}
			}
			for (const sub of baselineSubs) {
				if (sub.channel === ch) {
					publisher.ack(sub.id, rev.seq, sub.generation);
				}
			}
		}

		Bun.gc(true);
		const rssAfter = process.memoryUsage.rss();
		const heapAfter = process.memoryUsage().heapUsed;
		const deltaSubs = TARGET_SUBSCRIBERS - BASELINE_SUBSCRIBERS;
		trials.push(Math.max(0, (rssAfter - rssBefore) / deltaSubs));
		heapTrials.push(Math.max(0, (heapAfter - heapBefore) / deltaSubs));

		for (const sub of addedSubs) {
			publisher.unsubscribe(sub.id);
		}
		for (const sub of baselineSubs) {
			publisher.unsubscribe(sub.id);
		}
		retainedAfterDisconnect += publisher.stats().subscribers;
	}

	return {
		trials,
		medianBytesPerSubscriber: median(trials),
		heapDeltaBytesPerSubscriber: median(heapTrials),
		retainedAfterDisconnect,
	};
}

function verifyRealPerSubscriberSidAndSharedBody(): {
	readonly distinctSidsVerified: boolean;
	readonly sharedBodyRefVerified: boolean;
} {
	const publisher = makeChannelPublisher("epoch-w2-sid");
	const receivedSidsA: number[] = [];
	const receivedSidsB: number[] = [];
	let bodyRefA: Uint8Array | undefined;
	let bodyRefB: Uint8Array | undefined;
	const decA = new FrameDecoder();
	const decB = new FrameDecoder();

	const subA = publisher.subscribe({
		sid: 5,
		channel: "thread:shared",
		sink: {
			write: (frame, bytes) => {
				decA.push(frame, (raw) => {
					const hdr = decodeEnvelope(raw).header as Record<string, unknown>;
					if (hdr.t === "upd" && typeof hdr.sid === "number") receivedSidsA.push(hdr.sid);
				});
				return bytes;
			},
			writeParts: (headerPrefix, bodyBytes, bytes) => {
				bodyRefA = bodyBytes;
				decA.push(headerPrefix, () => {});
				decA.push(bodyBytes, (raw) => {
					const hdr = decodeEnvelope(raw).header as Record<string, unknown>;
					if (hdr.t === "upd" && typeof hdr.sid === "number") receivedSidsA.push(hdr.sid);
				});
				return bytes;
			},
		},
	});
	const subB = publisher.subscribe({
		sid: 9,
		channel: "thread:shared",
		sink: {
			write: (frame, bytes) => {
				decB.push(frame, (raw) => {
					const hdr = decodeEnvelope(raw).header as Record<string, unknown>;
					if (hdr.t === "upd" && typeof hdr.sid === "number") receivedSidsB.push(hdr.sid);
				});
				return bytes;
			},
			writeParts: (headerPrefix, bodyBytes, bytes) => {
				bodyRefB = bodyBytes;
				decB.push(headerPrefix, () => {});
				decB.push(bodyBytes, (raw) => {
					const hdr = decodeEnvelope(raw).header as Record<string, unknown>;
					if (hdr.t === "upd" && typeof hdr.sid === "number") receivedSidsB.push(hdr.sid);
				});
				return bytes;
			},
		},
	});

	const payload = new Uint8Array(4096);
	payload.fill(0x5a);
	const rev = publisher.publish("thread:shared", payload);
	publisher.ack(subA.subscriber.id, rev.seq, subA.subscriber.generation);
	publisher.ack(subB.subscriber.id, rev.seq, subB.subscriber.generation);
	publisher.unsubscribe(subA.subscriber.id);
	publisher.unsubscribe(subB.subscriber.id);

	return {
		distinctSidsVerified:
			receivedSidsA.length === 1 &&
			receivedSidsA[0] === 5 &&
			receivedSidsB.length === 1 &&
			receivedSidsB[0] === 9,
		sharedBodyRefVerified:
			bodyRefA !== undefined && bodyRefA === bodyRefB && bodyRefA === rev.bodyBytes,
	};
}

function runIsolationPass(
	count: number,
	includeSlowPeer: boolean,
	chunkPayload: Uint8Array<ArrayBuffer>,
): {
	readonly p99Us: number;
	readonly slowPeerDrops: number;
	readonly fastFramesReceived: number;
	readonly retainedAfterDisconnect: number;
} {
	const pub = makeChannelPublisher(includeSlowPeer ? "epoch-iso" : "epoch-base");
	let fastFramesReceived = 0;
	const fastSubs: Subscriber[] = [];

	for (let i = 0; i < count; i++) {
		const expectedSid = i + 1;
		const dec = new FrameDecoder();
		const { subscriber } = pub.subscribe({
			sid: expectedSid,
			channel: "thread:hot",
			sink: {
				write: (frame, logicalBytes) => {
					dec.push(frame, (raw) => {
						const hdr = decodeEnvelope(raw).header as Record<string, unknown>;
						if (hdr.t === "upd" && hdr.sid !== expectedSid) {
							throw new Error(`Expected sid ${expectedSid}, got ${String(hdr.sid)}`);
						}
						fastFramesReceived += 1;
					});
					return logicalBytes;
				},
				writeParts: (headerPrefix, bodyBytes, logicalBytes) => {
					dec.push(headerPrefix, () => {});
					dec.push(bodyBytes, (raw) => {
						const hdr = decodeEnvelope(raw).header as Record<string, unknown>;
						if (hdr.t === "upd" && hdr.sid !== expectedSid) {
							throw new Error(`Expected sid ${expectedSid}, got ${String(hdr.sid)}`);
						}
						fastFramesReceived += 1;
					});
					return logicalBytes;
				},
			},
		});
		fastSubs.push(subscriber);
	}

	for (let w = 0; w < WARMUP_ROUNDS; w++) {
		const rev = pub.publish("thread:hot", chunkPayload);
		for (const sub of fastSubs) {
			pub.ack(sub.id, rev.seq, sub.generation);
		}
	}

	let slowClosedReason = "";
	let slowSub: Subscriber | undefined;
	if (includeSlowPeer) {
		const subscribed = pub.subscribe({
			sid: 99_999,
			channel: "thread:hot",
			maxBufferedBytes: sspFlowLimits.maxBufferedBytes,
			sink: {
				write: () => 0,
				writeParts: () => 0,
				onClose: (reason) => {
					slowClosedReason = reason;
				},
			},
		});
		slowSub = subscribed.subscriber;
	}

	Bun.gc(true);
	const sampleLatenciesUs: number[] = [];
	const samples = Math.floor(PUBLISH_ROUNDS / BURST_PUBLISHES_PER_SAMPLE);
	for (let s = 0; s < samples; s++) {
		const startNs = Bun.nanoseconds();
		for (let b = 0; b < BURST_PUBLISHES_PER_SAMPLE; b++) {
			const rev = pub.publish("thread:hot", chunkPayload);
			for (const sub of fastSubs) {
				pub.ack(sub.id, rev.seq, sub.generation);
			}
		}
		sampleLatenciesUs.push((Bun.nanoseconds() - startNs) / 1_000);
	}

	if (includeSlowPeer && (!slowSub?.closed || slowClosedReason.length === 0)) {
		throw new Error(`Expected slow peer to be dropped at 8 MiB ceiling (fanout=${count})`);
	}

	const slowPeerDrops = pub.stats().slowPeerDrops;
	for (const sub of fastSubs) {
		pub.unsubscribe(sub.id);
	}
	const retainedAfterDisconnect = pub.stats().subscribers;

	return {
		p99Us: percentile(sampleLatenciesUs, 99),
		slowPeerDrops,
		fastFramesReceived,
		retainedAfterDisconnect,
	};
}

function measureSlowPeerIsolation(): readonly {
	readonly subscribers: number;
	readonly baselineP99Us: number;
	readonly withSlowPeerP99Us: number;
	readonly p99ShiftPct: number;
	readonly slowPeerDrops: number;
	readonly fastFramesReceived: number;
	readonly retainedAfterDisconnect: number;
}[] {
	const results: {
		readonly subscribers: number;
		readonly baselineP99Us: number;
		readonly withSlowPeerP99Us: number;
		readonly p99ShiftPct: number;
		readonly slowPeerDrops: number;
		readonly fastFramesReceived: number;
		readonly retainedAfterDisconnect: number;
	}[] = [];

	const chunkPayload = new Uint8Array(64 * 1024);
	chunkPayload.fill(0x61);

	for (const count of FANOUT_COUNTS) {
		const baseP99Trials: number[] = [];
		const isoP99Trials: number[] = [];
		let lastDrops = 0;
		let lastFastFrames = 0;
		let lastRetained = 0;

		for (let t = 0; t < ISOLATION_TRIALS; t++) {
			const baseRun = runIsolationPass(count, false, chunkPayload);
			const isoRun = runIsolationPass(count, true, chunkPayload);
			baseP99Trials.push(baseRun.p99Us);
			isoP99Trials.push(isoRun.p99Us);
			lastDrops = isoRun.slowPeerDrops;
			lastFastFrames = isoRun.fastFramesReceived;
			lastRetained = isoRun.retainedAfterDisconnect;
		}

		const baselineP99Us = median(baseP99Trials);
		const withSlowPeerP99Us = median(isoP99Trials);
		const p99ShiftPct =
			baselineP99Us > 0 ? ((withSlowPeerP99Us - baselineP99Us) / baselineP99Us) * 100 : 0;

		results.push({
			subscribers: count,
			baselineP99Us,
			withSlowPeerP99Us,
			p99ShiftPct,
			slowPeerDrops: lastDrops,
			fastFramesReceived: lastFastFrames,
			retainedAfterDisconnect: lastRetained,
		});
	}

	return results;
}

function main(): void {
	const sidCheck = verifyRealPerSubscriberSidAndSharedBody();
	const rss = measureMarginalRssPerSubscriber();
	const isolation = measureSlowPeerIsolation();

	const rssPass =
		rss.medianBytesPerSubscriber < MARGINAL_RSS_BUDGET_BYTES &&
		rss.heapDeltaBytesPerSubscriber < MARGINAL_RSS_BUDGET_BYTES &&
		rss.retainedAfterDisconnect === 0;
	const isolationPass =
		sidCheck.distinctSidsVerified &&
		sidCheck.sharedBodyRefVerified &&
		isolation.every(
			(row) => row.slowPeerDrops >= 1 && row.retainedAfterDisconnect === 0 && row.p99ShiftPct < 10,
		);

	const report = {
		benchmark: "W2-subscribers",
		threads: THREAD_COUNT,
		subscriberRange: `${BASELINE_SUBSCRIBERS}->${TARGET_SUBSCRIBERS}`,
		sidAndSharedPayload: sidCheck,
		rss: {
			...rss,
			budgetBytes: MARGINAL_RSS_BUDGET_BYTES,
			pass: rssPass,
		},
		slowPeerIsolation: {
			ceilingBytes: sspFlowLimits.maxBufferedBytes,
			rows: isolation,
			pass: isolationPass,
		},
		pass: rssPass && isolationPass,
	};

	console.log(JSON.stringify(report, null, 2));
	if (!report.pass) {
		process.exitCode = 1;
	}
}

main();
