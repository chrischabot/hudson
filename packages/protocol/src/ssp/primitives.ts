import * as Data from "effect/Data";
import type * as Schema from "effect/Schema";

export const KIBIBYTE = 1024;

export const MEBIBYTE = KIBIBYTE * KIBIBYTE;

export const SSP_PROTOCOL_MAJOR = 1 as const;

export const SSP_PROTOCOL_MINOR = 2 as const;

export const SSP_MIN_MINOR = 0 as const;

export const SSP_FEATURE_BROWSER_FRAME_BYTES = "browser-frame-bytes.v1" as const;

export const SSP_FEATURE_ACCOUNT_HALT_PROOF = "control.account_halt_proof.v1" as const;

export const SSP_FEATURE_CONVERSATION_FRESH_HEAD = "conversation.fresh_head.v1" as const;

export const SSP_FEATURE_EVENT_RULE_SPAWN = "event-rule-spawn.v1" as const;

export const SSP_FEATURE_HARNESS_V1 = "harness.v1" as const;

export const sspKnownFeatures = [
	"rtc",
	"zstd",
	"blob-range",
	"terminal",
	"projects",
	"trace.v1",
	SSP_FEATURE_BROWSER_FRAME_BYTES,
	SSP_FEATURE_ACCOUNT_HALT_PROOF,
	SSP_FEATURE_CONVERSATION_FRESH_HEAD,
	SSP_FEATURE_EVENT_RULE_SPAWN,
	SSP_FEATURE_HARNESS_V1,
] as const;

export type SspKnownFeature = (typeof sspKnownFeatures)[number];

export const sspMessageLimits = Object.freeze({ message: 16 * MEBIBYTE, decoded: 64 * MEBIBYTE });

export const sspSessionDefaults = Object.freeze({ calls: 64, limits: sspMessageLimits });

export const sspDeliveryIntervalsMs = Object.freeze({
	interactive: 33,
	relayed: 50,
	visible: 100,
	warm: 500,
	metered: 250,
});

export type SspDeliveryClass = keyof typeof sspDeliveryIntervalsMs;

export const sspClockSkewMs = Object.freeze({ warn: 60_000, blockTokenIssuance: 300_000 });

export const sspFlowLimits = Object.freeze({
	stateUpdatesInFlight: 2,
	bulkPartsInFlight: 4,
	networkPartBytes: 60 * KIBIBYTE,
	localPartBytes: MEBIBYTE,
	slowPartMinBytes: 4 * KIBIBYTE,
	slowPartWindowMs: 250,
	staleBufferedBytes: MEBIBYTE,
	maxBufferedBytes: 8 * MEBIBYTE,
	drainTimeoutMs: 30_000,
});

export const sspBlobLimits = Object.freeze({
	attachmentBytes: 25 * MEBIBYTE,
	directMessageBytes: 100 * MEBIBYTE,
	hubWithRelayBytes: 16 * MEBIBYTE,
	hubWithoutRelayBytes: 256 * MEBIBYTE,
});

export const sspCompressionLimits = Object.freeze({ minBodyBytes: KIBIBYTE, deflateLevel: 1 });

export const sspConversationReplayLimits = Object.freeze({
	updates: 256,
	bytes: 256 * KIBIBYTE,
	retentionMs: 5 * 60 * 1000,
	tailEntries: 100,
	windowEntries: 50,
});

export const sspThreadPageLimits = Object.freeze({
	defaultEntries: 50,
	maxEntries: 200,
	maxBytes: 256 * KIBIBYTE,
});

export const sspCloseCodes = Object.freeze({
	protocol: 4400,
	authentication: 4401,
	revoked: 4403,
	keepalive: 4408,
	replaced: 4409,
	version: 4426,
	quota: 4429,
});

export class SspProtocolError extends Data.TaggedError("SspProtocolError")<{
	readonly code: number;
	readonly reason: string;
}> {}

export const knownActivityKinds = new Set<string>([
	"idle",
	"queued",
	"running",
	"waiting_user",
	"waiting_external",
	"sleeping",
	"suspended",
	"failed",
]);

export const knownDepartureReasons = new Set<string>(["archived", "deleted"]);

export const knownContainerKinds = new Set<string>(["ordinary", "chief", "project"]);

const releaseVersionParts =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?(?:\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/u;

const BLOB_PART_BYTES = 16 * 1024 * 1024;

export function blobPartCount(bytes: number): number {
	return Math.max(1, Math.ceil(bytes / BLOB_PART_BYTES));
}

export function isValidReleaseVersion(text: string): boolean {
	const match = releaseVersionParts.exec(text);
	if (!match) return false;
	const pre = match[4]?.split(".");
	return !pre?.some((part) => /^0\d+$/u.test(part));
}

export const utf8Encoder = new TextEncoder();

export const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const sspChannelKinds = [
	"trace",
	"host",
	"thread",
	"conversation",
	"tasks",
	"terminal",
	"account",
	"project",
	"browser",
	"credential",
	"inference-relay",
] as const;

export type SspChannelKind = (typeof sspChannelKinds)[number];

export const sspChannelBodies = Object.freeze({
	trace: "json",
	host: "json",
	thread: "json",
	conversation: "json",
	tasks: "json",
	terminal: "bytes",
	account: "json",
	project: "json",
	browser: "browser-frame-bytes",
	credential: "json",
	"inference-relay": "json",
} as const satisfies Record<SspChannelKind, "json" | "bytes" | "browser-frame-bytes">);

export type SspMethodDomain =
	| "directory"
	| "threads"
	| "interactions"
	| "moves"
	| "projects"
	| "memory"
	| "events"
	| "spaces"
	| "channels"
	| "access"
	| "credentials"
	| "harnesses"
	| "hosts"
	| "containers"
	| "sandboxes"
	| "workspaces"
	| "terminals"
	| "browser"
	| "capabilities"
	| "commerce"
	| "personal"
	| "backups"
	| "audit"
	| "diagnostics";

export const sspDeviceMailMethods = [
	"thread.submit",
	"interaction.answer",
	"thread.interrupt",
	"thread.withdraw",
	"thread.visit",
	"thread.archive",
	"inference.profile.tombstone",
	"host.config.apply",
] as const;

export const sspHostMailMethods = [
	"control.halt",
	"message.deliver",
	"host.config.apply",
	"policy.settings.put",
	"sandbox.provider.replica",
] as const;

export type SspReplayClass = "safe" | "idempotent_receipt" | "unsafe_no_retry";

export interface SspMethodContract {
	readonly mutation: boolean;
	readonly replay: SspReplayClass;
	readonly sinceMinor?: number;
	readonly feature?: string;
	readonly directLocalOnly?: boolean;
	readonly localTransportOnly?: boolean;
	readonly params: Schema.Top;
	readonly result: Schema.Top;
}
