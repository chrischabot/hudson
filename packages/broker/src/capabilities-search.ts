import type { BpCallOutcome, BpWebSearchParams } from "@hudson/protocol/bp";
import { createRedactor } from "@hudson/telemetry/redact";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import type { DnsResolverFn } from "./capabilities.ts";
import { WebTransportError } from "./errors.ts";
import type { SecretProviderService } from "./secrets.ts";

const STANDALONE_SEARCH_DAILY_LIMIT = 10_000;
const STANDALONE_SEARCH_THREAD_DAILY_LIMIT = 50;
const STANDALONE_SEARCH_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const STANDALONE_SEARCH_DEFAULT_ENDPOINT = "https://google.serper.dev/search";

const CLIP_TITLE_CHARS = 300;
const CLIP_URL_CHARS = 2_048;
const CLIP_SNIPPET_CHARS = 600;
const CLIP_ANSWER_BOX_CHARS = 1_000;

const SENSITIVE_KEY_RE = /(?:api[-_]?key|token|secret|password|authorization|credential)/iu;

export interface StandaloneSearchOptions {
	readonly apiKey?: string | Redacted.Redacted<string>;
	readonly apiKeySecretRef?: string;
	readonly endpointUrl?: string;
	readonly allowLocalWeb?: boolean;
	readonly resolveDns?: DnsResolverFn;
	readonly validateTarget?: (
		rawUrl: string,
		options: { readonly allowLocal?: boolean; readonly resolveDns?: DnsResolverFn },
	) => Effect.Effect<
		{
			readonly url: URL;
			readonly pinnedAddress?: string;
			readonly alternatives?: readonly string[];
		},
		WebTransportError
	>;
	readonly pinnedFetch?: (
		target: { readonly url: URL; readonly pinnedAddress?: string },
		init?: RequestInit & { readonly redirect?: "manual" | "error"; readonly decompress?: false },
	) => Promise<Response>;
	readonly readBoundedText?: (res: Response, maxBytes: number) => Promise<string>;
}

function localDayKey(nowMs: number): string {
	const d = new Date(nowMs);
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}

function clipText(value: string, maxChars: number): string {
	return value.length <= maxChars ? value : value.slice(0, maxChars);
}

function safeSearchUrl(raw: string): string | undefined {
	const parsed = URL.parse(raw);
	if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return undefined;
	if (parsed.username || parsed.password) return undefined;
	return clipText(raw, CLIP_URL_CHARS);
}

function redactPayloadRecursive(
	node: unknown,
	apiKey: string,
	redactText: (s: string) => string,
	depth = 0,
): unknown {
	if (depth > 24 || node === null || node === undefined) return node;
	if (typeof node === "string") {
		let cleaned = redactText(node);
		if (apiKey.length >= 4) {
			cleaned = cleaned.replaceAll(apiKey, "[REDACTED]");
		}
		return cleaned;
	}
	if (typeof node !== "object") return node;
	if (Array.isArray(node)) {
		return node.map((item) => redactPayloadRecursive(item, apiKey, redactText, depth + 1));
	}
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
		if (SENSITIVE_KEY_RE.test(k)) {
			out[k] = "[REDACTED]";
		} else {
			out[k] = redactPayloadRecursive(v, apiKey, redactText, depth + 1);
		}
	}
	return out;
}

function makeStandaloneSearchHandler(options: {
	readonly secrets: SecretProviderService;
	readonly search: StandaloneSearchOptions | undefined;
	readonly defaultAllowLocal?: boolean;
	readonly defaultResolveDns?: DnsResolverFn;
	readonly defaultValidateTarget: NonNullable<StandaloneSearchOptions["validateTarget"]>;
	readonly defaultPinnedFetch: NonNullable<StandaloneSearchOptions["pinnedFetch"]>;
	readonly defaultReadBoundedText: NonNullable<StandaloneSearchOptions["readBoundedText"]>;
}): (params: typeof BpWebSearchParams.Type) => Effect.Effect<BpCallOutcome> {
	let quotaDay = "";
	let dailyCount = 0;
	const threadCounts = new Map<string, number>();

	const failed = (
		message: string,
		errorClass: "unavailable" | "denied" | "invalid_arguments" | "limit" = "unavailable",
	): BpCallOutcome => ({ state: "failed", errorClass, message });

	return (params): Effect.Effect<BpCallOutcome> =>
		Effect.gen(function* () {
			if (!params.query.trim() || params.maxResults < 1 || params.maxResults > 10) {
				return failed("Supply a query and request between 1 and 10 results.", "invalid_arguments");
			}
			const cfg = options.search;
			if (!cfg) {
				return failed("No web search provider is configured");
			}
			let apiKey =
				cfg.apiKey === undefined
					? undefined
					: typeof cfg.apiKey === "string"
						? cfg.apiKey
						: Redacted.value(cfg.apiKey);
			if (!apiKey && cfg.apiKeySecretRef) {
				const resolved = yield* options.secrets
					.withResolvedSecret({ handle: cfg.apiKeySecretRef, purpose: "command" }, (secret) =>
						Effect.succeed(new TextDecoder().decode(Redacted.value(secret))),
					)
					.pipe(Effect.option);
				if (resolved._tag === "Some") {
					apiKey = resolved.value;
				}
			}
			if (!apiKey || apiKey.trim() === "") {
				return failed("No standalone search API key is configured");
			}

			const nowMs = yield* Clock.currentTimeMillis;
			const today = localDayKey(nowMs);
			if (today !== quotaDay) {
				quotaDay = today;
				dailyCount = 0;
				threadCounts.clear();
			}
			if (dailyCount >= STANDALONE_SEARCH_DAILY_LIMIT) {
				return failed("Standalone search daily quota exceeded", "limit");
			}
			const threadUsed = threadCounts.get(params.threadId) ?? 0;
			if (threadUsed >= STANDALONE_SEARCH_THREAD_DAILY_LIMIT) {
				return failed("Standalone search per-thread daily quota exceeded", "limit");
			}

			const endpointUrl = cfg.endpointUrl ?? STANDALONE_SEARCH_DEFAULT_ENDPOINT;
			const validateTarget = cfg.validateTarget ?? options.defaultValidateTarget;
			const allowLocal = cfg.allowLocalWeb ?? options.defaultAllowLocal;
			const resolveDns = cfg.resolveDns ?? options.defaultResolveDns;
			const targetExit = yield* validateTarget(endpointUrl, {
				...(allowLocal !== undefined ? { allowLocal } : {}),
				...(resolveDns !== undefined ? { resolveDns } : {}),
			}).pipe(Effect.result);
			if (targetExit._tag === "Failure") {
				const err = targetExit.failure;
				return failed(
					err.message,
					err.code === "local_blocked" || err.code === "reserved_address"
						? "denied"
						: err.code === "invalid_url"
							? "invalid_arguments"
							: "unavailable",
				);
			}

			dailyCount++;
			threadCounts.set(params.threadId, threadUsed + 1);

			const pinnedFetch = cfg.pinnedFetch ?? options.defaultPinnedFetch;
			const readBoundedText = cfg.readBoundedText ?? options.defaultReadBoundedText;
			const responseText = yield* Effect.tryPromise({
				try: async () => {
					const target = targetExit.success;
					const res = await pinnedFetch(
						{
							url: target.url,
							...(target.pinnedAddress ? { pinnedAddress: target.pinnedAddress } : {}),
						},
						{
							method: "POST",
							headers: {
								"Content-Type": "application/json",
								"X-API-KEY": apiKey,
							},
							body: JSON.stringify({ q: params.query, num: params.maxResults }),
							redirect: "error",
							signal: AbortSignal.timeout(15_000),
						},
					);
					if (res.status < 200 || res.status >= 300) {
						await res.body?.cancel().catch(() => undefined);
						throw new WebTransportError({
							code: "http_error",
							status: res.status,
							message: `Search provider returned HTTP ${res.status}`,
						});
					}
					return await readBoundedText(res, STANDALONE_SEARCH_MAX_RESPONSE_BYTES);
				},
				catch: (error) =>
					error instanceof WebTransportError
						? error
						: new WebTransportError({
								code: "http_error",
								message: error instanceof Error ? error.message : String(error),
							}),
			}).pipe(Effect.result);

			if (responseText._tag === "Failure") {
				const err = responseText.failure;
				return failed(
					err.message,
					err.code === "redirect_blocked" ? "denied" : err.status === 429 ? "limit" : "unavailable",
				);
			}

			let rawJson: unknown;
			try {
				rawJson = JSON.parse(responseText.success);
			} catch {
				return failed("Search provider returned invalid JSON");
			}

			const redactor = createRedactor();
			const redacted = redactPayloadRecursive(rawJson, apiKey, (s) => redactor.diagnostic(s));
			const obj =
				typeof redacted === "object" && redacted !== null
					? (redacted as Record<string, unknown>)
					: {};

			const organicRaw = Array.isArray(obj.organic)
				? obj.organic
				: Array.isArray(obj.results)
					? obj.results
					: [];
			const rows: Array<{
				readonly title: string;
				readonly url: string;
				readonly snippet: string;
			}> = [];
			for (const entry of organicRaw) {
				if (typeof entry !== "object" || entry === null) continue;
				const rec = entry as Record<string, unknown>;
				const rawUrl =
					typeof rec.link === "string"
						? rec.link
						: typeof rec.url === "string"
							? rec.url
							: undefined;
				const safeUrl = rawUrl ? safeSearchUrl(rawUrl) : undefined;
				if (!safeUrl) continue;
				const title =
					typeof rec.title === "string" ? clipText(rec.title, CLIP_TITLE_CHARS) : safeUrl;
				const snippet =
					typeof rec.snippet === "string" ? clipText(rec.snippet, CLIP_SNIPPET_CHARS) : "";
				rows.push({ title, url: safeUrl, snippet });
				if (rows.length >= params.maxResults) break;
			}

			let answerBox: string | undefined;
			if (typeof obj.answerBox === "object" && obj.answerBox !== null) {
				const ab = obj.answerBox as Record<string, unknown>;
				const text = [ab.answer, ab.snippet, ab.title]
					.filter((v): v is string => typeof v === "string" && v.trim() !== "")
					.join(" — ");
				if (text) answerBox = clipText(text, CLIP_ANSWER_BOX_CHARS);
			}

			const structured = {
				query: params.query,
				results: rows,
				...(answerBox !== undefined ? { answerBox } : {}),
			};
			return {
				state: "completed" as const,
				content: [{ type: "text" as const, text: JSON.stringify(structured) }],
				structured: structured as never,
				isError: false,
				untrusted: true,
			};
		});
}

export function makeWebSearchDispatcher(options: {
	readonly secrets: SecretProviderService;
	readonly search: StandaloneSearchOptions | undefined;
	readonly defaultAllowLocal?: boolean;
	readonly defaultResolveDns?: DnsResolverFn;
	readonly defaultValidateTarget: NonNullable<StandaloneSearchOptions["validateTarget"]>;
	readonly defaultPinnedFetch: NonNullable<StandaloneSearchOptions["pinnedFetch"]>;
	readonly defaultReadBoundedText: NonNullable<StandaloneSearchOptions["readBoundedText"]>;
	readonly searchProvider?: (
		query: string,
		maxResults: number,
	) => Effect.Effect<
		readonly { readonly title: string; readonly url: string; readonly snippet: string }[]
	>;
	readonly searchFallback?: (params: typeof BpWebSearchParams.Type) => Effect.Effect<BpCallOutcome>;
}): (params: typeof BpWebSearchParams.Type) => Effect.Effect<BpCallOutcome> {
	const standaloneHandler = makeStandaloneSearchHandler(options);
	const hasStandaloneConfig = options.search !== undefined;
	return (params) =>
		Effect.gen(function* () {
			if (options.searchProvider) {
				const rows = yield* options.searchProvider(params.query, params.maxResults);
				return {
					state: "completed" as const,
					content: [{ type: "text" as const, text: JSON.stringify(rows) }],
					structured: { query: params.query, results: rows } as never,
					isError: false,
					untrusted: true,
				};
			}
			if (options.searchFallback) {
				const fallbackResult = yield* options.searchFallback(params);
				if (
					!hasStandaloneConfig ||
					fallbackResult.state !== "failed" ||
					fallbackResult.errorClass !== "unavailable"
				) {
					return fallbackResult;
				}
			}
			return yield* standaloneHandler(params);
		});
}
