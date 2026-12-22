import { closeSync, readdirSync, readSync } from "node:fs";
import { basename, dirname, extname, join, relative } from "node:path";
import { nearestToolNames } from "@hudson/shared/discovery";
import * as Effect from "effect/Effect";
import {
	type ToolExecutionContext,
	ToolExecutionError,
	type ToolExecutionResult,
	type ToolOutputBlock,
} from "../types.ts";
import {
	READ_MAX_LINES,
	READ_PAGE_BYTES,
	readAllFdBytes,
	readTextByByteOffset,
	startingColumn,
	streamLineOffsetsFromFd,
} from "./read-stream.ts";
import {
	DIR_MAX_ENTRIES,
	isPlainRecord,
	MAX_READ_BINARY_BYTES,
	MAX_READ_FILE_BYTES,
} from "./shared.ts";
import type { WorkspaceAccessOptions } from "./types.ts";
import { hasBinaryNul, openRegularFileOrDirStream } from "./workspace-fs.ts";
import { getCanonicalRoot, resolveWorkspacePath } from "./workspace-path.ts";

const SAVED_OUTPUT_REF_RE = /^(?:blob:[a-f0-9]{64}|cmd:[A-Za-z0-9._-]+)$/u;

const IMAGE_MEDIA_TYPES: Readonly<Record<string, string>> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};

import { sliceUtf8Head } from "@hudson/shared/output";

function detectImageMediaType(bytes: Uint8Array): string | undefined {
	if (
		bytes.length >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47
	) {
		return "image/png";
	}
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return "image/jpeg";
	}
	if (
		bytes.length >= 6 &&
		bytes[0] === 0x47 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x38
	) {
		return "image/gif";
	}
	if (
		bytes.length >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	) {
		return "image/webp";
	}
	return;
}

function isPdfBytes(filePath: string, bytes: Uint8Array): boolean {
	if (
		bytes.length >= 5 &&
		bytes[0] === 0x25 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x44 &&
		bytes[3] === 0x46 &&
		bytes[4] === 0x2d
	) {
		return true;
	}
	return extname(filePath).toLowerCase() === ".pdf";
}

function findSimilarPaths(missingAbsPath: string, baseRoot: string): readonly string[] {
	const parent = dirname(missingAbsPath);
	const targetName = basename(missingAbsPath);
	try {
		const entries = readdirSync(parent);
		const nearest = nearestToolNames(targetName, entries, 3);
		return nearest.map((name) => {
			const full = join(parent, name);
			const rel = relative(baseRoot, full);
			return rel && !rel.startsWith("..") ? rel : full;
		});
	} catch {
		return [];
	}
}

function startIndex(total: number, offset = 1): number {
	return offset < 0 ? Math.max(0, total + offset) : Math.min(total, offset - 1);
}

function readTextPage(
	content: string,
	path: string,
	offset: number | undefined,
	limit: number | undefined,
	column: number,
	byteBudget: number,
) {
	const lines = content.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
	if (lines.at(-1) === "") lines.pop();
	const totalLines = lines.length;
	const start = startIndex(totalLines, offset);
	const end = Math.min(totalLines, start + Math.min(limit ?? READ_MAX_LINES, READ_MAX_LINES));
	const rendered: string[] = [];
	const paginate =
		column > 1 ||
		SAVED_OUTPUT_REF_RE.test(path) ||
		byteBudget < READ_PAGE_BYTES ||
		lines
			.slice(start, end)
			.some((line) => line.length > byteBudget / 3 && Buffer.byteLength(line) > byteBudget - 16);
	let remaining = paginate ? byteBudget : Number.MAX_SAFE_INTEGER;
	let nextColumn = 1;
	for (let i = start; i < end; i++) {
		const prefix = `${String(i + 1).padStart(6)}\t`;
		if (remaining < prefix.length + 5) break;
		const from = i === start ? column : 1;
		const text = startingColumn(lines[i] ?? "", from);
		const slice = sliceUtf8Head(text, remaining - prefix.length - 1);
		rendered.push(prefix + slice.text);
		remaining -= prefix.length + slice.bytes + 1;
		if (slice.truncated) {
			nextColumn = from + Array.from(slice.text).length;
			break;
		}
	}
	const startLine = rendered.length === 0 ? 0 : start + 1;
	const endLine = start + rendered.length;
	const truncated = nextColumn > 1 || endLine < totalLines;
	const nextOffset = nextColumn > 1 ? endLine : endLine + 1;
	if (truncated) {
		const columnArg = nextColumn > 1 ? ` column=${nextColumn}` : "";
		rendered.push(
			`[Showing lines ${startLine}-${endLine} of ${totalLines}. Continue with offset=${nextOffset}${columnArg}.]`,
		);
	}
	return {
		ok: true,
		blocks: [{ type: "text" as const, text: rendered.join("\n") }],
		structured: {
			kind: "text",
			path,
			startLine,
			endLine,
			totalLines,
			truncated,
			...(truncated ? { nextOffset, nextColumn } : {}),
		},
	};
}

function readSingleTarget(
	targetPath: string,
	offset: number | undefined,
	limit: number | undefined,
	ctx: ToolExecutionContext,
	access?: WorkspaceAccessOptions,
	toolName: "read" | "view_image" = "read",
	column = 1,
	byteBudget = READ_PAGE_BYTES,
	byteOffset?: number,
): Effect.Effect<
	{
		readonly ok: boolean;
		readonly blocks: readonly ToolOutputBlock[];
		readonly structured: Record<string, unknown>;
	},
	ToolExecutionError
> {
	return Effect.gen(function* () {
		if (toolName === "read" && access?.readSaved && SAVED_OUTPUT_REF_RE.test(targetPath)) {
			const saved = yield* access.readSaved(targetPath, ctx);
			if (!saved)
				return {
					ok: false,
					blocks: [
						{
							type: "text" as const,
							text: `read failed: saved output ${targetPath} is unavailable.\nNothing was changed.`,
						},
					],
					structured: { kind: "missing", path: targetPath, similar: [] },
				};
			if (byteOffset !== undefined) {
				const text = new TextDecoder().decode(saved.subarray(byteOffset, byteOffset + byteBudget));
				const nextByteOffset = byteOffset + Buffer.byteLength(text, "utf8");
				const truncated = nextByteOffset < saved.byteLength;
				return {
					ok: true,
					blocks: [
						{
							type: "text" as const,
							text: truncated
								? `${text}\n[Showing bytes ${byteOffset}-${nextByteOffset} of ${saved.byteLength}. Continue with byte_offset=${nextByteOffset}.]`
								: text,
						},
					],
					structured: {
						kind: "text",
						path: targetPath,
						byteOffset,
						nextByteOffset,
						totalBytes: saved.byteLength,
						truncated,
					},
				};
			}
			return readTextPage(
				new TextDecoder().decode(saved),
				targetPath,
				offset,
				limit,
				column,
				byteBudget,
			);
		}
		const { absolutePath, displayPath } = yield* resolveWorkspacePath(
			toolName,
			targetPath,
			ctx,
			access,
		);
		const baseRoot = getCanonicalRoot(access?.workspaceRoot ?? ctx.cwd);
		const ext = extname(absolutePath).toLowerCase();
		const maxFileBytes =
			toolName === "view_image" || IMAGE_MEDIA_TYPES[ext] !== undefined || ext === ".pdf"
				? MAX_READ_BINARY_BYTES
				: MAX_READ_FILE_BYTES;

		const readOutcome = yield* Effect.try({
			try: () => openRegularFileOrDirStream(toolName, absolutePath, displayPath, maxFileBytes),
			catch: (error) =>
				error instanceof ToolExecutionError
					? error
					: new ToolExecutionError({
							code: "failed",
							toolName,
							message: error instanceof Error ? error.message : String(error),
						}),
		});

		if (readOutcome.kind === "missing") {
			const similar = findSimilarPaths(absolutePath, baseRoot);
			const hint =
				similar.length > 0
					? `Similar paths: ${similar.join(", ")}`
					: "Use list_files or grep to find it.";
			return {
				ok: false,
				blocks: [
					{
						type: "text" as const,
						text: `${toolName} failed: no file at ${displayPath}.\nNothing was changed.\n${hint}`,
					},
				],
				structured: {
					kind: "missing",
					path: displayPath,
					similar,
				},
			};
		}

		if (readOutcome.kind === "directory") {
			const rawEntries = readdirSync(absolutePath, { withFileTypes: true }).sort((a, b) =>
				a.name.localeCompare(b.name),
			);
			const first = startIndex(rawEntries.length, offset);
			const slice = rawEntries.slice(
				first,
				first + Math.min(DIR_MAX_ENTRIES, limit ?? DIR_MAX_ENTRIES),
			);
			const formatted = slice.map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
			const nextOffset = first + slice.length + 1;
			const truncated = nextOffset <= rawEntries.length;
			const header = `Directory ${displayPath} (${rawEntries.length} entries):`;
			const footer = truncated ? [`[Continue with offset=${nextOffset}.]`] : [];
			return {
				ok: true,
				blocks: [{ type: "text" as const, text: [header, ...formatted, ...footer].join("\n") }],
				structured: {
					kind: "directory",
					path: displayPath,
					entries: formatted,
					totalEntries: rawEntries.length,
					truncated,
					...(truncated ? { nextOffset } : {}),
				},
			};
		}

		const { fd, size } = readOutcome;
		try {
			const probeLen = Math.min(8_192, size);
			const probe = Buffer.allocUnsafe(probeLen);
			let probeRead = 0;
			while (probeRead < probeLen) {
				const n = readSync(fd, probe, probeRead, probeLen - probeRead, probeRead);
				if (n === 0) break;
				probeRead += n;
			}
			const probeBytes = probe.subarray(0, probeRead);
			const imageType = detectImageMediaType(probeBytes);
			if (imageType !== undefined) {
				const bytes = readAllFdBytes(fd, size, maxFileBytes, displayPath);
				const { makeImageProcessor } = yield* Effect.promise(() => import("../images.ts"));
				const processor = yield* makeImageProcessor();
				const fit = yield* processor.fit({ bytes, maxBytes: 4 * 1024 * 1024 }).pipe(
					Effect.mapError(
						(error) =>
							new ToolExecutionError({
								toolName,
								code: "invalid_arguments",
								message: `Invalid image ${displayPath}. ${error.message}`,
							}),
					),
				);
				const info = fit.resized
					? ` A ${fit.width}×${fit.height} ${fit.mediaType} preview is attached. The original file is unchanged.`
					: "";
				return {
					ok: true,
					blocks: [
						{
							type: "text" as const,
							text: `Image ${displayPath} (${imageType}, ${bytes.byteLength} bytes).${info}`,
						},
						{
							type: "image" as const,
							mediaType: fit.mediaType,
							dataBase64: Buffer.from(fit.bytes).toString("base64"),
							bytes: fit.bytes.byteLength,
							name: displayPath,
						},
					],
					structured: {
						kind: "image",
						path: displayPath,
						mediaType: imageType,
						bytes: bytes.byteLength,
					},
				};
			}

			if (isPdfBytes(absolutePath, probeBytes)) {
				const bytes = readAllFdBytes(fd, size, maxFileBytes, displayPath);
				const latin1 = bytes.toString("latin1");
				const pageMatches = latin1.match(/\/Type\s*\/Page\b/gu);
				const pages = pageMatches ? pageMatches.length : 0;
				return {
					ok: true,
					blocks: [
						{
							type: "text" as const,
							text: `PDF document ${displayPath} (${bytes.byteLength} bytes, ~${pages} pages).`,
						},
					],
					structured: {
						kind: "pdf",
						path: displayPath,
						bytes: bytes.byteLength,
						pages,
					},
				};
			}

			if (hasBinaryNul(probeBytes)) {
				return {
					ok: true,
					blocks: [
						{
							type: "text" as const,
							text: `Binary file ${displayPath} (${size} bytes).`,
						},
					],
					structured: {
						kind: "binary",
						path: displayPath,
						bytes: size,
					},
				};
			}

			if (byteOffset !== undefined) {
				return yield* Effect.try({
					try: () => readTextByByteOffset(fd, size, displayPath, byteOffset, limit, byteBudget),
					catch: (error) =>
						error instanceof ToolExecutionError
							? error
							: new ToolExecutionError({
									code: "failed",
									toolName,
									message: error instanceof Error ? error.message : String(error),
								}),
				});
			}

			return streamLineOffsetsFromFd(fd, size, displayPath, offset, limit, column, byteBudget);
		} finally {
			closeSync(fd);
		}
	});
}

export function executeReadTool(
	args: Record<string, unknown>,
	ctx: ToolExecutionContext,
	access?: WorkspaceAccessOptions,
): Effect.Effect<ToolExecutionResult, ToolExecutionError> {
	return Effect.gen(function* () {
		const singlePath = typeof args.path === "string" ? args.path : undefined;
		const ranges = Array.isArray(args.ranges) ? args.ranges : undefined;

		if (
			(singlePath === undefined && ranges === undefined) ||
			(singlePath !== undefined && ranges !== undefined)
		) {
			return yield* new ToolExecutionError({
				code: "invalid_arguments",
				toolName: "read",
				message: "Specify exactly one of path or ranges.",
			});
		}

		if (singlePath !== undefined) {
			const offset = typeof args.offset === "number" ? args.offset : undefined;
			const byteOffset = typeof args.byte_offset === "number" ? args.byte_offset : undefined;
			if (offset === 0) {
				return yield* new ToolExecutionError({
					code: "invalid_arguments",
					toolName: "read",
					message: "offset must be a nonzero 1-based line number (or negative from end).",
				});
			}
			const column = typeof args.column === "number" ? args.column : 1;
			if (byteOffset !== undefined && (offset !== undefined || column > 1)) {
				return yield* new ToolExecutionError({
					code: "invalid_arguments",
					toolName: "read",
					message: "Specify either byte_offset or line offset/column, not both.",
				});
			}
			const limit = typeof args.limit === "number" ? args.limit : undefined;
			const outcome = yield* readSingleTarget(
				singlePath,
				offset,
				limit,
				ctx,
				access,
				"read",
				column,
				READ_PAGE_BYTES,
				byteOffset,
			);
			return {
				content: outcome.blocks,
				isError: !outcome.ok,
				...(outcome.ok ? { structured: outcome.structured } : {}),
			};
		}

		const blocks: ToolOutputBlock[] = [];
		const structuredRanges: Record<string, unknown>[] = [];
		let failures = 0;
		for (const item of ranges ?? []) {
			if (!isPlainRecord(item) || typeof item.path !== "string") {
				return yield* new ToolExecutionError({
					code: "invalid_arguments",
					toolName: "read",
					message: "Each range entry requires a string path.",
				});
			}
			const offset = typeof item.offset === "number" ? item.offset : undefined;
			const byteOffset = typeof item.byte_offset === "number" ? item.byte_offset : undefined;
			if (offset === 0) {
				return yield* new ToolExecutionError({
					code: "invalid_arguments",
					toolName: "read",
					message: "Range offset must be nonzero.",
				});
			}
			if (byteOffset !== undefined && offset !== undefined) {
				return yield* new ToolExecutionError({
					code: "invalid_arguments",
					toolName: "read",
					message: "Specify either byte_offset or offset in a range entry, not both.",
				});
			}
			const limit = typeof item.limit === "number" ? item.limit : undefined;
			const outcome = yield* readSingleTarget(
				item.path,
				offset,
				limit,
				ctx,
				access,
				"read",
				1,
				Math.floor(READ_PAGE_BYTES / (ranges?.length ?? 1)),
				byteOffset,
			);
			if (!outcome.ok) failures++;
			blocks.push({ type: "text", text: `=== ${item.path} ===` }, ...outcome.blocks);
			structuredRanges.push(outcome.structured);
		}
		return {
			content: blocks,
			isError: failures > 0,
			...(failures === 0 ? { structured: { ranges: structuredRanges } } : {}),
		};
	});
}

export function executeViewImageTool(
	args: Record<string, unknown>,
	ctx: ToolExecutionContext,
	access?: WorkspaceAccessOptions,
): Effect.Effect<ToolExecutionResult, ToolExecutionError> {
	return Effect.gen(function* () {
		const pathArg = typeof args.path === "string" ? args.path : "";
		const outcome = yield* readSingleTarget(
			pathArg,
			undefined,
			undefined,
			ctx,
			access,
			"view_image",
		);
		if (!outcome.ok) {
			return { content: outcome.blocks, isError: true };
		}
		if (outcome.structured.kind !== "image") {
			return yield* new ToolExecutionError({
				code: "invalid_arguments",
				toolName: "view_image",
				message: `Path "${pathArg}" is not a supported image file.`,
			});
		}
		return {
			content: outcome.blocks,
			structured: {
				...outcome.structured,
				...(typeof args.detail === "string" ? { detail: args.detail } : {}),
			},
		};
	});
}
