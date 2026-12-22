import { rejectedCapability } from "@hudson/inference/catalogue";
import { parseDecisionRequest } from "@hudson/inference/decisions";
import { evaluateHierarchicalCaps } from "@hudson/inference/governor";
import {
	BACKGROUND_CONSENT_TEXT_VERSION,
	CAPABILITY_LEARNING_TTL_MS,
	CAPABILITY_NAMES,
	type CapabilityName,
	type PlanLeaseRequest,
} from "@hudson/inference/types";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { InferenceProfileId, ProjectId, ThreadId } from "@hudson/protocol/ids";
import { mintUuidv7 } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { HostInference } from "../inference.ts";
import { leasePriority, type PlanLeaseOwner } from "../inference-capacity.ts";
import { makeModelPolicy } from "../model-policy.ts";
import { localTitle } from "../thread-title.ts";
import type { RpCall, RpDaemonDispatcherDeps, RpHandlers } from "./context.ts";

const USAGE_KINDS = {
	request: "turn",
	compaction: "compaction",
	wake: "wake",
	tool: "utility",
} as const;

const UsageRow = Schema.Struct({
	settlementKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
	profileId: InferenceProfileId,
	provider: Schema.Literals(["openai", "anthropic", "google"]),
	model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
	outcome: Schema.Literals(["completed", "incomplete", "failed", "interrupted"]),
	inputTokens: Schema.NullOr(Schema.Int),
	outputTokens: Schema.NullOr(Schema.Int),
	cachedTokens: Schema.NullOr(Schema.Int),
	reasoningTokens: Schema.NullOr(Schema.Int),
	createdMs: Schema.Int,
	prefixEpoch: Schema.optionalKey(Schema.Int),
	runId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
	route: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
	replay: Schema.optionalKey(Schema.Boolean),
});

const TITLE_ATTEMPT_PREFIX = "inference_title_attempt:";
const PIN_EPOCH_PREFIX = "inference_pin_epoch:";
const hostedSearchEnabled = (deps: RpDaemonDispatcherDeps) =>
	deps.store.getKv("host:settings").pipe(
		Effect.map(
			(value) =>
				typeof value === "object" &&
				value !== null &&
				"capabilities.web.hosted_search" in value &&
				value["capabilities.web.hosted_search"] === true,
		),
		Effect.mapError(mapStoreErr),
	);
const HOSTED_SEARCH_AUDIT_PREFIX = "inference_hosted_search_audit:";
const HOLD_WAIT_MS = 25_000;

const invalid = (message: string) => new HostCallError({ code: "invalid", message });

const textOf = (value: unknown): string => {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join("\n");
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		if (typeof record.text === "string") return record.text;
		if (record.content !== undefined) return textOf(record.content);
		if (record.model !== undefined) return textOf(record.model);
	}
	return "";
};

const requireInference = (deps: RpDaemonDispatcherDeps) =>
	deps.inference
		? Effect.succeed(deps.inference)
		: Effect.fail(
				new HostCallError({
					code: "unavailable",
					message: "Inference is not configured on this host.",
				}),
			);

const ownerOf = (call: RpCall): PlanLeaseOwner => ({
	runnerInstanceId: call.runnerInstanceId,
	threadId: call.threadId,
	isClosed: call.connection.isClosed,
	notify: (method, params) => call.connection.notify(method, params),
});

const decodeProfile = (value: unknown) =>
	Schema.decodeUnknownEffect(InferenceProfileId)(value).pipe(
		Effect.mapError(() => invalid("Malformed inference profile id.")),
	);

export const makeInferenceHandlers = (deps: RpDaemonDispatcherDeps): RpHandlers => {
	const policy = (inference: HostInference) => makeModelPolicy(deps.store, inference);
	const threadScope = (threadId: string) =>
		deps.store
			.read((tx) =>
				tx.get<{ project_id: string | null; profile: string | null }>(
					"SELECT t.project_id, json_extract(k.value_json,'$.profileId') AS profile FROM threads t LEFT JOIN kv k ON k.key='runner_launch:'||t.thread_id WHERE t.thread_id=?",
					threadId,
				),
			)
			.pipe(Effect.mapError(mapStoreErr));

	const boundProfile = (threadId: string) =>
		Effect.gen(function* () {
			const scope = yield* threadScope(threadId);
			const decoded = Schema.decodeUnknownOption(InferenceProfileId)(scope?.profile);
			if (decoded._tag === "None")
				return yield* new HostCallError({
					code: "forbidden",
					message: "This runner has no inference profile binding.",
				});
			return decoded.value;
		});

	const consentVersion = (inference: HostInference, profileId: typeof InferenceProfileId.Type) =>
		Effect.map(inference.settings(profileId), (value) => value.backgroundConsentVersion);

	const leaseRequest = (inference: HostInference, call: RpCall, params: Record<string, unknown>) =>
		Effect.gen(function* () {
			const profileId = yield* decodeProfile(params.profileId);
			const bound = yield* boundProfile(call.threadId);
			if (bound !== profileId)
				return yield* new HostCallError({
					code: "forbidden",
					message: "Inference profile is outside this runner's binding.",
				});
			const scope = yield* threadScope(call.threadId);
			const project = Schema.decodeUnknownOption(ProjectId)(scope?.project_id);
			const consent = yield* consentVersion(inference, profileId);
			const request: PlanLeaseRequest = {
				requestId: String(params.requestId),
				profileId,
				priority: leasePriority(String(params.leaseClass)),
				threadId: Schema.decodeUnknownSync(ThreadId)(call.threadId),
				...(project._tag === "Some" ? { projectId: project.value } : {}),
				...(typeof params.runId === "string" ? { runId: params.runId } : {}),
				...(consent !== undefined ? { backgroundConsentVersion: consent } : {}),
			};
			return request;
		});

	const maybeTitle = (inference: HostInference, call: RpCall) =>
		Effect.gen(function* () {
			const claimed = yield* deps.store
				.write((tx, now) => {
					const row = tx.get<{
						title_source: string;
						kind: string;
						role: string;
						staff_id: string | null;
					}>(
						"SELECT title_source, kind, role, staff_id FROM threads WHERE thread_id=?",
						call.threadId,
					);
					if (
						row?.title_source !== "none" ||
						row.kind !== "direct" ||
						row.staff_id !== null ||
						row.role !== "assistant"
					)
						return false;
					if (tx.get("SELECT 1 FROM kv WHERE key=?", TITLE_ATTEMPT_PREFIX + call.threadId))
						return false;
					tx.run(
						"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?)",
						TITLE_ATTEMPT_PREFIX + call.threadId,
						JSON.stringify({ atMs: now }),
						now,
					);
					return true;
				})
				.pipe(Effect.orElseSucceed(() => false));
			if (!claimed) return;
			const page = yield* call.connection.call("thread.entries", {
				thread: call.threadId,
				conversation: "active",
				bodies: "full",
				limit: 20,
			});
			const entries = ((page.result as { entries?: unknown } | undefined)?.entries ?? []) as {
				kind?: string;
				payload?: unknown;
			}[];
			const firstInput = textOf(entries.find((e) => e.kind === "user")?.payload).slice(0, 2_000);
			const firstAnswer = textOf(entries.find((e) => e.kind === "assistant")?.payload).slice(
				0,
				2_000,
			);
			if (!firstInput) return;
			const choice = yield* policy(inference).titles;
			const local = localTitle(firstInput);
			if (!local && choice === "local") return;
			const title =
				local ??
				(yield* inference.title({
					threadId: Schema.decodeUnknownSync(ThreadId)(call.threadId),
					firstInput,
					firstAnswer,
					profileId: yield* boundProfile(call.threadId),
					family: choice,
				}));
			if (!title) return;
			yield* deps.store
				.write((tx, now) =>
					tx.run(
						"UPDATE threads SET title=?, title_source='generated', summary_rev=summary_rev+1, updated_ms=? WHERE thread_id=? AND title_source='none'",
						title,
						now,
						call.threadId,
					),
				)
				.pipe(Effect.mapError(mapStoreErr));
			deps.publisher.publish(
				"host:threads",
				{ kind: "thread.renamed", threadId: call.threadId, title },
				{},
			);
		}).pipe(Effect.ignore);

	const holdState = (call: RpCall, params: Record<string, unknown>) =>
		Effect.gen(function* () {
			const inference = yield* requireInference(deps);
			const profileId = yield* boundProfile(call.threadId);
			if (params.reason === "auth_required") {
				if (params.detail === "background_consent") {
					const version = yield* consentVersion(inference, profileId);
					const granted = version !== undefined && version >= BACKGROUND_CONSENT_TEXT_VERSION;
					return { held: !granted, consent: granted ? ("granted" as const) : ("missing" as const) };
				}
				const profile = yield* inference
					.lookupProfile(profileId)
					.pipe(Effect.orElseSucceed(() => undefined));
				const fenced = yield* inference.fenced(profileId);
				return { held: fenced || profile?.connection !== "connected" };
			}
			if (params.reason === "usage_limit") {
				const state = yield* inference.governor.profileState(profileId);
				return { held: state.phase !== "ok" };
			}
			const request = yield* leaseRequest(inference, call, {
				profileId,
				requestId: yield* mintUuidv7,
				leaseClass: "interactive",
			});
			const evaluation = yield* evaluateHierarchicalCaps({
				request,
				caps: yield* inference.budgetCaps,
				nowMs: yield* Clock.currentTimeMillis,
				usageForCap: (cap, key) => inference.usageForCap(cap, key, request),
			});
			return { held: evaluation.denied !== undefined };
		});

	const recordWire = (key: string, value: unknown) =>
		deps.store.setKv(key, value).pipe(Effect.asVoid, Effect.mapError(mapStoreErr));

	return {
		"usage.report": (call) =>
			Effect.gen(function* () {
				const inference = yield* requireInference(deps);
				const params = call.params;
				const kind = params.kind as keyof typeof USAGE_KINDS;
				const seq = params.seq;
				if (
					!(kind in USAGE_KINDS) ||
					typeof seq !== "number" ||
					!Number.isSafeInteger(seq) ||
					seq < 1
				)
					return yield* invalid("Malformed usage report.");
				const row = yield* Schema.decodeUnknownEffect(UsageRow)(params.row).pipe(
					Effect.mapError(() => invalid("Malformed usage row.")),
				);
				const threadId = Schema.decodeUnknownSync(ThreadId)(call.threadId);
				const scope = yield* threadScope(call.threadId);
				const project = Schema.decodeUnknownOption(ProjectId)(scope?.project_id);
				const activeRunId =
					row.runId ??
					(project._tag === "Some"
						? (yield* deps.store
								.read((tx) =>
									tx.get<{ readonly run_id: string | null }>(
										"SELECT run_id FROM host_mission_assignments WHERE thread_id = ? AND active = 1 ORDER BY generation DESC LIMIT 1",
										call.threadId,
									),
								)
								.pipe(Effect.orElseSucceed(() => undefined)))?.run_id
						: undefined) ??
					(project._tag === "Some" ? `turn:${call.threadId}:${seq}` : undefined);
				const settlementKey = `${call.threadId}:${row.settlementKey}`;
				const replay = row.replay ?? row.route === "replay";
				const ack = yield* inference.ledger.ingest({
					source: `thread-usage:${call.threadId}`,
					sourceSeq: seq,
					begin: {
						settlementKey,
						threadId,
						...(project._tag === "Some" ? { projectId: project.value } : {}),
						...(activeRunId ? { runId: activeRunId } : {}),
						hostId: deps.identity.hostId,
						profileId: row.profileId,
						provider: row.provider,
						modelSlug: row.model,
						prefixEpoch: row.prefixEpoch ?? 0,
						route: row.route ?? "siwc",
						trigger: USAGE_KINDS[kind],
						replay,
					},
					finish: {
						settlementKey,
						outcome: row.outcome,
						usage: {
							inputTokens: row.inputTokens,
							outputTokens: row.outputTokens,
							cachedTokens: row.cachedTokens,
							reasoningTokens: row.reasoningTokens,
							totalTokens:
								row.inputTokens === null || row.outputTokens === null
									? null
									: row.inputTokens + row.outputTokens,
							estimatedPlanCredits: null,
							replay,
						},
					},
					startedAtMs: row.createdMs,
					finishedAtMs: row.createdMs,
				});
				yield* call.connection
					.notify("usage.ack", { threadId: call.threadId, seq: ack })
					.pipe(Effect.ignore);
				if (project._tag === "Some" && activeRunId && deps.observeProjectUsage) {
					yield* Effect.forkDetach(
						deps.observeProjectUsage(project.value, threadId, activeRunId, false),
					);
				}
				if (kind === "request" && row.outcome === "completed")
					yield* Effect.forkDetach(maybeTitle(inference, call));
				return { ack };
			}),
		"inference.acquire": (call) =>
			Effect.gen(function* () {
				const inference = yield* requireInference(deps);
				const request = yield* leaseRequest(inference, call, call.params);
				const lease = yield* inference.capacity.acquire(request, ownerOf(call));
				if ("denied" in lease) return { ...lease };
				const route = yield* policy(inference).admit({
					threadId: call.threadId,
					profileId: request.profileId,
					requestId: request.requestId,
					model: String(call.params.model),
					purpose: String(call.params.purpose),
					foreground: call.params.foreground === true,
					...(call.params.speed === "fast" || call.params.speed === "standard"
						? { speed: call.params.speed }
						: {}),
				});
				if ("denied" in route) {
					yield* inference.capacity.release(lease.planLeaseId, ownerOf(call));
					return { ...route };
				}
				const govState = yield* inference.governor.profileState(request.profileId);
				return {
					...lease,
					...route,
					...(govState.generation !== undefined ? { attemptGeneration: govState.generation } : {}),
				};
			}),
		"inference.renew": (call) =>
			Effect.gen(function* () {
				const inference = yield* requireInference(deps);
				return {
					...(yield* inference.capacity.renew(String(call.params.planLeaseId), ownerOf(call))),
				};
			}),
		"inference.release": (call) =>
			Effect.gen(function* () {
				const inference = yield* requireInference(deps);
				const fast = call.params.fast as
					| { readonly requestId: string; readonly served: "standard" | "fast" | "unconfirmed" }
					| undefined;
				if (fast) yield* policy(inference).settle(fast.requestId, fast.served);
				return yield* inference.capacity.release(String(call.params.planLeaseId), ownerOf(call));
			}),
		"inference.stream.begin": (call) =>
			Effect.gen(function* () {
				const inference = yield* requireInference(deps);
				const profileId = yield* decodeProfile(call.params.profileId);
				return yield* inference.capacity.streamBegin(ownerOf(call), {
					profileId,
					requestId: String(call.params.requestId),
					...(typeof call.params.planLeaseId === "string"
						? { planLeaseId: call.params.planLeaseId }
						: {}),
				});
			}),
		"inference.stream.finish": (call) =>
			Effect.flatMap(requireInference(deps), (inference) =>
				inference.capacity.streamFinish(ownerOf(call), String(call.params.requestId)),
			),
		"inference.hold.current": (call) => holdState(call, call.params),
		"inference.hold.wait": (call) =>
			holdState(call, call.params).pipe(
				Effect.repeat({
					until: (state) => !state.held,
					schedule: Schedule.spaced(500),
				}),
				Effect.timeoutOrElse({
					duration: HOLD_WAIT_MS,
					orElse: () => holdState(call, call.params),
				}),
			),
		"inference.availability": (call) =>
			Effect.gen(function* () {
				const inference = yield* requireInference(deps);
				const profileId = yield* decodeProfile(call.params.profileId);
				const state = yield* inference.governor.profileState(profileId);
				return {
					unavailable: state.phase === "unavailable" || (yield* inference.fenced(profileId)),
				};
			}),
		"inference.limitExceeded": (call) =>
			Effect.gen(function* () {
				const inference = yield* requireInference(deps);
				const profileId = yield* decodeProfile(call.params.profileId);
				yield* inference.governor.recordLimitSignal({
					profileId,
					kind: call.params.code === "rate_limited" ? "rate_limited" : "plan_limited",
					...(typeof call.params.resetAt === "number" ? { resetAtMs: call.params.resetAt } : {}),
					...(typeof call.params.retryAfterMs === "number"
						? { retryAfterMs: call.params.retryAfterMs }
						: {}),
					...(typeof call.params.attemptGeneration === "number"
						? { attemptGeneration: call.params.attemptGeneration }
						: {}),
				});
				yield* inference
					.updateProfile(profileId, (c) =>
						c.limitState === "limited" ? c : { ...c, limitState: "limited" },
					)
					.pipe(Effect.ignore);
				return {};
			}),
		"inference.unavailable": (call) =>
			Effect.gen(function* () {
				const inference = yield* requireInference(deps);
				const profileId = yield* decodeProfile(call.params.profileId);
				const sharing = String(call.params.code).startsWith("subscription_sharing_");
				const retryAfterMs =
					typeof call.params.retryAfterMs === "number"
						? call.params.retryAfterMs
						: sharing
							? 60_000
							: 5_000;
				yield* inference.governor.recordLimitSignal({
					profileId,
					kind: "unavailable",
					retryAfterMs,
					...(typeof call.params.attemptGeneration === "number"
						? { attemptGeneration: call.params.attemptGeneration }
						: {}),
				});
				if (sharing)
					yield* inference
						.updateProfile(profileId, (c) =>
							c.limitState === "unavailable" ? c : { ...c, limitState: "unavailable" },
						)
						.pipe(Effect.ignore);
				return {};
			}),
		"inference.accessDenied": (call) =>
			Effect.gen(function* () {
				const inference = yield* requireInference(deps);
				const profileId = yield* decodeProfile(call.params.profileId);
				const detail = String(call.params.detail);
				yield* inference
					.updateProfile(profileId, (current) =>
						detail === "sign_in_required"
							? { ...current, connection: "reauth_required" }
							: {
									...current,
									admission: detail as "region_blocked" | "app_not_enabled" | "not_eligible",
								},
					)
					.pipe(
						Effect.catchIf(
							(e) => e.code === "not_found",
							() => Effect.void,
						),
					);
				return {};
			}),
		"credential.unauthorized": (call) =>
			Effect.gen(function* () {
				const inference = yield* requireInference(deps);
				const profileId = yield* decodeProfile(call.params.profileId);
				if (profileId !== (yield* boundProfile(call.threadId)))
					return yield* new HostCallError({
						code: "forbidden",
						message: "Inference profile is outside this runner's binding.",
					});
				return yield* inference.unauthorized(profileId, String(call.params.tokenId));
			}),
		"inference.capabilities": (call) =>
			Effect.gen(function* () {
				const inference = yield* requireInference(deps);
				const profileId = yield* boundProfile(call.threadId);
				return {
					capabilities: yield* inference.catalogue
						.capabilitiesForModel(String(call.params.model), profileId)
						.pipe(
							Effect.mapError(
								() =>
									new HostCallError({
										code: "unavailable",
										message: "Cannot load inference qualification",
									}),
							),
						),
				};
			}),
		"inference.context": (call) =>
			Effect.gen(function* () {
				const inference = yield* requireInference(deps);
				const profileId = yield* decodeProfile(call.params.profileId);
				const context = yield* inference.catalogue
					.context(profileId)
					.pipe(
						Effect.mapError(
							() => new HostCallError({ code: "unavailable", message: "Catalogue unavailable." }),
						),
					);
				const model = typeof call.params.model === "string" ? call.params.model : undefined;
				return {
					threadUsageBudget: (yield* inference.budgetCaps).some(
						(cap) => cap.scope.kind === "thread",
					),
					models: context.models.map((m, position) => ({
						slug: m.slug,
						position,
						displayName: m.displayName,
						visibility: m.visibility,
						...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
						...(m.reasoningLevels ? { reasoningLevels: [...m.reasoningLevels] } : {}),
						...(m.defaultReasoningLevel ? { defaultReasoningLevel: m.defaultReasoningLevel } : {}),
						raw: { ...m.raw },
					})),
					capabilities: {
						...((model ? context.modelCapabilities[model] : undefined) ?? context.capabilities),
					},
					limits: {
						maxInputTokens: context.maxInputTokens,
						cacheLifetimeMs: context.cacheLifetimeMs,
					},
				};
			}),
		"capability.learned": (call) =>
			Effect.gen(function* () {
				const inference = yield* requireInference(deps);
				const profileId =
					call.params.profileId === undefined
						? yield* boundProfile(call.threadId)
						: yield* decodeProfile(call.params.profileId);
				const customTool = call.params.customTool === true;
				const ttl12h =
					call.params.ttl12h === true ||
					call.params.capability === "promptCacheOptionsTtl12h" ||
					call.params.capability === "promptCacheNestedTtl12h";
				const context =
					customTool || ttl12h
						? { ...(customTool ? { customTool } : {}), ...(ttl12h ? { ttl12h } : {}) }
						: undefined;
				const model = String(call.params.model);
				const param = String(call.params.param);
				yield* inference.catalogue
					.learn({
						profileId,
						model,
						param,
						threadId: Schema.decodeUnknownSync(ThreadId)(call.threadId),
						...(context ? { context } : {}),
					})
					.pipe(
						Effect.catchIf(
							(err) => err._tag === "InferenceFailure" && err.code === "model_not_found",
							(err) => {
								const capability =
									typeof call.params.capability === "string" &&
									CAPABILITY_NAMES.includes(call.params.capability as CapabilityName)
										? (call.params.capability as CapabilityName)
										: rejectedCapability(param, context);
								if (!capability) return Effect.fail(err);
								return Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
									inference.catalogue.recordObservation({
										route: "siwc",
										profileId,
										model,
										capability,
										source: "learned",
										state: "no",
										param,
										observedAtMs: nowMs,
										expiresAtMs: nowMs + CAPABILITY_LEARNING_TTL_MS,
									}),
								);
							},
						),
						Effect.mapError((e) => invalid(e.message)),
					);
				return {};
			}),
		"inference.model.rebind": (call) =>
			Effect.gen(function* () {
				const inference = yield* requireInference(deps);
				const current = call.params.current as Record<string, unknown> & {
					profileId: string;
					model: string;
					modelClass: string;
					prefixEpoch: number;
				};
				const profileId = yield* decodeProfile(current.profileId);
				if (call.params.cause === "model_not_found")
					yield* inference.catalogue.refresh(profileId).pipe(Effect.ignore);
				const context = yield* inference.catalogue
					.context(profileId)
					.pipe(
						Effect.mapError(
							() => new HostCallError({ code: "unavailable", message: "Catalogue unavailable." }),
						),
					);
				const classes = context.classes as Readonly<Record<string, string | null>>;
				const replacement =
					classes[current.modelClass] ??
					classes.standard ??
					classes.deep ??
					classes.utility ??
					null;
				if (
					!replacement ||
					replacement === current.model ||
					!context.models.some((m) => m.slug === replacement)
				)
					return { kind: "suspended", reason: "auth_required", detail: "model_unavailable" };
				const { pending: _pending, ...rest } = current;
				return {
					kind: "rebound",
					pin: {
						...rest,
						model: replacement,
						prefixEpoch: current.prefixEpoch + 1,
						pinnedAt: yield* Clock.currentTimeMillis,
						pinnedBy: "host",
					},
					dropEncryptedReasoning: true,
					notice: { previousModel: current.model, model: replacement },
				};
			}),
		"inference.reasoning.epoch": (call) => advanceEpoch(call),
		"inference.capability.epoch": (call) => advanceEpoch(call),
		"inference.replay.ready": (call) =>
			Effect.gen(function* () {
				const launch = yield* deps.store
					.getKv(`runner_launch:${call.threadId}`)
					.pipe(Effect.mapError(mapStoreErr));
				const cassette = (launch as { replayCassettePath?: unknown } | undefined)
					?.replayCassettePath;
				if (typeof cassette !== "string")
					return yield* new HostCallError({
						code: "forbidden",
						message: "Strict replay is only declared by runners launched with a replay cassette.",
					});
				yield* recordWire(`inference_replay:${call.threadId}`, {
					world: call.params.world,
					cassetteSha256: call.params.cassetteSha256,
					toolsHash: call.params.toolsHash,
					coreTools: call.params.coreTools,
					runnerInstanceId: call.runnerInstanceId,
					atMs: call.nowMs,
				});
				return {};
			}),
		"inference.hostedSearch.settings": () =>
			hostedSearchEnabled(deps).pipe(Effect.map((enabled) => ({ enabled }))),
		"inference.hostedSearch.audit": (call) =>
			Effect.gen(function* () {
				const enabled = yield* hostedSearchEnabled(deps);
				if (enabled !== true)
					return yield* new HostCallError({
						code: "forbidden",
						message: "Hosted search is not enabled on this host.",
					});
				const unavailable = () =>
					new HostCallError({
						code: "unavailable",
						message: "The hosted search audit ledger is unavailable.",
					});
				if (!deps.telemetry) return yield* unavailable();
				const { conversation, itemId, outcome, argsDigest } = call.params;
				if (outcome !== "done" && outcome !== "failed" && outcome !== "unknown")
					return yield* invalid("Invalid hosted search outcome.");
				const requestId =
					HOSTED_SEARCH_AUDIT_PREFIX +
					sha256Hex(canonicalJson([call.threadId, conversation, "openai", itemId]));
				const [receipt] = yield* deps.telemetry.audit
					.append([
						{
							requestId,
							record: {
								kind: "action",
								at: new Date(call.nowMs).toISOString(),
								thread: call.threadId,
								conversation: String(conversation),
								action: {
									route: "hosted",
									tool: "web_search",
									argsDigest: String(argsDigest),
									preview: "Hosted web search",
								},
								outcome,
							},
						},
					])
					.pipe(Effect.mapError(unavailable));
				if (!receipt || receipt.conflict || receipt.requestId !== requestId)
					return yield* unavailable();
				return { recorded: true };
			}),
		"inference.decide": (call) =>
			Effect.gen(function* () {
				const inference = yield* requireInference(deps);
				const raw = call.params.request as Record<string, unknown>;
				const request = yield* parseDecisionRequest({ ...raw, threadId: call.threadId }).pipe(
					Effect.mapError((e) => invalid(e.message)),
				);
				const profileId = yield* boundProfile(call.threadId).pipe(Effect.option);
				const result = yield* inference
					.decide(
						profileId._tag === "Some" && request.profileId === undefined
							? { ...request, profileId: profileId.value }
							: request,
					)
					.pipe(
						Effect.mapError((e) =>
							e.code === "utility_failed"
								? new HostCallError({ code: "unavailable", message: e.message })
								: invalid(e.message),
						),
					);
				return { result: { ...result } };
			}),
	};

	function advanceEpoch(call: RpCall) {
		return Effect.gen(function* () {
			const current = call.params.current as Record<string, unknown> & { prefixEpoch: number };
			const requestId = String(call.params.requestId);
			const key = PIN_EPOCH_PREFIX + call.threadId;
			const pinnedAt = yield* Clock.currentTimeMillis;
			return yield* deps.store
				.write((tx, now) => {
					const prior = tx.get<{ value_json: string }>(
						"SELECT value_json FROM kv WHERE key=?",
						key,
					);
					const stored = prior
						? (JSON.parse(prior.value_json) as { requestId: string; epoch: number })
						: undefined;
					if (stored?.requestId === requestId)
						return { ...current, prefixEpoch: stored.epoch, pinnedAt };
					const epoch = Math.max(current.prefixEpoch, stored?.epoch ?? 0) + 1;
					tx.run(
						"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=revision+1,updated_ms=excluded.updated_ms",
						key,
						JSON.stringify({ requestId, epoch }),
						now,
					);
					return { ...current, prefixEpoch: epoch, pinnedAt };
				})
				.pipe(Effect.mapError(mapStoreErr));
		});
	}
};
