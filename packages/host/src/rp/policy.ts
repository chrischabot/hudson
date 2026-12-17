import { decodeSettlementMessage } from "@hudson/policy/effect";
import type { ActionRecord, PolicyRule, Preauthorisation } from "@hudson/policy/types";
import { rpMethodTable } from "@hudson/protocol/rp";
import { resolutionApproves } from "@hudson/protocol/shapes";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { asRecord, generateDaemonUlid, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { RpCall, RpDaemonDispatcherDeps, RpHandlers } from "./context.ts";

const decode = (method: string, params: unknown) => {
	const descriptor = rpMethodTable[method];
	if (!descriptor) {
		return Effect.fail(
			new HostCallError({ code: "invalid", message: `${method}: Unknown RP method` }),
		);
	}
	return Schema.decodeUnknownEffect(descriptor.params as Schema.Codec<unknown>)(params).pipe(
		Effect.map((value) => value as Record<string, unknown>),
		Effect.mapError(
			(error) => new HostCallError({ code: "invalid", message: `${method}: ${error.message}` }),
		),
	);
};

const ownThread = (call: RpCall, thread: unknown) =>
	thread === call.threadId
		? Effect.void
		: Effect.fail(
				new HostCallError({
					code: "forbidden",
					message: "A runner may only act on its own thread.",
				}),
			);

const ownerOnlyResult = { applied: false, code: "owner_only" } as const;

export const makePolicyHandlers = (deps: RpDaemonDispatcherDeps): RpHandlers => {
	const policy = deps.policy;
	if (policy === undefined) return {};
	const { service, fail } = policy;

	const evidence = (call: RpCall, method: string, params: Record<string, unknown>) =>
		call.connection.call(method, params).pipe(
			Effect.map((reply) => Option.some(asRecord(reply.result))),
			Effect.orElseSucceed(() => Option.none<Record<string, unknown>>()),
		);

	return {
		"policy.snapshot.get": (call) =>
			Effect.gen(function* () {
				const params = yield* decode(call.method, call.params);
				yield* ownThread(call, params.threadId);
				return yield* policy.snapshotFor(
					call.threadId,
					typeof params.conversationId === "number" && typeof params.runStart === "number"
						? { conversationId: params.conversationId, runStart: params.runStart }
						: undefined,
				);
			}),
		"policy.record": (call) =>
			Effect.gen(function* () {
				const params = yield* decode(call.method, call.params);
				yield* ownThread(call, params.threadId);
				const recorded = yield* service
					.recordActivity(call.threadId, params.records as readonly ActionRecord[])
					.pipe(fail);
				yield* policy.auditActions(call.threadId, params.records as readonly ActionRecord[]);
				return { recorded };
			}),
		"policy.settlement.apply": (call) =>
			Effect.gen(function* () {
				const params = yield* decode(call.method, call.params);
				const body = yield* Effect.try({
					try: () =>
						decodeSettlementMessage(call.threadId, {
							id: String(params.id),
							channel: String(params.channel),
							target: String(params.target),
							body: params.body,
						}),
					catch: (error) =>
						new HostCallError({
							code: "invalid",
							message: error instanceof Error ? error.message : String(error),
						}),
				});
				const receipt = yield* service.spend.applySettlement(body).pipe(fail);
				return { ...receipt };
			}),
		"policy.access.set": (call) =>
			Effect.gen(function* () {
				const params = yield* decode(call.method, call.params);
				yield* ownThread(call, params.threadId);
				const outcome = yield* policy.agentAccess({
					thread: call.threadId,
					scope: params.scope as "thread" | "run" | "command",
					...(params.setting !== undefined ? { setting: params.setting as never } : {}),
					...(params.proposal !== undefined ? { proposal: params.proposal as never } : {}),
					conversationId: params.conversationId as number,
					...(typeof params.runStart === "number" ? { runStart: params.runStart } : {}),
					...(typeof params.commandDigest === "string"
						? { commandDigest: params.commandDigest }
						: {}),
					...(typeof params.commandRevision === "number"
						? { commandRevision: params.commandRevision }
						: {}),
				});
				if (!outcome.applied) return { applied: false, code: outcome.code };
				return {
					applied: true,
					setting: outcome.contract.setting,
					...(params.scope === "command"
						? {
								command: {
									rev: outcome.binding.commandRev ?? outcome.binding.threadRev,
									sandbox: outcome.sandbox ?? null,
								},
							}
						: {}),
				};
			}),
		"policy.rules.set": (call) =>
			Effect.gen(function* () {
				const params = yield* decode(call.method, call.params);
				yield* ownThread(call, params.threadId);
				const proof =
					params.effectKey !== undefined
						? yield* evidence(call, "policy.rules.evidence", {
								conversationId: params.conversationId,
								taskId: params.taskId,
								runStart: params.runStart,
								effectKey: params.effectKey,
							})
						: Option.none();
				const ownerStarted = Option.exists(
					proof,
					(value) => value.active === true && value.ownerStarted === true,
				);
				const requestId = String(params.requestId);
				const actor = `agent:${call.threadId}`;
				const submitted = asRecord(params.rule ?? params.proposal);
				const outcome = yield* (
					params.removeId !== undefined
						? service.removeRule({
								id: params.removeId as PolicyRule["id"],
								requestId,
								actor,
								agent: call.threadId,
								ownerStarted,
							})
						: service.setRule({
								rule: {
									...submitted,
									id: submitted.id ?? `rs_${generateDaemonUlid(call.nowMs)}`,
									createdAt: submitted.createdAt ?? new Date(call.nowMs).toISOString(),
									...(params.sourceEntry !== undefined
										? { source: { thread: call.threadId, entry: params.sourceEntry } }
										: {}),
								} as PolicyRule,
								requestId,
								actor,
								agent: call.threadId,
								ownerStarted,
							})
				).pipe(
					Effect.map((result) => ({ applied: true as const, rev: result.rev })),
					Effect.catchIf(
						(error) => error.code === "owner_only",
						() => Effect.succeed(ownerOnlyResult),
					),
					fail,
				);
				return outcome;
			}),
		"policy.preauth.set": (call) =>
			Effect.gen(function* () {
				const params = yield* decode(call.method, call.params);
				yield* ownThread(call, params.threadId);
				if (params.effectKey === undefined) return ownerOnlyResult;
				const proof = yield* evidence(call, "policy.preauth.evidence", {
					threadId: call.threadId,
					conversationId: params.conversationId,
					taskId: params.taskId,
					runStart: params.runStart,
					effectKey: params.effectKey,
					sourceEntry: params.sourceEntry,
				});
				if (Option.isNone(proof) || proof.value.explicit !== true) return ownerOnlyResult;
				const { sourceEntry, ...terms } = asRecord(proof.value.proposal);
				const result = yield* service
					.setPreauth({
						preauth: {
							...terms,
							id: `pa_${generateDaemonUlid(call.nowMs)}`,
							statement: String(proof.value.statement),
							source: { kind: "owner_entry", entry: String(sourceEntry), thread: call.threadId },
							createdAt: new Date(Number(proof.value.at)).toISOString(),
						} as Preauthorisation,
						requestId: String(params.requestId),
					})
					.pipe(fail);
				return { applied: true, rev: result.rev };
			}),
		"policy.preauth.card.apply": (call) =>
			Effect.gen(function* () {
				const params = yield* decode(call.method, call.params);
				yield* ownThread(call, params.threadId);
				const cards = asRecord(
					yield* deps.store
						.getKv(`interactions:${call.threadId}`)
						.pipe(Effect.mapError(mapStoreErr)),
				);
				const card = asRecord(cards[String(params.confirmation)]);
				const resolution = asRecord(card.resolution);
				const offer = asRecord(asRecord(card.payload).offer);
				if (
					card.status !== "answered" ||
					!resolutionApproves(resolution) ||
					typeof offer.id !== "string"
				)
					return yield* new HostCallError({
						code: "forbidden",
						message: "The owner has not approved this preauthorisation card.",
					});
				const result = yield* service
					.setPreauth({
						preauth: {
							...offer,
							source: { kind: "card", interaction: params.confirmation },
						} as Preauthorisation,
						requestId: String(params.requestId),
					})
					.pipe(fail);
				return { rev: result.rev };
			}),
		"policy.spend.authorise": (call) =>
			Effect.gen(function* () {
				const params = yield* decode(call.method, call.params);
				yield* ownThread(call, params.threadId);
				const facts = yield* policy.threadFacts(call.threadId);
				const decision = yield* service.spend
					.authorise(
						{
							effectKey: String(params.effectKey),
							thread: call.threadId,
							agent: facts.staff_id ?? call.threadId,
							...(facts.project_id ? { project: facts.project_id } : {}),
							...(params.merchant !== undefined ? { merchant: String(params.merchant) } : {}),
							...(params.what !== undefined ? { what: String(params.what) } : {}),
							...(params.amount !== undefined ? { amount: params.amount as never } : {}),
							...(params.instrument !== undefined ? { instrument: String(params.instrument) } : {}),
						},
						params.confirmation !== undefined
							? { confirmation: params.confirmation as never }
							: undefined,
					)
					.pipe(fail);
				if (decision.kind === "covered") return { covered: decision.authorisedBy };
				if (decision.kind === "budget")
					return {
						confirm: true,
						budgetPaused: true,
						budgetMessage: `The ${decision.cap.window} spending cap has been reached.`,
					};
				return { confirm: true };
			}),
		"policy.progress.run": (call) =>
			Effect.gen(function* () {
				const params = yield* decode(call.method, call.params);
				yield* ownThread(call, params.threadId);
				const facts = yield* policy.threadFacts(call.threadId);
				const runId = String(params.task);
				const scope = {
					thread: call.threadId,
					...(facts.project_id ? { project: facts.project_id } : {}),
					...(facts.staff_id ? { staff: facts.staff_id } : {}),
				};
				const proof = params.evidence === undefined ? undefined : asRecord(params.evidence);
				if (proof !== undefined)
					yield* service.spend
						.observeBudget({
							sourceId: `${params.requestId}:progress`,
							scope,
							runId,
							at: Number(params.endedAt),
							kind: "progress",
							evidence:
								proof.kind === "workspace_checkpoint"
									? {
											kind: "workspace_checkpoint",
											previousTree: String(proof.previousTree),
											tree: String(proof.tree),
										}
									: { kind: proof.kind as "owner_input" | "interaction_answered" },
						})
						.pipe(fail);
				yield* service.spend
					.observeBudget({
						sourceId: String(params.requestId),
						scope,
						runId,
						at: Number(params.endedAt),
						kind: "run_ended",
						startedAt: Number(params.startedAt),
					})
					.pipe(fail);
				return { status: "recorded", runId };
			}),
	};
};
