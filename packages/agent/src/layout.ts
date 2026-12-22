import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { utf8ByteLength } from "@hudson/protocol/codec";
import type { ReasoningReplayPolicy } from "@hudson/protocol/harness-models";
import { escapeReservedTags, isModernReasoningModel } from "./prompts.ts";
import { ContextError, type PromptPin } from "./types.ts";

const PUBLISHER_NOTICE = "Server publisher's tool usage instructions:";

const DEFAULT_CACHE_LIFETIME_MS = 1_500_000;
const CACHE_FRAME_GROUP_SIZE = 32;

const TRACKED_PAYLOAD_FIELDS = [
	"instructions",
	"systemPrompt",
	"tools",
	"tool_choice",
	"reasoning",
	"text",
	"service_tier",
	"prompt_cache_key",
	"prompt_cache_retention",
	"prompt_cache_options",
	"parallel_tool_calls",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareCodeUnits(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

interface PinnedLoadedTool {
	readonly name: string;
	readonly namespace: string;
	readonly publisher?: {
		readonly serverId: string;
		readonly instructions: string;
	};
}

interface PublisherInstructionLoad {
	readonly callId: string;
	readonly serverId: string;
	readonly instructions: string;
}

function emitPublisherInstructions(
	publishers: readonly { readonly serverId: string; readonly instructions: string }[],
	seen: Set<string>,
): Record<string, unknown>[] {
	const notices: Record<string, unknown>[] = [];
	for (const publisher of publishers) {
		if (!publisher.instructions || seen.has(publisher.serverId)) continue;
		seen.add(publisher.serverId);
		notices.push({
			role: "developer",
			content: `${PUBLISHER_NOTICE}\n${escapeReservedTags(publisher.instructions)}`,
		});
	}
	return notices;
}

function canonicalizeDefinition(definition: Record<string, unknown>): Record<string, unknown> {
	return JSON.parse(canonicalJson(definition)) as Record<string, unknown>;
}

function transformIncrementalItems(
	items: readonly unknown[],
	loadedTools: readonly PinnedLoadedTool[],
	publishers: readonly PublisherInstructionLoad[],
	seenServers: Set<string>,
): { readonly items: unknown[]; readonly changed: boolean } {
	const loadedMap = new Map<string, PinnedLoadedTool>(loadedTools.map((pin) => [pin.name, pin]));
	const output: unknown[] = [];
	let changed = false;

	for (const item of items) {
		if (!isRecord(item)) {
			output.push(item);
			continue;
		}
		if (item.type === "function_call_output") {
			const callId = typeof item.call_id === "string" ? item.call_id : undefined;
			const matched =
				callId !== undefined
					? publishers.filter((entry) => entry.callId.split("|", 1)[0] === callId)
					: [];
			const notices = emitPublisherInstructions(matched, seenServers);
			output.push(item, ...notices);
			if (notices.length > 0) changed = true;
			continue;
		}
		if (
			(item.type !== "additional_tools" && item.type !== "tool_search_output") ||
			!Array.isArray(item.tools)
		) {
			output.push(item);
			continue;
		}

		const nativeSearch = item.type === "tool_search_output";
		const groups = new Map<
			string,
			{ readonly name: string; readonly definition: Record<string, unknown> }[]
		>();
		const hosted: unknown[] = [];
		const publications: { readonly serverId: string; readonly instructions: string }[] = [];
		const seenNames = new Set<string>();

		for (const definition of item.tools) {
			const name =
				isRecord(definition) && typeof definition.name === "string" ? definition.name : undefined;
			if (
				name !== undefined &&
				isRecord(definition) &&
				(definition.type === "custom" || definition.type === "function")
			) {
				if (seenNames.has(name)) {
					throw new ContextError({
						code: "invalid_layout",
						message: `Duplicate additional tool declaration: ${name}`,
					});
				}
				seenNames.add(name);
			}
			const pin = name !== undefined ? loadedMap.get(name) : undefined;
			if (
				!pin ||
				!isRecord(definition) ||
				(definition.type !== "custom" && definition.type !== "function")
			) {
				hosted.push(definition);
				continue;
			}
			const members = groups.get(pin.namespace) ?? [];
			members.push({ name: pin.name, definition: canonicalizeDefinition(definition) });
			groups.set(pin.namespace, members);
			if (pin.publisher) publications.push(pin.publisher);
		}

		if (groups.size === 0) {
			output.push(item);
			continue;
		}

		const notices = emitPublisherInstructions(publications, seenServers);
		if (nativeSearch) {
			output.push(item, ...notices);
			if (notices.length > 0) changed = true;
			continue;
		}

		const groupedTools = [...groups.entries()]
			.sort(([a], [b]) => compareCodeUnits(a, b))
			.map(([namespaceName, members]) => ({
				type: "namespace",
				name: namespaceName,
				description: "",
				tools: [...members]
					.sort((a, b) => compareCodeUnits(a.name, b.name))
					.map((member) => member.definition),
			}));

		output.push({ ...item, tools: [...groupedTools, ...hosted] }, ...notices);
		changed = true;
	}

	return { items: output, changed };
}

export function applyResidentRequestLayout(
	payload: unknown,
	residentNames: readonly string[],
	loadedTools: readonly PinnedLoadedTool[] = [],
	publishers: readonly PublisherInstructionLoad[] = [],
): unknown {
	if (!isRecord(payload) || !Array.isArray(payload.input)) {
		return payload;
	}
	const inputItems = payload.input as readonly unknown[];
	const first = inputItems[0];
	const second = inputItems[1];
	const rest = inputItems.slice(2);

	const declarationAtHead = isRecord(first) && first.type === "additional_tools";
	const baseline = declarationAtHead ? second : first;
	const declaration = declarationAtHead ? first : second;

	const seenServers = new Set<string>();
	const residentSet = new Set(residentNames);

	if (
		!isRecord(baseline) ||
		(baseline.role !== "developer" && baseline.role !== "system") ||
		!Object.hasOwn(baseline, "content") ||
		!isRecord(declaration) ||
		declaration.type !== "additional_tools" ||
		!Array.isArray(declaration.tools)
	) {
		if (publishers.length === 0 && !loadedTools.some((pin) => pin.publisher !== undefined)) {
			return payload;
		}
		const fallback = transformIncrementalItems(inputItems, loadedTools, publishers, seenServers);
		return fallback.changed ? { ...payload, input: fallback.items } : payload;
	}

	const definitions = declaration.tools as readonly unknown[];
	const local = new Map<string, Record<string, unknown>>();
	const seenAllFunctionNames = new Set<string>();
	const hosted: unknown[] = [];

	for (const entry of definitions) {
		if (
			isRecord(entry) &&
			(entry.type === "function" || entry.type === "custom") &&
			typeof entry.name === "string"
		) {
			if (seenAllFunctionNames.has(entry.name)) {
				throw new ContextError({
					code: "invalid_layout",
					message: `Duplicate resident declaration: ${entry.name}`,
				});
			}
			seenAllFunctionNames.add(entry.name);
			if (residentSet.has(entry.name)) {
				local.set(entry.name, entry);
			} else {
				hosted.push(entry);
			}
		} else {
			hosted.push(entry);
		}
	}

	if (local.size === 0) {
		return payload;
	}

	const orderedResidentTools: Record<string, unknown>[] = [];
	for (const name of residentNames) {
		const definition = local.get(name);
		if (definition) {
			orderedResidentTools.push(canonicalizeDefinition(definition));
		}
	}

	const functionsGroup = {
		type: "namespace",
		name: "functions",
		description: "",
		tools: orderedResidentTools,
	};

	const incremental = transformIncrementalItems(rest, loadedTools, publishers, seenServers);
	return {
		...payload,
		input: [baseline, { ...declaration, tools: [functionsGroup, ...hosted] }, ...incremental.items],
	};
}

function extractItemText(item: Record<string, unknown>): string {
	if (typeof item.content === "string") return item.content;
	if (!Array.isArray(item.content)) return "";
	const parts: string[] = [];
	for (const part of item.content) {
		if (isRecord(part) && typeof part.text === "string") {
			parts.push(part.text);
		}
	}
	return parts.join("\n");
}

function isEncryptedReasoningItem(item: unknown): boolean {
	if (!isRecord(item) || item.type !== "reasoning") return false;
	if (typeof item.encrypted_content === "string" && item.encrypted_content.length > 0) return true;
	if (typeof item.encryptedContent === "string" && item.encryptedContent.length > 0) return true;
	return false;
}

function itemHasEncryptedReasoning(item: unknown): boolean {
	if (isEncryptedReasoningItem(item)) return true;
	if (!isRecord(item) || !Array.isArray(item.content)) return false;
	return item.content.some(isEncryptedReasoningItem);
}

function itemReasoningEpoch(item: Record<string, unknown>): number | undefined {
	if (typeof item.epoch === "number") return item.epoch;
	if (typeof item.prefix_epoch === "number") return item.prefix_epoch;
	return undefined;
}

function isCheckpointItem(item: unknown): boolean {
	if (!isRecord(item) || (item.role !== "user" && item.role !== "developer")) return false;
	const trimmed = extractItemText(item).trim();
	return (
		(trimmed.startsWith("<hudson_pinned>") || trimmed.startsWith("<hudson_checkpoint ")) &&
		(trimmed.endsWith("</hudson_checkpoint>") || trimmed.endsWith("</hudson_restored_state>")) &&
		trimmed.includes("<hudson_checkpoint ") &&
		trimmed.includes("</hudson_checkpoint>")
	);
}

interface CompactionSuffixLayoutOptions {
	readonly model: string;
	readonly currentEpoch?: number;
	readonly historyEdited?: boolean;
	readonly reasoningPolicy?: ReasoningReplayPolicy;
}

function shouldWithholdReasoning(
	item: Record<string, unknown>,
	options: CompactionSuffixLayoutOptions,
): boolean {
	if (options.reasoningPolicy === "opaque_none") return true;
	if (options.historyEdited === true) return true;
	if (options.currentEpoch !== undefined) {
		const epoch = itemReasoningEpoch(item);
		if (epoch !== undefined && epoch !== options.currentEpoch) {
			return true;
		}
	}
	return false;
}

function filterEncryptedReasoningItems(
	items: readonly unknown[],
	options: CompactionSuffixLayoutOptions,
): { readonly items: unknown[]; readonly changed: boolean } {
	const filtered: unknown[] = [];
	let changed = false;

	for (const item of items) {
		if (isEncryptedReasoningItem(item) && isRecord(item)) {
			if (shouldWithholdReasoning(item, options)) {
				changed = true;
				continue;
			}
			filtered.push(item);
			continue;
		}
		if (isRecord(item) && Array.isArray(item.content)) {
			let partsChanged = false;
			const keptParts: unknown[] = [];
			for (const part of item.content) {
				if (isEncryptedReasoningItem(part) && isRecord(part)) {
					if (shouldWithholdReasoning(part, options)) {
						partsChanged = true;
						continue;
					}
				}
				keptParts.push(part);
			}
			if (partsChanged) {
				changed = true;
				if (keptParts.length > 0) {
					filtered.push({ ...item, content: keptParts });
				}
				continue;
			}
		}
		filtered.push(item);
	}

	return { items: filtered, changed };
}

export function applyCompactionSuffixLayout(
	payload: unknown,
	modelOrOptions: string | CompactionSuffixLayoutOptions,
): unknown {
	if (!isRecord(payload) || !Array.isArray(payload.input)) {
		return payload;
	}
	const options: CompactionSuffixLayoutOptions =
		typeof modelOrOptions === "string" ? { model: modelOrOptions } : modelOrOptions;

	const reasoningStep = filterEncryptedReasoningItems(payload.input, options);
	const items = reasoningStep.items;

	if (!supportsPrefixMismatch(options.model)) {
		return reasoningStep.changed ? { ...payload, input: items } : payload;
	}

	const checkpointIndex = items.findIndex(isCheckpointItem);
	if (checkpointIndex < 0) {
		return reasoningStep.changed ? { ...payload, input: items } : payload;
	}

	let firstPostCheckpointUser = items.length;
	let lastReasoningIndex = -1;
	for (let i = checkpointIndex + 1; i < items.length; i++) {
		const item = items[i];
		if (isRecord(item) && item.role === "user") {
			firstPostCheckpointUser = i;
			break;
		}
		if (itemHasEncryptedReasoning(item)) {
			lastReasoningIndex = i;
		}
	}

	if (lastReasoningIndex < 0) {
		return reasoningStep.changed ? { ...payload, input: items } : payload;
	}

	const without = [...items.slice(0, checkpointIndex), ...items.slice(checkpointIndex + 1)];
	const adjusted =
		firstPostCheckpointUser > checkpointIndex
			? firstPostCheckpointUser - 1
			: firstPostCheckpointUser;
	const reordered = [
		...without.slice(0, adjusted),
		items[checkpointIndex],
		...without.slice(adjusted),
	];

	return { ...payload, input: reordered };
}

interface ResponsesLayoutOptions {
	readonly model: string;
	readonly residentNames: readonly string[];
	readonly currentEpoch?: number;
}

function orderResidentTools(
	tools: readonly unknown[],
	residentNames: readonly string[],
): readonly unknown[] {
	const rank = new Map(residentNames.map((name, index) => [name, index]));
	const named = (tool: unknown) =>
		isRecord(tool) && typeof tool.name === "string" ? rank.get(tool.name) : undefined;
	const resident = tools
		.filter((tool) => named(tool) !== undefined)
		.sort((left, right) => (named(left) ?? 0) - (named(right) ?? 0));
	return [...resident, ...tools.filter((tool) => named(tool) === undefined)].map((tool) =>
		isRecord(tool) ? canonicalizeDefinition(tool) : tool,
	);
}

export function layoutResponsesPayload(
	payload: Record<string, unknown>,
	options: ResponsesLayoutOptions,
): Record<string, unknown> {
	const ordered = Array.isArray(payload.tools)
		? { ...payload, tools: orderResidentTools(payload.tools, options.residentNames) }
		: payload;
	const resident = applyResidentRequestLayout(ordered, options.residentNames);
	return applyCompactionSuffixLayout(resident, {
		model: options.model,
		...(options.currentEpoch !== undefined ? { currentEpoch: options.currentEpoch } : {}),
	}) as Record<string, unknown>;
}

interface CacheStamp {
	readonly name: string;
	readonly hash: string;
}

interface RequestCacheFrame {
	readonly model: string;
	readonly epoch: number;
	readonly bytes: number;
	readonly sections: readonly CacheStamp[];
	readonly entries: readonly CacheStamp[];
	readonly groups: readonly CacheStamp[];
}

interface ProviderCacheDiagnostic {
	readonly reason: string;
	readonly missedTokens?: number;
	readonly reusableTokens?: number;
}

export interface CacheObservation {
	readonly model: string;
	readonly epoch: number;
	readonly at: number;
	readonly startedAt?: number;
	readonly comparisonTokens?: number;
	readonly aborted: boolean;
	readonly inputTokens: number;
	readonly cachedTokens: number | null;
	readonly sections: readonly CacheStamp[];
	readonly entries: readonly CacheStamp[];
	readonly prefixMismatch?: boolean;
	readonly providerDiagnostic?: ProviderCacheDiagnostic;
}

type CacheBreakReason =
	| "new_epoch"
	| "cache_expired"
	| "model_change"
	| "aborted_rerun"
	| "prefix_changed"
	| "unexplained";

interface CacheBreakResult {
	readonly reason: CacheBreakReason;
	readonly detail?: string;
}

function supportsPrefixMismatch(model: string): boolean {
	return isModernReasoningModel(model);
}

function hashSerializedField(name: string, value: unknown): CacheStamp {
	const json = JSON.stringify(value);
	if (json === undefined) {
		throw new ContextError({
			code: "invalid_layout",
			message: `Invalid provider request field: ${name}`,
		});
	}
	return { name, hash: sha256Hex(json) };
}

export function measureRequestCacheFrame(
	model: string,
	payload: unknown,
	pin: Partial<PromptPin> = {},
	signal?: AbortSignal,
): RequestCacheFrame {
	signal?.throwIfAborted();
	if (!isRecord(payload)) {
		throw new ContextError({
			code: "invalid_layout",
			message: "Invalid provider request body",
		});
	}
	const serializedPayload = JSON.stringify(payload);
	if (serializedPayload === undefined) {
		throw new ContextError({
			code: "invalid_layout",
			message: "Provider request body is not JSON-serializable",
		});
	}
	const bytes = utf8ByteLength(serializedPayload);

	const sections: CacheStamp[] = (pin.sections ?? []).map((section) => ({
		name: section.key,
		hash: section.sha256,
	}));
	for (const key of TRACKED_PAYLOAD_FIELDS) {
		if (payload[key] !== undefined) {
			sections.push(hashSerializedField(key, payload[key]));
		}
	}

	const rawInput = payload.input ?? payload.messages ?? [];
	const items: readonly unknown[] = Array.isArray(rawInput) ? rawInput : [rawInput];
	const entries: CacheStamp[] = [];
	const groups: CacheStamp[] = [];

	for (let index = 0; index < items.length; index += CACHE_FRAME_GROUP_SIZE) {
		signal?.throwIfAborted();
		const slice = items.slice(index, index + CACHE_FRAME_GROUP_SIZE);
		const batchHashes: string[] = [];
		for (let offset = 0; offset < slice.length; offset++) {
			const stamp = hashSerializedField(`entry[${index + offset}]`, slice[offset]);
			entries.push(stamp);
			batchHashes.push(stamp.hash);
		}
		const groupEnd = index + slice.length - 1;
		groups.push({
			name: `group[${index}..${groupEnd}]`,
			hash: sha256Hex(batchHashes.join("")),
		});
	}

	return {
		model,
		epoch: pin.epoch ?? 0,
		bytes,
		sections,
		entries,
		groups,
	};
}

function firstStampDifference(
	earlier: readonly CacheStamp[],
	next: readonly CacheStamp[],
	detectAppend = false,
): string | undefined {
	for (let index = 0; index < earlier.length; index++) {
		const item = earlier[index];
		if (!item) continue;
		const other = next[index];
		if (other?.name !== item.name || other.hash !== item.hash) {
			return `${item.name}: ${item.hash} → ${other ? `${other.name} ${other.hash}` : "(removed)"}`;
		}
	}
	const appended = detectAppend ? next[earlier.length] : undefined;
	return appended ? `${appended.name}: (added) → ${appended.hash}` : undefined;
}

export function observeCacheBreak(
	previous: CacheObservation | undefined,
	current: CacheObservation,
	lifetimeMs = DEFAULT_CACHE_LIFETIME_MS,
): CacheBreakResult | undefined {
	if (
		!previous ||
		current.cachedTokens === null ||
		(current.aborted && current.inputTokens === 0)
	) {
		return undefined;
	}
	const sameEpoch = previous.epoch === current.epoch;
	if (
		current.cachedTokens >= (previous.comparisonTokens ?? previous.inputTokens) / 2 &&
		!(sameEpoch && supportsPrefixMismatch(current.model) && current.prefixMismatch)
	) {
		return undefined;
	}
	if (previous.model !== current.model) {
		return { reason: "model_change" };
	}
	if (!sameEpoch) {
		return { reason: "new_epoch" };
	}
	if ((current.startedAt ?? current.at) - previous.at >= lifetimeMs) {
		return { reason: "cache_expired" };
	}
	if (previous.aborted) {
		return { reason: "aborted_rerun" };
	}
	const difference =
		firstStampDifference(previous.sections, current.sections, true) ??
		firstStampDifference(previous.entries, current.entries);
	if (difference) {
		return { reason: "prefix_changed", detail: difference };
	}
	if (current.providerDiagnostic) {
		const { reason, missedTokens, reusableTokens } = current.providerDiagnostic;
		const counts = [
			reusableTokens !== undefined ? `reusable=${reusableTokens}` : undefined,
			missedTokens !== undefined ? `missed=${missedTokens}` : undefined,
		]
			.filter((part): part is string => part !== undefined)
			.join(", ");
		return {
			reason: reason === "model_changed" ? "model_change" : "prefix_changed",
			detail: counts
				? `Provider prompt_cache_diagnostics: ${reason} (${counts}).`
				: `Provider prompt_cache_diagnostics: ${reason}.`,
		};
	}
	const last =
		previous.entries[previous.entries.length - 1] ??
		previous.sections[previous.sections.length - 1];
	return {
		reason: "unexplained",
		detail: last
			? `No stored section or entry hash changed. Last matching ${last.name}: ${last.hash}.`
			: "No stored section or entry hash changed.",
	};
}
