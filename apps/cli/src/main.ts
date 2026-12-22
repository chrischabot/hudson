#!/usr/bin/env bun
// invariant(ADR-E06/Ring6A): keep top-level imports in main.ts free of Effect and heavy workspace packages so `hudson --version` stays under <30ms p50 / <40ms p95 and never loads @hudson/ui-tui.
import type { CliIo } from "./commands.ts";
import { CLI_EXIT_CODES, formatVersionText, resolveCliVersion } from "./version.ts";

interface RunCliIo {
	readonly stdin?: CliIo["stdin"];
	readonly stdout?: (chunk: string | Uint8Array) => void;
	readonly stderr?: (chunk: string | Uint8Array) => void;
	readonly env?: NodeJS.ProcessEnv;
	readonly cwd?: string;
	readonly isTty?: boolean;
}

function writeOutSync(io: RunCliIo | undefined, text: string): void {
	if (io?.stdout) io.stdout(text);
	else process.stdout.write(text);
}

function isFastVersionArgs(argv: readonly string[]): "text" | "json" | null {
	if (argv.length === 1 && argv[0] === "--version") return "text";
	if (argv.length === 2 && argv[0] === "--version" && argv[1] === "--json") return "json";
	return null;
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
	const versionMode = isFastVersionArgs(argv);
	if (versionMode !== null) {
		writeOutSync(io, `${formatVersionText(resolveCliVersion(), versionMode === "json")}\n`);
		return CLI_EXIT_CODES.clean;
	}
	if (argv.length === 1 && argv[0] === "--role=whiteboard-mission")
		return (await import("./whiteboard-mission.ts")).serveWhiteboardMission(signal);
	if (argv.length === 1 && argv[0] === "--role=command-tee")
		return (await import("@hudson/runner/command-tee")).runCommandTeeCli();
	if (argv.length === 1 && argv[0] === "--role=sandbox-keeper")
		return (await import("@hudson/policy/sandbox-keeper")).runSandboxKeeperCli();
	if (argv[0] === "--role=broker") {
		if (crashRecords) await recordCrashes("broker");
		return (await import("./broker-process.ts")).runSupervisedBroker(signal);
	}
	const { formatHelpText, parseCommand, usage } = await import("./arguments.ts");
	const parsed = parseCommand(argv);
	const version = resolveCliVersion();

	if (parsed.kind === "version") {
		writeOutSync(io, `${formatVersionText(version, parsed.json)}\n`);
		return CLI_EXIT_CODES.clean;
	}

	if (parsed.kind === "help") {
		writeOutSync(io, `${formatHelpText()}\n`);
		return CLI_EXIT_CODES.clean;
	}

	if (parsed.kind === "usage") {
		const message = `${parsed.reason}\n${usage}\n`;
		if (io?.stderr) io.stderr(message);
		else process.stderr.write(message);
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

	const targetCommand =
		parsed.kind === "tui" || parsed.kind === "onboard" ? parsed.kind : parsed.command;
	if (crashRecords)
		await recordCrashes(targetCommand === "daemon" && parsed.args[0] === "run" ? "daemon" : "cli");
	return dispatchCliCommand(targetCommand, parsed.args, effectiveIo, signal, version);
}

if (import.meta.main) {
	const rawArgv = process.argv.slice(2);
	const fastVersion = isFastVersionArgs(rawArgv);
	if (fastVersion !== null) {
		process.stdout.write(`${formatVersionText(resolveCliVersion(), fastVersion === "json")}\n`);
	} else {
		const controller = new AbortController();
		const interrupt = (): void => {
			controller.abort(new Error("Hudson command interrupted"));
		};
		process.once("SIGINT", interrupt);
		process.once("SIGTERM", interrupt);
		try {
			process.exitCode = await runCli(rawArgv, undefined, controller.signal, true);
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
}
