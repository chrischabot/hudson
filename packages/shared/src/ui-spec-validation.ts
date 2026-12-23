import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import {
	FORBIDDEN_PATH_SEGMENTS,
	type HudsonUiComponentName,
	HudsonUiElementSchema,
	hudsonUiComponentNames,
	hudsonUiComponentSchemas,
	isPlainObject,
	isSafeStatePath,
	MAX_UI_CHILDREN_PER_ELEMENT,
	MAX_UI_REPEAT_ITEMS,
	MAX_UI_SPEC_BYTES,
	MAX_UI_SPEC_ELEMENTS,
} from "./ui-catalog.ts";
import {
	checkExpressionPaths,
	checkUniqueValues,
	componentNameSet,
	hasForbiddenOwnKeys,
	isValidVisibilityCondition,
	utf8ByteLength,
	validateBindings,
} from "./ui-spec-checks.ts";
import { readStatePointer, walkElementGraph } from "./ui-spec-measure.ts";

export interface HudsonUiCostMetrics {
	readonly bytes: number;
	readonly elements: number;
	readonly depth: number;
	readonly renderedNodes: number;
	readonly renderedTextBytes: number;
}

export type HudsonUiValidationResult =
	| {
			readonly ok: true;
			readonly spec: HudsonUiSpec;
			readonly metrics: HudsonUiCostMetrics;
	  }
	| { readonly ok: false; readonly errors: readonly string[] };

function normalizeElementRecord(entry: Record<string, unknown>): Record<string, unknown> {
	if (!isPlainObject(entry.props)) return entry;
	const props = entry.props;
	const hasVisible = "visible" in props && props.visible !== undefined;
	const hasOn = "on" in props && props.on !== undefined;
	const hasRepeat = "repeat" in props && props.repeat !== undefined;
	if (!hasVisible && !hasOn && !hasRepeat) return entry;

	const restProps: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(props)) {
		if ((k === "visible" && hasVisible) || (k === "on" && hasOn) || (k === "repeat" && hasRepeat)) {
			continue;
		}
		restProps[k] = v;
	}

	const normalized: Record<string, unknown> = { ...entry, props: restProps };
	if (hasVisible) normalized.visible = props.visible;
	if (hasOn) normalized.on = props.on;
	if (hasRepeat) normalized.repeat = props.repeat;
	return normalized;
}

function normalizeSpecRecord(raw: Record<string, unknown>): Record<string, unknown> {
	if (!isPlainObject(raw.elements)) return raw;
	const rawEntries = Object.entries(raw.elements);
	if (rawEntries.length > MAX_UI_SPEC_ELEMENTS) return raw;
	let changed = false;
	const nextElements: Record<string, unknown> = {};
	for (const [key, entry] of rawEntries) {
		if (isPlainObject(entry)) {
			const normalized = normalizeElementRecord(entry);
			if (normalized !== entry) changed = true;
			nextElements[key] = normalized;
		} else {
			nextElements[key] = entry;
		}
	}
	if (!changed) return raw;
	return { ...raw, elements: nextElements };
}

interface SpecReference {
	readonly key: string;
	readonly missing: string;
}

interface ElementCheck {
	readonly errors: readonly string[];
	readonly references: readonly SpecReference[];
	readonly repeats: string | undefined;
}

function checkElement(key: string, entry: unknown): ElementCheck {
	const errors: string[] = [];
	const references: SpecReference[] = [];
	const failed = (message: string): ElementCheck => {
		errors.push(message);
		return { errors, references, repeats: undefined };
	};
	if (FORBIDDEN_PATH_SEGMENTS.has(key)) return failed(`Forbidden element key "${key}".`);
	if (!isPlainObject(entry)) return failed(`Element "${key}" must be a plain object.`);
	if (entry.children !== undefined) {
		if (!Array.isArray(entry.children)) {
			errors.push(`Element "${key}" children must be an array of element keys.`);
		} else if (entry.children.length > MAX_UI_CHILDREN_PER_ELEMENT) {
			errors.push(
				`Element "${key}" has ${entry.children.length} children, exceeding maximum of ${MAX_UI_CHILDREN_PER_ELEMENT}.`,
			);
		} else if (!entry.children.every((child) => typeof child === "string")) {
			errors.push(`Element "${key}" children must contain only string keys.`);
		} else {
			if (new Set(entry.children).size !== entry.children.length) {
				errors.push(`Element "${key}" contains duplicate child keys.`);
			}
			for (const childKey of entry.children)
				references.push({
					key: childKey,
					missing: `Element "${key}" references child "${childKey}" which does not exist in spec.elements.`,
				});
		}
	}
	if (entry.slots !== undefined) {
		if (!isPlainObject(entry.slots)) {
			errors.push(`Element "${key}" slots must be a plain object.`);
		} else {
			for (const [slotName, slotChildren] of Object.entries(entry.slots)) {
				if (
					!Array.isArray(slotChildren) ||
					!slotChildren.every((child) => typeof child === "string")
				) {
					errors.push(`Element "${key}" slot "${slotName}" must contain only string keys.`);
				} else {
					for (const childKey of slotChildren)
						references.push({
							key: childKey,
							missing: `Element "${key}" references child "${childKey}" in slot "${slotName}" which does not exist in spec.elements.`,
						});
				}
			}
		}
	}
	if (entry.props !== undefined && !isPlainObject(entry.props))
		return failed(`Element "${key}" props must be a plain object.`);
	if (
		entry.watch !== undefined ||
		(isPlainObject(entry.props) && entry.props.watch !== undefined)
	) {
		errors.push(
			`Element "${key}" watch is not supported in Hudson UI specs; bind actions on element events (on) instead.`,
		);
	}
	if (typeof entry.type !== "string") return failed(`Element "${key}" is missing a valid type.`);
	if (!componentNameSet.has(entry.type))
		return failed(
			`Element "${key}" uses unknown component "${entry.type}". Allowed: ${hudsonUiComponentNames.join(", ")}.`,
		);
	const componentType = entry.type as HudsonUiComponentName;
	const propsSchema = hudsonUiComponentSchemas[componentType];
	const rawProps = isPlainObject(entry.props) ? entry.props : {};
	const parsed = Schema.decodeUnknownResult(propsSchema)(rawProps);
	if (parsed._tag === "Failure") {
		errors.push(`Element "${key}" (${componentType}) invalid props: ${parsed.failure.message}`);
	}

	if (componentType === "Tabs" || componentType === "Accordion") {
		const items = rawProps.items;
		checkUniqueValues(items, key, "items", errors);
		if (Array.isArray(items)) {
			const seenElementKeys = new Set<string>();
			for (const item of items) {
				if (!isPlainObject(item) || typeof item.elementKey !== "string") continue;
				if (seenElementKeys.has(item.elementKey)) {
					errors.push(`Element "${key}" references duplicate elementKey "${item.elementKey}".`);
					break;
				}
				seenElementKeys.add(item.elementKey);
				references.push({
					key: item.elementKey,
					missing: `Element "${key}" references elementKey "${item.elementKey}" which does not exist in spec.elements.`,
				});
			}
		}
	}
	if (componentType === "Select" || componentType === "RadioGroup") {
		checkUniqueValues(rawProps.options, key, "options", errors);
	}
	if (componentType === "Gauge") {
		const minVal = typeof rawProps.min === "number" ? rawProps.min : 0;
		const maxVal = typeof rawProps.max === "number" ? rawProps.max : 100;
		if (Number.isFinite(minVal) && Number.isFinite(maxVal) && maxVal <= minVal) {
			errors.push(
				`Element "${key}" (Gauge) requires max (${maxVal}) to be greater than min (${minVal}).`,
			);
		}
	}
	if (typeof rawProps.bindPath === "string" && !isSafeStatePath(rawProps.bindPath)) {
		errors.push(`Element "${key}" has unsafe bindPath "${rawProps.bindPath}".`);
	}
	checkExpressionPaths(rawProps, `elements.${key}.props`, errors);
	if (entry.visible !== undefined) {
		if (!isValidVisibilityCondition(entry.visible)) {
			errors.push(
				`Element "${key}" has an invalid "visible" condition: must be a boolean, condition object ($state/$item/$index), array of conditions, or $and/$or group.`,
			);
		} else {
			checkExpressionPaths(entry.visible, `elements.${key}.visible`, errors);
		}
	}
	validateBindings(entry.on, key, errors);
	if (entry.repeat === undefined) return { errors, references, repeats: undefined };
	if (!Array.isArray(entry.children) || entry.children.length === 0) {
		errors.push(`Element "${key}" has "repeat" but no children.`);
	}
	if (
		!isPlainObject(entry.repeat) ||
		typeof entry.repeat.statePath !== "string" ||
		!isSafeStatePath(entry.repeat.statePath)
	)
		return failed(`Element "${key}" repeat.statePath is invalid or unsafe.`);
	if (entry.repeat.key !== undefined && typeof entry.repeat.key !== "string") {
		errors.push(`Element "${key}" repeat.key must be a string when provided.`);
	}
	return { errors, references, repeats: entry.repeat.statePath };
}

const checkedElements = new WeakMap<
	object,
	{ readonly key: string; readonly check: ElementCheck }
>();

function checkElementOnce(key: string, entry: unknown): ElementCheck {
	if (!isPlainObject(entry)) return checkElement(key, entry);
	const known = checkedElements.get(entry);
	if (known?.key === key) return known.check;
	const check = checkElement(key, entry);
	checkedElements.set(entry, { key, check });
	return check;
}

export function validateHudsonUiSpec(raw: unknown): HudsonUiValidationResult {
	return validateSpec(raw, true);
}

export function validateHudsonUiSpecPrefix(raw: unknown): HudsonUiValidationResult {
	return validateSpec(raw, false);
}

function validateSpec(raw: unknown, whole: boolean): HudsonUiValidationResult {
	if (!isPlainObject(raw)) {
		return { ok: false, errors: ["spec must be a plain JSON object with root and elements."] };
	}
	let bytes = 0;
	if (whole) {
		let encoded: string;
		try {
			encoded = JSON.stringify(raw);
		} catch {
			return { ok: false, errors: ["spec is not JSON-serializable."] };
		}
		bytes = utf8ByteLength(encoded);
		if (bytes > MAX_UI_SPEC_BYTES) {
			return {
				ok: false,
				errors: [`spec exceeds the ${MAX_UI_SPEC_BYTES} byte limit (${bytes} bytes).`],
			};
		}
	}

	const errors: string[] = [];

	const root = raw.root;
	if (typeof root !== "string" || root.length === 0) {
		errors.push("spec.root must be a non-empty string.");
	}

	const rawElements = raw.elements;
	if (!isPlainObject(rawElements)) {
		errors.push("spec.elements must be a plain object mapping element keys to elements.");
		return { ok: false, errors };
	}

	const rawElementCount = Object.keys(rawElements).length;
	if (rawElementCount === 0) {
		errors.push("spec.elements must contain at least one element.");
		return { ok: false, errors };
	}
	if (rawElementCount > MAX_UI_SPEC_ELEMENTS) {
		errors.push(`spec.elements exceeds maximum of ${MAX_UI_SPEC_ELEMENTS} elements.`);
		return { ok: false, errors };
	}

	hasForbiddenOwnKeys(raw, "spec", errors);

	const normalizedSpec = normalizeSpecRecord(raw);
	const fixedElements = normalizedSpec.elements as Record<string, unknown>;
	const entries = Object.entries(fixedElements);

	if (whole && typeof root === "string" && root.length > 0 && !Object.hasOwn(fixedElements, root)) {
		errors.push(`spec.root "${root}" does not exist in spec.elements.`);
	}

	let state: Record<string, unknown> | undefined;
	if (normalizedSpec.state !== undefined) {
		if (!isPlainObject(normalizedSpec.state)) {
			errors.push("spec.state must be a plain object when provided.");
		} else {
			state = normalizedSpec.state;
			checkExpressionPaths(state, "state", errors);
		}
	}

	for (const [key, entry] of entries) {
		const check = whole ? checkElement(key, entry) : checkElementOnce(key, entry);
		errors.push(...check.errors);
		if (whole)
			for (const reference of check.references)
				if (!Object.hasOwn(fixedElements, reference.key)) errors.push(reference.missing);
		if (check.repeats === undefined || state === undefined) continue;
		const repeated = readStatePointer(state, check.repeats);
		if (!Array.isArray(repeated)) {
			if (whole || repeated !== undefined)
				errors.push(
					`Element "${key}" repeats over "${check.repeats}" which does not reference an array in state.`,
				);
		} else if (repeated.length > MAX_UI_REPEAT_ITEMS) {
			errors.push(
				`Element "${key}" repeat array at "${check.repeats}" exceeds maximum of ${MAX_UI_REPEAT_ITEMS} items.`,
			);
		}
	}

	let depth = 0;
	let renderedNodes = 0;
	let renderedTextBytes = 0;

	if (typeof root === "string" && root.length > 0 && Object.hasOwn(fixedElements, root)) {
		const rootMetrics = walkElementGraph(root, fixedElements, state, errors, whole);
		depth = rootMetrics.height;
		renderedNodes = rootMetrics.nodes;
		renderedTextBytes = rootMetrics.textBytes;
	}

	if (errors.length > 0) return { ok: false, errors };
	return {
		ok: true,
		spec: normalizedSpec as HudsonUiSpec,
		metrics: {
			bytes,
			elements: entries.length,
			depth,
			renderedNodes,
			renderedTextBytes,
		},
	};
}

const NonEmptyString = Schema.String.check(Schema.isMinLength(1));

const RawHudsonUiSpecSchema = Schema.Unknown.check(
	Schema.makeFilter((raw) => {
		const result = validateHudsonUiSpec(raw);
		return result.ok ? true : result.errors.join("; ");
	}),
);

const ValidatedHudsonUiSpecSchema = Schema.Struct({
	root: NonEmptyString,
	elements: Schema.Record(Schema.String, HudsonUiElementSchema),
	state: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
}).check(
	Schema.makeFilter((spec) => {
		const result = validateHudsonUiSpec(spec);
		return result.ok ? true : result.errors.join("; ");
	}),
);

export const HudsonUiSpecSchema = RawHudsonUiSpecSchema.pipe(
	Schema.decodeTo(ValidatedHudsonUiSpecSchema, {
		decode: SchemaGetter.transform(
			(raw) => normalizeSpecRecord(raw as Record<string, unknown>) as HudsonUiSpec,
		),
		encode: SchemaGetter.passthrough(),
	}),
);

export type HudsonUiSpec = Schema.Schema.Type<typeof ValidatedHudsonUiSpecSchema>;
