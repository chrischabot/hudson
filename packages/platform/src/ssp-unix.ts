import { connect } from "node:net";
import {
	type CarrierCandidate,
	type LinkRefusalError,
	type SspByteChannel,
	type SspByteDialer,
	TransportError,
} from "@hudson/client";
import * as Effect from "effect/Effect";

interface UnixSspEndpoint {
	readonly path: string;
	readonly token: string;
}

export function dialUnixSsp(
	locate: (
		candidate: CarrierCandidate,
	) => Effect.Effect<UnixSspEndpoint, TransportError | LinkRefusalError>,
): SspByteDialer {
	return (candidate, signal) =>
		locate(candidate).pipe(
			Effect.flatMap((endpoint) =>
				Effect.callback<SspByteChannel, TransportError>((resume) => {
					const socket = connect(endpoint.path);
					let closedReason: string | undefined;
					let onClose: ((reason: string) => void) | undefined;
					const finish = (reason: string) => {
						if (closedReason !== undefined) return;
						closedReason = reason;
						onClose?.(reason);
					};
					const abort = () => socket.destroy();
					signal.addEventListener("abort", abort, { once: true });
					socket.once("error", (error) => {
						finish(error.message);
						resume(
							Effect.fail(
								new TransportError({
									code: "dial_failed",
									message: error.message,
									retryable: true,
									carrier: "unix",
									hostId: candidate.hostId,
								}),
							),
						);
					});
					socket.once("close", () => finish("Unix socket closed"));
					socket.once("connect", () => {
						signal.removeEventListener("abort", abort);
						resume(
							Effect.succeed({
								auth: endpoint.token,
								send: (bytes) => {
									socket.write(bytes);
								},
								listen: (onBytes, closed) => {
									onClose = closed;
									if (closedReason !== undefined) closed(closedReason);
									socket.on("data", (chunk) => onBytes(Uint8Array.from(chunk)));
								},
								close: () => socket.destroy(),
							}),
						);
					});
					return Effect.sync(() => socket.destroy());
				}),
			),
		);
}
