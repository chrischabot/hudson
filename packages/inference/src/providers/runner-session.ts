import { base64UrlDecode, p256Verify } from "@hudson/protocol/crypto";
import { ThinkingLevelSchema } from "@hudson/protocol/harness-models";
import type { InferenceProfileId } from "@hudson/protocol/ids";
import {
	type ReplySpeed,
	type RunRecord,
	RunRecordSchema,
	servedSpeed,
} from "@hudson/protocol/model-roles";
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
} from "../types.ts";
import type { ResponsesWebSocketTransport } from "../websocket.ts";
import { collectCompleteFromStream } from "./common.ts";
import { createResponsesProvider } from "./openai-provider.ts";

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

const isLinkLoss = Schema.is(
	Schema.Struct({
		data: Schema.Struct({
			code: Schema.Literals(["disconnected", "write_failed", "daemon_unavailable", "closed"]),
		}),
	}),
);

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
		const retryAtMs = (yield* Clock.currentTimeMillis) + 1_000;
		const response = yield* daemon
			.call("credential.token", {
				profileId,
				threadId: options.threadId,
				challenge,
			})
			.pipe(
				Effect.mapError((error) =>
					isLinkLoss(error)
						? new CredentialError({
								code: "transient",
								message: "The daemon went away before it answered.",
								retryAtMs,
							})
						: invalid(),
				),
			);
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
	return withPlanLease(
		options,
		createResponsesProvider(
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
				getGrant: () => readRunnerSubscriptionGrant(options),
			},
			true,
		),
	);
}

const PlanLeaseReply = Schema.Union([
	Schema.Struct({
		planLeaseId: Schema.String,
		expiresAt: Schema.Number,
		model: Schema.optionalKey(Schema.NonEmptyString),
		effort: Schema.optionalKey(ThinkingLevelSchema),
		serviceTier: Schema.optionalKey(Schema.Literal("fast")),
		run: Schema.optionalKey(RunRecordSchema),
	}),
	Schema.Struct({
		denied: Schema.Literals(["auth_required", "usage_limit", "budget"]),
		detail: Schema.String,
	}),
]);

const StreamBeginReply = Schema.Struct({ active: Schema.Boolean });

function withPlanLease(
	options: RunnerInferenceSession,
	inner: InferenceProviderService,
): InferenceProviderService {
	const lost = (message: string) =>
		new InferenceRetryDeferred({
			reason: "stream_lost",
			retryAfterMs: 1_000,
			message,
			partialDiscarded: false,
			retryOwner: "runner",
		});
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
				const purpose = request.purpose ?? "turn";
				const admissionId = yield* mintUuidv7;
				const audience = options.audience ? yield* options.audience : { foreground: false };
				const granted = yield* ask(PlanLeaseReply, "inference.acquire", {
					requestId: admissionId,
					foreground: audience.foreground,
					...("speed" in audience ? { speed: audience.speed } : {}),
					threadId: options.threadId,
					profileId,
					runId: (request.sessionId ?? request.requestId).slice(0, 128),
					leaseClass:
						purpose === "compaction" || purpose === "utility"
							? purpose
							: (options.leaseClass ?? "interactive"),
					agentKind: (options.agentKind ?? "thread").slice(0, 80),
					purpose,
					trigger: purpose,
					model: request.model.slice(0, 128),
				});
				if (
					"denied" in granted &&
					(granted.detail === "model_unavailable" || granted.detail === "effort_unavailable")
				)
					return yield* new InferenceFailure({
						code: "model_not_found",
						message: granted.detail,
						fatal: false,
						retryOwner: "none",
					});
				if ("denied" in granted)
					return yield* new InferenceSuspend({
						reason:
							granted.denied === "budget"
								? "budget_paused"
								: granted.denied === "usage_limit"
									? "plan_limited"
									: "auth_required",
						message: granted.detail,
						profileId,
						retryOwner: "governor",
					});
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
				const report = (error: InferenceProviderError) =>
					error._tag !== "InferenceSuspend"
						? Effect.void
						: error.reason === "plan_limited"
							? Effect.flatMap(mintUuidv7, (requestId) =>
									ask(Schema.Unknown, "inference.limitExceeded", {
										requestId,
										profileId,
										model: request.model.slice(0, 128),
										code: error.message.includes("workplace")
											? "subscription_sharing_workplace_individual_usage_limit_exceeded"
											: "subscription_sharing_usage_limit_exceeded",
										...(error.retryAtMs !== undefined ? { resetAt: error.retryAtMs } : {}),
									}),
								).pipe(Effect.ignore)
							: error.reason === "unavailable"
								? Effect.flatMap(mintUuidv7, (requestId) =>
										ask(Schema.Unknown, "inference.unavailable", {
											requestId,
											profileId,
											code: "transient",
										}),
									).pipe(Effect.ignore)
								: Effect.void;
				const streamed = inner
					.stream({
						...request,
						...(granted.model ? { model: granted.model } : {}),
						...(granted.effort ? { reasoningEffort: granted.effort } : {}),
						...(granted.serviceTier ? { serviceTier: granted.serviceTier } : {}),
					})
					.pipe(
						Stream.map((event): InferenceStreamEvent => {
							if (event._tag !== "ResponseCompleted") return event;
							outcome = "settled";
							if (!granted.run) return event;
							served = granted.serviceTier ? servedSpeed(event.response.serviceTier) : "standard";
							return { ...event, response: { ...event.response, run: { ...granted.run, served } } };
						}),
						Stream.tapError(report),
					);
				return (
					options.fences
						? streamed.pipe(Stream.interruptWhen(options.fences.watch(profileId)))
						: streamed
				).pipe(Stream.onExit(() => release(true)));
			}),
		);
	return {
		provider: inner.provider,
		stream,
		complete: (request) => collectCompleteFromStream(stream(request)),
	};
}
