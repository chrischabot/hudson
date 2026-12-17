#!/usr/bin/env bun
// invariant(ADR-E06/Ring6A): keep top-level imports in main.ts free of Effect and heavy workspace packages so `hudson --version` stays under <30ms p50 / <40ms p95 and never loads @hudson/ui-tui.
import {
	CLI_EXIT_CODES,
	formatHelpText,
	formatVersionText,
	parseCommand,
	resolveCliVersion,
	usage,
} from "./arguments.ts";
import type { CliIo } from "./commands.ts";

interface RunCliIo {
	readonly stdin?: CliIo["stdin"];
	readonly stdout?: (chunk: string | Uint8Array) => void;
	readonly stderr?: (chunk: string | Uint8Array) => void;
	readonly env?: NodeJS.ProcessEnv;
	readonly cwd?: string;
	readonly isTty?: boolean;
}

async function writeOut(io: RunCliIo | undefined, text: string): Promise<void> {
	if (io?.stdout) io.stdout(text);
	else await Bun.write(Bun.stdout, text);
}

async function recordCrashes(crashed: "daemon" | "broker" | "cli"): Promise<void> {
	const [{ installCrashRecorder }, { resolveHudsonHomeFromEnv }] = await Promise.all([
		import("@hudson/telemetry/crash-record"),
		import("./local-doctor.ts"),
	]);
	installCrashRecorder(resolveHudsonHomeFromEnv(), crashed);
}

export async function runCli(
	argv: readonly string[],
	io?: RunCliIo,
	signal: AbortSignal = new AbortController().signal,
	crashRecords = false,
): Promise<number> {
	if (argv.length === 1 && argv[0] === "--role=whiteboard-mission")
		return (await import("./whiteboard-mission.ts")).serveWhiteboardMission(signal);
	if (argv[0] === "--role=broker") {
		if (crashRecords) await recordCrashes("broker");
		return (await import("./broker-process.ts")).runSupervisedBroker(signal);
	}
	const parsed = parseCommand(argv);
	const version = resolveCliVersion();

	if (parsed.kind === "version") {
		await writeOut(io, `${formatVersionText(version, parsed.json)}\n`);
		return CLI_EXIT_CODES.clean;
	}

	if (parsed.kind === "help") {
		await writeOut(io, `${formatHelpText()}\n`);
		return CLI_EXIT_CODES.clean;
	}

	if (parsed.kind === "usage") {
		const message = `${parsed.reason}\n${usage}\n`;
		if (io?.stderr) io.stderr(message);
		else await Bun.write(Bun.stderr, message);
		return parsed.exitCode;
	}

	const { createProcessCliIo, dispatchCliCommand } = await import("./commands.ts");
	const baseIo = createProcessCliIo();
	const effectiveIo: CliIo = {
		stdin: io?.stdin ?? baseIo.stdin,
		stdout: io?.stdout ?? baseIo.stdout,
		stderr: io?.stderr ?? baseIo.stderr,
		env: io?.env ?? baseIo.env,
		cwd: io?.cwd ?? baseIo.cwd,
		isTty: io?.isTty ?? baseIo.isTty,
	};

	const targetCommand = parsed.kind === "tui" ? "tui" : parsed.command;
	if (crashRecords)
		await recordCrashes(targetCommand === "daemon" && parsed.args[0] === "run" ? "daemon" : "cli");
	return dispatchCliCommand(targetCommand, parsed.args, effectiveIo, signal, version);
}

if (import.meta.main) {
	const controller = new AbortController();
	const interrupt = (): void => {
		controller.abort(new Error("Hudson command interrupted"));
	};
	process.once("SIGINT", interrupt);
	process.once("SIGTERM", interrupt);
	try {
		process.exitCode = await runCli(process.argv.slice(2), undefined, controller.signal, true);
	} catch (error) {
		if (controller.signal.aborted) {
			process.exitCode = CLI_EXIT_CODES.sigint;
		} else {
			process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = CLI_EXIT_CODES.failed;
		}
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", interrupt);
	}
}
