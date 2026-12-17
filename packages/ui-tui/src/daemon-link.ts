import { readFile } from "node:fs/promises";
import {
	followThreadEntries,
	makeSspSession,
	type OutboxSendOutcome,
	type OutboxWirePort,
	roomTranscriptEntries,
	type SspSession,
	type StoredOutboxRecord,
	TransportError,
} from "@hudson/client";
import { dialUnixSsp } from "@hudson/platform/ssp-unix";
import { type SspResult, sspMethodTable } from "@hudson/protocol/ssp";
import type { ThreadSummary } from "@hudson/shared/conversation";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { HudsonTuiApp } from "./app.ts";
import { buildStrictTuiThreadCreatePayload } from "./payloads.ts";
import type { TuiPendingInteraction } from "./views.ts";

const DaemonDiscovery = Schema.Struct({
	ownerSock: Schema.String,
	ownerToken: Schema.String,
	hostId: Schema.String,
});

const SEND_DEADLINE = Duration.seconds(15);

const WIRE_METHODS: Readonly<Record<string, string>> = {
	"thread.message": "thread.submit",
	"thread.interrupt": "thread.interrupt",
	"interaction.answer": "interaction.answer",
};

type Row = Readonly<Record<string, unknown>>;

const asRow = (value: unknown): Row =>
	typeof value === "object" && value !== null ? (value as Row) : {};

const text = (value: unknown): string => (typeof value === "string" ? value : "");

const readDiscovery = (path: string) =>
	Effect.tryPromise({
		try: async () =>
			Schema.decodeUnknownSync(DaemonDiscovery)(JSON.parse(await readFile(path, "utf8"))),
		catch: () =>
			new TransportError({
				code: "daemon_unavailable",
				message: "The Hudson daemon is not running; start it with hudson daemon run",
				retryable: true,
			}),
	});

export const openDaemonSession = (
	daemonJsonPath: string,
): Effect.Effect<SspSession, TransportError, Scope.Scope> =>
	Effect.gen(function* () {
		const { hostId } = yield* readDiscovery(daemonJsonPath);
		return yield* makeSspSession({
			hostId,
			candidates: Effect.succeed([{ carrier: "unix", address: daemonJsonPath, hostId }]),
			dial: dialUnixSsp(() =>
				readDiscovery(daemonJsonPath).pipe(
					Effect.map((discovery) => ({ path: discovery.ownerSock, token: discovery.ownerToken })),
				),
			),
		});
	});

export const makeSspOutboxWire = (session: SspSession): OutboxWirePort => {
	const deliver = (record: StoredOutboxRecord): Effect.Effect<OutboxSendOutcome> =>
		session
			.mutate(
				WIRE_METHODS[record.operationKind] ?? record.operationKind,
				JSON.parse(record.payloadJson),
				record.requestId,
			)
			.pipe(
				Effect.timeoutOption(SEND_DEADLINE),
				Effect.map(
					(result): OutboxSendOutcome =>
						Option.isSome(result)
							? { kind: "applied", receipt: result.value }
							: { kind: "unknown" },
				),
				Effect.catch((error) =>
					Effect.succeed<OutboxSendOutcome>(
						error.retryable
							? { kind: "unknown", reason: error.message }
							: { kind: "rejected", reason: `${error.code}: ${error.message}` },
					),
				),
			);
	return {
		accepts: (record) => record.operationKind in WIRE_METHODS,
		send: deliver,
		reconcile: (record) =>
			deliver(record).pipe(
				Effect.map((outcome) => (outcome.kind === "conflict" ? { kind: "unknown" } : outcome)),
			),
	};
};

const decodeBody = (body: unknown): Row =>
	asRow(body instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(body)) : body);

const pendingInteractions = (raw: unknown, threadId: string): readonly TuiPendingInteraction[] =>
	(Array.isArray(asRow(raw).interactions) ? (asRow(raw).interactions as unknown[]) : [])
		.map(asRow)
		.filter((item) => item.status === "open" && typeof item.id === "string")
		.map((item) => {
			const payload = asRow(item.payload);
			const patterns = Array.isArray(payload.patterns) ? payload.patterns.map(String) : [];
			return {
				id: String(item.id),
				revision: typeof item.revision === "number" ? item.revision : 1,
				threadId,
				title: text(payload.title) || patterns.join(", ") || text(item.kind) || "Held call",
			};
		});

const followThread = (app: HudsonTuiApp, session: SspSession, threadId: string) =>
	Effect.gen(function* () {
		const snapshot = yield* app.snapshot();
		const conversation = snapshot.directory.threads.get(threadId)?.activeConversation ?? "1";
		const entries = followThreadEntries(session, { thread: threadId, after: 0 }).pipe(
			Stream.mapEffect((batch) =>
				app.ingestTranscriptEntries(threadId, roomTranscriptEntries(batch.entries)),
			),
			Stream.as(undefined),
		);
		const live = session.subscribe(`conversation:${threadId}:${conversation}`).pipe(
			Stream.mapEffect((frame) => {
				const body = decodeBody(frame.body);
				if (body.kind !== "live") return Effect.void;
				const partialText = text(body.partialText);
				const running =
					body.streaming === true ||
					typeof body.activeRunTaskId === "number" ||
					(typeof body.activeToolCount === "number" && body.activeToolCount > 0);
				return app.setLiveTail(
					threadId,
					running || partialText.length > 0
						? { text: partialText, streaming: body.streaming === true }
						: null,
				);
			}),
		);
		const interactions = session.subscribe(`thread:${threadId}`).pipe(
			Stream.buffer({ capacity: 1, strategy: "dropping" }),
			Stream.mapEffect(() =>
				session.read("interaction.list", { threadId }).pipe(
					Effect.flatMap((raw) =>
						app.setInteractions(threadId, pendingInteractions(raw, threadId)),
					),
					Effect.ignore,
				),
			),
		);
		yield* Stream.mergeAll([entries, live, interactions], { concurrency: "unbounded" }).pipe(
			Stream.runDrain,
			Effect.ignore,
		);
	});

export const linkHudsonTuiToDaemon = (
	app: HudsonTuiApp,
	session: SspSession,
	options?: { readonly threadId?: string | undefined },
): Effect.Effect<void, never, Scope.Scope> =>
	Effect.gen(function* () {
		const wire = makeSspOutboxWire(session);
		let directorySeq = 0;
		const refreshDirectory = session.read("thread.list", { limit: 500 }).pipe(
			Effect.flatMap((raw) => {
				const { threads } = Schema.decodeUnknownSync(
					sspMethodTable["thread.list"].result as Schema.Decoder<SspResult<"thread.list">>,
				)(raw);
				directorySeq += 1;
				return app.applyDirectoryPatch({
					seq: directorySeq,
					full: true,
					source: "remote",
					hostId: session.hostId,
					threads: threads as readonly ThreadSummary[],
				});
			}),
			Effect.ignore,
		);
		yield* refreshDirectory;
		yield* app.setThreadStarter(() =>
			session
				.mutate<{ readonly threadId?: unknown }>(
					"thread.create",
					buildStrictTuiThreadCreatePayload({}),
					`tui-thread-create-${mintUuidv7Sync()}`,
				)
				.pipe(
					Effect.flatMap((created) =>
						typeof created.threadId === "string"
							? refreshDirectory.pipe(Effect.as(created.threadId))
							: Effect.fail({ message: "the daemon did not say which thread it started" }),
					),
				),
		);
		if (options?.threadId !== undefined) yield* app.selectThread(options.threadId);
		else {
			const first = (yield* app.getDirectoryRows())[0];
			if (first !== undefined) yield* app.selectThread(first.threadId);
		}
		yield* session.subscribe("host:threads").pipe(
			Stream.runForEach(() => refreshDirectory),
			Effect.ignore,
			Effect.forkScoped,
		);
		yield* SubscriptionRef.changes(app.state).pipe(
			Stream.map((state) => state.activeThreadId),
			Stream.changes,
			Stream.switchMap((threadId) =>
				threadId === null ? Stream.empty : Stream.fromEffect(followThread(app, session, threadId)),
			),
			Stream.runDrain,
			Effect.forkScoped,
		);
		yield* Stream.merge(
			SubscriptionRef.changes(app.state).pipe(
				Stream.map((state) => state.pendingOutboxCount),
				Stream.changes,
			),
			Stream.tick(Duration.seconds(1)),
		).pipe(
			Stream.mapEffect(() =>
				app.snapshot().pipe(
					Effect.flatMap((state) =>
						state.pendingOutboxCount > 0 ? app.dispatchOutbox(wire) : Effect.void,
					),
					Effect.ignore,
				),
			),
			Stream.runDrain,
			Effect.forkScoped,
		);
	});
