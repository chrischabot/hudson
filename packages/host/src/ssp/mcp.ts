import { PrincipalIdString, UuidV7 } from "@hudson/protocol/ids";
import { AppCallRequest } from "@hudson/protocol/shapes";
import { deriveUuidv7ForCause } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "../errors.ts";
import type { SspDeps, SspHandler, SspHandlers } from "./context.ts";
import { callThreadRunner } from "./runner-call.ts";

const decodeAppRequest = Schema.decodeUnknownEffect(AppCallRequest);

export const makeMcpHandlers = (deps: SspDeps): SspHandlers => {
	const throughRunner =
		(method: "mcp.prompts.list" | "mcp.prompts.get" | "mcp.complete"): SspHandler =>
		({ params }) =>
			Effect.gen(function* () {
				if (typeof params.threadId !== "string" || params.threadId.length === 0)
					return yield* new HostCallError({ code: "invalid", message: "A threadId is required." });
				return yield* callThreadRunner(deps, params.threadId, "thread.mcpPrompt", {
					method,
					params,
				});
			});
	const appsRequest: SspHandler = ({ req, params, reqId }) =>
		Effect.gen(function* () {
			const parsed = yield* decodeAppRequest(params).pipe(
				Effect.mapError(
					() =>
						new HostCallError({
							code: "invalid",
							message: "Invalid apps.request parameters.",
						}),
				),
			);
			const requestId = Schema.is(UuidV7)(reqId)
				? reqId
				: yield* deriveUuidv7ForCause(
						1,
						"hudson/apps/request",
						parsed.threadId,
						reqId || crypto.randomUUID(),
					).pipe(
						Effect.mapError(
							() =>
								new HostCallError({
									code: "invalid",
									message: "Could not derive request identity for apps.request.",
								}),
						),
					);
			const owner = req.isOwnerSocket
				? "local"
				: Schema.is(PrincipalIdString)(deps.identity.principalId)
					? deps.identity.principalId
					: "local";
			return yield* callThreadRunner(deps, parsed.threadId, "thread.viewAction", {
				requestId,
				owner,
				request: parsed,
			});
		});
	return {
		"mcp.prompts.list": throughRunner("mcp.prompts.list"),
		"mcp.prompts.get": throughRunner("mcp.prompts.get"),
		"mcp.complete": throughRunner("mcp.complete"),
		"apps.request": appsRequest,
	};
};
