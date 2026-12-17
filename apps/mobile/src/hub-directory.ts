import {
	type HubDirectoryDevice,
	type HubDirectoryListing,
	threadsFromHubShells,
} from "@hudson/client/hub-directory";
import { makePlatformError, type PlatformError } from "@hudson/platform";
import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	decodeHubBinaryFrame,
	encodeHubBinaryFrame,
	HUB_SUBPROTOCOL,
	type HubBinaryFrame,
	type HubShellRecord,
} from "@hudson/protocol/hub";
import { isHubHelloRefusal, negotiateHubHello } from "@hudson/protocol/hub-hello";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

interface MobileHubDevice extends HubDirectoryDevice {
	readonly sign: (bytes: Uint8Array) => Effect.Effect<Uint8Array, PlatformError>;
}

export interface MobileHubDirectoryOptions {
	readonly origin: string;
	readonly device: MobileHubDevice;
	readonly ticket: () => Effect.Effect<string, PlatformError>;
	readonly webSocket?: (url: string, protocols: readonly string[]) => WebSocket;
}

type DirectoryFrame = Extract<HubBinaryFrame, { readonly kind: "DIR_SNAPSHOT" | "DIR_CHANGES" }>;

function hubUrl(origin: string, ticket: string): string {
	const url = new URL("/v1/hub", origin);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	url.searchParams.set("t", ticket);
	return url.href;
}

function directoryFrames(
	options: MobileHubDirectoryOptions,
	since: number | undefined,
): Stream.Stream<DirectoryFrame, PlatformError> {
	const open =
		options.webSocket ??
		((url: string, protocols: readonly string[]) => new WebSocket(url, [...protocols]));
	return Stream.unwrap(
		Effect.map(options.ticket(), (ticket) =>
			Stream.callback<DirectoryFrame, PlatformError>((queue) =>
				Effect.acquireRelease(
					Effect.sync(() => {
						const socket = open(hubUrl(options.origin, ticket), [HUB_SUBPROTOCOL]);
						socket.binaryType = "arraybuffer";
						const send = (frame: HubBinaryFrame) => {
							if (socket.readyState === WebSocket.OPEN) socket.send(encodeHubBinaryFrame(frame));
						};
						const fail = (message: string) => {
							Queue.failCauseUnsafe(
								queue,
								Cause.fail(makePlatformError("unavailable", message, { channel: "hub" })),
							);
						};
						let greeted = false;
						socket.onclose = (event) =>
							fail(`The hub closed the directory socket (${event.code}).`);
						socket.onerror = () => fail("The hub directory socket failed.");
						socket.onmessage = (event) => {
							if (typeof event.data === "string") return;
							let frame: HubBinaryFrame;
							try {
								frame = decodeHubBinaryFrame(new Uint8Array(event.data as ArrayBuffer), "toPeer");
							} catch {
								return fail("The hub sent a malformed directory frame.");
							}
							if (!greeted) {
								if (frame.kind !== "HELLO") return fail("The hub did not greet this phone.");
								greeted = true;
								const hello = negotiateHubHello(frame.header, options.device.account);
								if (isHubHelloRefusal(hello)) return fail(`The hub refused: ${hello.reason}`);
								Effect.runFork(
									options.device
										.sign(
											canonicalBytes({
												domain: "hudson/hub-auth/v1",
												account: options.device.account,
												principal: options.device.principalId,
												nonce: hello.nonce,
											}),
										)
										.pipe(
											Effect.match({
												onFailure: (error) => fail(error.message),
												onSuccess: (signature) => send({ kind: "AUTH", signature }),
											}),
										),
								);
								return;
							}
							if (frame.kind === "READY")
								return send({ kind: "DIR_SUB", header: since !== undefined ? { since } : {} });
							if (frame.kind === "DIR_SNAPSHOT" || frame.kind === "DIR_CHANGES")
								Queue.offerUnsafe(queue, frame);
						};
						return socket;
					}),
					(socket) =>
						Effect.sync(() => {
							socket.onclose = null;
							socket.onerror = null;
							socket.onmessage = null;
							try {
								socket.close(1000);
							} catch {}
						}),
				),
			),
		),
	);
}

export function watchHubDirectory(
	options: MobileHubDirectoryOptions,
): Stream.Stream<HubDirectoryListing, PlatformError> {
	const shells = new Map<string, HubShellRecord>();
	let dirRev: number | undefined;
	const apply = (frame: DirectoryFrame) => {
		if (frame.kind === "DIR_SNAPSHOT") {
			shells.clear();
			const rev = frame.header.dirRev;
			dirRev = typeof rev === "number" ? rev : undefined;
		} else dirRev = frame.dirRev;
		for (const shell of frame.shells) {
			if (shell.sealed.byteLength === 0 && shell.movedTo === undefined) shells.delete(shell.thread);
			else shells.set(shell.thread, shell);
		}
		return threadsFromHubShells(options.device, [...shells.values()]);
	};
	return Stream.suspend(() => directoryFrames(options, dirRev)).pipe(
		Stream.mapEffect(apply),
		Stream.retry(Schedule.min([Schedule.exponential("500 millis"), Schedule.spaced("30 seconds")])),
	);
}
