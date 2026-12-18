import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { followThreadEntries, makeSspSession, TransportError } from "@hudson/client";
import { dialUnixSsp } from "@hudson/platform/ssp-unix";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { startHost, until } from "../driver/host.ts";
import { startResponses } from "../fixtures/responses.ts";

const WORD_MS = 45;
const WORDS = Array.from({ length: 60 }, (_, index) => `word${index} `);

function writtenSlowly(): Response {
	const encoder = new TextEncoder();
	const response = { id: "resp_slow", model: "gpt-5.2-codex" };
	const events: Record<string, unknown>[] = [
		{ type: "response.created", response },
		...WORDS.map((delta) => ({ type: "response.output_text.delta", output_index: 0, delta })),
		{
			type: "response.completed",
			response: {
				...response,
				output: [{ type: "message", content: [{ type: "output_text", text: WORDS.join("") }] }],
				usage: { input_tokens: 1, output_tokens: 60, total_tokens: 61 },
			},
		},
	];
	return new Response(
		new ReadableStream<Uint8Array>({
			async pull(controller) {
				const event = events.shift();
				if (!event) return controller.close();
				controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
				await new Promise<void>((resolve) => setTimeout(resolve, WORD_MS));
			},
		}),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

test("a window that follows a reply as it is written reads the transcript for new entries, not for every word", async () => {
	await using clean = new AsyncDisposableStack();
	const model = startResponses((request) =>
		JSON.stringify(request.input).includes("Write slowly") ? writtenSlowly() : "Noted.",
	);
	clean.defer(() => model.endpoint.stop(true));
	const host = await startHost(model.endpoint.url.origin);
	clean.defer(() => host.stop());
	const thread = "thr_01J9MANT000000000000000940";
	await host.call("thread.create", {
		threadId: thread,
		title: "Follow",
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});
	const scope = Effect.runSync(Scope.make());
	clean.defer(() => Effect.runPromise(Scope.close(scope, Exit.void)));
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
	let reads = 0;
	const seen: unknown[] = [];
	const follower = Effect.runFork(
		followThreadEntries(
			{
				...session,
				read: (...args: Parameters<typeof session.read>) => {
					reads += 1;
					return session.read(...args);
				},
			} as typeof session,
			{ thread, after: 0 },
		).pipe(Stream.runForEach((batch) => Effect.sync(() => seen.push(...batch.entries)))),
	);
	clean.defer(() => Effect.runPromise(Fiber.interrupt(follower)));
	await host.call("thread.submit", { threadId: thread, text: "Write slowly" });
	await until(async () => (JSON.stringify(seen).includes("run_end") ? true : undefined), 40_000);
	expect(JSON.stringify(seen)).toContain("word59");
	expect(reads).toBeLessThan(20);
}, 60_000);
