import type { InferenceToolDefinition } from "@hudson/inference/types";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { ConversationId } from "@hudson/protocol/ids";
import {
	compileJsonSchema,
	type JsonSchemaIssue,
	MAX_JSON_SCHEMA_DEPTH,
} from "@hudson/protocol/json-schema-runtime";
import {
	BM25_B,
	BM25_K1,
	buildCapabilityIndex,
	type CapabilitySearchCard,
	type CapabilitySearchIndex,
	compareUtf8Bytes,
	FIELD_WEIGHTS,
	indexCapabilityCard,
	nearestToolNames,
	type RankedCapabilityHit,
} from "@hudson/shared/discovery";
import { characterEnd, utf8ByteLength } from "@hudson/shared/output";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { resolvePointer, sanitizeToolSchema } from "./schema-hygiene.ts";
import {
	ALL_FIXED_TOOL_NAMES,
	DISCOVERED_TOOLS_MAX_FUNCTIONS,
	DISCOVERED_TOOLS_MAX_TOKENS,
	TOOL_SCHEMA_MAX_BYTES,
} from "./types.ts";

export { BM25_B, BM25_K1, compareUtf8Bytes, FIELD_WEIGHTS, indexCapabilityCard, nearestToolNames };

export const DISCOVERY_DEFAULT_LIMIT = 8;
export const DISCOVERY_MAX_LIMIT = 20;
export const MCP_DESCRIPTION_MAX_CHARS = 2_000;
export const MCP_TOOL_NAME_MAX_CHARS = 64;
export const DISCOVERY_COMPACTION_PRESSURE_RATIO = 0.85;

const FIXED_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>(ALL_FIXED_TOOL_NAMES);
const EXTERNAL_URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/u;
const MCP_SCOPE_NAMES = new Set(["thread", "role", "project", "repository"]);
const BYTES_PER_ESTIMATED_TOKEN = 4;

export class ToolDiscoveryError extends Data.TaggedError("ToolDiscoveryError")<{
	readonly code:
		| "invalid_mcp_declaration"
		| "external_ref_forbidden"
		| "schema_cycle_detected"
		| "schema_depth_exceeded"
		| "schema_too_large"
		| "namespace_collision"
		| "revision_mismatch"
		| "unauthorized_tool"
		| "not_pinned";
	readonly toolName?: string;
	readonly message: string;
	readonly issues?: readonly JsonSchemaIssue[];
}> {}

export interface DiscoverableToolCard extends CapabilitySearchCard {
	readonly revision: string;
	readonly declarationDigest: string;
	readonly definition: InferenceToolDefinition;
	readonly sourceKind: "builtin" | "mcp" | "skill_script" | "native";
	readonly server?: string;
	readonly sourceToolName?: string;
	readonly deferred?: boolean;
	readonly estimatedTokens?: number;
}

export interface DiscoveryCatalogueSnapshot {
	readonly revision: string;
	readonly cards: readonly DiscoverableToolCard[];
}

export interface AuthorizedDiscoveryView {
	readonly viewId: string;
	readonly isAllowed: (card: DiscoverableToolCard) => boolean;
}

export interface ToolSearchRequest {
	readonly catalogue: DiscoveryCatalogueSnapshot;
	readonly query: string;
	readonly view: AuthorizedDiscoveryView;
	readonly limit?: number;
	readonly offset?: number;
}

export interface ToolSearchResponse {
	readonly total: number;
	readonly mode: "select" | "ranked";
	readonly catalogueRevision: string;
	readonly hits: readonly RankedCapabilityHit<DiscoverableToolCard>[];
	readonly queryTerms: readonly string[];
	readonly missingSelections?: readonly string[];
	readonly nearest?: readonly string[];
}

export interface McpRawToolDeclaration {
	readonly server: string;
	readonly toolName: string;
	readonly revision: string;
	readonly description?: string;
	readonly inputSchema: unknown;
	readonly outputSchema?: unknown;
	readonly sourceId?: string;
	readonly expectedDigest?: string;
	readonly tags?: readonly string[];
	readonly summary?: string;
	readonly annotations?: Readonly<Record<string, unknown>>;
}

export interface McpAdmissionOptions {
	readonly existingExposedNames?: ReadonlySet<string>;
	readonly maxSchemaBytes?: number;
	readonly maxDescriptionChars?: number;
	readonly maxDepth?: number;
}

export interface AdmittedMcpToolDeclaration {
	readonly id: string;
	readonly server: string;
	readonly sourceToolName: string;
	readonly exposedName: string;
	readonly namespace: string;
	readonly revision: string;
	readonly declarationDigest: string;
	readonly description: string;
	readonly descriptionTruncated: boolean;
	readonly inputSchema: Record<string, unknown>;
	readonly outputSchema?: Record<string, unknown>;
	readonly card: DiscoverableToolCard;
}

export interface PinnedToolDeclaration {
	readonly id: string;
	readonly name: string;
	readonly namespace: string;
	readonly revision: string;
	readonly declarationDigest: string;
	readonly definition: InferenceToolDefinition;
	readonly estimatedTokens: number;
	readonly pinnedAtMs: number;
	readonly epoch: number;
}

export interface DiscoveryCompactionPressure {
	readonly needsCompaction: boolean;
	readonly functionCount: number;
	readonly maxFunctions: number;
	readonly estimatedTokens: number;
	readonly maxTokens: number;
	readonly reason?: "function_limit" | "token_limit" | "both";
}

export interface PinDeclarationsResult {
	readonly admitted: readonly PinnedToolDeclaration[];
	readonly alreadyPinned: readonly PinnedToolDeclaration[];
	readonly deferredByBudget: readonly DiscoverableToolCard[];
	readonly pressure: DiscoveryCompactionPressure;
}

export interface PinnedVerificationResult {
	readonly ok: boolean;
	readonly status: "ok" | "not_pinned" | "unauthorized" | "revision_changed";
	readonly pinned?: PinnedToolDeclaration;
	readonly current?: DiscoverableToolCard;
	readonly message?: string;
}

export interface ResumeVerificationReport {
	readonly conversationId: ConversationId;
	readonly epoch: number;
	readonly retained: readonly PinnedToolDeclaration[];
	readonly revoked: readonly {
		readonly name: string;
		readonly reason: "unauthorized" | "missing" | "revision_changed";
	}[];
	readonly pressure: DiscoveryCompactionPressure;
}

interface ConversationDiscoveryRecord {
	readonly epoch: number;
	readonly pinned: ReadonlyMap<string, PinnedToolDeclaration>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function estimateDeclarationTokens(definition: InferenceToolDefinition): number {
	const serialized = JSON.stringify(definition);
	return Math.max(1, Math.ceil(utf8ByteLength(serialized) / BYTES_PER_ESTIMATED_TOKEN));
}

export function mcpScopedId(raw: string, sourceId: string): string {
	let subject: unknown;
	try {
		subject = JSON.parse(sourceId);
	} catch {
		return raw;
	}
	if (
		!isPlainRecord(subject) ||
		typeof subject.scope !== "string" ||
		!MCP_SCOPE_NAMES.has(subject.scope)
	) {
		return raw;
	}
	const suffix = `/scope/${sha256Hex(sourceId).slice(0, 16)}`;
	return `${raw}${suffix}`;
}

export function mcpNamespace(server: string): string {
	const normalized = server
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_]/gu, "_")
		.replace(/_+/gu, "_")
		.replace(/^_+|_+$/gu, "");
	return `mcp__${normalized || "server"}`;
}

export function mcpToolNames(
	server: string,
	tool: string,
): {
	readonly namespace: string;
	readonly base: string;
	readonly collision: string;
} {
	const namespace = mcpNamespace(server);
	const sanitizedTool = tool.replace(/[^A-Za-z0-9_]/gu, "_");
	const base = `${namespace}__${sanitizedTool}`.slice(0, MCP_TOOL_NAME_MAX_CHARS);
	const suffix = sha256Hex(`${server}\0${tool}`).slice(0, 8);
	return {
		namespace,
		base,
		collision: `${base.slice(0, 55)}_${suffix}`,
	};
}

export function exposedMcpNames(
	items: readonly { readonly server: string; readonly tool: string }[],
): Effect.Effect<readonly string[], ToolDiscoveryError> {
	return Effect.try({
		try: () => {
			const candidates = items.map(({ server, tool }) => mcpToolNames(server, tool));
			const byBase = new Map<string, Set<string>>();
			for (let i = 0; i < items.length; i++) {
				const item = items[i];
				const candidate = candidates[i];
				if (!item || !candidate) continue;
				const ids = byBase.get(candidate.base) ?? new Set<string>();
				ids.add(JSON.stringify([item.server, item.tool]));
				byBase.set(candidate.base, ids);
			}
			const hashed = new Set<string>();
			for (const [base, ids] of byBase) {
				if (ids.size > 1 || FIXED_TOOL_NAME_SET.has(base)) {
					hashed.add(base);
				}
			}

			for (;;) {
				const projected = candidates.map(({ base, collision }) =>
					hashed.has(base) ? collision : base,
				);
				const seen = new Map<string, number>();
				let changed = false;
				for (let i = 0; i < projected.length; i++) {
					const name = projected[i];
					const itemA = items[i];
					if (name === undefined || !itemA) continue;
					if (FIXED_TOOL_NAME_SET.has(name)) {
						throw new ToolDiscoveryError({
							code: "namespace_collision",
							toolName: name,
							message: `MCP tool name "${name}" collides with a fixed Hudson tool name`,
						});
					}
					const prior = seen.get(name);
					if (prior !== undefined) {
						const itemB = items[prior];
						if (itemB && (itemA.server !== itemB.server || itemA.tool !== itemB.tool)) {
							let fixable = false;
							for (const index of [prior, i]) {
								const cand = candidates[index];
								if (cand && !hashed.has(cand.base)) {
									hashed.add(cand.base);
									fixable = true;
								}
							}
							if (!fixable) {
								throw new ToolDiscoveryError({
									code: "namespace_collision",
									toolName: name,
									message: `Distinct MCP tools collide on hashed name "${name}"`,
								});
							}
							changed = true;
						}
					}
					seen.set(name, i);
				}
				if (!changed) return projected;
			}
		},
		catch: (error) =>
			error instanceof ToolDiscoveryError
				? error
				: new ToolDiscoveryError({
						code: "namespace_collision",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}

function encodePointerSegment(segment: string): string {
	return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

function canonicalizeLocalPointer(ref: string): string | undefined {
	if (ref === "#") return "#";
	if (!ref.startsWith("#/")) return undefined;
	const rawSegments = ref.slice(2).split("/");
	const canonicalSegments: string[] = [];
	for (const raw of rawSegments) {
		let decoded: string;
		try {
			decoded = decodeURIComponent(raw).replaceAll("~1", "/").replaceAll("~0", "~");
		} catch {
			return undefined;
		}
		canonicalSegments.push(encodePointerSegment(decoded));
	}
	return `#/${canonicalSegments.join("/")}`;
}

function appendPointerSegment(parentPointer: string, segment: string): string {
	const encoded = encodePointerSegment(segment);
	return parentPointer === "#" ? `#/${encoded}` : `${parentPointer}/${encoded}`;
}

function inspectUntrustedSchemaTree(
	root: unknown,
	maxDepth: number,
	toolName: string,
): Effect.Effect<void, ToolDiscoveryError> {
	return Effect.suspend(() => {
		const refGraph = new Map<string, Set<string>>();
		const addEdge = (from: string, to: string): void => {
			let edges = refGraph.get(from);
			if (!edges) {
				edges = new Set<string>();
				refGraph.set(from, edges);
			}
			edges.add(to);
		};

		const walk = (
			node: unknown,
			depth: number,
			ancestors: Set<object>,
			currentPointer: string,
		): ToolDiscoveryError | undefined => {
			if (depth > maxDepth) {
				return new ToolDiscoveryError({
					code: "schema_depth_exceeded",
					toolName,
					message: `MCP schema for "${toolName}" exceeds maximum nesting depth of ${maxDepth}`,
				});
			}
			if (node === null || typeof node !== "object") return undefined;
			if (ancestors.has(node)) {
				return new ToolDiscoveryError({
					code: "schema_cycle_detected",
					toolName,
					message: `MCP schema for "${toolName}" contains a circular object reference`,
				});
			}
			ancestors.add(node);

			if (Array.isArray(node)) {
				for (let index = 0; index < node.length; index++) {
					const item = node[index];
					const childPointer = appendPointerSegment(currentPointer, String(index));
					if (item !== null && typeof item === "object") {
						addEdge(currentPointer, childPointer);
					}
					const err = walk(item, depth + 1, ancestors, childPointer);
					if (err) {
						ancestors.delete(node);
						return err;
					}
				}
				ancestors.delete(node);
				return undefined;
			}

			const record = node as Record<string, unknown>;

			for (const refKey of ["$ref", "$dynamicRef", "$recursiveRef"] as const) {
				if (Object.hasOwn(record, refKey)) {
					const refVal = record[refKey];
					if (typeof refVal !== "string") {
						ancestors.delete(node);
						return new ToolDiscoveryError({
							code: "invalid_mcp_declaration",
							toolName,
							message: `MCP schema for "${toolName}" has a non-string ${refKey}`,
						});
					}
					if (refVal !== "#" && !refVal.startsWith("#/")) {
						ancestors.delete(node);
						return new ToolDiscoveryError({
							code: "external_ref_forbidden",
							toolName,
							message: `MCP schema for "${toolName}" references external URI "${refVal}" via ${refKey}`,
						});
					}
					if (refVal === "#") {
						ancestors.delete(node);
						return new ToolDiscoveryError({
							code: "schema_cycle_detected",
							toolName,
							message: `MCP schema for "${toolName}" contains a self-referential root $ref "#"`,
						});
					}
					const canonicalTarget = canonicalizeLocalPointer(refVal);
					if (canonicalTarget === undefined || resolvePointer(root, refVal) === undefined) {
						ancestors.delete(node);
						return new ToolDiscoveryError({
							code: "invalid_mcp_declaration",
							toolName,
							message: `MCP schema for "${toolName}" has unresolved local ${refKey} "${refVal}"`,
						});
					}
					addEdge(currentPointer, canonicalTarget);
				}
			}

			if (Object.hasOwn(record, "$id") && typeof record.$id === "string") {
				if (EXTERNAL_URI_SCHEME_RE.test(record.$id)) {
					ancestors.delete(node);
					return new ToolDiscoveryError({
						code: "external_ref_forbidden",
						toolName,
						message: `MCP schema for "${toolName}" declares an external $id "${record.$id}"`,
					});
				}
			}

			for (const [key, value] of Object.entries(record)) {
				const childPointer = appendPointerSegment(currentPointer, key);
				if ((key === "$defs" || key === "definitions") && isPlainRecord(value)) {
					for (const [defName, defSchema] of Object.entries(value)) {
						const defPtr = appendPointerSegment(childPointer, defName);
						const err = walk(defSchema, depth + 1, ancestors, defPtr);
						if (err) {
							ancestors.delete(node);
							return err;
						}
					}
					continue;
				}
				if (value !== null && typeof value === "object") {
					addEdge(currentPointer, childPointer);
				}
				const err = walk(value, depth + 1, ancestors, childPointer);
				if (err) {
					ancestors.delete(node);
					return err;
				}
			}

			ancestors.delete(node);
			return undefined;
		};

		const treeErr = walk(root, 0, new Set<object>(), "#");
		if (treeErr) return Effect.fail(treeErr);

		const visiting = new Set<string>();
		const visited = new Set<string>();
		const hasRefCycle = (ptr: string): boolean => {
			if (visiting.has(ptr)) return true;
			if (visited.has(ptr)) return false;
			visiting.add(ptr);
			const neighbors = refGraph.get(ptr);
			if (neighbors) {
				for (const next of neighbors) {
					if (hasRefCycle(next)) return true;
				}
			}
			visiting.delete(ptr);
			visited.add(ptr);
			return false;
		};

		for (const start of refGraph.keys()) {
			if (hasRefCycle(start)) {
				return Effect.fail(
					new ToolDiscoveryError({
						code: "schema_cycle_detected",
						toolName,
						message: `MCP schema for "${toolName}" contains a recursive $ref cycle involving "${start}"`,
					}),
				);
			}
		}

		return Effect.void;
	});
}

function capDescription(
	raw: string | undefined,
	maxChars: number,
): { readonly description: string; readonly truncated: boolean } {
	const normalized = (raw ?? "").trim();
	if (normalized.length <= maxChars) {
		return { description: normalized, truncated: false };
	}
	const cut = characterEnd(normalized, Math.max(0, maxChars - 1));
	return {
		description: `${normalized.slice(0, cut)}…`,
		truncated: true,
	};
}

export function validateMcpToolDeclaration(
	declaration: McpRawToolDeclaration,
	options?: McpAdmissionOptions,
): Effect.Effect<AdmittedMcpToolDeclaration, ToolDiscoveryError> {
	return Effect.gen(function* () {
		const server = declaration.server.trim();
		const sourceToolName = declaration.toolName.trim();
		const revision = declaration.revision.trim();

		if (server.length === 0 || sourceToolName.length === 0) {
			return yield* new ToolDiscoveryError({
				code: "invalid_mcp_declaration",
				message: "MCP tool declaration requires non-empty server and toolName",
			});
		}
		if (revision.length === 0) {
			return yield* new ToolDiscoveryError({
				code: "revision_mismatch",
				toolName: sourceToolName,
				message: `MCP tool "${server}/${sourceToolName}" requires a non-empty revision identity`,
			});
		}

		const naming = mcpToolNames(server, sourceToolName);
		let exposedName = naming.base;
		if (FIXED_TOOL_NAME_SET.has(exposedName) || options?.existingExposedNames?.has(exposedName)) {
			exposedName = naming.collision;
		}
		if (FIXED_TOOL_NAME_SET.has(exposedName) || options?.existingExposedNames?.has(exposedName)) {
			return yield* new ToolDiscoveryError({
				code: "namespace_collision",
				toolName: exposedName,
				message: `MCP tool "${server}/${sourceToolName}" collides with an existing tool name "${exposedName}"`,
			});
		}

		if (!isPlainRecord(declaration.inputSchema)) {
			return yield* new ToolDiscoveryError({
				code: "invalid_mcp_declaration",
				toolName: exposedName,
				message: `MCP tool "${exposedName}" inputSchema must be a JSON Schema object`,
			});
		}
		if (declaration.inputSchema.type !== undefined && declaration.inputSchema.type !== "object") {
			return yield* new ToolDiscoveryError({
				code: "invalid_mcp_declaration",
				toolName: exposedName,
				message: `MCP tool "${exposedName}" inputSchema root type must be "object"`,
			});
		}

		const maxDepth = Math.min(options?.maxDepth ?? MAX_JSON_SCHEMA_DEPTH, MAX_JSON_SCHEMA_DEPTH);
		const maxSchemaBytes = options?.maxSchemaBytes ?? TOOL_SCHEMA_MAX_BYTES;
		const maxDescriptionChars = options?.maxDescriptionChars ?? MCP_DESCRIPTION_MAX_CHARS;

		// invariant(07 §4): reject external $refs, circular graphs, and deep trees before compiling untrusted remote MCP schemas
		yield* inspectUntrustedSchemaTree(declaration.inputSchema, maxDepth, exposedName);
		const sanitizedInput = sanitizeToolSchema(declaration.inputSchema, { maxDepth });
		if (sanitizedInput.unsafePattern !== undefined) {
			return yield* new ToolDiscoveryError({
				code: "invalid_mcp_declaration",
				toolName: exposedName,
				message: `MCP tool "${exposedName}" has unsafe patternProperties regex "${sanitizedInput.unsafePattern}"`,
			});
		}
		const cleanInputSchema = sanitizedInput.schema;

		const compiledInput = compileJsonSchema(cleanInputSchema, { maxDepth });
		if (!compiledInput.ok) {
			return yield* new ToolDiscoveryError({
				code: "invalid_mcp_declaration",
				toolName: exposedName,
				message: `MCP tool "${exposedName}" has a malformed inputSchema: ${compiledInput.schemaIssues[0]?.message ?? "invalid schema"}`,
				issues: compiledInput.schemaIssues,
			});
		}

		const inputBytes = yield* Effect.try({
			try: () => utf8ByteLength(canonicalJson(cleanInputSchema)),
			catch: (error) =>
				new ToolDiscoveryError({
					code: "invalid_mcp_declaration",
					toolName: exposedName,
					message: `MCP tool "${exposedName}" inputSchema is not canonical JSON: ${error instanceof Error ? error.message : String(error)}`,
				}),
		});
		if (inputBytes > maxSchemaBytes) {
			return yield* new ToolDiscoveryError({
				code: "schema_too_large",
				toolName: exposedName,
				message: `MCP tool "${exposedName}" inputSchema (${inputBytes} bytes) exceeds limit of ${maxSchemaBytes} bytes`,
			});
		}

		let validatedOutputSchema: Record<string, unknown> | undefined;
		if (declaration.outputSchema !== undefined) {
			if (!isPlainRecord(declaration.outputSchema)) {
				return yield* new ToolDiscoveryError({
					code: "invalid_mcp_declaration",
					toolName: exposedName,
					message: `MCP tool "${exposedName}" outputSchema must be a JSON Schema object`,
				});
			}
			yield* inspectUntrustedSchemaTree(declaration.outputSchema, maxDepth, exposedName);
			const sanitizedOutput = sanitizeToolSchema(declaration.outputSchema, { maxDepth });
			if (sanitizedOutput.unsafePattern !== undefined) {
				return yield* new ToolDiscoveryError({
					code: "invalid_mcp_declaration",
					toolName: exposedName,
					message: `MCP tool "${exposedName}" outputSchema has unsafe patternProperties regex "${sanitizedOutput.unsafePattern}"`,
				});
			}
			const compiledOutput = compileJsonSchema(sanitizedOutput.schema, { maxDepth });
			if (!compiledOutput.ok) {
				return yield* new ToolDiscoveryError({
					code: "invalid_mcp_declaration",
					toolName: exposedName,
					message: `MCP tool "${exposedName}" has a malformed outputSchema: ${compiledOutput.schemaIssues[0]?.message ?? "invalid schema"}`,
					issues: compiledOutput.schemaIssues,
				});
			}
			validatedOutputSchema = sanitizedOutput.schema;
		}

		const { description, truncated: descriptionTruncated } = capDescription(
			declaration.description,
			maxDescriptionChars,
		);

		const declarationDigest = yield* Effect.try({
			try: () =>
				sha256Hex(
					canonicalJson({
						server,
						toolName: sourceToolName,
						exposedName,
						revision,
						description,
						inputSchema: cleanInputSchema,
						...(validatedOutputSchema !== undefined ? { outputSchema: validatedOutputSchema } : {}),
						...(declaration.annotations !== undefined
							? { annotations: declaration.annotations }
							: {}),
					}),
				),
			catch: (error) =>
				new ToolDiscoveryError({
					code: "invalid_mcp_declaration",
					toolName: exposedName,
					message: `Failed to hash MCP declaration for "${exposedName}": ${error instanceof Error ? error.message : String(error)}`,
				}),
		});

		if (
			declaration.expectedDigest !== undefined &&
			declaration.expectedDigest !== declarationDigest
		) {
			return yield* new ToolDiscoveryError({
				code: "revision_mismatch",
				toolName: exposedName,
				message: `MCP tool "${exposedName}" declaration digest mismatch (expected ${declaration.expectedDigest}, got ${declarationDigest})`,
			});
		}

		const baseId = `${naming.namespace}/${sourceToolName}`;
		const id = declaration.sourceId ? mcpScopedId(baseId, declaration.sourceId) : baseId;
		const definition: InferenceToolDefinition = {
			kind: "function",
			name: exposedName,
			description,
			parameters: cleanInputSchema,
			strict: false,
		};

		const parameterText = isPlainRecord(cleanInputSchema.properties)
			? Object.keys(cleanInputSchema.properties).join(" ")
			: undefined;

		const card: DiscoverableToolCard = {
			id,
			name: exposedName,
			namespace: naming.namespace,
			tags: declaration.tags ?? [server, "mcp"],
			description,
			...(declaration.summary !== undefined ? { summary: declaration.summary } : {}),
			...(parameterText !== undefined ? { parameterText } : {}),
			revision,
			declarationDigest,
			definition,
			sourceKind: "mcp",
			server,
			sourceToolName,
			deferred: true,
			estimatedTokens: estimateDeclarationTokens(definition),
		};

		return {
			id,
			server,
			sourceToolName,
			exposedName,
			namespace: naming.namespace,
			revision,
			declarationDigest,
			description,
			descriptionTruncated,
			inputSchema: cleanInputSchema,
			...(validatedOutputSchema !== undefined ? { outputSchema: validatedOutputSchema } : {}),
			card,
		};
	});
}

export function evaluateDiscoveryPressure(
	pinned: readonly PinnedToolDeclaration[],
	options?: {
		readonly maxFunctions?: number;
		readonly maxTokens?: number;
		readonly pressureRatio?: number;
	},
): DiscoveryCompactionPressure {
	const maxFunctions = options?.maxFunctions ?? DISCOVERED_TOOLS_MAX_FUNCTIONS;
	const maxTokens = options?.maxTokens ?? DISCOVERED_TOOLS_MAX_TOKENS;
	const ratio = options?.pressureRatio ?? DISCOVERY_COMPACTION_PRESSURE_RATIO;
	const functionCount = pinned.length;
	let estimatedTokens = 0;
	for (const entry of pinned) {
		estimatedTokens += entry.estimatedTokens;
	}
	const fnPressure =
		functionCount >= Math.ceil(maxFunctions * ratio) || functionCount >= maxFunctions;
	const tokPressure =
		estimatedTokens >= Math.ceil(maxTokens * ratio) || estimatedTokens >= maxTokens;
	const reason =
		fnPressure && tokPressure
			? "both"
			: fnPressure
				? "function_limit"
				: tokPressure
					? "token_limit"
					: undefined;
	return {
		needsCompaction: fnPressure || tokPressure,
		functionCount,
		maxFunctions,
		estimatedTokens,
		maxTokens,
		...(reason !== undefined ? { reason } : {}),
	};
}

export interface ToolDiscoveryApi {
	readonly search: (request: ToolSearchRequest) => Effect.Effect<ToolSearchResponse>;
	readonly validateMcpDeclaration: (
		declaration: McpRawToolDeclaration,
		options?: McpAdmissionOptions,
	) => Effect.Effect<AdmittedMcpToolDeclaration, ToolDiscoveryError>;
	readonly pinDeclarations: (
		conversationId: ConversationId,
		cards: readonly DiscoverableToolCard[],
		view: AuthorizedDiscoveryView,
	) => Effect.Effect<PinDeclarationsResult, ToolDiscoveryError>;
	readonly listPinned: (
		conversationId: ConversationId,
	) => Effect.Effect<readonly PinnedToolDeclaration[]>;
	readonly pressure: (conversationId: ConversationId) => Effect.Effect<DiscoveryCompactionPressure>;
	readonly verifyPinnedInvocation: (
		conversationId: ConversationId,
		toolName: string,
		catalogue: DiscoveryCatalogueSnapshot,
		view: AuthorizedDiscoveryView,
	) => Effect.Effect<PinnedVerificationResult>;
	readonly reverifyOnResume: (
		conversationId: ConversationId,
		catalogue: DiscoveryCatalogueSnapshot,
		view: AuthorizedDiscoveryView,
	) => Effect.Effect<ResumeVerificationReport>;
	readonly compactEpoch: (
		conversationId: ConversationId,
		nextEpoch: number,
		retainNames?: ReadonlySet<string>,
	) => Effect.Effect<DiscoveryCompactionPressure>;
}

export class ToolDiscoveryService extends Context.Service<ToolDiscoveryService, ToolDiscoveryApi>()(
	"@hudson/agent/ToolDiscoveryService",
) {}

export interface ToolDiscoveryConfig {
	readonly maxFunctions?: number;
	readonly maxTokens?: number;
	readonly pressureRatio?: number;
	readonly maxCachedRevisions?: number;
}

export function makeToolDiscoveryService(
	config?: ToolDiscoveryConfig,
): Effect.Effect<ToolDiscoveryApi> {
	return Effect.gen(function* () {
		const maxFunctions = config?.maxFunctions ?? DISCOVERED_TOOLS_MAX_FUNCTIONS;
		const maxTokens = config?.maxTokens ?? DISCOVERED_TOOLS_MAX_TOKENS;
		const pressureRatio = config?.pressureRatio ?? DISCOVERY_COMPACTION_PRESSURE_RATIO;
		const limits = { maxFunctions, maxTokens, pressureRatio };
		const maxCachedRevisions = Math.max(1, config?.maxCachedRevisions ?? 8);

		const indexCacheRef = yield* Ref.make<
			ReadonlyMap<string, CapabilitySearchIndex<DiscoverableToolCard>>
		>(new Map());
		const conversationsRef = yield* Ref.make<
			ReadonlyMap<ConversationId, ConversationDiscoveryRecord>
		>(new Map());

		const getOrBuildIndex = (
			catalogue: DiscoveryCatalogueSnapshot,
		): Effect.Effect<CapabilitySearchIndex<DiscoverableToolCard>> =>
			Ref.modify(indexCacheRef, (cache) => {
				const existing = cache.get(catalogue.revision);
				if (existing) return [existing, cache] as const;
				const built = buildCapabilityIndex(catalogue.cards);
				const next = new Map(cache);
				if (next.size >= maxCachedRevisions) {
					const oldestKey = next.keys().next().value;
					if (oldestKey !== undefined) next.delete(oldestKey);
				}
				next.set(catalogue.revision, built);
				return [built, next] as const;
			});

		const search = (request: ToolSearchRequest): Effect.Effect<ToolSearchResponse> =>
			Effect.gen(function* () {
				const index = yield* getOrBuildIndex(request.catalogue);
				const rawLimit = request.limit ?? DISCOVERY_DEFAULT_LIMIT;
				const limit = Math.max(1, Math.min(DISCOVERY_MAX_LIMIT, Math.floor(rawLimit)));

				// invariant(07 §4): apply authorized view filter inside search so unauthorized tools never leak in hits or nearest suggestions
				const result = index.search(request.query, { filter: request.view.isAllowed });
				const offset = Math.max(0, request.offset ?? 0);

				let nearest = result.nearest;
				if (result.hits.length === 0 && nearest === undefined) {
					const trimmed = request.query.trim();
					if (trimmed.length > 0) {
						const visibleNames = index.entries
							.filter((entry) => request.view.isAllowed(entry.card))
							.map((entry) => entry.card.name);
						const suggested = nearestToolNames(trimmed, visibleNames, 3);
						if (suggested.length > 0) nearest = suggested;
					}
				}

				return {
					mode: result.mode,
					catalogueRevision: request.catalogue.revision,
					hits: result.hits.slice(offset, offset + limit),
					total: result.hits.length,
					queryTerms: result.queryTerms,
					...(result.missingSelections !== undefined
						? { missingSelections: result.missingSelections }
						: {}),
					...(nearest !== undefined ? { nearest } : {}),
				};
			});

		const pinDeclarations = (
			conversationId: ConversationId,
			cards: readonly DiscoverableToolCard[],
			view: AuthorizedDiscoveryView,
		): Effect.Effect<PinDeclarationsResult, ToolDiscoveryError> =>
			Effect.gen(function* () {
				for (const card of cards) {
					if (!view.isAllowed(card)) {
						return yield* new ToolDiscoveryError({
							code: "unauthorized_tool",
							toolName: card.name,
							message: `Tool "${card.name}" is not authorized in view "${view.viewId}"`,
						});
					}
				}

				const nowMs = yield* Clock.currentTimeMillis;

				return yield* Ref.modify(conversationsRef, (state) => {
					const current: ConversationDiscoveryRecord = state.get(conversationId) ?? {
						epoch: 1,
						pinned: new Map(),
					};
					const nextPinned = new Map(current.pinned);
					let currentTokens = [...nextPinned.values()].reduce(
						(n, item) => n + item.estimatedTokens,
						0,
					);

					const admitted: PinnedToolDeclaration[] = [];
					const alreadyPinned: PinnedToolDeclaration[] = [];
					const deferredByBudget: DiscoverableToolCard[] = [];

					for (const card of cards) {
						const existing = nextPinned.get(card.name);
						if (
							existing &&
							existing.revision === card.revision &&
							existing.declarationDigest === card.declarationDigest
						) {
							alreadyPinned.push(existing);
							continue;
						}
						const tokenCost = card.estimatedTokens ?? estimateDeclarationTokens(card.definition);
						const increase = tokenCost - (existing?.estimatedTokens ?? 0);
						if (
							(!existing && nextPinned.size >= maxFunctions) ||
							currentTokens + increase > maxTokens
						) {
							deferredByBudget.push(card);
							continue;
						}
						const pinnedEntry: PinnedToolDeclaration = {
							id: card.id,
							name: card.name,
							namespace: card.namespace,
							revision: card.revision,
							declarationDigest: card.declarationDigest,
							definition: card.definition,
							estimatedTokens: tokenCost,
							pinnedAtMs: nowMs,
							epoch: current.epoch,
						};
						nextPinned.set(card.name, pinnedEntry);
						currentTokens += increase;
						admitted.push(pinnedEntry);
					}

					const nextState = new Map(state);
					nextState.set(conversationId, {
						epoch: current.epoch,
						pinned: nextPinned,
					});

					const computedPressure = evaluateDiscoveryPressure([...nextPinned.values()], limits);
					const pressure: DiscoveryCompactionPressure =
						deferredByBudget.length > 0 && !computedPressure.needsCompaction
							? {
									...computedPressure,
									needsCompaction: true,
									reason: nextPinned.size >= maxFunctions ? "function_limit" : "token_limit",
								}
							: computedPressure;

					return [{ admitted, alreadyPinned, deferredByBudget, pressure }, nextState] as const;
				});
			});

		const listPinned = (
			conversationId: ConversationId,
		): Effect.Effect<readonly PinnedToolDeclaration[]> =>
			Ref.get(conversationsRef).pipe(
				Effect.map((state) => {
					const record = state.get(conversationId);
					if (!record) return [];
					return [...record.pinned.values()];
				}),
			);

		const pressure = (conversationId: ConversationId): Effect.Effect<DiscoveryCompactionPressure> =>
			listPinned(conversationId).pipe(
				Effect.map((items) => evaluateDiscoveryPressure(items, limits)),
			);

		const verifyPinnedInvocation = (
			conversationId: ConversationId,
			toolName: string,
			catalogue: DiscoveryCatalogueSnapshot,
			view: AuthorizedDiscoveryView,
		): Effect.Effect<PinnedVerificationResult> =>
			Ref.get(conversationsRef).pipe(
				Effect.map((state) => {
					const record = state.get(conversationId);
					const pinned = record?.pinned.get(toolName);
					if (!pinned) {
						return {
							ok: false,
							status: "not_pinned",
							message: `Tool "${toolName}" is not pinned in this conversation; run tool_search first.`,
						};
					}
					const current = catalogue.cards.find((card) => card.name === toolName);
					if (!current || !view.isAllowed(current)) {
						return {
							ok: false,
							status: "unauthorized",
							pinned,
							message: `Tool "${toolName}" is no longer visible or authorized in view "${view.viewId}".`,
						};
					}
					if (
						current.revision !== pinned.revision ||
						current.declarationDigest !== pinned.declarationDigest
					) {
						return {
							ok: false,
							status: "revision_changed",
							pinned,
							current,
							message: `Tool "${toolName}" changed revision (${pinned.revision} -> ${current.revision}); re-search before calling.`,
						};
					}
					return {
						ok: true,
						status: "ok",
						pinned,
						current,
					};
				}),
			);

		const reverifyOnResume = (
			conversationId: ConversationId,
			catalogue: DiscoveryCatalogueSnapshot,
			view: AuthorizedDiscoveryView,
		): Effect.Effect<ResumeVerificationReport> =>
			Ref.modify(
				conversationsRef,
				(
					state,
				): readonly [
					ResumeVerificationReport,
					ReadonlyMap<ConversationId, ConversationDiscoveryRecord>,
				] => {
					const record = state.get(conversationId);
					if (!record) {
						return [
							{
								conversationId,
								epoch: 1,
								retained: [],
								revoked: [],
								pressure: evaluateDiscoveryPressure([], limits),
							},
							state,
						];
					}
					const byName = new Map<string, DiscoverableToolCard>();
					for (const card of catalogue.cards) {
						byName.set(card.name, card);
					}

					const nextPinned = new Map<string, PinnedToolDeclaration>();
					const retained: PinnedToolDeclaration[] = [];
					const revoked: {
						readonly name: string;
						readonly reason: "unauthorized" | "missing" | "revision_changed";
					}[] = [];

					for (const [name, pinned] of record.pinned) {
						const live = byName.get(name);
						if (!live) {
							revoked.push({ name, reason: "missing" });
							continue;
						}
						if (!view.isAllowed(live)) {
							revoked.push({ name, reason: "unauthorized" });
							continue;
						}
						if (
							live.revision !== pinned.revision ||
							live.declarationDigest !== pinned.declarationDigest
						) {
							revoked.push({ name, reason: "revision_changed" });
							continue;
						}
						nextPinned.set(name, pinned);
						retained.push(pinned);
					}

					const nextState = new Map(state);
					nextState.set(conversationId, {
						epoch: record.epoch,
						pinned: nextPinned,
					});

					return [
						{
							conversationId,
							epoch: record.epoch,
							retained,
							revoked,
							pressure: evaluateDiscoveryPressure(retained, limits),
						},
						nextState,
					] as const;
				},
			);

		const compactEpoch = (
			conversationId: ConversationId,
			nextEpoch: number,
			retainNames?: ReadonlySet<string>,
		): Effect.Effect<DiscoveryCompactionPressure> =>
			Ref.modify(conversationsRef, (state) => {
				const record = state.get(conversationId);
				const nextPinned = new Map<string, PinnedToolDeclaration>();
				if (record && retainNames) {
					for (const [name, item] of record.pinned) {
						if (retainNames.has(name)) {
							nextPinned.set(name, { ...item, epoch: nextEpoch });
						}
					}
				}
				const nextState = new Map(state);
				nextState.set(conversationId, {
					epoch: nextEpoch,
					pinned: nextPinned,
				});
				return [evaluateDiscoveryPressure([...nextPinned.values()], limits), nextState] as const;
			});

		return {
			search,
			validateMcpDeclaration: validateMcpToolDeclaration,
			pinDeclarations,
			listPinned,
			pressure,
			verifyPinnedInvocation,
			reverifyOnResume,
			compactEpoch,
		};
	});
}

export function ToolDiscoveryLive(config?: ToolDiscoveryConfig): Layer.Layer<ToolDiscoveryService> {
	return Layer.effect(ToolDiscoveryService, makeToolDiscoveryService(config));
}
