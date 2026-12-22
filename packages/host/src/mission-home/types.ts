import type { SharedPreference } from "@hudson/project/investigator";
import type { ObservedCommittedSpend, ObservedRunUsageRow } from "@hudson/project/work";
import type { JsonObject } from "@hudson/protocol/canonical";
import type { SourceSpan } from "@hudson/protocol/executive";
import type { ConnectorReceipt } from "@hudson/protocol/executive-connectors";
import type { InspectorPage, LogPlacement } from "@hudson/protocol/frontstage";
import type { SqliteConnection } from "@hudson/store/sqlite";
import type * as Effect from "effect/Effect";
import type { HostCallError } from "../errors.ts";
import type { SourceTransport } from "../executive-history.ts";
import type { MoveEdge } from "../move-parts.ts";
import type { HostSchedulerService } from "../scheduler.ts";

export interface MissionRuntimeHooks {
	readonly onDeliveryWake?: () => void;
	readonly onMissionWake?: () => void;
	readonly onMoveWake?: () => void;
	readonly scheduler?: HostSchedulerService;
	readonly edge?: () => MoveEdge | undefined;
	readonly projectDbIdleTtlMs?: number;
}

export type ErrorMap = (err: {
	readonly message: string;
	readonly cause?: unknown;
}) => HostCallError;

export interface MissionHomeTransport {
	remote: SourceTransport;
	publicationAlive: (
		scope: string,
		host: string,
		pid: number,
		instance: string,
		token: string,
	) => Effect.Effect<boolean, HostCallError>;
	locateSeat: (
		scope: string,
		thread: string,
		home: string,
	) => Effect.Effect<{ hostId: string; epoch: number; writer: number } | undefined, HostCallError>;
	fenceSeat: (
		scope: string,
		thread: string,
		host: string,
		seat: string,
		generation: number,
		epoch: number,
		writer: number | null,
		revoke?: boolean,
	) => Effect.Effect<void, HostCallError>;
	confirmRemotePayment: (
		scope: string,
		host: string,
		homeEpoch: number,
		receipt: typeof ConnectorReceipt.Type,
	) => Effect.Effect<boolean, HostCallError>;
	readLog: (
		placement: LogPlacement,
		homeEpoch: number,
	) => Effect.Effect<InspectorPage, HostCallError>;
	checkpoint: (
		scope: string,
		db: SqliteConnection,
		request: string,
		begin: boolean,
	) => Effect.Effect<void, HostCallError>;
	refreshAgents: (scope: string) => Effect.Effect<void, HostCallError>;
	provisionStaff: (
		scope: string,
		seat: string,
		thread: string,
	) => Effect.Effect<void, HostCallError>;
	readPreferences: (
		scope: string,
		host: string,
		account: string,
	) => Effect.Effect<readonly (typeof SharedPreference.Type)[], HostCallError>;
}

export interface ApplyParams {
	projectId: string;
	op: string;
	args: Record<string, unknown>;
	requestId: string;
	owner: boolean;
	ops?: { threadId: string; hostId: string; epoch: number };
	token?: string;
}

type ApplyOutcome =
	| {
			readonly status: "applied";
			readonly seq?: number;
			readonly result: object;
	  }
	| { readonly status: "needs_owner"; readonly decisionId: string; readonly limit: string }
	| {
			readonly status: "refused";
			readonly code: string;
			readonly current?: JsonObject;
			readonly detail?: string;
			readonly next?: string;
	  };

export type MissionHomeApply = (params: ApplyParams) => Effect.Effect<ApplyOutcome, HostCallError>;

export interface DreamContextQuery {
	thread: string;
	instance: string;
	epoch: number;
	task: number;
	token: string;
	phase: "begin" | "append" | "seal";
	assignment?: { pass: string; cursor: number };
	readEpoch: number;
	spans: readonly (typeof SourceSpan.Type)[];
}

export interface PublicationQuery {
	thread: string;
	instance: string;
	pid: number;
	token: string;
	epoch: number;
	readEpoch: number;
	activatedMs: number;
	release: boolean;
}

export interface ObserveRunInput {
	readonly projectId: string;
	readonly hostId: string;
	readonly threadId: string;
	readonly runId: string;
	readonly phase: "started" | "ended";
	readonly usedByTriggerAndModel: readonly ObservedRunUsageRow[];
	readonly committedSpend?: readonly ObservedCommittedSpend[];
	readonly workItemId?: string;
	readonly grantToken?: string;
}

export interface InspectWorkInput {
	run?: string;
	at: number;
}

export interface HomeSeatSetup {
	dream: string;
	source: string;
	chief: string | undefined;
	host: string;
}
