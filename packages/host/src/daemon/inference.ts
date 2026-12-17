import { sendGuardedRequest } from "@hudson/inference/transport";
import {
	isSubscriptionToken,
	OPENAI_API_RESOURCE,
	OPENAI_RESPONSES_PATH,
} from "@hudson/inference/types";
import { makeProjectBudgetTracker, ProjectBudgetError } from "@hudson/inference/usage";
import { ProjectId, ThreadId } from "@hudson/protocol/ids";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { makeCacheQualification } from "../cache-qualification.ts";
import { asRecord } from "../call-support.ts";
import { executiveEvaluation, type SubscriptionExchange } from "../executive-evaluation.ts";
import type { HostIdentityRecord } from "../identity.ts";
import type { HostInference } from "../inference.ts";
import { hasMemberTerminal } from "../mission-store.ts";
import type { HostStoreWorkerService } from "../store.ts";
import type { DaemonRuntimeOptions, HostMissionsRuntime } from "./types.ts";

export const buildDaemonInferenceOptions = (options: DaemonRuntimeOptions) => ({
	...(options.inferenceBaseURL !== undefined ? { baseURL: options.inferenceBaseURL } : {}),
	...(options.inferenceCredentials !== undefined
		? { credentials: options.inferenceCredentials }
		: {}),
	...(options.loopbackCatalogueCredential !== undefined
		? { catalogueCredential: options.loopbackCatalogueCredential }
		: {}),
	...(options.edgeUplink !== undefined
		? {
				uplink: {
					controlOrigin: options.edgeUplink.controlOrigin,
					accountId: options.edgeUplink.accountId,
					...(options.edgeUplink.hostPrincipalId !== undefined
						? { hostPrincipalId: options.edgeUplink.hostPrincipalId }
						: {}),
					...(options.edgeUplink.jurisdiction !== undefined
						? { jurisdiction: options.edgeUplink.jurisdiction }
						: {}),
				},
			}
		: {}),
});

export const makeDaemonEvaluation = (inference: HostInference, options: DaemonRuntimeOptions) => {
	const exchange: SubscriptionExchange = (init, currentSession) =>
		Effect.runPromise(
			sendGuardedRequest(
				{
					baseFetch: async (url, request) => {
						const session = await currentSession();
						if (!session.accessToken || !isSubscriptionToken(Redacted.value(session.accessToken)))
							throw new Error("Subscription grant refused.");
						const headers = new Headers(request?.headers);
						headers.set("authorization", `Bearer ${Redacted.value(session.accessToken)}`);
						return fetch(url, { ...request, headers });
					},
				},
				OPENAI_API_RESOURCE + OPENAI_RESPONSES_PATH,
				init,
			),
		);
	const cacheQualification = makeCacheQualification(
		inference.authorizeQualification,
		inference.catalogue,
		exchange,
		inference.admittedSessionRef,
	);
	const evaluate = executiveEvaluation(
		inference.authorizeQualification,
		exchange,
		options.evaluationContract,
	);
	return { exchange, cacheQualification, evaluate };
};

export const makeProjectUsageCoordinator = ({
	store,
	inference,
	missions,
	identity,
}: {
	readonly store: HostStoreWorkerService;
	readonly inference: HostInference;
	readonly missions: HostMissionsRuntime;
	readonly identity: HostIdentityRecord;
}) =>
	Effect.gen(function* () {
		const projectUsage = yield* makeProjectBudgetTracker({
			isHome: () => false,
			localTotals: (projectId) =>
				Effect.gen(function* () {
					const totals = yield* inference.ledger.queryTotals({ projectId });
					const asOfMs = yield* Clock.currentTimeMillis;
					return {
						projectId,
						credits: totals.estimatedPlanCredits,
						tokens: totals.inputTokens + totals.outputTokens,
						asOfMs,
					};
				}),
			runUsage: (runId) => inference.ledger.runTotals(runId),
			scopedRunUsage: ({ threadId, runId }) => inference.ledger.runTotals(runId, threadId),
			report: (packet) =>
				Effect.gen(function* () {
					if (!packet.threadId) return undefined;
					const result = yield* missions
						.observeRun({
							projectId: packet.projectId,
							hostId: identity.hostId,
							threadId: packet.threadId,
							runId: packet.runId,
							phase: packet.final ? "ended" : "started",
							usedByTriggerAndModel: packet.usedByTriggerAndModel,
						})
						.pipe(
							Effect.mapError(
								(error) =>
									new ProjectBudgetError({
										code: "report_failed",
										message: error.message,
									}),
							),
						);
					const totals = asRecord(result).projectTotals as
						| { projectId: string; credits: number; tokens: number; asOf: number }
						| undefined;
					return totals
						? {
								projectTotals: {
									projectId: packet.projectId,
									credits: totals.credits,
									tokens: totals.tokens,
									asOfMs: totals.asOf,
								},
							}
						: undefined;
				}),
		});
		const activeProjectRuns = new Map<
			string,
			{ readonly projectId: typeof ProjectId.Type; readonly runId: string }
		>();
		const observeProjectUsage = (
			projectId: typeof ProjectId.Type,
			threadId: typeof ThreadId.Type,
			runId: string,
			final: boolean,
		) =>
			Effect.gen(function* () {
				const ended =
					final ||
					(yield* store
						.read((tx) => hasMemberTerminal(tx, threadId, projectId, runId))
						.pipe(Effect.orElseSucceed(() => false)));
				if (ended) {
					if (activeProjectRuns.get(threadId)?.runId === runId) activeProjectRuns.delete(threadId);
					yield* projectUsage.finish(projectId, { threadId, runId }, true);
				} else {
					activeProjectRuns.set(threadId, { projectId, runId });
					yield* projectUsage.renew(projectId, { threadId, runId }, true);
				}
			}).pipe(Effect.ignore);
		const flushThreadProjectUsage = (threadId: string, explicitRunId?: string) =>
			Effect.gen(function* () {
				const parsedThread = Schema.decodeUnknownOption(ThreadId)(threadId);
				if (parsedThread._tag === "None") return;
				const tracked = activeProjectRuns.get(threadId);
				if (tracked) {
					yield* observeProjectUsage(
						tracked.projectId,
						parsedThread.value,
						explicitRunId ?? tracked.runId,
						true,
					);
					return;
				}
				if (!explicitRunId) return;
				const row = yield* store
					.read((tx) =>
						tx.get<{ readonly project_id: string | null }>(
							"SELECT project_id FROM threads WHERE thread_id = ?",
							threadId,
						),
					)
					.pipe(Effect.orElseSucceed(() => undefined));
				const parsedProject = Schema.decodeUnknownOption(ProjectId)(row?.project_id);
				if (parsedProject._tag === "Some") {
					yield* observeProjectUsage(parsedProject.value, parsedThread.value, explicitRunId, true);
				}
			});
		return { observeProjectUsage, flushThreadProjectUsage };
	});
