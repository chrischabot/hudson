import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeOpenAIResponsesProvider } from "@hudson/inference/providers";
import { InferenceProfileId } from "@hudson/protocol/ids";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { startHost, until } from "../executive/driver/host.ts";
import { profileId } from "../executive/driver/mission.ts";
import { recordToolResults, startToolObservation } from "../executive/driver/tool-coverage.ts";

const cassette = (id: string, text: string, model = "gpt-5.2-codex") => [
	{ type: "response.created", response: { id, model } },
	{ type: "response.output_text.delta", output_index: 0, delta: text },
	{
		type: "response.completed",
		response: {
			id,
			model,
			output: [{ type: "message", content: [{ type: "output_text", text }] }],
			usage: {
				input_tokens: 100,
				output_tokens: 8,
				total_tokens: 108,
				input_tokens_details: { cached_tokens: 0 },
			},
		},
	},
];

test("a qualified profile runs consecutive turns over one Responses WebSocket with continuation and no steering", async () => {
	const frames: Record<string, unknown>[] = [];
	const upgrades: { path: string; authorization: string | null }[] = [];
	const httpRequests: Record<string, unknown>[] = [];
	const replies = ["The plan has three steps.", "Step two is the review."] as const;
	const server = Bun.serve<{ readonly id: number }>({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req, srv) {
			const url = new URL(req.url);
			if (req.headers.get("upgrade") === "websocket") {
				upgrades.push({
					path: url.pathname,
					authorization: req.headers.get("authorization"),
				});
				if (srv.upgrade(req, { data: { id: upgrades.length } })) return;
			}
			httpRequests.push(await req.json());
			const events = cassette(`resp_http_${httpRequests.length}`, "Using updated history.");
			return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
				headers: { "content-type": "text/event-stream" },
			});
		},
		websocket: {
			message(ws, message) {
				const frame = JSON.parse(String(message)) as Record<string, unknown>;
				frames.push(frame);
				if (frame.type !== "response.create") return;
				const turn = frames.filter((f) => f.type === "response.create").length;
				for (const event of cassette(`resp_ws_${turn}`, replies[turn - 1] ?? "Done."))
					ws.send(JSON.stringify(event));
			},
		},
	});
	try {
		const provider = makeOpenAIResponsesProvider({
			baseURL: server.url.origin,
			webSocket: {},
			capabilities: { webSocket: "yes" },
			getGrant: () =>
				Effect.succeed({
					accessToken: Redacted.make("local-executive-fixture"),
					profileId: Schema.decodeUnknownSync(InferenceProfileId)(profileId),
					tokenId: "fixture",
					expiresAtMs: Date.now() + 3600000,
					generation: 1,
					shortGrant: false,
				}),
		});
		const opening = [
			{ role: "developer" as const, content: "You are a careful planner." },
			{ role: "user" as const, content: "Outline the plan." },
		];
		const first = await Effect.runPromise(
			provider.complete({
				requestId: Bun.randomUUIDv7(),
				provider: "openai",
				model: "gpt-5.2-codex",
				sessionId: "ws-journey",
				purpose: "turn",
				messages: opening,
			}),
		);
		expect(first.text).toBe(replies[0]);
		expect(first.responseId).toBe("resp_ws_1");

		const second = await Effect.runPromise(
			provider.complete({
				requestId: Bun.randomUUIDv7(),
				provider: "openai",
				model: "gpt-5.2-codex",
				sessionId: "ws-journey",
				purpose: "turn",
				previousResponseId: first.responseId,
				messages: [
					...opening,
					{ role: "assistant" as const, content: replies[0] },
					{ role: "user" as const, content: "What is step two?" },
				],
			}),
		);
		expect(second.text).toBe(replies[1]);

		expect(httpRequests).toHaveLength(0);
		expect(upgrades).toHaveLength(1);
		expect(upgrades[0]?.path).toBe("/responses");
		expect(upgrades[0]?.authorization).toBe("Bearer local-executive-fixture");
		expect(frames.map((f) => f.type)).toEqual(["response.create", "response.create"]);
		expect(frames[0]).not.toHaveProperty("previous_response_id");
		expect(frames[0]).not.toHaveProperty("stream");
		expect(frames[1]?.previous_response_id).toBe("resp_ws_1");
		expect(JSON.stringify(frames[1]?.input)).toContain("What is step two?");
		expect(JSON.stringify(frames[1]?.input)).not.toContain("Outline the plan.");
		expect(JSON.stringify(frames[1]?.input)).not.toContain(replies[0]);
		for (const replacement of ["The review moved to step three.", undefined]) {
			const revised = await Effect.runPromise(
				provider.complete({
					requestId: Bun.randomUUIDv7(),
					provider: "openai",
					model: "gpt-5.2-codex",
					sessionId: "ws-journey",
					purpose: "turn",
					messages: [
						...opening,
						{ role: "assistant", content: replies[0] },
						{ role: "user", content: "What is step two?" },
						...(replacement ? [{ role: "assistant" as const, content: replacement }] : []),
						{ role: "user", content: "Use the revised plan." },
					],
				}),
			);
			expect(revised.text).toBe("Using updated history.");
			const frame = httpRequests.at(-1);
			expect(frame).not.toHaveProperty("previous_response_id");
			const history = JSON.stringify(frame?.input);
			expect(history).toContain("Outline the plan.");
			expect(history).toContain("Use the revised plan.");
			expect(history).not.toContain(replies[1]);
			if (replacement) expect(history).toContain(replacement);
		}
		expect(frames).toHaveLength(2);
		expect(httpRequests).toHaveLength(2);
	} finally {
		server.stop(true);
	}
});

for (const delivery of ["streamed", "terminal only", "item only", "partial text"]) {
	test(`Pro sends only the new tool result and follow-up on the same WebSocket with ${delivery} output`, async () => {
		await using cleanup = new AsyncDisposableStack();
		const model = "gpt-5.2-pro";
		const frames: Record<string, unknown>[] = [];
		const call = {
			type: "function_call",
			id: "item_label",
			call_id: "read_label",
			name: "read",
			arguments: JSON.stringify({ path: "label.txt" }),
		};
		let connections = 0,
			httpRequests = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, srv) {
				if (req.headers.get("upgrade") === "websocket" && srv.upgrade(req)) return;
				if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models"))
					return Response.json({
						models: [{ slug: model, display_name: model, visibility: "list" }],
					});
				httpRequests++;
				return new Response(null, { status: 400 });
			},
			websocket: {
				open() {
					connections++;
				},
				message(ws, message) {
					const frame = JSON.parse(String(message));
					frames.push(frame);
					const turn = frames.length;
					const id = `resp_chain_${turn}`;
					if (turn === 1) {
						const response = { model, id };
						const text = "Checking the label.";
						const note = {
							type: "message",
							role: "assistant",
							content: [{ type: "output_text", text }],
						};
						ws.send(JSON.stringify({ type: "response.created", response }));
						if (delivery !== "terminal only") {
							for (const event of [
								{ type: "response.output_text.delta", output_index: 0, delta: text },
								{ type: "response.output_item.done", output_index: 0, item: note },
								{
									type: "response.output_item.added",
									output_index: 1,
									item: { ...call, arguments: "" },
								},
								{ type: "response.output_item.done", output_index: 1, item: call },
							])
								ws.send(JSON.stringify(event));
						}
						ws.send(
							JSON.stringify({
								type: "response.completed",
								response: { ...response, output: delivery === "item only" ? [] : [note, call] },
							}),
						);
						return;
					}
					if (turn === 2) recordToolResults(server.url.origin, [call, ...frame.input]);
					const answer = turn === 2 ? "The label is Halley." : "Follow-up complete.";
					if (turn === 2 && delivery === "partial text") {
						const response = { model, id };
						const output = ["The label is ", "Halley."].map((text) => ({
							type: "message",
							role: "assistant",
							content: [{ type: "output_text", text }],
						}));
						for (const event of [
							{ type: "response.created", response },
							{ type: "response.output_text.delta", output_index: 0, delta: "The lab" },
							{ type: "response.completed", response: { ...response, output } },
						])
							ws.send(JSON.stringify(event));
						return;
					}
					for (const event of cassette(id, answer, model)) ws.send(JSON.stringify(event));
				},
			},
		});
		cleanup.defer(() => server.stop(true));
		startToolObservation(server.url.origin);
		const host = await startHost(server.url.origin, "socket");
		cleanup.defer(host.stop);
		const { threadId } = await host.call("thread.create", {
			title: "WebSocket continuity",
			kind: "direct",
			modelId: model,
			inferenceProfileId: profileId,
		});
		if (typeof threadId !== "string") throw new Error("Missing direct chat");
		const workspace = join(host.home, "threads", threadId, "workspace");
		await mkdir(workspace, { recursive: true });
		await writeFile(join(workspace, "label.txt"), "Halley\n");
		const chat = async (text: string, answer: string, number: number) => {
			await host.call("thread.submit", { threadId, text });
			return until(async () => {
				const { entries } = await host.call("thread.entries", {
					thread: threadId,
					conversation: "active",
					bodies: "full",
				});
				if (!Array.isArray(entries)) return;
				const runs = entries.filter((row) => row.payload?.kind === "run_end");
				if (runs.length < number) return;
				expect(runs.map((entry) => entry.payload.outcome)).toEqual(Array(number).fill("done"));
				expect(entries.findLast((row) => row.kind === "assistant")?.payload.text).toBe(answer);
				return entries;
			});
		};
		await chat("Read label.txt and give the name.", "The label is Halley.", 1);
		const transcript = await chat("Acknowledge that name.", "Follow-up complete.", 2);
		expect(transcript.filter((item) => item.kind === "tool_result")).toHaveLength(1);
		expect(connections).toBe(1);
		expect(httpRequests).toBe(0);
		expect(frames).toHaveLength(3);
		expect(frames[0]).not.toHaveProperty("previous_response_id");
		expect(frames[1]?.previous_response_id).toBe("resp_chain_1");
		expect(frames[2]?.previous_response_id).toBe("resp_chain_2");
		expect(frames[1]?.input).toEqual([
			expect.objectContaining({
				type: "function_call_output",
				call_id: call.call_id,
				output: expect.stringContaining("Halley"),
			}),
		]);
		expect(JSON.stringify(frames[2]?.input)).toContain("Acknowledge that name.");
		expect(JSON.stringify(frames[2]?.input)).not.toContain("Halley");
	}, 45000);
}
