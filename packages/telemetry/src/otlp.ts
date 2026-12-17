import type { ThreadId } from "@hudson/protocol/ids";
import { RingQueue } from "@hudson/shared/ring";
import {
	makeTimingFromClock,
	type RetryPolicy,
	retryEffect,
	Timing,
	type TimingService,
} from "@hudson/shared/timing";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import {
	FORBIDDEN_SPAN_ATTRIBUTE_KEYS,
	publicHexId,
	sanitizeMetricRecord,
	sanitizeSpanRecord,
	type TelemetryAttributes,
	type TelemetryBatch,
	type TelemetryMetricKind,
	type TelemetryMetricRecord,
	type TelemetryScalar,
	type TelemetrySpanRecord,
} from "./observations.ts";
import { type RedactionValue, Redactor, type RedactorService } from "./redact.ts";

export const OTLP_SIGNALS = ["traces", "metrics", "logs"] as const;
type OtlpSignal = (typeof OTLP_SIGNALS)[number];

export const OTLP_QUEUE_CAPACITY = 16;
export const OTLP_DEFAULT_TIMEOUT_MS = 10_000;
const OTLP_DEFAULT_SHUTDOWN_DRAIN_MS = 250;
const OTLP_MEASUREMENT_SERIES_LIMIT = 512;
const OTLP_MEASUREMENT_FLUSH_MS = 1_000;
const GEN_AI_CONVENTION_REVISION = "e6658f14";

const OTLP_RETRY_STATUS_CODES: ReadonlySet<number> = new Set([429, 502, 503, 504]);

const OTLP_RETRY_POLICY: RetryPolicy = {
	kind: "exponential",
	initialMs: 1_000,
	factor: 2,
	capMs: 30_000,
	jitter: "full",
	maxAttempts: 4,
};

export type ContentCaptureMode = "NO_CONTENT" | "SPAN_ONLY" | "EVENT_ONLY" | "SPAN_AND_EVENT";
type ContentKind = "input" | "output" | "tool_arguments" | "tool_result";

interface OtlpEndpoint {
	readonly url: URL;
	readonly headers: Headers;
	readonly timeoutMs: number;
}

export type OtlpSettings = Partial<Record<OtlpSignal, OtlpEndpoint>>;

class OtlpExportError extends Data.TaggedError("OtlpExportError")<{
	readonly signal: OtlpSignal;
	readonly status?: number;
	readonly retryAfterMs?: number;
	readonly retryable: boolean;
	readonly message: string;
	readonly cause?: unknown;
}> {}

interface OtlpLogRecord {
	readonly traceId: string;
	readonly spanId: string;
	readonly timestampMs: number;
	readonly eventName: string;
	readonly attributes: TelemetryAttributes;
}

export interface OtlpCaptureRecord {
	readonly kind: ContentKind;
	readonly traceId: string;
	readonly spanId: string;
	readonly timestampMs: number;
	readonly data: RedactionValue;
}

interface OtlpMeasurementInput {
	readonly name: string;
	readonly kind: TelemetryMetricKind;
	readonly value: number;
	readonly unit?: string;
	readonly description?: string;
	readonly attributes: Readonly<Record<string, TelemetryScalar>>;
	readonly boundaries?: readonly number[];
	readonly traceId?: string;
	readonly spanId?: string;
}

interface OtlpSignalStats {
	readonly enabled: boolean;
	readonly enqueued: number;
	readonly sent: number;
	readonly dropped: number;
	readonly failed: number;
}

type OtlpDeliverFn = (input: string, init: RequestInit) => Promise<Response>;

interface OtlpExporterConfig {
	readonly environment?: Readonly<Record<string, string | undefined>>;
	readonly settings?: OtlpSettings;
	readonly captureMode?: ContentCaptureMode;
	readonly deliver?: OtlpDeliverFn;
	readonly random?: () => number;
	readonly seed?: number;
	readonly shutdownDrainMs?: number;
}

export interface OtlpExporterService {
	readonly hasBatches: boolean;
	readonly captureMode: ContentCaptureMode;
	readonly enabledSignals: readonly OtlpSignal[];
	readonly publishBatch: (
		batch: TelemetryBatch,
		thread?: ThreadId,
		includeMetrics?: boolean,
	) => Effect.Effect<void>;
	readonly publishCapture: (record: OtlpCaptureRecord) => Effect.Effect<void>;
	readonly publishLogs: (records: readonly OtlpLogRecord[]) => Effect.Effect<void>;
	readonly observeMeasurement: (measurement: OtlpMeasurementInput) => Effect.Effect<void>;
	readonly stats: () => Readonly<Record<OtlpSignal, OtlpSignalStats>>;
	readonly drain: () => Effect.Effect<void, OtlpExportError>;
}

function contentCapture(input: string | undefined): ContentCaptureMode {
	switch (input) {
		case "SPAN_ONLY":
		case "EVENT_ONLY":
		case "SPAN_AND_EVENT":
			return input;
		default:
			return "NO_CONTENT";
	}
}

function captures(mode: ContentCaptureMode, kind: ContentKind): boolean {
	if (mode === "SPAN_AND_EVENT") return true;
	const isSpanSide = kind === "input" || kind === "tool_arguments";
	return isSpanSide ? mode === "SPAN_ONLY" : mode === "EVENT_ONLY";
}

function contentKey(kind: ContentKind): string {
	switch (kind) {
		case "input":
			return "gen_ai.input.messages";
		case "output":
			return "gen_ai.output.messages";
		case "tool_arguments":
			return "gen_ai.tool.call.arguments";
		case "tool_result":
			return "gen_ai.tool.call.result";
	}
}

function parseOtlpHeaders(input: string | undefined): Headers {
	const result = new Headers();
	for (const row of input?.split(",") ?? []) {
		const index = row.indexOf("=");
		if (index < 1) continue;
		try {
			const name = row.slice(0, index).trim();
			const value = decodeURIComponent(row.slice(index + 1).trim());
			if (name.length > 0) result.set(name, value);
		} catch {}
	}
	result.set("content-type", "application/json");
	return result;
}

function otlpSettings(environment: Readonly<Record<string, string | undefined>>): OtlpSettings {
	const result: Partial<Record<OtlpSignal, OtlpEndpoint>> = {};
	for (const signal of OTLP_SIGNALS) {
		const prefix = `OTEL_EXPORTER_OTLP_${signal.toUpperCase()}`;
		const specific = environment[`${prefix}_ENDPOINT`];
		const endpoint = specific ?? environment.OTEL_EXPORTER_OTLP_ENDPOINT;
		const protocol = environment[`${prefix}_PROTOCOL`] ?? environment.OTEL_EXPORTER_OTLP_PROTOCOL;
		if (!endpoint || (protocol !== undefined && protocol !== "http/json")) continue;
		let parsed: URL;
		try {
			parsed = new URL(endpoint);
		} catch {
			continue;
		}
		if (
			(parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
			parsed.username ||
			parsed.password
		) {
			continue;
		}
		if (!specific) {
			parsed.pathname = `${parsed.pathname.replace(/\/+$/u, "")}/v1/${signal}`;
		}
		const timeout = Number(
			environment[`${prefix}_TIMEOUT`] ?? environment.OTEL_EXPORTER_OTLP_TIMEOUT,
		);
		result[signal] = {
			url: parsed,
			headers: parseOtlpHeaders(
				environment[`${prefix}_HEADERS`] ?? environment.OTEL_EXPORTER_OTLP_HEADERS,
			),
			timeoutMs:
				Number.isInteger(timeout) && timeout > 0 && timeout <= 2 ** 31 - 1
					? timeout
					: OTLP_DEFAULT_TIMEOUT_MS,
		};
	}
	return result;
}

function epochNanos(milliseconds: number): string {
	if (!Number.isFinite(milliseconds) || milliseconds < 0) return "0";
	const micros = Math.round(milliseconds * 1_000);
	if (!Number.isSafeInteger(micros) || micros < 0) return "0";
	return (BigInt(micros) * 1_000n).toString();
}

function microsToNanos(micros: number): string {
	if (!Number.isFinite(micros) || micros < 0) return "0";
	const rounded = Math.round(micros);
	if (!Number.isSafeInteger(rounded) || rounded < 0) return "0";
	return (BigInt(rounded) * 1_000n).toString();
}

type WireAttrValue = TelemetryScalar | readonly TelemetryScalar[];

function encodeAnyValue(input: WireAttrValue): Record<string, unknown> {
	if (typeof input === "string") return { stringValue: input };
	if (typeof input === "boolean") return { boolValue: input };
	if (typeof input === "number") {
		return Number.isSafeInteger(input) ? { intValue: String(input) } : { doubleValue: input };
	}
	return { arrayValue: { values: input.map(encodeAnyValue) } };
}

function keyValues(
	attributes: Readonly<Record<string, WireAttrValue | undefined>>,
): readonly { readonly key: string; readonly value: Record<string, unknown> }[] {
	const out: { readonly key: string; readonly value: Record<string, unknown> }[] = [];
	for (const [key, input] of Object.entries(attributes)) {
		if (input === undefined) continue;
		out.push({ key, value: encodeAnyValue(input) });
	}
	return out;
}

const RESOURCE = { attributes: keyValues({ "service.name": "hudson" }) };
const SCOPE_META = { name: "hudson.telemetry", version: GEN_AI_CONVENTION_REVISION };

function otlpSpanKind(kind: TelemetrySpanRecord["kind"]): number {
	switch (kind) {
		case "internal":
			return 1;
		case "server":
			return 2;
		case "client":
			return 3;
		case "producer":
			return 4;
		case "consumer":
			return 5;
	}
}

function inferenceAttributes(
	attributes: TelemetryAttributes,
	firstChunkMs: number | undefined,
): Readonly<Record<string, WireAttrValue | undefined>> {
	const input = attributes["usage.input"];
	const read = attributes["usage.cache_read"];
	const write = attributes["usage.cache_write"];
	return {
		"gen_ai.operation.name": "chat",
		"gen_ai.provider.name": attributes.provider === "openai-codex" ? "openai" : attributes.provider,
		"gen_ai.request.model": attributes.model,
		"gen_ai.request.reasoning.level": attributes.reasoning,
		"gen_ai.response.id": attributes["response.id"],
		"gen_ai.response.finish_reasons":
			typeof attributes.stop === "string" ? [attributes.stop] : undefined,
		"gen_ai.response.time_to_first_chunk":
			firstChunkMs === undefined ? undefined : firstChunkMs / 1_000,
		"gen_ai.usage.input_tokens":
			typeof input === "number"
				? input + (typeof read === "number" ? read : 0) + (typeof write === "number" ? write : 0)
				: undefined,
		"gen_ai.usage.cache_read.input_tokens": read,
		"gen_ai.usage.cache_write.input_tokens": write,
		"gen_ai.usage.output_tokens": attributes["usage.output"],
		"openai.api.type":
			typeof attributes.api === "string" && attributes.api.endsWith("responses")
				? "responses"
				: undefined,
	};
}

function translateSpan(span: TelemetrySpanRecord): {
	readonly name: string;
	readonly kind: number;
	readonly attributes: Readonly<Record<string, WireAttrValue | undefined>>;
} {
	const attrs = span.attributes;
	const role = attrs["hudson.role"] ?? attrs.role;
	const thread = attrs["hudson.thread.id"];
	const tool = attrs["tool.name"];

	if (span.name === "hudson.inference.request" || span.name === "hudson.inference.poll") {
		const firstChunk = span.events.find(
			(event) => event.name === "hudson.inference.first_chunk",
		)?.timeMs;
		return {
			name: typeof attrs.model === "string" ? `chat ${attrs.model}` : "chat",
			kind: 3,
			attributes: {
				...attrs,
				...inferenceAttributes(attrs, firstChunk),
			},
		};
	}

	if (span.name === "hudson.run") {
		return {
			name: typeof role === "string" ? `invoke_agent ${role}` : "invoke_agent",
			kind: 1,
			attributes: {
				...attrs,
				"gen_ai.operation.name": "invoke_agent",
				"gen_ai.agent.name": role,
				"gen_ai.conversation.id": thread,
			},
		};
	}

	if (
		span.name === "hudson.turn.phase" &&
		attrs["task.name"] === "hudson.tool" &&
		typeof tool === "string"
	) {
		return {
			name: `execute_tool ${tool}`,
			kind: 1,
			attributes: {
				...attrs,
				"gen_ai.operation.name": "execute_tool",
				"gen_ai.tool.name": tool,
				"gen_ai.tool.type": "function",
				"gen_ai.tool.call.id": attrs["tool.call_id"],
				"gen_ai.conversation.id": thread,
			},
		};
	}

	return { name: span.name, kind: otlpSpanKind(span.kind), attributes: attrs };
}

const GATED_CONTENT_ATTR_KEYS: Readonly<Record<string, ContentKind>> = {
	"gen_ai.input.messages": "input",
	"gen_ai.prompt": "input",
	"gen_ai.output.messages": "output",
	"gen_ai.completion": "output",
	"gen_ai.tool.call.arguments": "tool_arguments",
	"gen_ai.tool.call.result": "tool_result",
};

const GATED_CONTENT_EVENT_NAMES: Readonly<Record<string, ContentKind>> = {
	"gen_ai.input": "input",
	"gen_ai.output": "output",
	"gen_ai.tool_arguments": "tool_arguments",
	"gen_ai.tool_result": "tool_result",
	"gen_ai.content.prompt": "input",
	"gen_ai.content.completion": "output",
	"gen_ai.system_instructions": "input",
	"gen_ai.user.message": "input",
	"gen_ai.assistant.message": "output",
	"gen_ai.tool.message": "tool_result",
};

function isAttributePermitted(key: string, captureMode: ContentCaptureMode): boolean {
	const lowerKey = key.toLowerCase();
	const gatedKind = GATED_CONTENT_ATTR_KEYS[lowerKey];
	if (gatedKind !== undefined) {
		return captures(captureMode, gatedKind);
	}
	return !FORBIDDEN_SPAN_ATTRIBUTE_KEYS.has(lowerKey);
}

function scrubWireAttributes(
	attrs: Readonly<Record<string, WireAttrValue | undefined>>,
	redactor: Pick<RedactorService, "diagnostic">,
	captureMode?: ContentCaptureMode,
): Readonly<Record<string, WireAttrValue | undefined>> {
	const out: Record<string, WireAttrValue | undefined> = {};
	for (const [k, v] of Object.entries(attrs)) {
		if (v === undefined) continue;
		if (captureMode !== undefined && !isAttributePermitted(k, captureMode)) {
			continue;
		}
		const maskedObj = redactor.diagnostic({ [k]: v as RedactionValue });
		if (maskedObj !== null && typeof maskedObj === "object" && !Array.isArray(maskedObj)) {
			for (const [cleanKey, cleanVal] of Object.entries(maskedObj)) {
				if (
					typeof cleanVal === "string" ||
					typeof cleanVal === "number" ||
					typeof cleanVal === "boolean"
				) {
					out[cleanKey] = cleanVal;
				} else if (Array.isArray(cleanVal)) {
					out[cleanKey] = cleanVal.filter(
						(item): item is TelemetryScalar =>
							typeof item === "string" || typeof item === "number" || typeof item === "boolean",
					);
				}
			}
		}
	}
	return out;
}

function tracesPayload(
	spans: readonly TelemetrySpanRecord[],
	redactor: Pick<RedactorService, "diagnostic">,
): Record<string, unknown> {
	const validSpans = spans.filter(
		(span) =>
			Number.isFinite(span.startedUs) &&
			Number.isFinite(span.endedUs) &&
			span.startedUs >= 0 &&
			span.endedUs >= 0,
	);
	return {
		resourceSpans: [
			{
				resource: RESOURCE,
				scopeSpans: [
					{
						scope: SCOPE_META,
						spans: validSpans.map((span) => {
							const translated = translateSpan(span);
							return {
								traceId: publicHexId(span.traceId, 32, redactor),
								spanId: publicHexId(span.id, 16, redactor),
								...(span.parentId
									? { parentSpanId: publicHexId(span.parentId, 16, redactor) }
									: {}),
								name: redactor.diagnostic(translated.name),
								kind: translated.kind,
								startTimeUnixNano: microsToNanos(span.startedUs),
								endTimeUnixNano: microsToNanos(span.endedUs),
								attributes: keyValues(scrubWireAttributes(translated.attributes, redactor)),
								events: span.events.map((event) => ({
									name: redactor.diagnostic(event.name),
									timeUnixNano: epochNanos(span.startedMs + event.timeMs),
									attributes: keyValues(scrubWireAttributes(event.attributes, redactor)),
								})),
								links: span.links.map((link) => ({
									traceId: publicHexId(link.traceId, 32, redactor),
									spanId: publicHexId(link.spanId, 16, redactor),
									attributes: keyValues(scrubWireAttributes(link.attributes, redactor)),
								})),
								status: { code: span.status === "error" ? 2 : 1 },
							};
						}),
					},
				],
			},
		],
	};
}

function metricEnvelope(metrics: readonly Record<string, unknown>[]): Record<string, unknown> {
	return {
		resourceMetrics: [{ resource: RESOURCE, scopeMetrics: [{ scope: SCOPE_META, metrics }] }],
	};
}

function metricsPayload(
	metrics: readonly TelemetryMetricRecord[],
	endedMs: number,
	redactor: Pick<RedactorService, "diagnostic">,
): Record<string, unknown> {
	const safeEndedMs = Number.isFinite(endedMs) && endedMs >= 0 ? endedMs : 0;
	const validMetrics = metrics.filter(
		(metric) =>
			Number.isFinite(metric.intervalMs) &&
			metric.intervalMs >= 0 &&
			Number.isFinite(metric.sum) &&
			Number.isFinite(metric.min) &&
			Number.isFinite(metric.max),
	);
	return metricEnvelope(
		validMetrics.map((metric) => {
			const dimensions = {
				attributes: keyValues(scrubWireAttributes(metric.attributes, redactor)),
				startTimeUnixNano: epochNanos(metric.intervalMs),
				timeUnixNano: epochNanos(Math.max(metric.intervalMs, safeEndedMs)),
			};
			return {
				name: redactor.diagnostic(metric.name),
				...(metric.unit !== undefined ? { unit: metric.unit } : {}),
				...(metric.kind === "histogram"
					? {
							histogram: {
								aggregationTemporality: 1,
								dataPoints: [
									{
										...dimensions,
										count: String(metric.count),
										sum: metric.sum,
										min: metric.min,
										max: metric.max,
										bucketCounts: [String(metric.count)],
									},
								],
							},
						}
					: metric.kind === "gauge"
						? {
								gauge: {
									dataPoints: [{ ...dimensions, asDouble: metric.sum / Math.max(1, metric.count) }],
								},
							}
						: {
								sum: {
									aggregationTemporality: 1,
									isMonotonic: true,
									dataPoints: [{ ...dimensions, asDouble: metric.sum }],
								},
							}),
			};
		}),
	);
}

function filterPermittedLogRecords(
	records: readonly OtlpLogRecord[],
	captureMode: ContentCaptureMode,
): readonly OtlpLogRecord[] {
	const out: OtlpLogRecord[] = [];
	for (const record of records) {
		if (!Number.isFinite(record.timestampMs) || record.timestampMs < 0) continue;
		const eventKind = GATED_CONTENT_EVENT_NAMES[record.eventName.toLowerCase()];
		if (eventKind !== undefined && !captures(captureMode, eventKind)) {
			continue;
		}
		const attrs: Record<string, TelemetryScalar> = {};
		for (const [k, v] of Object.entries(record.attributes)) {
			if (!isAttributePermitted(k, captureMode)) {
				continue;
			}
			attrs[k] = v;
		}
		out.push({ ...record, attributes: attrs });
	}
	return out;
}

function logsPayload(
	records: readonly OtlpLogRecord[],
	redactor: Pick<RedactorService, "diagnostic">,
	captureMode?: ContentCaptureMode,
): Record<string, unknown> {
	const filtered =
		captureMode !== undefined
			? filterPermittedLogRecords(records, captureMode)
			: records.filter((r) => Number.isFinite(r.timestampMs) && r.timestampMs >= 0);
	return {
		resourceLogs: [
			{
				resource: RESOURCE,
				scopeLogs: [
					{
						scope: SCOPE_META,
						logRecords: filtered.map((record) => ({
							traceId: publicHexId(record.traceId, 32, redactor),
							spanId: publicHexId(record.spanId, 16, redactor),
							timeUnixNano: epochNanos(record.timestampMs),
							eventName: redactor.diagnostic(record.eventName),
							attributes: keyValues(scrubWireAttributes(record.attributes, redactor, captureMode)),
						})),
					},
				],
			},
		],
	};
}

function parseRetryAfterMs(header: string | null, nowMs: number): number | undefined {
	if (header === null) return undefined;
	const trimmed = header.trim();
	if (trimmed.length === 0) return undefined;
	const seconds = Number(trimmed);
	if (Number.isFinite(seconds)) {
		return Math.min(OTLP_RETRY_POLICY.capMs, Math.max(0, Math.round(seconds * 1_000)));
	}
	const parsedDate = Date.parse(trimmed);
	if (Number.isFinite(parsedDate)) {
		return Math.min(OTLP_RETRY_POLICY.capMs, Math.max(0, parsedDate - nowMs));
	}
	return undefined;
}

function isRedirectError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	if (/redirect/iu.test(error.message)) return true;
	const cause = (error as { readonly cause?: unknown }).cause;
	if (cause instanceof Error && /redirect/iu.test(cause.message)) return true;
	const code = (error as { readonly code?: unknown }).code;
	return typeof code === "string" && /redirect/iu.test(code);
}

interface SignalChannel {
	readonly signal: OtlpSignal;
	readonly publish: (payload: Record<string, unknown>) => boolean;
	readonly stats: () => OtlpSignalStats;
	readonly drain: () => Effect.Effect<void, OtlpExportError>;
	readonly shutdown: (drainMs: number) => Effect.Effect<void>;
}

function makeSignalChannel(
	signal: OtlpSignal,
	endpoint: OtlpEndpoint,
	timing: TimingService,
	deliver: OtlpDeliverFn,
	retryOptions: { readonly random?: () => number; readonly seed?: number },
): Effect.Effect<SignalChannel> {
	return Effect.gen(function* () {
		const pending = new RingQueue<string>(OTLP_QUEUE_CAPACITY, OTLP_QUEUE_CAPACITY);
		let enqueued = 0;
		let sent = 0;
		let dropped = 0;
		let failed = 0;
		let inFlight = 0;
		let closing = false;
		let wakeSignal: Deferred.Deferred<void> = Deferred.makeUnsafe<void>();
		let idleSignal: Deferred.Deferred<void> = Deferred.makeUnsafe<void>();
		Deferred.doneUnsafe(idleSignal, Effect.void);

		function signalWake(): void {
			Deferred.doneUnsafe(wakeSignal, Effect.void);
		}

		function resetWake(): Deferred.Deferred<void> {
			if (Deferred.isDoneUnsafe(wakeSignal)) {
				wakeSignal = Deferred.makeUnsafe<void>();
			}
			return wakeSignal;
		}

		function markBusy(): void {
			if (Deferred.isDoneUnsafe(idleSignal)) {
				idleSignal = Deferred.makeUnsafe<void>();
			}
		}

		function markIdleIfEmpty(): void {
			if (pending.empty && inFlight === 0) {
				Deferred.doneUnsafe(idleSignal, Effect.void);
			}
		}

		const sendPayload = (body: string): Effect.Effect<void> => {
			const sendAttempt = (): Effect.Effect<void, OtlpExportError> =>
				Effect.tryPromise({
					try: async (requestSignal) => {
						const response = await deliver(endpoint.url.toString(), {
							method: "POST",
							headers: endpoint.headers,
							body,
							redirect: "error",
							signal: requestSignal,
						});
						if (
							response.type === "opaqueredirect" ||
							(response.status >= 300 && response.status < 400)
						) {
							await response.body?.cancel();
							throw new OtlpExportError({
								signal,
								status: response.status || 302,
								retryable: false,
								message: `OTLP collector redirect rejected (${response.status || "opaqueredirect"})`,
							});
						}
						const retryAfterMs = parseRetryAfterMs(
							response.headers.get("retry-after"),
							timing.wallMs(),
						);
						await response.body?.cancel();
						if (!response.ok) {
							throw new OtlpExportError({
								signal,
								status: response.status,
								...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
								retryable: OTLP_RETRY_STATUS_CODES.has(response.status),
								message: `OTLP collector rejected ${signal} export with HTTP ${response.status}`,
							});
						}
					},
					catch: (error) => {
						if (error instanceof OtlpExportError) return error;
						if (isRedirectError(error)) {
							return new OtlpExportError({
								signal,
								retryable: false,
								message: error instanceof Error ? error.message : String(error),
								cause: error,
							});
						}
						return new OtlpExportError({
							signal,
							retryable: true,
							message: error instanceof Error ? error.message : String(error),
							cause: error,
						});
					},
				}).pipe(
					Effect.timeoutOrElse({
						duration: Duration.millis(endpoint.timeoutMs),
						orElse: () =>
							Effect.fail(
								new OtlpExportError({
									signal,
									retryable: true,
									message: `OTLP ${signal} export timed out after ${endpoint.timeoutMs}ms`,
								}),
							),
					}),
				);

			return retryEffect(() => sendAttempt(), OTLP_RETRY_POLICY, {
				...(retryOptions.random ? { random: retryOptions.random } : {}),
				...(retryOptions.seed !== undefined ? { seed: retryOptions.seed } : {}),
				onError: (error) => {
					// invariant(01-effect-v4-core-layers-protocol-store §ObservabilityLive): retry OTLP HTTP responses strictly on 429/502/503/504 honoring Retry-After; never retry redirects
					if (error.status !== undefined) {
						if (!OTLP_RETRY_STATUS_CODES.has(error.status)) return false;
						return error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {};
					}
					return error.retryable ? {} : false;
				},
			}).pipe(
				Effect.provideService(Timing, timing),
				Effect.match({
					onSuccess: () => {
						sent += 1;
					},
					onFailure: () => {
						failed += 1;
					},
				}),
			);
		};

		const consumerLoop: Effect.Effect<void> = Effect.gen(function* () {
			for (;;) {
				const body = pending.shift();
				if (body === undefined) {
					markIdleIfEmpty();
					if (closing) return;
					yield* Deferred.await(resetWake());
					continue;
				}
				inFlight = 1;
				yield* sendPayload(body).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							inFlight = 0;
							markIdleIfEmpty();
						}),
					),
				);
			}
		});

		const consumerFiber = yield* Effect.forkDetach(consumerLoop, { startImmediately: true });

		const drainChannel = (): Effect.Effect<void, OtlpExportError> =>
			Effect.suspend(() =>
				pending.empty && inFlight === 0 ? Effect.void : Deferred.await(idleSignal),
			);

		return {
			signal,
			publish(payload) {
				if (closing) return false;
				// invariant(01-effect-v4-core-layers-protocol-store §ObservabilityLive): enforce strict 16-payload total cap including in-flight item
				if (pending.size + inFlight >= OTLP_QUEUE_CAPACITY) {
					dropped += 1;
					return false;
				}
				const serialized = JSON.stringify(payload);
				if (!pending.push(serialized)) {
					dropped += 1;
					return false;
				}
				enqueued += 1;
				markBusy();
				signalWake();
				return true;
			},
			stats: () => ({ enabled: true, enqueued, sent, dropped, failed }),
			drain: drainChannel,
			shutdown: (drainMs) =>
				Effect.uninterruptible(
					Effect.gen(function* () {
						closing = true;
						signalWake();
						if (drainMs > 0 && (!pending.empty || inFlight > 0)) {
							yield* Effect.raceFirst(Deferred.await(idleSignal), timing.sleep(drainMs));
						}
						const sentBeforeAbort = sent;
						const failedBeforeAbort = failed;
						const inFlightBeforeAbort = inFlight;
						const queuedDiscarded = pending.size;
						pending.clear();
						yield* Fiber.interrupt(consumerFiber);
						dropped += queuedDiscarded;
						if (
							inFlightBeforeAbort > 0 &&
							sent === sentBeforeAbort &&
							failed === failedBeforeAbort
						) {
							dropped += inFlightBeforeAbort;
						}
						inFlight = 0;
						Deferred.doneUnsafe(idleSignal, Effect.void);
					}),
				),
		};
	});
}

interface MeasurementExemplar {
	readonly traceId: string;
	readonly spanId: string;
	readonly timeUnixNano: string;
	readonly asDouble: number;
}

interface AggregatedSeries {
	readonly name: string;
	readonly kind: TelemetryMetricKind;
	readonly unit?: string;
	readonly description?: string;
	readonly attributes: TelemetryAttributes;
	readonly bounds: readonly number[];
	readonly buckets: number[];
	count: number;
	sum: number;
	min: number;
	max: number;
	exemplar?: MeasurementExemplar;
}

export function makeOtlpExporter(
	config: OtlpExporterConfig = {},
): Effect.Effect<OtlpExporterService, never, Scope.Scope | Redactor> {
	return Effect.gen(function* () {
		const redactor = yield* Redactor;
		const scope = yield* Scope.Scope;
		const clock = yield* Clock.Clock;
		const timingOpt = yield* Effect.serviceOption(Timing);
		const timing = Option.isSome(timingOpt) ? timingOpt.value : makeTimingFromClock(clock);

		const env = config.environment ?? {};
		const resolvedSettings = config.settings ?? otlpSettings(env);
		const deliver: OtlpDeliverFn =
			config.deliver ?? ((input, init) => globalThis.fetch(input, init));
		const retryOpts = {
			...(config.random ? { random: config.random } : {}),
			...(config.seed !== undefined ? { seed: config.seed } : {}),
		};

		const channels: Partial<Record<OtlpSignal, SignalChannel>> = {};
		const enabledSignals: OtlpSignal[] = [];
		for (const sig of OTLP_SIGNALS) {
			const endpoint = resolvedSettings[sig];
			if (!endpoint) continue;
			channels[sig] = yield* makeSignalChannel(sig, endpoint, timing, deliver, retryOpts);
			enabledSignals.push(sig);
		}
		const shutdownDrainMs = Math.max(0, config.shutdownDrainMs ?? OTLP_DEFAULT_SHUTDOWN_DRAIN_MS);

		const captureMode: ContentCaptureMode = channels.logs
			? (config.captureMode ?? contentCapture(env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT))
			: "NO_CONTENT";

		const series = new Map<string, AggregatedSeries>();
		let windowStartedAt = 0;
		let measurementTimer: Fiber.Fiber<void, never> | undefined;

		const flushMeasurements: Effect.Effect<void> = Effect.sync(() => {
			measurementTimer = undefined;
			const metricsChannel = channels.metrics;
			if (!metricsChannel || series.size === 0) {
				series.clear();
				return;
			}
			const startTimeUnixNano = epochNanos(windowStartedAt);
			const timeUnixNano = epochNanos(Math.max(windowStartedAt, timing.wallMs()));
			const grouped = new Map<
				string,
				{ readonly metadata: AggregatedSeries; readonly points: Record<string, unknown>[] }
			>();
			for (const row of series.values()) {
				const key = JSON.stringify([row.name, row.kind, row.unit ?? null]);
				let bucket = grouped.get(key);
				if (!bucket) {
					bucket = { metadata: row, points: [] };
					grouped.set(key, bucket);
				}
				const common: Record<string, unknown> = {
					attributes: keyValues(scrubWireAttributes(row.attributes, redactor)),
					startTimeUnixNano,
					timeUnixNano,
					...(row.exemplar ? { exemplars: [row.exemplar] } : {}),
				};
				if (row.kind === "histogram") {
					bucket.points.push({
						...common,
						count: String(row.count),
						sum: row.sum,
						min: row.min,
						max: row.max,
						explicitBounds: row.bounds,
						bucketCounts: row.buckets.map(String),
					});
				} else if (row.kind === "gauge") {
					bucket.points.push({
						...common,
						asDouble: row.sum / Math.max(1, row.count),
					});
				} else {
					bucket.points.push({ ...common, asDouble: row.sum });
				}
			}
			series.clear();
			const wireMetrics = Array.from(grouped.values()).map(({ metadata, points }) => ({
				name: redactor.diagnostic(metadata.name),
				...(metadata.unit !== undefined ? { unit: metadata.unit } : {}),
				...(metadata.description !== undefined ? { description: metadata.description } : {}),
				...(metadata.kind === "histogram"
					? { histogram: { aggregationTemporality: 1, dataPoints: points } }
					: metadata.kind === "gauge"
						? { gauge: { dataPoints: points } }
						: {
								sum: {
									aggregationTemporality: 1,
									isMonotonic: true,
									dataPoints: points,
								},
							}),
			}));
			if (wireMetrics.length > 0) {
				metricsChannel.publish(metricEnvelope(wireMetrics));
			}
		});

		yield* Scope.addFinalizer(
			scope,
			Effect.uninterruptible(
				Effect.gen(function* () {
					const active = measurementTimer;
					measurementTimer = undefined;
					if (active) yield* Fiber.interrupt(active);
					yield* flushMeasurements;
					const activeChannels = enabledSignals
						.map((sig) => channels[sig])
						.filter((ch): ch is SignalChannel => ch !== undefined);
					if (activeChannels.length > 0) {
						yield* Effect.all(
							activeChannels.map((ch) => ch.shutdown(shutdownDrainMs)),
							{ concurrency: "unbounded" },
						);
					}
					series.clear();
				}),
			),
		);

		const disabledStats: OtlpSignalStats = {
			enabled: false,
			enqueued: 0,
			sent: 0,
			dropped: 0,
			failed: 0,
		};

		const service: OtlpExporterService = {
			hasBatches: Boolean(channels.traces || channels.metrics),
			captureMode,
			enabledSignals,
			publishBatch: (batch, thread, includeMetrics = true) =>
				Effect.sync(() => {
					const tracesChannel = channels.traces;
					if (tracesChannel && batch.spans.length > 0) {
						const safeSpans = batch.spans.flatMap((span) => {
							const clean = sanitizeSpanRecord(span, thread, redactor);
							return clean ? [clean] : [];
						});
						if (safeSpans.length > 0) {
							tracesChannel.publish(tracesPayload(safeSpans, redactor));
						}
					}
					const metricsChannel = channels.metrics;
					if (metricsChannel && includeMetrics && batch.metrics.length > 0) {
						const safeMetrics = batch.metrics.flatMap((metric) => {
							const clean = sanitizeMetricRecord(metric, redactor);
							return clean ? [clean] : [];
						});
						if (safeMetrics.length > 0) {
							metricsChannel.publish(metricsPayload(safeMetrics, timing.wallMs(), redactor));
						}
					}
				}),
			publishCapture: (record) =>
				Effect.sync(() => {
					const logsChannel = channels.logs;
					if (!logsChannel || !captures(captureMode, record.kind)) return;
					if (!Number.isFinite(record.timestampMs) || record.timestampMs < 0) return;
					const scrubbed = redactor.diagnostic(record.data);
					logsChannel.publish(
						logsPayload(
							[
								{
									traceId: record.traceId,
									spanId: record.spanId,
									timestampMs: record.timestampMs,
									eventName: `gen_ai.${record.kind}`,
									attributes: { [contentKey(record.kind)]: JSON.stringify(scrubbed) },
								},
							],
							redactor,
							captureMode,
						),
					);
				}),
			publishLogs: (records) =>
				Effect.sync(() => {
					const logsChannel = channels.logs;
					if (!logsChannel || records.length === 0) return;
					const permitted = filterPermittedLogRecords(records, captureMode);
					if (permitted.length === 0) return;
					logsChannel.publish(logsPayload(permitted, redactor, captureMode));
				}),
			observeMeasurement: (measurement) =>
				Effect.gen(function* () {
					if (!channels.metrics) return;
					const at = timing.wallMs();
					const safe = sanitizeMetricRecord(
						{
							intervalMs: at,
							name: measurement.name,
							kind: measurement.kind,
							...(measurement.unit !== undefined ? { unit: measurement.unit } : {}),
							attributes: measurement.attributes,
							count: 1,
							sum: measurement.value,
							min: measurement.value,
							max: measurement.value,
						},
						redactor,
					);
					if (!safe || (safe.kind === "counter" && safe.sum < 0)) return;
					const key = JSON.stringify([safe.name, safe.unit ?? null, safe.attributes]);
					let row = series.get(key);
					if (!row) {
						if (series.size >= OTLP_MEASUREMENT_SERIES_LIMIT) return;
						const bounds = (measurement.boundaries ?? []).filter(
							(value, index, prior) =>
								Number.isFinite(value) &&
								(index === 0 || value > (prior[index - 1] ?? Number.NEGATIVE_INFINITY)),
						);
						row = {
							name: safe.name,
							kind: safe.kind,
							...(safe.unit !== undefined ? { unit: safe.unit } : {}),
							...(measurement.description !== undefined
								? { description: redactor.diagnostic(measurement.description) }
								: {}),
							attributes: safe.attributes,
							bounds,
							buckets: new Array<number>(bounds.length + 1).fill(0),
							count: 0,
							sum: 0,
							min: safe.min,
							max: safe.max,
						};
						series.set(key, row);
					}
					const selected = row.bounds.findIndex((bound) => safe.sum <= bound);
					const bucketIdx = selected < 0 ? row.bounds.length : selected;
					row.buckets[bucketIdx] = (row.buckets[bucketIdx] ?? 0) + 1;
					row.count += 1;
					row.sum += safe.sum;
					row.min = Math.min(row.min, safe.min);
					row.max = Math.max(row.max, safe.max);
					if (measurement.traceId && measurement.spanId) {
						row.exemplar = {
							traceId: publicHexId(measurement.traceId, 32, redactor),
							spanId: publicHexId(measurement.spanId, 16, redactor),
							timeUnixNano: epochNanos(at),
							asDouble: safe.sum,
						};
					}
					if (measurementTimer === undefined) {
						windowStartedAt = at;
						measurementTimer = yield* timing.sleep(OTLP_MEASUREMENT_FLUSH_MS).pipe(
							Effect.flatMap(() => flushMeasurements),
							Effect.forkDetach({ startImmediately: true }),
						);
					}
				}),
			stats: () => ({
				traces: channels.traces?.stats() ?? disabledStats,
				metrics: channels.metrics?.stats() ?? disabledStats,
				logs: channels.logs?.stats() ?? disabledStats,
			}),
			drain: () =>
				Effect.gen(function* () {
					if (measurementTimer !== undefined) {
						yield* Fiber.interrupt(measurementTimer);
						measurementTimer = undefined;
					}
					yield* flushMeasurements;
					for (const sig of enabledSignals) {
						const ch = channels[sig];
						if (ch) yield* ch.drain();
					}
				}),
		};

		return service;
	});
}
