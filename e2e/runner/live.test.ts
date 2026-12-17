import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { makeSspSession, TransportError } from "@hudson/client";
import { dialUnixSsp } from "@hudson/platform/ssp-unix";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR, sspSessionDefaults } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD = "The Nile is the longest river";
const TAIL = " in Africa.";

const held = (release: Promise<void>) => {
	const encoder = new TextEncoder();
	const frame = (event: Record<string, unknown>) =>
		encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
	const response = { id: "resp_live", model: "gpt-5.2-codex" };
	return new Response(
		new ReadableStream({
			async start(controller) {
				controller.enqueue(frame({ type: "response.created", response }));
				controller.enqueue(
					frame({ type: "response.output_text.delta", output_index: 0, delta: HEAD }),
				);
				await release;
				controller.enqueue(
					frame({ type: "response.output_text.delta", output_index: 0, delta: TAIL }),
				);
				controller.enqueue(
					frame({
						type: "response.completed",
						response: {
							...response,
							output: [{ type: "message", content: [{ type: "output_text", text: HEAD + TAIL }] }],
							usage: {
								input_tokens: 100,
								output_tokens: 8,
								total_tokens: 108,
								input_tokens_details: { cached_tokens: 0 },
							},
						},
					}),
				);
				controller.close();
			},
		}),
		{ headers: { "Content-Type": "text/event-stream" } },
	);
};

const decodeBody = (body: unknown): Record<string, unknown> | undefined => {
	const value =
		body instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(body)) : (body as unknown);
	return typeof value === "object" && value !== null
		? (value as Record<string, unknown>)
		: undefined;
};

test("partial assistant text reaches an SSP subscriber before the answer commits", async () => {
	const release = Promise.withResolvers<void>();
	const { endpoint } = startResponses((request) => {
		const raw = JSON.stringify(request);
		if (raw.includes("Give this conversation a title")) return JSON.stringify({ title: "Rivers" });
		return held(release.promise);
	});
	const host = await startHost(endpoint.url.origin);
	const scope = Effect.runSync(Scope.make());
	try {
		const threadId = "thr_01J9MANT000000000000000601";
		await host.call("thread.create", { threadId, title: "Rivers", inferenceProfileId: PROFILE });
		const session = await Effect.runPromise(
			makeSspSession({
				hostId: host.hostId,
				candidates: Effect.succeed([{ carrier: "unix", address: host.home, hostId: host.hostId }]),
				dial: dialUnixSsp(() =>
					Effect.tryPromise({
						try: async () => {
							const discovery = JSON.parse(await readFile(join(host.home, "daemon.json"), "utf8"));
							return { path: discovery.ownerSock, token: discovery.ownerToken };
						},
						catch: () =>
							new TransportError({ code: "dial_failed", message: "No daemon", retryable: true }),
					}),
				),
			}).pipe(Scope.provide(scope)),
		);
		const live: Record<string, unknown>[] = [];
		const revisions: Record<string, unknown>[] = [];
		const follow = (channel: string, into: Record<string, unknown>[]) =>
			Effect.runFork(
				session.subscribe(channel).pipe(
					Stream.runForEach((frame) =>
						Effect.sync(() => {
							const body = decodeBody(frame.body);
							if (body) into.push(body);
						}),
					),
				),
			);
		const fibers = [
			follow(`conversation:${threadId}:1`, live),
			follow(`thread:${threadId}`, revisions),
		];
		const entries = async () =>
			(
				(await host.call("thread.entries", {
					thread: threadId,
					conversation: "active",
					bodies: "full",
				})) as { entries: { id: number; kind: string; payload: { text?: string } }[] }
			).entries;

		await host.call("thread.submit", { threadId, text: "Which river is longest?" });
		const partial = await until(
			async () =>
				live.find((body) => body.streaming === true && body.partialText === HEAD) ?? undefined,
			30000,
		);
		expect(partial.kind).toBe("live");
		expect((await entries()).some((entry) => entry.kind === "assistant")).toBe(false);

		release.resolve();
		const answer = await until(async () => {
			const list = await entries();
			return list.find((entry) => entry.kind === "assistant" && entry.payload.text === HEAD + TAIL);
		}, 30000);
		await until(
			async () =>
				revisions.some(
					(body) =>
						body.kind === "runner.update" &&
						Number((body.cursor as { head?: number } | undefined)?.head) >= answer.id,
				) || undefined,
			15000,
		);
		await Promise.all(fibers.map((fiber) => Effect.runPromise(Fiber.interrupt(fiber))));
	} finally {
		release.resolve();
		await Effect.runPromise(Scope.close(scope, Exit.void));
		await host.stop();
		endpoint.stop(true);
	}
}, 90000);

const CHUNK = 750;
const CHUNKS = 160;
const LONG_ANSWER = Array.from({ length: CHUNKS }, (_, index) =>
	`Section ${String(index).padStart(2, "0")} `.padEnd(CHUNK, "~"),
).join("");

const paced = (seen: readonly PromiseWithResolvers<void>[]) => {
	const encoder = new TextEncoder();
	const frame = (event: Record<string, unknown>) =>
		encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
	const response = { id: "resp_long", model: "gpt-5.2-codex" };
	return new Response(
		new ReadableStream({
			async start(controller) {
				controller.enqueue(frame({ type: "response.created", response }));
				for (let offset = 0; offset < LONG_ANSWER.length; offset += CHUNK) {
					controller.enqueue(
						frame({
							type: "response.output_text.delta",
							output_index: 0,
							delta: LONG_ANSWER.slice(offset, offset + CHUNK),
						}),
					);
					await seen[offset / CHUNK]?.promise;
				}
				controller.enqueue(
					frame({
						type: "response.completed",
						response: {
							...response,
							output: [{ type: "message", content: [{ type: "output_text", text: LONG_ANSWER }] }],
							usage: {
								input_tokens: 100,
								output_tokens: 9000,
								total_tokens: 9100,
								input_tokens_details: { cached_tokens: 0 },
							},
						},
					}),
				);
				controller.close();
			},
		}),
		{ headers: { "Content-Type": "text/event-stream" } },
	);
};

const stalledSubscriber = (path: string, token: string) => {
	const socket = connect(path);
	const decoder = new FrameDecoder();
	const frames: { header: Record<string, unknown>; bytes: number }[] = [];
	const ready = Promise.withResolvers<void>();
	socket.on("connect", () =>
		socket.write(
			encodeFramedEnvelope({
				t: "hello",
				protocol: SSP_PROTOCOL_MAJOR,
				minor: SSP_PROTOCOL_MINOR,
				role: "client",
				auth: token,
				features: [],
				compression: [],
				calls: 4,
				limits: sspSessionDefaults.limits,
				time: Date.now(),
			}),
		),
	);
	socket.on("data", (chunk) =>
		decoder.push(Uint8Array.from(chunk), (raw) => {
			const envelope = decodeEnvelope(raw);
			if (envelope.header.t === "hello.ack") ready.resolve();
			else frames.push({ header: envelope.header, bytes: envelope.body.byteLength });
		}),
	);
	return {
		frames,
		ready: ready.promise,
		subscribe: (sid: number, channel: string, from?: unknown) =>
			socket.write(
				encodeFramedEnvelope({ t: "sub", sid, channel, ...(from !== undefined ? { from } : {}) }),
			),
		close: () => socket.destroy(),
	};
};

test("a stalled SSP subscriber is cut off with its cursor while a healthy peer streams on, then resynchronises from a reset", async () => {
	const seen = Array.from({ length: CHUNKS }, () => Promise.withResolvers<void>());
	const { endpoint } = startResponses((request) => {
		const raw = JSON.stringify(request);
		if (raw.includes("Give this conversation a title"))
			return JSON.stringify({ title: "Sections" });
		return paced(seen);
	});
	const host = await startHost(endpoint.url.origin);
	const scope = Effect.runSync(Scope.make());
	const discovery = JSON.parse(await readFile(join(host.home, "daemon.json"), "utf8")) as {
		ownerSock: string;
		ownerToken: string;
	};
	const stalled = stalledSubscriber(discovery.ownerSock, discovery.ownerToken);
	try {
		const threadId = "thr_01J9MANT000000000000000602";
		const channel = `conversation:${threadId}:1`;
		await host.call("thread.create", { threadId, title: "Sections", inferenceProfileId: PROFILE });
		const session = await Effect.runPromise(
			makeSspSession({
				hostId: host.hostId,
				candidates: Effect.succeed([{ carrier: "unix", address: host.home, hostId: host.hostId }]),
				dial: dialUnixSsp(() =>
					Effect.succeed({ path: discovery.ownerSock, token: discovery.ownerToken }),
				),
			}).pipe(Scope.provide(scope)),
		);
		const healthy: Record<string, unknown>[] = [];
		const fiber = Effect.runFork(
			session.subscribe(channel).pipe(
				Stream.runForEach((frame) =>
					Effect.sync(() => {
						const body = decodeBody(frame.body);
						if (body) healthy.push(body);
						if (body?.kind === "live" && typeof body.partialText === "string") {
							seen[body.partialText.length / CHUNK - 1]?.resolve();
						}
					}),
				),
			),
		);
		await stalled.ready;
		stalled.subscribe(1, channel);
		await until(async () => (stalled.frames.some((f) => f.header.t === "snap") ? true : undefined));

		await host.call("thread.submit", { threadId, text: "Write every section." });
		const ended = await until(
			async () => stalled.frames.find((f) => f.header.t === "end" && f.header.sid === 1),
			30000,
		);
		expect(ended.header.reason).toBe("slow_peer_backpressure");
		const stalledUpdates = stalled.frames.filter((f) => f.header.t === "upd" && f.header.sid === 1);
		expect(stalledUpdates.length).toBeLessThanOrEqual(2);
		const lastCursor =
			stalledUpdates.at(-1)?.header.cursor ??
			stalled.frames.find((f) => f.header.t === "snap")?.header.cursor;

		type Entry = { id: number; kind: string; payload: { text?: string } };
		const allEntries = async () => {
			const entries: Entry[] = [];
			let before: number | undefined;
			for (;;) {
				const page = (await host.call("thread.entries", {
					thread: threadId,
					conversation: "active",
					bodies: "full",
					...(before !== undefined ? { before } : {}),
				})) as { entries: Entry[]; more: boolean; before?: number };
				entries.unshift(...page.entries);
				if (!page.more || page.before === undefined) return entries;
				before = page.before;
			}
		};
		const answer = await until(async () => {
			const entries = await allEntries();
			return entries.find(
				(entry) => entry.kind === "assistant" && entry.payload.text === LONG_ANSWER,
			);
		}, 60000);
		const healthyLive = healthy.filter((body) => body.kind === "live");
		expect(healthyLive.length).toBeGreaterThan(stalledUpdates.length + 4);
		const delivered = new Set(healthyLive.map((body) => body.partialText));
		for (let i = 1; i <= CHUNKS; i++)
			expect(delivered.has(LONG_ANSWER.slice(0, CHUNK * i))).toBe(true);
		expect(
			healthyLive.some((body) => String(body.partialText ?? "").length >= CHUNK * (CHUNKS - 4)),
		).toBe(true);

		stalled.subscribe(2, channel, lastCursor);
		const resync = await until(async () =>
			stalled.frames.find((f) => f.header.t === "snap" && f.header.sid === 2),
		);
		expect(resync.header.mode).toBe("reset");
		expect(resync.header.reason).toBe("cursor_evicted");
		const resyncCursor = resync.header.cursor as { seq: number };
		expect(resyncCursor.seq).toBeGreaterThan((lastCursor as { seq: number }).seq);
		expect((await allEntries()).some((entry) => entry.id === answer.id)).toBe(true);
		await Effect.runPromise(Fiber.interrupt(fiber));
	} finally {
		for (const chunk of seen) chunk.resolve();
		stalled.close();
		await Effect.runPromise(Scope.close(scope, Exit.void));
		await host.stop();
		endpoint.stop(true);
	}
}, 120000);
