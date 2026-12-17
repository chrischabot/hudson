import { mintUuidv7 } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";
import {
	type InferenceContentPart,
	type InferenceProviderError,
	type InferenceProviderService,
	type InferenceRequest,
	type InferenceResponse,
	InferenceRetryDeferred,
	type InferenceStreamEvent,
	type StopReason,
	type UsageAttemptBegin,
	type UsageLedgerService,
	type UsageMeasurement,
} from "../types.ts";

export const textEncoder = new TextEncoder();

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function tokenCountOrNull(value: unknown): number | null {
	if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
		return value;
	}
	return null;
}

export interface PendingToolCall {
	callId: string;
	name: string;
	argumentsJson: string;
	outputIndex: number;
	doneEmitted: boolean;
	toolKind?: "function" | "custom";
}

export function collectCompleteFromStream(
	stream: Stream.Stream<InferenceStreamEvent, InferenceProviderError>,
): Effect.Effect<InferenceResponse, InferenceProviderError> {
	return Effect.gen(function* () {
		let completed: InferenceResponse | undefined;
		yield* Stream.runForEach(stream, (event) =>
			Effect.sync(() => {
				if (event._tag === "ResponseCompleted") {
					completed = event.response;
				}
			}),
		);
		if (!completed) {
			return yield* Effect.fail(
				new InferenceRetryDeferred({
					reason: "stream_lost",
					retryAfterMs: 1_000,
					message: "Inference stream completed without a terminal response",
					partialDiscarded: false,
					retryOwner: "runner",
				}),
			);
		}
		return completed;
	});
}

export function meterProvider(
	inner: InferenceProviderService,
	ledger: Pick<UsageLedgerService, "beginAttempt" | "finishAttempt">,
	describe: (
		request: InferenceRequest,
	) => Omit<UsageAttemptBegin, "settlementKey" | "provider" | "modelSlug" | "prefixEpoch">,
): InferenceProviderService {
	const stream = (
		request: InferenceRequest,
	): Stream.Stream<InferenceStreamEvent, InferenceProviderError> =>
		Stream.unwrap(
			Effect.gen(function* () {
				const settlementKey = `utility:${request.requestId}:${yield* mintUuidv7}`;
				yield* ledger.beginAttempt({
					...describe(request),
					settlementKey,
					provider: inner.provider,
					modelSlug: request.model,
					prefixEpoch: request.prefixEpoch ?? 0,
				});
				let completed: { usage: UsageMeasurement; stop: StopReason } | undefined;
				return inner.stream(request).pipe(
					Stream.tap((event) =>
						Effect.sync(() => {
							if (event._tag === "ResponseCompleted")
								completed = { usage: event.usage, stop: event.stopReason };
						}),
					),
					Stream.onExit((exit) =>
						ledger.finishAttempt({
							settlementKey,
							outcome: completed
								? completed.stop === "stop" || completed.stop === "tool_calls"
									? "completed"
									: "incomplete"
								: Exit.hasInterrupts(exit)
									? "interrupted"
									: "failed",
							usage: completed?.usage ?? UNKNOWN_USAGE,
						}),
					),
				);
			}),
		);
	return {
		provider: inner.provider,
		stream,
		complete: (request) => collectCompleteFromStream(stream(request)),
	};
}

const UNKNOWN_USAGE: UsageMeasurement = {
	inputTokens: null,
	outputTokens: null,
	cachedTokens: null,
	reasoningTokens: null,
	totalTokens: null,
	estimatedPlanCredits: null,
	replay: false,
};

export const toolOutputImages = (content: readonly InferenceContentPart[]) => {
	const images: Extract<InferenceContentPart, { type: "image" }>[] = [];
	if (content[0]?.type !== "tool_result") return images;
	for (const part of content.slice(1)) {
		if (part.type !== "image") return [];
		if (part.dataBase64) images.push(part);
	}
	return images;
};
