import { rpMethodTable } from "@hudson/protocol/rp";
import type { RpFaultError, RpReply } from "@hudson/runner/rp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { runnerBroker } from "./runner-ports/broker.ts";
import type { RunnerPortContext } from "./runner-ports/context.ts";

type PromptRequest = {
	readonly method: "mcp.prompts.list" | "mcp.prompts.get" | "mcp.complete";
	readonly params: { readonly threadId: string } & Record<string, unknown>;
};

const contract = rpMethodTable["thread.mcpPrompt"];
const decodePromptRequest = Schema.decodeUnknownEffect(contract?.params as Schema.Codec<unknown>);
const decodePromptResult = Schema.decodeUnknownEffect(contract?.result as Schema.Codec<unknown>);

export const makeMcpPromptRequests = (ctx: {
	readonly ports: RunnerPortContext;
	readonly invalidParams: (message: string) => RpFaultError;
	readonly makeRpFault: (
		code: number,
		message: string,
		data: { readonly code: string; readonly detail?: unknown },
	) => RpFaultError;
}): Readonly<Record<string, (params: unknown) => Effect.Effect<RpReply, RpFaultError>>> => {
	const refused = (error: unknown) => {
		const fault = error as { code?: unknown; message?: unknown; detail?: unknown };
		return ctx.makeRpFault(
			-32000,
			typeof fault.message === "string" ? fault.message : "The broker refused the MCP request.",
			{
				code: typeof fault.code === "string" ? fault.code : "failed",
				...(fault.detail !== undefined ? { detail: fault.detail } : {}),
			},
		);
	};
	return {
		"thread.mcpPrompt": (params) =>
			Effect.gen(function* () {
				const request = (yield* decodePromptRequest(params).pipe(
					Effect.mapError(() => ctx.invalidParams("Invalid MCP prompt request")),
				)) as PromptRequest;
				const broker = runnerBroker(ctx.ports);
				if (!broker || request.params.threadId !== broker.threadId)
					return yield* ctx.makeRpFault(
						-32000,
						broker
							? "The MCP prompt request names a different thread."
							: "This runner has no broker, so MCP prompts are unavailable.",
						{ code: broker ? "forbidden" : "unavailable" },
					);
				const viewId = yield* broker.viewId(request.method).pipe(Effect.mapError(refused));
				const reply = yield* broker
					.request(request.method, request.method, { ...request.params, viewId })
					.pipe(Effect.mapError(refused));
				const result = yield* decodePromptResult(reply.result).pipe(
					Effect.mapError(() =>
						ctx.makeRpFault(-32000, "The MCP server returned a malformed reply.", {
							code: "failed",
						}),
					),
				);
				return { result };
			}),
	};
};
