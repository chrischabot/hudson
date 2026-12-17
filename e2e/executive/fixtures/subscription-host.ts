import { appendFileSync } from "node:fs";
import { executiveEvaluationContract } from "@hudson/agent/evaluation";
import { startDaemonRuntime } from "@hudson/host/daemon";
import { OPENAI_API_RESOURCE, OPENAI_ISSUER, OPENAI_RESPONSES_PATH } from "@hudson/inference/types";
import * as Effect from "effect/Effect";

const homePath = process.argv[2];
if (!homePath) throw new Error("Expected temporary subscription Home");
const witness = process.env.HUDSON_HTTP_WITNESS;
if (!witness) throw new Error("Expected process HTTP witness");
const localFetch = globalThis.fetch;
const renewal = process.env.HUDSON_REFRESH_FIXTURE;
if (renewal && new URL(renewal).hostname !== "127.0.0.1")
	throw new Error("Expected loopback refresh fixture");
globalThis.fetch = Object.assign(
	async (url: RequestInfo | URL, init?: RequestInit) => {
		const requestUrl = new URL(url instanceof Request ? url.url : String(url));
		if (renewal && requestUrl.origin === OPENAI_ISSUER) {
			return localFetch(new URL(`/auth${requestUrl.pathname}${requestUrl.search}`, renewal), init);
		}
		if (
			renewal &&
			requestUrl.origin === "https://api.openai.com" &&
			requestUrl.pathname.endsWith("/models")
		) {
			return localFetch(new URL(`/api${requestUrl.pathname}${requestUrl.search}`, renewal), init);
		}
		if (String(url) !== OPENAI_API_RESOURCE + OPENAI_RESPONSES_PATH) {
			throw new Error(`Unexpected probe transport: ${String(url)}`);
		}
		const auth = new Headers(init?.headers).get("authorization") ?? "";
		if (!auth.startsWith("Bearer ") || auth.length <= "Bearer ".length) {
			throw new Error("Unexpected probe transport.");
		}
		const encoding = new Headers(init?.headers).get("content-encoding");
		if (encoding === "zstd" && renewal) {
			return localFetch(new URL("/api/v1/responses", renewal), init);
		}
		const raw = new Uint8Array(await new Response(init?.body).arrayBuffer());
		const bodyText = new TextDecoder().decode(
			encoding === "zstd" ? Bun.zstdDecompressSync(raw) : raw,
		);
		const body = JSON.parse(bodyText) as {
			model?: string;
			tools?: unknown[];
			instructions?: unknown;
			store?: unknown;
			input?: unknown[];
		};
		if (
			body.model !== "fixture" &&
			!(body.model === "gpt-5.2-codex" && Array.isArray(body.tools))
		) {
			if (renewal) {
				return localFetch(new URL("/api/v1/responses", renewal), {
					...(init?.method !== undefined ? { method: init.method } : {}),
					...(init?.headers !== undefined ? { headers: init.headers } : {}),
					body: bodyText,
				});
			}
		}
		appendFileSync(witness, "daemon request\n");
		if (
			body.model === "gpt-5.2-codex" &&
			Array.isArray(body.tools) &&
			(body.tools.some((tool) => (tool as { name?: string }).name === "history_search") ||
				body.tools.length === 0) &&
			typeof body.instructions === "string" &&
			body.store === false
		) {
			const prompt = JSON.stringify(body.input);
			if (prompt.includes("build 741")) return new Response(null, { status: 503 });
			const alternate = prompt.includes("Metrics M")
				? [
						{
							type: "message",
							content: [{ type: "refusal", refusal: "Cannot verify the wider claim." }],
						},
					]
				: prompt.includes("vendor email")
					? [{ type: "function_call", name: "shell" }]
					: undefined;
			const response = {
				model: body.model,
				output: alternate ?? [
					{ type: "reasoning" },
					{
						type: "message",
						content: [
							{
								type: "output_text",
								text: "Trace A records a failed Safari sign-in. Trace B confirms the backup restore.",
							},
						],
					},
				],
				usage: { input_tokens: 26, output_tokens: 18 },
			};
			return new Response(`event: response.completed\ndata: ${JSON.stringify({ response })}\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		}
		if (body.model !== "fixture") throw new Error("Unexpected probe model.");
		const last = (body.input ?? []).at(-1) as { type?: string; output?: string } | undefined;
		const output =
			last?.type === "function_call_output"
				? { type: "message", content: [{ type: "output_text", text: last.output ?? "" }] }
				: {
						type: "function_call",
						name: "confirm_sample",
						call_id: crypto.randomUUID(),
						arguments: "{}",
					};
		const data = {
			response: {
				output: [output],
				usage: { input_tokens: 4096, input_tokens_details: { cached_tokens: 2048 } },
			},
		};
		return new Response(`event: response.completed\ndata: ${JSON.stringify(data)}\n\n`, {
			headers: { "content-type": "text/event-stream" },
		});
	},
	{ preconnect: () => {} },
);
await Effect.runPromise(
	Effect.scoped(
		Effect.gen(function* () {
			const daemon = yield* startDaemonRuntime({
				homePath,
				evaluationContract: executiveEvaluationContract,
			});
			yield* Effect.promise(() => new Promise<void>((resolve) => process.once("SIGTERM", resolve)));
			yield* daemon.shutdown("stop");
		}),
	),
);
