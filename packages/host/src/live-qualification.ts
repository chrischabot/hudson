import { webFetchToCatalogueHttp } from "@hudson/inference/catalogue";
import {
	type LiveQualificationObservation,
	runLiveQualification,
} from "@hudson/inference/live-qualification";
import { InferenceProfileId } from "@hudson/protocol/ids";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HostCallError } from "./errors.ts";
import type { HostInference } from "./inference.ts";

const PROBE_EVIDENCE_MS = 7 * 86_400_000;
const Params = Schema.Struct({
	profileId: InferenceProfileId,
	confirmed: Schema.Literal(true),
	model: Schema.optionalKey(Schema.NonEmptyString),
});

export function makeLiveQualification(inference: HostInference, userAgent: string) {
	let running = false;
	const qualify = (
		profileId: typeof InferenceProfileId.Type,
		requestId: string,
		requested?: string,
	) =>
		Effect.gen(function* () {
			const ref = yield* inference.admittedSessionRef(profileId);
			if (!ref)
				return yield* new HostCallError({
					code: "forbidden",
					message:
						"Live qualification needs this profile to be the connected, admitted subscription authority on this host.",
				});
			const session = yield* inference.authorizeQualification(profileId, ref);
			if (!session.accessToken)
				return yield* new HostCallError({
					code: "unavailable",
					message: "The subscription session holds no access token.",
				});
			const result = yield* runLiveQualification({
				http: webFetchToCatalogueHttp(fetch),
				accessToken: Redacted.value(session.accessToken),
				userAgent,
				requestId,
				...(requested !== undefined ? { model: requested } : {}),
				...(inference.loopbackEndpoint !== undefined
					? { baseUrl: inference.loopbackEndpoint }
					: {}),
			});
			const model = result.model;
			if (requested !== undefined && model === undefined)
				return yield* new HostCallError({
					code: "unavailable",
					message: "The requested model could not be qualified on this subscription.",
				});
			if (model !== undefined && (yield* inference.admittedSessionRef(profileId)) === ref) {
				const now = yield* Clock.currentTimeMillis;
				for (const observation of result.observations)
					yield* record(model, profileId, observation, now);
			}
			return {
				...(model !== undefined ? { model } : {}),
				observations: result.observations,
			};
		});
	const record = (
		model: string,
		profileId: typeof InferenceProfileId.Type,
		observation: LiveQualificationObservation,
		now: number,
	) =>
		observation.capability === undefined || observation.state === undefined
			? Effect.void
			: inference.catalogue
					.recordQualification(model, {
						profileId,
						questionId: observation.question,
						capability: observation.capability,
						provenance: "probe",
						setting: observation.state,
						observedAtMs: now,
						expiresAtMs: now + PROBE_EVIDENCE_MS,
						detail: "live qualification",
					})
					.pipe(
						Effect.mapError(
							() =>
								new HostCallError({
									code: "unavailable",
									message: "The catalogue could not record the qualification evidence.",
								}),
						),
					);
	return (params: Record<string, unknown>, requestId: string) =>
		Effect.gen(function* () {
			const { profileId, model } = yield* Schema.decodeUnknownEffect(Params)(params).pipe(
				Effect.mapError(
					() =>
						new HostCallError({
							code: "invalid",
							message: "Live qualification needs a profile ID and confirmed: true.",
						}),
				),
			);
			if (running)
				return yield* new HostCallError({
					code: "busy",
					message: "A live qualification is already running on this host.",
				});
			running = true;
			return yield* qualify(profileId, requestId, model).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						running = false;
					}),
				),
			);
		});
}
