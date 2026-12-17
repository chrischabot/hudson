import { THINKING_LEVELS } from "@hudson/protocol/harness-models";
import applyPatchGrammar from "../../vendor/codex/apply_patch.lark" with { type: "text" };
import type { ToolReplayClass } from "../types.ts";

export function vendoredGrammar(asset: string): string {
	const attribution =
		/^\/\/ Copied from [^\n]+\n\/\/ Licence: [^\n]+\n\/\/ Modified by the Hudson authors\.\n/u.exec(
			asset,
		);
	if (!attribution) {
		throw new Error("Missing provenance header in the vendored grammar.");
	}
	return asset.slice(attribution[0].length);
}

export const APPLY_PATCH_LARK_GRAMMAR: string = vendoredGrammar(applyPatchGrammar);

export function closedObject(
	properties: Record<string, unknown>,
	required?: readonly string[],
): Record<string, unknown> {
	return {
		type: "object",
		properties,
		...(required && required.length > 0 ? { required: [...required] } : {}),
		additionalProperties: false,
	};
}

export const STR = { type: "string" } as const;
export const BOOL = { type: "boolean" } as const;
export const NUM = { type: "number" } as const;
export const INT = { type: "integer" } as const;
export const POS_INT = { type: "integer", minimum: 1 } as const;
export const NON_NEG_INT = { type: "integer", minimum: 0 } as const;
export const STR_ARRAY = { type: "array", items: STR } as const;
export const HELPER_PARAMETERS = {
	message: STR,
	task_name: STR,
	agent_type: {
		type: "string",
		enum: ["explorer", "worker", "reviewer", "verifier", "specialist"],
	},
};
export const EMPTY_OBJ = closedObject({});
export const REASONING_EFFORT_PARAM = {
	type: "string",
	enum: THINKING_LEVELS,
	description: "Child reasoning effort (default: high; e.g. medium for writing, xhigh for coding).",
} as const;

export const BROWSER_TARGET_FIELDS: Record<string, unknown> = {
	tab: STR,
	target: STR,
};

export function resolveWriteStdinReplay(args: Record<string, unknown>): ToolReplayClass {
	if (args.terminate === true) return "idempotent";
	if (typeof args.chars === "string" && args.chars.length > 0) return "unrepeatable";
	return "read";
}

export function resolveBrowserSettingsReplay(args: Record<string, unknown>): ToolReplayClass {
	return args.set !== undefined ? "unrepeatable" : "read";
}

export const TEAM_PARAMETERS = {
	contract_timeout_s: {
		type: "integer",
		minimum: 1,
		maximum: 86400,
		description: "Lifetime in seconds from reservation (default 24h; aborts on expiry).",
	},
	stage: { type: "string", enum: ["build", "integrate", "review"] },
	slot: POS_INT,
	inputs: STR_ARRAY,
};
