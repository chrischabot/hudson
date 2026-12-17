import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import {
	BP_INLINE_BODY_THRESHOLD_BYTES,
	BP_PROTOCOL_VERSION,
	type BpAppsRequestParams,
	type BpBrowserCallParams,
	type BpBrowserCloseParams,
	type BpBrowserCodeParams,
	type BpBrowserDemonstrateParams,
	type BpBrowserExecuteParams,
	type BpBrowserExtractParams,
	type BpBrowserHandoffParams,
	type BpBrowserLoginParams,
	type BpBrowserOwnerPairBeginParams,
	type BpBrowserOwnerPairRevokeParams,
	type BpBrowserOwnerSettingsParams,
	type BpBrowserPayParams,
	type BpBrowserRunParams,
	type BpBrowserSessionsParams,
	type BpBrowserSettingsParams,
	type BpBrowserStatusParams,
	type BpBrowserTabsParams,
	type BpCatalogCardParams,
	type BpCatalogChangesParams,
	type BpCatalogSearchParams,
	type BpCatalogSummaryParams,
	type BpCatalogViewParams,
	type BpComputerCallParams,
	type BpComputerResetParams,
	type BpComputerStatusParams,
	type BpComputerToolsParams,
	type BpGitCredentialParams,
	BpHelloParams,
	type BpHelloResult,
	type BpMcpAckParams,
	type BpMcpAnswerParams,
	type BpMcpCallParams,
	type BpMcpCancelParams,
	type BpMcpCompleteParams,
	type BpMcpFormBinding,
	type BpMcpPromptsGetParams,
	type BpMcpPromptsListParams,
	type BpMcpResourcesListParams,
	type BpMcpResourcesReadParams,
	type BpMcpResumeParams,
	type BpMcpSecretsParams,
	type BpOwnerAuthBeginParams,
	type BpOwnerAuthFlowParams,
	type BpOwnerSecretConfigureParams,
	type BpOwnerSecretDeleteParams,
	type BpOwnerSecretMetadataParams,
	type BpOwnerSecretRefreshParams,
	type BpOwnerSecretSetParams,
	type BpOwnerServerParams,
	type BpOwnerServerProbeParams,
	type BpOwnerSignOutParams,
	type BpOwnerSkillBindParams,
	type BpOwnerSkillInstallParams,
	type BpOwnerSkillListParams,
	type BpPaymentLinkTokenParams,
	type BpPrecheckRunParams,
	type BpSecretHandleForNameParams,
	type BpSecretsListParams,
	type BpSecretsResolveAndFillParams,
	type BpSecretsResolveForRemoteFillParams,
	type BpServersAddParams,
	type BpServersAuthParams,
	type BpServersRemoveParams,
	type BpSkillsDraftParams,
	type BpSkillsEnsureParams,
	type BpSkillsFindParams,
	type BpSkillsInstallParams,
	type BpSkillsReadParams,
	type BpSkillsResolveParams,
	type BpSkillsSubmitParams,
	type BpTranscribeParams,
	type BpWebFetchParams,
	type BpWebSearchParams,
	type BpWebStructuredParams,
	type BpWebsiteCallParams,
	type BrokerMethod,
	bpMethodNames,
	bpMethodTable,
	type OwnerSecretHandleParams,
} from "@hudson/protocol/bp";
import { decodeEnvelope } from "@hudson/protocol/codec";
import {
	constantTimeEqual,
	hexEncode,
	hmacSha256,
	randomBytes,
	sha256,
	zeroize,
} from "@hudson/protocol/crypto";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { BP1_WIRE_LIMITS } from "@hudson/protocol/limits";
import { atomicPublishSync, ensurePrivateDirectorySync } from "@hudson/store/fs";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { BrowserEngine, type BrowserEngineService } from "./browser.ts";
import { CapabilitiesService, type CapabilitiesServicePort } from "./capabilities.ts";
import { CatalogueService, type CatalogueServicePort } from "./catalogue.ts";
import { CommerceEngine, type CommerceEngineService } from "./commerce.ts";
import { ComputerBridge, type ComputerBridgeService } from "./computer.ts";
import type { DuplexEndpoint } from "./duplex.ts";
import {
	BP_FAULT_CODES,
	type BpFaultCode,
	BrokerFault,
	bpFaultToJsonRpcError,
	brokerFault,
	brokerPreEffectFault,
	isExplicitPreEffectError,
} from "./errors.ts";
import {
	BrokerLedger,
	type BrokerLedgerService,
	classifyAmbiguousOutcome,
	computeRequestDigest,
	isSecretBearingMethod,
	type LedgerCallKey,
	type StoredReply,
} from "./ledger.ts";
import { McpManager, type McpManagerService } from "./mcp.ts";
import { type BrokerPrincipal, isBrokerPrincipal, refusePrincipal } from "./principal-gate.ts";
import {
	encodeSecretBytes,
	findOnePasswordMcpBinary,
	normalizeOrigin,
	SecretProvider,
	type SecretProviderService,
} from "./secrets.ts";
import { WebsiteEngine, type WebsiteEngineService } from "./website.ts";

const textEncoder = new TextEncoder();

export const DEFAULT_BROKER_TICKET_TTL_MS = 5 * 60_000;
const MAX_CONCURRENT_NORMAL_REQUESTS = 64;
const MAX_CONCURRENT_CONTROL_REQUESTS = 16;

const NON_BLOCKING_CONTROL_METHODS = new Set<string>([
	"mcp.cancel",
	"mcp.ack",
	"browser.close",
	"computer.reset",
	"browser.status",
	"computer.status",
]);

export type { BrokerPrincipal };

export interface BrokerPeerIdentity {
	readonly threadId: string;
	readonly runnerInstanceId: string;
	readonly principal?: BrokerPrincipal;
	readonly placementEpoch?: number;
	readonly traceparent?: string;
}

export interface BrokerTicketOptions {
	readonly principal?: BrokerPrincipal;
	readonly ttlMs?: number;
	readonly expiresAt?: number;
	readonly nonce?: string;
	readonly nowMs?: number;
}

export interface StagedBodyRef {
	readonly path: string;
	readonly sha256: string;
	readonly bytes: number;
}

export interface BpDispatchReply {
	readonly result: unknown;
	readonly body?: Uint8Array<ArrayBuffer>;
}

export interface BpClientResponse<R = unknown> {
	readonly result: R;
	readonly body?: Uint8Array<ArrayBuffer>;
	readonly staged?: StagedBodyRef;
}

function signBrokerTicketMac(
	key: Uint8Array,
	brokerEpoch: number,
	threadId: string,
	runnerInstanceId: string,
	placementEpoch: number | undefined,
	expiresAt: number,
	nonce: string,
	principal: BrokerPrincipal,
): string {
	const payload = textEncoder.encode(
		`hudson/bp1/ticket/v1:${brokerEpoch}:${threadId}:${runnerInstanceId}:${placementEpoch ?? 0}:${expiresAt}:${nonce}:${principal}`,
	);
	return hexEncode(hmacSha256(key, payload));
}

export function issueBrokerSessionTicket(
	key: Uint8Array,
	brokerEpoch: number,
	threadId: string,
	runnerInstanceId: string,
	placementEpoch?: number,
	options?: BrokerTicketOptions,
): string {
	const nowMs = options?.nowMs ?? Date.now();
	const ttlMs = options?.ttlMs ?? DEFAULT_BROKER_TICKET_TTL_MS;
	const expiresAt = options?.expiresAt ?? nowMs + ttlMs;
	const nonce = options?.nonce ?? hexEncode(randomBytes(16));
	const principal: BrokerPrincipal = options?.principal ?? "runner";
	const mac = signBrokerTicketMac(
		key,
		brokerEpoch,
		threadId,
		runnerInstanceId,
		placementEpoch,
		expiresAt,
		nonce,
		principal,
	);
	return `v1.${expiresAt}.${nonce}.${principal}.${mac}`;
}

export type TicketVerificationResult =
	| {
			readonly valid: true;
			readonly principal: BrokerPrincipal;
			readonly expiresAt: number;
			readonly nonce: string;
	  }
	| {
			readonly valid: false;
			readonly reason: "malformed" | "expired" | "bad_signature";
	  };

export function parseAndVerifyBrokerSessionTicket(
	key: Uint8Array,
	ticket: string,
	brokerEpoch: number,
	threadId: string,
	runnerInstanceId: string,
	placementEpoch?: number,
	nowMs = Date.now(),
): TicketVerificationResult {
	const parts = ticket.split(".");
	if (parts.length !== 5) return { valid: false, reason: "malformed" };
	const [version, expiresAtStr, nonce, principalStr, providedMac] = parts;
	if (
		version !== "v1" ||
		!expiresAtStr ||
		!/^\d+$/u.test(expiresAtStr) ||
		!nonce ||
		!/^[0-9a-f]{16,128}$/iu.test(nonce) ||
		!principalStr ||
		!isBrokerPrincipal(principalStr) ||
		!providedMac ||
		!/^[0-9a-f]{64}$/iu.test(providedMac)
	) {
		return { valid: false, reason: "malformed" };
	}
	const expiresAt = Number(expiresAtStr);
	if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
		return { valid: false, reason: "malformed" };
	}
	const expectedMac = signBrokerTicketMac(
		key,
		brokerEpoch,
		threadId,
		runnerInstanceId,
		placementEpoch,
		expiresAt,
		nonce,
		principalStr,
	);
	if (!constantTimeEqual(textEncoder.encode(expectedMac), textEncoder.encode(providedMac))) {
		return { valid: false, reason: "bad_signature" };
	}
	if (nowMs > expiresAt) {
		return { valid: false, reason: "expired" };
	}
	return { valid: true, principal: principalStr, expiresAt, nonce };
}

export function verifyBrokerSessionTicket(
	key: Uint8Array,
	ticket: string,
	brokerEpoch: number,
	threadId: string,
	runnerInstanceId: string,
	placementEpoch?: number,
	nowMs = Date.now(),
): boolean {
	return parseAndVerifyBrokerSessionTicket(
		key,
		ticket,
		brokerEpoch,
		threadId,
		runnerInstanceId,
		placementEpoch,
		nowMs,
	).valid;
}

export interface BrokerMethodHandlers {
	readonly dispatch: (
		identity: BrokerPeerIdentity,
		method: Exclude<BrokerMethod, "hello">,
		params: unknown,
		paramsDigest: string,
		body?: Uint8Array<ArrayBuffer>,
	) => Effect.Effect<BpDispatchReply, BrokerFault>;
	readonly catalogueRevision: () => Effect.Effect<string>;
}

export interface BrokerDispatchServices {
	readonly ledger: BrokerLedgerService;
	readonly catalogue: CatalogueServicePort;
	readonly mcp: McpManagerService;
	readonly secrets: SecretProviderService;
	readonly browser: BrowserEngineService;
	readonly computer: ComputerBridgeService;
	readonly commerce: CommerceEngineService;
	readonly website: WebsiteEngineService;
	readonly capabilities: CapabilitiesServicePort;
	readonly overrides?: Partial<
		Record<
			Exclude<BrokerMethod, "hello">,
			(
				identity: BrokerPeerIdentity,
				params: unknown,
				paramsDigest: string,
				body?: Uint8Array<ArrayBuffer>,
			) => Effect.Effect<BpDispatchReply, BrokerFault>
		>
	>;
}

export function createFullBrokerHandlers(services: BrokerDispatchServices): BrokerMethodHandlers {
	const dispatch: BrokerMethodHandlers["dispatch"] = (
		identity,
		method,
		rawParams,
		paramsDigest,
		body,
	) => {
		const override = services.overrides?.[method];
		if (override) {
			return override(identity, rawParams, paramsDigest, body);
		}
		switch (method) {
			case "catalog.view":
				return services.catalogue
					.createView(rawParams as typeof BpCatalogViewParams.Type, identity.threadId)
					.pipe(Effect.map((result) => ({ result })));
			case "catalog.search":
				return services.catalogue
					.search(rawParams as typeof BpCatalogSearchParams.Type, identity.threadId)
					.pipe(Effect.map((result) => ({ result })));
			case "catalog.card":
				return services.catalogue
					.cards(rawParams as typeof BpCatalogCardParams.Type, identity.threadId)
					.pipe(Effect.map((result) => ({ result })));
			case "catalog.summary":
				return services.catalogue
					.summary(rawParams as typeof BpCatalogSummaryParams.Type, identity.threadId)
					.pipe(Effect.map((result) => ({ result })));
			case "catalog.changes":
				return services.catalogue
					.changes(rawParams as typeof BpCatalogChangesParams.Type, identity.threadId)
					.pipe(Effect.map((result) => ({ result })));
			case "skills.resolve":
				return services.catalogue
					.skillsResolve(rawParams as typeof BpSkillsResolveParams.Type)
					.pipe(Effect.map((result) => ({ result })));
			case "skills.read":
				return services.catalogue
					.skillsRead(rawParams as typeof BpSkillsReadParams.Type, identity.threadId)
					.pipe(Effect.map((result) => ({ result })));
			case "skills.ensure":
				return services.catalogue
					.skillsEnsure(rawParams as typeof BpSkillsEnsureParams.Type, identity.threadId)
					.pipe(Effect.map((result) => ({ result })));
			case "skills.draft":
				return services.catalogue
					.skillsDraft(rawParams as typeof BpSkillsDraftParams.Type, identity.threadId)
					.pipe(Effect.map((result) => ({ result })));
			case "skills.submit":
				return services.catalogue
					.skillsSubmit(rawParams as typeof BpSkillsSubmitParams.Type)
					.pipe(Effect.map((result) => ({ result })));
			case "skills.find":
				return services.catalogue
					.skillsFind(rawParams as typeof BpSkillsFindParams.Type)
					.pipe(Effect.map((result) => ({ result })));
			case "skills.install":
				return services.catalogue
					.skillsInstall(rawParams as typeof BpSkillsInstallParams.Type)
					.pipe(Effect.map((result) => ({ result })));
			case "skills.unpin":
				return services.catalogue.skillsUnpin(rawParams).pipe(Effect.map((result) => ({ result })));
			case "servers.add":
				return services.mcp
					.addServer(
						rawParams as typeof BpServersAddParams.Type,
						undefined,
						identity.runnerInstanceId,
						identity.principal ?? "runner",
					)
					.pipe(Effect.map((result) => ({ result })));
			case "servers.remove":
				return services.mcp
					.removeServer(
						rawParams as typeof BpServersRemoveParams.Type,
						identity.principal ?? "runner",
					)
					.pipe(Effect.map((result) => ({ result })));
			case "servers.auth":
				return services.mcp
					.authServer(rawParams as typeof BpServersAuthParams.Type)
					.pipe(Effect.map((result) => ({ result })));
			case "servers.owner.list":
			case "servers.owner.probe":
			case "servers.owner.tools":
			case "servers.owner.restart":
			case "servers.owner.authBegin":
			case "servers.owner.authStatus":
			case "servers.owner.authCancel":
			case "servers.owner.signOut":
			case "skills.owner.install":
			case "skills.owner.bind":
			case "skills.owner.list": {
				if (identity.principal !== "host")
					return Effect.fail(
						brokerPreEffectFault(
							"denied",
							{ reason: "host_call_only" },
							"Owner tool servers and skills are managed only by the host daemon.",
						),
					);
				const reply = <A>(effect: Effect.Effect<A, BrokerFault>) =>
					effect.pipe(Effect.map((result) => ({ result })));
				const server = (rawParams as typeof BpOwnerServerParams.Type).server;
				const flowId = (rawParams as typeof BpOwnerAuthFlowParams.Type).flowId;
				if (method === "servers.owner.list") return reply(services.mcp.syncOwnerServers());
				if (method === "servers.owner.probe")
					return reply(
						services.mcp.probeServer((rawParams as typeof BpOwnerServerProbeParams.Type).entry),
					);
				if (method === "servers.owner.tools") return reply(services.mcp.ownerServerTools(server));
				if (method === "servers.owner.restart")
					return reply(services.mcp.restartOwnerServer(server));
				if (method === "servers.owner.authBegin")
					return reply(
						services.mcp.ownerAuthBegin(rawParams as typeof BpOwnerAuthBeginParams.Type),
					);
				if (method === "servers.owner.authStatus")
					return reply(services.mcp.ownerAuthStatus(flowId));
				if (method === "servers.owner.authCancel")
					return reply(services.mcp.ownerAuthCancel(flowId));
				if (method === "servers.owner.signOut")
					return reply(
						services.mcp.ownerSignOut((rawParams as typeof BpOwnerSignOutParams.Type).grant),
					);
				if (method === "skills.owner.install")
					return reply(
						services.catalogue.ownerSkillInstall(
							(rawParams as typeof BpOwnerSkillInstallParams.Type).source,
						),
					);
				if (method === "skills.owner.bind") {
					const bind = rawParams as typeof BpOwnerSkillBindParams.Type;
					return reply(services.catalogue.ownerSkillBind(bind.name, bind.rev).pipe(Effect.as({})));
				}
				return reply(
					services.catalogue.ownerSkillList(rawParams as typeof BpOwnerSkillListParams.Type),
				);
			}

			case "mcp.call":
				return services.mcp
					.call(rawParams as typeof BpMcpCallParams.Type, identity.runnerInstanceId)
					.pipe(Effect.map((result) => ({ result })));
			case "mcp.resume":
				return services.mcp
					.resume(rawParams as typeof BpMcpResumeParams.Type)
					.pipe(Effect.map((result) => ({ result })));
			case "mcp.elicitation.form":
				return services.mcp
					.elicitationForm(rawParams as typeof BpMcpFormBinding.Type)
					.pipe(Effect.map((result) => ({ result })));
			case "mcp.elicitation.secrets":
				return services.mcp
					.elicitationSecrets(rawParams as typeof BpMcpSecretsParams.Type)
					.pipe(Effect.map((result) => ({ result })));
			case "mcp.answer":
				return services.mcp
					.answer(rawParams as typeof BpMcpAnswerParams.Type, identity.runnerInstanceId)
					.pipe(Effect.map((result) => ({ result })));
			case "mcp.cancel":
				return services.mcp
					.cancel(rawParams as typeof BpMcpCancelParams.Type)
					.pipe(Effect.map((result) => ({ result })));
			case "mcp.ack":
				return services.mcp
					.ack(rawParams as typeof BpMcpAckParams.Type)
					.pipe(Effect.map((result) => ({ result })));
			case "mcp.resources.list":
				return services.mcp
					.resourcesList(rawParams as typeof BpMcpResourcesListParams.Type)
					.pipe(Effect.map((result) => ({ result })));
			case "mcp.resources.read":
				return services.mcp
					.resourcesRead(rawParams as typeof BpMcpResourcesReadParams.Type)
					.pipe(Effect.map((result) => ({ result })));
			case "mcp.prompts.list":
				return services.mcp
					.promptsList(rawParams as typeof BpMcpPromptsListParams.Type)
					.pipe(Effect.map((result) => ({ result })));
			case "mcp.prompts.get":
				return services.mcp
					.promptsGet(rawParams as typeof BpMcpPromptsGetParams.Type)
					.pipe(Effect.map((result) => ({ result })));
			case "mcp.complete":
				return services.mcp
					.complete(rawParams as typeof BpMcpCompleteParams.Type)
					.pipe(Effect.map((result) => ({ result })));
			case "apps.request":
				return services.mcp
					.appRequest(rawParams as typeof BpAppsRequestParams.Type)
					.pipe(Effect.map((result) => ({ result })));

			case "secrets.list": {
				const p = rawParams as typeof BpSecretsListParams.Type;
				return services.secrets
					.listMetadata({
						threadId: identity.threadId,
						...(p.query !== undefined ? { query: p.query } : {}),
						...(p.category !== undefined ? { category: p.category } : {}),
						...(p.origin !== undefined ? { origin: p.origin } : {}),
						...(p.vault !== undefined ? { vault: p.vault } : {}),
					})
					.pipe(
						Effect.map((items) => ({ result: { items: [...items] } })),
						Effect.mapError((err) =>
							brokerPreEffectFault("unavailable", { reason: err.code }, err.message),
						),
					);
			}
			case "secrets.resolveAndFill":
				return services.browser.resolveAndFill(
					rawParams as typeof BpSecretsResolveAndFillParams.Type,
				);
			case "secrets.resolveForRemoteFill": {
				// invariant(03-host-broker §178): runners MUST NEVER invoke secrets.resolveForRemoteFill
				if (identity.principal !== "remote_device" && identity.principal !== "host") {
					return Effect.fail(
						brokerPreEffectFault(
							"denied",
							{ reason: "remote_device_call_only" },
							"secrets.resolveForRemoteFill is only permitted for authenticated remote device calls",
						),
					);
				}
				return services.browser.resolveForRemoteFill(
					rawParams as typeof BpSecretsResolveForRemoteFillParams.Type,
				);
			}
			case "secrets.resolveForCommand": {
				// invariant(03-host-broker §178): runners MUST NEVER invoke secrets.resolveForCommand
				if (identity.principal !== "host") {
					return Effect.fail(
						brokerPreEffectFault(
							"denied",
							{ reason: "host_call_only" },
							"secrets.resolveForCommand is only permitted for authenticated host calls",
						),
					);
				}
				const p = rawParams as typeof OwnerSecretHandleParams.Type;
				return services.secrets
					.withResolvedSecret(
						{ handle: p.handle, purpose: "command", threadId: identity.threadId },
						(secret) =>
							Effect.sync(() => {
								const raw = Redacted.value(secret);
								const owned = new Uint8Array(new ArrayBuffer(raw.byteLength));
								owned.set(raw);
								return { result: { handle: p.handle }, body: owned };
							}),
					)
					.pipe(
						Effect.mapError((err) => {
							const causeReason =
								typeof err.cause === "object" &&
								err.cause !== null &&
								"reason" in err.cause &&
								typeof (err.cause as { readonly reason?: unknown }).reason === "string"
									? (err.cause as { readonly reason: string }).reason
									: undefined;
							const reason = causeReason ?? err.code;
							return brokerPreEffectFault(
								err.code === "no_item" ? "not_found" : "denied",
								{ reason },
								err.message,
							);
						}),
					);
			}
			case "secrets.handleForName": {
				const p = rawParams as typeof BpSecretHandleForNameParams.Type;
				return services.secrets.handleForName(p.name, undefined, identity.threadId).pipe(
					Effect.map((handle) => ({ result: { handle } })),
					Effect.mapError((err) =>
						brokerPreEffectFault(
							err.code === "no_item" ? "not_found" : "conflict",
							{ reason: err.code },
							err.message,
						),
					),
				);
			}
			case "secrets.owner.set":
			case "secrets.owner.delete":
			case "secrets.owner.list":
			case "secrets.owner.metadata":
			case "secrets.owner.providers":
			case "secrets.owner.configure":
			case "secrets.owner.refresh":
			case "browser.owner.pair.begin":
			case "browser.owner.pair.list":
			case "browser.owner.pair.revoke":
			case "browser.owner.settings": {
				if (identity.principal !== "host")
					return Effect.fail(
						brokerPreEffectFault(
							"denied",
							{ reason: "host_call_only" },
							"Owner secrets and browser pairing are managed only by the host daemon.",
						),
					);
				const ownerFault = (err: { readonly code: string; readonly message: string }) =>
					brokerPreEffectFault("unavailable", { reason: err.code }, err.message);
				if (method === "browser.owner.pair.begin")
					return services.browser
						.pairBegin((rawParams as typeof BpBrowserOwnerPairBeginParams.Type).receipt)
						.pipe(Effect.map((result) => ({ result })));
				if (method === "browser.owner.pair.list")
					return services.browser.pairList().pipe(Effect.map((result) => ({ result })));
				if (method === "browser.owner.pair.revoke")
					return services.browser
						.pairRevoke((rawParams as typeof BpBrowserOwnerPairRevokeParams.Type).key)
						.pipe(Effect.map((result) => ({ result })));
				if (method === "browser.owner.settings")
					return services.browser
						.extensionSettings(rawParams as typeof BpBrowserOwnerSettingsParams.Type)
						.pipe(Effect.map((result) => ({ result })));
				if (method === "secrets.owner.metadata")
					return services.secrets
						.listMetadata(rawParams as typeof BpOwnerSecretMetadataParams.Type)
						.pipe(
							Effect.map((items) => ({ result: { items: [...items] } })),
							Effect.mapError(ownerFault),
						);
				const providersNow = services.secrets
					.ownerProviders()
					.pipe(Effect.map((rows) => rows.map((row) => ({ ...row }))));
				if (method === "secrets.owner.providers")
					return Effect.map(providersNow, (providers) => {
						const path = findOnePasswordMcpBinary();
						return {
							result: {
								providers,
								onePasswordMcp: { detected: path !== undefined, ...(path ? { path } : {}) },
							},
						};
					});
				if (method === "secrets.owner.configure") {
					const p = rawParams as typeof BpOwnerSecretConfigureParams.Type;
					return services.secrets
						.configureOnePassword({
							...(p.desktopEnabled !== undefined ? { desktopEnabled: p.desktopEnabled } : {}),
							...(p.desktopAccount !== undefined ? { desktopAccount: p.desktopAccount } : {}),
							...(p.clearServiceAccountToken === true
								? { serviceAccountToken: null }
								: p.serviceAccountToken !== undefined
									? { serviceAccountToken: p.serviceAccountToken }
									: {}),
							...(p.allowedVaults !== undefined ? { allowedVaults: p.allowedVaults } : {}),
						})
						.pipe(
							Effect.mapError(ownerFault),
							Effect.flatMap(({ configured }) =>
								Effect.map(providersNow, (providers) => ({ result: { configured, providers } })),
							),
						);
				}
				if (method === "secrets.owner.refresh")
					return services.secrets
						.refreshMetadata({
							force: (rawParams as typeof BpOwnerSecretRefreshParams.Type).force ?? true,
						})
						.pipe(
							Effect.flatMap(({ refreshed }) =>
								Effect.all([Clock.currentTimeMillis, providersNow]).pipe(
									Effect.map(([refreshedAt, providers]) => ({
										result: {
											refreshedAt,
											itemCount: refreshed.reduce((sum, entry) => sum + entry.count, 0),
											providers,
										},
									})),
								),
							),
						);
				if (method === "secrets.owner.list")
					return services.secrets.listAccountVaultSecrets().pipe(
						Effect.map((items) => ({ result: { items: [...items] } })),
						Effect.mapError(ownerFault),
					);
				if (method === "secrets.owner.delete")
					return services.secrets
						.deleteVaultSecret((rawParams as typeof BpOwnerSecretDeleteParams.Type).name)
						.pipe(
							Effect.map((deleted) => ({ result: { deleted } })),
							Effect.mapError(ownerFault),
						);
				const p = rawParams as typeof BpOwnerSecretSetParams.Type;
				const origin = p.origin === undefined ? undefined : normalizeOrigin(p.origin);
				if (
					(p.origin !== undefined && !origin?.startsWith("https://")) ||
					(p.username !== undefined && origin === undefined)
				)
					return Effect.fail(
						brokerPreEffectFault(
							"invalid",
							{ reason: "invalid_origin" },
							"A site login's origin is an https URL or a host name such as github.com, and a username needs that origin.",
						),
					);
				const value = encodeSecretBytes(p.value);
				return services.secrets
					.storeVaultSecret({
						name: p.name,
						itemId: p.name,
						category: p.card ? "credit_card" : origin ? "login" : "api_credential",
						origins: origin ? [origin] : [],
						value,
						scope: "account",
						...(origin && p.username !== undefined ? { username: p.username } : {}),
						...(p.card ? { card: p.card } : {}),
					})
					.pipe(
						Effect.map((handle) => ({ result: { handle } })),
						Effect.mapError(ownerFault),
						Effect.ensuring(Effect.sync(() => zeroize(value))),
					);
			}
			case "payment.linkToken":
				return services.commerce.linkToken(rawParams as typeof BpPaymentLinkTokenParams.Type);

			case "browser.run":
				return services.browser.runBatch(rawParams as typeof BpBrowserRunParams.Type, paramsDigest);
			case "browser.extract":
				return services.browser.extract(rawParams as typeof BpBrowserExtractParams.Type);
			case "browser.login":
				return services.browser.login(rawParams as typeof BpBrowserLoginParams.Type);
			case "browser.code":
				return services.browser.code(rawParams as typeof BpBrowserCodeParams.Type);
			case "browser.handoff":
				return services.browser.handoff(rawParams as typeof BpBrowserHandoffParams.Type);
			case "browser.sessions": {
				const p = rawParams as typeof BpBrowserSessionsParams.Type;
				return services.browser.sessions(p.threadId);
			}
			case "browser.close": {
				const p = rawParams as typeof BpBrowserCloseParams.Type;
				return services.browser.closeSession(p.threadId, p.session).pipe(Effect.as({ result: {} }));
			}
			case "browser.call":
				return services.browser.call(rawParams as typeof BpBrowserCallParams.Type);
			case "browser.execute":
				return services.browser.execute(rawParams as typeof BpBrowserExecuteParams.Type);
			case "browser.tabs":
				return services.browser.tabs(rawParams as typeof BpBrowserTabsParams.Type);
			case "browser.status":
				return services.browser.status(rawParams as typeof BpBrowserStatusParams.Type);
			case "browser.settings":
				return services.browser.settings(rawParams as typeof BpBrowserSettingsParams.Type);
			case "browser.demonstrate":
				return services.browser.demonstrate(rawParams as typeof BpBrowserDemonstrateParams.Type);
			case "browser.pay":
				return services.commerce.pay(rawParams as typeof BpBrowserPayParams.Type);

			case "computer.status": {
				const p = rawParams as typeof BpComputerStatusParams.Type;
				return services.computer.status(p.threadId).pipe(Effect.map((result) => ({ result })));
			}
			case "computer.tools": {
				const p = rawParams as typeof BpComputerToolsParams.Type;
				return services.computer
					.tools(p.threadId, p.host)
					.pipe(Effect.map((result) => ({ result })));
			}
			case "computer.call":
				return services.computer.call(rawParams as typeof BpComputerCallParams.Type);
			case "computer.reset":
				return services.computer
					.reset(rawParams as typeof BpComputerResetParams.Type)
					.pipe(Effect.as({ result: {} }));

			case "web.search":
				return services.capabilities
					.webSearch(rawParams as typeof BpWebSearchParams.Type)
					.pipe(Effect.map((result) => ({ result })));
			case "web.fetch":
				return services.capabilities
					.webFetch(rawParams as typeof BpWebFetchParams.Type)
					.pipe(Effect.map((result) => ({ result })));
			case "web.structured":
				return services.capabilities
					.webStructured(rawParams as typeof BpWebStructuredParams.Type)
					.pipe(Effect.map((result) => ({ result })));
			case "website.call":
				return services.website
					.call(rawParams as typeof BpWebsiteCallParams.Type, true)
					.pipe(Effect.map((result) => ({ result })));
			case "git.credential":
				return services.capabilities.gitCredential(rawParams as typeof BpGitCredentialParams.Type);
			case "transcribe":
				return services.capabilities
					.transcribe(
						rawParams as typeof BpTranscribeParams.Type,
						body !== undefined && body.byteLength > 0 ? body : undefined,
					)
					.pipe(Effect.map((result) => ({ result })));
			case "precheck.run":
				return services.capabilities
					.precheckRun(rawParams as typeof BpPrecheckRunParams.Type)
					.pipe(Effect.map((result) => ({ result })));
		}
	};

	return {
		dispatch,
		catalogueRevision: services.catalogue.currentRevision,
	};
}

export interface BrokerServerOptions {
	readonly brokerEpoch: number;
	readonly ticketKey: Uint8Array<ArrayBuffer>;
	readonly spillDir: string;
	readonly verifyPlacementEpoch?: (identity: BrokerPeerIdentity) => Effect.Effect<boolean>;
	readonly verifyPeer?: (identity: BrokerPeerIdentity) => Effect.Effect<boolean>;
	readonly onSecretBodyZeroed?: (method: BrokerMethod, byteLength: number) => void;
}

export interface BrokerServerService {
	readonly methodCount: number;
	readonly registeredMethods: readonly BrokerMethod[];
	readonly attachDuplex: (endpoint: DuplexEndpoint) => Effect.Effect<void, never, Scope.Scope>;
	readonly listenUnix: (
		socketPath: string,
	) => Effect.Effect<{ readonly socketPath: string }, BrokerFault, Scope.Scope>;
	readonly handleSingleFrame: (
		state: ConnectionAuthState,
		rawFrame: Uint8Array<ArrayBuffer>,
	) => Effect.Effect<Uint8Array<ArrayBuffer>>;
}

export class BrokerServer extends Context.Service<BrokerServer, BrokerServerService>()(
	"@hudson/broker/BrokerServer",
) {}

export interface ConnectionAuthState {
	identity: BrokerPeerIdentity | undefined;
}

function extractLedgerKey(
	method: Exclude<BrokerMethod, "hello">,
	params: unknown,
): LedgerCallKey | undefined {
	const desc = bpMethodTable[method];
	if (desc.callPhase === "none") return undefined;
	if (!params || typeof params !== "object" || Array.isArray(params)) return undefined;
	const rec = params as Record<string, unknown>;
	if (typeof rec.threadId !== "string" || typeof rec.callId !== "string") return undefined;
	const round = typeof rec.round === "number" && Number.isSafeInteger(rec.round) ? rec.round : 0;
	const controlMethod = desc.callPhase === "control" ? method : "";
	return {
		threadId: rec.threadId,
		callId: rec.callId,
		controlMethod,
		round,
	};
}

const ledgerKeyId = (key: LedgerCallKey): string =>
	JSON.stringify([key.threadId, key.callId, key.controlMethod, key.round]);

export function makeBrokerServer(
	ledger: BrokerLedgerService,
	handlers: BrokerMethodHandlers,
	options: BrokerServerOptions,
): Effect.Effect<BrokerServerService> {
	return Effect.gen(function* () {
		const registeredMethods = bpMethodNames;
		const inflight = new Map<string, Deferred.Deferred<StoredReply, BrokerFault>>();

		const frameError = (
			id: unknown,
			code: number,
			message: string,
			data?: Readonly<Record<string, unknown>>,
		): Uint8Array<ArrayBuffer> =>
			encodeFramedEnvelope({
				jsonrpc: "2.0",
				id: id ?? null,
				error: { code, message, ...(data !== undefined ? { data } : {}) },
			});

		const frameFault = (id: unknown, fault: BrokerFault): Uint8Array<ArrayBuffer> =>
			encodeFramedEnvelope({
				jsonrpc: "2.0",
				id: id ?? null,
				error: bpFaultToJsonRpcError(fault),
			});

		const safeEncodeEnvelope = (
			id: unknown,
			header: Parameters<typeof encodeFramedEnvelope>[0],
			body?: Uint8Array<ArrayBuffer>,
		): Uint8Array<ArrayBuffer> => {
			try {
				return encodeFramedEnvelope(header, body, "none", BP1_WIRE_LIMITS);
			} catch (cause) {
				return frameFault(
					id,
					brokerFault(
						"too_large",
						{ reason: "frame_encoding_failed" },
						{ message: cause instanceof Error ? cause.message : String(cause), cause },
					),
				);
			}
		};

		const spillPublicBody = (
			threadId: string,
			body: Uint8Array<ArrayBuffer>,
		): Effect.Effect<StagedBodyRef, BrokerFault> =>
			Effect.try({
				try: () => {
					const dir = join(options.spillDir, threadId);
					try {
						ensurePrivateDirectorySync(dir, { recursive: true });
					} catch {
						mkdirSync(dir, { recursive: true, mode: 0o700 });
						chmodSync(dir, 0o700);
					}
					const hash = hexEncode(sha256(body));
					const fileName = `spill-${hexEncode(randomBytes(12))}-${hash.slice(0, 12)}.bin`;
					const target = join(dir, fileName);
					atomicPublishSync(target, body);
					return { path: target, sha256: hash, bytes: body.byteLength };
				},
				catch: (cause) => brokerFault("unavailable", { reason: "body_spill_failed" }, { cause }),
			});

		const handleSingleFrameInternal = (
			state: ConnectionAuthState,
			rawFrame: Uint8Array<ArrayBuffer>,
		): Effect.Effect<{
			readonly frame: Uint8Array<ArrayBuffer>;
			readonly isSecretReply: boolean;
			readonly method?: BrokerMethod;
		}> =>
			Effect.gen(function* () {
				const envelopeRes = yield* Effect.result(
					Effect.try({
						try: () => decodeEnvelope(rawFrame, BP1_WIRE_LIMITS),
						catch: () => brokerFault("invalid", { reason: "malformed_envelope" }),
					}),
				);
				if (envelopeRes._tag === "Failure") {
					return { frame: frameError(null, -32600, "Invalid Request"), isSecretReply: false };
				}
				const envelope = envelopeRes.success;
				const hdr = envelope.header;
				const id = hdr.id ?? null;
				const methodRaw = hdr.method;
				if (
					hdr.jsonrpc !== "2.0" ||
					typeof methodRaw !== "string" ||
					envelope.encoding !== "none" ||
					(envelope.body.byteLength > 0 && methodRaw !== "transcribe")
				) {
					return { frame: frameError(id, -32600, "Invalid Request"), isSecretReply: false };
				}

				if (!state.identity) {
					if (methodRaw !== "hello") {
						return {
							frame: frameFault(
								id,
								brokerPreEffectFault("not_authenticated", { reason: "hello_required" }),
							),
							isSecretReply: false,
						};
					}
					const helloParsed = yield* Effect.result(
						Effect.try({
							try: () => Schema.decodeUnknownSync(BpHelloParams)(hdr.params),
							catch: () => brokerPreEffectFault("not_authenticated", { reason: "invalid_hello" }),
						}),
					);
					if (helloParsed._tag === "Failure") {
						return { frame: frameFault(id, helloParsed.failure), isSecretReply: false };
					}
					const hello = helloParsed.success;
					const placementEpoch =
						typeof hdr.placementEpoch === "number" && Number.isSafeInteger(hdr.placementEpoch)
							? hdr.placementEpoch
							: undefined;
					const nowMs = yield* Clock.currentTimeMillis;
					const ticketCheck = parseAndVerifyBrokerSessionTicket(
						options.ticketKey,
						hello.ticket,
						options.brokerEpoch,
						hello.threadId,
						hello.runnerInstanceId,
						placementEpoch,
						nowMs,
					);
					if (!ticketCheck.valid) {
						return {
							frame: frameFault(
								id,
								brokerPreEffectFault("not_authenticated", {
									reason: ticketCheck.reason === "expired" ? "ticket_expired" : "bad_ticket",
								}),
							),
							isSecretReply: false,
						};
					}
					const alreadyUsed = yield* ledger.hasTicketNonce(ticketCheck.nonce, nowMs);
					if (alreadyUsed) {
						return {
							frame: frameFault(
								id,
								brokerPreEffectFault("not_authenticated", { reason: "ticket_replayed" }),
							),
							isSecretReply: false,
						};
					}
					const claim: BrokerPeerIdentity = {
						threadId: hello.threadId,
						runnerInstanceId: hello.runnerInstanceId,
						principal: ticketCheck.principal,
						...(placementEpoch !== undefined ? { placementEpoch } : {}),
					};
					if (options.verifyPeer && !(yield* options.verifyPeer(claim))) {
						return {
							frame: frameFault(id, brokerPreEffectFault("not_authenticated", { reason: "peer" })),
							isSecretReply: false,
						};
					}
					if (options.verifyPlacementEpoch && !(yield* options.verifyPlacementEpoch(claim))) {
						return {
							frame: frameFault(
								id,
								brokerPreEffectFault("not_authenticated", { reason: "placement_epoch" }),
							),
							isSecretReply: false,
						};
					}
					if (!hello.protocol.includes(BP_PROTOCOL_VERSION)) {
						return {
							frame: frameFault(
								id,
								brokerPreEffectFault("version_unsupported", { supported: [BP_PROTOCOL_VERSION] }),
							),
							isSecretReply: false,
						};
					}
					const recordedRes = yield* Effect.result(
						ledger.recordTicketNonce(ticketCheck.nonce, ticketCheck.expiresAt, nowMs),
					);
					if (recordedRes._tag === "Failure") {
						return { frame: frameFault(id, recordedRes.failure), isSecretReply: false };
					}
					if (!recordedRes.success) {
						return {
							frame: frameFault(
								id,
								brokerPreEffectFault("not_authenticated", { reason: "ticket_replayed" }),
							),
							isSecretReply: false,
						};
					}
					state.identity = claim;
					const catalogueRev = yield* handlers.catalogueRevision();
					const helloResult: typeof BpHelloResult.Type = {
						protocol: BP_PROTOCOL_VERSION,
						brokerEpoch: options.brokerEpoch,
						catalogueRev,
					};
					return {
						frame: safeEncodeEnvelope(id, { jsonrpc: "2.0", id, result: helloResult }),
						isSecretReply: false,
						method: "hello",
					};
				}

				if (methodRaw === "hello") {
					return {
						frame: frameFault(id, brokerPreEffectFault("conflict", { reason: "duplicate_hello" })),
						isSecretReply: false,
					};
				}

				if (!Object.hasOwn(bpMethodTable, methodRaw)) {
					return { frame: frameError(id, -32601, "Method not found"), isSecretReply: false };
				}

				if (options.verifyPlacementEpoch && !(yield* options.verifyPlacementEpoch(state.identity)))
					return {
						frame: frameFault(
							id,
							brokerPreEffectFault("not_authenticated", { reason: "placement_epoch" }),
						),
						isSecretReply: false,
					};
				const method = methodRaw as Exclude<BrokerMethod, "hello">;
				const descriptor = bpMethodTable[method];
				const isSecretMethod = isSecretBearingMethod(method);

				const refused = refusePrincipal(state.identity.principal, method, hdr.params);
				if (refused) return { frame: frameFault(id, refused), isSecretReply: false, method };

				const decodedParams = yield* Effect.result(
					Effect.try({
						try: () =>
							Schema.decodeUnknownSync(descriptor.params as Schema.Codec<unknown, unknown, never>)(
								hdr.params,
							),
						catch: (cause) =>
							brokerPreEffectFault("invalid", { method, detail: String(cause) }, "Invalid params"),
					}),
				);
				if (decodedParams._tag === "Failure") {
					return { frame: frameFault(id, decodedParams.failure), isSecretReply: false, method };
				}

				const params = decodedParams.success;
				if (
					params &&
					typeof params === "object" &&
					"threadId" in params &&
					typeof (params as { threadId?: unknown }).threadId === "string" &&
					(params as { threadId: string }).threadId !== state.identity.threadId
				) {
					return {
						frame: frameFault(
							id,
							brokerPreEffectFault("not_authenticated", { reason: "thread_mismatch" }),
						),
						isSecretReply: false,
						method,
					};
				}

				const traceparent = typeof hdr.traceparent === "string" ? hdr.traceparent : undefined;
				const identity: BrokerPeerIdentity = {
					...state.identity,
					...(traceparent !== undefined ? { traceparent } : {}),
				};
				const paramsDigest = computeRequestDigest(method, params);
				const ledgerKey = extractLedgerKey(method, params);

				let ownedSecretBody: Uint8Array<ArrayBuffer> | undefined;
				let secretBodyZeroed = false;
				const zeroOwnedSecretBody = () => {
					if (ownedSecretBody && !secretBodyZeroed) {
						secretBodyZeroed = true;
						const len = ownedSecretBody.byteLength;
						zeroize(ownedSecretBody);
						options.onSecretBodyZeroed?.(method, len);
					}
				};

				const isGuardResume =
					params !== null &&
					typeof params === "object" &&
					!Array.isArray(params) &&
					(typeof (params as Record<string, unknown>).resumeToken === "string" ||
						typeof (params as Record<string, unknown>).resumeDigest === "string");

				const executeAndFrame = Effect.gen(function* () {
					if (ledgerKey) {
						const admit = yield* ledger.admitOrReplay(
							ledgerKey,
							method,
							paramsDigest,
							isGuardResume ? { isResume: true } : undefined,
						);
						if (admit.kind === "conflict") {
							return yield* Effect.fail(
								brokerPreEffectFault("conflict", {
									expectedDigest: admit.expectedDigest,
									actualDigest: admit.actualDigest,
								}),
							);
						}
						if (admit.kind === "replay_error") {
							return yield* Effect.fail(admit.error);
						}
						if (admit.kind === "replay_outcome") {
							return admit.reply;
						}
						if (admit.kind === "ambiguous") {
							const running = inflight.get(ledgerKeyId(ledgerKey));
							if (running) return yield* Deferred.await(running);
							const classified = classifyAmbiguousOutcome(
								method,
								params as Readonly<Record<string, unknown>>,
							);
							if (classified instanceof BrokerFault) {
								return yield* Effect.fail(classified);
							}
							return classified;
						}
					}

					const settled =
						ledgerKey && !isSecretMethod
							? yield* Deferred.make<StoredReply, BrokerFault>()
							: undefined;
					if (ledgerKey && settled) inflight.set(ledgerKeyId(ledgerKey), settled);
					return yield* dispatchAndCommit.pipe(
						Effect.onExit((exit) =>
							ledgerKey && settled
								? Deferred.done(settled, exit).pipe(
										Effect.andThen(Effect.sync(() => inflight.delete(ledgerKeyId(ledgerKey)))),
									)
								: Effect.void,
						),
					);
				});

				const requestBody =
					envelope.body.byteLength > 0
						? (() => {
								const copy = new Uint8Array(new ArrayBuffer(envelope.body.byteLength));
								copy.set(envelope.body);
								return copy;
							})()
						: undefined;

				const dispatchAndCommit = Effect.gen(function* () {
					const dispatchExit = yield* Effect.exit(
						handlers.dispatch(identity, method, params, paramsDigest, requestBody),
					);

					if (Exit.isFailure(dispatchExit)) {
						const first = dispatchExit.cause.reasons[0];
						const fault =
							first?._tag === "Fail" && first.error instanceof BrokerFault
								? first.error
								: brokerFault("internal", { method }, { message: "Broker dispatch failed" });
						if (ledgerKey && isExplicitPreEffectError(fault)) {
							yield* ledger.commitPreEffectError(ledgerKey, fault).pipe(Effect.ignore);
						}
						return yield* Effect.fail(fault);
					}

					const reply = dispatchExit.value;
					if (isSecretMethod && reply.body) {
						ownedSecretBody = reply.body;
					}

					const validatedResult = yield* Effect.try({
						try: () =>
							Schema.decodeUnknownSync(descriptor.result as Schema.Codec<unknown, unknown, never>)(
								reply.result,
							),
						catch: (cause) =>
							brokerFault("internal", { method, reason: "result_schema_mismatch" }, { cause }),
					});

					const finalReply: StoredReply =
						reply.body !== undefined
							? { result: validatedResult, body: reply.body }
							: { result: validatedResult };

					if (ledgerKey) {
						yield* ledger.commitOutcome(ledgerKey, method, finalReply);
					}
					return finalReply;
				});

				// invariant(03-host-broker §152): zero secret scratch buffers on EVERY exit path including schema/dispatch error and fiber interrupt
				return yield* Effect.gen(function* () {
					const outcomeRes = yield* Effect.result(executeAndFrame);
					if (outcomeRes._tag === "Failure") {
						return {
							frame: frameFault(id, outcomeRes.failure),
							isSecretReply: false,
							method,
						};
					}

					const reply = outcomeRes.success;
					if (isSecretMethod) {
						const secretBody = reply.body;
						if (secretBody) {
							ownedSecretBody = secretBody;
							if (secretBody.byteLength > BP_INLINE_BODY_THRESHOLD_BYTES) {
								return {
									frame: frameFault(
										id,
										brokerFault("too_large", { limit: BP_INLINE_BODY_THRESHOLD_BYTES }),
									),
									isSecretReply: false,
									method,
								};
							}
							return {
								frame: safeEncodeEnvelope(
									id,
									{ jsonrpc: "2.0", id, result: reply.result },
									secretBody,
								),
								isSecretReply: true,
								method,
							};
						}
						return {
							frame: safeEncodeEnvelope(id, { jsonrpc: "2.0", id, result: reply.result }),
							isSecretReply: true,
							method,
						};
					}

					if (reply.body && reply.body.byteLength > BP_INLINE_BODY_THRESHOLD_BYTES) {
						const stagedRes = yield* Effect.result(spillPublicBody(identity.threadId, reply.body));
						if (stagedRes._tag === "Failure") {
							return { frame: frameFault(id, stagedRes.failure), isSecretReply: false, method };
						}
						return {
							frame: safeEncodeEnvelope(id, {
								jsonrpc: "2.0",
								id,
								result: reply.result,
								staged: stagedRes.success,
							}),
							isSecretReply: false,
							method,
						};
					}

					const serializedResult = JSON.stringify(reply.result);
					const resultByteLen = Buffer.byteLength(serializedResult, "utf8");
					if (resultByteLen > BP_INLINE_BODY_THRESHOLD_BYTES) {
						const encodedBytes = textEncoder.encode(serializedResult);
						const spillBuf = new Uint8Array(new ArrayBuffer(encodedBytes.byteLength));
						spillBuf.set(encodedBytes);
						const stagedRes = yield* Effect.result(spillPublicBody(identity.threadId, spillBuf));
						if (stagedRes._tag === "Failure") {
							return { frame: frameFault(id, stagedRes.failure), isSecretReply: false, method };
						}
						return {
							frame: safeEncodeEnvelope(id, {
								jsonrpc: "2.0",
								id,
								result: {
									spilled: true,
									method,
									bytes: spillBuf.byteLength,
								},
								staged: stagedRes.success,
							}),
							isSecretReply: false,
							method,
						};
					}

					return {
						frame: safeEncodeEnvelope(id, { jsonrpc: "2.0", id, result: reply.result }, reply.body),
						isSecretReply: false,
						method,
					};
				}).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							zeroOwnedSecretBody();
						}),
					),
				);
			});

		const handleSingleFrame: BrokerServerService["handleSingleFrame"] = (state, rawFrame) =>
			handleSingleFrameInternal(state, rawFrame).pipe(Effect.map((r) => r.frame));

		const peekFrameMethod = (rawFrame: Uint8Array<ArrayBuffer>): string | undefined => {
			try {
				const env = decodeEnvelope(rawFrame, BP1_WIRE_LIMITS);
				return typeof env.header.method === "string" ? env.header.method : undefined;
			} catch {
				return undefined;
			}
		};

		const makeConnectionDispatcher = (
			writeOut: (frame: Uint8Array<ArrayBuffer>) => Promise<void>,
		) => {
			const connState: ConnectionAuthState = { identity: undefined };
			const normalSem = Effect.runSync(Semaphore.make(MAX_CONCURRENT_NORMAL_REQUESTS));
			const controlSem = Effect.runSync(Semaphore.make(MAX_CONCURRENT_CONTROL_REQUESTS));
			let authGate: Promise<void> = Promise.resolve();
			let writeChain: Promise<void> = Promise.resolve();
			let closed = false;

			const enqueueWrite = (
				frame: Uint8Array<ArrayBuffer>,
				isSecretReply: boolean,
				method?: BrokerMethod,
			): void => {
				writeChain = writeChain
					.catch(() => undefined)
					.then(async () => {
						try {
							if (!closed) {
								await writeOut(frame);
							}
						} finally {
							if (isSecretReply) {
								const len = frame.byteLength;
								zeroize(frame);
								if (method) options.onSecretBodyZeroed?.(method, len);
							}
						}
					})
					.catch(() => undefined);
			};

			const dispatchFrame = (frameCopy: Uint8Array<ArrayBuffer>): void => {
				const method = peekFrameMethod(frameCopy);
				const isAuthStep = !connState.identity || method === "hello";
				const runFrame = async () => {
					const sem = method && NON_BLOCKING_CONTROL_METHODS.has(method) ? controlSem : normalSem;
					try {
						const out = await Effect.runPromise(
							sem.withPermits(1)(handleSingleFrameInternal(connState, frameCopy)),
						);
						enqueueWrite(out.frame, out.isSecretReply, out.method);
					} catch (cause) {
						const fallback = frameFault(
							null,
							brokerFault(
								"internal",
								{ reason: "frame_dispatch_failed" },
								{ message: cause instanceof Error ? cause.message : String(cause) },
							),
						);
						enqueueWrite(fallback, false);
					}
				};

				if (isAuthStep) {
					authGate = authGate.catch(() => undefined).then(runFrame);
				} else {
					void authGate.catch(() => undefined).then(runFrame);
				}
			};

			return {
				dispatchFrame,
				markClosed: () => {
					closed = true;
				},
			};
		};

		const attachDuplex: BrokerServerService["attachDuplex"] = (endpoint) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const decoder = new FrameDecoder(BP1_WIRE_LIMITS.maxEncodedBytes);
					const dispatcher = makeConnectionDispatcher(async (replyFrame) => {
						endpoint.write(replyFrame);
					});
					const unsub = endpoint.onData((chunk) => {
						try {
							decoder.push(chunk, (frame) => {
								const frameCopy = new Uint8Array(new ArrayBuffer(frame.byteLength));
								frameCopy.set(frame);
								dispatcher.dispatchFrame(frameCopy);
							});
						} catch {
							dispatcher.markClosed();
							endpoint.close();
						}
					});
					return { unsub, endpoint, dispatcher };
				}),
				({ unsub, endpoint: ep, dispatcher }) =>
					Effect.sync(() => {
						dispatcher.markClosed();
						unsub();
						ep.close();
					}),
			).pipe(Effect.asVoid);

		const listenUnix: BrokerServerService["listenUnix"] = (socketPath) =>
			Effect.acquireRelease(
				Effect.tryPromise({
					try: async () => {
						const parent = dirname(socketPath);
						try {
							ensurePrivateDirectorySync(parent, { recursive: true });
						} catch {
							mkdirSync(parent, { recursive: true, mode: 0o700 });
							chmodSync(parent, 0o700);
						}
						try {
							rmSync(socketPath, { force: true });
						} catch {}
						const sockets = new Set<Socket>();
						const server: Server = createServer((socket) => {
							sockets.add(socket);
							const decoder = new FrameDecoder(BP1_WIRE_LIMITS.maxEncodedBytes);
							const dispatcher = makeConnectionDispatcher(
								(replyFrame) =>
									new Promise<void>((resolveWrite) => {
										if (socket.destroyed) {
											resolveWrite();
											return;
										}
										socket.write(replyFrame, () => resolveWrite());
									}),
							);
							socket.on("data", (buf: Buffer) => {
								const chunk = new Uint8Array(new ArrayBuffer(buf.byteLength));
								chunk.set(buf);
								try {
									decoder.push(chunk, (frame) => {
										const frameCopy = new Uint8Array(new ArrayBuffer(frame.byteLength));
										frameCopy.set(frame);
										dispatcher.dispatchFrame(frameCopy);
									});
								} catch {
									dispatcher.markClosed();
									socket.destroy();
								}
							});
							socket.on("close", () => {
								dispatcher.markClosed();
								sockets.delete(socket);
							});
							socket.on("error", () => {
								dispatcher.markClosed();
								sockets.delete(socket);
							});
						});

						await new Promise<void>((resolveListen, rejectListen) => {
							server.once("error", rejectListen);
							server.listen(socketPath, () => {
								server.off("error", rejectListen);
								resolveListen();
							});
						});
						chmodSync(socketPath, 0o600);
						return { server, sockets, socketPath };
					},
					catch: (cause) =>
						brokerFault(
							"unavailable",
							{ socketPath },
							{ message: `Unix listen failed: ${String(cause)}`, cause },
						),
				}),
				({ server, sockets, socketPath: path }) =>
					Effect.promise(
						() =>
							new Promise<void>((resolveClose) => {
								for (const s of sockets) s.destroy();
								server.close(() => {
									try {
										rmSync(path, { force: true });
									} catch {}
									resolveClose();
								});
							}),
					),
			).pipe(Effect.map(({ socketPath: bound }) => ({ socketPath: bound })));

		return {
			methodCount: registeredMethods.length,
			registeredMethods,
			attachDuplex,
			listenUnix,
			handleSingleFrame,
		} satisfies BrokerServerService;
	});
}

export interface BrokerClientService {
	readonly hello: (params: {
		readonly ticket: string;
		readonly threadId: string;
		readonly runnerInstanceId: string;
		readonly protocol?: readonly string[];
		readonly placementEpoch?: number;
	}) => Effect.Effect<typeof BpHelloResult.Type, BrokerFault>;
	readonly call: <M extends Exclude<BrokerMethod, "hello">>(
		method: M,
		params: unknown,
		options?: { readonly traceparent?: string; readonly body?: Uint8Array<ArrayBuffer> },
	) => Effect.Effect<BpClientResponse, BrokerFault>;
	readonly callRaw: (
		method: string,
		params: unknown,
		extraHeaders?: Readonly<Record<string, unknown>>,
		body?: Uint8Array<ArrayBuffer>,
	) => Effect.Effect<BpClientResponse, BrokerFault>;
}

export class BrokerClient extends Context.Service<BrokerClient, BrokerClientService>()(
	"@hudson/broker/BrokerClient",
) {}

function makeBrokerClientOverEndpoint(
	endpoint: DuplexEndpoint,
): Effect.Effect<BrokerClientService, never, Scope.Scope> {
	return Effect.gen(function* () {
		let closed = false;
		const nextIdRef = yield* Ref.make(1);
		const pendingRef = yield* Ref.make(
			new Map<number, Deferred.Deferred<BpClientResponse, BrokerFault>>(),
		);

		yield* Effect.acquireRelease(
			Effect.sync(() => {
				const decoder = new FrameDecoder(BP1_WIRE_LIMITS.maxEncodedBytes);
				const unsubData = endpoint.onData((chunk) => {
					try {
						decoder.push(chunk, (frame) => {
							const env = decodeEnvelope(frame, BP1_WIRE_LIMITS);
							const hdr = env.header;
							const id = typeof hdr.id === "number" ? hdr.id : undefined;
							if (id === undefined) return;
							void Effect.runPromise(
								Effect.gen(function* () {
									const waiter = yield* Ref.modify(pendingRef, (m) => {
										const w = m.get(id);
										if (!w) return [undefined, m] as const;
										const next = new Map(m);
										next.delete(id);
										return [w, next] as const;
									});
									if (!waiter) return;
									if (hdr.error && typeof hdr.error === "object") {
										const errObj = hdr.error as {
											code?: number;
											message?: string;
											data?: Record<string, unknown>;
										};
										const rawCode =
											typeof errObj.data?.code === "string" ? errObj.data.code : "internal";
										const faultCode: BpFaultCode = (BP_FAULT_CODES as readonly string[]).includes(
											rawCode,
										)
											? (rawCode as BpFaultCode)
											: "internal";
										yield* Deferred.fail(
											waiter,
											brokerFault(faultCode, errObj.data, {
												message: errObj.message ?? faultCode,
											}),
										);
										return;
									}
									const bodyCopy =
										env.body.byteLength > 0
											? (() => {
													const out = new Uint8Array(new ArrayBuffer(env.body.byteLength));
													out.set(env.body);
													return out;
												})()
											: undefined;
									const staged =
										hdr.staged && typeof hdr.staged === "object"
											? (hdr.staged as StagedBodyRef)
											: undefined;
									yield* Deferred.succeed(waiter, {
										result: hdr.result,
										...(bodyCopy !== undefined ? { body: bodyCopy } : {}),
										...(staged !== undefined ? { staged } : {}),
									});
								}),
							);
						});
					} catch {}
				});
				const unsubClose = endpoint.onClose(() => {
					closed = true;
					void Effect.runPromise(
						Effect.gen(function* () {
							const pending = yield* Ref.getAndSet(pendingRef, new Map());
							for (const waiter of pending.values()) {
								yield* Deferred.fail(
									waiter,
									brokerFault("unavailable", { reason: "connection_closed" }),
								);
							}
						}),
					);
				});
				return { unsubData, unsubClose };
			}),
			({ unsubData, unsubClose }) =>
				Effect.sync(() => {
					unsubData();
					unsubClose();
					endpoint.close();
				}),
		);

		const callRaw: BrokerClientService["callRaw"] = (method, params, extraHeaders, body) =>
			Effect.gen(function* () {
				const id = yield* Ref.getAndUpdate(nextIdRef, (n) => n + 1);
				const waiter = yield* Deferred.make<BpClientResponse, BrokerFault>();
				const registered = yield* Ref.modify(pendingRef, (m) =>
					closed ? [false, m] : [true, new Map(m).set(id, waiter)],
				);
				if (!registered) return yield* brokerFault("unavailable", { reason: "connection_closed" });
				const frame = yield* Effect.try({
					try: () =>
						encodeFramedEnvelope(
							{
								jsonrpc: "2.0",
								id,
								method,
								params,
								...(extraHeaders ?? {}),
							},
							body,
							"none",
							BP1_WIRE_LIMITS,
						),
					catch: (cause) =>
						brokerFault(
							"too_large",
							{ reason: "frame_encoding_failed" },
							{ message: cause instanceof Error ? cause.message : String(cause), cause },
						),
				});
				endpoint.write(frame);
				return yield* Deferred.await(waiter).pipe(
					Effect.ensuring(
						Ref.update(pendingRef, (m) => {
							if (!m.has(id)) return m;
							const next = new Map(m);
							next.delete(id);
							return next;
						}),
					),
				);
			});

		const hello: BrokerClientService["hello"] = (params) =>
			callRaw(
				"hello",
				{
					protocol: params.protocol ? [...params.protocol] : [BP_PROTOCOL_VERSION],
					ticket: params.ticket,
					threadId: params.threadId,
					runnerInstanceId: params.runnerInstanceId,
				},
				params.placementEpoch !== undefined ? { placementEpoch: params.placementEpoch } : undefined,
			).pipe(Effect.map((res) => res.result as typeof BpHelloResult.Type));

		const call: BrokerClientService["call"] = (method, params, opts) =>
			callRaw(
				method,
				params,
				opts?.traceparent !== undefined ? { traceparent: opts.traceparent } : undefined,
				opts?.body,
			);

		return {
			hello,
			call,
			callRaw,
		} satisfies BrokerClientService;
	});
}

export function connectBrokerDuplex(
	endpoint: DuplexEndpoint,
): Effect.Effect<BrokerClientService, never, Scope.Scope> {
	return makeBrokerClientOverEndpoint(endpoint);
}

export function connectBrokerUnix(
	socketPath: string,
): Effect.Effect<BrokerClientService, BrokerFault, Scope.Scope> {
	return Effect.gen(function* () {
		const socket = yield* Effect.acquireRelease(
			Effect.tryPromise({
				try: () =>
					new Promise<Socket>((resolveConn, rejectConn) => {
						const conn = createConnection(socketPath);
						conn.once("error", rejectConn);
						conn.once("connect", () => {
							conn.off("error", rejectConn);
							resolveConn(conn);
						});
					}),
				catch: (cause) =>
					brokerFault(
						"unavailable",
						{ socketPath },
						{ message: `Unix connect failed: ${String(cause)}`, cause },
					),
			}),
			(conn) =>
				Effect.sync(() => {
					conn.destroy();
				}),
		);

		const endpoint: DuplexEndpoint = {
			write: (chunk) => {
				if (!socket.destroyed) socket.write(chunk);
			},
			onData: (handler) => {
				const listener = (buf: Buffer) => {
					const chunk = new Uint8Array(new ArrayBuffer(buf.byteLength));
					chunk.set(buf);
					handler(chunk);
				};
				socket.on("data", listener);
				return () => {
					socket.off("data", listener);
				};
			},
			onClose: (handler) => {
				socket.on("close", handler);
				return () => {
					socket.off("close", handler);
				};
			},
			close: () => {
				socket.destroy();
			},
		};

		return yield* makeBrokerClientOverEndpoint(endpoint);
	});
}

export function BrokerServerLive(
	options: BrokerServerOptions & { readonly overrides?: BrokerDispatchServices["overrides"] },
): Layer.Layer<
	BrokerServer,
	never,
	| BrokerLedger
	| CatalogueService
	| McpManager
	| SecretProvider
	| BrowserEngine
	| ComputerBridge
	| CommerceEngine
	| WebsiteEngine
	| CapabilitiesService
> {
	return Layer.effect(
		BrokerServer,
		Effect.gen(function* () {
			const ledger = yield* BrokerLedger;
			const catalogue = yield* CatalogueService;
			const mcp = yield* McpManager;
			const secrets = yield* SecretProvider;
			const browser = yield* BrowserEngine;
			const computer = yield* ComputerBridge;
			const commerce = yield* CommerceEngine;
			const website = yield* WebsiteEngine;
			const capabilities = yield* CapabilitiesService;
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
				...(options.overrides !== undefined ? { overrides: options.overrides } : {}),
			});
			return yield* makeBrokerServer(ledger, handlers, options);
		}),
	);
}
