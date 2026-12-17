import type * as Effect from "effect/Effect";
import type {
	FixedToolName,
	RegisteredTool,
	ToolExecutionContext,
	ToolExecutionError,
	ToolExecutionResult,
	ToolRegistryError,
	ToolRegistryService,
	ToolReplayClass,
} from "../types.ts";

export interface FixedToolSpec {
	readonly name: FixedToolName;
	readonly namespace: string;
	readonly replay: ToolReplayClass;
	readonly resolveReplay?: (args: Record<string, unknown>) => ToolReplayClass;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
	readonly signature: string;
	readonly tags: readonly string[];
	readonly deferred: boolean;
	readonly readOnly?: boolean;
	readonly untrusted?: boolean;
	readonly strict?: boolean;
	readonly kind?: "function" | "custom" | "hosted";
	readonly grammar?: string;
}

export interface WorkspaceAccessOptions {
	readonly workspaceRoot?: string;
	readonly writePaths?: readonly string[];
	readonly authorizePath?: (
		path: string,
		ctx: ToolExecutionContext,
	) => Effect.Effect<void, ToolExecutionError>;
	readonly allowedRoots?: readonly string[];
	readonly ripgrepBinary?: string;
	readonly readSaved?: SavedOutputReader;
}

export type SavedOutputReader = (
	ref: string,
	ctx: ToolExecutionContext,
) => Effect.Effect<Uint8Array | undefined, ToolExecutionError>;

export type ToolPortHandler = (
	toolName: FixedToolName,
	args: Record<string, unknown>,
	ctx: ToolExecutionContext,
) => Effect.Effect<ToolExecutionResult, ToolExecutionError>;

export interface ToolRuntimePorts {
	readonly ordinaryHelpers?: boolean;
	readonly authorizeEffect?: (
		toolName: string,
		ctx: ToolExecutionContext,
	) => Effect.Effect<void, ToolExecutionError>;
	readonly recordEffectProgress?: (
		toolName: string,
		ctx: ToolExecutionContext,
	) => Effect.Effect<void, ToolExecutionError>;
	readonly workspace?: WorkspaceAccessOptions;
	readonly readSaved?: SavedOutputReader;
	readonly command?: ToolPortHandler;
	readonly coordination?: ToolPortHandler;
	readonly threads?: ToolPortHandler;
	readonly discovery?: ToolPortHandler;
	readonly skills?: ToolPortHandler;
	readonly settings?: ToolPortHandler;
	readonly scm?: ToolPortHandler;
	readonly history?: ToolPortHandler;
	readonly presentation?: ToolPortHandler;
	readonly browser?: ToolPortHandler;
	readonly connectors?: ToolPortHandler;
	readonly secrets?: ToolPortHandler;
	readonly web?: ToolPortHandler;
	readonly website?: ToolPortHandler;
	readonly fixtures?: ToolPortHandler;
}

export interface ResidentBudgetOptions {
	readonly calibration?: number;
	readonly brokerFallback?: boolean;
	readonly frontstagePresentation?: boolean;
}

export interface MutableToolRegistryService extends ToolRegistryService {
	readonly installBatch: (
		tools: readonly RegisteredTool[],
		options?: { readonly enforceClosedObjects?: boolean },
	) => Effect.Effect<number, ToolRegistryError>;
	readonly restrictToParent: (
		parentAllowedNames: ReadonlySet<string> | readonly string[],
	) => ToolRegistryService;
}

export interface ToolRegistryOptions {
	readonly liveMount?: () => Effect.Effect<{
		names: readonly string[];
		generation: number;
		watermark: number;
	}>;
	readonly allowedNames?: readonly string[];
	readonly initialTools?: readonly RegisteredTool[];
	readonly initialEpoch?: number;
	readonly enforceClosedObjects?: boolean;
	readonly validateResidentOnInit?: boolean;
	readonly residentBudget?: ResidentBudgetOptions;
}
