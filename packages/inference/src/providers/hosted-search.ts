import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { mintUuidv7 } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import { InferenceFailure, type InferenceRequest } from "../types.ts";
import { isPlainRecord } from "./common.ts";
import type { RunnerDaemonPort } from "./runner-session.ts";

interface SearchItem {
	readonly outcome: "done" | "failed" | "unknown";
	readonly argsDigest: string;
}

export interface HostedSearchBinding {
	readonly threadId: string;
	readonly daemon: () => RunnerDaemonPort | undefined;
	readonly offer: (conversation: string, enabled: boolean) => void;
}

function searchObserver(port: RunnerDaemonPort, thread: string, conversation: string) {
	const items = new Map<string, SearchItem>();
	const note = (item: unknown) => {
		if (
			!isPlainRecord(item) ||
			item.type !== "web_search_call" ||
			typeof item.id !== "string" ||
			!item.id ||
			item.id.length > 512
		)
			return;
		const before = items.get(item.id);
		const outcome =
			item.status === "completed" ? "done" : item.status === "failed" ? "failed" : "unknown";
		if (before && outcome === "unknown") return;
		items.set(item.id, {
			outcome,
			argsDigest:
				item.action === undefined && before
					? before.argsDigest
					: sha256Hex(
							canonicalJson([thread, conversation, "openai", item.id, item.action ?? null]),
						),
		});
	};
	const observe = (type: string, event: Record<string, unknown>) => {
		if (type === "response.output_item.added" || type === "response.output_item.done")
			note(event.item);
		if (
			(type === "response.completed" ||
				type === "response.incomplete" ||
				type === "response.failed") &&
			isPlainRecord(event.response) &&
			Array.isArray(event.response.output)
		) {
			for (const item of event.response.output) note(item);
		}
	};
	const failed = () =>
		new InferenceFailure({
			code: "provider_error",
			message: "The host could not record hosted web search activity.",
			fatal: true,
			retryOwner: "none",
		});
	const flush = Effect.gen(function* () {
		for (const [itemId, item] of items) {
			const requestId = yield* mintUuidv7;
			const result = yield* port
				.call("inference.hostedSearch.audit", {
					conversation,
					itemId,
					...item,
					requestId,
					preview: "Hosted web search",
				})
				.pipe(Effect.mapError(failed));
			const ack = result.header.result;
			if (!isPlainRecord(ack) || ack.recorded !== true) return yield* failed();
			items.delete(itemId);
		}
	});
	return { observe, flush };
}

export type HostedSearchObserver = ReturnType<typeof searchObserver>;

export const prepareHostedSearch = (
	binding: HostedSearchBinding,
	request: InferenceRequest,
	qualified: boolean,
) =>
	Effect.gen(function* () {
		if (request.purpose !== "turn" || !request.sessionId?.startsWith(`${binding.threadId}:`))
			return;
		const conversation = request.sessionId.slice(binding.threadId.length + 1);
		if (!/^[1-9]\d{0,15}$/u.test(conversation)) return;
		binding.offer(conversation, false);
		const daemon = binding.daemon();
		if (
			!qualified ||
			!daemon ||
			!request.tools?.some((tool) => tool.name === "call_tool") ||
			request.toolChoice === "none"
		)
			return;
		const reply = yield* daemon.call("inference.hostedSearch.settings", {}).pipe(Effect.option);
		const settings = reply._tag === "Some" ? reply.value.header.result : undefined;
		if (!isPlainRecord(settings) || settings.enabled !== true) return;
		binding.offer(conversation, true);
		return searchObserver(daemon, binding.threadId, conversation);
	});

export function withHostedSearch(request: InferenceRequest): InferenceRequest {
	return {
		...request,
		tools: [
			...(request.tools ?? []).filter(
				(tool) => tool.name !== "web_search" && tool.hostedType !== "web_search",
			),
			{
				kind: "hosted",
				name: "web_search",
				description: "Search the web.",
				hostedType: "web_search",
			},
		],
	};
}
