import * as Schema from "effect/Schema";
import { HOST_CALL_ERROR_CODES, HostCallError, type HostCallErrorCode } from "./errors.ts";

const RUNNER_CODE_ALIASES: Readonly<Record<string, HostCallErrorCode>> = {
	parse_error: "invalid",
	invalid_request: "invalid",
	protocol_error: "invalid",
	method_unavailable: "unsupported",
	version_unsupported: "unsupported",
	not_authenticated: "not_authorised",
	commands_running: "busy",
	migration_conflict: "conflict",
	superseded: "stale_owner",
};

const hostCodes: ReadonlySet<string> = new Set(HOST_CALL_ERROR_CODES);
const isHostCode = (code: string): code is HostCallErrorCode => hostCodes.has(code);

const RunnerFault = Schema.Struct({
	message: Schema.optionalKey(Schema.String),
	data: Schema.optionalKey(Schema.Struct({ code: Schema.optionalKey(Schema.String) })),
});

export const hostErrorFromRunnerFault = (error: unknown): HostCallError => {
	const fault = Schema.decodeUnknownOption(RunnerFault)(error);
	const runnerCode = fault._tag === "Some" ? fault.value.data?.code : undefined;
	return new HostCallError({
		code:
			runnerCode === undefined
				? "unavailable"
				: isHostCode(runnerCode)
					? runnerCode
					: (RUNNER_CODE_ALIASES[runnerCode] ?? "unavailable"),
		message: (fault._tag === "Some" ? fault.value.message : undefined) ?? "Runner RPC call failed",
		...(runnerCode !== undefined ? { details: { runnerCode } } : {}),
	});
};
