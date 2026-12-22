import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { mintUuidv7 } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { parseSseStream } from "./sse.ts";
import { sendGuardedRequest } from "./transport.ts";
import { isLoopbackInferenceEndpoint } from "./types.ts";

const integer = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
export const CacheProbeSample = Schema.Struct({
	requestId: Schema.String,
	field: Schema.Literals(["prompt_cache_retention", "prompt_cache_options.ttl"]),
	ttl: Schema.Literals(["30m", "12h"]),
	status: integer,
	startMs: integer,
	endMs: integer,
	bodyDigest: digest,
	keyDigest: digest,
	inputTokens: integer,
	cachedTokens: integer,
	roundTripDigest: Schema.NullOr(digest),
	toolCalled: Schema.Boolean,
	toolReturned: Schema.Boolean,
	completed: Schema.Boolean,
});
export type CacheProbeSample = typeof CacheProbeSample.Type;
const capabilityFor = {
	prompt_cache_retention: { "30m": "promptCacheOptionsTtl", "12h": "promptCacheOptionsTtl12h" },
	"prompt_cache_options.ttl": { "30m": "promptCacheNestedTtl", "12h": "promptCacheNestedTtl12h" },
} as const;
const HALF_HOUR_MS = 1_800_000;
const TWELVE_HOURS_MS = 43_200_000;
export function evaluateCacheProbe(
	report: { readonly observations: readonly CacheProbeSample[] },
	now: number,
) {
	return (["prompt_cache_retention", "prompt_cache_options.ttl"] as const).flatMap((field) =>
		(["30m", "12h"] as const).map((ttl) => {
			const samples = report.observations
				.filter((s) => s.field === field && s.ttl === ttl)
				.sort((a, b) => a.startMs - b.startMs);
			const initial = samples[0];
			const valid =
				initial &&
				samples.every(
					(s) =>
						s.status === 200 &&
						s.completed &&
						s.keyDigest === initial.keyDigest &&
						s.startMs <= s.endMs &&
						s.endMs <= now &&
						now - s.startMs <= 2 * TWELVE_HOURS_MS,
				);
			const calls = samples.filter((s) => s.toolCalled && !s.toolReturned);
			const outputs = samples.filter((s) => s.toolReturned);
			const accepted = Boolean(
				valid &&
					calls.length >= 2 &&
					samples.length === 2 * calls.length &&
					outputs.length === calls.length &&
					new Set(samples.map((s) => s.requestId)).size === samples.length &&
					new Set(calls.map((s) => s.roundTripDigest)).size === calls.length &&
					calls.every((call, index) => {
						const output = outputs[index],
							next = calls[index + 1];
						return (
							call.roundTripDigest &&
							call === samples[index * 2] &&
							output === samples[index * 2 + 1] &&
							output &&
							!output.toolCalled &&
							call.roundTripDigest === output.roundTripDigest &&
							output.startMs >= call.endMs &&
							(!next || next.startMs >= output.endMs)
						);
					}),
			);
			const warm = calls[1];
			const firstOutput = samples[1];
			const reuse =
				accepted &&
				warm &&
				firstOutput &&
				warm.startMs - firstOutput.endMs <= HALF_HOUR_MS &&
				warm.cachedTokens > 0 &&
				warm.inputTokens >= warm.cachedTokens &&
				warm.bodyDigest !== initial?.bodyDigest;
			const interval = samples.reduce((max, s, i) => {
				const prev = samples[i - 1];
				return prev && s.toolCalled && s.cachedTokens > 0 && s.inputTokens >= s.cachedTokens
					? Math.max(max, s.startMs - prev.endMs)
					: max;
			}, 0);
			const setting =
				reuse && (ttl === "30m" || (interval > HALF_HOUR_MS && interval <= TWELVE_HOURS_MS))
					? ("yes" as const)
					: ("hold" as const);
			return {
				capability: capabilityFor[field][ttl],
				setting,
				intervalMs: interval,
				near12h:
					setting === "yes" &&
					ttl === "12h" &&
					interval >= TWELVE_HOURS_MS - 60_000 &&
					interval <= TWELVE_HOURS_MS,
			};
		}),
	);
}
const Terminal = Schema.Struct({
	output: Schema.Array(Schema.Unknown),
	usage: Schema.optionalKey(
		Schema.Struct({
			input_tokens: integer,
			input_tokens_details: Schema.optionalKey(Schema.Struct({ cached_tokens: integer })),
		}),
	),
});
const FunctionCall = Schema.Struct({
	type: Schema.Literal("function_call"),
	name: Schema.Literal("confirm_sample"),
	call_id: Schema.NonEmptyString,
	arguments: Schema.String,
});
const OutputMessage = Schema.Struct({
	type: Schema.Literal("message"),
	content: Schema.Array(
		Schema.Struct({ type: Schema.Literal("output_text"), text: Schema.String }),
	),
});
const emptyArguments = (raw: string) => {
	try {
		return canonicalJson(JSON.parse(raw)) === "{}";
	} catch {
		return false;
	}
};
interface CacheProbeInput {
	model: string;
	field: CacheProbeSample["field"];
	ttl: CacheProbeSample["ttl"];
	key: string;
	suffix: string;
	deadlineMs: number;
	roundTrip?: { callId: string; argumentsJson: string; answer: string };
}
export async function sendCacheProbe(input: CacheProbeInput & { endpoint: string }) {
	if (!isLoopbackInferenceEndpoint(input.endpoint))
		throw new Error("Direct qualification requires a loopback endpoint.");
	return observeCacheProbe(input, (init) =>
		Effect.runPromise(
			sendGuardedRequest(
				{ allowedOrigins: [new URL(input.endpoint).origin] },
				input.endpoint,
				init,
			),
		),
	);
}
export async function observeCacheProbe(
	input: CacheProbeInput,
	exchange: (init: RequestInit) => Promise<Response>,
) {
	const requestId = Effect.runSync(mintUuidv7);
	const { roundTrip } = input;
	const body = canonicalJson({
		model: input.model,
		store: false,
		stream: true,
		instructions:
			"Synthetic cache verification. " +
			Array.from({ length: 1100 }, (_, i) => `Ledger row ${i} is open.`).join("\n"),
		input: [
			{
				role: "user",
				content: `Use confirm_sample and then repeat its returned text. ${input.suffix}`,
			},
			...(roundTrip
				? [
						{
							type: "function_call",
							name: "confirm_sample",
							call_id: roundTrip.callId,
							arguments: roundTrip.argumentsJson,
						},
						{ type: "function_call_output", call_id: roundTrip.callId, output: roundTrip.answer },
					]
				: []),
		],
		prompt_cache_key: input.key,
		...(input.field === "prompt_cache_retention"
			? { prompt_cache_retention: input.ttl }
			: { prompt_cache_options: { ttl: input.ttl } }),
		tools: [
			{
				type: "function",
				name: "confirm_sample",
				description: "Return a synthetic verification string.",
				parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
				strict: true,
			},
		],
		tool_choice: roundTrip ? "none" : { type: "function", name: "confirm_sample" },
	});
	const startMs = Effect.runSync(Clock.currentTimeMillis);
	if (startMs >= input.deadlineMs) throw new Error("Qualification time budget exhausted.");
	const response = await exchange({
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "text/event-stream",
			"x-client-request-id": requestId,
		},
		body,
		signal: AbortSignal.timeout(Math.min(120000, input.deadlineMs - startMs)),
	});
	let terminal: typeof Terminal.Type | undefined;
	if (response.ok && response.body) {
		await Effect.runPromise(
			Stream.runForEach(parseSseStream(response.body), (frame) =>
				Effect.sync(() => {
					if (frame.event === "response.completed")
						terminal = Schema.decodeUnknownSync(Terminal)(JSON.parse(frame.data).response);
				}),
			),
		);
	} else await response.body?.cancel();
	const calls = terminal?.output.filter(Schema.is(FunctionCall));
	const onlyCall = calls?.length === 1 ? calls[0] : undefined;
	const call = onlyCall && !roundTrip && emptyArguments(onlyCall.arguments) ? onlyCall : undefined;
	const binding = roundTrip?.callId ?? call?.call_id;
	const returned = Boolean(
		roundTrip &&
			terminal?.output.some(
				(item) =>
					Schema.is(OutputMessage)(item) &&
					item.content.some((p) => p.text.includes(roundTrip.answer)),
			),
	);
	const sample: CacheProbeSample = {
		requestId,
		field: input.field,
		ttl: input.ttl,
		status: response.status,
		startMs,
		endMs: Effect.runSync(Clock.currentTimeMillis),
		bodyDigest: sha256Hex(body),
		keyDigest: sha256Hex(input.key),
		inputTokens: terminal?.usage?.input_tokens ?? 0,
		cachedTokens: terminal?.usage?.input_tokens_details?.cached_tokens ?? 0,
		completed: Boolean(terminal),
		roundTripDigest: binding ? sha256Hex(canonicalJson(["confirm_sample", binding, {}])) : null,
		toolCalled: !!call,
		toolReturned: returned,
	};
	return {
		sample,
		...(call ? { call: { callId: call.call_id, argumentsJson: call.arguments } } : {}),
	};
}
