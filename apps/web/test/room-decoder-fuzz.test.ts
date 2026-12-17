import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { type SspMethodName, sspMethodTable, sspSessionDefaults } from "@hudson/protocol/ssp";
import { mintPrefixedId } from "@hudson/shared/identity";
import { serveOwnerRoom } from "@hudson/web/owner-room";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as fc from "fast-check";
import { buildWebApp } from "../src/index.ts";

async function startLoopbackSspPeer(
	clean: AsyncDisposableStack,
	home: string,
	hostId: string,
	principalId: string,
	threadId: string,
	ownerToken: string,
): Promise<void> {
	const ownerSock = join(home, "owner.sock");
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		const decoder = new FrameDecoder(sspSessionDefaults.limits.message);
		const sendHeader = (header: Readonly<Record<string, unknown>>) => {
			if (!socket.destroyed) {
				socket.write(encodeFramedEnvelope(header));
			}
		};
		socket.on("data", (chunk) => {
			try {
				decoder.push(Uint8Array.from(chunk), (raw) => {
					const { header } = decodeEnvelope(raw);
					switch (header.t) {
						case "hello": {
							if (header.auth !== ownerToken) {
								sendHeader({ t: "bye", reason: "unauthorized" });
								socket.destroy();
								return;
							}
							sendHeader({
								t: "hello.ack",
								features: [],
								calls: sspSessionDefaults.calls,
							});
							return;
						}
						case "ping": {
							sendHeader({ t: "pong", n: Number(header.n ?? 0) });
							return;
						}
						case "sub": {
							sendHeader({
								t: "snap",
								sid: Number(header.sid ?? 0),
								mode: "reset",
								cursor: { seq: 0 },
							});
							return;
						}
						case "call": {
							const id = Number(header.id ?? 0);
							const method = typeof header.method === "string" ? header.method : "";
							if (method === "host.identity") {
								sendHeader({ t: "res", id, ok: true, result: { hostId, principalId } });
								return;
							}
							if (method === "thread.get") {
								sendHeader({
									t: "res",
									id,
									ok: true,
									result: {
										thread: {
											thread_id: threadId,
											title: "Fuzz Room",
											account_id: null,
											project_id: null,
											host_id: hostId,
											role: "thread",
											placement_state: "here",
											placement_epoch: 1,
										},
									},
								});
								return;
							}
							if (method === "thread.list") {
								sendHeader({ t: "res", id, ok: true, result: { threads: [] } });
								return;
							}
							if (!Object.hasOwn(sspMethodTable, method)) {
								sendHeader({
									t: "res",
									id,
									ok: false,
									error: { code: "not_found", message: "Unknown SSP method" },
								});
								return;
							}
							const spec = sspMethodTable[method as SspMethodName];
							const parsed = Schema.decodeUnknownOption(spec.params as Schema.Decoder<unknown>)(
								header.params ?? {},
							);
							if (Option.isNone(parsed)) {
								sendHeader({
									t: "res",
									id,
									ok: false,
									error: { code: "invalid_params", message: "Invalid SSP parameters" },
								});
								return;
							}
							sendHeader({ t: "res", id, ok: true, result: { ok: true } });
							return;
						}
					}
				});
			} catch {
				socket.destroy();
			}
		});
	});
	await new Promise<void>((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(ownerSock, () => resolveListen());
	});
	await chmod(ownerSock, 0o600);
	clean.defer(async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
	});
	await writeFile(join(home, "daemon.json"), JSON.stringify({ ownerSock, ownerToken, hostId }), {
		mode: 0o600,
	});
}

test("GAP-040: fast-check fuzzes /room/mutate and /room/push with malformed, nested, __proto__, and oversized payloads cleanly returning 4xx", async () => {
	await using clean = new AsyncDisposableStack();
	const home = await mkdtemp(join(tmpdir(), "hh-room-fuzz-home-"));
	clean.defer(() => rm(home, { recursive: true, force: true }));
	await chmod(home, 0o700);
	const assetsDir = await mkdtemp(join(tmpdir(), "hh-room-fuzz-assets-"));
	clean.defer(() => rm(assetsDir, { recursive: true, force: true }));
	const assets = await buildWebApp(assetsDir);

	const hostId = Effect.runSync(mintPrefixedId("host_"));
	const principalId = Effect.runSync(mintPrefixedId("p_"));
	const threadId = Effect.runSync(mintPrefixedId("thr_"));
	const ownerToken = "fuzz-owner-token-0123456789abcdef";

	await startLoopbackSspPeer(clean, home, hostId, principalId, threadId, ownerToken);

	const room = await serveOwnerRoom({ home, threadId, assets });
	clean.defer(() => room.close());

	const parsed = new URL(room.url);
	const origin = parsed.origin;
	const nonce = new URLSearchParams(parsed.hash.slice(1)).get("room") ?? "";
	const openResp = await fetch(`${origin}/room/open`, {
		method: "POST",
		headers: { authorization: `Bearer ${nonce}`, origin },
	});
	expect(openResp.status).toBe(200);
	const { session } = (await openResp.json()) as { session: string };

	const postRaw = (path: string, body: string, contentType = "application/json") =>
		fetch(`${origin}${path}`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${session}`,
				origin,
				"content-type": contentType,
			},
			body,
		});

	const mutationMethods = (Object.keys(sspMethodTable) as SspMethodName[]).filter(
		(name) => sspMethodTable[name].mutation,
	);
	const readOnlyMethods = (Object.keys(sspMethodTable) as SspMethodName[]).filter(
		(name) => !sspMethodTable[name].mutation,
	);

	const deepNestedArb: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
		node: fc.oneof(
			{ depthSize: "small", withCrossShrink: true },
			fc.constant(null),
			fc.boolean(),
			fc.integer(),
			fc.double({ noNaN: true, noDefaultInfinity: true }),
			fc.string({ maxLength: 64 }),
			fc.array(tie("node"), { maxLength: 4 }),
			fc.dictionary(
				fc.oneof(
					fc.constant("__proto__"),
					fc.constant("constructor"),
					fc.constant("prototype"),
					fc.string({ minLength: 1, maxLength: 16 }),
				),
				tie("node"),
				{ maxKeys: 4 },
			),
		),
	})).node;

	const rawProtoPayloads = [
		'{"requestId":"r1","method":"__proto__","params":{}}',
		'{"requestId":"r2","method":"constructor","params":{"prototype":{"polluted":true}}}',
		'{"requestId":"r3","method":"toString","params":{}}',
		'{"requestId":"r4","method":"thread.fork","params":{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}}',
		'{"__proto__":{"polluted":true},"requestId":"r5","method":"thread.fork","params":{}}',
		'{"requestId":"r6","method":"thread.fork","params":{"nested":{"__proto__":{"polluted":true}}}}',
		"{not valid json",
		'{"requestId":"unterminated',
		"",
		"null",
		"[]",
		"123",
		'"just a string"',
		"true",
		"\u0000\u0001\u001f",
	];

	for (const raw of rawProtoPayloads) {
		const res = await postRaw("/room/mutate", raw);
		expect(res.status).toBeGreaterThanOrEqual(400);
		expect(res.status).toBeLessThan(500);
	}

	const oversizedMutate = JSON.stringify({
		requestId: "oversized-mutate",
		method: "thread.fork",
		params: { threadId, title: "x".repeat(70_000) },
	});
	const oversizedMutateRes = await postRaw("/room/mutate", oversizedMutate);
	expect(oversizedMutateRes.status).toBeGreaterThanOrEqual(400);
	expect(oversizedMutateRes.status).toBeLessThan(500);

	const strictMutationMethods = [
		"thread.fork",
		"thread.submit",
		"terminal.open",
		"terminal.write",
		"terminal.close",
		"push.subscribe",
	] as const;

	const mutateArb = fc.oneof(
		fc.string({ maxLength: 256 }),
		fc.jsonValue().map((value) => JSON.stringify(value)),
		fc
			.record({
				requestId: fc.oneof(
					fc.constant(""),
					fc.string({ minLength: 1, maxLength: 32 }),
					fc.string({ minLength: 257, maxLength: 300 }),
					fc.constant(123),
					fc.constant(null),
				),
				method: fc.oneof(
					fc.constant("__proto__"),
					fc.constant("constructor"),
					fc.constant("valueOf"),
					fc.constantFrom(...readOnlyMethods),
					fc.string({ maxLength: 32 }),
				),
				params: deepNestedArb,
			})
			.map((obj) => JSON.stringify(obj)),
		fc
			.tuple(
				fc.constantFrom(...strictMutationMethods),
				deepNestedArb,
				fc.string({ minLength: 1, maxLength: 40 }),
			)
			.map(
				([method, params, reqId]) =>
					`{"requestId":${JSON.stringify(reqId)},"method":${JSON.stringify(method)},"params":{"__proto__":{"polluted":true},"fuzz":${JSON.stringify(params)}}}`,
			),
	);

	await fc.assert(
		fc.asyncProperty(mutateArb, async (payload) => {
			const res = await postRaw("/room/mutate", payload);
			expect(res.status).toBeGreaterThanOrEqual(400);
			expect(res.status).toBeLessThan(500);
			await res.arrayBuffer();
		}),
		{ numRuns: 150 },
	);

	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom(...mutationMethods),
			deepNestedArb,
			fc.string({ minLength: 1, maxLength: 40 }),
			async (method, params, reqId) => {
				const res = await postRaw(
					"/room/mutate",
					`{"requestId":${JSON.stringify(reqId)},"method":${JSON.stringify(method)},"params":${JSON.stringify(params)}}`,
				);
				expect(res.status).toBeLessThan(500);
				await res.arrayBuffer();
			},
		),
		{ numRuns: 100 },
	);

	const pushProtoPayloads = [
		'{"__proto__":{"polluted":true}}',
		'{"endpoint":"https://push.example/1","keys":{"__proto__":{"polluted":true}}}',
		'{"endpoint":"javascript:alert(1)","keys":{"p256dh":"a","auth":"b"}}',
		'{"endpoint":"","keys":{"p256dh":"a","auth":"b"}}',
		"{bad-json",
		"",
		"null",
		"[]",
		"42",
	];

	for (const raw of pushProtoPayloads) {
		const res = await postRaw("/room/push", raw);
		expect(res.status).toBeGreaterThanOrEqual(400);
		expect(res.status).toBeLessThan(500);
	}

	const oversizedPush = JSON.stringify({
		endpoint: `https://push.example/${"a".repeat(70_000)}`,
		keys: { p256dh: "k", auth: "a" },
	});
	const oversizedPushRes = await postRaw("/room/push", oversizedPush);
	expect(oversizedPushRes.status).toBeGreaterThanOrEqual(400);
	expect(oversizedPushRes.status).toBeLessThan(500);

	const pushArb = fc.oneof(
		fc.string({ maxLength: 256 }),
		fc.jsonValue().map((value) => JSON.stringify(value)),
		fc
			.record({
				endpoint: fc.oneof(
					fc.constant(""),
					fc.constant("http://insecure.example/push"),
					fc.constant("not-a-url"),
					fc.constant(123),
					fc.constant(null),
					fc.string({ maxLength: 64 }),
				),
				keys: fc.oneof(
					fc.constant(null),
					fc.constant("bad"),
					fc.record({
						p256dh: fc.oneof(fc.constant(""), fc.constant(null), fc.string({ maxLength: 16 })),
						auth: fc.oneof(fc.constant(""), fc.constant(123), fc.string({ maxLength: 16 })),
					}),
				),
				extra: deepNestedArb,
			})
			.map((obj) => JSON.stringify(obj)),
		deepNestedArb.map(
			(fuzz) => `{"__proto__":{"polluted":true},"endpoint":123,"keys":${JSON.stringify(fuzz)}}`,
		),
	);

	await fc.assert(
		fc.asyncProperty(pushArb, async (payload) => {
			const res = await postRaw("/room/push", payload);
			expect(res.status).toBeGreaterThanOrEqual(400);
			expect(res.status).toBeLessThan(500);
			await res.arrayBuffer();
		}),
		{ numRuns: 150 },
	);

	expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	expect(Object.getPrototypeOf({})).toBe(Object.prototype);

	const infoRes = await fetch(`${origin}/room/info`, {
		headers: { authorization: `Bearer ${session}` },
	});
	expect(infoRes.status).toBe(200);
	expect((await infoRes.json()) as Record<string, unknown>).toMatchObject({ threadId });
}, 60_000);
