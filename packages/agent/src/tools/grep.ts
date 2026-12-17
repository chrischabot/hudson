import { spawn } from "node:child_process";
import { basename, relative } from "node:path";
import * as Effect from "effect/Effect";
import {
	type ToolExecutionContext,
	ToolExecutionError,
	type ToolExecutionResult,
} from "../types.ts";
import { isPlainRecord, MAX_READ_FILE_BYTES } from "./shared.ts";
import type { WorkspaceAccessOptions } from "./types.ts";
import { collectFiles, fileSelector, hasBinaryNul, readRegularFileOrDir } from "./workspace-fs.ts";
import { getCanonicalRoot, resolveWorkspacePath } from "./workspace-path.ts";

const GREP_MAX_LINE_CHARS = 500;
const GREP_DEFAULT_MAX_COUNT = 100;
const RG_PATTERN_ERROR_RE =
	/(?:regex parse error|PCRE2:|unclosed|invalid repetition|look-around|backreference|syntax error|error parsing glob)/iu;

function centerOversizedLine(
	line: string,
	matchColumn: number,
	maxChars = GREP_MAX_LINE_CHARS,
): string {
	const cleaned = line.replace(/\r?\n$/u, "");
	if (cleaned.length <= maxChars) return cleaned;
	const half = Math.floor(maxChars / 2);
	let start = Math.max(0, matchColumn - half);
	let end = start + maxChars;
	if (end > cleaned.length) {
		end = cleaned.length;
		start = Math.max(0, end - maxChars);
	}
	if (start > 0 && /[\uDC00-\uDFFF]/u.test(cleaned[start] ?? "")) start--;
	if (end < cleaned.length && /[\uD800-\uDBFF]/u.test(cleaned[end - 1] ?? "")) end++;
	const prefix = start > 0 ? "…" : "";
	const suffix = end < cleaned.length ? "…" : "";
	return `${prefix}${cleaned.slice(start, end)}${suffix}`;
}

interface GrepMatchRow {
	readonly path: string;
	readonly line: number;
	readonly text: string;
	readonly isContext?: boolean;
}

interface SinglePatternGrepResult {
	readonly pattern: string;
	readonly matches: readonly GrepMatchRow[];
	readonly files: readonly string[];
	readonly observedMatches: number;
	readonly truncated: boolean;
	readonly incomplete?: boolean;
}

interface SearchOptions {
	readonly glob?: string;
	readonly fixedStrings: boolean;
	readonly ignoreCase: boolean;
	readonly context: number;
	readonly filesWithMatches: boolean;
	readonly maxCount: number;
	readonly hidden: boolean;
	readonly offset: number;
	readonly signal?: AbortSignal;
}

function matchPage(pattern: string, options: SearchOptions) {
	const matches: GrepMatchRow[] = [];
	const files = new Set<string>();
	const recent: GrepMatchRow[] = [];
	let totalMatches = 0;
	let lastSelected = 0;
	let lastEmitted = 0;
	let previousPath: string | undefined;
	let truncated = false;
	const emitContext = (row: GrepMatchRow) => {
		if (row.line <= lastEmitted) return;
		lastEmitted = row.line;
		matches.push({ ...row, isContext: true });
	};
	const accept = (path: string, line: number, raw: string, column: number) => {
		const matched = column >= 0;
		if (options.filesWithMatches) {
			if (matched) files.add(path);
			return true;
		}
		if (matched) totalMatches++;
		if (previousPath !== path) {
			previousPath = path;
			recent.length = 0;
			lastSelected = lastEmitted = 0;
		}
		if (matched && totalMatches > options.offset + options.maxCount) {
			truncated = true;
			return false;
		}
		const row = { path, line, text: centerOversizedLine(raw, Math.max(0, column)) };
		if (matched && totalMatches > options.offset) {
			files.add(path);
			for (const before of recent) {
				if (line - before.line <= options.context) emitContext(before);
			}
			matches.push(row);
			lastSelected = lastEmitted = line;
		} else if (lastSelected > 0 && line - lastSelected <= options.context) emitContext(row);
		if (options.context > 0) {
			recent.push(row);
			if (recent.length > options.context) recent.shift();
		}
		return true;
	};
	const result = (): SinglePatternGrepResult => {
		const sorted = [...files].sort();
		const end = options.offset + options.maxCount;
		return {
			pattern,
			matches,
			files: options.filesWithMatches ? sorted.slice(options.offset, end) : sorted,
			observedMatches: options.filesWithMatches ? sorted.length : totalMatches,
			truncated: truncated || (options.filesWithMatches && sorted.length > end),
		};
	};
	return { accept, result };
}

function runRipgrepPattern(
	rgBinary: string,
	pattern: string,
	targetAbs: string,
	baseRoot: string,
	options: SearchOptions,
): Effect.Effect<SinglePatternGrepResult | "rg_missing", ToolExecutionError> {
	return Effect.callback<SinglePatternGrepResult | "rg_missing", ToolExecutionError>(
		(resume, fiberSignal) => {
			const rgArgs: string[] = [
				"--no-config",
				"--json",
				"--color=never",
				"--sort",
				"path",
				"--no-require-git",
			];
			if (options.fixedStrings) rgArgs.push("-F");
			if (options.ignoreCase) rgArgs.push("-i");
			if (options.filesWithMatches) rgArgs.push("--max-count", "1");
			if (options.hidden) rgArgs.push("--hidden", "--no-ignore");
			else rgArgs.push("--glob", "!node_modules/");
			if (options.context > 0 && !options.filesWithMatches) {
				rgArgs.push("-C", String(options.context));
			}
			const selected = fileSelector(targetAbs, options.glob);
			const filename = options.glob && !options.glob.startsWith("!") && basename(options.glob);
			if (filename && /^\*\.[\w.-]+$/u.test(filename))
				rgArgs.push("--type-add", `hudson:${filename}`, "--type", "hudson");
			rgArgs.push("--", pattern, targetAbs);

			const combinedSignal = options.signal
				? AbortSignal.any([fiberSignal, options.signal])
				: fiberSignal;

			const child = spawn(rgBinary, rgArgs, {
				stdio: ["ignore", "pipe", "pipe"],
			});

			let stdoutBuf = "";
			let stderrBuf = "";
			const page = matchPage(pattern, options);
			let malformed = false;
			let stoppedEarly = false;
			let settled = false;

			const stopEarly = () => {
				if (stoppedEarly) return;
				stoppedEarly = true;
				try {
					child.kill("SIGTERM");
				} catch {}
			};

			const finish = (
				eff: Effect.Effect<SinglePatternGrepResult | "rg_missing", ToolExecutionError>,
			) => {
				if (settled) return;
				settled = true;
				resume(eff);
			};

			const onAbort = () => {
				try {
					child.kill("SIGTERM");
				} catch {}
				finish(
					Effect.fail(
						new ToolExecutionError({
							code: "aborted",
							toolName: "grep",
							message: "grep was aborted.",
						}),
					),
				);
			};

			if (combinedSignal.aborted) {
				onAbort();
				return;
			}
			combinedSignal.addEventListener("abort", onAbort, { once: true });

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: unknown;
				try {
					event = JSON.parse(line);
				} catch {
					malformed = true;
					return;
				}
				if (!isPlainRecord(event) || !isPlainRecord(event.data)) return;
				const eventType = event.type;
				if (eventType !== "match" && eventType !== "context") return;
				const data = event.data;
				const pathObj = isPlainRecord(data.path) ? data.path : undefined;
				const rawPath = typeof pathObj?.text === "string" ? pathObj.text : targetAbs;
				if (selected && !selected(rawPath)) return;
				const relPath = relative(baseRoot, rawPath) || rawPath;
				const lineNum = typeof data.line_number === "number" ? data.line_number : 0;
				const linesObj = isPlainRecord(data.lines) ? data.lines : undefined;
				const rawText =
					typeof linesObj?.text === "string"
						? linesObj.text
						: typeof linesObj?.bytes === "string"
							? Buffer.from(linesObj.bytes, "base64").toString("utf8")
							: "";
				let column = -1;
				if (eventType === "match") {
					column = 0;
					if (
						rawText.length > GREP_MAX_LINE_CHARS &&
						Array.isArray(data.submatches) &&
						isPlainRecord(data.submatches[0])
					) {
						const start = data.submatches[0].start;
						if (typeof start === "number" && start > 0) {
							column = Buffer.from(rawText).toString("utf8", 0, start).length;
						}
					}
				}
				if (!page.accept(relPath, lineNum, rawText, column)) stopEarly();
			};

			child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
				if (stoppedEarly) return;
				stdoutBuf += chunk;
				let nl = stdoutBuf.indexOf("\n");
				while (nl >= 0) {
					processLine(stdoutBuf.slice(0, nl));
					stdoutBuf = stdoutBuf.slice(nl + 1);
					if (stoppedEarly) {
						stdoutBuf = "";
						return;
					}
					nl = stdoutBuf.indexOf("\n");
				}
			});

			child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
				stderrBuf += chunk;
			});

			child.on("error", (error: NodeJS.ErrnoException) => {
				combinedSignal.removeEventListener("abort", onAbort);
				if (error.code === "ENOENT") {
					finish(Effect.succeed("rg_missing"));
					return;
				}
				finish(
					Effect.fail(
						new ToolExecutionError({
							code: "failed",
							toolName: "grep",
							message: `ripgrep failed: ${error.message}`,
						}),
					),
				);
			});

			child.on("close", (code) => {
				combinedSignal.removeEventListener("abort", onAbort);
				if (!stoppedEarly && stdoutBuf.trim().length > 0) processLine(stdoutBuf);
				if (malformed || (!stoppedEarly && code !== 0 && code !== 1)) {
					const details = stderrBuf.trim();
					const invalid = RG_PATTERN_ERROR_RE.test(details);
					if (!malformed && !invalid && code === 2 && page.result().observedMatches > 0) {
						finish(Effect.succeed({ ...page.result(), incomplete: true }));
						return;
					}
					finish(
						Effect.fail(
							new ToolExecutionError({
								code: invalid ? "invalid_arguments" : "failed",
								toolName: "grep",
								message: invalid
									? `Invalid grep pattern "${pattern}": ${details}`
									: `Search incomplete: ${details || "ripgrep ended without a complete result."}`,
							}),
						),
					);
					return;
				}
				finish(Effect.succeed(page.result()));
			});

			return Effect.sync(() => {
				combinedSignal.removeEventListener("abort", onAbort);
				try {
					child.kill("SIGTERM");
				} catch {}
			});
		},
	);
}

const SAVED_OUTPUT_REF_RE = /^(?:blob:[a-f0-9]{64}|cmd:[A-Za-z0-9._-]+)$/u;

function textSearch(pattern: string, options: SearchOptions) {
	const page = matchPage(pattern, options);
	const regex = options.fixedStrings
		? undefined
		: new RegExp(pattern, options.ignoreCase ? "iu" : "u");
	const needle = options.ignoreCase ? pattern.toLowerCase() : pattern;
	const scan = (path: string, text: string) => {
		const lines = text.split(/\r?\n/u);
		if (lines.at(-1) === "") lines.pop();
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i] ?? "";
			const column = regex
				? (regex.exec(line)?.index ?? -1)
				: (options.ignoreCase ? line.toLowerCase() : line).indexOf(needle);
			if (column < 0 && options.context === 0) continue;
			if (!page.accept(path, i + 1, line, column)) return false;
			if (column >= 0 && options.filesWithMatches) break;
		}
		return true;
	};
	return { scan, result: page.result };
}

function runFallbackGrepPattern(
	pattern: string,
	targetAbs: string,
	baseRoot: string,
	options: SearchOptions,
) {
	return Effect.try({
		try: () => {
			const search = textSearch(pattern, options);
			const { files, unreadable } = collectFiles(targetAbs, {
				workspaceRoot: baseRoot,
				...(options.glob !== undefined ? { glob: options.glob } : {}),
				hidden: options.hidden,
				limit: Number.POSITIVE_INFINITY,
			});
			let partial = unreadable > 0;
			for (const file of files) {
				const path = relative(baseRoot, file) || file;
				let read: ReturnType<typeof readRegularFileOrDir>;
				try {
					read = readRegularFileOrDir("grep", file, path, MAX_READ_FILE_BYTES);
				} catch (error) {
					if (file === targetAbs) throw error;
					partial = true;
					continue;
				}
				if (read.kind !== "file" || hasBinaryNul(read.bytes)) continue;
				if (!search.scan(path, read.bytes.toString("utf8"))) break;
			}
			return partial ? { ...search.result(), incomplete: true } : search.result();
		},
		catch: (error) =>
			error instanceof ToolExecutionError
				? error
				: new ToolExecutionError({
						code: "failed",
						toolName: "grep",
						message: `Search incomplete: ${error instanceof Error ? error.message : String(error)}`,
					}),
	});
}

export function executeGrepTool(
	args: Record<string, unknown>,
	ctx: ToolExecutionContext,
	access?: WorkspaceAccessOptions,
): Effect.Effect<ToolExecutionResult, ToolExecutionError> {
	return Effect.gen(function* () {
		const patternList: string[] = [];
		if (typeof args.pattern === "string" && args.pattern.length > 0) {
			patternList.push(args.pattern);
		}
		if (Array.isArray(args.patterns)) {
			for (const entry of args.patterns) {
				if (typeof entry === "string" && entry.length > 0) patternList.push(entry);
			}
		}
		if (patternList.length === 0 || patternList.length > 8) {
			return yield* new ToolExecutionError({
				code: "invalid_arguments",
				toolName: "grep",
				message: "Provide pattern or between 1 and 8 non-empty patterns.",
			});
		}

		const fixedStrings = args.fixed_strings === true;
		if (!fixedStrings) {
			for (const pat of patternList) {
				try {
					new RegExp(pat, "u");
				} catch (error) {
					return yield* new ToolExecutionError({
						code: "invalid_arguments",
						toolName: "grep",
						message: `Invalid regex "${pat}": ${error instanceof Error ? error.message : String(error)}`,
					});
				}
			}
		}

		const pathArg = typeof args.path === "string" ? args.path : ".";
		const ignoreCase = args.ignore_case === true;
		const context =
			typeof args.context === "number" ? Math.max(0, Math.min(10, Math.floor(args.context))) : 0;
		const filesWithMatches = args.files_with_matches === true;
		const maxCount =
			typeof args.max_count === "number" && args.max_count > 0
				? Math.floor(args.max_count)
				: GREP_DEFAULT_MAX_COUNT;
		const hidden = args.hidden === true;
		const offset = typeof args.offset === "number" && args.offset > 0 ? Math.floor(args.offset) : 0;
		const glob = typeof args.glob === "string" ? args.glob : undefined;
		const rgBinary = access?.ripgrepBinary ?? "rg";

		const options = {
			...(glob !== undefined ? { glob } : {}),
			fixedStrings,
			ignoreCase,
			context,
			filesWithMatches,
			maxCount,
			hidden,
			offset,
			...(ctx.signal ? { signal: ctx.signal } : {}),
		};
		const results: SinglePatternGrepResult[] = [];
		const savedTarget = access?.readSaved && SAVED_OUTPUT_REF_RE.test(pathArg);
		if (savedTarget && access?.readSaved) {
			const saved = yield* access.readSaved(pathArg, ctx);
			if (!saved)
				return {
					content: [{ type: "text", text: `grep failed: saved output ${pathArg} is unavailable.` }],
					isError: true,
					structured: { patterns: [], files: [], incomplete: true, truncated: false },
				};
			const text = new TextDecoder().decode(saved);
			for (const pattern of patternList) {
				const search = textSearch(pattern, options);
				search.scan(pathArg, text);
				results.push(search.result());
			}
		} else {
			const { absolutePath } = yield* resolveWorkspacePath("grep", pathArg, ctx, access);
			const baseRoot = getCanonicalRoot(access?.workspaceRoot ?? ctx.cwd);
			for (const pattern of patternList) {
				const found = yield* runRipgrepPattern(rgBinary, pattern, absolutePath, baseRoot, options);
				results.push(
					found === "rg_missing"
						? yield* runFallbackGrepPattern(pattern, absolutePath, baseRoot, options)
						: found,
				);
			}
		}

		const renderedSections: string[] = [];
		const allFiles = new Set<string>();
		let grandTotal = 0;
		let anyTruncated = false;

		for (const res of results) {
			grandTotal += res.observedMatches;
			if (res.truncated) anyTruncated = true;
			for (const f of res.files) allFiles.add(f);
			const prefix = results.length > 1 ? `[Pattern: ${res.pattern}]\n` : "";
			if (filesWithMatches) {
				renderedSections.push(
					`${prefix}${res.files.length > 0 ? res.files.join("\n") : "No matches found."}`,
				);
			} else if (res.matches.length === 0) {
				renderedSections.push(`${prefix}No matches found.`);
			} else {
				const lines = res.matches.map((m) =>
					m.isContext ? `${m.path}-${m.line}-${m.text}` : `${m.path}:${m.line}:${m.text}`,
				);
				renderedSections.push(`${prefix}${lines.join("\n")}`);
			}
		}

		const incomplete = results.some((res) => res.incomplete);
		const count = (n: number, partial: boolean) =>
			partial ? { matchesAtLeast: n } : { totalMatches: n };
		const patterns = results.map(({ observedMatches, ...entry }) => ({
			...entry,
			...count(observedMatches, !!entry.incomplete || (entry.truncated && !filesWithMatches)),
		}));
		if (incomplete) renderedSections.push("[Some files could not be searched.]");
		if (anyTruncated)
			renderedSections.push(`[More matches. Continue with offset=${offset + maxCount}.]`);
		return {
			content: [{ type: "text", text: renderedSections.join("\n\n") }],
			truncated: anyTruncated,
			structured: {
				patterns,
				...(incomplete ? { incomplete: true } : {}),
				...(anyTruncated ? { nextOffset: offset + maxCount } : {}),
				files: [...allFiles].sort(),
				...count(grandTotal, incomplete || (anyTruncated && !filesWithMatches)),
				truncated: anyTruncated,
			},
		};
	});
}
