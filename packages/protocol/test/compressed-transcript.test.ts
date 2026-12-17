import { expect, test } from "bun:test";
import { zstdCompressSync } from "node:zlib";
import { decompressBytes, decompressStream } from "@hudson/protocol";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";

test("every incomplete Zstandard transcript is refused by both byte and stream consumers", async () => {
	const transcript = new TextEncoder().encode("tool output 🧭 line\n".repeat(7000));
	const frame = zstdCompressSync(transcript);
	for (let length = 0; length < frame.length; length++) {
		const prefix = frame.subarray(0, length);
		const bytes = await Effect.runPromiseExit(decompressBytes(prefix, "zstd"));
		expect(Exit.isFailure(bytes), `bytes accepted ${length}/${frame.length}`).toBe(true);
		const stream = await Effect.runPromiseExit(Stream.runDrain(decompressStream(prefix, "zstd")));
		expect(Exit.isFailure(stream), `stream accepted ${length}/${frame.length}`).toBe(true);
	}
	const framed = new Uint8Array(frame.length + 6);
	framed.set(frame, 3);
	expect(await Effect.runPromise(decompressBytes(framed.subarray(3, -3), "zstd"))).toEqual(
		transcript,
	);
});
