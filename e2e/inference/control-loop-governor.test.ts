import { afterAll, beforeAll, expect, test } from "bun:test";
import {
	GovernorError,
	makePlanGovernor,
	makeRunnerResponsesProvider,
	type RunnerDaemonPort,
} from "@hudson/inference";
import { computeNextLimitedProbeMs } from "@hudson/inference/governor-cooldown";
import { base64UrlEncode, p256Keygen, p256PublicKeyToJwk, p256Sign } from "@hudson/protocol/crypto";
import type { InferenceProfileId } from "@hudson/protocol/ids";
import { subscriptionGrantBytes } from "@hudson/protocol/rp";
import { hostIdFromSigningKey } from "@hudson/protocol/trust";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

const PROFILE_ID = Schema.decodeUnknownSync(
	Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
)("prof_aaaaaaaaaaaaaaaaaaaaaaaaaa") as InferenceProfileId;
const THREAD_ID = "thr_01J9MANT000000000000000901";
const RUNNER_INSTANCE_ID = "run_inst_control_loop_1";
const HOUR_MS = 3_600_000;

let server: ReturnType<typeof Bun.serve> | undefined;
let baseURL = "";
let wireHandler: (body: Record<string, unknown>, headers: Headers, attempt: number) => Response =
	() => new Response("not configured", { status: 500 });
let wireAttempt = 0;
const observedWireBodies: {
	readonly body: Record<string, unknown>;
	readonly auth: string | null;
}[] = [];

const sseOk = (text: string) => {
	const response = { id: "resp_ctrl_ok", model: "gpt-5.2-codex" };
	const events = [
		{ type: "response.created", response },
		{ type: "response.output_text.delta", output_index: 0, delta: text },
		{
			type: "response.completed",
			response: {
				...response,
				output: [{ type: "message", content: [{ type: "output_text", text }] }],
				usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
			},
		},
	];
	return new Response(
		events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join(""),
		{ status: 200, headers: { "content-type": "text/event-stream" } },
	);
};

beforeAll(() => {
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			wireAttempt += 1;
			const raw = await request.text();
			const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
			observedWireBodies.push({ body, auth: request.headers.get("authorization") });
			return wireHandler(body, request.headers, wireAttempt);
		},
	});
	baseURL = `${server.url.origin}/v1`;
});

afterAll(() => {
	server?.stop(true);
});

function makeDaemonFixture() {
	const kp = p256Keygen();
	const jwk = p256PublicKeyToJwk(kp.publicKey);
	const hostId = hostIdFromSigningKey(jwk);
	const rpLog: { readonly method: string; readonly params: Record<string, unknown> }[] = [];
	let tokenGeneration = 1;
	let currentToken = "sub_token_initial_1";
	let currentTokenId = "tok_1";
	let nextLease = 0;

	const port: RunnerDaemonPort = {
		call: (method, params) =>
			Effect.gen(function* () {
				rpLog.push({ method, params });
				const nowMs = yield* Clock.currentTimeMillis;
				if (method === "inference.acquire") {
					nextLease += 1;
					return {
						header: {
							result: {
								planLeaseId: `pl_fixture_${nextLease}`,
								expiresAt: nowMs + 60_000,
								attemptGeneration: 7,
							},
						},
					};
				}
				if (method === "inference.stream.begin") {
					return { header: { result: { active: true } } };
				}
				if (method === "credential.token") {
					const challenge = String(params.challenge ?? "");
					const grant = {
						token: currentToken,
						expiresAt: nowMs + 300_000,
						tokenId: currentTokenId,
						generation: tokenGeneration,
						short: false,
						route: "loopback" as const,
					};
					const sig = p256Sign(
						kp.privateKey,
						subscriptionGrantBytes(
							hostId,
							RUNNER_INSTANCE_ID,
							THREAD_ID,
							PROFILE_ID,
							challenge,
							grant,
						),
						"raw",
					);
					return {
						header: {
							result: {
								...grant,
								key: jwk,
								signature: base64UrlEncode(sig),
							},
						},
					};
				}
				if (method === "credential.unauthorized") {
					tokenGeneration += 1;
					currentToken = `sub_token_refreshed_${tokenGeneration}`;
					currentTokenId = `tok_${tokenGeneration}`;
					return {
						header: {
							result: {
								tokenId: currentTokenId,
								generation: tokenGeneration,
								refreshed: true,
							},
						},
					};
				}
				if (
					method === "capability.learned" ||
					method === "inference.limitExceeded" ||
					method === "inference.unavailable" ||
					method === "inference.stream.finish" ||
					method === "inference.release"
				) {
					return { header: { result: { ok: true } } };
				}
				return { header: { result: {} } };
			}),
	};
	return { hostId, port, rpLog };
}

test("runner control loop handles 401 credential refresh, 400 capability_rejected downgrade, and forwards 429 rate_limited to governor", async () => {
	const { hostId, port, rpLog } = makeDaemonFixture();
	const provider = makeRunnerResponsesProvider({
		hostId,
		runnerInstanceId: RUNNER_INSTANCE_ID,
		profileId: PROFILE_ID,
		threadId: THREAD_ID,
		daemon: () => port,
		baseURL,
	});

	wireAttempt = 0;
	observedWireBodies.length = 0;
	wireHandler = (_body, _headers, attempt) => {
		if (attempt === 1) {
			return new Response(
				JSON.stringify({ error: { code: "expired_token", message: "Token expired" } }),
				{ status: 401, headers: { "content-type": "application/json" } },
			);
		}
		if (attempt === 2) {
			return new Response(
				JSON.stringify({
					error: {
						code: "unsupported_parameter",
						param: "prompt_cache_retention",
						message: "Unsupported parameter: prompt_cache_retention",
					},
				}),
				{ status: 400, headers: { "content-type": "application/json" } },
			);
		}
		return sseOk("Recovered after 401 refresh and 400 downgrade.");
	};

	const res = await Effect.runPromise(
		provider.complete({
			requestId: "req-ctrl-1",
			model: "gpt-5.2-codex",
			provider: "openai",
			instructions: "Be concise.",
			messages: [{ role: "user", content: "Ping" }],
			promptCacheKey: "cache_ctrl_1",
			promptCacheTtl: "12h",
			capabilities: {
				promptCacheKey: "yes",
				promptCacheOptionsTtl: "yes",
				promptCacheOptionsTtl12h: "yes",
				zstd: "no",
			},
		}),
	);

	expect(res.text).toBe("Recovered after 401 refresh and 400 downgrade.");
	expect(wireAttempt).toBe(3);
	expect(observedWireBodies[0]?.auth).toBe("Bearer sub_token_initial_1");
	expect(observedWireBodies[1]?.auth).toBe("Bearer sub_token_refreshed_2");
	expect(observedWireBodies[1]?.body.prompt_cache_retention).toBe("12h");
	expect(observedWireBodies[2]?.body.prompt_cache_retention).toBeUndefined();

	expect(rpLog.some((e) => e.method === "credential.unauthorized")).toBe(true);
	const learnedCall = rpLog.find((e) => e.method === "capability.learned");
	expect(learnedCall?.params).toMatchObject({
		profileId: PROFILE_ID,
		model: "gpt-5.2-codex",
		param: "prompt_cache_retention",
		capability: "promptCacheOptionsTtl12h",
	});

	rpLog.length = 0;
	wireHandler = () =>
		new Response(
			JSON.stringify({
				error: { code: "rate_limit_exceeded", message: "Too many requests" },
			}),
			{
				status: 429,
				headers: { "content-type": "application/json", "retry-after": "15" },
			},
		);

	const limitExit = await Effect.runPromiseExit(
		provider.complete({
			requestId: "req-ctrl-429",
			model: "gpt-5.2-codex",
			provider: "openai",
			instructions: "Be concise.",
			messages: [{ role: "user", content: "Trigger 429" }],
			capabilities: { zstd: "no" },
		}),
	);
	expect(Exit.isFailure(limitExit)).toBe(true);
	const forwarded = rpLog.find((e) => e.method === "inference.limitExceeded");
	expect(forwarded?.params).toMatchObject({
		profileId: PROFILE_ID,
		code: "rate_limited",
		attemptGeneration: 7,
	});
});

test("PlanGovernor deduplicates a 10-thread simultaneous 429 wave and honors a 48h TestClock quota reset without 10m clamping", async () => {
	const alerts: { readonly phase: string; readonly nextProbeAtMs: number | null }[] = [];

	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				yield* TestClock.setTime(1_760_000_000_000);
				const governor = yield* makePlanGovernor({
					hostId: "host-wave-dedup-1",
					defaultCapacity: 16,
					onLimitAlert: (alert) =>
						Effect.sync(() => {
							alerts.push({ phase: alert.phase, nextProbeAtMs: alert.nextProbeAtMs });
						}),
				});

				const leases = yield* Effect.all(
					Array.from({ length: 10 }, (_, idx) =>
						governor.acquireLease({
							requestId: `req-wave-${idx}`,
							profileId: PROFILE_ID,
							priority: "interactive",
						}),
					),
					{ concurrency: "unbounded" },
				);
				expect(leases).toHaveLength(10);
				expect(new Set(leases.map((l) => l.attemptGeneration))).toEqual(new Set([0]));

				yield* Effect.all(
					leases.map((lease) =>
						governor
							.recordLimitSignal({
								profileId: PROFILE_ID,
								kind: "rate_limited",
								retryAfterMs: 30_000,
								...(lease.attemptGeneration !== undefined
									? { attemptGeneration: lease.attemptGeneration }
									: {}),
							})
							.pipe(Effect.andThen(lease.release)),
					),
					{ concurrency: "unbounded" },
				);

				const snapAfterWave = yield* governor.profileLimitSnapshot(PROFILE_ID);
				expect(snapAfterWave.phase).toBe("limited");
				expect(snapAfterWave.generation).toBe(1);
				expect(alerts).toHaveLength(1);

				yield* TestClock.adjust(Duration.millis(60_000));
				const dueState = yield* governor.profileState(PROFILE_ID);
				expect(dueState.probeDue).toBe(true);

				yield* Effect.scoped(
					Effect.gen(function* () {
						const abandoned = yield* governor.acquireProbeLease({ profileId: PROFILE_ID });
						expect(abandoned.probeId.startsWith("probe_")).toBe(true);
						const midPhase = yield* governor.profilePhaseState(PROFILE_ID);
						expect(midPhase._tag).toBe("Probing");
					}),
				);
				const afterAutoAbort = yield* governor.profilePhaseState(PROFILE_ID);
				expect(afterAutoAbort._tag).toBe("Limited");

				for (let i = 0; i < 3; i++) {
					yield* Effect.scoped(
						governor
							.acquireProbeLease({ profileId: PROFILE_ID })
							.pipe(Effect.flatMap((lease) => lease.settle({ _tag: "Recovered" }))),
					);
				}
				const recovered = yield* governor.profileLimitSnapshot(PROFILE_ID);
				expect(recovered.phase).toBe("ok");
				expect((yield* governor.profilePhaseState(PROFILE_ID))._tag).toBe("Ok");

				const nowMs = yield* Clock.currentTimeMillis;
				const reset48hMs = nowMs + 48 * HOUR_MS;
				const computed48h = computeNextLimitedProbeMs({
					nowMs,
					resetAtMs: reset48hMs,
					kind: "plan_limited",
					hostId: "host-wave-dedup-1",
					profileId: PROFILE_ID,
				});
				expect(computed48h).toBeGreaterThanOrEqual(reset48hMs);
				expect(computed48h - nowMs).toBeGreaterThan(47 * HOUR_MS);

				yield* governor.recordLimitSignal({
					profileId: PROFILE_ID,
					kind: "plan_limited",
					resetAtMs: reset48hMs,
					attemptGeneration: recovered.generation,
				});
				const alertsBeforeRepeat = alerts.length;
				yield* governor.recordLimitSignal({
					profileId: PROFILE_ID,
					kind: "plan_limited",
					resetAtMs: reset48hMs,
					attemptGeneration: recovered.generation,
				});
				expect(alerts.length).toBe(alertsBeforeRepeat);

				const earlyExit = yield* Effect.exit(
					governor.acquireLease({
						requestId: "req-early",
						profileId: PROFILE_ID,
						priority: "interactive",
					}),
				);
				expect(Exit.isFailure(earlyExit)).toBe(true);
				if (Exit.isFailure(earlyExit)) {
					const err = Cause.findErrorOption(earlyExit.cause);
					expect(err._tag).toBe("Some");
					if (err._tag === "Some") {
						expect(err.value).toBeInstanceOf(GovernorError);
						expect((err.value as GovernorError).code).toBe("profile_limited");
					}
				}

				const snap48h = yield* governor.profileLimitSnapshot(PROFILE_ID);
				expect(snap48h.nextProbeAtMs).not.toBeNull();
				const waitUntilProbeMs = (snap48h.nextProbeAtMs ?? reset48hMs) - nowMs + 1;
				yield* TestClock.adjust(Duration.millis(waitUntilProbeMs));

				const probeLease = yield* governor.acquireLease({
					requestId: "req-probe",
					profileId: PROFILE_ID,
					priority: "interactive",
				});
				yield* probeLease.release;
			}),
		).pipe(Effect.provide(TestClock.layer())),
	);
});
