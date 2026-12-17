import { expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CARRIER_REQUEST_TIMEOUT_MS,
	OUTBOX_ABANDONMENT_MS,
	OUTBOX_DUPLICATE_WARNING,
	OUTBOX_SENDING_LEASE_MS,
	type OutboxLedgerRecord,
} from "@hudson/channels";
import type { CarrierFetch } from "@hudson/channels/adapters";
import { type LocalChannelRuntime, startLocalChannelRuntime } from "@hudson/channels/local-runtime";
import { x25519Keygen } from "@hudson/protocol/crypto";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import type { ClockDomain } from "./kit/clock.ts";
import { SimNetwork } from "./kit/network.ts";
import type { SimRandom } from "./kit/random.ts";
import {
	assertDeterministic,
	runSimulation,
	type SimInvariant,
	type SimulationSpec,
	soakTimeoutMs,
} from "./kit/runner.ts";
import { trackAsync } from "./kit/scheduler.ts";
import type { SimWorld } from "./kit/world.ts";

const HUDSON = "hudson";
const CARRIER = "discord";
const API = "https://discord.sim/api/v10";
const BINDING = "bnd_sim_discord";
const APP_ID = "4100000000000001";
const SWEEP_MS = 15_000;
const CHANNELS = ["5100000000000001", "5100000000000002"] as const;
const FORBIDDEN = "5100000000000403";
const SHARED_TEXT = "On it.";
// invariant(N9): a row claimed just before its deadline is held by its lease or its bounded reconcile-and-send, then the next sweep abandons it, whatever the backlog
const ABANDONMENT_SLACK_MS =
	Math.max(OUTBOX_SENDING_LEASE_MS, 2 * CARRIER_REQUEST_TIMEOUT_MS) + SWEEP_MS;

type CarrierMode = "ok" | "unavailable" | "throttled" | "ambiguous";

interface CarrierMessage {
	readonly id: string;
	readonly channel: string;
	readonly content: string;
	readonly at: number;
}

class SimDiscord {
	readonly messages: CarrierMessage[] = [];
	mode: CarrierMode = "ok";
	#next = 1n;
	readonly #sim: SimWorld;
	readonly #random: SimRandom;

	constructor(sim: SimWorld, random: SimRandom) {
		this.#sim = sim;
		this.#random = random;
	}

	handle(
		method: string,
		url: URL,
		body: string,
	): { status: number; body: string; headers?: Record<string, string> } {
		const match = /^\/api\/v10\/channels\/(\d+)\/messages$/u.exec(url.pathname);
		if (!match?.[1]) return { status: 404, body: JSON.stringify({ message: "Unknown route" }) };
		const channel = match[1];
		if (this.mode === "unavailable") {
			return { status: 503, body: JSON.stringify({ message: "upstream overloaded" }) };
		}
		if (this.mode === "throttled") {
			return {
				status: 429,
				body: JSON.stringify({ message: "rate limited", retry_after: 2.5 }),
				headers: { "retry-after": "3" },
			};
		}
		if (method === "GET") {
			const limit = Number(url.searchParams.get("limit") ?? "50");
			const recent = this.messages
				.filter((m) => m.channel === channel)
				.slice(-limit)
				.reverse()
				.map((m) => ({
					id: m.id,
					content: m.content,
					timestamp: new Date(m.at).toISOString(),
					author: { id: APP_ID, bot: true, username: "Hudson" },
				}));
			return { status: 200, body: JSON.stringify(recent) };
		}
		if (channel === FORBIDDEN) {
			return { status: 403, body: JSON.stringify({ message: "Missing Access" }) };
		}
		const content = String((JSON.parse(body) as { content?: unknown }).content ?? "");
		const ambiguous = this.mode === "ambiguous";
		if (!ambiguous || this.#random.chance(0.5)) {
			const message: CarrierMessage = {
				id: String(1_300_000_000_000_000_000n + this.#next++),
				channel,
				content,
				at: this.#sim.now(),
			};
			this.messages.push(message);
			this.#sim.trace.record("carrier.message", { id: message.id, channel, content });
			if (!ambiguous) {
				return {
					status: 200,
					body: JSON.stringify({ id: message.id, channel_id: channel, content }),
				};
			}
		}
		return { status: 200, body: "<html><body>502 Bad Gateway</body></html>" };
	}
}

class SimResponse extends Response {
	override text(): Promise<string> {
		return trackAsync(super.text());
	}
}

interface Incarnation {
	readonly n: number;
	readonly domain: ClockDomain;
	readonly scope: Scope.Closeable;
	readonly runtime: LocalChannelRuntime;
}

interface Outbound {
	readonly outboundId: string;
	readonly conversationId: string;
	readonly channel: string;
	readonly markdown: string;
	readonly shared: boolean;
}

interface ChannelWorld {
	readonly sim: SimWorld;
	readonly network: SimNetwork;
	readonly carrier: SimDiscord;
	readonly directory: string;
	readonly fetchTimeoutMs: number;
	readonly outbounds: Outbound[];
	readonly incarnations: Incarnation[];
	ledger: ReadonlyMap<string, OutboxLedgerRecord>;
	current: Incarnation;
}

const CHANNEL_KEYS = x25519Keygen();

function simFetch(
	world: () => ChannelWorld,
	incarnation: () => Incarnation | undefined,
	n: number,
): CarrierFetch {
	return (input, init) => {
		const w = world();
		const url = new URL(
			typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
		);
		const method = init?.method ?? "GET";
		const body = typeof init?.body === "string" ? init.body : "";
		return new Promise<Response>((resolve, reject) => {
			let settled = false;
			const finish = (fn: () => void) => {
				if (settled) return;
				settled = true;
				timeout.cancelled = true;
				if (incarnation()?.n !== n) return;
				fn();
			};
			const timeout = w.sim.clock.schedule(w.sim.now() + w.fetchTimeoutMs, () =>
				finish(() => reject(new TypeError(`fetch failed: ${method} ${url.pathname} timed out`))),
			);
			w.network.send(HUDSON, CARRIER, () => {
				const reply = w.carrier.handle(method, url, body);
				w.network.send(CARRIER, HUDSON, () =>
					finish(() =>
						resolve(
							new SimResponse(reply.body, {
								status: reply.status,
								headers: { "content-type": "application/json", ...reply.headers },
							}),
						),
					),
				);
			});
		});
	};
}

async function boot(world: ChannelWorld, n: number): Promise<Incarnation> {
	const domain = world.sim.clock.domain({ label: `hudson-${n}` });
	const scope = await world.sim.run(Scope.make());
	const runtime = await world.sim.run(
		startLocalChannelRuntime({
			accountId: "acct_sim",
			hostId: "host_sim",
			directory: world.directory,
			inboundPublicKey: CHANNEL_KEYS.publicKey,
			inboundPrivateKey: CHANNEL_KEYS.privateKey,
			sweepIntervalMs: SWEEP_MS,
			fetch: simFetch(
				() => world,
				() => world.incarnations.at(-1),
				n,
			),
			home: {
				epochFor: () => Effect.succeed(1),
				threadFor: () => Effect.succeed("thr_sim"),
				managerNamed: () => Effect.succeed(null),
				insertDelivery: () => Effect.succeed({ submissionId: "sub_sim" }),
			},
		}).pipe(Scope.provide(scope)),
		domain,
	);
	const incarnation = { n, domain, scope, runtime };
	world.incarnations.push(incarnation);
	world.current = incarnation;
	world.sim.trace.record("hudson.boot", { incarnation: n });
	return incarnation;
}

const baseText = (content: string) =>
	content.endsWith(`\n\n${OUTBOX_DUPLICATE_WARNING}`)
		? { text: content.slice(0, -(OUTBOX_DUPLICATE_WARNING.length + 2)), warned: true }
		: { text: content, warned: false };

function newOutbound(world: ChannelWorld, random: SimRandom): Outbound {
	const n = world.outbounds.length + 1;
	const forbidden = random.chance(0.03);
	const channel = forbidden ? FORBIDDEN : random.pick(CHANNELS);
	const shared = !forbidden && random.chance(0.1);
	const outbound: Outbound = {
		outboundId: `ob_${String(n).padStart(4, "0")}`,
		conversationId: `discord:${channel}`,
		channel,
		markdown: shared ? SHARED_TEXT : `Update ${n} for channel ${channel.slice(-1)}`,
		shared,
	};
	world.outbounds.push(outbound);
	return outbound;
}

function failureCode(exit: Exit.Exit<unknown, unknown>): string {
	if (Exit.isSuccess(exit)) return "none";
	const error = Exit.findErrorOption(exit);
	if (error._tag === "None") return "defect";
	const value = error.value as { readonly code?: string; readonly _tag?: string };
	return value.code ?? value._tag ?? "unknown";
}

async function deliver(world: ChannelWorld, outbound: Outbound, replay: boolean): Promise<void> {
	const exit = await world.sim.exit(
		world.current.runtime.deliver({
			bindingId: BINDING,
			frame: {
				t: "post",
				outboundId: outbound.outboundId,
				conversationId: outbound.conversationId,
				markdown: outbound.markdown,
			},
		}),
		world.current.domain,
	);
	world.sim.trace.record(replay ? "deliver.replay" : "deliver", {
		outboundId: outbound.outboundId,
		outcome: Exit.isSuccess(exit)
			? { applied: exit.value.appliedRevision, ids: exit.value.platformMessageIds }
			: { failed: failureCode(exit) },
	});
}

const invariants: readonly SimInvariant<ChannelWorld>[] = [
	{
		name: "a recorded platform id is a carrier message carrying that outbound's text",
		check: (world) => {
			const byId = new Map(world.carrier.messages.map((m) => [m.id, m]));
			const owners = new Map<string, string>();
			for (const outbound of world.outbounds) {
				const row = world.ledger.get(outbound.outboundId);
				if (row?.state !== "sent") continue;
				for (const id of row.platformMessageIds ?? []) {
					const message = byId.get(id);
					if (!message) return `${outbound.outboundId} claims unknown platform id ${id}`;
					if (message.channel !== outbound.channel) {
						return `${outbound.outboundId} claims ${id} from channel ${message.channel}`;
					}
					if (baseText(message.content).text !== outbound.markdown) {
						return `${outbound.outboundId} claims ${id} whose text is ${JSON.stringify(message.content)}`;
					}
					const owner = owners.get(id);
					if (owner) return `${id} is claimed by both ${owner} and ${outbound.outboundId}`;
					owners.set(id, outbound.outboundId);
				}
			}
			return undefined;
		},
	},
	{
		name: "a resend without the duplicate warning never follows an earlier delivery",
		check: (world) => {
			for (const outbound of world.outbounds) {
				if (outbound.shared) continue;
				const unwarned = world.carrier.messages.filter(
					(m) => m.channel === outbound.channel && m.content === outbound.markdown,
				);
				if (unwarned.length > 1) {
					return `${outbound.outboundId} reached the carrier ${unwarned.length} times without "${OUTBOX_DUPLICATE_WARNING}" (${unwarned.map((m) => m.id).join(", ")})`;
				}
			}
			return undefined;
		},
	},
	{
		name: "the ledger holds exactly one row per posted outbound id",
		check: (world) => {
			for (const outbound of world.outbounds) {
				if (!world.ledger.has(outbound.outboundId)) {
					return `${outbound.outboundId} was posted but has no ledger row`;
				}
			}
			const known = new Set(world.outbounds.map((o) => o.outboundId));
			for (const id of world.ledger.keys()) {
				if (!known.has(id)) return `ledger has unexpected row ${id}`;
			}
			return undefined;
		},
	},
	{
		name: "retries are bounded by the 24h abandonment window",
		check: (world) => {
			const now = world.current.domain.currentTimeMillisUnsafe();
			const slack = ABANDONMENT_SLACK_MS;
			for (const row of world.ledger.values()) {
				if (
					(row.state === "queued" || row.state === "sending") &&
					now > row.createdAt + OUTBOX_ABANDONMENT_MS + slack
				) {
					return `${row.outboundId} is still ${row.state} ${Math.round((now - row.createdAt) / 60_000)} minutes after creation`;
				}
				if (
					row.state === "abandoned" &&
					row.lastError !== "rejected" &&
					now < row.createdAt + OUTBOX_ABANDONMENT_MS
				) {
					return `${row.outboundId} was abandoned before the window closed (lastError=${row.lastError})`;
				}
			}
			return undefined;
		},
	},
];

const finalInvariants: readonly SimInvariant<ChannelWorld>[] = [
	{
		name: "after healing every outbound is delivered at least once or abandoned with cause",
		check: (world) => {
			for (const outbound of world.outbounds) {
				const row = world.ledger.get(outbound.outboundId);
				if (!row) return `${outbound.outboundId} has no ledger row`;
				if (row.state === "queued" || row.state === "sending") {
					return `${outbound.outboundId} is stuck in ${row.state} after heal (attempts=${row.attempts}, lastError=${row.lastError})`;
				}
				if (row.state === "sent") {
					const delivered = world.carrier.messages.some(
						(m) => m.channel === outbound.channel && baseText(m.content).text === outbound.markdown,
					);
					if (!delivered)
						return `${outbound.outboundId} is marked sent but never reached the carrier`;
				}
				if (outbound.channel === FORBIDDEN && row.state !== "abandoned") {
					return `${outbound.outboundId} to a forbidden channel ended ${row.state}`;
				}
			}
			return undefined;
		},
	},
];

async function crash(world: ChannelWorld, random: SimRandom): Promise<void> {
	const old = world.current;
	old.domain.kill();
	const wal = join(world.directory, "channels.sqlite-wal");
	const torn = existsSync(wal) && random.chance(0.5);
	if (torn) {
		const garbage = new Uint8Array(random.between(1, 4096));
		for (let i = 0; i < garbage.length; i++) garbage[i] = random.int(256);
		appendFileSync(wal, garbage);
	}
	world.sim.trace.record("hudson.crash", { incarnation: old.n, tornWalTail: torn });
	await boot(world, old.n + 1);
}

const spec: SimulationSpec<ChannelWorld> = {
	name: "channels outbox under transport faults",
	file: import.meta.path,
	defaultRuns: 4,
	pinnedSeeds: [0xa5cc01029c9b4a4dn, 0xf85e2027ac9d7f6an],
	steps: (random) => random.between(50, 90),
	simOf: (world) => world.sim,
	setup: async (sim) => {
		const random = sim.random.fork("channels");
		const directory = mkdtempSync(join(tmpdir(), "hh-sim-channels-"));
		const world = {
			sim,
			network: new SimNetwork(sim, random.fork("network")),
			carrier: new SimDiscord(sim, random.fork("carrier")),
			directory,
			fetchTimeoutMs: random.pick([20_000, 90_000]),
			outbounds: [],
			incarnations: [],
			ledger: new Map(),
		} as unknown as ChannelWorld;
		sim.trace.record("setup", { fetchTimeoutMs: world.fetchTimeoutMs });
		const first = await boot(world, 1);
		await sim.run(
			first.runtime.upsertBinding({
				bindingId: BINDING,
				platform: "discord",
				label: "Ops",
				secrets: { botToken: "sim-bot-token", applicationId: APP_ID, apiBaseUrl: API },
			}),
			first.domain,
		);
		return world;
	},
	observe: async (world) => {
		const rows = await world.sim.run(
			world.current.runtime.gateway.storage.read((state) =>
				Effect.succeed([...state.outboxLedger.values()]),
			),
			world.current.domain,
		);
		world.ledger = new Map(rows.map((row) => [row.outboundId, row]));
		world.sim.trace.record("ledger", {
			rows: rows
				.map(
					(row) =>
						`${row.outboundId}:${row.state}:${row.attempts}:${(row.platformMessageIds ?? []).join("+")}`,
				)
				.sort(),
		});
	},
	actions: [
		{
			name: "post",
			weight: 30,
			run: async (world, random) => deliver(world, newOutbound(world, random), false),
		},
		{
			name: "replay-post",
			weight: (world) => (world.outbounds.length > 0 ? 8 : 0),
			run: async (world, random) => deliver(world, random.pick(world.outbounds), true),
		},
		{
			name: "advance",
			weight: 25,
			run: async (world, random) => {
				const ms = random.weighted([
					[random.between(1_000, 30_000), 5],
					[random.between(30_000, 15 * 60_000), 3],
					[random.between(15 * 60_000, 2 * 3_600_000), 1],
				]);
				world.sim.trace.record("advance", { ms });
				await world.sim.advance(ms);
			},
		},
		{
			name: "transport-faults",
			weight: 8,
			run: async (world, random) => {
				const drop = random.pick([0, 0.1, 0.3, 0.6]);
				const duplicate = random.pick([0, 0.2]);
				const maxDelayMs = random.pick([25, 500, 5_000, 40_000]);
				world.network.setLink(HUDSON, CARRIER, { drop, minDelayMs: 1, maxDelayMs });
				world.network.setLink(CARRIER, HUDSON, { drop, duplicate, minDelayMs: 1, maxDelayMs });
				world.sim.trace.record("faults", { drop, duplicate, maxDelayMs });
			},
		},
		{
			name: "partition",
			weight: 3,
			run: async (world) => {
				world.network.partition(HUDSON, CARRIER);
				world.sim.trace.record("partition");
			},
		},
		{
			name: "heal",
			weight: 6,
			run: async (world) => {
				world.network.heal();
				world.carrier.mode = "ok";
				world.sim.trace.record("heal");
			},
		},
		{
			name: "carrier-mode",
			weight: 5,
			run: async (world, random) => {
				world.carrier.mode = random.pick(["ok", "unavailable", "throttled", "ambiguous"] as const);
				world.sim.trace.record("carrier.mode", { mode: world.carrier.mode });
			},
		},
		{
			name: "crash",
			weight: 3,
			run: async (world, random) => crash(world, random),
		},
		{
			name: "long-outage",
			weight: 1,
			run: async (world, random) => {
				world.network.partition(HUDSON, CARRIER);
				const ms = random.between(6, 26) * 3_600_000;
				world.sim.trace.record("long-outage", { ms });
				await world.sim.advance(ms);
			},
		},
	],
	invariants,
	finale: async (world) => {
		world.network.heal();
		world.carrier.mode = "ok";
		for (let i = 0; i < 12; i++) await world.sim.advance(10 * 60_000);
	},
	finalInvariants,
	teardown: async (world) => {
		for (const incarnation of world.incarnations) {
			incarnation.domain.kill();
			await Effect.runPromise(Scope.close(incarnation.scope, Exit.void)).catch(() => undefined);
		}
		rmSync(world.directory, { recursive: true, force: true });
	},
};

test(
	"outbox delivers at least once, dedupes replays and never strands an entry across faults and crashes",
	async () => {
		const runs = await runSimulation(spec);
		expect(runs.length).toBeGreaterThan(0);
	},
	soakTimeoutMs(spec.defaultRuns + 1, 10_000),
);

test("one seed fully determines the channel simulation trace", async () => {
	const digest = await assertDeterministic(spec, 0x5eed_c4a7_0001_0001n);
	expect(digest).toMatch(/^[0-9a-f]{64}$/u);
}, 120_000);
