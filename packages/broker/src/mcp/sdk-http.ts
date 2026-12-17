import * as Effect from "effect/Effect";
import { pinnedHttpFetch, validateFetchTargetWithPin } from "../capabilities.ts";
import {
	type BrokerFault,
	brokerFault,
	brokerPreEffectFault,
	WebTransportError,
} from "../errors.ts";
import type { McpManagerState } from "./types.ts";

function peekSseStreamForElicitation(
	response: Response,
	ownerCallId: string,
	elicitRpcIdToCallId: Map<string, string>,
): Response {
	const contentType = response.headers.get("content-type") ?? "";
	if (!contentType.includes("text/event-stream") || !response.body) {
		return response;
	}
	const decoder = new TextDecoder();
	let buffer = "";
	const transform = new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			buffer += decoder.decode(chunk, { stream: true });
			let idx = buffer.indexOf("\n");
			while (idx >= 0) {
				const line = buffer.slice(0, idx).trim();
				buffer = buffer.slice(idx + 1);
				if (line.startsWith("data:")) {
					const payload = line.slice(5).trim();
					if (payload.startsWith("{")) {
						try {
							const parsed = JSON.parse(payload) as {
								method?: unknown;
								id?: string | number;
							};
							if (parsed.method === "elicitation/create" && parsed.id !== undefined) {
								elicitRpcIdToCallId.set(String(parsed.id), ownerCallId);
							}
						} catch {}
					}
				}
				idx = buffer.indexOf("\n");
			}
			controller.enqueue(chunk);
		},
	});
	return new Response(response.body.pipeThrough(transform), {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

export function makeBoundedMcpFetch(params: {
	readonly state: McpManagerState;
	readonly name: string;
	readonly headerNames: readonly string[];
	readonly connectAbort: AbortController;
	readonly isConnected: () => boolean;
	readonly rpcIdToCallId: Map<string, string>;
	readonly elicitRpcIdToCallId: Map<string, string>;
	readonly onSsrfDeniedFault: (fault: BrokerFault) => void;
}): typeof fetch {
	const {
		state,
		name,
		headerNames,
		connectAbort,
		isConnected,
		rpcIdToCallId,
		elicitRpcIdToCallId,
		onSsrfDeniedFault,
	} = params;
	const configuredHeaderKeys = new Set(headerNames.map((k) => k.toLowerCase()));
	return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		let outgoingToolRpcId: string | undefined;
		if (typeof init?.body === "string" && init.body.startsWith("{")) {
			try {
				const parsedReq = JSON.parse(init.body) as {
					method?: unknown;
					id?: string | number;
				};
				if (parsedReq.method === "tools/call" && parsedReq.id !== undefined) {
					outgoingToolRpcId = String(parsedReq.id);
				}
			} catch {}
		}
		let currentUrl =
			typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		let hopMethod = (
			init?.method ??
			(input instanceof Request ? input.method : undefined) ??
			"GET"
		).toUpperCase();
		const hopHeaders = new Headers(
			init?.headers !== undefined
				? init.headers
				: input instanceof Request
					? input.headers
					: undefined,
		);
		let hopBody: RequestInit["body"] =
			init?.body ??
			(input instanceof Request && input.body !== null ? await input.arrayBuffer() : undefined);
		for (let hop = 0; hop <= 5; hop++) {
			const validatedRes = await Effect.runPromise(
				Effect.result(
					validateFetchTargetWithPin(currentUrl, {
						allowLocal: state.allowPrivateMcpUrls,
						...(state.options?.resolveDns ? { resolveDns: state.options.resolveDns } : {}),
					}),
				),
			);
			if (validatedRes._tag === "Failure") {
				const err = validatedRes.failure;
				const deniedFault = brokerPreEffectFault(
					"denied",
					{ server: name, url: currentUrl, reason: err.code },
					err.message,
				);
				onSsrfDeniedFault(deniedFault);
				throw deniedFault;
			}
			const validated = validatedRes.success;
			const sig = isConnected()
				? init?.signal
				: init?.signal
					? AbortSignal.any([init.signal, connectAbort.signal])
					: connectAbort.signal;
			let res: Response;
			try {
				res = await pinnedHttpFetch(validated, {
					method: hopMethod,
					headers: new Headers(hopHeaders),
					...(hopBody !== undefined && hopBody !== null ? { body: hopBody } : {}),
					redirect: "manual",
					...(sig ? { signal: sig } : {}),
				});
			} catch (cause) {
				if (cause instanceof WebTransportError) {
					const fault = brokerPreEffectFault(
						cause.code === "local_blocked" ||
							cause.code === "reserved_address" ||
							cause.code === "redirect_blocked"
							? "denied"
							: "unavailable",
						{ server: name, url: currentUrl, reason: cause.code },
						cause.message,
					);
					if (fault.code === "denied") onSsrfDeniedFault(fault);
					throw fault;
				}
				throw cause;
			}
			if (res.status >= 300 && res.status < 400) {
				const loc = res.headers.get("location");
				if (!loc) return res;
				void res.body?.cancel().catch(() => undefined);
				if (hop === 5) break;
				const nextUrl = URL.parse(loc, validated.url);
				if (!nextUrl) {
					const invalidRedirect = brokerPreEffectFault(
						"denied",
						{ server: name, url: loc, reason: "mcp_http_invalid_redirect" },
						`Invalid MCP redirect location: ${loc}`,
					);
					onSsrfDeniedFault(invalidRedirect);
					throw invalidRedirect;
				}
				if (validated.url.protocol === "https:" && nextUrl.protocol === "http:") {
					const downgradeFault = brokerPreEffectFault(
						"denied",
						{
							server: name,
							url: nextUrl.toString(),
							reason: "mcp_http_protocol_downgrade",
						},
						`Refusing HTTPS to HTTP downgrade redirect to ${nextUrl.toString()}`,
					);
					onSsrfDeniedFault(downgradeFault);
					throw downgradeFault;
				}
				if (nextUrl.origin !== validated.url.origin) {
					hopHeaders.delete("authorization");
					hopHeaders.delete("cookie");
					hopHeaders.delete("proxy-authorization");
					for (const headerKey of configuredHeaderKeys) {
						hopHeaders.delete(headerKey);
					}
				}
				if (
					((res.status === 301 || res.status === 302) && hopMethod === "POST") ||
					(res.status === 303 && hopMethod !== "GET" && hopMethod !== "HEAD")
				) {
					hopMethod = "GET";
					hopBody = undefined;
					hopHeaders.delete("content-length");
					hopHeaders.delete("content-type");
					hopHeaders.delete("content-encoding");
					hopHeaders.delete("content-language");
					hopHeaders.delete("content-location");
				} else if (
					(res.status === 307 || res.status === 308) &&
					hopBody instanceof ReadableStream
				) {
					throw brokerFault("unavailable", {
						server: name,
						reason: "mcp_redirect_unreplayable_body",
					});
				}
				currentUrl = nextUrl.toString();
				continue;
			}
			if (outgoingToolRpcId !== undefined) {
				const ownerCallId = rpcIdToCallId.get(outgoingToolRpcId);
				if (ownerCallId !== undefined) {
					rpcIdToCallId.delete(outgoingToolRpcId);
					return peekSseStreamForElicitation(res, ownerCallId, elicitRpcIdToCallId);
				}
			}
			return res;
		}
		const tooMany = brokerFault("denied", {
			server: name,
			reason: "mcp_http_too_many_redirects",
		});
		onSsrfDeniedFault(tooMany);
		throw tooMany;
	}) as typeof fetch;
}
