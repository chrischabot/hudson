import {
	type RegisteredTool,
	type ToolExecutionContext,
	ToolExecutionError,
} from "@hudson/agent/types";
import { next, type ScheduleSpec, ScheduleSpecSchema } from "@hudson/events/schedule";
import { type BoundedThreadTimer, threadTimerNamespace } from "@hudson/events/time-tools";
import type { ConversationId } from "@hudson/protocol/ids";
import type { ThreadEngineService } from "@hudson/runner/types";
import type { JournalOp, ThreadJournalService } from "@hudson/store/journal";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

const TimerRow = Schema.Struct({
	id: Schema.String,
	conversationId: Schema.Number,
	callId: Schema.String,
	schedule: ScheduleSpecSchema,
	timezone: Schema.String,
	payload: Schema.String,
	state: Schema.Literals(["active", "paused", "ended"]),
	createdAt: Schema.Number,
	nextAt: Schema.NullOr(Schema.Number),
	runs: Schema.Number,
	runLimit: Schema.optionalKey(Schema.Number),
	endsAt: Schema.optionalKey(Schema.Number),
});
type TimerRow = Schema.Schema.Type<typeof TimerRow>;
const TimerDocument = Schema.fromJsonString(Schema.Struct({ timers: Schema.Array(TimerRow) }));
const decodeDocument = Schema.decodeUnknownSync(TimerDocument);

const DOCUMENT_KEY = {
	kind: "hudson.timers",
	scopeKind: "thread",
	ownerId: 0,
	isFamily: false,
} as const;
const PAGE = 50;

type Draft = { timers: TimerRow[] };
type TimerControl = "pause" | "resume" | "remove";

const readTimers = (journal: ThreadJournalService) =>
	journal.read((tx) => {
		const doc = tx.getOpenDocument(DOCUMENT_KEY);
		if (!doc) return { documentId: undefined, timers: [] as TimerRow[] };
		const revision = tx.get<{ payload_json: string }>(
			"SELECT payload_json FROM thread_doc_revisions WHERE document_id = ? ORDER BY seq DESC LIMIT 1",
			doc.id,
		);
		return {
			documentId: doc.id,
			timers: revision ? [...decodeDocument(revision.payload_json).timers] : [],
		};
	});

const writeTimers = (
	journal: ThreadJournalService,
	documentId: number | undefined,
	timers: readonly TimerRow[],
) => {
	const payloadJson = JSON.stringify({ timers });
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

const nextSlot = (timer: TimerRow, after: number): number | null => {
	const at = next(timer.schedule, after, timer.timezone, {
		createdAt: timer.createdAt,
		id: timer.id,
	});
	if (at === null) return null;
	if (timer.endsAt !== undefined && at > timer.endsAt) return null;
	if (timer.runLimit !== undefined && timer.runs >= timer.runLimit) return null;
	return at;
};

export const nextTimerDue = (journal: ThreadJournalService) =>
	readTimers(journal).pipe(
		Effect.map(({ timers }) =>
			timers.reduce<number | null>(
				(min, timer) =>
					timer.state === "active" && timer.nextAt !== null && (min === null || timer.nextAt < min)
						? timer.nextAt
						: min,
				null,
			),
		),
	);

export const makeThreadTimers = (journal: ThreadJournalService, timezone: string) => {
	const lock = Semaphore.makeUnsafe(1);
	const update = <A>(change: (draft: Draft) => A) =>
		lock.withPermits(1)(
			Effect.gen(function* () {
				const current = yield* readTimers(journal);
				const before = JSON.stringify(current.timers);
				const draft: Draft = { timers: current.timers };
				const result = change(draft);
				if (JSON.stringify(draft.timers) !== before)
					yield* writeTimers(journal, current.documentId, draft.timers);
				return result;
			}),
		);

	const namespace = threadTimerNamespace<Draft, number, ToolExecutionContext>({
		timezone,
		create: () => Promise.reject(new Error("Thread timers are written through createScheduled")),
		createScheduled: (draft, conversationId, definition: BoundedThreadTimer, createdAt) => {
			if (draft.timers.some((timer) => timer.id === definition.id))
				return Promise.resolve({ id: definition.id, created: false });
			const row: TimerRow = {
				id: definition.id,
				conversationId,
				callId: "",
				schedule: definition.schedule,
				timezone: definition.timezone,
				payload: definition.payload,
				state: "active",
				createdAt,
				nextAt: null,
				runs: 0,
				...(definition.runLimit === undefined ? {} : { runLimit: definition.runLimit }),
				...(definition.endsAt === undefined ? {} : { endsAt: definition.endsAt }),
			};
			const nextAt = nextSlot(row, createdAt);
			draft.timers.push({ ...row, nextAt, state: nextAt === null ? "ended" : "active" });
			return Promise.resolve({ id: definition.id, created: true });
		},
		list: (conversationId) =>
			Effect.runPromise(readTimers(journal)).then(({ timers }) =>
				timers
					.filter((timer) => timer.conversationId === conversationId && timer.state !== "ended")
					.map((timer) => ({
						id: timer.id,
						state: timer.state,
						schedule: timer.schedule,
						text: timer.payload,
						...(timer.nextAt === null ? {} : { nextAt: new Date(timer.nextAt).toISOString() }),
					})),
			),
		cancel: (id) =>
			Effect.runPromise(
				update((draft) => {
					draft.timers = draft.timers.map((timer) =>
						timer.id === id ? { ...timer, state: "ended" as const, nextAt: null } : timer,
					);
					return "cancelled";
				}),
			),
	});

	const tools: readonly RegisteredTool[] = namespace.tools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters as Record<string, unknown>,
		policy: {
			namespace: "time",
			replay: tool.replay,
			readOnly: tool.replay === "read",
			untrusted: false,
			deferred: true,
		},
		execute: (args, ctx) =>
			tool
				.executeEffect(
					args,
					{
						callId: ctx.callId,
						conversationId: ctx.conversationId,
						now: () => Date.now(),
						memo: (_name, candidate) =>
							Effect.runPromise(readTimers(journal)).then(
								({ timers }) =>
									timers.find(
										(timer) =>
											timer.conversationId === ctx.conversationId && timer.callId === ctx.callId,
									)?.createdAt ?? candidate,
							),
						commit: (action, context) =>
							Effect.runPromise(
								lock.withPermits(1)(
									Effect.gen(function* () {
										const current = yield* readTimers(journal);
										const draft: Draft = { timers: [...current.timers] };
										const count = draft.timers.length;
										const result = yield* Effect.promise(() => action(draft));
										if (draft.timers.length !== count)
											yield* writeTimers(
												journal,
												current.documentId,
												draft.timers.map((timer, index) =>
													index >= count ? { ...timer, callId: context.callId } : timer,
												),
											);
										return result;
									}),
								),
							),
					},
					ctx,
				)
				.pipe(
					Effect.map((result) => ({
						content: [{ type: "text" as const, text: `${result.header}\n${result.body}` }],
					})),
					Effect.mapError(
						(error) =>
							new ToolExecutionError({
								code: error.code === "execution_failed" ? "failed" : "invalid_arguments",
								toolName: tool.name,
								message: error.message,
							}),
					),
				),
	}));

	const fireDue = (
		engine: Pick<ThreadEngineService, "deliver">,
		nowMs: number,
	): Effect.Effect<number, unknown> =>
		lock.withPermits(1)(
			Effect.gen(function* () {
				const current = yield* readTimers(journal);
				let fired = 0;
				const timers: TimerRow[] = [];
				for (const timer of current.timers) {
					if (timer.state !== "active" || timer.nextAt === null || timer.nextAt > nowMs) {
						timers.push(timer);
						continue;
					}
					const delivered = yield* engine.deliver({
						requestId: `timer:${timer.id}:${timer.nextAt}`,
						conversationId: timer.conversationId as ConversationId,
						kind: "input",
						whenBusy: "follow_up",
						onAbort: "keep",
						text: timer.payload,
						sender: { kind: "timer", id: timer.id },
					});
					fired += 1;
					const ran = { ...timer, runs: timer.runs + 1 };
					const nextAt = delivered.placed === "rejected" ? null : nextSlot(ran, nowMs);
					timers.push({ ...ran, nextAt, state: nextAt === null ? "ended" : "active" });
				}
				if (fired > 0) yield* writeTimers(journal, current.documentId, timers);
				return fired;
			}),
		);

	const list = (after: string | undefined) =>
		readTimers(journal).pipe(
			Effect.map(({ timers }) => {
				const visible = timers
					.filter((timer) => timer.state !== "ended")
					.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
				const start = after === undefined ? 0 : visible.findIndex((t) => t.id === after) + 1;
				const page = visible.slice(start, start + PAGE);
				return {
					rows: page.map((timer) => ({
						id: timer.id,
						name: timer.payload.slice(0, 80),
						creator: "agent",
						state: timer.state,
						schedule: timer.schedule as ScheduleSpec,
						timezone: timer.timezone,
						...(timer.nextAt === null ? {} : { nextAt: timer.nextAt }),
					})),
					...(start + PAGE < visible.length ? { next: page.at(-1)?.id ?? "" } : {}),
				};
			}),
		);

	const control = (id: string, action: TimerControl, nowMs: number) =>
		update((draft) => {
			let state = "absent";
			draft.timers = draft.timers.map((timer) => {
				if (timer.id !== id) return timer;
				const changed: TimerRow =
					action === "remove"
						? { ...timer, state: "ended", nextAt: null }
						: action === "pause" && timer.state === "active"
							? { ...timer, state: "paused" }
							: action === "resume" && timer.state === "paused"
								? (() => {
										const nextAt = nextSlot(timer, nowMs);
										return { ...timer, nextAt, state: nextAt === null ? "ended" : "active" };
									})()
								: timer;
				state = changed.state;
				return changed;
			});
			return { state };
		});

	return { tools, fireDue, list, control };
};

export type ThreadTimers = ReturnType<typeof makeThreadTimers>;
