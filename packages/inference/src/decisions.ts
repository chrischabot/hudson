import type { InferenceProfileId, ThreadId } from "@hudson/protocol/ids";
import {
	buildDecisionBatchMessages,
	buildDecisionBatchSchema,
	chunkDecisionQuestions,
	DECISION_SYSTEM_FRAMING,
	type DecisionAnswer,
	type DecisionBatchMessage,
	type DecisionBatchSchema,
	type DecisionQuestion,
	type DecisionRequest,
	type DecisionResult,
	MAX_DECISION_QUESTIONS,
	parseDecisionBatchAnswers,
	parseDecisionRequest,
	UTILITY_DECISION_CHUNK_SIZE,
	validateDecisionRequest,
} from "@hudson/shared/decisions";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
	DecisionError,
	type HudsonModelDescriptor,
	type ModelCapabilities,
	type UtilityError,
} from "./types.ts";
import {
	UtilityInferenceService,
	type UtilityInferenceServiceShape,
	type UtilityMessage,
} from "./utility.ts";

export {
	DECISION_SYSTEM_FRAMING,
	type DecisionAnswer,
	type DecisionQuestion,
	type DecisionRequest,
	parseDecisionRequest,
};

export interface TypedDecisionsPort {
	readonly endpointPath?: string;
	readonly decide: (
		request: DecisionRequest,
		options?: { readonly signal?: AbortSignal },
	) => Effect.Effect<readonly DecisionAnswer[], DecisionError>;
}

interface DecisionCallOptions {
	readonly chunkSize?: number;
	readonly model?: HudsonModelDescriptor;
	readonly capabilities?: Partial<ModelCapabilities>;
	readonly backgroundConsentVersion?: number;
	readonly signal?: AbortSignal;
}

interface DecisionServiceOptions {
	readonly utility: UtilityInferenceServiceShape;
	readonly defaultProfileId?: InferenceProfileId;
	readonly capabilities?: () => Partial<ModelCapabilities>;
	readonly typedDecisionsPort?: TypedDecisionsPort;
	readonly chunkSize?: number;
}

interface DecisionServiceShape {
	readonly decide: (
		request: DecisionRequest,
		options?: DecisionCallOptions,
	) => Effect.Effect<DecisionResult, DecisionError>;
}

class DecisionService extends Context.Service<DecisionService, DecisionServiceShape>()(
	"@hudson/inference/DecisionService",
) {}

function validateDecisionInputs(
	request: DecisionRequest,
	chunkSize: number,
): Effect.Effect<DecisionRequest, DecisionError> {
	return Effect.gen(function* () {
		if (
			!Number.isSafeInteger(chunkSize) ||
			chunkSize < 1 ||
			chunkSize > UTILITY_DECISION_CHUNK_SIZE
		) {
			return yield* new DecisionError({
				code: "invalid_input",
				message: `Decision chunkSize must be an integer between 1 and ${UTILITY_DECISION_CHUNK_SIZE}`,
			});
		}

		if (request.questions.length < 1 || request.questions.length > MAX_DECISION_QUESTIONS) {
			return yield* new DecisionError({
				code: "invalid_question_count",
				message: `Decision requests require between 1 and ${MAX_DECISION_QUESTIONS} questions (received ${request.questions.length})`,
			});
		}

		const seenNames = new Set<string>();
		for (const question of request.questions) {
			if (!question.name.trim()) {
				return yield* new DecisionError({
					code: "invalid_input",
					message: "Decision question name must be non-empty",
				});
			}
			if (seenNames.has(question.name)) {
				return yield* new DecisionError({
					code: "duplicate_question_name",
					message: `Duplicate decision question name: ${question.name}`,
				});
			}
			seenNames.add(question.name);
		}

		return yield* validateDecisionRequest(request).pipe(
			Effect.mapError(
				(error) =>
					new DecisionError({
						code: "invalid_input",
						message: error.message,
					}),
			),
		);
	});
}

function toUtilityMessages(messages: readonly DecisionBatchMessage[]): readonly UtilityMessage[] {
	return messages.map((message) => ({
		role: message.role,
		content: message.content,
	}));
}

function toJsonSchemaRecord(schema: DecisionBatchSchema): Record<string, unknown> {
	return {
		type: schema.type,
		properties: schema.properties,
		required: schema.required,
		additionalProperties: schema.additionalProperties,
	};
}

function alignTypedAnswers(
	questions: readonly DecisionQuestion[],
	answers: readonly DecisionAnswer[],
): readonly DecisionAnswer[] {
	const byName = new Map<string, DecisionAnswer>();
	for (const answer of answers) {
		if (!byName.has(answer.name)) {
			byName.set(answer.name, answer);
		}
	}
	return questions.map(
		(question): DecisionAnswer =>
			byName.get(question.name) ?? { type: "refusal", name: question.name },
	);
}

function mapUtilityFailure(error: UtilityError): DecisionError {
	return new DecisionError({
		code: "utility_failed",
		message: `Decision utility completion failed (${error.code}): ${error.message}`,
	});
}

export function makeDecisionService(
	options: DecisionServiceOptions,
): Effect.Effect<DecisionServiceShape> {
	const defaultChunkSize = options.chunkSize ?? UTILITY_DECISION_CHUNK_SIZE;

	const decideImpl = (
		request: DecisionRequest,
		callOptions?: DecisionCallOptions,
	): Effect.Effect<DecisionResult, DecisionError> =>
		Effect.gen(function* () {
			if (callOptions?.signal?.aborted) {
				return yield* new DecisionError({
					code: "utility_failed",
					message: "Decision request aborted before dispatch",
				});
			}

			const effectiveChunkSize = callOptions?.chunkSize ?? defaultChunkSize;
			const validated = yield* validateDecisionInputs(request, effectiveChunkSize);

			const mergedCapabilities: Partial<ModelCapabilities> = {
				...(options.capabilities?.() ?? {}),
				...(callOptions?.capabilities ?? {}),
			};

			const typedPort = options.typedDecisionsPort;
			if (mergedCapabilities.typedDecisions === "yes" && typedPort !== undefined) {
				const typedAnswers = yield* typedPort.decide(
					validated,
					callOptions?.signal !== undefined ? { signal: callOptions.signal } : undefined,
				);
				return {
					answers: alignTypedAnswers(validated.questions, typedAnswers),
					transport: "typed_decisions",
					chunks: 1,
				};
			}

			const cacheKey = validated.cacheKey ?? `decide:${validated.type}`;
			const profileId =
				(validated.profileId as InferenceProfileId | undefined) ?? options.defaultProfileId;
			const threadId = validated.threadId as ThreadId | undefined;
			const batches = chunkDecisionQuestions(validated.questions, effectiveChunkSize);
			const answers: DecisionAnswer[] = [];

			for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
				if (callOptions?.signal?.aborted) {
					return yield* new DecisionError({
						code: "utility_failed",
						message: `Decision request aborted at chunk ${batchIndex}`,
					});
				}
				const slice = batches[batchIndex];
				if (slice === undefined || slice.length === 0) {
					continue;
				}
				const batchMessages = buildDecisionBatchMessages(
					validated.input,
					slice,
					validated.systemInstructions,
				);
				const batchSchema = buildDecisionBatchSchema(slice);
				const completion = yield* options.utility
					.complete<Record<string, unknown>>({
						purpose: validated.purpose,
						formatName: `decision_${validated.type}`,
						schema: toJsonSchemaRecord(batchSchema),
						messages: toUtilityMessages(batchMessages),
						cacheKey,
						...(callOptions?.model !== undefined ? { model: callOptions.model } : {}),
						...(profileId !== undefined ? { profileId } : {}),
						...(threadId !== undefined ? { threadId } : {}),
						...(validated.runId !== undefined ? { runId: validated.runId } : {}),
						...(Object.keys(mergedCapabilities).length > 0
							? { capabilities: mergedCapabilities }
							: {}),
						...(callOptions?.backgroundConsentVersion !== undefined
							? { backgroundConsentVersion: callOptions.backgroundConsentVersion }
							: {}),
						...(callOptions?.signal !== undefined ? { signal: callOptions.signal } : {}),
					})
					.pipe(Effect.mapError(mapUtilityFailure));

				const normalized = parseDecisionBatchAnswers(slice, completion.output);
				for (const answer of normalized) {
					answers.push(answer);
				}
			}

			return {
				answers,
				transport: "utility_responses",
				chunks: batches.length,
			};
		});

	return Effect.succeed({ decide: decideImpl });
}

export function decide(
	request: DecisionRequest,
	options?: DecisionCallOptions,
): Effect.Effect<DecisionResult, DecisionError, DecisionService> {
	return Effect.flatMap(DecisionService, (service) => service.decide(request, options));
}

interface DecisionServiceLayerOptions {
	readonly defaultProfileId?: InferenceProfileId;
	readonly capabilities?: () => Partial<ModelCapabilities>;
	readonly typedDecisionsPort?: TypedDecisionsPort;
	readonly chunkSize?: number;
}

export function DecisionServiceLive(
	options?: DecisionServiceLayerOptions,
): Layer.Layer<DecisionService, never, UtilityInferenceService> {
	return Layer.effect(
		DecisionService,
		Effect.gen(function* () {
			const utility = yield* UtilityInferenceService;
			return yield* makeDecisionService({
				utility,
				...(options?.defaultProfileId !== undefined
					? { defaultProfileId: options.defaultProfileId }
					: {}),
				...(options?.capabilities !== undefined ? { capabilities: options.capabilities } : {}),
				...(options?.typedDecisionsPort !== undefined
					? { typedDecisionsPort: options.typedDecisionsPort }
					: {}),
				...(options?.chunkSize !== undefined ? { chunkSize: options.chunkSize } : {}),
			});
		}),
	);
}
