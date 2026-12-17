import { readFile } from "node:fs/promises";
import type { makeProfileFences, makeRunnerResponsesProvider } from "@hudson/inference/providers";
import type { InferenceProviderService } from "@hudson/inference/types";
import type { InferenceProfileId, ThreadId } from "@hudson/protocol/ids";
import { SqlError } from "@hudson/shared/sql";
import type { ThreadMetaRow } from "@hudson/store/journal";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { decodeCatalogue, type WorkRuntimeState } from "./types.ts";
import type { TurnAudience } from "./work-foreground.ts";

export function buildWorkProvider(input: {
	readonly replayPath: string | undefined;
	readonly inferenceBaseURL: string | undefined;
	readonly socketPath: string | undefined;
	readonly fences: ReturnType<typeof makeProfileFences>;
	readonly makeRunnerResponsesProvider: typeof makeRunnerResponsesProvider;
	readonly profileId: InferenceProfileId | undefined;
	readonly hostId: string;
	readonly runnerInstanceId: string;
	readonly threadId: ThreadId;
	readonly metaKind: ThreadMetaRow["kind"];
	readonly boundRole: string;
	readonly state: WorkRuntimeState;
	readonly invalidateAssignedMount: Effect.Effect<void>;
	readonly audience: Effect.Effect<TurnAudience>;
}): Effect.Effect<InferenceProviderService, unknown> {
	return Effect.gen(function* () {
		const replayPath = input.replayPath;
		const daemon = () => {
			const session = input.state.session;
			if (!session) return;
			return {
				call: (method: string, params: Record<string, unknown>) =>
					method === "credential.token" ||
					method === "inference.capabilities" ||
					method === "inference.hostedSearch.settings"
						? session.retryDisconnectedCall(method, params)
						: session.call(method, params),
			};
		};
		const rawProvider = replayPath
			? yield* Effect.tryPromise(async () => {
					const replay = await import("@hudson/inference/replay");
					return replay.makeReplayProvider(JSON.parse(await readFile(replayPath, "utf8")));
				}).pipe(
					Effect.flatten,
					Effect.map((handle) => handle.provider),
				)
			: input.makeRunnerResponsesProvider({
					...(input.inferenceBaseURL ? { baseURL: input.inferenceBaseURL } : {}),
					...(input.socketPath
						? {
								catalogue: {
									capabilitiesForModel: (slug: string) =>
										Effect.fromOption(Option.fromNullishOr(daemon())).pipe(
											Effect.flatMap((port) =>
												port.call("inference.capabilities", { model: slug }),
											),
											Effect.flatMap((reply) =>
												Effect.fromOption(decodeCatalogue(reply.header.result)),
											),
											Effect.mapBoth({
												onFailure: () =>
													new SqlError({ message: "Cannot read host capability catalogue" }),
												onSuccess: (data) => data.capabilities,
											}),
										),
								},
							}
						: {}),
					profileId: input.profileId ?? undefined,
					hostId: input.hostId,
					runnerInstanceId: input.runnerInstanceId,
					threadId: input.threadId,
					leaseClass: input.metaKind === "direct" ? "interactive" : "principal",
					fences: input.fences,
					audience: input.audience,
					agentKind: input.boundRole,
					...(input.metaKind === "direct" && input.boundRole === "assistant"
						? {
								offerHostedSearch: (conversation: string, enabled: boolean) => {
									input.state.hostedConversation = enabled ? conversation : undefined;
								},
							}
						: {}),
					daemon,
				});
		return {
			provider: rawProvider.provider,
			complete: (request) =>
				input.invalidateAssignedMount.pipe(
					Effect.andThen(rawProvider.complete(request)),
					Effect.ensuring(input.invalidateAssignedMount),
				),
			stream: (request) =>
				Stream.unwrap(
					input.invalidateAssignedMount.pipe(
						Effect.as(
							rawProvider.stream(request).pipe(Stream.ensuring(input.invalidateAssignedMount)),
						),
					),
				),
		};
	});
}
