import {
	NATIVE_OPENAI_MODELS,
	newestFamily,
	unfamiliarModel,
} from "@hudson/protocol/harness-models";
import { type ModelRole, ROLE_DEFAULTS } from "@hudson/protocol/model-roles";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export const OfferedModelSlug = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(128),
).pipe(Schema.brand("OfferedModelSlug"));
export type OfferedModelSlug = typeof OfferedModelSlug.Type;

interface SelectableModel {
	readonly slug: string;
	readonly contextWindow?: number | undefined;
	readonly reasoningLevels?: readonly string[] | undefined;
}

type ModelCapabilitiesMap = Readonly<Record<string, { readonly serviceTier?: string | undefined }>>;

interface ModelCatalogueView {
	readonly status?: string | undefined;
	readonly models: readonly SelectableModel[];
	readonly modelCapabilities?: ModelCapabilitiesMap | undefined;
}

interface RoleSelectionCriteria {
	readonly role: ModelRole;
	readonly explicitSlugs?: readonly (string | undefined)[] | undefined;
}

interface ProjectSetupModels {
	readonly manager: OfferedModelSlug;
	readonly ops: OfferedModelSlug;
	readonly specialist: OfferedModelSlug;
}

interface ModelSelectorService {
	readonly selectForRole: (
		catalogue: ModelCatalogueView,
		criteria: RoleSelectionCriteria,
	) => Effect.Effect<OfferedModelSlug | undefined>;
	readonly selectForProjectSetup: (
		catalogue: ModelCatalogueView,
	) => Effect.Effect<ProjectSetupModels | undefined>;
	readonly selectUtility: <M extends SelectableModel>(
		models: readonly M[],
		preferredFamily?: string,
	) => Effect.Effect<M | undefined>;
	readonly supportsFastTier: (
		capabilities: ModelCapabilitiesMap | undefined,
		slug: string,
	) => boolean;
}

export class ModelSelector extends Context.Service<ModelSelector, ModelSelectorService>()(
	"@hudson/inference/ModelSelector",
) {}

const brandSlug = (slug: string): OfferedModelSlug => Schema.decodeSync(OfferedModelSlug)(slug);

export function isFastTierCapable(
	capabilities: ModelCapabilitiesMap | undefined,
	slug: string,
): boolean {
	return capabilities?.[slug]?.serviceTier === "yes";
}

function capabilityScore(
	model: SelectableModel,
	capabilities: ModelCapabilitiesMap | undefined,
	preferCompact: boolean,
): number {
	const fastBonus = isFastTierCapable(capabilities, model.slug) ? 50_000 : 0;
	const reasoningCount = model.reasoningLevels?.length ?? 0;
	const reasoningBonus = reasoningCount * 10_000;
	const ctx = model.contextWindow ?? 128_000;
	if (preferCompact) {
		return (reasoningCount > 0 ? 5_000 : 0) - ctx;
	}
	return fastBonus + reasoningBonus + ctx;
}

function pickBestCapabilityModel<M extends SelectableModel>(
	models: readonly M[],
	capabilities: ModelCapabilitiesMap | undefined,
	preferCompact: boolean,
): M | undefined {
	if (models.length === 0) return undefined;
	return [...models].sort((a, b) => {
		const diff =
			capabilityScore(b, capabilities, preferCompact) -
			capabilityScore(a, capabilities, preferCompact);
		return diff !== 0 ? diff : a.slug.localeCompare(b.slug);
	})[0];
}

export function selectRoleModel(
	catalogue: ModelCatalogueView,
	criteria: RoleSelectionCriteria,
): OfferedModelSlug | undefined {
	const explicit = criteria.explicitSlugs?.find(
		(slug): slug is string => typeof slug === "string" && slug.length > 0,
	);
	if (explicit !== undefined) return brandSlug(explicit);

	const { models, modelCapabilities } = catalogue;
	const preferredFamily = ROLE_DEFAULTS[criteria.role].family;
	const byFamily = newestFamily(models, preferredFamily, (model) => model.slug);
	if (byFamily !== undefined) return brandSlug(byFamily.slug);

	const openWorld =
		unfamiliarModel(models) ??
		pickBestCapabilityModel(models, modelCapabilities, criteria.role === "browser");
	if (openWorld !== undefined) return brandSlug(openWorld.slug);

	if (catalogue.status === "live") return undefined;

	const offlineFallback = newestFamily(
		NATIVE_OPENAI_MODELS,
		preferredFamily,
		(model) => model.slug,
	);
	return offlineFallback ? brandSlug(offlineFallback.slug) : undefined;
}

export function selectProjectSetupModels(
	catalogue: ModelCatalogueView,
): ProjectSetupModels | undefined {
	const { models, modelCapabilities } = catalogue;
	if (models.length === 0) return undefined;

	const pickPreferred = (
		order: readonly string[],
		preferCompact = false,
	): OfferedModelSlug | undefined => {
		for (const family of order) {
			const match = newestFamily(models, family, (model) => model.slug);
			if (match !== undefined) return brandSlug(match.slug);
		}
		const fallback =
			unfamiliarModel(models) ?? pickBestCapabilityModel(models, modelCapabilities, preferCompact);
		return fallback ? brandSlug(fallback.slug) : undefined;
	};

	const manager = pickPreferred(["pro", "codex", "vision", "mini"]);
	const ops = pickPreferred(["pro", "codex", "vision", "mini"]);
	const specialist = pickPreferred(["vision", "pro", "codex", "mini"], true);
	if (!manager || !ops || !specialist) return undefined;
	return { manager, ops, specialist };
}

export function selectUtilityModel<M extends SelectableModel>(
	models: readonly M[],
	preferredFamily = "pro",
): M | undefined {
	if (models.length === 0) return undefined;
	return (
		newestFamily(models, preferredFamily, (model) => model.slug) ??
		unfamiliarModel(models) ??
		pickBestCapabilityModel(models, undefined, true)
	);
}

export const ModelSelectorLive = Layer.succeed(ModelSelector, {
	selectForRole: (catalogue, criteria) => Effect.sync(() => selectRoleModel(catalogue, criteria)),
	selectForProjectSetup: (catalogue) => Effect.sync(() => selectProjectSetupModels(catalogue)),
	selectUtility: (models, preferredFamily) =>
		Effect.sync(() => selectUtilityModel(models, preferredFamily)),
	supportsFastTier: isFastTierCapable,
});
