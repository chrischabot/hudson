import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { constantTimeEqual } from "@hudson/protocol/crypto";
import type { ModelProviderKind } from "@hudson/protocol/harness-models";
import type { InferenceProfileId } from "@hudson/protocol/ids";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import {
	type CapabilityName,
	CredentialError,
	InferenceFailure,
	InferenceProvider,
	type InferenceProviderError,
	type InferenceProviderService,
	type InferenceRequest,
	type InferenceResponse,
	InferenceRetryDeferred,
	type InferenceStreamEvent,
	InferenceSuspend,
	ReplayError,
	RUNNER_MIN_VALIDITY_MS,
	type RunnerBinding,
	type RunnerCredentials,
	type TokenGrant,
	type TokenRequest,
	type UsageMeasurement,
} from "./types.ts";

export const REPLAY_CASSETTE_VERSION = 1 as const;
export const REPLAY_RESTORE_SEAL_DOMAIN = "hudson/replay-restore-seal/v1";
export const REPLAY_CREDENTIAL_TTL_MS = 3_600_000;

export type ReplayMode = "strict" | "ordered";

export type SerializedReplayError =
	| {
			readonly _tag: "InferenceSuspend";
			readonly reason: InferenceSuspend["reason"];
			readonly retryAtMs?: number;
			readonly message: string;
			readonly profileId?: InferenceProfileId;
			readonly retryOwner: InferenceSuspend["retryOwner"];
	  }
	| {
			readonly _tag: "InferenceRetryDeferred";
			readonly reason: InferenceRetryDeferred["reason"];
			readonly retryAfterMs: number;
			readonly message: string;
			readonly rejectedParam?: string;
			readonly rejectedCapability?: CapabilityName;
			readonly partialDiscarded: boolean;
			readonly retryOwner: InferenceRetryDeferred["retryOwner"];
	  }
	| {
			readonly _tag: "InferenceFailure";
			readonly code: InferenceFailure["code"];
			readonly status?: number;
			readonly message: string;
			readonly fatal: boolean;
			readonly retryOwner: InferenceFailure["retryOwner"];
	  };

export type ReplayRecordedError =
	| InferenceSuspend
	| InferenceRetryDeferred
	| InferenceFailure
	| SerializedReplayError;

export interface ReplayCassetteTurn {
	readonly index: number;
	readonly expectedRequestCanonical?: string;
	readonly expectedRequestSha256: string;
	readonly events?: readonly InferenceStreamEvent[];
	readonly usage?: UsageMeasurement;
	readonly error?: SerializedReplayError;
}

export interface ReplayCassetteManifest {
	readonly version: 1;
	readonly mode: ReplayMode;
	readonly cassetteId: string;
	readonly provider?: ModelProviderKind;
	readonly world?: string;
	readonly manifestSha256: string;
	readonly restoreSeal?: string;
}

export interface ReplayCassette extends ReplayCassetteManifest {
	readonly turns: readonly ReplayCassetteTurn[];
}

export interface RunnerReplayObservation {
	readonly cassetteId: string;
	readonly manifestSha256: string;
	readonly mode: ReplayMode;
	readonly turnIndex: number;
	readonly requestId: string;
	readonly model: string;
	readonly provider: ModelProviderKind;
	readonly requestSha256: string;
	readonly responseSha256: string;
	readonly outcome: "completed" | "error";
	readonly observedAtMs: number;
	readonly liveFallback: false;
	readonly binding?: RunnerBinding;
}

export interface ReplayProviderOptions {
	readonly binding?: RunnerBinding;
	readonly onObservation?: (observation: RunnerReplayObservation) => Effect.Effect<void>;
}

export interface ReplayProviderHandle {
	readonly provider: InferenceProviderService;
	readonly cassetteId: string;
	readonly manifestSha256: string;
	readonly mode: ReplayMode;
	readonly consumedTurns: Effect.Effect<number>;
	readonly remainingTurns: Effect.Effect<number>;
	readonly observations: Effect.Effect<readonly RunnerReplayObservation[]>;
	readonly reset: Effect.Effect<void>;
}

export interface RecordCassetteTurnInput {
	readonly request?: InferenceRequest;
	readonly expectedRequestCanonical?: string;
	readonly expectedRequestSha256?: string;
	readonly events?: readonly InferenceStreamEvent[];
	readonly usage?: UsageMeasurement;
	readonly error?: ReplayRecordedError;
}

export interface RecordCassetteInput {
	readonly cassetteId: string;
	readonly mode?: ReplayMode;
	readonly provider?: ModelProviderKind;
	readonly world?: string;
	readonly includeRestoreSeal?: boolean;
	readonly turns: readonly RecordCassetteTurnInput[];
}

export interface ReplayCredentialsOptions {
	readonly generation?: number;
	readonly ttlMs?: number;
	readonly expiresAtMs?: number;
	readonly seed?: string;
	readonly shortGrant?: boolean;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;
const textEncoder = new TextEncoder();

function constantTimeStringEqual(left: string, right: string): boolean {
	return constantTimeEqual(textEncoder.encode(left), textEncoder.encode(right));
}

function stripUndefinedDeep(value: unknown): unknown {
	if (value === null || typeof value !== "object") {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map((item) => stripUndefinedDeep(item));
	}
	const result: Record<string, unknown> = {};
	for (const key of Object.keys(value)) {
		const entry = (value as Record<string, unknown>)[key];
		if (entry !== undefined) {
			result[key] = stripUndefinedDeep(entry);
		}
	}
	return result;
}

export function normalizeReplayRequest(request: InferenceRequest): Record<string, unknown> {
	const raw: Record<string, unknown> = {
		model: request.model,
		provider: request.provider,
		messages: request.messages,
	};
	if (request.instructions !== undefined) raw.instructions = request.instructions;
	if (request.tools !== undefined) raw.tools = request.tools;
	if (request.toolChoice !== undefined) raw.toolChoice = request.toolChoice;
	if (request.reasoningEffort !== undefined) raw.reasoningEffort = request.reasoningEffort;
	if (request.reasoningSummary !== undefined) raw.reasoningSummary = request.reasoningSummary;
	if (request.includeEncryptedReasoning !== undefined) {
		raw.includeEncryptedReasoning = request.includeEncryptedReasoning;
	}
	if (request.textVerbosity !== undefined) raw.textVerbosity = request.textVerbosity;
	if (request.textFormat !== undefined) raw.textFormat = request.textFormat;
	if (request.parallelToolCalls !== undefined) raw.parallelToolCalls = request.parallelToolCalls;
	if (request.maxOutputTokens !== undefined) raw.maxOutputTokens = request.maxOutputTokens;
	if (request.promptCacheKey !== undefined) raw.promptCacheKey = request.promptCacheKey;
	if (request.promptCacheTtl !== undefined) raw.promptCacheTtl = request.promptCacheTtl;
	if (request.serviceTier !== undefined) raw.serviceTier = request.serviceTier;
	if (request.previousResponseId !== undefined) raw.previousResponseId = request.previousResponseId;
	if (request.prefixEpoch !== undefined) raw.prefixEpoch = request.prefixEpoch;
	if (request.capabilities !== undefined) raw.capabilities = request.capabilities;
	if (request.purpose !== undefined) raw.purpose = request.purpose;
	return stripUndefinedDeep(raw) as Record<string, unknown>;
}

export function canonicalizeReplayRequest(request: InferenceRequest): {
	readonly canonical: string;
	readonly sha256: string;
} {
	const canonical = canonicalJson(normalizeReplayRequest(request));
	return {
		canonical,
		sha256: sha256Hex(canonical),
	};
}

function normalizeReplayUsage(usage: UsageMeasurement): UsageMeasurement {
	return {
		inputTokens: usage.inputTokens,
		outputTokens: usage.outputTokens,
		cachedTokens: usage.cachedTokens,
		reasoningTokens: usage.reasoningTokens,
		totalTokens: usage.totalTokens,
		estimatedPlanCredits: 0,
		...(usage.rateVersion !== undefined ? { rateVersion: usage.rateVersion } : {}),
		replay: true,
	};
}

function normalizeReplayEvents(
	events: readonly InferenceStreamEvent[],
): readonly InferenceStreamEvent[] {
	return events.map((event) => {
		if (event._tag !== "ResponseCompleted") {
			return event;
		}
		const usage = normalizeReplayUsage(event.usage);
		return {
			...event,
			usage,
			response: {
				...event.response,
				usage: normalizeReplayUsage(event.response.usage),
			},
		};
	});
}

function serializeRecordedError(error: ReplayRecordedError): SerializedReplayError {
	if (error._tag === "InferenceSuspend") {
		return {
			_tag: "InferenceSuspend",
			reason: error.reason,
			...(error.retryAtMs !== undefined ? { retryAtMs: error.retryAtMs } : {}),
			message: error.message,
			...(error.profileId !== undefined ? { profileId: error.profileId } : {}),
			retryOwner: error.retryOwner,
		};
	}
	if (error._tag === "InferenceRetryDeferred") {
		return {
			_tag: "InferenceRetryDeferred",
			reason: error.reason,
			retryAfterMs: error.retryAfterMs,
			message: error.message,
			...(error.rejectedParam !== undefined ? { rejectedParam: error.rejectedParam } : {}),
			...(error.rejectedCapability !== undefined
				? { rejectedCapability: error.rejectedCapability }
				: {}),
			partialDiscarded: error.partialDiscarded,
			retryOwner: error.retryOwner,
		};
	}
	return {
		_tag: "InferenceFailure",
		code: error.code,
		...(error.status !== undefined ? { status: error.status } : {}),
		message: error.message,
		fatal: error.fatal,
		retryOwner: error.retryOwner,
	};
}

function rehydrateRecordedError(
	error: SerializedReplayError,
): InferenceSuspend | InferenceRetryDeferred | InferenceFailure {
	if (error._tag === "InferenceSuspend") {
		return new InferenceSuspend({
			reason: error.reason,
			...(error.retryAtMs !== undefined ? { retryAtMs: error.retryAtMs } : {}),
			message: error.message,
			...(error.profileId !== undefined ? { profileId: error.profileId } : {}),
			retryOwner: error.retryOwner,
		});
	}
	if (error._tag === "InferenceRetryDeferred") {
		return new InferenceRetryDeferred({
			reason: error.reason,
			retryAfterMs: error.retryAfterMs,
			message: error.message,
			...(error.rejectedParam !== undefined ? { rejectedParam: error.rejectedParam } : {}),
			...(error.rejectedCapability !== undefined
				? { rejectedCapability: error.rejectedCapability }
				: {}),
			partialDiscarded: error.partialDiscarded,
			retryOwner: error.retryOwner,
		});
	}
	return new InferenceFailure({
		code: error.code,
		...(error.status !== undefined ? { status: error.status } : {}),
		message: error.message,
		fatal: error.fatal,
		retryOwner: error.retryOwner,
	});
}

export function computeCassetteManifestSha256(
	body: Omit<ReplayCassette, "manifestSha256" | "restoreSeal">,
): string {
	return sha256Hex(canonicalJson(stripUndefinedDeep(body)));
}

export function computeReplayRestoreSeal(manifest: {
	readonly version: 1;
	readonly mode: ReplayMode;
	readonly cassetteId: string;
	readonly manifestSha256: string;
}): string {
	const payload = canonicalJson({
		version: manifest.version,
		mode: manifest.mode,
		cassetteId: manifest.cassetteId,
		manifestSha256: manifest.manifestSha256,
	});
	return sha256Hex(`${REPLAY_RESTORE_SEAL_DOMAIN}\0${payload}`);
}

export function recordCassette(input: RecordCassetteInput): ReplayCassette {
	const mode: ReplayMode = input.mode ?? "strict";
	const turns: ReplayCassetteTurn[] = input.turns.map((turn, index) => {
		let expectedRequestCanonical = turn.expectedRequestCanonical;
		let expectedRequestSha256 = turn.expectedRequestSha256;
		if (turn.request !== undefined) {
			const normalized = canonicalizeReplayRequest(turn.request);
			expectedRequestCanonical = normalized.canonical;
			expectedRequestSha256 = normalized.sha256;
		} else if (expectedRequestCanonical !== undefined && expectedRequestSha256 === undefined) {
			expectedRequestSha256 = sha256Hex(expectedRequestCanonical);
		}
		const resolvedSha256 = expectedRequestSha256 ?? sha256Hex("");
		const normalizedEvents = turn.events ? normalizeReplayEvents(turn.events) : undefined;
		const completedEvent = normalizedEvents?.find(
			(event): event is Extract<InferenceStreamEvent, { readonly _tag: "ResponseCompleted" }> =>
				event._tag === "ResponseCompleted",
		);
		const normalizedUsage =
			turn.usage !== undefined
				? normalizeReplayUsage(turn.usage)
				: completedEvent !== undefined
					? normalizeReplayUsage(completedEvent.usage)
					: undefined;
		const serializedError =
			turn.error !== undefined ? serializeRecordedError(turn.error) : undefined;
		return {
			index,
			...(expectedRequestCanonical !== undefined ? { expectedRequestCanonical } : {}),
			expectedRequestSha256: resolvedSha256,
			...(normalizedEvents !== undefined ? { events: normalizedEvents } : {}),
			...(normalizedUsage !== undefined ? { usage: normalizedUsage } : {}),
			...(serializedError !== undefined ? { error: serializedError } : {}),
		};
	});

	const body: Omit<ReplayCassette, "manifestSha256" | "restoreSeal"> = {
		version: REPLAY_CASSETTE_VERSION,
		mode,
		cassetteId: input.cassetteId,
		...(input.provider !== undefined ? { provider: input.provider } : {}),
		...(input.world !== undefined ? { world: input.world } : {}),
		turns,
	};
	const manifestSha256 = computeCassetteManifestSha256(body);
	const restoreSeal = input.includeRestoreSeal
		? computeReplayRestoreSeal({
				version: REPLAY_CASSETTE_VERSION,
				mode,
				cassetteId: input.cassetteId,
				manifestSha256,
			})
		: undefined;

	return {
		...body,
		manifestSha256,
		...(restoreSeal !== undefined ? { restoreSeal } : {}),
	};
}

function validateTurnUsage(usage: UsageMeasurement, turnIndex: number): ReplayError | undefined {
	if (usage.replay !== true) {
		return new ReplayError({
			code: "manifest_invalid",
			message: `Replay turn ${turnIndex} usage must set replay=true`,
		});
	}
	if (usage.estimatedPlanCredits !== 0) {
		return new ReplayError({
			code: "manifest_invalid",
			message: `Replay turn ${turnIndex} usage must have estimatedPlanCredits=0`,
		});
	}
	return undefined;
}

export function verifyCassette(
	cassette: ReplayCassette,
): Effect.Effect<ReplayCassette, ReplayError> {
	return Effect.gen(function* () {
		if (cassette.version !== REPLAY_CASSETTE_VERSION) {
			return yield* new ReplayError({
				code: "manifest_invalid",
				message: `Unsupported replay cassette version: ${String(cassette.version)}`,
			});
		}
		if (cassette.mode !== "strict" && cassette.mode !== "ordered") {
			return yield* new ReplayError({
				code: "manifest_invalid",
				message: `Unsupported replay cassette mode: ${String(cassette.mode)}`,
			});
		}
		if (!cassette.cassetteId.trim()) {
			return yield* new ReplayError({
				code: "manifest_invalid",
				message: "Replay cassette requires a non-empty cassetteId",
			});
		}
		if (!Array.isArray(cassette.turns)) {
			return yield* new ReplayError({
				code: "manifest_invalid",
				message: "Replay cassette turns must be an array",
			});
		}
		if (!SHA256_HEX_RE.test(cassette.manifestSha256)) {
			return yield* new ReplayError({
				code: "manifest_invalid",
				message: "Replay cassette manifestSha256 must be a 64-character lowercase hex digest",
			});
		}

		for (let i = 0; i < cassette.turns.length; i++) {
			const turn = cassette.turns[i];
			if (!turn || turn.index !== i) {
				return yield* new ReplayError({
					code: "manifest_invalid",
					message: `Replay cassette turn ${i} has mismatched index`,
				});
			}
			if (cassette.mode === "strict") {
				if (!SHA256_HEX_RE.test(turn.expectedRequestSha256)) {
					return yield* new ReplayError({
						code: "manifest_invalid",
						message: `Strict replay turn ${i} requires a valid expectedRequestSha256`,
					});
				}
				if (turn.expectedRequestCanonical !== undefined) {
					const canonicalDigest = sha256Hex(turn.expectedRequestCanonical);
					if (!constantTimeStringEqual(canonicalDigest, turn.expectedRequestSha256)) {
						return yield* new ReplayError({
							code: "digest_mismatch",
							message: `Strict replay turn ${i} expectedRequestCanonical digest ${canonicalDigest} does not match expectedRequestSha256 ${turn.expectedRequestSha256}`,
						});
					}
				}
			}
			if (turn.events === undefined && turn.error === undefined) {
				return yield* new ReplayError({
					code: "manifest_invalid",
					message: `Replay turn ${i} must define events or error`,
				});
			}
			if (turn.usage !== undefined) {
				const usageErr = validateTurnUsage(turn.usage, i);
				if (usageErr) return yield* usageErr;
			}
			if (turn.events !== undefined) {
				for (const event of turn.events) {
					if (event._tag === "ResponseCompleted") {
						const eventUsageErr = validateTurnUsage(event.usage, i);
						if (eventUsageErr) return yield* eventUsageErr;
						const responseUsageErr = validateTurnUsage(event.response.usage, i);
						if (responseUsageErr) return yield* responseUsageErr;
					}
				}
			}
		}

		const { manifestSha256, restoreSeal, ...body } = cassette;
		const expectedManifestSha256 = computeCassetteManifestSha256(body);
		if (!constantTimeStringEqual(expectedManifestSha256, manifestSha256)) {
			return yield* new ReplayError({
				code: "digest_mismatch",
				message: `Replay cassette manifestSha256 mismatch: expected ${expectedManifestSha256}, found ${manifestSha256}`,
			});
		}

		if (restoreSeal !== undefined) {
			const expectedSeal = computeReplayRestoreSeal({
				version: cassette.version,
				mode: cassette.mode,
				cassetteId: cassette.cassetteId,
				manifestSha256,
			});
			if (!constantTimeStringEqual(expectedSeal, restoreSeal)) {
				return yield* new ReplayError({
					code: "digest_mismatch",
					message: `Replay cassette restoreSeal mismatch: expected ${expectedSeal}, found ${restoreSeal}`,
				});
			}
		}

		return cassette;
	});
}

function formatRequestDiff(
	expectedCanonical: string | undefined,
	actualCanonical: string,
	expectedSha256: string,
	actualSha256: string,
	turnIndex: number,
): string {
	const base = `Strict replay request mismatch at turn ${turnIndex}: expected sha256=${expectedSha256}, actual sha256=${actualSha256}`;
	if (expectedCanonical === undefined) {
		return base;
	}
	const limit = Math.min(expectedCanonical.length, actualCanonical.length);
	let diffOffset = limit;
	for (let i = 0; i < limit; i++) {
		if (expectedCanonical.charCodeAt(i) !== actualCanonical.charCodeAt(i)) {
			diffOffset = i;
			break;
		}
	}
	const start = Math.max(0, diffOffset - 32);
	const expectedSlice = expectedCanonical.slice(start, diffOffset + 64);
	const actualSlice = actualCanonical.slice(start, diffOffset + 64);
	return `${base}; first difference at char ${diffOffset}: expected=${JSON.stringify(expectedSlice)} actual=${JSON.stringify(actualSlice)}`;
}

function computeTurnResponseDigest(turn: ReplayCassetteTurn): string {
	return sha256Hex(
		canonicalJson(
			stripUndefinedDeep({
				events: turn.events ?? [],
				usage: turn.usage,
				error: turn.error,
			}),
		),
	);
}

export function disallowLiveFallback(context: string): Effect.Effect<never, ReplayError> {
	return Effect.fail(
		new ReplayError({
			code: "live_disallowed",
			message: `Live inference fallback is disallowed in replay mode (${context})`,
		}),
	);
}

export function makeReplayProvider(
	cassette: ReplayCassette,
	options?: ReplayProviderOptions,
): Effect.Effect<ReplayProviderHandle, ReplayError> {
	return Effect.gen(function* () {
		const verified = yield* verifyCassette(cassette);
		const cursorRef = yield* Ref.make(0);
		const observationsRef = yield* Ref.make<readonly RunnerReplayObservation[]>([]);
		const providerKind: ModelProviderKind = verified.provider ?? "openai";

		const acquireTurn = (
			request: InferenceRequest,
		): Effect.Effect<
			{
				readonly turn: ReplayCassetteTurn;
				readonly requestSha256: string;
				readonly responseSha256: string;
			},
			InferenceProviderError
		> =>
			Effect.gen(function* () {
				if (request.signal?.aborted) {
					return yield* new InferenceFailure({
						code: "aborted",
						message: "Replay inference request was aborted before dispatch",
						fatal: false,
						retryOwner: "none",
					});
				}

				const normalized = yield* Effect.try({
					try: () => canonicalizeReplayRequest(request),
					catch: (error) =>
						new ReplayError({
							code: "request_mismatch",
							message: `Failed to canonicalize replay request: ${error instanceof Error ? error.message : String(error)}`,
						}),
				});

				// invariant(§R28): verify strict request digest before advancing cursor or emitting any stream event
				const claimed = yield* Ref.modify<
					number,
					| { readonly ok: true; readonly turn: ReplayCassetteTurn }
					| { readonly ok: false; readonly error: ReplayError }
				>(cursorRef, (cursor) => {
					const turn = verified.turns[cursor];
					if (turn === undefined) {
						return [
							{
								ok: false,
								error: new ReplayError({
									code: "cassette_exhausted",
									message: `Replay cassette "${verified.cassetteId}" exhausted after ${cursor} turn(s)`,
								}),
							},
							cursor,
						];
					}
					if (
						verified.mode === "strict" &&
						!constantTimeStringEqual(normalized.sha256, turn.expectedRequestSha256)
					) {
						return [
							{
								ok: false,
								error: new ReplayError({
									code: "request_mismatch",
									message: formatRequestDiff(
										turn.expectedRequestCanonical,
										normalized.canonical,
										turn.expectedRequestSha256,
										normalized.sha256,
										cursor,
									),
								}),
							},
							cursor,
						];
					}
					return [{ ok: true, turn }, cursor + 1];
				});

				if (!claimed.ok) {
					return yield* claimed.error;
				}

				const observedAtMs = yield* Clock.currentTimeMillis;
				const responseSha256 = computeTurnResponseDigest(claimed.turn);
				const observation: RunnerReplayObservation = {
					cassetteId: verified.cassetteId,
					manifestSha256: verified.manifestSha256,
					mode: verified.mode,
					turnIndex: claimed.turn.index,
					requestId: request.requestId,
					model: request.model,
					provider: request.provider,
					requestSha256: normalized.sha256,
					responseSha256,
					outcome: claimed.turn.error !== undefined ? "error" : "completed",
					observedAtMs,
					liveFallback: false,
					...(options?.binding !== undefined ? { binding: options.binding } : {}),
				};
				yield* Ref.update(observationsRef, (existing) => [...existing, observation]);
				if (options?.onObservation !== undefined) {
					yield* options.onObservation(observation);
				}
				return {
					turn: claimed.turn,
					requestSha256: normalized.sha256,
					responseSha256,
				};
			});

		const stream = (
			request: InferenceRequest,
		): Stream.Stream<InferenceStreamEvent, InferenceProviderError> =>
			Stream.unwrap(
				Effect.map(acquireTurn(request), ({ turn }) => {
					const events = turn.events ? normalizeReplayEvents(turn.events) : [];
					const eventStream: Stream.Stream<InferenceStreamEvent, InferenceProviderError> =
						Stream.fromIterable(events);
					if (turn.error !== undefined) {
						const failureStream: Stream.Stream<InferenceStreamEvent, InferenceProviderError> =
							Stream.fail(rehydrateRecordedError(turn.error));
						return Stream.concat(eventStream, failureStream);
					}
					return eventStream;
				}),
			);

		const complete = (
			request: InferenceRequest,
		): Effect.Effect<InferenceResponse, InferenceProviderError> =>
			Effect.gen(function* () {
				const events = yield* Stream.runCollect(stream(request));
				let completed: InferenceResponse | undefined;
				for (const event of events) {
					if (event._tag === "ResponseCompleted") {
						completed = {
							...event.response,
							usage: normalizeReplayUsage(event.response.usage),
						};
					}
				}
				if (completed === undefined) {
					return yield* new ReplayError({
						code: "manifest_invalid",
						message: `Replay cassette "${verified.cassetteId}" completed without a ResponseCompleted terminal event`,
					});
				}
				return completed;
			});

		const provider: InferenceProviderService = {
			provider: providerKind,
			stream,
			complete,
		};

		return {
			provider,
			cassetteId: verified.cassetteId,
			manifestSha256: verified.manifestSha256,
			mode: verified.mode,
			consumedTurns: Ref.get(cursorRef),
			remainingTurns: Effect.map(Ref.get(cursorRef), (cursor) =>
				Math.max(0, verified.turns.length - cursor),
			),
			observations: Ref.get(observationsRef),
			reset: Effect.all([Ref.set(cursorRef, 0), Ref.set(observationsRef, [])]).pipe(Effect.asVoid),
		};
	});
}

export function ReplayProviderLive(
	cassette: ReplayCassette,
	options?: ReplayProviderOptions,
): Layer.Layer<InferenceProvider, ReplayError> {
	return Layer.effect(
		InferenceProvider,
		Effect.map(makeReplayProvider(cassette, options), (handle) => handle.provider),
	);
}

export function createReplayCredentials(
	binding: RunnerBinding,
	options?: ReplayCredentialsOptions,
): RunnerCredentials {
	const generation = options?.generation ?? 1;
	const ttlMs = options?.ttlMs ?? REPLAY_CREDENTIAL_TTL_MS;
	const shortGrant = options?.shortGrant ?? false;
	const tokenMaterial = canonicalJson({
		hostId: binding.hostId,
		threadId: binding.threadId,
		profileId: binding.profileId,
		placementEpoch: binding.placementEpoch,
		role: binding.role,
		generation,
		seed: options?.seed ?? "replay",
	});
	const tokenDigest = sha256Hex(tokenMaterial);
	const accessToken = Redacted.make(`hudson-replay-access-${tokenDigest.slice(0, 32)}`);
	const tokenId = `rtok_${tokenDigest.slice(0, 16)}`;

	return {
		token: (request: TokenRequest): Effect.Effect<TokenGrant, CredentialError> =>
			Effect.gen(function* () {
				if (
					request.binding.hostId !== binding.hostId ||
					request.binding.threadId !== binding.threadId ||
					request.binding.profileId !== binding.profileId ||
					request.binding.placementEpoch !== binding.placementEpoch
				) {
					return yield* new CredentialError({
						code: "scope_denied",
						message: `Replay credential binding mismatch for host=${request.binding.hostId} thread=${request.binding.threadId} profile=${request.binding.profileId} epoch=${request.binding.placementEpoch}`,
					});
				}

				if (request.rejectedTokenId !== undefined && request.rejectedTokenId === tokenId) {
					return yield* new CredentialError({
						code: "revoked",
						message: `Replay token ${tokenId} was rejected by caller`,
					});
				}

				const nowMs = yield* Clock.currentTimeMillis;
				const expiresAtMs = options?.expiresAtMs ?? nowMs + ttlMs;
				const requiredValidityMs = Math.max(RUNNER_MIN_VALIDITY_MS, request.minValidityMs ?? 0);
				if (expiresAtMs - nowMs < requiredValidityMs) {
					return yield* new CredentialError({
						code: "expired",
						message: `Replay token ${tokenId} has insufficient remaining validity (${expiresAtMs - nowMs}ms < ${requiredValidityMs}ms)`,
					});
				}

				return {
					accessToken,
					tokenId,
					expiresAtMs,
					generation,
					shortGrant,
					profileId: binding.profileId,
				};
			}),
	};
}
