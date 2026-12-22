import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	classifyContextOverflow,
	classifyProviderFailure,
	guardReasoningBurst,
	guardRepetition,
	InferenceFailure,
	type InferenceRequest,
	InferenceRetryDeferred,
	type InferenceStreamEvent,
	makeAnthropicMessagesProvider,
	makeGoogleGeminiProvider,
	UNCOMPRESSED_REFUSAL_BYTES,
} from "@hudson/inference";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

const sseResponse = (chunks: readonly string[]) =>
	new Response(chunks.join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});

const anthropicEvent = (event: string, data: Record<string, unknown>) =>
	`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

const geminiEvent = (data: Record<string, unknown>) => `data: ${JSON.stringify(data)}\n\n`;

let scratchDir = "";
let server: ReturnType<typeof Bun.serve> | undefined;
let baseURL = "";
let nextHandler: (path: string, body: Record<string, unknown>) => Response = () =>
	new Response("not configured", { status: 500 });
const capturedBodies: { readonly path: string; readonly body: Record<string, unknown> }[] = [];

beforeAll(async () => {
	scratchDir = await mkdtemp(join(tmpdir(), "hh-provider-wire-"));
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const raw = await request.text();
			const parsed = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
			capturedBodies.push({ path: url.pathname, body: parsed });
			return nextHandler(url.pathname, parsed);
		},
	});
	baseURL = server.url.origin;
});

afterAll(async () => {
	server?.stop(true);
	await rm(scratchDir, { recursive: true, force: true });
});

test("Anthropic golden wire: invariant system across mid-stream developer turns, 1h cache_control, Origin-scoped tools, pause_turn, requestFrame, toolChoice none, apply_patch fallback & truncation error", async () => {
	capturedBodies.length = 0;
	const anthropic = makeAnthropicMessagesProvider({
		enabled: true,
		apiKey: Redacted.make("sk-ant-fixture-0000"),
		baseURL,
	});

	let callCount = 0;
	nextHandler = () => {
		callCount += 1;
		if (callCount === 1) {
			return sseResponse([
				anthropicEvent("message_start", {
					type: "message_start",
					message: {
						id: "msg_pause_1",
						model: "claude-sonnet-4-6",
						usage: { input_tokens: 120, cache_read_input_tokens: 80, output_tokens: 10 },
					},
				}),
				anthropicEvent("content_block_start", {
					type: "content_block_start",
					index: 0,
					content_block: {
						type: "server_tool_use",
						id: "srvtoolu_1",
						name: "web_search",
						input: { query: "hudson" },
					},
				}),
				anthropicEvent("content_block_stop", { type: "content_block_stop", index: 0 }),
				anthropicEvent("message_delta", {
					type: "message_delta",
					delta: { stop_reason: "pause_turn" },
					usage: { output_tokens: 12 },
				}),
				anthropicEvent("message_stop", { type: "message_stop" }),
			]);
		}
		return sseResponse([
			anthropicEvent("message_start", {
				type: "message_start",
				message: {
					id: "msg_pause_2",
					model: "claude-sonnet-4-6",
					usage: { input_tokens: 140, cache_read_input_tokens: 120, output_tokens: 8 },
				},
			}),
			anthropicEvent("content_block_start", {
				type: "content_block_start",
				index: 0,
				content_block: { type: "text", text: "" },
			}),
			anthropicEvent("content_block_delta", {
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "Resumed after pause_turn." },
			}),
			anthropicEvent("content_block_stop", { type: "content_block_stop", index: 0 }),
			anthropicEvent("message_delta", {
				type: "message_delta",
				delta: { stop_reason: "end_turn" },
				usage: { output_tokens: 14 },
			}),
			anthropicEvent("message_stop", { type: "message_stop" }),
		]);
	};

	const baseRequest: InferenceRequest = {
		requestId: "req-ant-1",
		model: "claude-sonnet-4-6",
		provider: "anthropic",
		instructions: "Invariant system prompt.",
		messages: [
			{ role: "user", content: "Turn 1 user ask" },
			{ role: "assistant", content: "Turn 1 reply" },
			{ role: "assistant", content: "Adjacent assistant reply" },
			{ role: "developer", content: "Mid-stream environment update: cwd=/repo/a" },
			{ role: "user", content: "Turn 2 user ask" },
		],
		tools: [
			{
				kind: "custom",
				name: "apply_patch",
				description: "Apply a unified patch",
				grammar: "start: /patch/",
			},
			{
				kind: "custom",
				name: "exec",
				description: "Run Code Mode script",
				grammar: "start: /js/",
			},
			{
				kind: "hosted",
				name: "web_search",
				description: "Search web",
				hostedType: "web_search",
				hostedOptions: { origin: baseURL, max_uses: "3" },
			},
			{
				kind: "hosted",
				name: "foreign_tool",
				description: "Should be filtered by origin",
				hostedType: "web_search",
				hostedOptions: { origin: "https://other.invalid" },
			},
		],
	};

	const streamEvents1 = await Effect.runPromise(Stream.runCollect(anthropic.stream(baseRequest)));
	const completed1 = [...streamEvents1].find((ev) => ev._tag === "ResponseCompleted");
	expect(completed1).toBeDefined();
	if (completed1 && completed1._tag === "ResponseCompleted") {
		expect(completed1.response.text).toBe("Resumed after pause_turn.");
		expect(completed1.requestFrame).toBeDefined();
		expect((completed1.requestFrame?.byteLength ?? 0) > 0).toBe(true);
	}
	expect(callCount).toBe(2);
	expect(capturedBodies).toHaveLength(2);

	const body1 = capturedBodies[0]?.body;
	const body2 = capturedBodies[1]?.body;
	expect(body1?.system).toEqual([
		{
			type: "text",
			text: "Invariant system prompt.",
			cache_control: { type: "ephemeral", ttl: "1h" },
		},
	]);
	expect(JSON.stringify(body1?.system)).toBe(JSON.stringify(body2?.system));

	const wireTools = (body1?.tools ?? []) as readonly Record<string, unknown>[];
	expect(
		wireTools.some((t) => t.name === "apply_patch" && typeof t.input_schema === "object"),
	).toBe(true);
	expect(wireTools.some((t) => t.name === "exec" && typeof t.input_schema === "object")).toBe(true);
	expect(
		wireTools.some(
			(t) => t.name === "web_search" && t.type === "web_search_20260318" && t.max_uses === "3",
		),
	).toBe(true);
	expect(wireTools.some((t) => t.name === "foreign_tool")).toBe(false);

	const wireMsgs1 = (body1?.messages ?? []) as readonly {
		readonly role: string;
		readonly content: readonly Record<string, unknown>[];
	}[];
	expect(wireMsgs1.some((m) => m.role === "developer")).toBe(false);
	const mergedFinalUser = wireMsgs1.at(-1);
	expect(mergedFinalUser?.role).toBe("user");
	expect(JSON.stringify(mergedFinalUser?.content)).toContain("<developer>");
	expect(JSON.stringify(mergedFinalUser?.content)).toContain("cwd=/repo/a");
	const cachedBlocks = wireMsgs1
		.filter((m) => m.role === "user")
		.flatMap((m) => m.content)
		.filter((b) => "cache_control" in b);
	expect(cachedBlocks.length).toBeGreaterThanOrEqual(1);
	expect(
		cachedBlocks.every(
			(b) => JSON.stringify(b.cache_control) === '{"type":"ephemeral","ttl":"1h"}',
		),
	).toBe(true);

	const wireMsgs2 = (body2?.messages ?? []) as readonly {
		readonly role: string;
		readonly content: readonly Record<string, unknown>[];
	}[];
	const resumedAssistant = wireMsgs2.at(-1);
	expect(resumedAssistant?.role).toBe("assistant");
	expect(
		resumedAssistant?.content.some((b) => b.type === "server_tool_use" && b.id === "srvtoolu_1"),
	).toBe(true);

	callCount = 0;
	capturedBodies.length = 0;
	nextHandler = () =>
		sseResponse([
			anthropicEvent("message_start", {
				type: "message_start",
				message: { id: "msg_none", model: "claude-sonnet-4-6", usage: { input_tokens: 10 } },
			}),
			anthropicEvent("content_block_start", {
				type: "content_block_start",
				index: 0,
				content_block: { type: "text", text: "" },
			}),
			anthropicEvent("content_block_delta", {
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "No tools." },
			}),
			anthropicEvent("content_block_stop", { type: "content_block_stop", index: 0 }),
			anthropicEvent("message_delta", {
				type: "message_delta",
				delta: { stop_reason: "end_turn" },
				usage: { output_tokens: 3 },
			}),
			anthropicEvent("message_stop", { type: "message_stop" }),
		]);
	await Effect.runPromise(
		anthropic.complete({
			...baseRequest,
			requestId: "req-ant-none",
			toolChoice: "none",
		}),
	);
	expect(capturedBodies[0]?.body.tool_choice).toEqual({ type: "none" });

	nextHandler = () =>
		sseResponse([
			anthropicEvent("message_start", {
				type: "message_start",
				message: { id: "msg_trunc", model: "claude-sonnet-4-6", usage: { input_tokens: 10 } },
			}),
			anthropicEvent("content_block_start", {
				type: "content_block_start",
				index: 0,
				content_block: { type: "tool_use", id: "tu_1", name: "apply_patch", input: {} },
			}),
			anthropicEvent("content_block_delta", {
				type: "content_block_delta",
				index: 0,
				delta: { type: "input_json_delta", partial_json: '{"patch":"***' },
			}),
			anthropicEvent("message_delta", {
				type: "message_delta",
				delta: { stop_reason: "max_tokens" },
				usage: { output_tokens: 16 },
			}),
			anthropicEvent("message_stop", { type: "message_stop" }),
		]);
	const truncExit = await Effect.runPromiseExit(
		anthropic.complete({ ...baseRequest, requestId: "req-ant-trunc" }),
	);
	expect(Exit.isFailure(truncExit)).toBe(true);
	if (Exit.isFailure(truncExit)) {
		const failure = Cause.findErrorOption(truncExit.cause);
		expect(failure._tag).toBe("Some");
		if (failure._tag === "Some") {
			expect(failure.value).toBeInstanceOf(InferenceFailure);
			expect((failure.value as InferenceFailure).message).toContain("Truncated tool_use");
		}
	}
});

test("Gemini golden wire: invariant systemInstruction across mid-stream developer turns, apply_patch fallback, toolChoice none & requestFrame", async () => {
	capturedBodies.length = 0;
	const gemini = makeGoogleGeminiProvider({
		enabled: true,
		apiKey: Redacted.make("gm-fixture-0000"),
		baseURL,
	});

	nextHandler = () =>
		sseResponse([
			geminiEvent({
				responseId: "gem_resp_1",
				candidates: [
					{
						content: { role: "model", parts: [{ text: "Gemini ok." }] },
						finishReason: "STOP",
					},
				],
				usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 5, totalTokenCount: 55 },
			}),
		]);

	const makeReq = (extraDeveloper: boolean): InferenceRequest => ({
		requestId: extraDeveloper ? "req-gem-2" : "req-gem-1",
		model: "gemini-2.5-pro",
		provider: "google",
		instructions: "Invariant Gemini system.",
		messages: [
			{ role: "user", content: "Hello Gemini" },
			...(extraDeveloper
				? [{ role: "developer" as const, content: "Mid-stream developer note: cwd=/repo/b" }]
				: []),
		],
		tools: [
			{
				kind: "custom",
				name: "apply_patch",
				description: "Apply patch",
				grammar: "start: /patch/",
			},
			{
				kind: "custom",
				name: "exec",
				description: "Execute Code Mode",
				grammar: "start: /js/",
			},
		],
		...(extraDeveloper ? { toolChoice: "none" as const } : {}),
	});

	const events1 = await Effect.runPromise(Stream.runCollect(gemini.stream(makeReq(false))));
	const events2 = await Effect.runPromise(Stream.runCollect(gemini.stream(makeReq(true))));
	const c1 = [...events1].find((ev) => ev._tag === "ResponseCompleted");
	const c2 = [...events2].find((ev) => ev._tag === "ResponseCompleted");
	expect(c1?._tag).toBe("ResponseCompleted");
	expect(c2?._tag).toBe("ResponseCompleted");
	if (c1?._tag === "ResponseCompleted" && c2?._tag === "ResponseCompleted") {
		expect(c1.response.text).toBe("Gemini ok.");
		expect(c1.requestFrame).toBeDefined();
		expect(c2.requestFrame).toBeDefined();
	}

	const body1 = capturedBodies[0]?.body;
	const body2 = capturedBodies[1]?.body;
	expect(JSON.stringify(body1?.systemInstruction)).toBe(JSON.stringify(body2?.systemInstruction));
	expect(JSON.stringify(body1?.systemInstruction)).toContain("Invariant Gemini system.");
	expect(JSON.stringify(body2?.contents)).toContain("<developer>");
	expect(JSON.stringify(body2?.contents)).toContain("cwd=/repo/b");

	const decls = ((
		body1?.tools as readonly { functionDeclarations?: readonly Record<string, unknown>[] }[]
	)?.[0]?.functionDeclarations ?? []) as readonly Record<string, unknown>[];
	expect(decls.some((d) => d.name === "apply_patch")).toBe(true);
	expect(decls.some((d) => d.name === "exec")).toBe(true);
	expect(body2?.toolConfig).toEqual({ functionCallingConfig: { mode: "NONE" } });
});

test("stream guards (repetition & reasoning burst via TestClock) and failure/size-refusal classification", async () => {
	const repeatedBlock = "The model is stuck in a loop. ".repeat(100);
	const repStream: Stream.Stream<InferenceStreamEvent, InferenceFailure | InferenceRetryDeferred> =
		Stream.fromIterable(
			Array.from(
				{ length: 8 },
				(_, idx): InferenceStreamEvent => ({
					_tag: "TextDelta",
					delta: repeatedBlock,
					outputIndex: idx,
				}),
			),
		).pipe(guardRepetition());
	const repExit = await Effect.runPromiseExit(Stream.runCollect(repStream));
	expect(Exit.isFailure(repExit)).toBe(true);
	if (Exit.isFailure(repExit)) {
		const err = Cause.findErrorOption(repExit.cause);
		expect(err._tag).toBe("Some");
		if (err._tag === "Some") {
			expect(err.value).toBeInstanceOf(InferenceFailure);
			expect((err.value as InferenceFailure).code).toBe("repetition_detected");
		}
	}

	const burstExit = await Effect.runPromiseExit(
		Effect.gen(function* () {
			yield* TestClock.setTime(1_000_000);
			const clock = yield* Clock.Clock;
			const events: InferenceStreamEvent[] = Array.from({ length: 260 }, (_, idx) => ({
				_tag: "ReasoningDelta",
				delta: "   ",
				outputIndex: idx,
			}));
			return yield* Stream.fromIterable(events).pipe(
				guardReasoningBurst({ clock }),
				Stream.runCollect,
			);
		}).pipe(Effect.provide(TestClock.layer())),
	);
	expect(Exit.isFailure(burstExit)).toBe(true);
	if (Exit.isFailure(burstExit)) {
		const err = Cause.findErrorOption(burstExit.cause);
		expect(err._tag).toBe("Some");
		if (err._tag === "Some") {
			expect(err.value).toBeInstanceOf(InferenceRetryDeferred);
		}
	}

	const sizeRefusal = classifyContextOverflow(
		400,
		"payload_too_large",
		`Request size exceeds refusal limit of ${UNCOMPRESSED_REFUSAL_BYTES} bytes`,
	);
	expect(sizeRefusal.isOverflow).toBe(false);

	const ctxExceeded = classifyContextOverflow(
		400,
		"invalid_request_error",
		"model_context_window_exceeded",
	);
	expect(ctxExceeded.isOverflow).toBe(true);

	const f529 = classifyProviderFailure({
		status: 529,
		body: "Overloaded",
		nowMs: 1_000,
		partialDiscarded: false,
		aborted: false,
	});
	expect(f529._tag).toBe("InferenceSuspend");
	if (f529._tag === "InferenceSuspend") {
		expect(f529.reason).toBe("unavailable");
		expect(f529.retryOwner).toBe("governor");
	}

	const f408 = classifyProviderFailure({
		status: 408,
		body: "Timeout",
		nowMs: 1_000,
		partialDiscarded: false,
		aborted: false,
	});
	expect(f408).toBeInstanceOf(InferenceRetryDeferred);

	const f404Empty = classifyProviderFailure({
		status: 404,
		body: "",
		nowMs: 1_000,
		partialDiscarded: false,
		aborted: false,
	});
	expect(f404Empty).toBeInstanceOf(InferenceRetryDeferred);

	const f402 = classifyProviderFailure({
		status: 402,
		body: JSON.stringify({
			error: { message: "requires more credits, can only afford 2048 tokens" },
		}),
		nowMs: 1_000,
		partialDiscarded: false,
		aborted: false,
	});
	expect(f402._tag).toBe("InferenceSuspend");
	if (f402._tag === "InferenceSuspend") {
		expect(f402.reason).toBe("budget_paused");
		expect(f402.message).toContain("affordable_output (2048 tokens)");
	}

	const fPaused = classifyProviderFailure({
		status: 503,
		body: JSON.stringify({ error: { code: "service_paused", message: "Service paused" } }),
		nowMs: 1_000,
		partialDiscarded: false,
		aborted: false,
	});
	expect(fPaused._tag).toBe("InferenceSuspend");

	const vendorCheck = Bun.spawnSync(
		[
			process.execPath,
			join(import.meta.dir, "..", "harness", "fixtures", "fake-vendor.ts"),
			"claude",
			"--version",
		],
		{
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HH_FAKE_STATE: scratchDir,
				ANTHROPIC_API_KEY: "sk-ant-ambient-leak",
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	expect(vendorCheck.exitCode).not.toBe(0);
	expect(vendorCheck.stderr.toString()).toContain("Ambient ANTHROPIC_API_KEY");
});
