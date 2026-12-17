import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";

type ObjectPolicy = "args" | "stored";

interface ObjectPolicyMetadata {
	readonly policy: ObjectPolicy;
	readonly declaredKeys: ReadonlySet<PropertyKey>;
	readonly baseAst?: SchemaAST.Objects;
}

interface OpenEnumMetadata {
	readonly values: readonly string[];
	readonly fallback?: string;
}

const OBJECT_POLICY_SYMBOL = Symbol.for("@hudson/protocol/schema/object-policy");
const OPEN_ENUM_SYMBOL = Symbol.for("@hudson/protocol/schema/open-enum");
const OWN_KEYS_PRECHECK_SYMBOL = Symbol.for("@hudson/protocol/schema/own-keys-precheck");

type SymbolAnnotations = Record<PropertyKey, unknown>;

function readAnnotation<T>(ast: SchemaAST.AST, key: symbol): T | undefined {
	const annotations = ast.annotations as SymbolAnnotations | undefined;
	if (annotations !== undefined && key in annotations) {
		return annotations[key] as T;
	}
	if (ast.checks !== undefined) {
		for (let i = ast.checks.length - 1; i >= 0; i--) {
			const checkAnn = ast.checks[i]?.annotations as SymbolAnnotations | undefined;
			if (checkAnn !== undefined && key in checkAnn) {
				return checkAnn[key] as T;
			}
		}
	}
	return undefined;
}

function withSymbolAnnotation<S extends Schema.Top>(schema: S, key: symbol, value: unknown): S {
	return schema.annotate({ [key]: value }) as S;
}

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function makeOwnKeysIssue(
	input: unknown,
	declaredKeys: ReadonlySet<PropertyKey>,
	baseAst: SchemaAST.AST,
): SchemaIssue.Issue | undefined {
	if (!isPlainObject(input)) {
		return new SchemaIssue.InvalidType(baseAst, input);
	}
	const unexpectedKeys: Array<PropertyKey> = [];
	for (const key of Reflect.ownKeys(input)) {
		if (!declaredKeys.has(key)) {
			unexpectedKeys.push(key);
		}
	}
	if (unexpectedKeys.length === 0) return undefined;
	if (unexpectedKeys.length === 1) {
		const key = unexpectedKeys[0];
		if (key === undefined) return undefined;
		return new SchemaIssue.Pointer(
			[key],
			new SchemaIssue.UnexpectedKey(baseAst, Reflect.get(input, key)),
		);
	}
	const issues = unexpectedKeys.map(
		(key) =>
			new SchemaIssue.Pointer(
				[key],
				new SchemaIssue.UnexpectedKey(baseAst, Reflect.get(input, key)),
			),
	);
	const [first, ...rest] = issues;
	if (first === undefined) return undefined;
	return new SchemaIssue.Composite(baseAst, [first, ...rest]);
}

function safeDefineOwnProperty<T extends object>(target: T, key: PropertyKey, value: unknown): T {
	Object.defineProperty(target, key, {
		value,
		writable: true,
		enumerable: true,
		configurable: true,
	});
	return target;
}

interface StoredSchema<F extends Schema.Struct.Fields>
	extends Schema.Codec<
		Schema.Struct<F>["Type"] & { readonly [x: string]: unknown },
		Schema.Struct<F>["Encoded"] & { readonly [x: string]: unknown },
		Schema.Struct<F>["DecodingServices"],
		Schema.Struct<F>["EncodingServices"]
	> {
	readonly fields: F;
}

interface ArgsSchema<F extends Schema.Struct.Fields>
	extends Schema.Codec<
		Schema.Struct<F>["Type"],
		Schema.Struct<F>["Encoded"],
		Schema.Struct<F>["DecodingServices"],
		Schema.Struct<F>["EncodingServices"]
	> {
	readonly fields: F;
}

export function stored<const F extends Schema.Struct.Fields>(fields: F): StoredSchema<F> {
	const base = Schema.Struct(fields);
	const declaredKeys = new Set<PropertyKey>(Reflect.ownKeys(fields));
	const loose = withSymbolAnnotation(
		Schema.StructWithRest(base, [Schema.Record(Schema.String, Schema.Unknown)]),
		OBJECT_POLICY_SYMBOL,
		{ policy: "stored", declaredKeys } satisfies ObjectPolicyMetadata,
	);
	return Schema.make<StoredSchema<F>>(loose.ast, { fields });
}

export function args<const F extends Schema.Struct.Fields>(fields: F): ArgsSchema<F> {
	const base = Schema.Struct(fields);
	const baseType: Schema.Codec<Schema.Struct<F>["Type"], Schema.Struct<F>["Type"], never, never> =
		Schema.toType(base);
	const declaredKeys = new Set<PropertyKey>(Reflect.ownKeys(fields));
	const policyMeta: ObjectPolicyMetadata = { policy: "args", declaredKeys, baseAst: base.ast };

	const decodedStrictAst = new SchemaAST.Declaration(
		[baseType.ast],
		() => (input, _self, options) => {
			const ownIssue = makeOwnKeysIssue(input, declaredKeys, base.ast);
			if (ownIssue !== undefined) return Effect.fail(ownIssue);
			return Schema.decodeUnknownEffect(baseType)(input, options).pipe(
				Effect.mapError((err) => err.issue),
			);
		},
		{ [OBJECT_POLICY_SYMBOL]: policyMeta },
	);
	const decodedStrict =
		Schema.make<Schema.Codec<Schema.Struct<F>["Type"], Schema.Struct<F>["Type"], never, never>>(
			decodedStrictAst,
		);

	const ownKeysPrecheck = withSymbolAnnotation(
		Schema.Unknown.check(
			Schema.makeFilter((input) => makeOwnKeysIssue(input, declaredKeys, base.ast)),
		),
		OWN_KEYS_PRECHECK_SYMBOL,
		true,
	);

	const encodedThroughBase = base.pipe(
		Schema.decodeTo(decodedStrict, {
			decode: SchemaGetter.passthrough(),
			encode: SchemaGetter.passthrough(),
		}),
	);

	const strict = withSymbolAnnotation(
		ownKeysPrecheck.pipe(
			Schema.decodeTo(encodedThroughBase, {
				decode: SchemaGetter.transform((input) => input as Schema.Struct<F>["Encoded"]),
				encode: SchemaGetter.passthroughSupertype(),
			}),
		),
		OBJECT_POLICY_SYMBOL,
		policyMeta,
	);
	return Schema.make<ArgsSchema<F>>(strict.ast, { fields });
}

type OpenEnumValue<V extends readonly [string, ...Array<string>]> = V[number] | (string & {});

interface OpenEnumFallbackValue<V extends readonly [string, ...Array<string>]> {
	readonly value: V[number];
	readonly raw: string;
}

type OpenEnumStringSchema<V extends readonly [string, ...Array<string>]> = Schema.Codec<
	OpenEnumValue<V>,
	string,
	never,
	never
>;

type OpenEnumFallbackSchema<V extends readonly [string, ...Array<string>]> = Schema.Codec<
	OpenEnumFallbackValue<V>,
	string,
	never,
	never
>;

export function openEnum<const V extends readonly [string, ...Array<string>]>(
	knownLiterals: V,
): OpenEnumStringSchema<V>;
export function openEnum<const V extends readonly [string, ...Array<string>]>(
	knownLiterals: V,
	fallback: NoInfer<V[number]>,
): OpenEnumFallbackSchema<V>;
export function openEnum<const V extends readonly [string, ...Array<string>]>(
	knownLiterals: V,
	fallback?: NoInfer<V[number]>,
): OpenEnumStringSchema<V> | OpenEnumFallbackSchema<V> {
	if (knownLiterals.length === 0) {
		throw new RangeError("openEnum requires at least one known literal");
	}
	if (fallback === undefined) {
		const meta: OpenEnumMetadata = { values: [...knownLiterals] };
		const annotated = withSymbolAnnotation(
			Schema.String.annotate({ "x-hudson-open-enum": [...knownLiterals] }),
			OPEN_ENUM_SYMBOL,
			meta,
		);
		return Schema.make<OpenEnumStringSchema<V>>(annotated.ast);
	}
	const known = Schema.Literals(knownLiterals);
	const validFallback = Schema.decodeUnknownSync(known)(fallback);
	const interpret = (raw: string): V[number] =>
		knownLiterals.find((entry) => entry === raw) ?? validFallback;
	const source = Schema.String.annotate({
		"x-hudson-open-enum": [...knownLiterals],
		"x-hudson-fallback": validFallback,
	});
	const target = Schema.Struct({ value: known, raw: Schema.String }).check(
		Schema.makeFilter(({ value, raw }) => value === interpret(raw)),
	);
	const meta: OpenEnumMetadata = { values: [...knownLiterals], fallback: validFallback };
	const codec = withSymbolAnnotation(
		source.pipe(
			Schema.decodeTo(target, {
				decode: SchemaGetter.transform((raw: string) => ({ value: interpret(raw), raw })),
				encode: SchemaGetter.transform(({ raw }) => raw),
			}),
		),
		OPEN_ENUM_SYMBOL,
		meta,
	);
	return codec;
}

export function checkCatalogueSchema(
	schema: Schema.Top,
	role: "arguments" | "record" = "arguments",
): void {
	if (!Schema.isSchema(schema)) {
		throw new TypeError("catalogue entry requires an Effect Schema");
	}
	const seen = new WeakSet<SchemaAST.AST>();
	function visit(ast: SchemaAST.AST): void {
		if (seen.has(ast)) return;
		seen.add(ast);
		if (readAnnotation<OpenEnumMetadata>(ast, OPEN_ENUM_SYMBOL) !== undefined) return;
		const meta = readAnnotation<ObjectPolicyMetadata>(ast, OBJECT_POLICY_SYMBOL);
		if (meta !== undefined) {
			if (role === "record" && meta.policy === "args") {
				throw new TypeError(
					"catalogue record requires stored(); args() is only valid for call arguments",
				);
			}
			const sourceObj = meta.baseAst ?? (ast._tag === "Objects" ? ast : undefined);
			if (sourceObj !== undefined) {
				for (const prop of sourceObj.propertySignatures) {
					visit(prop.type);
				}
				for (const index of sourceObj.indexSignatures) {
					visit(index.parameter);
					visit(index.type);
				}
			}
			return;
		}
		if (ast._tag === "Objects") {
			if (ast.propertySignatures.length > 0) {
				throw new TypeError("catalogue object requires stored() or args()");
			}
			for (const index of ast.indexSignatures) {
				visit(index.parameter);
				visit(index.type);
			}
			return;
		}
		if (ast._tag === "Arrays") {
			for (const elem of ast.elements) visit(elem);
			for (const rest of ast.rest) visit(rest);
			return;
		}
		if (ast._tag === "Union") {
			const allStringLiterals =
				ast.types.length > 1 &&
				ast.types.every(
					(member) => member._tag === "Literal" && typeof member.literal === "string",
				);
			if (allStringLiterals) {
				throw new TypeError("catalogue enum requires openEnum()");
			}
			for (const member of ast.types) visit(member);
			return;
		}
		if (ast._tag === "Suspend") {
			visit(ast.thunk());
			return;
		}
		if (ast.encoding !== undefined) {
			for (const link of ast.encoding) {
				if (readAnnotation<boolean>(link.to, OWN_KEYS_PRECHECK_SYMBOL) === true) continue;
				visit(link.to);
			}
		}
	}
	visit(schema.ast);
}

function mergeAnnotations(
	inner: Schema.Annotations.Annotations | undefined,
	outer: Schema.Annotations.Annotations | undefined,
): Schema.Annotations.Annotations | undefined {
	if (inner === undefined) return outer;
	if (outer === undefined) return inner;
	return { ...inner, ...outer };
}

function applyPropertyContextAndAnnotations(
	ast: SchemaAST.AST,
	context: SchemaAST.Context | undefined,
	annotations: Schema.Annotations.Annotations | undefined,
): SchemaAST.AST {
	const mergedAnnotations = mergeAnnotations(ast.annotations, annotations);
	const mergedContext = context ?? ast.context;
	if (ast._tag === "Objects") {
		return new SchemaAST.Objects(
			ast.propertySignatures,
			ast.indexSignatures,
			mergedAnnotations,
			ast.checks,
			ast.encoding,
			mergedContext,
		);
	}
	if (ast._tag === "Arrays") {
		return new SchemaAST.Arrays(
			ast.isMutable,
			ast.elements,
			ast.rest,
			mergedAnnotations,
			ast.checks,
			ast.encoding,
			mergedContext,
		);
	}
	if (ast._tag === "Union") {
		return new SchemaAST.Union(
			ast.types,
			ast.options,
			mergedAnnotations,
			ast.checks,
			ast.encoding,
			mergedContext,
		);
	}
	if (ast._tag === "Suspend") {
		return new SchemaAST.Suspend(
			ast.thunk,
			mergedAnnotations,
			ast.checks,
			ast.encoding,
			mergedContext,
		);
	}
	const baseSchema = Schema.make<Schema.Top>(ast);
	let updated: Schema.Top =
		mergedAnnotations !== undefined ? baseSchema.annotate(mergedAnnotations) : baseSchema;
	if (mergedContext?.isOptional === true && updated.ast.context?.isOptional !== true) {
		updated = Schema.optionalKey(updated);
	}
	return updated.ast;
}

function projectPropertyTypeForJsonSchema(
	propType: SchemaAST.AST,
	memo: Map<SchemaAST.AST, SchemaAST.AST>,
): SchemaAST.AST {
	if (
		propType._tag === "Union" &&
		propType.context?.isOptional === true &&
		propType.types.some((member) => member._tag === "Undefined")
	) {
		const definedMembers = propType.types.filter((member) => member._tag !== "Undefined");
		if (definedMembers.length === 1) {
			const only = definedMembers[0];
			if (only !== undefined) {
				const projectedOnly = projectAstForJsonSchema(only, memo);
				return applyPropertyContextAndAnnotations(
					projectedOnly,
					propType.context,
					propType.annotations,
				);
			}
		}
		if (definedMembers.length > 1) {
			return new SchemaAST.Union(
				definedMembers.map((member) => projectAstForJsonSchema(member, memo)),
				propType.options,
				propType.annotations,
				propType.checks,
				propType.encoding,
				propType.context,
			);
		}
	}
	return projectAstForJsonSchema(propType, memo);
}

function projectAstForJsonSchema(
	ast: SchemaAST.AST,
	memo: Map<SchemaAST.AST, SchemaAST.AST>,
): SchemaAST.AST {
	const cached = memo.get(ast);
	if (cached !== undefined) return cached;

	const meta = readAnnotation<ObjectPolicyMetadata>(ast, OBJECT_POLICY_SYMBOL);
	if (meta?.policy === "args" && meta.baseAst !== undefined) {
		const propertySignatures = meta.baseAst.propertySignatures.map(
			(prop) =>
				new SchemaAST.PropertySignature(
					prop.name,
					projectPropertyTypeForJsonSchema(prop.type, memo),
				),
		);
		const indexSignatures =
			propertySignatures.length === 0
				? [new SchemaAST.IndexSignature(Schema.String.ast, Schema.Never.ast)]
				: [];
		const projected = new SchemaAST.Objects(
			propertySignatures,
			indexSignatures,
			ast.annotations,
			ast.checks,
			undefined,
			ast.context,
		);
		memo.set(ast, projected);
		return projected;
	}

	if (ast._tag === "Objects") {
		const propertySignatures = ast.propertySignatures.map(
			(prop) =>
				new SchemaAST.PropertySignature(
					prop.name,
					projectPropertyTypeForJsonSchema(prop.type, memo),
				),
		);
		const indexSignatures = ast.indexSignatures.map(
			(index) =>
				new SchemaAST.IndexSignature(
					projectAstForJsonSchema(index.parameter, memo),
					projectAstForJsonSchema(index.type, memo),
				),
		);
		const projected = new SchemaAST.Objects(
			propertySignatures,
			indexSignatures,
			ast.annotations,
			ast.checks,
			ast.encoding,
			ast.context,
		);
		memo.set(ast, projected);
		return projected;
	}

	if (ast._tag === "Arrays") {
		const projected = new SchemaAST.Arrays(
			ast.isMutable,
			ast.elements.map((elem) => projectAstForJsonSchema(elem, memo)),
			ast.rest.map((rest) => projectAstForJsonSchema(rest, memo)),
			ast.annotations,
			ast.checks,
			ast.encoding,
			ast.context,
		);
		memo.set(ast, projected);
		return projected;
	}

	if (ast._tag === "Union") {
		const projected = new SchemaAST.Union(
			ast.types.map((member) => projectAstForJsonSchema(member, memo)),
			ast.options,
			ast.annotations,
			ast.checks,
			ast.encoding,
			ast.context,
		);
		memo.set(ast, projected);
		return projected;
	}

	if (ast._tag === "Suspend") {
		const projected = new SchemaAST.Suspend(
			() => projectAstForJsonSchema(ast.thunk(), memo),
			ast.annotations,
			ast.checks,
			ast.encoding,
			ast.context,
		);
		memo.set(ast, projected);
		return projected;
	}

	memo.set(ast, ast);
	return ast;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function isOpenRestAllOf(value: unknown): boolean {
	if (!Array.isArray(value) || value.length !== 1) return false;
	const entry = value[0];
	if (!isPlainObject(entry)) return false;
	const keys = Object.keys(entry);
	if (keys.length !== 2) return false;
	if (entry.type !== "object") return false;
	return (
		isPlainObject(entry.additionalProperties) &&
		Object.keys(entry.additionalProperties).length === 0
	);
}

function normalizeJsonSchemaNode(node: unknown): unknown {
	if (Array.isArray(node)) {
		return node.map((item) => normalizeJsonSchemaNode(item));
	}
	if (!isPlainObject(node)) {
		return node;
	}
	const staging = Object.create(null) as Record<string, unknown>;
	const rawKeys = Object.keys(node).sort(compareCodeUnits);
	for (const key of rawKeys) {
		const value = node[key];
		if (key === "allOf" && isOpenRestAllOf(value)) {
			safeDefineOwnProperty(staging, "additionalProperties", true);
			continue;
		}
		if (key === "required" && Array.isArray(value)) {
			safeDefineOwnProperty(
				staging,
				key,
				[...value].map((item) => String(item)).sort(compareCodeUnits),
			);
			continue;
		}
		safeDefineOwnProperty(staging, key, normalizeJsonSchemaNode(value));
	}
	if (staging.type === "object" && !Object.hasOwn(staging, "properties")) {
		if (staging.additionalProperties === false) {
			safeDefineOwnProperty(staging, "properties", {});
		} else if (
			!Object.hasOwn(staging, "additionalProperties") &&
			!Object.hasOwn(staging, "patternProperties")
		) {
			safeDefineOwnProperty(staging, "properties", {});
			safeDefineOwnProperty(staging, "additionalProperties", true);
		}
	}
	const orderedKeys = Object.keys(staging).sort(compareCodeUnits);
	const out: Record<string, unknown> = {};
	for (const key of orderedKeys) {
		safeDefineOwnProperty(out, key, staging[key]);
	}
	return out;
}

interface ToolJsonSchemaOptions {
	readonly includeSchemaDialect?: boolean;
}

export function toToolJsonSchema(
	schema: Schema.Top,
	options?: ToolJsonSchemaOptions,
): JsonSchema.JsonSchema {
	const projected = Schema.make(projectAstForJsonSchema(schema.ast, new Map()));
	const doc = Schema.toJsonSchemaDocument(projected, {
		onExcessProperty: "error",
		includeAnnotationKey: (key) => key.startsWith("x-"),
	});
	const root = normalizeJsonSchemaNode(doc.schema) as Record<string, unknown>;
	const definitionKeys = Object.keys(doc.definitions).sort(compareCodeUnits);
	if (definitionKeys.length > 0) {
		const defs: Record<string, unknown> = {};
		for (const key of definitionKeys) {
			safeDefineOwnProperty(defs, key, normalizeJsonSchemaNode(doc.definitions[key]));
		}
		safeDefineOwnProperty(root, "$defs", defs);
	}
	if (options?.includeSchemaDialect === true) {
		safeDefineOwnProperty(root, "$schema", "https://json-schema.org/draft/2020-12/schema");
	}
	return normalizeJsonSchemaNode(root) as JsonSchema.JsonSchema;
}
