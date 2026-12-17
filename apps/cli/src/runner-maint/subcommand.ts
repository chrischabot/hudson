import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { resolveCliVersion } from "../arguments.ts";
import { mapMaintErrorExitCode, matchesThreadDirectory, readStdinText } from "./helpers.ts";
import {
	isHostId,
	isRunnerInstanceId,
	isThreadId,
	MaintSpawnRecordSchema,
	type RunnerMaintIo,
	type RunnerMaintOptions,
} from "./types.ts";

export async function runRunnerSubcommand(
	args: readonly string[],
	io: RunnerMaintIo,
	options: RunnerMaintOptions = {},
): Promise<number> {
	const hasMaint = args.some((arg) => arg === "--maint" || arg.startsWith("--maint="));
	if (hasMaint) {
		const { runRunnerMaintenance } = await import("./maint-dispatch.ts");
		return runRunnerMaintenance(args, io, options);
	}

	let threadArg: string | undefined;
	try {
		const parsed = parseArgs({
			args: [...args],
			options: {
				thread: { type: "string" },
				help: { type: "boolean", short: "h" },
			},
			strict: true,
			allowPositionals: false,
		});
		if (parsed.values.help) {
			io.stdout(
				"Usage: hudson runner --thread <thr_...> | hudson runner --maint <op> [--thread <thr_...>]",
			);
			return processExitCodes.clean;
		}
		threadArg = parsed.values.thread;
	} catch {
		io.stderr(
			"Usage: hudson runner --thread <thr_...> | hudson runner --maint <op> [--thread <thr_...>]",
		);
		return processExitCodes.usage;
	}

	if (threadArg === undefined || !isThreadId(threadArg)) {
		io.stderr("Runner invocation requires a valid --thread <thr_...> identifier.");
		return processExitCodes.usage;
	}

	const rawInput = (await readStdinText(io.stdin)).trim();
	if (rawInput.length === 0) {
		io.stderr("Runner invocation requires a spawn record on stdin.");
		return processExitCodes.usage;
	}

	try {
		const raw: unknown = JSON.parse(rawInput);
		const decoded = Schema.decodeUnknownSync(MaintSpawnRecordSchema)(raw);
		if (
			!isAbsolute(decoded.threadDir) ||
			!isHostId(decoded.hostId) ||
			!isRunnerInstanceId(decoded.runnerInstanceId) ||
			decoded.placementEpoch < 0 ||
			!matchesThreadDirectory(decoded.threadDir, threadArg, decoded.placementEpoch)
		) {
			io.stderr("Thread directory basename does not match --thread argument.");
			return processExitCodes.usage;
		}
		const version = options.version ?? resolveCliVersion();
		if ((decoded.mode ?? "work") === "work") {
			try {
				const { executeNativeWork } = await import("./work-runtime.ts");
				const result = await executeNativeWork(threadArg, decoded, raw, io, options);
				io.stdout(JSON.stringify(result));
				return result.lastOutcome === "model_error"
					? processExitCodes.failed
					: processExitCodes.clean;
			} catch (error) {
				io.stderr(error instanceof Error ? error.message : "Runner work failed");
				if (options.signal?.aborted) return processExitCodes.signal(15);
				if (
					error &&
					typeof error === "object" &&
					"exitCode" in error &&
					typeof error.exitCode === "number"
				)
					return error.exitCode;
				return mapMaintErrorExitCode(error);
			}
		}
		const { executeCheckOp } = await import("./maint-meta.ts");
		const res = await Effect.runPromise(executeCheckOp(threadArg, decoded, version));
		io.stdout(JSON.stringify({ mode: decoded.mode ?? "work", ...res }));
		return processExitCodes.clean;
	} catch (error) {
		io.stderr(error instanceof Error ? error.message : "Invalid runner spawn record.");
		return processExitCodes.usage;
	}
}
