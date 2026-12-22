import { randomUUID } from "node:crypto";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

export const ARTIFACT_SCHEME = "hudson-artifact" as const;
export const ARTIFACT_INDEX_PATH = "/__doc__/__hudson_index__.html" as const;
export const ARTIFACT_STATE_PATH = "/__hudson_state__" as const;
const ARTIFACT_MAX_SESSIONS = 64;
const ARTIFACT_STATE_CAP_BYTES = 65_536;
const PDF_CACHE_MAX_BYTES = 128 * 1024 * 1024;

const ALLOWED_SESSION_IMAGE_MIMES = new Set([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
	"image/svg+xml",
]);

interface ArtifactPageStorageScope {
	readonly hostId: string;
	readonly threadId: string;
	readonly sessionId?: string | undefined;
	readonly documentPath: string;
	readonly allowedRoot?: string | undefined;
}

export interface ArtifactPageStoragePort {
	readonly getState: (
		scope: ArtifactPageStorageScope,
	) => Effect.Effect<Readonly<Record<string, string>>, unknown>;
	readonly setState: (
		scope: ArtifactPageStorageScope,
		entries: Readonly<Record<string, string>>,
	) => Effect.Effect<{ readonly scopeKey: string; readonly bytes: number }, unknown>;
	readonly deleteByThread: (threadId: string) => Effect.Effect<number, unknown>;
}

class ArtifactProtocolError extends Data.TaggedError("ArtifactProtocolError")<{
	readonly code: "invalid_session" | "expired" | "quota_exceeded" | "invalid_slice" | "forbidden";
	readonly message: string;
}> {}

interface RegisterArtifactSessionInput {
	readonly sessionId?: string | undefined;
	readonly hostId: string;
	readonly threadId: string;
	readonly documentPath: string;
	readonly allowedRoot?: string | undefined;
	readonly htmlBytes: Uint8Array;
	readonly interactive?: boolean | undefined;
	readonly allowImages?: boolean | undefined;
	readonly isRichHtmlBrief?: boolean | undefined;
	readonly windowsWebview?: boolean | undefined;
	readonly readAsset?:
		| ((
				assetPath: string,
		  ) => Promise<{ readonly mimeType: string; readonly bytes: Uint8Array } | null>)
		| undefined;
}

interface RegisteredArtifactSession {
	readonly sessionId: string;
	readonly origin: string;
	readonly entryUrl: string;
	readonly stateUrl: string;
	readonly sha256: string;
	readonly createdAtMs: number;
}

interface PdfSliceRequest {
	readonly sessionId: string;
	readonly offset: number;
	readonly length: number;
	readonly expectedRevision: number;
	readonly expectedTotalBytes?: number | undefined;
}

interface PdfSliceResponse {
	readonly bytes: Uint8Array;
	readonly offset: number;
	readonly totalBytes: number;
	readonly revision: number;
	readonly eof: boolean;
}

interface LiveArtifactSession {
	readonly sessionId: string;
	readonly origin: string;
	readonly hostId: string;
	readonly threadId: string;
	readonly documentPath: string;
	readonly allowedRoot?: string | undefined;
	readonly sha256: string;
	readonly interactive: boolean;
	readonly allowImages: boolean;
	readonly createdAtMs: number;
	htmlBytes: Uint8Array | null;
	readonly readAsset?: RegisterArtifactSessionInput["readAsset"] | undefined;
}

interface CachedPdfDocument {
	readonly sessionId: string;
	readonly revision: number;
	readonly totalBytes: number;
	readonly bytes: Uint8Array;
	served: boolean;
}

export interface ArtifactProtocolService {
	readonly registerSession: (
		input: RegisterArtifactSessionInput,
	) => Effect.Effect<RegisteredArtifactSession>;
	readonly getSessionSha256: (sessionId: string) => Effect.Effect<string | undefined>;
	readonly serveRequest: (req: Request) => Effect.Effect<Response>;
	readonly registerPdfDocument: (input: {
		readonly sessionId: string;
		readonly revision: number;
		readonly bytes: Uint8Array;
	}) => Effect.Effect<void, ArtifactProtocolError>;
	readonly readPdfSlice: (
		req: PdfSliceRequest,
	) => Effect.Effect<PdfSliceResponse, ArtifactProtocolError>;
	readonly disposeSession: (sessionId: string) => Effect.Effect<boolean>;
	readonly disposeThreadSessions: (threadId: string) => Effect.Effect<number>;
	readonly activeSessionCount: () => Effect.Effect<number>;
}

function buildArtifactResponseCsp(options: {
	readonly sessionOrigin: string;
	readonly interactive: boolean;
	readonly allowImages: boolean;
}): string {
	const scriptSrc = options.interactive ? "script-src 'unsafe-inline'" : "script-src 'none'";
	const imgSrc = options.allowImages ? "img-src data: blob: 'self'" : "img-src 'none'";
	const connectSrc = options.interactive
		? `connect-src data: blob: ${options.sessionOrigin}${ARTIFACT_STATE_PATH}`
		: "connect-src 'none'";
	return [
		"default-src 'none'",
		scriptSrc,
		"style-src 'unsafe-inline'",
		imgSrc,
		"font-src data:",
		"media-src data: blob:",
		connectSrc,
		"form-action 'none'",
		"base-uri 'none'",
		"frame-src 'none'",
	].join("; ");
}

export function parseArtifactUrl(
	rawUrl: string,
): { readonly sessionId: string; readonly origin: string; readonly pathname: string } | null {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return null;
	}
	if (parsed.username || parsed.password) return null;
	if (parsed.protocol === `${ARTIFACT_SCHEME}:`) {
		const sessionId = parsed.hostname.toLowerCase();
		if (!sessionId) return null;
		return {
			sessionId,
			origin: `${ARTIFACT_SCHEME}://${sessionId}`,
			pathname: parsed.pathname || "/",
		};
	}
	if (
		parsed.protocol === "http:" &&
		parsed.hostname.startsWith(`${ARTIFACT_SCHEME}.`) &&
		parsed.hostname.endsWith(".localhost")
	) {
		const sessionId = parsed.hostname
			.slice(`${ARTIFACT_SCHEME}.`.length, -".localhost".length)
			.toLowerCase();
		if (!sessionId) return null;
		return {
			sessionId,
			origin: `${parsed.protocol}//${parsed.host}`,
			pathname: parsed.pathname || "/",
		};
	}
	return null;
}

function makeInMemoryPageStorageFallback(): ArtifactPageStoragePort {
	const store = new Map<string, Record<string, string>>();
	const keyOf = (s: ArtifactPageStorageScope) =>
		JSON.stringify([s.hostId, s.threadId, s.documentPath]);
	return {
		getState: (scope) => Effect.sync(() => store.get(keyOf(scope)) ?? {}),
		setState: (scope, entries) =>
			Effect.sync(() => {
				const clean: Record<string, string> = {};
				for (const [k, v] of Object.entries(entries)) {
					if (typeof v === "string") clean[k.toWellFormed()] = v.toWellFormed();
				}
				const json = JSON.stringify(clean);
				const bytes = Buffer.byteLength(json, "utf8");
				if (bytes > ARTIFACT_STATE_CAP_BYTES) {
					throw new ArtifactProtocolError({
						code: "quota_exceeded",
						message: `State payload ${bytes} exceeds ${ARTIFACT_STATE_CAP_BYTES} bytes.`,
					});
				}
				store.set(keyOf(scope), clean);
				return { scopeKey: keyOf(scope), bytes };
			}),
		deleteByThread: (threadId) =>
			Effect.sync(() => {
				let removed = 0;
				for (const k of [...store.keys()]) {
					if (k.includes(`"${threadId}"`)) {
						store.delete(k);
						removed += 1;
					}
				}
				return removed;
			}),
	};
}

function strictResponseHeaders(csp: string, contentType: string): HeadersInit {
	return {
		"Content-Type": contentType,
		"Content-Security-Policy": csp,
		"Cache-Control": "no-store",
		"Referrer-Policy": "no-referrer",
		"X-Content-Type-Options": "nosniff",
		"X-DNS-Prefetch-Control": "off",
	};
}

export function createArtifactProtocolService(options?: {
	readonly storage?: ArtifactPageStoragePort | undefined;
}): Effect.Effect<ArtifactProtocolService> {
	return Effect.gen(function* () {
		const storage = options?.storage ?? makeInMemoryPageStorageFallback();
		const sessionsRef = yield* Ref.make(new Map<string, LiveArtifactSession>());
		const pdfCacheRef = yield* Ref.make(new Map<string, CachedPdfDocument>());

		const evictPdfIfNeeded = (
			cache: Map<string, CachedPdfDocument>,
			incomingBytes: number,
		): void => {
			let total = incomingBytes;
			for (const entry of cache.values()) total += entry.bytes.byteLength;
			if (total <= PDF_CACHE_MAX_BYTES) return;
			for (const [id, entry] of cache) {
				if (entry.served) {
					cache.delete(id);
					total -= entry.bytes.byteLength;
					if (total <= PDF_CACHE_MAX_BYTES) return;
				}
			}
			for (const [id, entry] of cache) {
				cache.delete(id);
				total -= entry.bytes.byteLength;
				if (total <= PDF_CACHE_MAX_BYTES) return;
			}
		};

		const registerSession: ArtifactProtocolService["registerSession"] = (input) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const sessionId = (input.sessionId ?? randomUUID()).toLowerCase();
				const origin = input.windowsWebview
					? `http://${ARTIFACT_SCHEME}.${sessionId}.localhost`
					: `${ARTIFACT_SCHEME}://${sessionId}`;
				const rawCopy = input.htmlBytes.slice();
				const digest = hexEncode(sha256(rawCopy));
				const interactive = input.interactive !== false;
				const allowImages = input.isRichHtmlBrief ? false : input.allowImages !== false;
				const session: LiveArtifactSession = {
					sessionId,
					origin,
					hostId: input.hostId,
					threadId: input.threadId,
					documentPath: input.documentPath,
					allowedRoot: input.allowedRoot,
					sha256: digest,
					interactive,
					allowImages,
					createdAtMs: nowMs,
					htmlBytes: rawCopy,
					readAsset: input.readAsset,
				};
				yield* Ref.update(sessionsRef, (current) => {
					const next = new Map(current);
					next.delete(sessionId);
					while (next.size >= ARTIFACT_MAX_SESSIONS) {
						const oldest = next.keys().next();
						if (oldest.done) break;
						next.delete(oldest.value);
					}
					next.set(sessionId, session);
					return next;
				});
				return {
					sessionId,
					origin,
					entryUrl: `${origin}${ARTIFACT_INDEX_PATH}`,
					stateUrl: `${origin}${ARTIFACT_STATE_PATH}`,
					sha256: digest,
					createdAtMs: nowMs,
				};
			});

		const serveRequest: ArtifactProtocolService["serveRequest"] = (req) =>
			Effect.gen(function* () {
				const parsed = parseArtifactUrl(req.url);
				if (!parsed) {
					return new Response("Invalid artifact URL", { status: 400 });
				}
				const sessions = yield* Ref.get(sessionsRef);
				const session = sessions.get(parsed.sessionId);
				if (!session) {
					return new Response("Artifact session expired or unknown.", { status: 410 });
				}
				const csp = buildArtifactResponseCsp({
					sessionOrigin: session.origin,
					interactive: session.interactive,
					allowImages: session.allowImages,
				});

				if (parsed.pathname === ARTIFACT_STATE_PATH) {
					const scope: ArtifactPageStorageScope = {
						hostId: session.hostId,
						threadId: session.threadId,
						sessionId: session.sessionId,
						documentPath: session.documentPath,
						allowedRoot: session.allowedRoot,
					};
					if (req.method === "GET") {
						const state = yield* storage
							.getState(scope)
							.pipe(Effect.catch(() => Effect.succeed({})));
						return new Response(JSON.stringify(state), {
							status: 200,
							headers: {
								"Content-Type": "application/json; charset=utf-8",
								"Cache-Control": "no-store",
							},
						});
					}
					if (req.method === "POST") {
						const bodyOpt = yield* Effect.tryPromise({
							try: () => req.text(),
							catch: () => new Error("bad_body"),
						}).pipe(Effect.option);
						if (bodyOpt._tag === "None") {
							return new Response("Invalid request body", { status: 400 });
						}
						const bodyText = bodyOpt.value;
						if (Buffer.byteLength(bodyText, "utf8") > ARTIFACT_STATE_CAP_BYTES) {
							return new Response("Payload Too Large", { status: 413 });
						}
						let parsedBody: unknown;
						try {
							parsedBody = JSON.parse(bodyText);
						} catch {
							return new Response("Invalid JSON body", { status: 400 });
						}
						if (
							typeof parsedBody !== "object" ||
							parsedBody === null ||
							Array.isArray(parsedBody)
						) {
							return new Response("State body must be a JSON object", { status: 400 });
						}
						const clean: Record<string, string> = {};
						for (const [k, v] of Object.entries(parsedBody)) {
							if (typeof v === "string") clean[k] = v;
						}
						const writeExit = yield* storage.setState(scope, clean).pipe(Effect.exit);
						if (writeExit._tag === "Failure") {
							const errText = String(writeExit.cause);
							const isQuota =
								errText.includes("413") || errText.includes("Quota") || errText.includes("65536");
							return new Response(isQuota ? "Payload Too Large" : "Storage Error", {
								status: isQuota ? 413 : 500,
							});
						}
						return new Response(JSON.stringify({ ok: true, bytes: writeExit.value.bytes }), {
							status: 200,
							headers: {
								"Content-Type": "application/json; charset=utf-8",
								"Cache-Control": "no-store",
							},
						});
					}
					return new Response("Method Not Allowed", { status: 405 });
				}

				if (parsed.pathname === ARTIFACT_INDEX_PATH || parsed.pathname === "/") {
					if (req.method !== "GET") {
						return new Response("Method Not Allowed", { status: 405 });
					}
					// invariant(W3-M1/ArtifactProtocol): consume raw HTML bytes one-shot without rewriting a single byte.
					const html = session.htmlBytes;
					session.htmlBytes = null;
					if (html === null) {
						return new Response("Artifact HTML already consumed (one-shot).", {
							status: 410,
							headers: strictResponseHeaders(csp, "text/plain; charset=utf-8"),
						});
					}
					return new Response(html.slice().buffer, {
						status: 200,
						headers: {
							...strictResponseHeaders(csp, "text/html; charset=utf-8"),
							"X-Hudson-Content-Sha256": session.sha256,
						},
					});
				}

				if (parsed.pathname.startsWith("/__doc__/")) {
					if (!session.allowImages || !session.readAsset) {
						return new Response("Forbidden", { status: 403 });
					}
					const rawRelPath = parsed.pathname.slice("/__doc__/".length);
					if (
						!rawRelPath ||
						rawRelPath.includes("\0") ||
						rawRelPath.includes("\\") ||
						/(?:%00|%2f|%5c)/iu.test(rawRelPath)
					) {
						return new Response("Forbidden", {
							status: 403,
							headers: strictResponseHeaders(csp, "text/plain; charset=utf-8"),
						});
					}
					let assetPath: string;
					try {
						assetPath = decodeURIComponent(rawRelPath);
						if (assetPath.includes("%")) {
							const twice = decodeURIComponent(assetPath);
							if (twice !== assetPath) {
								return new Response("Forbidden", {
									status: 403,
									headers: strictResponseHeaders(csp, "text/plain; charset=utf-8"),
								});
							}
						}
					} catch {
						return new Response("Bad Request", {
							status: 400,
							headers: strictResponseHeaders(csp, "text/plain; charset=utf-8"),
						});
					}
					const normalizedSegments = assetPath.split("/");
					if (
						!assetPath ||
						assetPath.includes("\0") ||
						assetPath.includes("\\") ||
						assetPath.startsWith("/") ||
						normalizedSegments.some((seg) => seg.length === 0 || seg === "." || seg === "..")
					) {
						return new Response("Forbidden", {
							status: 403,
							headers: strictResponseHeaders(csp, "text/plain; charset=utf-8"),
						});
					}
					const asset = yield* Effect.tryPromise({
						try: () => session.readAsset?.(assetPath) ?? Promise.resolve(null),
						catch: () => null,
					}).pipe(Effect.catch(() => Effect.succeed(null)));
					if (!asset || !ALLOWED_SESSION_IMAGE_MIMES.has(asset.mimeType)) {
						return new Response("Not Found", { status: 404 });
					}
					return new Response(asset.bytes.slice().buffer, {
						status: 200,
						headers: strictResponseHeaders(csp, asset.mimeType),
					});
				}

				return new Response("Not Found", { status: 404 });
			});

		const registerPdfDocument: ArtifactProtocolService["registerPdfDocument"] = (input) =>
			Effect.gen(function* () {
				if (input.bytes.byteLength > PDF_CACHE_MAX_BYTES) {
					return yield* new ArtifactProtocolError({
						code: "quota_exceeded",
						message: `PDF document exceeds ${PDF_CACHE_MAX_BYTES} byte cache limit.`,
					});
				}
				const copy = input.bytes.slice();
				yield* Ref.update(pdfCacheRef, (current) => {
					const next = new Map(current);
					evictPdfIfNeeded(next, copy.byteLength);
					next.set(input.sessionId.toLowerCase(), {
						sessionId: input.sessionId.toLowerCase(),
						revision: input.revision,
						totalBytes: copy.byteLength,
						bytes: copy,
						served: false,
					});
					return next;
				});
			});

		const readPdfSlice: ArtifactProtocolService["readPdfSlice"] = (req) =>
			Effect.gen(function* () {
				const cache = yield* Ref.get(pdfCacheRef);
				const doc = cache.get(req.sessionId.toLowerCase());
				if (!doc) {
					return yield* new ArtifactProtocolError({
						code: "expired",
						message: `PDF session ${req.sessionId} not found.`,
					});
				}
				if (doc.revision !== req.expectedRevision) {
					return yield* new ArtifactProtocolError({
						code: "invalid_slice",
						message: `PDF revision mismatch: expected ${req.expectedRevision}, got ${doc.revision}.`,
					});
				}
				if (req.expectedTotalBytes !== undefined && req.expectedTotalBytes !== doc.totalBytes) {
					return yield* new ArtifactProtocolError({
						code: "invalid_slice",
						message: `PDF totalBytes mismatch: expected ${req.expectedTotalBytes}, got ${doc.totalBytes}.`,
					});
				}
				if (
					!Number.isSafeInteger(req.offset) ||
					!Number.isSafeInteger(req.length) ||
					req.offset < 0 ||
					req.length <= 0 ||
					req.offset > doc.totalBytes
				) {
					return yield* new ArtifactProtocolError({
						code: "invalid_slice",
						message: `Invalid PDF slice offset=${req.offset}, length=${req.length}.`,
					});
				}
				const end = Math.min(doc.totalBytes, req.offset + req.length);
				doc.served = true;
				return {
					bytes: doc.bytes.subarray(req.offset, end),
					offset: req.offset,
					totalBytes: doc.totalBytes,
					revision: doc.revision,
					eof: end >= doc.totalBytes,
				};
			});

		const disposeSession: ArtifactProtocolService["disposeSession"] = (sessionId) =>
			Effect.gen(function* () {
				const normalized = sessionId.toLowerCase();
				const removed = yield* Ref.modify(sessionsRef, (current) => {
					if (!current.has(normalized)) return [false, current] as const;
					const next = new Map(current);
					next.delete(normalized);
					return [true, next] as const;
				});
				yield* Ref.update(pdfCacheRef, (current) => {
					if (!current.has(normalized)) return current;
					const next = new Map(current);
					next.delete(normalized);
					return next;
				});
				return removed;
			});

		const disposeThreadSessions: ArtifactProtocolService["disposeThreadSessions"] = (threadId) =>
			// invariant(W3-M1/LockOrder): detach live PagePreviews sessions before deleting rows from PageStorage.
			Effect.gen(function* () {
				const detachedIds = yield* Ref.modify(sessionsRef, (current) => {
					const removedIds: string[] = [];
					const next = new Map<string, LiveArtifactSession>();
					for (const [id, sess] of current) {
						if (sess.threadId === threadId) removedIds.push(id);
						else next.set(id, sess);
					}
					return [removedIds, next] as const;
				});
				if (detachedIds.length > 0) {
					yield* Ref.update(pdfCacheRef, (current) => {
						const next = new Map(current);
						for (const id of detachedIds) next.delete(id);
						return next;
					});
				}
				yield* storage.deleteByThread(threadId).pipe(Effect.ignore);
				return detachedIds.length;
			});

		return {
			registerSession,
			getSessionSha256: (sessionId) =>
				Ref.get(sessionsRef).pipe(Effect.map((m) => m.get(sessionId.toLowerCase())?.sha256)),
			serveRequest,
			registerPdfDocument,
			readPdfSlice,
			disposeSession,
			disposeThreadSessions,
			activeSessionCount: () => Ref.get(sessionsRef).pipe(Effect.map((m) => m.size)),
		};
	});
}
