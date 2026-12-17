import * as Effect from "effect/Effect";
import { composeHandlers } from "../call-support.ts";
import { makeAccountHandlers } from "./account.ts";
import { makeAgentHandlers } from "./agents.ts";
import { makeAuditHandlers } from "./audit.ts";
import { makeBlobHandlers } from "./blob.ts";
import { makeCapabilityHandlers } from "./capability.ts";
import { makeChannelsHandlers } from "./channels.ts";
import { makeCommerceHandlers } from "./commerce.ts";
import { ownerOnly, type SspDeps, type SspHandler } from "./context.ts";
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
import { makeHarnessHandlers } from "./harness.ts";
import { makeHostHandlers } from "./host.ts";
import { makeInboxHandlers } from "./inbox.ts";
import { makeInferenceHandlers } from "./inference.ts";
import { makeInstructionHandlers } from "./instruction.ts";
import { makeInteractionHandlers } from "./interaction.ts";
import { makeMcpHandlers } from "./mcp.ts";
import { makeMembershipHandlers } from "./membership.ts";
import { makeModelPolicyHandlers } from "./model-policy.ts";
import { makePaymentsHandlers } from "./payments.ts";
import { makePolicyHandlers } from "./policy.ts";
import { makeProjectHandlers } from "./project.ts";
import { makePushHandlers } from "./push.ts";
import { makeRecoveryHandlers } from "./recovery.ts";
import { makeRefusalHandlers } from "./refusals.ts";
import { makeRemovalHandlers } from "./removal.ts";
import { makeReviewHandlers } from "./review.ts";
import { makeRoomHandlers } from "./room.ts";
import { makeRtcHandlers } from "./rtc.ts";
import { makeSettingsHandlers } from "./settings.ts";
import { makeSharedHandlers } from "./shared.ts";
import { makeSpacesHandlers } from "./spaces.ts";
import { makeSpeechHandlers } from "./speech.ts";
import { makeSshHandlers } from "./ssh.ts";
import { makeStudioHandlers } from "./studio.ts";
import { makeTerminalHandlers } from "./terminal.ts";
import { makeThreadHandlers } from "./thread.ts";
import { makeThreadLifecycleHandlers } from "./thread-lifecycle.ts";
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
	localHostId: string,
): ReadonlyMap<string, SspHandler> =>
	new Map(
		[...handlers].map(([method, handler]) => {
			if (!MEMBER_ALLOWED_SSP_METHODS.has(method)) return [method, ownerOnly(handler)];
			if (method === "thread.create") {
				const ownerGuarded = ownerOnly(handler);
				return [
					method,
					(call) =>
						requiresOwnerForThreadCreate(call.params, localHostId)
							? ownerGuarded(call)
							: handler(call),
				];
			}
			if (method === "blob.get") {
				const ownerGuarded = ownerOnly(handler);
				return [
					method,
					(call) => (requiresOwnerForBlobGet(call.params) ? ownerGuarded(call) : handler(call)),
				];
			}
			if (method === "thread.get") {
				return [
					method,
					(call) =>
						call.req.isOwnerSocket
							? handler(call)
							: Effect.map(handler(call), redactThreadGetResult),
				];
			}
			return [method, handler];
		}),
	);

const composeSspHandlers = (deps: SspDeps): ReadonlyMap<string, SspHandler> =>
	composeHandlers([
		makeHostHandlers(deps),
		makeAgentHandlers(deps),
		makeDeviceHandlers(deps),
		makeDiagnosticsHandlers(deps),
		makeAuditHandlers(deps),
		makeThreadHandlers(deps),
		makeThreadLifecycleHandlers(deps),
		makeDeliveryHandlers(deps),
		makeInteractionHandlers(deps),
		makeProjectHandlers(deps),
		makeAccountHandlers(deps),
		makeInboxHandlers(deps),
		makeEventsHandlers(deps),
		makeChannelsHandlers(deps),
		makeReviewHandlers(deps),
		makeRoomHandlers(deps),
		makeEnvironmentsHandlers(deps),
		makeSshHandlers(deps),
		makeHarnessHandlers(deps),
		makeCapabilityHandlers(deps),
		makeMcpHandlers(deps),
		deps.terminals ?? makeTerminalHandlers(deps),
		makeMembershipHandlers(deps),
		makePushHandlers(deps),
		makeCoverageHandlers(deps),
		makeContinuityHandlers(deps),
		makeRecoveryHandlers(deps),
		makeSpacesHandlers(deps),
		makeSharedHandlers(deps),
		makeStudioHandlers(deps),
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

export const makeSspHandlers = (deps: SspDeps): ReadonlyMap<string, SspHandler> =>
	observeSspHandlers(
		deps.telemetry,
		enforceSspOwnership(composeSspHandlers(deps), deps.identity.hostId),
	);
