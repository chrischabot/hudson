import * as Schema from "effect/Schema";
import { ExecutiveAnswer, InlineAnswerOutcome } from "../decisions-executive.ts";
import {
	Base64Url32,
	Base64Url64,
	Base64UrlString,
	NonEmptyText,
	NonNegInt,
	Sha256Hex,
	WsUrl,
} from "../fields.ts";
import {
	AccountIdString,
	ContainerHostIdString,
	HostIdString,
	InferenceProfileIdString,
	PrincipalIdString,
	ProjectIdString,
	SandboxIdString,
	ThreadIdString,
} from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero, P256PublicJwk } from "../shapes.ts";
import { OptionalRelay } from "./common.ts";
import type { SspMethodContract } from "./primitives.ts";

const NonNegFinite = Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));

const HostRemovalReceipt = {
	authorizedBy: Schema.Literal("owner.sock"),
	hostId: HostIdString,
	liveThreadIds: Schema.Array(Schema.String),
};

const HostSuspensionRow = stored({
	scope: Schema.String,
	target: Schema.String,
	reason: Schema.String,
	detail_json: Schema.String,
	revision: IntAboveZero,
	created_ms: NonNegInt,
	updated_ms: NonNegInt,
});

export const hostContracts = {
	"host.identity": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({
			hostId: HostIdString,
			principalId: PrincipalIdString,
			signingPublicJwk: P256PublicJwk,
			signingKeyThumbprint: NonEmptyText,
			kxPublicJwk: P256PublicJwk,
			ed25519PublicKeyPem: NonEmptyText,
			x25519PublicKeyB64: NonEmptyText,
			sspEpoch: NonEmptyText,
			createdAtMs: NonNegInt,
		}),
	},
	"host.status": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({
			hostId: HostIdString,
			principalId: PrincipalIdString,
			daemonInstanceId: NonEmptyText,
			version: NonEmptyText,
			epoch: NonEmptyText,
			activeCalls: NonNegInt,
			activeRunners: NonNegInt,
			suspensions: Schema.Array(HostSuspensionRow),
			publisher: stored({
				channels: NonNegInt,
				subscribers: NonNegInt,
				slowPeerDrops: NonNegInt,
				historyBytes: NonNegInt,
			}),
			store: stored({
				commits: NonNegInt,
				coalescedOps: NonNegInt,
				maxBatchSize: NonNegInt,
				busyRetries: NonNegInt,
				priorityPromotions: NonNegInt,
				totalCommitMs: NonNegFinite,
				maxCommitMs: NonNegFinite,
			}),
		}),
	},
	"host.halt": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ reason: Schema.optionalKey(NonEmptyText) }),
		result: stored({ halted: Schema.Literal(true), reason: NonEmptyText }),
	},
	"host.remove": {
		mutation: true,
		replay: "unsafe_no_retry",
		params: args({
			dryRun: Schema.optionalKey(Schema.Boolean),
			confirmLiveThreads: Schema.optionalKey(Schema.Boolean),
			purgeData: Schema.optionalKey(Schema.Boolean),
			shutdownAfterReply: Schema.optionalKey(Schema.Boolean),
		}),
		result: Schema.Union([
			stored({
				...HostRemovalReceipt,
				dryRun: Schema.Literal(true),
				executed: Schema.Literal(false),
				pathsToRemove: Schema.Array(Schema.String),
			}),
			stored({
				...HostRemovalReceipt,
				executed: Schema.Literal(true),
				removalId: NonEmptyText,
				stoppedRunners: NonNegInt,
				removedPaths: Schema.Array(Schema.String),
			}),
		]),
	},
	"rtc.offer": {
		mutation: true,
		replay: "idempotent_receipt",
		feature: "rtc",
		params: args({ attempt: NonEmptyText, sdp: Schema.String }),
		result: stored({ sdp: Schema.String }),
	},
	"rtc.candidate": {
		mutation: true,
		replay: "idempotent_receipt",
		feature: "rtc",
		params: args({
			attempt: NonEmptyText,
			candidate: Schema.NullOr(Schema.String),
			mid: Schema.NullOr(Schema.String),
		}),
		result: stored({}),
	},
	"rtc.cancel": {
		mutation: true,
		replay: "idempotent_receipt",
		feature: "rtc",
		params: args({ attempt: NonEmptyText }),
		result: stored({}),
	},
	"host.config.apply": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ revision: Schema.String, sha256: Sha256Hex, relay: OptionalRelay }),
		result: stored({}),
	},
	"host.update": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			version: Schema.String,
			sha256: Sha256Hex,
			url: Schema.optionalKey(Schema.String),
			stageOnly: Schema.optionalKey(Schema.Boolean),
			allowMajor: Schema.optionalKey(Schema.Boolean),
		}),
		result: stored({}),
	},
	"host.drain": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			reason: Schema.optionalKey(NonEmptyText),
			toHost: Schema.optionalKey(HostIdString),
			timeoutMs: Schema.optionalKey(NonNegInt),
		}),
		result: stored({
			draining: Schema.Literal(true),
			paused: Schema.Literal(true),
			reason: NonEmptyText,
			toHost: Schema.NullOr(HostIdString),
			activeRunners: NonNegInt,
		}),
	},
	"host.power": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ event: Schema.Literals(["suspend", "resume"]) }),
		result: stored({}),
	},
	"host.removal.inspect": {
		mutation: false,
		replay: "safe",
		directLocalOnly: true,
		params: args({ home: NonEmptyText, channel: NonEmptyText, installedBy: NonEmptyText }),
		result: stored({
			home: NonEmptyText,
			channel: NonEmptyText,
			installedBy: NonEmptyText,
			liveThreads: Schema.Array(ThreadIdString),
			ownedSockets: Schema.Array(stored({ path: NonEmptyText, dev: NonNegInt, ino: NonNegInt })),
		}),
	},
	"host.removal.prepare": {
		mutation: true,
		replay: "idempotent_receipt",
		directLocalOnly: true,
		params: args({ home: NonEmptyText, channel: NonEmptyText, installedBy: NonEmptyText }),
		result: stored({
			home: NonEmptyText,
			channel: NonEmptyText,
			installedBy: NonEmptyText,
			drained: Schema.Literal(true),
			sliceStopped: Schema.Boolean,
			revocations: Schema.Array(
				stored({ profileId: InferenceProfileIdString, revocation: Schema.String }),
			),
			departure: Schema.String,
		}),
	},
	"host.pause": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ reason: Schema.optionalKey(NonEmptyText) }),
		result: stored({
			ok: Schema.Literal(true),
			paused: Schema.Literal(true),
			reason: NonEmptyText,
		}),
	},
	"host.resume": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({}),
		result: stored({
			ok: Schema.Literal(true),
			paused: Schema.Literal(false),
			halted: Schema.Literal(false),
		}),
	},
	"host.logs": {
		mutation: false,
		replay: "safe",
		params: args({
			hostId: Schema.optionalKey(NonEmptyText),
			threadId: Schema.optionalKey(ThreadIdString),
			follow: Schema.optionalKey(Schema.Boolean),
			limit: Schema.optionalKey(IntAboveZero),
		}),
		result: stored({ lines: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) }),
	},
	"host.add": {
		mutation: true,
		replay: "idempotent_receipt",
		params: Schema.Union([
			args({
				mode: Schema.Literal("ssh"),
				alias: NonEmptyText,
				hostname: Schema.optionalKey(NonEmptyText),
				user: Schema.optionalKey(NonEmptyText),
				port: Schema.optionalKey(IntAboveZero),
				identityFile: Schema.optionalKey(NonEmptyText),
			}),
			args({
				mode: Schema.Literal("container"),
				name: Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u))),
				engine: Schema.Literals(["docker", "apple"]),
				image: NonEmptyText,
				imageDigest: Schema.optionalKey(
					Schema.String.pipe(Schema.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/u))),
				),
				network: Schema.optionalKey(Schema.Literals(["engine", "none"])),
				mounts: Schema.optionalKey(
					Schema.Array(
						args({ source: NonEmptyText, readOnly: Schema.optionalKey(Schema.Boolean) }),
					),
				),
			}),
			args({
				mode: Schema.Literal("sandbox"),
				provider: NonEmptyText,
				image: NonEmptyText,
				imageDigest: Schema.optionalKey(
					Schema.String.pipe(Schema.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/u))),
				),
				cpu: Schema.optionalKey(Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0)))),
				memoryMb: Schema.optionalKey(IntAboveZero),
			}),
		]),
		result: stored({}),
	},
	"host.list": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({
			hosts: Schema.Array(
				stored({
					name: NonEmptyText,
					mode: Schema.Literals(["local", "ssh", "container", "sandbox"]),
					hostId: Schema.NullOr(Schema.String),
					state: Schema.String,
				}),
			),
		}),
	},
	"host.detail": {
		mutation: false,
		replay: "safe",
		params: args({ host: Schema.optionalKey(NonEmptyText) }),
		result: stored({
			name: NonEmptyText,
			mode: Schema.String,
			hostId: Schema.NullOr(Schema.String),
			state: Schema.String,
			facts: Schema.Record(Schema.String, Schema.Unknown),
		}),
	},
	"host.prompt.list": {
		mutation: false,
		replay: "safe",
		params: args({ waitMs: Schema.optionalKey(NonNegInt) }),
		result: stored({
			prompts: Schema.Array(
				stored({
					promptId: NonEmptyText,
					host: NonEmptyText,
					kind: Schema.Literals(["host_key", "password", "passphrase"]),
					message: Schema.String,
					fingerprint: Schema.NullOr(Schema.String),
					createdMs: NonNegInt,
				}),
			),
		}),
	},
	"host.prompt.answer": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			promptId: NonEmptyText,
			answer: Schema.optionalKey(Schema.String),
			decline: Schema.optionalKey(Schema.Boolean),
		}),
		result: stored({ promptId: NonEmptyText, answered: Schema.Boolean }),
	},
	"host.route": {
		mutation: false,
		replay: "safe",
		directLocalOnly: true,
		params: args({ host: NonEmptyText }),
		result: stored({ name: NonEmptyText, route: Schema.Array(Schema.String) }),
	},
	"host.enrol": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ enrolment: Schema.Record(Schema.String, Schema.Unknown) }),
		result: stored({ epoch: IntAboveZero, expiresAtMs: NonNegInt, parentLink: NonEmptyText }),
	},
	"environment.list": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({
			modes: Schema.Array(Schema.String),
			containers: Schema.Array(
				stored({ containerHostId: ContainerHostIdString, state: Schema.String }),
			),
			sandboxes: Schema.Array(stored({ sandboxId: SandboxIdString, state: Schema.String })),
		}),
	},
	"host.env.refresh": {
		mutation: true,
		replay: "idempotent_receipt",
		directLocalOnly: true,
		params: args({}),
		result: stored({ captured: Schema.Boolean }),
	},
	"host.resolveDependent": {
		mutation: false,
		replay: "safe",
		localTransportOnly: true,
		params: args({ hostId: HostIdString }),
		result: stored({
			dependent: Schema.NullOr(
				stored({
					kind: Schema.optionalKey(Schema.String),
					engine: NonEmptyText,
					endpoint: Schema.NullOr(Schema.String),
					handle: Schema.NullOr(Schema.String),
					enrollment: Schema.optionalKey(
						stored({
							parentHostId: HostIdString,
							accountId: AccountIdString,
							guestPrincipal: PrincipalIdString,
							epoch: IntAboveZero,
							certificate: stored({
								delegate: PrincipalIdString,
								certificate: stored({
									sig: P256PublicJwk,
									kx: P256PublicJwk,
									nx: Base64Url32,
									host_id: HostIdString,
									kind: Schema.Literals(["sandbox", "container"]),
									sandbox: Schema.optionalKey(SandboxIdString),
									epoch: IntAboveZero,
									capabilities: Schema.Array(NonEmptyText),
									not_after: Schema.NullOr(NonNegInt),
								}),
								signature: Base64Url64,
							}),
						}),
					),
				}),
			),
		}),
	},
	"host.addresses": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({
			addresses: Schema.Array(
				WsUrl.pipe(
					Schema.check(Schema.makeFilter((value) => URL.parse(value)?.pathname === "/ssp")),
				),
			),
		}),
	},
	"push.vapid": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({ publicKey: Base64UrlString.pipe(Schema.check(Schema.isMinLength(43))) }),
	},
	"push.subscribe": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			subId: Schema.String.pipe(Schema.check(Schema.isPattern(/^sub_[A-Za-z0-9_-]{8,64}$/u))),
			transport: Schema.Literals(["webpush", "apns"]),
			endpoint: NonEmptyText.pipe(Schema.check(Schema.isMaxLength(2048))),
			keys: Schema.optionalKey(stored({ p256dh: Base64UrlString, auth: Base64UrlString })),
		}),
		result: stored({ subId: NonEmptyText }),
	},
	"room.open": {
		mutation: true,
		replay: "idempotent_receipt",
		directLocalOnly: true,
		params: args({
			scope: NonEmptyText,
			surface: Schema.optionalKey(Schema.Literals(["web", "mobile", "desktop"])),
			rebind: Schema.optionalKey(Schema.Boolean),
		}),
		result: stored({ url: NonEmptyText }),
	},
	"room.directory": {
		mutation: false,
		replay: "safe",
		directLocalOnly: true,
		params: args({ account: Schema.optionalKey(NonEmptyText) }),
		result: stored({ seats: Schema.Array(Schema.Json) }),
	},
	"room.verifyOrigin": {
		mutation: false,
		replay: "safe",
		directLocalOnly: true,
		params: args({
			scope: Schema.Union([
				ProjectIdString,
				ThreadIdString,
				AccountIdString,
				Schema.Literals(["chief", "today"]),
			]),
			origin: NonEmptyText,
		}),
		result: stored({ valid: Schema.Boolean }),
	},
	"room.answer": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args(ExecutiveAnswer.fields),
		result: stored({ kind: InlineAnswerOutcome }),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
