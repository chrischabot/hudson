import { expect, test } from "bun:test";
import type { ThreadId } from "@hudson/protocol/ids";
import { RP_PROTOCOL_VERSION, type RpRunnerSummary } from "@hudson/protocol/rp";
import {
	createRunnerLink,
	type FramedDuplexPort,
	makeDaemonSession,
	makeInMemoryFramedDuplexPair,
} from "@hudson/runner/rp";
import * as Effect from "effect/Effect";

const threadId = "thr_01J9MANT000000000000000501" as ThreadId;

const SUMMARY: RpRunnerSummary = {
	writerEpoch: 1,
	placementEpoch: 1,
	placementState: "here",
	activeConversationId: 1,
	lastEntryId: 0,
	title: "Reconnect",
	lifecycle: "live",
	wake: { active: false },
	shortSleep: false,
	run: null,
	waits: [],
	failure: null,
	queued: 0,
	context: { conversationId: 1, tokens: 0, soft: 100_000, hard: 200_000, cachedShare: 0 },
	commands: [],
	pausedFor: null,
	restore: null,
	titleSource: "none",
	pin: null,
	lastVisitedMs: null,
	lastInputMs: null,
	latestRun: null,
	attention: {
		approvals: 0,
		questions: 0,
		planReviews: 0,
		secrets: 0,
		decisions: 0,
		oldestPendingAt: null,
		nextInteractionId: null,
	},
	model: null,
	inferenceProfileId: null,
	usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
};

const daemon = (port: FramedDuplexPort, answer: string) =>
	createRunnerLink({
		port,
		onRequest: (method) =>
			Effect.succeed({
				result:
					method === "runner.hello"
						? {
								rp: RP_PROTOCOL_VERSION,
								daemonInstanceId: "dmn_primary",
								subscriptions: [],
								hold: false,
							}
						: { answer },
			}),
	});

test("a credential request written to a daemon that has just died is answered by the next daemon", async () => {
	const answer = await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const [runnerBefore, daemonBefore] = yield* makeInMemoryFramedDuplexPair();
				const [runnerAfter, daemonAfter] = yield* makeInMemoryFramedDuplexPair();
				yield* daemon(daemonBefore, "before");
				yield* daemon(daemonAfter, "after");
				const session = yield* makeDaemonSession({
					connect: (onRequest, reconnect) =>
						createRunnerLink({ port: reconnect ? runnerAfter : runnerBefore, onRequest }),
					buildHello: () =>
						Effect.succeed({
							spawnSecret: "secret",
							runnerInstanceId: "rnr_reconnect",
							threadId,
							mode: "work",
							runnerVersion: "1.0.0",
							writerEpoch: 1,
							placementEpoch: 1,
							wake: { active: false },
							summary: SUMMARY,
							expectedDaemonInstanceId: "dmn_primary",
						}),
					onRequest: () => Effect.succeed({ result: {} }),
					refreshSummary: Effect.succeed(SUMMARY),
					buildUnloading: () =>
						Effect.succeed({ wake: { active: false }, liveCommands: [], cleanClose: true }),
				});
				yield* daemonBefore.close;
				const reply = yield* session.retryDisconnectedCall("credential.token", {});
				return reply.header.result;
			}),
		),
	);
	expect(answer).toEqual({ answer: "after" });
});
