import { connect } from "node:net";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR, sspSessionDefaults } from "@hudson/protocol/ssp";

export function pingLocalDaemon(socketPath: string, token: string): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect(socketPath);
		const decoder = new FrameDecoder();
		const nonce = new DataView(crypto.getRandomValues(new Uint8Array(4)).buffer).getUint32(0);
		const done = (ok: boolean) => {
			clearTimeout(timer);
			socket.destroy();
			resolve(ok);
		};
		const timer = setTimeout(() => done(false), 2000);
		socket.once("close", () => done(false));
		socket.once("error", () => done(false));
		socket.once("connect", () => {
			socket.write(
				encodeFramedEnvelope({
					t: "hello",
					role: "client",
					protocol: SSP_PROTOCOL_MAJOR,
					minor: SSP_PROTOCOL_MINOR,
					auth: token,
					features: [],
					compression: [],
					calls: sspSessionDefaults.calls,
					limits: sspSessionDefaults.limits,
					time: Date.now(),
				}),
			);
		});
		socket.on("data", (chunk) => {
			try {
				decoder.push(Uint8Array.from(chunk), (raw) => {
					const { header } = decodeEnvelope(raw);
					if (header.t === "hello.ack") socket.write(encodeFramedEnvelope({ t: "ping", n: nonce }));
					else done(header.t === "pong" && header.n === nonce);
				});
			} catch {
				done(false);
			}
		});
	});
}
