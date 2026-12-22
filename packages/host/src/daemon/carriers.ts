import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { CarrierAdmission, CarrierAdmissionLayer } from "../carrier-admission.ts";
import { verifyHostAdmission } from "../enrollment.ts";
import { HostCallError } from "../errors.ts";
import type { HostIdentityRecord } from "../identity.ts";
import { nativeNoiseTrust, startNativeCarriers } from "../native-carriers.ts";
import { makeEdgeSession } from "../uplink.ts";
import type { DaemonLateBindings, DaemonRuntimeOptions } from "./types.ts";

export const startDaemonNativeCarriers = ({
	options,
	identity,
	carrierSockets,
	late,
}: {
	readonly options: DaemonRuntimeOptions;
	readonly identity: HostIdentityRecord;
	readonly carrierSockets: {
		readonly owner: { readonly path: string; readonly token: string };
		readonly daemon: { readonly path: string; readonly token: string };
	};
	readonly late: DaemonLateBindings;
}) =>
	Effect.gen(function* () {
		const peerEdgeSession =
			options.edgeUplink !== undefined
				? makeEdgeSession({
						controlOrigin: options.edgeUplink.controlOrigin,
						accountId: options.edgeUplink.accountId,
						principalId: options.edgeUplink.hostPrincipalId ?? identity.principalId,
						dpopPublicKey: options.edgeUplink.dpopPublicKey ?? identity.signingPublicJwk,
						dpopSigner: options.edgeUplink.dpopSigner ?? identity.signingPrivateKey,
						...(options.edgeUplink.jurisdiction !== undefined
							? { jurisdiction: options.edgeUplink.jurisdiction }
							: {}),
						...(options.edgeUplink.fetchPort !== undefined
							? { fetchPort: options.edgeUplink.fetchPort }
							: {}),
					})
				: undefined;
		let nativeCarriers: DaemonLateBindings["nativeCarriers"];
		if (options.noiseTrust !== undefined || options.edgeUplink !== undefined) {
			const carrierAccountId = options.noiseTrust?.accountId ?? options.edgeUplink?.accountId ?? "";
			const admission = yield* Effect.gen(function* () {
				return yield* CarrierAdmission;
			}).pipe(Effect.provide(CarrierAdmissionLayer()));
			const syncMembershipFromEdge = () => {
				const uplinkCfg = options.edgeUplink;
				const edgeSession = peerEdgeSession;
				if (!uplinkCfg || !edgeSession) return Effect.void;
				return admission
					.syncFrom(
						Effect.gen(function* () {
							const response = yield* edgeSession.authorizedFetch({
								method: "GET",
								path: `/v1/accounts/${encodeURIComponent(uplinkCfg.accountId)}/log`,
							});
							if (!response.ok) {
								return yield* new HostCallError({
									code: "unavailable",
									message: `Membership log unavailable (HTTP ${response.status})`,
								});
							}
							const body = (yield* Effect.tryPromise({
								try: () => response.json() as Promise<{ readonly entries?: readonly unknown[] }>,
								catch: () => new HostCallError({ code: "invalid", message: "Malformed log" }),
							})) as { readonly entries?: readonly unknown[] };
							return yield* verifyHostAdmission(
								identity,
								uplinkCfg.accountId,
								uplinkCfg.controlOrigin,
								body.entries ?? [],
								Math.floor((yield* Clock.currentTimeMillis) / 1000),
							);
						}),
					)
					.pipe(Effect.asVoid);
			};
			if (options.edgeUplink !== undefined) {
				yield* syncMembershipFromEdge().pipe(
					Effect.ignore,
					Effect.andThen(
						syncMembershipFromEdge().pipe(
							Effect.ignore,
							Effect.repeat(Schedule.spaced(Duration.minutes(5))),
						),
					),
					Effect.forkScoped,
				);
			}
			const trust = nativeNoiseTrust(carrierAccountId, (principalId) =>
				options.noiseTrust !== undefined
					? options.noiseTrust.trust.principal(principalId)
					: Effect.gen(function* () {
							const hubCached = late.hubPeer ? yield* late.hubPeer.cachedMembership : undefined;
							const current = yield* admission.currentMembership;
							if (hubCached && (!current || hubCached.head.seq > current.head.seq)) {
								yield* admission.updateMembership(hubCached);
							}
							return yield* admission.resolvePrincipal(carrierAccountId, principalId);
						}),
			);
			nativeCarriers = yield* startNativeCarriers({
				host: {
					accountId: carrierAccountId,
					identity,
					sockets: carrierSockets,
				},
				trust,
				admission,
				...(options.lanBind !== undefined ? { lanBind: options.lanBind } : {}),
				...(options.rtcIceServers !== undefined ? { iceServers: options.rtcIceServers } : {}),
			});
			late.nativeCarriers = nativeCarriers;
		}
		return { peerEdgeSession, nativeCarriers };
	});
