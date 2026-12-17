import { decompressBytes } from "@hudson/protocol/compress";
import {
	type CryptoBytes,
	constantTimeEqual,
	hexEncode,
	randomBytes,
	toOwnedBytes,
} from "@hudson/protocol/crypto";
import * as Effect from "effect/Effect";
import type { Severity } from "../wire.ts";
import {
	encodeBase64,
	malformedError,
	payloadTooLargeError,
	protoUtf8Decoder,
	utf8Decoder,
	utf8Encoder,
} from "./core.ts";
import { noHandshake, sliceCodeUnitsWellFormed, urgencyFor } from "./helpers.ts";
import { logTemplate, logTemplateHash } from "./log-template.ts";
import type { IngressRequest, SourceEvent, SourceModule, VerifiedSource } from "./types.ts";

type ProtoPrimitive =
	| "text"
	| "integer"
	| "long"
	| "fixed64"
	| "double"
	| "boolean"
	| "base64"
	| "hex";

type ProtoField = readonly [string, ProtoPrimitive | (() => ProtoLayout), "many"?];

type ProtoLayout = Readonly<Record<number, ProtoField>>;

type OtlpSignalKind = "logs" | "traces";

const OTLP_RECORD_BYTES = Symbol("OTLP record bytes");

type TelemetryObject = Record<string, unknown> & {
	[OTLP_RECORD_BYTES]?: CryptoBytes;
};

const protoAnyValue: ProtoLayout = {
	10: ["stringValue", "text"],
	16: ["boolValue", "boolean"],
	24: ["intValue", "long"],
	33: ["doubleValue", "double"],
	42: ["arrayValue", () => ({ 10: ["values", () => protoAnyValue, "many"] })],
	50: ["kvlistValue", () => ({ 10: ["values", () => protoAttribute, "many"] })],
	58: ["bytesValue", "base64"],
};

const protoAttribute: ProtoLayout = { 10: ["key", "text"], 18: ["value", () => protoAnyValue] };

const protoResource: ProtoLayout = { 10: ["attributes", () => protoAttribute, "many"] };

const protoLog: ProtoLayout = {
	9: ["timeUnixNano", "fixed64"],
	16: ["severityNumber", "integer"],
	26: ["severityText", "text"],
	42: ["body", () => protoAnyValue],
	50: ["attributes", () => protoAttribute, "many"],
	74: ["traceId", "hex"],
	82: ["spanId", "hex"],
	89: ["observedTimeUnixNano", "fixed64"],
	98: ["eventName", "text"],
};

const protoStatus: ProtoLayout = { 18: ["message", "text"], 24: ["code", "integer"] };

const protoSpan: ProtoLayout = {
	10: ["traceId", "hex"],
	18: ["spanId", "hex"],
	42: ["name", "text"],
	57: ["startTimeUnixNano", "fixed64"],
	65: ["endTimeUnixNano", "fixed64"],
	74: ["attributes", () => protoAttribute, "many"],
	122: ["status", () => protoStatus],
};

const protoLogsRoot: ProtoLayout = {
	10: [
		"resourceLogs",
		() => ({
			10: ["resource", () => protoResource],
			18: ["scopeLogs", () => ({ 18: ["logRecords", () => protoLog, "many"] }), "many"],
		}),
		"many",
	],
};

const protoTracesRoot: ProtoLayout = {
	10: [
		"resourceSpans",
		() => ({
			10: ["resource", () => protoResource],
			18: ["scopeSpans", () => ({ 18: ["spans", () => protoSpan, "many"] }), "many"],
		}),
		"many",
	],
};

class ProtobufWireReader {
	readonly #buf: Uint8Array;
	readonly #view: DataView;
	pos = 0;

	constructor(buf: Uint8Array) {
		this.#buf = buf;
		this.#view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	}

	get len(): number {
		return this.#buf.byteLength;
	}

	#varintBig(): bigint {
		let result = 0n;
		let shift = 0n;
		for (let i = 0; i < 10; i++) {
			if (this.pos >= this.#buf.byteLength) {
				throw malformedError("truncated OTLP protobuf varint");
			}
			const byte = this.#buf[this.pos++] ?? 0;
			result |= BigInt(byte & 0x7f) << shift;
			if ((byte & 0x80) === 0) return result;
			shift += 7n;
		}
		throw malformedError("overlong OTLP protobuf varint");
	}

	uint32(): number {
		return Number(this.#varintBig() & 0xffff_ffffn);
	}

	int32(): number {
		return this.uint32() | 0;
	}

	int64String(): string {
		const raw = this.#varintBig() & 0xffff_ffff_ffff_ffffn;
		const signed = raw >= 0x8000_0000_0000_0000n ? raw - 0x1_0000_0000_0000_0000n : raw;
		return signed.toString();
	}

	fixed64String(): string {
		if (this.pos + 8 > this.#buf.byteLength) {
			throw malformedError("truncated OTLP protobuf fixed64");
		}
		const value = this.#view.getBigUint64(this.pos, true);
		this.pos += 8;
		return value.toString();
	}

	double(): number {
		if (this.pos + 8 > this.#buf.byteLength) {
			throw malformedError("truncated OTLP protobuf double");
		}
		const value = this.#view.getFloat64(this.pos, true);
		this.pos += 8;
		return value;
	}

	bool(): boolean {
		return this.#varintBig() !== 0n;
	}

	bytes(): Uint8Array {
		const length = this.uint32();
		if (length < 0 || this.pos + length > this.#buf.byteLength) {
			throw malformedError("truncated OTLP protobuf bytes");
		}
		const slice = this.#buf.subarray(this.pos, this.pos + length);
		this.pos += length;
		return slice;
	}

	string(): string {
		return protoUtf8Decoder.decode(this.bytes());
	}

	skipType(wireType: number, depth = 0): void {
		if (depth > 100) {
			throw malformedError("OTLP protobuf group exceeds the decoder nesting limit");
		}
		switch (wireType) {
			case 0:
				this.#varintBig();
				return;
			case 1:
				if (this.pos + 8 > this.#buf.byteLength) {
					throw malformedError("truncated OTLP protobuf 64-bit skip");
				}
				this.pos += 8;
				return;
			case 2:
				this.bytes();
				return;
			case 3: {
				while (this.pos < this.#buf.byteLength) {
					const innerWire = this.uint32() & 7;
					if (innerWire === 4) {
						return;
					}
					this.skipType(innerWire, depth + 1);
				}
				throw malformedError("unterminated OTLP protobuf group");
			}
			case 5:
				if (this.pos + 4 > this.#buf.byteLength) {
					throw malformedError("truncated OTLP protobuf 32-bit skip");
				}
				this.pos += 4;
				return;
			default:
				throw malformedError(`unsupported OTLP protobuf wire type ${wireType}`);
		}
	}
}

function readProtoValue(reader: ProtobufWireReader, kind: ProtoPrimitive): unknown {
	switch (kind) {
		case "text":
			return reader.string();
		case "integer":
			return reader.int32();
		case "long":
			return reader.int64String();
		case "fixed64":
			return reader.fixed64String();
		case "double":
			return reader.double();
		case "boolean":
			return reader.bool();
		case "hex":
			return hexEncode(reader.bytes());
		case "base64":
			return encodeBase64(reader.bytes());
	}
}

function decodeProtoMessage(data: Uint8Array, layout: ProtoLayout, depth: number): TelemetryObject {
	if (depth > 100) throw malformedError("OTLP protobuf message exceeds the decoder nesting limit");
	const reader = new ProtobufWireReader(data);
	const output: TelemetryObject = {};
	if (layout === protoLog || layout === protoSpan) {
		output[OTLP_RECORD_BYTES] = toOwnedBytes(data);
	}
	while (reader.pos < reader.len) {
		const tag = reader.uint32();
		if (tag < 8) throw malformedError("invalid OTLP protobuf field number");
		const field = layout[tag];
		if (!field) {
			reader.skipType(tag & 7, depth + 1);
			continue;
		}
		const [name, kind, repeated] = field;
		const val =
			typeof kind === "string"
				? readProtoValue(reader, kind)
				: decodeProtoMessage(reader.bytes(), kind(), depth + 1);
		if (repeated) {
			const prior = output[name];
			if (Array.isArray(prior)) prior.push(val);
			else output[name] = [val];
		} else {
			output[name] = val;
		}
	}
	return output;
}

export function decodeOtlpProtobuf(kind: OtlpSignalKind, bytes: Uint8Array): TelemetryObject {
	return decodeProtoMessage(bytes, kind === "logs" ? protoLogsRoot : protoTracesRoot, 0);
}

function isTelemetryObject(v: unknown): v is TelemetryObject {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function otlpList(o: TelemetryObject, name: string): TelemetryObject[] {
	const value = o[name];
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) throw malformedError(`expected OTLP array ${name}`);
	return value.map((item: unknown) => {
		if (!isTelemetryObject(item)) throw malformedError(`expected OTLP message in ${name}`);
		return item;
	});
}

type OtlpValue = string | number | boolean | null | OtlpValue[] | { [key: string]: OtlpValue };

function otlpValue(raw: unknown, depth = 0): OtlpValue {
	if (depth > 100) throw malformedError("OTLP attribute exceeds the decoder nesting limit");
	if (!isTelemetryObject(raw)) return null;
	for (const key of ["stringValue", "intValue", "doubleValue", "boolValue", "bytesValue"]) {
		const v = raw[key];
		if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
	}
	if (isTelemetryObject(raw.arrayValue)) {
		return otlpList(raw.arrayValue, "values").map((item) => otlpValue(item, depth + 1));
	}
	if (isTelemetryObject(raw.kvlistValue)) {
		return Object.fromEntries(
			otlpList(raw.kvlistValue, "values").map((item) => [
				String(item.key),
				otlpValue(item.value, depth + 1),
			]),
		);
	}
	return null;
}

function otlpAttribute(record: TelemetryObject, key: string): string | undefined {
	for (const field of otlpList(record, "attributes")) {
		if (field.key === key) {
			const v = otlpValue(field.value);
			return typeof v === "string" ? v : undefined;
		}
	}
	return undefined;
}

function otlpTimestamp(raw: unknown): number | undefined {
	if (typeof raw !== "number" && typeof raw !== "string") return undefined;
	if (typeof raw === "string" && !/^\d{1,20}$/u.test(raw)) return undefined;
	if (typeof raw === "number" && (!Number.isInteger(raw) || raw <= 0)) return undefined;
	const nanos = BigInt(raw);
	return nanos > 0n && nanos <= 0xffff_ffff_ffff_ffffn ? Number(nanos / 1_000_000n) : undefined;
}

function otlpTraceHex(text: unknown, length: number): string | undefined {
	return typeof text === "string" &&
		text.length === length &&
		/^[\da-f]+$/iu.test(text) &&
		!/^0+$/u.test(text)
		? text.toLowerCase()
		: undefined;
}

const otlpSeverityBand = [
	"unspecified",
	"trace",
	"debug",
	"info",
	"warn",
	"error",
	"fatal",
] as const;

function otlpBand(number: unknown): (typeof otlpSeverityBand)[number] {
	return typeof number === "number" && Number.isInteger(number) && number >= 1 && number <= 24
		? (otlpSeverityBand[Math.ceil(number / 4)] ?? "unspecified")
		: "unspecified";
}

function otlpEndpoint(url: URL): OtlpSignalKind {
	if (url.pathname.endsWith("/v1/logs")) return "logs";
	if (url.pathname.endsWith("/v1/traces")) return "traces";
	throw malformedError("expected OTLP logs or traces endpoint");
}

function otlpReadable(v: OtlpValue): string {
	if (v === null) return "";
	return typeof v === "string" ? v : JSON.stringify(v);
}

async function decodeOtlpDocument(
	request: IngressRequest,
	kind: OtlpSignalKind,
	auth: VerifiedSource,
	signal: AbortSignal,
): Promise<TelemetryObject> {
	const encoding = request.headers.get("content-encoding")?.toLowerCase();
	const mediaType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
	let bytes = request.body;
	if (encoding === "gzip") {
		const cap = typeof auth.config.max_body === "number" ? auth.config.max_body : 4 * 1024 * 1024;
		if (bytes.byteLength === 0) {
			throw malformedError("empty gzipped OTLP export");
		}
		try {
			bytes = await Effect.runPromise(
				decompressBytes(bytes, "gzip", { maxDecodedBytes: cap, signal }),
			);
		} catch (error) {
			const tag =
				typeof error === "object" && error !== null && "_tag" in error
					? String((error as { readonly _tag: unknown })._tag)
					: "";
			if (tag === "DecodedLimitExceededError" || tag === "EncodedLimitExceededError") {
				throw payloadTooLargeError("decompressed OTLP export exceeds the hook body limit");
			}
			if (tag === "CompressionError") {
				throw malformedError("malformed gzipped OTLP export");
			}
			throw error;
		}
	} else if (encoding && encoding !== "identity") {
		throw malformedError("unsupported OTLP content encoding");
	}
	if (mediaType === "application/x-protobuf") return decodeOtlpProtobuf(kind, bytes);
	if (mediaType !== "application/json") throw malformedError("unsupported OTLP content type");
	if (bytes === request.body) return request.json();
	let json: unknown;
	try {
		json = JSON.parse(utf8Decoder.decode(bytes));
	} catch {
		throw malformedError("invalid OTLP JSON export");
	}
	if (!isTelemetryObject(json)) throw malformedError("expected OTLP export message");
	return json;
}

export const otlp = {
	provider: "otlp",
	successStatus: 200,
	handshake: noHandshake,
	async verify(request, auth, signal) {
		signal.throwIfAborted();
		const authorization = request.headers.get("authorization");
		const match = authorization?.match(/^Bearer +([^\s,]+)$/iu);
		return (
			Boolean(match?.[1]) &&
			auth.secret.length > 0 &&
			constantTimeEqual(auth.secret, utf8Encoder.encode(match?.[1] ?? ""))
		);
	},
	identity: () => null,
	async normalise(request, auth, signal) {
		const kind = otlpEndpoint(request.url);
		const logs = kind === "logs";
		const exportBody = await decodeOtlpDocument(request, kind, auth, signal);
		const nonce = hexEncode(randomBytes(16));
		const templates = new Map<string, string>();
		const output: SourceEvent[] = [];
		for (const resource of otlpList(exportBody, logs ? "resourceLogs" : "resourceSpans")) {
			const service =
				(isTelemetryObject(resource.resource) &&
					otlpAttribute(resource.resource, "service.name")) ||
				"unknown_service";
			for (const scope of otlpList(resource, logs ? "scopeLogs" : "scopeSpans")) {
				for (const row of otlpList(scope, logs ? "logRecords" : "spans")) {
					signal.throwIfAborted();
					const status = isTelemetryObject(row.status) ? row.status : {};
					if (!logs && status.code !== 2) continue;
					const number = typeof row.severityNumber === "number" ? row.severityNumber : 0;
					const level = logs ? otlpBand(number) : "error";
					const title = logs
						? otlpReadable(otlpValue(row.body)) ||
							(typeof row.eventName === "string" ? row.eventName : `${service} ${level}`)
						: typeof row.name === "string" && row.name
							? row.name
							: "(unnamed span)";
					const typed: SourceEvent["typed"] = {
						service: sliceCodeUnitsWellFormed(service, 200),
						band: level,
					};
					if (logs) {
						typed.severityNumber = number;
						const exception = otlpAttribute(row, "exception.type");
						const frame =
							otlpAttribute(row, "code.function") ?? otlpAttribute(row, "code.function.name");
						const file =
							otlpAttribute(row, "code.filepath") ?? otlpAttribute(row, "code.file.path");
						const template = logTemplate(
							exception && (frame || file)
								? [exception, frame, file].filter(Boolean).join(" ")
								: title,
						);
						let digest = templates.get(template);
						if (!digest) {
							digest = await logTemplateHash(template, signal);
							templates.set(template, digest);
						}
						typed.templateHash = digest;
					}
					const trace = otlpTraceHex(row.traceId, 32);
					const span = otlpTraceHex(row.spanId, 16);
					if (trace) typed.traceId = trace;
					if (span) typed.spanId = span;
					output.push({
						type: logs ? `log.${level}` : "span.error",
						sourceKind: "otlp",
						entity: service,
						title,
						typed,
						externalId: `${nonce}:${output.length}`,
						occurredAt: logs
							? (otlpTimestamp(row.timeUnixNano) ?? otlpTimestamp(row.observedTimeUnixNano))
							: (otlpTimestamp(row.endTimeUnixNano) ?? otlpTimestamp(row.startTimeUnixNano)),
						payload:
							row[OTLP_RECORD_BYTES] ?? toOwnedBytes(utf8Encoder.encode(JSON.stringify(row))),
					});
				}
			}
		}
		return output;
	},
	fingerprint: (event) =>
		event.type === "span.error"
			? `otel:${event.entity}:span:${event.title}`
			: `otel:${event.entity}:${event.typed.band}:${event.typed.templateHash}`,
	severity(event): Severity {
		switch (event.typed.band) {
			case "fatal":
				return 5;
			case "error":
				return 4;
			case "warn":
				return 3;
			default:
				return 1;
		}
	},
	urgency: urgencyFor,
	title: (event) => event.title ?? event.type,
	resolves: () => null,
} satisfies SourceModule;
