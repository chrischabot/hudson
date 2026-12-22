import { processExitCodes } from "@hudson/protocol/exit-codes";
import { resolveCliVersion } from "../arguments.ts";
import { runOnboardDoctor } from "../local-doctor.ts";
import { type CliIo, writeErrLine, writeOutLine } from "./support.ts";

export async function runOnboardVerb(
	args: readonly string[],
	io: CliIo,
	signal: AbortSignal,
	version = resolveCliVersion(),
): Promise<number> {
	signal.throwIfAborted();
	const sub = args[0];
	if (sub === "doctor") {
		return runOnboardDoctor(args.slice(1), {
			buildId: version,
			environment: io.env,
			output: (line) => writeOutLine(io, line),
			error: (line) => writeErrLine(io, line),
			signal,
		});
	}
	if (sub === "--help" || sub === "-h" || sub === undefined) {
		writeOutLine(io, "Usage: hudson onboard doctor [--json]");
		return sub === undefined ? processExitCodes.usage : processExitCodes.clean;
	}
	writeErrLine(io, `Unknown onboard subcommand: ${sub}\nUsage: hudson onboard doctor [--json]`);
	return processExitCodes.usage;
}
