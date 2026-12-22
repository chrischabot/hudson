import { describe, expect, test } from "bun:test";
import {
	isFastTierCapable,
	ModelSelector,
	ModelSelectorLive,
	OfferedModelSlug,
	selectProjectSetupModels,
	selectRoleModel,
	selectUtilityModel,
} from "@hudson/inference/model-selector";
import type { CapabilitySetting } from "@hudson/inference/types";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const mkModel = (
	slug: string,
	overrides: {
		readonly contextWindow?: number;
		readonly reasoningLevels?: readonly string[];
	} = {},
) => ({
	slug,
	contextWindow: overrides.contextWindow ?? 200_000,
	reasoningLevels: overrides.reasoningLevels ?? ["low", "medium", "high"],
});

describe("Slice 5 open-world ModelSelector matrix", () => {
	test("selects unfamiliar open-world models across conversation, work, browser, project setup, and utility roles", async () => {
		const openWorldModels = [
			mkModel("aurora-3-ultra", {
				contextWindow: 400_000,
				reasoningLevels: ["low", "medium", "high", "xhigh"],
			}),
			mkModel("aurora-3-lite", {
				contextWindow: 128_000,
				reasoningLevels: ["low", "medium"],
			}),
		];
		const capabilities: Record<string, { readonly serviceTier?: CapabilitySetting }> = {
			"aurora-3-ultra": { serviceTier: "yes" },
			"aurora-3-lite": { serviceTier: "no" },
		};
		const catalogue = {
			status: "live",
			models: openWorldModels,
			modelCapabilities: capabilities,
		};

		const selected = await Effect.runPromise(
			Effect.gen(function* () {
				const selector = yield* ModelSelector;
				const conversation = yield* selector.selectForRole(catalogue, { role: "conversation" });
				const work = yield* selector.selectForRole(catalogue, { role: "work" });
				const browser = yield* selector.selectForRole(catalogue, { role: "browser" });
				const setup = yield* selector.selectForProjectSetup(catalogue);
				const utility = yield* selector.selectUtility(openWorldModels);
				return {
					conversation,
					work,
					browser,
					setup,
					utility,
					ultraFast: selector.supportsFastTier(capabilities, "aurora-3-ultra"),
					liteFast: selector.supportsFastTier(capabilities, "aurora-3-lite"),
				};
			}).pipe(Effect.provide(ModelSelectorLive)),
		);

		expect(selected.conversation).toBe(Schema.decodeSync(OfferedModelSlug)("aurora-3-ultra"));
		expect(selected.work).toBe(Schema.decodeSync(OfferedModelSlug)("aurora-3-ultra"));
		expect(selected.browser).toBeDefined();
		expect(selected.setup).toBeDefined();
		expect(selected.setup?.manager).toBe(Schema.decodeSync(OfferedModelSlug)("aurora-3-ultra"));
		expect(selected.setup?.ops).toBe(Schema.decodeSync(OfferedModelSlug)("aurora-3-ultra"));
		expect(selected.utility?.slug).toBe("aurora-3-ultra");
		expect(selected.ultraFast).toBe(true);
		expect(selected.liteFast).toBe(false);
	});

	test("handles mixed legacy + open-world accounts and honors fast-tier capability without family === pro gating", () => {
		const mixedModels = [
			mkModel("gpt-5.2-codex", { contextWindow: 200_000, reasoningLevels: ["medium", "high"] }),
			mkModel("nova-7-flagship", {
				contextWindow: 512_000,
				reasoningLevels: ["low", "medium", "high", "xhigh"],
			}),
		];
		const capabilities: Record<string, { readonly serviceTier?: CapabilitySetting }> = {
			"gpt-5.2-codex": { serviceTier: "no" },
			"nova-7-flagship": { serviceTier: "yes" },
		};
		const catalogue = { status: "live", models: mixedModels, modelCapabilities: capabilities };

		expect(selectRoleModel(catalogue, { role: "conversation" })).toBe(
			Schema.decodeSync(OfferedModelSlug)("nova-7-flagship"),
		);
		expect(isFastTierCapable(capabilities, "nova-7-flagship")).toBe(true);
		expect(isFastTierCapable(capabilities, "gpt-5.2-codex")).toBe(false);

		const setup = selectProjectSetupModels(catalogue);
		expect(setup?.ops).toBe(Schema.decodeSync(OfferedModelSlug)("gpt-5.2-codex"));

		const util = selectUtilityModel([mkModel("nova-7-flagship")]);
		expect(util?.slug).toBe("nova-7-flagship");
	});
});
