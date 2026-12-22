import * as Schema from "effect/Schema";
import { canonicalBytes } from "./canonical.ts";
import { concatBytes, constantTimeEqual, hexEncode, sha256 } from "./crypto.ts";

const TEAM_SHARING_ALPN = "hudson/team/1";
const TEAM_PAIR_URI_SCHEME = "hudson://team-pair";
const TEAM_PAIR_CODE_DIGITS = 6;
const TEAM_PAIR_CODE_MODULUS = 1_000_000;
const TEAM_PAIR_REJECTION_LIMIT = 4_294_000_000;
export const TEAM_PAIR_TTL_MS = 10 * 60_000;
export const TEAM_PAIR_MAX_FAILED_ATTEMPTS = 5;
export const TEAM_PAIR_RATE_LIMIT_WINDOW_MS = 10 * 60_000;
export const TEAM_MAX_PEERS = 256;
export const TEAM_WIRE_MAX_BYTES = 256 * 1024;
export const TEAM_PROJECTION_PAYLOAD_BUDGET_BYTES = 224 * 1024;
export const TEAM_EXTERNAL_REQUEST_MAX_BYTES = 64 * 1024;
export const TEAM_REPLY_MAX_BYTES = 12 * 1024;
export const TEAM_READ_MAX_ANCESTRY = 64;
export const TEAM_GIT_DRAIN_TIMEOUT_MS = 35_000;

export const EXTERNAL_TEAM_ALLOWED_TOOLS = [
	"read_thread",
	"read_brief",
	"read_file",
	"view_image",
	"edit_file",
	"write_file",
] as const;

const EXTERNAL_TEAM_TOOL_SET: ReadonlySet<string> = new Set(EXTERNAL_TEAM_ALLOWED_TOOLS);

export function isExternalTeamToolAllowed(toolName: string): boolean {
	return EXTERNAL_TEAM_TOOL_SET.has(toolName);
}

const TEAM_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const PAIRING_CODE_PATTERN = /^\d{6}$/u;
const TEXT_ENCODER = new TextEncoder();

const TeamEntityId = Schema.String.pipe(Schema.check(Schema.isPattern(TEAM_ID_PATTERN)));

const TeamAccessModeSchema = Schema.Literals(["read", "write"]);
export type TeamAccessMode = typeof TeamAccessModeSchema.Type;

const TeamShareTargetKindSchema = Schema.Literals(["thread", "project", "warp"]);
export type TeamShareTargetKind = typeof TeamShareTargetKindSchema.Type;

const TeamTransportKindSchema = Schema.Literals(["lan", "webrtc", "relay"]);
export type TeamTransportKind = typeof TeamTransportKindSchema.Type;

const TeamWireErrorCodeSchema = Schema.Literals([
	"not_found",
	"invalid",
	"rate_limited",
	"busy",
	"unavailable",
]);

export interface TeamWireError {
	readonly code: typeof TeamWireErrorCodeSchema.Type;
	readonly message: string;
}

export const TEAM_WIRE_OPAQUE_ERROR: TeamWireError = Object.freeze({
	code: "not_found",
	message: "Unavailable",
});

const REMOTE_ERROR_STATIC_MESSAGES: Readonly<Record<typeof TeamWireErrorCodeSchema.Type, string>> =
	Object.freeze({
		not_found: "This shared item is unavailable.",
		invalid: "This shared request could not be processed.",
		rate_limited: "Too many sharing attempts. Wait and try again.",
		busy: "The remote teammate is busy. Try again shortly.",
		unavailable: "The remote teammate is currently unreachable.",
	});

export function mapTeamRemoteError(code: string): string {
	if (Object.hasOwn(REMOTE_ERROR_STATIC_MESSAGES, code)) {
		return REMOTE_ERROR_STATIC_MESSAGES[code as typeof TeamWireErrorCodeSchema.Type];
	}
	return REMOTE_ERROR_STATIC_MESSAGES.not_found;
}

const TeamPeerRecordSchema = Schema.Struct({
	peerId: TeamEntityId,
	endpointId: TeamEntityId,
	displayName: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
	signingPublicJwk: Schema.NonEmptyString.check(Schema.isMaxLength(1024)),
	noisePublicKey: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
	transportHint: TeamTransportKindSchema,
	lanUrl: Schema.NullOr(Schema.String.check(Schema.isMaxLength(512))),
	relayUrl: Schema.NullOr(Schema.String.check(Schema.isMaxLength(512))),
	state: Schema.Literals(["active", "revoked"]),
	addedMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
	revokedMs: Schema.NullOr(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
	hostId: TeamEntityId,
});
export type TeamPeerRecord = typeof TeamPeerRecordSchema.Type;

const TeamShareRecordSchema = Schema.Struct({
	shareId: TeamEntityId,
	targetKind: TeamShareTargetKindSchema,
	targetId: TeamEntityId,
	delegate: Schema.Boolean,
	createdBy: TeamEntityId,
	expiresMs: Schema.NullOr(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
	revokedMs: Schema.NullOr(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
	createdMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type TeamShareRecord = typeof TeamShareRecordSchema.Type;

const TeamPairingOfferViewSchema = Schema.Struct({
	offerId: TeamEntityId,
	endpointId: TeamEntityId,
	noisePublicKey: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
	relayUrl: Schema.NullOr(Schema.String.check(Schema.isMaxLength(512))),
	state: Schema.Literals(["open", "awaiting_confirmation", "consumed", "burned", "expired"]),
	expiresAtMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
	candidatePeerId: Schema.optionalKey(TeamEntityId),
	candidateName: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
});
export type TeamPairingOfferView = typeof TeamPairingOfferViewSchema.Type;

const ProjectedTranscriptItemSchema = Schema.Struct({
	kind: Schema.Literals(["user", "assistant"]),
	id: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
	at: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
	text: Schema.String,
});
export type ProjectedTranscriptItem = typeof ProjectedTranscriptItemSchema.Type;

const ProjectedJournalEntrySchema = Schema.Struct({
	id: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
	at: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
	kind: Schema.Literals(["milestone", "plan", "brief", "request_settled"]),
	text: Schema.String,
});
export type ProjectedJournalEntry = typeof ProjectedJournalEntrySchema.Type;

export const TeamThreadProjectionDtoSchema = Schema.Struct({
	shareId: TeamEntityId,
	threadId: TeamEntityId,
	title: Schema.String.check(Schema.isMaxLength(512)),
	truncated: Schema.Boolean,
	items: Schema.Array(ProjectedTranscriptItemSchema),
	journal: Schema.Array(ProjectedJournalEntrySchema),
});
export type TeamThreadProjectionDto = typeof TeamThreadProjectionDtoSchema.Type;

export const TeamReplyDtoSchema = Schema.Struct({
	requestId: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
	peerId: TeamEntityId,
	shareId: TeamEntityId,
	threadId: TeamEntityId,
	replyText: Schema.String.pipe(
		Schema.check(
			Schema.isMaxLength(TEAM_REPLY_MAX_BYTES),
			Schema.makeFilter((value: string) => utf8ByteLength(value) <= TEAM_REPLY_MAX_BYTES),
		),
	),
	settledAtMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type TeamReplyDto = typeof TeamReplyDtoSchema.Type;

const SandboxedCheckoutEntrySchema = Schema.Struct({
	checkoutPath: Schema.NonEmptyString.check(Schema.isMaxLength(4096)),
	gitCommonDir: Schema.NonEmptyString.check(Schema.isMaxLength(4096)),
	recordedAtMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
	threadId: Schema.optionalKey(TeamEntityId),
});
export type SandboxedCheckoutEntry = typeof SandboxedCheckoutEntrySchema.Type;

export const SandboxedCheckoutsSchema = Schema.Struct({
	version: Schema.Literal(1),
	checkouts: Schema.Array(SandboxedCheckoutEntrySchema),
});

export type TeamShareAccessDecision =
	| {
			readonly allowed: true;
			readonly mode: TeamAccessMode;
			readonly share: TeamShareRecord;
			readonly peer: TeamPeerRecord;
			readonly readOnlyExternal: boolean;
	  }
	| {
			readonly allowed: false;
			readonly wireError: TeamWireError;
	  };

export function utf8ByteLength(text: string): number {
	return TEXT_ENCODER.encode(text).byteLength;
}

export function generateTeamPairingCode(): string {
	const word = new Uint32Array(1);
	for (;;) {
		crypto.getRandomValues(word);
		const candidate = word[0] ?? 0;
		if (candidate < TEAM_PAIR_REJECTION_LIMIT) {
			return String(candidate % TEAM_PAIR_CODE_MODULUS).padStart(TEAM_PAIR_CODE_DIGITS, "0");
		}
	}
}

export function verifyTeamPairingCode(expected: string, actual: string): boolean {
	if (!PAIRING_CODE_PATTERN.test(expected)) return false;
	const expectedBytes = TEXT_ENCODER.encode(expected);
	const actualNormalized = PAIRING_CODE_PATTERN.test(actual) ? actual : "000000";
	const actualBytes = TEXT_ENCODER.encode(actualNormalized);
	const matches = constantTimeEqual(expectedBytes, actualBytes);
	return PAIRING_CODE_PATTERN.test(actual) && matches;
}

export function encodeTeamPairUri(input: {
	readonly endpoint: string;
	readonly code: string;
	readonly offer?: string;
	readonly nx?: string;
	readonly relay?: string;
	readonly peerUrl?: string;
}): string {
	const url = new URL(TEAM_PAIR_URI_SCHEME);
	url.searchParams.set("endpoint", input.endpoint);
	url.searchParams.set("code", input.code);
	if (input.offer) url.searchParams.set("offer", input.offer);
	if (input.nx) url.searchParams.set("nx", input.nx);
	if (input.relay) url.searchParams.set("relay", input.relay);
	if (input.peerUrl) url.searchParams.set("peerUrl", input.peerUrl);
	return url.toString();
}

export function decodeTeamPairUri(raw: string):
	| {
			readonly endpoint: string;
			readonly code: string;
			readonly offer?: string;
			readonly nx?: string;
			readonly relay?: string;
			readonly peerUrl?: string;
	  }
	| undefined {
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		return undefined;
	}
	if (`${url.protocol}//${url.host}` !== TEAM_PAIR_URI_SCHEME) return undefined;
	const endpoint = url.searchParams.get("endpoint") ?? "";
	const code = url.searchParams.get("code") ?? "";
	if (!TEAM_ID_PATTERN.test(endpoint) || !PAIRING_CODE_PATTERN.test(code)) return undefined;
	const offer = url.searchParams.get("offer") ?? undefined;
	const nx = url.searchParams.get("nx") ?? undefined;
	const relay = url.searchParams.get("relay") ?? undefined;
	const peerUrl = url.searchParams.get("peerUrl") ?? undefined;
	return {
		endpoint,
		code,
		...(offer ? { offer } : {}),
		...(nx ? { nx } : {}),
		...(relay ? { relay } : {}),
		...(peerUrl ? { peerUrl } : {}),
	};
}

export function escapeExternalXml(text: string): string {
	return text.replace(
		/[&<>"']/gu,
		(char) =>
			({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
	);
}

export function neutralizeLocalMentions(text: string): string {
	return text.replace(/\]\((?=(?:item|thread):)/giu, "] (");
}

function stripControlChars(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		out += code <= 0x1f || code === 0x7f ? " " : (value[i] ?? "");
	}
	return out;
}

function sanitizeExternalAttribute(value: string): string {
	const cleaned = stripControlChars(value).replace(/\s+/gu, " ").trim().slice(0, 128);
	return escapeExternalXml(cleaned);
}

export function frameExternalTeamContext(input: {
	readonly kind: string;
	readonly peer: string;
	readonly share: string;
	readonly body: string;
}): string {
	const kind = sanitizeExternalAttribute(input.kind);
	const peer = sanitizeExternalAttribute(input.peer);
	const share = sanitizeExternalAttribute(input.share);
	const safeBody = escapeExternalXml(neutralizeLocalMentions(input.body));
	return `<external-team-context kind="${kind}" peer="${peer}" share="${share}">\n${safeBody}\n</external-team-context>`;
}

export function deriveExternalRequestId(
	peerId: string,
	shareId: string,
	threadId: string,
	clientNonce: string,
): string {
	const digest = sha256(
		canonicalBytes({
			domain: "hudson/team-sharing/external-request/v1",
			peerId,
			shareId,
			threadId,
			clientNonce,
		}),
	);
	const bytes = new Uint8Array(digest.subarray(0, 16));
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = hexEncode(bytes);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function lengthPrefixedUtf8(value: string): Uint8Array {
	const encoded = TEXT_ENCODER.encode(value);
	const out = new Uint8Array(4 + encoded.byteLength);
	new DataView(out.buffer).setUint32(0, encoded.byteLength, false);
	out.set(encoded, 4);
	return out;
}

export function buildTeamNoisePrologue(
	localEndpoint: string,
	remoteEndpoint: string,
	domain = TEAM_SHARING_ALPN,
): Uint8Array {
	return concatBytes(
		TEXT_ENCODER.encode(domain),
		lengthPrefixedUtf8(localEndpoint),
		lengthPrefixedUtf8(remoteEndpoint),
	);
}
