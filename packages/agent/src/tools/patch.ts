import {
	closeSync,
	fchmodSync,
	constants as fsConstants,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	renameSync,
	rmSync,
	unlinkSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { hexEncode, randomBytes } from "@hudson/protocol/crypto";
import { PrivatePathError } from "@hudson/store/errors";
import { isWithinCanonicalRoot, readConfinedRegularFileSync, writeAllSync } from "@hudson/store/fs";
import { createTwoFilesPatch } from "diff";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import {
	type ToolExecutionContext,
	ToolExecutionError,
	type ToolExecutionResult,
} from "../types.ts";
import { MAX_READ_FILE_BYTES } from "./shared.ts";
import type { WorkspaceAccessOptions } from "./types.ts";
import { getCanonicalRoot, resolveWorkspacePath } from "./workspace-path.ts";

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

const workspaceEditLocks = new Map<string, Semaphore.Semaphore>();

function getWorkspaceEditLock(workspaceRoot: string): Semaphore.Semaphore {
	let lock = workspaceEditLocks.get(workspaceRoot);
	if (lock === undefined) {
		lock = Semaphore.makeUnsafe(1);
		workspaceEditLocks.set(workspaceRoot, lock);
	}
	return lock;
}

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

function syncDirBestEffort(dirPath: string): void {
	const dirFlags =
		fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
	let fd: number | undefined;
	try {
		fd = openSync(dirPath, dirFlags);
		fsyncSync(fd);
	} catch {
		// workaround(fsync-dir): ignore platforms or virtual filesystems that disallow directory fsync
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
	}
}

interface DiskSnapshot {
	readonly content: string;
	readonly mode: number;
	readonly nlink: bigint;
	readonly identity: string;
}

function readConfinedPatchFileSync(
	absPath: string,
	workspaceRoot: string,
): DiskSnapshot | undefined {
	const existing = lstatSync(absPath, { bigint: true, throwIfNoEntry: false });
	if (existing === undefined) return undefined;
	if (existing.isSymbolicLink()) {
		throw new ToolExecutionError({
			code: "denied",
			toolName: "apply_patch",
			message: `Refusing to read symbolic link ${absPath}.`,
		});
	}
	if (!existing.isFile()) {
		throw new ToolExecutionError({
			code: "failed",
			toolName: "apply_patch",
			message: `Refusing to patch non-regular file ${absPath}.`,
		});
	}
	if (existing.nlink !== 1n) {
		throw new ToolExecutionError({
			code: "denied",
			toolName: "apply_patch",
			message: `Refusing to patch hard-linked file ${absPath}.`,
		});
	}
	const readRoot = isWithinCanonicalRoot(absPath, workspaceRoot) ? workspaceRoot : dirname(absPath);
	const segs = relative(readRoot, absPath).split(/[\\/]/u).filter(Boolean);
	try {
		const res = readConfinedRegularFileSync(readRoot, segs, {
			maxBytes: MAX_READ_FILE_BYTES,
			rejectHardLinks: true,
		});
		return {
			content: Buffer.from(res.bytes).toString("utf8"),
			mode: res.mode,
			nlink: res.nlink,
			identity: `${res.dev}:${res.ino}`,
		};
	} catch (error) {
		const code =
			error instanceof PrivatePathError &&
			(error.code === "nlink_mismatch" || error.code === "symlink")
				? "denied"
				: "failed";
		throw new ToolExecutionError({
			code,
			toolName: "apply_patch",
			message: error instanceof Error ? error.message : String(error),
		});
	}
}

const textEncoder = new TextEncoder();

function atomicWriteFile(filePath: string, content: string, explicitMode?: number): void {
	const dir = dirname(filePath);
	mkdirSync(dir, { recursive: true });
	const bytes = textEncoder.encode(content);
	let originalMode = explicitMode;
	const existingStat = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
	if (existingStat) {
		if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
			throw new Error(`Refusing to overwrite non-regular file ${filePath}`);
		}
		if (existingStat.nlink !== 1n) {
			throw new Error(`Refusing to overwrite hard-linked file ${filePath}`);
		}
		if (originalMode === undefined) {
			originalMode = Number(existingStat.mode & 0o7777n);
		}
	}

	const tmpName = `.hudson-patch-${hexEncode(randomBytes(8))}.tmp`;
	const tmpPath = join(dir, tmpName);
	const createFlags =
		fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0);
	const fd = openSync(tmpPath, createFlags, originalMode ?? 0o644);
	let closed = false;
	try {
		writeAllSync(fd, bytes, tmpPath);
		if (originalMode !== undefined) fchmodSync(fd, originalMode);
		fsyncSync(fd);
		closeSync(fd);
		closed = true;
		renameSync(tmpPath, filePath);
		syncDirBestEffort(dir);
	} catch (error) {
		if (!closed) {
			try {
				closeSync(fd);
			} catch {}
		}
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
	const lockRoot = getCanonicalRoot(access?.workspaceRoot ?? ctx.cwd);
	return getWorkspaceEditLock(lockRoot).withPermit(
		Effect.gen(function* () {
			const patchFail = (
				message: string,
				code: "invalid_arguments" | "denied" | "failed" = "failed",
			) => new ToolExecutionError({ code, toolName: "apply_patch", message });
			const input = typeof args.input === "string" ? args.input : "";
			if (!input.trim())
				return yield* patchFail("Patch input must be a non-empty string.", "invalid_arguments");

			const operations = yield* parseV4APatch(input);
			if (
				access?.writePaths &&
				operations.some(
					(op) => op.kind === "delete" || (op.kind === "update" && op.move !== undefined),
				)
			) {
				return yield* patchFail(
					"Deleting or moving an assigned resource requires separate target-specific authorization.",
					"denied",
				);
			}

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
			const pathToIdentity = new Map<string, string>();
			const virtualByIdentity = new Map<
				string,
				{ content: string | undefined; mode: number | undefined }
			>();

			const readVirtual = (
				absPath: string,
			): {
				readonly id: string;
				readonly content: string | undefined;
				readonly mode: number | undefined;
			} => {
				const knownId = pathToIdentity.get(absPath);
				if (knownId !== undefined) {
					const entry = virtualByIdentity.get(knownId);
					return { id: knownId, content: entry?.content, mode: entry?.mode };
				}
				const snap = readConfinedPatchFileSync(absPath, lockRoot);
				if (snap === undefined) {
					const id = `missing:${absPath}`;
					pathToIdentity.set(absPath, id);
					virtualByIdentity.set(id, { content: undefined, mode: undefined });
					return { id, content: undefined, mode: undefined };
				}
				pathToIdentity.set(absPath, snap.identity);
				if (!virtualByIdentity.has(snap.identity)) {
					virtualByIdentity.set(snap.identity, { content: snap.content, mode: snap.mode });
				}
				const entry = virtualByIdentity.get(snap.identity);
				return { id: snap.identity, content: entry?.content, mode: entry?.mode };
			};

			for (const op of operations) {
				const src = yield* resolveWorkspacePath("apply_patch", op.path, ctx, access);
				if (op.kind === "add") {
					const existing = readVirtual(src.absolutePath);
					if (existing.content !== undefined)
						return yield* patchFail(
							`Cannot add ${src.displayPath}: file already exists. Nothing was changed.`,
						);
					const nextContent = `${op.lines.join("\n")}\n`;
					virtualByIdentity.set(existing.id, { content: nextContent, mode: existing.mode });
					planned.push({
						kind: "add",
						sourceAbs: src.absolutePath,
						sourceDisplay: src.displayPath,
						targetAbs: src.absolutePath,
						targetDisplay: src.displayPath,
						before: undefined,
						after: nextContent,
						diff: createTwoFilesPatch("/dev/null", `b/${src.displayPath}`, "", nextContent, "", ""),
					});
					continue;
				}

				if (op.kind === "delete") {
					const existing = readVirtual(src.absolutePath);
					if (existing.content === undefined)
						return yield* patchFail(
							`Cannot delete ${src.displayPath}: file does not exist. Nothing was changed.`,
						);
					virtualByIdentity.set(existing.id, { content: undefined, mode: undefined });
					planned.push({
						kind: "delete",
						sourceAbs: src.absolutePath,
						sourceDisplay: src.displayPath,
						targetAbs: src.absolutePath,
						targetDisplay: src.displayPath,
						before: existing.content,
						after: undefined,
						diff: createTwoFilesPatch(
							`a/${src.displayPath}`,
							"/dev/null",
							existing.content,
							"",
							"",
							"",
						),
					});
					continue;
				}

				const existing = readVirtual(src.absolutePath);
				if (existing.content === undefined)
					return yield* patchFail(
						`Cannot update ${src.displayPath}: file does not exist. Nothing was changed.`,
					);

				const target =
					op.move !== undefined
						? yield* resolveWorkspacePath("apply_patch", op.move, ctx, access)
						: src;
				let targetState = existing;
				if (op.move !== undefined && target.absolutePath !== src.absolutePath) {
					targetState = readVirtual(target.absolutePath);
					if (targetState.content !== undefined)
						return yield* patchFail(
							`Cannot move ${src.displayPath} to ${target.displayPath}: destination already exists. Nothing was changed.`,
						);
				}

				const applied = yield* applyV4AHunks(src.displayPath, existing.content, op.hunks);
				allNotes.push(...applied.notes);
				const sourceMode = existing.mode;

				if (target.absolutePath !== src.absolutePath) {
					virtualByIdentity.set(existing.id, { content: undefined, mode: undefined });
				}
				virtualByIdentity.set(targetState.id, { content: applied.text, mode: sourceMode });

				const unified = createTwoFilesPatch(
					`a/${src.displayPath}`,
					`b/${target.displayPath}`,
					existing.content,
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
					before: existing.content,
					after: applied.text,
					...(sourceMode !== undefined ? { mode: sourceMode } : {}),
					diff: unified,
				});
			}

			// invariant(07 §4): snapshot initial file states by path and inode identity before commit so reverse rollback restores prior contents and permissions
			const rollbackByPath = new Map<string, DiskSnapshot | undefined>();
			const captureInitial = (absPath: string): void => {
				if (rollbackByPath.has(absPath)) return;
				rollbackByPath.set(absPath, readConfinedPatchFileSync(absPath, lockRoot));
			};
			for (const step of planned) {
				captureInitial(step.sourceAbs);
				captureInitial(step.targetAbs);
			}

			interface UndoRecord {
				readonly path: string;
				readonly restore: DiskSnapshot | undefined;
			}

			yield* Effect.uninterruptibleMask(() =>
				Effect.try({
					try: () => {
						const undoStack: UndoRecord[] = [];
						let currentStepIndex = -1;
						try {
							for (let i = 0; i < planned.length; i++) {
								currentStepIndex = i;
								const step = planned[i] as PlannedWrite;
								if (step.kind === "delete") {
									undoStack.push({
										path: step.sourceAbs,
										restore: readConfinedPatchFileSync(step.sourceAbs, lockRoot),
									});
									rmSync(step.sourceAbs, { force: true });
								} else if (step.after !== undefined) {
									undoStack.push({
										path: step.targetAbs,
										restore: readConfinedPatchFileSync(step.targetAbs, lockRoot),
									});
									atomicWriteFile(step.targetAbs, step.after, step.mode);
									if (step.targetAbs !== step.sourceAbs) {
										undoStack.push({
											path: step.sourceAbs,
											restore: readConfinedPatchFileSync(step.sourceAbs, lockRoot),
										});
										rmSync(step.sourceAbs, { force: true });
									}
								}
							}
						} catch (error) {
							const unrestored: string[] = [];
							const seenRollback = new Set<string>();
							for (let j = undoStack.length - 1; j >= 0; j--) {
								const rec = undoStack[j] as UndoRecord;
								if (seenRollback.has(rec.path)) continue;
								const initial = rollbackByPath.has(rec.path)
									? rollbackByPath.get(rec.path)
									: rec.restore;
								seenRollback.add(rec.path);
								try {
									if (initial === undefined) {
										rmSync(rec.path, { force: true });
									} else {
										atomicWriteFile(rec.path, initial.content, initial.mode);
									}
								} catch (rollbackError) {
									const detail =
										rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
									unrestored.push(`${rec.path} (${detail})`);
								}
							}
							const primaryMsg = error instanceof Error ? error.message : String(error);
							const stepMsg =
								currentStepIndex >= 0 ? `step ${currentStepIndex + 1}/${planned.length}` : "commit";
							if (unrestored.length > 0) {
								throw new ToolExecutionError({
									code: "failed",
									toolName: "apply_patch",
									message: `Patch write failed at ${stepMsg} (${primaryMsg}); rollback failed to restore: ${unrestored.join("; ")}`,
								});
							}
							throw new ToolExecutionError({
								code: "failed",
								toolName: "apply_patch",
								message: `Patch write failed at ${stepMsg} and was rolled back: ${primaryMsg}`,
							});
						}
					},
					catch: (error) =>
						error instanceof ToolExecutionError
							? error
							: new ToolExecutionError({
									code: "failed",
									toolName: "apply_patch",
									message: `Patch write failed: ${error instanceof Error ? error.message : String(error)}`,
								}),
				}),
			);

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
		}),
	);
}
