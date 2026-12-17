import process from "node:process";
import { BpErrorClass } from "@hudson/protocol/bp";
import { canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, randomBytes, sha256 } from "@hudson/protocol/crypto";
import { type HostId, type ProjectId, ThreadId } from "@hudson/protocol/ids";
import { isSspMethodName } from "@hudson/protocol/ssp";
import { type SqlError, type SqlExecutor, SqlExecutorPort } from "@hudson/shared/sql";
import { Timing } from "@hudson/shared/timing";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Tracer from "effect/Tracer";
import {
	diagnosticToolName,
	type RedactionValue,
	Redactor,
	type RedactorService,
	scrubHomePaths,
} from "./redact.ts";

const TELEMETRY_SCHEMA_VERSION = 2;
const TELEMETRY_FLUSH_INTERVAL_MS = 1_000;
const TELEMETRY_METRIC_WINDOW_MS = 10_000;
const TELEMETRY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const TELEMETRY_SPAN_BUFFER_LIMIT = 10_000;
const TELEMETRY_TRACE_TAIL_LIMIT = 256;
const TELEMETRY_SPAN_EVENTS_LIMIT = 64;
const TELEMETRY_QUERY_MAX_LIMIT = 500;

const isThreadId = Schema.is(ThreadId);
const isBpErrorClass = Schema.is(BpErrorClass);

export class ObservabilityError extends Data.TaggedError("ObservabilityError")<{
	readonly code:
		| "storage_failed"
		| "storage_latched"
		| "unsupported_schema_version"
		| "invalid_query";
	readonly message: string;
	readonly cause?: unknown;
}> {}

export type TelemetryScalar = string | number | boolean;
export type TelemetryAttributes = Readonly<Record<string, TelemetryScalar>>;
type TelemetrySpanStatus = "ok" | "error";

interface TelemetrySpanEvent {
	readonly name: string;
	readonly timeMs: number;
	readonly attributes: TelemetryAttributes;
}

interface TelemetrySpanLink {
	readonly traceId: string;
	readonly spanId: string;
	readonly attributes: TelemetryAttributes;
}

export interface TelemetrySpanRecord {
	readonly id: string;
	readonly traceId: string;
	readonly parentId?: string;
	readonly name: string;
	readonly kind: Tracer.SpanKind;
	readonly startedUs: number;
	readonly endedUs: number;
	readonly startedMs: number;
	readonly endedMs: number;
	readonly attributes: TelemetryAttributes;
	readonly events: readonly TelemetrySpanEvent[];
	readonly links: readonly TelemetrySpanLink[];
	readonly status: TelemetrySpanStatus;
}

export type TelemetryMetricKind = "counter" | "histogram" | "gauge";

export interface TelemetryMetricRecord {
	readonly intervalMs: number;
	readonly name: string;
	readonly kind: TelemetryMetricKind;
	readonly unit?: string;
	readonly attributes: TelemetryAttributes;
	readonly count: number;
	readonly sum: number;
	readonly min: number;
	readonly max: number;
}

export interface TelemetryBatch {
	readonly spans: readonly TelemetrySpanRecord[];
	readonly metrics: readonly TelemetryMetricRecord[];
}

interface TelemetryScope {
	readonly thread: ThreadId;
	readonly host: HostId;
	readonly role: string;
	readonly project?: ProjectId;
}

interface TraceCarrier {
	readonly traceparent: string;
	readonly tracestate?: string;
}

interface TimelineSpan {
	readonly id: string;
	readonly traceId: string;
	readonly name: string;
	readonly kind: Tracer.SpanKind;
	readonly startedMs: number;
	readonly endedMs?: number;
	readonly attributes: TelemetryAttributes;
	readonly events: readonly TelemetrySpanEvent[];
	readonly status?: TelemetrySpanStatus;
}

interface TraceTailSnapshot {
	readonly threadId?: ThreadId;
	readonly epoch: string;
	readonly rev: number;
	readonly incomplete: number;
	readonly spans: readonly TimelineSpan[];
}

interface SpanQueryFilter {
	readonly traceId?: string;
	readonly threadId?: ThreadId;
	readonly kind?: Tracer.SpanKind;
	readonly name?: string;
	readonly fromMs?: number;
	readonly toMs?: number;
	readonly status?: TelemetrySpanStatus;
	readonly limit?: number;
}

interface TraceSummary {
	readonly traceId: string;
	readonly name: string;
	readonly startedMs: number;
	readonly endedMs: number;
	readonly spanCount: number;
	readonly status: TelemetrySpanStatus;
	readonly threadId?: ThreadId;
}

interface TraceQueryFilter {
	readonly threadId?: ThreadId;
	readonly fromMs?: number;
	readonly toMs?: number;
	readonly status?: TelemetrySpanStatus;
	readonly limit?: number;
}

type TraceLookup =
	| { readonly threadId?: ThreadId; readonly traceId: string }
	| { readonly threadId: ThreadId; readonly submissionId: number };

interface MetricQueryFilter {
	readonly name?: string;
	readonly fromMs?: number;
	readonly toMs?: number;
	readonly limit?: number;
}

interface ToolFailureQuery {
	readonly project?: ProjectId;
	readonly sinceHours?: number;
	readonly limit?: number;
	readonly offset?: number;
}

interface ToolFailureRow {
	readonly tool: string;
	readonly errorClass: string;
	readonly count: number;
}

interface LocalMeasurementSnapshot {
	readonly capturedAtMs: number;
	readonly effectMetrics: ReadonlyArray<Metric.Metric.Snapshot>;
	readonly recentRollups: readonly TelemetryMetricRecord[];
	readonly droppedSpans: number;
	readonly storageLatched: boolean;
}

interface FieldSpec {
	readonly type: "string" | "number" | "boolean";
	readonly values?: readonly TelemetryScalar[];
}

type FieldTable = Readonly<Record<string, FieldSpec>>;

interface SpanDefinition {
	readonly attributes: FieldTable;
	readonly events?: Readonly<Record<string, FieldTable>>;
}

interface MetricDefinition {
	readonly kind: TelemetryMetricKind;
	readonly unit?: string;
	readonly attributes: FieldTable;
}

const STR: FieldSpec = { type: "string" };
const NUM: FieldSpec = { type: "number" };
const BOOL: FieldSpec = { type: "boolean" };

const ROOT_ATTRIBUTES: FieldTable = {
	"hudson.thread.id": STR,
	"hudson.project.id": STR,
	"hudson.host.id": STR,
	"hudson.role": STR,
	"submission.id": NUM,
};

export const FORBIDDEN_SPAN_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set<string>([
	"prompt",
	"prompts",
	"system_prompt",
	"messages",
	"input_messages",
	"output_messages",
	"gen_ai.prompt",
	"gen_ai.completion",
	"gen_ai.system_instructions",
	"gen_ai.input.messages",
	"gen_ai.output.messages",
	"gen_ai.tool.call.arguments",
	"gen_ai.tool.call.result",
	"argv",
	"args",
	"arguments",
	"tool.arguments",
	"tool.input",
	"tool.output",
	"tool.result",
	"env",
	"secret",
	"token",
	"password",
	"authorization",
	"api_key",
	"cookie",
	"raw_request",
	"raw_response",
	"model.input",
	"model.output",
]);

const SPAN_DEFINITIONS: Readonly<Record<string, SpanDefinition>> = {
	"hudson.rpc": {
		attributes: { method: STR, carrier: STR, outcome: STR },
	},
	"hudson.run": {
		attributes: {
			"thread.id": STR,
			"project.id": STR,
			role: STR,
			"host.id": STR,
			model: STR,
			outcome: STR,
		},
	},
	"hudson.wake": {
		attributes: { cause: STR, queued_ms: NUM },
	},
	"hudson.rule": {
		attributes: { effect: STR, outcome: STR, ms: NUM },
	},
	"hudson.guard": {
		attributes: { pattern: STR, path: STR, outcome: STR, ms: NUM },
	},
	"hudson.migrate.<step>": {
		attributes: { "migration.id": STR, step: STR, bytes: NUM },
	},
	"hudson.event.intake": {
		attributes: { source: STR, count: NUM, urgency: STR },
	},
	"hudson.event.batch": {
		attributes: { source: STR, count: NUM, urgency: STR },
	},
	"hudson.mcp.<method>": {
		attributes: { server: STR, era: NUM, outcome: STR, "session.id": STR, "protocol.version": STR },
	},
	"hudson.event_loop.stall": {
		attributes: { ms: NUM, cpu_ms: NUM, page_faults: NUM },
	},
	"hudson.inference.request": {
		attributes: {
			provider: STR,
			api: STR,
			model: STR,
			reasoning: STR,
			stop: STR,
			"response.id": STR,
			"usage.input": NUM,
			"usage.output": NUM,
			"usage.cache_read": NUM,
			"usage.cache_write": NUM,
			"cost.total": NUM,
			outcome: STR,
		},
		events: {
			"hudson.inference.first_chunk": { ms: NUM },
		},
	},
	"hudson.inference.poll": {
		attributes: {
			provider: STR,
			api: STR,
			model: STR,
			stop: STR,
			"response.id": STR,
			outcome: STR,
		},
	},
	"hudson.turn.phase": {
		attributes: {
			phase: STR,
			"task.name": STR,
			attempt: NUM,
			backoff_ms: NUM,
			"tokens.before": NUM,
			"tokens.after": NUM,
			"tool.name": STR,
			"tool.call_id": STR,
			"tool.summary": STR,
			"exit.code": NUM,
			"hudson.tool.error_class": STR,
			outcome: STR,
		},
		events: {
			"hudson.turn.report": { type: STR, reason: STR, diagnostic: STR, "submission.id": NUM },
		},
	},
	"hudson.store.commit": {
		attributes: { operation: STR, profile: STR, ms: NUM, durable: BOOL, outcome: STR },
	},
	"hudson.sandbox.exec": {
		attributes: { profile: STR, ms: NUM, outcome: STR },
	},
	"hudson.ui.paint": {
		attributes: { surface: STR, ms: NUM, rows: NUM },
	},
};

const HUDSON_METRIC_DEFINITIONS: Readonly<Record<string, MetricDefinition>> = {
	"hudson.ui.publish_to_paint_ms": {
		kind: "histogram",
		unit: "ms",
		attributes: { surface: STR },
	},
	"hudson.store.commit_to_durable_ack_ms": {
		kind: "histogram",
		unit: "ms",
		attributes: { profile: STR, operation: STR },
	},
	"hudson.ring.retained_bytes": {
		kind: "gauge",
		unit: "By",
		attributes: { ring: STR },
	},
	"hudson.ring.stale_recovery": {
		kind: "counter",
		attributes: { ring: STR, reason: STR },
	},
	"hudson.runtime.allocations_bytes": {
		kind: "histogram",
		unit: "By",
		attributes: { component: STR },
	},
	"hudson.store.latency_ms": {
		kind: "histogram",
		unit: "ms",
		attributes: { operation: STR, profile: STR },
	},
	"hudson.sandbox.latency_ms": {
		kind: "histogram",
		unit: "ms",
		attributes: { operation: STR },
	},
	"hudson.sandbox.spawn_ms": {
		kind: "histogram",
		unit: "ms",
		attributes: {},
	},
	"hudson.judge.latency_ms": {
		kind: "histogram",
		unit: "ms",
		attributes: { outcome: STR },
	},
	"hudson.guard.judged": {
		kind: "histogram",
		unit: "ms",
		attributes: { outcome: STR },
	},
	"hudson.guard.matched": {
		kind: "counter",
		attributes: { pattern: STR },
	},
	"hudson.guard.confirmations": {
		kind: "counter",
		attributes: { source: STR },
	},
	"hudson.guard.answers": {
		kind: "counter",
		attributes: { answer: STR },
	},
	"hudson.policy.hook_ms": {
		kind: "histogram",
		unit: "ms",
		attributes: {},
	},
	"hudson.policy.hook_errors": {
		kind: "counter",
		attributes: {},
	},
	"hudson.access.changes": {
		kind: "counter",
		attributes: { level: STR, actor: STR },
	},
	"hudson.actions": {
		kind: "counter",
		attributes: { class: STR, outcome: STR },
	},
	"hudson.tool.failures": {
		kind: "counter",
		attributes: { tool: STR, errorClass: STR },
	},
	"hudson.event.source": {
		kind: "counter",
		attributes: { "source.id": STR, stage: STR },
	},
	"hudson.event.batches": {
		kind: "counter",
		attributes: { "target.id": STR, outcome: STR },
	},
	"hudson.event.batch_size": {
		kind: "histogram",
		unit: "events",
		attributes: { "target.id": STR },
	},
	"hudson.event.wake_to_consumption_ms": {
		kind: "histogram",
		unit: "ms",
		attributes: { "target.id": STR },
	},
	"hudson.channel.inbox_ms": {
		kind: "histogram",
		unit: "ms",
		attributes: { platform: STR },
	},
	"hudson.channel.ledger": {
		kind: "counter",
		attributes: { platform: STR, state: STR },
	},
	"hudson.channel.contact_lookup_ms": {
		kind: "histogram",
		unit: "ms",
		attributes: { platform: STR },
	},
	"hudson.confirmations": {
		kind: "counter",
		attributes: { kind: STR, surface: STR, stage: STR },
	},
	"hudson.confirmation.answer_ms": {
		kind: "histogram",
		unit: "ms",
		attributes: { kind: STR, surface: STR },
	},
	"hudson.runner.rss": {
		kind: "histogram",
		unit: "By",
		attributes: {},
	},
	"hudson.daemon.loop_delay": {
		kind: "histogram",
		unit: "ms",
		attributes: {},
	},
	"hudson.telemetry.dropped": {
		kind: "counter",
		attributes: {},
	},
};

type HudsonMetricName = keyof typeof HUDSON_METRIC_DEFINITIONS;

const LATENCY_MS_BOUNDARIES = Metric.exponentialBoundaries({ start: 0.5, factor: 2, count: 16 });
const SIZE_BYTES_BOUNDARIES = Metric.exponentialBoundaries({ start: 256, factor: 4, count: 12 });

const R22Instruments = {
	publishToPaintMs: Metric.histogram("hudson.ui.publish_to_paint_ms", {
		description: "R22 elapsed ms from update publication to UI paint",
		boundaries: LATENCY_MS_BOUNDARIES,
	}),
	commitToDurableAckMs: Metric.histogram("hudson.store.commit_to_durable_ack_ms", {
		description: "R22 elapsed ms from submit/commit start to durable acknowledgement",
		boundaries: LATENCY_MS_BOUNDARIES,
	}),
	ringRetainedBytes: Metric.gauge("hudson.ring.retained_bytes", {
		description: "R22 retained ring buffer bytes",
	}),
	ringStaleRecovery: Metric.counter("hudson.ring.stale_recovery", {
		description: "R22 stale subscriber ring recoveries",
		incremental: true,
	}),
	allocationsBytes: Metric.histogram("hudson.runtime.allocations_bytes", {
		description: "R22 runtime allocation bytes per measured operation",
		boundaries: SIZE_BYTES_BOUNDARIES,
	}),
	storeLatencyMs: Metric.histogram("hudson.store.latency_ms", {
		description: "R22 store operation latency in milliseconds",
		boundaries: LATENCY_MS_BOUNDARIES,
	}),
	sandboxLatencyMs: Metric.histogram("hudson.sandbox.latency_ms", {
		description: "R22 sandbox execution or spawn latency in milliseconds",
		boundaries: LATENCY_MS_BOUNDARIES,
	}),
	judgeLatencyMs: Metric.histogram("hudson.judge.latency_ms", {
		description: "R22 policy judge latency in milliseconds",
		boundaries: LATENCY_MS_BOUNDARIES,
	}),
	daemonLoopDelayMs: Metric.histogram("hudson.daemon.loop_delay", {
		description: "Daemon event loop delay in milliseconds",
		boundaries: LATENCY_MS_BOUNDARIES,
	}),
	telemetryDropped: Metric.counter("hudson.telemetry.dropped", {
		description: "Dropped local telemetry spans",
		incremental: true,
	}),
} as const;

function measurementInterval(atMs: number): number {
	// invariant(01-effect-v4-core-layers-protocol-store §ObservabilityLive): ten-second metric rollup window start in ms
	return Math.floor(atMs / TELEMETRY_METRIC_WINDOW_MS) * TELEMETRY_METRIC_WINDOW_MS;
}

export function publicHexId(
	input: string,
	size: 16 | 32,
	redactor: Pick<RedactorService, "diagnostic">,
): string {
	if (
		input.length === size &&
		/^[0-9a-f]+$/u.test(input) &&
		!/^0+$/u.test(input) &&
		redactor.diagnostic(input) === input
	) {
		return input;
	}
	const digest = hexEncode(sha256(new TextEncoder().encode(input))).slice(0, size);
	return /^0+$/u.test(digest) ? `${"1".padStart(size, "0")}` : digest;
}

function generateHexId(bytesLength: 8 | 16): string {
	const buf = randomBytes(bytesLength);
	let allZero = true;
	for (let i = 0; i < buf.length; i++) {
		if (buf[i] !== 0) {
			allZero = false;
			break;
		}
	}
	if (allZero) buf[buf.length - 1] = 1;
	return hexEncode(buf);
}

function resolveSpanDefinition(
	name: string,
): { readonly key: string; readonly def: SpanDefinition } | undefined {
	if (Object.hasOwn(SPAN_DEFINITIONS, name)) {
		return { key: name, def: SPAN_DEFINITIONS[name] as SpanDefinition };
	}
	if (/^hudson\.migrate\.[a-z0-9_]{1,64}$/u.test(name)) {
		return {
			key: "hudson.migrate.<step>",
			def: SPAN_DEFINITIONS["hudson.migrate.<step>"] as SpanDefinition,
		};
	}
	if (/^hudson\.mcp\.[a-zA-Z0-9_./-]{1,64}$/u.test(name)) {
		return {
			key: "hudson.mcp.<method>",
			def: SPAN_DEFINITIONS["hudson.mcp.<method>"] as SpanDefinition,
		};
	}
	return undefined;
}

function sanitizeAttributes(
	raw: Readonly<Record<string, unknown>>,
	allowed: FieldTable,
	redactor: Pick<RedactorService, "diagnostic">,
): Record<string, TelemetryScalar> {
	const safe: Record<string, TelemetryScalar> = {};
	for (const [key, spec] of Object.entries(allowed)) {
		if (FORBIDDEN_SPAN_ATTRIBUTE_KEYS.has(key.toLowerCase())) continue;
		const value = raw[key];
		if (typeof value !== spec.type) continue;
		if (typeof value === "number" && !Number.isFinite(value)) continue;
		if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
			continue;
		}
		if (spec.values && !spec.values.includes(value)) continue;
		const scrubbed = redactor.diagnostic({ [key]: value as RedactionValue });
		if (scrubbed !== null && typeof scrubbed === "object" && !Array.isArray(scrubbed)) {
			const cleanVal = Object.getOwnPropertyDescriptor(scrubbed, key)?.value;
			if (
				typeof cleanVal === "string" ||
				typeof cleanVal === "number" ||
				typeof cleanVal === "boolean"
			) {
				safe[key] = cleanVal;
			}
		}
	}
	return safe;
}

const SAFE_EXECUTABLE_RE = /^[A-Za-z0-9._@+-]{1,64}$/u;
const SAFE_SUBCOMMAND_RE = /^[a-z][a-z0-9:-]{0,31}$/u;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const SHELL_WRAPPER_COMMANDS = new Set(["sudo", "command", "exec", "nohup", "time"]);
const SUBCOMMAND_EXECUTABLES = new Set([
	"apt",
	"aws",
	"az",
	"brew",
	"bun",
	"bunx",
	"cargo",
	"deno",
	"docker",
	"gcloud",
	"gh",
	"git",
	"go",
	"hudson",
	"just",
	"kubectl",
	"make",
	"npm",
	"npx",
	"pip",
	"pnpm",
	"python",
	"python3",
	"rustup",
	"systemctl",
	"uv",
	"yarn",
]);

function tokenizeFirstShellCommand(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | undefined;
	let hasToken = false;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i] as string;
		if (quote !== undefined) {
			if (ch === "\\" && quote === '"' && i + 1 < input.length) {
				i += 1;
				current += input[i] as string;
			} else if (ch === quote) {
				quote = undefined;
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "\n" || ch === "\r" || ch === ";" || ch === "|") {
			break;
		}
		if (ch === "&" && input[i + 1] === "&") {
			break;
		}
		if (ch === " " || ch === "\t") {
			if (hasToken) {
				tokens.push(current);
				current = "";
				hasToken = false;
				if (tokens.length >= 16) break;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			hasToken = true;
			continue;
		}
		if (ch === "\\" && i + 1 < input.length) {
			i += 1;
			current += input[i] as string;
			hasToken = true;
			continue;
		}
		current += ch;
		hasToken = true;
	}
	if (hasToken) tokens.push(current);
	return tokens;
}

function executableBasename(token: string): string | undefined {
	if (token.includes("://") || token.includes("?") || token.includes("=")) return undefined;
	const slash = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
	const base = slash >= 0 ? token.slice(slash + 1) : token;
	return SAFE_EXECUTABLE_RE.test(base) ? base : undefined;
}

function scrubToolSummary(summary: string, redactor: Pick<RedactorService, "diagnostic">): string {
	const trimmed = summary.trim();
	if (trimmed.length === 0) return "";
	const homeScrubbed = scrubHomePaths(trimmed);
	if (
		(homeScrubbed.startsWith("~/") ||
			homeScrubbed.startsWith("./") ||
			homeScrubbed.startsWith("../")) &&
		!/[\s=?]/u.test(homeScrubbed) &&
		!homeScrubbed.includes("://")
	) {
		return redactor.diagnostic(homeScrubbed);
	}
	const tokens = tokenizeFirstShellCommand(trimmed);
	let idx = 0;
	let sawExport = false;
	while (idx < tokens.length) {
		const token = tokens[idx] as string;
		if (ENV_ASSIGNMENT_RE.test(token)) {
			idx += 1;
			continue;
		}
		if (token === "export") {
			sawExport = true;
			idx += 1;
			while (
				idx < tokens.length &&
				(ENV_ASSIGNMENT_RE.test(tokens[idx] as string) || (tokens[idx] as string).startsWith("-"))
			) {
				idx += 1;
			}
			continue;
		}
		if (token === "env") {
			idx += 1;
			while (
				idx < tokens.length &&
				((tokens[idx] as string).startsWith("-") || ENV_ASSIGNMENT_RE.test(tokens[idx] as string))
			) {
				idx += 1;
			}
			continue;
		}
		if (SHELL_WRAPPER_COMMANDS.has(token)) {
			idx += 1;
			while (idx < tokens.length && (tokens[idx] as string).startsWith("-")) {
				idx += 1;
			}
			continue;
		}
		break;
	}
	if (idx >= tokens.length) {
		return sawExport ? "export" : "";
	}
	const execToken = tokens[idx] as string;
	if (execToken.startsWith("-")) return sawExport ? "export" : "";
	const execName = executableBasename(execToken);
	if (!execName) return sawExport ? "export" : "";
	const nextToken = tokens[idx + 1];
	const projected =
		SUBCOMMAND_EXECUTABLES.has(execName.toLowerCase()) &&
		nextToken !== undefined &&
		!nextToken.startsWith("-") &&
		!ENV_ASSIGNMENT_RE.test(nextToken) &&
		SAFE_SUBCOMMAND_RE.test(nextToken)
			? `${execName} ${nextToken}`
			: execName;
	return redactor.diagnostic(scrubHomePaths(projected));
}

function isValidSpanMicros(value: number): boolean {
	if (!Number.isFinite(value) || value < 0) return false;
	const rounded = Math.round(value);
	return Number.isSafeInteger(rounded) && rounded >= 0;
}

export function sanitizeSpanRecord(
	span: {
		readonly id: string;
		readonly traceId: string;
		readonly parentId?: string;
		readonly name: string;
		readonly kind: Tracer.SpanKind;
		readonly startedUs: number;
		readonly endedUs: number;
		readonly attributes: Readonly<Record<string, unknown>>;
		readonly events: readonly {
			readonly name: string;
			readonly timeMs: number;
			readonly attributes: Readonly<Record<string, unknown>>;
		}[];
		readonly links: readonly {
			readonly traceId: string;
			readonly spanId: string;
		}[];
		readonly status: TelemetrySpanStatus;
	},
	thread: ThreadId | undefined,
	redactor: Pick<RedactorService, "diagnostic">,
): TelemetrySpanRecord | undefined {
	if (!isValidSpanMicros(span.startedUs) || !isValidSpanMicros(span.endedUs)) {
		return undefined;
	}
	const resolved = resolveSpanDefinition(span.name);
	if (!resolved) return undefined;
	const { def } = resolved;
	const fields: Record<string, FieldSpec> = { ...ROOT_ATTRIBUTES, ...def.attributes };
	delete fields["hudson.thread.id"];
	const candidateThread = span.attributes["hudson.thread.id"];
	const resolvedThread =
		thread ??
		(typeof candidateThread === "string" && isThreadId(candidateThread)
			? candidateThread
			: undefined);
	const cleanAttrs = sanitizeAttributes(span.attributes, fields, redactor);
	if (resolvedThread) {
		cleanAttrs["hudson.thread.id"] = resolvedThread;
	}
	const toolName = span.attributes["tool.name"];
	if (toolName !== undefined && !diagnosticToolName(toolName)) {
		delete cleanAttrs["tool.name"];
	}
	if (typeof cleanAttrs["tool.summary"] === "string") {
		cleanAttrs["tool.summary"] = scrubToolSummary(cleanAttrs["tool.summary"], redactor);
	}
	const errClass = span.attributes["hudson.tool.error_class"];
	if (errClass !== undefined && !isBpErrorClass(errClass)) {
		delete cleanAttrs["hudson.tool.error_class"];
	}

	const cleanEvents: TelemetrySpanEvent[] = [];
	if (def.events) {
		for (const event of span.events) {
			if (cleanEvents.length >= TELEMETRY_SPAN_EVENTS_LIMIT) break;
			const eventSpec = Object.hasOwn(def.events, event.name) ? def.events[event.name] : undefined;
			if (!eventSpec) continue;
			cleanEvents.push({
				name: redactor.diagnostic(event.name),
				timeMs: Number.isFinite(event.timeMs) ? Math.max(0, event.timeMs) : 0,
				attributes: sanitizeAttributes(event.attributes, eventSpec, redactor),
			});
		}
	}

	const startedUs = Math.round(span.startedUs);
	const endedUs = Math.max(startedUs, Math.round(span.endedUs));
	return {
		id: publicHexId(span.id, 16, redactor),
		traceId: publicHexId(span.traceId, 32, redactor),
		...(span.parentId ? { parentId: publicHexId(span.parentId, 16, redactor) } : {}),
		name: redactor.diagnostic(span.name),
		kind: span.kind,
		startedUs,
		endedUs,
		startedMs: startedUs / 1_000,
		endedMs: endedUs / 1_000,
		attributes: cleanAttrs,
		events: cleanEvents,
		links: span.links.map((link) => ({
			traceId: publicHexId(link.traceId, 32, redactor),
			spanId: publicHexId(link.spanId, 16, redactor),
			attributes: {},
		})),
		status: span.status,
	};
}

export function sanitizeMetricRecord(
	metric: TelemetryMetricRecord,
	redactor: Pick<RedactorService, "diagnostic">,
): TelemetryMetricRecord | undefined {
	const def = Object.hasOwn(HUDSON_METRIC_DEFINITIONS, metric.name)
		? HUDSON_METRIC_DEFINITIONS[metric.name]
		: undefined;
	if (!def) return undefined;
	if (metric.kind !== def.kind) return undefined;
	if (
		![metric.intervalMs, metric.count, metric.sum, metric.min, metric.max].every(Number.isFinite) ||
		metric.count < 1
	) {
		return undefined;
	}
	return {
		intervalMs: measurementInterval(metric.intervalMs),
		name: metric.name,
		kind: def.kind,
		...(def.unit !== undefined ? { unit: def.unit } : {}),
		attributes: sanitizeAttributes(metric.attributes, def.attributes, redactor),
		count: Math.trunc(metric.count),
		sum: metric.sum,
		min: metric.min,
		max: metric.max,
	};
}

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u;

function parseTraceCarrier(
	carrier: TraceCarrier | undefined,
): { readonly traceId: string; readonly spanId: string; readonly flags: string } | undefined {
	if (!carrier) return undefined;
	const match = TRACEPARENT_RE.exec(carrier.traceparent);
	if (!match) return undefined;
	const traceId = match[1];
	const spanId = match[2];
	const flags = match[3];
	if (!traceId || !spanId || !flags || /^0+$/u.test(traceId) || /^0+$/u.test(spanId)) {
		return undefined;
	}
	return { traceId, spanId, flags };
}

function extractExternalSpan(carrier: TraceCarrier | undefined): Tracer.ExternalSpan | undefined {
	const parsed = parseTraceCarrier(carrier);
	if (!parsed) return undefined;
	return Tracer.externalSpan({
		traceId: parsed.traceId,
		spanId: parsed.spanId,
		sampled: (Number.parseInt(parsed.flags, 16) & 1) === 1,
	});
}

const TELEMETRY_DDL: readonly string[] = [
	`CREATE TABLE IF NOT EXISTS telemetry_schema (
		singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
		version INTEGER NOT NULL CHECK (version >= 1)
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS telemetry_spans (
		id TEXT PRIMARY KEY,
		trace_id TEXT NOT NULL,
		parent_id TEXT,
		name TEXT NOT NULL,
		kind TEXT NOT NULL DEFAULT 'internal',
		started_us INTEGER NOT NULL,
		ended_us INTEGER NOT NULL,
		attributes TEXT NOT NULL,
		events TEXT NOT NULL,
		links TEXT NOT NULL,
		status TEXT NOT NULL
	) STRICT`,
	`CREATE INDEX IF NOT EXISTS telemetry_spans_ended_us ON telemetry_spans(ended_us)`,
	`CREATE INDEX IF NOT EXISTS telemetry_spans_trace_started ON telemetry_spans(trace_id, started_us)`,
	`CREATE INDEX IF NOT EXISTS telemetry_spans_started_us ON telemetry_spans(started_us)`,
	`CREATE TABLE IF NOT EXISTS telemetry_metrics (
		interval_ms INTEGER NOT NULL,
		series_key TEXT NOT NULL,
		name TEXT NOT NULL,
		kind TEXT NOT NULL,
		unit TEXT,
		attributes TEXT NOT NULL,
		count INTEGER NOT NULL,
		sum REAL NOT NULL,
		min REAL NOT NULL,
		max REAL NOT NULL,
		PRIMARY KEY (interval_ms, series_key)
	) STRICT`,
	`CREATE INDEX IF NOT EXISTS telemetry_metrics_name_interval ON telemetry_metrics(name, interval_ms)`,
];

interface StoredSpanRow {
	readonly id: string;
	readonly trace_id: string;
	readonly parent_id: string | null;
	readonly name: string;
	readonly kind: string;
	readonly started_us: number;
	readonly ended_us: number;
	readonly attributes: string;
	readonly events: string;
	readonly links: string;
	readonly status: string;
}

interface StoredMetricRow {
	readonly interval_ms: number;
	readonly series_key: string;
	readonly name: string;
	readonly kind: string;
	readonly unit: string | null;
	readonly attributes: string;
	readonly count: number;
	readonly sum: number;
	readonly min: number;
	readonly max: number;
}

function parseJsonObject(text: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(text);
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

function parseJsonArray<T>(text: string): T[] {
	try {
		const parsed: unknown = JSON.parse(text);
		return Array.isArray(parsed) ? (parsed as T[]) : [];
	} catch {
		return [];
	}
}

function isSpanKind(value: string): value is Tracer.SpanKind {
	return (
		value === "internal" ||
		value === "server" ||
		value === "client" ||
		value === "producer" ||
		value === "consumer"
	);
}

function toObservabilityError(error: SqlError | unknown): ObservabilityError {
	if (error instanceof ObservabilityError) return error;
	return new ObservabilityError({
		code: "storage_failed",
		message: error instanceof Error ? error.message : String(error),
		cause: error,
	});
}

interface ObservabilityConfig {
	readonly sql?: SqlExecutor;
	readonly scope?: TelemetryScope;
	readonly flushIntervalMs?: number;
	readonly retentionMs?: number;
	readonly maxBufferedSpans?: number;
	readonly onBatchFlushed?: (batch: TelemetryBatch) => Effect.Effect<void>;
}

export interface ObservabilityService {
	readonly tracer: Tracer.Tracer;
	readonly withTracer: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
	readonly withSpan: <A, E, R>(
		name: string,
		effect: Effect.Effect<A, E, R>,
		options?: Tracer.SpanOptions,
	) => Effect.Effect<A, E, R>;
	readonly observeSspCall: <A, E, R>(
		request: { readonly method: string; readonly trace?: TraceCarrier },
		effect: Effect.Effect<A, E, R>,
	) => Effect.Effect<A, E, R>;
	readonly observeWake: <A, E, R>(
		wake: { readonly cause: "timer" | "answer" | "batch"; readonly queuedAtMs: number },
		effect: Effect.Effect<A, E, R>,
	) => Effect.Effect<A, E, R>;
	readonly observeRun: <A extends { readonly status: "done" | "unanswered" }, E, R>(
		scope: TelemetryScope & { readonly model: string },
		effect: Effect.Effect<A, E, R>,
	) => Effect.Effect<A, E, R>;
	readonly recordMetric: (
		name: HudsonMetricName,
		value: number,
		attributes?: Readonly<Record<string, TelemetryScalar>>,
		atMs?: number,
	) => Effect.Effect<void>;
	readonly recordPublishToPaint: (ms: number, surface: string) => Effect.Effect<void>;
	readonly recordCommitToDurableAck: (
		ms: number,
		profile: string,
		operation: string,
	) => Effect.Effect<void>;
	readonly recordRingRetainedBytes: (bytes: number, ring: string) => Effect.Effect<void>;
	readonly recordRingStaleRecovery: (ring: string, reason: string) => Effect.Effect<void>;
	readonly recordAllocationBytes: (bytes: number, component: string) => Effect.Effect<void>;
	readonly recordStoreLatency: (
		ms: number,
		operation: string,
		profile: string,
	) => Effect.Effect<void>;
	readonly recordSandboxLatency: (ms: number, operation?: string) => Effect.Effect<void>;
	readonly recordJudgeLatency: (ms: number, outcome: string) => Effect.Effect<void>;
	readonly recordLoopDelay: (ms: number) => Effect.Effect<void>;
	readonly ingestBatch: (batch: TelemetryBatch, thread?: ThreadId) => Effect.Effect<void>;
	readonly flush: () => Effect.Effect<void, ObservabilityError>;
	readonly querySpans: (
		filter?: SpanQueryFilter,
	) => Effect.Effect<readonly TelemetrySpanRecord[], ObservabilityError>;
	readonly findTraces: (
		filter?: TraceQueryFilter,
	) => Effect.Effect<readonly TraceSummary[], ObservabilityError>;
	readonly getTrace: (
		lookup: TraceLookup,
	) => Effect.Effect<readonly TelemetrySpanRecord[], ObservabilityError>;
	readonly queryMetrics: (
		filter?: MetricQueryFilter,
	) => Effect.Effect<readonly TelemetryMetricRecord[], ObservabilityError>;
	readonly queryToolFailures: (
		query?: ToolFailureQuery,
	) => Effect.Effect<readonly ToolFailureRow[], ObservabilityError>;
	readonly liveTail: (threadId?: ThreadId) => TraceTailSnapshot;
	readonly snapshotLocalMetrics: () => Effect.Effect<LocalMeasurementSnapshot, ObservabilityError>;
	readonly droppedSpans: () => number;
	readonly storageLatched: () => boolean;
}

export class Observability extends Context.Service<Observability, ObservabilityService>()(
	"@hudson/telemetry/Observability",
) {}

interface MutableMetricRollup {
	readonly intervalMs: number;
	readonly seriesKey: string;
	readonly name: string;
	readonly kind: TelemetryMetricKind;
	readonly unit?: string;
	readonly attributes: TelemetryAttributes;
	count: number;
	sum: number;
	min: number;
	max: number;
}

export function makeObservability(
	config: ObservabilityConfig = {},
): Effect.Effect<ObservabilityService, ObservabilityError, Scope.Scope | Redactor> {
	return Effect.gen(function* () {
		const redactor = yield* Redactor;
		const scope = yield* Scope.Scope;
		const clock = yield* Clock.Clock;
		const timingOpt = yield* Effect.serviceOption(Timing);
		const sqlOpt = yield* Effect.serviceOption(SqlExecutorPort);

		const sql = config.sql ?? Option.getOrUndefined(sqlOpt);
		const flushIntervalMs = config.flushIntervalMs ?? TELEMETRY_FLUSH_INTERVAL_MS;
		const retentionMs = config.retentionMs ?? TELEMETRY_RETENTION_MS;
		const maxBufferedSpans = config.maxBufferedSpans ?? TELEMETRY_SPAN_BUFFER_LIMIT;

		const nowMs = Option.isSome(timingOpt)
			? timingOpt.value.wallMs
			: () => clock.currentTimeMillisUnsafe();
		const nowUs = (): number => {
			if (Option.isSome(timingOpt)) {
				return Number(timingOpt.value.wallNanos() / 1_000n);
			}
			return Number(clock.currentTimeNanosUnsafe() / 1_000n);
		};
		const sleepMs = Option.isSome(timingOpt)
			? timingOpt.value.sleep
			: (ms: number) => clock.sleep(Duration.millis(ms));

		const defaultScopeAttrs: Record<string, TelemetryScalar> = config.scope
			? {
					"hudson.thread.id": config.scope.thread,
					"hudson.host.id": config.scope.host,
					"hudson.role": config.scope.role,
					...(config.scope.project ? { "hudson.project.id": config.scope.project } : {}),
				}
			: {};

		const runtimeContext = yield* Effect.context<never>();

		if (sql) {
			yield* sql
				.transaction((tx) =>
					Effect.gen(function* () {
						for (const ddl of TELEMETRY_DDL) {
							yield* tx.run(ddl);
						}
						const existingVersion = yield* tx.get<{ readonly version: number }>(
							"SELECT version FROM telemetry_schema WHERE singleton = 1",
						);
						if (Option.isSome(existingVersion)) {
							if (existingVersion.value.version > TELEMETRY_SCHEMA_VERSION) {
								return yield* Effect.fail(
									new ObservabilityError({
										code: "unsupported_schema_version",
										message: `Unsupported future telemetry schema version ${existingVersion.value.version} (max ${TELEMETRY_SCHEMA_VERSION})`,
									}),
								);
							}
						} else {
							yield* tx.run(
								"INSERT INTO telemetry_schema(singleton, version) VALUES (1, ?)",
								TELEMETRY_SCHEMA_VERSION,
							);
						}
					}),
				)
				.pipe(Effect.mapError(toObservabilityError));
		}

		const tailEpoch = generateHexId(16);
		const liveSpans = new Map<string, TimelineSpan>();
		let tailRev = 0;
		let tailIncomplete = 0;

		const spanBuffer: TelemetrySpanRecord[] = [];
		const metricBuffer = new Map<string, MutableMetricRollup>();
		let droppedCount = 0;
		let latched = false;
		let closed = false;
		let flushTimer: Fiber.Fiber<void, never> | undefined;
		let timerSleeping = false;
		const flushLock = Semaphore.makeUnsafe(1);

		const inMemorySpans: TelemetrySpanRecord[] = [];
		const inMemoryMetrics = new Map<string, MutableMetricRollup>();

		const rollupRecord = (row: MutableMetricRollup): TelemetryMetricRecord => ({
			intervalMs: row.intervalMs,
			name: row.name,
			kind: row.kind,
			...(row.unit !== undefined ? { unit: row.unit } : {}),
			attributes: row.attributes,
			count: row.count,
			sum: row.sum,
			min: row.min,
			max: row.max,
		});

		function mergeRollup(
			target: Map<string, MutableMetricRollup>,
			metric: TelemetryMetricRecord,
		): void {
			const seriesKey = canonicalJson({
				name: metric.name,
				kind: metric.kind,
				unit: metric.unit ?? null,
				attributes: metric.attributes,
			});
			const compositeKey = `${metric.intervalMs}:${seriesKey}`;
			const existing = target.get(compositeKey);
			if (existing) {
				existing.count += metric.count;
				existing.sum += metric.sum;
				existing.min = Math.min(existing.min, metric.min);
				existing.max = Math.max(existing.max, metric.max);
			} else {
				target.set(compositeKey, {
					intervalMs: metric.intervalMs,
					seriesKey,
					name: metric.name,
					kind: metric.kind,
					...(metric.unit !== undefined ? { unit: metric.unit } : {}),
					attributes: metric.attributes,
					count: metric.count,
					sum: metric.sum,
					min: metric.min,
					max: metric.max,
				});
			}
		}

		function evictEndedTailSpans(maxToEvict = Number.POSITIVE_INFINITY): number {
			let evicted = 0;
			for (const [id, row] of liveSpans) {
				if (row.endedMs !== undefined) {
					liveSpans.delete(id);
					evicted += 1;
					tailRev += 1;
					if (evicted >= maxToEvict) break;
				}
			}
			return evicted;
		}

		function recordDropped(count: number, spanIds?: readonly string[]): void {
			if (count <= 0) return;
			droppedCount += count;
			R22Instruments.telemetryDropped.updateUnsafe(count, runtimeContext);
			if (!latched && !closed) {
				mergeRollup(metricBuffer, {
					intervalMs: measurementInterval(nowMs()),
					name: "hudson.telemetry.dropped",
					kind: "counter",
					attributes: {},
					count,
					sum: count,
					min: 1,
					max: 1,
				});
			}
			if (spanIds) {
				for (const id of spanIds) {
					if (liveSpans.delete(id)) {
						tailIncomplete += 1;
						tailRev += 1;
					}
				}
			}
		}

		function enqueueSpan(span: TelemetrySpanRecord): void {
			if (latched || closed) {
				recordDropped(1, [span.id]);
				return;
			}
			if (spanBuffer.length >= maxBufferedSpans) {
				recordDropped(1, [span.id]);
				return;
			}
			spanBuffer.push(span);
		}

		function enqueueMetric(metric: TelemetryMetricRecord): void {
			if (latched || closed) return;
			mergeRollup(metricBuffer, metric);
		}

		const cancelSleepingTimer: Effect.Effect<void> = Effect.suspend(() => {
			if (!timerSleeping || !flushTimer) return Effect.void;
			const active = flushTimer;
			flushTimer = undefined;
			timerSleeping = false;
			return Fiber.interrupt(active);
		});

		const flushEffect: Effect.Effect<void, ObservabilityError> = flushLock.withPermits(1)(
			Effect.uninterruptible(
				Effect.gen(function* () {
					yield* cancelSleepingTimer;
					if (latched) {
						return yield* Effect.fail(
							new ObservabilityError({
								code: "storage_latched",
								message: "Observability storage is latched after prior write failure",
							}),
						);
					}
					if (spanBuffer.length === 0 && metricBuffer.size === 0) return;

					const spansToWrite = spanBuffer.splice(0, spanBuffer.length);
					const metricsToWrite = Array.from(metricBuffer.values());
					metricBuffer.clear();

					const cutoffMs = nowMs() - retentionMs;
					const cutoffUs = Math.round(cutoffMs * 1_000);

					if (sql) {
						const writeResult = yield* Effect.result(
							sql.transaction((tx) =>
								Effect.gen(function* () {
									for (const span of spansToWrite) {
										yield* tx.run(
											`INSERT OR IGNORE INTO telemetry_spans(
											id, trace_id, parent_id, name, kind, started_us, ended_us, attributes, events, links, status
										) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
											span.id,
											span.traceId,
											span.parentId ?? null,
											span.name,
											span.kind,
											span.startedUs,
											span.endedUs,
											JSON.stringify(span.attributes),
											JSON.stringify(span.events),
											JSON.stringify(span.links),
											span.status,
										);
									}
									for (const row of metricsToWrite) {
										yield* tx.run(
											`INSERT INTO telemetry_metrics(
											interval_ms, series_key, name, kind, unit, attributes, count, sum, min, max
										) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
										ON CONFLICT(interval_ms, series_key) DO UPDATE SET
											count = count + excluded.count,
											sum = sum + excluded.sum,
											min = MIN(min, excluded.min),
											max = MAX(max, excluded.max)`,
											row.intervalMs,
											row.seriesKey,
											row.name,
											row.kind,
											row.unit ?? null,
											JSON.stringify(row.attributes),
											row.count,
											row.sum,
											row.min,
											row.max,
										);
									}
									yield* tx.run("DELETE FROM telemetry_spans WHERE ended_us < ?", cutoffUs);
									yield* tx.run("DELETE FROM telemetry_metrics WHERE interval_ms < ?", cutoffMs);
								}),
							),
						);
						if (writeResult._tag === "Failure") {
							// invariant(01-effect-v4-core-layers-protocol-store §ObservabilityLive): latch on disk write failure so telemetry stops writing and never stalls the host
							latched = true;
							const bufferedLost = spanBuffer.splice(0, spanBuffer.length);
							metricBuffer.clear();
							const lostIds = [...spansToWrite.map((s) => s.id), ...bufferedLost.map((s) => s.id)];
							recordDropped(lostIds.length, lostIds);
							evictEndedTailSpans();
							return yield* Effect.fail(toObservabilityError(writeResult.failure));
						}
					} else {
						for (const span of spansToWrite) {
							if (!inMemorySpans.some((existing) => existing.id === span.id)) {
								inMemorySpans.push(span);
							}
						}
						for (let i = inMemorySpans.length - 1; i >= 0; i--) {
							const row = inMemorySpans[i];
							if (row && row.endedUs < cutoffUs) {
								inMemorySpans.splice(i, 1);
							}
						}
						for (const row of metricsToWrite) {
							mergeRollup(inMemoryMetrics, rollupRecord(row));
						}
						for (const [key, row] of inMemoryMetrics) {
							if (row.intervalMs < cutoffMs) inMemoryMetrics.delete(key);
						}
					}

					for (const span of spansToWrite) {
						if (liveSpans.delete(span.id)) {
							tailRev += 1;
						}
					}

					if (config.onBatchFlushed) {
						yield* Effect.result(
							config.onBatchFlushed({
								spans: spansToWrite,
								metrics: metricsToWrite.map(rollupRecord),
							}),
						);
					}
				}),
			),
		);

		const armFlushTimer: Effect.Effect<void> = Effect.suspend(() => {
			if (closed || latched || flushTimer !== undefined) return Effect.void;
			timerSleeping = true;
			const task: Effect.Effect<void> = sleepMs(flushIntervalMs).pipe(
				Effect.onInterrupt(() =>
					Effect.sync(() => {
						timerSleeping = false;
					}),
				),
				Effect.flatMap(() =>
					Effect.gen(function* () {
						timerSleeping = false;
						flushTimer = undefined;
						yield* Effect.result(flushEffect);
					}),
				),
			);
			return Effect.forkDetach(task, { startImmediately: true }).pipe(
				Effect.tap((fiber) =>
					Effect.sync(() => {
						flushTimer = fiber;
					}),
				),
				Effect.asVoid,
			);
		});

		const scheduleBackgroundFlush = (): void => {
			if (closed || latched || flushTimer !== undefined) return;
			void Effect.runFork(armFlushTimer);
		};

		const tracer: Tracer.Tracer = Tracer.make({
			span(options) {
				const parentSpan = Option.getOrUndefined(options.parent);
				const traceId = parentSpan ? parentSpan.traceId : generateHexId(16);
				const spanId = generateHexId(8);
				const effectiveSampled = options.sampled && (parentSpan ? parentSpan.sampled : true);
				const emptyAttrs = new Map<string, unknown>();
				let status: Tracer.SpanStatus = { _tag: "Started", startTime: options.startTime };

				if (!effectiveSampled) {
					return {
						_tag: "Span",
						name: options.name,
						spanId,
						traceId,
						parent: options.parent,
						annotations: options.annotations,
						links: [],
						sampled: false,
						kind: options.kind,
						get status() {
							return status;
						},
						get attributes() {
							return emptyAttrs;
						},
						attribute() {},
						event() {},
						addLinks() {},
						end(endTime, exit) {
							if (status._tag === "Ended") return;
							status = { _tag: "Ended", startTime: options.startTime, endTime, exit };
						},
					};
				}

				const startedUs = nowUs();
				const startedMs = startedUs / 1_000;
				const rawAttributes = new Map<string, unknown>(Object.entries(defaultScopeAttrs));
				const links: Tracer.SpanLink[] = [...options.links];

				const resolvedDef = resolveSpanDefinition(options.name);
				const allowedFields: Record<string, FieldSpec> | undefined = resolvedDef
					? { ...ROOT_ATTRIBUTES, ...resolvedDef.def.attributes }
					: undefined;
				const sanitizedAttrs: Record<string, TelemetryScalar> = allowedFields
					? sanitizeAttributes(defaultScopeAttrs, allowedFields, redactor)
					: {};
				if (config.scope?.thread) {
					sanitizedAttrs["hudson.thread.id"] = config.scope.thread;
				}
				const sanitizedEvents: TelemetrySpanEvent[] = [];

				const safeSpanId = publicHexId(spanId, 16, redactor);
				const safeTraceId = publicHexId(traceId, 32, redactor);
				const safeParentId = parentSpan ? publicHexId(parentSpan.spanId, 16, redactor) : undefined;
				const safeName = redactor.diagnostic(options.name);

				let tailRow: TimelineSpan | undefined;
				if (resolvedDef) {
					if (liveSpans.size >= TELEMETRY_TRACE_TAIL_LIMIT) {
						evictEndedTailSpans(1);
					}
					if (liveSpans.size < TELEMETRY_TRACE_TAIL_LIMIT) {
						tailRow = {
							id: safeSpanId,
							traceId: safeTraceId,
							name: safeName,
							kind: options.kind,
							startedMs,
							attributes: { ...sanitizedAttrs },
							events: [],
						};
						liveSpans.set(safeSpanId, tailRow);
						tailRev += 1;
					} else {
						tailIncomplete += 1;
						tailRev += 1;
					}
				}

				const spanObj: Tracer.Span = {
					_tag: "Span",
					name: options.name,
					spanId,
					traceId,
					parent: options.parent,
					annotations: options.annotations,
					links,
					sampled: true,
					kind: options.kind,
					get status() {
						return status;
					},
					get attributes() {
						return rawAttributes;
					},
					attribute(key, value) {
						if (status._tag === "Ended") return;
						if (FORBIDDEN_SPAN_ATTRIBUTE_KEYS.has(key.toLowerCase())) return;
						rawAttributes.set(key, value);
						if (!allowedFields) return;
						if (key === "hudson.thread.id") {
							if (!config.scope?.thread && typeof value === "string" && isThreadId(value)) {
								sanitizedAttrs["hudson.thread.id"] = value;
							}
						} else if (Object.hasOwn(allowedFields, key)) {
							const spec = allowedFields[key] as FieldSpec;
							const single = sanitizeAttributes({ [key]: value }, { [key]: spec }, redactor);
							const cleanVal = single[key];
							if (cleanVal !== undefined) {
								if (key === "tool.name" && !diagnosticToolName(cleanVal)) return;
								if (key === "hudson.tool.error_class" && !isBpErrorClass(cleanVal)) return;
								sanitizedAttrs[key] =
									key === "tool.summary" && typeof cleanVal === "string"
										? scrubToolSummary(cleanVal, redactor)
										: cleanVal;
							}
						}
						if (tailRow && liveSpans.has(tailRow.id)) {
							tailRow = { ...tailRow, attributes: { ...sanitizedAttrs } };
							liveSpans.set(tailRow.id, tailRow);
							tailRev += 1;
						}
					},
					event(name, startTime, attributes = {}) {
						if (status._tag === "Ended") return;
						if (!resolvedDef?.def.events) return;
						const eventSpec = Object.hasOwn(resolvedDef.def.events, name)
							? resolvedDef.def.events[name]
							: undefined;
						if (!eventSpec) return;
						if (sanitizedEvents.length >= TELEMETRY_SPAN_EVENTS_LIMIT) {
							tailIncomplete += 1;
							tailRev += 1;
							return;
						}
						const relMs = Math.max(0, Number(startTime - options.startTime) / 1_000_000);
						const cleanEvent: TelemetrySpanEvent = {
							name: redactor.diagnostic(name),
							timeMs: Number.isFinite(relMs) ? relMs : 0,
							attributes: sanitizeAttributes(attributes, eventSpec, redactor),
						};
						sanitizedEvents.push(cleanEvent);
						if (tailRow && liveSpans.has(tailRow.id)) {
							tailRow = { ...tailRow, events: [...sanitizedEvents] };
							liveSpans.set(tailRow.id, tailRow);
							tailRev += 1;
						}
					},
					addLinks(newLinks) {
						if (status._tag === "Ended") return;
						links.push(...newLinks);
					},
					end(endTime, exit) {
						if (status._tag === "Ended") return;
						status = { _tag: "Ended", startTime: options.startTime, endTime, exit };
						if (!resolvedDef) return;
						const durationUs = Math.max(0, Number((endTime - options.startTime) / 1_000n));
						const endedUs = startedUs + durationUs;
						if (!isValidSpanMicros(startedUs) || !isValidSpanMicros(endedUs)) return;
						const failed = Exit.isFailure(exit);
						const finalSpan: TelemetrySpanRecord = {
							id: safeSpanId,
							traceId: safeTraceId,
							...(safeParentId ? { parentId: safeParentId } : {}),
							name: safeName,
							kind: options.kind,
							startedUs: Math.round(startedUs),
							endedUs: Math.max(Math.round(startedUs), Math.round(endedUs)),
							startedMs: Math.round(startedUs) / 1_000,
							endedMs: Math.max(Math.round(startedUs), Math.round(endedUs)) / 1_000,
							attributes: { ...sanitizedAttrs },
							events: [...sanitizedEvents],
							links: links.map((link) => ({
								traceId: publicHexId(link.span.traceId, 32, redactor),
								spanId: publicHexId(link.span.spanId, 16, redactor),
								attributes: {},
							})),
							status: failed ? "error" : "ok",
						};
						if (tailRow && liveSpans.has(tailRow.id)) {
							tailRow = {
								...tailRow,
								endedMs: finalSpan.endedMs,
								status: finalSpan.status,
								attributes: finalSpan.attributes,
								events: finalSpan.events,
							};
							liveSpans.set(tailRow.id, tailRow);
							tailRev += 1;
						}
						enqueueSpan(finalSpan);
						scheduleBackgroundFlush();
					},
				};
				return spanObj;
			},
		});

		const recordMetricEffect = (
			name: HudsonMetricName,
			value: number,
			attributes: Readonly<Record<string, TelemetryScalar>> = {},
			atMs?: number,
		): Effect.Effect<void> =>
			Effect.gen(function* () {
				if (!Number.isFinite(value)) return;
				const clean = sanitizeMetricRecord(
					{
						intervalMs: measurementInterval(atMs ?? nowMs()),
						name,
						kind: (HUDSON_METRIC_DEFINITIONS[name] as MetricDefinition).kind,
						...(HUDSON_METRIC_DEFINITIONS[name]?.unit !== undefined
							? { unit: HUDSON_METRIC_DEFINITIONS[name].unit }
							: {}),
						attributes,
						count: 1,
						sum: value,
						min: value,
						max: value,
					},
					redactor,
				);
				if (!clean) return;
				enqueueMetric(clean);
				yield* armFlushTimer;
			});

		function decodeStoredSpan(row: StoredSpanRow): TelemetrySpanRecord {
			const parsedAttrs = parseJsonObject(row.attributes);
			const cleanAttrs: Record<string, TelemetryScalar> = {};
			for (const [k, v] of Object.entries(parsedAttrs)) {
				if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
					cleanAttrs[k] = typeof v === "string" ? redactor.diagnostic(v) : v;
				}
			}
			const events = parseJsonArray<TelemetrySpanEvent>(row.events);
			const links = parseJsonArray<TelemetrySpanLink>(row.links);
			return {
				id: row.id,
				traceId: row.trace_id,
				...(row.parent_id !== null ? { parentId: row.parent_id } : {}),
				name: redactor.diagnostic(row.name),
				kind: isSpanKind(row.kind) ? row.kind : "internal",
				startedUs: row.started_us,
				endedUs: row.ended_us,
				startedMs: row.started_us / 1_000,
				endedMs: row.ended_us / 1_000,
				attributes: cleanAttrs,
				events,
				links,
				status: row.status === "error" ? "error" : "ok",
			};
		}

		const querySpansEffect = (
			filter: SpanQueryFilter = {},
		): Effect.Effect<readonly TelemetrySpanRecord[], ObservabilityError> =>
			Effect.gen(function* () {
				const limit = Math.max(1, Math.min(filter.limit ?? 100, TELEMETRY_QUERY_MAX_LIMIT));
				const ascending = filter.traceId !== undefined;
				if (!sql) {
					return inMemorySpans
						.filter((span) => {
							if (filter.traceId && span.traceId !== filter.traceId) return false;
							if (filter.threadId && span.attributes["hudson.thread.id"] !== filter.threadId) {
								return false;
							}
							if (filter.kind && span.kind !== filter.kind) return false;
							if (filter.name && span.name !== filter.name) return false;
							if (filter.status && span.status !== filter.status) return false;
							if (filter.fromMs !== undefined && span.startedMs < filter.fromMs) return false;
							if (filter.toMs !== undefined && span.startedMs > filter.toMs) return false;
							return true;
						})
						.sort((a, b) =>
							ascending
								? a.startedUs - b.startedUs || a.id.localeCompare(b.id)
								: b.startedUs - a.startedUs || b.id.localeCompare(a.id),
						)
						.slice(0, limit);
				}

				const clauses: string[] = [];
				const bindings: (string | number)[] = [];
				if (filter.traceId) {
					clauses.push("trace_id = ?");
					bindings.push(filter.traceId);
				}
				if (filter.threadId) {
					clauses.push("json_extract(attributes, '$.\"hudson.thread.id\"') = ?");
					bindings.push(filter.threadId);
				}
				if (filter.kind) {
					clauses.push("kind = ?");
					bindings.push(filter.kind);
				}
				if (filter.name) {
					clauses.push("name = ?");
					bindings.push(filter.name);
				}
				if (filter.status) {
					clauses.push("status = ?");
					bindings.push(filter.status);
				}
				if (filter.fromMs !== undefined) {
					clauses.push("started_us >= ?");
					bindings.push(Math.round(filter.fromMs * 1_000));
				}
				if (filter.toMs !== undefined) {
					clauses.push("started_us <= ?");
					bindings.push(Math.round(filter.toMs * 1_000));
				}
				const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
				const order = ascending ? "started_us ASC, id ASC" : "started_us DESC, id DESC";
				const statement = `SELECT id, trace_id, parent_id, name, kind, started_us, ended_us, attributes, events, links, status FROM telemetry_spans ${where} ORDER BY ${order} LIMIT ?`;
				bindings.push(limit);

				const runRead = sql.readTransaction ?? sql.transaction;
				const rows = yield* runRead((tx) => tx.all<StoredSpanRow>(statement, ...bindings)).pipe(
					Effect.mapError(toObservabilityError),
				);
				return rows.map(decodeStoredSpan);
			});

		interface AggregatedTraceRow {
			readonly trace_id: string;
			readonly root_name: string;
			readonly started_us: number;
			readonly ended_us: number;
			readonly span_count: number;
			readonly has_error: number;
			readonly root_thread: string | null;
		}

		const findTracesEffect = (
			filter: TraceQueryFilter = {},
		): Effect.Effect<readonly TraceSummary[], ObservabilityError> =>
			Effect.gen(function* () {
				const limit = Math.max(1, Math.min(filter.limit ?? 20, 100));
				if (!sql) {
					const matchingTraceIds = new Set<string>();
					for (const span of inMemorySpans) {
						if (filter.threadId && span.attributes["hudson.thread.id"] !== filter.threadId) {
							continue;
						}
						if (filter.fromMs !== undefined && span.startedMs < filter.fromMs) continue;
						if (filter.toMs !== undefined && span.startedMs > filter.toMs) continue;
						matchingTraceIds.add(span.traceId);
					}
					const grouped = new Map<string, TelemetrySpanRecord[]>();
					for (const span of inMemorySpans) {
						if (!matchingTraceIds.has(span.traceId)) continue;
						const list = grouped.get(span.traceId);
						if (list) list.push(span);
						else grouped.set(span.traceId, [span]);
					}
					const summaries: TraceSummary[] = [];
					for (const [traceId, list] of grouped) {
						list.sort((a, b) => a.startedUs - b.startedUs || a.id.localeCompare(b.id));
						const first = list[0];
						if (!first) continue;
						const traceStatus: TelemetrySpanStatus = list.some((s) => s.status === "error")
							? "error"
							: "ok";
						if (filter.status && traceStatus !== filter.status) continue;
						const threadVal = first.attributes["hudson.thread.id"];
						summaries.push({
							traceId,
							name: first.name,
							startedMs: first.startedMs,
							endedMs: list.reduce((max, s) => Math.max(max, s.endedMs), first.endedMs),
							spanCount: list.length,
							status: traceStatus,
							...(typeof threadVal === "string" && isThreadId(threadVal)
								? { threadId: threadVal }
								: {}),
						});
					}
					summaries.sort((a, b) => b.startedMs - a.startedMs || b.traceId.localeCompare(a.traceId));
					return summaries.slice(0, limit);
				}

				const spanClauses: string[] = [];
				const bindings: (string | number)[] = [];
				if (filter.threadId) {
					spanClauses.push("json_extract(attributes, '$.\"hudson.thread.id\"') = ?");
					bindings.push(filter.threadId);
				}
				if (filter.fromMs !== undefined) {
					spanClauses.push("started_us >= ?");
					bindings.push(Math.round(filter.fromMs * 1_000));
				}
				if (filter.toMs !== undefined) {
					spanClauses.push("started_us <= ?");
					bindings.push(Math.round(filter.toMs * 1_000));
				}
				const spanWhere = spanClauses.length > 0 ? `WHERE ${spanClauses.join(" AND ")}` : "";
				const statusWhere =
					filter.status === "ok"
						? "WHERE has_error = 0"
						: filter.status === "error"
							? "WHERE has_error = 1"
							: "";
				bindings.push(limit);
				const statement = `WITH matching_traces AS (
					SELECT DISTINCT trace_id
					FROM telemetry_spans
					${spanWhere}
				),
				trace_agg AS (
					SELECT
						s.trace_id,
						MIN(s.started_us) AS started_us,
						MAX(s.ended_us) AS ended_us,
						COUNT(*) AS span_count,
						MAX(CASE WHEN s.status = 'error' THEN 1 ELSE 0 END) AS has_error,
						(SELECT s2.name FROM telemetry_spans s2 WHERE s2.trace_id = s.trace_id ORDER BY s2.started_us ASC, s2.id ASC LIMIT 1) AS root_name,
						(SELECT json_extract(s3.attributes, '$."hudson.thread.id"') FROM telemetry_spans s3 WHERE s3.trace_id = s.trace_id ORDER BY s3.started_us ASC, s3.id ASC LIMIT 1) AS root_thread
					FROM telemetry_spans AS s
					INNER JOIN matching_traces AS m ON m.trace_id = s.trace_id
					GROUP BY s.trace_id
				)
				SELECT trace_id, root_name, started_us, ended_us, span_count, has_error, root_thread
				FROM trace_agg
				${statusWhere}
				ORDER BY started_us DESC, trace_id DESC
				LIMIT ?`;
				const runRead = sql.readTransaction ?? sql.transaction;
				const rows = yield* runRead((tx) =>
					tx.all<AggregatedTraceRow>(statement, ...bindings),
				).pipe(Effect.mapError(toObservabilityError));
				return rows.map((row) => ({
					traceId: row.trace_id,
					name: redactor.diagnostic(row.root_name),
					startedMs: row.started_us / 1_000,
					endedMs: row.ended_us / 1_000,
					spanCount: row.span_count,
					status: row.has_error === 1 ? ("error" as const) : ("ok" as const),
					...(row.root_thread !== null && isThreadId(row.root_thread)
						? { threadId: row.root_thread }
						: {}),
				}));
			});

		const getTraceEffect = (
			lookup: TraceLookup,
		): Effect.Effect<readonly TelemetrySpanRecord[], ObservabilityError> =>
			Effect.gen(function* () {
				if ("traceId" in lookup) {
					const spans = yield* querySpansEffect({
						traceId: lookup.traceId,
						limit: TELEMETRY_QUERY_MAX_LIMIT,
					});
					if (
						lookup.threadId &&
						spans.some((span) => span.attributes["hudson.thread.id"] !== lookup.threadId)
					) {
						return [];
					}
					return spans;
				}
				if (sql) {
					const runRead = sql.readTransaction ?? sql.transaction;
					const match = yield* runRead((tx) =>
						tx.get<{ readonly trace_id: string }>(
							`SELECT trace_id FROM telemetry_spans
							WHERE json_extract(attributes, '$."hudson.thread.id"') = ?
								AND (
									json_extract(attributes, '$."submission.id"') = ?
									OR EXISTS (
										SELECT 1 FROM json_each(events) AS ev
										WHERE json_extract(ev.value, '$.attributes."submission.id"') = ?
									)
								)
							ORDER BY started_us DESC, id DESC
							LIMIT 1`,
							lookup.threadId,
							lookup.submissionId,
							lookup.submissionId,
						),
					).pipe(Effect.mapError(toObservabilityError));
					if (Option.isNone(match)) return [];
					return yield* querySpansEffect({
						traceId: match.value.trace_id,
						limit: TELEMETRY_QUERY_MAX_LIMIT,
					});
				}
				const matchingTrace = inMemorySpans
					.filter((span) => span.attributes["hudson.thread.id"] === lookup.threadId)
					.sort((a, b) => b.startedUs - a.startedUs || b.id.localeCompare(a.id))
					.find(
						(span) =>
							span.attributes["submission.id"] === lookup.submissionId ||
							span.events.some((ev) => ev.attributes["submission.id"] === lookup.submissionId),
					)?.traceId;
				if (!matchingTrace) return [];
				return yield* querySpansEffect({
					traceId: matchingTrace,
					limit: TELEMETRY_QUERY_MAX_LIMIT,
				});
			});

		const queryMetricsEffect = (
			filter: MetricQueryFilter = {},
		): Effect.Effect<readonly TelemetryMetricRecord[], ObservabilityError> =>
			Effect.gen(function* () {
				const limit = Math.max(1, Math.min(filter.limit ?? 100, TELEMETRY_QUERY_MAX_LIMIT));
				if (filter.name && !Object.hasOwn(HUDSON_METRIC_DEFINITIONS, filter.name)) {
					return [];
				}
				const low = filter.fromMs ?? 0;
				const high = filter.toMs ?? Number.MAX_SAFE_INTEGER;
				if (!sql) {
					return Array.from(inMemoryMetrics.values())
						.filter(
							(row) =>
								row.intervalMs >= low &&
								row.intervalMs <= high &&
								(!filter.name || row.name === filter.name),
						)
						.sort((a, b) => b.intervalMs - a.intervalMs || a.name.localeCompare(b.name))
						.slice(0, limit)
						.map(rollupRecord);
				}

				const clauses = ["interval_ms BETWEEN ? AND ?"];
				const bindings: (string | number)[] = [low, high];
				if (filter.name) {
					clauses.push("name = ?");
					bindings.push(filter.name);
				}
				bindings.push(limit);
				const statement = `SELECT interval_ms, series_key, name, kind, unit, attributes, count, sum, min, max FROM telemetry_metrics WHERE ${clauses.join(" AND ")} ORDER BY interval_ms DESC, name ASC LIMIT ?`;
				const runRead = sql.readTransaction ?? sql.transaction;
				const rows = yield* runRead((tx) => tx.all<StoredMetricRow>(statement, ...bindings)).pipe(
					Effect.mapError(toObservabilityError),
				);
				const results: TelemetryMetricRecord[] = [];
				for (const row of rows) {
					const parsed = parseJsonObject(row.attributes);
					const scalarAttrs: Record<string, TelemetryScalar> = {};
					for (const [k, v] of Object.entries(parsed)) {
						if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
							scalarAttrs[k] = v;
						}
					}
					const clean = sanitizeMetricRecord(
						{
							intervalMs: row.interval_ms,
							name: row.name,
							kind: row.kind as TelemetryMetricKind,
							...(row.unit !== null ? { unit: row.unit } : {}),
							attributes: scalarAttrs,
							count: row.count,
							sum: row.sum,
							min: row.min,
							max: row.max,
						},
						redactor,
					);
					if (clean) results.push(clean);
				}
				return results;
			});

		const queryToolFailuresEffect = (
			query: ToolFailureQuery = {},
		): Effect.Effect<readonly ToolFailureRow[], ObservabilityError> =>
			Effect.gen(function* () {
				const now = nowMs();
				const sinceHours = query.sinceHours ?? 24;
				const lowUs = Math.round((now - sinceHours * 3_600_000) * 1_000);
				const highUs = Math.round(now * 1_000);
				if (!sql) {
					const dedup = new Map<string, { readonly tool: string; readonly errorClass: string }>();
					for (const span of inMemorySpans) {
						if (span.name !== "hudson.turn.phase") continue;
						if (span.endedUs <= lowUs || span.endedUs > highUs) continue;
						const tool = span.attributes["tool.name"];
						const errClass = span.attributes["hudson.tool.error_class"];
						if (typeof tool !== "string" || typeof errClass !== "string") continue;
						if (query.project && span.attributes["hudson.project.id"] !== query.project) {
							continue;
						}
						const callId = String(span.attributes["tool.call_id"] ?? span.id);
						dedup.set(`${span.traceId}:${callId}:${tool}:${errClass}`, {
							tool: redactor.diagnostic(tool),
							errorClass: redactor.diagnostic(errClass),
						});
					}
					const counts = new Map<string, ToolFailureRow>();
					for (const item of dedup.values()) {
						const k = `${item.tool}\0${item.errorClass}`;
						const prior = counts.get(k);
						counts.set(k, {
							tool: item.tool,
							errorClass: item.errorClass,
							count: (prior?.count ?? 0) + 1,
						});
					}
					const sorted = Array.from(counts.values()).sort(
						(a, b) =>
							b.count - a.count ||
							a.tool.localeCompare(b.tool) ||
							a.errorClass.localeCompare(b.errorClass),
					);
					const offset = query.offset ?? 0;
					return query.limit !== undefined ? sorted.slice(offset, offset + query.limit) : sorted;
				}

				const projectClause = query.project
					? ` AND EXISTS (SELECT 1 FROM telemetry_spans AS root WHERE root.trace_id = failure.trace_id AND json_extract(root.attributes, '$."hudson.project.id"') = ?)`
					: "";
				const pagination = query.limit !== undefined ? " LIMIT ? OFFSET ?" : "";
				const bindings: (string | number)[] = [lowUs, highUs];
				if (query.project) bindings.push(query.project);
				if (query.limit !== undefined) {
					bindings.push(query.limit, query.offset ?? 0);
				}
				const statement = `WITH failures AS (
					SELECT trace_id,
						coalesce(json_extract(attributes, '$."tool.call_id"'), id) AS call_id,
						json_extract(attributes, '$."tool.name"') AS tool,
						json_extract(attributes, '$."hudson.tool.error_class"') AS errorClass
					FROM telemetry_spans AS failure
					WHERE name = 'hudson.turn.phase'
						AND ended_us > ?
						AND ended_us <= ?
						AND json_type(attributes, '$."hudson.tool.error_class"') = 'text'
						AND json_type(attributes, '$."tool.name"') = 'text'${projectClause}
					GROUP BY trace_id, call_id, tool, errorClass
				)
				SELECT tool, errorClass, count(*) AS count
				FROM failures
				GROUP BY tool, errorClass
				ORDER BY count DESC, tool ASC, errorClass ASC${pagination}`;
				const runRead = sql.readTransaction ?? sql.transaction;
				const rows = yield* runRead((tx) => tx.all<ToolFailureRow>(statement, ...bindings)).pipe(
					Effect.mapError(toObservabilityError),
				);
				return rows.map((row) => ({
					tool: redactor.diagnostic(row.tool),
					errorClass: redactor.diagnostic(row.errorClass),
					count: row.count,
				}));
			});

		let previousResourceUsage = process.resourceUsage();

		yield* Scope.addFinalizer(
			scope,
			Effect.uninterruptible(
				Effect.gen(function* () {
					closed = true;
					yield* cancelSleepingTimer;
					if (!latched) {
						yield* Effect.result(flushEffect);
					}
				}),
			),
		);

		const recordInstrument = (
			instrument: Metric.Metric<number, unknown>,
			name: HudsonMetricName,
			value: number,
			tags: Readonly<Record<string, string>>,
		): Effect.Effect<Readonly<Record<string, string>> | undefined> =>
			Effect.gen(function* () {
				if (!Number.isFinite(value)) return undefined;
				const clamped = Math.max(0, value);
				const clean: Record<string, string> = {};
				for (const [key, tag] of Object.entries(tags)) clean[key] = redactor.diagnostic(tag);
				yield* Metric.update(Metric.withAttributes(instrument, clean), clamped);
				yield* recordMetricEffect(name, clamped, clean);
				return clean;
			});

		const service: ObservabilityService = {
			tracer,
			withTracer: (effect) => Effect.provideService(effect, Tracer.Tracer, tracer),
			withSpan: (name, effect, options) =>
				Effect.withSpan(effect, name, options).pipe(Effect.provideService(Tracer.Tracer, tracer)),
			observeSspCall: (request, effect) => {
				const external = extractExternalSpan(request.trace);
				const method = isSspMethodName(request.method) ? request.method : "unknown";
				return Effect.withSpan(
					effect.pipe(
						Effect.tap((res) => {
							const failed = res !== null && typeof res === "object" && "error" in res;
							return Effect.annotateCurrentSpan("outcome", failed ? "error" : "ok");
						}),
						Effect.tapError(() => Effect.annotateCurrentSpan("outcome", "error")),
						Effect.onInterrupt(() => Effect.annotateCurrentSpan("outcome", "aborted")),
					),
					"hudson.rpc",
					{
						kind: "server",
						...(external ? { parent: external } : {}),
						attributes: { carrier: "ssp", method },
					},
				).pipe(Effect.provideService(Tracer.Tracer, tracer));
			},
			observeWake: (wake, effect) =>
				Effect.withSpan(effect, "hudson.wake", {
					attributes: {
						cause: wake.cause,
						queued_ms: Math.max(0, nowMs() - wake.queuedAtMs),
					},
				}).pipe(Effect.provideService(Tracer.Tracer, tracer)),
			observeRun: (runScope, effect) =>
				Effect.withSpan(
					effect.pipe(
						Effect.tap((res) => Effect.annotateCurrentSpan("outcome", res.status)),
						Effect.tapError(() => Effect.annotateCurrentSpan("outcome", "error")),
					),
					"hudson.run",
					{
						attributes: {
							"hudson.thread.id": runScope.thread,
							"hudson.host.id": runScope.host,
							"hudson.role": runScope.role,
							"thread.id": runScope.thread,
							"host.id": runScope.host,
							role: runScope.role,
							model: runScope.model,
							...(runScope.project
								? { "hudson.project.id": runScope.project, "project.id": runScope.project }
								: {}),
						},
					},
				).pipe(Effect.provideService(Tracer.Tracer, tracer)),
			recordMetric: recordMetricEffect,
			recordPublishToPaint: (ms, surface) =>
				recordInstrument(R22Instruments.publishToPaintMs, "hudson.ui.publish_to_paint_ms", ms, {
					surface,
				}),
			recordCommitToDurableAck: (ms, profile, operation) =>
				recordInstrument(
					R22Instruments.commitToDurableAckMs,
					"hudson.store.commit_to_durable_ack_ms",
					ms,
					{ profile, operation },
				),
			recordRingRetainedBytes: (bytes, ring) =>
				recordInstrument(R22Instruments.ringRetainedBytes, "hudson.ring.retained_bytes", bytes, {
					ring,
				}),
			recordRingStaleRecovery: (ring, reason) =>
				recordInstrument(R22Instruments.ringStaleRecovery, "hudson.ring.stale_recovery", 1, {
					ring,
					reason,
				}),
			recordAllocationBytes: (bytes, component) =>
				recordInstrument(
					R22Instruments.allocationsBytes,
					"hudson.runtime.allocations_bytes",
					bytes,
					{
						component,
					},
				),
			recordStoreLatency: (ms, operation, profile) =>
				recordInstrument(R22Instruments.storeLatencyMs, "hudson.store.latency_ms", ms, {
					operation,
					profile,
				}),
			recordSandboxLatency: (ms, operation = "spawn") =>
				recordInstrument(R22Instruments.sandboxLatencyMs, "hudson.sandbox.latency_ms", ms, {
					operation,
				}).pipe(
					Effect.flatMap((tags) =>
						tags?.operation === "spawn"
							? recordMetricEffect("hudson.sandbox.spawn_ms", Math.max(0, ms), {})
							: Effect.void,
					),
				),
			recordJudgeLatency: (ms, outcome) =>
				recordInstrument(R22Instruments.judgeLatencyMs, "hudson.judge.latency_ms", ms, {
					outcome,
				}).pipe(
					Effect.flatMap((tags) =>
						tags ? recordMetricEffect("hudson.guard.judged", Math.max(0, ms), tags) : Effect.void,
					),
				),
			recordLoopDelay: (ms) =>
				Effect.gen(function* () {
					if (!Number.isFinite(ms) || ms < 0) return;
					const current = process.resourceUsage();
					yield* Metric.update(R22Instruments.daemonLoopDelayMs, ms);
					yield* recordMetricEffect("hudson.daemon.loop_delay", ms, {});
					if (ms > 1_000) {
						const cpuMs =
							(current.userCPUTime -
								previousResourceUsage.userCPUTime +
								current.systemCPUTime -
								previousResourceUsage.systemCPUTime) /
							1_000;
						const pageFaults =
							current.majorPageFault +
							current.minorPageFault -
							previousResourceUsage.majorPageFault -
							previousResourceUsage.minorPageFault;
						yield* Effect.withSpan(Effect.void, "hudson.event_loop.stall", {
							attributes: { ms, cpu_ms: cpuMs, page_faults: pageFaults },
						}).pipe(Effect.provideService(Tracer.Tracer, tracer));
					}
					previousResourceUsage = current;
				}),
			ingestBatch: (batch, thread) =>
				Effect.gen(function* () {
					for (const span of batch.spans) {
						const clean = sanitizeSpanRecord(span, thread, redactor);
						if (clean) enqueueSpan(clean);
					}
					for (const metric of batch.metrics) {
						const clean = sanitizeMetricRecord(metric, redactor);
						if (clean) enqueueMetric(clean);
					}
					if (spanBuffer.length > 0 || metricBuffer.size > 0) {
						yield* armFlushTimer;
					}
				}),
			flush: () => flushEffect,
			querySpans: querySpansEffect,
			findTraces: findTracesEffect,
			getTrace: getTraceEffect,
			queryMetrics: queryMetricsEffect,
			queryToolFailures: queryToolFailuresEffect,
			liveTail: (threadId) => {
				const spans = Array.from(liveSpans.values()).filter(
					(span) =>
						threadId === undefined ||
						span.attributes["hudson.thread.id"] === undefined ||
						span.attributes["hudson.thread.id"] === threadId,
				);
				return {
					...(threadId ? { threadId } : {}),
					epoch: tailEpoch,
					rev: tailRev,
					incomplete: tailIncomplete,
					spans,
				};
			},
			snapshotLocalMetrics: () =>
				Effect.gen(function* () {
					const effectMetrics = yield* Metric.snapshot;
					const recentRollups = yield* queryMetricsEffect({ limit: 100 });
					return {
						capturedAtMs: nowMs(),
						effectMetrics,
						recentRollups,
						droppedSpans: droppedCount,
						storageLatched: latched,
					};
				}),
			droppedSpans: () => droppedCount,
			storageLatched: () => latched,
		};

		return service;
	});
}

export function ObservabilityLive(
	config: ObservabilityConfig = {},
): Layer.Layer<Observability, ObservabilityError, Redactor> {
	return Layer.effect(Observability, makeObservability(config));
}
