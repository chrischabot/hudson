import * as Effect from "effect/Effect";
import { browserOperatorNames } from "../executive-mounts.ts";
import {
	ALL_FIXED_TOOL_NAMES,
	CORE_TOOL_NAMES,
	type FixedToolName,
	type RegisteredTool,
	type ToolExecutionContext,
	ToolExecutionError,
	type ToolExecutionResult,
	type ToolPolicyMetadata,
} from "../types.ts";
import { FIXED_TOOL_CATALOGUE } from "./catalogue.ts";
import { closedObject, HELPER_PARAMETERS, STR_ARRAY } from "./catalogue-helpers.ts";
import { executeComparePathsTool, executeListFilesTool } from "./files.ts";
import { executeGrepTool } from "./grep.ts";
import { executeApplyPatchTool } from "./patch.ts";
import { validatePresentationArguments } from "./presentation.ts";
import { executeReadTool, executeViewImageTool } from "./read.ts";
import type { FixedToolSpec, ToolPortHandler, ToolRuntimePorts } from "./types.ts";

function buildPolicyMetadata(spec: FixedToolSpec): ToolPolicyMetadata {
	return {
		replay: spec.replay,
		namespace: spec.namespace,
		tags: spec.tags,
		signature: spec.signature,
		deferred: spec.deferred,
		...(spec.readOnly !== undefined ? { readOnly: spec.readOnly } : {}),
		...(spec.untrusted !== undefined ? { untrusted: spec.untrusted } : {}),
	};
}

function portForNamespace(
	namespace: string,
	ports: ToolRuntimePorts | undefined,
): ToolPortHandler | undefined {
	if (!ports) return undefined;
	switch (namespace) {
		case "command":
			return ports.command;
		case "coordination":
			return ports.coordination;
		case "threads":
			return ports.threads;
		case "discovery":
			return ports.discovery;
		case "skills":
			return ports.skills;
		case "settings":
			return ports.settings;
		case "source_control":
			return ports.scm;
		case "history":
			return ports.history;
		case "presentation":
			return ports.presentation;
		case "browser":
			return ports.browser;
		case "connectors":
			return ports.connectors;
		case "secrets":
			return ports.secrets;
		case "web":
			return ports.web;
		case "website":
			return ports.website;
		case "fixtures":
			return ports.fixtures;
		default:
			return undefined;
	}
}

function makeFixedRegisteredTool(source: FixedToolSpec, ports?: ToolRuntimePorts): RegisteredTool {
	const spec =
		source.name === "spawn_agent" && ports?.ordinaryHelpers
			? {
					...source,
					description:
						"Start a helper in this workspace. Only workers can write and must receive write_paths. A browser helper reads and operates pages.",
					parameters: closedObject(
						{
							...HELPER_PARAMETERS,
							agent_type: {
								type: "string",
								enum: [...HELPER_PARAMETERS.agent_type.enum, "browser"],
							},
							write_paths: STR_ARRAY,
						},
						["message"],
					),
					signature:
						"spawn_agent(args: { message: string; task_name?: string; agent_type?: 'explorer' | 'worker' | 'reviewer' | 'verifier' | 'specialist' | 'browser'; write_paths?: string[] }): Promise<HelperHandle>;",
				}
			: source;
	const workspace = ports?.readSaved
		? { ...ports.workspace, readSaved: ports.readSaved }
		: ports?.workspace;
	const execute = (
		args: Record<string, unknown>,
		ctx: ToolExecutionContext,
	): Effect.Effect<ToolExecutionResult, ToolExecutionError> => {
		switch (spec.name) {
			case "read":
				return executeReadTool(args, ctx, workspace);
			case "view_image":
				return executeViewImageTool(args, ctx, workspace);
			case "apply_patch":
				return executeApplyPatchTool(args, ctx, workspace);
			case "grep":
				return executeGrepTool(args, ctx, workspace);
			case "list_files":
				return executeListFilesTool(args, ctx, workspace);
			case "compare_paths":
				return executeComparePathsTool(args, ctx, workspace);
			case "fixture_echo": {
				const text = typeof args.text === "string" ? args.text : "";
				return Effect.succeed({
					content: [{ type: "text", text }],
					structured: { text },
				});
			}
			case "html_render":
			case "ui_render":
			case "suggest_replies": {
				const toolName = spec.name;
				return Effect.gen(function* () {
					yield* validatePresentationArguments(toolName, args);
					const handler = portForNamespace(spec.namespace, ports);
					if (!handler) {
						return yield* new ToolExecutionError({
							code: "unavailable",
							toolName,
							message: `Port for "${spec.namespace}" (${toolName}) is not mounted.`,
						});
					}
					return yield* handler(toolName, args, ctx);
				});
			}
			default: {
				const handler = portForNamespace(spec.namespace, ports);
				if (!handler) {
					return Effect.fail(
						new ToolExecutionError({
							code: "unavailable",
							toolName: spec.name,
							message: `Port for "${spec.namespace}" (${spec.name}) is not mounted.`,
						}),
					);
				}
				return handler(spec.name, args, ctx);
			}
		}
	};

	return {
		name: spec.name,
		description: spec.description,
		parameters: spec.parameters,
		...(spec.strict !== undefined ? { strict: spec.strict } : {}),
		...(spec.kind !== undefined ? { kind: spec.kind } : {}),
		...(spec.grammar !== undefined ? { grammar: spec.grammar } : {}),
		policy: buildPolicyMetadata(spec),
		...(spec.resolveReplay !== undefined ? { resolveReplay: spec.resolveReplay } : {}),
		execute: (args, ctx) =>
			!spec.readOnly && ports?.authorizeEffect
				? ports.authorizeEffect(spec.name, ctx).pipe(
						Effect.andThen(() => execute(args, ctx)),
						Effect.tap((result) =>
							!result.isError && ports.recordEffectProgress
								? ports.recordEffectProgress(spec.name, ctx).pipe(Effect.ignore)
								: Effect.void,
						),
					)
				: execute(args, ctx),
	};
}

const ERRAND_DEFERRED_CORE_NAMES = new Set<FixedToolName>([
	"spawn_agent",
	"send_input",
	"close_agent",
	"request_user_input",
	"update_plan",
]);

export function createCoreLocalTools(
	ports?: ToolRuntimePorts,
	presentation = false,
	deferForErrand = false,
): readonly RegisteredTool[] {
	const coreAndLocalNames: readonly FixedToolName[] = [
		...CORE_TOOL_NAMES,
		...(ports?.coordination ? (["submit_plan"] as const) : []),
		...(presentation ? (["ui_render", "html_render", "suggest_replies"] as const) : []),
		"view_image",
		"list_files",
		"compare_paths",
		...(ports?.history ? (["context_checkpoint"] as const) : []),
		...(ports?.discovery ? (["call_tool"] as const) : []),
		...(ports?.scm
			? ([
					"workspace_status",
					"workspace_diff",
					"publish",
					"change_request_read",
					"change_request_comment",
					"change_request_update",
					"change_request_merge",
					"watch_change_request",
					"workspace_sync",
					"workspace_handoff",
					"action_run",
					"action_stop",
					"action_logs",
					"code_intel",
				] as const)
			: []),
	];
	return coreAndLocalNames.map((name) =>
		makeFixedRegisteredTool(
			(presentation && FIXED_TOOL_CATALOGUE[name].namespace === "presentation") ||
				name === "call_tool"
				? { ...FIXED_TOOL_CATALOGUE[name], deferred: false }
				: name === "workspace_status" ||
						name === "workspace_diff" ||
						(deferForErrand && ERRAND_DEFERRED_CORE_NAMES.has(name))
					? { ...FIXED_TOOL_CATALOGUE[name], deferred: true }
					: FIXED_TOOL_CATALOGUE[name],
			ports,
		),
	);
}

export function createLocalHistoryReadTools(ports?: ToolRuntimePorts): readonly RegisteredTool[] {
	if (!ports?.history) return [];
	return (["history_search", "history_read"] as const).map((name) =>
		makeFixedRegisteredTool(FIXED_TOOL_CATALOGUE[name], ports),
	);
}

export function createAllFixedTools(ports?: ToolRuntimePorts): readonly RegisteredTool[] {
	return ALL_FIXED_TOOL_NAMES.map((name) =>
		makeFixedRegisteredTool(FIXED_TOOL_CATALOGUE[name], ports),
	);
}

export const createBrowserOperatorTools = (ports?: ToolRuntimePorts): readonly RegisteredTool[] =>
	ALL_FIXED_TOOL_NAMES.filter((name) => browserOperatorNames.includes(name)).map((name) =>
		makeFixedRegisteredTool(FIXED_TOOL_CATALOGUE[name], ports),
	);
