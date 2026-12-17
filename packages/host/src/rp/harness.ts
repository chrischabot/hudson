import * as Effect from "effect/Effect";
import { mapStoreErr } from "../call-support.ts";
import type { RpDaemonDispatcherDeps, RpHandlers } from "./context.ts";

export const makeHarnessHandlers = (deps: RpDaemonDispatcherDeps): RpHandlers => {
	return {
		"harness.orchestrate.info": () =>
			Effect.gen(function* () {
				const harnesses = deps.discoverHarnesses ? deps.discoverHarnesses() : [];
				const threads = yield* deps.store
					.read((tx) => tx.all<Record<string, unknown>>("SELECT * FROM threads"))
					.pipe(Effect.mapError(mapStoreErr));
				const chief = threads.find((t) => t.kind === "chief");
				return {
					hostId: deps.identity.hostId,
					facts: { platform: process.platform, arch: process.arch },
					harnesses,
					workspaces: [],
					projects: [],
					settings: {},
					inferenceProfiles: [],
					usageRows: [],
					chiefThreadId: typeof chief?.thread_id === "string" ? chief.thread_id : null,
				};
			}),
		"harness.orchestrate.inventory": () =>
			Effect.gen(function* () {
				const threads = yield* deps.store
					.read((tx) =>
						tx.all<Record<string, unknown>>(
							"SELECT thread_id, title, kind, lifecycle, harness, model_id, directory_path, updated_ms FROM threads ORDER BY updated_ms DESC",
						),
					)
					.pipe(Effect.mapError(mapStoreErr));
				return { threads };
			}),
	};
};
