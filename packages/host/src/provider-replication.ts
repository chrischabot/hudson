import { base64UrlEncode } from "@hudson/protocol/crypto";
import { mailAckCodes } from "@hudson/protocol/hub";
import { sealMailCommand, signMailCommand } from "@hudson/protocol/mail-command";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type { HubPeerService } from "./hub-peer.ts";
import type { HostIdentityRecord } from "./identity.ts";
import type { ProviderKeys, ReplicaHead } from "./sandbox-provider-keys.ts";
import type { EdgeSession } from "./uplink.ts";

const SWEEP_MS = 2_000;
const MEMBERSHIP_REFRESH_MS = 60_000;
const MAX_BACKOFF_MS = 60_000;

interface Outgoing {
	readonly requestId: string;
	readonly sealed: string;
	readonly backoffMs: number;
	readonly nextMs: number;
}

const settledOk = new Set<number>([
	mailAckCodes.applied,
	mailAckCodes.duplicate,
	mailAckCodes.already_resolved,
]);

export const startProviderReplication = (options: {
	readonly keys: ProviderKeys;
	readonly peer: HubPeerService;
	readonly session: EdgeSession;
	readonly accountId: string;
	readonly identity: HostIdentityRecord;
}): Effect.Effect<void, never, Scope.Scope> =>
	Effect.gen(function* () {
		const { keys, peer, session, accountId, identity } = options;
		const outgoing = new Map<string, Outgoing>();
		let refreshedMs = Number.NEGATIVE_INFINITY;

		const seal = (
			targetHost: string,
			head: ReplicaHead,
			kx: Parameters<typeof sealMailCommand>[0],
		) =>
			Effect.gen(function* () {
				const key = head.action === "set" ? yield* keys.reveal(head.provider) : undefined;
				if (head.action === "set" && key === undefined) return undefined;
				const requestId = `provider-replica_${crypto.randomUUID()}`;
				const command = signMailCommand(
					accountId,
					targetHost,
					{
						v: 1,
						method: "sandbox.provider.replica",
						params: {
							provider: head.provider,
							sourceRevision: head.revision,
							sourceHostId: head.source,
							action: head.action,
							...(key === undefined ? {} : { key }),
						} as never,
						requestId,
						device: identity.principalId,
						issuedAt: yield* Clock.currentTimeMillis,
					},
					identity.signingPrivateKey,
				);
				const sealed = yield* sealMailCommand(kx, command);
				return { requestId, sealed: base64UrlEncode(sealed) };
			});

		const post = (targetHost: string, item: Outgoing) =>
			Effect.gen(function* () {
				const response = yield* session.authorizedFetch({
					method: "POST",
					path: "/v1/cmd",
					body: { host: targetHost, requestId: item.requestId, sealed: item.sealed },
				});
				if (response.status !== 200) return undefined;
				const body = (yield* Effect.tryPromise(
					() => response.json() as Promise<{ readonly code?: unknown }>,
				)) as { readonly code?: unknown };
				return typeof body.code === "number" ? body.code : undefined;
			});

		const sweep = Effect.gen(function* () {
			const heads = yield* keys.originated();
			if (heads.length === 0) return;
			const nowMs = yield* Clock.currentTimeMillis;
			const refresh = nowMs - refreshedMs >= MEMBERSHIP_REFRESH_MS;
			const members = yield* peer.memberHosts(refresh);
			if (refresh) refreshedMs = nowMs;
			const live = new Set<string>();
			for (const member of members)
				for (const head of heads) {
					if (yield* keys.acked(member.hostId, head)) continue;
					const slot = `${member.hostId}:${head.provider}:${head.revision}`;
					live.add(slot);
					const prior = outgoing.get(slot);
					if (prior !== undefined && prior.nextMs > nowMs) continue;
					const sealed = prior ?? (yield* seal(member.hostId, head, member.kx));
					if (sealed === undefined) continue;
					const item: Outgoing = prior ?? { ...sealed, backoffMs: SWEEP_MS, nextMs: nowMs };
					const code = yield* post(member.hostId, item).pipe(
						Effect.catch(() => Effect.succeed(undefined)),
					);
					if (code !== undefined && settledOk.has(code)) {
						outgoing.delete(slot);
						yield* keys.ack(member.hostId, head);
						continue;
					}
					if (code === mailAckCodes.expired) {
						outgoing.delete(slot);
						continue;
					}
					const backoffMs = Math.min(MAX_BACKOFF_MS, item.backoffMs * 2);
					outgoing.set(slot, { ...item, backoffMs, nextMs: nowMs + item.backoffMs });
				}
			for (const slot of outgoing.keys()) if (!live.has(slot)) outgoing.delete(slot);
		});

		yield* Effect.forkScoped(
			Effect.forever(
				sweep.pipe(
					Effect.catch(() => Effect.void),
					Effect.andThen(Effect.sleep(Duration.millis(SWEEP_MS))),
				),
			),
		);
	});
