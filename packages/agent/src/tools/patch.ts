import {
	chmodSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { hexEncode, randomBytes } from "@hudson/protocol/crypto";
import { createTwoFilesPatch } from "diff";
import * as Effect from "effect/Effect";
import {
	type ToolExecutionContext,
	ToolExecutionError,
	type ToolExecutionResult,
} from "../types.ts";
import type { WorkspaceAccessOptions } from "./types.ts";
import { resolveWorkspacePath } from "./workspace-path.ts";

export interface V4APatchHunk {
	readonly anchor?: string;
	readonly lines: readonly string[];
	readonly end: boolean;
}

export type V4APatchOperation =
	| { readonly kind: "add"; readonly path: string; readonly lines: readonly string[] }
	| { readonly kind: "delete"; readonly path: string }
	| {
			readonly kind: "update";
			readonly path: string;
			readonly move?: string;
			readonly hunks: readonly V4APatchHunk[];
	  };

const PATCH_MARKER_RE = /^\*\*\* (Add|Update|Delete) File: (.*)$/u;
const PATCH_OMISSION_RE =
	/^\s*(?:(?:\/\/|#|\/\*|<!--|\*)\s*)?(?:(?:\.{3}|…)\s*(?:the\s+)?(?:rest|existing|remaining)\b.*|\(\s*(?:rest\s+)?unchanged\s*\)|(?:rest\s+of\s+(?:the\s+)?(?:file|code)|existing\s+code)\s+(?:is\s+)?unchanged)[\s\S]*$/iu;

export function parseV4APatch(
	input: string,
): Effect.Effect<readonly V4APatchOperation[], ToolExecutionError> {
	return Effect.suspend(() => {
		const failSyntax = (line: number, reason: string) =>
			Effect.fail(
				new ToolExecutionError({
					code: "invalid_arguments",
					toolName: "apply_patch",
					message: `The patch is not in apply_patch format: ${reason} at line ${line}. Nothing was changed.`,
				}),
			);

		const lines = input.replaceAll("\r\n", "\n").split("\n");
		if (lines.at(-1) === "") lines.pop();
		if (lines[0]?.trim() !== "*** Begin Patch") {
			return failSyntax(1, "expected *** Begin Patch");
		}
		const end = lines.length - 1;
		if (lines[end]?.trim() !== "*** End Patch") {
			return failSyntax(lines.length, "expected *** End Patch");
		}

		const operations: V4APatchOperation[] = [];
		let i = 1;
		while (i < end) {
			const match = PATCH_MARKER_RE.exec((lines[i] ?? "").trimStart());
			if (!match) return failSyntax(i + 1, "expected an Add, Update or Delete File header");
			const kind = match[1];
			const filePath = match[2] ?? "";
			if (!filePath.trim() || filePath.includes("\0")) {
				return failSyntax(i + 1, "invalid file path");
			}
			i++;

			if (kind === "Delete") {
				operations.push({ kind: "delete", path: filePath });
				continue;
			}

			if (kind === "Add") {
				const content: string[] = [];
				while (i < end && lines[i]?.startsWith("+")) {
					const addedLine = (lines[i] ?? "").slice(1);
					i++;
					if (PATCH_OMISSION_RE.test(addedLine)) {
						return Effect.fail(
							new ToolExecutionError({
								code: "invalid_arguments",
								toolName: "apply_patch",
								message: `${filePath} contains an omission placeholder. Nothing was changed. Supply the whole file in *** Add File.`,
							}),
						);
					}
					content.push(addedLine);
				}
				if (content.length === 0) return failSyntax(i + 1, "expected an added line");
				operations.push({ kind: "add", path: filePath, lines: content });
				continue;
			}

			const moveLine = lines[i] ?? "";
			let move: string | undefined;
			if (moveLine.startsWith("*** Move to: ")) {
				move = moveLine.slice(13);
				if (!move.trim() || move.includes("\0")) {
					return failSyntax(i + 1, "invalid move destination path");
				}
				i++;
			}

			const hunks: V4APatchHunk[] = [];
			while (i < end && !PATCH_MARKER_RE.test((lines[i] ?? "").trimStart())) {
				const head = lines[i] ?? "";
				let anchor: string | undefined;
				if (head === "@@" || head.startsWith("@@ ")) {
					anchor = head.slice(3) || undefined;
					i++;
				} else if (hunks.length > 0) {
					return failSyntax(i + 1, "expected @@");
				}
				const body: string[] = [];
				while (i < end && /^[ +-]/u.test(lines[i] ?? "")) {
					body.push(lines[i] ?? "");
					i++;
				}
				if (body.length === 0) {
					return failSyntax(i + 1, "expected context, added or removed lines");
				}
				const atEnd = lines[i] === "*** End of File";
				if (atEnd) i++;
				hunks.push({
					...(anchor !== undefined ? { anchor } : {}),
					lines: body,
					end: atEnd,
				});
				if (atEnd) break;
			}
			if (hunks.length === 0 && move === undefined) {
				return failSyntax(i + 1, "empty update");
			}
			operations.push({
				kind: "update",
				path: filePath,
				...(move !== undefined ? { move } : {}),
				hunks,
			});
		}

		if (operations.length === 0) return failSyntax(end + 1, "empty patch");
		return Effect.succeed(operations);
	});
}

interface PatchLine {
	readonly text: string;
	eol: string;
}

const PATCH_LINE_NORMALIZERS: readonly ((s: string) => string)[] = [
	(s) => s,
	(s) => s.trimEnd(),
	(s) => s.trim(),
	(s) =>
		s
			.trim()
			.replace(/[‐‑‒–—―−]/gu, "-")
			.replace(/[‘’‚‛]/gu, "'")
			.replace(/[“”„‟]/gu, '"')
			.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/gu, " "),
];

function splitPreservingEol(text: string): PatchLine[] {
	const parts = text.match(/[^\r\n]*(?:\r\n|\r|\n|$)/gu) ?? [];
	const out: PatchLine[] = [];
	for (const part of parts) {
		if (!part) continue;
		const eol = part.endsWith("\r\n")
			? "\r\n"
			: part.endsWith("\n")
				? "\n"
				: part.endsWith("\r")
					? "\r"
					: "";
		out.push({ text: eol ? part.slice(0, -eol.length) : part, eol });
	}
	return out;
}

function buildHunkMismatchError(
	filePath: string,
	hunkNumber: number,
	lines: readonly PatchLine[],
	expected: readonly string[],
	start: number,
): ToolExecutionError {
	let best = Math.min(start, Math.max(0, lines.length - 1));
	let bestScore = 0;
	for (let pos = start; pos < lines.length; pos++) {
		let score = 0;
		for (let j = 0; j < expected.length && pos + j < lines.length; j++) {
			if (lines[pos + j]?.text.trim() === expected[j]?.trim()) score++;
		}
		if (score > bestScore) {
			bestScore = score;
			best = pos;
		}
	}
	const first = Math.max(0, Math.min(best - 3, lines.length - 12));
	const excerpt = lines
		.slice(first, first + 12)
		.map((line, idx) => `${String(first + idx + 1).padStart(6)}\t${line.text}`)
		.join("\n");
	return new ToolExecutionError({
		code: "failed",
		toolName: "apply_patch",
		message: `Hunk ${hunkNumber} for ${filePath} did not match the file. Nothing was changed.\nThe file near line ${best + 1} currently reads:\n${excerpt}`,
	});
}

export function applyV4AHunks(
	filePath: string,
	original: string,
	hunks: readonly V4APatchHunk[],
): Effect.Effect<{ readonly text: string; readonly notes: readonly string[] }, ToolExecutionError> {
	return Effect.suspend(() => {
		const hasBom = original.startsWith("\uFEFF");
		const body = hasBom ? original.slice(1) : original;
		const lines = splitPreservingEol(body);
		const notes: string[] = [];
		const originalEnd = lines.at(-1)?.eol ?? "";
		const usualEol = lines.find((line) => line.eol.length > 0)?.eol ?? "\n";
		let cursor = 0;

		for (let index = 0; index < hunks.length; index++) {
			const hunk = hunks[index];
			if (!hunk) continue;
			const hunkNum = index + 1;
			if (hunk.anchor !== undefined) {
				const anchor = hunk.anchor;
				const found = lines.findIndex((line, idx) => idx >= cursor && line.text.includes(anchor));
				if (found < 0) {
					return Effect.fail(buildHunkMismatchError(filePath, hunkNum, lines, [anchor], cursor));
				}
				cursor = found + 1;
			}
			const expected = hunk.lines
				.filter((entry) => entry[0] !== "+")
				.map((entry) => entry.slice(1));
			let at = lines.length;
			if (expected.length > 0) {
				let matched = false;
				for (let rule = 0; rule < PATCH_LINE_NORMALIZERS.length; rule++) {
					const normalize = PATCH_LINE_NORMALIZERS[rule];
					if (!normalize) continue;
					const matches: number[] = [];
					const seek = hunk.end ? Math.max(cursor, lines.length - expected.length) : cursor;
					const canonical = expected.map(normalize);
					for (let pos = seek; pos + expected.length <= lines.length; pos++) {
						let allMatch = true;
						for (let j = 0; j < canonical.length; j++) {
							const row = lines[pos + j];
							if (row === undefined || normalize(row.text) !== canonical[j]) {
								allMatch = false;
								break;
							}
						}
						if (allMatch) matches.push(pos);
					}
					if (matches.length > 1) {
						return Effect.fail(
							new ToolExecutionError({
								code: "failed",
								toolName: "apply_patch",
								message: `Hunk ${hunkNum} for ${filePath} matches ${matches.length} places (lines ${matches.map((m) => m + 1).join(", ")}). Nothing was changed.`,
							}),
						);
					}
					if (matches[0] === undefined) continue;
					at = matches[0];
					matched = true;
					if (rule > 0) {
						notes.push(
							`Note: hunk ${hunkNum} in ${filePath} matched after ${rule === 3 ? "normalising typography" : "ignoring whitespace"}.`,
						);
					}
					break;
				}
				if (!matched) {
					return Effect.fail(buildHunkMismatchError(filePath, hunkNum, lines, expected, cursor));
				}
			} else if (hunk.anchor !== undefined) {
				at = cursor;
			}

			let pos = at;
			const replacement: PatchLine[] = [];
			for (const change of hunk.lines) {
				if (change[0] === "+") {
					replacement.push({ text: change.slice(1), eol: usualEol });
				} else {
					const existing = lines[pos++];
					if (!existing) {
						return Effect.fail(
							new ToolExecutionError({
								code: "failed",
								toolName: "apply_patch",
								message: `Matched hunk ${hunkNum} in ${filePath} exceeds file length.`,
							}),
						);
					}
					if (change[0] === " ") replacement.push(existing);
				}
			}
			lines.splice(at, expected.length, ...replacement);
			cursor = at + replacement.length;
		}

		const last = lines.at(-1);
		for (const line of lines) {
			if (line !== last && !line.eol) line.eol = usualEol;
		}
		if (last) {
			last.eol = hunks.at(-1)?.end ? originalEnd || usualEol : originalEnd;
		}
		const reconstructed = lines.map((line) => `${line.text}${line.eol}`).join("");
		return Effect.succeed({
			text: hasBom ? `\uFEFF${reconstructed}` : reconstructed,
			notes,
		});
	});
}

function atomicWriteFile(filePath: string, content: string, explicitMode?: number): void {
	const dir = dirname(filePath);
	mkdirSync(dir, { recursive: true });
	let originalMode = explicitMode;
	if (originalMode === undefined) {
		try {
			const existingStat = lstatSync(filePath);
			if (existingStat.isFile()) {
				originalMode = existingStat.mode & 0o7777;
			}
		} catch {}
	}
	const tmpName = `.hudson-patch-${hexEncode(randomBytes(8))}.tmp`;
	const tmpPath = join(dir, tmpName);
	writeFileSync(tmpPath, content, "utf8");
	try {
		if (originalMode !== undefined) {
			chmodSync(tmpPath, originalMode);
		}
		renameSync(tmpPath, filePath);
	} catch (error) {
		try {
			unlinkSync(tmpPath);
		} catch {}
		throw error;
	}
}

export function executeApplyPatchTool(
	args: Record<string, unknown>,
	ctx: ToolExecutionContext,
	access?: WorkspaceAccessOptions,
): Effect.Effect<ToolExecutionResult, ToolExecutionError> {
	return Effect.gen(function* () {
		const input = typeof args.input === "string" ? args.input : "";
		if (!input.trim()) {
			return yield* new ToolExecutionError({
				code: "invalid_arguments",
				toolName: "apply_patch",
				message: "Patch input must be a non-empty string.",
			});
		}

		const operations = yield* parseV4APatch(input);
		if (
			access?.writePaths &&
			operations.some(
				(op) => op.kind === "delete" || (op.kind === "update" && op.move !== undefined),
			)
		)
			return yield* new ToolExecutionError({
				code: "denied",
				toolName: "apply_patch",
				message:
					"Deleting or moving an assigned resource requires separate target-specific authorization.",
			});

		interface PlannedWrite {
			readonly kind: "add" | "update" | "delete";
			readonly sourceAbs: string;
			readonly sourceDisplay: string;
			readonly targetAbs: string;
			readonly targetDisplay: string;
			readonly before: string | undefined;
			readonly after: string | undefined;
			readonly mode?: number;
			readonly diff: string;
		}

		const planned: PlannedWrite[] = [];
		const allNotes: string[] = [];
		const virtualContents = new Map<string, string | undefined>();
		const virtualModes = new Map<string, number | undefined>();

		const readVirtual = (absPath: string): string | undefined => {
			if (virtualContents.has(absPath)) return virtualContents.get(absPath);
			try {
				const st = lstatSync(absPath);
				if (!st.isFile()) return undefined;
				const content = readFileSync(absPath, "utf8");
				virtualContents.set(absPath, content);
				virtualModes.set(absPath, st.mode & 0o7777);
				return content;
			} catch {
				virtualContents.set(absPath, undefined);
				virtualModes.set(absPath, undefined);
				return undefined;
			}
		};

		for (const op of operations) {
			const src = yield* resolveWorkspacePath("apply_patch", op.path, ctx, access);
			if (op.kind === "add") {
				const existing = readVirtual(src.absolutePath);
				if (existing !== undefined) {
					return yield* new ToolExecutionError({
						code: "failed",
						toolName: "apply_patch",
						message: `Cannot add ${src.displayPath}: file already exists. Nothing was changed.`,
					});
				}
				const nextContent = `${op.lines.join("\n")}\n`;
				virtualContents.set(src.absolutePath, nextContent);
				const unified = createTwoFilesPatch(
					"/dev/null",
					`b/${src.displayPath}`,
					"",
					nextContent,
					"",
					"",
				);
				planned.push({
					kind: "add",
					sourceAbs: src.absolutePath,
					sourceDisplay: src.displayPath,
					targetAbs: src.absolutePath,
					targetDisplay: src.displayPath,
					before: undefined,
					after: nextContent,
					diff: unified,
				});
				continue;
			}

			if (op.kind === "delete") {
				const existing = readVirtual(src.absolutePath);
				if (existing === undefined) {
					return yield* new ToolExecutionError({
						code: "failed",
						toolName: "apply_patch",
						message: `Cannot delete ${src.displayPath}: file does not exist. Nothing was changed.`,
					});
				}
				virtualContents.set(src.absolutePath, undefined);
				const unified = createTwoFilesPatch(
					`a/${src.displayPath}`,
					"/dev/null",
					existing,
					"",
					"",
					"",
				);
				planned.push({
					kind: "delete",
					sourceAbs: src.absolutePath,
					sourceDisplay: src.displayPath,
					targetAbs: src.absolutePath,
					targetDisplay: src.displayPath,
					before: existing,
					after: undefined,
					diff: unified,
				});
				continue;
			}

			const existing = readVirtual(src.absolutePath);
			if (existing === undefined) {
				return yield* new ToolExecutionError({
					code: "failed",
					toolName: "apply_patch",
					message: `Cannot update ${src.displayPath}: file does not exist. Nothing was changed.`,
				});
			}

			const target =
				op.move !== undefined
					? yield* resolveWorkspacePath("apply_patch", op.move, ctx, access)
					: src;
			if (op.move !== undefined && target.absolutePath !== src.absolutePath) {
				if (readVirtual(target.absolutePath) !== undefined) {
					return yield* new ToolExecutionError({
						code: "failed",
						toolName: "apply_patch",
						message: `Cannot move ${src.displayPath} to ${target.displayPath}: destination already exists. Nothing was changed.`,
					});
				}
			}

			const applied = yield* applyV4AHunks(src.displayPath, existing, op.hunks);
			allNotes.push(...applied.notes);
			const sourceMode = virtualModes.get(src.absolutePath);

			if (target.absolutePath !== src.absolutePath) {
				virtualContents.set(src.absolutePath, undefined);
				virtualModes.set(src.absolutePath, undefined);
			}
			virtualContents.set(target.absolutePath, applied.text);
			virtualModes.set(target.absolutePath, sourceMode);

			const unified = createTwoFilesPatch(
				`a/${src.displayPath}`,
				`b/${target.displayPath}`,
				existing,
				applied.text,
				"",
				"",
			);
			planned.push({
				kind: "update",
				sourceAbs: src.absolutePath,
				sourceDisplay: src.displayPath,
				targetAbs: target.absolutePath,
				targetDisplay: target.displayPath,
				before: existing,
				after: applied.text,
				...(sourceMode !== undefined ? { mode: sourceMode } : {}),
				diff: unified,
			});
		}

		// invariant(07 §4): record original images and POSIX modes before applying writes so any mid-patch IO failure restores prior file state and permissions
		const rollbackSnapshots = new Map<
			string,
			{ readonly content: string; readonly mode: number } | undefined
		>();
		const captureRollback = (absPath: string): void => {
			if (rollbackSnapshots.has(absPath)) return;
			try {
				const st = lstatSync(absPath);
				if (!st.isFile()) {
					rollbackSnapshots.set(absPath, undefined);
					return;
				}
				rollbackSnapshots.set(absPath, {
					content: readFileSync(absPath, "utf8"),
					mode: st.mode & 0o7777,
				});
			} catch {
				rollbackSnapshots.set(absPath, undefined);
			}
		};
		for (const step of planned) {
			captureRollback(step.sourceAbs);
			captureRollback(step.targetAbs);
		}

		yield* Effect.try({
			try: () => {
				for (const step of planned) {
					if (step.kind === "delete") {
						rmSync(step.sourceAbs, { force: true });
					} else if (step.after !== undefined) {
						atomicWriteFile(step.targetAbs, step.after, step.mode);
						if (step.targetAbs !== step.sourceAbs) {
							rmSync(step.sourceAbs, { force: true });
						}
					}
				}
			},
			catch: (error) => {
				for (const [absPath, prior] of rollbackSnapshots) {
					try {
						if (prior === undefined) rmSync(absPath, { force: true });
						else atomicWriteFile(absPath, prior.content, prior.mode);
					} catch {}
				}
				return new ToolExecutionError({
					code: "failed",
					toolName: "apply_patch",
					message: `Patch write failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`,
				});
			},
		});

		const writtenPaths: string[] = [];
		const added: string[] = [];
		const updated: string[] = [];
		const deleted: string[] = [];
		const moved: { readonly from: string; readonly to: string }[] = [];
		const diffs: string[] = [];

		for (const step of planned) {
			diffs.push(step.diff.trimEnd());
			if (step.kind === "add") {
				added.push(step.targetDisplay);
				writtenPaths.push(step.targetDisplay);
			} else if (step.kind === "delete") {
				deleted.push(step.sourceDisplay);
				writtenPaths.push(step.sourceDisplay);
			} else {
				updated.push(step.targetDisplay);
				writtenPaths.push(step.targetDisplay);
				if (step.sourceDisplay !== step.targetDisplay) {
					moved.push({ from: step.sourceDisplay, to: step.targetDisplay });
				}
			}
		}

		const summaryHeader = [
			`Applied patch (${planned.length} file ${planned.length === 1 ? "operation" : "operations"}).`,
			...allNotes,
		].join("\n");

		return {
			content: [{ type: "text", text: `${summaryHeader}\n\n${diffs.join("\n\n")}` }],
			structured: {
				applied: true,
				writtenPaths: [...new Set(writtenPaths)],
				added,
				updated,
				deleted,
				moved,
				notes: allNotes,
				diff: diffs.join("\n\n"),
			},
		};
	});
}
