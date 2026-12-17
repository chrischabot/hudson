import type { SspByteChannel } from "@hudson/client";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR, sspSessionDefaults } from "@hudson/protocol/ssp";

export function sspCall(channel: SspByteChannel, method: string, params: Record<string, unknown>) {
	return new Promise<Record<string, unknown>>((resolve, reject) => {
		const decoder = new FrameDecoder();
		channel.listen(
			(bytes) =>
				decoder.push(Uint8Array.from(bytes), (raw) => {
					const header = decodeEnvelope(raw).header;
					if (header.t === "hello.ack")
						channel.send(
							encodeFramedEnvelope({
								t: "call",
								id: 1,
								method,
								params,
								requestId: Bun.randomUUIDv7(),
							}),
						);
					else if (header.t === "res")
						header.ok
							? resolve(header.result as Record<string, unknown>)
							: reject(new Error(JSON.stringify(header.error)));
					else if (header.t === "bye") reject(new Error(String(header.reason)));
				}),
			(reason) => reject(new Error(reason)),
		);
		channel.send(
			encodeFramedEnvelope({
				t: "hello",
				...(channel.auth !== undefined ? { auth: channel.auth } : {}),
				protocol: SSP_PROTOCOL_MAJOR,
				minor: SSP_PROTOCOL_MINOR,
				role: "client",
				features: [],
				compression: [],
				calls: 16,
				limits: sspSessionDefaults.limits,
				time: Date.now(),
			}),
		);
	});
}
