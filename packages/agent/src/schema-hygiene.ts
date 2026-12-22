import { analyzeRegexSafety, MAX_JSON_SCHEMA_DEPTH } from "@hudson/protocol/json-schema-runtime";

const SINGLE_SUBSCHEMA_KEYS = [
	"items",
	"additionalProperties",
	"unevaluatedProperties",
	"contains",
	"propertyNames",
	"not",
	"if",
	"then",
	"else",
] as const;

const ARRAY_SUBSCHEMA_KEYS = ["anyOf", "oneOf", "allOf", "prefixItems"] as const;
const MAP_SUBSCHEMA_KEYS = ["properties", "patternProperties"] as const;
const ANNOTATION_KEYS = [
	"description",
	"title",
	"default",
	"examples",
	"deprecated",
	"format",
] as const;

const MAX_PATTERN_PROPERTY_LENGTH = 256;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneJson(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(cloneJson);
	if (isPlainRecord(value)) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			out[k] = cloneJson(v);
		}
		return out;
	}
	return value;
}

function decodePointerSegment(segment: string): string {
	return segment.replaceAll("~1", "/").replaceAll("~0", "~");
}

export function resolvePointer(root: unknown, ref: string): unknown {
	if (ref === "#") return root;
	if (!ref.startsWith("#/")) return undefined;
	const parts = ref.slice(2).split("/");
	let cur: unknown = root;
	for (const raw of parts) {
		let seg: string;
		try {
			seg = decodePointerSegment(decodeURIComponent(raw));
		} catch {
			return undefined;
		}
		if (Array.isArray(cur)) {
			const idx = Number(seg);
			if (!Number.isSafeInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
			cur = cur[idx];
		} else if (isPlainRecord(cur) && Object.hasOwn(cur, seg)) {
			cur = cur[seg];
		} else {
			return undefined;
		}
	}
	return cur;
}

function isSafePatternPropertyRegex(pattern: string): boolean {
	if (pattern.length === 0 || pattern.length > MAX_PATTERN_PROPERTY_LENGTH) return false;
	if (!analyzeRegexSafety(pattern).safe) return false;
	try {
		new RegExp(pattern, "u");
		return true;
	} catch {
		return false;
	}
}

function inlineJsonSchemaDefs(
	schema: Record<string, unknown>,
	maxDepth: number = MAX_JSON_SCHEMA_DEPTH,
): Record<string, unknown> {
	const root = cloneJson(schema) as Record<string, unknown>;
	const resolveNode = (node: unknown, depth: number, stack: ReadonlySet<string>): unknown => {
		if (depth > maxDepth) return node;
		if (Array.isArray(node)) {
			return node.map((item) => resolveNode(item, depth + 1, stack));
		}
		if (!isPlainRecord(node)) return node;

		const refVal = typeof node.$ref === "string" ? node.$ref : undefined;
		if (refVal?.startsWith("#/") && !stack.has(refVal)) {
			const target = resolvePointer(root, refVal);
			if (isPlainRecord(target)) {
				const nextStack = new Set(stack);
				nextStack.add(refVal);
				const inlined = resolveNode(cloneJson(target), depth + 1, nextStack);
				if (isPlainRecord(inlined)) {
					const merged: Record<string, unknown> = { ...inlined };
					for (const [k, v] of Object.entries(node)) {
						if (k === "$ref" || k === "$defs" || k === "definitions") continue;
						merged[k] = resolveNode(v, depth + 1, nextStack);
					}
					delete merged.$defs;
					delete merged.definitions;
					return merged;
				}
			}
		}

		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(node)) {
			if (k === "$defs" || k === "definitions") continue;
			out[k] = resolveNode(v, depth + 1, stack);
		}
		return out;
	};

	const inlined = resolveNode(root, 0, new Set()) as Record<string, unknown>;
	delete inlined.$schema;
	delete inlined.title;
	delete inlined.description;
	return inlined;
}

function isNullSchema(node: unknown): boolean {
	if (!isPlainRecord(node)) return false;
	if (node.type === "null") return true;
	if (Array.isArray(node.enum) && node.enum.length === 1 && node.enum[0] === null) return true;
	return node.const === null;
}

function copyOuterAnnotations(
	outer: Record<string, unknown>,
	inner: Record<string, unknown>,
): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...inner };
	for (const key of ANNOTATION_KEYS) {
		if (Object.hasOwn(outer, key) && outer[key] !== undefined && !Object.hasOwn(merged, key)) {
			merged[key] = outer[key];
		}
	}
	return merged;
}

function stripNullFromSchema(node: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = { ...node };
	if (out.default === null) {
		delete out.default;
	}
	if (Array.isArray(out.type)) {
		const filtered = out.type.filter((t) => t !== "null");
		if (filtered.length === 1 && typeof filtered[0] === "string") {
			out.type = filtered[0];
		} else if (filtered.length > 0) {
			out.type = filtered;
		}
	}
	if (Array.isArray(out.enum)) {
		const filtered = out.enum.filter((v) => v !== null);
		if (filtered.length > 0) {
			out.enum = filtered;
		}
	}
	for (const unionKey of ["anyOf", "oneOf"] as const) {
		const branches = out[unionKey];
		if (Array.isArray(branches) && branches.some(isNullSchema)) {
			const nonNull = branches.filter((b) => !isNullSchema(b));
			if (nonNull.length === 1 && isPlainRecord(nonNull[0])) {
				const inner = stripNullFromSchema(nonNull[0]);
				delete out[unionKey];
				return copyOuterAnnotations(out, inner);
			}
			if (nonNull.length > 1) {
				out[unionKey] = nonNull;
			}
		}
	}
	return out;
}

function dropOmittableNull(schema: Record<string, unknown>): Record<string, unknown> {
	const walk = (node: unknown): unknown => {
		if (Array.isArray(node)) return node.map(walk);
		if (!isPlainRecord(node)) return node;

		const out: Record<string, unknown> = { ...node };
		for (const key of SINGLE_SUBSCHEMA_KEYS) {
			if (Object.hasOwn(out, key) && out[key] !== undefined && typeof out[key] !== "boolean") {
				out[key] = walk(out[key]);
			}
		}
		for (const key of ARRAY_SUBSCHEMA_KEYS) {
			if (Array.isArray(out[key])) {
				out[key] = (out[key] as unknown[]).map(walk);
			}
		}
		const requiredSet = new Set(
			Array.isArray(out.required)
				? out.required.filter((item): item is string => typeof item === "string")
				: [],
		);
		if (isPlainRecord(out.properties)) {
			const nextProps: Record<string, unknown> = {};
			for (const [propName, propVal] of Object.entries(out.properties)) {
				const walked = walk(propVal);
				if (
					isPlainRecord(walked) &&
					!requiredSet.has(propName) &&
					(!Object.hasOwn(walked, "default") || walked.default === null)
				) {
					nextProps[propName] = stripNullFromSchema(walked);
				} else {
					nextProps[propName] = walked;
				}
			}
			out.properties = nextProps;
		}
		if (isPlainRecord(out.patternProperties)) {
			const nextPat: Record<string, unknown> = {};
			for (const [pat, patVal] of Object.entries(out.patternProperties)) {
				nextPat[pat] = walk(patVal);
			}
			out.patternProperties = nextPat;
		}
		return out;
	};

	return walk(schema) as Record<string, unknown>;
}

function findTaggedDiscriminator(variants: readonly unknown[]): string | undefined {
	if (variants.length === 0) return undefined;
	const candidates = new Set<string>();
	const first = variants[0];
	if (!isPlainRecord(first) || !isPlainRecord(first.properties)) return undefined;
	for (const [key, prop] of Object.entries(first.properties)) {
		if (!isPlainRecord(prop)) continue;
		if (Object.hasOwn(prop, "const") || (Array.isArray(prop.enum) && prop.enum.length === 1)) {
			candidates.add(key);
		}
	}
	for (const tag of candidates) {
		const validAll = variants.every((variant) => {
			if (!isPlainRecord(variant) || !isPlainRecord(variant.properties)) return false;
			const prop = variant.properties[tag];
			if (!isPlainRecord(prop)) return false;
			return Object.hasOwn(prop, "const") || (Array.isArray(prop.enum) && prop.enum.length === 1);
		});
		if (validAll) return tag;
	}
	return undefined;
}

function flattenOneOfNode(node: Record<string, unknown>): Record<string, unknown> {
	if (!Array.isArray(node.oneOf)) return node;
	const tag = findTaggedDiscriminator(node.oneOf);
	if (tag === undefined) return node;

	const literals: unknown[] = [];
	const mergedProps: Record<string, unknown> = {};
	let allClosed = true;
	let commonRequired: Set<string> | undefined;

	for (const variant of node.oneOf) {
		if (!isPlainRecord(variant) || !isPlainRecord(variant.properties)) return node;
		if (variant.additionalProperties !== false) allClosed = false;
		const tagProp = variant.properties[tag];
		if (!isPlainRecord(tagProp)) return node;
		const lit = Object.hasOwn(tagProp, "const")
			? tagProp.const
			: Array.isArray(tagProp.enum)
				? tagProp.enum[0]
				: undefined;
		literals.push(lit);
		const req = new Set(
			Array.isArray(variant.required)
				? variant.required.filter((x): x is string => typeof x === "string")
				: [],
		);
		if (commonRequired === undefined) {
			commonRequired = req;
		} else {
			for (const item of [...commonRequired]) {
				if (!req.has(item)) commonRequired.delete(item);
			}
		}
	}

	const firstTagProp = (node.oneOf[0] as Record<string, unknown>).properties as Record<
		string,
		Record<string, unknown>
	>;
	const tagDescription = firstTagProp[tag]?.description;
	mergedProps[tag] = {
		type: typeof literals[0] === "string" ? "string" : typeof literals[0],
		enum: literals,
		...(typeof tagDescription === "string" ? { description: tagDescription } : {}),
	};

	for (const variant of node.oneOf) {
		const vProps = (variant as Record<string, unknown>).properties as Record<string, unknown>;
		for (const [k, v] of Object.entries(vProps)) {
			if (k === tag || Object.hasOwn(mergedProps, k)) continue;
			mergedProps[k] = v;
		}
	}

	const required = [tag, ...[...(commonRequired ?? [])].filter((k) => k !== tag)];
	const out: Record<string, unknown> = {
		...node,
		type: "object",
		properties: mergedProps,
		required,
		...(allClosed ? { additionalProperties: false } : {}),
	};
	delete out.oneOf;
	return out;
}

function flattenTaggedOneOf(schema: Record<string, unknown>): Record<string, unknown> {
	const walk = (node: unknown): unknown => {
		if (Array.isArray(node)) return node.map(walk);
		if (!isPlainRecord(node)) return node;
		const out: Record<string, unknown> = { ...node };
		for (const key of SINGLE_SUBSCHEMA_KEYS) {
			if (Object.hasOwn(out, key) && out[key] !== undefined && typeof out[key] !== "boolean") {
				out[key] = walk(out[key]);
			}
		}
		for (const key of ARRAY_SUBSCHEMA_KEYS) {
			if (Array.isArray(out[key])) {
				out[key] = (out[key] as unknown[]).map(walk);
			}
		}
		for (const key of MAP_SUBSCHEMA_KEYS) {
			if (isPlainRecord(out[key])) {
				const nextMap: Record<string, unknown> = {};
				for (const [k, v] of Object.entries(out[key] as Record<string, unknown>)) {
					nextMap[k] = walk(v);
				}
				out[key] = nextMap;
			}
		}
		return flattenOneOfNode(out);
	};
	return walk(schema) as Record<string, unknown>;
}

function rewritePatternPropertiesSafely(
	schema: Record<string, unknown>,
	options?: {
		readonly validateRegexSafety?: boolean;
		readonly preservePatternProperties?: boolean;
	},
): { readonly schema: Record<string, unknown>; readonly unsafePattern?: string } {
	let unsafePattern: string | undefined;

	const walk = (node: unknown): unknown => {
		if (unsafePattern !== undefined) return node;
		if (Array.isArray(node)) return node.map(walk);
		if (!isPlainRecord(node)) return node;

		const out: Record<string, unknown> = { ...node };
		for (const key of SINGLE_SUBSCHEMA_KEYS) {
			if (Object.hasOwn(out, key) && out[key] !== undefined && typeof out[key] !== "boolean") {
				out[key] = walk(out[key]);
			}
		}
		for (const key of ARRAY_SUBSCHEMA_KEYS) {
			if (Array.isArray(out[key])) {
				out[key] = (out[key] as unknown[]).map(walk);
			}
		}
		if (isPlainRecord(out.properties)) {
			const nextProps: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(out.properties)) {
				nextProps[k] = walk(v);
			}
			out.properties = nextProps;
		}
		if (isPlainRecord(out.patternProperties)) {
			const entries = Object.entries(out.patternProperties);
			for (const [pattern] of entries) {
				if (options?.validateRegexSafety !== false && !isSafePatternPropertyRegex(pattern)) {
					unsafePattern = pattern;
					return out;
				}
			}
			if (options?.preservePatternProperties) {
				const nextPat: Record<string, unknown> = {};
				for (const [pattern, val] of entries) {
					nextPat[pattern] = walk(val);
				}
				out.patternProperties = nextPat;
				return out;
			}
			const valueSchemas = entries.map(([, val]) => walk(val));
			delete out.patternProperties;
			if (valueSchemas.length === 1) {
				const only = valueSchemas[0];
				out.additionalProperties =
					isPlainRecord(only) && Object.keys(only).length === 0 ? true : only;
			} else if (valueSchemas.length > 1) {
				const hasAny = valueSchemas.some((s) => isPlainRecord(s) && Object.keys(s).length === 0);
				out.additionalProperties = hasAny ? true : { anyOf: valueSchemas };
			}
			if (out.type === undefined) out.type = "object";
		}
		return out;
	};

	const rewritten = walk(schema) as Record<string, unknown>;
	return unsafePattern !== undefined ? { schema: rewritten, unsafePattern } : { schema: rewritten };
}

export function sanitizeToolSchema(
	schema: Record<string, unknown>,
	options?: {
		readonly maxDepth?: number;
		readonly validatePatternRegexSafety?: boolean;
		readonly preserveRootMetadata?: boolean;
		readonly preservePatternProperties?: boolean;
	},
): { readonly schema: Record<string, unknown>; readonly unsafePattern?: string } {
	const rawTitle = schema.title;
	const rawDesc = schema.description;
	const inlined = inlineJsonSchemaDefs(schema, options?.maxDepth);
	if (options?.preserveRootMetadata) {
		if (rawTitle !== undefined) inlined.title = rawTitle;
		if (rawDesc !== undefined) inlined.description = rawDesc;
	}
	const noNulls = dropOmittableNull(inlined);
	const flattened = flattenTaggedOneOf(noNulls);
	return rewritePatternPropertiesSafely(flattened, {
		validateRegexSafety: options?.validatePatternRegexSafety ?? true,
		...(options?.preservePatternProperties !== undefined
			? { preservePatternProperties: options.preservePatternProperties }
			: {}),
	});
}
