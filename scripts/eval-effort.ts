import {
	ModelSelectionRequestSchema,
	NATIVE_OPENAI_MODELS,
	normalizeModelSelection,
	OPTIONAL_ANTHROPIC_MODELS,
	OPTIONAL_GOOGLE_MODELS,
	THINKING_LEVELS,
	type ThinkingLevel,
} from "@hudson/protocol/harness-models";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { executiveReadTools } from "../packages/agent/src/executive-tools.ts";
import { createCoreLocalTools } from "../packages/agent/src/tools.ts";
import {
	finalizeOpenAIResponsesRequest,
	makeAnthropicMessagesProvider,
	makeGoogleGeminiProvider,
	SHIPPED_MODELS,
} from "../packages/inference/src/index.ts";

import { checkUnhobblingGuards } from "./eval-unhobbling.ts";

export interface EffortFinding {
	readonly check: string;
	readonly message: string;
}

const ALL_CATALOGUE_MODELS = [
	...NATIVE_OPENAI_MODELS,
	...OPTIONAL_ANTHROPIC_MODELS,
	...OPTIONAL_GOOGLE_MODELS,
] as const;

const ANTHROPIC_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;
const OPENAI_ORDER = ["minimal", "low", "medium", "high", "xhigh"] as const;

function expectedClampedEffort(
	supported: readonly ThinkingLevel[],
	requested: ThinkingLevel,
	order: readonly string[],
	mapMaxToXhigh: boolean,
): string {
	const mapped = mapMaxToXhigh && requested === "max" ? "xhigh" : requested;
	const avail = supported
		.map((lvl) => (mapMaxToXhigh && lvl === "max" ? "xhigh" : lvl))
		.filter((lvl) => order.includes(lvl));
	if (avail.includes(mapped)) return mapped;
	const targetRank = order.indexOf(mapped);
	const lower = avail.filter((lvl) => order.indexOf(lvl) <= targetRank);
	return lower.at(-1) ?? avail[0] ?? "high";
}

async function captureAnthropicWire(
	model: string,
	effort?: ThinkingLevel,
): Promise<Record<string, unknown>> {
	let captured: Record<string, unknown> = {};
	const provider = makeAnthropicMessagesProvider({
		enabled: true,
		apiKey: Redacted.make("eval-anthropic-key"),
		onSdkClientCreated: (client) => {
			Object.assign(client.messages, {
				create: async (body: Record<string, unknown>) => {
					captured = body;
					return {
						async *[Symbol.asyncIterator]() {
							yield {
								type: "message_start",
								message: { id: "msg_eval", usage: { input_tokens: 1, output_tokens: 1 } },
							};
							yield { type: "message_stop" };
						},
					};
				},
			});
		},
	});
	await Effect.runPromise(
		Stream.runDrain(
			provider.stream({
				requestId: "eval_anthropic",
				provider: "anthropic",
				model,
				messages: [{ role: "user", content: "ping" }],
				...(effort !== undefined ? { reasoningEffort: effort } : {}),
			}),
		),
	);
	return captured;
}

async function captureGeminiWire(
	model: string,
	effort?: ThinkingLevel,
): Promise<Record<string, unknown>> {
	let captured: Record<string, unknown> = {};
	const provider = makeGoogleGeminiProvider({
		enabled: true,
		apiKey: Redacted.make("eval-gemini-key"),
		onSdkClientCreated: (client) => {
			Object.assign(client.models, {
				generateContentStream: async (args: { readonly config?: Record<string, unknown> }) => {
					captured = args.config ?? {};
					return {
						async *[Symbol.asyncIterator]() {
							yield { text: "ok", candidates: [{ finishReason: "STOP" }] };
						},
					};
				},
			});
		},
	});
	await Effect.runPromise(
		Stream.runDrain(
			provider.stream({
				requestId: "eval_gemini",
				provider: "google",
				model,
				messages: [{ role: "user", content: "ping" }],
				...(effort !== undefined ? { reasoningEffort: effort } : {}),
			}),
		),
	);
	return captured;
}

async function checkEffortAndBudgets(): Promise<readonly EffortFinding[]> {
	const findings: EffortFinding[] = [];
	for (const model of ALL_CATALOGUE_MODELS) {
		const expectedDefault: ThinkingLevel = model.slug.endsWith("-low") ? "low" : "high";
		if (model.defaultThinkingLevel !== expectedDefault) {
			findings.push({
				check: "effort-default",
				message: `${model.slug} defaultThinkingLevel is "${model.defaultThinkingLevel}", expected "${expectedDefault}"`,
			});
		}
		if (model.provider === "openai") {
			const def = await Effect.runPromise(
				finalizeOpenAIResponsesRequest({
					requestId: "eval_openai_def",
					provider: "openai",
					model: model.slug,
					messages: [{ role: "user", content: "ping" }],
				}),
			);
			const defEffort = (def.payload.reasoning as { readonly effort?: string } | undefined)?.effort;
			if (defEffort !== expectedDefault) {
				findings.push({
					check: "effort-wire",
					message: `openai ${model.slug} default reasoning.effort is "${String(defEffort)}", expected "${expectedDefault}"`,
				});
			}
			if (def.payload.max_output_tokens !== model.capabilities.maxOutputTokens) {
				findings.push({
					check: "output-budget",
					message: `openai ${model.slug} max_output_tokens is ${String(def.payload.max_output_tokens)}, expected ${model.capabilities.maxOutputTokens}`,
				});
			}
			for (const level of ["low", "medium", "high", "xhigh", "none"] as const) {
				const res = await Effect.runPromise(
					finalizeOpenAIResponsesRequest({
						requestId: `eval_openai_${level}`,
						provider: "openai",
						model: model.slug,
						messages: [{ role: "user", content: "ping" }],
						reasoningEffort: level,
					}),
				);
				const got = (res.payload.reasoning as { readonly effort?: string } | undefined)?.effort;
				const want =
					level === "none"
						? undefined
						: expectedClampedEffort(model.thinkingLevels, level, OPENAI_ORDER, true);
				if (got !== want) {
					findings.push({
						check: "effort-wire",
						message: `openai ${model.slug}@${level} reasoning.effort is "${String(got)}", expected "${String(want)}"`,
					});
				}
			}
		} else if (model.provider === "anthropic") {
			const def = await captureAnthropicWire(model.slug);
			const defEffort = (def.output_config as { readonly effort?: string } | undefined)?.effort;
			if (defEffort !== expectedDefault) {
				findings.push({
					check: "effort-wire",
					message: `anthropic ${model.slug} default output_config.effort is "${String(defEffort)}", expected "${expectedDefault}"`,
				});
			}
			if (def.max_tokens !== model.capabilities.maxOutputTokens) {
				findings.push({
					check: "output-budget",
					message: `anthropic ${model.slug} max_tokens is ${String(def.max_tokens)}, expected ${model.capabilities.maxOutputTokens}`,
				});
			}
			for (const level of ["low", "medium", "high", "xhigh", "none"] as const) {
				const body = await captureAnthropicWire(model.slug, level);
				if (level === "none") {
					const thinkingType = (body.thinking as { readonly type?: string } | undefined)?.type;
					if (thinkingType !== "disabled") {
						findings.push({
							check: "effort-wire",
							message: `anthropic ${model.slug}@none thinking.type is "${String(thinkingType)}", expected "disabled"`,
						});
					}
					continue;
				}
				const got = (body.output_config as { readonly effort?: string } | undefined)?.effort;
				const want = expectedClampedEffort(model.thinkingLevels, level, ANTHROPIC_ORDER, false);
				if (got !== want) {
					findings.push({
						check: "effort-wire",
						message: `anthropic ${model.slug}@${level} output_config.effort is "${String(got)}", expected "${want}"`,
					});
				}
			}
		} else {
			const def = await captureGeminiWire(model.slug);
			const defLevel = (def.thinkingConfig as { readonly thinkingLevel?: string } | undefined)
				?.thinkingLevel;
			const wantDef = expectedDefault === "low" ? "LOW" : "HIGH";
			if (defLevel !== wantDef) {
				findings.push({
					check: "effort-wire",
					message: `gemini ${model.slug} default thinkingLevel is "${String(defLevel)}", expected "${wantDef}"`,
				});
			}
			if (def.maxOutputTokens !== model.capabilities.maxOutputTokens) {
				findings.push({
					check: "output-budget",
					message: `gemini ${model.slug} maxOutputTokens is ${String(def.maxOutputTokens)}, expected ${model.capabilities.maxOutputTokens}`,
				});
			}
			for (const [level, want] of [
				["low", "LOW"],
				["medium", "MEDIUM"],
				["high", "HIGH"],
				["xhigh", "HIGH"],
				["none", "NONE"],
			] as const) {
				const cfg = await captureGeminiWire(model.slug, level);
				const tc = cfg.thinkingConfig as
					| { readonly thinkingLevel?: string; readonly thinkingBudget?: number }
					| undefined;
				if (level === "none") {
					if (tc?.thinkingBudget !== 0) {
						findings.push({
							check: "effort-wire",
							message: `gemini ${model.slug}@none thinkingBudget is ${String(tc?.thinkingBudget)}, expected 0`,
						});
					}
					continue;
				}
				if (tc?.thinkingLevel !== want) {
					findings.push({
						check: "effort-wire",
						message: `gemini ${model.slug}@${level} thinkingLevel is "${String(tc?.thinkingLevel)}", expected "${want}"`,
					});
				}
			}
		}
	}

	for (const shipped of SHIPPED_MODELS) {
		if (shipped.defaultReasoningLevel !== "high") {
			findings.push({
				check: "effort-default",
				message: `SHIPPED_MODELS ${shipped.slug} defaultReasoningLevel is "${shipped.defaultReasoningLevel}", expected "high"`,
			});
		}
	}

	const spawnTool = createCoreLocalTools().find((t) => t.name === "spawn_agent");
	const spawnProps = (spawnTool?.parameters as { readonly properties?: Record<string, unknown> })
		?.properties;
	if (!spawnProps || !("reasoning_effort" in spawnProps)) {
		findings.push({
			check: "orchestrator-effort",
			message: "spawn_agent tool schema does not expose reasoning_effort",
		});
	}

	const dispatchTool = executiveReadTools(() => Effect.die("eval fixture")).find(
		(t) => t.name === "mission_dispatch",
	);
	const dispatchTerms = (
		dispatchTool?.parameters as {
			readonly properties?: { readonly terms?: { readonly properties?: Record<string, unknown> } };
		}
	)?.properties?.terms?.properties;
	if (!dispatchTerms || !("reasoning_effort" in dispatchTerms)) {
		findings.push({
			check: "orchestrator-effort",
			message: "mission_dispatch tool schema does not expose terms.reasoning_effort",
		});
	}

	for (const level of THINKING_LEVELS) {
		const decoded = Schema.decodeUnknownSync(ModelSelectionRequestSchema)({
			model_family: "pro",
			reasoning_effort: level,
		});
		const normalized = normalizeModelSelection(decoded);
		if (normalized.reasoning_effort !== level) {
			findings.push({
				check: "orchestrator-effort",
				message: `normalizeModelSelection dropped reasoning_effort="${level}"`,
			});
		}
	}

	return findings;
}

export async function checkEffortAndUnhobbling(): Promise<readonly EffortFinding[]> {
	return [...(await checkEffortAndBudgets()), ...(await checkUnhobblingGuards())];
}

if (import.meta.main) {
	const findings = await checkEffortAndBudgets();
	if (findings.length > 0) {
		for (const f of findings) console.error(`FAIL [${f.check}] ${f.message}`);
		process.exitCode = 1;
	} else {
		console.log(
			`eval-effort: passed (${ALL_CATALOGUE_MODELS.length} models across openai/anthropic/google, ${SHIPPED_MODELS.length} shipped defaults, orchestrator schemas).`,
		);
	}
}
