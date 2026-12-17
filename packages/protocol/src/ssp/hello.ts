import * as Schema from "effect/Schema";
import { constantTimeEqual } from "../crypto.ts";
import { Base64Url16, NonNegInt, PosInt } from "../fields.ts";
import { DEFAULT_MAX_HEADER_BYTES, negotiateSessionLimits, type WireLimits } from "../limits.ts";
import { stored } from "../schema.ts";
import { negotiateMinor } from "../version.ts";
import {
	SSP_MIN_MINOR,
	SSP_PROTOCOL_MAJOR,
	SSP_PROTOCOL_MINOR,
	sspClockSkewMs,
	sspCloseCodes,
	utf8Encoder,
} from "./primitives.ts";

export const SspCompressionCodec = Schema.Literals(["zstd", "deflate-raw"]);

export type SspCompressionCodec = typeof SspCompressionCodec.Type;

export const SspDeliveryClassSchema = Schema.Literals([
	"interactive",
	"relayed",
	"visible",
	"warm",
	"metered",
]);

export const SspLimitsSchema = stored({ message: PosInt, decoded: PosInt });

export type SspLimits = typeof SspLimitsSchema.Type;

export const SspHello = stored({
	t: Schema.Literal("hello"),
	protocol: Schema.Literal(SSP_PROTOCOL_MAJOR),
	minor: NonNegInt,
	role: Schema.Literals(["client", "daemon"]),
	principal: Schema.optionalKey(Schema.String),
	epoch: Schema.optionalKey(Schema.String),
	features: Schema.Array(Schema.String),
	compression: Schema.Array(Schema.String),
	calls: PosInt,
	limits: SspLimitsSchema,
	time: NonNegInt,
	browserFrameBytes: Schema.optionalKey(Schema.Literal(true)),
	auth: Schema.optionalKey(Schema.String),
});

export type SspHello = typeof SspHello.Type;

export const SspHelloAck = stored({
	t: Schema.Literal("hello.ack"),
	protocol: Schema.Literal(SSP_PROTOCOL_MAJOR),
	minor: NonNegInt,
	features: Schema.Array(Schema.String),
	compression: Schema.NullOr(SspCompressionCodec),
	calls: PosInt,
	limits: SspLimitsSchema,
	epoch: Base64Url16,
	skewMs: Schema.Int,
	warnClock: Schema.Boolean,
	tokenIssuanceAllowed: Schema.Boolean,
	browserFrameBytes: Schema.Boolean,
	daemonPrincipal: Schema.optionalKey(Schema.String),
});

export type SspHelloAck = typeof SspHelloAck.Type;

export type SspHelloCarrier =
	| { readonly kind: "unix"; readonly token: string }
	| { readonly kind: "ssh" | "hub" | "rtc" | "lan" };

export type SspHelloNegotiation =
	| { readonly ok: true; readonly ack: SspHelloAck }
	| { readonly ok: false; readonly code: number; readonly reason: string };

const epochRegex = /^[A-Za-z0-9_-]{21}[AQgw]$/u;

export const sspWireLimits = (limits: SspLimits): WireLimits => ({
	maxEncodedBytes: limits.message,
	maxDecodedBytes: limits.decoded,
	maxHeaderBytes: Math.min(DEFAULT_MAX_HEADER_BYTES, limits.message),
});

export function negotiateSspHello(
	local: SspHello,
	peer: SspHello,
	carrier: SspHelloCarrier,
): SspHelloNegotiation {
	const refuse = (code: number, reason: string): SspHelloNegotiation => ({
		ok: false,
		code,
		reason,
	});
	const versions = `SSP/${SSP_PROTOCOL_MAJOR} minors ${SSP_MIN_MINOR}–${SSP_PROTOCOL_MINOR}`;
	if (peer.protocol !== SSP_PROTOCOL_MAJOR) return refuse(sspCloseCodes.version, versions);
	if (peer.role === local.role) {
		return refuse(sspCloseCodes.protocol, "Expected the opposite session role");
	}
	const daemon = local.role === "daemon" ? local : peer;
	const minor = negotiateMinor({
		protocol: peer.protocol,
		minMinor: peer.role === "daemon" ? Math.max(0, peer.minor - 2) : 0,
		maxMinor: peer.minor,
	});
	if (minor === undefined) return refuse(sspCloseCodes.version, versions);
	if (typeof daemon.epoch !== "string" || !epochRegex.test(daemon.epoch)) {
		return refuse(sspCloseCodes.protocol, "Invalid daemon boot epoch");
	}
	if (peer.auth !== undefined && (peer.role !== "client" || carrier.kind !== "unix")) {
		return refuse(sspCloseCodes.authentication, "Authentication field is invalid on this carrier");
	}
	// @guard:local-ssp-token
	if (
		carrier.kind === "unix" &&
		peer.role === "client" &&
		(!peer.auth ||
			!constantTimeEqual(utf8Encoder.encode(peer.auth), utf8Encoder.encode(carrier.token)))
	) {
		return refuse(sspCloseCodes.authentication, "Local session authentication failed");
	}
	const featureSet = new Set(peer.features);
	const features = [...new Set(local.features)].filter((feature) => featureSet.has(feature));
	const compressions = local.compression.filter((codec) => peer.compression.includes(codec));
	const compression: SspCompressionCodec | null =
		features.includes("zstd") && compressions.includes("zstd")
			? "zstd"
			: compressions.includes("deflate-raw")
				? "deflate-raw"
				: null;
	let session: ReturnType<typeof negotiateSessionLimits>;
	try {
		session = negotiateSessionLimits(
			{ maxInFlightCalls: local.calls, wire: sspWireLimits(local.limits) },
			{ maxInFlightCalls: peer.calls, wire: sspWireLimits(peer.limits) },
		);
	} catch {
		return refuse(sspCloseCodes.protocol, "Session limits must be positive");
	}
	const calls = session.maxInFlightCalls;
	const limits = { message: session.wire.maxEncodedBytes, decoded: session.wire.maxDecodedBytes };
	const skewMs = peer.time - local.time;
	const ack: SspHelloAck = {
		t: "hello.ack",
		protocol: SSP_PROTOCOL_MAJOR,
		minor,
		features,
		compression,
		calls,
		limits,
		epoch: daemon.epoch,
		skewMs,
		warnClock: Math.abs(skewMs) > sspClockSkewMs.warn,
		tokenIssuanceAllowed: Math.abs(skewMs) <= sspClockSkewMs.blockTokenIssuance,
		browserFrameBytes: true,
		...(daemon.principal !== undefined ? { daemonPrincipal: daemon.principal } : {}),
	};
	return { ok: true, ack };
}
