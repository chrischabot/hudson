import { makeReviewRelay, serveReviewRelay } from "@hudson/hub/review-relay";
import type { DurableStoragePort } from "@hudson/hub/storage";
import {
	ReviewEnvelope,
	ReviewTake,
	verifyEnvelope,
	verifyTake,
} from "@hudson/protocol/shared-review";
import { jwkThumbprint } from "@hudson/protocol/trust";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { checkRateLimit, type DurableObjectNamespacePort, denyJson } from "./authorization.ts";

export const MAX_PREAUTH_JSON_BYTES = 262_144;
export const MAX_HOOK_BODY_BYTES = 1_048_576;
const MAX_REVIEW_PUT_BYTES = 2_500_000;
const MAX_REVIEW_TAKE_BYTES = 65_536;

export const normalizedSourceIp = (request: Request): string =>
	(request.headers.get("CF-Connecting-IP") ?? "unknown").trim().toLowerCase() || "unknown";

export async function readBoundedStream(
	stream: ReadableStream<Uint8Array>,
	maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const next = await reader.read();
		if (next.done) break;
		total += next.value.byteLength;
		if (total > maxBytes) {
			await reader.cancel();
			return null;
		}
		chunks.push(next.value);
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

async function readBoundedBytes(
	request: Request,
	maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | 413> {
	const header = request.headers.get("content-length");
	if (header !== null) {
		const declared = Number(header.trim());
		if (!Number.isSafeInteger(declared) || declared < 0 || declared > maxBytes) return 413;
	}
	if (!request.body) return new Uint8Array(0);
	const bytes = await readBoundedStream(request.body, maxBytes);
	return bytes ?? 413;
}

export const readBoundedRequest = (
	request: Request,
	maxBytes: number,
	tooLargeCode = "payload_too_large",
): Effect.Effect<Uint8Array<ArrayBuffer>, Response> =>
	Effect.tryPromise({
		try: () => readBoundedBytes(request, maxBytes),
		catch: () => denyJson("invalid_request", 400),
	}).pipe(
		Effect.flatMap((res) =>
			typeof res === "number" ? Effect.fail(denyJson(tooLargeCode, res)) : Effect.succeed(res),
		),
	);

export const readBoundedJsonText = (
	request: Request,
	maxBytes: number,
	tooLargeCode = "payload_too_large",
): Effect.Effect<{ readonly text: string; readonly value: unknown }, Response> =>
	readBoundedRequest(request, maxBytes, tooLargeCode).pipe(
		Effect.flatMap((bytes) =>
			Effect.try({
				try: () => {
					const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
					return { text, value: JSON.parse(text) as unknown };
				},
				catch: () => denyJson("invalid_request", 400),
			}),
		),
	);

export function handleReviewRelayRoute(
	request: Request,
	env: {
		readonly HOOK_LIMIT?: {
			readonly limit: (input: { readonly key: string }) => Promise<{ readonly success: boolean }>;
		};
		readonly REVIEW_RELAY_STORAGE?: DurableStoragePort;
		readonly REVIEW_RELAY?: DurableObjectNamespacePort;
	},
	path: string,
): Effect.Effect<Response> {
	return Effect.gen(function* () {
		if (request.method !== "POST")
			return new Response(null, { status: 405, headers: { Allow: "POST" } });
		const isPut = path === "/v1/reviews/put";
		const parsedBody = yield* Effect.result(
			readBoundedJsonText(request, isPut ? MAX_REVIEW_PUT_BYTES : MAX_REVIEW_TAKE_BYTES),
		);
		if (parsedBody._tag === "Failure") return parsedBody.failure;
		const sourceIp = normalizedSourceIp(request);
		if (isPut) {
			const envOpt = Schema.decodeUnknownOption(ReviewEnvelope)(parsedBody.success.value);
			const keyHash = envOpt._tag === "Some" ? jwkThumbprint(envOpt.value.from) : "invalid";
			if (!(yield* checkRateLimit(env.HOOK_LIMIT, `review:put:${sourceIp}:${keyHash}`)))
				return denyJson("rate_limited", 429);
			if (envOpt._tag === "None" || !verifyEnvelope(envOpt.value))
				return denyJson("invalid_signature", 401);
		} else {
			const takeOpt = Schema.decodeUnknownOption(ReviewTake)(parsedBody.success.value);
			const keyHash = takeOpt._tag === "Some" ? jwkThumbprint(takeOpt.value.key) : "invalid";
			if (!(yield* checkRateLimit(env.HOOK_LIMIT, `review:take:${sourceIp}:${keyHash}`)))
				return denyJson("rate_limited", 429);
			if (takeOpt._tag === "None" || !verifyTake(takeOpt.value))
				return denyJson("invalid_signature", 401);
		}
		const relayReq = () =>
			new Request(request.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: parsedBody.success.text,
			});
		if (env.REVIEW_RELAY_STORAGE) {
			const relay = makeReviewRelay(env.REVIEW_RELAY_STORAGE);
			return yield* Effect.promise(() => serveReviewRelay(relay, relayReq()));
		}
		if (env.REVIEW_RELAY) {
			const ns = env.REVIEW_RELAY;
			return yield* Effect.tryPromise({
				try: () => ns.getByName("global").fetch(relayReq()),
				catch: () => denyJson("review_relay_unavailable", 503),
			}).pipe(Effect.orElseSucceed(() => denyJson("review_relay_unavailable", 503)));
		}
		return denyJson("review_relay_unavailable", 503);
	});
}

export const MOBILE_ENROLLMENT_ORIGIN = "capacitor://localhost";
const MOBILE_ENROLLMENT_ORIGINS = new Set([MOBILE_ENROLLMENT_ORIGIN, "https://localhost"]);

function allowedMethodsForPath(path: string): readonly string[] | undefined {
	if (path === "/v1/version" || path === "/.well-known/jwks.json") return ["GET"];
	if (path === "/v1/pairings" || path.startsWith("/v1/pairings/")) return ["GET", "POST", "DELETE"];
	if (path === "/v1/token" || path === "/v1/hub/ticket" || path === "/v1/cmd") return ["POST"];
	if (/^\/v1\/sealed\/provider(?:%3A|:)[a-z][a-z0-9_-]*$/iu.test(path)) return ["GET", "PUT"];
	const route = /^\/v1\/accounts\/[^/]+\/(.+)$/u.exec(path)?.[1];
	if (route === "push") return ["GET", "POST"];
	if (route === "push/preferences") return ["GET", "PUT"];
	if (route && /^push\/notifications\/[^/]+\/resolve$/u.test(route)) return ["POST"];
	if (route === "log") return ["GET", "POST"];
	if (
		route === "usage" ||
		/^\/v1\/accounts\/acct_[a-z2-7]{26}\/kept\/host_[a-z2-7]{26}$/u.test(path)
	) {
		return ["GET"];
	}
	if (route === "attestations") return ["POST"];
	if (route && /^keys\/[^/]+\/[^/]+$/u.test(route)) return ["GET", "PUT"];
	if (route && /^keepers\/[^/]+\/(?:arm|disarm|status|resume|destroy|create)$/u.test(route)) {
		return ["POST"];
	}
	return undefined;
}

export function withMobileEnrollmentCors(
	request: Request,
	dispatch: () => Effect.Effect<Response>,
): Effect.Effect<Response> {
	const { pathname } = new URL(request.url);
	const methods = allowedMethodsForPath(pathname);
	if (!methods || request.headers.get("upgrade")?.toLowerCase() === "websocket") {
		return dispatch();
	}
	const origin = request.headers.get("origin");
	const allowedOrigin = origin !== null && MOBILE_ENROLLMENT_ORIGINS.has(origin) ? origin : null;
	const applyHeaders = (headers: Headers) => {
		headers.append("Vary", "Origin");
		if (allowedOrigin !== null) {
			headers.set("Access-Control-Allow-Origin", allowedOrigin);
			headers.set("Access-Control-Expose-Headers", "DPoP-Nonce, Retry-After");
		}
	};

	if (allowedOrigin !== null && request.method === "OPTIONS") {
		const requested = request.headers.get("Access-Control-Request-Method");
		const requestedHeaders = (request.headers.get("Access-Control-Request-Headers") ?? "")
			.toLowerCase()
			.split(",")
			.map((value) => value.trim())
			.filter(Boolean);
		const permitted = pathname === "/v1/version" ? [] : ["authorization", "content-type", "dpop"];
		if (pathname.startsWith("/v1/pairings")) permitted.push("pairing-receipt");
		if (pathname.includes("/keepers/")) permitted.push("hudson-signature");
		const headers = new Headers({
			Vary: "Access-Control-Request-Method, Access-Control-Request-Headers",
		});
		applyHeaders(headers);
		if (
			!requested ||
			!methods.includes(requested) ||
			requestedHeaders.some((name) => !permitted.includes(name))
		) {
			return Effect.succeed(new Response(null, { status: 403, headers }));
		}
		headers.set("Access-Control-Allow-Methods", methods.join(", "));
		if (permitted.length > 0) {
			headers.set("Access-Control-Allow-Headers", permitted.join(", "));
		}
		headers.set("Access-Control-Max-Age", "600");
		return Effect.succeed(new Response(null, { status: 204, headers }));
	}

	return dispatch().pipe(
		Effect.map((response) => {
			const headers = new Headers(response.headers);
			applyHeaders(headers);
			return new Response(response.body, {
				status: response.status,
				statusText: response.statusText,
				headers,
			});
		}),
	);
}
