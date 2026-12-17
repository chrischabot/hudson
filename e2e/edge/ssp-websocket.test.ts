import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer, connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CarrierCandidate,
	makeSspSession,
	type SspByteChannel,
	type SspByteDialer,
	TransportError,
} from "@hudson/client";
import { startSspWebSocketListener } from "@hudson/host/ssp-websocket";
import * as Effect from "effect/Effect";
import { startDaemon } from "./cli.ts";
import { sspCall } from "./ssp.ts";

const BROWSER_ORIGIN = "http://localhost:5173";

// external(bun-websocket-headers): Bun's WebSocket constructor accepts { protocols, headers } so a test can present the Origin a browser would send.
const bunWebSocket = (url: string, headers: Record<string, string>): WebSocket =>
	Reflect.construct(WebSocket, [url, { protocols: ["hudson.ssp.v1"], headers }]);

function browserDial(token?: string, origin: string | null = BROWSER_ORIGIN): SspByteDialer {
	return (candidate: CarrierCandidate) =>
		Effect.callback<SspByteChannel, TransportError>((resume) => {
			const socket = bunWebSocket(candidate.address, origin === null ? {} : { origin });
			socket.binaryType = "arraybuffer";
			let opened = false;
			socket.addEventListener("close", (event) => {
				if (!opened)
					resume(
						Effect.fail(
							new TransportError({
								code: "dial_failed",
								message: event.reason || `WebSocket closed (${event.code})`,
								retryable: false,
							}),
						),
					);
			});
			socket.addEventListener("open", () => {
				opened = true;
				resume(
					Effect.succeed({
						...(token !== undefined ? { auth: token } : {}),
						send: (bytes) => socket.send(bytes),
						listen: (onBytes, onClose) => {
							socket.addEventListener("message", (event) => {
								if (event.data instanceof ArrayBuffer) onBytes(new Uint8Array(event.data));
							});
							socket.addEventListener("close", (event) => onClose(event.reason || "closed"));
						},
						close: () => socket.close(),
					}),
				);
			});
		});
}

const upgradeStatus = (url: string, origin?: string) =>
	fetch(url.replace(/^ws:/u, "http:"), {
		headers: {
			connection: "Upgrade",
			upgrade: "websocket",
			"sec-websocket-version": "13",
			"sec-websocket-key": btoa("0123456789abcdef"),
			...(origin !== undefined ? { origin } : {}),
		},
	}).then((response) => response.status);

test("SYS-24: a loopback browser reaches the daemon over the WebSocket bridge only from its own UID, with an allowed Origin and the Unix socket's token", async () => {
	await using stack = new AsyncDisposableStack();
	const home = await mkdtemp(join(tmpdir(), "hh-edge-ws-"));
	const { discovery } = await startDaemon(stack, home);
	const url = discovery.sspWebSocket ?? "";
	const ownerUrl = (discovery as { sspWebSocketOwner?: string }).sspWebSocketOwner ?? "";
	expect(url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/ssp$/u);

	const identity = await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const session = yield* makeSspSession({
					hostId: discovery.hostId,
					dial: browserDial(discovery.token),
					candidates: Effect.succeed([{ carrier: "lan", address: url, hostId: discovery.hostId }]),
				});
				return yield* session.read<{ hostId: string }>("host.identity");
			}),
		),
	);
	expect(identity.hostId).toBe(discovery.hostId);

	const dial = (address: string, token?: string, origin?: string | null) =>
		Effect.runPromise(
			browserDial(token, origin)(
				{ carrier: "lan", address, hostId: discovery.hostId },
				new AbortController().signal,
			),
		);

	await expect(sspCall(await dial(url), "host.identity", {})).rejects.toThrow();
	await expect(sspCall(await dial(url, "not-the-token"), "host.identity", {})).rejects.toThrow();
	await expect(
		sspCall(await dial(ownerUrl, discovery.token), "host.identity", {}),
	).rejects.toThrow();
	await expect(dial(url, discovery.token, null)).rejects.toThrow();
	await expect(dial(url, discovery.token, "https://attacker.example")).rejects.toThrow();

	await expect(
		sspCall(await dial(url, discovery.token), "account.op", { op: "setup", args: {} }),
	).rejects.toThrow("The local owner is required.");
	const threadId = Bun.randomUUIDv7();
	const created = await sspCall(await dial(ownerUrl, discovery.ownerToken), "thread.create", {
		threadId,
		title: "From the browser",
	});
	expect(JSON.stringify(created)).toContain(threadId);

	expect(await upgradeStatus(url, "https://attacker.example")).toBe(403);
	expect(await upgradeStatus(url)).toBe(403);
	expect(await upgradeStatus(url, "http://localhost:5173")).toBe(101);

	const refusal = await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const foreign = yield* startSspWebSocketListener({
					daemonSock: discovery.daemonSock,
					ownerSock: discovery.ownerSock,
					expectedUid: (process.getuid?.() ?? 0) + 1,
				});
				return yield* Effect.promise(
					() =>
						new Promise<{ code: number; reason: string }>((resolve) => {
							const socket = bunWebSocket(foreign.url, { origin: BROWSER_ORIGIN });
							socket.addEventListener("close", (event) =>
								resolve({ code: event.code, reason: event.reason }),
							);
						}),
				);
			}),
		),
	);
	expect(refusal).toEqual({ code: 1008, reason: "Peer UID rejected" });
}, 120_000);

function maskedBinaryFrame(payloadLength: number): Buffer {
	const header = Buffer.alloc(8);
	header[0] = 0x82;
	header[1] = 0xfe;
	header.writeUInt16BE(payloadLength, 2);
	const frame = Buffer.allocUnsafe(8 + payloadLength);
	header.copy(frame, 0);
	frame.fill(0, 8);
	return frame;
}

test("Plan 022: ssp-websocket enforces exact allowedOrigins and closes 1009 when pre-connect pending buffer exceeds cap", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hh-ssp-ws-022-"));
	try {
		const daemonSock = join(dir, "daemon.sock");
		const ownerSock = join(dir, "owner.sock");
		const unixServer = createServer();
		await new Promise<void>((resolve) => unixServer.listen(daemonSock, resolve));
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const strictListener = yield* startSspWebSocketListener({
							daemonSock,
							ownerSock,
							allowedOrigins: ["http://localhost:5173"],
							maxPendingBytes: 1024,
						});
						const strictHttp = strictListener.url.replace(/^ws:/u, "http:");
						const upgradeStrict = (origin?: string) =>
							fetch(strictHttp, {
								headers: {
									connection: "Upgrade",
									upgrade: "websocket",
									"sec-websocket-version": "13",
									"sec-websocket-key": btoa("0123456789abcdef"),
									...(origin !== undefined ? { origin } : {}),
								},
							});
						expect(
							(yield* Effect.promise(() => upgradeStrict("http://localhost:5173"))).status,
						).toBe(101);
						expect((yield* Effect.promise(() => upgradeStrict())).status).toBe(403);
						expect(
							(yield* Effect.promise(() => upgradeStrict("http://localhost:9999"))).status,
						).toBe(403);
						expect(
							(yield* Effect.promise(() => upgradeStrict("http://127.0.0.1:5173"))).status,
						).toBe(403);
						expect(
							(yield* Effect.promise(() => upgradeStrict("https://attacker.example"))).status,
						).toBe(403);

						const permissiveListener = yield* startSspWebSocketListener({
							daemonSock,
							ownerSock,
							allowedOrigins: ["http://localhost:5173"],
							allowAnyLoopbackOrigin: true,
						});
						const permissiveHttp = permissiveListener.url.replace(/^ws:/u, "http:");
						const upgradePermissive = (origin: string) =>
							fetch(permissiveHttp, {
								headers: {
									connection: "Upgrade",
									upgrade: "websocket",
									"sec-websocket-version": "13",
									"sec-websocket-key": btoa("0123456789abcdef"),
									origin,
								},
							});
						expect(
							(yield* Effect.promise(() => upgradePermissive("http://localhost:9999"))).status,
						).toBe(101);
						expect(
							(yield* Effect.promise(() => upgradePermissive("https://attacker.example"))).status,
						).toBe(403);

						const closeCode = yield* Effect.promise(
							() =>
								new Promise<number>((resolve, reject) => {
									const sock = netConnect(strictListener.port, "127.0.0.1");
									const chunks: Buffer[] = [];
									const timer = setTimeout(() => {
										sock.destroy();
										reject(new Error("Timed out waiting for WebSocket 1009 close frame"));
									}, 5_000);
									sock.on("connect", () => {
										const req = Buffer.from(
											`GET /ssp HTTP/1.1\r\nHost: 127.0.0.1:${strictListener.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: MDEyMzQ1Njc4OWFiY2RlZg==\r\nOrigin: http://localhost:5173\r\n\r\n`,
											"utf8",
										);
										sock.write(Buffer.concat([req, maskedBinaryFrame(2048)]));
									});
									sock.on("data", (chunk: Buffer) => {
										chunks.push(chunk);
										const buf = Buffer.concat(chunks);
										const sep = buf.indexOf("\r\n\r\n");
										if (sep === -1) return;
										const rest = buf.subarray(sep + 4);
										for (let i = 0; i + 3 < rest.length; ) {
											const b0 = rest[i];
											const b1 = rest[i + 1];
											if (b0 === undefined || b1 === undefined) break;
											const opcode = b0 & 0x0f;
											const len = b1 & 0x7f;
											if (opcode === 0x08 && len >= 2 && i + 2 + len <= rest.length) {
												clearTimeout(timer);
												sock.destroy();
												resolve(rest.readUInt16BE(i + 2));
												return;
											}
											if (len < 126) i += 2 + len;
											else break;
										}
									});
									sock.on("error", (err) => {
										clearTimeout(timer);
										reject(err);
									});
								}),
						);
						expect(closeCode).toBe(1009);
					}),
				),
			);
		} finally {
			unixServer.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);
