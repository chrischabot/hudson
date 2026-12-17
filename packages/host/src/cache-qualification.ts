import {
	type CacheProbeSample,
	evaluateCacheProbe,
	observeCacheProbe,
} from "@hudson/inference/cache-probe";
import type { CatalogueServiceApi } from "@hudson/inference/catalogue";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { InferenceProfileId, SessionId } from "@hudson/protocol/ids";
import { mintUuidv7 } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "./errors.ts";
import {
	type Authorize,
	pinnedSession,
	type SubscriptionExchange,
} from "./executive-evaluation.ts";

const bounds = (min: number, max: number) =>
	Schema.Int.check(Schema.isBetween({ minimum: min, maximum: max }));
const Start = Schema.Struct({
	profileId: InferenceProfileId,
	sessionRef: Schema.optionalKey(SessionId),
	model: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
	maxRequests: bounds(16, 24),
	maxSeconds: bounds(1, 86400),
	intervalSeconds: bounds(0, 86399),
	confirmed: Schema.Literal(true),
});
interface SamplePlan {
	field: CacheProbeSample["field"];
	ttl: CacheProbeSample["ttl"];
	key: string;
	suffix: "Initial sample." | "Repeat sample." | "Delayed sample.";
}
const invalid = (message: string) => new HostCallError({ code: "invalid", message });
export function makeCacheQualification(
	authorize: Authorize,
	catalogue: CatalogueServiceApi,
	exchange: SubscriptionExchange,
	admittedSessionRef: (
		profileId: typeof InferenceProfileId.Type,
	) => Effect.Effect<typeof SessionId.Type | null | undefined>,
) {
	let active:
		| {
				id: string;
				config: typeof Start.Type;
				currentSession: ReturnType<typeof pinnedSession>;
				deadline: number;
				used: number;
				busy: boolean;
				queue: SamplePlan[];
				delayed: SamplePlan[];
				waitUntil: number;
				roundTrip?: { callId: string; argumentsJson: string; answer: string };
				observations: CacheProbeSample[];
		  }
		| undefined;
	const start = (params: Record<string, unknown>) =>
		Effect.gen(function* () {
			const config = yield* Schema.decodeUnknownEffect(Start)(params).pipe(
				Effect.mapError(() => invalid("Invalid qualification budget.")),
			);
			if (config.intervalSeconds >= config.maxSeconds)
				return yield* invalid("Invalid qualification interval.");
			const sessionRef = config.sessionRef ?? (yield* admittedSessionRef(config.profileId));
			if (sessionRef === undefined || sessionRef === null)
				return yield* new HostCallError({
					code: "forbidden",
					message: "This profile has no admitted subscription session to qualify.",
				});
			const session = yield* authorize(config.profileId, sessionRef);
			const now = yield* Clock.currentTimeMillis;
			if (active && (active.busy || now < active.deadline))
				return yield* new HostCallError({
					code: "busy",
					message: "A cache qualification is already active.",
				});
			const queue: SamplePlan[] = [];
			for (const field of ["prompt_cache_retention", "prompt_cache_options.ttl"] as const)
				for (const ttl of ["30m", "12h"] as const) {
					const key = yield* mintUuidv7;
					for (const suffix of ["Initial sample.", "Repeat sample."] as const)
						queue.push({ field, ttl, key, suffix });
				}
			active = {
				id: yield* mintUuidv7,
				currentSession: pinnedSession(
					authorize,
					config.profileId,
					sessionRef,
					session,
					() =>
						new HostCallError({
							code: "forbidden",
							message: "The authorized subscription session has changed.",
						}),
				),
				config,
				deadline: now + config.maxSeconds * 1000,
				queue,
				delayed: [],
				waitUntil: 0,
				used: 0,
				busy: false,
				observations: [],
			};
			return { probeId: active.id };
		});
	const step = (params: Record<string, unknown>) =>
		Effect.gen(function* () {
			const run = active;
			if (!run || params.probeId !== run.id || run.busy || params.sequence !== run.used)
				return yield* invalid("Invalid cache probe step.");
			run.busy = true;
			return yield* Effect.gen(function* () {
				const { config, currentSession } = run;
				yield* currentSession();
				const now = yield* Clock.currentTimeMillis;
				if (now >= run.deadline) return yield* invalid("Qualification time budget exhausted.");
				if (!run.queue.length && run.delayed.length) {
					if (!run.waitUntil) run.waitUntil = now + config.intervalSeconds * 1000;
					if (run.waitUntil >= run.deadline)
						return yield* invalid("Interval exceeds remaining budget.");
					if (run.waitUntil > now) return { waitUntil: run.waitUntil };
					run.queue.push(...run.delayed.splice(0));
				}
				const spec = run.queue[0];
				if (!spec) {
					const report = {
						route: "siwc" as const,
						profileId: config.profileId,
						model: config.model,
						observations: run.observations,
					};
					const capabilities = evaluateCacheProbe(report, now),
						reportDigest = sha256Hex(canonicalJson(report));
					for (const item of capabilities)
						yield* catalogue
							.recordQualification(config.model, {
								profileId: config.profileId,
								questionId: 5,
								provenance: "probe",
								capability: item.capability,
								setting: item.setting,
								observedAtMs: now,
								expiresAtMs: now + 7 * 86400000,
								detail: reportDigest,
							})
							.pipe(Effect.mapError(() => invalid("Cannot record qualification.")));
					active = undefined;
					return { done: true, reportDigest, capabilities };
				}
				if (run.used >= config.maxRequests)
					return yield* invalid("Qualification request budget exhausted.");
				run.used++;
				const result = yield* Effect.tryPromise({
					try: () =>
						observeCacheProbe(
							{
								...spec,
								model: config.model,
								deadlineMs: run.deadline,
								...(run.roundTrip ? { roundTrip: run.roundTrip } : {}),
							},
							(init) => exchange(init, () => Effect.runPromise(currentSession())),
						),
					catch: () => invalid("Qualification request failed."),
				});
				run.observations.push(result.sample);
				if (result.call) run.roundTrip = { ...result.call, answer: yield* mintUuidv7 };
				else {
					delete run.roundTrip;
					run.queue.shift();
					if (!result.sample.toolReturned && spec.suffix === "Initial sample.") run.queue.shift();
					if (
						result.sample.toolReturned &&
						spec.ttl === "12h" &&
						spec.suffix === "Repeat sample." &&
						config.intervalSeconds > 0
					)
						run.delayed.push({ ...spec, suffix: "Delayed sample." });
				}
				return { sample: result.sample };
			}).pipe(
				Effect.onExit((exit) =>
					Effect.sync(() => {
						run.busy = false;
						if (exit._tag === "Failure") active = undefined;
					}),
				),
			);
		});
	const cancel = (params: Record<string, unknown>) =>
		Effect.gen(function* () {
			if (!active || active.id !== params.probeId)
				return yield* invalid("Unknown cache qualification.");
			if (active.busy)
				return yield* new HostCallError({
					code: "busy",
					message: "A cache qualification step is in progress.",
				});
			active = undefined;
			return { cancelled: true };
		});
	return { start, step, cancel };
}
