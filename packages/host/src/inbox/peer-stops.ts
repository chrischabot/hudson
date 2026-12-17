import { canonicalJson } from "@hudson/protocol/canonical";
import { ThreadId } from "@hudson/protocol/ids";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { asRecord } from "../call-support.ts";
import type { HostCallError } from "../errors.ts";
import { type HostStoreWorkerService, kvPrefixBounds } from "../store.ts";

const PREFIX = "peer_stop:";
const Stop = Schema.Struct({
	threadId: ThreadId,
	hostId: Schema.String,
	params: Schema.Record(Schema.String, Schema.Unknown),
	requestId: Schema.NonEmptyString,
	at: Schema.Int,
});
type Stop = typeof Stop.Type;
type Call = (
	hostId: string,
	method: string,
	params: Readonly<Record<string, unknown>>,
	requestId?: string,
) => Effect.Effect<Record<string, unknown>, HostCallError>;

const startedAt = (thread: Record<string, unknown>) => {
	const { requestedAt, startedAt: began } = asRecord(asRecord(thread.summary).latestRun);
	return Math.max(...[requestedAt, began].map((at) => (typeof at === "number" ? at : 0)));
};

// invariant(mission-control-13): a stop asked for while its computer is away is kept until that computer answers. It ends the run that was going when it was asked for and never a later one.
export const makePeerStops = (deps: {
	readonly store: HostStoreWorkerService;
	readonly call: Call;
	readonly reachable: (hostId: string) => boolean;
	readonly changed: (now: number) => void;
}) => {
	const { call, changed, reachable, store } = deps;
	const pending = store
		.read((tx) =>
			tx
				.all<{ value_json: string }>(
					"SELECT value_json FROM kv WHERE key >= ? AND key < ?",
					...kvPrefixBounds(PREFIX),
				)
				.flatMap((row): Stop[] => {
					const stop = Schema.decodeUnknownOption(Stop)(JSON.parse(row.value_json));
					return stop._tag === "Some" ? [stop.value] : [];
				}),
		)
		.pipe(Effect.orElseSucceed((): readonly Stop[] => []));
	const settle = (stop: Stop, now: number) =>
		store
			.write((tx) =>
				tx.run(
					"DELETE FROM kv WHERE key=? AND json_extract(value_json,'$.requestId')=?",
					PREFIX + stop.threadId,
					stop.requestId,
				),
			)
			.pipe(Effect.ignore, Effect.andThen(Effect.sync(() => changed(now))));
	return {
		pending,
		keep: (stop: Stop) =>
			store
				.write((tx, now) =>
					tx.run(
						"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?) ON CONFLICT(key) DO NOTHING",
						PREFIX + stop.threadId,
						canonicalJson(stop),
						now,
					),
				)
				.pipe(Effect.ignore, Effect.andThen(Effect.sync(() => changed(stop.at)))),
		deliver: Effect.gen(function* () {
			for (const stop of yield* pending) {
				if (!reachable(stop.hostId)) continue;
				const now = yield* Clock.currentTimeMillis;
				const current = yield* call(stop.hostId, "thread.get", { threadId: stop.threadId }).pipe(
					Effect.result,
				);
				if (current._tag === "Failure") {
					if (current.failure.code !== "unavailable") yield* settle(stop, now);
					continue;
				}
				if (startedAt(asRecord(current.success.thread)) > stop.at) {
					yield* settle(stop, now);
					continue;
				}
				const sent = yield* call(stop.hostId, "thread.interrupt", stop.params, stop.requestId).pipe(
					Effect.result,
				);
				if (sent._tag === "Success" || sent.failure.code !== "unavailable")
					yield* settle(stop, now);
			}
		}),
	};
};
