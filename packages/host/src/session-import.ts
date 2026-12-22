import { Database } from "bun:sqlite";
import { closeSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import type {
	ImportSourceKind,
	SessionImportCandidate,
	SessionImportSourceError,
} from "@hudson/protocol/ssp/onboarding";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

const MAX_PEEK_LINES = 64;
const MAX_PEEK_BYTES = 128 * 1024;
const DEFAULT_LIMIT = 50;

interface DiscoverImportOptions {
	readonly homeDir?: string;
	readonly sources?: readonly ImportSourceKind[];
	readonly projectPath?: string;
	readonly query?: string;
	readonly limit?: number;
	readonly offset?: number;
}

interface DiscoverImportResult {
	readonly candidates: readonly SessionImportCandidate[];
	readonly total: number;
	readonly hasMore: boolean;
	readonly errors: readonly SessionImportSourceError[];
}

function deterministicClientThreadId(source: ImportSourceKind, canonicalPath: string): string {
	const digest = sha256(
		new TextEncoder().encode(`hudson/session-import/v1:${source}:${canonicalPath}`),
	);
	const hex = hexEncode(digest);
	return `imp_${source}_${hex.slice(0, 24)}`;
}

function isRegularNoSymlink(targetPath: string, expectedRoot?: string): string | null {
	try {
		const stat = lstatSync(targetPath, { throwIfNoEntry: false });
		if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
		const canonical = realpathSync(targetPath);
		if (expectedRoot !== undefined) {
			const rootCanon = realpathSync(expectedRoot);
			if (canonical !== rootCanon && !canonical.startsWith(`${rootCanon}/`)) return null;
		}
		return canonical;
	} catch {
		return null;
	}
}

function isSafeDirectory(targetPath: string): string | null {
	try {
		const stat = lstatSync(targetPath, { throwIfNoEntry: false });
		if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return null;
		return realpathSync(targetPath);
	} catch {
		return null;
	}
}

function readHeadLinesBounded(filePath: string): readonly string[] {
	const fd = openSync(filePath, "r");
	try {
		const buf = Buffer.allocUnsafe(MAX_PEEK_BYTES);
		const bytesRead = readSync(fd, buf, 0, MAX_PEEK_BYTES, 0);
		if (bytesRead <= 0) return [];
		const text = buf.toString("utf8", 0, bytesRead);
		return text.split(/\r?\n/u).slice(0, MAX_PEEK_LINES);
	} finally {
		closeSync(fd);
	}
}

function isExistingDir(dirPath: string | null): boolean {
	if (!dirPath) return false;
	const st = lstatSync(dirPath, { throwIfNoEntry: false });
	return Boolean(st?.isDirectory());
}

function discoverClaudeCandidates(
	homeDir: string,
	nowMs: number,
	errors: SessionImportSourceError[],
): readonly SessionImportCandidate[] {
	const root = join(homeDir, ".claude", "projects");
	const canonRoot = isSafeDirectory(root);
	if (!canonRoot) return [];
	const out: SessionImportCandidate[] = [];
	let projectDirs: string[];
	try {
		projectDirs = readdirSync(canonRoot);
	} catch (err) {
		errors.push({
			source: "claude_code",
			path: canonRoot,
			message: err instanceof Error ? err.message : String(err),
		});
		return out;
	}
	for (const projEntry of projectDirs) {
		const projDir = isSafeDirectory(join(canonRoot, projEntry));
		if (!projDir) continue;
		let files: string[];
		try {
			files = readdirSync(projDir);
		} catch {
			continue;
		}
		for (const file of files) {
			if (!file.endsWith(".jsonl")) continue;
			const canonicalFile = isRegularNoSymlink(join(projDir, file), canonRoot);
			if (!canonicalFile) continue;
			try {
				const st = lstatSync(canonicalFile);
				const lines = readHeadLinesBounded(canonicalFile);
				let workspacePath: string | null = null;
				let title: string | null = null;
				let messageCount = 0;
				for (const line of lines) {
					if (!line.trim()) continue;
					let parsed: Record<string, unknown>;
					try {
						parsed = JSON.parse(line) as Record<string, unknown>;
					} catch {
						continue;
					}
					if (typeof parsed.cwd === "string" && parsed.cwd.length > 0 && !workspacePath) {
						workspacePath = parsed.cwd;
					}
					if (parsed.type === "user" || parsed.type === "assistant") {
						messageCount += 1;
						if (title === null && parsed.type === "user") {
							const msg = parsed.message as Record<string, unknown> | undefined;
							const content = typeof msg?.content === "string" ? msg.content : "";
							const lineTitle = content.trim().split(/\r?\n/u)[0]?.slice(0, 80).trim();
							if (lineTitle) title = lineTitle;
						}
					}
				}
				if (workspacePath !== null && !isExistingDir(workspacePath)) continue;
				if (messageCount === 0) continue;
				const clientThreadId = deterministicClientThreadId("claude_code", canonicalFile);
				out.push({
					candidateId: clientThreadId,
					source: "claude_code",
					path: canonicalFile,
					title: title ?? `Claude Code session (${basename(canonicalFile, ".jsonl").slice(0, 8)})`,
					workspacePath,
					updatedAtMs: Math.max(0, Math.trunc(st.mtimeMs || nowMs)),
					messageCount,
					clientThreadId,
				});
			} catch (err) {
				errors.push({
					source: "claude_code",
					path: canonicalFile,
					message: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}
	return out;
}

function collectFilesRecursive(dirPath: string, suffix: string, out: string[] = []): string[] {
	const canon = isSafeDirectory(dirPath);
	if (!canon) return out;
	let entries: string[];
	try {
		entries = readdirSync(canon);
	} catch {
		return out;
	}
	for (const entry of entries) {
		const full = join(canon, entry);
		const st = lstatSync(full, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink()) continue;
		if (st.isDirectory()) collectFilesRecursive(full, suffix, out);
		else if (st.isFile() && entry.endsWith(suffix)) out.push(realpathSync(full));
	}
	return out;
}

function discoverCodexCandidates(
	homeDir: string,
	nowMs: number,
	errors: SessionImportSourceError[],
): readonly SessionImportCandidate[] {
	const root = join(homeDir, ".codex", "sessions");
	const canonRoot = isSafeDirectory(root);
	if (!canonRoot) return [];
	const out: SessionImportCandidate[] = [];
	const files = collectFilesRecursive(canonRoot, ".jsonl");
	for (const canonicalFile of files) {
		try {
			const st = lstatSync(canonicalFile);
			const lines = readHeadLinesBounded(canonicalFile);
			let workspacePath: string | null = null;
			let title: string | null = null;
			let messageCount = 0;
			let isReviewSubagent = false;
			for (const line of lines) {
				if (!line.trim()) continue;
				let parsed: Record<string, unknown>;
				try {
					parsed = JSON.parse(line) as Record<string, unknown>;
				} catch {
					continue;
				}
				const payload =
					parsed.payload && typeof parsed.payload === "object"
						? (parsed.payload as Record<string, unknown>)
						: undefined;
				if (parsed.type === "session_meta" && payload) {
					const source =
						payload.source && typeof payload.source === "object"
							? (payload.source as Record<string, unknown>)
							: undefined;
					if (source?.subagent !== undefined) {
						isReviewSubagent = true;
						break;
					}
					if (typeof payload.cwd === "string" && payload.cwd.length > 0) {
						workspacePath = payload.cwd;
					}
				}
				if (parsed.type === "response_item" || parsed.type === "event_msg") {
					messageCount += 1;
					if (
						title === null &&
						payload?.type === "message" &&
						payload?.role === "user" &&
						Array.isArray(payload.content)
					) {
						const textPart = payload.content.find(
							(part): part is { readonly text: string } =>
								typeof part === "object" &&
								part !== null &&
								"text" in part &&
								typeof part.text === "string",
						);
						const clean = textPart?.text.trim().split(/\r?\n/u)[0]?.slice(0, 80).trim();
						if (clean) title = clean;
					}
				}
			}
			if (isReviewSubagent) continue;
			if (workspacePath !== null && !isExistingDir(workspacePath)) continue;
			if (messageCount === 0) continue;
			const clientThreadId = deterministicClientThreadId("codex", canonicalFile);
			out.push({
				candidateId: clientThreadId,
				source: "codex",
				path: canonicalFile,
				title: title ?? `Codex session (${basename(canonicalFile, ".jsonl").slice(0, 8)})`,
				workspacePath,
				updatedAtMs: Math.max(0, Math.trunc(st.mtimeMs || nowMs)),
				messageCount,
				clientThreadId,
			});
		} catch (err) {
			errors.push({
				source: "codex",
				path: canonicalFile,
				message: err instanceof Error ? err.message : String(err),
			});
		}
	}
	return out;
}

function readCursorComposerTitles(
	vscdbPath: string,
	errors: SessionImportSourceError[],
): ReadonlyMap<string, string> {
	const titles = new Map<string, string>();
	const canonicalDb = isRegularNoSymlink(vscdbPath, dirname(vscdbPath));
	if (!canonicalDb) return titles;
	let db: Database | undefined;
	try {
		db = new Database(canonicalDb, { readonly: true, create: false });
		db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 250;");
		const row = db
			.query<{ readonly value: unknown }, []>(
				"SELECT value FROM ItemTable WHERE key = 'composer.composerData' LIMIT 1",
			)
			.get();
		if (row && typeof row.value === "string") {
			const data = JSON.parse(row.value) as {
				readonly allComposers?: readonly {
					readonly composerId?: unknown;
					readonly name?: unknown;
				}[];
			};
			for (const entry of data.allComposers ?? []) {
				const id = typeof entry.composerId === "string" ? entry.composerId : "";
				const name = typeof entry.name === "string" ? entry.name.trim() : "";
				if (id && name) titles.set(id, name);
			}
		}
	} catch (err) {
		errors.push({
			source: "cursor",
			path: canonicalDb,
			message: `Cursor database unreadable: ${err instanceof Error ? err.message : String(err)}`,
		});
	} finally {
		db?.close();
	}
	return titles;
}

function discoverCursorCandidates(
	homeDir: string,
	nowMs: number,
	errors: SessionImportSourceError[],
): readonly SessionImportCandidate[] {
	const root = join(homeDir, ".cursor", "projects");
	const canonRoot = isSafeDirectory(root);
	if (!canonRoot) return [];
	const vscdbCandidates = [
		join(
			homeDir,
			"Library",
			"Application Support",
			"Cursor",
			"User",
			"globalStorage",
			"state.vscdb",
		),
		join(homeDir, ".config", "Cursor", "User", "globalStorage", "state.vscdb"),
	];
	const composerTitles = new Map<string, string>();
	for (const candidate of vscdbCandidates) {
		for (const [id, name] of readCursorComposerTitles(candidate, errors)) {
			composerTitles.set(id, name);
		}
	}
	const out: SessionImportCandidate[] = [];
	let projectDirs: string[];
	try {
		projectDirs = readdirSync(canonRoot);
	} catch {
		return out;
	}
	for (const projEntry of projectDirs) {
		const transcriptsDir = isSafeDirectory(join(canonRoot, projEntry, "agent-transcripts"));
		if (!transcriptsDir) continue;
		const files = collectFilesRecursive(transcriptsDir, ".json");
		for (const canonicalFile of files) {
			try {
				const st = lstatSync(canonicalFile);
				const sessionKey = basename(canonicalFile, ".json");
				const composerTitle = composerTitles.get(sessionKey);
				const title =
					composerTitle && composerTitle.length > 0
						? composerTitle
						: `Untitled Cursor session (${sessionKey.slice(0, 8)})`;
				const clientThreadId = deterministicClientThreadId("cursor", canonicalFile);
				out.push({
					candidateId: clientThreadId,
					source: "cursor",
					path: canonicalFile,
					title,
					workspacePath: null,
					updatedAtMs: Math.max(0, Math.trunc(st.mtimeMs || nowMs)),
					messageCount: 1,
					clientThreadId,
				});
			} catch (err) {
				errors.push({
					source: "cursor",
					path: canonicalFile,
					message: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}
	return out;
}

export function discoverImportCandidates(
	options: DiscoverImportOptions = {},
): Effect.Effect<DiscoverImportResult> {
	return Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis;
		const homeDir = resolve(options.homeDir ?? homedir());
		const sources = new Set<ImportSourceKind>(
			options.sources ?? ["claude_code", "codex", "cursor"],
		);
		const limit = Math.max(1, Math.min(200, options.limit ?? DEFAULT_LIMIT));
		const offset = Math.max(0, options.offset ?? 0);
		const readCap = limit * 3;
		const errors: SessionImportSourceError[] = [];
		const raw: SessionImportCandidate[] = [];
		if (sources.has("claude_code")) {
			raw.push(...discoverClaudeCandidates(homeDir, nowMs, errors).slice(0, readCap));
		}
		if (sources.has("codex")) {
			raw.push(...discoverCodexCandidates(homeDir, nowMs, errors).slice(0, readCap));
		}
		if (sources.has("cursor")) {
			raw.push(...discoverCursorCandidates(homeDir, nowMs, errors).slice(0, readCap));
		}
		const projectFilter = options.projectPath ? resolve(options.projectPath) : null;
		const query = options.query?.trim().toLowerCase() ?? "";
		const filtered = raw
			.filter((c) => {
				if (projectFilter && c.workspacePath && resolve(c.workspacePath) !== projectFilter) {
					return false;
				}
				if (query.length > 0) {
					return (
						c.title.toLowerCase().includes(query) ||
						(c.workspacePath?.toLowerCase().includes(query) ?? false) ||
						c.source.includes(query)
					);
				}
				return true;
			})
			.sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.candidateId.localeCompare(b.candidateId));
		const page = filtered.slice(offset, offset + limit);
		return {
			candidates: page,
			total: filtered.length,
			hasMore: offset + page.length < filtered.length,
			errors,
		};
	});
}
