import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { HostLayout } from "@hudson/host/layout";
import { canonicalBytes } from "@hudson/protocol/canonical";
import { base64UrlDecode } from "@hudson/protocol/crypto";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { RequestId } from "@hudson/protocol/ids";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { createRecordArchive, publishOutput } from "../file-output.ts";
import { usageText } from "../usage.ts";
import { DaemonUnavailable, ownerCall } from "./audit.ts";
import {
	emitOutput,
	isThreadId,
	listLocalThreadIds,
	readFlagValue,
	stripFlags,
	type VerbContext,
	type VerbHandler,
	type VerbHandlers,
	writeErrLine,
	writeOutLine,
} from "./support.ts";

const BUGREPORT_USAGE = usageText("bugreport");
const DURATION_MS = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 } as const;

async function stageLocalBundle(
	layout: HostLayout,
	version: string,
	selection: { readonly thread?: string; readonly since?: number },
) {
	const [
		{ makeDiagnosticBundle },
		{ makeLocalDoctor },
		{ hostDoctorOptions },
		{ makeRedactor, Redactor },
	] = await Promise.all([
		import("@hudson/telemetry/bundle"),
		import("@hudson/telemetry/doctor"),
		import("@hudson/host/host-doctor"),
		import("@hudson/telemetry/redact"),
	]);
	return Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const redactor = yield* makeRedactor();
				return yield* Effect.gen(function* () {
					const doctor = yield* makeLocalDoctor(hostDoctorOptions(layout, version));
					const bundle = yield* makeDiagnosticBundle({
						home: layout.home,
						requestId: () => Schema.decodeUnknownSync(RequestId)(Bun.randomUUIDv7()),
						versions: { app: version },
						doctor,
					});
					const staged = yield* bundle.create(selection as never);
					return Uint8Array.from(readFileSync(staged.archivePath));
				}).pipe(Effect.provideService(Redactor, redactor));
			}),
		),
	);
}

async function readDaemonBundle(
	layout: HostLayout,
	selection: { readonly thread?: string; readonly since?: number },
): Promise<Uint8Array> {
	const created = await ownerCall(layout, "diagnostics.bundle.create", selection, 120000);
	const id = String(created.id);
	const parts: Uint8Array[] = [];
	let offset = 0;
	for (;;) {
		const chunk = await ownerCall(layout, "diagnostics.bundle.read", { id, offset });
		const bytes = base64UrlDecode(String(chunk.dataBase64Url ?? ""));
		parts.push(bytes);
		offset += bytes.byteLength;
		if (offset >= Number(chunk.total) || bytes.byteLength === 0) break;
	}
	const out = new Uint8Array(offset);
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.byteLength;
	}
	return out;
}

async function bugreport(
	args: readonly string[],
	io: VerbContext["io"],
	json: boolean,
	layout: HostLayout,
	version: string,
	signal: AbortSignal,
): Promise<number> {
	const extra = stripFlags(args, new Set(["--out", "--thread", "--since"]), new Set(["--json"]));
	const thread = readFlagValue(args, "--thread");
	const since = /^(\d+)(ms|s|m|h|d)$/u.exec(readFlagValue(args, "--since") ?? "2h");
	const out = readFlagValue(args, "--out");
	if (extra.length > 0 || !since || (thread !== undefined && !isThreadId(thread)) || out === "") {
		writeErrLine(io, BUGREPORT_USAGE);
		return processExitCodes.usage;
	}
	const now = await Effect.runPromise(Clock.currentTimeMillis);
	const span = Number(since[1]) * DURATION_MS[since[2] as keyof typeof DURATION_MS];
	const selection = { ...(thread ? { thread } : {}), since: Math.max(0, now - span) };
	signal.throwIfAborted();
	const { verifyBundleArchive } = await import("@hudson/telemetry/bundle");
	let source = "daemon";
	const zipBytes = await readDaemonBundle(layout, selection).catch(async (error: unknown) => {
		if (!(error instanceof DaemonUnavailable)) throw error;
		source = "local";
		return stageLocalBundle(layout, version, selection);
	});
	const verified = verifyBundleArchive(zipBytes);
	if (!verified.ok || !verified.manifest) {
		throw new Error(`The diagnostic bundle failed verification: ${verified.errors.join("; ")}`);
	}
	const written = publishOutput(
		resolve(io.cwd, out ?? `hudson-bugreport-${verified.manifest.id}.zip`),
		zipBytes,
	);
	const members = verified.manifest.members.map((member) => member.name);
	emitOutput(
		io,
		json,
		{
			command: "bugreport",
			source,
			...written,
			members,
			unavailable: verified.manifest.unavailable,
		},
		`Wrote ${written.outPath} (${written.bytes} bytes, ${members.length} redacted files${source === "local" ? "; the daemon was not running, so audit, traces and metrics are absent" : ""}).`,
	);
	return processExitCodes.clean;
}

const exportVerb: VerbHandler = async ({ command, args, io, signal, version, json, layout }) => {
	const out = readFlagValue(args, "--out");
	const wantsPath = args.some((arg) => arg === "--out" || arg.startsWith("--out="));
	if (wantsPath && (!out || out.startsWith("--"))) {
		writeErrLine(io, "--out requires a file path.");
		return processExitCodes.usage;
	}
	try {
		if (command === "bugreport") return await bugreport(args, io, json, layout, version, signal);
		const [scope = "account", positionalId, ...extra] = stripFlags(
			args,
			new Set(["--out", "--thread"]),
			new Set(["--json"]),
		);
		const threadId = readFlagValue(args, "--thread") ?? positionalId;
		if (
			extra.length ||
			(scope !== "thread" && scope !== "account") ||
			(scope === "thread" ? !isThreadId(threadId) : threadId !== undefined)
		) {
			writeErrLine(io, usageText("export"));
			return processExitCodes.usage;
		}
		const target =
			out ??
			(io.isTty
				? `hudson-${scope === "thread" ? threadId : "account"}-export-${new Date().toISOString().slice(0, 19).replaceAll(":", "")}.json`
				: undefined);
		const archive = await createRecordArchive(
			layout,
			scope,
			threadId ? [threadId] : listLocalThreadIds(layout.threadsDir),
			signal,
		);
		if (target) {
			const written = publishOutput(resolve(io.cwd, target), canonicalBytes(archive));
			const recorded = await ownerCall(layout, "audit.export.record", {
				scope: scope === "thread" ? { kind: "thread", thread: threadId } : { kind: "account" },
				manifestSha256: written.sha256,
			}).catch((error: unknown) => {
				if (error instanceof DaemonUnavailable) return undefined;
				throw error;
			});
			emitOutput(
				io,
				json,
				{
					command,
					target: scope,
					...written,
					...(recorded ? { auditSeq: recorded.seq } : {}),
				},
				`Wrote ${written.outPath} (${written.bytes} bytes)${recorded ? `; audit record ${recorded.seq}` : "; the daemon is not running, so no audit record was written"}`,
			);
		} else {
			writeOutLine(io, JSON.stringify(archive));
		}
		return processExitCodes.clean;
	} catch (error) {
		writeErrLine(io, `${command}: ${error instanceof Error ? error.message : String(error)}`);
		return processExitCodes.failed;
	}
};
export const exportVerbs = {
	export: exportVerb,
	bugreport: exportVerb,
} satisfies VerbHandlers;
