import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAccessContract } from "@hudson/policy/access";
import {
	compileAccessContractProfile,
	defaultProtectedRoots,
	PROTECTED_HOME_RELATIVE_PATHS,
} from "@hudson/policy/profiles";
import { localPolicySnapshot } from "@hudson/policy/service";
import type { CompiledProfile } from "@hudson/policy/types";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { ROOT_CONVERSATION_ID } from "@hudson/protocol/ids";
import { openThreadJournal, type ThreadJournalService } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { makeRunnerPolicy } from "./runner-ports/policy.ts";
import type { CliIo } from "./verbs/support.ts";

const HOOK_WARMUP = 1000;
const HOOK_SAMPLES = 5000;
const SPAWN_WARMUP = 6;
const SPAWN_SAMPLES = 100;
const THREAD = "thr_01KAGRXA9KKY3A39WQY1K4AX6A";
const COMMAND = "exec /bin/cat measurement.txt";

const percentile = (samples: readonly number[], fraction: number) => {
	const sorted = [...samples].sort((left, right) => left - right);
	return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0;
};

const elapsedMicros = (start: bigint) =>
	Clock.currentTimeNanos.pipe(Effect.map((end) => Number(end - start) / 1000));

const runnerPolicy = (
	journal: ThreadJournalService,
	paths: { readonly workspace: string; readonly home: string; readonly root: string },
	snapshot: ReturnType<typeof localPolicySnapshot>,
	counters: { snapshotReads: number; externalEffects: number },
) => {
	const input = {
		threadId: THREAD,
		workspace: paths.workspace,
		home: paths.home,
		hudsonHome: paths.root,
		connected: () => true,
		ask: (method: string) =>
			Effect.sync(() => {
				if (method === "policy.snapshot.get") {
					counters.snapshotReads++;
					return Option.some<unknown>({ ...snapshot, hasRunOverrides: false });
				}
				counters.externalEffects++;
				return Option.none<unknown>();
			}),
		notify: () =>
			Effect.sync(() => {
				counters.externalEffects++;
			}),
		runOf: () => Effect.succeed(undefined),
		journal,
	};
	return makeRunnerPolicy(input);
};

const measureHook = (journal: ThreadJournalService, paths: Parameters<typeof runnerPolicy>[1]) =>
	Effect.gen(function* () {
		const counters = { snapshotReads: 0, externalEffects: 0 };
		const snapshot = localPolicySnapshot({
			rev: 1,
			agent: { id: THREAD, kind: "thread" },
			access: { setting: { level: "full" }, selfChange: "allow", absent: [] },
			sandbox: null,
			attached: true,
			localGroups: true,
			interfaceLanguages: ["en"],
		});
		const beforeTool = runnerPolicy(journal, paths, snapshot, counters).hooks.beforeTool;
		if (beforeTool === undefined)
			return yield* Effect.fail(new Error("The runner policy has no beforeTool hook."));
		const samples: number[] = [];
		for (let index = 0; index < HOOK_WARMUP + HOOK_SAMPLES; index++) {
			const start = yield* Clock.currentTimeNanos;
			const verdict = yield* beforeTool({
				conversationId: ROOT_CONVERSATION_ID,
				taskId: index + 1,
				callId: `read-${index}`,
				toolName: "read",
				args: { path: "measurement.txt" },
				replayClass: "read",
			});
			const micros = yield* elapsedMicros(start);
			if (verdict.action !== "run")
				return yield* Effect.fail(
					new Error(`The no-rule policy hook answered ${verdict.action} for a read.`),
				);
			if (index >= HOOK_WARMUP) samples.push(micros);
		}
		if (counters.externalEffects !== 0 || snapshot.rules.length !== 0)
			return yield* Effect.fail(new Error("The no-rule policy hook reached an effect port."));
		return {
			hookWarmup: HOOK_WARMUP,
			observedCalls: HOOK_WARMUP + HOOK_SAMPLES,
			snapshotReads: counters.snapshotReads,
			externalEffects: counters.externalEffects,
			ownerRules: snapshot.rules.length,
			p50Us: percentile(samples, 0.5),
			p95Us: percentile(samples, 0.95),
			noRuleHookUs: samples,
		};
	});

const measureSpawn = (
	journal: ThreadJournalService,
	paths: Parameters<typeof runnerPolicy>[1] & { readonly temporary: string },
	profile: CompiledProfile,
	mechanism: "seatbelt" | "bwrap",
) =>
	Effect.gen(function* () {
		const snapshot = localPolicySnapshot({
			rev: 1,
			agent: { id: THREAD, kind: "thread" },
			access: { setting: { level: "workspace" }, selfChange: "allow", absent: [] },
			sandbox: profile,
			attached: true,
			localGroups: true,
			interfaceLanguages: ["en"],
		});
		const policy = runnerPolicy(journal, paths, snapshot, { snapshotReads: 0, externalEffects: 0 });
		const marker = mechanism === "seatbelt" ? /\bsandbox-exec\b/u : /\bbwrap\b/u;
		const output = join(paths.root, "out.log");
		const env = {
			HOME: paths.home,
			TMPDIR: paths.temporary,
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			LANG: "C",
		};
		let checked = 0;
		let verifiedOutputs = 0;
		const invoke = (managed: boolean, expected: string, measured: boolean) =>
			Effect.gen(function* () {
				writeFileSync(output, "", { mode: 0o600 });
				const start = yield* Clock.currentTimeNanos;
				const argv = managed
					? yield* policy
							.sandboxCommand(COMMAND, paths.workspace)
							.pipe(Effect.mapError((message) => new Error(message)))
					: (["/bin/sh", "-c", COMMAND] as const);
				if (argv === undefined)
					return yield* Effect.fail(new Error("The managed profile produced no sandbox argv."));
				const code = yield* Effect.promise(() => {
					const child = Bun.spawn([...argv], {
						cwd: paths.workspace,
						env,
						stdin: "ignore",
						stdout: Bun.file(output),
						stderr: Bun.file(output),
					});
					return child.exited;
				});
				const micros = yield* elapsedMicros(start);
				const text = readFileSync(output, "utf8");
				if (code !== 0 || text !== expected)
					return yield* Effect.fail(
						new Error(
							`The ${managed ? "sandboxed" : "direct"} spawn exited ${code} with ${JSON.stringify(text.slice(0, 200))}.`,
						),
					);
				verifiedOutputs++;
				if (managed && measured) {
					if (!argv.some((part) => marker.test(part)))
						return yield* Effect.fail(
							new Error(`The sandboxed spawn did not run under ${mechanism}.`),
						);
					checked++;
				}
				return micros / 1000;
			});
		const pairs: { first: "managed" | "direct"; directMs: number; managedMs: number }[] = [];
		for (let index = 0; index < SPAWN_WARMUP + SPAWN_SAMPLES; index++) {
			const expected = crypto.randomUUID();
			writeFileSync(join(paths.workspace, "measurement.txt"), expected);
			const managedFirst = index % 2 === 1;
			const measured = index >= SPAWN_WARMUP;
			const first = yield* invoke(managedFirst, expected, measured);
			const second = yield* invoke(!managedFirst, expected, measured);
			if (measured)
				pairs.push({
					first: managedFirst ? "managed" : "direct",
					directMs: managedFirst ? second : first,
					managedMs: managedFirst ? first : second,
				});
		}
		return { mechanism, spawnWarmup: SPAWN_WARMUP, checked, verifiedOutputs, pairs };
	});

export async function runPolicyBudgets(io: CliIo, signal: AbortSignal) {
	const platform = process.platform;
	if (platform !== "darwin" && platform !== "linux") {
		io.stderr("Policy budgets are measured on macOS or Linux only.\n");
		return processExitCodes.incompatible;
	}
	const root = realpathSync(mkdtempSync(join(tmpdir(), "hudson-policy-budget-")));
	try {
		const paths = {
			root,
			workspace: join(root, "workspace"),
			temporary: join(root, "tmp"),
			home: join(root, "home"),
		};
		for (const dir of [paths.workspace, paths.temporary, paths.home])
			mkdirSync(dir, { mode: 0o700 });
		const userHome = homedir();
		const profile = await compileAccessContractProfile(
			resolveAccessContract({ thread: { level: "workspace" }, work: "coding", available: [] }),
			{
				workspace: paths.workspace,
				temporary: paths.temporary,
				caches: [],
				credentialPaths: PROTECTED_HOME_RELATIVE_PATHS.map((path) => join(userHome, path)),
				protectedWritePaths: defaultProtectedRoots(userHome, [paths.workspace]),
			},
			signal,
		);
		if (profile === null) {
			io.stderr("The workspace access level compiled to no managed sandbox profile.\n");
			return processExitCodes.incompatible;
		}
		const result = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openThreadJournal({
						directory: join(root, "thread"),
						runner: {
							hostId: "policy-budget",
							runnerInstanceId: "policy-budget",
							runnerVersion: "policy-budget",
						},
						create: true,
						init: {
							threadId: THREAD,
							kind: "direct",
							role: "coding",
							compactionProfile: "coding",
							accessJson: "{}",
							hostId: "policy-budget",
							placementEpoch: 1,
							createdMs: yield* Clock.currentTimeMillis,
						},
					});
					const hook = yield* measureHook(journal, paths);
					const spawn = yield* measureSpawn(
						journal,
						paths,
						profile,
						platform === "darwin" ? "seatbelt" : "bwrap",
					);
					return { hook, spawn };
				}),
			),
			{ signal },
		);
		io.stdout(`${JSON.stringify(result)}\n`);
		return processExitCodes.clean;
	} catch (error) {
		io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
		return processExitCodes.failed;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
