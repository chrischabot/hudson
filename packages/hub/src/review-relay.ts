import {
	CLOCK_SLACK_MS,
	ReviewEnvelope,
	ReviewTake,
	verifyEnvelope,
	verifyTake,
} from "@hudson/protocol/shared-review";
import { jwkThumbprint } from "@hudson/protocol/trust";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { type HubError, hubError } from "./errors.ts";
import { type DurableStoragePort, execRun, queryAll, queryOne, runTx } from "./storage.ts";

const KEEP_MS = 30 * 86_400_000;
const LIVE_MS = 15_000;
const WAITING_PER_PAIR = 256;
const MAX_TOTAL_ENVELOPES = 8_192;
const LIVE_PER_PERSON = 64;
const BATCH = 32;
const MAX_REVIEW_PUT_BYTES = 2_500_000;
const MAX_REVIEW_TAKE_BYTES = 65_536;

interface LiveItem {
	readonly from: string;
	readonly envelope: ReviewEnvelope;
	readonly until: number;
}

interface ReviewRelay {
	readonly put: (raw: unknown) => Effect.Effect<{ readonly accepted: true }, HubError>;
	readonly take: (
		raw: unknown,
	) => Effect.Effect<{ readonly envelopes: readonly ReviewEnvelope[] }, HubError>;
}

// invariant(mission-control-05): this relay carries sealed envelopes between two computers. It learns which key wrote to which key and nothing else. It never lists people, never opens an envelope, and forgets live writing after fifteen seconds.
export function makeReviewRelay(storage: DurableStoragePort): ReviewRelay {
	storage.sql.exec(
		"CREATE TABLE IF NOT EXISTS review_envelopes(seq INTEGER PRIMARY KEY AUTOINCREMENT,recipient TEXT NOT NULL,sender TEXT NOT NULL,id TEXT NOT NULL,mark TEXT NOT NULL,body TEXT NOT NULL,expires_ms INTEGER NOT NULL,UNIQUE(recipient,sender,id))",
	);
	storage.sql.exec(
		"CREATE TABLE IF NOT EXISTS review_takes(nonce TEXT PRIMARY KEY,expires_ms INTEGER NOT NULL)",
	);
	const live = new Map<string, LiveItem[]>();
	const waiting = new Map<string, Set<() => void>>();
	const lane = (key: string, passing: boolean) => `${passing ? "live" : "kept"}:${key}`;
	const wake = (at: string) => {
		const ready = [...(waiting.get(at) ?? [])];
		for (const go of at.startsWith("live:") ? ready.slice(0, 1) : ready) go();
	};
	const recent = (key: string, now: number) =>
		(live.get(key) ?? []).filter((item) => item.until > now);
	const read = <A>(schema: Schema.Decoder<A>, raw: unknown) =>
		Schema.decodeUnknownEffect(schema)(raw, { onExcessProperty: "error" }).pipe(
			Effect.mapError(() => hubError("invalid_request", 400, "This is not a review envelope.")),
		);
	const timely = (at: number, now: number) => Math.abs(now - at) <= CLOCK_SLACK_MS;

	const put: ReviewRelay["put"] = (raw) =>
		Effect.gen(function* () {
			const envelope = yield* read(ReviewEnvelope, raw);
			const now = yield* Clock.currentTimeMillis;
			if (!verifyEnvelope(envelope))
				return yield* Effect.fail(hubError("invalid_signature", 401, "The signature is wrong."));
			const sender = jwkThumbprint(envelope.from);
			if (envelope.live) {
				if (!timely(envelope.at, now))
					return yield* Effect.fail(hubError("clock_skew", 401, "This was written too long ago."));
				live.set(
					envelope.to,
					[...recent(envelope.to, now), { from: sender, envelope, until: now + LIVE_MS }].slice(
						-LIVE_PER_PERSON,
					),
				);
				wake(lane(envelope.to, true));
				return { accepted: true as const };
			}
			yield* runTx(storage, () => {
				execRun(storage.sql, "DELETE FROM review_envelopes WHERE expires_ms<=?", now);
				execRun(
					storage.sql,
					"DELETE FROM review_envelopes WHERE recipient=? AND sender=? AND id=?",
					envelope.to,
					sender,
					envelope.id,
				);
				const count =
					queryOne<{ n: number }>(
						storage.sql,
						"SELECT count(*) AS n FROM review_envelopes WHERE recipient=? AND sender=?",
						envelope.to,
						sender,
					)?.n ?? 0;
				if (count >= WAITING_PER_PAIR)
					throw hubError("rate_limited", 429, "Too much is waiting for this person.");
				const total =
					queryOne<{ n: number }>(storage.sql, "SELECT count(*) AS n FROM review_envelopes")?.n ??
					0;
				if (total >= MAX_TOTAL_ENVELOPES)
					throw hubError("rate_limited", 429, "The review relay queue is full.");
				execRun(
					storage.sql,
					"INSERT INTO review_envelopes(recipient,sender,id,mark,body,expires_ms) VALUES(?,?,?,?,?,?)",
					envelope.to,
					sender,
					envelope.id,
					envelope.signature,
					JSON.stringify(envelope),
					now + KEEP_MS,
				);
			});
			wake(lane(envelope.to, false));
			return { accepted: true as const };
		});

	const collect = (key: string, passing: boolean, now: number) => {
		if (passing) {
			const found = recent(key, now).map(({ envelope }) => envelope);
			live.delete(key);
			return found;
		}
		return queryAll<{ body: string }>(
			storage.sql,
			"SELECT body FROM review_envelopes WHERE recipient=? AND expires_ms>? ORDER BY seq LIMIT ?",
			key,
			now,
			BATCH,
		).map(({ body }) => Schema.decodeUnknownSync(ReviewEnvelope)(JSON.parse(body)));
	};
	const pause = (key: string, ms: number) =>
		Effect.callback<void>((resume) => {
			const set = waiting.get(key) ?? new Set();
			waiting.set(key, set);
			const leave = () => {
				set.delete(done);
				if (set.size === 0 && waiting.get(key) === set) waiting.delete(key);
			};
			const done = () => {
				leave();
				resume(Effect.void);
			};
			set.add(done);
			return Effect.sync(leave);
		}).pipe(Effect.timeoutOption(ms), Effect.asVoid);

	const take: ReviewRelay["take"] = (raw) =>
		Effect.gen(function* () {
			const request = yield* read(ReviewTake, raw);
			const now = yield* Clock.currentTimeMillis;
			if (!verifyTake(request))
				return yield* Effect.fail(hubError("invalid_signature", 401, "The signature is wrong."));
			if (!timely(request.at, now))
				return yield* Effect.fail(hubError("clock_skew", 401, "This was signed too long ago."));
			const key = jwkThumbprint(request.key);
			yield* runTx(storage, () => {
				execRun(storage.sql, "DELETE FROM review_takes WHERE expires_ms<=?", now);
				if (
					queryOne(storage.sql, "SELECT 1 AS used FROM review_takes WHERE nonce=?", request.nonce)
				)
					throw hubError("conflict", 409, "This request was already used.");
				execRun(
					storage.sql,
					"INSERT INTO review_takes(nonce,expires_ms) VALUES(?,?)",
					request.nonce,
					now + CLOCK_SLACK_MS * 2,
				);
				// invariant(mission-control-05): a computer names the exact copy it handled. A retry that arrived meanwhile carries the same ID and still has to be answered.
				for (const mark of request.done)
					execRun(
						storage.sql,
						"DELETE FROM review_envelopes WHERE recipient=? AND mark=?",
						key,
						mark,
					);
			});
			const ready = collect(key, request.live, now);
			if (ready.length > 0 || request.waitMs === 0) return { envelopes: ready };
			yield* pause(lane(key, request.live), request.waitMs);
			return { envelopes: collect(key, request.live, yield* Clock.currentTimeMillis) };
		});
	return { put, take };
}

async function readReviewRelayJson(request: Request, maxBytes: number): Promise<unknown> {
	const header = request.headers.get("content-length");
	if (header !== null) {
		const declared = Number(header.trim());
		if (!Number.isFinite(declared) || declared < 0 || declared > maxBytes) {
			throw hubError("payload_too_large", 413, "Review relay payload exceeds size limit.");
		}
	}
	if (!request.body) {
		throw hubError("invalid_request", 400, "This is not a review envelope.");
	}
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const next = await reader.read();
		if (next.done) break;
		total += next.value.byteLength;
		if (total > maxBytes) {
			await reader.cancel().catch(() => {});
			throw hubError("payload_too_large", 413, "Review relay payload exceeds size limit.");
		}
		chunks.push(next.value);
	}
	const combined = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(combined)) as unknown;
	} catch {
		throw hubError("invalid_request", 400, "This is not a review envelope.");
	}
}

export const serveReviewRelay = (relay: ReviewRelay, request: Request): Promise<Response> => {
	const path = new URL(request.url).pathname;
	const route =
		request.method !== "POST"
			? undefined
			: path === "/v1/reviews/put"
				? { run: relay.put, maxBytes: MAX_REVIEW_PUT_BYTES }
				: path === "/v1/reviews/take"
					? { run: relay.take, maxBytes: MAX_REVIEW_TAKE_BYTES }
					: undefined;
	if (!route) return Promise.resolve(new Response(null, { status: 404 }));
	return Effect.runPromise(
		Effect.tryPromise({
			try: () => readReviewRelayJson(request, route.maxBytes),
			catch: (error) =>
				error && typeof error === "object" && "status" in error && "code" in error
					? (error as HubError)
					: hubError("invalid_request", 400, "This is not a review envelope."),
		}).pipe(
			Effect.flatMap((raw): Effect.Effect<object, HubError> => route.run(raw)),
			Effect.map((body) => Response.json(body, { headers: { "Cache-Control": "no-store" } })),
			Effect.catch((error) =>
				Effect.succeed(
					Response.json({ error: error.code, message: error.message }, { status: error.status }),
				),
			),
		),
		{ signal: request.signal },
	).catch(() => new Response(null, { status: 499 }));
};
