import { unlinkSync } from "node:fs";
import { loadavg } from "node:os";
import { decodeEnvelope } from "../../packages/protocol/src/codec.ts";
import { encodeFramedEnvelope, FrameDecoder } from "../../packages/protocol/src/frame.ts";

interface CellSpec {
	readonly cell: string;
	readonly payloadBytes: number;
	readonly batchSize: number;
	readonly warmupBatches: number;
	readonly measureBatches: number;
	readonly minThroughputFramesPerSec?: number;
	readonly maxP95Us?: number;
}

interface CellResult {
	readonly cell: string;
	readonly payloadBytes: number;
	readonly batchSize: number;
	readonly measuredFrames: number;
	readonly elapsedMs: number;
	readonly throughputFramesPerSec: number;
	readonly p50Us: number;
	readonly p95Us: number;
	readonly maxUs: number;
	readonly minThroughputFramesPerSec: number | null;
	readonly maxP95Us: number | null;
	readonly passedBudget: boolean;
}

interface PendingBuffer {
	readonly chunks: Uint8Array[];
	headOffset: number;
}

interface ServerConnData {
	readonly decoder: FrameDecoder;
	readonly pending: PendingBuffer;
	readonly coalesceBuf: Uint8Array<ArrayBuffer>;
}

interface ClientConnData {
	readonly pending: PendingBuffer;
	onData: (chunk: Uint8Array<ArrayBuffer>) => void;
	onError: (error: Error) => void;
}

const COALESCE_SCRATCH_BYTES = 8 * 1024;
const READY_MARKER = "READY\n";

const CELLS: readonly CellSpec[] = [
	{
		cell: "64 B x 1",
		payloadBytes: 64,
		batchSize: 1,
		warmupBatches: 3_000,
		measureBatches: 12_000,
		minThroughputFramesPerSec: 63_144,
		maxP95Us: 40.5,
	},
	{
		cell: "10 KiB x 1",
		payloadBytes: 10 * 1024,
		batchSize: 1,
		warmupBatches: 1_500,
		measureBatches: 6_000,
		minThroughputFramesPerSec: 21_860,
		maxP95Us: 100,
	},
	{
		cell: "10 KiB x 16",
		payloadBytes: 10 * 1024,
		batchSize: 16,
		warmupBatches: 200,
		measureBatches: 800,
		minThroughputFramesPerSec: 17_842,
		maxP95Us: 1_500,
	},
	{
		cell: "64 B x 16",
		payloadBytes: 64,
		batchSize: 16,
		warmupBatches: 300,
		measureBatches: 1_500,
	},
];

function asArrayBufferView(chunk: Buffer | Uint8Array): Uint8Array<ArrayBuffer> {
	return new Uint8Array(chunk.buffer as ArrayBuffer, chunk.byteOffset, chunk.byteLength);
}

function flushPending(socket: Bun.Socket<unknown>, pending: PendingBuffer): void {
	while (pending.chunks.length > 0) {
		const head = pending.chunks[0];
		if (!head) break;
		const view = pending.headOffset === 0 ? head : head.subarray(pending.headOffset);
		const written = socket.write(view);
		if (written === 0) return;
		if (written < view.byteLength) {
			pending.headOffset += written;
			return;
		}
		pending.chunks.shift();
		pending.headOffset = 0;
	}
}

function writeWithBackpressure(
	socket: Bun.Socket<unknown>,
	pending: PendingBuffer,
	data: Uint8Array,
	copyIfQueued = false,
): void {
	if (pending.chunks.length === 0) {
		const written = socket.write(data);
		if (written === data.byteLength) return;
		pending.chunks.push(copyIfQueued ? Uint8Array.from(data.subarray(written)) : data);
		pending.headOffset = copyIfQueued ? 0 : written;
		return;
	}
	pending.chunks.push(copyIfQueued ? Uint8Array.from(data) : data);
	flushPending(socket, pending);
}

function startEchoServer(socketPath: string): ReturnType<typeof Bun.listen<ServerConnData>> {
	return Bun.listen<ServerConnData>({
		unix: socketPath,
		socket: {
			open(socket) {
				socket.data = {
					decoder: new FrameDecoder(),
					pending: { chunks: [], headOffset: 0 },
					coalesceBuf: new Uint8Array(COALESCE_SCRATCH_BYTES),
				};
			},
			data(socket, chunk) {
				const buf = socket.data.coalesceBuf;
				let used = 0;
				socket.data.decoder.push(asArrayBufferView(chunk), (frame) => {
					const env = decodeEnvelope(frame);
					const reply = encodeFramedEnvelope(env.header, env.body, env.encoding);
					if (reply.byteLength > buf.byteLength) {
						if (used > 0) {
							writeWithBackpressure(socket, socket.data.pending, buf.subarray(0, used), true);
							used = 0;
						}
						writeWithBackpressure(socket, socket.data.pending, reply);
						return;
					}
					if (used + reply.byteLength > buf.byteLength) {
						writeWithBackpressure(socket, socket.data.pending, buf.subarray(0, used), true);
						used = 0;
					}
					buf.set(reply, used);
					used += reply.byteLength;
				});
				if (used > 0) {
					writeWithBackpressure(socket, socket.data.pending, buf.subarray(0, used), true);
				}
			},
			drain(socket) {
				flushPending(socket, socket.data.pending);
			},
			error(_socket, error) {
				console.error("server socket error:", error.message);
			},
		},
	});
}

async function runServerProcess(socketPath: string): Promise<void> {
	const server = startEchoServer(socketPath);
	await new Promise<void>((resolve) => {
		const shutdown = (): void => {
			process.off("SIGTERM", shutdown);
			process.off("SIGINT", shutdown);
			server.stop(true);
			resolve();
		};
		process.on("SIGTERM", shutdown);
		process.on("SIGINT", shutdown);
		process.stdout.write(READY_MARKER);
	});
}

async function waitForServerReady(stdout: ReadableStream<Uint8Array<ArrayBuffer>>): Promise<void> {
	const reader = stdout.getReader();
	const decoder = new TextDecoder();
	let buffered = "";
	try {
		while (!buffered.includes(READY_MARKER)) {
			const next = await reader.read();
			if (next.done) {
				throw new Error("benchmark server exited before signaling readiness");
			}
			buffered += decoder.decode(next.value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
}

function percentile(sorted: Float64Array, p: number): number {
	if (sorted.length === 0) return 0;
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
	return sorted[idx] ?? 0;
}

async function runCell(socket: Bun.Socket<ClientConnData>, spec: CellSpec): Promise<CellResult> {
	Bun.gc(true);

	const payload = new Uint8Array(spec.payloadBytes);
	for (let i = 0; i < payload.byteLength; i++) {
		payload[i] = (i * 31 + 17) & 0xff;
	}

	const decoder = new FrameDecoder();
	const latenciesUs = new Float64Array(spec.measureBatches);
	const scratch = new Uint8Array(COALESCE_SCRATCH_BYTES);
	const totalBatches = spec.warmupBatches + spec.measureBatches;

	let batchIndex = 0;
	let framesReceivedInBatch = 0;
	let batchStartNs = 0;
	let measureStartNs = 0;
	let measureEndNs = 0;
	let seq = 0;

	const sendNextBatch = (): void => {
		if (batchIndex === spec.warmupBatches) {
			measureStartNs = Bun.nanoseconds();
		}
		batchStartNs = Bun.nanoseconds();
		framesReceivedInBatch = 0;

		if (spec.batchSize === 1) {
			const encoded = encodeFramedEnvelope({ t: "echo", id: ++seq }, payload);
			writeWithBackpressure(socket, socket.data.pending, encoded);
			return;
		}

		let used = 0;
		for (let i = 0; i < spec.batchSize; i++) {
			const encoded = encodeFramedEnvelope({ t: "echo", id: ++seq }, payload);
			if (encoded.byteLength > scratch.byteLength) {
				if (used > 0) {
					writeWithBackpressure(socket, socket.data.pending, scratch.subarray(0, used), true);
					used = 0;
				}
				writeWithBackpressure(socket, socket.data.pending, encoded);
				continue;
			}
			if (used + encoded.byteLength > scratch.byteLength) {
				writeWithBackpressure(socket, socket.data.pending, scratch.subarray(0, used), true);
				used = 0;
			}
			scratch.set(encoded, used);
			used += encoded.byteLength;
		}
		if (used > 0) {
			writeWithBackpressure(socket, socket.data.pending, scratch.subarray(0, used), true);
		}
	};

	await new Promise<void>((resolve, reject) => {
		socket.data.onError = (error) => {
			reject(error);
		};
		socket.data.onData = (chunk) => {
			try {
				decoder.push(chunk, (frame) => {
					const env = decodeEnvelope(frame);
					if (env.body.byteLength !== spec.payloadBytes) {
						throw new Error(
							`unexpected echoed body length: ${env.body.byteLength} != ${spec.payloadBytes}`,
						);
					}
					framesReceivedInBatch += 1;
					if (framesReceivedInBatch === spec.batchSize) {
						const nowNs = Bun.nanoseconds();
						if (batchIndex >= spec.warmupBatches) {
							latenciesUs[batchIndex - spec.warmupBatches] = (nowNs - batchStartNs) / 1_000;
						}
						batchIndex += 1;
						if (batchIndex === totalBatches) {
							measureEndNs = nowNs;
							resolve();
							return;
						}
						sendNextBatch();
					}
				});
			} catch (error) {
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		};
		sendNextBatch();
	});

	const sorted = Float64Array.from(latenciesUs).sort();
	const elapsedNs = Math.max(1, measureEndNs - measureStartNs);
	const elapsedMs = elapsedNs / 1_000_000;
	const measuredFrames = spec.measureBatches * spec.batchSize;
	const throughputFramesPerSec = measuredFrames / (elapsedNs / 1_000_000_000);
	const p50Us = percentile(sorted, 0.5);
	const p95Us = percentile(sorted, 0.95);
	const maxUs = sorted[sorted.length - 1] ?? 0;

	const throughputOk =
		spec.minThroughputFramesPerSec === undefined ||
		throughputFramesPerSec >= spec.minThroughputFramesPerSec;
	const p95Ok = spec.maxP95Us === undefined || p95Us <= spec.maxP95Us;

	return {
		cell: spec.cell,
		payloadBytes: spec.payloadBytes,
		batchSize: spec.batchSize,
		measuredFrames,
		elapsedMs: Number(elapsedMs.toFixed(2)),
		throughputFramesPerSec: Math.round(throughputFramesPerSec),
		p50Us: Number(p50Us.toFixed(2)),
		p95Us: Number(p95Us.toFixed(2)),
		maxUs: Number(maxUs.toFixed(2)),
		minThroughputFramesPerSec: spec.minThroughputFramesPerSec ?? null,
		maxP95Us: spec.maxP95Us ?? null,
		passedBudget: throughputOk && p95Ok,
	};
}

function formatTable(results: readonly CellResult[]): string {
	const header = [
		"Cell".padEnd(14),
		"Frames".padStart(9),
		"Throughput (f/s)".padStart(18),
		"p50 (us)".padStart(11),
		"p95 (us)".padStart(11),
		"max (us)".padStart(11),
		"Budget".padStart(10),
	].join(" | ");
	const divider = "-".repeat(header.length);
	const rows = results.map((r) =>
		[
			r.cell.padEnd(14),
			String(r.measuredFrames).padStart(9),
			r.throughputFramesPerSec.toLocaleString("en-US").padStart(18),
			r.p50Us.toFixed(2).padStart(11),
			r.p95Us.toFixed(2).padStart(11),
			r.maxUs.toFixed(2).padStart(11),
			(r.minThroughputFramesPerSec === null
				? "BASELINE"
				: r.passedBudget
					? "PASS"
					: "FAIL"
			).padStart(10),
		].join(" | "),
	);
	return [header, divider, ...rows].join("\n");
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const serverFlagIdx = argv.indexOf("--server");
	if (serverFlagIdx >= 0) {
		const targetPath = argv[serverFlagIdx + 1];
		if (!targetPath) {
			throw new Error("--server requires a Unix socket path");
		}
		await runServerProcess(targetPath);
		return;
	}

	const inProcess = argv.includes("--in-process");
	const enforceBudget = argv.includes("--enforce-budget");
	const jsonOnly = argv.includes("--json");
	const rand = crypto.randomUUID().slice(0, 8);
	const socketPath = `/tmp/hudson-hawk-bench-${process.pid}-${rand}.sock`;

	let server: ReturnType<typeof Bun.listen<ServerConnData>> | undefined;
	let childServer: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
	let client: Bun.Socket<ClientConnData> | undefined;

	try {
		if (inProcess) {
			server = startEchoServer(socketPath);
		} else {
			childServer = Bun.spawn([process.execPath, import.meta.path, "--server", socketPath], {
				stdin: "ignore",
				stdout: "pipe",
				stderr: "inherit",
			});
			await waitForServerReady(childServer.stdout);
		}

		client = await Bun.connect<ClientConnData>({
			unix: socketPath,
			data: {
				pending: { chunks: [], headOffset: 0 },
				onData: () => {},
				onError: () => {},
			},
			socket: {
				data(socket, chunk) {
					socket.data.onData(asArrayBufferView(chunk));
				},
				drain(socket) {
					flushPending(socket, socket.data.pending);
				},
				error(socket, error) {
					socket.data.onError(error);
				},
			},
		});

		const results: CellResult[] = [];
		for (const spec of CELLS) {
			results.push(await runCell(client, spec));
		}

		const allPassed = results.every((r) => r.passedBudget);
		const hostLoadAvg = loadavg().map((value) => Number(value.toFixed(2)));

		if (!jsonOnly) {
			console.log(formatTable(results));
			console.log("");
		}
		console.log(
			JSON.stringify(
				{
					benchmark: "unix-framing",
					mode: inProcess ? "in-process" : "two-process",
					socketPath,
					hostLoadAvg,
					allPassed,
					results,
				},
				null,
				2,
			),
		);

		if (enforceBudget && !allPassed) {
			process.exitCode = 1;
		}
	} finally {
		if (client) {
			client.end();
		}
		if (server) {
			server.stop(true);
		}
		if (childServer) {
			childServer.kill("SIGTERM");
			await childServer.exited;
		}
		try {
			unlinkSync(socketPath);
		} catch {}
	}
}

await main();
