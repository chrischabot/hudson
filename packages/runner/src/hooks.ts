import type { ToolExecutionResult } from "@hudson/agent/types";
import type { InferenceRequest } from "@hudson/inference/types";
import type { ConversationId } from "@hudson/protocol/ids";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type {
	CrashCutStage,
	HookAfterResponseInput,
	HookAfterToolInput,
	HookAfterToolsInput,
	HookBeforeRequestInput,
	HookBeforeToolInput,
	HookBeforeToolVerdict,
	RunnerError,
	RunnerHooks,
	RunOutcomeKind,
} from "./types.ts";

export interface NamedRunnerHooks {
	readonly name: string;
	readonly hooks: RunnerHooks;
}

interface HookAfterToolsAggregate {
	readonly terminate: boolean;
	readonly handoffText?: string;
}

interface HookAfterRunInput {
	readonly conversationId: ConversationId;
	readonly taskId: number;
	readonly outcome: RunOutcomeKind;
	readonly answerEntryId?: number;
}

export interface HookRegistry {
	readonly register: (name: string, hooks: RunnerHooks) => Effect.Effect<void>;
	readonly unregister: (name: string) => Effect.Effect<boolean>;
	readonly listNames: () => Effect.Effect<readonly string[]>;
	readonly snapshot: () => Effect.Effect<RunnerHooks>;
	readonly runBeforeRequest: (
		input: HookBeforeRequestInput,
	) => Effect.Effect<InferenceRequest, RunnerError>;
	readonly runAfterResponse: (input: HookAfterResponseInput) => Effect.Effect<void, RunnerError>;
	readonly runBeforeTool: (
		input: HookBeforeToolInput,
	) => Effect.Effect<HookBeforeToolVerdict, RunnerError>;
	readonly runAfterTool: (
		input: HookAfterToolInput,
	) => Effect.Effect<ToolExecutionResult, RunnerError>;
	readonly runAfterTools: (
		input: HookAfterToolsInput,
	) => Effect.Effect<HookAfterToolsAggregate, RunnerError>;
	readonly runAfterRun: (input: HookAfterRunInput) => Effect.Effect<void, RunnerError>;
	readonly runCrashCut: (stage: CrashCutStage) => Effect.Effect<void>;
}

export class RunnerHookRegistry extends Context.Service<RunnerHookRegistry, HookRegistry>()(
	"@hudson/runner/RunnerHookRegistry",
) {}

const EMPTY_RUNNER_HOOKS: RunnerHooks = Object.freeze({});

function isNamedRunnerHooks(entry: RunnerHooks | NamedRunnerHooks): entry is NamedRunnerHooks {
	return (
		typeof entry === "object" &&
		entry !== null &&
		"name" in entry &&
		typeof entry.name === "string" &&
		"hooks" in entry &&
		typeof entry.hooks === "object" &&
		entry.hooks !== null
	);
}

function mergeMemoRecords(
	base: Record<string, unknown> | undefined,
	patch: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	if (base === undefined && patch === undefined) return undefined;
	if (base === undefined) return { ...patch };
	if (patch === undefined) return { ...base };
	return { ...base, ...patch };
}

function composeRunnerHooks(list: readonly RunnerHooks[]): RunnerHooks {
	const extensions = list.filter((item): item is RunnerHooks => item !== undefined);
	if (extensions.length === 0) {
		return EMPTY_RUNNER_HOOKS;
	}
	const single = extensions.length === 1 ? extensions[0] : undefined;
	if (single !== undefined) {
		return single;
	}

	const beforeRequestHooks = extensions.flatMap((ext) =>
		ext.beforeRequest ? [ext.beforeRequest] : [],
	);
	const afterResponseHooks = extensions.flatMap((ext) =>
		ext.afterResponse ? [ext.afterResponse] : [],
	);
	const beforeToolHooks = extensions.flatMap((ext) => (ext.beforeTool ? [ext.beforeTool] : []));
	const afterToolHooks = extensions.flatMap((ext) => (ext.afterTool ? [ext.afterTool] : []));
	const afterToolsHooks = extensions.flatMap((ext) => (ext.afterTools ? [ext.afterTools] : []));
	const afterRunHooks = extensions.flatMap((ext) => (ext.afterRun ? [ext.afterRun] : []));
	const crashCutHooks = extensions.flatMap((ext) => (ext.onCrashCut ? [ext.onCrashCut] : []));

	const composed: {
		beforeRequest?: NonNullable<RunnerHooks["beforeRequest"]>;
		afterResponse?: NonNullable<RunnerHooks["afterResponse"]>;
		beforeTool?: NonNullable<RunnerHooks["beforeTool"]>;
		afterTool?: NonNullable<RunnerHooks["afterTool"]>;
		afterTools?: NonNullable<RunnerHooks["afterTools"]>;
		afterRun?: NonNullable<RunnerHooks["afterRun"]>;
		onCrashCut?: NonNullable<RunnerHooks["onCrashCut"]>;
	} = {};

	if (beforeRequestHooks.length > 0) {
		composed.beforeRequest = (input) =>
			Effect.gen(function* () {
				let current = input.request;
				for (const fn of beforeRequestHooks) {
					current = yield* fn({
						conversationId: input.conversationId,
						taskId: input.taskId,
						request: current,
					});
				}
				return current;
			});
	}

	if (afterResponseHooks.length > 0) {
		composed.afterResponse = (input) =>
			Effect.gen(function* () {
				for (const fn of afterResponseHooks) {
					yield* fn(input);
				}
			});
	}

	if (beforeToolHooks.length > 0) {
		composed.beforeTool = (input) =>
			Effect.gen(function* () {
				// invariant(03-hudson-durable-engine-effect-v4-architecture §4.1): preserve and accumulate durable memo fields across ordered beforeTool hooks while stopping at the first park or deny verdict.
				let mergedMemo = mergeMemoRecords(input.memo, undefined);
				for (const fn of beforeToolHooks) {
					const verdict = yield* fn({
						conversationId: input.conversationId,
						taskId: input.taskId,
						callId: input.callId,
						toolName: input.toolName,
						args: input.args,
						replayClass: input.replayClass,
						...(mergedMemo !== undefined ? { memo: mergedMemo } : {}),
					});
					mergedMemo = mergeMemoRecords(mergedMemo, verdict.memo);
					if (verdict.action === "park") {
						return {
							action: "park" as const,
							interactionId: verdict.interactionId,
							payload: verdict.payload,
							...(mergedMemo !== undefined ? { memo: mergedMemo } : {}),
						};
					}
					if (verdict.action === "deny") {
						return {
							action: "deny" as const,
							reason: verdict.reason,
							...(mergedMemo !== undefined ? { memo: mergedMemo } : {}),
						};
					}
				}
				return {
					action: "run" as const,
					...(mergedMemo !== undefined ? { memo: mergedMemo } : {}),
				};
			});
	}

	if (afterToolHooks.length > 0) {
		composed.afterTool = (input) =>
			Effect.gen(function* () {
				let current = input.result;
				for (const fn of afterToolHooks) {
					current = yield* fn({
						conversationId: input.conversationId,
						taskId: input.taskId,
						callId: input.callId,
						toolName: input.toolName,
						replayClass: input.replayClass,
						result: current,
					});
				}
				return current;
			});
	}

	if (afterToolsHooks.length > 0) {
		composed.afterTools = (input) =>
			Effect.gen(function* () {
				let terminate = false;
				let handoffText: string | undefined;
				for (const fn of afterToolsHooks) {
					const vote = yield* fn(input);
					if (vote.terminate === true) {
						terminate = true;
					}
					if (vote.handoffText !== undefined) {
						handoffText = vote.handoffText;
					}
				}
				return {
					...(terminate ? { terminate: true } : {}),
					...(handoffText !== undefined ? { handoffText } : {}),
				};
			});
	}

	if (afterRunHooks.length > 0) {
		composed.afterRun = (input) =>
			Effect.gen(function* () {
				for (const fn of afterRunHooks) {
					yield* fn(input);
				}
			});
	}

	if (crashCutHooks.length > 0) {
		composed.onCrashCut = (stage) =>
			Effect.gen(function* () {
				for (const fn of crashCutHooks) {
					yield* fn(stage);
				}
			});
	}

	return composed;
}

export function createHookRegistry(
	initial?: readonly (RunnerHooks | NamedRunnerHooks)[],
): Effect.Effect<HookRegistry> {
	return Effect.gen(function* () {
		const normalized: NamedRunnerHooks[] = [];
		let anonymousIndex = 0;
		for (const item of initial ?? []) {
			if (isNamedRunnerHooks(item)) {
				const existingIdx = normalized.findIndex((entry) => entry.name === item.name);
				if (existingIdx >= 0) {
					normalized[existingIdx] = item;
				} else {
					normalized.push(item);
				}
			} else {
				anonymousIndex += 1;
				normalized.push({ name: `extension-${anonymousIndex}`, hooks: item });
			}
		}

		const entriesRef = yield* Ref.make<readonly NamedRunnerHooks[]>(normalized);

		const register: HookRegistry["register"] = (name, hooks) =>
			Ref.update(entriesRef, (current) => {
				const idx = current.findIndex((entry) => entry.name === name);
				if (idx >= 0) {
					const next = [...current];
					next[idx] = { name, hooks };
					return next;
				}
				return [...current, { name, hooks }];
			});

		const unregister: HookRegistry["unregister"] = (name) =>
			Ref.modify(entriesRef, (current) => {
				const filtered = current.filter((entry) => entry.name !== name);
				return [filtered.length !== current.length, filtered];
			});

		const listNames: HookRegistry["listNames"] = () =>
			Effect.map(Ref.get(entriesRef), (entries) => entries.map((entry) => entry.name));

		const snapshot: HookRegistry["snapshot"] = () =>
			Effect.map(Ref.get(entriesRef), (entries) =>
				composeRunnerHooks(entries.map((entry) => entry.hooks)),
			);

		const runBeforeRequest: HookRegistry["runBeforeRequest"] = (input) =>
			Effect.flatMap(snapshot(), (hooks) =>
				hooks.beforeRequest ? hooks.beforeRequest(input) : Effect.succeed(input.request),
			);

		const runAfterResponse: HookRegistry["runAfterResponse"] = (input) =>
			Effect.flatMap(snapshot(), (hooks) =>
				hooks.afterResponse ? hooks.afterResponse(input) : Effect.void,
			);

		const runBeforeTool: HookRegistry["runBeforeTool"] = (input) =>
			Effect.flatMap(snapshot(), (hooks) =>
				hooks.beforeTool
					? hooks.beforeTool(input)
					: Effect.succeed({
							action: "run" as const,
							...(input.memo !== undefined ? { memo: input.memo } : {}),
						}),
			);

		const runAfterTool: HookRegistry["runAfterTool"] = (input) =>
			Effect.flatMap(snapshot(), (hooks) =>
				hooks.afterTool ? hooks.afterTool(input) : Effect.succeed(input.result),
			);

		const runAfterTools: HookRegistry["runAfterTools"] = (input) =>
			Effect.flatMap(snapshot(), (hooks) =>
				hooks.afterTools
					? Effect.map(hooks.afterTools(input), (vote) => ({
							terminate: vote.terminate === true,
							...(vote.handoffText !== undefined ? { handoffText: vote.handoffText } : {}),
						}))
					: Effect.succeed({ terminate: false }),
			);

		const runAfterRun: HookRegistry["runAfterRun"] = (input) =>
			Effect.flatMap(snapshot(), (hooks) => (hooks.afterRun ? hooks.afterRun(input) : Effect.void));

		const runCrashCut: HookRegistry["runCrashCut"] = (stage) =>
			Effect.flatMap(snapshot(), (hooks) =>
				hooks.onCrashCut ? hooks.onCrashCut(stage) : Effect.void,
			);

		return {
			register,
			unregister,
			listNames,
			snapshot,
			runBeforeRequest,
			runAfterResponse,
			runBeforeTool,
			runAfterTool,
			runAfterTools,
			runAfterRun,
			runCrashCut,
		};
	});
}
