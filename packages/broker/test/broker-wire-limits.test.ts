import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import {
	BP1_MAX_ENCODED_BYTES,
	BP1_MAX_HEADER_BYTES,
	BP1_WIRE_LIMITS,
	RP1_WIRE_LIMITS,
} from "@hudson/protocol/limits";
import * as Effect from "effect/Effect";
import { makeBrokerRuntime, makeInMemoryDuplexPair } from "../src/index.ts";

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

function prefixed(length: number): Uint8Array<ArrayBuffer> {
	const prefix = new Uint8Array(new ArrayBuffer(4));
	new DataView(prefix.buffer).setUint32(0, length, false);
	return prefix;
}

describe("BP/1 wire limits on the broker transport", () => {
	test("a frame announced past the BP/1 encoded limit closes the connection, and an oversized header is refused without closing it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hudson-broker-limits-"));
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const runtime = yield* makeBrokerRuntime({ dataDir: dir });

						const pair = makeInMemoryDuplexPair();
						yield* runtime.server.attachDuplex(pair.server);
						const replies: Array<Record<string, unknown>> = [];
						const decoder = new FrameDecoder(BP1_MAX_ENCODED_BYTES);
						pair.client.onData((chunk) =>
							decoder.push(chunk, (frame) => {
								replies.push(decodeEnvelope(frame, BP1_WIRE_LIMITS).header);
							}),
						);
						let closed = false;
						pair.client.onClose(() => {
							closed = true;
						});

						const bigHeader = encodeFramedEnvelope(
							{
								jsonrpc: "2.0",
								id: 1,
								method: "catalog.view",
								params: { pad: "x".repeat(BP1_MAX_HEADER_BYTES) },
							},
							undefined,
							"none",
							RP1_WIRE_LIMITS,
						);
						expect(bigHeader.byteLength).toBeLessThan(BP1_MAX_ENCODED_BYTES);
						pair.client.write(bigHeader);
						yield* Effect.promise(settle);
						expect(closed).toBe(false);
						expect(replies).toHaveLength(1);
						expect(replies[0]?.error).toMatchObject({ code: -32600 });

						pair.client.write(prefixed(BP1_MAX_ENCODED_BYTES + 1));
						yield* Effect.promise(settle);
						expect(closed).toBe(true);
					}),
				),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
