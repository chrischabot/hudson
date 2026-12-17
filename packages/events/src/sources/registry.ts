import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createPubsubSource, createSnsSource, pubsub, sns } from "./cloud.ts";
import { EventIngressError } from "./core.ts";
import { authenticateSource, prepareDelivery } from "./delivery.ts";
import { email } from "./email.ts";
import { eventbridge, genericHmac, graph, mcpEvents, stdwebhooks, token } from "./generic.ts";
import { github } from "./github.ts";
import { localSources } from "./local.ts";
import { otlp } from "./otlp.ts";
import { linear, sentry, stripe } from "./saas.ts";
import {
	EventIngressRegistry,
	type EventIngressRegistryOptions,
	type EventIngressRegistryService,
	type IntakeHttpDisposition,
	type SourceModule,
	type VerifiedSource,
} from "./types.ts";

function classifyIngressFailure(error: unknown, signal?: AbortSignal): EventIngressError {
	if (error instanceof EventIngressError) return error;
	if (signal?.aborted) {
		return new EventIngressError({
			code: "aborted",
			status: 499,
			message: "Request aborted",
		});
	}
	const message = error instanceof Error ? error.message : String(error);
	if (message.includes("unavailable") || message.includes("key document")) {
		return new EventIngressError({
			code: "provider_document_unavailable",
			status: 503,
			message: "Provider key document unavailable",
		});
	}
	return new EventIngressError({
		code: "transient_failure",
		status: 503,
		message: "Service temporarily unavailable",
	});
}

const DEFAULT_PROVIDER_MAX_BODY_BYTES = 1_048_576;

const GITHUB_DEFAULT_MAX_BODY_BYTES = 26_214_400;

const OTLP_DEFAULT_MAX_BODY_BYTES = 4_194_304;

export function defaultMaxBodyBytesForProvider(provider: string): number {
	if (provider === "github") return GITHUB_DEFAULT_MAX_BODY_BYTES;
	if (provider === "otlp") return OTLP_DEFAULT_MAX_BODY_BYTES;
	return DEFAULT_PROVIDER_MAX_BODY_BYTES;
}

function resolveRequestMaxBodyBytes(
	provider: string,
	explicitLimit: number | undefined,
	credentials: readonly VerifiedSource[],
): number {
	if (explicitLimit !== undefined && Number.isSafeInteger(explicitLimit) && explicitLimit >= 0) {
		return explicitLimit;
	}
	let configuredMax: number | undefined;
	for (const credential of credentials) {
		const raw = credential.config?.max_body;
		if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
			configuredMax = configuredMax === undefined ? raw : Math.max(configuredMax, raw);
		}
	}
	return configuredMax ?? defaultMaxBodyBytesForProvider(provider);
}

export function makeEventIngressRegistry(
	options: EventIngressRegistryOptions = {},
): EventIngressRegistryService {
	const pubsubMod = options.fetcher ? createPubsubSource(options.fetcher) : pubsub;
	const snsMod = options.fetcher ? createSnsSource(options.fetcher) : sns;
	const registered: SourceModule[] = [
		pubsubMod,
		snsMod,
		otlp,
		github,
		stripe,
		linear,
		sentry,
		graph,
		eventbridge,
		mcpEvents,
		stdwebhooks,
		genericHmac,
		token,
		email,
		...(options.includeLocal !== false ? Object.values(localSources) : []),
		...(options.extraModules ?? []),
	];
	const byProvider = new Map<string, SourceModule>();
	for (const mod of registered) {
		byProvider.set(mod.provider, mod);
	}

	const getModule = (provider: string): Effect.Effect<SourceModule, EventIngressError> => {
		const mod = byProvider.get(provider);
		if (!mod) {
			return Effect.fail(
				new EventIngressError({
					code: "unsupported_provider",
					status: 404,
					message: `unsupported hook provider: ${provider}`,
				}),
			);
		}
		return Effect.succeed(mod);
	};

	const authenticate: EventIngressRegistryService["authenticate"] = (params) =>
		getModule(params.provider).pipe(
			Effect.flatMap((mod) =>
				Effect.tryPromise({
					try: (abortSignal) => {
						const signal = params.signal
							? AbortSignal.any([params.signal, abortSignal])
							: abortSignal;
						return authenticateSource(mod, params.request, params.credentials, signal);
					},
					catch: (error) => classifyIngressFailure(error, params.signal),
				}),
			),
		);

	const prepare: EventIngressRegistryService["prepare"] = (params) =>
		getModule(params.provider).pipe(
			Effect.flatMap((mod) =>
				Effect.tryPromise({
					try: (abortSignal) => {
						const signal = params.signal
							? AbortSignal.any([params.signal, abortSignal])
							: abortSignal;
						return prepareDelivery(mod, params.request, params.credential, params.context, signal);
					},
					catch: (error) => classifyIngressFailure(error, params.signal),
				}),
			),
		);

	const handleRequest: EventIngressRegistryService["handleRequest"] = (params) =>
		Effect.gen(function* () {
			const mod = yield* getModule(params.provider);
			const maxBody = resolveRequestMaxBodyBytes(
				mod.provider,
				params.maxBodyBytes,
				params.credentials,
			);
			if (params.request.body.byteLength > maxBody) {
				return {
					kind: "payload_too_large",
					status: 413,
					message: "Request body exceeds maximum size",
				} as const;
			}
			const auth = yield* authenticate({
				provider: params.provider,
				request: params.request,
				credentials: params.credentials,
				...(params.signal !== undefined ? { signal: params.signal } : {}),
			});
			if (auth.kind === "handshake") {
				return { kind: "handshake", response: auth.response } as const;
			}
			if (auth.kind === "expired") {
				return { kind: "unauthorized", status: 401, reason: "expired" } as const;
			}
			if (auth.kind === "unauthorized") {
				return { kind: "unauthorized", status: 401, reason: "invalid" } as const;
			}
			if (params.isDuplicate) {
				const identity = yield* Effect.tryPromise({
					try: (abortSignal) => {
						const signal = params.signal
							? AbortSignal.any([params.signal, abortSignal])
							: abortSignal;
						return Promise.resolve(mod.identity(params.request, auth.credential, signal));
					},
					catch: (error) => classifyIngressFailure(error, params.signal),
				});
				if (identity !== null && (yield* params.isDuplicate(identity))) {
					return {
						kind: "duplicate",
						status: mod.successStatus,
						deliveryId: identity.deliveryId,
					} as const;
				}
			}
			const delivery = yield* prepare({
				provider: params.provider,
				request: params.request,
				credential: auth.credential,
				context: params.context,
				...(params.signal !== undefined ? { signal: params.signal } : {}),
			});
			return { kind: "accepted", status: delivery.successStatus, delivery } as const;
		}).pipe(
			Effect.catch((error: EventIngressError): Effect.Effect<IntakeHttpDisposition> => {
				if (error.code === "unsupported_provider") {
					return Effect.succeed({
						kind: "unsupported_provider",
						status: 404,
						message: "Unsupported event provider",
					});
				}
				if (error.code === "payload_too_large") {
					return Effect.succeed({
						kind: "payload_too_large",
						status: 413,
						message: "Payload too large",
					});
				}
				if (error.code === "malformed_request") {
					return Effect.succeed({
						kind: "malformed",
						status: 400,
						message: "Bad request",
					});
				}
				if (error.code === "unauthorized" || error.code === "expired_credential") {
					return Effect.succeed({
						kind: "unauthorized",
						status: 401,
						reason: error.code === "expired_credential" ? "expired" : "invalid",
					});
				}
				return Effect.succeed({
					kind: "transient_failure",
					status: 503,
					message: "Service temporarily unavailable",
				});
			}),
		);

	return {
		listProviders: () => [...byProvider.keys()],
		getModule,
		authenticate,
		prepare,
		handleRequest,
	};
}

export const EventIngressRegistryLive: Layer.Layer<EventIngressRegistry> = Layer.succeed(
	EventIngressRegistry,
	makeEventIngressRegistry(),
);
