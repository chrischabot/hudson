import { type ChildProcess, spawn } from "node:child_process";
import { closeSync } from "node:fs";
import {
	awaitPidExit,
	killGroupUntilEmptySync,
	readProcessStartInfoSync,
	waitidNoWaitSync,
} from "@hudson/store/proc-lifecycle";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { DetachedCommandTee } from "./command-tee.ts";
import {
	formatStderrWithheldNotice,
	inspectStderrWithholding,
	type StderrWithholdingAssessment,
	scrubEnvSecrets,
} from "./stderr-withhold.ts";

export { inspectStderrWithholding };

export function awaitExternalPidGrace(
	pid: number,
	graceMs: number,
	customProbe: ((pid: number) => Effect.Effect<boolean>) | undefined,
	nowMs: () => number,
	sleep: (d: Duration.Duration) => Effect.Effect<void>,
): Effect.Effect<boolean> {
	if (!customProbe) {
		return Effect.gen(function* () {
			const st = waitidNoWaitSync(pid);
			if (st === "exited" || st === "echild") {
				const info = readProcessStartInfoSync(pid);
				if (!info || info.isZombieOrExiting) return true;
			}
			return yield* awaitPidExit(pid, graceMs);
		});
	}
	return Effect.gen(function* () {
		const deadline = nowMs() + graceMs;
		while (nowMs() < deadline) {
			if (!(yield* customProbe(pid))) return true;
			const slice = Math.min(50, Math.max(1, deadline - nowMs()));
			yield* sleep(Duration.millis(slice));
		}
		return !(yield* customProbe(pid));
	});
}

export function killExternalGroupWithSigkill(
	pgid: number,
	pid: number,
	signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL") => Effect.Effect<boolean>,
	customSignalProbe: unknown,
): Effect.Effect<boolean> {
	if (!customSignalProbe) {
		return Effect.sync(() => killGroupUntilEmptySync(pgid, { leaderPid: pid }));
	}
	return signalGroup(pgid, "SIGKILL");
}

export function awaitReattachedPidExit(
	pid: number,
	customProbe: ((pid: number) => Effect.Effect<boolean>) | undefined,
	shouldContinue: () => boolean,
	sleep: (d: Duration.Duration) => Effect.Effect<void>,
): Effect.Effect<void> {
	if (!customProbe) {
		return Effect.gen(function* () {
			while (shouldContinue()) {
				const st = waitidNoWaitSync(pid);
				if (st === "exited" || st === "echild") {
					const info = readProcessStartInfoSync(pid);
					if (!info || info.isZombieOrExiting) break;
				}
				const exited = yield* awaitPidExit(pid, 30_000);
				if (exited) break;
			}
		});
	}
	return Effect.gen(function* () {
		while (shouldContinue() && (yield* customProbe(pid))) {
			yield* sleep(Duration.millis(50));
		}
	});
}

export function spawnCommandWithPolicy(options: {
	readonly spawnArgv: readonly [string, ...string[]];
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly tee: DetachedCommandTee | undefined;
	readonly withholdStderr: boolean;
}): ChildProcess {
	if (options.tee === undefined) {
		return spawn(options.spawnArgv[0], options.spawnArgv.slice(1), {
			cwd: options.cwd,
			env: options.env,
			detached: true,
			stdio: ["pipe", "pipe", "pipe"],
		});
	}
	const fifoWriteFd = options.tee.openWriteFd();
	try {
		const child = spawn(options.spawnArgv[0], options.spawnArgv.slice(1), {
			cwd: options.cwd,
			env: options.env,
			detached: true,
			stdio: ["pipe", fifoWriteFd, options.withholdStderr ? "pipe" : fifoWriteFd],
		});
		options.tee.notifyChildSpawned();
		return child;
	} finally {
		closeSync(fifoWriteFd);
	}
}

const lifecycleEncoder = new TextEncoder();

export function attachCommandOutputStreams(options: {
	readonly child: ChildProcess;
	readonly tee: DetachedCommandTee | undefined;
	readonly stderrPolicy: StderrWithholdingAssessment;
	readonly spawnEnv: NodeJS.ProcessEnv;
	readonly teeAlreadyRedacts: boolean;
	readonly onChunk: (chunk: Uint8Array) => void;
	readonly onRedactedBytes: (chunk: Uint8Array) => void;
	readonly subscribeSecrets?: (listener: () => void) => () => void;
	readonly snapshotSecrets?: () => readonly import("./command-tee.ts").TeeSecretInput[];
}): (() => void) | undefined {
	if (options.stderrPolicy.withhold) {
		options.child.stderr?.resume();
		options.onChunk(
			lifecycleEncoder.encode(formatStderrWithheldNotice(options.stderrPolicy.reasons)),
		);
	}
	if (options.tee !== undefined) {
		const tee = options.tee;
		tee.stdout?.on("data", (chunk: Buffer) => {
			if (options.teeAlreadyRedacts) {
				options.onRedactedBytes(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
			} else {
				options.onChunk(chunk);
			}
		});
		return options.subscribeSecrets?.(() => {
			tee.updateSecrets(options.snapshotSecrets?.() ?? []);
		});
	}
	options.child.stdout?.on("data", (chunk: Buffer) => options.onChunk(chunk));
	if (!options.stderrPolicy.withhold) {
		options.child.stderr?.on("data", (chunk: Buffer) => {
			options.onChunk(
				lifecycleEncoder.encode(scrubEnvSecrets(chunk.toString("utf8"), options.spawnEnv)),
			);
		});
	}
	return undefined;
}
