import { sha256Hex } from "@hudson/protocol/canonical";
import type { CompactionRole, ThinkingLevel } from "@hudson/protocol/harness-models";
import basePrompt from "../prompt/base.md" with { type: "text" };
import changelogPrompt from "../prompt/CHANGELOG.md" with { type: "text" };
import helperPrompt from "../prompt/helper.md" with { type: "text" };
import reasoningPrompt from "../prompt/reasoning.md" with { type: "text" };
import reviewerPrompt from "../prompt/reviewer.md" with { type: "text" };
import skillsPrompt from "../prompt/skills.md" with { type: "text" };
import threadPrompt from "../prompt/thread.md" with { type: "text" };
import utilityPrompt from "../prompt/utility.md" with { type: "text" };
import visionPrompt from "../prompt/vision.md" with { type: "text" };
import {
	type CapabilityCatalogueInput,
	escapeReservedTags,
	estimatedTokens,
	renderCapabilityCatalogue,
	renderSkillCatalogue,
	type SkillCatalogueInput,
	type SkillCatalogueItem,
} from "./catalogues.ts";
import {
	type AgentKind,
	BASE_MAX_WORDS,
	CORE_TOOL_NAMES,
	type ContextRole,
	DEVELOPER_CONTEXT_ROLES,
	HANDBOOK_MAX_WORDS,
	KIND_MAX_WORDS,
	MANAGER_WAKE_MAX_WORDS,
	OVERLAY_MAX_WORDS,
	PROMPT_SECTION_ORDER,
	PromptError,
	type PromptPin,
	type PromptSection,
	type PromptSectionKey,
	ROLE_REPORTING_MAX_WORDS,
	USER_CONTEXT_ROLES,
} from "./types.ts";

export { escapeReservedTags, estimatedTokens };

export interface RawPromptAssetMeta {
	readonly file: string;
	readonly sha256: string;
	readonly bytes: number;
	readonly modelInput: boolean;
}

export const RAW_PROMPT_ASSETS: readonly RawPromptAssetMeta[] = [
	{
		file: "reasoning.md",
		sha256: "2223c8d0d24acf275f8bd0c46d30a0090fd4eec63678a8caeda4362d687fb7ff",
		bytes: 130,
		modelInput: true,
	},
	{
		file: "base.md",
		sha256: "664900fb40033e8faba5aa979e783d21b6678401344e0c24809bd26736407717",
		bytes: 2598,
		modelInput: true,
	},
	{
		file: "helper.md",
		sha256: "01acbc689cc3932f053f575764c3528b14446836267b3cf7a4d13c69e1347acd",
		bytes: 343,
		modelInput: true,
	},
	{
		file: "reviewer.md",
		sha256: "228c3e32e96864057b9e126dc73313e4ba6bed5d88cd8f0fa5d48fe8d6050cfd",
		bytes: 239,
		modelInput: true,
	},
	{
		file: "skills.md",
		sha256: "d2e7c273c9e6218dad9e62f66a419224200c0ca16961f3149fce0859e4f545a1",
		bytes: 250,
		modelInput: true,
	},
	{
		file: "thread.md",
		sha256: "27f68ff90951d0ee724aec1a35041a28ae4b76f1a264de4dd339d2446d6dd9bd",
		bytes: 1419,
		modelInput: true,
	},
	{
		file: "utility.md",
		sha256: "ab7639c0e46d04f5bb0caecd6ac0ed0886bfc0817be559d442be539b54bec4c8",
		bytes: 111,
		modelInput: true,
	},
	{
		file: "vision.md",
		sha256: "d17e7d67ccb24ec6389e28b438de8a665956c88431d836c2050c26b0d8163f00",
		bytes: 120,
		modelInput: true,
	},
	{
		file: "CHANGELOG.md",
		sha256: "9e0f2fc875294b6c839dba91c3397e367b03139b86da328c929ade02dfcd58c4",
		bytes: 4602,
		modelInput: false,
	},
] as const;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

const PROMPT_FILES: Readonly<Record<string, string>> = {
	"reasoning.md": reasoningPrompt,
	"base.md": basePrompt,
	"helper.md": helperPrompt,
	"reviewer.md": reviewerPrompt,
	"skills.md": skillsPrompt,
	"thread.md": threadPrompt,
	"utility.md": utilityPrompt,
	"vision.md": visionPrompt,
	"CHANGELOG.md": changelogPrompt,
};

const utf8Encoder = new TextEncoder();

function readPromptBytes(file: string): Uint8Array {
	const text = PROMPT_FILES[file];
	if (text === undefined)
		throw new PromptError({
			code: "invalid_asset",
			message: `Prompt asset ${file} is not bundled`,
		});
	return utf8Encoder.encode(text);
}

function readPromptText(file: string): string {
	return utf8Decoder.decode(readPromptBytes(file));
}

const RAW_BASE_BYTES = readPromptBytes("base.md");
const RAW_BASE_TEXT = utf8Decoder.decode(RAW_BASE_BYTES);
const RAW_REASONING_TEXT = readPromptText("reasoning.md");
const RAW_HELPER_TEXT = readPromptText("helper.md");
const RAW_REVIEWER_TEXT = readPromptText("reviewer.md");
const RAW_THREAD_TEXT = readPromptText("thread.md");
const RAW_UTILITY_TEXT = readPromptText("utility.md");
const RAW_VISION_TEXT = readPromptText("vision.md");

export const baseDigest: string = sha256Hex(RAW_BASE_BYTES);

export function verifyRawPromptHashes(options?: { readonly includeNonModelInput?: boolean }): {
	readonly ok: true;
	readonly verified: readonly {
		readonly file: string;
		readonly sha256: string;
		readonly bytes: number;
		readonly modelInput: boolean;
	}[];
} {
	const includeNonModelInput = options?.includeNonModelInput ?? true;
	const verified: {
		readonly file: string;
		readonly sha256: string;
		readonly bytes: number;
		readonly modelInput: boolean;
	}[] = [];
	for (const asset of RAW_PROMPT_ASSETS) {
		if (!includeNonModelInput && !asset.modelInput) continue;
		const raw = readPromptBytes(asset.file);
		const actualHash = sha256Hex(raw);
		if (actualHash !== asset.sha256 || raw.byteLength !== asset.bytes) {
			throw new PromptError({
				code: "invalid_asset",
				message: `Prompt asset ${asset.file} hash mismatch: expected ${asset.sha256} (${asset.bytes} B), got ${actualHash} (${raw.byteLength} B)`,
			});
		}
		verified.push({
			file: asset.file,
			sha256: actualHash,
			bytes: raw.byteLength,
			modelInput: asset.modelInput,
		});
	}
	return { ok: true, verified };
}

const CONFIRMATION_CONTRADICTION_RE =
	/\b(?:always ask before|confirm with the owner before|wait for approval)\b/iu;
const LEGACY_BREVITY_RE = /\bbe concise\b/iu;
const TEMPLATE_SPLIT_RE = /(\{\{[^{}]*\}\})/u;
const BACKTICK_IDENT_RE = /`([a-z][a-z_0-9]*)`/gu;
const TOOL_DIRECTIVE_OPEN_RE = /^\{\{#tool ([a-z][a-z_0-9]{0,63})\}\}$/u;
const GPT_VERSION_RE = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/iu;

const CORE_TOOL_SET = new Set<string>(CORE_TOOL_NAMES);

type TemplatePart = { readonly text: string; readonly tool?: string };

export type CompiledTemplate = (mount: ReadonlySet<string>) => string;

export function checkLayer(text: string, maxWords: number): void {
	const words = text.trim().split(/\s+/u).filter(Boolean).length;
	if (words > maxWords) {
		throw new PromptError({
			code: "word_cap_exceeded",
			message: `Prompt has ${words} words, limit ${maxWords}`,
		});
	}
	if (CONFIRMATION_CONTRADICTION_RE.test(text)) {
		throw new PromptError({
			code: "contradiction_detected",
			message: "Layer contradicts the owner confirmation policy",
		});
	}
	if (LEGACY_BREVITY_RE.test(text)) {
		throw new PromptError({
			code: "contradiction_detected",
			message: "Layer contains legacy brevity phrasing that clips reasoning context",
		});
	}
}

export function compileTemplate(
	template: string,
	options: { readonly base?: boolean } = {},
): CompiledTemplate {
	const checked = options.base ? template.replaceAll("`<hudson_message>`", "") : template;
	if (escapeReservedTags(checked) !== checked) {
		throw new PromptError({
			code: "invalid_template",
			message: "Reserved tag in prompt template",
		});
	}
	const parts: TemplatePart[] = [];
	let activeTool: string | undefined;
	for (const token of template.split(TEMPLATE_SPLIT_RE)) {
		if (!token) continue;
		if (!token.startsWith("{{")) {
			if (token.includes("{{") || token.includes("}}")) {
				throw new PromptError({
					code: "invalid_template",
					message: "Malformed prompt placeholder",
				});
			}
			for (const match of token.matchAll(BACKTICK_IDENT_RE)) {
				const name = match[1];
				if (!name) continue;
				if (options.base && name !== "source") {
					throw new PromptError({
						code: "invalid_template",
						message: `Base prompt cannot name tool ${name}`,
					});
				}
				if (name !== "source" && !CORE_TOOL_SET.has(name) && name !== activeTool) {
					throw new PromptError({
						code: "invalid_template",
						message: `Tool ${name} must be inside its conditional`,
					});
				}
			}
			parts.push({ text: token, ...(activeTool !== undefined ? { tool: activeTool } : {}) });
		} else if (options.base) {
			throw new PromptError({
				code: "invalid_template",
				message: "Base prompt cannot contain placeholders",
			});
		} else if (token === "{{/tool}}" && activeTool !== undefined) {
			activeTool = undefined;
		} else {
			const opening = TOOL_DIRECTIVE_OPEN_RE.exec(token);
			if (activeTool !== undefined || !opening?.[1]) {
				throw new PromptError({
					code: "invalid_template",
					message: `Invalid prompt directive ${token}`,
				});
			}
			activeTool = opening[1];
		}
	}
	if (activeTool !== undefined) {
		throw new PromptError({
			code: "invalid_template",
			message: `Unclosed tool block ${activeTool}`,
		});
	}
	return (mount: ReadonlySet<string>): string =>
		parts
			.filter((part) => !part.tool || mount.has(part.tool))
			.map((part) => part.text)
			.join("")
			.trimEnd();
}

export function validateRole(text: string, handbook?: string): void {
	checkLayer(text, ROLE_REPORTING_MAX_WORDS);
	if (handbook !== undefined) {
		checkLayer(handbook, HANDBOOK_MAX_WORDS);
	}
}

export interface KindLayer {
	readonly kind: AgentKind;
	readonly template: string;
	readonly maxWords: number;
	readonly compactionProfile: CompactionRole;
	readonly compactionAddendum?: string;
	readonly wakeProtocol?: string;
}

export interface RegisteredKind {
	readonly layer: KindLayer;
	readonly render: CompiledTemplate;
}

const kindRegistry = new Map<AgentKind, RegisteredKind>();

export function registerKind(layer: KindLayer): RegisteredKind {
	if (kindRegistry.has(layer.kind)) {
		throw new PromptError({
			code: "duplicate_kind",
			message: `Kind already registered: ${layer.kind}`,
		});
	}
	if (
		!Number.isSafeInteger(layer.maxWords) ||
		layer.maxWords <= 0 ||
		layer.maxWords > KIND_MAX_WORDS
	) {
		throw new PromptError({
			code: "word_cap_exceeded",
			message: "Invalid kind word budget",
		});
	}
	checkLayer(layer.template, layer.maxWords);
	if (layer.wakeProtocol) {
		if (layer.kind !== "manager") {
			throw new PromptError({
				code: "invalid_template",
				message: "Only the manager has a wake protocol",
			});
		}
		checkLayer(layer.wakeProtocol, MANAGER_WAKE_MAX_WORDS);
	}
	const combined = [layer.template, layer.wakeProtocol].filter(Boolean).join("\n\n");
	const compiled = compileTemplate(combined);
	const entry: RegisteredKind = { render: compiled, layer: { ...layer } };
	kindRegistry.set(layer.kind, entry);
	return entry;
}

export function getKind(kind: AgentKind): RegisteredKind {
	const entry = kindRegistry.get(kind);
	if (!entry) {
		throw new PromptError({
			code: "unregistered_kind",
			message: `Unregistered kind: ${kind}`,
		});
	}
	return entry;
}

export function kindCompactionProfile(kind: AgentKind): CompactionRole {
	return getKind(kind).layer.compactionProfile;
}

export function listRegisteredKinds(): readonly AgentKind[] {
	return [...kindRegistry.keys()];
}

export function registerRuntimeKind(kind: AgentKind) {
	if (listRegisteredKinds().includes(kind) || kind === "thread" || kind === "helper") return;
	const template = {
		ops: "Coordinate missions for the owner. Give each mission its goal, context and limits. Keep routine updates backstage with NO_REPLY. Escalate incidents separately.",
		mission:
			"Execute the assigned mission. Choose how to use the available time and people. Keep specialist writes disjoint. Check the outcome against the goal and report evidence, risks and decisions via mission_settle. When the brief names a team, spawn every requested worker yourself with its stage, have one integrate worker combine the parts, then have that single version reviewed.",
		chief:
			"You are the owner's chief of staff. Explain what changed and what needs attention. Ground recaps in dated sources and flag gaps. Preserve open decisions. Send delegated work to Ops. Use {{#tool team_propose}}team_propose{{/tool}} to propose multi-disciplinary project teams for one-click launch. Keep project work out of the Home PRD.",
		manager:
			"You manage this project for the owner. Explain what matters plainly from the charter, decisions and evidence. Flag uncertainty that changes the choice. When work shifts direction, use brief_update. Send Ops the goal, reasons and constraints.",
		staff:
			"You are a specialist on this project. Complete assigned work and report verified evidence and open questions.",
		errand: "Complete the bounded errand and report its outcome.",
	}[kind];
	registerKind({ kind, template, maxWords: 80, compactionProfile: kind });
}

registerKind({
	kind: "thread",
	template: RAW_THREAD_TEXT,
	maxWords: KIND_MAX_WORDS,
	compactionProfile: "staff",
});

registerKind({
	kind: "helper",
	template: RAW_HELPER_TEXT,
	maxWords: KIND_MAX_WORDS,
	compactionProfile: "staff",
});

checkLayer(RAW_BASE_TEXT, BASE_MAX_WORDS);
compileTemplate(RAW_BASE_TEXT, { base: true });

const OVERLAYS = {
	reasoning: RAW_REASONING_TEXT.trimEnd(),
	utility: RAW_UTILITY_TEXT.trimEnd(),
	vision: RAW_VISION_TEXT.trimEnd(),
} as const;

const REVIEWER_SUFFIX_TEXT = RAW_REVIEWER_TEXT.trimEnd();

for (const overlayText of Object.values(OVERLAYS)) {
	checkLayer(overlayText, OVERLAY_MAX_WORDS);
	compileTemplate(overlayText);
}

export function isModernReasoningModel(modelId: string): boolean {
	const match = GPT_VERSION_RE.exec(modelId);
	if (!match?.[1]) return false;
	const major = Number(match[1]);
	return major > 5 || (major === 5 && Number(match[2] ?? 0) >= 2);
}

export const CONTEXT_ROLE_MAP: Readonly<Record<ContextRole, "developer" | "user">> = {
	thread: "developer",
	environment: "developer",
	directory: "developer",
	workspace: "developer",
	policy: "developer",
	mode: "developer",
	channel: "developer",
	instructions: "user",
	charter: "user",
	memory: "user",
	persona: "user",
};

export type ContextSnapshots = Partial<
	Record<ContextRole, { readonly rev: number; readonly text: string }>
>;

export type HelperShape = "default" | "reviewer";

export interface PromptRoleInput {
	readonly revision?: string;
	readonly text: string;
	readonly handbook?: string;
	readonly reporting?: string;
}

export interface LeadingPromptFragment {
	readonly tag: "hudson_context";
	readonly kind: ContextRole;
	readonly rev: number;
	readonly role: "developer" | "user";
	readonly text: string;
	readonly placement: "run_boundary";
}

export interface ComposePromptInput {
	readonly release: string;
	readonly epoch?: number;
	readonly effort?: ThinkingLevel;
	readonly model: {
		readonly id: string;
		readonly family: string;
		readonly contextWindow: number;
	};
	readonly kind: AgentKind;
	readonly role?: PromptRoleInput;
	readonly mount: readonly string[];
	readonly codeSection?: string;
	readonly view?: CapabilityCatalogueInput;
	readonly skills?: SkillCatalogueInput | readonly SkillCatalogueItem[];
	readonly memory?: { readonly text: string };
	readonly context?: ContextSnapshots;
	readonly helperShape?: HelperShape;
	readonly enabledOverlays?: Readonly<Partial<Record<"utility" | "vision" | "reasoning", boolean>>>;
	readonly calibration?: number;
	readonly mutableContextAsLeading?: boolean;
	readonly repositoryInstructions?: string;
	readonly repositorySkills?: string;
}

export interface ComposedPromptWithLeading {
	readonly pin: PromptPin;
	readonly leading: readonly LeadingPromptFragment[];
	readonly sectionTokens: Readonly<Partial<Record<PromptSectionKey, number>>>;
}

function buildRoleSection(role: PromptRoleInput): string {
	validateRole([role.text, role.reporting].filter(Boolean).join("\n\n"), role.handbook);
	return [role.text, role.handbook, role.reporting]
		.filter((part): part is string => Boolean(part))
		.map(escapeReservedTags)
		.join("\n\n");
}

function computePinDigest(sections: readonly PromptSection[]): string {
	return sha256Hex(sections.map((section) => section.sha256).join(""));
}

function orderSections(
	map: ReadonlyMap<PromptSectionKey, PromptSection>,
): readonly PromptSection[] {
	const ordered: PromptSection[] = [];
	for (const key of PROMPT_SECTION_ORDER) {
		const section = map.get(key);
		if (section) ordered.push(section);
	}
	return ordered;
}

export function composePromptWithLeading(input: ComposePromptInput): ComposedPromptWithLeading {
	const registered = getKind(input.kind);
	if (input.role && input.kind === "helper") {
		throw new PromptError({
			code: "role_disallowed",
			message: "Helpers have no role layer",
		});
	}
	const epoch = input.epoch ?? 0;
	if (!Number.isSafeInteger(epoch) || epoch < 0) {
		throw new PromptError({
			code: "missing_epoch",
			message: `Invalid prompt pin epoch: ${String(input.epoch)}`,
		});
	}

	const leading: LeadingPromptFragment[] = [];
	const developerContext: string[] = [];
	const snapshots = input.context ?? {};
	const moveMutable = input.mutableContextAsLeading === true;

	for (const kind of DEVELOPER_CONTEXT_ROLES) {
		const snapshot = snapshots[kind];
		if (!snapshot?.text) continue;
		const escaped = escapeReservedTags(snapshot.text);
		if (moveMutable) {
			leading.push({
				tag: "hudson_context",
				kind,
				rev: snapshot.rev,
				role: "developer",
				text: escaped,
				placement: "run_boundary",
			});
		} else {
			developerContext.push(
				`<hudson_context kind="${kind}" rev="${snapshot.rev}">\n${escaped}\n</hudson_context>`,
			);
		}
	}

	for (const kind of USER_CONTEXT_ROLES) {
		const snapshot = snapshots[kind];
		if (!snapshot?.text) continue;
		leading.push({
			tag: "hudson_context",
			kind,
			rev: snapshot.rev,
			role: "user",
			text: escapeReservedTags(snapshot.text),
			placement: "run_boundary",
		});
	}

	const family = input.model.family;
	const overlay =
		family === "utility" || family === "vision"
			? input.enabledOverlays?.[family]
				? OVERLAYS[family]
				: undefined
			: input.enabledOverlays?.reasoning === true ||
					(input.enabledOverlays?.reasoning !== false &&
						(family === "pro" || isModernReasoningModel(input.model.id)))
				? OVERLAYS.reasoning
				: undefined;

	const calibration = input.calibration ?? 1;
	const mountSet = new Set(input.mount);

	const kindText = [
		registered.render(mountSet),
		input.kind === "helper" && input.helperShape === "reviewer" ? REVIEWER_SUFFIX_TEXT : undefined,
	]
		.filter(Boolean)
		.join("\n\n");

	const roleText = input.role ? buildRoleSection(input.role) : undefined;
	const capabilitiesText =
		(input.kind !== "helper" || mountSet.has("tool_search")) && input.view
			? renderCapabilityCatalogue(input.view).text
			: undefined;
	const allowSkills = input.kind !== "helper" || mountSet.has("load_skill");
	const baseSkillsText =
		allowSkills && input.skills
			? renderSkillCatalogue(input.skills, input.model.contextWindow, calibration)
			: undefined;
	const repoSkillsText = allowSkills ? input.repositorySkills?.trim() : undefined;
	const skillsText = [baseSkillsText, repoSkillsText].filter(Boolean).join("\n\n") || undefined;
	const rawMemoryText = input.memory?.text ? escapeReservedTags(input.memory.text) : undefined;
	if (moveMutable && rawMemoryText) {
		leading.push({
			tag: "hudson_context",
			kind: "memory",
			rev: 1,
			role: "user",
			text: rawMemoryText,
			placement: "run_boundary",
		});
	}
	const memoryText = moveMutable ? undefined : rawMemoryText;
	const repoDocsText = input.repositoryInstructions?.trim() || undefined;
	const contextText =
		[...developerContext, ...(repoDocsText ? [repoDocsText] : [])].join("\n\n") || undefined;
	const codeText = mountSet.has("exec") && input.codeSection ? input.codeSection : undefined;

	const layerValues: Readonly<Record<PromptSectionKey, string | undefined>> = {
		"hudson.overlay": overlay,
		"hudson.base": RAW_BASE_TEXT,
		"hudson.kind": kindText || undefined,
		"hudson.role": roleText || undefined,
		"hudson.capabilities": capabilitiesText || undefined,
		"hudson.skills": skillsText || undefined,
		"hudson.memory": memoryText || undefined,
		"hudson.context": contextText || undefined,
		codemode: codeText || undefined,
	};

	const sections: PromptSection[] = [];
	const sectionTokens: Partial<Record<PromptSectionKey, number>> = {};

	for (const key of PROMPT_SECTION_ORDER) {
		const text = layerValues[key];
		if (!text) continue;
		sections.push({
			key,
			text,
			sha256: sha256Hex(text),
		});
		sectionTokens[key] = estimatedTokens(text, calibration);
	}

	const pin: PromptPin = {
		release: input.release,
		id: input.model.id,
		epoch,
		effort: input.effort ?? "medium",
		mount: [...input.mount],
		sections,
		digest: computePinDigest(sections),
		baseDigest,
	};

	return { pin, leading, sectionTokens };
}

export function composePrompt(input: ComposePromptInput): PromptPin {
	return composePromptWithLeading(input).pin;
}

export function readPinnedSection(
	pin: Partial<PromptPin> | undefined,
	key: PromptSectionKey,
): string | undefined {
	if (pin?.epoch === undefined) {
		throw new PromptError({
			code: "missing_epoch",
			message: "Conversation has no initial prompt pin",
		});
	}
	return pin.sections?.find((section) => section.key === key)?.text;
}

export function replacePromptRole(pin: PromptPin, role: PromptRoleInput): PromptPin {
	const text = buildRoleSection(role);
	const existing = pin.sections.find((section) => section.key === "hudson.role");
	if (existing && existing.text === text) {
		return pin;
	}
	const map = new Map<PromptSectionKey, PromptSection>(
		pin.sections.map((section) => [section.key, section]),
	);
	map.set("hudson.role", { key: "hudson.role", text, sha256: sha256Hex(text) });
	const sections = orderSections(map);
	return {
		...pin,
		sections,
		digest: computePinDigest(sections),
	};
}

export function withCodeSection(
	pin: PromptPin,
	mount: readonly string[],
	codeSection?: string,
): PromptPin {
	const nextMount = [...mount];
	const existing = pin.sections.find((section) => section.key === "codemode");
	if (codeSection && nextMount.includes("exec")) {
		if (existing && existing.text === codeSection) {
			return { ...pin, mount: nextMount };
		}
		const map = new Map<PromptSectionKey, PromptSection>(
			pin.sections.map((section) => [section.key, section]),
		);
		map.set("codemode", { key: "codemode", text: codeSection, sha256: sha256Hex(codeSection) });
		const sections = orderSections(map);
		return {
			...pin,
			mount: nextMount,
			sections,
			digest: computePinDigest(sections),
		};
	}
	if (existing) {
		const map = new Map<PromptSectionKey, PromptSection>(
			pin.sections.map((section) => [section.key, section]),
		);
		map.delete("codemode");
		const sections = orderSections(map);
		return {
			...pin,
			mount: nextMount,
			sections,
			digest: computePinDigest(sections),
		};
	}
	return { ...pin, mount: nextMount };
}
