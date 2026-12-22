import { base64UrlEncode } from "@hudson/protocol/crypto";
import type { SspParams } from "@hudson/protocol/ssp";
import { decodeTeamPairUri } from "@hudson/protocol/team-sharing";
import * as Effect from "effect/Effect";
import type { HostCallError as HostCallErrorType } from "../errors.ts";
import { HostCallError } from "../errors.ts";
import type { TeamSharingService } from "../team-sharing/index.ts";
import { contracted, type SspDeps, type SspHandlers } from "./context.ts";
import { getHostWaveServices } from "./host-services-registry.ts";

export const makeTeamSharingHandlers = (deps: SspDeps): SspHandlers => {
	const requireTeamSharing = (): Effect.Effect<TeamSharingService, HostCallErrorType> => {
		const service = getHostWaveServices(deps.store)?.teamSharing;
		if (!service) {
			return Effect.fail(
				new HostCallError({
					code: "unavailable",
					message: "Team sharing service is unavailable on this host.",
				}),
			);
		}
		return Effect.succeed(service);
	};

	return {
		"teamSharing.state": contracted(
			() => requireTeamSharing().pipe(Effect.flatMap((ts) => ts.getStateSummary())),
			deps.store,
		),
		"teamSharing.offer.create": contracted(
			({ params }) =>
				requireTeamSharing().pipe(
					Effect.flatMap((ts) => {
						const p = params as SspParams<"teamSharing.offer.create">;
						return ts.createPairingOffer({
							...(p.relayUrl !== undefined ? { relayUrl: p.relayUrl } : {}),
							...(p.ttlMs !== undefined ? { ttlMs: p.ttlMs } : {}),
						});
					}),
				),
			deps.store,
		),
		"teamSharing.pairing.confirm": contracted(
			({ params }) =>
				requireTeamSharing().pipe(
					Effect.flatMap((ts) => {
						const p = params as SspParams<"teamSharing.pairing.confirm">;
						return ts.confirmPairing({
							offerId: p.offerId,
							decision: p.decision,
							...(p.transportHint !== undefined ? { transportHint: p.transportHint } : {}),
							...(p.lanUrl !== undefined ? { lanUrl: p.lanUrl } : {}),
							...(p.relayUrl !== undefined ? { relayUrl: p.relayUrl } : {}),
						});
					}),
				),
			deps.store,
		),
		"teamSharing.pairing.join": contracted(
			({ params }) =>
				requireTeamSharing().pipe(
					Effect.flatMap((ts) =>
						Effect.gen(function* () {
							const p = params as SspParams<"teamSharing.pairing.join">;
							const decoded = p.uri ? decodeTeamPairUri(p.uri) : undefined;
							if (p.uri && !decoded) {
								return yield* new HostCallError({
									code: "invalid",
									message: "Invalid team pairing URI.",
								});
							}
							const targetEndpoint = decoded?.endpoint ?? p.endpoint;
							const code = decoded?.code ?? p.code;
							const offerId = p.offer ?? decoded?.offer;
							const peerOrigin =
								p.peerUrl ??
								decoded?.peerUrl ??
								(targetEndpoint.startsWith("http://") || targetEndpoint.startsWith("https://")
									? targetEndpoint
									: undefined);
							const payload = {
								...(offerId !== undefined ? { offerId } : {}),
								targetEndpoint,
								code,
								candidatePeerId: deps.identity.principalId,
								candidateEndpoint: deps.identity.hostId,
								candidateName: deps.identity.hostId,
								candidateSigningJwk: JSON.stringify(deps.identity.signingPublicJwk),
								candidateNoiseKey: base64UrlEncode(deps.identity.x25519PublicKey),
							};
							if (peerOrigin !== undefined) {
								const targetUrl = URL.parse(peerOrigin);
								if (
									!targetUrl ||
									(targetUrl.protocol !== "https:" && targetUrl.protocol !== "http:")
								) {
									return yield* new HostCallError({
										code: "invalid",
										message: "Invalid remote peerUrl for team pairing.",
									});
								}
								const response = yield* Effect.tryPromise({
									try: () =>
										fetch(new URL("/v1/team-sharing/pair/attempt", targetUrl.origin).href, {
											method: "POST",
											headers: {
												"content-type": "application/json",
												"x-hudson-endpoint-id": deps.identity.hostId,
											},
											body: JSON.stringify(payload),
										}),
									catch: (err) =>
										new HostCallError({
											code: "unavailable",
											message: err instanceof Error ? err.message : String(err),
										}),
								});
								if (!response.ok) {
									return yield* new HostCallError({
										code: "unavailable",
										message: `Pairing attempt failed with HTTP ${response.status}`,
									});
								}
								return (yield* Effect.tryPromise({
									try: () =>
										response.json() as Promise<{
											readonly status: "awaiting_confirmation" | "rejected" | "burned";
											readonly offerId: string;
										}>,
									catch: () =>
										new HostCallError({
											code: "invalid",
											message: "Invalid pairing response.",
										}),
								})) as {
									readonly status: "awaiting_confirmation" | "rejected" | "burned";
									readonly offerId: string;
								};
							}
							const localSummary = yield* ts.getStateSummary();
							if (
								targetEndpoint === localSummary.localEndpointId ||
								targetEndpoint === deps.identity.hostId
							) {
								return yield* ts.acceptPairingAttempt(payload);
							}
							return yield* new HostCallError({
								code: "invalid",
								message:
									"Remote team pairing requires an explicit peerUrl (HTTP host origin); review-relay URLs do not serve pairing attempts.",
							});
						}),
					),
				),
			deps.store,
		),
		"teamSharing.peer.revoke": contracted(
			({ params }) =>
				requireTeamSharing().pipe(
					Effect.flatMap((ts) => {
						const p = params as SspParams<"teamSharing.peer.revoke">;
						return ts
							.revokePeer(p.peerId, p.reason)
							.pipe(Effect.as({ revoked: true as const, peerId: p.peerId }));
					}),
				),
			deps.store,
		),
		"teamSharing.share.create": contracted(
			({ params }) =>
				requireTeamSharing().pipe(
					Effect.flatMap((ts) => {
						const p = params as SspParams<"teamSharing.share.create">;
						return ts
							.createShare({
								...(p.shareId !== undefined ? { shareId: p.shareId } : {}),
								targetKind: p.targetKind,
								targetId: p.targetId,
								...(p.delegate !== undefined ? { delegate: p.delegate } : {}),
								createdBy: deps.identity.principalId,
								...(p.expiresMs !== undefined ? { expiresMs: p.expiresMs } : {}),
							})
							.pipe(Effect.map((share) => ({ share })));
					}),
				),
			deps.store,
		),
		"teamSharing.share.grant": contracted(
			({ params }) =>
				requireTeamSharing().pipe(
					Effect.flatMap((ts) => {
						const p = params as SspParams<"teamSharing.share.grant">;
						return ts
							.grantShareAccess({
								shareId: p.shareId,
								peerId: p.peerId,
								mode: p.mode,
							})
							.pipe(Effect.as({ granted: true as const, shareId: p.shareId, peerId: p.peerId }));
					}),
				),
			deps.store,
		),
		"teamSharing.share.revoke": contracted(
			({ params }) =>
				requireTeamSharing().pipe(
					Effect.flatMap((ts) => {
						const p = params as SspParams<"teamSharing.share.revoke">;
						return ts
							.revokeShare(p.shareId, p.reason)
							.pipe(Effect.as({ revoked: true as const, shareId: p.shareId }));
					}),
				),
			deps.store,
		),
		"teamSharing.outbox.drain": contracted(
			() =>
				requireTeamSharing().pipe(
					Effect.flatMap((ts) => ts.drainOutboxParallel().pipe(Effect.scoped)),
				),
			deps.store,
		),
	};
};
