import type { ToolRuntimePorts } from "@hudson/agent/tools";
import type { RegisteredTool } from "@hudson/agent/types";
import * as Effect from "effect/Effect";
import type { RunnerPortMount } from "./context.ts";

const SETTINGS_TOOLS: ReadonlySet<string> = new Set(["access_set", "rules_set", "preauth_set"]);

export const mountSettingsPorts: RunnerPortMount = (context) =>
	context.policy !== undefined ? { settings: context.policy.settings } : {};

export const settingsTools = (ports: ToolRuntimePorts): Effect.Effect<readonly RegisteredTool[]> =>
	ports.settings === undefined
		? Effect.succeed([])
		: Effect.promise(() => import("@hudson/agent/tools")).pipe(
				Effect.map(({ createAllFixedTools }) =>
					createAllFixedTools(ports).filter((tool) => SETTINGS_TOOLS.has(tool.name)),
				),
			);
