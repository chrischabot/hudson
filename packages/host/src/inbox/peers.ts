import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { base64UrlDecode, base64UrlEncode } from "@hudson/protocol/crypto";
import { AccountId, HostId, ThreadId } from "@hudson/protocol/ids";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { asRecord, mapStoreErr } from "../call-support.ts";
import type { ExecutiveRoomSeat } from "../daemon.ts";
import { HostCallError, HostCallErrorCodeSchema } from "../errors.ts";
import type { HostIdentityRecord } from "../identity.ts";
import type { Elsewhere } from "../mission-home/asks.ts";
import type { PeerAction } from "../mission-peer.ts";
import type { ChannelPublisherService, LocalSspCallHandler } from "../session.ts";
import type { HostMissions } from "../ssp/context.ts";
import { type HostStoreWorkerService, kvPrefixBounds } from "../store.ts";
import type { HostInbox } from "./local.ts";
import { forwarded } from "./peer-methods.ts";
import { makePeerStops } from "./peer-stops.ts";
import { PeerInbox } from "./wire.ts";

const PART_BYTES = 72 * 1024;
const REPLY_TTL_MS = 60_000;
const REPLIES_HELD = 32;
const FRESH_MS = 4_000;
const RETRY_MAX_MS = 30_000;
const FIRST_WAIT_MS = 2_500;
const WATCH_MS = 10 * 60_000;
const OPEN_GRACE_MS = 30_000;
const SAVED = "inbox_peer:";

const Route = Schema.Struct({
	projectId: AccountId,
	homeHostId: HostId,
	peers: Schema.Array(Schema.Struct({ hostId: HostId })),
});
const Saved = Schema.Struct({ at: Schema.Int, inbox: PeerInbox });
const Part = Schema.Struct({
	key: Schema.NonEmptyString,
	parts: Schema.Int.check(Schema.isGreaterThan(0)),
	data: Schema.String,
});
const PartRequest = Schema.Struct({
	key: Schema.NonEmptyString,
	part: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
const CallRequest = Schema.Struct({
	method: Schema.NonEmptyString,
	params: Schema.Record(Schema.String, Schema.Unknown),
	requestId: Schema.optionalKey(Schema.NonEmptyString),
});

export interface PeerHost {
	readonly hostId: string;
	readonly label: string;
	readonly state: "current" | "unavailable";
	readonly at: number | null;
	readonly inbox: PeerInbox | null;
}

interface Entry {
	at: number | null;
	digest: string;
	inbox: PeerInbox | null;
	failures: number;
	triedAt: number;
	busy: boolean;
	state: "current" | "unavailable";
}

export interface InboxPeers {
	readonly read: (now: number) => Effect.Effect<readonly PeerHost[], HostCallError>;
	readonly seats: () => readonly ExecutiveRoomSeat[];
	readonly holds: (threadOrScope: string) => boolean;
	readonly stopping: Effect.Effect<
		readonly { readonly threadId: string; readonly hostId: string }[]
	>;
	readonly call: (
		hostId: string,
		method: string,
		params: Readonly<Record<string, unknown>>,
		requestId?: string,
	) => Effect.Effect<Record<string, unknown>, HostCallError>;
	readonly ask: (
		holder: string,
		method: "inbox.get" | "inbox.receipt",
		itemId: string,
	) => Effect.Effect<Record<string, unknown> | undefined>;
	readonly forward: (
		req: Parameters<LocalSspCallHandler>[0],
		requestId: string,
	) => Effect.Effect<Record<string, unknown> | undefined, HostCallError>;
	readonly handle: (
		account: string,
		source: string,
		action: PeerAction,
		body: Readonly<Record<string, unknown>>,
	) => Effect.Effect<Record<string, unknown>, HostCallError>;
	readonly follow: Effect.Effect<never>;
	readonly homes: Elsewhere;
}

const isCode = Schema.is(HostCallErrorCodeSchema);
const denied = () =>
	new HostCallError({ code: "forbidden", message: "This computer may not act for the owner." });
const offline = () =>
	new HostCallError({ code: "unavailable", message: "The other computer is offline." });
const decode = <S extends Schema.Decoder<unknown>>(schema: S, raw: unknown) =>
	Schema.decodeUnknownEffect(schema)(raw).pipe(Effect.mapError(offline));

export function makeInboxPeers(deps: {
	readonly store: HostStoreWorkerService;
	readonly identity: HostIdentityRecord;
	readonly network: HostMissions["network"];
	readonly publisher: ChannelPublisherService;
	readonly label: Effect.Effect<string, HostCallError>;
	readonly local: (viewer: string, now: number) => Effect.Effect<HostInbox, HostCallError>;
	readonly roomSeats: () => Effect.Effect<readonly ExecutiveRoomSeat[], HostCallError>;
	readonly dispatch: (
		method: string,
		params: Readonly<Record<string, unknown>>,
		requestId?: string,
	) => ReturnType<LocalSspCallHandler>;
}): Effect.Effect<InboxPeers, never, Scope.Scope> {
	return Effect.gen(function* () {
		const { identity, network, publisher, store } = deps;
		const self = identity.hostId;
		const scope = yield* Effect.scope;
		const entries = new Map<string, Entry>();
		const replies = new Map<string, { readonly parts: readonly string[]; readonly at: number }>();
		const opened = new Map<string, { digest: string; until: number }>();
		let restored = false;
		let lastRead = 0;

		const topology = store
			.read((tx) => ({
				route: tx
					.all<{ value_json: string }>(
						"SELECT value_json FROM kv WHERE key >= ? AND key < ?",
						...kvPrefixBounds("mission_network:acct_"),
					)
					.map((row) => Schema.decodeUnknownOption(Route)(JSON.parse(row.value_json)))
					.find(Option.isSome),
				guests: new Set(
					tx
						.all<{ id: string }>("SELECT container_host_id AS id FROM containers")
						.map((row) => row.id),
				),
			}))
			.pipe(
				Effect.mapError(mapStoreErr),
				Effect.map(({ guests, route }) => {
					if (!route) return undefined;
					const { homeHostId, peers, projectId } = route.value;
					const machines = peers.map((peer) => peer.hostId).filter((id) => !guests.has(id));
					return {
						account: projectId,
						home: homeHostId === self,
						// invariant(mission-control-13): the account's own Home asks every machine and answers every machine; no other pair may act for the owner, and a sandbox guest never may.
						asks: homeHostId === self ? machines : machines.filter((id) => id === homeHostId),
						trusts: (source: string) =>
							homeHostId === self ? machines.some((id) => id === source) : source === homeHostId,
					};
				}),
			);

		const reply = (value: unknown, now: number) => {
			const json = canonicalJson(value);
			const bytes = new TextEncoder().encode(json);
			const parts: string[] = [];
			for (let at = 0; at === 0 || at < bytes.byteLength; at += PART_BYTES)
				parts.push(base64UrlEncode(bytes.subarray(at, at + PART_BYTES)));
			const key = sha256Hex(json);
			if (parts.length > 1) {
				for (const [held, { at }] of replies)
					if (now - at > REPLY_TTL_MS || replies.size >= REPLIES_HELD) replies.delete(held);
				replies.set(key, { parts, at: now });
			}
			return { key, parts: parts.length, data: parts[0] ?? "" };
		};

		const collect = (account: string, hostId: string, raw: Record<string, unknown>) =>
			Effect.gen(function* () {
				const first = yield* decode(Part, raw);
				const data = [first.data];
				for (let part = 1; part < first.parts; part++)
					data.push(
						(yield* decode(
							Part,
							yield* network.send(account, hostId, "peer-part", { key: first.key, part }),
						)).data,
					);
				const json = new TextDecoder().decode(
					Buffer.concat(data.map((chunk) => base64UrlDecode(chunk))),
				);
				if (sha256Hex(json) !== first.key) return yield* offline();
				return JSON.parse(json) as unknown;
			});

		const forget = (hostId: string) =>
			store.write((tx) => tx.run("DELETE FROM kv WHERE key=?", SAVED + hostId)).pipe(Effect.ignore);

		const announce = (now: number) =>
			publisher.publish("host:threads", { kind: "inbox.changed" }, { nowMs: now });

		const refresh = (account: string, hostId: string, entry: Entry) =>
			Effect.gen(function* () {
				if (entry.busy) return;
				entry.busy = true;
				const before = `${entry.state}:${entry.digest}`;
				entry.triedAt = yield* Clock.currentTimeMillis;
				const outcome = yield* network
					.send(account, hostId, "peer-inbox", { known: entry.digest })
					.pipe(
						Effect.flatMap((raw) =>
							raw.unchanged === true
								? Effect.succeed(undefined)
								: collect(account, hostId, raw).pipe(
										Effect.flatMap((value) => decode(PeerInbox, value)),
									),
						),
						Effect.result,
					);
				const now = yield* Clock.currentTimeMillis;
				if (outcome._tag === "Success") {
					entry.at = now;
					entry.failures = 0;
					entry.state = "current";
					if (outcome.success) {
						entry.inbox = outcome.success;
						entry.digest = contentDigest(outcome.success);
						yield* store.setKv(SAVED + hostId, { at: now, inbox: entry.inbox }).pipe(Effect.ignore);
					}
				} else {
					entry.failures += 1;
					entry.state = "unavailable";
					// invariant(mission-control-13): a computer that no longer lets this one act for the owner takes its rows with it. One that is only out of reach keeps its last known rows, marked with their age.
					if (outcome.failure.code === "forbidden" && entry.inbox) {
						entry.inbox = null;
						entry.digest = "";
						entry.at = null;
						yield* forget(hostId);
					}
				}
				if (`${entry.state}:${entry.digest}` !== before) announce(now);
			}).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						entry.busy = false;
					}),
				),
			);

		const restore = Effect.gen(function* () {
			if (restored) return;
			restored = true;
			const rows = yield* store
				.read((tx) =>
					tx.all<{ key: string; value_json: string }>(
						"SELECT key,value_json FROM kv WHERE key >= ? AND key < ?",
						...kvPrefixBounds(SAVED),
					),
				)
				.pipe(Effect.orElseSucceed(() => []));
			for (const row of rows) {
				const saved = Schema.decodeUnknownOption(Saved)(JSON.parse(row.value_json));
				if (saved._tag === "Some")
					entries.set(row.key.slice(SAVED.length), {
						at: saved.value.at,
						inbox: saved.value.inbox,
						digest: contentDigest(saved.value.inbox),
						failures: 0,
						triedAt: 0,
						busy: false,
						state: "unavailable",
					});
			}
		});

		const due = (entry: Entry, now: number) =>
			now - entry.triedAt >= Math.min(RETRY_MAX_MS, FRESH_MS * 2 ** Math.min(entry.failures, 4));

		const sweep = (now: number) =>
			Effect.gen(function* () {
				yield* restore;
				const map = yield* topology;
				const asks: readonly string[] = map?.asks ?? [];
				for (const hostId of entries.keys())
					if (!asks.includes(hostId)) {
						entries.delete(hostId);
						yield* forget(hostId);
					}
				if (!map) return [];
				return yield* Effect.forEach(asks, (hostId) =>
					Effect.gen(function* () {
						const entry = entries.get(hostId) ?? {
							at: null,
							digest: "",
							inbox: null,
							failures: 0,
							triedAt: 0,
							busy: false,
							state: "unavailable" as const,
						};
						entries.set(hostId, entry);
						const fiber = due(entry, now)
							? yield* refresh(map.account, hostId, entry).pipe(Effect.forkIn(scope))
							: undefined;
						return { entry, fiber, hostId };
					}),
				);
			});

		const read: InboxPeers["read"] = (now) =>
			Effect.gen(function* () {
				lastRead = now;
				const asked = yield* sweep(now);
				yield* Effect.forEach(
					asked,
					({ entry, fiber }) =>
						fiber && entry.inbox === null && entry.failures === 0
							? Fiber.await(fiber).pipe(Effect.timeoutOption(FIRST_WAIT_MS))
							: Effect.void,
					{ concurrency: "unbounded", discard: true },
				);
				return asked.map(
					({ entry, hostId }): PeerHost => ({
						hostId,
						label: entry.inbox?.label ?? "Another computer",
						state: entry.state,
						at: entry.at,
						inbox: entry.inbox,
					}),
				);
			});

		const locate = (id: string) => {
			for (const [hostId, { inbox }] of entries)
				if (inbox && (inbox.threads.includes(id) || inbox.scopes.includes(id))) return hostId;
			return undefined;
		};

		const call: InboxPeers["call"] = (hostId, method, params, requestId) =>
			Effect.gen(function* () {
				const map = yield* topology;
				if (!map?.asks.some((id) => id === hostId)) return yield* denied();
				const raw = yield* network.send(map.account, hostId, "peer-call", {
					method,
					params,
					...(requestId ? { requestId } : {}),
				});
				const outcome = asRecord(yield* collect(map.account, hostId, raw));
				if (outcome.ok === true) return asRecord(outcome.result);
				const error = asRecord(outcome.error);
				return yield* new HostCallError({
					code: isCode(error.code) ? error.code : "unavailable",
					message: typeof error.message === "string" ? error.message : offline().message,
				});
			});

		const stops = makePeerStops({
			store,
			call,
			reachable: (hostId) => entries.get(hostId)?.state === "current",
			changed: announce,
		});

		const isHere = (id: string) =>
			id.startsWith("thr_")
				? store
						.read(
							(tx) =>
								tx.get(
									"SELECT 1 AS here FROM threads WHERE thread_id=? AND placement_state='here'",
									id,
								) !== undefined,
						)
						.pipe(Effect.orElseSucceed(() => true))
				: Effect.succeed(false);

		const forward: InboxPeers["forward"] = (req, requestId) =>
			Effect.gen(function* () {
				if (!req.isOwnerSocket || entries.size === 0) return undefined;
				const target = forwarded(req.method, asRecord(req.params));
				if (!target?.id) return undefined;
				const hostId = locate(target.id);
				if (!hostId || (yield* isHere(target.id))) return undefined;
				if (req.method === "thread.entries" && !opened.has(target.id))
					opened.set(target.id, {
						digest: "",
						until: (yield* Clock.currentTimeMillis) + OPEN_GRACE_MS,
					});
				const params = asRecord(req.params);
				const id = target.mutates ? requestId : undefined;
				const at = yield* Clock.currentTimeMillis;
				const threadId = target.id;
				return yield* call(hostId, req.method, params, id).pipe(
					Effect.catch((error) =>
						req.method === "thread.interrupt" &&
						error.code === "unavailable" &&
						Schema.is(ThreadId)(threadId)
							? stops
									.keep({ threadId, hostId, params, requestId, at })
									.pipe(Effect.as({ status: "queued", deliveryId: requestId }))
							: Effect.fail(error),
					),
				);
			});

		const handle: InboxPeers["handle"] = (account, source, action, body) =>
			Effect.gen(function* () {
				const map = yield* topology;
				if (map?.account !== account || source === self || !map.trusts(source))
					return yield* denied();
				const now = yield* Clock.currentTimeMillis;
				if (action === "peer-part") {
					const { key, part } = yield* decode(PartRequest, body);
					const held = replies.get(key);
					const data = held?.parts[part];
					if (!held || data === undefined) return yield* offline();
					return { key, parts: held.parts.length, data };
				}
				if (action === "peer-call") {
					const q = yield* decode(CallRequest, body);
					const target = forwarded(q.method, q.params);
					if (!target) return yield* denied();
					const relayed =
						map.home && target.id && !(yield* isHere(target.id)) ? locate(target.id) : undefined;
					const outcome = yield* (
						relayed && relayed !== source
							? call(relayed, q.method, q.params, q.requestId)
							: deps.dispatch(q.method, q.params, q.requestId)
					).pipe(Effect.result);
					return reply(
						outcome._tag === "Success"
							? { ok: true, result: outcome.success }
							: {
									ok: false,
									error: { code: outcome.failure.code, message: outcome.failure.message },
								},
						now,
					);
				}
				const inbox = yield* published(source, now, map.home);
				return body.known === contentDigest(inbox) ? { unchanged: true } : reply(inbox, now);
			});

		const published = (source: string, now: number, home: boolean) =>
			Effect.gen(function* () {
				const {
					harnessOf: _harness,
					accountId: _account,
					...own
				} = yield* deps.local(identity.principalId, now);
				const others = home ? (yield* read(now)).filter((peer) => peer.hostId !== source) : [];
				const all = others.flatMap((peer) => (peer.inbox ? [peer.inbox] : []));
				return yield* decode(PeerInbox, {
					hostId: self,
					label: yield* deps.label,
					directory: own.directory,
					sources: [
						...own.sources,
						...others.flatMap((peer) => [
							{ sourceId: peer.hostId, label: peer.label, state: peer.state, asOf: peer.at },
							...(peer.inbox?.sources ?? []),
						]),
					],
					drafts: [...own.drafts, ...all.flatMap((inbox) => inbox.drafts)],
					updates: [...own.updates, ...all.flatMap((inbox) => inbox.updates)],
					developments: [...own.developments, ...all.flatMap((inbox) => inbox.developments ?? [])],
					owned: [...own.owned, ...all.flatMap((inbox) => inbox.owned)],
					threads: [...own.threads, ...all.flatMap((inbox) => inbox.threads)],
					scopes: [...own.scopes, ...all.flatMap((inbox) => inbox.scopes)],
					seats: [...(yield* deps.roomSeats()), ...all.flatMap((inbox) => inbox.seats)],
				});
			});

		const homes: Elsewhere = {
			scopes: Effect.gen(function* () {
				const peers = yield* read(yield* Clock.currentTimeMillis);
				return {
					open: peers.flatMap(({ inbox, state }) =>
						state === "current" && inbox
							? inbox.scopes.map((scope) => ({
									scope,
									name: inbox.sources.find(({ sourceId }) => sourceId === scope)?.label ?? scope,
								}))
							: [],
					),
					away: peers.flatMap(({ label, state }) => (state === "current" ? [] : [label])),
				};
			}).pipe(Effect.orElseSucceed(() => ({ open: [], away: [] }))),
			call: (scope, args) =>
				Effect.gen(function* () {
					yield* read(yield* Clock.currentTimeMillis);
					const hostId = locate(scope);
					if (!hostId) return yield* offline();
					const requestId = sha256Hex(canonicalJson([self, scope, args]));
					const reply = yield* call(
						hostId,
						"project.op",
						{ projectId: scope, op: "work_relay", args },
						requestId,
					);
					return asRecord(reply.result);
				}),
		};

		const openThreads = Effect.gen(function* () {
			for (const [id, seen] of opened) {
				const now = yield* Clock.currentTimeMillis;
				const channel = `thread:${id}`;
				if (publisher.watching(channel) > 0) seen.until = now + OPEN_GRACE_MS;
				const hostId = locate(id);
				if (now > seen.until || !hostId) {
					opened.delete(id);
					continue;
				}
				const latest = yield* call(hostId, "thread.get", { threadId: id }).pipe(Effect.option);
				if (latest._tag === "None") continue;
				const digest = sha256Hex(canonicalJson(latest.value));
				if (seen.digest !== digest && seen.digest !== "")
					publisher.publish(channel, { kind: "peer.changed" }, { nowMs: now });
				seen.digest = digest;
			}
		});

		return {
			read,
			seats: () => [...entries.values()].flatMap(({ inbox }) => inbox?.seats ?? []),
			stopping: stops.pending,
			holds: (id) => locate(id) !== undefined,
			call,
			ask: (holder, method, itemId) => {
				const hostId = entries.has(holder) ? holder : [...entries.keys()][0];
				return hostId
					? call(hostId, method, { itemId }).pipe(Effect.option, Effect.map(Option.getOrUndefined))
					: Effect.succeed(undefined);
			},
			forward,
			handle,
			homes,
			follow: Effect.forever(
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					if (now - lastRead < WATCH_MS || publisher.watching("host:threads") > 0)
						yield* sweep(now);
					yield* openThreads;
					yield* stops.deliver;
				}).pipe(Effect.ignore, Effect.andThen(Effect.sleep("1 second"))),
			),
		};
	});
}

// invariant(mission-control-13): times of checking are not news. Two answers that differ only in when they were read count as the same Inbox.
const contentDigest = ({ sources, ...inbox }: PeerInbox) =>
	sha256Hex(
		canonicalJson({ ...inbox, sources: sources.map(({ asOf: _asOf, ...source }) => source) }),
	);
