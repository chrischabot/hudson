import type { FixedToolName, ToolReplayClass } from "../types.ts";
import { BROWSER_TOOL_SPECS } from "./catalogue-browser.ts";
import { buildCoreAndWorkspaceToolSpecs } from "./catalogue-core.ts";
import { INTEGRATION_TOOL_SPECS } from "./catalogue-integrations.ts";
import type { FixedToolSpec } from "./types.ts";

function resolveCallToolReplay(args: Record<string, unknown>): ToolReplayClass {
	const name = typeof args.name === "string" ? args.name : "";
	const catalogue = FIXED_TOOL_CATALOGUE as Readonly<Record<string, FixedToolSpec | undefined>>;
	const target = catalogue[name];
	return target?.replay === "unrepeatable" ? "unrepeatable" : "idempotent";
}

export const FIXED_TOOL_CATALOGUE: Readonly<Record<FixedToolName, FixedToolSpec>> = {
	...buildCoreAndWorkspaceToolSpecs(resolveCallToolReplay),
	...BROWSER_TOOL_SPECS,
	...INTEGRATION_TOOL_SPECS,
};
