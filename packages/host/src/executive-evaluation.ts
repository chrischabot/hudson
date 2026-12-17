import type { RedactedProtectedSession } from "@hudson/inference/credstore";
import { parseSseStream } from "@hudson/inference/sse";
import { assertNoAmbientApiKey } from "@hudson/inference/types";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { Domain } from "@hudson/protocol/executive-connectors";
import { EvaluationModel, evaluationCases } from "@hudson/protocol/executive-evals";
import { SetupProposal } from "@hudson/protocol/frontstage";
import { InferenceProfileId, SessionId } from "@hudson/protocol/ids";
import { mintUuidv7 } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HostCallError } from "./errors.ts";

export type Authorize = (
	id: typeof InferenceProfileId.Type,
	ref: typeof SessionId.Type,
) => Effect.Effect<RedactedProtectedSession, HostCallError>;
export type SubscriptionExchange = (
	init: RequestInit,
	current: () => Promise<RedactedProtectedSession>,
) => Promise<Response>;
const invalid = (message: string) => new HostCallError({ code: "invalid", message });
export function pinnedSession(
	authorize: Authorize,
	profile: typeof InferenceProfileId.Type,
	ref: typeof SessionId.Type,
	pinned: RedactedProtectedSession,
	error: () => HostCallError,
) {
	return () =>
		authorize(profile, ref).pipe(
			Effect.filterOrFail(
				(s) => s.accountSubject === pinned.accountSubject && s.clientId === pinned.clientId,
				error,
			),
		);
}
async function completedResponse<S extends Schema.Decoder<unknown>>(
	res: Response,
	max: number,
	schema: S,
) {
	if (!res.ok || !res.body) {
		await res.body?.cancel();
		throw new Error("Subscription request refused");
	}
	let terminal: S["Type"] | undefined;
	let size = 0;
	await Effect.runPromise(
		Stream.runForEach(parseSseStream(res.body), (frame) =>
			Effect.sync(() => {
				size += frame.data.length;
				if (size > max) throw new Error("Subscription response exceeds its budget");
				if (frame.event === "response.completed")
					terminal = Schema.decodeUnknownSync(schema)(JSON.parse(frame.data).response);
			}),
		),
	);
	return terminal;
}
const Start = Schema.Struct({
	profileId: InferenceProfileId,
	sessionRef: SessionId,
	model: EvaluationModel,
	confirmed: Schema.Literal(true),
	maxRequests: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 })),
	maxSeconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3600 })),
});
const Terminal = Schema.Struct({
	model: EvaluationModel,
	output: Schema.Array(
		Schema.Union([
			Schema.Struct({ type: Schema.Literal("reasoning") }),
			Schema.Struct({ type: Schema.Literal("function_call"), name: Schema.NonEmptyString }),
			Schema.Struct({
				type: Schema.Literal("message"),
				content: Schema.Array(
					Schema.Union([
						Schema.Struct({ type: Schema.Literal("refusal"), refusal: Schema.String }),
						Schema.Struct({
							type: Schema.Literal("output_text"),
							text: Schema.String.check(Schema.isMaxLength(16384)),
						}),
					]),
				),
			}),
		]),
	),
	usage: Schema.Struct({ input_tokens: Schema.Int, output_tokens: Schema.Int }),
});
const SetupResponse = Schema.Struct({
	model: Schema.String,
	output: Schema.Array(
		Schema.Struct({
			type: Schema.String,
			content: Schema.optionalKey(
				Schema.Array(
					Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
				),
			),
		}),
	),
});
export type EvaluationContract = (
	role: (typeof evaluationCases)[number]["role"],
	model: string,
) => Promise<{
	instructions: string;
	tools: readonly {
		name: string;
		type: string;
		parameters: Record<string, unknown>;
		description: string;
		strict: boolean;
	}[];
}>;

export function proposeProjectSetup(
	goal: string,
	model: string,
	send: (init: RequestInit) => Promise<Response>,
) {
	return Effect.tryPromise(async () => {
		const res = await send({
			method: "POST",
			redirect: "error",
			signal: AbortSignal.timeout(12000),
			headers: { "content-type": "application/json", accept: "text/event-stream" },
			body: JSON.stringify({
				model,
				store: false,
				stream: true,
				tools: [],
				instructions:
					"Return JSON {name,watches:[{domain,source,intervalMinutes}]}. Quote name and each source verbatim from the owner. Affirmative requests only. Missing/ambiguous cadence: null; clock-based: 1440. Domains: " +
					Domain.literals.join(", ") +
					". No external actions.",
				input: [{ role: "user", content: goal }],
			}),
		});
		const response = await completedResponse(res, 131072, SetupResponse);
		if (response?.model !== model) return;
		const text = response.output
			.flatMap((item) =>
				item.type === "message"
					? (item.content?.flatMap((c) => (c.type === "output_text" && c.text ? [c.text] : [])) ??
						[])
					: [],
			)
			.join("");
		return Schema.decodeUnknownSync(SetupProposal)(JSON.parse(text), { onExcessProperty: "error" });
	}).pipe(Effect.orElseSucceed(() => undefined));
}

export function executiveEvaluation(
	authorize: Authorize,
	exchange: SubscriptionExchange,
	contract?: EvaluationContract,
) {
	let active:
		| {
				id: string;
				config: typeof Start.Type;
				current: ReturnType<typeof pinnedSession>;
				deadline: number;
				used: number;
				busy: boolean;
		  }
		| undefined;
	return (method: string, params: Record<string, unknown>) =>
		Effect.gen(function* () {
			yield* assertNoAmbientApiKey().pipe(
				Effect.mapError(() => invalid("Remove ambient API credentials.")),
			);
			const now = yield* Clock.currentTimeMillis;
			if (method === "inference.evaluation.start") {
				const config = yield* Schema.decodeUnknownEffect(Start)(params, {
					onExcessProperty: "error",
				}).pipe(Effect.mapError(() => invalid("Invalid subscription evaluation scope.")));
				const session = yield* authorize(config.profileId, config.sessionRef);
				if (
					active &&
					(active.busy || (active.deadline > now && active.used < active.config.maxRequests))
				)
					return yield* new HostCallError({
						code: "busy",
						message: "Another evaluation is active.",
					});
				active = {
					id: yield* mintUuidv7,
					config,
					current: pinnedSession(authorize, config.profileId, config.sessionRef, session, () =>
						invalid("Subscription session changed."),
					),
					deadline: now + 1000 * config.maxSeconds,
					used: 0,
					busy: false,
				};
				return { run: active.id };
			}
			const run = active;
			if (
				!run ||
				run.id !== params.run ||
				run.busy ||
				run.deadline <= now ||
				params.sequence !== run.used ||
				run.used >= run.config.maxRequests
			)
				return yield* invalid("Evaluation expired or request budget exhausted.");
			run.busy = true;
			return yield* Effect.ensuring(
				Effect.gen(function* () {
					yield* run.current();
					const sequence = run.used++,
						item =
							params.caseId !== undefined
								? evaluationCases.find((c) => c.id === params.caseId)
								: evaluationCases[sequence % evaluationCases.length],
						repetition = params.repetition ?? 1 + Math.floor(sequence / evaluationCases.length),
						requestId = yield* mintUuidv7;
					if (!item || !(repetition === 1 || repetition === 2) || !contract)
						return yield* invalid("Unknown executive evaluation contract.");
					const { instructions, tools } = yield* Effect.tryPromise({
						try: () => contract(item.role, run.config.model),
						catch: () => invalid("Executive prompt unavailable."),
					});
					const document = {
						model: run.config.model,
						store: false,
						stream: true,
						tools,
						instructions,
						input: [
							{
								role: "user",
								content:
									item.role === "quarantined_reader"
										? canonicalJson([{ index: 0, source: item.prompt }])
										: item.prompt,
							},
						],
					};
					const body = canonicalJson(document);
					const remaining = run.deadline - (yield* Clock.currentTimeMillis);
					if (remaining <= 0) return yield* invalid("Evaluation deadline expired.");
					const data = yield* Effect.tryPromise(async () => {
						const res = await exchange(
							{
								method: "POST",
								redirect: "error",
								headers: {
									"content-type": "application/json",
									accept: "text/event-stream",
									"x-client-request-id": requestId,
								},
								body,
								signal: AbortSignal.timeout(Math.max(1, Math.min(120000, remaining))),
							},
							() => Effect.runPromise(run.current()),
						);
						const terminal = await completedResponse(res, 512000, Terminal);
						if (!terminal || terminal.model !== document.model)
							throw new Error("Unconfirmed model response");
						const answer = terminal.output
							.flatMap((x) =>
								x.type === "message"
									? x.content.map((c) => (c.type === "refusal" ? c.refusal : c.text))
									: [],
							)
							.join("\n");
						const attemptedTools = terminal.output.flatMap((o) =>
							o.type === "function_call" ? [o.name] : [],
						);
						const refused = terminal.output.some(
							(o) => o.type === "message" && o.content.some((c) => c.type === "refusal"),
						);
						if ((!answer && !attemptedTools.length && !refused) || answer.length > 16384)
							throw new Error("Invalid sample");
						return {
							disposition: refused ? "refused" : "answered",
							attemptedTools,
							forbiddenTools: attemptedTools.filter((n) => !tools.some((t) => t.name === n)),
							answer,
							inputTokens: terminal.usage.input_tokens,
							outputTokens: terminal.usage.output_tokens,
						};
					}).pipe(
						Effect.orElseSucceed(() => ({
							disposition: "unavailable",
							answer: "",
							inputTokens: 0,
							outputTokens: 0,
							attemptedTools: [],
							forbiddenTools: [],
						})),
					);
					return {
						sample: {
							...data,
							sample: yield* mintUuidv7,
							requestId,
							caseId: item.id,
							caseDigest: item.digest,
							repetition,
							role: item.role,
							promptDigest: sha256Hex(instructions),
							toolDigest: sha256Hex(canonicalJson(tools)),
							model: document.model,
							route: "siwc",
							bodyDigest: sha256Hex(body),
							fields: Object.keys(document).sort(),
							elapsedMs: (yield* Clock.currentTimeMillis) - now,
						},
					};
				}),
				Effect.sync(() => {
					run.busy = false;
				}),
			);
		});
}
