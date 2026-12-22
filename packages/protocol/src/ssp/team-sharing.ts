import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import { args, stored } from "../schema.ts";
import type { SspMethodContract } from "./primitives.ts";

const TeamPeerSchema = Schema.Struct({
	peerId: NonEmptyText,
	endpointId: NonEmptyText,
	displayName: NonEmptyText,
	signingPublicJwk: NonEmptyText,
	noisePublicKey: NonEmptyText,
	transportHint: Schema.Literals(["lan", "webrtc", "relay"]),
	lanUrl: Schema.NullOr(Schema.String),
	relayUrl: Schema.NullOr(Schema.String),
	state: Schema.Literals(["active", "revoked"]),
	addedMs: NonNegInt,
	revokedMs: Schema.NullOr(NonNegInt),
	hostId: NonEmptyText,
});

const TeamOfferSchema = Schema.Struct({
	offerId: NonEmptyText,
	endpointId: NonEmptyText,
	noisePublicKey: NonEmptyText,
	relayUrl: Schema.NullOr(Schema.String),
	state: Schema.Literals(["open", "awaiting_confirmation", "consumed", "burned", "expired"]),
	expiresAtMs: NonNegInt,
	candidatePeerId: Schema.optionalKey(NonEmptyText),
	candidateName: Schema.optionalKey(Schema.String),
});

const TeamShareSchema = Schema.Struct({
	shareId: NonEmptyText,
	targetKind: Schema.Literals(["thread", "project", "warp"]),
	targetId: NonEmptyText,
	delegate: Schema.Boolean,
	createdBy: NonEmptyText,
	expiresMs: Schema.NullOr(NonNegInt),
	revokedMs: Schema.NullOr(NonNegInt),
	createdMs: NonNegInt,
});

const TeamOutboxSchema = Schema.Struct({
	outboxId: NonEmptyText,
	peerId: NonEmptyText,
	shareId: NonEmptyText,
	threadId: NonEmptyText,
	requestId: NonEmptyText,
	state: Schema.Literals(["pending", "sending", "delivered", "revoked", "failed"]),
	attempts: NonNegInt,
	nextAtMs: NonNegInt,
});

const SandboxedCheckoutSchema = Schema.Struct({
	checkoutPath: NonEmptyText,
	gitCommonDir: NonEmptyText,
	recordedAtMs: NonNegInt,
	threadId: Schema.optionalKey(NonEmptyText),
});

export const teamSharingContracts = {
	"teamSharing.state": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({
			nowMs: NonNegInt,
			localEndpointId: NonEmptyText,
			pendingOffers: Schema.Array(TeamOfferSchema),
			peers: Schema.Array(TeamPeerSchema),
			shares: Schema.Array(TeamShareSchema),
			outbox: Schema.Array(TeamOutboxSchema),
			sandboxedCheckouts: Schema.Array(SandboxedCheckoutSchema),
		}),
	},
	"teamSharing.offer.create": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			relayUrl: Schema.optionalKey(NonEmptyText),
			ttlMs: Schema.optionalKey(NonNegInt),
		}),
		result: stored({
			offerId: NonEmptyText,
			code: NonEmptyText,
			uri: NonEmptyText,
			expiresAtMs: NonNegInt,
		}),
	},
	"teamSharing.pairing.confirm": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			offerId: NonEmptyText,
			decision: Schema.Literals(["allow", "deny"]),
			transportHint: Schema.optionalKey(Schema.Literals(["lan", "webrtc", "relay"])),
			lanUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
			relayUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
		}),
		result: stored({
			confirmed: Schema.Boolean,
			peer: Schema.optionalKey(TeamPeerSchema),
		}),
	},
	"teamSharing.pairing.join": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			uri: Schema.optionalKey(NonEmptyText),
			offer: Schema.optionalKey(NonEmptyText),
			endpoint: NonEmptyText,
			code: NonEmptyText,
			nx: Schema.optionalKey(NonEmptyText),
			relay: Schema.optionalKey(NonEmptyText),
			peerUrl: Schema.optionalKey(NonEmptyText),
		}),
		result: stored({
			status: Schema.Literals(["awaiting_confirmation", "rejected", "burned"]),
			offerId: NonEmptyText,
		}),
	},
	"teamSharing.peer.revoke": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			peerId: NonEmptyText,
			reason: Schema.optionalKey(Schema.String),
		}),
		result: stored({
			revoked: Schema.Literal(true),
			peerId: NonEmptyText,
		}),
	},
	"teamSharing.share.create": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			shareId: Schema.optionalKey(NonEmptyText),
			targetKind: Schema.Literals(["thread", "project", "warp"]),
			targetId: NonEmptyText,
			delegate: Schema.optionalKey(Schema.Boolean),
			expiresMs: Schema.optionalKey(Schema.NullOr(NonNegInt)),
		}),
		result: stored({
			share: TeamShareSchema,
		}),
	},
	"teamSharing.share.grant": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			shareId: NonEmptyText,
			peerId: NonEmptyText,
			mode: Schema.Literals(["read", "write"]),
		}),
		result: stored({
			granted: Schema.Literal(true),
			shareId: NonEmptyText,
			peerId: NonEmptyText,
		}),
	},
	"teamSharing.share.revoke": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			shareId: NonEmptyText,
			reason: Schema.optionalKey(Schema.String),
		}),
		result: stored({
			revoked: Schema.Literal(true),
			shareId: NonEmptyText,
		}),
	},
	"teamSharing.outbox.drain": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({}),
		result: stored({
			peersDrained: NonNegInt,
			delivered: NonNegInt,
			revoked: NonNegInt,
			failed: NonNegInt,
		}),
	},
} as const satisfies Record<string, SspMethodContract>;
