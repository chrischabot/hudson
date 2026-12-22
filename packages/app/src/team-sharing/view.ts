import type * as Html from "@effect/ui/html/Html";
import {
	decodeTeamPairUri,
	mapTeamRemoteError,
	type SandboxedCheckoutEntry,
	TEAM_MAX_PEERS,
	type TeamPairingOfferView,
	type TeamPeerRecord,
	type TeamShareRecord,
} from "@hudson/protocol/team-sharing";
import { Badge, renderIcon } from "@hudson/ui";

export interface TeamSharingOutboxSummary {
	readonly outboxId: string;
	readonly peerId: string;
	readonly shareId: string;
	readonly threadId: string;
	readonly state: "pending" | "sending" | "delivered" | "revoked" | "failed";
	readonly attempts: number;
}

export interface TeamSharingViewData {
	readonly nowMs: number;
	readonly localEndpointId: string;
	readonly activeOffer: {
		readonly offerId: string;
		readonly code: string;
		readonly uri: string;
		readonly expiresAtMs: number;
	} | null;
	readonly pendingOffers: readonly TeamPairingOfferView[];
	readonly peers: readonly TeamPeerRecord[];
	readonly shares: readonly TeamShareRecord[];
	readonly outbox: readonly TeamSharingOutboxSummary[];
	readonly sandboxedCheckouts: readonly SandboxedCheckoutEntry[];
	readonly joinUriInput: string;
	readonly remoteErrorCode: string | null;
	readonly busy: boolean;
}

export type TeamSharingEvent =
	| { readonly kind: "open" }
	| { readonly kind: "create_offer" }
	| { readonly kind: "join_uri_input"; readonly value: string }
	| { readonly kind: "join_submit" }
	| {
			readonly kind: "confirm_offer";
			readonly offerId: string;
			readonly decision: "allow" | "deny";
	  }
	| { readonly kind: "revoke_peer"; readonly peerId: string }
	| { readonly kind: "revoke_share"; readonly shareId: string }
	| { readonly kind: "drain_outbox" }
	| { readonly kind: "close" };

export function createInitialTeamSharingViewState(options?: {
	readonly nowMs?: number;
	readonly localEndpointId?: string;
}): TeamSharingViewData {
	return {
		nowMs: options?.nowMs ?? 0,
		localEndpointId: options?.localEndpointId ?? "",
		activeOffer: null,
		pendingOffers: [],
		peers: [],
		shares: [],
		outbox: [],
		sandboxedCheckouts: [],
		joinUriInput: "",
		remoteErrorCode: null,
		busy: false,
	};
}

export async function dispatchTeamSharingEvent(options: {
	readonly event: TeamSharingEvent;
	readonly hostId: string;
	readonly update: (
		fn: (prev: TeamSharingViewData | undefined) => TeamSharingViewData | undefined,
	) => void;
	readonly callHost: (method: string, params: Record<string, unknown>) => Promise<unknown>;
}): Promise<void> {
	const { event, hostId, update, callHost } = options;
	if (event.kind === "close") {
		update(() => undefined);
		return;
	}
	if (event.kind === "join_uri_input") {
		update((cur) => ({
			...(cur ?? createInitialTeamSharingViewState({ localEndpointId: hostId })),
			joinUriInput: event.value,
			remoteErrorCode: null,
		}));
		return;
	}
	if (event.kind === "open") {
		update((cur) => cur ?? createInitialTeamSharingViewState({ localEndpointId: hostId }));
	}
	let joinUri = "";
	update((cur) => {
		const base = cur ?? createInitialTeamSharingViewState({ localEndpointId: hostId });
		joinUri = base.joinUriInput;
		return { ...base, busy: true, remoteErrorCode: null };
	});
	if (event.kind === "join_submit") {
		const parsed = decodeTeamPairUri(joinUri);
		if (!parsed) {
			update((cur) => (cur ? { ...cur, busy: false, remoteErrorCode: "invalid" } : cur));
			return;
		}
		let joinFailed = false;
		await callHost("teamSharing.pairing.join", {
			uri: joinUri.trim(),
			...(parsed.offer ? { offer: parsed.offer } : {}),
			endpoint: parsed.endpoint,
			code: parsed.code,
			...(parsed.nx ? { nx: parsed.nx } : {}),
			...(parsed.relay ? { relay: parsed.relay } : {}),
			...(parsed.peerUrl ? { peerUrl: parsed.peerUrl } : {}),
		}).catch(() => {
			joinFailed = true;
		});
		if (joinFailed) {
			update((cur) => (cur ? { ...cur, busy: false, remoteErrorCode: "unavailable" } : cur));
			return;
		}
		update((cur) => (cur ? { ...cur, joinUriInput: "" } : cur));
	} else if (event.kind === "create_offer") {
		const offer = await callHost("teamSharing.offer.create", {}).catch(() => undefined);
		if (offer && typeof offer === "object") {
			const o = offer as { offerId: string; code: string; uri: string; expiresAtMs: number };
			update((cur) => (cur ? { ...cur, activeOffer: o } : cur));
		}
	} else if (event.kind === "confirm_offer") {
		await callHost("teamSharing.pairing.confirm", {
			offerId: event.offerId,
			decision: event.decision,
		}).catch(() => undefined);
	} else if (event.kind === "revoke_peer") {
		await callHost("teamSharing.peer.revoke", { peerId: event.peerId }).catch(() => undefined);
	} else if (event.kind === "revoke_share") {
		await callHost("teamSharing.share.revoke", { shareId: event.shareId }).catch(() => undefined);
	} else if (event.kind === "drain_outbox") {
		await callHost("teamSharing.outbox.drain", {}).catch(() => undefined);
	}
	const summary = await callHost("teamSharing.state", {}).catch(() => undefined);
	update((cur) => {
		const base = cur ?? createInitialTeamSharingViewState({ localEndpointId: hostId });
		return summary && typeof summary === "object"
			? { ...base, ...(summary as Partial<TeamSharingViewData>), busy: false }
			: { ...base, busy: false };
	});
}

type Emit<Msg> = (event: TeamSharingEvent) => Msg;

const TRANSPORT_LABELS: Readonly<Record<TeamPeerRecord["transportHint"], string>> = {
	lan: "Direct LAN · Noise IK",
	webrtc: "WebRTC · Noise IK",
	relay: "Review Relay Fallback",
};

function formatRemainingMinutes(nowMs: number, expiresAtMs: number): string {
	const remainingMs = Math.max(0, expiresAtMs - nowMs);
	const mins = Math.ceil(remainingMs / 60_000);
	return mins <= 1 ? "< 1 min left" : `${mins} min left`;
}

export function TeamSharingView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly data: TeamSharingViewData;
		readonly emit: Emit<Msg>;
	},
) {
	const { data, emit } = options;
	const activePeers = data.peers.filter((peer) => peer.state === "active");
	const awaitingOffers = data.pendingOffers.filter(
		(offer) => offer.state === "awaiting_confirmation",
	);
	const activeShares = data.shares.filter((share) => share.revokedMs === null);

	return h.section
		.attrs({
			"data-slot": "team-sharing-view",
			"aria-label": "Peer-to-peer team sharing",
			"aria-busy": data.busy ? "true" : "false",
		})
		.children(
			h.header.attr("data-slot", "team-sharing-header").children(
				h.div.children(
					h.h2.children("Team Sharing"),
					h.p.children(
						`Zero-server Noise IK collaboration (${activePeers.length}/${TEAM_MAX_PEERS} peers)`,
					),
				),
				h.button
					.attrs({
						type: "button",
						"data-slot": "team-sharing-close",
						"aria-label": "Close team sharing",
					})
					.on("click", () => emit({ kind: "close" }))
					.children(renderIcon(h, "close", { size: 16 })),
			),
			data.remoteErrorCode
				? h.p
						.attrs({ role: "alert", "data-slot": "team-sharing-error" })
						.children(mapTeamRemoteError(data.remoteErrorCode))
				: null,
			h.section
				.attrs({ "data-slot": "team-sharing-pairing", "aria-label": "Pair with a teammate" })
				.children(
					h.h3.children("Pair a teammate"),
					h.div.attr("data-slot", "team-sharing-offer-actions").children(
						h.button
							.attrs({
								type: "button",
								"data-slot": "team-sharing-generate-code",
								...(data.busy ? { disabled: "" } : {}),
							})
							.on("click", () => emit({ kind: "create_offer" }))
							.children("Generate 6-digit pairing code"),
					),
					data.activeOffer
						? h.div
								.attr("data-slot", "team-sharing-active-offer")
								.children(
									h.strong.attr("data-slot", "team-sharing-code").children(data.activeOffer.code),
									h.small.children(
										formatRemainingMinutes(data.nowMs, data.activeOffer.expiresAtMs),
									),
									h.code.attr("data-slot", "team-sharing-uri").children(data.activeOffer.uri),
								)
						: null,
					h.form
						.attrs({ "data-slot": "team-sharing-join-form" })
						.on("submit", () => emit({ kind: "join_submit" }), { preventDefault: true })
						.children(
							h.input
								.attrs({
									type: "text",
									"aria-label": "Team pairing URI",
									placeholder: "hudson://team-pair?endpoint=…&code=123456",
									autocomplete: "off",
									spellcheck: "false",
								})
								.value(data.joinUriInput)
								.on("input", ({ value }) => emit({ kind: "join_uri_input", value })),
							h.button
								.attrs({
									type: "submit",
									"data-slot": "team-sharing-join-submit",
									...(data.busy || data.joinUriInput.trim().length === 0 ? { disabled: "" } : {}),
								})
								.children("Connect"),
						),
					awaitingOffers.length > 0
						? h.ul
								.attrs({
									"data-slot": "team-sharing-confirmations",
									"aria-label": "Pending pairing confirmations",
								})
								.children(
									awaitingOffers.map((offer) =>
										h.li.key(offer.offerId).children(
											h.span.children(
												`Allow ${offer.candidateName ?? offer.candidatePeerId ?? offer.endpointId} to pair?`,
											),
											h.div.children(
												h.button
													.attrs({
														type: "button",
														"data-slot": "team-sharing-allow",
														...(data.busy ? { disabled: "" } : {}),
													})
													.on("click", () =>
														emit({
															kind: "confirm_offer",
															offerId: offer.offerId,
															decision: "allow",
														}),
													)
													.children(renderIcon(h, "check", { size: 14 }), "Allow"),
												h.button
													.attrs({
														type: "button",
														"data-slot": "team-sharing-deny",
														...(data.busy ? { disabled: "" } : {}),
													})
													.on("click", () =>
														emit({
															kind: "confirm_offer",
															offerId: offer.offerId,
															decision: "deny",
														}),
													)
													.children("Deny"),
											),
										),
									),
								)
						: null,
				),
			h.section
				.attrs({ "data-slot": "team-sharing-peers", "aria-label": "Paired teammates" })
				.children(
					h.h3.children("Paired teammates"),
					activePeers.length === 0
						? h.p.attr("data-slot", "team-sharing-empty").children("No active teammates paired.")
						: h.ul.children(
								activePeers.map((peer) =>
									h.li.key(peer.peerId).children(
										h.div.children(
											h.strong.children(peer.displayName),
											h.small.children(peer.endpointId),
										),
										Badge(h, {
											variant: "outline",
											children: TRANSPORT_LABELS[peer.transportHint],
										}),
										h.button
											.attrs({
												type: "button",
												"data-slot": "team-sharing-revoke-peer",
												...(data.busy ? { disabled: "" } : {}),
											})
											.on("click", () => emit({ kind: "revoke_peer", peerId: peer.peerId }))
											.children("Revoke"),
									),
								),
							),
				),
			h.section
				.attrs({ "data-slot": "team-sharing-shares", "aria-label": "Active shares" })
				.children(
					h.h3.children("Active shares"),
					activeShares.length === 0
						? h.p.attr("data-slot", "team-sharing-empty").children("Nothing is shared.")
						: h.ul.children(
								activeShares.map((share) =>
									h.li.key(share.shareId).children(
										h.div.children(
											h.strong.children(`${share.targetKind}: ${share.targetId}`),
											h.small.children(share.shareId),
										),
										share.delegate
											? Badge(h, { variant: "secondary", children: "Delegate read-only" })
											: null,
										h.button
											.attrs({
												type: "button",
												"data-slot": "team-sharing-revoke-share",
												...(data.busy ? { disabled: "" } : {}),
											})
											.on("click", () => emit({ kind: "revoke_share", shareId: share.shareId }))
											.children("Revoke"),
									),
								),
							),
				),
			h.section
				.attrs({ "data-slot": "team-sharing-outbox", "aria-label": "Reply outbox and sandboxing" })
				.children(
					h.div.attr("data-slot", "team-sharing-outbox-header").children(
						h.h3.children(`Reply outbox (${data.outbox.length})`),
						h.button
							.attrs({
								type: "button",
								"data-slot": "team-sharing-drain",
								...(data.busy ? { disabled: "" } : {}),
							})
							.on("click", () => emit({ kind: "drain_outbox" }))
							.children("Retry pending"),
					),
					h.p
						.attr("data-slot", "team-sharing-sandbox-count")
						.children(
							`${data.sandboxedCheckouts.length} checkout${data.sandboxedCheckouts.length === 1 ? "" : "s"} permanently fenced from unsandboxed Git helpers.`,
						),
				),
		);
}
