import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { HistoryMessage, OutboundFileDescriptor } from "../algebra.ts";
import { CarrierFailure } from "../algebra.ts";
import type { ChannelPlatform } from "../profiles.ts";
import { asNum, asObj, asStr } from "./shared.ts";

export type CarrierFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface LocalMacMessagesTransport {
	readonly send: (params: {
		readonly conversation: string;
		readonly cause: string;
		readonly text: string;
		readonly files: readonly OutboundFileDescriptor[];
	}) => Effect.Effect<readonly string[], CarrierFailure>;
	readonly find?: (params: {
		readonly conversation: string;
		readonly text: string;
	}) => Effect.Effect<readonly HistoryMessage[], CarrierFailure>;
	readonly openDM?: (userId: string) => Effect.Effect<string | null, CarrierFailure>;
	readonly history?: (params: {
		readonly conversation: string;
		readonly limit: number;
		readonly cursor?: string;
	}) => Effect.Effect<
		{ readonly messages: readonly HistoryMessage[]; readonly nextCursor?: string },
		CarrierFailure
	>;
}

export interface HttpCarrierAdapterOptions {
	readonly fetch?: CarrierFetch;
	readonly apiBaseUrl?: string;
	readonly ownerAllowList?: () => ReadonlySet<string>;
	readonly localMacTransport?: LocalMacMessagesTransport;
}

export interface ResolvedCarrierMedia {
	readonly url: string;
	readonly headers?: Readonly<Record<string, string>>;
}

export const CARRIER_REQUEST_TIMEOUT_MS = 20_000;
export const CARRIER_UPLOAD_TIMEOUT_MS = 120_000;

export function defaultFetch(): CarrierFetch {
	return (input, init) => globalThis.fetch(input, init);
}

function parseRetryAfterMs(
	response: Response,
	nowMs: number,
	jsonBody?: Record<string, unknown>,
): number {
	const header = response.headers.get("retry-after");
	if (header) {
		const seconds = Number(header);
		if (Number.isFinite(seconds) && seconds >= 0) {
			return Math.ceil(seconds * 1_000);
		}
		const dateMs = Date.parse(header);
		if (Number.isFinite(dateMs)) {
			return Math.max(0, dateMs - nowMs);
		}
	}
	const bodyRetry = asNum(jsonBody?.retry_after) ?? asNum(asObj(jsonBody?.parameters)?.retry_after);
	if (bodyRetry !== undefined && bodyRetry >= 0) {
		return Math.ceil(bodyRetry * 1_000);
	}
	return 30_000;
}

export function carrierHttpRequest(params: {
	readonly platform: ChannelPlatform;
	readonly fetchImpl: CarrierFetch;
	readonly url: string;
	readonly init: RequestInit;
	readonly mutating: boolean;
	readonly causeId?: string;
	readonly allowNonJson?: boolean;
	readonly timeoutMs?: number;
}): Effect.Effect<
	{ readonly status: number; readonly headers: Headers; readonly json: Record<string, unknown> },
	CarrierFailure
> {
	const timeoutMs = params.timeoutMs ?? CARRIER_REQUEST_TIMEOUT_MS;
	return Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
		Effect.tryPromise({
			try: async (signal) => {
				const response = await params.fetchImpl(params.url, {
					...params.init,
					signal: params.init.signal ? AbortSignal.any([signal, params.init.signal]) : signal,
				});
				const text = await response.text();
				let parsed: Record<string, unknown> = {};
				let nonJson = false;
				if (text.trim().length > 0) {
					try {
						const raw: unknown = JSON.parse(text);
						if (raw && typeof raw === "object" && !Array.isArray(raw)) {
							parsed = raw as Record<string, unknown>;
						} else {
							parsed = { data: raw };
						}
					} catch {
						nonJson = true;
						parsed = { rawText: text };
					}
				}
				if (response.status === 429) {
					throw new CarrierFailure({
						code: "throttled",
						message: `${params.platform} HTTP 429 rate limited`,
						platform: params.platform,
						statusCode: 429,
						retryAfterMs: parseRetryAfterMs(response, nowMs, parsed),
						...(params.causeId ? { causeId: params.causeId } : {}),
					});
				}
				if (response.status === 408 || response.status >= 500) {
					throw new CarrierFailure({
						code: "unavailable",
						message: `${params.platform} HTTP ${response.status}`,
						platform: params.platform,
						statusCode: response.status,
						...(params.causeId ? { causeId: params.causeId } : {}),
					});
				}
				if (!response.ok) {
					const detail =
						asStr(parsed.description) ??
						asStr(parsed.message) ??
						asStr(asObj(parsed.error)?.message) ??
						asStr(parsed.error) ??
						`HTTP ${response.status}`;
					throw new CarrierFailure({
						code: "rejected",
						message: `${params.platform} rejected request: ${detail}`,
						platform: params.platform,
						statusCode: response.status,
						...(params.causeId ? { causeId: params.causeId } : {}),
					});
				}
				// invariant(AD-32): HTTP 200 non-JSON proxy/HTML bodies on REST endpoints are ambiguous, never empty success
				if (
					response.status !== 204 &&
					!params.allowNonJson &&
					(nonJson || text.trim().length === 0)
				) {
					throw new CarrierFailure({
						code: params.mutating ? "ambiguous" : "unavailable",
						message: `${params.platform} HTTP ${response.status} returned non-JSON response body`,
						platform: params.platform,
						statusCode: response.status,
						...(params.causeId ? { causeId: params.causeId } : {}),
					});
				}
				return { status: response.status, headers: response.headers, json: parsed };
			},
			catch: (error) =>
				error instanceof CarrierFailure
					? error
					: new CarrierFailure({
							code: params.mutating ? "ambiguous" : "unavailable",
							message:
								error instanceof Error
									? `${params.platform} transport error: ${error.message}`
									: `${params.platform} transport error`,
							platform: params.platform,
							...(params.causeId ? { causeId: params.causeId } : {}),
						}),
		}).pipe(
			// invariant(AD-32): a carrier call that outlives its deadline may still land, so a timed-out mutation is ambiguous and is reconciled, never blindly retried
			Effect.timeoutOrElse({
				duration: timeoutMs,
				orElse: () =>
					Effect.fail(
						new CarrierFailure({
							code: params.mutating ? "ambiguous" : "unavailable",
							message: `${params.platform} request timed out after ${timeoutMs} ms`,
							platform: params.platform,
							...(params.causeId ? { causeId: params.causeId } : {}),
						}),
					),
			}),
		),
	);
}
