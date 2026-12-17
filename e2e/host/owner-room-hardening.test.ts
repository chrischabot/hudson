import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemonRuntime } from "@hudson/host";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { MEBIBYTE } from "@hudson/protocol/limits";
import { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR, sspSessionDefaults } from "@hudson/protocol/ssp";
import { mintPrefixedId, mintUuidv7 } from "@hudson/shared/identity";
import { buildWebApp } from "@hudson/web/build";
import { serveOwnerRoom } from "@hudson/web/owner-room";
import { roomSupervisor } from "@hudson/web/room-supervisor";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { chromium } from "playwright";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const MAX_BLOB_UPLOAD_BYTES = 50 * MEBIBYTE;

const TINY_PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
	0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
	0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
	0x44, 0xae, 0x42, 0x60, 0x82,
]);

type SspCallResult =
	| { readonly ok: true; readonly result: unknown }
	| { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

interface RawSspClient {
	readonly call: (method: string, params?: Record<string, unknown>) => Promise<SspCallResult>;
	readonly close: () => void;
}

function sha256Hex(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

async function startTestDaemon(clean: AsyncDisposableStack, autoSpawnRunners = false) {
	const home = await mkdtemp(join(tmpdir(), "hh-room-hardening-"));
	clean.defer(() => rm(home, { recursive: true, force: true }));
	await chmod(home, 0o700);
	const scope = Effect.runSync(Scope.make());
	clean.defer(() => Effect.runPromise(Scope.close(scope, Exit.void)));
	return Effect.runPromise(
		startDaemonRuntime({
			homePath: home,
			version: "1.0.0",
			autoSpawnRunners,
			reconcileIntervalMs: 60_000,
			diskPressureIntervalMs: 60_000,
			deliveryPollIntervalMs: 60_000,
			schedulerIntervalMs: 60_000,
		}).pipe(Scope.provide(scope)),
	);
}

function connectRawSsp(
	clean: AsyncDisposableStack,
	socketPath: string,
	authToken: string,
): Promise<RawSspClient> {
	return new Promise((resolveClient, rejectClient) => {
		const decoder = new FrameDecoder(sspSessionDefaults.limits.message);
		const socket: Socket = connect(socketPath);
		let nextCallId = 1;
		let closed = false;
		const pendingCalls = new Map<number, (res: SspCallResult) => void>();

		const closeSocket = () => {
			if (closed) return;
			closed = true;
			socket.destroy();
		};
		clean.defer(closeSocket);

		socket.on("error", (error) => {
			if (!closed) rejectClient(error);
		});
		socket.on("close", () => {
			closed = true;
		});
		socket.on("connect", () => {
			socket.write(
				encodeFramedEnvelope({
					t: "hello",
					protocol: SSP_PROTOCOL_MAJOR,
					minor: SSP_PROTOCOL_MINOR,
					role: "client",
					auth: authToken,
					features: [],
					compression: [],
					calls: sspSessionDefaults.calls,
					limits: sspSessionDefaults.limits,
					time: Date.now(),
				}),
			);
		});
		socket.on("data", (chunk: Buffer) => {
			const bytes = new Uint8Array(new ArrayBuffer(chunk.byteLength));
			bytes.set(chunk);
			decoder.push(bytes, (rawFrame) => {
				const env = decodeEnvelope(rawFrame);
				const hdr = env.header as Record<string, unknown>;
				if (hdr.t === "hello.ack") {
					resolveClient({
						call: (method, params = {}) =>
							new Promise((resolveCall) => {
								const id = nextCallId++;
								pendingCalls.set(id, resolveCall);
								socket.write(
									encodeFramedEnvelope({
										t: "call",
										id,
										method,
										params,
										requestId: Effect.runSync(mintUuidv7),
									}),
								);
							}),
						close: closeSocket,
					});
					return;
				}
				if (hdr.t === "res" && typeof hdr.id === "number") {
					const cb = pendingCalls.get(hdr.id);
					if (cb) {
						pendingCalls.delete(hdr.id);
						if (hdr.ok === true) {
							cb({ ok: true, result: hdr.result });
						} else {
							const err = (hdr.error ?? {}) as Record<string, unknown>;
							cb({
								ok: false,
								error: {
									code: String(err.code ?? "unavailable"),
									message: String(err.message ?? "SSP call failed"),
								},
							});
						}
					}
				}
			});
		});
	});
}

async function openLocalRoom(clean: AsyncDisposableStack, home: string, threadId: string) {
	const out = await mkdtemp(join(tmpdir(), "hh-room-hardening-web-"));
	clean.defer(() => rm(out, { recursive: true, force: true }));
	const room = await serveOwnerRoom({ home, threadId, assets: await buildWebApp(out) });
	clean.defer(() => room.close());
	const parsed = new URL(room.url);
	const origin = parsed.origin;
	const nonce = new URLSearchParams(parsed.hash.slice(1)).get("room") ?? "";
	const opened = await fetch(`${origin}/room/open`, {
		method: "POST",
		headers: { authorization: `Bearer ${nonce}`, origin },
	});
	expect(opened.status).toBe(200);
	const { session } = (await opened.json()) as { session: string };
	const fetchRoom = (path: string, init: RequestInit = {}) => {
		const reqHeaders = new Headers(init.headers);
		reqHeaders.set("authorization", `Bearer ${session}`);
		if ((init.method ?? "GET").toUpperCase() === "POST" && !reqHeaders.has("origin")) {
			reqHeaders.set("origin", origin);
		}
		return fetch(`${origin}${path}`, { ...init, headers: reqHeaders });
	};
	return { room, origin, session, fetchRoom };
}

async function uploadRoomBlob(
	fetchRoom: (path: string, init?: RequestInit) => Promise<Response>,
	bytes: Uint8Array,
	mime: string,
): Promise<string> {
	const hash = sha256Hex(bytes);
	const chunkSize = 48 * 1024;
	let lastResponse: Response | undefined;
	for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
		const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkSize));
		lastResponse = await fetchRoom(
			`/room/blob?hash=${hash}&size=${bytes.byteLength}&mime=${encodeURIComponent(mime)}&offset=${offset}`,
			{ method: "POST", body: new Uint8Array(slice) },
		);
		expect(lastResponse.status).toBe(200);
	}
	expect(lastResponse).toBeDefined();
	return hash;
}

test("public non-seat ingress denies /room/blob, /room/secret, /room/terminal, /room/push and scopes /room/events", async () => {
	await using clean = new AsyncDisposableStack();
	const runtime = await startTestDaemon(clean);
	const owner = await connectRawSsp(
		clean,
		runtime.layout.ownerSock,
		runtime.discovery.ownerToken ?? "",
	);

	const threadA = Effect.runSync(mintPrefixedId("thr_"));
	const threadB = Effect.runSync(mintPrefixedId("thr_"));
	expect((await owner.call("thread.create", { threadId: threadA, title: "Room A" })).ok).toBe(true);
	expect(
		(await owner.call("thread.create", { threadId: threadB, title: "Secret Host Thread B" })).ok,
	).toBe(true);

	const termOpened = await owner.call("terminal.open", { threadId: threadA, cols: 80, rows: 24 });
	expect(termOpened.ok).toBe(true);
	if (!termOpened.ok) throw new Error("Expected terminal.open to succeed");
	const terminalId = (termOpened.result as { readonly terminalId: string }).terminalId;

	let registeredOrigin = "";
	let forwardPublic: ((request: Request) => Promise<Response>) | undefined;
	const out = await mkdtemp(join(tmpdir(), "hh-room-public-web-"));
	clean.defer(() => rm(out, { recursive: true, force: true }));
	const room = await serveOwnerRoom({
		home: runtime.layout.home,
		threadId: threadA,
		assets: await buildWebApp(out),
		ingress: {
			zone: "https://rooms.hudson.test",
			register: (origin, forward) => {
				registeredOrigin = origin;
				forwardPublic = forward;
				return () => {};
			},
		},
	});
	clean.defer(() => room.close());
	if (!forwardPublic) throw new Error("Expected ingress registration");
	const ingressForward = forwardPublic;

	const parsed = new URL(room.url);
	expect(parsed.origin).toBe(registeredOrigin);
	const nonce = new URLSearchParams(parsed.hash.slice(1)).get("room") ?? "";
	const openResp = await ingressForward(
		new Request(`${registeredOrigin}/room/open`, {
			method: "POST",
			headers: { authorization: `Bearer ${nonce}`, origin: registeredOrigin },
		}),
	);
	expect(openResp.status).toBe(200);
	const { session } = (await openResp.json()) as { session: string };

	const callPublic = (path: string, init: RequestInit = {}) => {
		const reqHeaders = new Headers(init.headers);
		reqHeaders.set("authorization", `Bearer ${session}`);
		if ((init.method ?? "GET").toUpperCase() === "POST") {
			reqHeaders.set("origin", registeredOrigin);
		}
		return ingressForward(
			new Request(`${registeredOrigin}${path}`, { ...init, headers: reqHeaders }),
		);
	};

	const payload = new TextEncoder().encode("public upload blocked");
	const payloadHash = sha256Hex(payload);
	const blobResp = await callPublic(
		`/room/blob?hash=${payloadHash}&size=${payload.byteLength}&mime=text%2Fplain&offset=0`,
		{ method: "POST", body: payload },
	);
	expect(blobResp.status).toBe(403);

	const secretResp = await callPublic("/room/secret", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: "API_KEY", value: "secret" }),
	});
	expect(secretResp.status).toBe(403);

	const termResp = await callPublic(`/room/terminal?id=${terminalId}&after=0`);
	expect(termResp.status).toBe(403);

	const pushGetResp = await callPublic("/room/push");
	expect(pushGetResp.status).toBe(403);

	const pushPostResp = await callPublic("/room/push", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			subId: "sub_publicblocked12",
			transport: "apns",
			endpoint: "tok_public",
		}),
	});
	expect(pushPostResp.status).toBe(403);

	const eventsResp = await callPublic("/room/events?after=0");
	expect(eventsResp.status).toBe(200);
	const eventsBody = (await eventsResp.json()) as {
		readonly threads?: ReadonlyArray<{ readonly threadId: string }>;
	};
	expect(eventsBody.threads?.map((item) => item.threadId)).toEqual([threadA]);

	await owner.call("terminal.close", { terminalId });
}, 60_000);

test("enforces 50 MiB upload cap, MIME validation, and SSP blob.put part/end integrity checks", async () => {
	await using clean = new AsyncDisposableStack();
	const runtime = await startTestDaemon(clean);
	const owner = await connectRawSsp(
		clean,
		runtime.layout.ownerSock,
		runtime.discovery.ownerToken ?? "",
	);

	const threadId = Effect.runSync(mintPrefixedId("thr_"));
	expect((await owner.call("thread.create", { threadId, title: "Blob Caps" })).ok).toBe(true);
	const { fetchRoom } = await openLocalRoom(clean, runtime.layout.home, threadId);

	const tinyBytes = new TextEncoder().encode("hello");
	const tinyHash = sha256Hex(tinyBytes);

	const oversizedHttp = await fetchRoom(
		`/room/blob?hash=${tinyHash}&size=${MAX_BLOB_UPLOAD_BYTES + 1}&mime=text%2Fplain&offset=0`,
		{ method: "POST", body: tinyBytes },
	);
	expect(oversizedHttp.status).toBe(413);

	const zeroSizeHttp = await fetchRoom(
		`/room/blob?hash=${tinyHash}&size=0&mime=text%2Fplain&offset=0`,
		{ method: "POST", body: tinyBytes },
	);
	expect(zeroSizeHttp.status).toBe(400);

	const crlfMimeHttp = await fetchRoom(
		`/room/blob?hash=${tinyHash}&size=${tinyBytes.byteLength}&mime=${encodeURIComponent("text/plain\r\nX-Evil: 1")}&offset=0`,
		{ method: "POST", body: tinyBytes },
	);
	expect(crlfMimeHttp.status).toBe(400);

	const longMimeHttp = await fetchRoom(
		`/room/blob?hash=${tinyHash}&size=${tinyBytes.byteLength}&mime=${"a".repeat(256)}&offset=0`,
		{ method: "POST", body: tinyBytes },
	);
	expect(longMimeHttp.status).toBe(400);

	const sspBeginTooLarge = await owner.call("blob.put.begin", {
		hash: tinyHash,
		size: MAX_BLOB_UPLOAD_BYTES + 1,
		mime: "text/plain",
	});
	expect(sspBeginTooLarge).toMatchObject({ ok: false, error: { code: "too_large" } });

	const sspBeginCrlf = await owner.call("blob.put.begin", {
		hash: tinyHash,
		size: 10,
		mime: "text/plain\r\nEvil: 1",
	});
	expect(sspBeginCrlf).toMatchObject({ ok: false, error: { code: "invalid" } });

	const sspBeginEmptyMime = await owner.call("blob.put.begin", {
		hash: tinyHash,
		size: 10,
		mime: "",
	});
	expect(sspBeginEmptyMime).toMatchObject({ ok: false, error: { code: "invalid" } });

	const stagedBytes = new Uint8Array(20).fill(0x41);
	const stagedHash = sha256Hex(stagedBytes);

	expect(
		(await owner.call("blob.put.begin", { hash: stagedHash, size: 10, mime: "text/plain" })).ok,
	).toBe(true);

	const partTooLarge = await owner.call("blob.put.part", {
		hash: stagedHash,
		offset: 0,
		dataBase64Url: Buffer.from(new Uint8Array(11)).toString("base64url"),
	});
	expect(partTooLarge).toMatchObject({ ok: false, error: { code: "too_large" } });

	const partBadOffset = await owner.call("blob.put.part", {
		hash: stagedHash,
		offset: -1,
		dataBase64Url: Buffer.from(new Uint8Array(1)).toString("base64url"),
	});
	expect(partBadOffset).toMatchObject({ ok: false, error: { code: "invalid" } });

	const partBadB64 = await owner.call("blob.put.part", {
		hash: stagedHash,
		offset: 0,
		dataBase64Url: "!!!",
	});
	expect(partBadB64).toMatchObject({ ok: false, error: { code: "invalid" } });

	expect(
		(
			await owner.call("blob.put.part", {
				hash: stagedHash,
				offset: 0,
				dataBase64Url: Buffer.from(new Uint8Array(4)).toString("base64url"),
			})
		).ok,
	).toBe(true);

	const endShortMismatch = await owner.call("blob.put.end", { hash: stagedHash });
	expect(endShortMismatch).toMatchObject({ ok: false, error: { code: "invalid" } });

	const resetBegin = await owner.call("blob.put.begin", {
		hash: stagedHash,
		size: stagedBytes.byteLength,
		mime: "text/plain",
	});
	expect(resetBegin).toEqual({ ok: true, result: { have: false, offset: 0 } });
	expect(
		(
			await owner.call("blob.put.part", {
				hash: stagedHash,
				offset: 0,
				dataBase64Url: Buffer.from(stagedBytes).toString("base64url"),
			})
		).ok,
	).toBe(true);
	expect((await owner.call("blob.put.end", { hash: stagedHash })).ok).toBe(true);

	const missingPartHash = sha256Hex(new TextEncoder().encode("missing part bytes"));
	expect(
		(await owner.call("blob.put.begin", { hash: missingPartHash, size: 10, mime: "text/plain" }))
			.ok,
	).toBe(true);
	const endMissingPart = await owner.call("blob.put.end", { hash: missingPartHash });
	expect(endMissingPart).toMatchObject({ ok: false, error: { code: "invalid" } });
}, 60_000);

test("blocks cross-thread blob IDOR including have-probing, coerces unsafe MIME, sets attachment/CSP headers, and works in Chromium", async () => {
	await using clean = new AsyncDisposableStack();
	const runtime = await startTestDaemon(clean);
	const owner = await connectRawSsp(
		clean,
		runtime.layout.ownerSock,
		runtime.discovery.ownerToken ?? "",
	);

	const threadA = Effect.runSync(mintPrefixedId("thr_"));
	const threadB = Effect.runSync(mintPrefixedId("thr_"));
	expect((await owner.call("thread.create", { threadId: threadA, title: "Thread A" })).ok).toBe(
		true,
	);
	expect((await owner.call("thread.create", { threadId: threadB, title: "Thread B" })).ok).toBe(
		true,
	);

	const roomA = await openLocalRoom(clean, runtime.layout.home, threadA);
	const roomB = await openLocalRoom(clean, runtime.layout.home, threadB);

	const hostOnlyBytes = new TextEncoder().encode("host-only global secret");
	const hostOnlyHash = sha256Hex(hostOnlyBytes);
	expect(
		(
			await owner.call("blob.put.begin", {
				hash: hostOnlyHash,
				size: hostOnlyBytes.byteLength,
				mime: "text/plain",
			})
		).ok,
	).toBe(true);
	expect(
		(
			await owner.call("blob.put.part", {
				hash: hostOnlyHash,
				offset: 0,
				dataBase64Url: Buffer.from(hostOnlyBytes).toString("base64url"),
			})
		).ok,
	).toBe(true);
	expect((await owner.call("blob.put.end", { hash: hostOnlyHash })).ok).toBe(true);

	const htmlHash = await uploadRoomBlob(
		roomB.fetchRoom,
		new TextEncoder().encode("<script>alert(1)</script>"),
		"text/html; charset=utf-8",
	);
	const svgHash = await uploadRoomBlob(
		roomB.fetchRoom,
		new TextEncoder().encode(
			'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
		),
		"image/svg+xml",
	);
	const jsHash = await uploadRoomBlob(
		roomB.fetchRoom,
		new TextEncoder().encode("console.log('pwn')"),
		"application/javascript",
	);
	const pngHash = await uploadRoomBlob(roomB.fetchRoom, TINY_PNG, "image/png");
	const pdfBytes = new TextEncoder().encode(
		"%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n",
	);
	const pdfHash = await uploadRoomBlob(roomB.fetchRoom, pdfBytes, "application/pdf");
	const bigSecretBytes = new Uint8Array(60 * 1024).fill(0x5a);
	const bigSecretHash = await uploadRoomBlob(roomB.fetchRoom, bigSecretBytes, "text/plain");

	const threadBDetails = (await owner.call("thread.get", { threadId: threadB })) as {
		ok: true;
		result: { thread: { directory_path: string } };
	};
	const workspaceBDir = join(threadBDetails.result.thread.directory_path, "workspace");
	await mkdir(workspaceBDir, { recursive: true });
	await writeFile(join(workspaceBDir, "notes.txt"), "Thread B workspace note", "utf8");
	const wsReadRes = await roomB.fetchRoom("/room/query", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			method: "workspace.read",
			params: { threadId: threadB, path: "notes.txt" },
		}),
	});
	expect(wsReadRes.status).toBe(200);
	const wsReadBody = (await wsReadRes.json()) as {
		result: { blob: { hash: string } };
	};
	const wsReadBlobRes = await roomB.fetchRoom(`/room/blob?hash=${wsReadBody.result.blob.hash}`);
	expect(wsReadBlobRes.status).toBe(200);
	expect(wsReadBlobRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");

	expect((await roomA.fetchRoom(`/room/blob?hash=${htmlHash}`)).status).toBe(404);
	expect((await roomA.fetchRoom(`/room/blob?hash=${hostOnlyHash}`)).status).toBe(404);
	expect((await roomA.fetchRoom(`/room/blob?hash=${wsReadBody.result.blob.hash}`)).status).toBe(
		404,
	);

	const probeResp = await roomA.fetchRoom(
		`/room/blob?hash=${bigSecretHash}&size=${bigSecretBytes.byteLength}&mime=text%2Fplain&offset=0`,
		{ method: "POST", body: new Uint8Array([0x00]) },
	);
	expect(probeResp.status).toBe(400);
	expect((await roomA.fetchRoom(`/room/blob?hash=${bigSecretHash}`)).status).toBe(404);

	for (const unsafeHash of [htmlHash, svgHash, jsHash]) {
		const res = await roomB.fetchRoom(`/room/blob?hash=${unsafeHash}`);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/octet-stream");
		expect(res.headers.get("content-disposition")).toBe(
			`attachment; filename="blob-${unsafeHash.slice(0, 12)}"`,
		);
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
	}

	const pngRes = await roomB.fetchRoom(`/room/blob?hash=${pngHash}`);
	expect(pngRes.status).toBe(200);
	expect(pngRes.headers.get("content-type")).toBe("image/png");
	expect(pngRes.headers.get("content-disposition")).toBe(
		`attachment; filename="blob-${pngHash.slice(0, 12)}"`,
	);
	expect(pngRes.headers.get("x-content-type-options")).toBe("nosniff");
	expect(pngRes.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");

	const pdfRes = await roomB.fetchRoom(`/room/blob?hash=${pdfHash}`);
	expect(pdfRes.status).toBe(200);
	expect(pdfRes.headers.get("content-type")).toBe("application/pdf");
	expect(pdfRes.headers.get("content-disposition")).toBe(
		`attachment; filename="blob-${pdfHash.slice(0, 12)}"`,
	);

	const browser = await chromium.launch({ channel: "chromium" });
	clean.defer(() => browser.close());
	const page = await browser.newPage();
	await page.goto(roomB.room.url, { waitUntil: "domcontentloaded" });
	const browserProbe = await page.evaluate(
		async ({ session, pngPath, pdfPath }) => {
			const pngResp = await fetch(pngPath, {
				headers: { authorization: `Bearer ${session}` },
			});
			const pngBlob = await pngResp.blob();
			const pngUrl = URL.createObjectURL(pngBlob);
			const naturalWidth = await new Promise<number>((resolve, reject) => {
				const img = new Image();
				img.onload = () => resolve(img.naturalWidth);
				img.onerror = () => reject(new Error("Image object URL failed to decode"));
				img.src = pngUrl;
			});
			URL.revokeObjectURL(pngUrl);

			const pdfResp = await fetch(pdfPath, {
				headers: { authorization: `Bearer ${session}` },
			});
			const pdfText = new TextDecoder().decode(await pdfResp.arrayBuffer());
			return {
				pngStatus: pngResp.status,
				pngType: pngBlob.type,
				naturalWidth,
				pdfStatus: pdfResp.status,
				pdfHeader: pdfText.slice(0, 8),
			};
		},
		{
			session: roomB.session,
			pngPath: `/room/blob?hash=${pngHash}`,
			pdfPath: `/room/blob?hash=${pdfHash}`,
		},
	);
	expect(browserProbe.pngStatus).toBe(200);
	expect(browserProbe.pngType).toBe("image/png");
	expect(browserProbe.naturalWidth).toBe(1);
	expect(browserProbe.pdfStatus).toBe(200);
	expect(browserProbe.pdfHeader).toBe("%PDF-1.4");
}, 60_000);

test("blocks cross-thread terminal IDOR on /room/terminal and /room/mutate and restricts terminal.info to owner", async () => {
	await using clean = new AsyncDisposableStack();
	const runtime = await startTestDaemon(clean);
	const owner = await connectRawSsp(
		clean,
		runtime.layout.ownerSock,
		runtime.discovery.ownerToken ?? "",
	);
	const daemon = await connectRawSsp(clean, runtime.layout.daemonSock, runtime.discovery.token);

	const threadA = Effect.runSync(mintPrefixedId("thr_"));
	const threadB = Effect.runSync(mintPrefixedId("thr_"));
	expect((await owner.call("thread.create", { threadId: threadA, title: "Term A" })).ok).toBe(true);
	expect((await owner.call("thread.create", { threadId: threadB, title: "Term B" })).ok).toBe(true);

	const roomA = await openLocalRoom(clean, runtime.layout.home, threadA);
	const roomB = await openLocalRoom(clean, runtime.layout.home, threadB);

	const openRes = await roomB.fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: crypto.randomUUID(),
			method: "terminal.open",
			params: { threadId: threadB, cols: 80, rows: 24 },
		}),
	});
	expect(openRes.status).toBe(200);
	const openBody = (await openRes.json()) as { result: { terminalId: string } };
	const termB = openBody.result.terminalId;
	expect(termB).toMatch(/^term_/u);

	const snapRes = await roomB.fetchRoom(`/room/terminal?id=${termB}&after=0`);
	expect(snapRes.status).toBe(200);
	let after = ((await snapRes.json()) as { seq: number }).seq;
	let collected = "";
	const deadline = Date.now() + 10_000;
	while (!collected.includes("TERM_B_ISOLATED_OK") && Date.now() < deadline) {
		const streamPromise = roomB.fetchRoom(`/room/terminal?id=${termB}&after=${after}`);
		await Bun.sleep(50);
		const writeRes = await roomB.fetchRoom("/room/mutate", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				requestId: crypto.randomUUID(),
				method: "terminal.write",
				params: { terminalId: termB, data: "echo TERM_B_ISOLATED_OK\n" },
			}),
		});
		expect(writeRes.status).toBe(200);
		const streamRes = await streamPromise;
		expect(streamRes.status).toBe(200);
		const streamBody = (await streamRes.json()) as { seq: number; chunks: string[] };
		after = streamBody.seq;
		collected += streamBody.chunks.join("");
	}
	expect(collected).toContain("TERM_B_ISOLATED_OK");

	expect((await roomA.fetchRoom(`/room/terminal?id=${termB}&after=0`)).status).toBe(403);

	const crossOpen = await roomA.fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: crypto.randomUUID(),
			method: "terminal.open",
			params: { threadId: threadB, cols: 80, rows: 24 },
		}),
	});
	expect(crossOpen.status).toBe(403);

	const crossWrite = await roomA.fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: crypto.randomUUID(),
			method: "terminal.write",
			params: { terminalId: termB, data: "echo HIJACK\n" },
		}),
	});
	expect(crossWrite.status).toBe(403);

	const crossResize = await roomA.fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: crypto.randomUUID(),
			method: "terminal.resize",
			params: { terminalId: termB, cols: 40, rows: 10 },
		}),
	});
	expect(crossResize.status).toBe(403);

	const crossClose = await roomA.fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: crypto.randomUUID(),
			method: "terminal.close",
			params: { terminalId: termB },
		}),
	});
	expect(crossClose.status).toBe(403);

	expect(await daemon.call("terminal.info", { terminalId: termB })).toMatchObject({
		ok: false,
		error: { code: "forbidden" },
	});
	expect(await owner.call("terminal.info", { terminalId: termB })).toEqual({
		ok: true,
		result: { terminalId: termB, threadId: threadB },
	});
	const terminalInfoQuery = JSON.stringify({
		method: "terminal.info",
		params: { terminalId: termB },
	});
	const crossInfo = await roomA.fetchRoom("/room/query", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: terminalInfoQuery,
	});
	expect(crossInfo.status).toBe(403);
	const ownInfo = await roomB.fetchRoom("/room/query", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: terminalInfoQuery,
	});
	expect(ownInfo.status).toBe(200);
	expect(await ownInfo.json()).toEqual({ result: { terminalId: termB, threadId: threadB } });

	const closeRes = await roomB.fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: crypto.randomUUID(),
			method: "terminal.close",
			params: { terminalId: termB },
		}),
	});
	expect(closeRes.status).toBe(200);
}, 60_000);

test("POST /room/push enforces push.subscribe schema with 400 and returns sanitized generic 503 on failure", async () => {
	await using clean = new AsyncDisposableStack();
	const runtime = await startTestDaemon(clean);
	const owner = await connectRawSsp(
		clean,
		runtime.layout.ownerSock,
		runtime.discovery.ownerToken ?? "",
	);

	const threadId = Effect.runSync(mintPrefixedId("thr_"));
	expect((await owner.call("thread.create", { threadId, title: "Push Validation" })).ok).toBe(true);
	const { fetchRoom } = await openLocalRoom(clean, runtime.layout.home, threadId);

	const badJson = await fetchRoom("/room/push", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: "{not-json",
	});
	expect(badJson.status).toBe(400);

	for (const invalidPayload of [
		{ subId: "sub_validid1234" },
		{ subId: "bad", transport: "apns", endpoint: "tok_123" },
		{ subId: "sub_validid1234", transport: "fcm", endpoint: "tok_123" },
		{ subId: "sub_validid1234", transport: "apns", endpoint: "tok_123", extra: true },
	]) {
		const res = await fetchRoom("/room/push", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(invalidPayload),
		});
		expect(res.status).toBe(400);
	}

	const unavailable = await fetchRoom("/room/push", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			subId: "sub_validid1234",
			transport: "apns",
			endpoint: "tok_123",
		}),
	});
	expect(unavailable.status).toBe(503);
	const bodyText = await unavailable.text();
	expect(JSON.parse(bodyText)).toEqual({ error: "Push is unavailable." });
	expect(bodyText.toLowerCase()).not.toContain("enrolled");
	expect(bodyText.toLowerCase()).not.toContain("uplink");
}, 60_000);

test("local POST /room/query scopes blob.get and workspace.read while preserving thread.entries", async () => {
	await using clean = new AsyncDisposableStack();
	const runtime = await startTestDaemon(clean, true);
	const owner = await connectRawSsp(
		clean,
		runtime.layout.ownerSock,
		runtime.discovery.ownerToken ?? "",
	);

	const threadA = Effect.runSync(mintPrefixedId("thr_"));
	const threadB = Effect.runSync(mintPrefixedId("thr_"));
	expect((await owner.call("thread.create", { threadId: threadA, title: "Query A" })).ok).toBe(
		true,
	);
	expect((await owner.call("thread.create", { threadId: threadB, title: "Query B" })).ok).toBe(
		true,
	);

	const roomA = await openLocalRoom(clean, runtime.layout.home, threadA);
	const roomB = await openLocalRoom(clean, runtime.layout.home, threadB);

	const globalBytes = new TextEncoder().encode("host-global-query-secret");
	const globalHash = sha256Hex(globalBytes);
	expect(
		(
			await owner.call("blob.put.begin", {
				hash: globalHash,
				size: globalBytes.byteLength,
				mime: "text/plain",
			})
		).ok,
	).toBe(true);
	expect(
		(
			await owner.call("blob.put.part", {
				hash: globalHash,
				offset: 0,
				dataBase64Url: Buffer.from(globalBytes).toString("base64url"),
			})
		).ok,
	).toBe(true);
	expect((await owner.call("blob.put.end", { hash: globalHash })).ok).toBe(true);

	const roomBHash = await uploadRoomBlob(
		roomB.fetchRoom,
		new TextEncoder().encode("room-b-private-blob"),
		"text/plain",
	);
	const roomAHash = await uploadRoomBlob(
		roomA.fetchRoom,
		new TextEncoder().encode("room-a-owned-blob"),
		"text/plain",
	);

	const threadBDetails = (await owner.call("thread.get", { threadId: threadB })) as {
		ok: true;
		result: { thread: { directory_path: string } };
	};
	const workspaceBDir = join(threadBDetails.result.thread.directory_path, "workspace");
	await mkdir(workspaceBDir, { recursive: true });
	await writeFile(join(workspaceBDir, "secret.txt"), "Thread B secret file", "utf8");

	const threadADetails = (await owner.call("thread.get", { threadId: threadA })) as {
		ok: true;
		result: { thread: { directory_path: string } };
	};
	const workspaceADir = join(threadADetails.result.thread.directory_path, "workspace");
	await mkdir(workspaceADir, { recursive: true });
	await writeFile(join(workspaceADir, "own.txt"), "Thread A own file", "utf8");

	for (const queryBody of [
		{ method: "blob.get", params: { hash: globalHash } },
		{ method: "blob.get", params: { hash: roomBHash } },
		{ method: "blob.get", params: { threadId: threadB, hash: roomBHash } },
		{ method: "blob.get", params: { digest: roomAHash } },
		{ method: "blob.get", params: { sha256: roomAHash } },
		{ method: "workspace.read", params: { threadId: threadB, path: "secret.txt" } },
	]) {
		const res = await roomA.fetchRoom("/room/query", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(queryBody),
		});
		expect(res.status).toBe(403);
	}

	const ownBlobQuery = await roomA.fetchRoom("/room/query", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ method: "blob.get", params: { hash: roomAHash } }),
	});
	expect(ownBlobQuery.status).toBe(200);
	const ownBlobBody = (await ownBlobQuery.json()) as { result: { sha256: string } };
	expect(ownBlobBody.result.sha256).toBe(roomAHash);

	const ownWsQuery = await roomA.fetchRoom("/room/query", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			method: "workspace.read",
			params: { threadId: threadA, path: "own.txt" },
		}),
	});
	expect(ownWsQuery.status).toBe(200);

	const directoryEntriesQuery = await roomA.fetchRoom("/room/query", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			method: "thread.entries",
			params: { thread: threadB, conversation: "active", after: 0 },
		}),
	});
	expect(directoryEntriesQuery.status).toBe(200);

	const directoryInteractionsQuery = await roomA.fetchRoom("/room/query", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			method: "interaction.list",
			params: { threadId: threadB },
		}),
	});
	expect(directoryInteractionsQuery.status).toBe(200);
}, 60_000);

test("supports > 48 KiB deduplicated POST /room/blob uploads across threads while blocking partial or mismatched probes", async () => {
	await using clean = new AsyncDisposableStack();
	const runtime = await startTestDaemon(clean);
	const owner = await connectRawSsp(
		clean,
		runtime.layout.ownerSock,
		runtime.discovery.ownerToken ?? "",
	);

	const threadA = Effect.runSync(mintPrefixedId("thr_"));
	const threadB = Effect.runSync(mintPrefixedId("thr_"));
	expect((await owner.call("thread.create", { threadId: threadA, title: "Dedup A" })).ok).toBe(
		true,
	);
	expect((await owner.call("thread.create", { threadId: threadB, title: "Dedup B" })).ok).toBe(
		true,
	);

	const roomA = await openLocalRoom(clean, runtime.layout.home, threadA);
	const roomB = await openLocalRoom(clean, runtime.layout.home, threadB);

	const multiChunkBytes = new Uint8Array(110 * 1024);
	for (let i = 0; i < multiChunkBytes.byteLength; i++) {
		multiChunkBytes[i] = (i * 31 + 7) & 0xff;
	}
	const multiHash = await uploadRoomBlob(roomB.fetchRoom, multiChunkBytes, "text/plain");
	expect((await roomA.fetchRoom(`/room/blob?hash=${multiHash}`)).status).toBe(404);

	const chunkSize = 48 * 1024;
	const chunk0 = multiChunkBytes.subarray(0, chunkSize);
	const chunk1 = multiChunkBytes.subarray(chunkSize, chunkSize * 2);
	const chunk2 = multiChunkBytes.subarray(chunkSize * 2);

	const wrongSingleChunk = await roomA.fetchRoom(
		`/room/blob?hash=${sha256Hex(new TextEncoder().encode("real-10-by"))}&size=10&mime=text%2Fplain&offset=0`,
		{ method: "POST", body: new Uint8Array(10).fill(0x22) },
	);
	expect(wrongSingleChunk.status).toBe(400);

	const wrongFirstChunk = await roomA.fetchRoom(
		`/room/blob?hash=${multiHash}&size=${multiChunkBytes.byteLength}&mime=text%2Fplain&offset=0`,
		{ method: "POST", body: new Uint8Array(chunk0.byteLength).fill(0x00) },
	);
	expect(wrongFirstChunk.status).toBe(400);
	expect((await roomA.fetchRoom(`/room/blob?hash=${multiHash}`)).status).toBe(404);

	const res0 = await roomA.fetchRoom(
		`/room/blob?hash=${multiHash}&size=${multiChunkBytes.byteLength}&mime=text%2Fplain&offset=0`,
		{ method: "POST", body: new Uint8Array(chunk0) },
	);
	expect(res0.status).toBe(200);
	expect(await res0.json()).toEqual({
		sha256: multiHash,
		stored: false,
		offset: chunk0.byteLength,
	});
	expect((await roomA.fetchRoom(`/room/blob?hash=${multiHash}`)).status).toBe(404);

	const outOfOrder = await roomA.fetchRoom(
		`/room/blob?hash=${multiHash}&size=${multiChunkBytes.byteLength}&mime=text%2Fplain&offset=${chunkSize * 2}`,
		{ method: "POST", body: new Uint8Array(chunk2) },
	);
	expect(outOfOrder.status).toBe(409);

	const wrongSecondChunk = await roomA.fetchRoom(
		`/room/blob?hash=${multiHash}&size=${multiChunkBytes.byteLength}&mime=text%2Fplain&offset=${chunkSize}`,
		{ method: "POST", body: new Uint8Array(chunk1.byteLength).fill(0xff) },
	);
	expect(wrongSecondChunk.status).toBe(400);
	expect((await roomA.fetchRoom(`/room/blob?hash=${multiHash}`)).status).toBe(404);

	const uploadedHash = await uploadRoomBlob(roomA.fetchRoom, multiChunkBytes, "text/plain");
	expect(uploadedHash).toBe(multiHash);

	const downloaded = await roomA.fetchRoom(`/room/blob?hash=${multiHash}`);
	expect(downloaded.status).toBe(200);
	expect(downloaded.headers.get("content-type")).toBe("text/plain; charset=utf-8");
	const downloadedBytes = new Uint8Array(await downloaded.arrayBuffer());
	expect(Buffer.compare(downloadedBytes, multiChunkBytes)).toBe(0);
}, 60_000);

test("blob.put.end cleans staging on SHA-256 mismatch for retry and unbegun part/end return invalid without ENOENT", async () => {
	await using clean = new AsyncDisposableStack();
	const runtime = await startTestDaemon(clean);
	const owner = await connectRawSsp(
		clean,
		runtime.layout.ownerSock,
		runtime.discovery.ownerToken ?? "",
	);

	const unbegunHash = "e".repeat(64);
	const partWithoutBegin = await owner.call("blob.put.part", {
		hash: unbegunHash,
		offset: 0,
		dataBase64Url: Buffer.from(new TextEncoder().encode("abc")).toString("base64url"),
	});
	expect(partWithoutBegin).toMatchObject({
		ok: false,
		error: { code: "invalid", message: "Blob upload has not begun" },
	});
	if (!partWithoutBegin.ok) {
		expect(partWithoutBegin.error.message).not.toContain("ENOENT");
		expect(partWithoutBegin.error.message).not.toContain(runtime.layout.home);
	}

	const endWithoutBegin = await owner.call("blob.put.end", { hash: unbegunHash });
	expect(endWithoutBegin).toMatchObject({
		ok: false,
		error: { code: "invalid", message: "Blob upload has not begun" },
	});
	if (!endWithoutBegin.ok) {
		expect(endWithoutBegin.error.message).not.toContain("ENOENT");
		expect(endWithoutBegin.error.message).not.toContain(runtime.layout.home);
	}

	const realBytes = new TextEncoder().encode("exact-10-b");
	expect(realBytes.byteLength).toBe(10);
	const realHash = sha256Hex(realBytes);

	expect(
		(await owner.call("blob.put.begin", { hash: realHash, size: 10, mime: "text/plain" })).ok,
	).toBe(true);
	expect(
		(
			await owner.call("blob.put.part", {
				hash: realHash,
				offset: 0,
				dataBase64Url: Buffer.from(new Uint8Array(10).fill(0x33)).toString("base64url"),
			})
		).ok,
	).toBe(true);
	const badEnd = await owner.call("blob.put.end", { hash: realHash });
	expect(badEnd).toMatchObject({ ok: false, error: { code: "invalid" } });

	const retryBegin = await owner.call("blob.put.begin", {
		hash: realHash,
		size: 10,
		mime: "text/plain",
	});
	expect(retryBegin).toEqual({ ok: true, result: { have: false, offset: 0 } });
	expect(
		(
			await owner.call("blob.put.part", {
				hash: realHash,
				offset: 0,
				dataBase64Url: Buffer.from(realBytes).toString("base64url"),
			})
		).ok,
	).toBe(true);
	expect(await owner.call("blob.put.end", { hash: realHash })).toMatchObject({
		ok: true,
		result: { sha256: realHash, stored: true, bytes: 10, mediaType: "text/plain" },
	});
}, 60_000);

test("G-1: POST /room/mutate persists deduplication across room restarts, enforces canonicalJson conflict checks, and propagates daemon disconnects", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses(() => "Seed reply.");
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(() => host.stop());
	const threadId = Effect.runSync(mintPrefixedId("thr_"));
	await host.call("thread.create", {
		threadId,
		title: "G-1 Root Thread",
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});
	await host.call("thread.submit", { threadId, text: "seed message" });
	const entries = await until(async () => {
		const res = (await host.call("thread.entries", {
			thread: threadId,
			conversation: "active",
			bodies: "full",
		})) as { entries: Array<{ id: number; kind: string }> };
		return res.entries.filter((e) => e.kind === "assistant").length >= 1 ? res.entries : undefined;
	}, 20_000);
	const assistantEntry = entries.find((e) => e.kind === "assistant");
	if (!assistantEntry) throw new Error("Expected assistant entry to fork from");
	const forkEntryId = assistantEntry.id;

	const out = await mkdtemp(join(tmpdir(), "hh-room-g1-web-"));
	clean.defer(() => rm(out, { recursive: true, force: true }));
	const assets = await buildWebApp(out);

	const openSession = async () => {
		const room = await serveOwnerRoom({ home: host.home, threadId, assets });
		const parsed = new URL(room.url);
		const origin = parsed.origin;
		const nonce = new URLSearchParams(parsed.hash.slice(1)).get("room") ?? "";
		const opened = await fetch(`${origin}/room/open`, {
			method: "POST",
			headers: { authorization: `Bearer ${nonce}`, origin },
		});
		expect(opened.status).toBe(200);
		const { session } = (await opened.json()) as { session: string };
		const fetchRoom = (path: string, init: RequestInit = {}) => {
			const reqHeaders = new Headers(init.headers);
			reqHeaders.set("authorization", `Bearer ${session}`);
			if ((init.method ?? "GET").toUpperCase() === "POST" && !reqHeaders.has("origin")) {
				reqHeaders.set("origin", origin);
			}
			return fetch(`${origin}${path}`, { ...init, headers: reqHeaders });
		};
		return { room, fetchRoom };
	};

	const firstRoom = await openSession();
	let firstClosed = false;
	clean.defer(() => {
		if (!firstClosed) firstRoom.room.close();
	});

	const runDirStat = await stat(join(host.home, "run"));
	expect(runDirStat.mode & 0o777).toBe(0o700);
	const ledgerStat = await stat(join(host.home, "run", "room-mutations.sqlite"));
	expect(ledgerStat.mode & 0o777).toBe(0o600);

	const forkReqId = Effect.runSync(mintUuidv7);
	const firstFork = await firstRoom.fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: forkReqId,
			method: "thread.fork",
			params: { threadId, atEntryId: forkEntryId, title: "Fork Once", workspace: "shared" },
		}),
	});
	expect(firstFork.status).toBe(200);
	const firstForkBody = (await firstFork.json()) as { result: { thread: string } };
	expect(firstForkBody.result.thread).toStartWith("thr_");

	const termReqId = Effect.runSync(mintUuidv7);
	const firstTerm = await firstRoom.fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: termReqId,
			method: "terminal.open",
			params: { threadId, cols: 80, rows: 24 },
		}),
	});
	expect(firstTerm.status).toBe(200);
	const firstTermBody = (await firstTerm.json()) as { result: { terminalId: string } };

	const conflictSameRoom = await firstRoom.fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: forkReqId,
			method: "thread.fork",
			params: { threadId, atEntryId: forkEntryId, title: "Different Fork", workspace: "shared" },
		}),
	});
	expect(conflictSameRoom.status).toBe(409);
	expect(await conflictSameRoom.json()).toMatchObject({ code: "idempotency_conflict" });

	const nonRetryableReqId = Effect.runSync(mintUuidv7);
	const missingFork = await firstRoom.fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: nonRetryableReqId,
			method: "thread.fork",
			params: {
				threadId: "thr_01000000000000000000000000",
				atEntryId: 1,
				title: "Missing",
				workspace: "shared",
			},
		}),
	});
	expect(missingFork.status).toBe(409);

	firstRoom.room.close();
	firstClosed = true;

	const secondRoom = await openSession();
	clean.defer(() => secondRoom.room.close());

	const replayedFork = await secondRoom.fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: forkReqId,
			method: "thread.fork",
			params: { workspace: "shared", title: "Fork Once", atEntryId: forkEntryId, threadId },
		}),
	});
	expect(replayedFork.status).toBe(200);
	expect(await replayedFork.json()).toEqual(firstForkBody);

	const threadsAfterReplay = (await host.call("thread.list")) as {
		threads: { thread_id: string }[];
	};
	expect(threadsAfterReplay.threads).toHaveLength(2);

	const conflictAfterRestart = await secondRoom.fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: forkReqId,
			method: "thread.fork",
			params: {
				threadId,
				atEntryId: forkEntryId,
				title: "Different After Restart",
				workspace: "shared",
			},
		}),
	});
	expect(conflictAfterRestart.status).toBe(409);
	expect(await conflictAfterRestart.json()).toMatchObject({ code: "idempotency_conflict" });

	const replayedError = await secondRoom.fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: nonRetryableReqId,
			method: "thread.fork",
			params: {
				workspace: "shared",
				title: "Missing",
				atEntryId: 1,
				threadId: "thr_01000000000000000000000000",
			},
		}),
	});
	expect(replayedError.status).toBe(409);

	const replayedTerm = await secondRoom.fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: termReqId,
			method: "terminal.open",
			params: { cols: 80, rows: 24, threadId },
		}),
	});
	expect(replayedTerm.status).toBe(200);
	expect(await replayedTerm.json()).toEqual(firstTermBody);

	const termClose = await secondRoom.fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: Effect.runSync(mintUuidv7),
			method: "terminal.close",
			params: { terminalId: firstTermBody.result.terminalId },
		}),
	});
	expect(termClose.status).toBe(200);

	await host.halt();

	const disconnectedReqId = Effect.runSync(mintUuidv7);
	const [disconnectedMutate, disconnectedQueue] = await Promise.all([
		secondRoom.fetchRoom("/room/mutate", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				requestId: disconnectedReqId,
				method: "thread.fork",
				params: {
					threadId,
					atEntryId: forkEntryId,
					title: "While Disconnected",
					workspace: "shared",
				},
			}),
		}),
		secondRoom.fetchRoom("/room/queue", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "cancel", requestId: "sub_disconnected" }),
		}),
	]);
	expect(disconnectedMutate.status).toBe(503);
	expect(await disconnectedMutate.json()).toMatchObject({ code: "mutate_timeout" });
	expect(disconnectedQueue.status).toBe(503);
	expect(await disconnectedQueue.json()).toMatchObject({ code: "mutate_timeout" });
}, 90_000);

test("Plan 031: /room/terminal suppresses SNAP JSON, replays from after cursor, emits chunksBase64 with UTF-8, and /room/mutate treats null/empty params identically across bootstrap reuse", async () => {
	await using clean = new AsyncDisposableStack();
	const runtime = await startTestDaemon(clean);
	const owner = await connectRawSsp(
		clean,
		runtime.layout.ownerSock,
		runtime.discovery.ownerToken ?? "",
	);
	const threadId = Effect.runSync(mintPrefixedId("thr_"));
	expect((await owner.call("thread.create", { threadId, title: "Terminal UTF8" })).ok).toBe(true);

	const out = await mkdtemp(join(tmpdir(), "hh-room-utf8-web-"));
	clean.defer(() => rm(out, { recursive: true, force: true }));
	const assets = await buildWebApp(out);
	const room = await serveOwnerRoom({ home: runtime.layout.home, threadId, assets });
	clean.defer(() => room.close());
	const reused = await serveOwnerRoom({ home: runtime.layout.home, threadId, assets });
	clean.defer(() => reused.close());
	expect(reused.issueLink).toBeUndefined();

	const parsed = new URL(room.url);
	const origin = parsed.origin;
	const nonce = new URLSearchParams(parsed.hash.slice(1)).get("room") ?? "";
	const opened = await fetch(`${origin}/room/open`, {
		method: "POST",
		headers: { authorization: `Bearer ${nonce}`, origin },
	});
	expect(opened.status).toBe(200);
	const { session } = (await opened.json()) as { session: string };
	const fetchRoom = (path: string, init: RequestInit = {}) => {
		const reqHeaders = new Headers(init.headers);
		reqHeaders.set("authorization", `Bearer ${session}`);
		if ((init.method ?? "GET").toUpperCase() === "POST" && !reqHeaders.has("origin")) {
			reqHeaders.set("origin", origin);
		}
		return fetch(`${origin}${path}`, { ...init, headers: reqHeaders });
	};

	const nullParamsReqId = Effect.runSync(mintUuidv7);
	const firstNull = await fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: nullParamsReqId,
			method: "thread.fork",
			params: null,
		}),
	});
	const firstNullBody = (await firstNull.json()) as { code?: string };
	expect(firstNullBody.code).not.toBe("idempotency_conflict");
	const replayEmpty = await fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: nullParamsReqId,
			method: "thread.fork",
			params: {},
		}),
	});
	expect(replayEmpty.status).toBe(firstNull.status);
	expect(await replayEmpty.json()).toEqual(firstNullBody);

	const openRes = await fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: Effect.runSync(mintUuidv7),
			method: "terminal.open",
			params: { threadId, cols: 80, rows: 24 },
		}),
	});
	expect(openRes.status).toBe(200);
	const terminalId = ((await openRes.json()) as { result: { terminalId: string } }).result
		.terminalId;

	const writeRes = await fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: Effect.runSync(mintUuidv7),
			method: "terminal.write",
			params: { terminalId, data: "printf '\\360\\237\\232\\200_UTF8_OK\\n'\n" },
		}),
	});
	expect(writeRes.status).toBe(200);

	let after = 0;
	let collected = "";
	const rawDecoded = new TextDecoder("utf-8", { fatal: false });
	let collectedBase64 = "";
	const deadline = Date.now() + 10_000;
	while (!collected.includes("🚀_UTF8_OK") && Date.now() < deadline) {
		const res = await fetchRoom(`/room/terminal?id=${terminalId}&after=${after}`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			seq: number;
			chunks: string[];
			chunksBase64?: string[];
		};
		for (const chunk of body.chunks) {
			expect(chunk).not.toContain(`"channel":"terminal:${terminalId}"`);
			expect(chunk).not.toContain("\uFFFD");
		}
		expect(Array.isArray(body.chunksBase64)).toBe(true);
		for (const b64 of body.chunksBase64 ?? []) {
			collectedBase64 += rawDecoded.decode(Buffer.from(b64, "base64"), { stream: true });
		}
		after = body.seq;
		collected += body.chunks.join("");
	}
	collectedBase64 += rawDecoded.decode();
	expect(collected).toContain("🚀_UTF8_OK");
	expect(collectedBase64).toContain("🚀_UTF8_OK");
	expect(collectedBase64).not.toContain("\uFFFD");
}, 60_000);

test("Plan 031: roomSupervisor serializes concurrent acquire, recovers from prior rejections, and avoids leaking servers in open() without issueLink", async () => {
	await using clean = new AsyncDisposableStack();
	const runtime = await startTestDaemon(clean);
	const owner = await connectRawSsp(
		clean,
		runtime.layout.ownerSock,
		runtime.discovery.ownerToken ?? "",
	);
	const threadId = Effect.runSync(mintPrefixedId("thr_"));
	expect((await owner.call("thread.create", { threadId, title: "Supervisor Race" })).ok).toBe(true);

	const recoveryHome = await mkdtemp(join(tmpdir(), "hh-supervisor-recover-"));
	clean.defer(() => rm(recoveryHome, { recursive: true, force: true }));
	await chmod(recoveryHome, 0o700);
	const recoverySupervisor = roomSupervisor(recoveryHome);
	clean.defer(() => recoverySupervisor.close());
	await recoverySupervisor.reconcile([{ thread: threadId, binding: "b_cold" }]);
	expect(await recoverySupervisor.origins()).toEqual([]);
	const daemonJson = await readFile(join(runtime.layout.home, "daemon.json"), "utf8");
	await writeFile(join(recoveryHome, "daemon.json"), daemonJson);
	await chmod(join(recoveryHome, "daemon.json"), 0o600);
	const recoveredUrl = await recoverySupervisor.open(threadId, "b_warm", "web", false);
	expect(await recoverySupervisor.hasOrigin(threadId, new URL(recoveredUrl).origin)).toBe(true);
	await recoverySupervisor.close();

	const out = await mkdtemp(join(tmpdir(), "hh-supervisor-ext-"));
	clean.defer(() => rm(out, { recursive: true, force: true }));
	const externalRoom = await serveOwnerRoom({
		home: runtime.layout.home,
		threadId,
		assets: await buildWebApp(out),
	});
	const externalOrigin = new URL(externalRoom.url).origin;

	const supervisor = roomSupervisor(runtime.layout.home);
	let supervisorClosed = false;
	clean.defer(async () => {
		if (!supervisorClosed) await supervisor.close();
	});

	const firstLink = await supervisor.open(threadId, "b_ext", "web", false);
	expect(new URL(firstLink).origin).toBe(externalOrigin);
	const secondLink = await supervisor.open(threadId, "b_ext", "web", false);
	expect(new URL(secondLink).origin).toBe(externalOrigin);
	expect(secondLink).not.toBe(firstLink);

	externalRoom.close();

	const reboundLink = await supervisor.open(threadId, "b_ext", "web", false);
	const reboundOrigin = new URL(reboundLink).origin;
	const reboundNonce = new URLSearchParams(new URL(reboundLink).hash.slice(1)).get("room") ?? "";
	expect(await supervisor.hasOrigin(threadId, reboundOrigin)).toBe(true);

	await Promise.all([
		supervisor.reconcile([{ thread: threadId, binding: "b_next_1" }]),
		supervisor.reconcile([{ thread: threadId, binding: "b_next_2" }]),
	]);
	const originsAfter = await supervisor.origins();
	expect(originsAfter).toHaveLength(1);
	const [firstOrigin] = originsAfter;
	if (!firstOrigin) throw new Error("Expected active supervisor origin");
	expect(firstOrigin.thread).toBe(threadId);
	const activeOrigin = firstOrigin.origin;
	const staleOpen = await fetch(`${activeOrigin}/room/open`, {
		method: "POST",
		headers: { authorization: `Bearer ${reboundNonce}`, origin: activeOrigin },
	});
	expect(staleOpen.status).toBe(403);

	await supervisor.close();
	supervisorClosed = true;
	await expect(fetch(`${activeOrigin}/room/open`, { method: "POST" })).rejects.toThrow();
}, 60_000);

test("Plan 037: /room/terminal streams split UTF-8 over persistent SSE, handles disconnect/close, and coalesces JSON fallback", async () => {
	await using clean = new AsyncDisposableStack();
	const runtime = await startTestDaemon(clean);
	const owner = await connectRawSsp(
		clean,
		runtime.layout.ownerSock,
		runtime.discovery.ownerToken ?? "",
	);
	const threadId = Effect.runSync(mintPrefixedId("thr_"));
	expect((await owner.call("thread.create", { threadId, title: "Terminal SSE" })).ok).toBe(true);

	const out = await mkdtemp(join(tmpdir(), "hh-room-sse-web-"));
	clean.defer(() => rm(out, { recursive: true, force: true }));
	const room = await serveOwnerRoom({
		home: runtime.layout.home,
		threadId,
		assets: await buildWebApp(out),
	});
	clean.defer(() => room.close());
	const parsed = new URL(room.url);
	const origin = parsed.origin;
	const nonce = new URLSearchParams(parsed.hash.slice(1)).get("room") ?? "";
	const opened = await fetch(`${origin}/room/open`, {
		method: "POST",
		headers: { authorization: `Bearer ${nonce}`, origin },
	});
	expect(opened.status).toBe(200);
	const { session } = (await opened.json()) as { session: string };
	const fetchRoom = (path: string, init: RequestInit = {}) => {
		const reqHeaders = new Headers(init.headers);
		reqHeaders.set("authorization", `Bearer ${session}`);
		if ((init.method ?? "GET").toUpperCase() === "POST" && !reqHeaders.has("origin")) {
			reqHeaders.set("origin", origin);
		}
		return fetch(`${origin}${path}`, { ...init, headers: reqHeaders });
	};

	const open1 = await fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: Effect.runSync(mintUuidv7),
			method: "terminal.open",
			params: { threadId, cols: 80, rows: 24 },
		}),
	});
	expect(open1.status).toBe(200);
	const term1 = ((await open1.json()) as { result: { terminalId: string } }).result.terminalId;

	const sseRes = await fetchRoom(`/room/terminal?id=${term1}&after=0`, {
		headers: { accept: "text/event-stream" },
	});
	expect(sseRes.status).toBe(200);
	expect(sseRes.headers.get("content-type") ?? "").toContain("text/event-stream");
	expect(sseRes.body).not.toBeNull();

	const write1 = await fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: Effect.runSync(mintUuidv7),
			method: "terminal.write",
			params: {
				terminalId: term1,
				data: "printf '\\360\\237\\232\\200_SSE_A\\n'; printf 'SSE_B\\n'\n",
			},
		}),
	});
	expect(write1.status).toBe(200);

	const sseBody = sseRes.body;
	if (!sseBody) throw new Error("Expected SSE body");
	const reader = sseBody.getReader();
	const sseTextDecoder = new TextDecoder("utf-8", { fatal: false });
	const ptyDecoder = new TextDecoder("utf-8", { fatal: false });
	let sseBuffer = "";
	let decodedOutput = "";
	let sawClosed = false;
	let closeSent = false;
	const deadline = Date.now() + 10_000;
	while (!sawClosed && Date.now() < deadline) {
		const { done, value } = await reader.read();
		if (done) break;
		sseBuffer += sseTextDecoder.decode(value, { stream: true });
		for (;;) {
			const match = /\r?\n\r?\n/u.exec(sseBuffer);
			if (!match) break;
			const frame = sseBuffer.slice(0, match.index);
			sseBuffer = sseBuffer.slice(match.index + match[0].length);
			let eventName = "message";
			const dataLines: string[] = [];
			for (const line of frame.split(/\r?\n/u)) {
				if (line.length === 0 || line.startsWith(":")) continue;
				const colon = line.indexOf(":");
				const field = colon === -1 ? line : line.slice(0, colon);
				const val =
					colon === -1
						? ""
						: line[colon + 1] === " "
							? line.slice(colon + 2)
							: line.slice(colon + 1);
				if (field === "event") eventName = val;
				else if (field === "data") dataLines.push(val);
			}
			if (eventName === "closed") {
				sawClosed = true;
				break;
			}
			if (dataLines.length > 0) {
				const payload = JSON.parse(dataLines.join("\n")) as {
					seq: number;
					chunksBase64?: string[];
				};
				for (const b64 of payload.chunksBase64 ?? []) {
					decodedOutput += ptyDecoder.decode(Buffer.from(b64, "base64"), { stream: true });
				}
				if (!closeSent && decodedOutput.includes("🚀_SSE_A") && decodedOutput.includes("SSE_B")) {
					closeSent = true;
					const closeRes = await fetchRoom("/room/mutate", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							requestId: Effect.runSync(mintUuidv7),
							method: "terminal.close",
							params: { terminalId: term1 },
						}),
					});
					expect(closeRes.status).toBe(200);
				}
			}
		}
	}
	await reader.cancel().catch(() => undefined);
	decodedOutput += ptyDecoder.decode();
	expect(decodedOutput).toContain("🚀_SSE_A");
	expect(decodedOutput).toContain("SSE_B");
	expect(decodedOutput).not.toContain("\uFFFD");
	expect(sawClosed).toBe(true);

	const open2 = await fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: Effect.runSync(mintUuidv7),
			method: "terminal.open",
			params: { threadId, cols: 80, rows: 24 },
		}),
	});
	expect(open2.status).toBe(200);
	const term2 = ((await open2.json()) as { result: { terminalId: string } }).result.terminalId;
	const abortCtrl = new AbortController();
	const abortedSse = await fetchRoom(`/room/terminal?id=${term2}&after=0`, {
		headers: { accept: "text/event-stream" },
		signal: abortCtrl.signal,
	});
	expect(abortedSse.status).toBe(200);
	abortCtrl.abort();
	await abortedSse.body?.cancel().catch(() => undefined);

	const write2 = await fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: Effect.runSync(mintUuidv7),
			method: "terminal.write",
			params: { terminalId: term2, data: "printf 'JSON_FALLBACK_OK\\n'\n" },
		}),
	});
	expect(write2.status).toBe(200);
	let jsonCollected = "";
	let afterJson = 0;
	const jsonDeadline = Date.now() + 10_000;
	while (!jsonCollected.includes("JSON_FALLBACK_OK") && Date.now() < jsonDeadline) {
		const jsonRes = await fetchRoom(`/room/terminal?id=${term2}&after=${afterJson}`);
		expect(jsonRes.status).toBe(200);
		expect(jsonRes.headers.get("content-type") ?? "").toContain("application/json");
		const jsonBody = (await jsonRes.json()) as {
			seq: number;
			chunks: string[];
			timedOut: boolean;
		};
		afterJson = jsonBody.seq;
		jsonCollected += jsonBody.chunks.join("");
	}
	expect(jsonCollected).toContain("JSON_FALLBACK_OK");

	const open3 = await fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: Effect.runSync(mintUuidv7),
			method: "terminal.open",
			params: { threadId, cols: 80, rows: 24 },
		}),
	});
	expect(open3.status).toBe(200);
	const term3 = ((await open3.json()) as { result: { terminalId: string } }).result.terminalId;

	const exitSseRes = await fetchRoom(`/room/terminal?id=${term3}&after=0`, {
		headers: { accept: "text/event-stream" },
	});
	expect(exitSseRes.status).toBe(200);
	const exitSseBody = exitSseRes.body;
	if (!exitSseBody) throw new Error("Expected SSE body for natural exit check");
	const exitReader = exitSseBody.getReader();
	const exitSseDecoder = new TextDecoder("utf-8", { fatal: false });
	const exitPtyDecoder = new TextDecoder("utf-8", { fatal: false });

	const write3 = await fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: Effect.runSync(mintUuidv7),
			method: "terminal.write",
			params: {
				terminalId: term3,
				data: "printf '\\360\\237'; sleep 0.05; printf '\\232\\200_NATURAL_EXIT_OK\\n'; exit\n",
			},
		}),
	});
	expect(write3.status).toBe(200);

	let exitBuffer = "";
	let exitDecoded = "";
	let sawNaturalClosed = false;
	let markerSeenAt: number | undefined;
	let closedAt: number | undefined;
	const exitDeadline = Date.now() + 5_000;
	while (!sawNaturalClosed && Date.now() < exitDeadline) {
		const remainingMs = Math.max(1, exitDeadline - Date.now());
		const readOutcome = await Promise.race([
			exitReader.read().then((chunk) => ({ timedOut: false as const, chunk })),
			Bun.sleep(remainingMs).then(() => ({ timedOut: true as const })),
		]);
		if (readOutcome.timedOut) break;
		const { done, value } = readOutcome.chunk;
		if (done) break;
		exitBuffer += exitSseDecoder.decode(value, { stream: true });
		for (;;) {
			const match = /\r?\n\r?\n/u.exec(exitBuffer);
			if (!match) break;
			const frame = exitBuffer.slice(0, match.index);
			exitBuffer = exitBuffer.slice(match.index + match[0].length);
			let eventName = "message";
			const dataLines: string[] = [];
			for (const line of frame.split(/\r?\n/u)) {
				if (line.length === 0 || line.startsWith(":")) continue;
				const colon = line.indexOf(":");
				const field = colon === -1 ? line : line.slice(0, colon);
				const val =
					colon === -1
						? ""
						: line[colon + 1] === " "
							? line.slice(colon + 2)
							: line.slice(colon + 1);
				if (field === "event") eventName = val;
				else if (field === "data") dataLines.push(val);
			}
			if (eventName === "closed") {
				closedAt = Date.now();
				sawNaturalClosed = true;
				break;
			}
			if (dataLines.length > 0) {
				const payload = JSON.parse(dataLines.join("\n")) as {
					seq: number;
					chunksBase64?: string[];
				};
				for (const b64 of payload.chunksBase64 ?? []) {
					exitDecoded += exitPtyDecoder.decode(Buffer.from(b64, "base64"), { stream: true });
				}
				if (markerSeenAt === undefined && exitDecoded.includes("🚀_NATURAL_EXIT_OK")) {
					markerSeenAt = Date.now();
				}
			}
		}
	}
	await exitReader.cancel().catch(() => undefined);
	exitDecoded += exitPtyDecoder.decode();
	expect(exitDecoded).toContain("🚀_NATURAL_EXIT_OK");
	expect(exitDecoded).not.toContain("\uFFFD");
	expect(sawNaturalClosed).toBe(true);
	expect(markerSeenAt).toBeDefined();
	expect(closedAt).toBeDefined();
	expect((closedAt ?? 0) - (markerSeenAt ?? 0)).toBeLessThan(1000);
}, 60_000);

test("P3 perf polish: hashed /assets/* return Cache-Control immutable while unhashed assets, fonts, SW, and HTML stay non-immutable", async () => {
	await using clean = new AsyncDisposableStack();
	const runtime = await startTestDaemon(clean);
	const owner = await connectRawSsp(
		clean,
		runtime.layout.ownerSock,
		runtime.discovery.ownerToken ?? "",
	);
	const threadId = Effect.runSync(mintPrefixedId("thr_"));
	expect((await owner.call("thread.create", { threadId, title: "Cache Headers Room" })).ok).toBe(
		true,
	);

	const out = await mkdtemp(join(tmpdir(), "hh-room-cache-web-"));
	clean.defer(() => rm(out, { recursive: true, force: true }));
	const assets = await buildWebApp(out);
	const room = await serveOwnerRoom({ home: runtime.layout.home, threadId, assets });
	clean.defer(() => room.close());

	const origin = new URL(room.url).origin;
	const hashedJs = assets.outputFiles.find((file) =>
		/^assets\/[^/]+-[a-z0-9]{8,}\.js$/u.test(file),
	);
	expect(hashedJs).toBeDefined();
	if (hashedJs) {
		const res = await fetch(`${origin}/${hashedJs}`);
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("referrer-policy")).toBe("no-referrer");
	}

	const fontFile = assets.outputFiles.find((file) => file.startsWith("assets/fonts/"));
	for (const unhashedPath of [
		"/assets/main.js",
		"/assets/globals.css",
		"/assets/owner-room-worker.js",
		...(fontFile ? [`/${fontFile}`] : []),
	]) {
		const res = await fetch(`${origin}${unhashedPath}`);
		expect(res.status).toBe(200);
		const cc = res.headers.get("cache-control") ?? "";
		expect(cc).not.toContain("immutable");
		expect(cc).toBe("no-cache");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("referrer-policy")).toBe("no-referrer");
	}

	for (const noStorePath of ["/room-worker.js", `/t/${threadId}`]) {
		const res = await fetch(`${origin}${noStorePath}`);
		expect(res.status).toBe(200);
		const cc = res.headers.get("cache-control") ?? "";
		expect(cc).toBe("no-store");
		expect(cc).not.toContain("immutable");
	}
}, 60_000);
