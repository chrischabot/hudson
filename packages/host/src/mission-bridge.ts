import { mintUuidv7 } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import { HostCallError } from "./errors.ts";

const MISSION_BRIDGE_IDLE_MS = 20_000;
const MISSION_BRIDGE_REPLY_MS = 15_000;
const MISSION_BRIDGE_MAX_WAIT_MS = 10_000;

interface Outgoing {
	readonly key: string;
	readonly expires: number;
	readonly signed: unknown;
}
interface Lane {
	readonly peer: string;
	readonly queue: Queue.Queue<Outgoing, "closed">;
	seenMs: number;
	polling: number;
}

const unavailable = () =>
	new HostCallError({
		code: "unavailable",
		message: "The owner client bridging this mission peer did not relay the exchange.",
	});

export function makeMissionBridge() {
	const lanes = new Map<string, Lane>();
	const waiting = new Map<string, Deferred.Deferred<unknown>>();
	const active = (peer: string, now: number) => {
		let selected: Lane | undefined;
		for (const [id, lane] of lanes) {
			if (!lane.polling && now - lane.seenMs >= MISSION_BRIDGE_IDLE_MS) lanes.delete(id);
			else if (lane.peer === peer && (!selected?.polling || lane.polling)) selected = lane;
		}
		return selected;
	};
	const attached = (peer: string, now: number) => active(peer, now) !== undefined;
	const attach = (peer: string) =>
		Effect.gen(function* () {
			const id = yield* mintUuidv7;
			const queue = yield* Queue.unbounded<Outgoing, "closed">();
			const now = yield* Clock.currentTimeMillis;
			active(peer, now);
			lanes.set(id, { peer, queue, seenMs: now, polling: 0 });
			return id;
		});
	const close = (peer: string, id: string) =>
		Effect.gen(function* () {
			const lane = lanes.get(id);
			if (lane?.peer !== peer) return false;
			lanes.delete(id);
			yield* Queue.fail(lane.queue, "closed");
			for (;;) {
				const item = yield* Queue.poll(lane.queue);
				if (Option.isNone(item)) return true;
				const reply = waiting.get(item.value.key);
				if (reply) yield* Deferred.succeed(reply, undefined);
			}
		});
	const post = (peer: string, nonce: string, expires: number, signed: unknown) =>
		Effect.gen(function* () {
			const target = active(peer, yield* Clock.currentTimeMillis);
			if (!target) return undefined;
			const reply = yield* Deferred.make<unknown>();
			const key = `${peer}\0${nonce}`;
			waiting.set(key, reply);
			return yield* Effect.gen(function* () {
				if (!(yield* Queue.offer(target.queue, { key, expires, signed }))) return undefined;
				const settled = yield* Deferred.await(reply).pipe(
					Effect.timeoutOption(MISSION_BRIDGE_REPLY_MS),
				);
				if (Option.isNone(settled)) return yield* unavailable();
				return settled.value;
			}).pipe(Effect.ensuring(Effect.sync(() => waiting.delete(key))));
		});
	const next = (peer: string, id: string, waitMs: number) =>
		Effect.gen(function* () {
			const source = lanes.get(id);
			if (source?.peer !== peer) return yield* unavailable();
			source.polling++;
			const deadline =
				(yield* Clock.currentTimeMillis) +
				Math.min(Math.max(waitMs, 0), MISSION_BRIDGE_MAX_WAIT_MS);
			const take: Effect.Effect<unknown> = Effect.gen(function* () {
				for (;;) {
					const now = yield* Clock.currentTimeMillis;
					if (now >= deadline) return null;
					const item = yield* Queue.take(source.queue).pipe(
						Effect.timeoutOption(deadline - now),
						Effect.catch(() => Effect.succeed(Option.none())),
					);
					if (Option.isNone(item)) return null;
					if (waiting.has(item.value.key) && item.value.expires > (yield* Clock.currentTimeMillis))
						return item.value.signed;
				}
			});
			return yield* take.pipe(
				Effect.ensuring(
					Effect.gen(function* () {
						source.polling--;
						source.seenMs = yield* Clock.currentTimeMillis;
					}),
				),
			);
		});
	const settle = (peer: string, nonce: string, reply: unknown) => {
		const found = waiting.get(`${peer}\0${nonce}`);
		return found === undefined ? Effect.succeed(false) : Deferred.succeed(found, reply);
	};
	return { attach, attached, close, post, next, settle };
}
