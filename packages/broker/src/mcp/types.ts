import type {
	BpAppsRequestParams,
	BpAppsRequestResult,
	BpCallOutcome,
	BpContent,
	BpMcpAckParams,
	BpMcpAnswerParams,
	BpMcpCallParams,
	BpMcpCancelParams,
	BpMcpCancelResult,
	BpMcpCompleteParams,
	BpMcpCompleteResult,
	BpMcpFormBinding,
	BpMcpFormDetails,
	BpMcpPromptsGetParams,
	BpMcpPromptsGetResult,
	BpMcpPromptsListParams,
	BpMcpPromptsListResult,
	BpMcpResourcesListParams,
	BpMcpResourcesListResult,
	BpMcpResourcesReadParams,
	BpMcpResumeParams,
	BpMcpSecretsParams,
	BpMcpServerEntry,
	BpOwnerAuthBeginParams,
	BpOwnerAuthBeginResult,
	BpOwnerAuthStatusResult,
	BpOwnerMcpSecretHandles,
	BpOwnerServerProbeResult,
	BpOwnerServerRestartResult,
	BpOwnerServersListResult,
	BpOwnerServerToolsResult,
	BpServersAddParams,
	BpServersAddResult,
	BpServersAuthParams,
	BpServersAuthResult,
	BpServersRemoveParams,
	BpServersRemoveResult,
	BpWebSearchParams,
} from "@hudson/protocol/bp";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import type * as Ref from "effect/Ref";
import type { DnsResolverFn } from "../capabilities.ts";
import type { CatalogueServicePort } from "../catalogue.ts";
import type { BrokerFault, McpSamplingError } from "../errors.ts";
import type { BrokerLedgerService } from "../ledger.ts";
import type { BrokerPrincipal } from "../principal-gate.ts";
import type { SecretProviderService } from "../secrets.ts";

export const MCP_STDIO_IDLE_STOP_MS = 30 * 60_000;
export const MCP_DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
export const MCP_CRASH_WINDOW_MS = 10 * 60_000;
export const MCP_CRASH_SUSPEND_THRESHOLD = 3;
export const MCP_LEGACY_DISCOVERY_TTL_MS = 24 * 60 * 60_000;
export const MCP_DEFAULT_POLL_INTERVAL_MS = 1_000;
export const MCP_DEFAULT_LOCAL_CEILING_MS = 15 * 60_000;
export const MCP_MAX_INPUT_ROUNDS = 10;
export const MCP_MAX_UPLOAD_ROUNDS = 2;
export const MCP_LEGACY_ELICITATION_ERROR_CODE = -32042;
export const MCP_APP_MAX_TOOLS = 50;
export const MCP_APP_MAX_MESSAGE_BYTES = 10 * 1024 * 1024;
export const MCP_APP_BUDGET_MS = 30_000;

export const MAX_SAMPLING_TOKENS = 4096;
export const MAX_SAMPLING_MESSAGES = 32;
export const MAX_SAMPLING_CONTENT_BLOCKS_PER_MESSAGE = 16;
export const MAX_SAMPLING_TEXT_BYTES = 128 * 1024;
export const MAX_SAMPLING_STOP_SEQUENCE_BYTES = 256;
export const MAX_SAMPLING_HINTS = 8;
export const MAX_SAMPLING_HINT_NAME_BYTES = 128;
export const MAX_SAMPLING_CONCURRENCY_PER_SERVER = 4;

export const OWNER_SYNC_RETRY_MS = 30_000;

export interface McpToolDefinition {
	readonly name: string;
	readonly title?: string;
	readonly readOnly?: boolean;
	readonly description?: string;
	readonly inputSchema?: Readonly<Record<string, unknown>>;
	readonly _meta?: Readonly<Record<string, unknown>>;
	readonly appOnly?: boolean;
}

interface McpResourceDefinition {
	readonly uri: string;
	readonly name?: string;
	readonly mimeType?: string;
}

interface McpPromptDefinition {
	readonly name: string;
	readonly description?: string;
	readonly arguments?: readonly {
		readonly name: string;
		readonly description?: string;
		readonly required?: boolean;
	}[];
}

export type McpQuestion =
	| {
			readonly mode: "form";
			readonly message: string;
			readonly fields: unknown;
			readonly required?: readonly string[];
	  }
	| { readonly mode: "url"; readonly message: string; readonly url: string };
export type McpTransportCallResult =
	| {
			readonly kind: "completed";
			readonly content: readonly BpContent[];
			readonly structured?: unknown;
			readonly isError?: boolean;
			readonly appBinding?: {
				readonly appInstanceId: string;
				readonly resourceUri: string;
			};
	  }
	| {
			readonly kind: "task_created";
			readonly taskId: string;
			readonly status: "working" | "completed" | "input_required" | "failed" | "cancelled";
			readonly createdAt: number;
			readonly ttlMs: number | null;
			readonly pollIntervalMs?: number;
			readonly requestState?: string;
			readonly elicitation?: McpQuestion;
			readonly result?: unknown;
	  }
	| {
			readonly kind: "legacy_elicitation";
			readonly code: typeof MCP_LEGACY_ELICITATION_ERROR_CODE;
			readonly message: string;
			readonly requestState: string;
			readonly elicitation: McpQuestion;
	  };

export interface McpServerTransportPort {
	readonly server: string;
	readonly sourceId: string;
	readonly protocolMode: "modern" | "legacy";
	readonly authState?: () => "none" | "signed_in" | "signed_out";
	readonly negotiatedDiscoveryTtlMs?: number;
	readonly instructions?: string;
	readonly listTools: () => Effect.Effect<readonly McpToolDefinition[], BrokerFault>;
	readonly callTool: (
		name: string,
		args: unknown,
		options?: {
			readonly round?: number;
			readonly callId?: string;
			readonly threadId?: string;
			readonly answer?: unknown;
			readonly requestState?: unknown;
		},
	) => Effect.Effect<McpTransportCallResult, BrokerFault>;
	readonly pollTask?: (taskId: string) => Effect.Effect<
		{
			readonly taskId: string;
			readonly status: "working" | "completed" | "input_required" | "failed" | "cancelled";
			readonly pollIntervalMs?: number;
			readonly ttlMs?: number | null;
			readonly requestState?: string;
			readonly elicitation?: McpQuestion;
			readonly result?: unknown;
		},
		BrokerFault
	>;
	readonly answerElicitation?: (input: {
		readonly callId: string;
		readonly threadId?: string;
		readonly round: number;
		readonly action: "accept" | "decline" | "cancel";
		readonly content?: Readonly<Record<string, unknown>>;
		readonly requestState?: string;
	}) => Effect.Effect<McpTransportCallResult, BrokerFault>;
	readonly cancelTask?: (taskId: string) => Effect.Effect<void>;
	readonly listResources?: (
		cursor?: string,
	) => Effect.Effect<
		{ readonly resources: readonly McpResourceDefinition[]; readonly nextCursor?: string },
		BrokerFault
	>;
	readonly readResource?: (
		uri: string,
	) => Effect.Effect<{ readonly text: string; readonly mimeType?: string }, BrokerFault>;
	readonly listPrompts?: () => Effect.Effect<readonly McpPromptDefinition[], BrokerFault>;
	readonly getPrompt?: (
		name: string,
		args?: Readonly<Record<string, string>>,
	) => Effect.Effect<
		{
			readonly messages: readonly {
				readonly role: "user" | "assistant";
				readonly content: readonly { readonly type: "text"; readonly text: string }[];
			}[];
		},
		BrokerFault
	>;
	readonly complete?: (
		ref: unknown,
		argument: { readonly name: string; readonly value: string },
	) => Effect.Effect<
		{ readonly values: readonly string[]; readonly hasMore: boolean },
		BrokerFault
	>;
	readonly close?: () => Effect.Effect<void>;
}

export interface NormalizedSamplingRequest {
	readonly messages: readonly {
		readonly role: "user" | "assistant";
		readonly content:
			| { readonly type: "text"; readonly text: string }
			| { readonly type: "image"; readonly data: string; readonly mimeType: string }
			| readonly (
					| { readonly type: "text"; readonly text: string }
					| { readonly type: "image"; readonly data: string; readonly mimeType: string }
			  )[];
	}[];
	readonly maxTokens: number;
	readonly systemPrompt?: string;
	readonly temperature?: number;
	readonly stopSequences?: readonly string[];
	readonly includeContext?: "none" | "thisServer" | "allServers";
	readonly modelPreferences?: {
		readonly hints?: readonly { readonly name?: string }[];
		readonly costPriority?: number;
		readonly speedPriority?: number;
		readonly intelligencePriority?: number;
	};
}

interface OAuthAuthorizationServerMetadata {
	readonly authorizationEndpoint: string;
	readonly tokenEndpoint: string;
}

interface OAuthTokenExchangeRequest {
	readonly tokenEndpoint: string;
	readonly code: string;
	readonly codeVerifier: string;
	readonly clientId: string;
	readonly redirectUri: string;
	readonly resource: string;
}

interface OAuthTokenExchangeResult {
	readonly accessToken: string;
	readonly refreshToken?: string;
	readonly expiresInSeconds?: number;
}

interface OAuthPkceBeginResult {
	readonly server: string;
	readonly issuer: string;
	readonly resource: string;
	readonly clientId: string;
	readonly redirectUri: string;
	readonly state: string;
	readonly codeChallenge: string;
	readonly codeChallengeMethod: "S256";
	readonly authorizationUrl: string;
	readonly tokenEndpoint: string;
	readonly discoveryTtlMs: number;
}

export interface StdioServerInstallPayload {
	readonly name: string;
	readonly command: string;
	readonly args: readonly string[];
	readonly envAllowlist: readonly string[];
	readonly scope: string;
}

export interface McpManagerService {
	readonly webSearch: (params: typeof BpWebSearchParams.Type) => Effect.Effect<BpCallOutcome>;
	readonly addServer: (
		params: typeof BpServersAddParams.Type,
		transport?: McpServerTransportPort,
		runnerInstanceId?: string,
		principal?: BrokerPrincipal,
	) => Effect.Effect<typeof BpServersAddResult.Type, BrokerFault>;
	readonly removeServer: (
		params: typeof BpServersRemoveParams.Type,
		principal?: BrokerPrincipal,
	) => Effect.Effect<typeof BpServersRemoveResult.Type, BrokerFault>;
	readonly authServer: (
		params: typeof BpServersAuthParams.Type,
	) => Effect.Effect<typeof BpServersAuthResult.Type, BrokerFault>;
	readonly beginOAuthPkce: (input: {
		readonly server: string;
		readonly issuer: string;
		readonly resource: string;
		readonly scopes: readonly string[];
		readonly clientId?: string;
		readonly redirectUri?: string;
		readonly authorizationEndpoint?: string;
		readonly tokenEndpoint?: string;
		readonly protocolMode?: "modern" | "legacy";
		readonly negotiatedTtlMs?: number;
	}) => Effect.Effect<OAuthPkceBeginResult, BrokerFault>;
	readonly reconcileOAuthCallback: (input: {
		readonly server: string;
		readonly issuer: string;
		readonly resource: string;
		readonly state: string;
		readonly code: string;
		readonly codeVerifier?: string;
		readonly clientSecret?: string;
		readonly accessToken?: string;
		readonly refreshToken?: string;
		readonly expiresInSeconds?: number;
	}) => Effect.Effect<{ readonly outcome: "accepted" | "late_ignored" | "mismatch" }, BrokerFault>;
	readonly revokeOAuthGrant: (
		server: string,
		issuer: string,
		resource: string,
	) => Effect.Effect<boolean, BrokerFault>;
	readonly notifyToolsListChanged: (
		server: string,
	) => Effect.Effect<{ readonly catalogueRev: string; readonly count: number }, BrokerFault>;
	readonly recordStdioCrash: (
		server: string,
	) => Effect.Effect<{ readonly crashesInWindow: number; readonly suspended: boolean }>;
	readonly sweepIdleStdioServers: () => Effect.Effect<readonly string[]>;
	readonly buildNarrowStdioEnv: (
		declaredEnv?: Readonly<Record<string, string>>,
		parentEnv?: Readonly<Record<string, string | undefined>>,
	) => Readonly<Record<string, string>>;
	readonly call: (
		params: typeof BpMcpCallParams.Type,
		runnerInstanceId: string,
	) => Effect.Effect<BpCallOutcome, BrokerFault>;
	readonly resume: (
		params: typeof BpMcpResumeParams.Type,
	) => Effect.Effect<BpCallOutcome, BrokerFault>;
	readonly elicitationForm: (
		params: typeof BpMcpFormBinding.Type,
	) => Effect.Effect<typeof BpMcpFormDetails.Type, BrokerFault>;
	readonly elicitationSecrets: (
		params: typeof BpMcpSecretsParams.Type,
	) => Effect.Effect<typeof BpOwnerMcpSecretHandles.Type, BrokerFault>;
	readonly answer: (
		params: typeof BpMcpAnswerParams.Type,
		runnerInstanceId?: string,
	) => Effect.Effect<BpCallOutcome, BrokerFault>;
	readonly cancel: (
		params: typeof BpMcpCancelParams.Type,
	) => Effect.Effect<typeof BpMcpCancelResult.Type, BrokerFault>;
	readonly ack: (
		params: typeof BpMcpAckParams.Type,
	) => Effect.Effect<Record<string, never>, BrokerFault>;
	readonly adoptPendingTasksOnRestart: () => Effect.Effect<number>;
	readonly resourcesList: (
		params: typeof BpMcpResourcesListParams.Type,
	) => Effect.Effect<typeof BpMcpResourcesListResult.Type, BrokerFault>;
	readonly resourcesRead: (
		params: typeof BpMcpResourcesReadParams.Type,
	) => Effect.Effect<BpCallOutcome, BrokerFault>;
	readonly promptsList: (
		params: typeof BpMcpPromptsListParams.Type,
	) => Effect.Effect<typeof BpMcpPromptsListResult.Type, BrokerFault>;
	readonly promptsGet: (
		params: typeof BpMcpPromptsGetParams.Type,
	) => Effect.Effect<typeof BpMcpPromptsGetResult.Type, BrokerFault>;
	readonly complete: (
		params: typeof BpMcpCompleteParams.Type,
	) => Effect.Effect<typeof BpMcpCompleteResult.Type, BrokerFault>;
	readonly appRequest: (
		params: typeof BpAppsRequestParams.Type,
	) => Effect.Effect<typeof BpAppsRequestResult.Type, BrokerFault>;
	readonly syncOwnerServers: () => Effect.Effect<typeof BpOwnerServersListResult.Type>;
	readonly checkOwnerServersHealth: () => Effect.Effect<void>;
	readonly probeServer: (
		entry: BpMcpServerEntry,
	) => Effect.Effect<typeof BpOwnerServerProbeResult.Type>;
	readonly ownerServerTools: (
		server: string,
	) => Effect.Effect<typeof BpOwnerServerToolsResult.Type, BrokerFault>;
	readonly restartOwnerServer: (
		server: string,
	) => Effect.Effect<typeof BpOwnerServerRestartResult.Type, BrokerFault>;
	readonly ownerAuthBegin: (
		params: typeof BpOwnerAuthBeginParams.Type,
	) => Effect.Effect<typeof BpOwnerAuthBeginResult.Type, BrokerFault>;
	readonly ownerAuthStatus: (
		flowId: string,
	) => Effect.Effect<typeof BpOwnerAuthStatusResult.Type, BrokerFault>;
	readonly ownerAuthCancel: (flowId: string) => Effect.Effect<Record<string, never>, BrokerFault>;
	readonly ownerSignOut: (
		grant: string,
	) => Effect.Effect<{ readonly revoked: boolean }, BrokerFault>;
	readonly executeSampling: <T>(
		server: string,
		rawParams: unknown,
		handler: (request: NormalizedSamplingRequest) => Effect.Effect<T, McpSamplingError>,
	) => Effect.Effect<T, McpSamplingError>;
}

export class McpManager extends Context.Service<McpManager, McpManagerService>()(
	"@hudson/broker/McpManager",
) {}

export function isMcpToolVisibleTo(
	meta: Readonly<Record<string, unknown>> | undefined,
	target: "model" | "app",
): boolean {
	if (meta?.appOnly === true) {
		return target === "app";
	}
	const ui = meta?.ui;
	if (!ui || typeof ui !== "object" || Array.isArray(ui)) {
		return target === "model";
	}
	if ((ui as { appOnly?: unknown }).appOnly === true) {
		return target === "app";
	}
	const visibility = (ui as { visibility?: unknown }).visibility;
	if (!Array.isArray(visibility)) return target === "model";
	return visibility.includes(target);
}

export function mcpToolPolicyRefusal(entry: BpMcpServerEntry, name: string) {
	const { allow, deny, approval } = entry.tools ?? {};
	const decision = approval && (Object.hasOwn(approval, name) ? approval[name] : approval["*"]);
	if (deny?.includes(name) || decision === "deny") return "tool_denied_by_server_policy";
	if (allow?.length && !allow.includes(name)) return "tool_not_in_allowlist";
	return undefined;
}

export function isMcpToolAllowedForModel(tool: McpToolDefinition): boolean {
	if (tool.appOnly === true) return false;
	return isMcpToolVisibleTo(tool._meta, "model");
}

export interface RegisteredMcpServer {
	readonly name: string;
	readonly sourceId: string;
	readonly entry: BpMcpServerEntry;
	readonly transport: McpServerTransportPort;
	readonly scope: "thread" | "role" | "project" | "owner" | "account" | "shared";
	readonly ownerThreadId?: string;
	readonly ownerRunnerId?: string;
	tools: readonly McpToolDefinition[];
	revision: string;
	lastUsedAt: number;
	crashes: number[];
	suspended: boolean;
}

interface OwnerServerConfig {
	readonly servers: ReadonlyMap<
		string,
		{ readonly entry: BpMcpServerEntry; readonly grant?: string }
	>;
}

export interface McpCoverageObservation {
	readonly kind: "mcp.silent" | "connector.refresh_failed";
	readonly name: string;
	readonly available: boolean;
	readonly observedAt: number;
}

export interface McpManagerOptions {
	readonly masterKey: Uint8Array<ArrayBuffer>;
	readonly serverInstallKey?: Uint8Array<ArrayBuffer>;
	readonly allowPrivateMcpUrls?: boolean;
	readonly connectTimeoutMs?: number;
	readonly ownerSyncRetryMs?: number;
	readonly healthProbeTimeoutMs?: number;
	readonly onCoverage?: (observation: McpCoverageObservation) => Effect.Effect<void, Error>;
	readonly resolveDns?: DnsResolverFn;
	readonly localCeilingMs?: number;
	readonly stdioIdleStopMs?: number;
	readonly defaultOAuthClientId?: string;
	readonly defaultOAuthRedirectUri?: string;
	readonly discoverOAuthMetadata?: (
		issuer: string,
	) => Effect.Effect<OAuthAuthorizationServerMetadata | undefined, BrokerFault>;
	readonly exchangeOAuthToken?: (
		req: OAuthTokenExchangeRequest,
	) => Effect.Effect<OAuthTokenExchangeResult, BrokerFault>;
	readonly ownerServers?: () => OwnerServerConfig;
	readonly initialServers?: readonly {
		readonly name: string;
		readonly entry: BpMcpServerEntry;
		readonly transport: McpServerTransportPort;
		readonly scope?: "thread" | "role" | "project" | "owner" | "account" | "shared";
		readonly ownerThreadId?: string;
	}[];
}

export interface McpManagerState {
	readonly ledger: BrokerLedgerService;
	readonly catalogue: CatalogueServicePort;
	readonly secrets: SecretProviderService;
	readonly options: McpManagerOptions;
	readonly localCeilingMs: number;
	readonly stdioIdleStopMs: number;
	readonly connectTimeoutMs: number;
	readonly ownerSyncRetryMs: number;
	readonly healthProbeTimeoutMs: number;
	readonly allowPrivateMcpUrls: boolean;
	readonly defaultClientId: string;
	readonly defaultRedirectUri: string;
	readonly serversRef: Ref.Ref<Map<string, RegisteredMcpServer>>;
	readonly pendingAdds: Set<string>;
	readonly samplingInFlightRef: Ref.Ref<Map<string, number>>;
	readonly pollerFibersRef: Ref.Ref<Map<string, Fiber.Fiber<void, never>>>;
	readonly reportCoverage: (
		kind: McpCoverageObservation["kind"],
		name: string,
		available: boolean,
		observedAt: number,
	) => Effect.Effect<void>;
}
