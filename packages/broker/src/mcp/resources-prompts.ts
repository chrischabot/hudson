import type { BpMcpPromptsListResult, BpMcpResourcesListResult } from "@hudson/protocol/bp";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { brokerPreEffectFault } from "../errors.ts";
import type { makeServerOps } from "./servers.ts";
import type { McpManagerService, McpManagerState } from "./types.ts";

export function makeResourcePromptOps(
	state: McpManagerState,
	deps: Pick<ReturnType<typeof makeServerOps>, "requireServer" | "isServerAccessible">,
) {
	const resourcesList: McpManagerService["resourcesList"] = (params) =>
		Effect.gen(function* () {
			const map = yield* Ref.get(state.serversRef);
			const targets = params.server
				? [yield* deps.requireServer(params.server, params.threadId)]
				: Array.from(map.values()).filter(
						(s) => !s.suspended && deps.isServerAccessible(s, params.threadId),
					);
			const resources: (typeof BpMcpResourcesListResult.Type)["resources"][number][] = [];
			let nextCursor: string | undefined;
			for (const reg of targets) {
				if (!reg.transport.listResources) continue;
				const res = yield* reg.transport.listResources(params.cursor);
				for (const item of res.resources) {
					resources.push({
						server: reg.name,
						uri: item.uri,
						...(item.name !== undefined ? { name: item.name } : {}),
						...(item.mimeType !== undefined ? { mimeType: item.mimeType } : {}),
					});
				}
				if (res.nextCursor) nextCursor = res.nextCursor;
			}
			return {
				resources,
				...(nextCursor !== undefined ? { nextCursor } : {}),
			};
		});

	const resourcesRead: McpManagerService["resourcesRead"] = (params) =>
		Effect.gen(function* () {
			const reg = yield* deps.requireServer(params.server, params.threadId);
			if (!reg.transport.readResource) {
				return yield* Effect.fail(
					brokerPreEffectFault("unavailable", { server: params.server, reason: "no_resources" }),
				);
			}
			const read = yield* reg.transport.readResource(params.uri);
			return {
				state: "completed" as const,
				content: [{ type: "text", text: read.text }],
				isError: false,
				untrusted: true,
			};
		});

	const promptsList: McpManagerService["promptsList"] = (params) =>
		Effect.gen(function* () {
			const map = yield* Ref.get(state.serversRef);
			const prompts: (typeof BpMcpPromptsListResult.Type)["prompts"][number][] = [];
			for (const reg of map.values()) {
				if (
					reg.suspended ||
					!reg.transport.listPrompts ||
					!deps.isServerAccessible(reg, params.threadId)
				) {
					continue;
				}
				const list = yield* reg.transport.listPrompts();
				for (const p of list) {
					prompts.push({
						server: reg.name,
						name: p.name,
						...(p.description !== undefined ? { description: p.description } : {}),
						...(p.arguments !== undefined ? { arguments: [...p.arguments] } : {}),
					});
				}
			}
			return { prompts };
		});

	const promptsGet: McpManagerService["promptsGet"] = (params) =>
		Effect.gen(function* () {
			const reg = yield* deps.requireServer(params.server, params.threadId);
			if (!reg.transport.getPrompt) {
				return yield* Effect.fail(
					brokerPreEffectFault("unavailable", { server: params.server, reason: "no_prompts" }),
				);
			}
			const res = yield* reg.transport.getPrompt(params.name, params.arguments);
			return {
				messages: res.messages.map((m) => ({
					role: m.role,
					content: [...m.content],
				})),
			};
		});

	const complete: McpManagerService["complete"] = (params) =>
		Effect.gen(function* () {
			const reg = yield* deps.requireServer(params.server, params.threadId);
			if (!reg.transport.complete) {
				return { values: [], hasMore: false };
			}
			const res = yield* reg.transport.complete(params.ref, params.argument);
			return { values: [...res.values], hasMore: res.hasMore };
		});

	return {
		resourcesList,
		resourcesRead,
		promptsList,
		promptsGet,
		complete,
	};
}
