import type { TransportError } from "@hudson/client/errors";
import { followThreadEntries, type SspSession } from "@hudson/client/ssp-session";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { threadSummaryFromHostRow } from "@hudson/shared/thread-summary";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { digestThreads, type roomThreads } from "./room-threads.ts";

const NEWEST = 100;

export function roomEvents(deps: {
	readonly session: SspSession;
	readonly threadId: string;
	readonly hostId: string;
	readonly scope: string | null;
	readonly seated: boolean;
	readonly call: (
		method: string,
		params?: Record<string, unknown>,
	) => Promise<Record<string, unknown>>;
	readonly json: (value: unknown, status?: number) => Response;
	readonly readState: () => Promise<unknown>;
	readonly seatHolds: (bypassCache?: boolean) => Promise<boolean>;
	readonly directory: ReturnType<typeof roomThreads>;
	readonly wakes: PubSub.PubSub<void>;
}) {
	const { session, threadId, hostId, scope, json, seatHolds, directory } = deps;
	return async (req: Request, url: URL, isPublic: boolean) => {
		const after = Number(url.searchParams.get("after") ?? 0);
		const known = url.searchParams.get("state") ?? "";
		const seenHome = url.searchParams.get("home") ?? "";
		const knownThreads = url.searchParams.get("threads") ?? "";
		if (!Number.isSafeInteger(after) || after < 0) return json({}, 400);
		const publicNonSeat = isPublic && !deps.seated;
		const seenInbox = url.searchParams.get("inbox") ?? directory.mark();
		if (!publicNonSeat) directory.track();
		let checkedPublicThreads = false;
		const listing = async () => {
			if (publicNonSeat) {
				if (checkedPublicThreads || knownThreads.length > 0) return {};
				checkedPublicThreads = true;
				const current = await deps.call("thread.get", { threadId });
				const summary = threadSummaryFromHostRow(current.thread, hostId);
				const threads = summary ? [summary] : [];
				const threadsDigest = digestThreads(threads);
				return threadsDigest === knownThreads ? {} : { threads, threadsDigest };
			}
			return directory.read(knownThreads);
		};
		const roomState = async () => {
			if (!deps.seated) return {};
			const state = await deps.readState();
			const stateDigest = sha256Hex(canonicalJson(state));
			return stateDigest === known ? {} : { state, stateDigest };
		};
		let home = seenHome;
		const needsInitialThreads = publicNonSeat
			? !knownThreads
			: directory.stale(knownThreads) || directory.mark() !== seenInbox;
		type EventWake = {
			readonly source: "thread" | "threads" | "home" | "initial";
			readonly after: number;
			readonly entries: readonly { readonly id: number }[];
			readonly first?: number;
		};
		const wakes = Stream.mergeAll(
			[
				followThreadEntries(session, { thread: threadId, after, newest: NEWEST }).pipe(
					Stream.map((batch): EventWake => ({ ...batch, source: "thread" })),
				),
				publicNonSeat
					? Stream.empty
					: Stream.fromPubSub(deps.wakes).pipe(
							Stream.map((): EventWake => ({ after, entries: [], source: "threads" })),
						),
				!known || needsInitialThreads
					? Stream.succeed<EventWake>({ after, entries: [], source: "initial" })
					: Stream.empty,
				scope
					? session.subscribe(`home:${scope}`).pipe(
							Stream.filter((frame) => {
								const nextHome = sha256Hex(canonicalJson(frame.cursor)).slice(0, 32);
								if (nextHome === home) return false;
								home = nextHome;
								return true;
							}),
							Stream.map((): EventWake => ({ after, entries: [], source: "home" })),
						)
					: Stream.empty,
			] as Stream.Stream<EventWake, TransportError>[],
			{ concurrency: "unbounded" },
		);
		const outcome = await Effect.runPromise(
			wakes.pipe(
				Stream.mapEffect((batch) =>
					Effect.promise(async () => {
						if (batch.source !== "initial" && !(await seatHolds(batch.source === "home"))) {
							return { revoked: true as const };
						}
						const shouldReadState = !known || batch.source === "home" || home !== seenHome;
						return {
							after: Math.max(after, batch.after),
							rows: batch.entries,
							...(batch.first === undefined ? {} : { first: batch.first }),
							...(shouldReadState ? await roomState() : {}),
							...(home !== seenHome ? { home } : {}),
							...(await listing()),
							...(publicNonSeat || directory.mark() === seenInbox
								? {}
								: { inbox: directory.mark() }),
						};
					}),
				),
				Stream.filter(
					(reply) =>
						"revoked" in reply ||
						reply.rows.length > 0 ||
						"state" in reply ||
						"home" in reply ||
						"threads" in reply ||
						"inbox" in reply,
				),
				Stream.runHead,
				Effect.timeoutOption("20 seconds"),
				Effect.map((head) => Option.flatten(head)),
			),
			{ signal: req.signal },
		);
		const reply = Option.getOrElse(outcome, () => ({ after, rows: [] }));
		return "revoked" in reply ? json({ error: "Room access revoked." }, 403) : json(reply);
	};
}
