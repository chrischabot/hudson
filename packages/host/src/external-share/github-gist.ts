import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type { ExternalShareAudience, ExternalShareFileInput } from "./preflight.ts";

class GithubGistError extends Data.TaggedError("GithubGistError")<{
	readonly status: number;
	readonly code: "unauthorized" | "rate_limited" | "not_found" | "rejected" | "network";
	readonly message: string;
}> {}

interface GithubGistPublishRequest {
	readonly token: string;
	readonly description: string;
	readonly audience: ExternalShareAudience;
	readonly files: readonly ExternalShareFileInput[];
	readonly apiBaseUrl?: string | undefined;
	readonly fetchFn?: typeof fetch | undefined;
}

interface GithubGistPublishResponse {
	readonly externalId: string;
	readonly externalUrl: string;
}

interface GithubGistRevokeRequest {
	readonly token: string;
	readonly externalId: string;
	readonly apiBaseUrl?: string | undefined;
	readonly fetchFn?: typeof fetch | undefined;
}

function classifyHttpError(status: number, bodyText: string): GithubGistError {
	if (status === 401) {
		return new GithubGistError({
			status,
			code: "unauthorized",
			message: "GitHub Gist token was rejected (401).",
		});
	}
	if (status === 403 || status === 429) {
		return new GithubGistError({
			status,
			code: "rate_limited",
			message: `GitHub Gist rate limited or forbidden (${status}).`,
		});
	}
	if (status === 404) {
		return new GithubGistError({
			status,
			code: "not_found",
			message: "GitHub Gist was not found (404).",
		});
	}
	return new GithubGistError({
		status,
		code: "rejected",
		message: `GitHub Gist rejected request (${status}): ${bodyText.slice(0, 200)}`,
	});
}

export function publishToGithubGist(
	req: GithubGistPublishRequest,
): Effect.Effect<GithubGistPublishResponse, GithubGistError> {
	const fetchImpl = req.fetchFn ?? globalThis.fetch;
	const base = (req.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/u, "");
	const filesMap: Record<string, { readonly content: string }> = {};
	for (const file of req.files) {
		filesMap[file.name] = { content: file.content };
	}

	return Effect.tryPromise({
		try: async () => {
			const res = await fetchImpl(`${base}/gists`, {
				method: "POST",
				redirect: "manual",
				headers: {
					Accept: "application/vnd.github+json",
					Authorization: `Bearer ${req.token}`,
					"Content-Type": "application/json",
					"X-GitHub-Api-Version": "2022-11-28",
				},
				body: JSON.stringify({
					description: req.description,
					public: req.audience === "public",
					files: filesMap,
				}),
			});
			if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
				throw classifyHttpError(res.status || 302, "Unexpected redirect from GitHub Gist API.");
			}
			if (!res.ok) {
				const text = await res.text().catch(() => "");
				throw classifyHttpError(res.status, text);
			}
			const parsed = (await res.json()) as { readonly id?: unknown; readonly html_url?: unknown };
			if (typeof parsed.id !== "string" || typeof parsed.html_url !== "string") {
				throw new GithubGistError({
					status: res.status,
					code: "rejected",
					message: "GitHub Gist API returned malformed response payload.",
				});
			}
			return { externalId: parsed.id, externalUrl: parsed.html_url };
		},
		catch: (error) =>
			error instanceof GithubGistError
				? error
				: new GithubGistError({
						status: 0,
						code: "network",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}

export function revokeGithubGist(
	req: GithubGistRevokeRequest,
): Effect.Effect<void, GithubGistError> {
	const fetchImpl = req.fetchFn ?? globalThis.fetch;
	const base = (req.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/u, "");

	return Effect.tryPromise({
		try: async () => {
			const res = await fetchImpl(`${base}/gists/${encodeURIComponent(req.externalId)}`, {
				method: "DELETE",
				redirect: "manual",
				headers: {
					Accept: "application/vnd.github+json",
					Authorization: `Bearer ${req.token}`,
					"X-GitHub-Api-Version": "2022-11-28",
				},
			});
			if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
				throw classifyHttpError(res.status || 302, "Unexpected redirect from GitHub Gist API.");
			}
			if (res.status === 204 || res.status === 404 || res.ok) return;
			const text = await res.text().catch(() => "");
			throw classifyHttpError(res.status, text);
		},
		catch: (error) =>
			error instanceof GithubGistError
				? error
				: new GithubGistError({
						status: 0,
						code: "network",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}
