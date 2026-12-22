import { lookup } from "node:dns/promises";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import {
	type ExternalShareAudience,
	type ExternalShareFileInput,
	isLoopbackHost,
	isPrivateOrMetadataHost,
} from "./preflight.ts";

class ByoHttpError extends Data.TaggedError("ByoHttpError")<{
	readonly status: number;
	readonly code: "unauthorized" | "not_found" | "rejected" | "network";
	readonly message: string;
}> {}

interface ByoHttpPublishRequest {
	readonly shareId: string;
	readonly endpointUrl: string;
	readonly bearerToken?: string | undefined;
	readonly headers?: Readonly<Record<string, string>> | undefined;
	readonly title: string;
	readonly audience: ExternalShareAudience;
	readonly payloadSha256: string;
	readonly files: readonly ExternalShareFileInput[];
	readonly allowInsecureLocalhost?: boolean | undefined;
	readonly fetchFn?: typeof fetch | undefined;
}

interface ByoHttpPublishResponse {
	readonly externalId: string;
	readonly externalUrl: string;
	readonly revokeUrl?: string | undefined;
}

interface ByoHttpRevokeRequest {
	readonly endpointUrl: string;
	readonly externalId: string;
	readonly revokeUrl?: string | undefined;
	readonly bearerToken?: string | undefined;
	readonly headers?: Readonly<Record<string, string>> | undefined;
	readonly allowInsecureLocalhost?: boolean | undefined;
	readonly fetchFn?: typeof fetch | undefined;
}

async function assertSafeResolvedTarget(
	urlString: string,
	allowInsecureLocalhost?: boolean,
): Promise<void> {
	const parsed = new URL(urlString);
	const host = parsed.hostname;
	if (isPrivateOrMetadataHost(host)) {
		throw new ByoHttpError({
			status: 0,
			code: "rejected",
			message: `Refusing BYO HTTP request to private or metadata host "${host}".`,
		});
	}
	if (isLoopbackHost(host)) {
		if (!allowInsecureLocalhost) {
			throw new ByoHttpError({
				status: 0,
				code: "rejected",
				message: `Refusing BYO HTTP request to loopback host "${host}".`,
			});
		}
		return;
	}
	const records = await lookup(host, { all: true }).catch(() => []);
	for (const rec of records) {
		if (
			isPrivateOrMetadataHost(rec.address) ||
			(isLoopbackHost(rec.address) && !allowInsecureLocalhost)
		) {
			throw new ByoHttpError({
				status: 0,
				code: "rejected",
				message: `Refusing BYO HTTP request: DNS resolved "${host}" to private/loopback IP "${rec.address}".`,
			});
		}
	}
}

function rejectRedirectResponse(res: Response): void {
	if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
		throw new ByoHttpError({
			status: res.status || 302,
			code: "rejected",
			message: `BYO HTTP endpoint attempted disallowed redirect (${res.status || "opaque"}).`,
		});
	}
}

function classifyByoError(status: number, detail: string): ByoHttpError {
	if (status === 401 || status === 403) {
		return new ByoHttpError({
			status,
			code: "unauthorized",
			message: `BYO HTTP endpoint unauthorized (${status}).`,
		});
	}
	if (status === 404) {
		return new ByoHttpError({
			status,
			code: "not_found",
			message: "BYO HTTP share resource not found (404).",
		});
	}
	return new ByoHttpError({
		status,
		code: "rejected",
		message: `BYO HTTP endpoint returned ${status}: ${detail.slice(0, 200)}`,
	});
}

export function publishToByoHttp(
	req: ByoHttpPublishRequest,
): Effect.Effect<ByoHttpPublishResponse, ByoHttpError> {
	const fetchImpl = req.fetchFn ?? globalThis.fetch;
	return Effect.tryPromise({
		try: async () => {
			await assertSafeResolvedTarget(req.endpointUrl, req.allowInsecureLocalhost);
			const res = await fetchImpl(req.endpointUrl, {
				method: "POST",
				redirect: "manual",
				headers: {
					"Content-Type": "application/json",
					"Idempotency-Key": req.shareId,
					"X-Hudson-Payload-Sha256": req.payloadSha256,
					...(req.bearerToken ? { Authorization: `Bearer ${req.bearerToken}` } : {}),
					...(req.headers ?? {}),
				},
				body: JSON.stringify({
					shareId: req.shareId,
					title: req.title,
					audience: req.audience,
					payloadSha256: req.payloadSha256,
					files: req.files,
				}),
			});
			rejectRedirectResponse(res);
			if (!res.ok) {
				const text = await res.text().catch(() => "");
				throw classifyByoError(res.status, text);
			}
			const parsed = (await res.json()) as {
				readonly id?: unknown;
				readonly externalId?: unknown;
				readonly url?: unknown;
				readonly externalUrl?: unknown;
				readonly revokeUrl?: unknown;
			};
			const externalId =
				typeof parsed.externalId === "string"
					? parsed.externalId
					: typeof parsed.id === "string"
						? parsed.id
						: req.shareId;
			const externalUrl =
				typeof parsed.externalUrl === "string"
					? parsed.externalUrl
					: typeof parsed.url === "string"
						? parsed.url
						: `${req.endpointUrl.replace(/\/+$/u, "")}/${encodeURIComponent(externalId)}`;
			const revokeUrl = typeof parsed.revokeUrl === "string" ? parsed.revokeUrl : undefined;
			return { externalId, externalUrl, ...(revokeUrl ? { revokeUrl } : {}) };
		},
		catch: (error) =>
			error instanceof ByoHttpError
				? error
				: new ByoHttpError({
						status: 0,
						code: "network",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}

export function revokeByoHttp(req: ByoHttpRevokeRequest): Effect.Effect<void, ByoHttpError> {
	const fetchImpl = req.fetchFn ?? globalThis.fetch;
	const targetUrl =
		req.revokeUrl ??
		`${req.endpointUrl.replace(/\/+$/u, "")}/${encodeURIComponent(req.externalId)}`;

	return Effect.tryPromise({
		try: async () => {
			await assertSafeResolvedTarget(targetUrl, req.allowInsecureLocalhost);
			const res = await fetchImpl(targetUrl, {
				method: "DELETE",
				redirect: "manual",
				headers: {
					...(req.bearerToken ? { Authorization: `Bearer ${req.bearerToken}` } : {}),
					...(req.headers ?? {}),
				},
			});
			rejectRedirectResponse(res);
			if (res.status === 204 || res.status === 404 || res.ok) return;
			const text = await res.text().catch(() => "");
			throw classifyByoError(res.status, text);
		},
		catch: (error) =>
			error instanceof ByoHttpError
				? error
				: new ByoHttpError({
						status: 0,
						code: "network",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}
