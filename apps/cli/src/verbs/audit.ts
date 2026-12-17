import { existsSync, readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { HostCallError, HostCallErrorCodeSchema, hostCallErrorToSsp } from "@hudson/host/errors";
import type { HostLayout } from "@hudson/host/layout";
import {
	SspError,
	SspErrorCode,
	toProcessExitCode,
	toUserVisibleCode,
} from "@hudson/protocol/errors";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { sspMethodTable } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { usageText } from "../usage.ts";
import {
	type CliIo,
	emitOutput,
	readFlagValue,
	stripFlags,
	type VerbContext,
	type VerbHandler,
	type VerbHandlers,
	writeErrLine,
	writeOutLine,
} from "./support.ts";

export class DaemonUnavailable extends Error {}

export class OwnerRefusal extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

const refusalError = (code: string, message: string): SspError =>
	Schema.is(HostCallErrorCodeSchema)(code)
		? hostCallErrorToSsp(new HostCallError({ code, message }))
		: new SspError({ code: Schema.is(SspErrorCode)(code) ? code : "invalid", message });

export function ownerFailure(io: CliIo, json: boolean, error: unknown): number {
	if (error instanceof DaemonUnavailable) {
		writeErrLine(
			io,
			json
				? JSON.stringify({ error: { code: "daemon_unavailable", message: error.message } })
				: error.message,
		);
		return processExitCodes.serviceUnavailable;
	}
	if (!(error instanceof OwnerRefusal)) throw error;
	const ssp = refusalError(error.code, error.message);
	writeErrLine(
		io,
		json
			? JSON.stringify({
					error: { ...toUserVisibleCode(ssp), refusal: error.code, message: error.message },
				})
			: printable(error.message),
	);
	return toProcessExitCode(ssp);
}

export const withOwnerCall =
	(
		run: (
			call: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>,
			context: VerbContext,
		) => Promise<number>,
		timeoutMs = 30000,
	): VerbHandler =>
	async (context) => {
		try {
			return await run(
				(method, params) => ownerCall(context.layout, method, params, timeoutMs),
				context,
			);
		} catch (error) {
			return ownerFailure(context.io, context.json, error);
		}
	};

export const ownerSocketCall = async (
	discovery: { readonly ownerSock: string; readonly ownerToken: string },
	timeoutMs: number,
) => {
	const { openOwnerSocket, OwnerSocketRefusal } = await import("@hudson/client/owner-socket");
	const call = openOwnerSocket(discovery, timeoutMs);
	return async (method: string, params: Record<string, unknown>) => {
		try {
			return await call(method, params);
		} catch (error) {
			if (error instanceof OwnerSocketRefusal) {
				const details = error.details as { readonly message?: unknown };
				throw new OwnerRefusal(
					error.code,
					typeof details?.message === "string" ? details.message : error.message,
				);
			}
			if (error instanceof Error && /ENOENT|ECONNREFUSED|SSP closed/u.test(error.message)) {
				throw new DaemonUnavailable("The Hudson daemon did not answer on its owner socket.");
			}
			throw error;
		}
	};
};

export async function ownerCall(
	layout: HostLayout,
	method: string,
	params: Record<string, unknown>,
	timeoutMs = 30000,
): Promise<Record<string, unknown>> {
	if (!existsSync(layout.daemonJson)) {
		throw new DaemonUnavailable(
			"The Hudson daemon is not running; start it with hudson daemon run.",
		);
	}
	const discovery = Schema.decodeUnknownSync(
		Schema.Struct({ ownerSock: Schema.String, ownerToken: Schema.String }),
	)(JSON.parse(readFileSync(layout.daemonJson, "utf8")));
	return (await ownerSocketCall(discovery, timeoutMs))(method, params);
}

const USAGE = usageText("audit");

const VALUE_FLAGS = new Set([
	"--kind",
	"--thread",
	"--project",
	"--agent",
	"--rule",
	"--since",
	"--from",
	"--limit",
	"--after",
	"--before",
	"--checkpoints",
]);

const printable = (text: string) =>
	stripVTControlCharacters(text).replace(/\p{Cc}/gu, (c) => (c === "\t" ? c : "�"));

const integer = (value: string | undefined) =>
	value === undefined ? undefined : /^\d+$/u.test(value) ? Number(value) : Number.NaN;

const validParams = (method: keyof typeof sspMethodTable, params: Record<string, unknown>) =>
	Schema.is(sspMethodTable[method].params as Schema.Codec<unknown>)(params);

function auditRequest(
	sub: string,
	positional: readonly string[],
	args: readonly string[],
): { readonly method: keyof typeof sspMethodTable; readonly params: Record<string, unknown> } {
	const flag = (name: string) => readFlagValue(args, name);
	if (sub === "query") {
		const params: Record<string, unknown> = { limit: integer(flag("--limit")) ?? 100 };
		for (const key of ["kind", "thread", "project", "agent", "rule", "since"]) {
			const value = flag(`--${key}`);
			if (value !== undefined) params[key] = value;
		}
		const from = integer(flag("--from"));
		if (from !== undefined) params.fromSeq = from;
		return { method: "audit.query", params };
	}
	if (sub === "explain")
		return { method: "audit.explain", params: { seq: integer(positional[0]) } };
	if (sub === "checkpoints") {
		const afterSeq = integer(flag("--after"));
		const limit = integer(flag("--limit"));
		return {
			method: "audit.checkpoints",
			params: {
				...(afterSeq !== undefined ? { afterSeq } : {}),
				...(limit !== undefined ? { limit } : {}),
			},
		};
	}
	if (sub === "purge") return { method: "audit.purge", params: { before: flag("--before") } };
	const path = flag("--checkpoints");
	if (path === undefined) return { method: "audit.verify", params: {} };
	const document = JSON.parse(readFileSync(path, "utf8")) as { readonly checkpoints?: unknown };
	return { method: "audit.verify", params: { checkpoints: document.checkpoints } };
}

async function verifyLocally(layout: HostLayout) {
	const [{ verifyAuditChain }, { localAuditVerifier }] = await Promise.all([
		import("@hudson/telemetry/audit"),
		import("@hudson/host/host-doctor"),
	]);
	return Effect.runPromise(verifyAuditChain(layout.home, undefined, localAuditVerifier(layout)));
}

const auditVerb: VerbHandler = async ({ args, io, json, layout }) => {
	const positional = stripFlags(args, VALUE_FLAGS, new Set(["--json"]));
	const known = ["query", "verify", "explain", "checkpoints", "purge"];
	const sub =
		positional[0] !== undefined && known.includes(positional[0]) ? positional[0] : "query";
	const rest = sub === positional[0] ? positional.slice(1) : positional;
	if (rest.length > (sub === "explain" ? 1 : 0)) {
		writeErrLine(io, USAGE);
		return processExitCodes.usage;
	}
	let request: ReturnType<typeof auditRequest>;
	try {
		request = auditRequest(sub, rest, args);
		if (!validParams(request.method, request.params)) throw new Error();
	} catch {
		writeErrLine(io, USAGE);
		return processExitCodes.usage;
	}
	try {
		if (request.method === "audit.verify") {
			const local = await verifyLocally(layout);
			if (!local.ok) {
				emitOutput(
					io,
					json,
					{ ...local },
					`Audit verification failed${local.firstInvalidSeq !== undefined ? ` at sequence ${local.firstInvalidSeq}` : ""}. ${local.reason ?? ""}`.trim(),
				);
				return processExitCodes.failed;
			}
			const proof = await ownerCall(layout, request.method, request.params);
			const ok = proof.ok === true && local.ok;
			const checkpoints =
				typeof proof.checkpointsVerified === "number" ? proof.checkpointsVerified : 0;
			emitOutput(
				io,
				json,
				{ ...local, ...proof, ok, local: { seq: local.seq, hash: local.hash } },
				ok
					? `Audit verified through sequence ${local.seq}. ${local.hash}\nVerified ${checkpoints} signed checkpoints.`
					: `Audit verification failed${typeof proof.firstInvalidSeq === "number" ? ` at sequence ${proof.firstInvalidSeq}` : ""}. The host rejected the audit history or a checkpoint.`,
			);
			return ok ? processExitCodes.clean : processExitCodes.failed;
		}
		const result = await ownerCall(layout, request.method, request.params);
		if (json) {
			writeOutLine(io, JSON.stringify(result));
		} else if (request.method === "audit.query") {
			const records = Array.isArray(result.records)
				? (result.records as Record<string, unknown>[])
				: [];
			if (records.length === 0) writeOutLine(io, "No audit records.");
			for (const row of records) {
				writeOutLine(
					io,
					printable(
						[row.seq, row.at, row.kind, row.thread ?? row.project, row.reason ?? row.outcome]
							.filter((value) => value !== undefined)
							.join("\t"),
					),
				);
			}
			if (typeof result.nextSeq === "number")
				writeOutLine(io, `Next page: --from ${result.nextSeq}`);
		} else if (request.method === "audit.explain") {
			writeOutLine(io, printable(`${result.seq}\t${result.explanation}`));
		} else if (request.method === "audit.checkpoints") {
			writeOutLine(io, JSON.stringify(result));
		} else {
			writeOutLine(
				io,
				`Purged ${result.segments} sealed audit segments through sequence ${result.throughSeq}.`,
			);
		}
		return processExitCodes.clean;
	} catch (error) {
		return ownerFailure(io, json, error);
	}
};

const symbolicateVerb: VerbHandler = async ({ args, io }) => {
	const symbols = readFlagValue(args, "--symbols");
	const positional = stripFlags(args, new Set(["--symbols"]), new Set());
	const { SYMBOLICATE_USAGE, symbolicateCrash } = await import("../symbolicate.ts");
	const record = positional[0];
	if (positional.length !== 1 || record === undefined || (args.includes("--symbols") && !symbols)) {
		writeErrLine(io, SYMBOLICATE_USAGE);
		return processExitCodes.usage;
	}
	try {
		io.stdout(await symbolicateCrash(record, symbols));
		return processExitCodes.clean;
	} catch (error) {
		const { code, path = record } = error as NodeJS.ErrnoException;
		writeErrLine(
			io,
			code === "ENOENT"
				? `${path} does not exist.`
				: code === "EACCES" || code === "EPERM"
					? `Hudson is not allowed to read ${path}.`
					: error instanceof Error
						? error.message
						: "Could not symbolicate the crash record.",
		);
		return processExitCodes.failed;
	}
};

export const auditVerbs = {
	audit: auditVerb,
	symbolicate: symbolicateVerb,
} satisfies VerbHandlers;
