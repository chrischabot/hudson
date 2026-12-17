import * as Effect from "effect/Effect";
import type { RunnerPortMount } from "./context.ts";

export const mountPresentationPorts: RunnerPortMount = ({ ToolExecutionError }) => ({
	presentation: (name, args) =>
		Effect.gen(function* () {
			if (name === "ui_render") {
				const { validateHudsonUiSpec } = yield* Effect.promise(
					() => import("@hudson/shared/ui-catalog"),
				);
				const spec = validateHudsonUiSpec(JSON.parse(String(args.spec)));
				if (!spec.ok)
					return yield* new ToolExecutionError({
						code: "invalid_arguments",
						toolName: name,
						message: spec.errors.join(" ").slice(0, 1024),
					});
			}
			return {
				content: [{ type: "text", text: "Presented in the owner room." }],
				structured: { presentation: name, ...args },
			};
		}),
});
