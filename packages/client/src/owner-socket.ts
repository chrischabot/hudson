import { connect } from "node:net";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import {
	SSP_PROTOCOL_MAJOR,
	SSP_PROTOCOL_MINOR,
	SspErrorPayload,
	sspSessionDefaults,
} from "@hudson/protocol/ssp";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import * as Schema from "effect/Schema";
export class OwnerSocketRefusal extends Error {
	constructor(
		readonly code: string,
		method: string,
		readonly details: unknown,
	) {
		super(`${method}: ${JSON.stringify(details)}`);
	}
}
export function openOwnerSocket(
	discovery: { ownerSock: string; ownerToken: string },
	timeoutMs = 10000,
) {
	const call = (
		method: string,
		params: Record<string, unknown> = {},
		requestId: string = mintUuidv7Sync(),
	): Promise<Record<string, unknown>> =>
		new Promise((resolve, reject) => {
			const socket = connect(discovery.ownerSock);
			const timeout = setTimeout(
				() => socket.destroy(new Error(`SSP timeout: ${method}`)),
				timeoutMs,
			);
			const decoder = new FrameDecoder();
			socket.once("error", reject);
			socket.once("close", () => {
				clearTimeout(timeout);
				reject(new Error(`SSP closed: ${method}`));
			});
			socket.once("connect", () =>
				socket.write(
					encodeFramedEnvelope({
						t: "hello",
						protocol: SSP_PROTOCOL_MAJOR,
						minor: SSP_PROTOCOL_MINOR,
						role: "client",
						auth: discovery.ownerToken,
						features: [],
						compression: [],
						calls: 16,
						limits: sspSessionDefaults.limits,
						time: Date.now(),
					}),
				),
			);
			socket.on("data", (chunk) => {
				try {
					decoder.push(Uint8Array.from(chunk), (raw) => {
						const h = decodeEnvelope(raw).header;
						if (h.t === "hello.ack")
							socket.write(encodeFramedEnvelope({ t: "call", id: 1, method, params, requestId }));
						if (h.t === "res") {
							if (h.ok) resolve(h.result as Record<string, unknown>);
							else
								reject(
									new OwnerSocketRefusal(
										Schema.decodeUnknownSync(SspErrorPayload)(h.error).code,
										method,
										h.error,
									),
								);
							socket.destroy();
						}
					});
				} catch (err) {
					socket.destroy();
					reject(err);
				}
			});
		});

	return call;
}
