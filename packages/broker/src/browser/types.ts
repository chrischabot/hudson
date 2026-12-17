import type {
	BpBrowserCallOutcome,
	BpBrowserCallParams,
	BpBrowserCodeParams,
	BpBrowserCodeResult,
	BpBrowserDemonstrateParams,
	BpBrowserDemonstrateResult,
	BpBrowserExecuteParams,
	BpBrowserExtractParams,
	BpBrowserHandoffParams,
	BpBrowserHandoffResult,
	BpBrowserLoginParams,
	BpBrowserLoginResult,
	BpBrowserOwnerPairBeginResult,
	BpBrowserOwnerPairListResult,
	BpBrowserOwnerPairRevokeResult,
	BpBrowserOwnerSettingsParams,
	BpBrowserRunParams,
	BpBrowserSessionsResult,
	BpBrowserSettingsParams,
	BpBrowserStatusParams,
	BpBrowserStatusResult,
	BpBrowserTabsParams,
	BpCallOutcome,
	BpExtensionSettings,
	BpSecretsResolveAndFillParams,
	BpSecretsResolveAndFillResult,
	BpSecretsResolveForRemoteFillParams,
	BpSecretsResolveForRemoteFillResult,
	NativeBrowserSurface,
	NativeBrowserToolName,
	NativeBrowserToolSpec,
} from "@hudson/protocol/bp";
import { nativeBrowserTools } from "@hudson/protocol/bp";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Ref from "effect/Ref";
import type { BrokerFault } from "../errors.ts";
import type { BrokerLedgerService } from "../ledger.ts";
import type { LiveViewHub } from "../live-view.ts";
import type { PageEvidence, PageFactApproval } from "../page-facts.ts";
import type { ActiveProfileLease, ProfileVaultService } from "../profile-vault.ts";
import type { SecretProviderService } from "../secrets.ts";

export const MV3_EXTENSION_PROTOCOL_VERSION = 3 as const;
export const MAX_EXTENSION_PREAUTH = 8;
export const GUARD_RESUME_TOKEN_TTL_MS = 5 * 60_000;
export const textDecoder = new TextDecoder("utf-8", { fatal: false });
export const NATIVE_TOOL_SET = new Set<string>(nativeBrowserTools);
export const EXTENSION_SETTINGS_KEY = "browser_extension_settings";
export const PAIRING_KEY_CONTEXT = "hudson/broker/extension-pairing-key/v1";

export type BrowserRouteKind = "isolated" | "profile" | "owner_chrome" | "remote_owner_chrome";

export interface SidecarVersionInfo {
	readonly version: string;
	readonly buildId?: string;
	readonly instanceId: string;
	readonly pid: number;
	readonly extensionProtocol: { readonly min: number; readonly version: number };
}

export interface BrowserTabRecord {
	readonly tabId: string;
	readonly numericId: number;
	readonly chosenId?: string;
	readonly driverKey: string;
	readonly route: BrowserRouteKind;
	readonly profileName?: string;
	readonly profileDir?: string;
	readonly url: string;
	readonly title: string;
	readonly docGen: number;
	readonly ownership: "owned" | "borrowed";
	readonly ownerThreadId?: string;
	readonly userControl: boolean;
	readonly startedAt: number;
	readonly pageEvidence?: PageEvidence;
	readonly frameOrigins?: Readonly<Record<string, string>>;
}

export interface SidecarDriverPort {
	readonly version: () => Effect.Effect<SidecarVersionInfo, BrokerFault>;
	readonly invokeTool: (request: {
		readonly tool: NativeBrowserToolName;
		readonly tabId: string;
		readonly docGen: number;
		readonly args: Readonly<Record<string, unknown>>;
		readonly route: BrowserRouteKind;
		readonly driverKey?: string;
		readonly profileDir?: string;
	}) => Effect.Effect<
		{
			readonly output: unknown;
			readonly text?: string;
			readonly url?: string;
			readonly title?: string;
			readonly navigated?: boolean;
			readonly isError?: boolean;
			readonly body?: Uint8Array<ArrayBuffer>;
			readonly pageEvidence?: PageEvidence;
		},
		BrokerFault
	>;
	readonly disconnectDriver?: (driverKey: string) => Effect.Effect<void>;
	readonly privateFill: (request: {
		readonly tabId: string;
		readonly frameOrigin: string;
		readonly expectedOrigin: string;
		readonly kind: "login" | "totp" | "card" | "identity";
		readonly fields: readonly {
			readonly role: string;
			readonly bytes: Uint8Array<ArrayBuffer>;
			readonly selector?: string;
		}[];
	}) => Effect.Effect<
		{
			readonly filled: number;
			readonly roles: readonly string[];
			readonly origin: string;
		},
		BrokerFault
	>;
	readonly inspectPageEvidence?: (tabId: string) => Effect.Effect<PageEvidence | undefined>;
	readonly getTabOrigin?: (
		tabId: string,
		kind: "login" | "totp" | "card" | "identity",
	) => Effect.Effect<
		{ readonly pageUrl?: string; readonly frameOrigin?: string } | undefined,
		BrokerFault
	>;
	readonly extensionControl?: (
		request: ExtensionControlRequest,
	) => Effect.Effect<Readonly<Record<string, unknown>>, BrokerFault>;
	readonly close?: () => Effect.Effect<void>;
}

export type ExtensionControlRequest =
	| {
			readonly method: "POST";
			readonly path: "/extension/pair";
			readonly body: { readonly receipt: string };
	  }
	| { readonly method: "GET"; readonly path: "/extension/pairings" | "/managed/health" }
	| {
			readonly method: "POST";
			readonly path: "/extension/revoke";
			readonly body: { readonly key: string; readonly forget: true };
	  };

type RemoteRouteOutcome<T> =
	| { readonly kind: "ok"; readonly result: T; readonly body?: Uint8Array<ArrayBuffer> }
	| { readonly kind: "offline_before_send"; readonly machineId: string; readonly reason: string }
	| { readonly kind: "remote_refusal"; readonly machineId: string; readonly reason: string }
	| { readonly kind: "ambiguous_delivery"; readonly machineId: string; readonly reason: string };

interface RemoteBrowserRouterPort {
	readonly selectOwnerMachine: (
		threadId: string,
		target: string,
	) => Effect.Effect<string | undefined>;
	readonly callRemote: <T>(request: {
		readonly machineId: string;
		readonly threadId: string;
		readonly method: string;
		readonly params: Readonly<Record<string, unknown>>;
	}) => Effect.Effect<RemoteRouteOutcome<T>>;
}

export interface ExtensionPeerState {
	readonly key: string;
	readonly protocolVersion: number;
	readonly connected: boolean;
	readonly revoked: boolean;
	readonly tabs: readonly {
		readonly tabId: string;
		readonly url: string;
		readonly title: string;
		readonly borrowed: boolean;
	}[];
	readonly capabilities: readonly string[];
	readonly lastSeenAt: number;
}

export interface BrowserEngineService {
	readonly liveView: LiveViewHub;
	readonly listNativeTools: (surface?: NativeBrowserSurface) => readonly NativeBrowserToolSpec[];
	readonly getTab: (tabId: string) => Effect.Effect<BrowserTabRecord | undefined>;
	readonly pairExtension: (input: {
		readonly key: string;
		readonly token: string;
		readonly protocolVersion: number;
		readonly capabilities: readonly string[];
		readonly tabs?: readonly {
			readonly tabId: string;
			readonly url: string;
			readonly title: string;
			readonly borrowed?: boolean;
		}[];
	}) => Effect.Effect<
		{ readonly accepted: boolean; readonly protocolVersion: number },
		BrokerFault
	>;
	readonly revokeExtension: (key: string) => Effect.Effect<boolean>;
	readonly pairBegin: (
		receipt: string,
	) => Effect.Effect<typeof BpBrowserOwnerPairBeginResult.Type, BrokerFault>;
	readonly pairList: () => Effect.Effect<typeof BpBrowserOwnerPairListResult.Type>;
	readonly pairRevoke: (
		key: string,
	) => Effect.Effect<typeof BpBrowserOwnerPairRevokeResult.Type, BrokerFault>;
	readonly extensionSettings: (
		patch: typeof BpBrowserOwnerSettingsParams.Type,
	) => Effect.Effect<typeof BpExtensionSettings.Type, BrokerFault>;
	readonly extensionStatus: () => Effect.Effect<{
		readonly connected: boolean;
		readonly peerCount: number;
	}>;
	readonly call: (
		params: typeof BpBrowserCallParams.Type,
	) => Effect.Effect<
		{ readonly result: BpBrowserCallOutcome; readonly body?: Uint8Array<ArrayBuffer> },
		BrokerFault
	>;
	readonly execute: (
		params: typeof BpBrowserExecuteParams.Type,
	) => Effect.Effect<
		{ readonly result: BpBrowserCallOutcome; readonly body?: Uint8Array<ArrayBuffer> },
		BrokerFault
	>;
	readonly runBatch: (
		params: typeof BpBrowserRunParams.Type,
		paramsDigest: string,
	) => Effect.Effect<
		{ readonly result: unknown; readonly body?: Uint8Array<ArrayBuffer> },
		BrokerFault
	>;
	readonly extract: (
		params: typeof BpBrowserExtractParams.Type,
	) => Effect.Effect<{ readonly result: BpCallOutcome }, BrokerFault>;
	readonly tabs: (
		params: typeof BpBrowserTabsParams.Type,
	) => Effect.Effect<{ readonly result: BpCallOutcome }, BrokerFault>;
	readonly status: (
		params: typeof BpBrowserStatusParams.Type,
	) => Effect.Effect<{ readonly result: typeof BpBrowserStatusResult.Type }, BrokerFault>;
	readonly settings: (
		params: typeof BpBrowserSettingsParams.Type,
	) => Effect.Effect<{ readonly result: BpCallOutcome }, BrokerFault>;
	readonly handoff: (
		params: typeof BpBrowserHandoffParams.Type,
	) => Effect.Effect<{ readonly result: typeof BpBrowserHandoffResult.Type }, BrokerFault>;
	readonly demonstrate: (
		params: typeof BpBrowserDemonstrateParams.Type,
	) => Effect.Effect<{ readonly result: typeof BpBrowserDemonstrateResult.Type }, BrokerFault>;
	readonly sessions: (
		threadId: string,
	) => Effect.Effect<{ readonly result: typeof BpBrowserSessionsResult.Type }>;
	readonly closeSession: (threadId: string, session: string) => Effect.Effect<void, BrokerFault>;
	readonly login: (
		params: typeof BpBrowserLoginParams.Type,
	) => Effect.Effect<{ readonly result: typeof BpBrowserLoginResult.Type }, BrokerFault>;
	readonly code: (
		params: typeof BpBrowserCodeParams.Type,
	) => Effect.Effect<{ readonly result: typeof BpBrowserCodeResult.Type }, BrokerFault>;
	readonly resolveAndFill: (
		params: typeof BpSecretsResolveAndFillParams.Type,
	) => Effect.Effect<{ readonly result: typeof BpSecretsResolveAndFillResult.Type }, BrokerFault>;
	readonly resolveForRemoteFill: (
		params: typeof BpSecretsResolveForRemoteFillParams.Type,
	) => Effect.Effect<
		{ readonly result: typeof BpSecretsResolveForRemoteFillResult.Type },
		BrokerFault
	>;
	readonly readCheckoutTab: (
		threadId: string,
		tabRef?: number | string,
	) => Effect.Effect<BrowserTabRecord | undefined>;
	readonly requireOwnedTab: (
		threadId: string,
		tabRef?: number | string,
	) => Effect.Effect<BrowserTabRecord, BrokerFault>;
	readonly invokeSidecarRaw: (
		tool: NativeBrowserToolName,
		tabId: string,
		args: Readonly<Record<string, unknown>>,
	) => Effect.Effect<
		{ readonly output: unknown; readonly body?: Uint8Array<ArrayBuffer> },
		BrokerFault
	>;
	readonly privateFillTab: (request: {
		readonly tabId: string;
		readonly frameOrigin: string;
		readonly expectedOrigin: string;
		readonly kind: "login" | "totp" | "card" | "identity";
		readonly fields: readonly {
			readonly role: string;
			readonly bytes: Uint8Array<ArrayBuffer>;
			readonly selector?: string;
		}[];
	}) => Effect.Effect<
		{ readonly filled: number; readonly roles: readonly string[]; readonly origin: string },
		BrokerFault
	>;
}

export class BrowserEngine extends Context.Service<BrowserEngine, BrowserEngineService>()(
	"@hudson/broker/BrowserEngine",
) {}

export interface BrowserEngineOptions {
	readonly sidecar?: SidecarDriverPort;
	readonly remoteRouter?: RemoteBrowserRouterPort;
	readonly pairingSecret?: Uint8Array<ArrayBuffer>;
	readonly masterKey?: Uint8Array<ArrayBuffer>;
	readonly redactText?: (text: string) => string;
}

export interface BrowserEngineState {
	readonly ledger: BrokerLedgerService;
	readonly profileVault: ProfileVaultService;
	readonly secrets: SecretProviderService;
	readonly options: BrowserEngineOptions | undefined;
	readonly sidecar: SidecarDriverPort;
	readonly liveView: LiveViewHub;
	readonly tabsRef: Ref.Ref<Map<string, BrowserTabRecord>>;
	readonly nextTabNumRef: Ref.Ref<number>;
	readonly leasesByThreadProfileRef: Ref.Ref<Map<string, ActiveProfileLease>>;
	readonly stickyRemoteRef: Ref.Ref<Map<string, string>>;
	readonly approvalsRef: Ref.Ref<Map<string, PageFactApproval>>;
	readonly extensionPeersRef: Ref.Ref<Map<string, ExtensionPeerState>>;
	readonly settingsRef: Ref.Ref<typeof BpExtensionSettings.Type>;
	readonly pairingKey: Uint8Array<ArrayBuffer>;
	readonly redact: (value: string) => string;
}
