import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { type DaemonRuntimeHandle, startDaemonRuntime } from "@hudson/host/daemon";
import { RP_PROTOCOL_VERSION } from "@hudson/protocol/rp";
import { connectUnixSocketPort, createRunnerLink } from "@hudson/runner/rp";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

interface Money {
	readonly minor: number;
	readonly currency: string;
}

interface SpendInput {
	readonly threadId: string;
	readonly effectKey: string;
	readonly merchant: string;
	readonly what: string;
	readonly amount: Money;
	readonly outcome: "done" | "failed";
}

export async function startSpendHost() {
	const root = mkdtempSync(join(tmpdir(), "hh-spend-"));
	const scope = await Effect.runPromise(Scope.make());
	const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
		Effect.runPromise(effect.pipe(Scope.provide(scope)));
	const process_ = { bootId: "", processStart: "" };
	const runtime: DaemonRuntimeHandle = await run(
		startDaemonRuntime({
			homePath: join(root, "home"),
			version: "1.0.0",
			reconcileIntervalMs: 60_000,
			diskPressureIntervalMs: 60_000,
			deliveryPollIntervalMs: 60_000,
			schedulerIntervalMs: 60_000,
			autoSpawnRunners: false,
			spawner: () =>
				Effect.succeed({
					pid: process.pid,
					bootId: process_.bootId,
					processStart: process_.processStart,
					exited: new Promise<number>(() => {}),
					stderrTail: () => "",
					kill: () => {},
					isAlive: () => true,
				}),
		}),
	);
	process_.bootId = runtime.identity.bootId;
	process_.processStart = runtime.identity.processStart;
	const owner = openOwnerSocket({
		ownerSock: runtime.discovery.ownerSock,
		ownerToken: runtime.discovery.ownerToken ?? "",
	});
	const runners = new Map<
		string,
		(method: string, params: Readonly<Record<string, unknown>>) => Promise<unknown>
	>();

	const runnerFor = async (threadId: string) => {
		const existing = runners.get(threadId);
		if (existing) return existing;
		const created = await owner("thread.create", { threadId, title: `Spend ${threadId}` });
		const spawned = await run(
			runtime.runners.spawnRunner({
				threadId,
				mode: "work",
				placementEpoch: 1,
				directoryPath: (created.thread as { readonly directory_path: string }).directory_path,
			}),
		);
		const link = await run(
			Effect.gen(function* () {
				const port = yield* connectUnixSocketPort(runtime.layout.runnerSock);
				return yield* createRunnerLink({
					port,
					onRequest: () => Effect.succeed({ result: { ok: true } }),
				});
			}),
		);
		const call = (method: string, params: Readonly<Record<string, unknown>>) =>
			run(
				link
					.call(method, params)
					.pipe(Effect.map((reply) => (reply.header as { readonly result: unknown }).result)),
			);
		await call("runner.hello", {
			rp: [RP_PROTOCOL_VERSION],
			runnerInstanceId: spawned.record.runner_instance_id,
			threadId,
			secret: spawned.secret,
			pid: spawned.record.pid,
			bootId: spawned.record.boot_id,
			processStart: spawned.record.process_start,
			writerEpoch: spawned.record.writer_epoch,
			placementEpoch: spawned.record.placement_epoch,
			mode: "work",
		});
		runners.set(threadId, call);
		return call;
	};

	return {
		owner,
		allowSpend: (input: {
			readonly id: string;
			readonly merchant: string;
			readonly perAction: Money;
		}) =>
			owner("preauth.set", {
				preauth: {
					id: input.id,
					kind: "spend",
					scope: { kind: "account" },
					statement: `Preauthorise ${input.merchant} up to ${input.perAction.minor} ${input.perAction.currency} minor units per order.`,
					merchants: [input.merchant],
					perAction: input.perAction,
					source: { kind: "settings" },
					createdAt: new Date().toISOString(),
				},
			}),
		recordSpend: async (input: SpendInput) => {
			const call = await runnerFor(input.threadId);
			const decision = await call("policy.spend.authorise", {
				threadId: input.threadId,
				effectKey: input.effectKey,
				merchant: input.merchant,
				what: input.what,
				amount: input.amount,
				requestId: mintUuidv7Sync(),
			});
			await call("policy.settlement.apply", {
				requestId: mintUuidv7Sync(),
				id: input.effectKey,
				target: input.threadId,
				channel: "policy.settlement",
				body: {
					thread: input.threadId,
					effectKey: input.effectKey,
					conversation: 1,
					task: 1,
					settlement:
						input.outcome === "done"
							? { kind: "done", receipt: { order: input.effectKey } }
							: { kind: "failed", reason: "The merchant declined the card." },
				},
			});
			return decision;
		},
		stop: async () => {
			await run(runtime.shutdown("stop"));
			await Effect.runPromise(Scope.close(scope, Exit.void));
			rmSync(root, { recursive: true, force: true });
		},
	};
}
