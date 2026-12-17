import { type BpExtensionSettings, nativeBrowserToolRegistry } from "@hudson/protocol/bp";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { BrokerLedgerService } from "../ledger.ts";
import { makeLiveViewHub } from "../live-view.ts";
import type { PageFactApproval } from "../page-facts.ts";
import type { ActiveProfileLease, ProfileVaultService } from "../profile-vault.ts";
import type { SecretProviderService } from "../secrets.ts";
import { makeExecutionOps } from "./execution.ts";
import {
	loadOrCreateExtensionPairingKey,
	makeExtensionOps,
	mergeExtensionSettings,
} from "./extension.ts";
import { makeGuardOps } from "./guard.ts";
import { makeSecretsFillOps } from "./secrets-fill.ts";
import { makeUnconfiguredSidecarDriver } from "./sidecar.ts";
import { makeTabOps } from "./tabs.ts";
import {
	type BrowserEngineOptions,
	type BrowserEngineService,
	type BrowserEngineState,
	type BrowserTabRecord,
	EXTENSION_SETTINGS_KEY,
	type ExtensionPeerState,
} from "./types.ts";

export function makeBrowserEngine(
	ledger: BrokerLedgerService,
	profileVault: ProfileVaultService,
	secrets: SecretProviderService,
	options?: BrowserEngineOptions,
): Effect.Effect<BrowserEngineService> {
	return Effect.gen(function* () {
		const sidecar = options?.sidecar ?? makeUnconfiguredSidecarDriver();
		const liveView = yield* makeLiveViewHub();
		const tabsRef = yield* Ref.make(new Map<string, BrowserTabRecord>());
		const nextTabNumRef = yield* Ref.make(1);
		const leasesByThreadProfileRef = yield* Ref.make(new Map<string, ActiveProfileLease>());
		const stickyRemoteRef = yield* Ref.make(new Map<string, string>());
		const approvalsRef = yield* Ref.make(new Map<string, PageFactApproval>());
		const extensionPeersRef = yield* Ref.make(new Map<string, ExtensionPeerState>());
		const storedSettings = JSON.parse(
			ledger.db
				.query<{ value: string }, [string]>("SELECT value FROM broker_meta WHERE key = ?")
				.get(EXTENSION_SETTINGS_KEY)?.value ?? "{}",
		) as Record<string, unknown>;
		const settingsRef = yield* Ref.make<typeof BpExtensionSettings.Type>(
			mergeExtensionSettings({ humanInput: true, idleCloseMinutes: 30 }, storedSettings),
		);
		const pairingKey =
			options?.pairingSecret ??
			(yield* loadOrCreateExtensionPairingKey(ledger, options?.masterKey));

		const redact = (value: string): string =>
			options?.redactText ? options.redactText(value) : value;

		const state: BrowserEngineState = {
			ledger,
			profileVault,
			secrets,
			options,
			sidecar,
			liveView,
			tabsRef,
			nextTabNumRef,
			leasesByThreadProfileRef,
			stickyRemoteRef,
			approvalsRef,
			extensionPeersRef,
			settingsRef,
			pairingKey,
			redact,
		};

		const listNativeTools: BrowserEngineService["listNativeTools"] = (surface = "all") => {
			if (surface === "all") return nativeBrowserToolRegistry;
			return nativeBrowserToolRegistry.filter((spec) => spec.surfaces.includes(surface));
		};

		const extOps = makeExtensionOps(state);
		const tabOps = makeTabOps(state, extOps);
		const guardOps = makeGuardOps(state);
		const fillOps = makeSecretsFillOps(state, tabOps);
		const execOps = makeExecutionOps(state, { ...tabOps, ...guardOps });

		return {
			liveView,
			listNativeTools,
			getTab: tabOps.getTab,
			pairExtension: extOps.pairExtension,
			pairBegin: extOps.pairBegin,
			pairList: extOps.pairList,
			pairRevoke: extOps.pairRevoke,
			extensionSettings: extOps.extensionSettings,
			revokeExtension: extOps.revokeExtension,
			extensionStatus: extOps.extensionStatus,
			call: execOps.call,
			execute: execOps.execute,
			runBatch: execOps.runBatch,
			extract: execOps.extract,
			tabs: tabOps.tabs,
			status: tabOps.status,
			settings: extOps.settings,
			handoff: tabOps.handoff,
			demonstrate: tabOps.demonstrate,
			sessions: tabOps.sessions,
			closeSession: tabOps.closeSession,
			login: fillOps.login,
			code: fillOps.code,
			resolveAndFill: fillOps.resolveAndFill,
			resolveForRemoteFill: fillOps.resolveForRemoteFill,
			readCheckoutTab: tabOps.readCheckoutTab,
			requireOwnedTab: tabOps.requireOwnedTab,
			invokeSidecarRaw: tabOps.invokeSidecarRaw,
			privateFillTab: tabOps.privateFillTab,
		} satisfies BrowserEngineService;
	});
}
