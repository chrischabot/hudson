import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OUTBOX_DUPLICATE_WARNING, type StreamRecord } from "@hudson/channels";
import * as Effect from "effect/Effect";
import {
	boot,
	CARRIER,
	type CarrierReply,
	type ChannelHostWorld,
	closeHost,
	crash,
	HUDSON,
} from "./kit/channel-host.ts";
import { SimNetwork } from "./kit/network.ts";
import type { SimRandom } from "./kit/random.ts";
import {
	assertDeterministic,
	runSimulation,
	type SimInvariant,
	type SimulationSpec,
	soakTimeoutMs,
} from "./kit/runner.ts";
import type { SimWorld } from "./kit/world.ts";

const API = "https://discord.sim/api/v10";
const BINDING = "bnd_sim_streams";
const APP_ID = "4100000000000001";
const CHANNELS = ["5100000000000001", "5100000000000002"] as const;
const PLACEHOLDER = "…";
const SLOWEST_LEG_MS = 5_000;
const RETRY_AFTER_S = 45;

type Mode = "ok" | "unavailable" | "throttled" | "broken-ok";
type Frame = Parameters<ChannelHostWorld["current"]["runtime"]["deliver"]>[0]["frame"];

interface Message {
	readonly id: string;
	readonly channel: string;
	readonly at: number;
	text: string;
	deleted: boolean;
}

const json = (status: number, body: unknown, headers?: Record<string, string>): CarrierReply => ({
	status,
	body: JSON.stringify(body),
	...(headers ? { headers } : {}),
});

class EditableDiscord {
	readonly messages: Message[] = [];
	mode: Mode = "ok";
	calls = 0;
	#next = 1n;
	readonly #sim: SimWorld;
	readonly #random: SimRandom;

	constructor(sim: SimWorld, random: SimRandom) {
		this.#sim = sim;
		this.#random = random;
	}

	handle(method: string, url: URL, body: string): CarrierReply {
		this.calls += 1;
		const [, channel, edited] =
			/^\/api\/v10\/channels\/(\d+)\/messages(?:\/(\d+))?$/u.exec(url.pathname) ?? [];
		if (!channel) return json(404, { message: "404: Not Found", code: 0 });
		if (this.mode === "unavailable") return json(503, { message: "upstream overloaded" });
		if (this.mode === "throttled")
			return json(
				429,
				{ message: "You are being rate limited.", retry_after: RETRY_AFTER_S, global: false },
				{ "retry-after": String(RETRY_AFTER_S) },
			);
		const broken = this.mode === "broken-ok";
		const page = { status: 200, body: "<html><body>502 Bad Gateway</body></html>" };
		if (broken && this.#random.chance(0.5)) return page;
		const view = (m: Message) => ({
			id: m.id,
			channel_id: channel,
			content: m.text,
			timestamp: new Date(m.at).toISOString(),
			author: { id: APP_ID, bot: true, username: "Hudson" },
		});
		if (method === "GET") {
			const visible = this.messages.filter((m) => m.channel === channel && !m.deleted);
			return broken ? page : json(200, visible.slice(-25).reverse().map(view));
		}
		const text = String((JSON.parse(body) as { content?: unknown }).content ?? "");
		let message = this.messages.find((m) => m.id === edited);
		if (edited && (!message || message.deleted))
			return json(404, { message: "Unknown Message", code: 10008 });
		if (message) message.text = text;
		else {
			const id = String(1_300_000_000_000_000_000n + this.#next++);
			message = { id, channel, text, at: this.#sim.now(), deleted: false };
			this.messages.push(message);
		}
		this.#sim.trace.record(edited ? "carrier.edit" : "carrier.send", { id: message.id, text });
		return broken ? page : json(200, view(message));
	}
}

interface Reply {
	readonly outboundId: string;
	readonly channel: string;
	readonly tag: string;
	readonly final: string;
	readonly frames: Frame[];
	next: number;
	turn: number;
	busy: boolean;
	removed: boolean;
}

interface StreamWorld extends ChannelHostWorld {
	readonly carrier: EditableDiscord;
	readonly replies: Reply[];
	rows: ReadonlyMap<string, StreamRecord>;
	settledCalls: number;
}

const visible = (world: StreamWorld) => world.carrier.messages.filter((m) => !m.deleted);
const copiesOf = (world: StreamWorld, reply: Reply) =>
	visible(world).filter((m) => m.text.startsWith(reply.tag));
const spoken = (text: string) => text.replace(`\n\n${OUTBOX_DUPLICATE_WARNING}`, "");
const closed = (reply: Reply) => reply.frames.at(-1)?.t === "stream.close";
const delivered = (reply: Reply) => closed(reply) && reply.next === reply.frames.length;
const deliverable = (world: StreamWorld) =>
	world.replies.filter((reply) => !reply.busy && !delivered(reply));

function newReply(world: StreamWorld, random: SimRandom): Reply {
	const n = world.replies.length + 1;
	const channel = random.pick(CHANNELS);
	const outboundId = `out_stream_${String(n).padStart(4, "0")}`;
	const reply: Reply = {
		outboundId,
		channel,
		tag: `R${n}:`,
		final: `R${n}: the final answer`,
		frames: [{ t: "stream.open", outboundId, conversationId: `discord:@me:${channel}` }],
		next: 0,
		turn: 0,
		busy: false,
		removed: false,
	};
	world.replies.push(reply);
	return reply;
}

function extend(reply: Reply, random: SimRandom): void {
	const { outboundId } = reply;
	const deltas = reply.frames.length - 1;
	reply.frames.push(
		deltas < 3 && random.chance(0.6)
			? {
					t: "stream.delta",
					outboundId,
					seq: deltas + 1,
					text: deltas === 0 ? `${reply.tag} draft` : ` more${deltas}`,
				}
			: { t: "stream.close", outboundId, finalMarkdown: reply.final },
	);
}

async function send(world: StreamWorld, reply: Reply): Promise<void> {
	const frame = reply.frames[reply.next];
	if (!frame) return;
	const { runtime, domain } = world.current;
	const turn = ++reply.turn;
	reply.busy = true;
	world.sim.trace.record("frame", { outboundId: reply.outboundId, t: frame.t });
	world.sim.fork(
		Effect.exit(runtime.deliver({ bindingId: BINDING, frame })).pipe(
			Effect.andThen(
				Effect.sync(() => {
					if (reply.turn !== turn) return;
					reply.busy = false;
					reply.next += 1;
				}),
			),
		),
		domain,
	);
	await world.sim.settle();
}

async function killHost(world: StreamWorld, random: SimRandom): Promise<void> {
	world.current.domain.kill();
	// invariant(AD-32): Discord gives no idempotency Hudson relies on, so a request still on the wire lands before the next host looks for it
	await world.sim.advance(SLOWEST_LEG_MS);
	await crash(world, random);
	for (const reply of world.replies) {
		reply.turn += 1;
		reply.busy = false;
		if (!delivered(reply)) reply.next = 0;
	}
}

const invariants: readonly SimInvariant<StreamWorld>[] = [
	{
		name: "a reply never has two visible copies",
		check: (world) => {
			for (const reply of world.replies) {
				const copies = copiesOf(world, reply);
				if (copies.length > 1)
					return `${reply.outboundId} is visible as ${copies.map((m) => m.id).join(" and ")}`;
			}
			return undefined;
		},
	},
	{
		name: "every visible placeholder belongs to a reply that is still on its way",
		check: (world) => {
			for (const channel of CHANNELS) {
				const waiting = world.replies.filter((r) => {
					const row = world.rows.get(r.outboundId);
					return (
						r.channel === channel && (!row?.closed || row.appliedRevision < row.receivedRevision)
					);
				});
				const placeholders = visible(world).filter(
					(m) => m.channel === channel && m.text === PLACEHOLDER,
				);
				if (placeholders.length > waiting.length)
					return `${placeholders.length} placeholders for ${waiting.length} unfinished replies in ${channel}`;
			}
			return undefined;
		},
	},
];

const finalInvariants: readonly SimInvariant<StreamWorld>[] = [
	{
		name: "the final text wins and is shown once",
		check: (world) => {
			for (const reply of world.replies) {
				const texts = copiesOf(world, reply).map((m) => spoken(m.text));
				if (reply.removed && texts.length === 0) continue;
				if (texts.length !== 1 || texts[0] !== reply.final)
					return `${reply.outboundId} ended as ${JSON.stringify(texts)}`;
			}
			const strays = visible(world).filter((m) => m.text === PLACEHOLDER);
			return strays.length > 0 ? `stray placeholders ${strays.map((m) => m.id)}` : undefined;
		},
	},
	{
		name: "every revision received is applied",
		check: (world) => {
			for (const row of world.rows.values())
				if (row.kind === "stream" && row.appliedRevision !== row.receivedRevision)
					return `${row.outboundId} applied ${row.appliedRevision} of ${row.receivedRevision}`;
			return undefined;
		},
	},
	{
		name: "calls stop once everything is applied",
		check: (world) =>
			world.carrier.calls === world.settledCalls
				? undefined
				: `${world.carrier.calls - world.settledCalls} calls after everything was applied`,
	},
];

const spec: SimulationSpec<StreamWorld> = {
	name: "channel streams under carrier faults and crashes",
	file: import.meta.path,
	defaultRuns: 4,
	pinnedSeeds: [0x91ec4471455e3979n, 0xbb7105e367f5f12dn, 0xbd78ee1839b4c3d3n],
	steps: (random) => random.between(60, 110),
	simOf: (world) => world.sim,
	setup: async (sim) => {
		const random = sim.random.fork("streams");
		const world = {
			sim,
			network: new SimNetwork(sim, random.fork("network")),
			carrier: new EditableDiscord(sim, random.fork("carrier")),
			directory: mkdtempSync(join(tmpdir(), "hh-sim-streams-")),
			fetchTimeoutMs: 30_000,
			replies: [],
			incarnations: [],
			rows: new Map(),
			settledCalls: 0,
		} as unknown as StreamWorld;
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
		await world.sim.settle();
		world.rows = await world.sim.run(
			world.current.runtime.gateway.storage.read((state) => Effect.succeed(new Map(state.streams))),
			world.current.domain,
		);
		world.sim.trace.record("streams", {
			rows: [...world.rows.values()]
				.map((r) => `${r.outboundId}:${r.appliedRevision}/${r.receivedRevision}:${r.sentIds}`)
				.sort(),
		});
	},
	actions: [
		{
			name: "open",
			weight: 12,
			run: async (world, random) => send(world, newReply(world, random)),
		},
		{
			name: "next-frame",
			weight: (world) => (deliverable(world).length > 0 ? 35 : 0),
			run: async (world, random) => {
				const reply = random.pick(deliverable(world));
				if (reply.next === reply.frames.length) extend(reply, random);
				await send(world, reply);
			},
		},
		{
			name: "pass-time",
			weight: 25,
			run: async (world, random) => {
				const ms = random.weighted([
					[random.between(1, 2_000), 6],
					[random.between(2_000, 40_000), 4],
					[random.between(40_000, 15 * 60_000), 1],
				]);
				world.sim.trace.record("advance", { ms });
				await world.sim.advance(ms);
			},
		},
		{
			name: "repair-sweep",
			weight: 10,
			run: async (world) => {
				world.sim.fork(world.current.runtime.sweep(), world.current.domain);
			},
		},
		{
			name: "transport-faults",
			weight: 6,
			run: async (world, random) => {
				const drop = random.pick([0, 0.2, 0.5]);
				const maxDelayMs = random.pick([25, 500, SLOWEST_LEG_MS]);
				world.network.setBoth(HUDSON, CARRIER, { drop, minDelayMs: 1, maxDelayMs });
				world.sim.trace.record("faults", { drop, maxDelayMs });
			},
		},
		{
			name: "carrier-mode",
			weight: 8,
			run: async (world, random) => {
				world.carrier.mode = random.pick(["ok", "unavailable", "throttled", "broken-ok"] as const);
				world.sim.trace.record("carrier.mode", { mode: world.carrier.mode });
			},
		},
		{
			name: "heal",
			weight: 8,
			run: async (world) => {
				world.network.heal();
				world.carrier.mode = "ok";
				world.sim.trace.record("heal");
			},
		},
		{
			name: "owner-deletes",
			weight: (world) => (visible(world).length > 0 ? 3 : 0),
			run: async (world, random) => {
				const message = random.pick(visible(world));
				message.deleted = true;
				for (const reply of world.replies)
					if (spoken(message.text) === reply.final) reply.removed = true;
				world.sim.trace.record("carrier.delete", { id: message.id, text: message.text });
			},
		},
		{ name: "crash", weight: 5, run: killHost },
	],
	invariants,
	finale: async (world) => {
		world.network.heal();
		world.carrier.mode = "ok";
		for (let round = 0; round < 40 && !world.replies.every(delivered); round++) {
			for (const reply of deliverable(world)) {
				if (reply.next === reply.frames.length)
					reply.frames.push({
						t: "stream.close",
						outboundId: reply.outboundId,
						finalMarkdown: reply.final,
					});
				await send(world, reply);
			}
			await world.sim.advance(60_000);
		}
		await world.sim.advance(60 * 60_000);
		world.settledCalls = world.carrier.calls;
		await world.sim.advance(3 * 60 * 60_000);
	},
	finalInvariants,
	teardown: closeHost,
};

test(
	"UJ-12: a streamed reply is shown once with its final text whatever the carrier, the owner and the host do",
	async () => {
		const runs = await runSimulation(spec);
		expect(runs.length).toBeGreaterThan(0);
	},
	soakTimeoutMs(spec.defaultRuns + 1, 10_000),
);

test("one seed fully determines the stream simulation trace", async () => {
	const digest = await assertDeterministic(spec, 0x5eed_c4a7_0002_0001n);
	expect(digest).toMatch(/^[0-9a-f]{64}$/u);
}, 120_000);
