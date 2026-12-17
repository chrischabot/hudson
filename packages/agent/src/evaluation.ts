import type { evaluationCases } from "@hudson/protocol/executive-evals";
import * as Effect from "effect/Effect";
import {
	executiveMount,
	executiveReadTools,
	quarantinedReaderInstructions,
} from "./executive-tools.ts";
import { composePromptWithLeading, registerRuntimeKind } from "./prompts.ts";
import { createCoreLocalTools, makeToolRegistry } from "./tools.ts";

import type { AgentKind } from "./types.ts";

export async function evaluationTools(kind: AgentKind) {
	registerRuntimeKind(kind);
	const ceiling = executiveMount(kind);
	const frontstage = kind === "chief" || kind === "manager";
	const offline = () => Effect.die("Evaluation has no tool executor");
	const core = createCoreLocalTools(
		ceiling === undefined
			? { ordinaryHelpers: true }
			: ceiling.includes("call_tool")
				? { discovery: offline }
				: undefined,
		frontstage,
		kind === "errand",
	);
	const extra = ceiling?.length ? executiveReadTools(offline) : [];
	return Effect.runPromise(
		makeToolRegistry({
			initialTools: [...core, ...extra],
			...(ceiling !== undefined ? { allowedNames: ceiling } : {}),
			residentBudget: { frontstagePresentation: frontstage },
		}).pipe(Effect.flatMap((registry) => registry.listExposed())),
	);
}

export async function executiveEvaluationContract(
	role: (typeof evaluationCases)[number]["role"],
	model: string,
) {
	if (role === "quarantined_reader")
		return { instructions: quarantinedReaderInstructions, tools: [] };
	if (executiveMount(role) === undefined)
		throw new Error(`No executive mount configured for role: ${role}`);
	const tools = (await evaluationTools(role)).map((t) => ({
		name: t.name,
		type: t.kind,
		description: t.description,
		parameters: t.parameters ?? {},
		strict: t.strict ?? false,
	}));
	const composed = composePromptWithLeading({
		release: "1.0.0",
		kind: role,
		model: { id: model, family: "gpt-5", contextWindow: 128000 },
		mount: tools.map((t) => t.name),
	});
	return { instructions: composed.pin.sections.map((s) => s.text).join("\n\n"), tools };
}
