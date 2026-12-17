import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RequestId } from "@hudson/protocol/ids";
import { formatUuidv7 } from "@hudson/shared/identity";
import * as Schema from "effect/Schema";
import { formatLocalCrashRecord } from "./product.ts";
import { createRedactor } from "./redact.ts";

declare const HUDSON_COMMIT: string | undefined;

export type RecordedCrashProcess = "daemon" | "broker" | "cli";

export const INDUCE_CRASH_ENV = "HUDSON_INDUCE_CRASH";

const COMPILED_ROOT = "/$bunfs/";

const decodeRequestId = Schema.decodeUnknownSync(RequestId);

export function runningBuildId(): string {
	if (typeof HUDSON_COMMIT === "string" && /^[0-9a-f]{40}$/u.test(HUDSON_COMMIT))
		return HUDSON_COMMIT;
	if (import.meta.path.startsWith(COMPILED_ROOT))
		return createHash("sha256").update(readFileSync(process.execPath)).digest("hex");
	return "source";
}

const crashText = (error: unknown) =>
	error instanceof Error
		? (error.stack ?? `${error.name}: ${error.message}`)
		: `Uncaught ${String(error)}`;

export function writeCrashRecord(
	home: string,
	crashed: RecordedCrashProcess,
	error: unknown,
	exitCode: number,
): string {
	const occurredAt = Date.now();
	const record = formatLocalCrashRecord(
		{
			requestId: decodeRequestId(
				formatUuidv7(BigInt(occurredAt), BigInt(`0x${randomBytes(10).toString("hex")}`)),
			),
			occurredAt,
			process: crashed,
			exitCode,
			signal: null,
			buildId: runningBuildId(),
			stderr: crashText(error),
			pid: process.pid,
		},
		createRedactor(),
	);
	const directory = join(home, "crashes");
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const name = `${occurredAt}.${randomBytes(16).toString("hex")}-${crashed}.json`;
	const staged = join(directory, `.${name}.tmp`);
	writeFileSync(staged, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: "wx" });
	renameSync(staged, join(directory, name));
	return join(directory, name);
}

export function installCrashRecorder(home: string, crashed: RecordedCrashProcess): void {
	let fatal = false;
	const onFatal = (error: unknown) => {
		if (fatal) return;
		fatal = true;
		let written: string | undefined;
		try {
			written = writeCrashRecord(home, crashed, error, 1);
		} catch {
			written = undefined;
		}
		process.stderr.write(
			`${crashText(error)}\n${written === undefined ? "" : `Hudson wrote a crash record to ${written}; run hudson symbolicate on it with the release's symbols.\n`}`,
		);
		queueMicrotask(() => process.exit(1));
	};
	process.on("uncaughtException", onFatal);
	process.on("unhandledRejection", onFatal);
	if (process.env[INDUCE_CRASH_ENV] === crashed)
		setTimeout(() => {
			throw new Error(`Hudson induced this ${crashed} crash because ${INDUCE_CRASH_ENV} is set.`);
		}, 0);
}
