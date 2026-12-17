import {
	ingressRequest,
	metaChallenge,
	verifyMetaRequest,
	verifySlackRequest,
} from "@hudson/events/sources";
import { canonicalBytes } from "@hudson/protocol/canonical";
import { derivedKey, toOwnedBytes } from "@hudson/protocol/crypto";
import { openObject, sealObject } from "@hudson/protocol/hpke";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type {
	CarrierFailure,
	CarrierHandshakeResponse,
	CarrierOperation,
	CarrierResult,
} from "./algebra.ts";
import { ChannelError, type ChannelPlatform } from "./profiles.ts";
import { type ChannelStorageService, fallbackReservationKey } from "./storage.ts";

const FALLBACK_PLATFORMS = ["slack", "whatsapp"] as const;
const FallbackPlatformSchema = Schema.Literals(FALLBACK_PLATFORMS);
type FallbackPlatform = Schema.Schema.Type<typeof FallbackPlatformSchema>;

interface WorkerdAdapterProfile {
	readonly platform: ChannelPlatform;
	readonly edgeEligible: boolean;
	readonly rawFallbackSupported: boolean;
	readonly reason?: string;
}

const WORKERD_ADAPTER_PROFILES: Readonly<Record<ChannelPlatform, WorkerdAdapterProfile>> = {
	telegram: { platform: "telegram", edgeEligible: true, rawFallbackSupported: false },
	slack: { platform: "slack", edgeEligible: true, rawFallbackSupported: true },
	discord: { platform: "discord", edgeEligible: true, rawFallbackSupported: false },
	whatsapp: { platform: "whatsapp", edgeEligible: true, rawFallbackSupported: true },
	imessage: {
		platform: "imessage",
		edgeEligible: true,
		rawFallbackSupported: false,
		reason: "Hosted Linq runs on edge; local Mac Messages requires enrolled listener",
	},
	github: { platform: "github", edgeEligible: true, rawFallbackSupported: false },
};

export function isWorkerdGatewayEligible(platform: ChannelPlatform): boolean {
	return WORKERD_ADAPTER_PROFILES[platform].edgeEligible;
}

interface FallbackRawRequest {
	readonly receivedAt: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly contentType: string;
	readonly body: string;
}

type FallbackWebhookOutcome =
	| { readonly kind: "handshake"; readonly response: CarrierHandshakeResponse }
	| { readonly kind: "accepted"; readonly receipt: string; readonly generation: number }
	| { readonly kind: "rejected"; readonly status: number; readonly reason: string };

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function fallbackAad(accountId: string, bindingId: string, generation: number, receipt: string) {
	return canonicalBytes({
		kind: "channel_raw",
		account: accountId,
		binding: bindingId,
		generation,
		receipt,
	});
}

export interface ChannelFallbackService {
	readonly acceptRawWebhook: (params: {
		readonly bindingId: string;
		readonly platform: FallbackPlatform;
		readonly method: "GET" | "POST";
		readonly url: string;
		readonly headers: Readonly<Record<string, string>>;
		readonly body: Uint8Array<ArrayBuffer>;
	}) => Effect.Effect<FallbackWebhookOutcome, ChannelError>;
	readonly openRawWebhook: (receipt: string) => Effect.Effect<
		{
			readonly bindingId: string;
			readonly generation: number;
			readonly platform: FallbackPlatform;
			readonly request: FallbackRawRequest;
		} | null,
		ChannelError
	>;
	readonly markRawForwarded: (receipt: string) => Effect.Effect<boolean, ChannelError>;
	readonly reserveAndPerform: (
		operation: CarrierOperation,
		executor: (operation: CarrierOperation) => Effect.Effect<CarrierResult, CarrierFailure>,
	) => Effect.Effect<CarrierResult, CarrierFailure | ChannelError>;
}

interface ChannelFallbackConfig {
	readonly accountId: string;
	readonly ingressKey: Uint8Array<ArrayBuffer> | CryptoKey;
}

export function makeChannelFallback(
	storage: ChannelStorageService,
	config: ChannelFallbackConfig,
): ChannelFallbackService {
	const headerGet = (
		headers: Readonly<Record<string, string>>,
		key: string,
	): string | undefined => {
		const lower = key.toLowerCase();
		for (const [k, v] of Object.entries(headers)) {
			if (k.toLowerCase() === lower) return v;
		}
		return undefined;
	};

	const resolveBindingCredentials = (binding: {
		readonly bindingId: string;
		readonly credentials: Readonly<Record<string, string>>;
		readonly credentialsSealed: Uint8Array<ArrayBuffer>;
	}): Effect.Effect<Readonly<Record<string, string>>, ChannelError> =>
		Effect.gen(function* () {
			if (binding.credentialsSealed.byteLength === 0) {
				return binding.credentials;
			}
			const plain = yield* openObject({
				key: config.ingressKey,
				aad: canonicalBytes([config.accountId, "binding-credentials", binding.bindingId]),
				sealed: binding.credentialsSealed,
			}).pipe(
				Effect.mapError(
					(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
				),
			);
			return yield* Effect.try({
				try: () => {
					const opened = JSON.parse(utf8Decoder.decode(plain)) as Readonly<Record<string, string>>;
					return { ...binding.credentials, ...opened };
				},
				catch: () =>
					new ChannelError({
						code: "crypto_failed",
						message: `Failed decoding sealed credentials for binding ${binding.bindingId}`,
					}),
			}).pipe(Effect.ensuring(Effect.sync(() => plain.fill(0))));
		});

	const acceptRawWebhook: ChannelFallbackService["acceptRawWebhook"] = (params) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const binding = yield* storage.read((state) =>
				Effect.succeed(state.bindings.get(params.bindingId)),
			);
			if (
				binding?.status !== "active" ||
				binding.platform !== params.platform ||
				binding.runtime !== "gateway"
			) {
				return { kind: "rejected", status: 404, reason: "binding_not_eligible" } as const;
			}
			if (
				headerGet(params.headers, "x-slack-socket-token") !== undefined ||
				headerGet(params.headers, "x-discord-gateway-token") !== undefined
			) {
				return { kind: "rejected", status: 403, reason: "listener_header_on_webhook" } as const;
			}

			const resolvedCredentials = yield* resolveBindingCredentials(binding);

			const req = ingressRequest(
				new Request(params.url, { method: params.method, headers: params.headers }),
				params.body,
				now,
			);

			if (params.method === "GET" && params.platform === "whatsapp") {
				const expected = resolvedCredentials.verifyToken ?? "";
				const res = metaChallenge(req, toOwnedBytes(utf8Encoder.encode(expected)));
				const challenge = req.url.searchParams.get("hub.challenge");
				if (!res?.ok || challenge === null) {
					return { kind: "rejected", status: 403, reason: "meta_challenge_failed" } as const;
				}
				const handshakeKey = derivedKey(params.bindingId, "meta.challenge", challenge);
				yield* storage.transact((state) =>
					Effect.sync(() => {
						state.metaHandshakes.add(handshakeKey);
					}),
				);
				return {
					kind: "handshake",
					response: {
						status: 200,
						headers: { "content-type": "text/plain; charset=utf-8" },
						body: challenge,
					},
				} as const;
			}

			if (params.method !== "POST") {
				return { kind: "rejected", status: 405, reason: "method_not_allowed" } as const;
			}

			const secret =
				params.platform === "slack"
					? resolvedCredentials.signingSecret
					: resolvedCredentials.appSecret;
			if (!secret) {
				return { kind: "rejected", status: 401, reason: "missing_secret" } as const;
			}
			const verified = yield* Effect.promise(() =>
				params.platform === "slack"
					? verifySlackRequest(
							req,
							toOwnedBytes(utf8Encoder.encode(secret)),
							new AbortController().signal,
						)
					: verifyMetaRequest(
							req,
							toOwnedBytes(utf8Encoder.encode(secret)),
							new AbortController().signal,
						),
			);
			if (!verified) {
				return { kind: "rejected", status: 401, reason: "invalid_signature" } as const;
			}

			let decodedBody: string;
			try {
				decodedBody = utf8Decoder.decode(params.body);
			} catch {
				return { kind: "rejected", status: 400, reason: "invalid_utf8" } as const;
			}

			const contentType = headerGet(params.headers, "content-type") ?? "";
			if (params.platform === "slack" && contentType.includes("application/json")) {
				let parsed: Record<string, unknown>;
				try {
					parsed = JSON.parse(decodedBody) as Record<string, unknown>;
				} catch {
					return { kind: "rejected", status: 400, reason: "invalid_json" } as const;
				}
				if (parsed.type === "url_verification") {
					if (typeof parsed.challenge !== "string") {
						return { kind: "rejected", status: 400, reason: "missing_challenge" } as const;
					}
					return {
						kind: "handshake",
						response: {
							status: 200,
							headers: { "content-type": "application/json" },
							body: JSON.stringify({ challenge: parsed.challenge }),
						},
					} as const;
				}
			}

			const keptHeaders: Record<string, string> = {};
			for (const name of [
				"x-slack-request-timestamp",
				"x-slack-signature",
				"x-hub-signature-256",
			]) {
				const value = headerGet(params.headers, name);
				if (value !== undefined) keptHeaders[name] = value;
			}

			const receipt = derivedKey(
				params.bindingId,
				String(binding.generation),
				contentType,
				params.body,
			);
			const plaintext = canonicalBytes({
				receivedAt: now,
				headers: keptHeaders,
				contentType,
				body: decodedBody,
			});
			const sealed = yield* sealObject({
				key: config.ingressKey,
				aad: fallbackAad(config.accountId, params.bindingId, binding.generation, receipt),
				plaintext,
			}).pipe(
				Effect.mapError(
					(error) =>
						new ChannelError({
							code: "crypto_failed",
							message: error.message,
							platform: params.platform,
						}),
				),
			);

			const accepted = yield* storage.transact((state) =>
				Effect.sync(() => {
					const active = state.bindings.get(params.bindingId);
					if (
						active?.status !== "active" ||
						active.runtime !== "gateway" ||
						active.generation !== binding.generation
					) {
						return false;
					}
					if (!state.fallbackRaw.has(receipt)) {
						state.fallbackRaw.set(receipt, {
							receipt,
							bindingId: params.bindingId,
							generation: binding.generation,
							platform: params.platform,
							sealedRequest: sealed,
							receivedAt: now,
							forwardedAt: null,
						});
					}
					return true;
				}),
			);

			if (!accepted) {
				return { kind: "rejected", status: 409, reason: "binding_generation_changed" } as const;
			}
			return { kind: "accepted", receipt, generation: binding.generation } as const;
		});

	const openRawWebhook: ChannelFallbackService["openRawWebhook"] = (receipt) =>
		Effect.gen(function* () {
			const record = yield* storage.read((state) => {
				const raw = state.fallbackRaw.get(receipt);
				if (!raw || raw.forwardedAt !== null) return Effect.succeed(null);
				const active = state.bindings.get(raw.bindingId);
				if (
					active?.status !== "active" ||
					active.runtime !== "gateway" ||
					active.generation !== raw.generation
				) {
					return Effect.succeed(null);
				}
				return Effect.succeed(raw);
			});
			if (!record) return null;
			const plain = yield* openObject({
				key: config.ingressKey,
				aad: fallbackAad(config.accountId, record.bindingId, record.generation, record.receipt),
				sealed: record.sealedRequest,
			}).pipe(
				Effect.mapError(
					(error) =>
						new ChannelError({
							code: "crypto_failed",
							message: error.message,
							platform: record.platform,
						}),
				),
			);
			const parsed = JSON.parse(utf8Decoder.decode(plain)) as FallbackRawRequest;
			return {
				bindingId: record.bindingId,
				generation: record.generation,
				platform: record.platform,
				request: parsed,
			};
		});

	const markRawForwarded: ChannelFallbackService["markRawForwarded"] = (receipt) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			return yield* storage.transact((state) =>
				Effect.sync(() => {
					const row = state.fallbackRaw.get(receipt);
					if (!row || row.forwardedAt !== null) return false;
					state.fallbackRaw.set(receipt, { ...row, forwardedAt: now });
					return true;
				}),
			);
		});

	const reserveAndPerform: ChannelFallbackService["reserveAndPerform"] = (operation, executor) =>
		Effect.gen(function* () {
			if (operation.kind === "openDM" || operation.kind === "history") {
				return yield* executor(operation);
			}
			const now = yield* Clock.currentTimeMillis;
			const key = fallbackReservationKey(
				operation.bindingId,
				operation.generation,
				operation.cause,
			);

			const existing = yield* storage.transact((state) =>
				Effect.sync(() => {
					const found = state.fallbackReservations.get(key);
					if (found) return found;
					state.fallbackReservations.set(key, {
						key,
						bindingId: operation.bindingId,
						generation: operation.generation,
						cause: operation.cause,
						operation,
						state: "reserved",
						result: null,
						createdAt: now,
						updatedAt: now,
					});
					return null;
				}),
			);

			if (existing?.state === "completed" && existing.result) {
				return existing.result;
			}

			const outcome = yield* Effect.result(executor(operation));
			const doneAt = yield* Clock.currentTimeMillis;
			if (outcome._tag === "Success") {
				yield* storage.transact((state) =>
					Effect.sync(() => {
						const row = state.fallbackReservations.get(key);
						if (row) {
							state.fallbackReservations.set(key, {
								...row,
								state: "completed",
								result: outcome.success,
								updatedAt: doneAt,
							});
						}
					}),
				);
				return outcome.success;
			}

			yield* storage.transact((state) =>
				Effect.sync(() => {
					const row = state.fallbackReservations.get(key);
					if (row) {
						state.fallbackReservations.set(key, {
							...row,
							state: "failed",
							updatedAt: doneAt,
						});
					}
				}),
			);
			return yield* Effect.fail(outcome.failure);
		});

	return {
		acceptRawWebhook,
		openRawWebhook,
		markRawForwarded,
		reserveAndPerform,
	};
}
