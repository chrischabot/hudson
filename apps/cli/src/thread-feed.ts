import type { AccountScopeKey, ClientPersistenceService, TranscriptEntry } from "@hudson/client";
import * as Effect from "effect/Effect";

export type ThreadFeedEvent =
	| { kind: "history"; entries: readonly TranscriptEntry[] }
	| { kind: "delta"; text: string }
	| { kind: "end" };

export const threadFeedKey = (threadId: string, seq: number) => `thread-feed/${threadId}/${seq}`;

export async function followThreadFeed(
	persistence: ClientPersistenceService,
	scope: AccountScopeKey,
	threadId: string,
	signal: AbortSignal,
	deliver: (event: ThreadFeedEvent, seq: number) => Promise<void>,
) {
	for (let seq = 1; ; ) {
		signal.throwIfAborted();
		const event = await Effect.runPromise(
			persistence.readQuery<ThreadFeedEvent>(scope, threadFeedKey(threadId, seq)),
		);
		if (event === null) {
			await Bun.sleep(8);
			continue;
		}
		await deliver(event, seq++);
		if (event.kind === "end") return;
	}
}
