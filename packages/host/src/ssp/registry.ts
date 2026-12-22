import { ownerRailOrder } from "@hudson/protocol/bp";
import * as Effect from "effect/Effect";
import { composeHandlers } from "../call-support.ts";
import { makeAccountHandlers } from "./account.ts";
import { makeAgentHandlers } from "./agents.ts";
import { makeAuditHandlers } from "./audit.ts";
import { makeBlobHandlers } from "./blob.ts";
import { makeBriefHandlers } from "./brief.ts";
import { makeCapabilityHandlers } from "./capability.ts";
import { makeChannelsHandlers } from "./channels.ts";
import { makeCommerceHandlers } from "./commerce.ts";
import { ownerOnly, type SspDeps, type SspHandler, SspStoreContext } from "./context.ts";
import { makeContinuityHandlers } from "./continuity.ts";
import { makeControlHandlers } from "./control.ts";
import { makeCoverageHandlers } from "./coverage.ts";
import { makeCustodyHandlers } from "./custody.ts";
import { makeDeliveryHandlers } from "./delivery.ts";
import { makeDeviceHandlers } from "./device.ts";
import { makeDiagnosticsHandlers, observeSspHandlers } from "./diagnostics.ts";
import { makeDocumentHandlers } from "./document.ts";
import { makeEnvironmentsHandlers } from "./environments.ts";
import { makeEventsHandlers } from "./events.ts";
import { makeExternalShareHandlers } from "./external-share.ts";
import { makeHarnessHandlers } from "./harness.ts";
import { makeHostHandlers } from "./host.ts";
import { makeHostHistoryHandlers } from "./host-history.ts";
import { makeInboxHandlers } from "./inbox.ts";
import { makeInferenceHandlers } from "./inference.ts";
import { makeInstructionHandlers } from "./instruction.ts";
import { makeInteractionHandlers } from "./interaction.ts";
import { makeMcpHandlers } from "./mcp.ts";
import { makeMediaHandlers } from "./media.ts";
import {
	authorizeMemberSspCall,
	seedDirectThreadMemberAcl,
	wrapMemberDirectoryPageHandler,
	wrapMemberInteractionListHandler,
	wrapMemberSspHandler,
	wrapMemberThreadListHandler,
	wrapMemberThreadSearchHandler,
} from "./member-acl.ts";
import { makeMembershipHandlers } from "./membership.ts";
import { makeModelPolicyHandlers } from "./model-policy.ts";
import { makeOnboardingHandlers } from "./onboarding.ts";
import { makePagesHandlers } from "./pages.ts";
import { makePolicyHandlers } from "./policy.ts";
import { makePrDashboardHandlers } from "./pr-dashboard.ts";
import { makeProjectHandlers } from "./project.ts";
import { makeProposalHandlers } from "./proposal.ts";
import { makePushHandlers } from "./push.ts";
import { makeRecoveryHandlers } from "./recovery.ts";
import { makeRefusalHandlers } from "./refusals.ts";
import { makeRemovalHandlers } from "./removal.ts";
import { makeReviewHandlers } from "./review.ts";
import { makeRoomHandlers } from "./room.ts";
import { makeRtcHandlers } from "./rtc.ts";
import {
	decodeSspParams,
	makeSettingsHandlers,
	readHostSettings,
	writeHostSettings,
} from "./settings.ts";
import { makeSharedHandlers } from "./shared.ts";
import { makeSimulatorHandlers } from "./simulator.ts";
import { makeSpacesHandlers } from "./spaces.ts";
import { makeSpeechHandlers } from "./speech.ts";
import { makeSshHandlers } from "./ssh.ts";
import { makeStudioHandlers } from "./studio.ts";
import { makeTeamSharingHandlers } from "./team-sharing.ts";
import { makeTerminalHandlers } from "./terminal.ts";
import { makeThreadHandlers } from "./thread.ts";
import { makeThreadDiffHandlers } from "./thread-diff.ts";
import { makeThreadForkHandlers } from "./thread-fork.ts";
import { makeThreadLifecycleHandlers } from "./thread-lifecycle.ts";
import { makeThreadPlacementHandlers } from "./thread-placement.ts";
import { makeThreadTurnsHandlers } from "./thread-turns.ts";
import { makeToolsSettingsHandlers } from "./tools-settings.ts";
import { makeWorkspaceHandlers } from "./workspace.ts";

// invariant(SEC-CORE-07): SSP registry is default-deny on daemon.sock; only explicitly audited member methods bypass ownerOnly.
const MEMBER_ALLOWED_SSP_METHODS: ReadonlySet<string> = new Set([
	"host.identity",
	"host.status",
	"harness.list",
	"commerce.identity.get",
	"thread.list",
	"directory.page",
	"thread.get",
	"thread.search",
	"thread.timers.list",
	"workspace.read",
	"workspace.search",
	"blob.get",
	"interaction.list",
	"log.entries",
	"push.vapid",
	"rtc.offer",
	"rtc.candidate",
	"rtc.cancel",
	"thread.submit",
	"thread.create",
]);

const REDACTED_THREAD_KEYS: ReadonlySet<string> = new Set(["directory_path"]);
const REDACTED_RUNNER_KEYS: ReadonlySet<string> = new Set([
	"secret_hash",
	"pid",
	"boot_id",
	"process_start",
]);

const isPlainRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const omitRecordKeys = (
	record: Readonly<Record<string, unknown>>,
	keys: ReadonlySet<string>,
): Record<string, unknown> =>
	Object.fromEntries(Object.entries(record).filter(([key]) => !keys.has(key)));

const requiresOwnerForThreadCreate = (
	params: Readonly<Record<string, unknown>>,
	localHostId: string,
): boolean => {
	if (params.harness !== undefined && params.harness !== "native") return true;
	if (params.harnessProfileId !== undefined) return true;
	if (params.placement === undefined) return false;
	if (!isPlainRecord(params.placement)) return true;
	for (const key of Object.keys(params.placement)) {
		if (key !== "host" && key !== "sandbox") return true;
	}
	if (params.placement.sandbox !== undefined) return true;
	if (params.placement.host !== undefined && params.placement.host !== localHostId) return true;
	return false;
};

const requiresOwnerForBlobGet = (params: Readonly<Record<string, unknown>>): boolean =>
	params.threadId !== undefined ||
	params.cmdId !== undefined ||
	params.conversationId !== undefined;

const redactThreadGetResult = (result: unknown): unknown => {
	if (!isPlainRecord(result)) return result;
	const thread = result.thread;
	const activeRunner = result.activeRunner;
	const hasThread = isPlainRecord(thread);
	const hasRunner = isPlainRecord(activeRunner);
	if (!hasThread && !hasRunner) return result;
	return {
		...result,
		...(hasThread ? { thread: omitRecordKeys(thread, REDACTED_THREAD_KEYS) } : {}),
		...(hasRunner ? { activeRunner: omitRecordKeys(activeRunner, REDACTED_RUNNER_KEYS) } : {}),
	};
};

const enforceSspOwnership = (
	handlers: ReadonlyMap<string, SspHandler>,
	deps: SspDeps,
): ReadonlyMap<string, SspHandler> => {
	const localHostId = deps.identity.hostId;
	return new Map(
		[...handlers].map(([method, handler]) => {
			if (!MEMBER_ALLOWED_SSP_METHODS.has(method)) return [method, ownerOnly(handler)];
			if (method === "thread.create") {
				const seeded = (call: Parameters<SspHandler>[0]) =>
					handler(call).pipe(
						Effect.flatMap((result) => seedDirectThreadMemberAcl(deps, result, call.req)),
					);
				const ownerSeeded = ownerOnly(seeded);
				return [
					method,
					(call) =>
						requiresOwnerForThreadCreate(call.params, localHostId)
							? ownerSeeded(call)
							: seeded(call),
				];
			}
			if (method === "blob.get") {
				const ownerGuarded = ownerOnly(handler);
				const memberGuarded = wrapMemberSspHandler(deps, "blob.get", handler);
				return [
					method,
					(call) =>
						requiresOwnerForBlobGet(call.params) ? ownerGuarded(call) : memberGuarded(call),
				];
			}
			if (method === "workspace.read") {
				return [method, wrapMemberSspHandler(deps, "workspace.read", handler)];
			}
			if (method === "workspace.search") {
				return [method, wrapMemberSspHandler(deps, "workspace.read", handler)];
			}
			if (method === "thread.submit") {
				const memberGuarded = wrapMemberSspHandler(deps, "thread.submit", handler);
				return [
					method,
					(call) =>
						!call.req.isOwnerSocket &&
						call.params.threadId === undefined &&
						typeof call.params.thread === "string"
							? authorizeMemberSspCall(
									deps,
									{ ...call, params: { ...call.params, threadId: call.params.thread } },
									"thread.submit",
								).pipe(Effect.andThen(handler(call)))
							: memberGuarded(call),
				];
			}
			if (method === "thread.get") {
				const memberGuarded = wrapMemberSspHandler(deps, "thread.read", handler);
				return [
					method,
					(call) =>
						call.req.isOwnerSocket
							? handler(call)
							: Effect.map(memberGuarded(call), redactThreadGetResult),
				];
			}
			if (method === "thread.timers.list") {
				return [method, wrapMemberSspHandler(deps, "thread.read", handler)];
			}
			if (method === "interaction.list") {
				return [method, wrapMemberInteractionListHandler(deps, handler)];
			}
			if (method === "log.entries") {
				return [method, wrapMemberSspHandler(deps, "log.entries", handler)];
			}
			if (method === "thread.list") {
				return [method, wrapMemberThreadListHandler(deps, handler)];
			}
			if (method === "directory.page") {
				return [method, wrapMemberDirectoryPageHandler(deps, handler)];
			}
			if (method === "thread.search") {
				return [method, wrapMemberThreadSearchHandler(deps, handler)];
			}
			return [method, handler];
		}),
	);
};

const composeSspHandlers = (deps: SspDeps): ReadonlyMap<string, SspHandler> =>
	composeHandlers([
		makeHostHandlers(deps),
		makeHostHistoryHandlers(deps),
		makeAgentHandlers(deps),
		makeDeviceHandlers(deps),
		makeDiagnosticsHandlers(deps),
		makeAuditHandlers(deps),
		makeThreadHandlers(deps),
		makeThreadLifecycleHandlers(deps),
		makeThreadDiffHandlers(deps),
		makeThreadForkHandlers(deps, deps.forkOfferStore),
		makeThreadPlacementHandlers(deps),
		makeThreadTurnsHandlers(deps),
		makeDeliveryHandlers(deps),
		makeInteractionHandlers(deps),
		makeProjectHandlers(deps),
		makePrDashboardHandlers(deps),
		makeProposalHandlers(deps),
		makeOnboardingHandlers(deps),
		makeAccountHandlers(deps),
		makeInboxHandlers(deps),
		makeBriefHandlers(deps),
		makePagesHandlers(deps),
		makeEventsHandlers(deps),
		makeExternalShareHandlers(deps),
		makeChannelsHandlers(deps),
		makeReviewHandlers(deps),
		makeRoomHandlers(deps),
		makeEnvironmentsHandlers(deps),
		makeSshHandlers(deps),
		makeHarnessHandlers(deps),
		makeCapabilityHandlers(deps),
		makeMcpHandlers(deps),
		makeMediaHandlers(deps),
		deps.terminals ?? makeTerminalHandlers(deps),
		makeMembershipHandlers(deps),
		makePushHandlers(deps),
		makeCoverageHandlers(deps),
		makeContinuityHandlers(deps),
		makeRecoveryHandlers(deps),
		makeSpacesHandlers(deps),
		makeSharedHandlers(deps),
		makeSimulatorHandlers(deps),
		makeStudioHandlers(deps),
		makeTeamSharingHandlers(deps),
		makeDocumentHandlers(deps),
		makeInstructionHandlers(deps),
		makeInferenceHandlers(deps),
		makeModelPolicyHandlers(deps),
		makeCustodyHandlers(deps),
		makePaymentsHandlers(deps),
		makeCommerceHandlers(deps),
		makeBlobHandlers(deps),
		makePolicyHandlers(deps),
		makeControlHandlers(deps),
		makeWorkspaceHandlers(deps),
		makeRemovalHandlers(deps),
		makeRtcHandlers(deps),
		makeSettingsHandlers(deps),
		makeSpeechHandlers(deps),
		makeToolsSettingsHandlers(deps),
		makeRefusalHandlers(),
	]);

const RAIL_ORDER = "capabilities.payments.rail_order";
const BROKER_RAIL =
	"Payment rails are resolved by the broker when a purchase is planned; this host does not observe their readiness.";

const makePaymentsHandlers = (deps: SspDeps): Record<string, SspHandler> => ({
	"payments.status": ({ params }) =>
		Effect.gen(function* () {
			yield* decodeSspParams("payments.status", params);
			const { settings } = yield* readHostSettings(deps.store);
			const order = ownerRailOrder(settings[RAIL_ORDER]);
			return {
				rails: order.railOrder.map((rail) => ({ rail, state: "unknown", detail: BROKER_RAIL })),
				stripeLink: { state: "unknown", detail: BROKER_RAIL },
				cards: [],
				railOrder: order.railOrder,
				customOrder: order.customOrder,
			};
		}),
	"payments.preferences.set": ({ params }) =>
		Effect.gen(function* () {
			const decoded = yield* decodeSspParams("payments.preferences.set", params);
			const { settings } = yield* writeHostSettings(deps, { [RAIL_ORDER]: decoded.railOrder });
			return ownerRailOrder(settings[RAIL_ORDER]);
		}),
});

export const makeSspHandlers = (deps: SspDeps): ReadonlyMap<string, SspHandler> => {
	const secured = observeSspHandlers(
		deps.telemetry,
		enforceSspOwnership(composeSspHandlers(deps), deps),
	);
	return new Map(
		[...secured].map(([method, handler]) => [
			method,
			(call) => handler(call).pipe(Effect.provideService(SspStoreContext, deps.store)),
		]),
	);
};
