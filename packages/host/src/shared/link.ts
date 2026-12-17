import { base64UrlEncode, randomBytes } from "@hudson/protocol/crypto";
import { SharedMessage } from "@hudson/protocol/shared-ops";
import {
	CLOCK_SLACK_MS,
	type ContactCard,
	contactKey,
	openEnvelope,
	ReviewEnvelope,
	sealEnvelope,
	signTake,
	verifyEnvelope,
} from "@hudson/protocol/shared-review";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HostCallError } from "../errors.ts";
import type { HostIdentityRecord } from "../identity.ts";

const WAIT_MS = 20_000;
const LIVE_LANES = 3;
const REQUEST_MS = 30_000;
const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 5_000;

const Taken = Schema.Struct({ envelopes: Schema.Array(ReviewEnvelope) });
const decodeTaken = Schema.decodeUnknownEffect(Taken);
const decodeMessage = Schema.decodeUnknownOption(SharedMessage);

export type Address = Pick<ContactCard, "kx" | "sig">;
export interface Received {
	readonly from: string;
	readonly sig: Address["sig"];
	readonly message: SharedMessage;
	readonly now: number;
}

const unreachable = () =>
	new HostCallError({ code: "unavailable", message: "Sharing can’t be reached right now." });

export type ReviewLink = ReturnType<typeof makeReviewLink>;

export function makeReviewLink(deps: {
	readonly identity: HostIdentityRecord;
	readonly relay: string;
}) {
	const { identity, relay } = deps;
	const post = (path: string, body: unknown) =>
		Effect.tryPromise({
			try: async (signal) => {
				const response = await fetch(new URL(path, relay), {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
					redirect: "error",
					signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)]),
				});
				if (!response.ok) throw new Error(String(response.status));
				return (await response.json()) as unknown;
			},
			catch: unreachable,
		});

	const send = (to: Address, message: SharedMessage, options: { readonly id?: string } = {}) =>
		Effect.gen(function* () {
			const envelope = yield* sealEnvelope({
				to,
				from: identity.signingPublicJwk,
				live: options.id === undefined,
				at: yield* Clock.currentTimeMillis,
				message,
				sign: identity.signEs256,
				...options,
			}).pipe(Effect.mapError(unreachable));
			yield* post("/v1/reviews/put", envelope);
		});

	const read = (envelope: ReviewEnvelope, now: number) =>
		Effect.gen(function* () {
			if (envelope.to !== contactKey({ sig: identity.signingPublicJwk })) return undefined;
			if (!verifyEnvelope(envelope)) return undefined;
			if (envelope.live && Math.abs(now - envelope.at) > CLOCK_SLACK_MS) return undefined;
			const opened = yield* openEnvelope(envelope, identity.kxPrivateKey).pipe(Effect.option);
			const message = Option.flatMap(opened, decodeMessage);
			return Option.isNone(message)
				? undefined
				: {
						from: contactKey({ sig: envelope.from }),
						sig: envelope.from,
						message: message.value,
						now,
					};
		});

	const take = (live: boolean, done: readonly string[]) =>
		Effect.gen(function* () {
			const request = {
				key: identity.signingPublicJwk,
				at: yield* Clock.currentTimeMillis,
				nonce: base64UrlEncode(randomBytes(18)),
				live,
				done,
				waitMs: WAIT_MS,
			};
			const { envelopes } = yield* decodeTaken(
				yield* post("/v1/reviews/take", signTake(request, identity.signEs256)),
			);
			return envelopes;
		}).pipe(Effect.option, Effect.map(Option.getOrUndefined));

	type Handle = (received: Received) => Effect.Effect<void, unknown>;
	// invariant(mission-control-05): a message leaves the relay only after its effect is stored here. A crash in between delivers it again, and every handler gives a repeated message the same result.
	const keep = (handle: Handle, idle: Effect.Effect<void>) =>
		Effect.gen(function* () {
			let done: string[] = [];
			let pause = RETRY_MIN_MS;
			while (true) {
				yield* idle;
				const envelopes = yield* take(false, done);
				let failed = envelopes === undefined;
				if (envelopes) done = [];
				for (const envelope of envelopes ?? []) {
					const received = yield* read(envelope, yield* Clock.currentTimeMillis);
					const settled =
						received === undefined ||
						(yield* handle(received).pipe(
							Effect.as(true),
							Effect.catchCause(() => Effect.succeed(false)),
						));
					if (settled) done.push(envelope.signature);
					else failed = true;
				}
				if (failed) yield* Effect.sleep(pause);
				pause = failed ? Math.min(pause * 2, RETRY_MAX_MS) : RETRY_MIN_MS;
			}
		});
	const listen = (handle: Handle) =>
		Effect.gen(function* () {
			let pause = RETRY_MIN_MS;
			while (true) {
				const envelopes = yield* take(true, []);
				if (envelopes === undefined) {
					yield* Effect.sleep(pause);
					pause = Math.min(pause * 2, RETRY_MAX_MS);
					continue;
				}
				pause = RETRY_MIN_MS;
				yield* Effect.forEach(
					envelopes,
					(envelope) =>
						Effect.gen(function* () {
							const received = yield* read(envelope, yield* Clock.currentTimeMillis);
							if (received) yield* handle(received);
						}).pipe(Effect.ignoreCause),
					{ concurrency: "unbounded", discard: true },
				).pipe(Effect.forkChild);
			}
		});
	const follow = (handle: Handle, idle: Effect.Effect<void>) =>
		Effect.all([keep(handle, idle), ...Array.from({ length: LIVE_LANES }, () => listen(handle))], {
			concurrency: "unbounded",
			discard: true,
		});

	return { send, follow };
}
