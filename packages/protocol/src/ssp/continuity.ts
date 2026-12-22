import * as Schema from "effect/Schema";
import { Base64UrlString, NonEmptyText, NonNegInt, Sha256Hex } from "../fields.ts";
import {
	AccountId,
	AccountIdString,
	CommandIdString,
	HostId,
	HostIdString,
	InferenceProfileIdString,
	MigrationIdString,
	ProjectId,
	ProjectIdString,
	ThreadIdString,
	UuidV7,
} from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero } from "../shapes.ts";
import { SandboxSpec, ThreadActivity } from "./common.ts";
import type { SspMethodContract } from "./primitives.ts";

const HostVersionInfo = stored({
	version: Schema.String,
	rp: stored({ min: NonNegInt, max: NonNegInt }),
	schema: stored({ min: NonNegInt, max: NonNegInt }),
	capabilities: Schema.Array(Schema.String),
	inferenceProfiles: Schema.Array(InferenceProfileIdString),
	platform: Schema.String,
	freeDiskBytes: NonNegInt,
	clockSkewMs: Schema.Int,
	sandbox: stored({ available: Schema.Boolean, mechanism: Schema.NullOr(Schema.String) }),
	hasRepository: Schema.Boolean,
	hasBaseCommit: Schema.Boolean,
});

const BridgeSigningKey = stored({
	kty: Schema.Literal("EC"),
	crv: Schema.Literal("P-256"),
	x: Base64UrlString.pipe(Schema.check(Schema.isMinLength(43), Schema.isMaxLength(43))),
	y: Base64UrlString.pipe(Schema.check(Schema.isMinLength(43), Schema.isMaxLength(43))),
});
const BridgeRoute = stored({ socketPath: NonEmptyText });
const BridgeNetwork = stored({
	projectId: Schema.Union([ProjectIdString, AccountIdString]),
	homeHostId: HostIdString,
	profileId: InferenceProfileIdString,
	homeEpoch: Schema.optionalKey(IntAboveZero),
	ops: Schema.optionalKey(
		stored({ threadId: ThreadIdString, hostId: HostIdString, epoch: IntAboveZero }),
	),
	peers: Schema.Array(
		stored({
			hostId: HostIdString,
			publicKey: BridgeSigningKey,
			socketPath: Schema.optionalKey(NonEmptyText),
			endpoint: Schema.optionalKey(NonEmptyText),
			bridge: Schema.optionalKey(Schema.Literal(true)),
		}),
	),
});

export const continuityContracts = {
	"account.move": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ projectId: AccountId, destination: HostId, expectEpoch: NonNegInt }),
		result: stored({
			projectId: AccountId,
			from: HostId,
			to: HostId,
			epoch: NonNegInt,
			sequence: NonNegInt,
			migrationId: NonEmptyText,
			homeEpoch: NonNegInt,
		}),
	},
	"project.backup": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ projectId: ProjectId, witness: Schema.optionalKey(HostId) }),
		result: stored({ backupId: UuidV7, path: NonEmptyText, digest: NonEmptyText }),
	},
	"project.restore": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			projectId: ProjectId,
			backupId: UuidV7,
			archivePath: Schema.optionalKey(NonEmptyText),
		}),
		result: stored({ backupId: UuidV7, sequence: NonNegInt }),
	},
	"account.backup": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ projectId: AccountId, witness: Schema.optionalKey(HostId) }),
		result: stored({ backupId: UuidV7, path: NonEmptyText, digest: NonEmptyText }),
	},
	"account.restore": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			projectId: AccountId,
			backupId: UuidV7,
			archivePath: Schema.optionalKey(NonEmptyText),
		}),
		result: stored({ backupId: UuidV7, sequence: NonNegInt }),
	},
	"project.move": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			projectId: ProjectIdString,
			destination: HostIdString,
			expectEpoch: IntAboveZero,
		}),
		result: stored({
			projectId: ProjectIdString,
			from: HostIdString,
			to: HostIdString,
			epoch: IntAboveZero,
			sequence: IntAboveZero,
			migrationId: MigrationIdString,
			homeEpoch: IntAboveZero,
		}),
	},
	"project.move.stage": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			manifest: stored({
				projectId: ProjectIdString,
				from: HostIdString,
				to: HostIdString,
				epoch: IntAboveZero,
				sequence: IntAboveZero,
				migrationId: MigrationIdString,
				bytes: IntAboveZero,
				sha256: Sha256Hex,
			}),
			offset: NonNegInt,
		}),
		result: stored({ offset: NonNegInt, verified: Schema.Boolean }),
	},
	"project.move.adopt": {
		mutation: true,
		replay: "idempotent_receipt",
		params: stored({
			projectId: ProjectIdString,
			from: HostIdString,
			to: HostIdString,
			epoch: IntAboveZero,
			sequence: IntAboveZero,
			migrationId: MigrationIdString,
			bytes: IntAboveZero,
			sha256: Sha256Hex,
		}),
		result: stored({
			projectId: ProjectIdString,
			from: HostIdString,
			to: HostIdString,
			epoch: IntAboveZero,
			sequence: IntAboveZero,
			migrationId: MigrationIdString,
			homeEpoch: IntAboveZero,
		}),
	},
	"move.status": {
		mutation: false,
		replay: "safe",
		params: args({
			migrationId: MigrationIdString,
			threadId: ThreadIdString,
			expectEpoch: IntAboveZero,
		}),
		result: stored({
			migrationId: MigrationIdString,
			role: Schema.String,
			step: NonEmptyText,
			updatedAt: NonNegInt,
			overdue: Schema.Boolean,
			head: Schema.optionalKey(Schema.Unknown),
		}),
	},
	"thread.move.plan": {
		mutation: false,
		replay: "safe",
		params: args({
			threadId: ThreadIdString,
			toHostId: HostIdString,
			workspaceTarget: Schema.optionalKey(NonEmptyText),
		}),
		result: stored({
			stateBytes: NonNegInt,
			workspaceBytes: NonNegInt,
			willTravel: Schema.Array(Schema.String),
			leftBehind: Schema.Array(Schema.String),
			warnings: Schema.Array(Schema.String),
			activity: ThreadActivity,
			liveCommands: Schema.Array(
				stored({ commandId: CommandIdString, description: Schema.String }),
			),
			workspaceTargets: Schema.Array(stored({ path: Schema.String, clean: Schema.Boolean })),
			destination: HostVersionInfo,
			blockers: Schema.Array(stored({ code: Schema.String, detail: Schema.String })),
		}),
	},
	"thread.move.cancel": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ migrationId: MigrationIdString }),
		result: stored({ migrationId: MigrationIdString }),
	},
	"thread.move": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			threadId: ThreadIdString,
			toHostId: Schema.optionalKey(HostIdString),
			workspaceTarget: Schema.optionalKey(NonEmptyText),
			toSandbox: Schema.optionalKey(SandboxSpec),
			liveCommands: Schema.optionalKey(Schema.Literals(["wait", "stop"])),
			clientPipe: Schema.optionalKey(Schema.Boolean),
		}),
		result: stored({ migrationId: MigrationIdString }),
	},
	"thread.move.bridge": {
		mutation: true,
		replay: "idempotent_receipt",
		localTransportOnly: true,
		params: args({
			op: Schema.Literals(["identity", "open", "next", "apply", "reply", "close"]),
			threadId: ThreadIdString,
			peerHostId: HostIdString,
			bridgeId: Schema.optionalKey(UuidV7),
			peerSigningKey: Schema.optionalKey(BridgeSigningKey),
			peerRoute: Schema.optionalKey(BridgeRoute),
			network: Schema.optionalKey(BridgeNetwork),
			packet: Schema.optionalKey(Schema.Json),
		}),
		result: Schema.Union([
			stored({
				hostId: HostIdString,
				signingKey: BridgeSigningKey,
				route: BridgeRoute,
				network: Schema.NullOr(BridgeNetwork),
			}),
			stored({ opened: Schema.Literal(true), bridgeId: UuidV7 }),
			stored({ closed: Schema.Boolean }),
			stored({ packet: Schema.Json }),
			stored({ accepted: Schema.Boolean }),
		]),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
