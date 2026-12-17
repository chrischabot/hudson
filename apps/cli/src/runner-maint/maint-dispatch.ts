import { basename, isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
	isRunnerMaintOperation,
	RUNNER_MAINT_OPERATIONS,
	type RunnerMaintOperation,
	resolveCliVersion,
} from "../arguments.ts";
import {
	makeTaggedMaintError,
	mapMaintErrorExitCode,
	matchesThreadDirectory,
	parseRestoredTimestamp,
	readStdinText,
} from "./helpers.ts";
import {
	executeActivateOp,
	executeExportOp,
	executeForkCopyOp,
	executeImportVerifyOp,
	executeInspectCustodyOp,
	executeOwnerExportOp,
	executeSalvageOp,
} from "./maint-custody.ts";
import {
	executeCapabilitiesOp,
	executeCheckOp,
	executePatchOp,
	executeReleaseOp,
	executeSetEpochOp,
	executeTombstoneOp,
} from "./maint-meta.ts";
import {
	isHostId,
	isRunnerInstanceId,
	isThreadId,
	type MaintSpawnRecord,
	MaintSpawnRecordSchema,
	type RunnerMaintIo,
	type RunnerMaintOptions,
} from "./types.ts";

export async function runRunnerMaintenance(
	args: readonly string[],
	io: RunnerMaintIo,
	options: RunnerMaintOptions = {},
): Promise<number> {
	const version = options.version ?? resolveCliVersion();
	const env = io.env ?? process.env;

	let maintRaw: string | undefined;
	let threadRaw: string | undefined;
	let restoredRaw: string | undefined;

	try {
		const parsed = parseArgs({
			args: [...args],
			options: {
				maint: { type: "string" },
				thread: { type: "string" },
				restored: { type: "string" },
			},
			strict: true,
			allowPositionals: false,
		});
		maintRaw = parsed.values.maint;
		threadRaw = parsed.values.thread;
		restoredRaw = parsed.values.restored;
	} catch {
		io.stderr("Usage: hudson runner --maint <op> [--thread <thr_...>] [--restored <ms|iso>]");
		return processExitCodes.usage;
	}

	if (maintRaw === undefined || !isRunnerMaintOperation(maintRaw)) {
		io.stderr(
			`Unknown or missing maintenance operation. Supported operations (${RUNNER_MAINT_OPERATIONS.length}): ${RUNNER_MAINT_OPERATIONS.join(", ")}`,
		);
		return processExitCodes.usage;
	}

	const op: RunnerMaintOperation = maintRaw;

	if (restoredRaw !== undefined && op !== "set-epoch") {
		io.stderr("The --restored flag is only valid with --maint set-epoch.");
		return processExitCodes.usage;
	}

	const restoredMs = restoredRaw !== undefined ? parseRestoredTimestamp(restoredRaw) : undefined;
	if (restoredRaw !== undefined && restoredMs === undefined) {
		io.stderr(`Invalid --restored timestamp: ${restoredRaw}`);
		return processExitCodes.usage;
	}

	if (op === "capabilities") {
		const payload = await Effect.runPromise(executeCapabilitiesOp(version));
		io.stdout(JSON.stringify(payload));
		return processExitCodes.clean;
	}

	if (threadRaw === undefined || !isThreadId(threadRaw)) {
		io.stderr(`Maintenance operation '${op}' requires a valid --thread <thr_...> identifier.`);
		return processExitCodes.usage;
	}

	let record: MaintSpawnRecord;
	try {
		const rawInput = (await readStdinText(io.stdin)).trim();
		if (rawInput.length === 0 || rawInput.includes("\n")) {
			throw makeTaggedMaintError("usage", "Expected a single-line JSON spawn record on stdin.");
		}
		const decoded = Schema.decodeUnknownSync(MaintSpawnRecordSchema)(JSON.parse(rawInput));
		if (
			!isAbsolute(decoded.threadDir) ||
			!isHostId(decoded.hostId) ||
			!isRunnerInstanceId(decoded.runnerInstanceId) ||
			decoded.placementEpoch < 1
		) {
			throw makeTaggedMaintError("usage", "Spawn record failed host/runner/path validation.");
		}
		if (
			op !== "import-verify" &&
			op !== "salvage" &&
			!matchesThreadDirectory(decoded.threadDir, threadRaw, decoded.placementEpoch)
		) {
			throw makeTaggedMaintError(
				"usage",
				`Spawn record threadDir basename does not match --thread ${threadRaw}.`,
			);
		}
		if (
			op === "salvage" &&
			basename(decoded.threadDir) !== threadRaw &&
			!basename(decoded.threadDir).startsWith(`${threadRaw}-`)
		) {
			throw makeTaggedMaintError(
				"usage",
				`Salvage threadDir basename does not belong to --thread ${threadRaw}.`,
			);
		}
		record = decoded;
	} catch (error) {
		io.stderr(
			error instanceof Error
				? `Invalid maintenance spawn record: ${error.message}`
				: "Invalid maintenance spawn record.",
		);
		return processExitCodes.usage;
	}

	const runEffect = (): Effect.Effect<Readonly<Record<string, unknown>>, unknown> => {
		switch (op) {
			case "fork-copy":
				return executeForkCopyOp(threadRaw, record, version);
			case "patch":
				return executePatchOp(threadRaw, record, version);
			case "release":
				return executeReleaseOp(threadRaw, record, version);
			case "tombstone":
				return executeTombstoneOp(threadRaw, record, version);
			case "check":
				return executeCheckOp(threadRaw, record, version);
			case "export":
				return executeExportOp(threadRaw, record, version);
			case "import-verify":
				return executeImportVerifyOp(threadRaw, record);
			case "inspect-custody":
				return executeInspectCustodyOp(threadRaw, record);
			case "salvage":
				return executeSalvageOp(threadRaw, record, env);
			case "owner-export":
				return executeOwnerExportOp(threadRaw, record, version);
			case "set-epoch":
				return executeSetEpochOp(threadRaw, record, version, restoredMs);
			case "activate":
				return executeActivateOp(threadRaw, record, version);
		}
	};

	const result = await Effect.runPromise(
		runEffect().pipe(
			Effect.map((payload) => ({ ok: true as const, payload })),
			Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
		),
	);

	if (!result.ok) {
		const message = result.error instanceof Error ? result.error.message : String(result.error);
		io.stderr(message);
		return mapMaintErrorExitCode(result.error);
	}

	io.stdout(JSON.stringify(result.payload));
	return processExitCodes.clean;
}
