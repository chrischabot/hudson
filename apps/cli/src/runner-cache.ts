import {
	type CacheObservation,
	measureRequestCacheFrame,
	observeCacheBreak,
} from "@hudson/agent/layout";
import type {
	InferenceProviderService,
	InferenceRequest,
	InferenceRequestFrame,
} from "@hudson/inference/types";
import type { ThreadJournalService } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

const TURN_REQUEST = /^.+:turn:(\d+):g\d+:a\d+$/u;
const SESSION = /^.+:(\d+)$/u;

const wirePayload = (request: InferenceRequest) => ({
	...(request.instructions !== undefined ? { instructions: request.instructions } : {}),
	...(request.tools !== undefined ? { tools: request.tools } : {}),
	...(request.toolChoice !== undefined ? { tool_choice: request.toolChoice } : {}),
	...(request.reasoningEffort !== undefined ? { reasoning: request.reasoningEffort } : {}),
	...(request.serviceTier !== undefined ? { service_tier: request.serviceTier } : {}),
	...(request.promptCacheKey !== undefined ? { prompt_cache_key: request.promptCacheKey } : {}),
	input: request.messages,
});

export const watchCacheBreaks = (
	provider: InferenceProviderService,
	journal: ThreadJournalService,
): InferenceProviderService => {
	const previousFor = (conversationId: number) =>
		journal
			.read((tx) =>
				tx.get<{ readonly detail_json: string }>(
					"SELECT detail_json FROM thread_events WHERE kind = 'cache_observation' AND json_extract(detail_json, '$.conversationId') = ? ORDER BY id DESC LIMIT 1",
					conversationId,
				),
			)
			.pipe(
				Effect.map((row) =>
					row
						? (JSON.parse(row.detail_json) as CacheObservation & { readonly requestId: string })
						: undefined,
				),
			);

	const settle = (
		request: InferenceRequest,
		ids: { readonly conversationId: number; readonly taskId: number },
		finalized: InferenceRequestFrame | undefined,
		startedAt: number,
		completed: {
			readonly inputTokens: number;
			readonly cachedTokens: number | null;
			readonly model: string;
		},
	) =>
		Effect.gen(function* () {
			const previous = yield* previousFor(ids.conversationId);
			if (previous?.requestId === request.requestId) return;
			const epoch = request.prefixEpoch ?? 0;
			const frame = finalized
				? {
						bytes: finalized.byteLength,
						sections: Object.entries(finalized.sectionDigests).map(([name, hash]) => ({
							name,
							hash,
						})),
						entries: finalized.itemDigests.map((hash, index) => ({
							name: `entry[${index}]`,
							hash,
						})),
					}
				: measureRequestCacheFrame(request.model, wirePayload(request), { epoch });
			const at = yield* Clock.currentTimeMillis;
			const current: CacheObservation = {
				model: completed.model,
				epoch,
				at,
				startedAt,
				aborted: false,
				inputTokens: completed.inputTokens,
				cachedTokens: completed.cachedTokens,
				sections: frame.sections,
				entries: frame.entries,
			};
			const broke = observeCacheBreak(previous, current);
			yield* journal.commitBatch(
				[
					{
						_tag: "RecordEvent",
						kind: "cache_observation",
						detailJson: JSON.stringify({ ...current, ...ids, requestId: request.requestId }),
					},
					...(broke
						? [
								{
									_tag: "AppendEntry" as const,
									conversationId: ids.conversationId,
									kind: "notice" as const,
									byTaskId: ids.taskId,
									payloadJson: JSON.stringify({
										v: 1,
										kind: "cache_break",
										taskId: ids.taskId,
										requestId: request.requestId,
										model: completed.model,
										reason: broke.reason,
										...(broke.detail ? { detail: broke.detail } : {}),
										inputTokens: completed.inputTokens,
										previousInputTokens: previous?.inputTokens,
										cachedTokens: completed.cachedTokens,
										cacheKeyPresent: frame.sections.some(
											(section) => section.name === "prompt_cache_key",
										),
										bytes: frame.bytes,
									}),
								},
							]
						: []),
				],
				() => undefined,
			);
		});

	return {
		...provider,
		stream: (request) => {
			const task = TURN_REQUEST.exec(request.requestId);
			const session = request.sessionId ? SESSION.exec(request.sessionId) : null;
			if (request.purpose !== "turn" || !task?.[1] || !session?.[1])
				return provider.stream(request);
			const ids = { conversationId: Number(session[1]), taskId: Number(task[1]) };
			return Stream.unwrap(
				Effect.gen(function* () {
					const startedAt = yield* Clock.currentTimeMillis;
					return provider.stream(request).pipe(
						Stream.tap((event) =>
							event._tag === "ResponseCompleted" && event.usage.inputTokens !== null
								? settle(request, ids, event.requestFrame, startedAt, {
										model: event.model,
										inputTokens: event.usage.inputTokens,
										cachedTokens: event.usage.cachedTokens,
									}).pipe(
										Effect.catchCause((cause) =>
											Effect.logWarning("Cache observation was not recorded", cause),
										),
									)
								: Effect.void,
						),
					);
				}),
			);
		},
	};
};
