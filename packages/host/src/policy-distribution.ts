import { base64UrlEncode } from "@hudson/protocol/crypto";
import { mailAckCodes } from "@hudson/protocol/hub";
import { sealMailCommand, signMailCommand } from "@hudson/protocol/mail-command";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type { HubPeerService } from "./hub-peer.ts";
import type { HostIdentityRecord } from "./identity.ts";
import type { HostPolicy } from "./policy-host.ts";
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

export const startPolicyDistribution = (options: {
	readonly policy: HostPolicy;
	readonly peer: HubPeerService;
	readonly session: EdgeSession;
	readonly accountId: string;
	readonly identity: HostIdentityRecord;
}): Effect.Effect<void, never, Scope.Scope> =>
	Effect.gen(function* () {
		const { policy, peer, session, accountId, identity } = options;
		const outgoing = new Map<string, Outgoing>();
		let refreshedMs = Number.NEGATIVE_INFINITY;

		const seal = (
			targetHost: string,
			settings: unknown,
			kx: Parameters<typeof sealMailCommand>[0],
		) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const requestId = `policy-dist_${crypto.randomUUID()}`;
				const command = signMailCommand(
					accountId,
					targetHost,
					{
						v: 1,
						method: "policy.settings.put",
						params: { settings } as never,
						requestId,
						device: identity.principalId,
						issuedAt: nowMs,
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
			const nowMs = yield* Clock.currentTimeMillis;
			const refresh = nowMs - refreshedMs >= MEMBERSHIP_REFRESH_MS;
			const members = yield* peer.memberHosts(refresh);
			if (refresh) refreshedMs = nowMs;
			yield* policy.setMemberHosts(members.map((member) => member.hostId));
			yield* policy.service.queueCurrentSettings();
			const kxByHost = new Map(members.map((member) => [member.hostId, member.kx]));
			const pending = yield* policy.service.listPendingDistribution();
			const live = new Set(pending.map((entry) => entry.deliveryKey));
			for (const key of outgoing.keys()) if (!live.has(key)) outgoing.delete(key);
			for (const entry of pending) {
				const kx = kxByHost.get(entry.targetHost);
				if (kx === undefined) {
					if (!refresh) continue;
					yield* policy.service.markDistributionDelivered(entry.deliveryKey);
					continue;
				}
				const prior = outgoing.get(entry.deliveryKey);
				if (prior !== undefined && prior.nextMs > nowMs) continue;
				const item: Outgoing = prior ?? {
					...(yield* seal(entry.targetHost, entry.settings, kx)),
					backoffMs: SWEEP_MS,
					nextMs: nowMs,
				};
				const code = yield* post(entry.targetHost, item).pipe(
					Effect.catch(() => Effect.succeed(undefined)),
				);
				if (code !== undefined && settledOk.has(code)) {
					outgoing.delete(entry.deliveryKey);
					yield* policy.service.markDistributionDelivered(entry.deliveryKey);
					continue;
				}
				if (code === mailAckCodes.expired) {
					outgoing.delete(entry.deliveryKey);
					continue;
				}
				const backoffMs = Math.min(MAX_BACKOFF_MS, item.backoffMs * 2);
				outgoing.set(entry.deliveryKey, { ...item, backoffMs, nextMs: nowMs + item.backoffMs });
			}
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
