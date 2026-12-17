import { connect, type Socket } from "node:net";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { HostCallError } from "./errors.ts";
import { loopbackPeerUid } from "./loopback-peer.ts";

const SSP_WEBSOCKET_SUBPROTOCOL = "hudson.ssp.v1";
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_BYTES = 4 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

interface SspWebSocketListenerOptions {
	readonly hostname?: string;
	readonly port?: number;
	readonly daemonSock: string;
	readonly ownerSock: string;
	readonly allowedOrigins?: readonly string[];
	readonly allowAnyLoopbackOrigin?: boolean;
	readonly maxPendingBytes?: number;
	readonly expectedUid?: number;
}

interface SspWebSocketListener {
	readonly url: string;
	readonly ownerUrl: string;
	readonly port: number;
}

interface BridgeData {
	readonly target: string;
	readonly peer: { readonly address: string; readonly port: number } | null;
	closed: boolean;
	socket?: Socket;
	pending: Uint8Array[];
	pendingBytes: number;
	open: boolean;
}

function originAllowed(
	origin: string | null,
	allowed: readonly string[],
	allowAnyLoopbackOrigin: boolean,
): boolean {
	if (origin === null) return false;
	if (allowed.includes(origin)) return true;
	if (!allowAnyLoopbackOrigin) return false;
	try {
		const url = new URL(origin);
		return (
			(url.protocol === "http:" || url.protocol === "https:") && LOOPBACK_HOSTS.has(url.hostname)
		);
	} catch {
		return false;
	}
}

export function startSspWebSocketListener(
	options: SspWebSocketListenerOptions,
): Effect.Effect<SspWebSocketListener, HostCallError, Scope.Scope> {
	const hostname = options.hostname ?? "127.0.0.1";
	const allowed = options.allowedOrigins ?? [];
	const allowAnyLoopbackOrigin =
		options.allowAnyLoopbackOrigin ?? options.allowedOrigins === undefined;
	const expectedUid = options.expectedUid ?? process.getuid?.() ?? 0;
	const maxPendingBytes = Math.min(
		MAX_MESSAGE_BYTES,
		Math.max(1, options.maxPendingBytes ?? MAX_PENDING_BYTES),
	);
	let listenPort = () => 0;
	return Effect.acquireRelease(
		Effect.try({
			try: () => {
				const server = Bun.serve<BridgeData, never>({
					hostname,
					port: options.port ?? 0,
					fetch(request, server) {
						const url = new URL(request.url);
						const target =
							url.pathname === "/ssp"
								? options.daemonSock
								: url.pathname === "/ssp/owner"
									? options.ownerSock
									: undefined;
						if (!target) return new Response(null, { status: 404 });
						if (!originAllowed(request.headers.get("origin"), allowed, allowAnyLoopbackOrigin))
							return new Response(null, { status: 403 });
						const offered = (request.headers.get("sec-websocket-protocol") ?? "")
							.split(",")
							.map((p) => p.trim())
							.filter((p) => p.length > 0);
						if (offered.length > 0 && !offered.includes(SSP_WEBSOCKET_SUBPROTOCOL))
							return new Response(null, { status: 426 });
						const upgraded = server.upgrade(request, {
							data: {
								target,
								peer: server.requestIP(request),
								closed: false,
								pending: [],
								pendingBytes: 0,
								open: false,
							},
							...(offered.length > 0
								? { headers: { "sec-websocket-protocol": SSP_WEBSOCKET_SUBPROTOCOL } }
								: {}),
						});
						return upgraded ? undefined : new Response(null, { status: 400 });
					},
					websocket: {
						maxPayloadLength: MAX_MESSAGE_BYTES,
						async open(ws) {
							const peer = ws.data.peer;
							// invariant(SYS-24): the bridge dials the daemon socket as the daemon, so the Unix peer-UID gate is enforced here against the TCP peer's owning UID before any frame is forwarded.
							const peerUid =
								peer === null
									? undefined
									: await Effect.runPromise(
											loopbackPeerUid(peer, { address: hostname, port: listenPort() }),
										);
							if (ws.data.closed) return;
							if (peerUid !== expectedUid) {
								ws.data.pending = [];
								ws.data.pendingBytes = 0;
								ws.close(1008, "Peer UID rejected");
								return;
							}
							const socket = connect(ws.data.target);
							ws.data.socket = socket;
							socket.on("connect", () => {
								ws.data.open = true;
								for (const chunk of ws.data.pending) socket.write(chunk);
								ws.data.pending = [];
								ws.data.pendingBytes = 0;
							});
							socket.on("data", (chunk: Buffer) => {
								if (ws.send(chunk) === -1) socket.pause();
							});
							socket.on("close", () => ws.close(1000, "SSP session ended"));
							socket.on("error", () => ws.close(1011, "SSP socket unavailable"));
						},
						message(ws, message) {
							if (typeof message === "string") {
								ws.close(1003, "SSP frames are binary");
								return;
							}
							const bytes = new Uint8Array(message);
							if (ws.data.open) {
								ws.data.socket?.write(bytes);
								return;
							}
							if (ws.data.pendingBytes + bytes.byteLength > maxPendingBytes) {
								ws.data.pending = [];
								ws.data.pendingBytes = 0;
								ws.data.socket?.destroy();
								ws.close(1009, "Pre-connect buffer exceeded");
								return;
							}
							ws.data.pending.push(bytes);
							ws.data.pendingBytes += bytes.byteLength;
						},
						drain(ws) {
							ws.data.socket?.resume();
						},
						close(ws) {
							ws.data.closed = true;
							ws.data.pending = [];
							ws.data.pendingBytes = 0;
							ws.data.socket?.destroy();
						},
					},
				});
				listenPort = () => server.port ?? 0;
				return server;
			},
			catch: (error) =>
				new HostCallError({
					code: "unavailable",
					message: `SSP WebSocket listener failed to start: ${error instanceof Error ? error.message : String(error)}`,
				}),
		}),
		(server) => Effect.sync(() => server.stop(true)),
	).pipe(
		Effect.map((server) => {
			const port = server.port ?? 0;
			const base = `ws://${hostname.includes(":") ? `[${hostname}]` : hostname}:${port}`;
			return { url: `${base}/ssp`, ownerUrl: `${base}/ssp/owner`, port };
		}),
	);
}
