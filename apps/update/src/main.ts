import { parseReleaseVersion } from "@hudson/protocol/version";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { updateCheckEffect } from "./check.ts";
import { DesktopFeeds, type DesktopFeedsPort, desktopFeed, desktopRoute } from "./desktop.ts";
import { hostFeed } from "./host-feed.ts";

export interface ReleaseObject {
	readonly httpEtag: string;
	readonly size: number;
}

export interface ReleaseObjectBody extends ReleaseObject {
	readonly body: ReadableStream<Uint8Array>;
}

export interface ReleaseBucketPort {
	get(
		key: string,
		options?: { readonly range: { readonly offset: number; readonly length: number } },
	): Promise<ReleaseObjectBody | null>;
	head(key: string): Promise<ReleaseObject | null>;
}

class ReleaseBucket extends Context.Service<ReleaseBucket, ReleaseBucketPort>()(
	"@hudson/update/ReleaseBucket",
) {}

interface UpdateWorkerEnv {
	readonly RELEASES: ReleaseBucketPort;
	readonly DESKTOP_FEEDS: DesktopFeedsPort;
}

const channelFile = /^\/channels\/([a-z0-9][a-z0-9-]{0,62})\/feed\.json(\.sig)?$/u;
const releaseFile =
	/^releases\/[0-9]+\.[0-9]+\.[0-9]+(?:-[\w.-]+)?(?:\+[\w.-]+)?\/(?:[A-Za-z0-9_-](?:[A-Za-z0-9_.-]|%[\dA-Fa-f]{2})*\/)*[A-Za-z0-9_-](?:[A-Za-z0-9_.-]|%[\dA-Fa-f]{2})*$/u;

function releaseKey(path: string): string | undefined {
	try {
		const parts = path.slice(1).split("/").map(decodeURIComponent);
		if (
			parts.some(
				(part) =>
					part.length === 0 ||
					part === "." ||
					part === ".." ||
					part.includes("/") ||
					part.includes("\\"),
			)
		) {
			return undefined;
		}
		if (parts[0] !== "releases" || !parts[1] || !parseReleaseVersion(parts[1])) {
			return undefined;
		}
		const key = parts.join("/");
		return releaseFile.test(key) ? key : undefined;
	} catch (error) {
		if (!(error instanceof URIError)) throw error;
		return undefined;
	}
}

function byteRange(
	first: string,
	last: string,
	size: number,
): { readonly offset: number; readonly length: number } | undefined {
	if (!size || (!first && !last)) return undefined;
	const start = first ? Number(first) : Math.max(0, size - Number(last));
	const end = first && last ? Math.min(Number(last), size - 1) : size - 1;
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) {
		return undefined;
	}
	return { offset: start, length: end - start + 1 };
}

function responseHeaders(key: string, object: ReleaseObject, mutable: boolean): Headers {
	return new Headers({
		"Content-Type": key.endsWith(".json")
			? "application/json"
			: key.endsWith(".md")
				? "text/markdown; charset=utf-8"
				: "application/octet-stream",
		"Cache-Control": mutable ? "no-cache" : "public, max-age=31536000, immutable",
		"Content-Length": String(object.size),
		"Accept-Ranges": "bytes",
		ETag: object.httpEtag,
	});
}

export function handleUpdateRequest(
	request: Request,
): Effect.Effect<Response, unknown, ReleaseBucket | DesktopFeeds> {
	return Effect.gen(function* () {
		if (request.method !== "GET" && request.method !== "HEAD") {
			return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
		}
		const { pathname } = new URL(request.url);
		const desktop = desktopRoute(pathname);
		if (desktop) {
			return yield* desktopFeed(request, desktop);
		}
		const releases = yield* ReleaseBucket;
		const route = channelFile.exec(pathname);
		const mutable =
			Boolean(route) || pathname === "/advisories.json" || pathname === "/advisories.json.sig";
		if (route?.[1]) {
			const channel = route[1];
			const isSignature = Boolean(route[2]);
			if (
				!isSignature &&
				["x-hudson-version", "x-hudson-arch", "x-hudson-os"].some((name) =>
					request.headers.has(name),
				)
			) {
				const check = yield* updateCheckEffect(
					request,
					request.headers.get("x-hudson-os"),
					channel,
				);
				if (Option.isNone(check)) {
					return new Response(null, { status: 400 });
				}
			}
			const envelope = yield* Effect.tryPromise(() =>
				releases.get(`channels/${channel}/signed-feed.json`),
			);
			// invariant(05-effect-ui-client-and-multi-frontend.md): an existing signed-feed.json is authoritative and must return 503 if corrupt rather than falling back to unsigned or stale detached files.
			if (envelope) {
				return yield* hostFeed(request, envelope.body, channel, isSignature, envelope.httpEtag);
			}
		}
		const key = mutable ? pathname.slice(1) : releaseKey(pathname);
		if (!key) {
			return new Response(null, { status: 404 });
		}
		const range = mutable ? null : /^bytes=(\d*)-(\d*)$/u.exec(request.headers.get("Range") ?? "");
		if (request.method === "HEAD" || range) {
			const head = yield* Effect.tryPromise(() => releases.head(key));
			if (!head) {
				return new Response(null, { status: 404 });
			}
			const headers = responseHeaders(key, head, mutable);
			if (request.method === "HEAD") {
				return new Response(null, { headers });
			}
			const ifRange = request.headers.get("If-Range");
			const ifRangeMatches = !ifRange || (!ifRange.startsWith("W/") && ifRange === head.httpEtag);
			if (range && ifRangeMatches) {
				const read = byteRange(range[1] ?? "", range[2] ?? "", head.size);
				if (!read) {
					return new Response(null, {
						status: 416,
						headers: { "Content-Range": `bytes */${head.size}` },
					});
				}
				const object = yield* Effect.tryPromise(() => releases.get(key, { range: read }));
				if (!object) {
					return new Response(null, { status: 404 });
				}
				headers.set(
					"Content-Range",
					`bytes ${read.offset}-${read.offset + read.length - 1}/${head.size}`,
				);
				headers.set("Content-Length", String(read.length));
				return new Response(object.body, { status: 206, headers });
			}
		}
		const object = yield* Effect.tryPromise(() => releases.get(key));
		return object
			? new Response(object.body, { headers: responseHeaders(key, object, mutable) })
			: new Response(null, { status: 404 });
	});
}

export function makeUpdateEnvLayer(
	env: UpdateWorkerEnv,
): Layer.Layer<ReleaseBucket | DesktopFeeds> {
	return Layer.mergeAll(
		Layer.succeed(ReleaseBucket, env.RELEASES),
		Layer.succeed(DesktopFeeds, env.DESKTOP_FEEDS),
	);
}

const worker = {
	fetch(request: Request, env: UpdateWorkerEnv): Promise<Response> {
		return Effect.runPromise(
			handleUpdateRequest(request).pipe(Effect.provide(makeUpdateEnvLayer(env))),
			{ signal: request.signal },
		);
	},
};

export default worker;
