import { expect, test } from "bun:test";
import {
	GatewayOutageMonitor,
	GatewayOutageMonitorLive,
	type GatewayRecoveryEvent,
	normalizeGatewayBaseUrl,
} from "@hudson/host/gateway-outage-monitor";
import {
	createHudsonGuardedFetch,
	InferenceFailure,
	type InferenceRequest,
	makeGoogleGeminiProvider,
	makeOpenAIResponsesProvider,
	TransportError,
} from "@hudson/inference";
import {
	convertChatCompletionsMessages,
	GEMINI_INLINE_VIDEO_MAX_BYTES,
	makeInferenceDialectRegistry,
	shouldHoistInstructionsToInput,
} from "@hudson/inference/dialect-registry";
import { recordLeftOutMemo } from "@hudson/inference/prompt-cache";
import { makeChatCompletionsProvider } from "@hudson/inference/providers/chat-completions";
import { InferenceProfileId } from "@hudson/protocol/ids";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

const sseResponse = (chunks: readonly string[]) =>
	new Response(chunks.join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});

test("WireDialectRegistry rolls back failed batch registrations, routes ChatCompletions (ollama/openrouter/groq/402), and memoizes LeftOut images", async () => {
	const registry = await Effect.runPromise(makeInferenceDialectRegistry());
	const initialSnap = await Effect.runPromise(registry.snapshot());
	const beforeCount = initialSnap.size;

	const customSpec = initialSnap.get("custom");
	if (!customSpec) throw new Error("Missing built-in custom dialect");
	const badBatch = await Effect.runPromiseExit(
		registry.registerBatch([
			{
				id: "custom",
				protocol: "chat_completions",
				defaultBaseUrl: "http://127.0.0.1:9999/v1",
				chatPath: "/chat/completions",
				capabilities: customSpec.capabilities,
				strippableParams: [],
			},
			{ id: "not-a-preset", protocol: "invalid" },
		]),
	);
	expect(Exit.isFailure(badBatch)).toBe(true);
	await Effect.runPromise(registry.rollback(initialSnap));
	const afterRollback = await Effect.runPromise(registry.snapshot());
	expect(afterRollback.size).toBe(beforeCount);
	expect(afterRollback.get("custom")?.defaultBaseUrl).toBe("http://127.0.0.1:8080/v1");

	const nonOpenRouter = await Effect.runPromise(
		registry.get("openrouter", "http://127.0.0.1:8080/v1"),
	);
	expect(nonOpenRouter.capabilities.reasoningField).toBe("none");
	const officialOpenRouter = await Effect.runPromise(
		registry.get("openrouter", "https://openrouter.ai/api/v1"),
	);
	expect(officialOpenRouter.capabilities.reasoningField).toBe("reasoning_details");

	const leftOut = recordLeftOutMemo(
		[
			{
				role: "user",
				content: [
					{ type: "text", text: "Inspect screenshot" },
					{ type: "image", mediaType: "image/png", dataBase64: "AAAA" },
				],
			},
			{ role: "user", content: "Follow-up question" },
		],
		"image_dropped",
	);
	expect(leftOut?.omittedImages).toBe(1);
	expect(leftOut?.throughIndex).toBe(0);

	const baseRequest: InferenceRequest = {
		requestId: "req_leftout_1",
		model: "qwen3-coder",
		provider: "openai",
		instructions: "System policy",
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: "Inspect screenshot" },
					{ type: "image", mediaType: "image/png", dataBase64: "AAAA" },
				],
			},
		],
		...(leftOut !== undefined ? { leftOut } : {}),
	};
	const converted = convertChatCompletionsMessages(
		baseRequest,
		await Effect.runPromise(registry.get("ollama")),
		new Set(),
	);
	expect(JSON.stringify(converted)).toContain("[Left out image (image/png) due to image_dropped]");
	expect(JSON.stringify(converted)).not.toContain("data:image/png;base64");

	const capturedBodies: Record<string, unknown>[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const raw = await req.text();
			const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
			capturedBodies.push(body);
			if (body.reasoning_effort !== undefined) {
				return new Response(
					JSON.stringify({
						error: { message: "Unsupported parameter: reasoning_effort" },
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				);
			}
			if (body.model === "affordable-test" && Number(body.max_tokens ?? 0) > 1024) {
				return new Response(
					JSON.stringify({
						error: { message: "Requires more credits; can only afford 1024 tokens." },
					}),
					{ status: 402, headers: { "content-type": "application/json" } },
				);
			}
			const text = body.model === "affordable-test" ? "Affordable ok" : "Groq ok";
			return sseResponse([
				`data: ${JSON.stringify({
					id: "chatcmpl_1",
					model: String(body.model),
					choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }],
					usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
				})}\n\n`,
				"data: [DONE]\n\n",
			]);
		},
	});
	try {
		const groqProvider = makeChatCompletionsProvider({
			dialect: "groq",
			baseURL: `${server.url.origin}/v1`,
			apiKey: Redacted.make("gsk-fixture-0000"),
		});
		const strippedExit = await Effect.runPromiseExit(
			groqProvider.complete({
				requestId: "req_groq_strip_1",
				model: "llama-3.3-70b-versatile",
				provider: "openai",
				instructions: "Follow rules.",
				reasoningEffort: "high",
				messages: [{ role: "user", content: "Ping" }],
			}),
		);
		expect(Exit.isSuccess(strippedExit)).toBe(true);
		expect(capturedBodies.some((b) => b.reasoning_effort === "high")).toBe(true);
		const retryResp = await Effect.runPromise(
			groqProvider.complete({
				requestId: "req_groq_strip_2",
				model: "llama-3.3-70b-versatile",
				provider: "openai",
				instructions: "Follow rules.",
				reasoningEffort: "high",
				messages: [{ role: "user", content: "Ping again" }],
			}),
		);
		expect(retryResp.text).toBe("Groq ok");

		const creditsExit = await Effect.runPromiseExit(
			groqProvider.complete({
				requestId: "req_groq_402_1",
				model: "affordable-test",
				provider: "openai",
				messages: [{ role: "user", content: "Big output" }],
				maxOutputTokens: 16384,
			}),
		);
		expect(Exit.isSuccess(creditsExit)).toBe(true);
		if (Exit.isSuccess(creditsExit)) {
			expect(creditsExit.value.text).toBe("Affordable ok");
		}
		const affordableBodies = capturedBodies.filter((b) => b.model === "affordable-test");
		expect(affordableBodies.map((b) => b.max_tokens)).toEqual([16384, 1024]);
	} finally {
		server.stop(true);
	}
});

test("GPT-6.2+ instructions hoisting, OpenAI PUA U+E200..E202 stripping, 64 KiB metered Upload stall & Gemini Interactions inline video guard", async () => {
	expect(shouldHoistInstructionsToInput("gpt-6.2")).toBe(true);
	expect(shouldHoistInstructionsToInput("gpt-6.3-codex")).toBe(true);
	expect(shouldHoistInstructionsToInput("gpt-5.4")).toBe(false);

	const openaiPayloads: Record<string, unknown>[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			const raw = await req.text();
			const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
			openaiPayloads.push(body);
			if (url.pathname.endsWith("/interactions")) {
				return sseResponse([
					`data: ${JSON.stringify({
						event_type: "interaction.start",
						interaction: { id: "int_1", model: "gemini-2.5-pro" },
					})}\n\n`,
					`data: ${JSON.stringify({
						event_type: "content.delta",
						delta: { type: "text", text: "Video frame verified." },
					})}\n\n`,
					`data: ${JSON.stringify({
						event_type: "interaction.complete",
						interaction: {
							id: "int_1",
							status: "completed",
							usage: { total_input_tokens: 40, total_output_tokens: 5 },
						},
					})}\n\n`,
				]);
			}
			return sseResponse([
				`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_62", model: "gpt-6.2" } })}\n\n`,
				`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Clean\uE200cite" })}\n\n`,
				`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "\uE202turn0" })}\n\n`,
				`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "view1\uE201 text!" })}\n\n`,
				`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_62", model: "gpt-6.2", status: "completed", usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 } } })}\n\n`,
			]);
		},
	});
	try {
		const openai = makeOpenAIResponsesProvider({
			baseURL: `${server.url.origin}/v1`,
			getGrant: () =>
				Effect.succeed({
					accessToken: Redacted.make("subtok_openai_fixture_0000"),
					tokenId: "tok_gpt62_1",
					expiresAtMs: Date.now() + 60_000,
					generation: 1,
					shortGrant: false,
					profileId: Schema.decodeSync(InferenceProfileId)("prof_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
				}),
		});
		const resp = await Effect.runPromise(
			openai.complete({
				requestId: "req_gpt62_1",
				model: "gpt-6.2",
				provider: "openai",
				instructions: "Pinned developer instruction.",
				messages: [{ role: "user", content: "Hello" }],
			}),
		);
		expect(resp.text).toBe("Clean text!");
		expect(resp.text).not.toMatch(/[\uE200-\uE202]/u);
		expect(resp.text).not.toContain("turn0view1");
		const reqPayload = openaiPayloads[0] ?? {};
		expect(reqPayload.instructions).toBeUndefined();
		const firstInput = Array.isArray(reqPayload.input)
			? (reqPayload.input[0] as Record<string, unknown>)
			: undefined;
		expect(JSON.stringify(firstInput)).toContain("Pinned developer instruction.");

		const gemini = makeGoogleGeminiProvider({
			enabled: true,
			apiKey: Redacted.make("AIza-fixture-0000"),
			baseURL: server.url.origin,
		});
		const oversizedVideoB64 = Buffer.alloc(GEMINI_INLINE_VIDEO_MAX_BYTES + 1024, 1).toString(
			"base64",
		);
		const videoRejectExit = await Effect.runPromiseExit(
			gemini.complete({
				requestId: "req_gemini_vid_1",
				model: "gemini-2.5-pro",
				provider: "google",
				geminiApiMode: "interactions",
				messages: [
					{
						role: "user",
						content: [
							{
								type: "video",
								mediaType: "video/mp4",
								dataBase64: oversizedVideoB64,
							},
						],
					},
				],
			}),
		);
		expect(Exit.isFailure(videoRejectExit)).toBe(true);
		if (Exit.isFailure(videoRejectExit)) {
			const err = Cause.findErrorOption(videoRejectExit.cause);
			expect(err._tag).toBe("Some");
			if (err._tag === "Some") expect(err.value).toBeInstanceOf(InferenceFailure);
		}
		const smallVideoResp = await Effect.runPromise(
			gemini.complete({
				requestId: "req_gemini_vid_2",
				model: "gemini-2.5-pro",
				provider: "google",
				geminiApiMode: "interactions",
				messages: [
					{
						role: "user",
						content: [
							{
								type: "video",
								mediaType: "video/mp4",
								dataBase64: Buffer.from("ftypisom").toString("base64"),
							},
						],
					},
				],
			}),
		);
		expect(smallVideoResp.text).toBe("Video frame verified.");

		const meteredFetch = createHudsonGuardedFetch({
			allowedOrigins: [server.url.origin],
			meteredUpload: true,
			baseFetch: async (_input, init) => {
				if (init?.body instanceof ReadableStream) {
					const reader = init.body.getReader();
					await reader.read();
					await reader.cancel();
				}
				throw new Error("socket stall mid-upload");
			},
		});
		const uploadStallExit = await Effect.runPromiseExit(
			meteredFetch.send(`${server.url.origin}/v1/responses`, {
				method: "POST",
				body: "x".repeat(256 * 1024),
			}),
		);
		expect(Exit.isFailure(uploadStallExit)).toBe(true);
		if (Exit.isFailure(uploadStallExit)) {
			const err = Cause.findErrorOption(uploadStallExit.cause);
			expect(err._tag).toBe("Some");
			if (err._tag === "Some" && err.value instanceof TransportError) {
				expect(err.value.uploadUnfinished).toBe(true);
				expect(err.value.uploadHandedOverBytes).toBeGreaterThanOrEqual(65_536);
			}
		}
	} finally {
		server.stop(true);
	}
});

test("GatewayOutageMonitor backs off on gateway 5xx and auto-resumes affected threads via TestClock when /models recovers", async () => {
	let healthy = false;
	const probedUrls: string[] = [];
	const recoveries: GatewayRecoveryEvent[] = [];

	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const clock = yield* Clock.Clock;
				const monitor = yield* GatewayOutageMonitor;
				const base = normalizeGatewayBaseUrl("https://api.example-gateway.test/v1/");
				yield* monitor.recordFailure({
					baseUrl: base,
					threadId: "thr_01J9MANT000000000000000971",
					status: 503,
					message: "gateway overloaded",
				});
				yield* monitor.registerAffectedThread(base, "thr_01J9MANT000000000000000972");
				expect(yield* monitor.isOutage(base)).toBe(true);

				yield* TestClock.adjust(Duration.seconds(65));
				expect(probedUrls.length).toBeGreaterThanOrEqual(1);
				expect(probedUrls[0]).toBe("https://api.example-gateway.test/v1/models");
				expect(yield* monitor.isOutage(base)).toBe(true);

				healthy = true;
				yield* TestClock.adjust(Duration.seconds(130));
				expect(yield* monitor.isOutage(base)).toBe(false);
				expect(recoveries.length).toBe(1);
				expect(recoveries[0]?.affectedThreadIds).toEqual([
					"thr_01J9MANT000000000000000971",
					"thr_01J9MANT000000000000000972",
				]);
				void clock;
			}).pipe(
				Effect.provide(
					GatewayOutageMonitorLive({
						fetch: async (input) => {
							probedUrls.push(String(input));
							return new Response(healthy ? "{}" : "down", { status: healthy ? 200 : 503 });
						},
						onRecovered: (ev) => {
							recoveries.push(ev);
						},
					}),
				),
			),
		).pipe(Effect.provide(TestClock.layer())),
	);
});
