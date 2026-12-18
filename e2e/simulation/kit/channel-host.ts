import { appendFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { CarrierFetch } from "@hudson/channels/adapters";
import { type LocalChannelRuntime, startLocalChannelRuntime } from "@hudson/channels/local-runtime";
import { x25519Keygen } from "@hudson/protocol/crypto";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import type { ClockDomain } from "./clock.ts";
import type { SimNetwork } from "./network.ts";
import type { SimRandom } from "./random.ts";
import { trackAsync } from "./scheduler.ts";
import type { SimWorld } from "./world.ts";

export const HUDSON = "hudson";
export const CARRIER = "discord";
export const SWEEP_MS = 15_000;

export interface CarrierReply {
	readonly status: number;
	readonly body: string;
	readonly headers?: Record<string, string>;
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

export interface ChannelHostWorld {
	readonly sim: SimWorld;
	readonly network: SimNetwork;
	readonly carrier: {
		readonly handle: (method: string, url: URL, body: string) => CarrierReply;
	};
	readonly directory: string;
	readonly fetchTimeoutMs: number;
	readonly incarnations: Incarnation[];
	current: Incarnation;
}

const CHANNEL_KEYS = x25519Keygen();

function simFetch(
	world: () => ChannelHostWorld,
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
				const live = incarnation();
				if (live?.n !== n || !live.domain.alive) return;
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

export async function boot(world: ChannelHostWorld, n: number): Promise<Incarnation> {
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

export async function crash(world: ChannelHostWorld, random: SimRandom): Promise<void> {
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

export async function closeHost(world: ChannelHostWorld): Promise<void> {
	for (const incarnation of world.incarnations) {
		incarnation.domain.kill();
		await Effect.runPromise(Scope.close(incarnation.scope, Exit.void)).catch(() => undefined);
	}
	rmSync(world.directory, { recursive: true, force: true });
}
