import type { BpCallOutcome } from "@hudson/protocol/bp";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import {
	isMcpToolAllowedForModel,
	type McpManagerService,
	type McpManagerState,
	mcpToolPolicyRefusal,
	type RegisteredMcpServer,
} from "./types.ts";

type SearchResult = { title: string; url: string; snippet: string };
const record = (obj: unknown): obj is Record<string, unknown> =>
	typeof obj === "object" && obj !== null && !Array.isArray(obj);

const text = (...values: unknown[]) =>
	values.find((value): value is string => typeof value === "string" && value.trim() !== "");

function heading(hierarchy: unknown) {
	if (!record(hierarchy)) return;
	for (let level = 6; level >= 0; level--) {
		const value = text(hierarchy[`lvl${level}`]);
		if (value) return value;
	}
}

function results(payload: unknown, limit: number) {
	const list = record(payload) ? (payload.results ?? payload.hits) : payload;
	if (!Array.isArray(list)) return;
	const rows: SearchResult[] = [];
	for (const item of list) {
		if (!record(item) || typeof item.url !== "string") return;
		const parsed = URL.parse(item.url);
		if (
			!parsed ||
			!["http:", "https:"].includes(parsed.protocol) ||
			parsed.username ||
			parsed.password
		)
			return;
		rows.push({
			url: item.url,
			title: text(item.title, item.name) ?? heading(item.hierarchy) ?? item.url,
			snippet: text(item.snippet, item.description, item.content, item.text) ?? "",
		});
		if (rows.length >= limit) break;
	}
	return rows;
}

function searchResults(response: Extract<BpCallOutcome, { state: "completed" }>, limit: number) {
	const structured = results(response.structured, limit);
	if (structured) return structured;
	const rows: SearchResult[] = [];
	for (const block of response.content) {
		if (block.type !== "text") continue;
		try {
			const data: unknown = JSON.parse(block.text);
			const found = results(record(data) && data.url ? [data] : data, limit);
			if (found) rows.push(...found);
			if (found?.length === 0 && response.content.length === 1) return [];
		} catch {}
	}
	return rows.length ? rows.slice(0, limit) : undefined;
}

export function makeMcpWebSearch(
	state: McpManagerState,
	call: McpManagerService["call"],
	isAccessible: (server: RegisteredMcpServer, threadId: string) => boolean,
): McpManagerService["webSearch"] {
	const failed = (
		message: string,
		errorClass: "unavailable" | "denied" | "invalid_arguments" = "unavailable",
	): BpCallOutcome => ({ state: "failed", errorClass, message });
	return (params) =>
		Effect.gen(function* () {
			const { threadId, callId, query, maxResults } = params;
			if (!query.trim() || maxResults < 1 || maxResults > 10)
				return failed("Supply a query and request between 1 and 10 results.", "invalid_arguments");
			const candidates = [];
			for (const reg of (yield* Ref.get(state.serversRef)).values()) {
				const binding = reg.entry.webSearch;
				if (
					!binding ||
					reg.suspended ||
					!isAccessible(reg, threadId) ||
					reg.entry.exposure === "hidden"
				)
					continue;
				const { tool } = binding;
				const target = reg.tools.find((t) => t.name === tool);
				if (
					!target ||
					target.readOnly === false ||
					!isMcpToolAllowedForModel(target) ||
					mcpToolPolicyRefusal(reg.entry, tool)
				)
					continue;
				const cardId = `mcp:${reg.name}/${tool}`;
				const refusal = yield* state.catalogue.evaluateViewAccess({
					threadId,
					cardId,
					name: `${reg.name}__${tool}`,
					namespace: reg.name,
					sourceId: reg.sourceId,
					toolName: tool,
				});
				if (!refusal) candidates.push({ reg, binding, cardId });
			}
			const choice = candidates[0];
			if (!choice) return failed("No web search provider is configured for this thread.");
			if (candidates.length > 1)
				return failed(
					"More than one web search provider is available. Select one in the MCP settings or invoke a specific search tool.",
				);
			const { reg, binding, cardId } = choice;
			const args: Record<string, string | number> = { [binding.queryParameter ?? "query"]: query };
			if (binding.limitParameter) args[binding.limitParameter] = maxResults;
			const reply = yield* call(
				{
					threadId,
					callId,
					cardId,
					server: reg.name,
					tool: binding.tool,
					origin: "model",
					args,
					argsDigest: sha256Hex(canonicalJson(args)),
				},
				reg.ownerRunnerId ?? "web.search",
			);
			if (reply.state !== "completed" || reply.isError) return reply;
			const rows = searchResults(reply, maxResults);
			if (!rows) return failed("The web search provider returned no readable list of URLs.");
			return {
				state: "completed" as const,
				content: [{ type: "text" as const, text: JSON.stringify(rows) }],
				structured: { query, results: rows },
				isError: false,
				untrusted: true,
			};
		}).pipe(
			Effect.catch((error) =>
				Effect.succeed(failed(error.message, error.code === "denied" ? "denied" : "unavailable")),
			),
		);
}
