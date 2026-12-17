import { dlopen, FFIType } from "bun:ffi";
import { Buffer } from "node:buffer";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { JsonObject, JsonValue } from "@hudson/protocol/canonical";
import {
	base64UrlEncode,
	constantTimeEqual,
	hexEncode,
	randomBytes,
	sha256,
} from "@hudson/protocol/crypto";
import type { RedactorService } from "@hudson/telemetry/redact";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import {
	MCP_BRIDGE_LEDGER_CAP,
	MCP_BRIDGE_TASK_CAP,
	MCP_BRIDGE_TASK_POLL_MS,
	MCP_BRIDGE_TASK_TTL_MS,
	RunnerError,
} from "./types.ts";

const BRIDGE_SKILLS_EXTENSION_ID = "io.modelcontextprotocol/skills";
const BRIDGE_TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
const BRIDGE_DIRECTORY_MIME_TYPE = "inode/directory";
const BRIDGE_CACHE_TTL_MS = 30_000;
export const DEFAULT_SAFE_ASSET_MAX_BYTES = 8 * 1024 * 1024;

const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
	"2026-07-28",
	"2025-11-25",
	"2025-06-18",
	"2025-03-26",
] as const;

const SUPPORTED_PROTOCOL_VERSION_SET: ReadonlySet<string> = new Set(
	SUPPORTED_MCP_PROTOCOL_VERSIONS,
);

const SEALED_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
	"html_render",
	"hudson_render_html",
	"ui_render",
	"hudson_render_ui",
	"hudson_suggest_replies",
	"suggest_replies",
	"hudson_identity",
	"identity",
]);

const DENIED_CREDENTIAL_SEGMENTS: ReadonlySet<string> = new Set([
	".ssh",
	".gnupg",
	".aws",
	".azure",
	".codex",
	".claude",
	".gemini",
	".hudson",
	".npmrc",
	".netrc",
	".git-credentials",
	".pgpass",
	".pypirc",
	".vault-token",
	".kube",
	".docker",
	"gcloud",
]);

const DENIED_CREDENTIAL_NAME_RE =
	/^\.env(?:$|\.)|\.(?:pem|key|p12|tfvars)$|\.keychain|^id_(?:rsa|ed25519|ed25519_sk|ecdsa|ecdsa_sk|dsa)(?:\.|$)/iu;

const OPENAT_O_RDONLY = constants.O_RDONLY ?? 0;
const OPENAT_O_NONBLOCK = constants.O_NONBLOCK ?? (process.platform === "darwin" ? 0x0004 : 0x0800);
const OPENAT_O_NOFOLLOW =
	constants.O_NOFOLLOW ?? (process.platform === "darwin" ? 0x0100 : 0x20000);
const OPENAT_O_DIRECTORY =
	constants.O_DIRECTORY ?? (process.platform === "darwin" ? 0x100000 : 0x10000);
const OPENAT_O_CLOEXEC = (constants as Record<string, number | undefined>).O_CLOEXEC ?? 0;

interface PosixOpenatSymbols {
	readonly openat: (dirfd: number, path: Uint8Array, flags: number) => number;
	readonly close: (fd: number) => number;
}

let cachedPosixOpenat: PosixOpenatSymbols | undefined;

function loadPosixOpenat(): PosixOpenatSymbols {
	if (cachedPosixOpenat !== undefined) return cachedPosixOpenat;
	const candidates =
		process.platform === "darwin"
			? ["libSystem.B.dylib"]
			: ["libc.so.6", "libc.so", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1"];
	let lastError: unknown;
	for (const libName of candidates) {
		try {
			const lib = dlopen(libName, {
				openat: {
					args: [FFIType.i32, FFIType.cstring, FFIType.i32],
					returns: FFIType.i32,
				},
				close: {
					args: [FFIType.i32],
					returns: FFIType.i32,
				},
			});
			cachedPosixOpenat = {
				openat: (dirfd, path, flags) => lib.symbols.openat(dirfd, path, flags),
				close: (fd) => lib.symbols.close(fd),
			};
			return cachedPosixOpenat;
		} catch (error) {
			lastError = error;
		}
	}
	throw new RunnerError({
		code: "storage_failed",
		message: `Failed to load POSIX openat from libc: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
	});
}

export function openWorkspaceFileNoFollowFd(
	realRoot: string,
	segments: readonly string[],
	writeExisting = false,
): number {
	const posix = loadPosixOpenat();
	const dirFlags = OPENAT_O_RDONLY | OPENAT_O_DIRECTORY | OPENAT_O_CLOEXEC;
	const stepDirFlags = OPENAT_O_RDONLY | OPENAT_O_NOFOLLOW | OPENAT_O_DIRECTORY | OPENAT_O_CLOEXEC;
	const leafFileFlags =
		(writeExisting ? constants.O_WRONLY : OPENAT_O_RDONLY) |
		OPENAT_O_NOFOLLOW |
		OPENAT_O_NONBLOCK |
		OPENAT_O_CLOEXEC;

	let curFd = openSync(realRoot, dirFlags | OPENAT_O_NOFOLLOW);
	try {
		if (!fstatSync(curFd).isDirectory()) {
			throw new RunnerError({
				code: "wrong_target",
				message: "Workspace root is not a directory",
			});
		}
		for (let i = 0; i < segments.length; i++) {
			const segment = segments[i];
			if (!segment || segment === "." || segment === ".." || segment.includes("\0")) {
				throw new RunnerError({ code: "wrong_target", message: "Invalid asset path" });
			}
			const cPath = Buffer.from(`${segment}\0`, "utf8");
			const isLeaf = i === segments.length - 1;
			const nextFd = posix.openat(curFd, cPath, isLeaf ? leafFileFlags : stepDirFlags);
			closeSync(curFd);
			curFd = -1;
			if (nextFd < 0) {
				throw new RunnerError({
					code: "wrong_target",
					message: "Symlinks and non-regular files are not permitted",
				});
			}
			curFd = nextFd;
		}
		const resultFd = curFd;
		curFd = -1;
		return resultFd;
	} finally {
		if (curFd >= 0) {
			try {
				closeSync(curFd);
			} catch {
				// workaround(fd-close): ignore close errors during error unwind
			}
		}
	}
}

const textEncoder = new TextEncoder();
const frontmatterPattern = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u;

export function detectRasterMimeType(bytes: Uint8Array): string | null {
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
	return null;
}

export function hasDeniedCredentialSegment(filePath: string): boolean {
	const segments = filePath
		.split(/[/\\]+/u)
		.filter((segment) => segment.length > 0)
		.map((segment) => segment.toLowerCase());
	for (let i = 0; i < segments.length; i++) {
		const segment = segments[i] as string;
		if (DENIED_CREDENTIAL_SEGMENTS.has(segment) || DENIED_CREDENTIAL_NAME_RE.test(segment)) {
			return true;
		}
		const next = segments[i + 1];
		if (next !== undefined) {
			if (segment === ".git" && next === "config") return true;
			if (segment === ".config" && next === "gh") return true;
		}
	}
	return false;
}

interface ReadSafeWorkspaceAssetOptions {
	readonly requireRasterImage?: boolean;
	readonly maxBytes?: number;
	readonly signal?: AbortSignal;
}

interface SafeWorkspaceAssetResult {
	readonly bytes: Uint8Array;
	readonly mimeType: string | null;
}

export function readSafeWorkspaceAsset(
	workspaceRoot: string,
	relPath: string,
	options?: ReadSafeWorkspaceAssetOptions,
): Effect.Effect<SafeWorkspaceAssetResult, RunnerError> {
	const signal = options?.signal;
	const maxBytes = options?.maxBytes ?? DEFAULT_SAFE_ASSET_MAX_BYTES;
	return Effect.gen(function* () {
		if (signal?.aborted) {
			return yield* Effect.fail(
				new RunnerError({ code: "aborted", message: "Asset read aborted" }),
			);
		}
		if (!relPath || relPath.includes("\0")) {
			return yield* Effect.fail(
				new RunnerError({ code: "wrong_target", message: "Invalid asset path" }),
			);
		}
		const root = resolve(workspaceRoot);
		const resolved = isAbsolute(relPath) ? resolve(relPath) : resolve(root, relPath);
		const rel = relative(root, resolved);
		if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
			return yield* Effect.fail(
				new RunnerError({ code: "wrong_target", message: "Path escapes workspace boundary" }),
			);
		}
		if (hasDeniedCredentialSegment(rel)) {
			return yield* Effect.fail(
				new RunnerError({ code: "wrong_target", message: "Credential path access denied" }),
			);
		}

		const realRoot = yield* Effect.tryPromise({
			try: () => realpath(root),
			catch: (error) =>
				new RunnerError({
					code: "storage_failed",
					message: error instanceof Error ? error.message : String(error),
				}),
		});

		const segments = rel.split(sep).filter(Boolean);
		if (segments.length === 0) {
			return yield* Effect.fail(
				new RunnerError({ code: "wrong_target", message: "Path escapes workspace boundary" }),
			);
		}

		// invariant(01 §2.1): walk every path segment strictly fd-by-fd with POSIX openat(O_NOFOLLOW) anchored at canonical workspaceRoot to prevent parent-symlink TOCTOU escapes.
		return yield* Effect.acquireUseRelease(
			Effect.try({
				try: () => openWorkspaceFileNoFollowFd(realRoot, segments),
				catch: (error) => {
					if (error instanceof RunnerError) return error;
					return new RunnerError({
						code: "storage_failed",
						message: error instanceof Error ? error.message : String(error),
					});
				},
			}),
			(fd) =>
				Effect.try({
					try: () => {
						signal?.throwIfAborted();
						const fdStat = fstatSync(fd);
						if (!fdStat.isFile()) {
							throw new RunnerError({
								code: "wrong_target",
								message: "Symlinks and non-regular files are not permitted",
							});
						}
						if (fdStat.nlink !== 1) {
							throw new RunnerError({
								code: "wrong_target",
								message: "Hard-linked files are not permitted",
							});
						}
						if (fdStat.size > maxBytes) {
							throw new RunnerError({
								code: "wrong_target",
								message: `File exceeds maximum allowed size (${maxBytes} bytes)`,
							});
						}
						const targetHint = Math.min(Math.max(fdStat.size, 0), maxBytes);
						const chunkCap = Math.min(Math.max(targetHint + 1, 1), Math.min(65_536, maxBytes + 1));
						const chunkBuf = Buffer.allocUnsafe(chunkCap);
						const chunks: Uint8Array[] = [];
						let totalRead = 0;
						while (totalRead <= maxBytes) {
							signal?.throwIfAborted();
							const toRead = Math.min(chunkBuf.byteLength, maxBytes + 1 - totalRead);
							const bytesRead = readSync(fd, chunkBuf, 0, toRead, totalRead);
							if (bytesRead === 0) break;
							totalRead += bytesRead;
							if (totalRead > maxBytes) {
								throw new RunnerError({
									code: "wrong_target",
									message: `File exceeds maximum allowed size (${maxBytes} bytes)`,
								});
							}
							const copy = new Uint8Array(bytesRead);
							copy.set(chunkBuf.subarray(0, bytesRead));
							chunks.push(copy);
						}
						let bytes: Uint8Array;
						if (chunks.length === 0) {
							bytes = new Uint8Array(0);
						} else if (chunks.length === 1) {
							bytes = chunks[0] as Uint8Array;
						} else {
							bytes = new Uint8Array(totalRead);
							let offset = 0;
							for (const chunk of chunks) {
								bytes.set(chunk, offset);
								offset += chunk.byteLength;
							}
						}
						const mimeType = detectRasterMimeType(bytes);
						if (options?.requireRasterImage && !mimeType) {
							throw new RunnerError({
								code: "wrong_target",
								message: "Only PNG, JPEG, GIF, and WebP raster images are permitted",
							});
						}
						return { bytes, mimeType };
					},
					catch: (error) => {
						if (error instanceof RunnerError) return error;
						if (signal?.aborted) {
							return new RunnerError({ code: "aborted", message: "Asset read aborted" });
						}
						return new RunnerError({
							code: "storage_failed",
							message: error instanceof Error ? error.message : String(error),
						});
					},
				}),
			(fd) =>
				Effect.sync(() => {
					try {
						closeSync(fd);
					} catch {
						// workaround(fd-close): ignore close errors on finalizer
					}
				}),
		);
	});
}

interface BridgeSkillResourceEntry {
	readonly uri: string;
	readonly digest: string;
	readonly size: number;
}

interface BridgeSkillDescriptor {
	readonly uri: string;
	readonly frontmatter: {
		readonly name: string;
		readonly description: string;
		readonly [key: string]: unknown;
	};
	readonly resources: readonly BridgeSkillResourceEntry[] | "dynamic";
}

interface BridgeDirectoryEntry {
	readonly uri: string;
	readonly name: string;
	readonly mimeType: string;
	readonly size?: number;
}

interface BridgeResourceContent {
	readonly uri: string;
	readonly mimeType: string;
	readonly bytes: Uint8Array;
}

interface BridgeSkillProvider {
	readonly list: (
		signal: AbortSignal,
	) => Effect.Effect<readonly BridgeSkillDescriptor[], RunnerError>;
	readonly get: (
		uri: string,
		signal: AbortSignal,
	) => Effect.Effect<BridgeSkillDescriptor | undefined, RunnerError>;
	readonly listResources: (
		signal: AbortSignal,
	) => Effect.Effect<readonly BridgeDirectoryEntry[], RunnerError>;
	readonly readResource: (
		uri: string,
		signal: AbortSignal,
	) => Effect.Effect<BridgeResourceContent | undefined, RunnerError>;
	readonly readDirectory: (
		uri: string,
		signal: AbortSignal,
	) => Effect.Effect<readonly BridgeDirectoryEntry[] | undefined, RunnerError>;
}

interface StaticBridgeSkillEntry {
	readonly name: string;
	readonly descriptor: BridgeSkillDescriptor;
	readonly files: ReadonlyMap<string, Uint8Array>;
}

function encodeSkillPath(relativePath: string): string {
	return relativePath
		.split("/")
		.map((segment) => encodeURIComponent(segment))
		.join("/");
}

function decodeSkillUri(
	uri: string,
): { readonly name: string; readonly relativePath: string } | undefined {
	if (!uri.startsWith("skill://")) return undefined;
	const withoutScheme = uri.slice("skill://".length);
	const slash = withoutScheme.indexOf("/");
	if (slash <= 0) return undefined;
	let name: string;
	let relativePath: string;
	try {
		name = decodeURIComponent(withoutScheme.slice(0, slash));
		const rest = withoutScheme.slice(slash + 1);
		relativePath = rest
			? rest
					.split("/")
					.map((segment) => decodeURIComponent(segment))
					.join("/")
			: "";
	} catch {
		return undefined;
	}
	if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(name)) return undefined;
	return { name, relativePath };
}

function normalizeSkillSlug(raw: string): string {
	const base = raw.includes("@") ? raw.replaceAll("@", "-") : raw;
	const slug = base
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^a-z0-9-]+/gu, "-")
		.replace(/^-+|-+$/gu, "")
		.slice(0, 64);
	return slug || "skill";
}

function isValidSkillRelativePath(path: string): boolean {
	if (!path || path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
	const segments = path.split("/");
	return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function mimeTypeForPath(path: string): string {
	const lower = path.toLowerCase();
	if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "text/markdown";
	if (lower.endsWith(".json")) return "application/json";
	if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "application/yaml";
	if (lower.endsWith(".ts") || lower.endsWith(".mts")) return "text/typescript";
	if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "text/javascript";
	if (lower.endsWith(".sh") || lower.endsWith(".bash")) return "text/x-shellscript";
	if (lower.endsWith(".py")) return "text/x-python";
	if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
	if (lower.endsWith(".txt")) return "text/plain";
	return "application/octet-stream";
}

function parseFrontmatterFromBytes(
	bytes: Uint8Array,
	fallbackName: string,
	fallbackDescription: string,
): BridgeSkillDescriptor["frontmatter"] {
	const text = new TextDecoder("utf-8").decode(bytes);
	const match = frontmatterPattern.exec(text);
	if (match?.[1]) {
		try {
			const parsed: unknown = Bun.YAML.parse(match[1]);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const record = parsed as Record<string, unknown>;
				const name = typeof record.name === "string" && record.name ? record.name : fallbackName;
				const description =
					typeof record.description === "string" && record.description
						? record.description
						: fallbackDescription;
				return { ...record, name, description };
			}
		} catch {
			return { name: fallbackName, description: fallbackDescription };
		}
	}
	return { name: fallbackName, description: fallbackDescription };
}

function withCanonicalFrontmatter(
	rawText: string,
	frontmatter: BridgeSkillDescriptor["frontmatter"],
): Uint8Array {
	const match = frontmatterPattern.exec(rawText);
	let existing: Record<string, unknown> = {};
	if (match?.[1]) {
		try {
			const parsed: unknown = Bun.YAML.parse(match[1]);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				existing = parsed as Record<string, unknown>;
			}
		} catch {
			existing = {};
		}
		if (existing.name === frontmatter.name && existing.description === frontmatter.description) {
			return textEncoder.encode(rawText);
		}
	}
	const merged: Record<string, unknown> = {
		...existing,
		name: frontmatter.name,
		description: frontmatter.description,
	};
	const body = rawText.replace(frontmatterPattern, "");
	const lines = ["---"];
	for (const [key, value] of Object.entries(merged)) {
		if (value === undefined) continue;
		lines.push(`${key}: ${JSON.stringify(value)}`);
	}
	lines.push("---", "");
	return textEncoder.encode(lines.join("\n") + body);
}

export function createStaticBridgeSkill(
	name: string,
	files: ReadonlyMap<string, Uint8Array>,
	fallbackDescription?: string,
): StaticBridgeSkillEntry {
	const slug = normalizeSkillSlug(name);
	const skillMd = files.get("SKILL.md");
	if (!skillMd) {
		throw new RunnerError({ code: "wrong_target", message: `Skill ${name} is missing SKILL.md` });
	}
	const frontmatter = parseFrontmatterFromBytes(skillMd, slug, fallbackDescription ?? slug);
	const normalizedFiles = new Map<string, Uint8Array>();
	const canonicalFrontmatter: BridgeSkillDescriptor["frontmatter"] =
		frontmatter.name === slug ? frontmatter : { ...frontmatter, name: slug };
	for (const [path, bytes] of files) {
		if (!isValidSkillRelativePath(path)) continue;
		if (path === "SKILL.md" && frontmatter.name !== slug) {
			normalizedFiles.set(
				path,
				withCanonicalFrontmatter(new TextDecoder("utf-8").decode(bytes), canonicalFrontmatter),
			);
		} else {
			normalizedFiles.set(path, bytes);
		}
	}
	const sortedPaths = [...normalizedFiles.keys()].sort((a, b) =>
		a === "SKILL.md" ? -1 : b === "SKILL.md" ? 1 : a.localeCompare(b),
	);
	const resources: BridgeSkillResourceEntry[] = [];
	for (const path of sortedPaths) {
		const bytes = normalizedFiles.get(path);
		if (!bytes) continue;
		resources.push({
			uri: `skill://${slug}/${encodeSkillPath(path)}`,
			digest: `sha256:${hexEncode(sha256(bytes))}`,
			size: bytes.byteLength,
		});
	}
	return {
		name: slug,
		descriptor: {
			uri: `skill://${slug}/SKILL.md`,
			frontmatter: canonicalFrontmatter,
			resources,
		},
		files: normalizedFiles,
	};
}

function listStaticDirectory(
	slug: string,
	prefix: string,
	filePaths: readonly string[],
	sizes?: ReadonlyMap<string, number>,
): readonly BridgeDirectoryEntry[] | undefined {
	const normalizedPrefix = prefix ? (prefix.endsWith("/") ? prefix : `${prefix}/`) : "";
	const entries = new Map<string, BridgeDirectoryEntry>();
	let matchedAny = normalizedPrefix === "";
	for (const path of filePaths) {
		if (!path.startsWith(normalizedPrefix)) continue;
		matchedAny = true;
		const rest = path.slice(normalizedPrefix.length);
		if (!rest) continue;
		const slash = rest.indexOf("/");
		if (slash >= 0) {
			const dirName = rest.slice(0, slash);
			const dirPath = `${normalizedPrefix}${dirName}/`;
			if (!entries.has(dirPath)) {
				entries.set(dirPath, {
					uri: `skill://${slug}/${encodeSkillPath(dirPath.slice(0, -1))}/`,
					name: dirName,
					mimeType: BRIDGE_DIRECTORY_MIME_TYPE,
				});
			}
		} else {
			const size = sizes?.get(path);
			entries.set(path, {
				uri: `skill://${slug}/${encodeSkillPath(path)}`,
				name: rest,
				mimeType: mimeTypeForPath(path),
				...(size !== undefined ? { size } : {}),
			});
		}
	}
	if (!matchedAny) return undefined;
	return [...entries.values()].sort((a, b) => a.uri.localeCompare(b.uri));
}

export function createStaticBridgeSkillProvider(
	entries: readonly StaticBridgeSkillEntry[],
	options?: { readonly sealed?: () => boolean },
): BridgeSkillProvider {
	const byName = new Map(entries.map((entry) => [entry.name, entry]));
	const byUri = new Map(entries.map((entry) => [entry.descriptor.uri, entry]));
	const isSealed = () => options?.sealed?.() === true;
	const checkAbort = (signal: AbortSignal): Effect.Effect<void, RunnerError> =>
		signal.aborted
			? Effect.fail(new RunnerError({ code: "aborted", message: "Skill operation aborted" }))
			: Effect.void;
	return {
		list: (signal) =>
			checkAbort(signal).pipe(
				Effect.map(() =>
					isSealed()
						? []
						: [...byName.values()]
								.map((entry) => entry.descriptor)
								.sort((a, b) => a.uri.localeCompare(b.uri)),
				),
			),
		get: (uri, signal) =>
			checkAbort(signal).pipe(
				Effect.map(() => (isSealed() ? undefined : byUri.get(uri)?.descriptor)),
			),
		listResources: (signal) =>
			checkAbort(signal).pipe(
				Effect.map(() => {
					if (isSealed()) return [];
					const all: BridgeDirectoryEntry[] = [];
					for (const entry of byName.values()) {
						for (const [path, bytes] of entry.files) {
							all.push({
								uri: `skill://${entry.name}/${encodeSkillPath(path)}`,
								name: `${entry.name}/${path}`,
								mimeType: mimeTypeForPath(path),
								size: bytes.byteLength,
							});
						}
					}
					return all.sort((a, b) => a.uri.localeCompare(b.uri));
				}),
			),
		readResource: (uri, signal) =>
			checkAbort(signal).pipe(
				Effect.map(() => {
					if (isSealed()) return undefined;
					const parsed = decodeSkillUri(uri);
					if (!parsed?.relativePath) return undefined;
					const entry = byName.get(parsed.name);
					const bytes = entry?.files.get(parsed.relativePath);
					if (!bytes) return undefined;
					return {
						uri: `skill://${parsed.name}/${encodeSkillPath(parsed.relativePath)}`,
						mimeType: mimeTypeForPath(parsed.relativePath),
						bytes,
					};
				}),
			),
		readDirectory: (uri, signal) =>
			checkAbort(signal).pipe(
				Effect.map(() => {
					if (isSealed()) return undefined;
					const parsed = decodeSkillUri(uri);
					if (!parsed) return undefined;
					const entry = byName.get(parsed.name);
					if (!entry) return undefined;
					const sizes = new Map(
						[...entry.files.entries()].map(([path, bytes]) => [path, bytes.byteLength]),
					);
					return listStaticDirectory(
						parsed.name,
						parsed.relativePath,
						[...entry.files.keys()],
						sizes,
					);
				}),
			),
	};
}

export interface BridgeToolDefinition {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: JsonObject;
	readonly supportsTask?: boolean;
	readonly allowedWhenSealed?: boolean;
	readonly available?: () => boolean;
	readonly handler: (
		args: JsonObject,
		signal: AbortSignal,
	) => Effect.Effect<JsonObject, Error | RunnerError>;
}

interface BridgeExecutionRecord {
	readonly ledgerId: string;
	readonly toolName: string;
	readonly output: JsonObject;
	readonly at: number;
}

interface HudsonMcpBridgeOptions {
	readonly permits: (canonicalName: string) => boolean;
	readonly tools: readonly BridgeToolDefinition[];
	readonly skills?: BridgeSkillProvider;
	readonly enableTasks?: boolean;
	readonly serverName?: string;
	readonly sealed?: () => boolean;
	readonly redactor?: Pick<RedactorService, "thread" | "diagnosticText">;
	readonly redact?: (value: JsonValue) => JsonValue;
	readonly signal?: AbortSignal;
	readonly onDispose?: () => Effect.Effect<void>;
	readonly bearerToken?: string;
	readonly port?: number;
}

interface HudsonMcpBridgeRuntime {
	readonly serverName: string;
	readonly bearerToken: string;
	readonly port: () => number;
	readonly setPort: (port: number) => void;
	readonly ledger: () => readonly BridgeExecutionRecord[];
	readonly takeLedgerRecord: (ledgerId: string) => BridgeExecutionRecord | undefined;
	readonly handleRequest: (request: Request) => Effect.Effect<Response>;
	readonly dispose: Effect.Effect<void>;
}

interface HudsonMcpBridge {
	readonly url: string;
	readonly port: number;
	readonly bearerToken: string;
	readonly serverName: string;
	readonly ledger: () => readonly BridgeExecutionRecord[];
	readonly takeLedgerRecord: (ledgerId: string) => BridgeExecutionRecord | undefined;
	readonly handleRequest: (request: Request) => Effect.Effect<Response>;
}

interface BridgeTaskState {
	readonly taskId: string;
	readonly toolName: string;
	readonly mode: "modern" | "legacy";
	readonly createdAt: string;
	readonly expiresAt: number;
	lastUpdatedAt: string;
	status: "working" | "completed" | "failed" | "cancelled";
	statusMessage?: string;
	result?: Record<string, unknown>;
	readonly controller: AbortController;
	readonly done: Deferred.Deferred<void>;
	fiber?: Fiber.Fiber<void, never>;
}

const MCP_DATE_VERSION_RE = /^\d{4}-\d{2}-\d{2}$/u;

function isModernRequest(
	request: Request,
	sessionModern: ReadonlyMap<string, boolean>,
	defaultModern: boolean,
): boolean {
	const header = request.headers.get("mcp-protocol-version");
	if (header && MCP_DATE_VERSION_RE.test(header)) {
		return header >= "2026-07-28";
	}
	const sessionId = request.headers.get("mcp-session-id");
	if (sessionId && sessionModern.has(sessionId)) {
		return sessionModern.get(sessionId) === true;
	}
	return defaultModern;
}

function requestsModernTask(params: Record<string, unknown>): boolean {
	const meta = params._meta;
	if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
	const caps = (meta as Record<string, unknown>)["io.modelcontextprotocol/clientCapabilities"];
	if (!caps || typeof caps !== "object" || Array.isArray(caps)) return false;
	const exts = (caps as Record<string, unknown>).extensions;
	if (!exts || typeof exts !== "object" || Array.isArray(exts)) return false;
	return Object.hasOwn(exts, BRIDGE_TASKS_EXTENSION_ID);
}

function requestsLegacyTask(params: Record<string, unknown>): boolean {
	return Boolean(params.task && typeof params.task === "object" && !Array.isArray(params.task));
}

function formatBridgeTask(
	task: BridgeTaskState,
	modern: boolean,
	nowMs: number,
): Record<string, unknown> {
	const remainingTtl = Math.max(0, task.expiresAt - nowMs);
	if (modern) {
		return {
			taskId: task.taskId,
			status: task.status,
			createdAt: task.createdAt,
			lastUpdatedAt: task.lastUpdatedAt,
			ttlMs: remainingTtl,
			pollIntervalMs: MCP_BRIDGE_TASK_POLL_MS,
			...(task.statusMessage ? { statusMessage: task.statusMessage } : {}),
			...(task.status === "completed" && task.result ? { result: task.result } : {}),
		};
	}
	return {
		taskId: task.taskId,
		status: task.status,
		createdAt: task.createdAt,
		lastUpdatedAt: task.lastUpdatedAt,
		ttl: remainingTtl,
		pollInterval: MCP_BRIDGE_TASK_POLL_MS,
		...(task.statusMessage ? { statusMessage: task.statusMessage } : {}),
	};
}

function paginateItems<T>(
	items: readonly T[],
	cursor: unknown,
	pageSize = 50,
): { readonly items: readonly T[]; readonly nextCursor?: string } | undefined {
	if (cursor !== undefined && (typeof cursor !== "string" || !/^\d+$/u.test(cursor))) {
		return undefined;
	}
	const start = cursor === undefined ? 0 : Number(cursor);
	if (!Number.isSafeInteger(start) || start > items.length) return undefined;
	const slice = items.slice(start, start + pageSize);
	return {
		items: slice,
		...(start + pageSize < items.length ? { nextCursor: String(start + pageSize) } : {}),
	};
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function createHudsonMcpBridgeRuntime(
	options: HudsonMcpBridgeOptions,
): Effect.Effect<HudsonMcpBridgeRuntime> {
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const nowMs = () => clock.currentTimeMillisUnsafe();
		const bearerToken = options.bearerToken ?? base64UrlEncode(randomBytes(32));
		const bearerBytes = textEncoder.encode(`Bearer ${bearerToken}`);
		const serverName = options.serverName ?? "hudson";
		const tasksEnabled = options.enableTasks !== false;
		const runAbort = new AbortController();
		const rootSignal = options.signal
			? AbortSignal.any([options.signal, runAbort.signal])
			: runAbort.signal;

		const scrubOutput = (value: JsonObject): JsonObject => {
			if (options.redact) return options.redact(value) as JsonObject;
			if (options.redactor) return options.redactor.thread(value) as JsonObject;
			return value;
		};
		const scrubText = (text: string): string => {
			if (options.redact) return String(options.redact(text));
			if (options.redactor) return options.redactor.diagnosticText(text);
			return text;
		};

		// invariant(02 §2.1): keep tools/list canonically sorted and immutable for the session lifetime to protect KV prompt caches.
		const sortedTools = [...options.tools].sort((a, b) => a.name.localeCompare(b.name));
		const toolMap = new Map(sortedTools.map((tool) => [tool.name, tool]));
		const ledger: BridgeExecutionRecord[] = [];
		const bridgeTasks = new Map<string, BridgeTaskState>();
		const activeTaskFibers = new Set<Fiber.Fiber<void, never>>();
		const sessionModern = new Map<string, boolean>();
		let defaultModern = false;
		let boundPort = options.port ?? 0;

		const recordSessionModern = (sessionId: string | null, isModern: boolean) => {
			if (sessionId && sessionId.length > 0) {
				if (!sessionModern.has(sessionId) && sessionModern.size >= 256) {
					const oldestKey = sessionModern.keys().next().value;
					if (oldestKey !== undefined) sessionModern.delete(oldestKey);
				}
				sessionModern.set(sessionId, isModern);
			} else {
				defaultModern = isModern;
			}
		};

		const isToolAllowed = (tool: BridgeToolDefinition): boolean => {
			if (!options.permits(tool.name)) return false;
			if (tool.available && tool.available() === false) return false;
			if (options.sealed?.() === true) {
				return tool.allowedWhenSealed === true || SEALED_ALLOWED_TOOLS.has(tool.name);
			}
			return true;
		};

		const permittedSkills = () => (options.permits("load_skill") ? options.skills : undefined);

		const capabilitiesPayload = (): Record<string, unknown> => {
			const extensions: Record<string, unknown> = {};
			if (permittedSkills()) {
				extensions[BRIDGE_SKILLS_EXTENSION_ID] = { directoryRead: true };
			}
			if (tasksEnabled) {
				extensions[BRIDGE_TASKS_EXTENSION_ID] = {};
			}
			return {
				tools: { listChanged: false },
				...(permittedSkills() ? { resources: { listChanged: false } } : {}),
				...(tasksEnabled
					? { tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } } }
					: {}),
				...(Object.keys(extensions).length > 0 ? { extensions } : {}),
			};
		};

		const recordLedger = (toolName: string, output: JsonObject) => {
			const ledgerId = `hbr_${hexEncode(randomBytes(8))}`;
			while (ledger.length >= MCP_BRIDGE_LEDGER_CAP) {
				ledger.shift();
			}
			ledger.push({
				ledgerId,
				toolName,
				output,
				at: nowMs(),
			});
		};

		const pruneBridgeTasks = (): Effect.Effect<void> =>
			Effect.gen(function* () {
				const current = nowMs();
				const toInterrupt: Fiber.Fiber<void, never>[] = [];
				for (const [id, task] of bridgeTasks) {
					if (current >= task.expiresAt) {
						if (task.status === "working") {
							task.status = "cancelled";
							task.lastUpdatedAt = new Date(current).toISOString();
							task.controller.abort();
						}
						if (task.fiber) {
							toInterrupt.push(task.fiber);
						}
						bridgeTasks.delete(id);
					}
				}
				for (const fiber of toInterrupt) {
					yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
				}
			});

		const spawnBridgeTask = (
			tool: BridgeToolDefinition,
			toolArgs: JsonObject,
			mode: "modern" | "legacy",
		): Effect.Effect<BridgeTaskState | undefined> =>
			Effect.gen(function* () {
				yield* pruneBridgeTasks();
				while (bridgeTasks.size >= MCP_BRIDGE_TASK_CAP) {
					let evictedId: string | undefined;
					for (const [id, candidate] of bridgeTasks) {
						if (candidate.status !== "working") {
							evictedId = id;
							break;
						}
					}
					if (evictedId === undefined) return undefined;
					const evicted = bridgeTasks.get(evictedId);
					bridgeTasks.delete(evictedId);
					if (evicted?.fiber) {
						yield* Fiber.interrupt(evicted.fiber).pipe(Effect.ignore);
					}
				}
				const taskId = `htask_${hexEncode(randomBytes(12))}`;
				const current = nowMs();
				const nowIso = new Date(current).toISOString();
				const controller = new AbortController();
				const taskSignal = AbortSignal.any([rootSignal, controller.signal]);
				const done = yield* Deferred.make<void>();
				const task: BridgeTaskState = {
					taskId,
					toolName: tool.name,
					mode,
					createdAt: nowIso,
					expiresAt: current + MCP_BRIDGE_TASK_TTL_MS,
					lastUpdatedAt: nowIso,
					status: "working",
					controller,
					done,
				};
				bridgeTasks.set(taskId, task);

				const fiber = yield* Effect.forkDetach(
					Effect.exit(
						Effect.suspend(() =>
							isToolAllowed(tool)
								? tool.handler(toolArgs, taskSignal)
								: Effect.fail(new Error("Tool authority changed.")),
						),
					).pipe(
						Effect.tap((exit) =>
							Effect.sync(() => {
								if (
									task.status === "cancelled" ||
									controller.signal.aborted ||
									!isToolAllowed(tool)
								) {
									task.status = "cancelled";
									task.lastUpdatedAt = new Date(nowMs()).toISOString();
									return;
								}
								if (Exit.isSuccess(exit)) {
									const output = scrubOutput(exit.value);
									recordLedger(tool.name, output);
									task.status = "completed";
									task.lastUpdatedAt = new Date(nowMs()).toISOString();
									task.result = {
										...(mode === "modern" ? { resultType: "complete" } : {}),
										content: [{ type: "text", text: JSON.stringify(output) }],
									};
								} else {
									const reason = exit.cause.reasons[0];
									const rawErr =
										reason && "error" in reason
											? reason.error
											: reason && "defect" in reason
												? reason.defect
												: "Task failed";
									const message = scrubText(
										rawErr instanceof Error ? rawErr.message : String(rawErr),
									);
									task.status = "failed";
									task.lastUpdatedAt = new Date(nowMs()).toISOString();
									task.statusMessage = message;
									task.result = {
										...(mode === "modern" ? { resultType: "complete" } : {}),
										isError: true,
										content: [{ type: "text", text: message }],
									};
								}
							}),
						),
						Effect.ensuring(
							Effect.sync(() => {
								if (task.fiber) activeTaskFibers.delete(task.fiber);
							}).pipe(Effect.andThen(Deferred.succeed(done, undefined).pipe(Effect.ignore))),
						),
						Effect.asVoid,
					),
				);
				task.fiber = fiber;
				activeTaskFibers.add(fiber);
				return task;
			});

		const handleRequest = (request: Request): Effect.Effect<Response> =>
			Effect.gen(function* () {
				// invariant(01 §2.1): unconditionally reject any browser cross-origin request and validate Host header against DNS rebinding.
				if (request.headers.get("origin") !== null) {
					return new Response("Forbidden origin", { status: 403 });
				}
				const host = request.headers.get("host") ?? "";
				const port = boundPort;
				if (
					host !== `127.0.0.1:${port}` &&
					host !== `localhost:${port}` &&
					host !== `[::1]:${port}`
				) {
					return new Response("Invalid host", { status: 403 });
				}
				const auth = request.headers.get("authorization") ?? "";
				const authBytes = textEncoder.encode(auth);
				if (authBytes.length !== bearerBytes.length || !constantTimeEqual(authBytes, bearerBytes)) {
					return new Response("Unauthorized", { status: 401 });
				}
				let pathname = "/mcp";
				try {
					pathname = new URL(request.url).pathname;
				} catch {
					pathname = "/mcp";
				}
				if (pathname !== "/mcp") {
					return new Response("Not Found", { status: 404 });
				}
				if (request.method !== "POST") {
					return new Response("Method Not Allowed", { status: 405 });
				}
				const contentType = request.headers.get("content-type");
				if (contentType !== null && !contentType.toLowerCase().includes("application/json")) {
					return new Response("Unsupported Media Type", { status: 415 });
				}

				const parsedBody = yield* Effect.exit(
					Effect.tryPromise({
						try: async () => {
							const raw: unknown = await request.json();
							if (!isPlainRecord(raw)) throw new Error("Expected JSON object");
							return raw;
						},
						catch: () => "parse_error" as const,
					}),
				);

				if (!Exit.isSuccess(parsedBody)) {
					return Response.json(
						{ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
						{ status: 400 },
					);
				}

				const body = parsedBody.value;
				const isNotification = !Object.hasOwn(body, "id") || body.id === undefined;
				const id = (body.id ?? null) as string | number | null;
				const method = typeof body.method === "string" ? body.method : "";
				const params: JsonObject = isPlainRecord(body.params) ? (body.params as JsonObject) : {};
				const callSignal = AbortSignal.any([rootSignal, request.signal]);

				if (isNotification) {
					return new Response(null, { status: 202 });
				}

				if (method === "server/discover") {
					recordSessionModern(request.headers.get("mcp-session-id"), true);
					return Response.json({
						jsonrpc: "2.0",
						id,
						result: {
							supportedVersions: [...SUPPORTED_MCP_PROTOCOL_VERSIONS],
							capabilities: capabilitiesPayload(),
							ttlMs: BRIDGE_CACHE_TTL_MS,
						},
					});
				}

				if (method === "initialize") {
					const requestedVersion =
						typeof params.protocolVersion === "string" &&
						SUPPORTED_PROTOCOL_VERSION_SET.has(params.protocolVersion)
							? params.protocolVersion
							: "2025-06-18";
					const isModern = requestedVersion >= "2026-07-28";
					const reqSessionId = request.headers.get("mcp-session-id");
					recordSessionModern(reqSessionId, isModern);
					return Response.json({
						jsonrpc: "2.0",
						id,
						result: {
							protocolVersion: requestedVersion,
							capabilities: capabilitiesPayload(),
							serverInfo: { name: "hudson-mcp-bridge", version: "1.0.0" },
						},
					});
				}

				if (method === "ping") {
					return Response.json({ jsonrpc: "2.0", id, result: {} });
				}

				if (method.startsWith("notifications/")) {
					return new Response(null, { status: 202 });
				}

				const modern = isModernRequest(request, sessionModern, defaultModern);

				if (method === "tools/list") {
					return Response.json({
						jsonrpc: "2.0",
						id,
						result: {
							...(modern
								? {
										resultType: "complete",
										ttlMs: BRIDGE_CACHE_TTL_MS,
										cacheScope: "private",
									}
								: {}),
							tools: sortedTools
								.filter((tool) => isToolAllowed(tool))
								.map((tool) => ({
									name: tool.name,
									description: tool.description,
									inputSchema: tool.inputSchema,
									...(tasksEnabled && tool.supportsTask
										? { execution: { taskSupport: "optional" } }
										: {}),
								})),
						},
					});
				}

				if (method === "tools/call") {
					const name = typeof params.name === "string" ? params.name : "";
					if (!name) {
						return Response.json({
							jsonrpc: "2.0",
							id,
							error: { code: -32602, message: "Missing tool name" },
						});
					}
					const prefix = `mcp__${serverName}__`;
					const tool = toolMap.get(name.startsWith(prefix) ? name.slice(prefix.length) : name);
					if (!tool || !isToolAllowed(tool)) {
						return Response.json({
							jsonrpc: "2.0",
							id,
							error: {
								code: -32601,
								message: tool
									? `Tool unavailable under current access policy: ${name}`
									: `Unknown tool: ${name}`,
							},
						});
					}
					if (params.arguments !== undefined && !isPlainRecord(params.arguments)) {
						return Response.json({
							jsonrpc: "2.0",
							id,
							error: { code: -32602, message: "Tool arguments must be a JSON object" },
						});
					}
					const toolArgs: JsonObject = isPlainRecord(params.arguments)
						? (params.arguments as JsonObject)
						: {};

					if (tasksEnabled && tool.supportsTask) {
						const wantsModern = requestsModernTask(params);
						const wantsLegacy = !wantsModern && requestsLegacyTask(params);
						if (wantsModern || wantsLegacy) {
							const mode = wantsModern ? "modern" : "legacy";
							const task = yield* spawnBridgeTask(tool, toolArgs, mode);
							if (!task) {
								return Response.json({
									jsonrpc: "2.0",
									id,
									error: { code: -32000, message: "Too many concurrent bridge tasks" },
								});
							}
							const current = nowMs();
							return Response.json({
								jsonrpc: "2.0",
								id,
								result:
									mode === "modern"
										? { resultType: "task", task: formatBridgeTask(task, true, current) }
										: { task: formatBridgeTask(task, false, current) },
							});
						}
					}

					const outcome = yield* Effect.exit(tool.handler(toolArgs, callSignal));
					if (!isToolAllowed(tool))
						return Response.json({
							jsonrpc: "2.0",
							id,
							error: { code: -32601, message: "Tool authority changed." },
						});
					if (Exit.isSuccess(outcome)) {
						const output = scrubOutput(outcome.value);
						recordLedger(name, output);
						return Response.json({
							jsonrpc: "2.0",
							id,
							result: {
								...(modern ? { resultType: "complete" } : {}),
								content: [{ type: "text", text: JSON.stringify(output) }],
							},
						});
					}
					const reason = outcome.cause.reasons[0];
					const rawErr =
						reason && "error" in reason
							? reason.error
							: reason && "defect" in reason
								? reason.defect
								: "Tool execution failed";
					return Response.json({
						jsonrpc: "2.0",
						id,
						result: {
							...(modern ? { resultType: "complete" } : {}),
							isError: true,
							content: [
								{
									type: "text",
									text: scrubText(rawErr instanceof Error ? rawErr.message : String(rawErr)),
								},
							],
						},
					});
				}

				if (tasksEnabled && method === "tasks/get") {
					yield* pruneBridgeTasks();
					const taskId = typeof params.taskId === "string" ? params.taskId : "";
					const task = bridgeTasks.get(taskId);
					if (!task || !options.permits(task.toolName)) {
						return Response.json({
							jsonrpc: "2.0",
							id,
							error: { code: -32602, message: `Unknown task: ${taskId}` },
						});
					}
					const isModern = modern || task.mode === "modern";
					return Response.json({
						jsonrpc: "2.0",
						id,
						result: {
							...(isModern ? { resultType: "complete" } : {}),
							...formatBridgeTask(task, isModern, nowMs()),
						},
					});
				}

				if (tasksEnabled && method === "tasks/result") {
					yield* pruneBridgeTasks();
					const taskId = typeof params.taskId === "string" ? params.taskId : "";
					const task = bridgeTasks.get(taskId);
					if (!task || !options.permits(task.toolName)) {
						return Response.json({
							jsonrpc: "2.0",
							id,
							error: { code: -32602, message: `Unknown task: ${taskId}` },
						});
					}
					yield* Deferred.await(task.done);
					if (task.status === "cancelled" || !options.permits(task.toolName)) {
						return Response.json({
							jsonrpc: "2.0",
							id,
							error: { code: -32000, message: "Task was cancelled" },
						});
					}
					return Response.json({
						jsonrpc: "2.0",
						id,
						result: task.result ?? { content: [] },
					});
				}

				if (tasksEnabled && method === "tasks/cancel") {
					yield* pruneBridgeTasks();
					const taskId = typeof params.taskId === "string" ? params.taskId : "";
					const task = bridgeTasks.get(taskId);
					if (!task || !options.permits(task.toolName)) {
						return Response.json({
							jsonrpc: "2.0",
							id,
							error: { code: -32602, message: `Unknown task: ${taskId}` },
						});
					}
					if (task.status === "working") {
						task.status = "cancelled";
						task.lastUpdatedAt = new Date(nowMs()).toISOString();
						task.controller.abort();
						if (task.fiber) {
							yield* Fiber.interrupt(task.fiber).pipe(Effect.ignore);
						}
					}
					const isModern = modern || task.mode === "modern";
					return Response.json({
						jsonrpc: "2.0",
						id,
						result: {
							...(isModern ? { resultType: "complete" } : {}),
							...formatBridgeTask(task, isModern, nowMs()),
						},
					});
				}

				const skills = permittedSkills();
				if (tasksEnabled && method === "tasks/list") {
					yield* pruneBridgeTasks();
					const current = nowMs();
					return Response.json({
						jsonrpc: "2.0",
						id,
						result: {
							...(modern ? { resultType: "complete" } : {}),
							tasks: [...bridgeTasks.values()]
								.filter((task) => options.permits(task.toolName))
								.map((task) => formatBridgeTask(task, modern, current)),
						},
					});
				}

				if (skills && method === "skills/list") {
					const all =
						options.sealed?.() === true
							? []
							: yield* skills
									.list(callSignal)
									.pipe(Effect.orElseSucceed(() => [] as readonly BridgeSkillDescriptor[]));
					const page = paginateItems(all, params.cursor);
					if (!page) {
						return Response.json({
							jsonrpc: "2.0",
							id,
							error: { code: -32602, message: "Invalid cursor" },
						});
					}
					return Response.json({
						jsonrpc: "2.0",
						id,
						result: {
							...(modern ? { resultType: "complete" } : {}),
							ttlMs: BRIDGE_CACHE_TTL_MS,
							cacheScope: "private",
							skills: page.items,
							...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
						},
					});
				}

				if (skills && method === "skills/get") {
					const uri = typeof params.uri === "string" ? params.uri : "";
					const skill =
						!uri || options.sealed?.() === true
							? undefined
							: yield* skills.get(uri, callSignal).pipe(Effect.orElseSucceed(() => undefined));
					if (!skill) {
						return Response.json({
							jsonrpc: "2.0",
							id,
							error: { code: -32002, message: `Skill not found: ${uri}` },
						});
					}
					return Response.json({
						jsonrpc: "2.0",
						id,
						result: {
							...(modern ? { resultType: "complete" } : {}),
							ttlMs: BRIDGE_CACHE_TTL_MS,
							cacheScope: "private",
							skill,
						},
					});
				}

				if (skills && method === "resources/list") {
					const all =
						options.sealed?.() === true
							? []
							: yield* skills
									.listResources(callSignal)
									.pipe(Effect.orElseSucceed(() => [] as readonly BridgeDirectoryEntry[]));
					const page = paginateItems(all, params.cursor, 100);
					if (!page) {
						return Response.json({
							jsonrpc: "2.0",
							id,
							error: { code: -32602, message: "Invalid cursor" },
						});
					}
					return Response.json({
						jsonrpc: "2.0",
						id,
						result: {
							...(modern
								? {
										resultType: "complete",
										ttlMs: BRIDGE_CACHE_TTL_MS,
										cacheScope: "private",
									}
								: {}),
							resources: page.items,
							...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
						},
					});
				}

				if (skills && method === "resources/read") {
					const uri = typeof params.uri === "string" ? params.uri : "";
					const content =
						!uri || options.sealed?.() === true
							? undefined
							: yield* skills
									.readResource(uri, callSignal)
									.pipe(Effect.orElseSucceed(() => undefined));
					if (!content) {
						return Response.json({
							jsonrpc: "2.0",
							id,
							error: { code: -32002, message: `Resource not found: ${uri}` },
						});
					}
					let text: string | undefined;
					if (!content.bytes.includes(0)) {
						try {
							text = new TextDecoder("utf-8", { fatal: true }).decode(content.bytes);
						} catch {
							text = undefined;
						}
					}
					return Response.json({
						jsonrpc: "2.0",
						id,
						result: {
							...(modern
								? {
										resultType: "complete",
										ttlMs: BRIDGE_CACHE_TTL_MS,
										cacheScope: "private",
									}
								: {}),
							contents: [
								text !== undefined
									? { uri: content.uri, mimeType: content.mimeType, text }
									: {
											uri: content.uri,
											mimeType: content.mimeType,
											blob: Buffer.from(content.bytes).toString("base64"),
										},
							],
						},
					});
				}

				if (skills && method === "resources/directory/read") {
					const uri = typeof params.uri === "string" ? params.uri : "";
					const listed =
						!uri || options.sealed?.() === true
							? undefined
							: yield* skills
									.readDirectory(uri, callSignal)
									.pipe(Effect.orElseSucceed(() => undefined));
					if (!listed) {
						return Response.json({
							jsonrpc: "2.0",
							id,
							error: { code: -32002, message: `Directory not found: ${uri}` },
						});
					}
					const page = paginateItems(listed, params.cursor, 100);
					if (!page) {
						return Response.json({
							jsonrpc: "2.0",
							id,
							error: { code: -32602, message: "Invalid cursor" },
						});
					}
					return Response.json({
						jsonrpc: "2.0",
						id,
						result: {
							...(modern ? { resultType: "complete" } : {}),
							ttlMs: BRIDGE_CACHE_TTL_MS,
							cacheScope: "private",
							resources: page.items,
							...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
						},
					});
				}

				return Response.json({
					jsonrpc: "2.0",
					id,
					error: { code: -32601, message: `Method not found: ${method}` },
				});
			});

		const dispose = Effect.gen(function* () {
			runAbort.abort();
			const tasks = [...bridgeTasks.values()];
			for (const task of tasks) {
				if (task.status === "working") {
					task.status = "cancelled";
					task.lastUpdatedAt = new Date(nowMs()).toISOString();
					task.controller.abort();
				}
			}
			for (const task of tasks) {
				if (task.fiber) {
					yield* Fiber.interrupt(task.fiber).pipe(Effect.ignore);
				}
				yield* Deferred.await(task.done).pipe(Effect.ignore);
			}
			const strayFibers = [...activeTaskFibers];
			activeTaskFibers.clear();
			for (const fiber of strayFibers) {
				yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
			}
			bridgeTasks.clear();
			sessionModern.clear();
			if (options.onDispose) {
				yield* options.onDispose().pipe(Effect.ignore);
			}
		});

		return {
			serverName,
			bearerToken,
			port: () => boundPort,
			setPort: (port: number) => {
				boundPort = port;
			},
			ledger: () => ledger.filter((record) => options.permits(record.toolName)),
			takeLedgerRecord: (ledgerId: string) => {
				const idx = ledger.findIndex((entry) => entry.ledgerId === ledgerId);
				if (idx < 0) return undefined;
				return ledger.splice(idx, 1)[0];
			},
			handleRequest,
			dispose,
		};
	});
}

export function startHudsonMcpBridge(
	options: HudsonMcpBridgeOptions,
): Effect.Effect<HudsonMcpBridge, RunnerError, Scope.Scope> {
	return Effect.acquireRelease(
		Effect.gen(function* () {
			if (options.signal?.aborted) {
				return yield* Effect.fail(
					new RunnerError({ code: "aborted", message: "MCP bridge startup aborted" }),
				);
			}
			const runtime = yield* createHudsonMcpBridgeRuntime(options);
			const services = yield* Effect.context<never>();
			const server = yield* Effect.try({
				try: () =>
					Bun.serve({
						hostname: "127.0.0.1",
						port: options.port ?? 0,
						idleTimeout: 0,
						fetch: (request) =>
							Effect.runPromise(runtime.handleRequest(request).pipe(Effect.provide(services))),
					}),
				catch: (error) =>
					new RunnerError({
						code: "invalid_boot",
						message: `Failed to bind Hudson MCP bridge: ${error instanceof Error ? error.message : String(error)}`,
					}),
			});
			const boundPort = server.port ?? options.port ?? 0;
			runtime.setPort(boundPort);
			return {
				runtime,
				server,
				bridge: {
					url: `http://127.0.0.1:${boundPort}/mcp`,
					port: boundPort,
					bearerToken: runtime.bearerToken,
					serverName: runtime.serverName,
					ledger: runtime.ledger,
					takeLedgerRecord: runtime.takeLedgerRecord,
					handleRequest: runtime.handleRequest,
				} satisfies HudsonMcpBridge,
			};
		}),
		({ runtime, server }) =>
			runtime.dispose.pipe(
				Effect.ensuring(
					Effect.sync(() => {
						server.stop(true);
					}),
				),
			),
	).pipe(Effect.map(({ bridge }) => bridge));
}
