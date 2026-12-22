import { base64UrlDecode, p256Verify } from "@hudson/protocol/crypto";
import type { InferenceProfileId } from "@hudson/protocol/ids";
import { type ReplySpeed, type RunRecord, servedSpeed } from "@hudson/protocol/model-roles";
import { RpCredentialProof, subscriptionGrantBytes } from "@hudson/protocol/rp";
import { hostIdFromSigningKey } from "@hudson/protocol/trust";
import { mintUuidv7 } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { CatalogueServiceApi } from "../catalogue.ts";
import {
	type CapabilityName,
	CredentialError,
	InferenceFailure,
	type InferenceProviderError,
	type InferenceProviderService,
	type InferenceRequest,
	InferenceRetryDeferred,
	type InferenceStreamEvent,
	InferenceSuspend,
	isLoopbackInferenceEndpoint,
	isSubscriptionToken,
	type TokenGrant,
} from "../types.ts";
import type { ResponsesWebSocketTransport } from "../websocket.ts";
import { collectCompleteFromStream } from "./common.ts";
import { mapRejectedParamToCapability } from "./failures.ts";
import { createResponsesProvider } from "./openai-provider.ts";
import {
	buildCurrentPin,
	CAPABILITY_TO_PARAM,
	HoldWaitReply,
	PinReply,
	PlanLeaseReply,
	RebindReply,
	StreamBeginReply,
	splitRetryPolicyFor,
	stripEncryptedReasoning,
	stripParamFromPayload,
	UnauthorizedReply,
	validTokenId,
} from "./runner-session-control.ts";

export interface RunnerDaemonPort {
	readonly call: (
		method: string,
		params: Record<string, unknown>,
	) => Effect.Effect<{ readonly header: { readonly result?: unknown } }, unknown>;
}

export type RunnerLeaseClass = "interactive" | "principal" | "background";

export interface ProfileFences {
	readonly watch: (profileId: InferenceProfileId) => Effect.Effect<never, InferenceSuspend>;
	readonly fence: (profileId: string) => Effect.Effect<void>;
}

export function makeProfileFences(): ProfileFences {
	const waiters = new Map<string, Set<Deferred.Deferred<void>>>();
	return {
		watch: (profileId) =>
			Effect.acquireUseRelease(
				Effect.tap(Deferred.make<void>(), (deferred) =>
					Effect.sync(() => {
						const set = waiters.get(profileId) ?? new Set();
						set.add(deferred);
						waiters.set(profileId, set);
					}),
				),
				(deferred) =>
					Deferred.await(deferred).pipe(
						Effect.andThen(
							Effect.fail(
								new InferenceSuspend({
									reason: "auth_required",
									message: "The inference profile was signed out on this host.",
									profileId,
									retryOwner: "owner",
								}),
							),
						),
					),
				(deferred) => Effect.sync(() => waiters.get(profileId)?.delete(deferred)),
			),
		fence: (profileId) =>
			Effect.forEach(
				[...(waiters.get(profileId) ?? [])],
				(deferred) => Deferred.succeed(deferred, undefined),
				{
					discard: true,
				},
			),
	};
}

export interface RunnerInferenceSession {
	readonly fences?: ProfileFences;
	readonly hostId: string;
	readonly runnerInstanceId: string;
	readonly profileId: InferenceProfileId | undefined;
	readonly threadId: string;
	readonly agentKind?: string;
	readonly offerHostedSearch?: (conversation: string, enabled: boolean) => void;
	readonly leaseClass?: RunnerLeaseClass;
	readonly audience?: Effect.Effect<{ readonly foreground: boolean; readonly speed?: ReplySpeed }>;
	readonly daemon: () => RunnerDaemonPort | undefined;
	readonly catalogue?: Pick<CatalogueServiceApi, "capabilitiesForModel">;
	readonly baseURL?: string;
	readonly webSocket?: ResponsesWebSocketTransport;
}

export function readRunnerSubscriptionGrant(options: RunnerInferenceSession) {
	const invalid = () =>
		new CredentialError({
			code: "invalid_grant",
			message: "Authenticated daemon subscription grant required.",
		});
	if (options.baseURL !== undefined && !isLoopbackInferenceEndpoint(options.baseURL))
		return Effect.fail(invalid());
	return Effect.gen(function* () {
		const daemon = options.daemon();
		const profileId = options.profileId;
		if (!daemon || !profileId) return yield* invalid();
		const challenge = yield* mintUuidv7;
		const response = yield* daemon
			.call("credential.token", {
				profileId,
				threadId: options.threadId,
				challenge,
			})
			.pipe(Effect.mapError(invalid));
		const grant = yield* Schema.decodeUnknownEffect(RpCredentialProof)(response.header.result).pipe(
			Effect.mapError(invalid),
		);
		if (grant.route !== (options.baseURL === undefined ? "siwc" : "loopback"))
			return yield* invalid();
		const authenticated = yield* Effect.try({
			try: () =>
				hostIdFromSigningKey(grant.key) === options.hostId &&
				p256Verify(
					grant.key,
					subscriptionGrantBytes(
						options.hostId,
						options.runnerInstanceId,
						options.threadId,
						profileId,
						challenge,
						grant,
					),
					base64UrlDecode(grant.signature),
					"raw",
				),
			catch: invalid,
		});
		if (!authenticated) return yield* invalid();
		if (!isSubscriptionToken(grant.token) || grant.expiresAt <= (yield* Clock.currentTimeMillis))
			return yield* invalid();
		return {
			accessToken: Redacted.make(grant.token),
			tokenId: grant.tokenId,
			expiresAtMs: grant.expiresAt,
			generation: grant.generation,
			shortGrant: grant.short ?? false,
			profileId,
		};
	});
}

export function makeRunnerResponsesProvider(
	options: RunnerInferenceSession,
): InferenceProviderService {
	let lastGrant: TokenGrant | undefined;
	const inner = createResponsesProvider(
		{
			...(options.catalogue ? { catalogue: options.catalogue } : {}),
			...(options.baseURL !== undefined ? { baseURL: options.baseURL } : {}),
			webSocket: options.webSocket ?? {},
			...(options.offerHostedSearch
				? {
						hostedSearch: {
							threadId: options.threadId,
							daemon: options.daemon,
							offer: options.offerHostedSearch,
						},
					}
				: {}),
			getGrant: () =>
				readRunnerSubscriptionGrant(options).pipe(
					Effect.tap((grant) =>
						Effect.sync(() => {
							lastGrant = grant;
						}),
					),
				),
		},
		true,
	);
	return withPlanLease(options, inner, () => lastGrant);
}

function withPlanLease(
	options: RunnerInferenceSession,
	inner: InferenceProviderService,
	getLastGrant: () => TokenGrant | undefined,
): InferenceProviderService {
	const learnedByModel = new Map<string, Partial<Record<CapabilityName, "no">>>();
	let reboundModel: string | undefined;
	let sessionPrefixEpoch: number | undefined;
	let dropSessionReasoning = false;

	const lost = (message: string) =>
		new InferenceRetryDeferred({
			reason: "stream_lost",
			retryAfterMs: 1_000,
			message,
			partialDiscarded: false,
			retryOwner: "runner",
		});

	const waitForHold: NonNullable<InferenceProviderService["waitForHold"]> = (input) =>
		Effect.gen(function* () {
			const daemon = options.daemon();
			if (!daemon) return { held: true };
			const requestId = yield* mintUuidv7;
			const reply = yield* daemon.call("inference.hold.wait", {
				reason: input.reason,
				...(input.detail !== undefined ? { detail: input.detail } : {}),
				requestId,
			});
			return yield* Schema.decodeUnknownEffect(HoldWaitReply)(reply.header.result);
		}).pipe(Effect.orElseSucceed(() => ({ held: true })));

	const stream = (
		request: InferenceRequest,
	): Stream.Stream<InferenceStreamEvent, InferenceProviderError> =>
		Stream.unwrap(
			Effect.gen(function* () {
				const daemon = options.daemon();
				const profileId = options.profileId;
				if (!daemon || !profileId)
					return yield* new CredentialError({
						code: "invalid_grant",
						message: "Authenticated daemon subscription grant required.",
					});
				const ask = <S extends Schema.Top>(
					schema: S,
					method: string,
					params: Record<string, unknown>,
				) =>
					daemon.call(method, params).pipe(
						Effect.flatMap((reply) => Schema.decodeUnknownEffect(schema)(reply.header.result)),
						Effect.mapError(() => lost(`Plan capacity call ${method} failed`)),
					) as Effect.Effect<S["Type"], InferenceRetryDeferred>;

				const pinFor = (req: InferenceRequest, nowMs: number) =>
					buildCurrentPin({
						profileId,
						threadId: options.threadId,
						baseURL: options.baseURL,
						req,
						sessionPrefixEpoch,
						nowMs,
					});

				const requestModelRebind = (
					req: InferenceRequest,
					cause: "withdrawn" | "model_not_found",
				) =>
					Effect.gen(function* () {
						const nowMs = yield* Clock.currentTimeMillis;
						const reply = yield* ask(RebindReply, "inference.model.rebind", {
							current: pinFor(req, nowMs),
							cause,
							requestId: yield* mintUuidv7,
						});
						if (reply.kind === "suspended") {
							return yield* new InferenceSuspend({
								reason: "auth_required",
								message: reply.detail,
								profileId,
								retryOwner: "owner",
							});
						}
						reboundModel = reply.pin.model;
						sessionPrefixEpoch = Math.max(sessionPrefixEpoch ?? 0, reply.pin.prefixEpoch);
						dropSessionReasoning = true;
						return reply.pin;
					});

				const applySessionState = (req: InferenceRequest): InferenceRequest => {
					const activeModel = reboundModel ?? req.model;
					const learned = learnedByModel.get(activeModel);
					const nextEpoch =
						sessionPrefixEpoch !== undefined
							? Math.max(req.prefixEpoch ?? 0, sessionPrefixEpoch)
							: req.prefixEpoch;
					const shouldDropReasoning =
						dropSessionReasoning ||
						(sessionPrefixEpoch !== undefined &&
							req.prefixEpoch !== undefined &&
							sessionPrefixEpoch > req.prefixEpoch);
					return {
						...req,
						model: activeModel,
						...(nextEpoch !== undefined ? { prefixEpoch: nextEpoch } : {}),
						...(shouldDropReasoning ? { messages: stripEncryptedReasoning(req.messages) } : {}),
						...(learned ? { capabilities: { ...req.capabilities, ...learned } } : {}),
					};
				};

				const purpose = request.purpose ?? "turn";
				const audience = options.audience ? yield* options.audience : { foreground: false };

				const acquireFor = (
					req: InferenceRequest,
					allowRebind: boolean,
					allowHoldWait: boolean,
				): Effect.Effect<
					{
						readonly admissionId: string;
						readonly granted: Extract<
							(typeof PlanLeaseReply)["Type"],
							{ readonly planLeaseId: string }
						>;
						readonly req: InferenceRequest;
					},
					InferenceProviderError
				> =>
					Effect.gen(function* () {
						const admissionId = yield* mintUuidv7;
						const granted = yield* ask(PlanLeaseReply, "inference.acquire", {
							requestId: admissionId,
							foreground: audience.foreground,
							...("speed" in audience ? { speed: audience.speed } : {}),
							threadId: options.threadId,
							profileId,
							runId: (req.sessionId ?? req.requestId).slice(0, 128),
							leaseClass:
								purpose === "compaction" || purpose === "utility"
									? purpose
									: (options.leaseClass ?? "interactive"),
							agentKind: (options.agentKind ?? "thread").slice(0, 80),
							purpose,
							trigger: purpose,
							model: req.model.slice(0, 128),
						});
						if (
							"denied" in granted &&
							(granted.detail === "model_unavailable" || granted.detail === "effort_unavailable")
						) {
							if (allowRebind && granted.detail === "model_unavailable") {
								const pin = yield* requestModelRebind(req, "model_not_found");
								const reboundReq: InferenceRequest = {
									...req,
									model: pin.model,
									prefixEpoch: pin.prefixEpoch,
									messages: stripEncryptedReasoning(req.messages),
								};
								return yield* acquireFor(reboundReq, false, allowHoldWait);
							}
							return yield* new InferenceFailure({
								code: "model_not_found",
								message: granted.detail,
								...(sessionPrefixEpoch !== undefined ? { prefixEpoch: sessionPrefixEpoch } : {}),
								fatal: false,
								retryOwner: "none",
							});
						}
						if ("denied" in granted) {
							if (allowHoldWait && granted.detail !== "signed_out") {
								const holdRes = yield* waitForHold({
									reason: granted.denied,
									...(granted.detail === "background_consent"
										? { detail: "background_consent" as const }
										: {}),
								});
								if (!holdRes.held) {
									return yield* acquireFor(req, allowRebind, false);
								}
							}
							const nowMs = yield* Clock.currentTimeMillis;
							const parkShort =
								granted.denied !== "auth_required" || granted.detail === "background_consent";
							return yield* new InferenceSuspend({
								reason:
									granted.denied === "budget"
										? "budget_paused"
										: granted.denied === "usage_limit"
											? "plan_limited"
											: "auth_required",
								...(parkShort ? { retryAtMs: nowMs + 5_000 } : {}),
								message: granted.detail,
								profileId,
								...(sessionPrefixEpoch !== undefined ? { prefixEpoch: sessionPrefixEpoch } : {}),
								retryOwner: "governor",
							});
						}
						return { admissionId, granted, req };
					});

				const strippedParams = new Set<string>();
				let refreshedAuth = false;
				let reboundAttempted = false;
				let reasoningEpochAttempted = false;
				const learnedKeys = new Set<string>();

				const runAttempt = (
					baseReq: InferenceRequest,
				): Stream.Stream<InferenceStreamEvent, InferenceProviderError> =>
					Stream.unwrap(
						Effect.gen(function* () {
							const {
								admissionId,
								granted,
								req: acquiredReq,
							} = yield* acquireFor(applySessionState(baseReq), !reboundAttempted, true);
							const planLeaseId = granted.planLeaseId;
							const streamRequestId = yield* mintUuidv7;
							let outcome: "settled" | "failed" = "failed";
							let served: NonNullable<RunRecord["served"]> | undefined;

							const release = (began: boolean) =>
								Effect.gen(function* () {
									if (began)
										yield* ask(Schema.Unknown, "inference.stream.finish", {
											profileId,
											requestId: streamRequestId,
										}).pipe(Effect.ignore);
									yield* ask(Schema.Unknown, "inference.release", {
										requestId: yield* mintUuidv7,
										planLeaseId,
										outcome,
										...(granted.serviceTier
											? {
													fast: {
														requestId: admissionId,
														served: began ? (served ?? "unconfirmed") : "unsent",
													},
												}
											: {}),
									}).pipe(Effect.ignore);
								});

							const begun = yield* ask(StreamBeginReply, "inference.stream.begin", {
								profileId,
								requestId: streamRequestId,
								planLeaseId,
							}).pipe(Effect.onError(() => release(false)));

							if (!begun.active) {
								yield* release(false);
								return yield* new InferenceSuspend({
									reason: "auth_required",
									message: "The inference profile was signed out on this host.",
									profileId,
									retryOwner: "owner",
								});
							}

							const modelName = granted.model ?? acquiredReq.model;
							const learnedCaps = learnedByModel.get(modelName);
							const baseLayout = acquiredReq.layoutPayload;
							const attemptReq: InferenceRequest = {
								...acquiredReq,
								model: modelName,
								...(granted.effort ? { reasoningEffort: granted.effort } : {}),
								...(granted.serviceTier ? { serviceTier: granted.serviceTier } : {}),
								...(learnedCaps
									? { capabilities: { ...acquiredReq.capabilities, ...learnedCaps } }
									: {}),
								...(strippedParams.size > 0
									? {
											layoutPayload: (payload) => {
												let current = baseLayout ? baseLayout(payload) : payload;
												for (const p of strippedParams) {
													current = stripParamFromPayload(current, p);
												}
												return current;
											},
										}
									: {}),
							};

							const report = (error: InferenceProviderError) => {
								if (error._tag !== "InferenceSuspend") return Effect.void;
								const retryPolicy = splitRetryPolicyFor(error);
								if (error.reason === "plan_limited" || error.reason === "rate_limited") {
									return Effect.gen(function* () {
										const nowMs = yield* Clock.currentTimeMillis;
										const rawRetryAfter =
											error.retryAtMs !== undefined
												? Math.max(0, Math.round(error.retryAtMs - nowMs))
												: undefined;
										const retryAfterMs =
											rawRetryAfter !== undefined
												? Math.min(rawRetryAfter, retryPolicy.maxRetryAfterMs)
												: undefined;
										yield* ask(Schema.Unknown, "inference.limitExceeded", {
											requestId: yield* mintUuidv7,
											profileId,
											model: attemptReq.model.slice(0, 128),
											code:
												error.reason === "rate_limited"
													? "rate_limited"
													: error.message.includes("workplace")
														? "subscription_sharing_workplace_individual_usage_limit_exceeded"
														: "subscription_sharing_usage_limit_exceeded",
											...(error.reason === "plan_limited" && error.retryAtMs !== undefined
												? { resetAt: Math.max(0, Math.round(error.retryAtMs)) }
												: {}),
											...(error.reason === "rate_limited" && retryAfterMs !== undefined
												? { retryAfterMs }
												: {}),
											...(granted.attemptGeneration !== undefined
												? { attemptGeneration: granted.attemptGeneration }
												: {}),
										});
									}).pipe(Effect.ignore);
								}
								if (error.reason === "unavailable") {
									return Effect.gen(function* () {
										const nowMs = yield* Clock.currentTimeMillis;
										const retryAfterMs =
											error.retryAtMs !== undefined
												? Math.min(
														Math.max(0, Math.round(error.retryAtMs - nowMs)),
														retryPolicy.maxRetryAfterMs,
													)
												: undefined;
										yield* ask(Schema.Unknown, "inference.unavailable", {
											requestId: yield* mintUuidv7,
											profileId,
											code: "transient",
											...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
											...(granted.attemptGeneration !== undefined
												? { attemptGeneration: granted.attemptGeneration }
												: {}),
										});
									}).pipe(Effect.ignore);
								}
								return Effect.void;
							};

							let emittedVisiblePartial = false;
							const handleRecoverable = (
								error: InferenceProviderError,
							): Stream.Stream<InferenceStreamEvent, InferenceProviderError> =>
								Stream.unwrap(
									Effect.gen(function* () {
										if (emittedVisiblePartial) {
											yield* report(error);
											return Stream.fail(error);
										}

										if (error._tag === "InferenceSuspend" && error.reason === "auth_required") {
											const priorGrant = getLastGrant();
											if (!refreshedAuth && priorGrant) {
												refreshedAuth = true;
												const priorTokenId = validTokenId(priorGrant);
												const refreshResult = yield* ask(
													UnauthorizedReply,
													"credential.unauthorized",
													{
														profileId,
														tokenId: priorTokenId,
														requestId: yield* mintUuidv7,
													},
												).pipe(Effect.result);
												if (
													refreshResult._tag === "Success" &&
													(refreshResult.success.refreshed ||
														refreshResult.success.tokenId !== priorTokenId)
												) {
													return runAttempt(baseReq);
												}
											}
											yield* report(error);
											return Stream.fail(error);
										}

										if (
											error._tag === "InferenceRetryDeferred" &&
											error.reason === "capability_rejected"
										) {
											const ttl12h =
												error.rejectedCapability === "promptCacheOptionsTtl12h" ||
												error.rejectedCapability === "promptCacheNestedTtl12h" ||
												attemptReq.promptCacheTtl === "12h";
											const capability =
												error.rejectedCapability ??
												mapRejectedParamToCapability(error.rejectedParam, ttl12h);
											const param =
												error.rejectedParam ??
												(capability ? CAPABILITY_TO_PARAM[capability] : undefined);
											const dedupKey = `${capability ?? ""}:${param ?? ""}`;
											if (
												(capability || param) &&
												!learnedKeys.has(dedupKey) &&
												learnedKeys.size < 6
											) {
												learnedKeys.add(dedupKey);
												if (param) {
													yield* ask(Schema.Unknown, "capability.learned", {
														profileId,
														model: attemptReq.model.slice(0, 128),
														param,
														...(capability === "customGrammarTools" ? { customTool: true } : {}),
														...(capability ? { capability } : {}),
														...(ttl12h ? { ttl12h: true } : {}),
														requestId: yield* mintUuidv7,
													}).pipe(Effect.ignore);
													strippedParams.add(param);
												}
												if (capability) {
													const existing = learnedByModel.get(attemptReq.model) ?? {};
													learnedByModel.set(attemptReq.model, {
														...existing,
														[capability]: "no",
													});
												}
												return runAttempt(baseReq);
											}
											return Stream.fail(error);
										}

										if (
											error._tag === "InferenceRetryDeferred" &&
											error.reason === "reasoning_rejected" &&
											!reasoningEpochAttempted
										) {
											reasoningEpochAttempted = true;
											const nowMs = yield* Clock.currentTimeMillis;
											const nextPin = yield* ask(PinReply, "inference.reasoning.epoch", {
												current: pinFor(attemptReq, nowMs),
												requestId: yield* mintUuidv7,
											}).pipe(Effect.option);
											if (nextPin._tag === "Some") {
												sessionPrefixEpoch = Math.max(
													sessionPrefixEpoch ?? 0,
													nextPin.value.prefixEpoch,
												);
											} else {
												sessionPrefixEpoch =
													(attemptReq.prefixEpoch ?? sessionPrefixEpoch ?? 1) + 1;
											}
											dropSessionReasoning = true;
											return runAttempt(baseReq);
										}

										if (
											error._tag === "InferenceFailure" &&
											error.code === "model_not_found" &&
											!reboundAttempted
										) {
											reboundAttempted = true;
											yield* requestModelRebind(attemptReq, "model_not_found");
											return runAttempt(baseReq);
										}

										yield* report(error);
										const enrichedError: InferenceProviderError =
											sessionPrefixEpoch !== undefined &&
											(error._tag === "InferenceSuspend" ||
												error._tag === "InferenceRetryDeferred" ||
												error._tag === "InferenceFailure")
												? error._tag === "InferenceSuspend"
													? new InferenceSuspend({ ...error, prefixEpoch: sessionPrefixEpoch })
													: error._tag === "InferenceRetryDeferred"
														? new InferenceRetryDeferred({
																...error,
																prefixEpoch: sessionPrefixEpoch,
																...(reboundModel ? { reboundModel } : {}),
															})
														: new InferenceFailure({ ...error, prefixEpoch: sessionPrefixEpoch })
												: error;
										return Stream.fail(enrichedError);
									}),
								);

							const streamed = inner.stream(attemptReq).pipe(
								Stream.map((event): InferenceStreamEvent => {
									if (
										event._tag === "TextDelta" ||
										event._tag === "ReasoningDelta" ||
										event._tag === "ToolCallStart" ||
										event._tag === "ToolCallArgumentsDelta" ||
										event._tag === "ToolCallDone"
									) {
										emittedVisiblePartial = true;
									}
									if (event._tag !== "ResponseCompleted") return event;
									outcome = "settled";
									const enrichedResponse = {
										...event.response,
										...(granted.run
											? {
													run: {
														...granted.run,
														served: granted.serviceTier
															? servedSpeed(event.response.serviceTier)
															: ("standard" as const),
													},
												}
											: {}),
										...(sessionPrefixEpoch !== undefined
											? { prefixEpoch: sessionPrefixEpoch }
											: {}),
										...(reboundModel && reboundModel !== request.model
											? { reboundFrom: request.model }
											: {}),
									};
									if (granted.run) {
										served = enrichedResponse.run?.served;
									}
									return { ...event, response: enrichedResponse };
								}),
							);

							const fenced = options.fences
								? streamed.pipe(Stream.interruptWhen(options.fences.watch(profileId)))
								: streamed;

							return fenced.pipe(
								Stream.onExit(() => release(true)),
								Stream.catch(handleRecoverable),
							);
						}),
					);

				return runAttempt(request);
			}),
		);

	return {
		provider: inner.provider,
		stream,
		complete: (request) => collectCompleteFromStream(stream(request)),
		waitForHold,
	};
}
