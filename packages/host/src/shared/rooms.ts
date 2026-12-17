import { LIVE_FADES_MS, type LivePacket, type Pointing } from "@hudson/protocol/shared-ops";
import type { LiveDraft, Pointer } from "@hudson/protocol/ssp/shared";
import * as Effect from "effect/Effect";

const HERE_MS = 45_000;
const POINTER_MS = 3_000;
const NEVER = Number.MAX_SAFE_INTEGER;

interface Writing {
	readonly author: string;
	readonly packet: LivePacket;
	readonly until: number;
}
interface Room {
	tick: number;
	readonly waiting: Set<() => void>;
	readonly writing: Map<string, Writing>;
	readonly fences: Map<string, readonly [number, number]>;
	readonly here: Map<string, number>;
	readonly pointers: Map<string, { readonly point: Pointing; readonly until: number }>;
}

const keyOf = (author: string, draft: string) => `${author}/${draft}`;

export type Rooms = ReturnType<typeof makeRooms>;

// invariant(mission-control-05): words that nobody has sent yet exist only here, in memory, for fifteen seconds after the last sign of life. They are never stored, logged, searched, counted or given to an agent.
export function makeRooms() {
	const rooms = new Map<string, Room>();
	const roomOf = (review: string): Room => {
		const room = rooms.get(review) ?? {
			tick: 0,
			waiting: new Set(),
			writing: new Map(),
			fences: new Map(),
			here: new Map(),
			pointers: new Map(),
		};
		rooms.set(review, room);
		return room;
	};
	const bump = (review: string) => {
		const room = roomOf(review);
		room.tick += 1;
		for (const ready of [...room.waiting]) ready();
	};
	const fresh = (room: Room, now: number) => {
		for (const [key, { until }] of room.writing) if (until <= now) room.writing.delete(key);
		return [...room.writing.values()];
	};
	return {
		bump,
		tick: (review: string) => roomOf(review).tick,
		// invariant(mission-control-04): packets can arrive late, twice or out of order. An older one never replaces newer words, and nothing brings back a draft that was sent, removed or left behind.
		write: (review: string, author: string, packet: LivePacket, now: number): boolean => {
			const room = roomOf(review);
			const key = keyOf(author, packet.draft);
			const [writer, seq] = room.fences.get(key) ?? [-1, -1];
			if (packet.writer < writer || (packet.writer === writer && packet.seq <= seq)) return false;
			room.fences.set(key, [packet.writer, packet.seq]);
			if (packet.state === "gone") room.writing.delete(key);
			else room.writing.set(key, { author, packet, until: now + LIVE_FADES_MS });
			bump(review);
			return true;
		},
		retire: (review: string, author: string, drafts: readonly string[]) => {
			const room = roomOf(review);
			for (const draft of drafts) {
				room.fences.set(keyOf(author, draft), [NEVER, NEVER]);
				room.writing.delete(keyOf(author, draft));
			}
			bump(review);
		},
		leave: (review: string, author: string) => {
			const room = roomOf(review);
			for (const [key, entry] of room.writing)
				if (entry.author === author) room.writing.delete(key);
			room.here.delete(author);
			room.pointers.delete(author);
			bump(review);
		},
		outdate: (review: string, generation: number) => {
			const { writing } = roomOf(review);
			for (const [key, { packet }] of writing)
				if (packet.generation < generation) writing.delete(key);
		},
		silence: (review: string) => {
			roomOf(review).writing.clear();
			roomOf(review).pointers.clear();
			bump(review);
		},
		point: (review: string, author: string, point: Pointing, now: number) => {
			const { pointers } = roomOf(review);
			if (point.at === null) pointers.delete(author);
			else pointers.set(author, { point, until: now + POINTER_MS });
			bump(review);
		},
		pointers: (
			review: string,
			now: number,
			nameOf: (author: string) => string | undefined,
			me: string,
		): readonly Pointer[] =>
			[...roomOf(review).pointers].flatMap(([author, { point, until }]) => {
				const name = nameOf(author);
				return until <= now || name === undefined || author === me
					? []
					: [{ author, name, digest: point.digest, at: point.at }];
			}),
		arrive: (review: string, person: string, now: number) => {
			const { here } = roomOf(review);
			const before = here.get(person) ?? 0;
			here.set(person, now);
			if (now - before > HERE_MS) bump(review);
		},
		here: (review: string, now: number): ReadonlySet<string> =>
			new Set(
				[...roomOf(review).here].flatMap(([person, at]) => (now - at < HERE_MS ? [person] : [])),
			),
		live: (
			review: string,
			now: number,
			nameOf: (author: string) => string | undefined,
			me: string,
		): readonly LiveDraft[] =>
			fresh(roomOf(review), now).flatMap(({ author, packet }) => {
				const name = nameOf(author);
				const { anchor, answers, caret, digest, draft, state, text } = packet;
				return name === undefined || state === "gone"
					? []
					: [
							{
								author,
								name,
								mine: author === me,
								draft,
								state,
								text,
								caret,
								anchor,
								answers,
								digest,
							},
						];
			}),
		wait: (review: string, after: number, ms: number, now: number) => {
			const room = roomOf(review);
			if (room.tick !== after) return Effect.void;
			const ends = [...fresh(room, now), ...room.pointers.values()].flatMap(({ until }) =>
				until > now ? [until - now + 20] : [],
			);
			return Effect.callback<void>((resume) => {
				const finish = () => {
					room.waiting.delete(finish);
					resume(Effect.void);
				};
				room.waiting.add(finish);
				return Effect.sync(() => void room.waiting.delete(finish));
			}).pipe(Effect.timeoutOption(Math.max(20, Math.min(ms, ...ends))), Effect.asVoid);
		},
	};
}
