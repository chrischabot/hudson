import { join } from "node:path";
import { randomBytes } from "@hudson/protocol/crypto";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import {
	type BrowserEngineOptions,
	type BrowserEngineService,
	makeBrowserEngine,
} from "./browser.ts";
import {
	type CapabilitiesOptions,
	type CapabilitiesServicePort,
	makeCapabilitiesService,
} from "./capabilities.ts";
import {
	type CatalogueOptions,
	type CatalogueServicePort,
	makeCatalogueService,
} from "./catalogue.ts";
import {
	type CommerceEngineOptions,
	type CommerceEngineService,
	makeCommerceEngine,
} from "./commerce.ts";
import {
	type ComputerBridgeOptions,
	type ComputerBridgeService,
	makeComputerBridge,
} from "./computer.ts";
import type { BrokerFault, ProfileLeaseError } from "./errors.ts";
import { type BrokerLedgerService, makeBrokerLedger } from "./ledger.ts";
import { type LiveViewHub, makeLiveViewHub } from "./live-view.ts";
import { type McpManagerOptions, type McpManagerService, makeMcpManager } from "./mcp.ts";
import {
	makeProfileVault,
	type ProfileVaultOptions,
	type ProfileVaultService,
} from "./profile-vault.ts";
import {
	type CompositeSecretProviderOptions,
	makeCompositeSecretProvider,
	type SecretProviderService,
} from "./secrets.ts";
import {
	makeSimulatorEngine,
	type SimulatorEngineOptions,
	type SimulatorEngineService,
} from "./simulator/index.ts";
import {
	type BrokerDispatchServices,
	type BrokerServerOptions,
	type BrokerServerService,
	createFullBrokerHandlers,
	makeBrokerServer,
} from "./transport.ts";
import {
	makeWebsiteEngine,
	type WebsiteEngineService,
	type WebsiteExecutorPort,
} from "./website.ts";

export * from "./browser.ts";
export * from "./capabilities.ts";
export * from "./catalogue.ts";
export * from "./commerce.ts";
export * from "./computer.ts";
export * from "./duplex.ts";
export * from "./errors.ts";
export * from "./ledger.ts";
export * from "./live-view.ts";
export * from "./mcp.ts";
export * from "./page-facts.ts";
export * from "./profile-vault.ts";
export * from "./secrets.ts";
export * from "./simulator/index.ts";
export * from "./transport.ts";
export * from "./website.ts";

interface BrokerRuntimeOptions {
	readonly dataDir: string;
	readonly ledgerPath?: string;
	readonly brokerEpoch?: number;
	readonly masterKey?: Uint8Array<ArrayBuffer>;
	readonly ticketKey?: Uint8Array<ArrayBuffer>;
	readonly catalogue?: CatalogueOptions;
	readonly secrets?: Omit<CompositeSecretProviderOptions, "masterKey">;
	readonly profileVault?: Omit<ProfileVaultOptions, "profilesDir" | "masterKey">;
	readonly browser?: BrowserEngineOptions;
	readonly computer?: ComputerBridgeOptions;
	readonly mcp?: Omit<McpManagerOptions, "masterKey">;
	readonly commerce?: CommerceEngineOptions;
	readonly websiteExecutor?: WebsiteExecutorPort;
	readonly capabilities?: CapabilitiesOptions;
	readonly simulator?: Omit<SimulatorEngineOptions, "dataDir" | "liveView">;
	readonly server?: Pick<
		BrokerServerOptions,
		"verifyPeer" | "verifyPlacementEpoch" | "onSecretBodyZeroed"
	>;
	readonly overrides?: BrokerDispatchServices["overrides"];
}

export interface BrokerRuntime {
	readonly ledger: BrokerLedgerService;
	readonly profileVault: ProfileVaultService;
	readonly secrets: SecretProviderService;
	readonly catalogue: CatalogueServicePort;
	readonly mcp: McpManagerService;
	readonly browser: BrowserEngineService;
	readonly computer: ComputerBridgeService;
	readonly commerce: CommerceEngineService;
	readonly website: WebsiteEngineService;
	readonly capabilities: CapabilitiesServicePort;
	readonly liveView: LiveViewHub;
	readonly simulator: SimulatorEngineService;
	readonly server: BrokerServerService;
	readonly brokerEpoch: number;
	readonly masterKey: Uint8Array<ArrayBuffer>;
	readonly ticketKey: Uint8Array<ArrayBuffer>;
}

export function makeBrokerRuntime(
	options: BrokerRuntimeOptions,
): Effect.Effect<BrokerRuntime, BrokerFault | ProfileLeaseError, Scope.Scope> {
	return Effect.gen(function* () {
		const masterKey = options.masterKey ?? randomBytes(32);
		const ticketKey = options.ticketKey ?? randomBytes(32);
		const brokerEpoch = options.brokerEpoch ?? 1;
		const ledgerPath = options.ledgerPath ?? join(options.dataDir, "broker.sqlite");
		const profilesDir = join(options.dataDir, "profiles");
		const spillDir = join(options.dataDir, "spill");

		const ledger = yield* makeBrokerLedger(ledgerPath);
		const profileVault = yield* makeProfileVault(ledger, {
			profilesDir,
			masterKey,
			...(options.profileVault ?? {}),
		});
		const secrets = yield* makeCompositeSecretProvider(ledger, {
			masterKey,
			...(options.secrets ?? {}),
		});
		const catalogue = yield* makeCatalogueService(ledger, {
			masterKey,
			...(options.catalogue ?? {}),
			...(options.mcp?.ownerServers
				? { initialMcpServers: [...options.mcp.ownerServers().servers.keys()] }
				: {}),
		});
		const mcp = yield* makeMcpManager(ledger, catalogue, secrets, {
			masterKey,
			...(options.mcp ?? {}),
		});
		const browser = yield* makeBrowserEngine(ledger, profileVault, secrets, {
			masterKey,
			...(options.browser ?? {}),
		});
		const computer = yield* makeComputerBridge(secrets, options.computer);
		const commerce = yield* makeCommerceEngine(ledger, browser, secrets, options.commerce);
		const website = yield* makeWebsiteEngine(ledger, masterKey, browser, options.websiteExecutor);
		const capabilities = yield* makeCapabilitiesService(
			secrets,
			options.capabilities,
			mcp.webSearch,
		);
		const liveView = yield* makeLiveViewHub();
		const simulator = yield* makeSimulatorEngine({
			dataDir: options.dataDir,
			liveView,
			...(options.simulator ?? {}),
		});

		const handlers = createFullBrokerHandlers({
			ledger,
			catalogue,
			mcp,
			secrets,
			browser,
			computer,
			commerce,
			website,
			capabilities,
			simulator,
			...(options.overrides !== undefined ? { overrides: options.overrides } : {}),
		});

		const defaultVerifyPlacementEpoch = (identity: {
			readonly threadId: string;
			readonly placementEpoch?: number;
		}): Effect.Effect<boolean> =>
			Effect.gen(function* () {
				const current = yield* ledger.getPlacementEpoch(identity.threadId);
				const claimed = identity.placementEpoch;
				if (current !== undefined) {
					if (claimed === undefined || claimed < current) {
						return false;
					}
					if (claimed > current) {
						yield* ledger.setPlacementEpoch(identity.threadId, claimed).pipe(Effect.ignore);
					}
					return true;
				}
				if (claimed !== undefined) {
					yield* ledger.setPlacementEpoch(identity.threadId, claimed).pipe(Effect.ignore);
				}
				return true;
			});

		const server = yield* makeBrokerServer(ledger, handlers, {
			brokerEpoch,
			ticketKey,
			spillDir,
			verifyPlacementEpoch: options.server?.verifyPlacementEpoch ?? defaultVerifyPlacementEpoch,
			...(options.server?.verifyPeer !== undefined
				? { verifyPeer: options.server.verifyPeer }
				: {}),
			...(options.server?.onSecretBodyZeroed !== undefined
				? { onSecretBodyZeroed: options.server.onSecretBodyZeroed }
				: {}),
		});

		return {
			ledger,
			profileVault,
			secrets,
			catalogue,
			mcp,
			browser,
			computer,
			commerce,
			website,
			capabilities,
			liveView,
			simulator,
			server,
			brokerEpoch,
			masterKey,
			ticketKey,
		};
	});
}
