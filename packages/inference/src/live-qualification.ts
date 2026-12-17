import { servedSpeed } from "@hudson/protocol/model-roles";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import {
	type CatalogueHttpFetch,
	canonicalProviderCode,
	parseProviderErrorPayload,
	type RejectedCapabilityContext,
	readAdmissionStream,
	rejectedCapability,
	runAdmission,
	subscriptionHeaders,
} from "./catalogue.ts";
import type { QualificationProbeObservation } from "./qualification.ts";
import { QUALIFICATION_QUESTIONS } from "./qualification-questions.ts";
import { type CapabilityName, OPENAI_API_RESOURCE, OPENAI_RESPONSES_PATH } from "./types.ts";
import { createResponsesWebSocket, defaultResponsesWebSocketUrl } from "./websocket.ts";

type QuestionId = QualificationProbeObservation["questionId"];

export interface LiveQualificationObservation {
	readonly question: QuestionId;
	readonly status: number;
	readonly headerNames: readonly string[];
	readonly terminal?: "completed";
	readonly code?: string;
	readonly capability?: CapabilityName;
	readonly state?: "yes" | "no";
}

interface LiveQualificationResult {
	readonly model?: string;
	readonly observations: readonly LiveQualificationObservation[];
}

const PROBE_TIMEOUT = Duration.minutes(1);
const PROMPT = [{ role: "user", content: "Return the word ready." }];
const READY_TOOL = {
	type: "function",
	name: "ready",
	description: "Report readiness.",
	parameters: { type: "object", properties: {}, additionalProperties: false },
};
const withTools = (tools: readonly unknown[]) => [
	{ type: "additional_tools", role: "developer", tools },
	...PROMPT,
];
const REPORTED_HEADERS = new Set([
	"retry-after",
	"x-codex-primary-used-percent",
	"x-codex-primary-window-minutes",
	"x-codex-primary-reset-at",
	"x-codex-secondary-used-percent",
	"x-codex-secondary-window-minutes",
	"x-codex-secondary-reset-at",
	"x-ratelimit-limit-requests",
	"x-ratelimit-limit-tokens",
	"x-ratelimit-remaining-requests",
	"x-ratelimit-remaining-tokens",
	"x-ratelimit-reset-requests",
	"x-ratelimit-reset-tokens",
]);

const PROBES: readonly {
	readonly question: QuestionId;
	readonly capability: CapabilityName;
	readonly body: Record<string, unknown>;
	readonly context: RejectedCapabilityContext;
	readonly params: readonly string[];
}[] = [
	{
		question: 9,
		capability: "textFormatStrict",
		body: {
			text: {
				format: {
					type: "json_schema",
					name: "qualification",
					strict: true,
					schema: {
						type: "object",
						properties: { ready: { type: "boolean" } },
						required: ["ready"],
						additionalProperties: false,
					},
				},
			},
		},
		context: {},
		params: [],
	},
	{
		question: 11,
		capability: "customGrammarTools",
		body: {
			input: withTools([
				{
					type: "custom",
					name: "ready",
					description: "Report readiness.",
					format: { type: "grammar", syntax: "lark", definition: 'start: "ready"' },
				},
			]),
		},
		context: { customTool: true },
		params: [],
	},
	{
		question: 12,
		capability: "hostedTools",
		body: { tools: [{ type: "web_search" }] },
		context: { hostedTool: true },
		params: ["tools", "tools[0]", "web_search"],
	},
	{
		question: 13,
		capability: "toolChoiceAllowedTools",
		body: {
			input: withTools([READY_TOOL]),
			tool_choice: {
				type: "allowed_tools",
				mode: "auto",
				tools: [{ type: "function", name: "ready" }],
			},
		},
		context: { toolChoiceAllowedTools: true },
		params: ["tool_choice", "tool_choice.allowed_tools"],
	},
	{
		question: 17,
		capability: "serviceTier",
		body: { service_tier: "fast" },
		context: {},
		params: ["service_tier"],
	},
];

const qualificationQuestionOf = (capability: CapabilityName): QuestionId | undefined =>
	QUALIFICATION_QUESTIONS.find((question) =>
		(question.capabilities as readonly CapabilityName[]).includes(capability),
	)?.id;

type ProbeOutcome =
	| { readonly kind: "completed" }
	| { readonly kind: "error"; readonly code: string; readonly param?: string };

const servedTier = (text: string) => /"service_tier"\s*:\s*"([a-z_]+)"/u.exec(text)?.[1];

const readFastProbe = (response: Response): Effect.Effect<ProbeOutcome> =>
	Effect.gen(function* () {
		const receipt = response.clone();
		const outcome = yield* readAdmissionStream(response);
		if (outcome.kind === "error") return outcome;
		const text = yield* Effect.promise(() => receipt.text().catch(() => ""));
		return servedSpeed(servedTier(text.slice(text.lastIndexOf("response.completed")))) === "fast"
			? outcome
			: {
					kind: "error" as const,
					code: "subscription_sharing_unsupported_capability",
					param: "service_tier",
				};
	});

const readProbe = (response: Response, capability: CapabilityName): Effect.Effect<ProbeOutcome> =>
	response.ok
		? capability === "serviceTier"
			? readFastProbe(response)
			: readAdmissionStream(response)
		: Effect.promise(() => response.json().catch(() => undefined)).pipe(
				Effect.map((body) => ({ kind: "error" as const, ...parseProviderErrorPayload(body) })),
			);

const headerNames = (response: Response) =>
	[...new Set([...response.headers.keys()].filter((name) => REPORTED_HEADERS.has(name)))].sort();

export function runLiveQualification(options: {
	readonly http: CatalogueHttpFetch;
	readonly accessToken: string;
	readonly userAgent: string;
	readonly requestId: string;
	readonly baseUrl?: string;
	readonly model?: string;
}): Effect.Effect<LiveQualificationResult> {
	return Effect.gen(function* () {
		const base = options.baseUrl ?? OPENAI_API_RESOURCE;
		const responsesUrl = `${base}${OPENAI_RESPONSES_PATH}`;
		const observations: LiveQualificationObservation[] = [];
		const responses: LiveQualificationObservation[] = [];
		const admission = yield* runAdmission({
			http: (url, init) =>
				options.http(url, init).pipe(
					Effect.tap((response) =>
						Effect.sync(() => {
							const observation: LiveQualificationObservation = {
								question: 1,
								status: response.status,
								headerNames: headerNames(response),
							};
							observations.push(observation);
							if (url === responsesUrl) responses.push(observation);
						}),
					),
				),
			accessToken: options.accessToken,
			userAgent: options.userAgent,
			requestId: options.requestId,
			...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
			...(options.model !== undefined ? { exactModel: options.model } : {}),
			observeProviderError: (code) => {
				const last = observations.at(-1);
				if (last)
					observations[observations.length - 1] = { ...last, code: canonicalProviderCode(code) };
			},
		});
		const admitted = responses.at(-1);
		const model = admission.capabilities.find((row) => row.model !== "*")?.model;
		if (admission.admission !== "ok" || admission.limit !== "ok" || !admitted || !model)
			return { ...(model !== undefined ? { model } : {}), observations };
		const completed = { ...admitted, terminal: "completed" as const };
		observations.push({ ...completed, question: 2 });
		for (const row of admission.capabilities) {
			const question = qualificationQuestionOf(row.capability);
			if (question !== undefined)
				observations.push({ ...completed, question, capability: row.capability, state: row.state });
		}
		const headers = subscriptionHeaders(options.accessToken, options.userAgent);
		if (!headers) return { model, observations };
		for (const probe of PROBES) {
			const outcome = yield* options
				.http(responsesUrl, {
					method: "POST",
					redirect: "error",
					headers: {
						...headers,
						accept: "text/event-stream",
						"content-type": "application/json",
						"x-client-request-id": `${options.requestId}-${probe.capability}`,
					},
					body: JSON.stringify({
						model,
						stream: true,
						store: false,
						input: PROMPT,
						...probe.body,
					}),
				})
				.pipe(
					Effect.flatMap((response) =>
						readProbe(response, probe.capability).pipe(
							Effect.map((stream) => ({ response, stream })),
						),
					),
					Effect.timeoutOption(PROBE_TIMEOUT),
					Effect.option,
					Effect.map(Option.flatten),
				);
			if (Option.isNone(outcome)) break;
			const { response, stream } = outcome.value;
			const observation = {
				question: probe.question,
				status: response.status,
				headerNames: headerNames(response),
				capability: probe.capability,
			};
			if (stream.kind === "completed") {
				observations.push({ ...observation, terminal: "completed", state: "yes" });
				continue;
			}
			const code = canonicalProviderCode(stream.code);
			const rejected =
				code === "subscription_sharing_unsupported_capability" &&
				(rejectedCapability(stream.param, probe.context) === probe.capability ||
					(stream.param !== undefined && probe.params.includes(stream.param)));
			observations.push({ ...observation, code, ...(rejected ? { state: "no" as const } : {}) });
			if (!rejected) break;
		}
		observations.push(yield* webSocketContinuation(options, base, model));
		return { model, observations };
	});
}

const socketRejection = (events: Iterable<Record<string, unknown>>) => {
	for (const event of events) {
		if (event.type !== "error" && event.type !== "response.failed") continue;
		const error = event.error ?? event.response ?? event;
		const detail = parseProviderErrorPayload(error);
		const code = canonicalProviderCode(detail.code);
		const text = JSON.stringify(error);
		const field = [
			"stream_id",
			"previous_response_id",
			"store",
			"stream",
			"session_id",
			"instructions",
			"model",
			"input",
			"websocket",
			"beta",
		].find((field) => new RegExp(`\\b${field}\\b`, "iu").test(text));
		return field ? `${code}_${field}` : code;
	}
	return "websocket_incomplete";
};

const webSocketContinuation = (
	options: { readonly accessToken: string; readonly userAgent: string; readonly requestId: string },
	base: string,
	model: string,
): Effect.Effect<LiveQualificationObservation> => {
	const url = defaultResponsesWebSocketUrl(base);
	const observation = { question: 14 as const, headerNames: [], capability: "webSocket" as const };
	return Effect.scoped(
		Effect.gen(function* () {
			const session = yield* createResponsesWebSocket({
				url,
				allowedOrigins: [new URL(url).origin],
				accessToken: Redacted.make(options.accessToken),
				userAgent: options.userAgent,
				requestId: options.requestId,
			});
			const turn = (input: readonly unknown[]) =>
				session
					.sendTurn({ streamId: "qualify", prefixEpoch: 0, body: { model, store: false }, input })
					.pipe(
						Effect.flatMap((handle) =>
							Stream.runCollect(handle.stream).pipe(
								Effect.map((events) => ({
									continued: handle.continued,
									completed: [...events].some((event) => event.type === "response.completed"),
									code: socketRejection(events),
								})),
							),
						),
					);
			const first = yield* turn(PROMPT);
			if (!first.completed)
				return { ...observation, status: 101, code: first.code, state: "no" as const };
			const second = yield* turn([...PROMPT, { role: "user", content: "Confirm continuation." }]);
			return second.completed && second.continued
				? { ...observation, status: 200, terminal: "completed" as const, state: "yes" as const }
				: { ...observation, status: 101, code: second.code, state: "no" as const };
		}),
	).pipe(
		Effect.timeoutOption(PROBE_TIMEOUT),
		Effect.map(Option.getOrElse(() => ({ ...observation, status: 408 }))),
		Effect.catch((failure) => Effect.succeed({ ...observation, status: 0, code: failure.code })),
	);
};
