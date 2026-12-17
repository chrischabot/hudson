import { expect, test } from "bun:test";
import { TransportError } from "@hudson/client/errors";
import { makeSspSession, type SspByteChannel, type SspSession } from "@hudson/client/ssp-session";
import type { CarrierCandidate } from "@hudson/client/transport";
import { type ChannelPublisherService, makeChannelPublisher } from "@hudson/host/session";
import { decodeEnvelope, type WireHeader } from "@hudson/protocol/codec";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import {
	negotiateSspHello,
	SSP_PROTOCOL_MAJOR,
	SSP_PROTOCOL_MINOR,
	SspHeader,
	SspHello,
	sspKnownFeatures,
	sspSessionDefaults,
} from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { ClockDomain } from "./kit/clock.ts";
import type { SimRandom } from "./kit/random.ts";
import {
	assertDeterministic,
	runSimulation,
	type SimInvariant,
	type SimulationSpec,
	soakTimeoutMs,
} from "./kit/runner.ts";
import type { SimWorld } from "./kit/world.ts";

const HOST_ID = "host_abcdefghijklmnopqrstuvwxyz";
const EPOCH = "simepoch0000000000000A";
const TOKEN = "sim-local-ssp-token";
const CHANNELS = ["thread:sim-1", "thread:sim-2"] as const;
const CANDIDATE: CarrierCandidate = {
	carrier: "unix",
	address: "sim:/hudson.sock",
	hostId: HOST_ID,
};
const MUTATE = "sim.increment";
const DIAL_TIMEOUT_MS = 3_000;
const SETTLE_MS = 30_000;

const decodeHeader = Schema.decodeUnknownOption(SspHeader);
const decodeHello = Schema.decodeUnknownOption(SspHello);

interface Pipe {
	lastAt: number;
}

class SimConnection {
	readonly id: number;
	open = true;
	authenticated = false;
	readonly decoder = new FrameDecoder();
	readonly subscriptions = new Map<number, number>();
	readonly toServer: Pipe = { lastAt: 0 };
	readonly toClient: Pipe = { lastAt: 0 };
	onBytes: (bytes: Uint8Array<ArrayBuffer>) => void = () => undefined;
	onClose: (reason: string) => void = () => undefined;

	constructor(id: number) {
		this.id = id;
	}
}

interface MutationRecord {
	readonly requestId: string;
	readonly result: number;
	applied: number;
}

class SimSspHost {
	readonly publisher: ChannelPublisherService = makeChannelPublisher(EPOCH);
	readonly connections = new Set<SimConnection>();
	readonly mutations = new Map<string, MutationRecord>();
	readonly heads = new Map<string, number>();
	counter = 0;
	reachable = true;
	maxDelayMs = 20;
	#nextConnection = 1;
	readonly #sim: SimWorld;
	readonly #random: SimRandom;

	constructor(sim: SimWorld, random: SimRandom) {
		this.#sim = sim;
		this.#random = random;
	}

	#ship(conn: SimConnection, pipe: Pipe, deliver: () => void): void {
		const at = Math.max(
			pipe.lastAt,
			this.#sim.now() + this.#random.between(1, Math.max(1, this.maxDelayMs)),
		);
		pipe.lastAt = at;
		this.#sim.clock.schedule(at, () => {
			if (conn.open) deliver();
		});
	}

	toClient(conn: SimConnection, bytes: Uint8Array<ArrayBuffer>): number {
		if (!conn.open) return 0;
		const copy = new Uint8Array(bytes);
		this.#ship(conn, conn.toClient, () => conn.onBytes(copy));
		return bytes.byteLength;
	}

	#writeHeader(conn: SimConnection, header: WireHeader): void {
		this.toClient(conn, encodeFramedEnvelope(header));
	}

	dial(): SimConnection {
		const conn = new SimConnection(this.#nextConnection++);
		this.connections.add(conn);
		this.#sim.trace.record("conn.open", { id: conn.id });
		return conn;
	}

	clientSend(conn: SimConnection, bytes: Uint8Array<ArrayBuffer>): void {
		const copy = new Uint8Array(bytes);
		this.#ship(conn, conn.toServer, () => this.#serverBytes(conn, copy));
	}

	reset(conn: SimConnection, reason: string): void {
		if (!conn.open) return;
		conn.open = false;
		this.connections.delete(conn);
		for (const subscriberId of conn.subscriptions.values())
			this.publisher.unsubscribe(subscriberId, reason);
		conn.subscriptions.clear();
		this.#sim.trace.record("conn.reset", { id: conn.id, reason });
		this.#sim.clock.schedule(this.#sim.now() + this.#random.between(1, 50), () =>
			conn.onClose(reason),
		);
	}

	publish(channel: string): number {
		const k = (this.heads.get(channel) ?? 0) + 1;
		const revision = this.publisher.publish(channel, { k });
		this.heads.set(channel, revision.seq);
		this.#sim.trace.record("publish", { channel, seq: revision.seq, k });
		return revision.seq;
	}

	#serverBytes(conn: SimConnection, bytes: Uint8Array<ArrayBuffer>): void {
		try {
			conn.decoder.push(bytes, (raw) => {
				if (!conn.open) return;
				const envelope = decodeEnvelope(raw);
				this.#handle(conn, envelope.header as Record<string, unknown>);
			});
		} catch (error) {
			this.#writeHeader(conn, {
				t: "bye",
				reason: error instanceof Error ? error.message : String(error),
			});
			this.reset(conn, "protocol");
		}
	}

	#handle(conn: SimConnection, header: Record<string, unknown>): void {
		if (!conn.authenticated) {
			const peer = decodeHello(header);
			if (header.t !== "hello" || Option.isNone(peer)) {
				this.#writeHeader(conn, { t: "bye", reason: "Expected hello frame" });
				this.reset(conn, "protocol");
				return;
			}
			const negotiation = negotiateSspHello(
				{
					t: "hello",
					protocol: SSP_PROTOCOL_MAJOR,
					minor: SSP_PROTOCOL_MINOR,
					role: "daemon",
					epoch: EPOCH,
					features: sspKnownFeatures,
					compression: [],
					calls: sspSessionDefaults.calls,
					limits: sspSessionDefaults.limits,
					time: this.#sim.trueTime.currentTimeMillisUnsafe(),
				},
				peer.value,
				{ kind: "unix", token: TOKEN },
			);
			if (!negotiation.ok) {
				this.#writeHeader(conn, { t: "bye", reason: negotiation.reason });
				this.reset(conn, "refused");
				return;
			}
			conn.authenticated = true;
			this.#writeHeader(conn, negotiation.ack as unknown as WireHeader);
			return;
		}
		const parsed = decodeHeader(header);
		if (Option.isNone(parsed)) return;
		const frame = parsed.value;
		switch (frame.t) {
			case "ping":
				this.#writeHeader(conn, { t: "pong", n: frame.n });
				return;
			case "sub": {
				const existing = conn.subscriptions.get(frame.sid);
				if (existing !== undefined) this.publisher.unsubscribe(existing, "replaced");
				const from: Readonly<Record<string, unknown>> = frame.from ?? {};
				const sid = frame.sid;
				const { subscriber, mode } = this.publisher.subscribe({
					sid,
					channel: frame.channel,
					...(typeof from.seq === "number" ? { fromSeq: from.seq } : {}),
					...(typeof from.epoch === "string" ? { fromEpoch: from.epoch } : {}),
					sink: {
						write: (bytes) => this.toClient(conn, bytes),
						writeParts: (prefix, body) => {
							const joined = new Uint8Array(prefix.byteLength + body.byteLength);
							joined.set(prefix, 0);
							joined.set(body, prefix.byteLength);
							return this.toClient(conn, joined);
						},
						onClose: (reason) => {
							conn.subscriptions.delete(sid);
							if (conn.open) this.#writeHeader(conn, { t: "end", sid, reason });
						},
					},
				});
				conn.subscriptions.set(sid, subscriber.id);
				this.#sim.trace.record("server.sub", {
					conn: conn.id,
					sid,
					channel: frame.channel,
					from: from.seq ?? null,
					mode,
				});
				return;
			}
			case "unsub": {
				const subscriberId = conn.subscriptions.get(frame.sid);
				if (subscriberId !== undefined) {
					conn.subscriptions.delete(frame.sid);
					this.publisher.unsubscribe(subscriberId, "unsubscribed");
				}
				return;
			}
			case "ack": {
				const subscriberId = conn.subscriptions.get(frame.sid);
				if (subscriberId !== undefined) {
					this.publisher.ack(
						subscriberId,
						frame.n,
						typeof frame.generation === "number" ? frame.generation : undefined,
					);
				}
				return;
			}
			case "call": {
				const reply = (header: WireHeader) => {
					this.#sim.clock.schedule(this.#sim.now() + this.#random.between(0, 300), () => {
						if (conn.open) this.#writeHeader(conn, header);
					});
				};
				if (frame.method !== MUTATE || frame.requestId === undefined) {
					reply({ t: "res", id: frame.id, ok: true, result: { counter: this.counter } });
					return;
				}
				let record = this.mutations.get(frame.requestId);
				if (!record) {
					this.counter += 1;
					record = { requestId: frame.requestId, result: this.counter, applied: 0 };
					this.mutations.set(frame.requestId, record);
				}
				record.applied += 1;
				this.#sim.trace.record("server.call", {
					conn: conn.id,
					requestId: frame.requestId,
					delivery: record.applied,
					result: record.result,
				});
				reply({ t: "res", id: frame.id, ok: true, result: { counter: record.result } });
				return;
			}
			default:
				return;
		}
	}
}

interface ConsumerState {
	readonly channel: string;
	last: number | null;
	resets: number;
	frames: number;
	fiber?: Fiber.Fiber<void, unknown>;
}

interface PendingMutation {
	readonly requestId: string;
	settled: "pending" | "ok" | "failed";
	result?: number;
}

interface SspWorld {
	readonly sim: SimWorld;
	readonly host: SimSspHost;
	readonly random: SimRandom;
	readonly domain: ClockDomain;
	readonly scope: Scope.Closeable;
	readonly session: SspSession;
	readonly consumers: ConsumerState[];
	readonly mutations: PendingMutation[];
	readonly violations: string[];
	nextRequest: number;
}

function dialer(sim: SimWorld, host: SimSspHost) {
	return (_candidate: CarrierCandidate, _signal: AbortSignal) =>
		Effect.callback<SspByteChannel, TransportError>((resume) => {
			if (!host.reachable) {
				const timer = sim.clock.schedule(sim.now() + DIAL_TIMEOUT_MS, () =>
					resume(
						Effect.fail(
							new TransportError({
								code: "dial_failed",
								message: "host unreachable",
								retryable: true,
								hostId: HOST_ID,
							}),
						),
					),
				);
				return Effect.sync(() => {
					timer.cancelled = true;
				});
			}
			const conn = host.dial();
			const channel: SspByteChannel = {
				auth: TOKEN,
				send: (bytes) => {
					if (!conn.open) throw new Error("connection reset");
					host.clientSend(conn, bytes);
				},
				listen: (onBytes, onClose) => {
					conn.onBytes = onBytes;
					conn.onClose = onClose;
				},
				close: () => host.reset(conn, "client closed"),
			};
			const timer = sim.clock.schedule(sim.now() + 2, () => resume(Effect.succeed(channel)));
			return Effect.sync(() => {
				timer.cancelled = true;
				host.reset(conn, "dial abandoned");
			});
		});
}

function consume(world: SspWorld, consumer: ConsumerState): Effect.Effect<void, unknown> {
	return Stream.runForEach(world.session.subscribe(consumer.channel), (frame) =>
		Effect.sync(() => {
			consumer.frames += 1;
			const seq = typeof frame.cursor.seq === "number" ? frame.cursor.seq : Number.NaN;
			if (frame.kind === "snap") {
				world.sim.trace.record("client.snap", {
					channel: consumer.channel,
					seq,
					reset: frame.reset,
					body: frame.body === null ? null : "state",
				});
				if (frame.body === null) {
					if (consumer.last !== null && seq !== consumer.last) {
						world.violations.push(
							`${consumer.channel} continued from seq ${seq} but had folded through ${consumer.last}`,
						);
					}
				} else {
					if (consumer.last !== null) consumer.resets += 1;
					consumer.last = seq;
				}
				return;
			}
			const body = frame.body as { readonly k?: unknown } | null;
			world.sim.trace.record("client.upd", { channel: consumer.channel, seq });
			if (consumer.last === null) {
				world.violations.push(`${consumer.channel} received update ${seq} before any snapshot`);
			} else if (seq <= consumer.last) {
				world.violations.push(
					`${consumer.channel} received update ${seq} again after folding through ${consumer.last}`,
				);
			} else if (seq !== consumer.last + 1) {
				world.violations.push(
					`${consumer.channel} skipped from ${consumer.last} to ${seq} without a reset snapshot`,
				);
			}
			if (body?.k !== seq)
				world.violations.push(
					`${consumer.channel} update ${seq} carried payload ${JSON.stringify(body)}`,
				);
			consumer.last = Math.max(consumer.last ?? seq, seq);
		}),
	);
}

function startMutation(world: SspWorld): void {
	const requestId = `0190a000-0000-7000-8000-${(world.nextRequest++).toString(16).padStart(12, "0")}`;
	const pending: PendingMutation = { requestId, settled: "pending" };
	world.mutations.push(pending);
	world.sim.trace.record("client.mutate", { requestId });
	world.sim.fork(
		world.session.mutate<{ readonly counter: number }>(MUTATE, { by: 1 }, requestId).pipe(
			Effect.exit,
			Effect.flatMap((exit) =>
				Effect.sync(() => {
					if (pending.settled !== "pending")
						world.violations.push(`mutation ${requestId} settled twice`);
					if (Exit.isSuccess(exit)) {
						pending.settled = "ok";
						pending.result = exit.value.counter;
					} else {
						pending.settled = "failed";
					}
					world.sim.trace.record("client.mutated", {
						requestId,
						settled: pending.settled,
						result: pending.result ?? null,
					});
				}),
			),
		),
		world.domain,
	);
}

function resetAll(world: SspWorld, reason: string): void {
	for (const conn of [...world.host.connections]) world.host.reset(conn, reason);
}

const actions: SimulationSpec<SspWorld>["actions"] = [
	{
		name: "publish",
		weight: 30,
		run: async (world, random) => {
			const count = random.between(1, 6);
			for (let i = 0; i < count; i++) world.host.publish(random.pick(CHANNELS));
		},
	},
	{
		name: "mutate",
		weight: 10,
		run: async (world) => {
			startMutation(world);
		},
	},
	{
		name: "mutate-across-reset",
		weight: 8,
		run: async (world, random) => {
			startMutation(world);
			await world.sim.advance(random.between(0, 400));
			resetAll(world, "carrier reset mid-call");
		},
	},
	{
		name: "advance",
		weight: 25,
		run: async (world, random) => {
			const ms = random.between(5, 4_000);
			world.sim.trace.record("advance", { ms });
			await world.sim.advance(ms);
		},
	},
	{
		name: "disconnect",
		weight: 6,
		run: async (world) => {
			resetAll(world, "carrier reset");
		},
	},
	{
		name: "latency",
		weight: 5,
		run: async (world, random) => {
			world.host.maxDelayMs = random.pick([2, 20, 250, 1_500]);
			world.sim.trace.record("latency", { maxDelayMs: world.host.maxDelayMs });
		},
	},
	{
		name: "partition",
		weight: (world) => (world.host.reachable ? 3 : 0),
		run: async (world) => {
			world.host.reachable = false;
			resetAll(world, "partition");
			world.sim.trace.record("partition");
		},
	},
	{
		name: "heal",
		weight: (world) => (world.host.reachable ? 0 : 6),
		run: async (world) => {
			world.host.reachable = true;
			world.sim.trace.record("heal");
		},
	},
];

const invariants: readonly SimInvariant<SspWorld>[] = [
	{
		name: "subscribers fold every published update exactly once and in order across reconnects",
		check: (world) => world.violations[0],
	},
	{
		name: "a mutation resolves only with the host's single application of its requestId",
		check: (world) => {
			for (const mutation of world.mutations) {
				const record = world.host.mutations.get(mutation.requestId);
				if (mutation.settled === "ok") {
					if (!record)
						return `mutation ${mutation.requestId} succeeded but the host never received it`;
					if (record.result !== mutation.result) {
						return `mutation ${mutation.requestId} resolved with ${mutation.result} but the host applied it as ${record.result}`;
					}
				}
			}
			const results = new Set<number>();
			for (const record of world.host.mutations.values()) {
				if (results.has(record.result))
					return `two requestIds share counter value ${record.result}`;
				results.add(record.result);
			}
			if (world.host.counter !== world.host.mutations.size) {
				return `host counter ${world.host.counter} != distinct requestIds ${world.host.mutations.size}`;
			}
			return undefined;
		},
	},
];

const finalInvariants: readonly SimInvariant<SspWorld>[] = [
	{
		name: "after healing every subscriber has caught up with the channel head",
		check: (world) => {
			for (const consumer of world.consumers) {
				const head = world.host.heads.get(consumer.channel) ?? 0;
				if (consumer.last !== head)
					return `${consumer.channel} folded through ${consumer.last} but the head is ${head}`;
			}
			return undefined;
		},
	},
	{
		name: "after healing every mutation has resolved successfully",
		check: (world) => {
			for (const mutation of world.mutations) {
				if (mutation.settled !== "ok")
					return `mutation ${mutation.requestId} is ${mutation.settled} after healing`;
			}
			return undefined;
		},
	},
];

const spec: SimulationSpec<SspWorld> = {
	name: "ssp session cutover under carrier resets and partitions",
	file: import.meta.path,
	defaultRuns: 5,
	steps: (random) => random.between(60, 120),
	simOf: (world) => world.sim,
	setup: async (sim) => {
		const random = sim.random.fork("ssp");
		const host = new SimSspHost(sim, random.fork("host"));
		const domain = sim.clock.domain({ label: "client", offsetMs: random.between(-60_000, 60_000) });
		const scope = await sim.run(Scope.make(), domain);
		const session = await sim.run(
			makeSspSession({
				hostId: HOST_ID,
				dial: dialer(sim, host),
				candidates: Effect.succeed([CANDIDATE]),
			}).pipe(Scope.provide(scope)),
			domain,
		);
		const world: SspWorld = {
			sim,
			host,
			random,
			domain,
			scope,
			session,
			consumers: CHANNELS.map((channel) => ({ channel, last: null, resets: 0, frames: 0 })),
			mutations: [],
			violations: [],
			nextRequest: 1,
		};
		for (const consumer of world.consumers) {
			consumer.fiber = sim.fork(consume(world, consumer).pipe(Scope.provide(scope)), domain);
		}
		await sim.advance(100);
		return world;
	},
	actions,
	invariants,
	finale: async (world) => {
		world.host.reachable = true;
		world.host.maxDelayMs = 20;
		world.sim.trace.record("finale.heal");
		await world.sim.advance(SETTLE_MS);
	},
	finalInvariants,
	teardown: async (world) => {
		world.host.reachable = false;
		resetAll(world, "teardown");
		await world.sim.run(Scope.close(world.scope, Exit.void), world.domain).catch(() => undefined);
		world.domain.kill();
	},
};

test(
	"subscriptions and mutations survive carrier cutover exactly once and in order",
	async () => {
		const runs = await runSimulation(spec);
		expect(runs.length).toBeGreaterThan(0);
	},
	soakTimeoutMs(spec.defaultRuns, 12_000),
);

test("one seed fully determines the ssp cutover trace", async () => {
	const digest = await assertDeterministic(spec, 0x5eed_55b0_0000_0001n);
	expect(digest).toMatch(/^[0-9a-f]{64}$/u);
}, 60_000);
