import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import type { CatalogueServicePort } from "../catalogue.ts";
import { startCoverageReporter } from "../coverage-reporter.ts";
import type { BrokerFault } from "../errors.ts";
import type { BrokerLedgerService } from "../ledger.ts";
import type { SecretProviderService } from "../secrets.ts";
import { makeAppOps } from "./apps.ts";
import { makeCallOps } from "./calls.ts";
import { makeProfileConnections } from "./codex-profile.ts";
import { makeElicitationOps } from "./elicitation.ts";
import { makeOAuthOps } from "./oauth.ts";
import { makeOwnerAuthOps } from "./owner-auth.ts";
import { makeOwnerServerOps } from "./owner-servers.ts";
import { makeResourcePromptOps } from "./resources-prompts.ts";
import { makeSamplingOps } from "./sampling.ts";
import { makeSdkTransportFactory } from "./sdk-transport.ts";
import { makeServerOps } from "./servers.ts";
import { makeStdioOps } from "./stdio.ts";
import {
	MCP_DEFAULT_CONNECT_TIMEOUT_MS,
	MCP_DEFAULT_LOCAL_CEILING_MS,
	MCP_STDIO_IDLE_STOP_MS,
	type McpCoverageObservation,
	type McpManagerOptions,
	type McpManagerService,
	type McpManagerState,
	OWNER_SYNC_RETRY_MS,
	type RegisteredMcpServer,
} from "./types.ts";

import { makeMcpWebSearch } from "./web-search.ts";

export function makeMcpManager(
	ledger: BrokerLedgerService,
	catalogue: CatalogueServicePort,
	secrets: SecretProviderService,
	options: McpManagerOptions,
): Effect.Effect<McpManagerService, BrokerFault, Scope.Scope> {
	return Effect.gen(function* () {
		const connectTimeoutMs = options.connectTimeoutMs ?? MCP_DEFAULT_CONNECT_TIMEOUT_MS;
		const serversRef = yield* Ref.make(new Map<string, RegisteredMcpServer>());
		const pendingAdds = new Set<string>();
		const report = options.onCoverage
			? yield* startCoverageReporter(
					options.onCoverage,
					options.ownerSyncRetryMs ?? OWNER_SYNC_RETRY_MS,
				)
			: undefined;
		const reportCoverage = (
			kind: McpCoverageObservation["kind"],
			name: string,
			available: boolean,
			observedAt: number,
		) => (report ? report({ kind, name, available, observedAt }) : Effect.void);
		const samplingInFlightRef = yield* Ref.make(new Map<string, number>());
		const pollerFibersRef = yield* Ref.make(new Map<string, Fiber.Fiber<void, never>>());

		// invariant(03-host-broker §160): close all active MCP transports and spawned stdio child processes when scope exits
		yield* Effect.addFinalizer(() =>
			Effect.gen(function* () {
				const fibers = yield* Ref.getAndSet(
					pollerFibersRef,
					new Map<string, Fiber.Fiber<void, never>>(),
				);
				for (const fiber of fibers.values()) {
					yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
				}
				const servers = yield* Ref.getAndSet(serversRef, new Map<string, RegisteredMcpServer>());
				for (const reg of servers.values()) {
					if (reg.transport.close) {
						yield* reg.transport.close().pipe(Effect.ignore);
					}
				}
			}),
		);

		const state: McpManagerState = {
			ledger,
			catalogue,
			secrets,
			options,
			localCeilingMs: options.localCeilingMs ?? MCP_DEFAULT_LOCAL_CEILING_MS,
			stdioIdleStopMs: options.stdioIdleStopMs ?? MCP_STDIO_IDLE_STOP_MS,
			connectTimeoutMs,
			ownerSyncRetryMs: options.ownerSyncRetryMs ?? OWNER_SYNC_RETRY_MS,
			healthProbeTimeoutMs: options.healthProbeTimeoutMs ?? Math.min(connectTimeoutMs, 5_000),
			allowPrivateMcpUrls: options.allowPrivateMcpUrls ?? false,
			defaultClientId: options.defaultOAuthClientId ?? "hudson-broker",
			defaultRedirectUri: options.defaultOAuthRedirectUri ?? "http://127.0.0.1/oauth/callback",
			serversRef,
			pendingAdds,
			samplingInFlightRef,
			pollerFibersRef,
			reportCoverage,
		};

		const stdioOps = makeStdioOps(state);
		const oauthOps = makeOAuthOps(state);
		const samplingOps = makeSamplingOps(state);
		const profileTransport = yield* makeProfileConnections(
			stdioOps.buildNarrowStdioEnv(undefined),
			connectTimeoutMs,
		);
		const createSdkMcpTransport = makeSdkTransportFactory(state, {
			profileTransport,
			buildNarrowStdioEnv: stdioOps.buildNarrowStdioEnv,
			recordStdioCrash: stdioOps.recordStdioCrash,
		});
		const serverOps = makeServerOps(state, {
			createSdkMcpTransport,
			beginOAuthPkce: oauthOps.beginOAuthPkce,
		});
		yield* serverOps.initInitialServers();
		const callOps = makeCallOps(state, { requireServer: serverOps.requireServer });
		const elicitationOps = makeElicitationOps(state, { requireServer: serverOps.requireServer });
		const resourcePromptOps = makeResourcePromptOps(state, {
			requireServer: serverOps.requireServer,
			isServerAccessible: serverOps.isServerAccessible,
		});
		const appOps = makeAppOps(state, { requireServer: serverOps.requireServer });
		const ownerServerOps = yield* makeOwnerServerOps(state, {
			createSdkMcpTransport,
			addServer: serverOps.addServer,
			removeServer: serverOps.removeServer,
			syncServerCatalogue: serverOps.syncServerCatalogue,
		});
		const ownerAuthOps = yield* makeOwnerAuthOps(state, {
			validateOAuthPinUrl: oauthOps.validateOAuthPinUrl,
			beginOAuthPkce: oauthOps.beginOAuthPkce,
			reconcileOAuthCallback: oauthOps.reconcileOAuthCallback,
		});

		return {
			addServer: serverOps.addServer,
			removeServer: serverOps.removeServer,
			authServer: serverOps.authServer,
			beginOAuthPkce: oauthOps.beginOAuthPkce,
			reconcileOAuthCallback: oauthOps.reconcileOAuthCallback,
			revokeOAuthGrant: oauthOps.revokeOAuthGrant,
			notifyToolsListChanged: serverOps.notifyToolsListChanged,
			recordStdioCrash: stdioOps.recordStdioCrash,
			sweepIdleStdioServers: stdioOps.sweepIdleStdioServers,
			buildNarrowStdioEnv: stdioOps.buildNarrowStdioEnv,
			call: callOps.call,
			webSearch: makeMcpWebSearch(state, callOps.call, serverOps.isServerAccessible),
			resume: callOps.resume,
			elicitationForm: elicitationOps.elicitationForm,
			elicitationSecrets: elicitationOps.elicitationSecrets,
			answer: elicitationOps.answer,
			cancel: callOps.cancel,
			ack: callOps.ack,
			adoptPendingTasksOnRestart: callOps.adoptPendingTasksOnRestart,
			resourcesList: resourcePromptOps.resourcesList,
			resourcesRead: resourcePromptOps.resourcesRead,
			promptsList: resourcePromptOps.promptsList,
			promptsGet: resourcePromptOps.promptsGet,
			complete: resourcePromptOps.complete,
			appRequest: appOps.appRequest,
			executeSampling: samplingOps.executeSampling,
			syncOwnerServers: ownerServerOps.syncOwnerServers,
			checkOwnerServersHealth: ownerServerOps.checkOwnerServersHealth,
			probeServer: ownerServerOps.probeServer,
			ownerServerTools: ownerServerOps.ownerServerTools,
			restartOwnerServer: ownerServerOps.restartOwnerServer,
			ownerAuthBegin: ownerAuthOps.ownerAuthBegin,
			ownerAuthStatus: ownerAuthOps.ownerAuthStatus,
			ownerAuthCancel: ownerAuthOps.ownerAuthCancel,
			ownerSignOut: ownerAuthOps.ownerSignOut,
		} satisfies McpManagerService;
	});
}
