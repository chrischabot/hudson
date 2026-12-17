import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
} from "node:fs";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { sha256Hex } from "@hudson/protocol/canonical";
import { CommandIdString } from "@hudson/protocol/ids";
import { sspMessageLimits } from "@hudson/protocol/ssp";
import { PrivatePathError } from "@hudson/store/errors";
import { assertNoSymlinkChainSync } from "@hudson/store/fs";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { SspDeps, SspHandler, SspHandlers } from "./context.ts";
import { callThreadRunner } from "./runner-call.ts";
import { decodeSspParams } from "./settings.ts";

const THREAD_BINDING = /^thr_[0-9A-Za-z]+$/u;
const MAX_SEARCH_LIMIT = 500;
const DEFAULT_SEARCH_LIMIT = 50;
const MAX_READ_BYTES = sspMessageLimits.message;
const IGNORED_SEARCH_DIRS = new Set([".git", "node_modules", ".hudson-shadow"]);
const FORBIDDEN_WORKSPACE_NAMES = new Set([
	"thread.sqlite",
	"thread.sqlite-wal",
	"thread.sqlite-shm",
	"thread.sqlite-journal",
	".hudson",
]);
const hasForbiddenSegment = (pathValue: string): boolean =>
	pathValue.split(/[\\/]/u).some((segment) => FORBIDDEN_WORKSPACE_NAMES.has(segment.toLowerCase()));
const isCommandId = Schema.is(CommandIdString);
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

const MIME_BY_EXT: Readonly<Record<string, string>> = {
	".ts": "text/typescript; charset=utf-8",
	".tsx": "text/typescript; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".cjs": "text/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".pdf": "application/pdf",
	".yaml": "application/yaml; charset=utf-8",
	".yml": "application/yaml; charset=utf-8",
	".toml": "application/toml; charset=utf-8",
	".sh": "text/x-shellscript; charset=utf-8",
	".py": "text/x-python; charset=utf-8",
	".rs": "text/x-rust; charset=utf-8",
};

const detectMime = (filePath: string, bytes: Uint8Array): string => {
	const mapped = MIME_BY_EXT[extname(filePath).toLowerCase()];
	if (mapped) return mapped;
	for (let i = 0; i < Math.min(bytes.byteLength, 8192); i++) {
		if (bytes[i] === 0) return "application/octet-stream";
	}
	try {
		utf8Decoder.decode(bytes);
		return "text/plain; charset=utf-8";
	} catch {
		return "application/octet-stream";
	}
};

const toPosixRelative = (root: string, target: string): string =>
	relative(root, target).split(sep).join("/");

const isContainedPath = (rootReal: string, candidate: string): boolean => {
	if (candidate === rootReal) return true;
	const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
	return candidate.startsWith(prefix);
};

const resolveContainedFile = (
	workspaceDir: string,
	requestedPath: string,
): Effect.Effect<{ readonly absolutePath: string; readonly relativePath: string }, HostCallError> =>
	Effect.try({
		try: () => {
			if (requestedPath.includes("\0")) {
				throw new HostCallError({
					code: "forbidden",
					message: "Workspace path must not contain null bytes",
				});
			}
			if (hasForbiddenSegment(requestedPath)) {
				throw new HostCallError({
					code: "forbidden",
					message: "Workspace path references a restricted entry",
				});
			}
			const rootStat = lstatSync(workspaceDir, { throwIfNoEntry: false });
			if (rootStat?.isSymbolicLink()) {
				throw new HostCallError({
					code: "forbidden",
					message: "Thread workspace must not be a symbolic link",
				});
			}
			if (!rootStat?.isDirectory()) {
				throw new HostCallError({
					code: "not_found",
					message: "Thread workspace directory does not exist",
				});
			}
			const rootReal = realpathSync(workspaceDir);
			const candidate = isAbsolute(requestedPath)
				? resolve(requestedPath)
				: resolve(rootReal, requestedPath);
			// invariant(workspace/containment): reject both lexical traversal and symlink targets escaping the canonical thread workspace root
			if (!isContainedPath(rootReal, candidate) || candidate === rootReal) {
				throw new HostCallError({
					code: "forbidden",
					message: "Requested path escapes the thread workspace",
				});
			}
			const relFromRoot = relative(rootReal, candidate);
			const segments = relFromRoot.split(sep);
			let cursor = rootReal;
			for (let i = 0; i < segments.length; i++) {
				const segment = segments[i];
				if (!segment || segment === "." || segment === "..") {
					throw new HostCallError({
						code: "forbidden",
						message: "Requested path escapes the thread workspace",
					});
				}
				if (FORBIDDEN_WORKSPACE_NAMES.has(segment.toLowerCase())) {
					throw new HostCallError({
						code: "forbidden",
						message: "Workspace path references a restricted entry",
					});
				}
				cursor = join(cursor, segment);
				const st = lstatSync(cursor, { throwIfNoEntry: false });
				if (!st) {
					throw new HostCallError({
						code: "not_found",
						message: `Workspace file not found: ${requestedPath}`,
					});
				}
				if (st.isSymbolicLink()) {
					throw new HostCallError({
						code: "forbidden",
						message: "Symbolic links are not allowed in workspace paths",
					});
				}
				if (i < segments.length - 1 && !st.isDirectory()) {
					throw new HostCallError({
						code: "not_found",
						message: `Workspace file not found: ${requestedPath}`,
					});
				}
			}
			try {
				assertNoSymlinkChainSync(candidate, rootReal);
			} catch (error) {
				if (error instanceof PrivatePathError && error.code === "symlink") {
					throw new HostCallError({
						code: "forbidden",
						message: "Symbolic links are not allowed in workspace paths",
					});
				}
				throw new HostCallError({
					code: "not_found",
					message: error instanceof Error ? error.message : String(error),
				});
			}
			const targetReal = realpathSync(candidate);
			if (!isContainedPath(rootReal, targetReal) || targetReal === rootReal) {
				throw new HostCallError({
					code: "forbidden",
					message: "Resolved path target escapes the thread workspace",
				});
			}
			const finalStat = lstatSync(targetReal);
			if (!finalStat.isFile()) {
				throw new HostCallError({
					code: "invalid",
					message: `Workspace path is not a regular file: ${requestedPath}`,
				});
			}
			const relativePath = toPosixRelative(rootReal, targetReal);
			if (relativePath.length === 0 || hasForbiddenSegment(relativePath)) {
				throw new HostCallError({
					code: "forbidden",
					message: "Workspace path references a restricted entry",
				});
			}
			return { absolutePath: targetReal, relativePath };
		},
		catch: (error) =>
			error instanceof HostCallError
				? error
				: new HostCallError({
						code: "not_found",
						message: error instanceof Error ? error.message : String(error),
					}),
	});

const searchWorkspaceTree = (
	workspaceDir: string,
	query: string,
	limit: number,
): Effect.Effect<
	{
		readonly entries: readonly {
			readonly name: string;
			readonly path: string;
			readonly kind: string;
		}[];
		readonly hasMore: boolean;
	},
	HostCallError
> =>
	Effect.try({
		try: () => {
			if (query.includes("\0") || isAbsolute(query) || /(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(query)) {
				throw new HostCallError({
					code: "forbidden",
					message: "Search query must remain within the thread workspace",
				});
			}
			const rootStat = lstatSync(workspaceDir, { throwIfNoEntry: false });
			if (rootStat?.isSymbolicLink()) {
				throw new HostCallError({
					code: "forbidden",
					message: "Thread workspace must not be a symbolic link",
				});
			}
			if (!rootStat?.isDirectory()) {
				throw new HostCallError({
					code: "not_found",
					message: "Thread workspace directory does not exist",
				});
			}
			const rootReal = realpathSync(workspaceDir);
			const needle = query.toLowerCase();
			const visitedDirs = new Set<string>([rootReal]);
			const matches: { readonly name: string; readonly path: string; readonly kind: string }[] = [];
			let hasMore = false;

			const walk = (dirPath: string): void => {
				if (hasMore) return;
				const dirents = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
					a.name.localeCompare(b.name),
				);
				for (const dirent of dirents) {
					if (hasMore) return;
					if (
						IGNORED_SEARCH_DIRS.has(dirent.name) ||
						FORBIDDEN_WORKSPACE_NAMES.has(dirent.name.toLowerCase())
					) {
						continue;
					}
					if (dirent.isSymbolicLink()) continue;
					const isDir = dirent.isDirectory();
					const isFile = dirent.isFile();
					if (!isDir && !isFile) continue;
					const fullPath = join(dirPath, dirent.name);
					const relPath = toPosixRelative(rootReal, fullPath);
					if (
						needle.length === 0 ||
						relPath.toLowerCase().includes(needle) ||
						dirent.name.toLowerCase().includes(needle)
					) {
						if (matches.length >= limit) {
							hasMore = true;
							return;
						}
						matches.push({
							name: dirent.name,
							path: relPath,
							kind: isDir ? "directory" : "file",
						});
					}
					if (isDir && !visitedDirs.has(fullPath)) {
						visitedDirs.add(fullPath);
						walk(fullPath);
					}
				}
			};

			walk(rootReal);
			return { entries: matches, hasMore };
		},
		catch: (error) =>
			error instanceof HostCallError
				? error
				: new HostCallError({
						code: "unavailable",
						message: error instanceof Error ? error.message : String(error),
					}),
	});

export const collectThreadWorkspacePorts = (
	rawCommands: unknown,
	nowMs: number,
): readonly { readonly port: number; readonly cmdId: string }[] => {
	const map = asRecord(rawCommands);
	const seen = new Set<string>();
	const ports: { readonly port: number; readonly cmdId: string }[] = [];
	for (const [key, value] of Object.entries(map)) {
		const record = asRecord(value);
		const ttlAt = typeof record.ttlAt === "number" ? record.ttlAt : Number.MAX_SAFE_INTEGER;
		if (ttlAt <= nowMs) continue;
		const cmdId = typeof record.cmdId === "string" ? record.cmdId : key;
		if (!isCommandId(cmdId)) continue;
		const rawPorts = Array.isArray(record.ports)
			? record.ports
			: typeof record.port === "number"
				? [record.port]
				: [];
		for (const candidate of rawPorts) {
			if (
				typeof candidate === "number" &&
				Number.isSafeInteger(candidate) &&
				candidate >= 1 &&
				candidate <= 65_535
			) {
				const dedup = `${candidate}:${cmdId}`;
				if (!seen.has(dedup)) {
					seen.add(dedup);
					ports.push({ port: candidate, cmdId });
				}
			}
		}
	}
	ports.sort((a, b) => a.port - b.port || a.cmdId.localeCompare(b.cmdId));
	return ports;
};

export const makeWorkspaceHandlers = (deps: SspDeps): SspHandlers => {
	const bound = (bindingId: unknown) =>
		Effect.gen(function* () {
			const threadId = String(bindingId ?? "");
			if (!THREAD_BINDING.test(threadId))
				return yield* new HostCallError({
					code: "not_found",
					message: "Workspace binding is not a thread workspace on this host",
				});
			const row = yield* deps.store
				.read((tx) =>
					tx.get<{ active_conversation_id: number | null }>(
						"SELECT active_conversation_id FROM threads WHERE thread_id = ?",
						threadId,
					),
				)
				.pipe(Effect.mapError(mapStoreErr));
			if (!row)
				return yield* new HostCallError({
					code: "not_found",
					message: "Workspace binding is not a thread workspace on this host",
				});
			return { threadId, conversationId: row.active_conversation_id ?? undefined };
		});
	const threadDirectory = (threadId: string) =>
		Effect.gen(function* () {
			const row = yield* deps.store
				.read((tx) =>
					tx.get<{ readonly directory_path: string; readonly placement_state: string }>(
						"SELECT directory_path, placement_state FROM threads WHERE thread_id = ? AND lifecycle != 'deleted'",
						threadId,
					),
				)
				.pipe(Effect.mapError(mapStoreErr));
			if (!row) {
				return yield* new HostCallError({
					code: "unknown_thread",
					message: `Thread ${threadId} not found`,
				});
			}
			if (row.placement_state !== "here") {
				return yield* new HostCallError({
					code: "fenced",
					message: `Thread ${threadId} is not placed on this host`,
				});
			}
			return row.directory_path;
		});
	const threadWorkspaceDirectory = (threadId: string) =>
		Effect.gen(function* () {
			const threadDir = yield* threadDirectory(threadId);
			const st = lstatSync(threadDir, { throwIfNoEntry: false });
			if (!st) {
				return yield* new HostCallError({
					code: "not_found",
					message: "Thread workspace is unavailable",
				});
			}
			if (st.isSymbolicLink()) {
				return yield* new HostCallError({
					code: "forbidden",
					message: "Thread directory must not be a symbolic link",
				});
			}
			if (!st.isDirectory()) {
				return yield* new HostCallError({
					code: "not_found",
					message: "Thread workspace is unavailable",
				});
			}
			return join(threadDir, "workspace");
		});
	const conversation = (params: Record<string, unknown>, fallback: number | undefined) => {
		const value = typeof params.conversationId === "number" ? params.conversationId : fallback;
		return value === undefined ? {} : { conversationId: value };
	};
	const forward =
		(method: string, mutation: boolean): SspHandler =>
		({ params, reqId }) =>
			Effect.gen(function* () {
				const { bindingId, threadId: scoped, ...rest } = params;
				if (typeof scoped === "string" && bindingId === undefined)
					return yield* callThreadRunner(deps, scoped, method, rest);
				const binding = yield* bound(bindingId);
				return yield* callThreadRunner(deps, binding.threadId, method, {
					...rest,
					...(mutation
						? {
								requestId: sha256Hex(`${method}:${reqId}`).slice(0, 32),
								...conversation(params, binding.conversationId),
							}
						: {}),
				});
			});
	return {
		"workspace.checkpoint": forward("workspace.checkpoint", true),
		"workspace.restore": forward("workspace.restore", true),
		"workspace.diff": forward("workspace.diff", false),
		"workspace.ports": ({ params, nowMs }) =>
			Effect.gen(function* () {
				const decoded = (yield* decodeSspParams("workspace.ports", params)) as {
					readonly threadId: string;
				};
				yield* threadDirectory(decoded.threadId);
				const recorded = yield* deps.store
					.getKv(`thread_commands:${decoded.threadId}`)
					.pipe(Effect.mapError(mapStoreErr));
				return { ports: collectThreadWorkspacePorts(recorded, nowMs) };
			}),
		"workspace.read": ({ params }) =>
			Effect.gen(function* () {
				const decoded = (yield* decodeSspParams("workspace.read", params)) as {
					readonly threadId: string;
					readonly path: string;
				};
				const dir = yield* threadWorkspaceDirectory(decoded.threadId);
				const file = yield* resolveContainedFile(dir, decoded.path);
				const bytes = yield* Effect.try({
					try: () => {
						const fd = openSync(
							file.absolutePath,
							constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
						);
						try {
							const st = fstatSync(fd);
							if (!st.isFile()) {
								throw new HostCallError({
									code: "invalid",
									message: `Workspace path is not a regular file: ${file.relativePath}`,
								});
							}
							if (st.size > MAX_READ_BYTES) {
								throw new HostCallError({
									code: "too_large",
									message: `File ${file.relativePath} exceeds ${MAX_READ_BYTES} bytes`,
								});
							}
							const maxCapacity = MAX_READ_BYTES + 1;
							const initialSize = Math.min(Math.max(st.size, 0), MAX_READ_BYTES) + 1;
							let buffer = Buffer.allocUnsafe(initialSize);
							let total = 0;
							for (;;) {
								if (total === buffer.byteLength) {
									if (buffer.byteLength >= maxCapacity) {
										throw new HostCallError({
											code: "too_large",
											message: `File ${file.relativePath} exceeds ${MAX_READ_BYTES} bytes`,
										});
									}
									const next = Buffer.allocUnsafe(Math.min(maxCapacity, buffer.byteLength * 2));
									buffer.copy(next, 0, 0, total);
									buffer = next;
								}
								const read = readSync(fd, buffer, total, buffer.byteLength - total, null);
								if (read === 0) break;
								total += read;
								if (total > MAX_READ_BYTES) {
									throw new HostCallError({
										code: "too_large",
										message: `File ${file.relativePath} exceeds ${MAX_READ_BYTES} bytes`,
									});
								}
							}
							const out = new Uint8Array(new ArrayBuffer(total));
							out.set(buffer.subarray(0, total));
							return out;
						} finally {
							closeSync(fd);
						}
					},
					catch: (error) => {
						if (error instanceof HostCallError) return error;
						const errno =
							error && typeof error === "object" && "code" in error ? String(error.code) : "";
						if (errno === "ELOOP") {
							return new HostCallError({
								code: "forbidden",
								message: "Symbolic links are not allowed in workspace paths",
							});
						}
						if (errno === "ENOENT") {
							return new HostCallError({
								code: "not_found",
								message: `Workspace file not found: ${decoded.path}`,
							});
						}
						return new HostCallError({
							code: "unavailable",
							message: error instanceof Error ? error.message : String(error),
						});
					},
				});
				const mime = detectMime(file.absolutePath, bytes);
				const published = yield* deps.blobs
					.publish(bytes, mime, { expiresAtMs: null })
					.pipe(Effect.mapError(mapStoreErr));
				return {
					path: file.relativePath,
					blob: {
						hash: published.sha256,
						size: published.bytes,
						mime,
					},
				};
			}),
		"workspace.search": ({ params }) =>
			Effect.gen(function* () {
				const decoded = (yield* decodeSspParams("workspace.search", params)) as {
					readonly threadId: string;
					readonly query: string;
					readonly limit?: number;
				};
				const dir = yield* threadWorkspaceDirectory(decoded.threadId);
				const limit = Math.min(MAX_SEARCH_LIMIT, decoded.limit ?? DEFAULT_SEARCH_LIMIT);
				return yield* searchWorkspaceTree(dir, decoded.query, limit);
			}),
	};
};
