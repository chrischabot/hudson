import { isUtf8 } from "node:buffer";
import { statSync } from "node:fs";
import { basename, relative, sep } from "node:path";
import { createTwoFilesPatch } from "diff";
import * as Effect from "effect/Effect";
import {
	type ToolExecutionContext,
	ToolExecutionError,
	type ToolExecutionResult,
} from "../types.ts";
import { DIR_MAX_ENTRIES, MAX_READ_FILE_BYTES } from "./shared.ts";
import type { WorkspaceAccessOptions } from "./types.ts";
import { collectFiles, hasBinaryNul, readRegularFileOrDir } from "./workspace-fs.ts";
import { getCanonicalRoot, resolveWorkspacePath } from "./workspace-path.ts";

export function executeListFilesTool(
	args: Record<string, unknown>,
	ctx: ToolExecutionContext,
	access?: WorkspaceAccessOptions,
): Effect.Effect<ToolExecutionResult, ToolExecutionError> {
	return Effect.gen(function* () {
		const pathArg = typeof args.path === "string" ? args.path : ".";
		const { absolutePath, displayPath } = yield* resolveWorkspacePath(
			"list_files",
			pathArg,
			ctx,
			access,
		);
		const limit =
			typeof args.limit === "number"
				? Math.max(1, Math.min(2_000, Math.floor(args.limit)))
				: DIR_MAX_ENTRIES;
		const offset = typeof args.offset === "number" ? args.offset : 0;
		const maxDepth =
			typeof args.max_depth === "number" && args.max_depth >= 1
				? Math.floor(args.max_depth)
				: undefined;
		const hidden = args.hidden === true;
		const glob = typeof args.glob === "string" ? args.glob : undefined;

		let collected: ReturnType<typeof collectFiles>;
		try {
			collected = collectFiles(absolutePath, {
				workspaceRoot: getCanonicalRoot(access?.workspaceRoot ?? ctx.cwd),
				...(glob !== undefined ? { glob } : {}),
				...(maxDepth !== undefined ? { maxDepth } : {}),
				hidden,
				limit,
				offset,
			});
		} catch (error) {
			return yield* new ToolExecutionError({
				code: "failed",
				toolName: "list_files",
				message: `Cannot list files at ${displayPath}: ${error instanceof Error ? error.message : String(error)}`,
			});
		}

		const relFiles = collected.files.map(
			(f) => relative(absolutePath, f).split(sep).join("/") || basename(f),
		);
		const omitted = Math.max(0, collected.totalMatched - offset - relFiles.length);
		const footerParts: string[] = [];
		if (omitted > 0)
			footerParts.push(`${omitted} more files. Continue with offset=${offset + relFiles.length}.`);
		if (collected.unreadable > 0)
			footerParts.push(`${collected.unreadable} unreadable directories skipped`);
		if (collected.skipped > 0)
			footerParts.push(`${collected.skipped} ignored/hidden entries skipped`);
		const text = [
			...relFiles,
			...(footerParts.length > 0 ? [`[${footerParts.join("; ")}]`] : []),
		].join("\n");

		return {
			content: [{ type: "text", text: text || "No matching files found." }],
			truncated: omitted > 0,
			structured: {
				path: displayPath,
				files: relFiles,
				totalMatched: collected.totalMatched,
				omitted,
				...(omitted > 0 ? { nextOffset: offset + relFiles.length } : {}),
				skipped: collected.skipped,
				unreadable: collected.unreadable,
			},
		};
	});
}

function comparisonFile(absolute: string | undefined, label: string) {
	if (!absolute) return Buffer.alloc(0);
	const found = readRegularFileOrDir("compare_paths", absolute, label, MAX_READ_FILE_BYTES);
	if (found.kind !== "file") throw new Error(`File changed while comparing ${label}.`);
	return found.bytes;
}

function comparePair(
	left: string | undefined,
	right: string | undefined,
	oldName: string,
	newName: string,
) {
	const before = comparisonFile(left, oldName);
	const after = comparisonFile(right, newName);
	if (left && right && before.equals(after)) return;
	if (hasBinaryNul(before) || hasBinaryNul(after) || !isUtf8(before) || !isUtf8(after)) {
		return `Binary files ${oldName} and ${newName} differ.`;
	}
	const patch = createTwoFilesPatch(
		oldName,
		newName,
		before.toString("utf8"),
		after.toString("utf8"),
		"",
		"",
		{ timeout: 2000 },
	);
	return (
		patch ?? `Files ${oldName} and ${newName} differ. The unified diff exceeded the time limit.`
	);
}

function comparisonTree(root: string) {
	const { files } = collectFiles(root, {
		hidden: true,
		limit: Number.POSITIVE_INFINITY,
		failOnError: true,
	});
	return new Map(files.map((path) => [relative(root, path).split(sep).join("/"), path]));
}

export function executeComparePathsTool(
	args: Record<string, unknown>,
	ctx: ToolExecutionContext,
	access?: WorkspaceAccessOptions,
): Effect.Effect<ToolExecutionResult, ToolExecutionError> {
	return Effect.gen(function* () {
		const leftArg = typeof args.left === "string" ? args.left : "";
		const rightArg = typeof args.right === "string" ? args.right : "";
		const left = yield* resolveWorkspacePath("compare_paths", leftArg, ctx, access);
		const right = yield* resolveWorkspacePath("compare_paths", rightArg, ctx, access);

		return yield* Effect.try({
			try: (): ToolExecutionResult => {
				const leftStat = statSync(left.absolutePath);
				const rightStat = statSync(right.absolutePath);
				const patches: string[] = [];
				const changes: { kind: "added" | "removed" | "modified"; path: string }[] = [];
				if (leftStat.isFile() && rightStat.isFile()) {
					const patch = comparePair(
						left.absolutePath,
						right.absolutePath,
						left.displayPath,
						right.displayPath,
					);
					if (patch !== undefined) {
						changes.push({ kind: "modified", path: right.displayPath });
						patches.push(patch);
					}
				} else if (leftStat.isDirectory() && rightStat.isDirectory()) {
					const before = comparisonTree(left.absolutePath);
					const after = comparisonTree(right.absolutePath);
					for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
						const a = before.get(path);
						const b = after.get(path);
						const patch = comparePair(
							a,
							b,
							a ? `a/${path}` : "/dev/null",
							b ? `b/${path}` : "/dev/null",
						);
						if (patch === undefined) continue;
						changes.push({ kind: !a ? "added" : !b ? "removed" : "modified", path });
						patches.push(patch);
					}
				} else
					throw new ToolExecutionError({
						code: "invalid_arguments",
						toolName: "compare_paths",
						message: `Cannot compare different path types: ${left.displayPath} and ${right.displayPath}.`,
					});
				const identical = changes.length === 0;
				return {
					content: [
						{ type: "text", text: identical ? "Paths are identical." : patches.join("\n") },
					],
					structured: { identical, left: left.displayPath, right: right.displayPath, changes },
				};
			},
			catch: (error) =>
				error instanceof ToolExecutionError
					? error
					: new ToolExecutionError({
							code: "failed",
							toolName: "compare_paths",
							message: `Cannot read path to compare: ${error instanceof Error ? error.message : String(error)}`,
						}),
		});
	});
}
