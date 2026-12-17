import { sha256Hex } from "@hudson/protocol/canonical";
import { RP_TELEMETRY_CONTENT_LIMIT } from "@hudson/protocol/rp";
import {
	type DaemonSessionService,
	makeRpFault,
	type RpFaultError,
	type RpReply,
} from "@hudson/runner/rp";
import type { RunnerHooks } from "@hudson/runner/types";
import type { ThreadJournalService } from "@hudson/store/journal";
import {
	type DiagnosticLogService,
	type LogFields,
	type LogLevel,
	POLICY_REGISTRATION_MESSAGE,
} from "@hudson/telemetry/log";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

type ContentKind = "input" | "output" | "tool_arguments" | "tool_result";
type Capture = "NO_CONTENT" | "SPAN_ONLY" | "EVENT_ONLY" | "SPAN_AND_EVENT";

const SETTINGS_TTL_MS = 1_000;
const MAX_IN_FLIGHT = 16;
const CaptureSettings = Schema.Struct({
	capture: Schema.Literals(["NO_CONTENT", "SPAN_ONLY", "EVENT_ONLY", "SPAN_AND_EVENT"]),
});
const ThreadQuery = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("meta") }),
	Schema.Struct({ kind: Schema.Literal("offer") }),
	Schema.Struct({
		kind: Schema.Literal("page"),
		title: Schema.NonEmptyString,
		after: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
		through: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
	}),
]);
const encoder = new TextEncoder();

export const RUNNER_LOG_MESSAGES = [
	"runner.started",
	"model.request",
	"model.response",
	"tool.started",
	"tool.finished",
	"run.finished",
	POLICY_REGISTRATION_MESSAGE,
] as const;
export type RunnerLogMessage = (typeof RUNNER_LOG_MESSAGES)[number];

const traceparent = (threadId: string, conversationId: number, taskId: number, span: string) => {
	const trace = sha256Hex(`${threadId}:${conversationId}:${taskId}`).slice(0, 32);
	return `00-${trace}-${sha256Hex(`${trace}:${span}`).slice(0, 16)}-01`;
};

export const makeRunnerTelemetry = (input: {
	readonly threadId: string;
	readonly journal: ThreadJournalService;
	readonly session: () => DaemonSessionService | undefined;
	readonly scope: Scope.Scope;
	readonly log?: DiagnosticLogService<RunnerLogMessage>;
}) => {
	const note = (level: LogLevel, message: RunnerLogMessage, fields: LogFields) =>
		Effect.sync(() => {
			try {
				input.log?.write(level, message, fields);
			} catch {}
		});
	let capture: Capture = "NO_CONTENT";
	let readAt = Number.NEGATIVE_INFINITY;
	let inFlight = 0;
	const refresh = Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;
		if (now - readAt < SETTINGS_TTL_MS) return capture;
		readAt = now;
		const session = input.session();
		if (!session) {
			capture = "NO_CONTENT";
			return capture;
		}
		capture = yield* session.call("telemetry.export.settings", {}, { timeoutMs: 1_000 }).pipe(
			Effect.flatMap((reply) => Schema.decodeUnknownEffect(CaptureSettings)(reply.header.result)),
			Effect.map((settings) => settings.capture),
			Effect.orElseSucceed((): Capture => "NO_CONTENT"),
		);
		return capture;
	});
	const send = (
		kind: ContentKind,
		data: unknown,
		at: { readonly conversationId: number; readonly taskId: number; readonly span: string },
	) =>
		Effect.gen(function* () {
			const mode = yield* refresh;
			const session = input.session();
			if (!session || mode === "NO_CONTENT" || inFlight >= MAX_IN_FLIGHT) return;
			const text = JSON.stringify(data);
			if (text === undefined) return;
			const body = encoder.encode(text);
			if (body.byteLength === 0 || body.byteLength > RP_TELEMETRY_CONTENT_LIMIT) return;
			inFlight += 1;
			yield* session
				.call(
					"telemetry.export.content",
					{
						kind,
						traceparent: traceparent(input.threadId, at.conversationId, at.taskId, at.span),
					},
					{ body, timeoutMs: 1_000 },
				)
				.pipe(
					Effect.ignore,
					Effect.ensuring(
						Effect.sync(() => {
							inFlight -= 1;
						}),
					),
					Effect.forkIn(input.scope),
				);
		});
	const hooks: RunnerHooks = {
		beforeRequest: ({ conversationId, taskId, request }) =>
			note("DEBUG", "model.request", {
				taskId,
				conv: conversationId,
				span: `request:${request.requestId}`,
				count: request.messages.length,
			}).pipe(
				Effect.andThen(
					send("input", request.messages, {
						conversationId,
						taskId,
						span: `request:${request.requestId}`,
					}),
				),
				Effect.as(request),
			),
		afterResponse: ({ conversationId, taskId, response }) =>
			note("DEBUG", "model.response", {
				taskId,
				conv: conversationId,
				span: `response:${response.responseId}`,
				count: response.toolCalls.length,
			}).pipe(
				Effect.andThen(
					send(
						"output",
						{ text: response.text, toolCalls: response.toolCalls },
						{ conversationId, taskId, span: `response:${response.responseId}` },
					),
				),
			),
		beforeTool: ({ conversationId, taskId, callId, toolName, args }) =>
			note("DEBUG", "tool.started", {
				taskId,
				conv: conversationId,
				tool: toolName,
				span: `tool:${callId}`,
			}).pipe(
				Effect.andThen(
					send("tool_arguments", args, { conversationId, taskId, span: `tool:${callId}` }),
				),
				Effect.as({ action: "run" as const }),
			),
		afterTool: ({ conversationId, taskId, callId, toolName, result }) =>
			note(result.isError ? "INFO" : "DEBUG", "tool.finished", {
				taskId,
				conv: conversationId,
				tool: toolName,
				span: `result:${callId}`,
				...(result.isError ? { err: { kind: "tool_error", message: toolName } } : {}),
			}).pipe(
				Effect.andThen(
					send(
						"tool_result",
						{
							content: result.content,
							...(result.isError ? { isError: true } : {}),
							...(result.structured ? { structured: result.structured } : {}),
						},
						{ conversationId, taskId, span: `result:${callId}` },
					),
				),
				Effect.as(result),
			),
		afterRun: ({ conversationId, taskId, outcome }) =>
			note("DEBUG", "run.finished", {
				taskId,
				conv: conversationId,
				...(outcome === "done" ? {} : { err: { kind: "run", message: outcome } }),
			}),
	};
	const requests: Readonly<
		Record<string, (params: unknown) => Effect.Effect<RpReply, RpFaultError>>
	> = {
		"diagnostics.ring": () =>
			Effect.sync(
				(): RpReply =>
					input.log
						? { result: { available: true }, body: Uint8Array.from(input.log.debugSnapshot()) }
						: { result: { available: false } },
			),
		"diagnostics.thread": (params) =>
			Effect.gen(function* () {
				const query = yield* Schema.decodeUnknownEffect(ThreadQuery)(params).pipe(
					Effect.mapError((error) =>
						makeRpFault(-32602, error.message, { code: "invalid_params" }),
					),
				);
				const [{ readBundleThread }, { bunSqliteToSqlExecutor }, { ThreadId }] =
					yield* Effect.promise(() =>
						Promise.all([
							import("@hudson/telemetry/bundle"),
							import("@hudson/store/sqlite"),
							import("@hudson/protocol/ids"),
						]),
					);
				const executor = bunSqliteToSqlExecutor(input.journal.connection);
				const body = yield* readBundleThread(
					{ readTransaction: executor.readTransaction ?? executor.transaction },
					Schema.decodeUnknownSync(ThreadId)(input.threadId),
					query,
				).pipe(
					Effect.mapError((error) => makeRpFault(-32603, error.message, { code: error.code })),
				);
				return {
					result: { kind: body.kind },
					body: encoder.encode(JSON.stringify(body)),
				};
			}),
	};
	return { hooks, requests };
};
