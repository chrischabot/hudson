import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRpSocketListener } from "@hudson/host/runners";
import { recordCassette } from "@hudson/inference/replay";
import { RP_PROTOCOL_VERSION, RpHello } from "@hudson/protocol/rp";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import { profileId } from "../executive/driver/mission.ts";

const model = "gpt-5.2-pro";
const threadId = "thr_01J9MANT000000000000000304";
const runnerInstanceId = "rnr_01J9MANT000000000000000304";
const hostId = "host_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const count = 70;
const usage = {
	inputTokens: 12,
	outputTokens: 1,
	totalTokens: 13,
	cachedTokens: 0,
	reasoningTokens: 0,
	estimatedPlanCredits: 0,
	replay: true,
};
const turns = Array.from({ length: count }, (_, index) => {
	const responseId = `response_${index}`;
	const stopReason = "stop" as const;
	return {
		events: [
			{
				_tag: "ResponseCompleted" as const,
				responseId,
				model,
				usage,
				stopReason,
				response: {
					responseId,
					model,
					provider: "openai" as const,
					usage,
					stopReason,
					text: `Answered ${index}.`,
					toolCalls: [],
				},
			},
		],
	};
});

test("a runner catches up an unacknowledged usage backlog without resending every tail for each partial acknowledgement", async () => {
	const home = await mkdtemp(join(tmpdir(), "hh-rp-"));
	const socketPath = join(home, "rp.sock");
	const threadDir = join(home, threadId);
	const replayCassettePath = join(home, "answers.json");
	const spawnSecret = crypto.randomUUID();
	try {
		await mkdir(threadDir, { mode: 0o700 });
		await writeFile(
			replayCassettePath,
			JSON.stringify(recordCassette({ cassetteId: "usage-batches", mode: "ordered", turns })),
		);
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const wake = yield* Queue.unbounded<void>();
					const reports: number[] = [];
					const wire = yield* Queue.unbounded<number>();
					let recording = false;
					const listen = startRpSocketListener({
						socketPath,
						onFrame: (header, _body, connection) =>
							Effect.gen(function* () {
								if (header.method === "runner.hello") {
									const hello = Schema.decodeUnknownSync(RpHello)(header.params);
									expect(hello.secret).toBe(spawnSecret);
									connection.bindRunner({
										threadId,
										runnerInstanceId,
										mode: "work",
										placementEpoch: hello.placementEpoch,
										writerEpoch: hello.writerEpoch,
									});
									return {
										rp: RP_PROTOCOL_VERSION,
										daemonInstanceId: "fixture-daemon",
										subscriptions: [],
										hold: false,
									};
								}
								if (header.method === "runner.wake") yield* Queue.offer(wake, undefined);
								if (header.method === "usage.report") {
									const { seq } = Schema.decodeUnknownSync(Schema.Struct({ seq: Schema.Int }))(
										header.params,
									);
									reports.push(seq);
									if (recording) yield* Queue.offer(wire, seq);
								}
								return { ok: true };
							}),
					});
					let listener = yield* listen;
					const record = {
						mode: "work",
						threadDir,
						runnerInstanceId,
						hostId,
						placementEpoch: 1,
						model,
						replayCassettePath,
						profileId,
						socketPath,
						spawnSecret,
						initialize: {
							kind: "direct",
							role: "assistant",
							title: "Usage",
							projectId: null,
							accountId: null,
							staffId: null,
						},
					};
					const proc = yield* Effect.acquireRelease(
						Effect.sync(() =>
							Bun.spawn(
								[
									process.execPath,
									join(import.meta.dir, "../../apps/cli/src/main.ts"),
									"runner",
									"--thread",
									threadId,
								],
								{
									stdin: new Blob([JSON.stringify(record)]),
									stdout: "pipe",
									stderr: "pipe",
									env: { PATH: process.env.PATH, HOME: home },
								},
							),
						),
						(child) =>
							Effect.promise(async () => {
								if (child.exitCode === null) child.kill("SIGKILL");
								await child.exited;
							}),
					);
					const exit = proc.exited.then(
						async (code) =>
							new Error(`Runner exited with ${code}. ${await new Response(proc.stderr).text()}`),
					);
					const waitForWake = Effect.raceFirst(
						Queue.take(wake),
						Effect.promise(() => exit).pipe(Effect.flatMap(Effect.fail)),
					);
					yield* waitForWake;
					for (let i = 1; i <= count; i++) {
						const reply = yield* listener.callRunner(threadId, "thread.deliver", {
							deliveries: [
								{
									requestId: `request_${i}`,
									kind: "input",
									sender: { type: "device", id: "test" },
									receipt: "settled",
									payload: {
										content: [{ type: "text", text: `Answer question ${i}.` }],
										data: {},
										uploads: [],
										whenBusy: "followUp",
									},
								},
							],
						});
						expect(reply.result).toMatchObject({ results: [{ result: "applied" }] });
						yield* waitForWake;
					}
					expect(reports).toEqual(Array.from({ length: count }, (_, index) => index + 1));
					const ack = (seq: number) =>
						listener.notifyRunner(threadId, "usage.ack", { threadId, seq });
					reports.length = 0;
					recording = true;
					yield* ack(0);
					for (let expected = 1; expected <= 64; expected++)
						expect(yield* Queue.take(wire)).toBe(expected);
					for (let seq = 1; seq <= 64; seq++) {
						yield* ack(seq);
						if (seq === 16) {
							yield* ack(seq);
							yield* ack(3);
						}
					}
					for (let expected = 65; expected <= count; expected++)
						expect(yield* Queue.take(wire)).toBe(expected);
					yield* ack(count);
					expect(reports).toEqual(Array.from({ length: count }, (_, index) => index + 1));
					yield* listener.close;
					reports.length = 0;
					listener = yield* listen;
					expect(yield* Queue.take(wire)).toBe(count);
					yield* ack(40);
					for (let expected = 41; expected <= count; expected++)
						expect(yield* Queue.take(wire)).toBe(expected);
					yield* ack(count);
					const unload = yield* listener.callRunner(threadId, "runner.unload", {
						requestId: "unload",
						reason: "idle",
					});
					expect(unload.result).toMatchObject({ ok: true });
					expect(yield* Effect.promise(() => proc.exited)).toBe(0);
					expect(reports).toEqual([
						count,
						...Array.from({ length: count - 40 }, (_, index) => 41 + index),
					]);
				}),
			).pipe(Effect.timeout(22000)),
		);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}, 30000);
