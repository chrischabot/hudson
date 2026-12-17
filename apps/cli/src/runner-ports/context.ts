import type { ToolRuntimePorts } from "@hudson/agent/tools";
import type { ToolExecutionError, ToolExecutionResult } from "@hudson/agent/types";
import type { CommandJournalServiceContract } from "@hudson/runner/commands";
import type { BlobStoreService } from "@hudson/store/blobs";
import type { ThreadJournalService } from "@hudson/store/journal";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type { ChangeWatches } from "../runner-change-watch.ts";
import type { RunnerPolicy } from "./policy.ts";

export interface RunnerBrokerAccess {
	readonly ask: (
		method: string,
		params: Record<string, unknown>,
	) => Effect.Effect<Option.Option<unknown>>;
	readonly call: (
		method: string,
		params: Record<string, unknown>,
	) => Effect.Effect<unknown, string>;
	readonly threadId: string;
	readonly runnerInstanceId: string;
	readonly placementEpoch: () => number;
	readonly runnerSocket: string | undefined;
	readonly scope: Scope.Scope;
}

export interface RunnerPortContext {
	readonly hostedSearch?: (conversation: string) => boolean;
	readonly workspace: string;
	readonly assignmentWritePaths: readonly string[] | undefined;
	readonly executiveSeat: boolean;
	readonly localDiscoveryOnly?: boolean;
	readonly applyCoordination: (
		tool: string,
		args: Record<string, unknown>,
		ctx: { readonly taskId: number; readonly callId: string },
	) => Effect.Effect<
		ToolExecutionResult & { readonly structured: Readonly<Record<string, unknown>> },
		ToolExecutionError
	>;
	readonly deny: (toolName: string, message: string) => ToolExecutionError;
	readonly ToolExecutionError: typeof ToolExecutionError;
	readonly journal: ThreadJournalService;
	readonly commands: CommandJournalServiceContract;
	readonly blobs: BlobStoreService;
	readonly commandEnv: Readonly<Record<string, string>>;
	readonly sandboxCommand?: (
		command: string,
		cwd: string,
		taskId: number,
	) => Effect.Effect<readonly [string, ...string[]] | undefined, string>;
	readonly broker?: RunnerBrokerAccess;
	readonly changeWatches?: ChangeWatches;
	readonly policy?: Pick<RunnerPolicy, "settings" | "withEffect">;
}

export type RunnerPortMount = (context: RunnerPortContext) => ToolRuntimePorts;
