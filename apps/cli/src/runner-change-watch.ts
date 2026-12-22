import { deriveUuidv7ForCause } from "@hudson/shared/identity";
import type { JournalOp, ThreadJournalService } from "@hudson/store/journal";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

export const CHANGE_WATCH_CADENCE_MS = 120_000;
const SEEN_LIMIT = 512;
const LINE_LIMIT = 20;
const EXCERPT = 240;
const FAILED = new Set(["failure", "timed_out", "cancelled", "action_required"]);

const WatchRow = Schema.Struct({
	conversationId: Schema.Int,
	repositoryId: Schema.String,
	number: Schema.Int,
	url: Schema.String,
	generation: Schema.Int,
	nextAt: Schema.Number,
	seen: Schema.Array(Schema.String),
});
type WatchRow = Schema.Schema.Type<typeof WatchRow>;
const WatchDocument = Schema.fromJsonString(
	Schema.Struct({ generation: Schema.Int, watches: Schema.Array(WatchRow) }),
);
const decodeDocument = Schema.decodeUnknownSync(WatchDocument);

const DOCUMENT_KEY = {
	kind: "hudson.change-watches",
	scopeKind: "thread",
	ownerId: 0,
	isFamily: false,
} as const;

interface WatchedChange {
	readonly url: string;
	readonly state: string;
	readonly conflict: boolean;
	readonly head: { readonly sha: string };
	readonly checks: readonly {
		readonly name: string;
		readonly status: string;
		readonly log?: string;
	}[];
	readonly reviews: readonly {
		readonly id?: string;
		readonly author: string;
		readonly state: string;
		readonly body?: string;
	}[];
	readonly unresolvedThreads: readonly {
		readonly id: string;
		readonly path?: string;
		readonly comments: readonly {
			readonly id: string;
			readonly author: string;
			readonly body: string;
		}[];
	}[];
}

interface ChangeReader {
	readonly repositoryId: Effect.Effect<string | undefined, unknown>;
	readonly load: (number: number) => Effect.Effect<WatchedChange, unknown>;
}

type Ask = (
	method: string,
	params: Record<string, unknown>,
) => Effect.Effect<Option.Option<unknown>>;

const excerpt = (text: string) => {
	const flat = text.replace(/\s+/gu, " ").trim();
	return flat.length > EXCERPT ? `${flat.slice(0, EXCERPT - 1)}…` : flat;
};

const signals = (change: WatchedChange) => {
	const found = new Map<string, string>();
	for (const check of change.checks)
		if (FAILED.has(check.status))
			found.set(
				`check:${change.head.sha}:${check.name}:${check.status}`,
				`Check "${check.name}" ended ${check.status}${check.log ? `: ${excerpt(check.log)}` : "."}`,
			);
	if (change.conflict)
		found.set(
			`conflict:${change.head.sha}`,
			"The change request now conflicts with its base branch.",
		);
	for (const review of change.reviews) {
		if (review.state === "CHANGES_REQUESTED" || (review.state === "COMMENTED" && review.body)) {
			const reviewKey = review.id
				? `review:${review.id}`
				: `review:${review.author}:${review.state}:${excerpt(review.body ?? "")}`;
			found.set(
				reviewKey,
				`${review.author} left a review (${review.state})${review.body ? `: ${excerpt(review.body)}` : "."}`,
			);
		}
	}
	for (const thread of change.unresolvedThreads)
		for (const comment of thread.comments)
			found.set(
				`comment:${comment.id}`,
				`${comment.author} commented${thread.path ? ` on ${thread.path}` : ""}: ${excerpt(comment.body)}`,
			);
	return found;
};

const accepted = (reply: Option.Option<unknown>) =>
	Option.match(reply, {
		onNone: () => undefined,
		onSome: (value) =>
			typeof value === "object" && value !== null && "active" in value
				? (value as { active: unknown }).active === true
				: undefined,
	});

export const nextChangeWatchDue = (journal: ThreadJournalService) =>
	read(journal).pipe(
		Effect.map(({ watches }) =>
			watches.reduce<number | null>(
				(min, watch) => (min === null || watch.nextAt < min ? watch.nextAt : min),
				null,
			),
		),
	);

const read = (journal: ThreadJournalService) =>
	journal.read((tx) => {
		const doc = tx.getOpenDocument(DOCUMENT_KEY);
		const revision = doc
			? tx.get<{ payload_json: string }>(
					"SELECT payload_json FROM thread_doc_revisions WHERE document_id = ? ORDER BY seq DESC LIMIT 1",
					doc.id,
				)
			: undefined;
		const decoded = revision ? decodeDocument(revision.payload_json) : undefined;
		return {
			documentId: doc?.id,
			generation: decoded?.generation ?? 0,
			watches: decoded ? [...decoded.watches] : ([] as WatchRow[]),
		};
	});

const write = (
	journal: ThreadJournalService,
	documentId: number | undefined,
	generation: number,
	watches: readonly WatchRow[],
) => {
	const payloadJson = JSON.stringify({ generation, watches });
	const op: JournalOp =
		documentId === undefined
			? {
					_tag: "CreateDocument",
					...DOCUMENT_KEY,
					historyMode: "latest",
					forkMode: "initial",
					initialPayloadJson: payloadJson,
				}
			: { _tag: "WriteDocRevision", documentId, revKind: "base", payloadJson };
	return journal
		.commitBatch([op], () => undefined)
		.pipe(
			Effect.flatMap((result) =>
				result._tag === "PartialPrefix"
					? Effect.fail(new Error(result.reason.message))
					: Effect.void,
			),
		);
};

export const makeChangeWatches = (input: {
	readonly threadId: string;
	readonly journal: ThreadJournalService;
	readonly ask: Ask;
}) => {
	const lock = Semaphore.makeUnsafe(1);
	const same = (watch: WatchRow, repositoryId: string, number: number) =>
		watch.repositoryId === repositoryId && watch.number === number;
	const requestId = (at: number, step: string, ...parts: readonly string[]) =>
		deriveUuidv7ForCause(at, `hudson/change-watch/${step}/v1`, input.threadId, ...parts);

	const toggle = (request: {
		readonly conversationId: number;
		readonly repositoryId: string;
		readonly number: number;
		readonly url: string;
		readonly on: boolean;
		readonly createdMs: number;
		readonly taskId: number;
		readonly callId: string;
		readonly now: number;
		readonly change?: WatchedChange;
	}) =>
		lock.withPermits(1)(
			Effect.gen(function* () {
				const state = yield* read(input.journal);
				const generation = state.generation + 1;
				const reply = yield* input.ask("changeWatch.register", {
					conversationId: request.conversationId,
					repositoryId: request.repositoryId,
					number: request.number,
					requestId: yield* requestId(
						request.createdMs,
						"register",
						String(request.taskId),
						request.callId,
					),
					generation,
					active: request.on,
				});
				const active = accepted(reply);
				if (active === undefined) return undefined;
				const others = state.watches.filter(
					(watch) => !same(watch, request.repositoryId, request.number),
				);
				yield* write(
					input.journal,
					state.documentId,
					generation,
					active
						? [
								...others,
								{
									conversationId: request.conversationId,
									repositoryId: request.repositoryId,
									number: request.number,
									url: request.url,
									generation,
									nextAt: request.now + CHANGE_WATCH_CADENCE_MS,
									seen: request.change
										? [...signals(request.change).keys()].slice(-SEEN_LIMIT)
										: [],
								},
							]
						: others,
				);
				return active;
			}),
		);

	let reader: ChangeReader | undefined;
	const attach = (next: ChangeReader) => {
		reader = next;
	};

	const sweepDue = (now: number) =>
		lock.withPermits(1)(
			Effect.gen(function* () {
				const state = yield* read(input.journal);
				const due = state.watches.filter((watch) => watch.nextAt <= now);
				if (due.length === 0) return 0;
				const source = reader;
				const bound = source
					? yield* source.repositoryId.pipe(Effect.option, Effect.map(Option.getOrUndefined))
					: undefined;
				let generation = state.generation;
				let woke = 0;
				const kept: WatchRow[] = state.watches.filter((watch) => watch.nextAt > now);
				const later = (watch: WatchRow, seen = watch.seen): WatchRow => ({
					...watch,
					seen,
					nextAt: now + CHANGE_WATCH_CADENCE_MS,
				});
				const retire = (watch: WatchRow) =>
					Effect.gen(function* () {
						generation += 1;
						yield* input.ask("changeWatch.register", {
							conversationId: watch.conversationId,
							repositoryId: watch.repositoryId,
							number: watch.number,
							requestId: yield* requestId(
								now,
								"retire",
								watch.repositoryId,
								String(watch.number),
								String(generation),
							),
							generation,
							active: false,
						});
					});
				for (const watch of due) {
					const ids = [watch.repositoryId, String(watch.number), String(watch.nextAt)] as const;
					const swept = accepted(
						yield* input.ask("changeWatch.sweep", {
							conversationId: watch.conversationId,
							repositoryId: watch.repositoryId,
							number: watch.number,
							requestId: yield* requestId(now, "sweep", ...ids),
						}),
					);
					if (swept === false) continue;
					if (swept === undefined) {
						kept.push(later(watch));
						continue;
					}
					if (bound !== watch.repositoryId) {
						if (bound !== undefined) yield* retire(watch);
						else kept.push(later(watch));
						continue;
					}
					const change = source
						? yield* source.load(watch.number).pipe(Effect.option)
						: Option.none<WatchedChange>();
					if (Option.isNone(change)) {
						kept.push(later(watch));
						continue;
					}
					if (change.value.state !== "open") {
						yield* retire(watch);
						continue;
					}
					const found = signals(change.value);
					const fresh = [...found].filter(([key]) => !watch.seen.includes(key));
					const seen = [...new Set([...watch.seen, ...found.keys()])].slice(-SEEN_LIMIT);
					if (fresh.length === 0) {
						kept.push(later(watch, seen));
						continue;
					}
					const lines = fresh.slice(0, LINE_LIMIT).map(([, line]) => `- ${line}`);
					if (fresh.length > LINE_LIMIT) lines.push(`- …and ${fresh.length - LINE_LIMIT} more.`);
					const reply = accepted(
						yield* input.ask("changeWatch.input", {
							conversationId: watch.conversationId,
							repositoryId: watch.repositoryId,
							number: watch.number,
							requestId: yield* requestId(now, "input", ...ids, String(watch.generation)),
							text: [
								`Change request #${watch.number} (${watch.url}) needs attention:`,
								...lines,
								"Read via change_request_read. Watch off; re-enable with watch_change_request once you've responded.",
							].join("\n"),
						}),
					);
					if (reply === undefined) kept.push(later(watch));
					else woke += 1;
				}
				yield* write(input.journal, state.documentId, generation, kept);
				return woke;
			}),
		);

	return { toggle, sweepDue, attach };
};

export type ChangeWatches = ReturnType<typeof makeChangeWatches>;
