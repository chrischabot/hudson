import { createSha256, hexEncode, toOwnedBytes } from "@hudson/protocol/crypto";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { CHANNEL_MEDIA_MAX_BYTES } from "./attachments-edge.ts";
import { ChannelError } from "./profiles.ts";

export const OUTBOUND_STREAM_PART_BYTES = 32 * 1024;
export const OUTBOUND_STREAM_FLOW_WINDOW = 16;

interface OutboundStreamChunk {
	readonly index: number;
	readonly offset: number;
	readonly bytes: Uint8Array<ArrayBuffer>;
	readonly last: boolean;
}

interface OutboundStreamTransferResult {
	readonly filename: string;
	readonly mimeType: string;
	readonly totalBytes: number;
	readonly partCount: number;
	readonly sha256: string;
	readonly maxInFlightParts: number;
	readonly cleanedUp: boolean;
}

interface OutboundStreamSink {
	readonly sendPart: (chunk: OutboundStreamChunk) => Effect.Effect<void, ChannelError>;
	readonly finalize?: (summary: {
		readonly totalBytes: number;
		readonly sha256: string;
		readonly partCount: number;
	}) => Effect.Effect<void, ChannelError>;
	readonly cleanup?: () => Effect.Effect<void>;
}

export function streamNativeOutboundFile(params: {
	readonly filename: string;
	readonly mimeType: string;
	readonly expectedBytes: number;
	readonly expectedSha256: string;
	readonly data: Uint8Array<ArrayBuffer>;
	readonly sink: OutboundStreamSink;
	readonly partBytes?: number;
	readonly flowWindow?: number;
}): Effect.Effect<OutboundStreamTransferResult, ChannelError> {
	const partBytes = params.partBytes ?? OUTBOUND_STREAM_PART_BYTES;
	const flowWindow = params.flowWindow ?? OUTBOUND_STREAM_FLOW_WINDOW;

	if (
		!Number.isSafeInteger(params.expectedBytes) ||
		params.expectedBytes < 0 ||
		params.expectedBytes > CHANNEL_MEDIA_MAX_BYTES
	) {
		return Effect.fail(
			new ChannelError({
				code: "media_too_large",
				message: `Outbound file exceeds ${CHANNEL_MEDIA_MAX_BYTES}-byte limit`,
			}),
		);
	}
	if (!Number.isSafeInteger(partBytes) || partBytes <= 0 || flowWindow <= 0) {
		return Effect.fail(
			new ChannelError({
				code: "invalid_argument",
				message: "Invalid outbound streaming part size or flow window",
			}),
		);
	}

	let cleanedUp = false;

	const runTransfer = Effect.gen(function* () {
		const semaphore = yield* Semaphore.make(flowWindow);
		const hasher = createSha256();
		const totalLength = params.data.byteLength;
		if (totalLength !== params.expectedBytes) {
			return yield* Effect.fail(
				new ChannelError({
					code: "media_digest_mismatch",
					message: `Outbound file length ${totalLength} does not match expected ${params.expectedBytes}`,
				}),
			);
		}

		const chunks: OutboundStreamChunk[] = [];
		if (totalLength === 0) {
			chunks.push({
				index: 0,
				offset: 0,
				bytes: new Uint8Array(new ArrayBuffer(0)),
				last: true,
			});
		} else {
			let index = 0;
			for (let offset = 0; offset < totalLength; offset += partBytes) {
				const end = Math.min(totalLength, offset + partBytes);
				const slice = toOwnedBytes(params.data.subarray(offset, end));
				hasher.update(slice);
				chunks.push({
					index,
					offset,
					bytes: slice,
					last: end >= totalLength,
				});
				index += 1;
			}
		}

		const actualHash = hexEncode(hasher.digest());
		if (actualHash !== params.expectedSha256) {
			return yield* Effect.fail(
				new ChannelError({
					code: "media_digest_mismatch",
					message: `Outbound file SHA-256 ${actualHash} does not match expected ${params.expectedSha256}`,
				}),
			);
		}

		let inFlight = 0;
		let maxInFlightParts = 0;

		// invariant(AD-32): bound concurrent outbound 32 KiB chunks to the 16-part flow window
		yield* Effect.forEach(
			chunks,
			(chunk) =>
				semaphore.withPermits(1)(
					Effect.gen(function* () {
						inFlight += 1;
						if (inFlight > maxInFlightParts) maxInFlightParts = inFlight;
						return yield* params.sink.sendPart(chunk).pipe(
							Effect.ensuring(
								Effect.sync(() => {
									inFlight -= 1;
									chunk.bytes.fill(0);
								}),
							),
						);
					}),
				),
			{ concurrency: flowWindow },
		);

		if (params.sink.finalize) {
			yield* params.sink.finalize({
				totalBytes: totalLength,
				sha256: actualHash,
				partCount: chunks.length,
			});
		}

		return {
			filename: params.filename,
			mimeType: params.mimeType,
			totalBytes: totalLength,
			partCount: chunks.length,
			sha256: actualHash,
			maxInFlightParts,
			cleanedUp: true,
		} satisfies OutboundStreamTransferResult;
	});

	return runTransfer.pipe(
		Effect.ensuring(
			Effect.gen(function* () {
				if (params.sink.cleanup) {
					yield* params.sink.cleanup();
				}
				cleanedUp = true;
			}),
		),
		Effect.map((result) => ({ ...result, cleanedUp })),
	);
}
