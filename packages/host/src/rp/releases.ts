import type { ReleaseAdvisory } from "@hudson/protocol/release";
import { rpMethodTable } from "@hudson/protocol/rp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "../errors.ts";
import type { RpDaemonDispatcherDeps, RpHandlers } from "./context.ts";

const MatchParams = rpMethodTable["release.advisories.match"]?.params as Schema.Decoder<
	{
		readonly capabilities: readonly ReleaseAdvisory[];
		readonly installed?: readonly ReleaseAdvisory[];
	},
	never
>;

export const makeReleaseHandlers = (deps: RpDaemonDispatcherDeps): RpHandlers => {
	const releases = deps.releases;
	if (!releases) return {};
	return {
		"release.advisories.match": (call) =>
			Effect.gen(function* () {
				if (call.connection.getRunnerInfo()?.mode !== "work")
					return yield* new HostCallError({
						code: "forbidden",
						message: "Only a thread's work runner asks for release advisories.",
					});
				if (call.body.byteLength > 0)
					return yield* new HostCallError({
						code: "invalid",
						message: "An advisory match carries no body.",
					});
				const { capabilities, installed = [] } = yield* Schema.decodeUnknownEffect(MatchParams)(
					call.params,
				).pipe(
					Effect.mapError(
						(error) => new HostCallError({ code: "invalid", message: error.message }),
					),
				);
				return { advisories: yield* releases.matchAdvisories([...capabilities, ...installed]) };
			}),
	};
};
