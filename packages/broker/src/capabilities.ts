import { lookup } from "node:dns/promises";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	BpCallOutcome,
	BpGitCredentialParams,
	BpGitCredentialResult,
	BpPrecheckRunParams,
	BpPrecheckRunResult,
	BpTranscribeParams,
	BpTranscribeResult,
	BpWebFetchParams,
	BpWebSearchParams,
	BpWebStructuredParams,
} from "@hudson/protocol/bp";
import { BP1_MAX_ENCODED_BYTES } from "@hudson/protocol/limits";
import { createRedactor, diagnosticText } from "@hudson/telemetry/redact";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { makeWebSearchDispatcher, type StandaloneSearchOptions } from "./capabilities-search.ts";
import { type BrokerFault, brokerPreEffectFault, WebTransportError } from "./errors.ts";

import type { SecretProviderService } from "./secrets.ts";

const WEB_MAX_REDIRECTS = 5;
const WEB_MAX_BODY_BYTES = 2 * 1024 * 1024;
const WEB_FETCH_TIMEOUT_MS = 15_000;
const STT_MAX_AUDIO_BYTES = BP1_MAX_ENCODED_BYTES;
const STT_TIMEOUT_MS = 60_000;
const STT_MAX_RESPONSE_BYTES = 1 * 1024 * 1024;
const textDecoder = new TextDecoder("utf-8", { fatal: false });
const CONTROL_CHARACTER = /\p{Cc}/u;
const STT_LANGUAGE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u;
const STT_ALLOWED_MIME_TYPES = new Set([
	"audio/ogg",
	"audio/wav",
	"audio/x-wav",
	"audio/wave",
	"audio/mpeg",
	"audio/mp3",
	"audio/mp4",
	"audio/m4a",
	"audio/x-m4a",
	"audio/webm",
	"audio/flac",
	"audio/opus",
	"application/ogg",
]);
const STT_MIME_EXTENSION: Readonly<Record<string, string>> = {
	"audio/ogg": "ogg",
	"application/ogg": "ogg",
	"audio/opus": "opus",
	"audio/wav": "wav",
	"audio/x-wav": "wav",
	"audio/wave": "wav",
	"audio/mpeg": "mp3",
	"audio/mp3": "mp3",
	"audio/mp4": "m4a",
	"audio/m4a": "m4a",
	"audio/x-m4a": "m4a",
	"audio/webm": "webm",
	"audio/flac": "flac",
};

type NetworkAddressClass = "public" | "local" | "reserved";

function parseIpv4Octets(ip: string): readonly [number, number, number, number] | undefined {
	const parts = ip.split(".");
	if (parts.length !== 4) return undefined;
	const nums: number[] = [];
	for (const p of parts) {
		if (!/^\d{1,3}$/u.test(p)) return undefined;
		const n = Number(p);
		if (n < 0 || n > 255) return undefined;
		nums.push(n);
	}
	const [o0, o1, o2, o3] = nums;
	if (o0 === undefined || o1 === undefined || o2 === undefined || o3 === undefined)
		return undefined;
	return [o0, o1, o2, o3];
}

function decodeHexMappedIpv4(
	cleaned: string,
): readonly [number, number, number, number] | undefined {
	const match = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(cleaned);
	if (!match?.[1] || !match[2]) return undefined;
	const hi = Number.parseInt(match[1], 16);
	const lo = Number.parseInt(match[2], 16);
	return [(hi >>> 8) & 0xff, hi & 0xff, (lo >>> 8) & 0xff, lo & 0xff];
}

export function classifyIpAddress(raw: string): NetworkAddressClass {
	const cleaned = raw
		.trim()
		.replace(/^\[|\]$/gu, "")
		.toLowerCase();
	const mappedV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(cleaned)?.[1];
	const ipv4 = parseIpv4Octets(mappedV4 ?? cleaned) ?? decodeHexMappedIpv4(cleaned);
	if (ipv4) {
		const [a, b, c] = ipv4;
		if (a === 127) return "local";
		if (a === 10) return "local";
		if (a === 172 && b >= 16 && b <= 31) return "local";
		if (a === 192 && b === 168) return "local";
		if (a === 0) return "reserved";
		if (a === 169 && b === 254) return "reserved";
		if (a === 100 && b >= 64 && b <= 127) return "reserved";
		if (a === 198 && (b === 18 || b === 19)) return "reserved";
		if (a === 192 && b === 0 && (c === 0 || c === 2)) return "reserved";
		if (a === 198 && b === 51 && c === 100) return "reserved";
		if (a === 203 && b === 0 && c === 113) return "reserved";
		if (a >= 224) return "reserved";
		return "public";
	}

	if (cleaned === "::1" || cleaned === "0:0:0:0:0:0:0:1") return "local";
	if (cleaned === "::" || cleaned === "0:0:0:0:0:0:0:0") return "reserved";
	if (cleaned.startsWith("fc") || cleaned.startsWith("fd")) return "local";
	if (
		cleaned.startsWith("fe8") ||
		cleaned.startsWith("fe9") ||
		cleaned.startsWith("fea") ||
		cleaned.startsWith("feb")
	) {
		return "reserved";
	}
	if (cleaned.startsWith("ff")) return "reserved";
	if (cleaned.startsWith("2002:") || cleaned === "2002::") return "reserved";
	if (cleaned.startsWith("64:ff9b:") || cleaned.startsWith("100::")) return "reserved";
	if (cleaned.startsWith("2") || cleaned.startsWith("3")) return "public";
	return "reserved";
}

export function classifyUrlLiteral(url: URL): NetworkAddressClass | undefined {
	const host = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
	if (host === "localhost" || host.endsWith(".localhost")) return "local";
	if (isIP(host) !== 0) return classifyIpAddress(host);
	return undefined;
}

export function isLoopbackIp(raw: string): boolean {
	const cleaned = raw
		.trim()
		.replace(/^\[|\]$/gu, "")
		.toLowerCase();
	const mappedV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(cleaned)?.[1];
	const ipv4 = parseIpv4Octets(mappedV4 ?? cleaned) ?? decodeHexMappedIpv4(cleaned);
	if (ipv4) return ipv4[0] === 127;
	if (cleaned === "::1" || cleaned === "0:0:0:0:0:0:0:1") return true;
	if (isIP(cleaned) === 6) {
		return URL.parse(`http://[${cleaned}]/`)?.hostname === "[::1]";
	}
	return false;
}

export function isLoopbackUrl(url: URL): boolean {
	const host = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
	if (host === "localhost" || host.endsWith(".localhost")) return true;
	if (isIP(host) !== 0) return isLoopbackIp(host);
	return false;
}

export type DnsResolverFn = (
	hostname: string,
) => Effect.Effect<readonly string[], WebTransportError>;
type HttpFetchFn = (
	url: URL,
	options: {
		readonly method: "GET" | "HEAD";
		readonly headers: Readonly<Record<string, string>>;
		readonly pinnedAddress?: string;
		readonly alternatives?: readonly string[];
		readonly maxBodyBytes?: number;
		readonly timeoutMs?: number;
	},
) => Effect.Effect<
	{
		readonly status: number;
		readonly headers: Readonly<Record<string, string>>;
		readonly body: string;
	},
	WebTransportError
>;

const defaultDnsResolver: DnsResolverFn = (hostname) =>
	Effect.tryPromise({
		try: async () => {
			const answers = await lookup(hostname, { all: true });
			return answers.map((a) => a.address);
		},
		catch: () =>
			new WebTransportError({
				code: "no_address",
				message: `Hostname '${hostname}' did not resolve`,
			}),
	});

export async function readBoundedResponseText(
	res: Response,
	maxBodyBytes: number,
	decode: (body: Uint8Array, response: Response, limit: number) => string = (body) =>
		textDecoder.decode(body),
): Promise<string> {
	const contentLenHeader = res.headers.get("content-length");
	if (contentLenHeader !== null) {
		const declared = Number(contentLenHeader);
		if (Number.isFinite(declared) && declared > maxBodyBytes) {
			await res.body?.cancel().catch(() => undefined);
			throw new WebTransportError({
				code: "too_large",
				message: `Response body exceeds ${maxBodyBytes} bytes`,
			});
		}
	}
	if (!res.body) return "";
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;
	try {
		while (true) {
			const next = await reader.read();
			if (next.done) break;
			if (!next.value || next.value.byteLength === 0) continue;
			totalBytes += next.value.byteLength;
			if (totalBytes > maxBodyBytes) {
				await reader.cancel().catch(() => undefined);
				throw new WebTransportError({
					code: "too_large",
					message: `Response body exceeds ${maxBodyBytes} bytes`,
				});
			}
			chunks.push(next.value);
		}
	} finally {
		reader.releaseLock();
	}
	return decode(Buffer.concat(chunks, totalBytes), res, maxBodyBytes);
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

async function serializeRequestBody(
	body: RequestInit["body"],
	headers: Headers,
): Promise<
	| { readonly kind: "empty" }
	| { readonly kind: "buffer"; readonly data: Uint8Array }
	| { readonly kind: "stream"; readonly stream: ReadableStream<Uint8Array> }
> {
	if (body === undefined || body === null) return { kind: "empty" };
	if (typeof body === "string") {
		return { kind: "buffer", data: Buffer.from(body, "utf8") };
	}
	if (body instanceof Uint8Array) {
		return { kind: "buffer", data: body };
	}
	if (body instanceof ArrayBuffer) {
		return { kind: "buffer", data: new Uint8Array(body) };
	}
	if (ArrayBuffer.isView(body)) {
		return { kind: "buffer", data: new Uint8Array(body.buffer, body.byteOffset, body.byteLength) };
	}
	if (body instanceof URLSearchParams) {
		if (!headers.has("content-type")) {
			headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
		}
		return { kind: "buffer", data: Buffer.from(body.toString(), "utf8") };
	}
	if (body instanceof Blob) {
		if (body.type && !headers.has("content-type")) {
			headers.set("content-type", body.type);
		}
		return { kind: "buffer", data: new Uint8Array(await body.arrayBuffer()) };
	}
	if (body instanceof ReadableStream) {
		return { kind: "stream", stream: body as ReadableStream<Uint8Array> };
	}
	const fallback = new Response(body);
	const contentType = fallback.headers.get("content-type");
	if (contentType && !headers.has("content-type")) {
		headers.set("content-type", contentType);
	}
	return { kind: "buffer", data: new Uint8Array(await fallback.arrayBuffer()) };
}

export async function pinnedHttpFetch(
	target: { readonly url: URL; readonly pinnedAddress?: string },
	init?: RequestInit & { readonly redirect?: "manual" | "error"; readonly decompress?: false },
): Promise<Response> {
	const { url, pinnedAddress } = target;
	const isHttps = url.protocol === "https:";
	if (!isHttps && url.protocol !== "http:") {
		throw new WebTransportError({
			code: "invalid_url",
			message: `Invalid HTTP(S) URL: ${url.toString()}`,
		});
	}
	const redirectMode = init?.redirect === "error" ? "error" : "manual";
	if (pinnedAddress === undefined) {
		const res = await fetch(url.toString(), {
			...init,
			redirect: "manual",
		});
		if (redirectMode === "error" && res.status >= 300 && res.status < 400) {
			await res.body?.cancel().catch(() => undefined);
			throw new WebTransportError({
				code: "redirect_blocked",
				status: res.status,
				message: `Redirect blocked with HTTP ${res.status}`,
			});
		}
		return res;
	}

	const signal = init?.signal ?? undefined;
	if (signal?.aborted) {
		throw signal.reason instanceof Error
			? signal.reason
			: new DOMException("The operation was aborted", "AbortError");
	}

	const method = (init?.method ?? "GET").toUpperCase();
	const outgoingHeaders = new Headers(init?.headers);
	if (!outgoingHeaders.has("host")) {
		outgoingHeaders.set("host", url.host);
	}
	const serializedBody =
		method === "GET" || method === "HEAD"
			? { kind: "empty" as const }
			: await serializeRequestBody(init?.body, outgoingHeaders);
	if (signal?.aborted) {
		throw signal.reason instanceof Error
			? signal.reason
			: new DOMException("The operation was aborted", "AbortError");
	}

	const nodeHeaders: Record<string, string> = {};
	outgoingHeaders.forEach((value, key) => {
		nodeHeaders[key] = value;
	});

	const hostname = url.hostname.replace(/^\[|\]$/gu, "");
	const port = url.port ? Number(url.port) : isHttps ? 443 : 80;
	const path = `${url.pathname}${url.search}`;
	const family: 4 | 6 = isIP(pinnedAddress) === 6 ? 6 : 4;
	const pinnedLookup: NonNullable<http.RequestOptions["lookup"]> = (_host, lookupOpts, cb) => {
		if (typeof lookupOpts === "function") {
			(lookupOpts as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
				null,
				pinnedAddress,
				family,
			);
			return;
		}
		if (lookupOpts && typeof lookupOpts === "object" && "all" in lookupOpts && lookupOpts.all) {
			(
				cb as (
					err: NodeJS.ErrnoException | null,
					addresses: readonly { readonly address: string; readonly family: number }[],
				) => void
			)(null, [{ address: pinnedAddress, family }]);
			return;
		}
		cb(null, pinnedAddress, family);
	};

	return await new Promise<Response>((resolve, reject) => {
		let settled = false;
		let req: http.ClientRequest | undefined;
		let activeRes: http.IncomingMessage | undefined;
		let streamAbortHandler: ((err: unknown) => void) | undefined;

		const abortError = (): Error =>
			signal?.reason instanceof Error
				? signal.reason
				: new DOMException("The operation was aborted", "AbortError");

		const onAbort = () => {
			const err = abortError();
			if (!settled) {
				settled = true;
				req?.destroy(err);
				reject(err);
				return;
			}
			if (streamAbortHandler) {
				streamAbortHandler(err);
			}
			activeRes?.destroy(err);
		};

		const cleanupAbort = () => {
			signal?.removeEventListener("abort", onAbort);
		};

		const requestOptions: https.RequestOptions = {
			agent: false,
			method,
			hostname,
			port,
			path,
			headers: nodeHeaders,
			lookup: pinnedLookup,
			...(isHttps
				? {
						...(isIP(hostname) === 0 ? { servername: hostname } : {}),
						rejectUnauthorized: true,
					}
				: {}),
		};

		const onResponse = (res: http.IncomingMessage) => {
			activeRes = res;
			const status = res.statusCode ?? 500;
			const statusText = res.statusMessage ?? "";
			const respHeaders = new Headers();
			if (Array.isArray(res.rawHeaders) && res.rawHeaders.length >= 2) {
				for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
					const k = res.rawHeaders[i];
					const v = res.rawHeaders[i + 1];
					if (k !== undefined && v !== undefined) {
						respHeaders.append(k, v);
					}
				}
			} else {
				for (const [k, v] of Object.entries(res.headers)) {
					if (Array.isArray(v)) {
						for (const item of v) respHeaders.append(k, item);
					} else if (v !== undefined) {
						respHeaders.set(k, v);
					}
				}
			}

			if (redirectMode === "error" && status >= 300 && status < 400) {
				if (!settled) {
					settled = true;
					cleanupAbort();
					res.destroy();
					reject(
						new WebTransportError({
							code: "redirect_blocked",
							status,
							message: `Redirect blocked with HTTP ${status}`,
						}),
					);
				}
				return;
			}

			if (NULL_BODY_STATUSES.has(status) || method === "HEAD") {
				if (!settled) {
					settled = true;
					cleanupAbort();
					res.resume();
					resolve(new Response(null, { status, statusText, headers: respHeaders }));
				}
				return;
			}

			const bodyStream = new ReadableStream<Uint8Array>({
				start(controller) {
					let streamSettled = false;
					const finish = () => {
						if (streamSettled) return;
						streamSettled = true;
						cleanupAbort();
						try {
							controller.close();
						} catch {}
					};
					const fail = (err: unknown) => {
						if (streamSettled) return;
						streamSettled = true;
						cleanupAbort();
						try {
							controller.error(err);
						} catch {}
					};
					streamAbortHandler = fail;
					res.on("data", (chunk: Buffer | Uint8Array) => {
						if (streamSettled) return;
						controller.enqueue(new Uint8Array(chunk));
					});
					res.on("end", finish);
					res.on("error", fail);
					res.on("aborted", () => fail(new Error("Response stream aborted")));
					res.on("close", () => {
						if (!streamSettled) {
							if (res.complete) finish();
							else fail(new Error("Response stream closed prematurely"));
						}
					});
				},
				cancel() {
					cleanupAbort();
					res.destroy();
				},
			});

			if (!settled) {
				settled = true;
				resolve(new Response(bodyStream, { status, statusText, headers: respHeaders }));
			}
		};

		req = isHttps
			? https.request(requestOptions, onResponse)
			: http.request(requestOptions, onResponse);

		if (signal) {
			signal.addEventListener("abort", onAbort, { once: true });
		}

		req.on("error", (err) => {
			if (!settled) {
				settled = true;
				cleanupAbort();
				reject(err);
			}
		});

		if (serializedBody.kind === "empty") {
			req.end();
		} else if (serializedBody.kind === "buffer") {
			req.end(serializedBody.data);
		} else {
			const reader = serializedBody.stream.getReader();
			void (async () => {
				try {
					while (true) {
						const next = await reader.read();
						if (next.done) break;
						if (next.value && next.value.byteLength > 0) {
							req.write(next.value);
						}
					}
					req.end();
				} catch (err) {
					req.destroy(err instanceof Error ? err : new Error(String(err)));
				} finally {
					reader.releaseLock();
				}
			})();
		}
	});
}

const defaultHttpFetch: HttpFetchFn = (url, opts) =>
	Effect.tryPromise({
		try: async (signal) => {
			const maxBodyBytes = opts.maxBodyBytes ?? WEB_MAX_BODY_BYTES;
			const timeoutMs = opts.timeoutMs ?? WEB_FETCH_TIMEOUT_MS;
			const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
			const addresses = [opts.pinnedAddress, ...(opts.alternatives ?? [])];
			let response: Response | undefined;
			for (const [index, pinnedAddress] of addresses.entries()) {
				const controller = new AbortController();
				const timer =
					index + 1 < addresses.length
						? setTimeout(
								() => controller.abort(),
								Math.min(1500, Math.max(1, Math.floor(timeoutMs / addresses.length))),
							)
						: undefined;
				try {
					response = await pinnedHttpFetch(
						{ url, ...(pinnedAddress !== undefined ? { pinnedAddress } : {}) },
						{
							method: opts.method,
							headers: { ...opts.headers, "Accept-Encoding": "gzip, deflate, br, zstd" },
							decompress: false,
							redirect: "manual",
							signal: AbortSignal.any([deadline, controller.signal]),
						},
					);
					break;
				} catch (error) {
					const retryable =
						controller.signal.aborted ||
						(error instanceof Error &&
							"code" in error &&
							[
								"EADDRNOTAVAIL",
								"ENETUNREACH",
								"EHOSTUNREACH",
								"ECONNREFUSED",
								"ECONNRESET",
								"ETIMEDOUT",
							].includes(String(error.code)));
					if (!retryable || deadline.aborted || index + 1 === addresses.length) throw error;
				} finally {
					if (timer !== undefined) clearTimeout(timer);
				}
			}
			if (!response) throw new Error("No address answered.");
			const res = response;
			const respHeaders: Record<string, string> = {};
			res.headers.forEach((v, k) => {
				respHeaders[k.toLowerCase()] = v;
			});
			const { decodePage } = await import("./web-page.ts");
			const text = await readBoundedResponseText(res, maxBodyBytes, decodePage);
			return { status: res.status, headers: respHeaders, body: text };
		},
		catch: (cause) =>
			cause instanceof WebTransportError
				? cause
				: new WebTransportError({
						code: "http_error",
						message: `HTTP request failed: ${String(cause)}`,
					}),
	});

export function validateFetchTargetWithPin(
	rawUrl: string,
	options: {
		readonly allowLocal?: boolean;
		readonly resolveDns?: DnsResolverFn;
	},
): Effect.Effect<
	{ readonly url: URL; readonly pinnedAddress?: string; readonly alternatives?: readonly string[] },
	WebTransportError
> {
	return Effect.gen(function* () {
		const parsed = URL.parse(rawUrl);
		if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
			return yield* Effect.fail(
				new WebTransportError({
					code: "invalid_url",
					message: `Invalid HTTP(S) URL: ${rawUrl}`,
				}),
			);
		}
		if (parsed.username || parsed.password) {
			return yield* Effect.fail(
				new WebTransportError({
					code: "invalid_url",
					message: "Embedded credentials in URLs are forbidden",
				}),
			);
		}
		const literal = classifyUrlLiteral(parsed);
		if (literal === "reserved") {
			return yield* Effect.fail(
				new WebTransportError({
					code: "reserved_address",
					message: `Reserved network address blocked: ${parsed.hostname}`,
				}),
			);
		}
		if (literal === "local" && !options.allowLocal) {
			return yield* Effect.fail(
				new WebTransportError({
					code: "local_blocked",
					message: `Local or private network address blocked: ${parsed.hostname}`,
				}),
			);
		}
		let pinnedAddress: string | undefined;
		let alternatives: string[] = [];
		if (literal === undefined) {
			const resolver = options.resolveDns ?? defaultDnsResolver;
			const addrs = yield* resolver(parsed.hostname);
			if (addrs.length === 0) {
				return yield* Effect.fail(
					new WebTransportError({
						code: "no_address",
						message: `Hostname '${parsed.hostname}' returned no addresses`,
					}),
				);
			}
			for (const addr of addrs) {
				const kind = classifyIpAddress(addr);
				if (kind === "reserved") {
					return yield* Effect.fail(
						new WebTransportError({
							code: "reserved_address",
							message: `Resolved reserved address ${addr} for ${parsed.hostname}`,
						}),
					);
				}
				if (kind === "local" && !options.allowLocal) {
					return yield* Effect.fail(
						new WebTransportError({
							code: "local_blocked",
							message: `Resolved private/local address ${addr} for ${parsed.hostname}`,
						}),
					);
				}
			}
			const unique = [...new Set(addrs)];
			pinnedAddress = unique.shift();
			const otherFamily = unique.findIndex((addr) => isIP(addr) !== isIP(pinnedAddress ?? ""));
			if (otherFamily > 0) unique.unshift(...unique.splice(otherFamily, 1));
			alternatives = unique;
		}
		return {
			url: parsed,
			...(alternatives.length ? { alternatives } : {}),
			...(pinnedAddress !== undefined ? { pinnedAddress } : {}),
		};
	});
}

export function guardedHttpFetch(
	rawUrl: string,
	options?: {
		readonly allowLocal?: boolean;
		readonly resolveDns?: DnsResolverFn;
		readonly fetchImpl?: HttpFetchFn;
		readonly maxRedirects?: number;
		readonly maxBodyBytes?: number;
		readonly timeoutMs?: number;
	},
): Effect.Effect<
	{
		readonly finalUrl: string;
		readonly status: number;
		readonly headers: Readonly<Record<string, string>>;
		readonly body: string;
	},
	WebTransportError
> {
	return Effect.gen(function* () {
		const maxRedirects = options?.maxRedirects ?? WEB_MAX_REDIRECTS;
		const maxBodyBytes = options?.maxBodyBytes ?? WEB_MAX_BODY_BYTES;
		const timeoutMs = options?.timeoutMs ?? WEB_FETCH_TIMEOUT_MS;
		const fetchImpl = options?.fetchImpl ?? defaultHttpFetch;
		let target = yield* validateFetchTargetWithPin(rawUrl, options ?? {});

		for (let hop = 0; hop <= maxRedirects; hop++) {
			const res = yield* fetchImpl(target.url, {
				method: "GET",
				headers: { Accept: "text/html,application/json,text/plain;q=0.9,*/*;q=0.1" },
				...(target.pinnedAddress !== undefined ? { pinnedAddress: target.pinnedAddress } : {}),
				...(target.alternatives ? { alternatives: target.alternatives } : {}),
				maxBodyBytes,
				timeoutMs,
			});
			if (res.status >= 300 && res.status < 400 && res.headers.location) {
				if (hop === maxRedirects) {
					return yield* Effect.fail(
						new WebTransportError({
							code: "too_many_redirects",
							message: `Exceeded maximum of ${maxRedirects} redirects`,
						}),
					);
				}
				const nextUrl = URL.parse(res.headers.location, target.url);
				if (!nextUrl) {
					return yield* Effect.fail(
						new WebTransportError({
							code: "redirect_blocked",
							message: `Invalid redirect location: ${res.headers.location}`,
						}),
					);
				}
				// invariant(03-host-broker §186): re-validate every redirect hop against SSRF/private-IP guard
				target = yield* validateFetchTargetWithPin(nextUrl.toString(), options ?? {}).pipe(
					Effect.mapError(
						(err) =>
							new WebTransportError({
								code: "redirect_blocked",
								message: `Redirect blocked (${err.code}): ${err.message}`,
							}),
					),
				);
				continue;
			}
			if (Buffer.byteLength(res.body, "utf8") > maxBodyBytes) {
				return yield* Effect.fail(
					new WebTransportError({
						code: "too_large",
						message: `Response body exceeds ${maxBodyBytes} bytes`,
					}),
				);
			}
			return {
				finalUrl: target.url.toString(),
				status: res.status,
				headers: res.headers,
				body: res.body,
			};
		}

		return yield* Effect.fail(
			new WebTransportError({ code: "too_many_redirects", message: "Redirect limit reached" }),
		);
	});
}

type PersonalProviderKind = "apple_macos" | "gmail" | "microsoft_graph" | "imap_smtp";

interface PersonalCapabilityOperation {
	readonly provider: PersonalProviderKind;
	readonly action: "auth_status" | "read" | "write" | "reconcile";
	readonly idempotencyKey?: string;
	readonly payload?: Readonly<Record<string, unknown>>;
}

type PersonalCapabilityOutcome =
	| { readonly status: "ok"; readonly data: unknown }
	| { readonly status: "auth_required"; readonly message: string }
	| { readonly status: "unknown"; readonly message: string; readonly reconcileKey?: string }
	| { readonly status: "failed"; readonly message: string };

interface PersonalAdapterPort {
	readonly provider: PersonalProviderKind;
	readonly invoke: (op: PersonalCapabilityOperation) => Effect.Effect<PersonalCapabilityOutcome>;
}

interface SttProviderRequest {
	readonly audio: Uint8Array<ArrayBuffer>;
	readonly mimeType: string;
	readonly language?: string;
	readonly model?: string;
}

interface SttProviderService {
	readonly transcribe: (
		request: SttProviderRequest,
	) => Effect.Effect<typeof BpTranscribeResult.Type, BrokerFault>;
}

export class SttProvider extends Context.Service<SttProvider, SttProviderService>()(
	"@hudson/broker/SttProvider",
) {}

type SttHttpPostFn = (
	target: { readonly url: URL; readonly pinnedAddress?: string },
	init: RequestInit & { readonly redirect?: "manual" | "error" },
) => Promise<Response>;

interface SttOptions {
	readonly endpointUrl?: string;
	readonly model?: string;
	readonly allowLocal?: boolean;
	readonly apiKey?: string;
	readonly whisperBinary?: string;
	readonly whisperModelPath?: string;
	readonly timeoutMs?: number;
	readonly httpPostImpl?: SttHttpPostFn;
	readonly resolveDns?: DnsResolverFn;
}

export interface CapabilitiesServicePort {
	readonly webSearch: (params: typeof BpWebSearchParams.Type) => Effect.Effect<BpCallOutcome>;
	readonly webFetch: (params: typeof BpWebFetchParams.Type) => Effect.Effect<BpCallOutcome>;
	readonly webStructured: (
		params: typeof BpWebStructuredParams.Type,
	) => Effect.Effect<BpCallOutcome>;
	readonly gitCredential: (
		params: typeof BpGitCredentialParams.Type,
	) => Effect.Effect<
		{ readonly result: typeof BpGitCredentialResult.Type; readonly body?: Uint8Array<ArrayBuffer> },
		BrokerFault
	>;
	readonly transcribe: (
		params: typeof BpTranscribeParams.Type,
		body?: Uint8Array<ArrayBuffer>,
	) => Effect.Effect<typeof BpTranscribeResult.Type, BrokerFault>;
	readonly precheckRun: (
		params: typeof BpPrecheckRunParams.Type,
	) => Effect.Effect<typeof BpPrecheckRunResult.Type, BrokerFault>;
	readonly invokePersonal: (
		op: PersonalCapabilityOperation,
	) => Effect.Effect<PersonalCapabilityOutcome, BrokerFault>;
}

export class CapabilitiesService extends Context.Service<
	CapabilitiesService,
	CapabilitiesServicePort
>()("@hudson/broker/CapabilitiesService") {}

export interface CapabilitiesOptions {
	readonly allowLocalWeb?: boolean;
	readonly resolveDns?: DnsResolverFn;
	readonly fetchImpl?: HttpFetchFn;
	readonly searchProvider?: (
		query: string,
		maxResults: number,
	) => Effect.Effect<
		readonly { readonly title: string; readonly url: string; readonly snippet: string }[]
	>;
	readonly transcribeProvider?: (
		blob: string,
		language?: string,
	) => Effect.Effect<typeof BpTranscribeResult.Type>;
	readonly stt?: SttOptions;
	readonly precheckProvider?: (
		source: string,
		query: unknown,
		cursor?: string,
	) => Effect.Effect<typeof BpPrecheckRunResult.Type>;
	readonly standaloneSearch?: StandaloneSearchOptions;
	readonly personalAdapters?: readonly PersonalAdapterPort[];
}

const OpenAiTranscriptionResponseSchema = Schema.Struct({
	text: Schema.String,
	language: Schema.optionalKey(Schema.String),
	segments: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				start: Schema.optionalKey(Schema.Number),
				end: Schema.optionalKey(Schema.Number),
				startMs: Schema.optionalKey(Schema.Number),
				endMs: Schema.optionalKey(Schema.Number),
				text: Schema.String,
			}),
		),
	),
});

const WhisperCliOutputSchema = Schema.Struct({
	result: Schema.optionalKey(
		Schema.Struct({
			language: Schema.optionalKey(Schema.String),
		}),
	),
	transcription: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				offsets: Schema.optionalKey(
					Schema.Struct({
						from: Schema.Number,
						to: Schema.Number,
					}),
				),
				text: Schema.String,
			}),
		),
	),
});

function sniffAudioMimeType(bytes: Uint8Array): string {
	if (
		bytes.byteLength >= 4 &&
		bytes[0] === 0x4f &&
		bytes[1] === 0x67 &&
		bytes[2] === 0x67 &&
		bytes[3] === 0x53
	) {
		return "audio/ogg";
	}
	if (
		bytes.byteLength >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x41 &&
		bytes[10] === 0x56 &&
		bytes[11] === 0x45
	) {
		return "audio/wav";
	}
	if (
		bytes.byteLength >= 4 &&
		bytes[0] === 0x66 &&
		bytes[1] === 0x4c &&
		bytes[2] === 0x61 &&
		bytes[3] === 0x43
	) {
		return "audio/flac";
	}
	if (
		(bytes.byteLength >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
		(bytes.byteLength >= 2 && bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0)
	) {
		return "audio/mpeg";
	}
	if (
		bytes.byteLength >= 12 &&
		bytes[4] === 0x66 &&
		bytes[5] === 0x74 &&
		bytes[6] === 0x79 &&
		bytes[7] === 0x70
	) {
		return "audio/mp4";
	}
	if (
		bytes.byteLength >= 4 &&
		bytes[0] === 0x1a &&
		bytes[1] === 0x45 &&
		bytes[2] === 0xdf &&
		bytes[3] === 0xa3
	) {
		return "audio/webm";
	}
	return "audio/webm";
}

function normalizeAudioMimeType(raw: string | undefined): string | undefined {
	if (raw === undefined) return undefined;
	const base = raw.split(";")[0]?.trim().toLowerCase() ?? "";
	if (base.length === 0 || base === "application/octet-stream") return undefined;
	return STT_ALLOWED_MIME_TYPES.has(base) ? base : "__invalid__";
}

function decodeBase64Audio(
	rawBlob: string,
	explicitMime?: string,
): Effect.Effect<
	{ readonly audio: Uint8Array<ArrayBuffer>; readonly dataUrlMime?: string },
	BrokerFault
> {
	return Effect.try({
		try: () => {
			if (rawBlob.length > Math.ceil((STT_MAX_AUDIO_BYTES * 4) / 3) + 512) {
				throw brokerPreEffectFault(
					"too_large",
					{ reason: "audio_too_large" },
					"Audio payload exceeds 16 MiB limit",
				);
			}
			let b64 = rawBlob.trim();
			let dataUrlMime: string | undefined;
			if (b64.startsWith("data:")) {
				const commaIdx = b64.indexOf(",");
				if (commaIdx < 0) {
					throw brokerPreEffectFault(
						"invalid",
						{ reason: "invalid_audio_blob" },
						"Malformed data URL audio payload",
					);
				}
				const header = b64.slice(5, commaIdx);
				const payload = b64.slice(commaIdx + 1);
				const headerParts = header.split(";");
				const mimePart = headerParts[0];
				if (
					headerParts.length < 2 ||
					!mimePart ||
					headerParts[headerParts.length - 1] !== "base64" ||
					headerParts.some((part) => part.length === 0) ||
					payload.length === 0
				) {
					throw brokerPreEffectFault(
						"invalid",
						{ reason: "invalid_audio_blob" },
						"Malformed data URL audio payload",
					);
				}
				dataUrlMime = explicitMime === undefined ? mimePart : undefined;
				b64 = payload;
			}
			const compact = b64.replace(/\s+/gu, "");
			if (compact.length === 0 || !/^[A-Za-z0-9+/=_-]+$/u.test(compact)) {
				throw brokerPreEffectFault(
					"invalid",
					{ reason: "invalid_audio_blob" },
					"Audio blob must be base64 encoded",
				);
			}
			const standard = compact.replace(/-/gu, "+").replace(/_/gu, "/");
			const padded =
				standard.length % 4 === 0 ? standard : standard + "=".repeat(4 - (standard.length % 4));
			const decoded = Buffer.from(padded, "base64");
			if (decoded.byteLength === 0) {
				throw brokerPreEffectFault(
					"invalid",
					{ reason: "empty_audio" },
					"Audio payload must not be empty",
				);
			}
			if (decoded.byteLength > STT_MAX_AUDIO_BYTES) {
				throw brokerPreEffectFault(
					"too_large",
					{ reason: "audio_too_large" },
					"Audio payload exceeds 16 MiB limit",
				);
			}
			const out = new Uint8Array(new ArrayBuffer(decoded.byteLength));
			out.set(decoded);
			return { audio: out, ...(dataUrlMime !== undefined ? { dataUrlMime } : {}) };
		},
		catch: (cause) =>
			cause &&
			typeof cause === "object" &&
			"_tag" in cause &&
			(cause as { _tag: unknown })._tag === "BrokerFault"
				? (cause as BrokerFault)
				: brokerPreEffectFault(
						"invalid",
						{ reason: "invalid_audio_blob" },
						"Invalid audio payload",
					),
	});
}

function decodeTranscribeAudio(
	params: typeof BpTranscribeParams.Type,
	body?: Uint8Array<ArrayBuffer>,
): Effect.Effect<
	{ readonly audio: Uint8Array<ArrayBuffer>; readonly mimeType: string },
	BrokerFault
> {
	return Effect.gen(function* () {
		let audio: Uint8Array<ArrayBuffer>;
		let inferredMime = params.mimeType;
		if (body !== undefined) {
			if (body.byteLength === 0) {
				return yield* Effect.fail(
					brokerPreEffectFault(
						"invalid",
						{ reason: "empty_audio" },
						"Audio payload must not be empty",
					),
				);
			}
			if (body.byteLength > STT_MAX_AUDIO_BYTES) {
				return yield* Effect.fail(
					brokerPreEffectFault(
						"too_large",
						{ reason: "audio_too_large" },
						"Audio payload exceeds 16 MiB limit",
					),
				);
			}
			audio = body;
		} else if (typeof params.blob === "string" && params.blob.length > 0) {
			const decoded = yield* decodeBase64Audio(params.blob, params.mimeType);
			audio = decoded.audio;
			if (inferredMime === undefined && decoded.dataUrlMime !== undefined) {
				inferredMime = decoded.dataUrlMime;
			}
		} else {
			return yield* Effect.fail(
				brokerPreEffectFault("invalid", { reason: "empty_audio" }, "Audio payload is required"),
			);
		}
		const normalized = normalizeAudioMimeType(inferredMime);
		if (normalized === "__invalid__") {
			return yield* Effect.fail(
				brokerPreEffectFault(
					"invalid",
					{ reason: "unsupported_mime_type" },
					`Unsupported audio MIME type: ${inferredMime ?? ""}`,
				),
			);
		}
		return { audio, mimeType: normalized ?? sniffAudioMimeType(audio) };
	});
}

function redactSttDiagnostic(raw: string, token?: string): string {
	const stripped = token && token.length > 0 ? raw.split(token).join("[REDACTED]") : raw;
	return diagnosticText(stripped, createRedactor());
}

function toMsSegment(secOrMs: number | undefined, isSeconds: boolean): number {
	if (secOrMs === undefined || !Number.isFinite(secOrMs) || secOrMs < 0) return 0;
	return Math.max(0, Math.round(isSeconds ? secOrMs * 1000 : secOrMs));
}

function mapTransportFailureToBrokerFault(err: WebTransportError): BrokerFault {
	if (
		err.code === "local_blocked" ||
		err.code === "reserved_address" ||
		err.code === "redirect_blocked"
	) {
		return brokerPreEffectFault("denied", { reason: err.code }, err.message);
	}
	if (err.code === "invalid_url") {
		return brokerPreEffectFault("invalid", { reason: err.code }, err.message);
	}
	return brokerPreEffectFault("unavailable", { reason: err.code }, err.message);
}

export function makeCapabilitiesService(
	secrets: SecretProviderService,
	options?: CapabilitiesOptions,
	searchFallback?: CapabilitiesServicePort["webSearch"],
): Effect.Effect<CapabilitiesServicePort> {
	return Effect.gen(function* () {
		const defaultSttService = Option.getOrUndefined(yield* Effect.serviceOption(SttProvider));
		const personalMap = new Map<PersonalProviderKind, PersonalAdapterPort>();
		for (const adapter of options?.personalAdapters ?? []) {
			personalMap.set(adapter.provider, adapter);
		}

		const webSearch = makeWebSearchDispatcher({
			secrets,
			search: options?.standaloneSearch,
			...(options?.allowLocalWeb !== undefined ? { defaultAllowLocal: options.allowLocalWeb } : {}),
			...(options?.resolveDns !== undefined ? { defaultResolveDns: options.resolveDns } : {}),
			defaultValidateTarget: validateFetchTargetWithPin,
			defaultPinnedFetch: pinnedHttpFetch,
			defaultReadBoundedText: readBoundedResponseText,
			...(options?.searchProvider !== undefined ? { searchProvider: options.searchProvider } : {}),
			...(searchFallback !== undefined ? { searchFallback } : {}),
		});

		const fetchPage = (url: string, params?: typeof BpWebFetchParams.Type) =>
			guardedHttpFetch(url, {
				...(options?.allowLocalWeb !== undefined ? { allowLocal: options.allowLocalWeb } : {}),
				...(options?.resolveDns !== undefined ? { resolveDns: options.resolveDns } : {}),
				...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
			}).pipe(
				Effect.flatMap((res) =>
					Effect.promise(async () => (await import("./web-page.ts")).pageResult(res, params)),
				),
				Effect.catch(
					(err): Effect.Effect<BpCallOutcome> =>
						Effect.succeed({
							state: "failed",
							errorClass:
								err.code === "local_blocked" ||
								err.code === "reserved_address" ||
								err.code === "redirect_blocked"
									? "denied"
									: err.code === "invalid_url"
										? "invalid_arguments"
										: "unavailable",
							message: err.message,
						}),
				),
			);

		const webFetch: CapabilitiesServicePort["webFetch"] = (params) => fetchPage(params.url, params);
		const webStructured: CapabilitiesServicePort["webStructured"] = (params) =>
			fetchPage(params.url);

		const gitCredential: CapabilitiesServicePort["gitCredential"] = (params) =>
			Effect.gen(function* () {
				const origin = `https://${params.host.toLowerCase()}`;
				const items = yield* secrets
					.listMetadata({ origin, threadId: params.threadId })
					.pipe(Effect.orElseSucceed(() => []));
				const credential = (username: string, password: string) =>
					username.length > 0 &&
					password.length > 0 &&
					!CONTROL_CHARACTER.test(username) &&
					!CONTROL_CHARACTER.test(password)
						? { username, password }
						: undefined;
				for (const item of items) {
					const scope = { handle: item.handle, threadId: params.threadId, expectedOrigin: origin };
					const found =
						item.category === "login"
							? secrets.withResolvedLogin(scope, (login) =>
									Effect.sync(() =>
										credential(
											textDecoder.decode(Redacted.value(login.username)) || "x-access-token",
											textDecoder.decode(Redacted.value(login.password)),
										),
									),
								)
							: item.category === "api_credential"
								? secrets.withResolvedSecret(
										{
											...scope,
											purpose: "git",
											fieldLabel:
												["token", "credential", "password"].find((label) =>
													item.fieldLabels.includes(label),
												) ?? "password",
										},
										(secret) =>
											Effect.sync(() =>
												credential("x-access-token", textDecoder.decode(Redacted.value(secret))),
											),
									)
								: Effect.succeed(undefined);
					const result = yield* found.pipe(Effect.orElseSucceed(() => undefined));
					if (result) return { result };
				}
				return { result: { none: true as const } };
			});

		const resolveSttApiKey = (
			origin: string,
			threadId: string | undefined,
		): Effect.Effect<string | undefined> =>
			Effect.gen(function* () {
				const explicit = options?.stt?.apiKey?.trim();
				if (explicit && explicit.length > 0 && !CONTROL_CHARACTER.test(explicit)) {
					return explicit;
				}
				const items = yield* secrets
					.listMetadata({ origin, ...(threadId ? { threadId } : {}) })
					.pipe(Effect.orElseSucceed(() => []));
				for (const item of items) {
					if (item.category !== "api_credential") continue;
					const fieldLabel =
						["token", "credential", "api_key", "key", "secret", "password"].find((label) =>
							item.fieldLabels.includes(label),
						) ?? "password";
					const resolved = yield* secrets
						.withResolvedSecret(
							{
								handle: item.handle,
								purpose: "command",
								expectedOrigin: origin,
								...(threadId ? { threadId } : {}),
								fieldLabel,
							},
							(secret) =>
								Effect.sync(() => {
									const raw = textDecoder.decode(Redacted.value(secret)).trim();
									return raw.length > 0 && !CONTROL_CHARACTER.test(raw) ? raw : undefined;
								}),
						)
						.pipe(Effect.orElseSucceed(() => undefined));
					if (resolved !== undefined) return resolved;
				}
				return undefined;
			});

		const runHttpStt = (
			stt: SttOptions,
			endpointUrl: string,
			params: typeof BpTranscribeParams.Type,
			audio: Uint8Array<ArrayBuffer>,
			mimeType: string,
		): Effect.Effect<typeof BpTranscribeResult.Type, BrokerFault> =>
			Effect.gen(function* () {
				const resolvedDns = stt.resolveDns ?? options?.resolveDns;
				const target = yield* validateFetchTargetWithPin(endpointUrl, {
					allowLocal: stt.allowLocal ?? options?.allowLocalWeb ?? false,
					...(resolvedDns !== undefined ? { resolveDns: resolvedDns } : {}),
				}).pipe(Effect.mapError(mapTransportFailureToBrokerFault));
				const apiKey = yield* resolveSttApiKey(target.url.origin, params.threadId);
				const timeoutMs = stt.timeoutMs ?? STT_TIMEOUT_MS;
				const model = params.model ?? stt.model ?? "whisper-1";
				const ext = STT_MIME_EXTENSION[mimeType] ?? "webm";
				const form = new FormData();
				form.append("file", new Blob([audio], { type: mimeType }), `audio.${ext}`);
				form.append("model", model);
				form.append("response_format", "verbose_json");
				if (params.language !== undefined) {
					form.append("language", params.language);
				}
				const postFn = stt.httpPostImpl ?? pinnedHttpFetch;
				const response = yield* Effect.tryPromise({
					try: () =>
						postFn(target, {
							method: "POST",
							headers: {
								...(apiKey !== undefined ? { authorization: `Bearer ${apiKey}` } : {}),
							},
							body: form,
							redirect: "error",
							signal: AbortSignal.timeout(timeoutMs),
						}),
					catch: (cause) =>
						cause instanceof WebTransportError
							? mapTransportFailureToBrokerFault(cause)
							: brokerPreEffectFault(
									"unavailable",
									{ reason: "stt_http_failed" },
									redactSttDiagnostic(
										`STT HTTP request failed: ${cause instanceof Error ? cause.message : String(cause)}`,
										apiKey,
									),
								),
				});
				const rawText = yield* Effect.tryPromise({
					try: () => readBoundedResponseText(response, STT_MAX_RESPONSE_BYTES),
					catch: (cause) =>
						cause instanceof WebTransportError
							? brokerPreEffectFault("too_large", { reason: cause.code }, cause.message)
							: brokerPreEffectFault("unavailable", { reason: "stt_response_unreadable" }),
				});
				if (!response.ok) {
					const faultCode =
						response.status === 401 || response.status === 403
							? ("denied" as const)
							: response.status === 400 || response.status === 422
								? ("invalid" as const)
								: response.status === 413
									? ("too_large" as const)
									: ("unavailable" as const);
					return yield* Effect.fail(
						brokerPreEffectFault(
							faultCode,
							{ reason: "stt_http_status", status: response.status },
							redactSttDiagnostic(`STT HTTP ${response.status}: ${rawText}`, apiKey),
						),
					);
				}
				const decoded = yield* Effect.try({
					try: () =>
						Schema.decodeUnknownSync(OpenAiTranscriptionResponseSchema)(JSON.parse(rawText)),
					catch: () =>
						brokerPreEffectFault(
							"unavailable",
							{ reason: "stt_response_invalid" },
							"STT service returned an invalid transcription response",
						),
				});
				const segments = (decoded.segments ?? []).map((seg) => ({
					startMs:
						seg.startMs !== undefined
							? toMsSegment(seg.startMs, false)
							: toMsSegment(seg.start, true),
					endMs:
						seg.endMs !== undefined ? toMsSegment(seg.endMs, false) : toMsSegment(seg.end, true),
					text: seg.text,
				}));
				return {
					text: decoded.text,
					language: decoded.language ?? params.language ?? "und",
					segments,
				};
			});

		const runWhisperCliStt = (
			whisperBinary: string,
			whisperModelPath: string,
			params: typeof BpTranscribeParams.Type,
			audio: Uint8Array<ArrayBuffer>,
			mimeType: string,
			timeoutMs: number,
		): Effect.Effect<typeof BpTranscribeResult.Type, BrokerFault> =>
			Effect.acquireUseRelease(
				Effect.try({
					try: () => mkdtempSync(join(tmpdir(), "hh-stt-")),
					catch: () =>
						brokerPreEffectFault(
							"unavailable",
							{ reason: "stt_tempdir_failed" },
							"Failed to prepare STT workspace",
						),
				}),
				(tempDir) =>
					Effect.tryPromise({
						try: async () => {
							const ext = STT_MIME_EXTENSION[mimeType] ?? "wav";
							const audioPath = join(tempDir, `input.${ext}`);
							writeFileSync(audioPath, audio, { mode: 0o600 });
							const args = [
								whisperBinary,
								"-m",
								whisperModelPath,
								"-f",
								audioPath,
								"-oj",
								...(params.language !== undefined ? ["-l", params.language] : []),
							];
							const proc = Bun.spawn(args, {
								stdout: "pipe",
								stderr: "pipe",
							});
							let timedOut = false;
							let killTimer: ReturnType<typeof setTimeout> | undefined;
							let postKillTimer: ReturnType<typeof setTimeout> | undefined;
							const timer = setTimeout(() => {
								timedOut = true;
								try {
									proc.kill();
								} catch {}
								killTimer = setTimeout(() => {
									try {
										proc.kill("SIGKILL");
									} catch {}
								}, 250);
								killTimer.unref?.();
							}, timeoutMs);
							timer.unref?.();
							const readBoundedStream = async (
								stream: ReadableStream<Uint8Array>,
								maxWaitMs: number,
							): Promise<string> => {
								let drainTimer: ReturnType<typeof setTimeout> | undefined;
								try {
									return await Promise.race([
										new Response(stream).text(),
										new Promise<string>((resolve) => {
											drainTimer = setTimeout(() => {
												void stream.cancel().catch(() => {});
												resolve("");
											}, maxWaitMs);
											drainTimer.unref?.();
										}),
									]);
								} finally {
									if (drainTimer !== undefined) clearTimeout(drainTimer);
								}
							};
							try {
								const exitCode = await Promise.race([
									proc.exited,
									new Promise<number>((resolve) => {
										postKillTimer = setTimeout(() => resolve(-1), timeoutMs + 750);
										postKillTimer.unref?.();
									}),
								]);
								clearTimeout(timer);
								if (killTimer !== undefined) clearTimeout(killTimer);
								if (postKillTimer !== undefined) clearTimeout(postKillTimer);
								if (timedOut) {
									void proc.stdout.cancel().catch(() => {});
									void proc.stderr.cancel().catch(() => {});
									throw brokerPreEffectFault(
										"unavailable",
										{ reason: "whisper_cli_timeout" },
										`whisper-cli timed out after ${timeoutMs}ms`,
									);
								}
								const [stdoutText, stderrText] = await Promise.all([
									readBoundedStream(proc.stdout, 500),
									readBoundedStream(proc.stderr, 500),
								]);
								if (exitCode !== 0) {
									throw brokerPreEffectFault(
										"unavailable",
										{ reason: "whisper_cli_failed", exitCode },
										redactSttDiagnostic(`whisper-cli exited with ${exitCode}: ${stderrText}`),
									);
								}
								let rawJson = "";
								try {
									rawJson = readFileSync(`${audioPath}.json`, "utf8");
								} catch {
									rawJson = stdoutText;
								}
								const parsed = Schema.decodeUnknownSync(WhisperCliOutputSchema)(
									JSON.parse(rawJson),
								);
								const entries = parsed.transcription ?? [];
								const segments = entries.map((seg) => ({
									startMs: toMsSegment(seg.offsets?.from, false),
									endMs: toMsSegment(seg.offsets?.to, false),
									text: seg.text,
								}));
								const text = entries
									.map((seg) => seg.text)
									.join("")
									.trim();
								return {
									text,
									language: parsed.result?.language ?? params.language ?? "und",
									segments,
								};
							} finally {
								clearTimeout(timer);
								if (killTimer !== undefined) clearTimeout(killTimer);
								if (postKillTimer !== undefined) clearTimeout(postKillTimer);
							}
						},
						catch: (cause) =>
							cause &&
							typeof cause === "object" &&
							"_tag" in cause &&
							(cause as { _tag: unknown })._tag === "BrokerFault"
								? (cause as BrokerFault)
								: brokerPreEffectFault(
										"unavailable",
										{ reason: "whisper_cli_error" },
										redactSttDiagnostic(
											`Local whisper transcription failed: ${cause instanceof Error ? cause.message : String(cause)}`,
										),
									),
					}),
				(tempDir) =>
					Effect.sync(() => {
						rmSync(tempDir, { recursive: true, force: true });
					}),
			);

		const transcribe: CapabilitiesServicePort["transcribe"] = (params, body) =>
			Effect.gen(function* () {
				if (params.language !== undefined && !STT_LANGUAGE_RE.test(params.language)) {
					return yield* Effect.fail(
						brokerPreEffectFault(
							"invalid",
							{ reason: "invalid_language" },
							"Invalid transcription language tag",
						),
					);
				}
				if (
					params.model !== undefined &&
					(params.model.length === 0 ||
						params.model.length > 128 ||
						CONTROL_CHARACTER.test(params.model))
				) {
					return yield* Effect.fail(
						brokerPreEffectFault(
							"invalid",
							{ reason: "invalid_model" },
							"Invalid transcription model identifier",
						),
					);
				}
				const liveSttService = Option.getOrUndefined(yield* Effect.serviceOption(SttProvider));
				const sttService = liveSttService ?? defaultSttService;
				if (!sttService && options?.transcribeProvider) {
					return yield* options.transcribeProvider(params.blob ?? "", params.language);
				}
				const sttConfig = options?.stt;
				const hasHttp =
					typeof sttConfig?.endpointUrl === "string" && sttConfig.endpointUrl.trim().length > 0;
				const hasWhisper =
					typeof sttConfig?.whisperBinary === "string" &&
					sttConfig.whisperBinary.trim().length > 0 &&
					typeof sttConfig.whisperModelPath === "string" &&
					sttConfig.whisperModelPath.trim().length > 0;
				if (!sttService && !hasHttp && !hasWhisper) {
					return { unavailable: true as const };
				}
				const { audio, mimeType } = yield* decodeTranscribeAudio(params, body);
				if (sttService) {
					return yield* sttService.transcribe({
						audio,
						mimeType,
						...(params.language !== undefined ? { language: params.language } : {}),
						...(params.model !== undefined ? { model: params.model } : {}),
					});
				}
				if (hasHttp && sttConfig?.endpointUrl) {
					return yield* runHttpStt(sttConfig, sttConfig.endpointUrl, params, audio, mimeType);
				}
				if (hasWhisper && sttConfig?.whisperBinary && sttConfig.whisperModelPath) {
					return yield* runWhisperCliStt(
						sttConfig.whisperBinary,
						sttConfig.whisperModelPath,
						params,
						audio,
						mimeType,
						sttConfig.timeoutMs ?? STT_TIMEOUT_MS,
					);
				}
				return { unavailable: true as const };
			});

		const precheckRun: CapabilitiesServicePort["precheckRun"] = (params) =>
			options?.precheckProvider
				? options.precheckProvider(params.source, params.query, params.cursor)
				: Effect.fail(
						brokerPreEffectFault(
							"unavailable",
							{ reason: "precheck_provider_unconfigured", source: params.source },
							"No precheck provider is configured",
						),
					);

		const invokePersonal: CapabilitiesServicePort["invokePersonal"] = (op) =>
			Effect.gen(function* () {
				const adapter = personalMap.get(op.provider);
				if (!adapter) {
					return yield* Effect.fail(
						brokerPreEffectFault("unavailable", {
							provider: op.provider,
							reason: "adapter_not_mounted",
						}),
					);
				}
				return yield* adapter.invoke(op);
			});

		return {
			webSearch,
			webFetch,
			webStructured,
			gitCredential,
			transcribe,
			precheckRun,
			invokePersonal,
		} satisfies CapabilitiesServicePort;
	});
}
