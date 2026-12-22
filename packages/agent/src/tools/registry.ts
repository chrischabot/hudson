import type { InferenceToolDefinition } from "@hudson/inference/types";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import {
	type CompiledJsonSchema,
	compileJsonSchema,
	type JsonSchemaIssue,
} from "@hudson/protocol/json-schema-runtime";
import { utf8ByteLength } from "@hudson/shared/output";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { estimateTokens } from "../result.ts";
import { sanitizeToolSchema } from "../schema-hygiene.ts";
import {
	ALL_FIXED_TOOL_NAMES,
	ORDINARY_RESIDENT_TOOL_LIMIT,
	RESIDENT_DECLARATIONS_MAX_TOKENS,
	type RegisteredTool,
	TOOL_SCHEMA_MAX_BYTES,
	TOOL_SIGNATURE_MAX_CHARS,
	type ToolExecutionResult,
	ToolRegistry,
	ToolRegistryError,
	type ToolRegistryService,
} from "../types.ts";

const FIXED_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>(ALL_FIXED_TOOL_NAMES);

import { createAllFixedTools } from "./factory.ts";
import { isPlainRecord } from "./shared.ts";
import type {
	MutableToolRegistryService,
	ResidentBudgetOptions,
	ToolRegistryOptions,
} from "./types.ts";

function assertClosedObjectSchemas(
	schema: unknown,
	path: string,
	seen: Set<object>,
	toolName: string,
): ToolRegistryError | undefined {
	if (!isPlainRecord(schema) || seen.has(schema)) return undefined;
	seen.add(schema);
	if (
		(schema.type === "object" ||
			(Array.isArray(schema.type) && schema.type.includes("object")) ||
			schema.properties !== undefined) &&
		schema.additionalProperties !== false
	) {
		return new ToolRegistryError({
			code: "invalid_arguments",
			toolName,
			message: `Schema at ${path} requires additionalProperties: false`,
		});
	}
	for (const field of [
		"properties",
		"patternProperties",
		"$defs",
		"definitions",
		"dependentSchemas",
	] as const) {
		const children = schema[field];
		if (isPlainRecord(children)) {
			for (const [key, child] of Object.entries(children)) {
				const err = assertClosedObjectSchemas(child, `${path}.${field}.${key}`, seen, toolName);
				if (err) return err;
			}
		}
	}
	for (const field of [
		"items",
		"prefixItems",
		"allOf",
		"anyOf",
		"oneOf",
		"not",
		"if",
		"then",
		"else",
	] as const) {
		const child = schema[field];
		if (Array.isArray(child)) {
			for (let i = 0; i < child.length; i++) {
				const err = assertClosedObjectSchemas(child[i], `${path}.${field}[${i}]`, seen, toolName);
				if (err) return err;
			}
		} else if (child !== undefined) {
			const err = assertClosedObjectSchemas(child, `${path}.${field}`, seen, toolName);
			if (err) return err;
		}
	}
	return undefined;
}

export function toInferenceToolDefinition(tool: RegisteredTool): InferenceToolDefinition {
	const parameters = FIXED_TOOL_NAME_SET.has(tool.name)
		? tool.parameters
		: sanitizeToolSchema(tool.parameters).schema;
	return {
		kind: tool.kind ?? "function",
		name: tool.name,
		description: tool.description,
		parameters,
		...(tool.strict !== undefined ? { strict: tool.strict } : { strict: false }),
		...(tool.grammar !== undefined ? { grammar: tool.grammar } : {}),
	};
}

export function computeDeclarationDigest(definitions: readonly InferenceToolDefinition[]): string {
	// invariant(07 §4): hash exact serialized provider definition bytes without mutating schema keyword order
	const serialized = JSON.stringify(
		definitions.map((def) => ({
			kind: def.kind,
			name: def.name,
			description: def.description,
			...(def.parameters !== undefined ? { parameters: def.parameters } : {}),
			...(def.strict !== undefined ? { strict: def.strict } : {}),
			...(def.grammar !== undefined ? { grammar: def.grammar } : {}),
			...(def.hostedType !== undefined ? { hostedType: def.hostedType } : {}),
			...(def.additional !== undefined ? { additional: def.additional } : {}),
		})),
	);
	return sha256Hex(serialized);
}

export function repairToolArguments(
	schema: Record<string, unknown>,
	raw: Record<string, unknown>,
): { readonly value: Record<string, unknown>; readonly notes: readonly string[] } {
	const notes: string[] = [];

	const initial: Record<string, unknown> = { ...raw };

	const visit = (shape: unknown, value: unknown, field: string): unknown => {
		if (!isPlainRecord(shape)) return value;
		const expectedType = shape.type;

		if (typeof value === "string") {
			if (
				(expectedType === "integer" || expectedType === "number") &&
				/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?$/u.test(value)
			) {
				const parsed = Number(value);
				if (
					Number.isFinite(parsed) &&
					(expectedType !== "integer" || Number.isSafeInteger(parsed))
				) {
					notes.push(`${field} was given as a string; pass a number next time.`);
					return parsed;
				}
			}
			if (expectedType === "array" || expectedType === "object") {
				try {
					const decoded: unknown = JSON.parse(value);
					if (
						(expectedType === "array" && Array.isArray(decoded)) ||
						(expectedType === "object" && isPlainRecord(decoded))
					) {
						notes.push(`${field} was given as a JSON string; pass a structured value next time.`);
						value = decoded;
					}
				} catch {}
			}
		}

		if (expectedType === "array" && Array.isArray(value)) {
			return value.map((item, idx) => visit(shape.items, item, `${field}[${idx}]`));
		}

		if (expectedType !== "object" || !isPlainRecord(value) || !isPlainRecord(shape.properties)) {
			return value;
		}

		const props = shape.properties;
		const copy: Record<string, unknown> = { ...value };
		const aliases = ["file_path", "filepath"].filter(
			(alias) => Object.hasOwn(copy, alias) && !Object.hasOwn(props, alias),
		);
		if (Object.hasOwn(props, "path") && aliases.length === 1 && !Object.hasOwn(copy, "path")) {
			const alias = aliases[0];
			if (alias) {
				copy.path = copy[alias];
				delete copy[alias];
				notes.push(`path was given as ${alias}; pass path next time.`);
			}
		}

		const result: Record<string, unknown> = {};
		for (const [key, child] of Object.entries(copy)) {
			result[key] = Object.hasOwn(props, key)
				? visit(props[key], child, field ? `${field}.${key}` : key)
				: child;
		}
		return result;
	};

	const repaired = visit(schema, initial, "");
	return {
		value: isPlainRecord(repaired) ? repaired : initial,
		notes,
	};
}

export function validateResidentBudget(
	tools: readonly RegisteredTool[],
	options?: ResidentBudgetOptions,
): Effect.Effect<void, ToolRegistryError> {
	return Effect.suspend(() => {
		const calibration = options?.calibration ?? 1;
		const hasCallToolFallback =
			options?.brokerFallback === true &&
			tools.some((tool) => tool.name === "call_tool" && (tool.kind ?? "function") === "function");
		const presentationCount = options?.frontstagePresentation
			? tools.filter(
					(t) =>
						["ui_render", "html_render", "suggest_replies"].includes(t.name) &&
						t.policy.namespace === "presentation",
				).length
			: 0;
		const functionLimit =
			ORDINARY_RESIDENT_TOOL_LIMIT + (hasCallToolFallback ? 1 : 0) + presentationCount;

		const counted = tools.filter(
			(tool) => !(tool.name === "exec" && tool.kind === "custom"),
		).length;
		if (counted > functionLimit) {
			return Effect.fail(
				new ToolRegistryError({
					code: "budget_exceeded",
					message: `Resident tool set exceeds function limit: ${counted} > ${functionLimit}`,
				}),
			);
		}

		const definitions = tools.map(toInferenceToolDefinition);
		const totalTokens = estimateTokens(JSON.stringify(definitions), calibration);
		if (totalTokens >= RESIDENT_DECLARATIONS_MAX_TOKENS) {
			return Effect.fail(
				new ToolRegistryError({
					code: "budget_exceeded",
					message: `Resident tool definitions exceed token budget: ${totalTokens} >= ${RESIDENT_DECLARATIONS_MAX_TOKENS}`,
				}),
			);
		}
		return Effect.void;
	});
}

interface CompiledRegisteredEntry {
	readonly tool: RegisteredTool;
	readonly compiled: CompiledJsonSchema;
	readonly definition: InferenceToolDefinition;
}

interface RegistrySnapshot {
	readonly epoch: number;
	readonly entries: ReadonlyMap<string, CompiledRegisteredEntry>;
	readonly order: readonly string[];
}

function validateAndCompileTool(
	tool: RegisteredTool,
	enforceClosedObjects: boolean,
): Effect.Effect<CompiledRegisteredEntry, ToolRegistryError> {
	return Effect.gen(function* () {
		if (!tool.name || !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/u.test(tool.name)) {
			return yield* new ToolRegistryError({
				code: "install_failed",
				toolName: tool.name,
				message: `Invalid tool name: "${tool.name}"`,
			});
		}

		if (
			tool.policy.signature !== undefined &&
			tool.policy.signature.length > TOOL_SIGNATURE_MAX_CHARS
		) {
			return yield* new ToolRegistryError({
				code: "signature_too_long",
				toolName: tool.name,
				message: `Tool "${tool.name}" signature length ${tool.policy.signature.length} exceeds ${TOOL_SIGNATURE_MAX_CHARS} characters`,
			});
		}

		if (enforceClosedObjects) {
			const closedErr = assertClosedObjectSchemas(tool.parameters, tool.name, new Set(), tool.name);
			if (closedErr) return yield* closedErr;
		}

		const schemaBytes = yield* Effect.try({
			try: () => utf8ByteLength(canonicalJson(tool.parameters)),
			catch: (error) =>
				new ToolRegistryError({
					code: "install_failed",
					toolName: tool.name,
					message: `Tool "${tool.name}" schema is not canonical JSON: ${error instanceof Error ? error.message : String(error)}`,
				}),
		});
		if (schemaBytes > TOOL_SCHEMA_MAX_BYTES) {
			return yield* new ToolRegistryError({
				code: "schema_too_large",
				toolName: tool.name,
				message: `Tool "${tool.name}" schema (${schemaBytes} bytes) exceeds limit of ${TOOL_SCHEMA_MAX_BYTES} bytes`,
			});
		}

		const compiled = compileJsonSchema(tool.parameters);
		if (!compiled.ok) {
			return yield* new ToolRegistryError({
				code: "install_failed",
				toolName: tool.name,
				message: `Tool "${tool.name}" parameter schema is invalid: ${compiled.schemaIssues[0]?.message ?? "invalid schema"}`,
			});
		}

		return {
			tool,
			compiled,
			definition: toInferenceToolDefinition(tool),
		};
	});
}

function formatSchemaIssues(toolName: string, issues: readonly JsonSchemaIssue[]): string {
	const summary = issues
		.slice(0, 4)
		.map((issue) => `${issue.path}: ${issue.message}`)
		.join("; ");
	return `Invalid arguments for ${toolName}: ${summary}`;
}

function withRepairNotes(
	result: ToolExecutionResult,
	notes: readonly string[],
): ToolExecutionResult {
	if (notes.length === 0) return result;
	const noteText = notes.map((note) => `Note: ${note}`).join("\n");
	const existingNotes = Array.isArray(result.details?.repairNotes)
		? result.details.repairNotes
		: [];
	return {
		...result,
		content: [...result.content, { type: "text", text: noteText }],
		...(result.fullText !== undefined ? { fullText: `${result.fullText}\n${noteText}` } : {}),
		details: {
			...result.details,
			repairNotes: [...existingNotes, ...notes],
		},
	};
}

function buildSnapshot(
	epoch: number,
	tools: readonly RegisteredTool[],
	enforceClosedObjects: boolean,
	validateResident: boolean,
	residentBudget?: ResidentBudgetOptions,
): Effect.Effect<RegistrySnapshot, ToolRegistryError> {
	return Effect.gen(function* () {
		const entries = new Map<string, CompiledRegisteredEntry>();
		const order: string[] = [];

		for (const tool of tools) {
			if (entries.has(tool.name)) {
				return yield* new ToolRegistryError({
					code: "duplicate_tool",
					toolName: tool.name,
					message: `Duplicate tool registration: "${tool.name}"`,
				});
			}
			const compiled = yield* validateAndCompileTool(tool, enforceClosedObjects);
			entries.set(tool.name, compiled);
			order.push(tool.name);
		}

		if (validateResident) {
			const residentTools = tools.filter((tool) => tool.policy.deferred !== true);
			yield* validateResidentBudget(residentTools, residentBudget);
		}

		return {
			epoch,
			entries,
			order,
		};
	});
}

export function restrictToolRegistryToParent(
	registry: ToolRegistryService,
	parentAllowedNames: ReadonlySet<string> | readonly string[],
): ToolRegistryService {
	const allowed = new Set<string>(parentAllowedNames);

	return {
		epoch: () => registry.epoch(),
		listAll: () =>
			registry
				.listAll()
				.pipe(Effect.map((tools) => tools.filter((tool) => allowed.has(tool.name)))),
		listExposed: (options) =>
			registry.listExposed({
				...(options?.residentNames !== undefined
					? { residentNames: options.residentNames.filter((name) => allowed.has(name)) }
					: {}),
				...(options?.loadedNames !== undefined
					? { loadedNames: options.loadedNames.filter((name) => allowed.has(name)) }
					: {}),
				allowedFilter: (tool) =>
					allowed.has(tool.name) && (options?.allowedFilter ? options.allowedFilter(tool) : true),
			}),
		get: (name) => (allowed.has(name) ? registry.get(name) : Effect.succeed(undefined)),
		declarationDigest: (definitions) => registry.declarationDigest(definitions),
		invoke: (name, args, ctx) => {
			if (!allowed.has(name)) {
				return Effect.fail(
					new ToolRegistryError({
						code: "unauthorized_tool",
						toolName: name,
						message: `Tool "${name}" is not permitted by parent helper intersection.`,
					}),
				);
			}
			return registry.invoke(name, args, ctx);
		},
	};
}

export function makeToolRegistry(
	options?: ToolRegistryOptions,
): Effect.Effect<MutableToolRegistryService, ToolRegistryError> {
	return Effect.gen(function* () {
		const enforceClosedObjects = options?.enforceClosedObjects ?? true;
		const validateResident = options?.validateResidentOnInit ?? true;
		const allowed = options?.allowedNames ? new Set(options.allowedNames) : undefined;
		const candidates = options?.initialTools ?? createAllFixedTools();
		const permitted = allowed ? candidates.filter((tool) => allowed.has(tool.name)) : candidates;
		const forMount = (tool: RegisteredTool) =>
			allowed && !allowed.has("tool_search") && tool.policy.deferred
				? { ...tool, policy: { ...tool.policy, deferred: false } }
				: tool;
		const initialTools = permitted.map(forMount);
		const initialEpoch = options?.initialEpoch ?? 1;

		const initialSnapshot = yield* buildSnapshot(
			initialEpoch,
			initialTools,
			enforceClosedObjects,
			validateResident,
			options?.residentBudget,
		);

		const snapshotRef = yield* Ref.make<RegistrySnapshot>(initialSnapshot);

		const currentSnapshot = () =>
			Effect.gen(function* () {
				const snapshot = yield* Ref.get(snapshotRef);
				if (!options?.liveMount) return snapshot;
				const mount = yield* options.liveMount();
				const names = new Set(mount.names);
				const entries = new Map([...snapshot.entries].filter(([name]) => names.has(name)));
				return {
					...snapshot,
					epoch: snapshot.epoch + mount.generation,
					order: snapshot.order.filter((name) => names.has(name)),
					entries,
				};
			});
		const service: MutableToolRegistryService = {
			epoch: () => currentSnapshot().pipe(Effect.map((snap) => snap.epoch)),

			listAll: () =>
				currentSnapshot().pipe(
					Effect.map((snap) =>
						snap.order
							.map((name) => snap.entries.get(name)?.tool)
							.filter((tool): tool is RegisteredTool => tool !== undefined),
					),
				),

			listExposed: (exposeOpts) =>
				currentSnapshot().pipe(
					Effect.map((snap) => {
						const filter = exposeOpts?.allowedFilter;
						const exposedNames: string[] = [];
						const seen = new Set<string>();

						const pushIfValid = (name: string) => {
							if (seen.has(name)) return;
							const entry = snap.entries.get(name);
							if (!entry) return;
							if (filter && !filter(entry.tool)) return;
							seen.add(name);
							exposedNames.push(name);
						};

						if (exposeOpts?.residentNames !== undefined) {
							for (const name of exposeOpts.residentNames) pushIfValid(name);
						} else {
							for (const name of snap.order) {
								const entry = snap.entries.get(name);
								if (entry && entry.tool.policy.deferred !== true) {
									pushIfValid(name);
								}
							}
						}

						if (exposeOpts?.loadedNames !== undefined) {
							for (const name of exposeOpts.loadedNames) pushIfValid(name);
						}

						return exposedNames
							.map((name) => snap.entries.get(name)?.definition)
							.filter((def): def is InferenceToolDefinition => def !== undefined);
					}),
				),

			get: (name) => currentSnapshot().pipe(Effect.map((snap) => snap.entries.get(name)?.tool)),

			declarationDigest: (definitions) => Effect.sync(() => computeDeclarationDigest(definitions)),

			invoke: (name, rawArgs, ctx) =>
				Effect.gen(function* () {
					const snap = yield* currentSnapshot();
					const entry = snap.entries.get(name);
					if (!entry) {
						return yield* new ToolRegistryError({
							code: "tool_not_found",
							toolName: name,
							message: `Tool "${name}" is not registered in catalogue epoch ${snap.epoch}.`,
						});
					}

					if (name === "fast_path" && entry.tool.policy.namespace === "executive")
						return yield* entry.tool.execute(rawArgs, ctx);
					const repaired = repairToolArguments(entry.tool.parameters, rawArgs);
					const validation = entry.compiled.validate(repaired.value);
					if (!validation.ok) {
						return yield* new ToolRegistryError({
							code: "invalid_arguments",
							toolName: name,
							message: formatSchemaIssues(name, validation.issues),
						});
					}

					const validatedArgs = isPlainRecord(validation.value) ? validation.value : repaired.value;
					if (name !== "tool_search" && name !== "call_tool") {
						const result = yield* entry.tool.execute(validatedArgs, ctx);
						return withRepairNotes(result, repaired.notes);
					}
					const deferredTools = [...snap.entries.values()]
						.map((candidate) => candidate.tool)
						.filter((tool) => tool.policy.deferred === true);
					const target =
						name === "call_tool" && typeof validatedArgs.name === "string"
							? deferredTools.find((tool) => tool.name === validatedArgs.name)
							: undefined;
					if (target) {
						const result = yield* service.invoke(
							target.name,
							isPlainRecord(validatedArgs.arguments) ? validatedArgs.arguments : {},
							ctx,
						);
						return withRepairNotes(result, repaired.notes);
					}
					const result = yield* entry.tool.execute(validatedArgs, {
						...ctx,
						deferredTools,
						canCallTool: snap.entries.has("call_tool"),
					});
					return withRepairNotes(result, repaired.notes);
				}),

			installBatch: (additionalTools, installOpts) =>
				Effect.gen(function* () {
					// invariant(07 §4): compile and validate the full batch before swapping the immutable epoch snapshot so failures roll back atomically
					const current = yield* Ref.get(snapshotRef);
					const nextEntries = new Map(current.entries);
					const nextOrder = [...current.order];
					const checkClosed = installOpts?.enforceClosedObjects ?? enforceClosedObjects;

					for (const tool of additionalTools) {
						if (allowed && !allowed.has(tool.name))
							return yield* new ToolRegistryError({
								code: "unauthorized_tool",
								toolName: tool.name,
								message: "Tool exceeds the current principal grant.",
							});
						if (nextEntries.has(tool.name)) {
							return yield* new ToolRegistryError({
								code: "duplicate_tool",
								toolName: tool.name,
								message: `Cannot install duplicate tool "${tool.name}"; batch rolled back.`,
							});
						}
						const compiled = yield* validateAndCompileTool(forMount(tool), checkClosed);
						nextEntries.set(tool.name, compiled);
						nextOrder.push(tool.name);
					}

					const allTools = nextOrder
						.map((name) => nextEntries.get(name)?.tool)
						.filter((tool): tool is RegisteredTool => tool !== undefined);
					const residentTools = allTools.filter((tool) => tool.policy.deferred !== true);
					yield* validateResidentBudget(residentTools, options?.residentBudget);

					const nextEpoch = current.epoch + 1;
					const updated = yield* Ref.modify(snapshotRef, (live) => {
						if (live.epoch !== current.epoch) {
							return [false, live] as const;
						}
						return [
							true,
							{
								epoch: nextEpoch,
								entries: nextEntries,
								order: nextOrder,
							},
						] as const;
					});

					if (!updated) {
						return yield* new ToolRegistryError({
							code: "version_conflict",
							message: `Catalogue epoch advanced during install (expected ${current.epoch}); batch rolled back.`,
						});
					}
					return nextEpoch;
				}),

			restrictToParent: (parentAllowedNames) =>
				restrictToolRegistryToParent(service, parentAllowedNames),
		};

		return service;
	});
}

export function ToolRegistryLive(
	options?: ToolRegistryOptions,
): Layer.Layer<ToolRegistry, ToolRegistryError> {
	return Layer.effect(ToolRegistry, makeToolRegistry(options));
}
