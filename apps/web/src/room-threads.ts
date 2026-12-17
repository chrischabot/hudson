import type { SspSession } from "@hudson/client/ssp-session";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { type SspResult, sspMethodTable } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

interface Listing {
	readonly threads: SspResult<"thread.list">["threads"];
	readonly threadsDigest: string;
}

const decodeThreads = Schema.decodeUnknownSync(
	sspMethodTable["thread.list"].result as Schema.Decoder<SspResult<"thread.list">>,
);

export const digestThreads = (threads: readonly unknown[]) =>
	sha256Hex(canonicalJson(threads)).slice(0, 32);

export function roomThreads(deps: {
	readonly session: Pick<SspSession, "subscribe">;
	readonly scope: Scope.Scope;
	readonly hub: PubSub.PubSub<void>;
	readonly call: (
		method: string,
		params: Record<string, unknown>,
	) => Promise<Record<string, unknown>>;
}) {
	let dirty = true;
	let epoch = 0;
	let cursor = "";
	let cached: Listing | undefined;
	let inFlight: Promise<Listing> | undefined;
	let started = false;
	return {
		mark: () => cursor,
		track: () => {
			if (started) return;
			started = true;
			Effect.runSync(
				Effect.forkIn(
					deps.session.subscribe("host:threads").pipe(
						Stream.runForEach((frame) =>
							Effect.sync(() => {
								const next = sha256Hex(canonicalJson(frame.cursor)).slice(0, 32);
								const first = cursor === "" && frame.kind === "snap";
								if (frame.kind !== "update" && next === cursor) return;
								cursor = next;
								if (!first) {
									dirty = true;
									epoch++;
									cached = undefined;
								}
								Effect.runSync(PubSub.publish(deps.hub, undefined));
							}),
						),
						Effect.ignore,
					),
					deps.scope,
				),
			);
		},
		stale: (known: string) =>
			dirty || !known || (cached !== undefined && cached.threadsDigest !== known),
		read: async (known: string): Promise<Partial<Listing>> => {
			if (dirty || cached === undefined) {
				const started = epoch;
				inFlight ??= deps
					.call("thread.list", { limit: 500 })
					.then((page) => {
						const { threads } = decodeThreads(page);
						const listing = { threads, threadsDigest: digestThreads(threads) };
						if (epoch === started) {
							cached = listing;
							dirty = false;
						}
						return listing;
					})
					.finally(() => {
						inFlight = undefined;
					});
			}
			const listing = !dirty && cached !== undefined ? cached : await inFlight;
			return listing === undefined || listing.threadsDigest === known ? {} : listing;
		},
	};
}
