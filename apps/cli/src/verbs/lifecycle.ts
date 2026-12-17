import { chmodSync, copyFileSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { ensurePrivateDirectorySync } from "@hudson/store/fs";
import { scrubHomePaths } from "@hudson/telemetry/redact";
import { publishOutput } from "../file-output.ts";
import { usageText } from "../usage.ts";
import { withOwnerCall } from "./audit.ts";
import {
	emitOutput,
	hasFlag,
	isThreadId,
	readFlagValue,
	stripFlags,
	type VerbHandler,
	writeErrLine,
} from "./support.ts";

const USAGE = usageText("thread");

const SUBCOMMANDS = new Set(["export", "import", "delete", "trash", "erase-account"]);

const DAY_MS = 86_400_000;

const lifecycle: VerbHandler = withOwnerCall(async (call, { args, io, json, layout }) => {
	const [sub, target, ...extra] = stripFlags(
		args,
		new Set(["--format", "--out", "--title"]),
		new Set(["--json", "--yes"]),
	);
	const format = readFlagValue(args, "--format") ?? "archive";
	const usage = () => {
		writeErrLine(io, USAGE);
		return processExitCodes.usage;
	};
	if (extra.length > 0) return usage();
	if (sub === "trash") {
		if (target !== undefined) return usage();
		const trash = await call("host.trash.purge", {});
		const purged = trash.purged as readonly { threadId: string; purgedAtMs: number }[];
		const pending = trash.pending as readonly { threadId: string; purgeAfterMs: number }[];
		emitOutput(
			io,
			json,
			{ action: "trash", purged, pending },
			[
				purged.length > 0
					? `Purged ${purged.map((p) => p.threadId).join(", ")}.`
					: "Nothing was due for purging.",
				...pending.map(
					(p) => `${p.threadId} is in the trash until ${new Date(p.purgeAfterMs).toISOString()}.`,
				),
			].join("\n"),
		);
		return processExitCodes.clean;
	}
	if (target === undefined) return usage();
	if (sub === "export") {
		if (!isThreadId(target) || (format !== "archive" && format !== "jsonl")) return usage();
		const exported = await call("thread.export", {
			threadId: target,
			stage: crypto.randomUUID(),
			format,
		});
		const receipt = exported.receipt as {
			readonly path: string;
			readonly exportId: string;
			readonly manifestSha256: string;
			readonly auditDigest: string;
			readonly signature: string;
		};
		const written = publishOutput(
			resolve(
				io.cwd,
				readFlagValue(args, "--out") ??
					`${target}.${format === "jsonl" ? "jsonl" : "hudson-archive"}`,
			),
			new Uint8Array(readFileSync(receipt.path)),
		);
		const recorded = await call("audit.export.record", {
			scope: { kind: "thread", thread: target },
			manifestSha256: receipt.manifestSha256,
		});
		emitOutput(
			io,
			json,
			{
				action: "export",
				threadId: target,
				format,
				...written,
				exportId: receipt.exportId,
				manifestSha256: receipt.manifestSha256,
				auditDigest: receipt.auditDigest,
				signature: receipt.signature,
				auditSeq: recorded.seq,
			},
			`Exported ${target} to ${written.outPath} (${written.bytes} bytes, manifest ${receipt.manifestSha256.slice(0, 12)}, audit record ${String(recorded.seq)}).`,
		);
		return processExitCodes.clean;
	}
	if (sub === "import") {
		const { readThreadArchiveHeaderSync, THREAD_ARCHIVE_FILE } = await import(
			"@hudson/host/removal"
		);
		const stage = crypto.randomUUID();
		const directory = `.hudson-import-${stage.replaceAll("-", "")}`;
		const staged = join(layout.exportsDir, directory);
		ensurePrivateDirectorySync(staged, { recursive: true, stopAt: layout.home });
		const archivePath = join(staged, THREAD_ARCHIVE_FILE);
		try {
			copyFileSync(resolve(io.cwd, target), archivePath);
			chmodSync(archivePath, 0o600);
			const header = readThreadArchiveHeaderSync(archivePath);
			const imported = await call("thread.import", {
				stage,
				directory,
				manifestSha256: header.manifestSha256,
				title: readFlagValue(args, "--title")?.trim() ?? "",
			});
			emitOutput(
				io,
				json,
				{ action: "import", ...imported },
				`Imported ${String(imported.sourceThreadId)} as ${String(imported.thread)}.`,
			);
			return processExitCodes.clean;
		} finally {
			rmSync(staged, { recursive: true, force: true });
		}
	}
	if (sub === "delete") {
		if (!isThreadId(target)) return usage();
		const deleted = await call("thread.delete", { threadId: target });
		const purgeAfterMs = Number(deleted.purgeAfterMs);
		emitOutput(
			io,
			json,
			{ action: "delete", ...deleted, trashDir: scrubHomePaths(String(deleted.trashDir)) },
			`Moved ${target} to the trash; it is purged after ${new Date(purgeAfterMs).toISOString()} (${Math.round((purgeAfterMs - Number(deleted.deletedAtMs)) / DAY_MS)} days).`,
		);
		return processExitCodes.clean;
	}
	if (sub === "erase-account") {
		if (!/^acct_/u.test(target) || !hasFlag(args, "--yes")) return usage();
		const erased = await call("account.erase", { accountId: target, confirm: true });
		const threads = erased.erasedThreads as readonly string[];
		emitOutput(
			io,
			json,
			{ action: "erase-account", ...erased },
			`Erased ${target}: ${threads.length} thread(s) deleted and purged (receipt ${String(erased.erasureId)}).`,
		);
		return processExitCodes.clean;
	}
	return usage();
}, 600_000);

export const withThreadLifecycle =
	(thread: VerbHandler): VerbHandler =>
	(context) => {
		const [sub] = stripFlags(
			context.args,
			new Set(["--format", "--out", "--title", "--to", "--entry"]),
			new Set([
				"--json",
				"--yes",
				"--steer",
				"--follow-up",
				"--worktree",
				"--regenerate",
				"--restore-files",
			]),
		);
		return sub !== undefined && SUBCOMMANDS.has(sub) ? lifecycle(context) : thread(context);
	};
