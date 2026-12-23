import { ConversationId, type ThreadId } from "@hudson/protocol/ids";
import type { ExternalLivePartial } from "@hudson/runner/external-runtime";
import { type HudsonLiveViewState, type LiveViewEvent, RunnerError } from "@hudson/runner/types";
import type { ThreadJournalService } from "@hudson/store/journal";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const conversationIdOf = Schema.decodeUnknownSync(ConversationId);

export interface ExternalLive {
	readonly publish: (partial: ExternalLivePartial | undefined) => Effect.Effect<void>;
	readonly state: (
		activeTask: (conversationId: number) => number | undefined,
	) => Effect.Effect<HudsonLiveViewState, RunnerError>;
	readonly subscribe: () => Stream.Stream<LiveViewEvent>;
}

export const makeExternalLive = (threadId: ThreadId, journal: ThreadJournalService) =>
	Effect.gen(function* () {
		const changes = yield* Effect.acquireRelease(PubSub.sliding<LiveViewEvent>(1), PubSub.shutdown);
		let latest: ExternalLivePartial | undefined;
		let rev = 0;

		const read: ExternalLive["state"] = (activeTask) =>
			journal
				.read((tx): HudsonLiveViewState => {
					const meta = tx.getMeta();
					const conversationId = conversationIdOf(meta.active_conversation_id);
					const partial = latest?.conversationId === conversationId ? latest : undefined;
					const activeRunTaskId = partial?.taskId ?? activeTask(conversationId);
					const count = (sql: string, ...params: readonly (string | number)[]) =>
						tx.get<{ readonly n: number }>(sql, ...params)?.n ?? 0;
					return {
						threadId,
						conversationId,
						rev,
						cursor: {
							epoch: meta.placement_epoch,
							live: rev,
							head: count(
								"SELECT COALESCE(MAX(id),0) AS n FROM thread_entries WHERE conversation_id=?",
								conversationId,
							),
						},
						streaming: partial?.streaming ?? activeRunTaskId !== undefined,
						activeToolCount: partial?.activeToolCount ?? 0,
						compacting: false,
						retrying: false,
						partialText: partial?.partialText ?? "",
						partialThinking: partial?.partialThinking ?? "",
						partialViews: [],
						...(activeRunTaskId !== undefined ? { activeRunTaskId } : {}),
						queuedCount: count(
							"SELECT COUNT(*) AS n FROM thread_tasks WHERE kind='hudson.external_run' AND status='queued'",
						),
						openInteractionCount: count(
							"SELECT COUNT(*) AS n FROM thread_interactions WHERE conversation_id=? AND status='open'",
							conversationId,
						),
					};
				})
				.pipe(
					Effect.mapError(
						(error) => new RunnerError({ code: "storage_failed", message: error.message }),
					),
				);

		return {
			publish: (partial) =>
				Effect.suspend(() => {
					latest = partial;
					rev += 1;
					return read(() => undefined);
				}).pipe(
					Effect.flatMap((snapshot) =>
						PubSub.publish(changes, { rev: snapshot.rev, cursor: snapshot.cursor, snapshot }),
					),
					Effect.ignore,
				),
			state: read,
			subscribe: () => Stream.fromPubSub(changes),
		} satisfies ExternalLive;
	});
