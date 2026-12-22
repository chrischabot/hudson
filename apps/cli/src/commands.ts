import { lstatSync } from "node:fs";
import { connect } from "node:net";
import { basename, isAbsolute } from "node:path";
import { resolveHostLayout } from "@hudson/host/layout";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { type BaselineCliRootVerb, CLI_VERB_DESCRIPTORS, resolveCliVersion } from "./arguments.ts";
import { resolveHudsonHomeFromEnv, runLocalDoctor } from "./local-doctor.ts";
import { usageText } from "./usage.ts";
import {
	type CliIo,
	emitOutput,
	hasFlag,
	isThreadId,
	readFlagValue,
	writeErrLine,
	writeOutLine,
} from "./verbs/support.ts";

export {
	type CliIo,
	createProcessCliIo,
	runChildPipe,
} from "./verbs/support.ts";

import { followThreadFeed } from "./thread-feed.ts";

const verbHelp = (command: BaselineCliRootVerb | "tui") =>
	`${usageText(command)}\n\n${CLI_VERB_DESCRIPTORS.find((d) => d.name === command)?.summary ?? ""}`.trimEnd();

async function handleTuiVerb(
	args: readonly string[],
	io: CliIo,
	signal: AbortSignal,
): Promise<number> {
	signal.throwIfAborted();
	const json = hasFlag(args, "--json");
	const headless = hasFlag(args, "--headless") || !io.isTty;
	const dbPath = readFlagValue(args, "--db");
	const threadId = readFlagValue(args, "--thread");
	const colsRaw = readFlagValue(args, "--cols");
	const rowsRaw = readFlagValue(args, "--rows");
	const cols = colsRaw !== undefined ? Number.parseInt(colsRaw, 10) : 120;
	const rows = rowsRaw !== undefined ? Number.parseInt(rowsRaw, 10) : 36;

	if (hasFlag(args, "--help") || hasFlag(args, "-h")) {
		writeOutLine(io, verbHelp("tui"));
		return processExitCodes.clean;
	}
	if (!Number.isSafeInteger(cols) || cols < 20 || !Number.isSafeInteger(rows) || rows < 6) {
		writeErrLine(io, "Invalid terminal dimensions for hudson tui (minimum 20x6).");
		return processExitCodes.usage;
	}

	// invariant(ADR-E06/Ring6A): @hudson/ui-tui and @opentui/core are loaded exclusively on dynamic `hudson tui` dispatch.
	const tuiModule = await import("@hudson/ui-tui");

	const follow = hasFlag(args, "--follow");
	const submit = readFlagValue(args, "--submit");
	if (follow && (!json || !dbPath || !threadId)) {
		writeErrLine(io, "--follow requires --json, --db and --thread.");
		return processExitCodes.usage;
	}
	const resizeArg = readFlagValue(args, "--resize");
	const resize = resizeArg?.match(/^(\d+)x(\d+)$/u);
	const resizeWidth = Number(resize?.[1]);
	const resizeHeight = Number(resize?.[2]);
	if (
		(follow && !headless) ||
		(submit !== undefined && (!threadId || !submit.trim() || !headless)) ||
		(resizeArg !== undefined &&
			(!headless ||
				!Number.isSafeInteger(resizeWidth) ||
				resizeWidth < 20 ||
				!Number.isSafeInteger(resizeHeight) ||
				resizeHeight < 6))
	) {
		writeErrLine(io, "Headless playback requires valid thread, submission and resize arguments.");
		return processExitCodes.usage;
	}
	if (!headless) {
		if (threadId !== undefined && !isThreadId(threadId)) {
			writeErrLine(io, `Not a thread id: ${threadId}`);
			return processExitCodes.usage;
		}
		const exit = await Effect.runPromiseExit(
			tuiModule.runHudsonTui({
				...(dbPath !== undefined ? { sqlitePath: dbPath } : {}),
				...(colsRaw !== undefined || rowsRaw !== undefined
					? {
							initialSize: {
								cols: colsRaw !== undefined ? cols : (process.stdout.columns ?? cols),
								rows: rowsRaw !== undefined ? rows : (process.stdout.rows ?? rows),
							},
						}
					: {}),
				daemonJsonPath: resolveHostLayout(resolveHudsonHomeFromEnv(io.env)).daemonJson,
				threadId,
			}),
		);
		if (Exit.isSuccess(exit)) return processExitCodes.clean;
		const failure = Cause.squash(exit.cause);
		writeErrLine(io, `${failure instanceof Error ? failure.message : String(failure)}.`);
		return processExitCodes.serviceUnavailable;
	}

	const summary = await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const { app, io: mockIo } = yield* tuiModule.createHeadlessHudsonTuiApp({
					...(dbPath !== undefined ? { sqlitePath: dbPath } : {}),
					initialSize: { cols, rows },
				});
				if (threadId !== undefined) {
					yield* app.selectThread(threadId);
				}
				if (submit !== undefined && threadId) yield* app.submitComposer({ text: submit, threadId });
				const terminal = yield* tuiModule.mountHudsonTuiTest(app, { width: cols, height: rows });
				if (follow && threadId) {
					writeOutLine(
						io,
						JSON.stringify({ event: "ready", pid: process.pid, lease: yield* app.lease.current() }),
					);
					yield* Effect.promise(() =>
						followThreadFeed(app.persistence, app.scope, threadId, signal, async (event, seq) => {
							if (event.kind === "history")
								await Effect.runPromise(app.ingestTranscriptEntries(threadId, event.entries));
							if (event.kind === "delta")
								await Effect.runPromise(app.appendStreamingDelta(threadId, event.text));
							if (event.kind !== "end") {
								const frame = await Effect.runPromise(terminal.render);
								writeOutLine(io, JSON.stringify({ event: "frame", seq, frame }));
							}
						}),
					);
				}
				const frame = yield* terminal.render;
				const snap = yield* app.snapshot();
				if (resize) {
					yield* app.resize(resizeWidth, resizeHeight);
					yield* terminal.resize(resizeWidth, resizeHeight);
				}
				const resizedFrame = resize ? yield* terminal.render : undefined;
				const lifecycleBeforeRestore = yield* app.lifecycle.current();
				const restored = yield* app.lifecycle.restore("SIGINT");
				return {
					ownerId: app.ownerId,
					role: snap.lease.role,
					electionGeneration: snap.lease.electionGeneration,
					dimensions: snap.dimensions,
					activeThreadId: snap.activeThreadId,
					frameLines: frame.split("\n").length,
					frame,
					...(resizedFrame !== undefined ? { resizedFrame } : {}),
					phaseBeforeRestore: lifecycleBeforeRestore.phase,
					restoredPhase: restored.phase,
					rawModeAfterRestore: mockIo.isRawMode(),
				};
			}),
		),
	);

	emitOutput(
		io,
		json,
		{ mode: "tui", headless: true, ...summary },
		`Hudson TUI headless session completed (${summary.dimensions.cols}x${summary.dimensions.rows}, phase=${summary.restoredPhase}).`,
	);
	return processExitCodes.clean;
}

export async function dispatchCliCommand(
	command: BaselineCliRootVerb | "tui" | "onboard",
	args: readonly string[],
	io: CliIo,
	signal: AbortSignal,
	version = resolveCliVersion(),
): Promise<number> {
	signal.throwIfAborted();

	if (command === "tui") {
		return handleTuiVerb(args, io, signal);
	}

	if (command === "onboard") {
		const { runOnboardVerb } = await import("./verbs/onboard.ts");
		return runOnboardVerb(args, io, signal, version);
	}

	if (command === "runner") {
		const { runRunnerSubcommand } = await import("./runner-maint.ts");
		return runRunnerSubcommand(
			args,
			{
				stdin: io.stdin,
				stdout: (line) => writeOutLine(io, line),
				stderr: (line) => writeErrLine(io, line),
				env: io.env,
			},
			{ signal, version },
		);
	}

	if (command === "codex-token" && args[0] === "--socket") {
		const path = args[1];
		if (
			args.length !== 2 ||
			!path ||
			!isAbsolute(path) ||
			!/^codex-token-[0-9a-f]{16}\.sock$/u.test(basename(path))
		)
			return processExitCodes.usage;
		try {
			const info = lstatSync(path);
			if (
				io.isTty ||
				!info.isSocket() ||
				(info.mode & 0o077) !== 0 ||
				(process.getuid && info.uid !== process.getuid())
			)
				throw new Error();
			const { isSubscriptionToken } = await import("@hudson/inference/types");
			const token = await new Promise<string>((resolve, reject) => {
				const socket = connect({ path, signal });
				let data = "";
				socket.setEncoding("utf8");
				socket.setTimeout(5000, () => socket.destroy(new Error("Credential socket timed out")));
				socket.on("data", (chunk) => {
					data += chunk;
					if (data.length > 65536) socket.destroy(new Error("Credential frame too large"));
				});
				socket.once("error", reject);
				socket.once("end", () => {
					try {
						const parsed = JSON.parse(data);
						if (!isSubscriptionToken(parsed.access_token)) throw new Error();
						resolve(parsed.access_token);
					} catch {
						reject(new Error("Invalid credential frame"));
					}
				});
			});
			writeOutLine(io, token);
			return processExitCodes.clean;
		} catch {
			writeErrLine(io, "Subscription grant unavailable.");
			return processExitCodes.failed;
		}
	}
	if (command === "doctor") {
		if (args[0] === "inference" && args.includes("--live"))
			return (await import("./doctor-live.ts")).runLiveInferenceDoctor(args, io, signal);
		return runLocalDoctor(args, {
			buildId: version,
			environment: io.env,
			output: (line) => writeOutLine(io, line),
			error: (line) => writeErrLine(io, line),
			signal,
		});
	}

	if (command === "sqlite-reader") {
		if (args.length > 0) {
			writeErrLine(io, "Usage: hudson sqlite-reader (takes no arguments)");
			return processExitCodes.usage;
		}
		const { runSqliteReaderChildEntrypoint } = await import("@hudson/store/reader-child");
		return runSqliteReaderChildEntrypoint();
	}

	const json = hasFlag(args, "--json");
	const home = resolveHudsonHomeFromEnv(io.env);
	const layout = resolveHostLayout(home);

	if (hasFlag(args, "--help") || hasFlag(args, "-h")) {
		writeOutLine(io, verbHelp(command));
		return processExitCodes.clean;
	}

	const { CLI_VERBS } = await import("./verbs/registry.ts");
	return CLI_VERBS[command]({ command, args, io, signal, version, json, home, layout });
}
