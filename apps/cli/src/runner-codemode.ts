import type {
	CodeModeRuntimeService,
	RegisteredTool,
	ToolExecutionResult,
	ToolRegistryService,
} from "@hudson/agent/types";
import { ToolExecutionError } from "@hudson/agent/types";
import {
	type NestedCallExecutionOutcome,
	openCodeModeJournalSession,
	runDurableCodeMode,
} from "@hudson/runner/codemode-journal";
import type { CommandJournalServiceContract } from "@hudson/runner/commands";
import type { RunnerError, RunnerHooks } from "@hudson/runner/types";
import type { ThreadJournalService } from "@hudson/store/journal";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { reattachCommand } from "./runner-ports/commands.ts";

export interface CodeModeHost {
	readonly tools: ToolRegistryService;
	readonly openCodeModeRuntime: () => Effect.Effect<CodeModeRuntimeService, RunnerError>;
}

const EXEC_PARAMETERS = {
	type: "object",
	properties: {
		source: {
			type: "string",
			description: "Async TS/JS body calling `tools.<name>(args)` and returning the result.",
		},
	},
	required: ["source"],
	additionalProperties: false,
};

const failed = (message: string, code: ToolExecutionError["code"] = "failed") =>
	new ToolExecutionError({ code, toolName: "exec", message });

export const makeCodeModeExec = (deps: {
	readonly journal: ThreadJournalService;
	readonly commands: CommandJournalServiceContract;
	readonly host: () => CodeModeHost | undefined;
	readonly hooks: Pick<RunnerHooks, "beforeTool" | "afterTool">;
}): RegisteredTool => {
	let worker: CodeModeRuntimeService | undefined;
	return {
		name: "exec",
		description:
			"Run durable QuickJS Code Mode script chaining/batching tool calls without duplicate replay.",
		parameters: EXEC_PARAMETERS,
		kind: "function",
		policy: { namespace: "code", replay: "idempotent" },
		execute: (args, ctx) =>
			Effect.scoped(
				Effect.gen(function* () {
					const source = args.source;
					if (typeof source !== "string" || source.trim() === "")
						return yield* failed("Code Mode requires a script source.", "invalid_arguments");
					const host = deps.host();
					if (!host)
						return yield* failed("Code Mode is unavailable in this runner.", "unavailable");
					worker ??= yield* host
						.openCodeModeRuntime()
						.pipe(Effect.mapError((error) => failed(error.message, "unavailable")));
					const runtime = worker;
					const nested = (yield* host.tools.listAll()).filter((tool) => tool.name !== "exec");
					const replay = new Map(nested.map((tool) => [tool.name, tool.policy.replay]));
					const session = yield* openCodeModeJournalSession({
						threadId: ctx.threadId,
						conversationId: ctx.conversationId,
						parentTaskId: ctx.taskId,
						parentCallId: ctx.callId,
						runId: `exec:${ctx.callId}`,
						journal: deps.journal,
					}).pipe(Effect.mapError((error) => failed(error.message)));
					const nestedCallId = (callId: string) => `${ctx.callId}/${callId}`;
					const result = yield* runDurableCodeMode({
						runtime,
						session,
						request: {
							source,
							allowedTools: [...replay.keys()],
							...(ctx.signal ? { signal: ctx.signal } : {}),
						},
						resolveReplayClass: (call) => replay.get(call.toolName) ?? "unrepeatable",
						execute: (call) =>
							Effect.gen(function* () {
								const callId = nestedCallId(call.call.callId);
								const verdict = deps.hooks.beforeTool
									? yield* deps.hooks
											.beforeTool({
												conversationId: ctx.conversationId,
												taskId: call.taskId,
												callId,
												toolName: call.call.toolName,
												args: call.call.args,
												replayClass: call.replayClass,
											})
											.pipe(Effect.mapError((error) => failed(error.message)))
									: ({ action: "run" } as const);
								if (verdict.action === "deny")
									return {
										content: [{ type: "text" as const, text: verdict.reason }],
										isError: true,
										structured: { code: "denied", toolName: call.call.toolName },
									} satisfies ToolExecutionResult;
								if (verdict.action === "park")
									return {
										_tag: "Park",
										park: {
											interactionId: verdict.interactionId,
											kind:
												typeof verdict.payload.kind === "string"
													? verdict.payload.kind
													: "approval",
											audience:
												typeof verdict.payload.audience === "string"
													? verdict.payload.audience
													: "owner",
											urgency:
												typeof verdict.payload.urgency === "string"
													? verdict.payload.urgency
													: "blocking",
											payload: verdict.payload,
											wait: call.call.wait,
										},
									} satisfies NestedCallExecutionOutcome;
								const output = yield* host.tools
									.invoke(call.call.toolName, call.call.args, {
										...ctx,
										taskId: call.taskId,
										callId,
										parentCallId: ctx.callId,
										effectKey: call.effectKey,
										isRecovery: call.isRecovery,
									})
									.pipe(
										Effect.mapError((error) =>
											error._tag === "ToolExecutionError" ? error : failed(error.message),
										),
									);
								return deps.hooks.afterTool
									? yield* deps.hooks
											.afterTool({
												conversationId: ctx.conversationId,
												taskId: call.taskId,
												callId,
												toolName: call.call.toolName,
												replayClass: call.replayClass,
												result: output,
											})
											.pipe(Effect.mapError((error) => failed(error.message)))
									: output;
							}),
						reattachNestedCall: (_effectKey, record) =>
							Effect.gen(function* () {
								const command = yield* deps.journal
									.read((tx) =>
										tx.get<{ cmd_id: string }>(
											"SELECT cmd_id FROM thread_commands WHERE task_id = ? AND call_id = ? ORDER BY started_ms DESC LIMIT 1",
											record.taskId,
											nestedCallId(record.input.callId),
										),
									)
									.pipe(Effect.mapError((error) => failed(error.message, "reattach_lost")));
								if (!command) return Option.none();
								return Option.fromNullishOr(
									yield* reattachCommand(deps.commands, {
										toolName: record.input.toolName,
										args: record.input.args,
										command: { cmdId: command.cmd_id },
									}),
								);
							}),
					}).pipe(Effect.mapError((error) => failed(error.message)));
					const returned =
						result.returnValue === undefined
							? ""
							: typeof result.returnValue === "string"
								? result.returnValue
								: JSON.stringify(result.returnValue);
					const render = (output: string) =>
						[output, returned].filter((part) => part !== "").join("\n");
					const text = render(result.output);
					return {
						content: [
							{
								type: "text" as const,
								text: result.yieldUnsupportedNotice
									? `${text}\n[yield_unsupported] Code Mode finished in the foreground.`
									: text,
							},
						],
						...(result.yieldUnsupportedNotice ? { details: { yield_unsupported: true } } : {}),
						...(result.fullOutput === undefined ? {} : { fullText: render(result.fullOutput) }),
						structured: {
							nestedCalls: result.nestedCalls.map((call) => ({ ...call })),
						},
						truncated: result.truncated,
					};
				}),
			),
	};
};

export const codeModeSection = (
	tools?: readonly {
		readonly name: string;
		readonly description: string;
		readonly parameters: Record<string, unknown>;
		readonly kind?: "function" | "custom" | "hosted";
		readonly policy: { readonly namespace: string };
	}[],
) =>
	Effect.promise(async () => {
		const [{ renderCodeModeSection }, { createCoreLocalTools }] = await Promise.all([
			import("@hudson/agent/codemode"),
			import("@hudson/agent/tools"),
		]);
		const source = (tools ?? createCoreLocalTools()).filter((tool) => tool.name !== "exec");
		return renderCodeModeSection(
			source.map((tool) => ({
				name: tool.name,
				description: tool.description,
				parameters: tool.parameters,
				namespace: tool.policy.namespace,
				...(tool.kind !== undefined ? { kind: tool.kind } : {}),
			})),
		);
	});
