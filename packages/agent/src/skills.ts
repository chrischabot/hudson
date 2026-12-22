import { constants, type Dirent, lstatSync } from "node:fs";
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	open,
	readdir,
	realpath,
	rename,
	rm,
	stat,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep, win32 } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import { createSha256, hexEncode, sha256 } from "@hudson/protocol/crypto";
import type { ThreadId } from "@hudson/protocol/ids";
import { compareUtf8Bytes as compareUtf8BytesRaw } from "@hudson/shared/discovery";
import { utf8ByteLength } from "@hudson/shared/output";
import {
	atomicPublishSync,
	ensurePrivateDirectorySync,
	isTrustedPathPermissionsSync,
	publishContentAddressedSync,
	syncDirectorySync,
} from "@hudson/store/fs";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { bundledSkillText } from "./bundled-skills.ts";
import { escapeReservedTags as escapeSkillText } from "./catalogues.ts";
import { isProtectedCredentialPath } from "./skills-trust.ts";
import {
	BUNDLED_SKILL_NAMES,
	SKILL_CATALOGUE_MAX_TOKENS,
	SKILL_MAX_DOWNLOAD_BYTES,
	SKILL_MAX_EXTRACTED_BYTES,
	SKILL_MAX_FILES,
	SkillCatalog,
	type SkillCatalogService,
	SkillError,
	type SkillFrontmatter,
	SkillInstallLimitError,
	type SkillRecord,
	type SkillScope,
	type SkillSidecar,
} from "./types.ts";

export { SKILL_MAX_DOWNLOAD_BYTES, SKILL_MAX_EXTRACTED_BYTES, SKILL_MAX_FILES };

export const SKILL_BODY_MAX_CHARS = 40_000;
export const SKILL_AUTHORING_MAX_LINES = 500;
export const SKILL_AUTHORING_MAX_TOKENS = 5_000;
export const SKILL_FILE_TAGS_MAX_BYTES = 4_096;
export const SKILL_LISTED_FILES_MAX = 20;
export const SKILL_SCOPE_PRIORITY: readonly SkillScope[] = [
	"thread",
	"role",
	"project",
	"owner",
	"bundled",
	"workspace",
	"mcp",
];

const CHECKOUT_SKILL_ROOTS = [".agents", ".claude", ".codex"] as const;
const OMIT_DIRS = new Set([".git", "__pycache__", "__pypackages__"]);
const SKILL_FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u;
const UNQUOTED_COLON_RE = /^(description|name):[ \t]+([^\x22\x27[\]{|>\s][^\n]*?:[ \t][^\n]*)$/gmu;
const VALID_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const AUTHORING_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const SCRIPT_TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/u;
const DIGEST_RE = /^[a-f0-9]{64}$/u;
const OFFSET_MARKER_RE = /^(.+)#hudson-offset=(\d+)$/u;
const UNSUPPORTED_FRONTMATTER_FIELDS = ["hooks", "model", "context"] as const;
const ALLOWED_AUTHORING_FRONTMATTER_KEYS = new Set([
	"name",
	"description",
	"license",
	"compatibility",
	"metadata",
	"allowed-tools",
]);
const ALLOWED_SIDECAR_KEYS = new Set([
	"version",
	"display_name",
	"summary",
	"icon",
	"roles",
	"requires",
	"implicit",
	"user_invocable",
	"category",
	"tags",
	"evals",
	"triggers",
	"tools",
]);
const ALLOWED_REQUIRES_KEYS = new Set(["tools", "mcp", "bins", "platforms", "network"]);
const ALLOWED_SCRIPT_TOOL_KEYS = new Set([
	"name",
	"description",
	"parameters",
	"script",
	"engine",
	"output_schema",
]);

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const utf8Encoder = new TextEncoder();

export interface SkillScriptTool {
	readonly name: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
	readonly script: string;
	readonly engine?: "quickjs" | "bun";
	readonly outputSchema?: Record<string, unknown>;
}

export interface ParsedSkillSidecar {
	readonly sidecar: SkillSidecar;
	readonly evals?: string;
	readonly triggers?: string;
	readonly tools?: readonly SkillScriptTool[];
	readonly diagnostics: readonly string[];
}

export interface ParsedSkillFrontmatterResult {
	readonly frontmatter: SkillFrontmatter;
	readonly rawFrontmatter: Record<string, unknown>;
	readonly body: string;
	readonly diagnostics: readonly string[];
}

export interface ParsedSkillTree {
	readonly record: SkillRecord;
	readonly rawFrontmatter: Record<string, unknown>;
	readonly files: ReadonlyMap<string, Uint8Array>;
	readonly modes: ReadonlyMap<string, number>;
	readonly tools: readonly SkillScriptTool[];
	readonly evals?: string;
	readonly triggers?: string;
	readonly fallbackName?: string;
}

export interface AuthoringValidationResult {
	readonly valid: boolean;
	readonly errors: readonly string[];
}

export interface StoredManifestFile {
	readonly path: string;
	readonly size: number;
	readonly sha256: string;
	readonly mode: number;
}

export interface StoredSkillManifest {
	readonly name: string;
	readonly fallbackName?: string;
	readonly rev: string;
	readonly frontmatter?: Record<string, unknown>;
	readonly sidecar?: SkillSidecar;
	readonly diagnostics?: readonly string[];
	readonly files: readonly StoredManifestFile[];
}

export interface ThreadSkillDraftMeta {
	readonly scope: "thread" | "role" | "project" | "owner";
	readonly scopeRef?: string;
	readonly author: ThreadId;
	readonly generation: string;
	readonly retired?: boolean;
	readonly published?: true;
}

export interface ThreadSkillPin {
	readonly name: string;
	readonly rev: string;
	readonly source: string;
	readonly origin: string;
	readonly draft?: ThreadSkillDraftMeta;
}

export interface ThreadSkillPinReceipt {
	readonly request: string;
	readonly pin: ThreadSkillPin;
	readonly recordId?: string;
	readonly replaced?: string;
	readonly before?: ThreadSkillPin;
	readonly previousCall?: string;
	readonly undone?: string;
}

export interface VisibleSkillPinReceipt {
	readonly pin: ThreadSkillPin;
	readonly request: string;
	readonly replaced?: string;
	readonly recordId?: string;
}

export interface SkillCatalogSource {
	readonly record: SkillRecord;
	readonly files?: ReadonlyMap<string, Uint8Array>;
	readonly sourceLabel?: string;
	readonly expand?: (text: string, continuation: boolean) => Effect.Effect<string, SkillError>;
}

const compareUtf8Bytes = (a: string, b: string): number =>
	compareUtf8BytesRaw(utf8Encoder.encode(a), utf8Encoder.encode(b));
const escapeXmlAttribute = (value: string): string =>
	value
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);
const toRecordCopy = (value: unknown): Record<string, unknown> =>
	isPlainRecord(value) ? Object.fromEntries(Object.entries(value)) : {};

function isErrnoCode(error: unknown, ...codes: readonly string[]): boolean {
	return (
		error instanceof Error &&
		"code" in error &&
		typeof error.code === "string" &&
		codes.includes(error.code)
	);
}

function assertNotAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw new SkillError({
			code: "unavailable",
			message: "Skill operation aborted",
		});
	}
}

export function validateSkillRelativePath(filePath: string): boolean {
	return (
		filePath.length > 0 &&
		!isAbsolute(filePath) &&
		!win32.isAbsolute(filePath) &&
		!filePath.includes("\\") &&
		!filePath.includes("\0") &&
		filePath.split("/").every((part) => part !== "" && part !== "." && part !== "..")
	);
}

function normalizeRelativeSkillRef(raw: string): string | undefined {
	const trimmed = raw.trim();
	if (trimmed.length === 0) return undefined;
	const stripped = trimmed.startsWith("./") ? trimmed.slice(2) : trimmed;
	return validateSkillRelativePath(stripped) ? stripped : undefined;
}

function parseYamlMapping(
	source: string,
	diagnostics: string[],
	allowFrontmatterColonRepair: boolean,
): Record<string, unknown> {
	const repaired = allowFrontmatterColonRepair
		? source.replace(
				UNQUOTED_COLON_RE,
				(_line, key: string, raw: string) => `${key}: ${JSON.stringify(raw.trimEnd())}`,
			)
		: source;
	const candidates = repaired === source ? [source] : [source, repaired];
	for (const input of candidates) {
		try {
			const parsed: unknown = Bun.YAML.parse(input);
			if (input !== source) {
				diagnostics.push("Quoted an unquoted colon in frontmatter.");
			}
			if (!isPlainRecord(parsed)) {
				diagnostics.push("Expected a YAML mapping.");
				return {};
			}
			return toRecordCopy(parsed);
		} catch {
			if (input === repaired) {
				diagnostics.push("Malformed YAML.");
			}
		}
	}
	return {};
}

function sanitizeDirectoryFallbackName(directoryName: string): string {
	return directoryName
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^a-z0-9-]+/gu, "-")
		.replace(/^-+|-+$/gu, "")
		.slice(0, 64);
}

function parseAllowedToolsField(raw: unknown): readonly string[] | undefined {
	if (typeof raw === "string") {
		const parts = raw
			.split(/[,\s]+/u)
			.map((item) => item.trim())
			.filter((item) => item.length > 0);
		return parts.length > 0 ? parts : undefined;
	}
	if (Array.isArray(raw)) {
		const parts = raw
			.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
			.map((item) => item.trim());
		return parts.length > 0 ? parts : undefined;
	}
	return undefined;
}

export function parseSkillFrontmatter(
	rawSkillMarkdown: string,
	directoryName: string,
): Effect.Effect<ParsedSkillFrontmatterResult, SkillError> {
	return Effect.try({
		try: () => {
			const match = SKILL_FRONTMATTER_RE.exec(rawSkillMarkdown);
			const diagnostics: string[] = [];
			const rawFrontmatter = match ? parseYamlMapping(match[1] ?? "", diagnostics, true) : {};
			const body = rawSkillMarkdown.slice(match?.[0].length ?? 0);

			const rawName = rawFrontmatter.name;
			const resolvedName =
				typeof rawName === "string" && VALID_NAME_RE.test(rawName)
					? rawName
					: sanitizeDirectoryFallbackName(directoryName);
			if (resolvedName.length === 0) {
				throw new SkillError({
					code: "invalid_frontmatter",
					message: "Skill needs a usable directory or frontmatter name.",
				});
			}
			if (resolvedName !== rawName) {
				diagnostics.push("Used the directory name.");
			} else if (resolvedName !== directoryName) {
				diagnostics.push("The frontmatter name differs from the source directory.");
			}
			if (typeof rawName === "string" && Array.from(rawName).length > 64) {
				diagnostics.push("The skill name exceeds 64 characters.");
			}

			const rawDescription = rawFrontmatter.description;
			const fallbackLine = body
				.split(/\r?\n/u)
				.find((line) => line.trim().length > 0)
				?.replace(/^#+\s*/u, "");
			const resolvedDescription =
				typeof rawDescription === "string" && rawDescription.trim().length > 0
					? rawDescription
					: (fallbackLine ?? resolvedName);
			if (typeof rawDescription !== "string" || rawDescription.trim().length === 0) {
				diagnostics.push("Used the first body line as a description.");
			}
			if (Array.from(resolvedDescription).length > 1024) {
				diagnostics.push("The description exceeds 1024 characters.");
			}

			for (const ignoredField of UNSUPPORTED_FRONTMATTER_FIELDS) {
				if (rawFrontmatter[ignoredField] !== undefined) {
					diagnostics.push(`Ignored unsupported frontmatter field ${ignoredField}.`);
				}
			}

			const license =
				typeof rawFrontmatter.license === "string" && rawFrontmatter.license.length > 0
					? rawFrontmatter.license
					: undefined;
			const compatibility =
				typeof rawFrontmatter.compatibility === "string" && rawFrontmatter.compatibility.length > 0
					? rawFrontmatter.compatibility
					: undefined;
			const metadata = isPlainRecord(rawFrontmatter.metadata)
				? toRecordCopy(rawFrontmatter.metadata)
				: undefined;
			const allowedTools = parseAllowedToolsField(rawFrontmatter["allowed-tools"]);

			const frontmatter: SkillFrontmatter = {
				name: resolvedName,
				description: resolvedDescription,
				...(license !== undefined ? { license } : {}),
				...(compatibility !== undefined ? { compatibility } : {}),
				...(metadata !== undefined ? { metadata } : {}),
				...(allowedTools !== undefined ? { allowedTools } : {}),
			};

			return { frontmatter, rawFrontmatter, body, diagnostics };
		},
		catch: (error) =>
			error instanceof SkillError
				? error
				: new SkillError({
						code: "invalid_frontmatter",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}

function parseNonEmptyTrimmedString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function parseNonEmptyStringArray(
	value: unknown,
	path: string,
	diagnostics: string[],
): readonly string[] | undefined {
	if (!Array.isArray(value)) {
		diagnostics.push(`agents/hudson.yaml ${path}: Expected an array of non-empty strings.`);
		return undefined;
	}
	const out: string[] = [];
	let invalid = false;
	for (let i = 0; i < value.length; i++) {
		const trimmed = parseNonEmptyTrimmedString(value[i]);
		if (trimmed === undefined) {
			diagnostics.push(`agents/hudson.yaml ${path}.${i}: Expected a non-empty string.`);
			invalid = true;
		} else {
			out.push(trimmed);
		}
	}
	return invalid ? undefined : out;
}

function parseScriptTool(
	raw: unknown,
	index: number,
	diagnostics: string[],
): SkillScriptTool | undefined {
	const prefix = `agents/hudson.yaml tools.${index}`;
	if (!isPlainRecord(raw)) {
		diagnostics.push(`${prefix}: Expected an object.`);
		return undefined;
	}
	let valid = true;
	for (const key of Object.keys(raw)) {
		if (!ALLOWED_SCRIPT_TOOL_KEYS.has(key)) {
			diagnostics.push(`${prefix}.${key}: Unrecognized key in script tool.`);
			valid = false;
		}
	}
	const name = typeof raw.name === "string" ? raw.name : undefined;
	const nameValid =
		name !== undefined &&
		SCRIPT_TOOL_NAME_RE.test(name) &&
		(name.startsWith("scripts__") ? name.length <= 64 : name.length <= 55);
	if (!nameValid) {
		diagnostics.push(
			`${prefix}.name: Script tool name must be a lowercase identifier within the 64-character scripts__ limit.`,
		);
		valid = false;
	}
	const description = parseNonEmptyTrimmedString(raw.description);
	if (description === undefined) {
		diagnostics.push(`${prefix}.description: Expected a non-empty string.`);
		valid = false;
	}
	const parameters = isPlainRecord(raw.parameters) ? toRecordCopy(raw.parameters) : undefined;
	if (parameters === undefined) {
		diagnostics.push(`${prefix}.parameters: Expected an object schema.`);
		valid = false;
	}
	const scriptRaw = typeof raw.script === "string" ? raw.script : undefined;
	const script = scriptRaw !== undefined ? normalizeRelativeSkillRef(scriptRaw) : undefined;
	if (script === undefined) {
		diagnostics.push(`${prefix}.script: Expected a relative file in the skill.`);
		valid = false;
	}
	let engine: "quickjs" | "bun" | undefined;
	if (raw.engine !== undefined) {
		if (raw.engine === "quickjs" || raw.engine === "bun") {
			engine = raw.engine;
		} else {
			diagnostics.push(`${prefix}.engine: Expected "quickjs" or "bun".`);
			valid = false;
		}
	}
	let outputSchema: Record<string, unknown> | undefined;
	if (raw.output_schema !== undefined) {
		if (isPlainRecord(raw.output_schema)) {
			outputSchema = toRecordCopy(raw.output_schema);
		} else {
			diagnostics.push(`${prefix}.output_schema: Expected an object schema.`);
			valid = false;
		}
	}
	if (
		!valid ||
		name === undefined ||
		description === undefined ||
		parameters === undefined ||
		script === undefined
	) {
		return undefined;
	}
	return {
		name,
		description,
		parameters,
		script,
		...(engine !== undefined ? { engine } : {}),
		...(outputSchema !== undefined ? { outputSchema } : {}),
	};
}

export function parseSkillSidecar(
	raw: Record<string, unknown>,
	externalDiagnostics?: string[],
): ParsedSkillSidecar {
	const diagnostics = externalDiagnostics ?? [];
	for (const key of Object.keys(raw)) {
		if (!ALLOWED_SIDECAR_KEYS.has(key)) {
			diagnostics.push(`agents/hudson.yaml ${key}: Unrecognized key.`);
		}
	}

	let version: 1 | undefined;
	if (raw.version !== undefined) {
		if (raw.version === 1) {
			version = 1;
		} else {
			diagnostics.push("agents/hudson.yaml version: Expected literal 1.");
		}
	}

	let displayName: string | undefined;
	if (raw.display_name !== undefined) {
		const parsed = parseNonEmptyTrimmedString(raw.display_name);
		if (parsed !== undefined) displayName = parsed;
		else diagnostics.push("agents/hudson.yaml display_name: Expected a non-empty string.");
	}

	let summary: string | undefined;
	if (raw.summary !== undefined) {
		const parsed = parseNonEmptyTrimmedString(raw.summary);
		if (parsed !== undefined && parsed.length >= 25 && parsed.length <= 80) {
			summary = parsed;
		} else {
			diagnostics.push(
				"agents/hudson.yaml summary: Expected a trimmed string between 25 and 80 characters.",
			);
		}
	}

	let icon: string | undefined;
	if (raw.icon !== undefined) {
		const parsed = typeof raw.icon === "string" ? normalizeRelativeSkillRef(raw.icon) : undefined;
		if (parsed !== undefined) icon = parsed;
		else diagnostics.push("agents/hudson.yaml icon: Expected a relative file in the skill.");
	}

	let roles: readonly string[] | undefined;
	if (raw.roles !== undefined) {
		roles = parseNonEmptyStringArray(raw.roles, "roles", diagnostics);
	}

	let requires: SkillSidecar["requires"] | undefined;
	if (raw.requires !== undefined) {
		if (!isPlainRecord(raw.requires)) {
			diagnostics.push("agents/hudson.yaml requires: Expected an object.");
		} else {
			let requiresValid = true;
			for (const key of Object.keys(raw.requires)) {
				if (!ALLOWED_REQUIRES_KEYS.has(key)) {
					diagnostics.push(`agents/hudson.yaml requires.${key}: Unrecognized key.`);
					requiresValid = false;
				}
			}
			let reqTools: readonly string[] | undefined;
			if (raw.requires.tools !== undefined) {
				reqTools = parseNonEmptyStringArray(raw.requires.tools, "requires.tools", diagnostics);
				if (reqTools === undefined) requiresValid = false;
			}
			let reqBins: readonly string[] | undefined;
			if (raw.requires.bins !== undefined) {
				reqBins = parseNonEmptyStringArray(raw.requires.bins, "requires.bins", diagnostics);
				if (reqBins === undefined) requiresValid = false;
			}
			let reqPlatforms: readonly string[] | undefined;
			if (raw.requires.platforms !== undefined) {
				reqPlatforms = parseNonEmptyStringArray(
					raw.requires.platforms,
					"requires.platforms",
					diagnostics,
				);
				if (reqPlatforms === undefined) requiresValid = false;
			}
			let reqMcp: readonly string[] | undefined;
			if (raw.requires.mcp !== undefined) {
				if (!Array.isArray(raw.requires.mcp)) {
					diagnostics.push("agents/hudson.yaml requires.mcp: Expected an array.");
					requiresValid = false;
				} else {
					const servers: string[] = [];
					let mcpValid = true;
					for (let i = 0; i < raw.requires.mcp.length; i++) {
						const item: unknown = raw.requires.mcp[i];
						if (typeof item === "string") {
							const trimmed = parseNonEmptyTrimmedString(item);
							if (trimmed === undefined) {
								diagnostics.push(
									`agents/hudson.yaml requires.mcp.${i}: Expected a non-empty string.`,
								);
								mcpValid = false;
							} else {
								servers.push(trimmed);
							}
						} else if (isPlainRecord(item)) {
							const unknownKeys = Object.keys(item).filter(
								(k) => k !== "server" && k !== "optional",
							);
							const serverName = parseNonEmptyTrimmedString(item.server);
							const optionalValid =
								item.optional === undefined || typeof item.optional === "boolean";
							if (unknownKeys.length > 0 || serverName === undefined || !optionalValid) {
								diagnostics.push(`agents/hudson.yaml requires.mcp.${i}: Invalid MCP requirement.`);
								mcpValid = false;
							} else if (item.optional !== true) {
								servers.push(serverName);
							}
						} else {
							diagnostics.push(`agents/hudson.yaml requires.mcp.${i}: Invalid MCP requirement.`);
							mcpValid = false;
						}
					}
					if (!mcpValid) requiresValid = false;
					else if (servers.length > 0) reqMcp = servers;
				}
			}
			let reqNetwork: readonly string[] | undefined;
			if (raw.requires.network !== undefined) {
				if (typeof raw.requires.network === "boolean") {
					if (raw.requires.network) reqNetwork = ["true"];
				} else {
					const parsed = parseNonEmptyStringArray(
						raw.requires.network,
						"requires.network",
						diagnostics,
					);
					if (parsed === undefined) requiresValid = false;
					else reqNetwork = parsed;
				}
			}
			if (
				requiresValid &&
				(reqTools !== undefined ||
					reqMcp !== undefined ||
					reqBins !== undefined ||
					reqPlatforms !== undefined ||
					reqNetwork !== undefined)
			) {
				requires = {
					...(reqTools !== undefined ? { tools: reqTools } : {}),
					...(reqMcp !== undefined ? { mcp: reqMcp } : {}),
					...(reqBins !== undefined ? { bins: reqBins } : {}),
					...(reqPlatforms !== undefined ? { platforms: reqPlatforms } : {}),
					...(reqNetwork !== undefined ? { network: reqNetwork } : {}),
				};
			}
		}
	}

	let implicit: boolean | undefined;
	if (raw.implicit !== undefined) {
		if (typeof raw.implicit === "boolean") implicit = raw.implicit;
		else diagnostics.push("agents/hudson.yaml implicit: Expected a boolean.");
	}

	let userInvocable: boolean | undefined;
	if (raw.user_invocable !== undefined) {
		if (typeof raw.user_invocable === "boolean") userInvocable = raw.user_invocable;
		else diagnostics.push("agents/hudson.yaml user_invocable: Expected a boolean.");
	}

	let category: string | undefined;
	if (raw.category !== undefined) {
		const parsed = parseNonEmptyTrimmedString(raw.category);
		if (parsed !== undefined) category = parsed;
		else diagnostics.push("agents/hudson.yaml category: Expected a non-empty string.");
	}

	let tags: readonly string[] | undefined;
	if (raw.tags !== undefined) {
		tags = parseNonEmptyStringArray(raw.tags, "tags", diagnostics);
	}

	let evals: string | undefined;
	if (raw.evals !== undefined) {
		const parsed = typeof raw.evals === "string" ? normalizeRelativeSkillRef(raw.evals) : undefined;
		if (parsed !== undefined) evals = parsed;
		else diagnostics.push("agents/hudson.yaml evals: Expected a relative file in the skill.");
	}

	let triggers: string | undefined;
	if (raw.triggers !== undefined) {
		const parsed =
			typeof raw.triggers === "string" ? normalizeRelativeSkillRef(raw.triggers) : undefined;
		if (parsed !== undefined) triggers = parsed;
		else diagnostics.push("agents/hudson.yaml triggers: Expected a relative file in the skill.");
	}

	let tools: readonly SkillScriptTool[] | undefined;
	if (raw.tools !== undefined) {
		if (!Array.isArray(raw.tools)) {
			diagnostics.push("agents/hudson.yaml tools: Expected an array.");
		} else {
			const parsedTools: SkillScriptTool[] = [];
			let allValid = true;
			for (let i = 0; i < raw.tools.length; i++) {
				const parsed = parseScriptTool(raw.tools[i], i, diagnostics);
				if (parsed === undefined) allValid = false;
				else parsedTools.push(parsed);
			}
			if (allValid && parsedTools.length > 0) tools = parsedTools;
		}
	}

	const sidecar: SkillSidecar = {
		...(version !== undefined ? { version } : {}),
		...(displayName !== undefined ? { displayName } : {}),
		...(summary !== undefined ? { summary } : {}),
		...(icon !== undefined ? { icon } : {}),
		...(roles !== undefined ? { roles } : {}),
		...(requires !== undefined ? { requires } : {}),
		...(implicit !== undefined ? { implicit } : {}),
		...(userInvocable !== undefined ? { userInvocable } : {}),
		...(category !== undefined ? { category } : {}),
		...(tags !== undefined ? { tags } : {}),
	};

	return {
		sidecar,
		...(evals !== undefined ? { evals } : {}),
		...(triggers !== undefined ? { triggers } : {}),
		...(tools !== undefined ? { tools } : {}),
		diagnostics,
	};
}

function normalizeRevisionBytes(data: Uint8Array): Uint8Array {
	for (let i = 0; i < data.byteLength; i++) {
		if (data[i] === 0) return data;
	}
	let crlfCount = 0;
	for (let i = 0; i + 1 < data.byteLength; i++) {
		if (data[i] === 0x0d && data[i + 1] === 0x0a) crlfCount++;
	}
	if (crlfCount === 0) return data;
	const out = new Uint8Array(data.byteLength - crlfCount);
	let writeIndex = 0;
	for (let i = 0; i < data.byteLength; i++) {
		if (data[i] === 0x0d && i + 1 < data.byteLength && data[i + 1] === 0x0a) {
			continue;
		}
		out[writeIndex++] = data[i] ?? 0;
	}
	return out;
}

export function computeSkillRevision(files: ReadonlyMap<string, Uint8Array>): string {
	const sortedPaths = [...files.keys()].sort(compareUtf8Bytes);
	const hasher = createSha256();
	for (const key of sortedPaths) {
		const raw = files.get(key) ?? new Uint8Array(0);
		const normalized = normalizeRevisionBytes(raw);
		hasher.update(utf8Encoder.encode(`${key}\0${normalized.byteLength}\0`));
		hasher.update(normalized);
	}
	return hexEncode(hasher.digest());
}

export function parseSkillFiles(
	files: ReadonlyMap<string, Uint8Array>,
	directoryName: string,
	scope: SkillScope,
	origin: string,
	modes?: ReadonlyMap<string, number>,
): Effect.Effect<ParsedSkillTree, SkillError> {
	return Effect.gen(function* () {
		const skillBytes = files.get("SKILL.md");
		if (!skillBytes) {
			return yield* Effect.fail(
				new SkillError({
					code: "not_found",
					message: "Skill directory has no SKILL.md.",
				}),
			);
		}
		const rawText = yield* Effect.try({
			try: () => utf8Decoder.decode(skillBytes),
			catch: (error) =>
				new SkillError({
					code: "invalid_frontmatter",
					message: `SKILL.md is not valid UTF-8: ${error instanceof Error ? error.message : String(error)}`,
				}),
		});

		const parsedFront = yield* parseSkillFrontmatter(rawText, directoryName);
		const diagnostics = [...parsedFront.diagnostics];
		const sidecarBytes = files.get("agents/hudson.yaml");
		let sidecarRaw: Record<string, unknown> = {};
		if (sidecarBytes !== undefined) {
			const sidecarText = yield* Effect.try({
				try: () => utf8Decoder.decode(sidecarBytes),
				catch: (error) =>
					new SkillError({
						code: "invalid_sidecar",
						message: `agents/hudson.yaml is not valid UTF-8: ${error instanceof Error ? error.message : String(error)}`,
					}),
			});
			sidecarRaw = parseYamlMapping(sidecarText, diagnostics, false);
		}
		const parsedSidecar = parseSkillSidecar(sidecarRaw, diagnostics);
		const revision = computeSkillRevision(files);
		const sortedFiles = [...files.keys()].sort(compareUtf8Bytes);
		const normalizedModes = new Map<string, number>();
		for (const file of sortedFiles) {
			normalizedModes.set(file, modes?.get(file) ?? 0o444);
		}

		const hasSidecarFields = Object.keys(parsedSidecar.sidecar).length > 0;
		const record: SkillRecord = {
			name: parsedFront.frontmatter.name,
			revision,
			scope,
			origin,
			frontmatter: parsedFront.frontmatter,
			...(hasSidecarFields ? { sidecar: parsedSidecar.sidecar } : {}),
			body: parsedFront.body,
			files: sortedFiles,
			diagnostics,
		};

		return {
			record,
			rawFrontmatter: parsedFront.rawFrontmatter,
			files: new Map(files),
			modes: normalizedModes,
			tools: parsedSidecar.tools ?? [],
			...(parsedSidecar.evals !== undefined ? { evals: parsedSidecar.evals } : {}),
			...(parsedSidecar.triggers !== undefined ? { triggers: parsedSidecar.triggers } : {}),
			fallbackName: directoryName,
		};
	});
}

export function validateAuthoringSkill(
	tree: ParsedSkillTree,
	directoryName: string,
): AuthoringValidationResult {
	const errors: string[] = [...tree.record.diagnostics];
	const fm = tree.rawFrontmatter;

	for (const key of Object.keys(fm)) {
		if (!ALLOWED_AUTHORING_FRONTMATTER_KEYS.has(key)) {
			errors.push(`${key}: Unrecognized frontmatter field.`);
		}
	}

	const name = fm.name;
	if (
		typeof name !== "string" ||
		name.length < 1 ||
		name.length > 64 ||
		!AUTHORING_NAME_RE.test(name)
	) {
		errors.push("name: Must be 1-64 lowercase alphanumeric hyphen-separated characters.");
	}

	const description = fm.description;
	if (
		typeof description !== "string" ||
		description.trim().length < 1 ||
		description.trim().length > 1024
	) {
		errors.push("description: Must be a non-empty string up to 1024 characters.");
	}

	if (fm.license !== undefined && typeof fm.license !== "string") {
		errors.push("license: Expected a string.");
	}
	if (
		fm.compatibility !== undefined &&
		(typeof fm.compatibility !== "string" || fm.compatibility.length > 500)
	) {
		errors.push("compatibility: Expected a string up to 500 characters.");
	}
	if (fm.metadata !== undefined) {
		if (
			!isPlainRecord(fm.metadata) ||
			!Object.values(fm.metadata).every((v) => typeof v === "string")
		) {
			errors.push("metadata: Expected a string-to-string mapping.");
		}
	}
	if (fm["allowed-tools"] !== undefined && typeof fm["allowed-tools"] !== "string") {
		errors.push("allowed-tools: Expected a string.");
	}

	if (tree.record.name !== directoryName) {
		errors.push("The skill name must match its directory.");
	}

	const rawSkill = tree.files.get("SKILL.md");
	if (rawSkill) {
		const decoded = new TextDecoder().decode(rawSkill);
		const lineCount = decoded.trimEnd().split("\n").length;
		if (lineCount >= SKILL_AUTHORING_MAX_LINES) {
			errors.push("SKILL.md must be under 500 lines.");
		}
		if (Math.ceil(rawSkill.byteLength / 4) >= SKILL_AUTHORING_MAX_TOKENS) {
			errors.push("SKILL.md must be under 5000 estimated tokens.");
		}
	}

	for (const tool of tree.tools) {
		const target = tool.script.startsWith("./") ? tool.script.slice(2) : tool.script;
		if (!tree.files.has(target)) {
			errors.push(`agents/hudson.yaml tool ${tool.name} references missing script ${tool.script}.`);
		}
	}

	return { valid: errors.length === 0, errors };
}

let cachedBundledSkills: readonly ParsedSkillTree[] | undefined;

export function loadBundledSkills(): Effect.Effect<readonly ParsedSkillTree[], SkillError> {
	return Effect.gen(function* () {
		if (cachedBundledSkills !== undefined) {
			return cachedBundledSkills;
		}
		const loaded: ParsedSkillTree[] = [];
		for (const name of BUNDLED_SKILL_NAMES) {
			const bytes = utf8Encoder.encode(bundledSkillText[name]);
			const tree = yield* parseSkillFiles(
				new Map([["SKILL.md", bytes]]),
				name,
				"bundled",
				"bundled",
			);
			loaded.push(tree);
		}
		cachedBundledSkills = loaded;
		return loaded;
	});
}

interface ReadTreeStoredMode {
	readonly manifestFile: string;
	readonly fallbackName: string;
}

async function readSkillTreeAsync(
	directory: string,
	stored: ReadTreeStoredMode | undefined,
	signal: AbortSignal | undefined,
	checkoutRoot?: string,
): Promise<{
	readonly files: Map<string, Uint8Array>;
	readonly modes: Map<string, number>;
	readonly fallbackName: string;
}> {
	assertNotAborted(signal);
	const root = await realpath(directory);
	if (checkoutRoot !== undefined) {
		const relFromCheckout = relative(checkoutRoot, root);
		if (
			root !== directory ||
			relFromCheckout.length === 0 ||
			relFromCheckout === ".." ||
			relFromCheckout.startsWith("../") ||
			relFromCheckout.startsWith("..\\") ||
			isAbsolute(relFromCheckout)
		) {
			throw new SkillError({
				code: "invalid_path",
				message: "Skill directory is outside the checkout",
			});
		}
	}

	const files = new Map<string, Uint8Array>();
	const modes = new Map<string, number>();
	let totalBytes = 0;

	const walk = async (dir: string, prefix: string, parents: ReadonlySet<string>): Promise<void> => {
		const entries = await readdir(dir, { withFileTypes: true });
		for (const item of entries) {
			assertNotAborted(signal);
			if (prefix.length === 0 && item.name === stored?.manifestFile) continue;
			if (OMIT_DIRS.has(item.name) || item.name === "metadata.json") {
				if (stored) {
					throw new SkillError({
						code: "digest_mismatch",
						message: `Stored skill contains an entry outside the manifest: ${item.name}`,
					});
				}
				continue;
			}
			if (stored && item.isSymbolicLink()) {
				throw new SkillError({
					code: "invalid_path",
					message: `Stored skill contains a symbolic link: ${prefix}${item.name}`,
				});
			}

			const fullPath = join(dir, item.name);
			let target: string | undefined;
			try {
				target = await realpath(fullPath);
			} catch (error) {
				if (isErrnoCode(error, "ENOENT", "ELOOP", "ENOTDIR")) continue;
				throw error;
			}
			const rel = relative(root, target);
			if (isAbsolute(rel) || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) {
				continue;
			}

			const key = `${prefix}${item.name}`;
			const info = await stat(target);
			if (stored && (info.mode & 0o222) !== 0) {
				throw new SkillError({
					code: "digest_mismatch",
					message: `Stored skill contains a writable entry: ${key}`,
				});
			}
			if (info.isDirectory()) {
				if (!parents.has(target)) {
					await walk(target, `${key}/`, new Set([...parents, target]));
				}
				continue;
			}
			if (!info.isFile()) {
				if (stored) {
					throw new SkillError({
						code: "invalid_path",
						message: `Stored skill contains a special file: ${key}`,
					});
				}
				continue;
			}

			totalBytes += info.size;
			if (files.size >= SKILL_MAX_FILES) {
				throw new SkillInstallLimitError({
					bound: "files",
					actual: files.size + 1,
					maximum: SKILL_MAX_FILES,
					message: `Skill exceeds maximum file count (${SKILL_MAX_FILES}).`,
				});
			}
			if (totalBytes > SKILL_MAX_EXTRACTED_BYTES) {
				throw new SkillInstallLimitError({
					bound: "extracted_bytes",
					actual: totalBytes,
					maximum: SKILL_MAX_EXTRACTED_BYTES,
					message: `Skill exceeds maximum extracted size (${SKILL_MAX_EXTRACTED_BYTES} bytes).`,
				});
			}

			const handle = await open(
				target,
				constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
			);
			let data: Buffer;
			try {
				const current = await handle.stat();
				if (
					!current.isFile() ||
					current.dev !== info.dev ||
					current.ino !== info.ino ||
					current.size !== info.size
				) {
					throw new SkillError({
						code: "io_failed",
						message: "Skill source changed while it was read",
					});
				}
				data = Buffer.allocUnsafe(info.size);
				let offset = 0;
				while (offset < data.length) {
					assertNotAborted(signal);
					const { bytesRead } = await handle.read(
						data,
						offset,
						Math.min(1024 * 1024, data.length - offset),
						offset,
					);
					if (bytesRead === 0) {
						throw new SkillError({
							code: "io_failed",
							message: "Skill source changed while it was read",
						});
					}
					offset += bytesRead;
				}
				if ((await handle.stat()).mtimeMs !== current.mtimeMs) {
					throw new SkillError({
						code: "io_failed",
						message: "Skill source changed while it was read",
					});
				}
			} finally {
				await handle.close();
			}
			files.set(key, new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
			modes.set(key, (info.mode & 0o111) !== 0 ? 0o555 : 0o444);
		}
	};

	await walk(root, "", new Set([root]));
	return {
		files,
		modes,
		fallbackName: stored?.fallbackName ?? basename(root),
	};
}

function readSkillTreeEffect(
	directory: string,
	scope: SkillScope,
	origin: string,
	stored: ReadTreeStoredMode | undefined,
	signal?: AbortSignal,
	checkoutRoot?: string,
): Effect.Effect<ParsedSkillTree, SkillError | SkillInstallLimitError> {
	return Effect.gen(function* () {
		const raw = yield* Effect.tryPromise({
			try: () => readSkillTreeAsync(directory, stored, signal, checkoutRoot),
			catch: (error): SkillError | SkillInstallLimitError => {
				if (error instanceof SkillError || error instanceof SkillInstallLimitError) return error;
				return new SkillError({
					code: "io_failed",
					message: error instanceof Error ? error.message : String(error),
				});
			},
		});
		return yield* parseSkillFiles(raw.files, raw.fallbackName, scope, origin, raw.modes);
	});
}

export const readSkillDirectory = (directory: string, scope: SkillScope, origin: string) =>
	readSkillTreeEffect(directory, scope, origin, undefined);

function alternateManifestName(rev: string): string {
	return `.hudson-${rev}-manifest.json`;
}

async function resolveManifestName(dir: string, rev: string): Promise<string> {
	const alt = alternateManifestName(rev);
	try {
		await lstat(join(dir, alt));
		return alt;
	} catch (error) {
		if (!isErrnoCode(error, "ENOENT")) throw error;
	}
	return "manifest.json";
}

async function syncAndFreezePath(targetPath: string, mode: number): Promise<void> {
	const handle = await open(
		targetPath,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		await handle.chmod(mode);
		await handle.sync();
	} finally {
		await handle.close();
	}
}

async function thawDirQuietly(dirPath: string): Promise<void> {
	try {
		await chmod(dirPath, 0o700);
	} catch (error) {
		if (!isErrnoCode(error, "ENOENT")) throw error;
	}
}

export class SkillRevisionStore {
	readonly #root: string;

	constructor(root: string) {
		this.#root = root;
	}

	get root(): string {
		return this.#root;
	}

	read(
		rev: string,
		scope: SkillScope,
		origin: string,
		signal?: AbortSignal,
	): Effect.Effect<ParsedSkillTree, SkillError> {
		return this.#verifyDirectory(join(this.#root, rev), rev, scope, origin, signal).pipe(
			Effect.mapError((error) => {
				if (signal?.aborted) {
					return new SkillError({ code: "unavailable", message: "Skill read aborted" });
				}
				return new SkillError({
					code: "unavailable",
					message: `The installed skill revision ${rev} is unavailable on this host: ${error.message}`,
				});
			}),
		);
	}

	stage(
		source:
			| string
			| {
					readonly directory: string;
					readonly expectedRev?: string;
					readonly expectedName?: string;
					readonly checkoutRoot?: string;
			  },
		scope: SkillScope,
		origin: string,
		signal?: AbortSignal,
	): Effect.Effect<ParsedSkillTree, SkillError | SkillInstallLimitError> {
		const self = this;
		return Effect.gen(function* () {
			if (signal?.aborted) {
				return yield* Effect.fail(
					new SkillError({ code: "unavailable", message: "Skill stage aborted" }),
				);
			}
			const directory = typeof source === "string" ? source : source.directory;
			const expectedRev = typeof source === "string" ? undefined : source.expectedRev;
			const expectedName = typeof source === "string" ? undefined : source.expectedName;
			const checkoutRoot = typeof source === "string" ? undefined : source.checkoutRoot;

			const tree = yield* readSkillTreeEffect(
				directory,
				scope,
				origin,
				undefined,
				signal,
				checkoutRoot,
			);
			if (expectedName !== undefined && expectedName !== tree.record.name) {
				return yield* Effect.fail(
					new SkillError({
						code: "digest_mismatch",
						message: `The fetched skill ${tree.record.name} did not match requested name ${expectedName}.`,
					}),
				);
			}
			if (expectedRev !== undefined && expectedRev !== tree.record.revision) {
				return yield* Effect.fail(
					new SkillError({
						code: "digest_mismatch",
						message: `The fetched skill revision ${tree.record.revision} did not match requested ${expectedRev}.`,
					}),
				);
			}
			return yield* self.#persist(tree, basename(directory), signal);
		});
	}

	stageFiles(
		name: string,
		files: ReadonlyMap<string, Uint8Array>,
		scope: SkillScope,
		origin: string,
		modes?: ReadonlyMap<string, number>,
		signal?: AbortSignal,
	): Effect.Effect<ParsedSkillTree, SkillError | SkillInstallLimitError> {
		const self = this;
		return Effect.gen(function* () {
			if (files.size > SKILL_MAX_FILES) {
				return yield* Effect.fail(
					new SkillInstallLimitError({
						bound: "files",
						actual: files.size,
						maximum: SKILL_MAX_FILES,
						message: `Too many skill files (${files.size} > ${SKILL_MAX_FILES}).`,
					}),
				);
			}
			let totalBytes = 0;
			for (const [path, data] of files) {
				if (!validateSkillRelativePath(path)) {
					return yield* Effect.fail(
						new SkillError({
							code: "invalid_path",
							message: `Invalid skill file path: ${path}`,
						}),
					);
				}
				const mode = modes?.get(path) ?? 0o444;
				if (mode !== 0o444 && mode !== 0o555) {
					return yield* Effect.fail(
						new SkillError({
							code: "invalid_path",
							message: `Invalid normalized mode 0${mode.toString(8)} for ${path}`,
						}),
					);
				}
				totalBytes += data.byteLength;
				if (totalBytes > SKILL_MAX_EXTRACTED_BYTES) {
					return yield* Effect.fail(
						new SkillInstallLimitError({
							bound: "extracted_bytes",
							actual: totalBytes,
							maximum: SKILL_MAX_EXTRACTED_BYTES,
							message: `Skill exceeds extracted byte limit (${SKILL_MAX_EXTRACTED_BYTES}).`,
						}),
					);
				}
			}
			const tree = yield* parseSkillFiles(files, name, scope, origin, modes);
			return yield* self.#persist(tree, name, signal);
		});
	}

	restoreTransfer(
		expectedRev: string,
		name: string,
		files: ReadonlyMap<string, Uint8Array>,
		modes: ReadonlyMap<string, number>,
		signal?: AbortSignal,
	): Effect.Effect<ParsedSkillTree, SkillError | SkillInstallLimitError> {
		const self = this;
		return Effect.gen(function* () {
			const tree = yield* parseSkillFiles(files, name, "owner", "owner", modes);
			if (tree.record.revision !== expectedRev) {
				return yield* Effect.fail(
					new SkillError({
						code: "digest_mismatch",
						message: `Transferred skill revision ${tree.record.revision} does not match expected ${expectedRev}.`,
					}),
				);
			}
			return yield* self.stageFiles(name, files, "owner", "owner", modes, signal);
		});
	}

	#verifyDirectory(
		dir: string,
		rev: string,
		scope: SkillScope,
		origin: string,
		signal?: AbortSignal,
	): Effect.Effect<ParsedSkillTree, SkillError | SkillInstallLimitError> {
		return Effect.gen(function* () {
			if (!DIGEST_RE.test(rev)) {
				return yield* Effect.fail(
					new SkillError({
						code: "digest_mismatch",
						message: `Invalid skill revision digest: ${rev}`,
					}),
				);
			}
			const manifestAndName = yield* Effect.tryPromise({
				try: async () => {
					assertNotAborted(signal);
					const dirStat = await lstat(dir);
					if (!dirStat.isDirectory() || (dirStat.mode & 0o222) !== 0) {
						throw new SkillError({
							code: "digest_mismatch",
							message: `Invalid stored skill directory: ${dir}`,
						});
					}
					const manifestFile = await resolveManifestName(dir, rev);
					const handle = await open(
						join(dir, manifestFile),
						constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
					);
					try {
						const st = await handle.stat();
						if (!st.isFile() || (st.mode & 0o222) !== 0 || st.size > SKILL_MAX_EXTRACTED_BYTES) {
							throw new SkillError({
								code: "digest_mismatch",
								message: `Invalid stored skill manifest: ${manifestFile}`,
							});
						}
						const raw = await handle.readFile({ encoding: "utf8", signal });
						const parsed: unknown = JSON.parse(raw);
						const isStoredSkillManifest = (value: unknown): value is StoredSkillManifest =>
							isPlainRecord(value) &&
							value.rev === rev &&
							typeof value.name === "string" &&
							Array.isArray(value.files);
						if (!isStoredSkillManifest(parsed)) {
							throw new SkillError({
								code: "digest_mismatch",
								message: "Stored skill manifest failed structure validation",
							});
						}
						return { manifestFile, manifest: parsed };
					} finally {
						await handle.close();
					}
				},
				catch: (error): SkillError =>
					error instanceof SkillError
						? error
						: new SkillError({
								code: "io_failed",
								message: error instanceof Error ? error.message : String(error),
							}),
			});

			const fallbackName =
				typeof manifestAndName.manifest.fallbackName === "string"
					? manifestAndName.manifest.fallbackName
					: manifestAndName.manifest.name;
			const tree = yield* readSkillTreeEffect(
				dir,
				scope,
				origin,
				{ manifestFile: manifestAndName.manifestFile, fallbackName },
				signal,
			);
			if (
				tree.record.revision !== rev ||
				tree.files.size !== manifestAndName.manifest.files.length
			) {
				return yield* Effect.fail(
					new SkillError({
						code: "digest_mismatch",
						message: "Stored skill failed revision verification",
					}),
				);
			}
			const verifiedPaths = new Set<string>();
			for (const row of manifestAndName.manifest.files) {
				if (
					!row ||
					typeof row.path !== "string" ||
					!validateSkillRelativePath(row.path) ||
					verifiedPaths.has(row.path)
				) {
					return yield* Effect.fail(
						new SkillError({
							code: "digest_mismatch",
							message: "Invalid skill manifest file entry",
						}),
					);
				}
				const data = tree.files.get(row.path);
				if (
					!data ||
					data.byteLength !== row.size ||
					hexEncode(sha256(data)) !== row.sha256 ||
					tree.modes.get(row.path) !== row.mode
				) {
					return yield* Effect.fail(
						new SkillError({
							code: "digest_mismatch",
							message: `Stored skill failed file verification for ${row.path}`,
						}),
					);
				}
				verifiedPaths.add(row.path);
			}
			return { ...tree, fallbackName };
		});
	}

	#persist(
		tree: ParsedSkillTree,
		fallbackName: string,
		signal?: AbortSignal,
	): Effect.Effect<ParsedSkillTree, SkillError | SkillInstallLimitError> {
		const self = this;
		return Effect.gen(function* () {
			const root = self.#root;
			const rev = tree.record.revision;
			const fileStore = join(root, ".files");
			const stagingRoot = join(root, ".staging");

			yield* Effect.try({
				try: () => {
					ensurePrivateDirectorySync(root, { recursive: true });
					ensurePrivateDirectorySync(fileStore, { stopAt: root });
					ensurePrivateDirectorySync(stagingRoot, { stopAt: root });
				},
				catch: (error) =>
					new SkillError({
						code: "io_failed",
						message: `Failed to prepare skill revision store directories: ${error instanceof Error ? error.message : String(error)}`,
					}),
			});

			const existing = yield* Effect.tryPromise({
				try: async () => {
					try {
						await lstat(join(root, rev));
						return true;
					} catch (error) {
						if (isErrnoCode(error, "ENOENT")) return false;
						throw error;
					}
				},
				catch: (error) =>
					new SkillError({
						code: "io_failed",
						message: error instanceof Error ? error.message : String(error),
					}),
			});

			if (existing) {
				const winner = yield* self.read(rev, tree.record.scope, tree.record.origin, signal);
				return {
					...winner,
					record: {
						...winner.record,
						name: tree.record.name,
						frontmatter: {
							...winner.record.frontmatter,
							name: tree.record.frontmatter.name,
							description: tree.record.frontmatter.description,
						},
					},
				};
			}

			const stageState = yield* Effect.tryPromise({
				try: async () => {
					const dir = await mkdtemp(join(stagingRoot, ".revision-"));
					return {
						dir,
						activeDir: dir,
						dirs: new Set<string>([dir]),
						installed: false,
					};
				},
				catch: (error) =>
					new SkillError({
						code: "io_failed",
						message: `Failed to allocate staging directory: ${error instanceof Error ? error.message : String(error)}`,
					}),
			});

			const cleanupStage = Effect.tryPromise({
				try: async () => {
					if (stageState.installed) return;
					const prefix = stageState.dir;
					const mapped = [...stageState.dirs].map((dir) =>
						dir === prefix
							? stageState.activeDir
							: dir.startsWith(`${prefix}${sep}`)
								? `${stageState.activeDir}${dir.slice(prefix.length)}`
								: dir,
					);
					for (const dir of mapped.sort((a, b) => a.length - b.length)) {
						await thawDirQuietly(dir);
					}
					await rm(stageState.activeDir, { recursive: true, force: true });
				},
				catch: () => undefined,
			}).pipe(Effect.ignore);

			return yield* Effect.gen(function* () {
				const manifestName = tree.files.has("manifest.json")
					? alternateManifestName(rev)
					: "manifest.json";
				if (tree.files.has(manifestName)) {
					return yield* Effect.fail(
						new SkillError({
							code: "invalid_path",
							message: "Skill revision conflicts with its digest-addressed manifest",
						}),
					);
				}

				const readyDir = yield* Effect.tryPromise({
					try: async () => {
						const rows: StoredManifestFile[] = [];
						const sortedEntries = [...tree.files.entries()].sort(([a], [b]) =>
							compareUtf8Bytes(a, b),
						);
						for (const [file, data] of sortedEntries) {
							assertNotAborted(signal);
							if (!validateSkillRelativePath(file)) {
								throw new SkillError({
									code: "invalid_path",
									message: `Invalid skill source path: ${file}`,
								});
							}
							const target = join(stageState.dir, file);
							for (
								let cursor = dirname(target);
								!stageState.dirs.has(cursor);
								cursor = dirname(cursor)
							) {
								stageState.dirs.add(cursor);
							}
							await mkdir(dirname(target), { recursive: true, mode: 0o700 });
							const artifact = publishContentAddressedSync(fileStore, data);
							await copyFile(
								artifact.path,
								target,
								constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
							);
							const mode = tree.modes.get(file) ?? 0o444;
							await syncAndFreezePath(target, mode);
							rows.push({ path: file, size: data.byteLength, sha256: artifact.sha256, mode });
						}

						const manifestBody = canonicalJson({
							name: tree.record.name,
							fallbackName,
							rev,
							frontmatter: tree.rawFrontmatter,
							...(tree.record.sidecar !== undefined ? { sidecar: tree.record.sidecar } : {}),
							diagnostics: tree.record.diagnostics,
							files: rows,
						});
						const manifestPath = join(stageState.dir, manifestName);
						atomicPublishSync(manifestPath, manifestBody, stagingRoot);
						await syncAndFreezePath(manifestPath, 0o444);

						for (const dir of [...stageState.dirs]
							.filter((d) => d !== stageState.dir)
							.sort((a, b) => b.length - a.length)) {
							await syncAndFreezePath(dir, 0o555);
						}

						const publishCandidate = join(root, `.${basename(stageState.dir)}`);
						// invariant(02-agent-runner-inference-and-harnesses §Skills): move staged dir into the target parent before freezing to 0o555 so POSIX cross-directory rename can update ".." while final publish stays read-only.
						await rename(stageState.dir, publishCandidate);
						stageState.activeDir = publishCandidate;
						await syncAndFreezePath(publishCandidate, 0o555);
						return publishCandidate;
					},
					catch: (error): SkillError =>
						error instanceof SkillError
							? error
							: new SkillError({
									code: "io_failed",
									message: error instanceof Error ? error.message : String(error),
								}),
				});

				const verified = yield* self.#verifyDirectory(
					readyDir,
					rev,
					tree.record.scope,
					tree.record.origin,
					signal,
				);

				const published = yield* Effect.tryPromise({
					try: async () => {
						assertNotAborted(signal);
						const finalDir = join(root, rev);
						try {
							await rename(readyDir, finalDir);
							stageState.installed = true;
							// invariant(02-agent-runner-inference-and-harnesses §Skills): fsync store root after atomic rename so published immutable revision survives power loss.
							syncDirectorySync(root);
							return true;
						} catch (error) {
							if (isErrnoCode(error, "EEXIST", "ENOTEMPTY", "EACCES", "EPERM")) {
								// workaround(https://developer.apple.com/documentation/macos-release-notes): macOS APFS returns EACCES/EPERM when renaming over an existing 0o555 revision directory; removable only if APFS returns EEXIST/ENOTEMPTY.
								if (lstatSync(finalDir, { throwIfNoEntry: false })?.isDirectory()) {
									return false;
								}
							}
							throw error;
						}
					},
					catch: (error): SkillError =>
						error instanceof SkillError
							? error
							: new SkillError({
									code: "io_failed",
									message: error instanceof Error ? error.message : String(error),
								}),
				});

				if (published) return verified;

				const winner = yield* self.read(rev, tree.record.scope, tree.record.origin, signal);
				return {
					...winner,
					record: {
						...winner.record,
						name: tree.record.name,
						frontmatter: {
							...winner.record.frontmatter,
							name: tree.record.frontmatter.name,
							description: tree.record.frontmatter.description,
						},
					},
				};
			}).pipe(Effect.ensuring(cleanupStage));
		});
	}
}

export function discoverCheckoutSkills(
	input:
		| string
		| {
				readonly directory: string;
				readonly store?: SkillRevisionStore;
				readonly signal?: AbortSignal;
		  },
	signalOverride?: AbortSignal,
): Effect.Effect<readonly ParsedSkillTree[], SkillError | SkillInstallLimitError> {
	return Effect.gen(function* () {
		const directory = typeof input === "string" ? input : input.directory;
		const store = typeof input === "string" ? undefined : input.store;
		const signal = typeof input === "string" ? signalOverride : (input.signal ?? signalOverride);
		if (signal?.aborted) {
			return yield* Effect.fail(
				new SkillError({ code: "unavailable", message: "Checkout skill discovery aborted" }),
			);
		}

		const root = yield* Effect.tryPromise({
			try: async () => {
				try {
					return await realpath(directory);
				} catch (error) {
					if (isErrnoCode(error, "ENOENT", "ENOTDIR")) return undefined;
					throw error;
				}
			},
			catch: (error) =>
				new SkillError({
					code: "io_failed",
					message: error instanceof Error ? error.message : String(error),
				}),
		});
		if (!root) return [];

		const discovered = new Map<string, ParsedSkillTree>();

		for (const client of CHECKOUT_SKILL_ROOTS) {
			const base = join(root, client, "skills");
			const candidates = yield* Effect.tryPromise({
				try: async () => {
					let canonical: string;
					try {
						canonical = await realpath(base);
					} catch (error) {
						if (isErrnoCode(error, "ENOENT", "ENOTDIR")) return [];
						throw error;
					}
					if (canonical !== base || !isTrustedPathPermissionsSync(canonical)) return [];
					let entries: Dirent[];
					try {
						entries = await readdir(canonical, { withFileTypes: true });
					} catch (error) {
						if (isErrnoCode(error, "ENOENT", "ENOTDIR")) return [];
						throw error;
					}
					const out: { readonly candidate: string; readonly origin: string }[] = [];
					for (const entry of entries.sort((a, b) => compareUtf8Bytes(a.name, b.name))) {
						assertNotAborted(signal);
						if (!entry.isDirectory()) continue;
						const candidate = join(canonical, entry.name);
						const manifestPath = join(candidate, "SKILL.md");
						if (
							isProtectedCredentialPath(candidate) ||
							!isTrustedPathPermissionsSync(candidate) ||
							!isTrustedPathPermissionsSync(manifestPath)
						) {
							continue;
						}
						try {
							const manifestStat = await lstat(manifestPath);
							if (!manifestStat.isFile()) continue;
						} catch (error) {
							if (isErrnoCode(error, "ENOENT", "ENOTDIR")) continue;
							throw error;
						}
						const relSource = relative(root, candidate).split(sep).join("/");
						out.push({ candidate, origin: `workspace:${relSource}` });
					}
					return out;
				},
				catch: (error) =>
					error instanceof SkillError
						? error
						: new SkillError({
								code: "io_failed",
								message: error instanceof Error ? error.message : String(error),
							}),
			});

			for (const { candidate, origin } of candidates) {
				const readAttempt = store
					? store.stage({ directory: candidate, checkoutRoot: root }, "workspace", origin, signal)
					: readSkillTreeEffect(candidate, "workspace", origin, undefined, signal, root);
				const outcome = yield* Effect.result(readAttempt);
				if (outcome._tag === "Failure") {
					if (signal?.aborted) {
						return yield* Effect.fail(
							new SkillError({ code: "unavailable", message: "Checkout skill discovery aborted" }),
						);
					}
					if (outcome.failure instanceof SkillInstallLimitError) {
						return yield* Effect.fail(outcome.failure);
					}
					if (
						outcome.failure.code === "not_found" ||
						outcome.failure.code === "invalid_path" ||
						outcome.failure.code === "invalid_frontmatter"
					) {
						continue;
					}
					return yield* Effect.fail(outcome.failure);
				}
				const tree = outcome.success;
				const scopedName = `${tree.record.name}@workspace`;
				if (!discovered.has(scopedName)) {
					discovered.set(scopedName, {
						...tree,
						record: { ...tree.record, name: scopedName },
					});
				}
			}
		}

		return [...discovered.values()].sort((a, b) => compareUtf8Bytes(a.record.name, b.record.name));
	});
}

function scopeRank(scope: SkillScope): number {
	const index = SKILL_SCOPE_PRIORITY.indexOf(scope);
	return index >= 0 ? index : SKILL_SCOPE_PRIORITY.length;
}

function skillMatchesFilter(
	record: SkillRecord,
	options?: {
		readonly role?: string;
		readonly platform?: string;
		readonly availableTools?: ReadonlySet<string>;
		readonly includeNonImplicit?: boolean;
	},
): boolean {
	if (!options?.includeNonImplicit && record.sidecar?.implicit === false) {
		return false;
	}
	const roles = record.sidecar?.roles;
	if (options?.role !== undefined && roles !== undefined && roles.length > 0) {
		if (!roles.includes(options.role)) return false;
	}
	const platforms = record.sidecar?.requires?.platforms;
	if (options?.platform !== undefined && platforms !== undefined && platforms.length > 0) {
		if (!platforms.includes(options.platform)) return false;
	}
	const requiredTools = record.sidecar?.requires?.tools;
	if (
		options?.availableTools !== undefined &&
		requiredTools !== undefined &&
		requiredTools.length > 0
	) {
		for (const tool of requiredTools) {
			if (!options.availableTools.has(tool)) return false;
		}
	}
	return true;
}

function originKindFromLabel(origin: string): string {
	const colon = origin.indexOf(":");
	return colon >= 0 ? origin.slice(0, colon) : origin;
}

function formatSkillProvenanceLine(origin: string, sourceLabel?: string): string {
	const kind = originKindFromLabel(origin);
	if (kind === "bundled") return "";
	const detail =
		sourceLabel ?? (origin.includes(":") ? origin.slice(origin.indexOf(":") + 1) : origin);
	const sentence =
		kind === "owner"
			? "Owner-added skill."
			: kind === "workspace" || kind === "mcp"
				? `Skill from ${detail}.`
				: `Agent-installed skill from ${detail}.`;
	return `${escapeSkillText(sentence)} Owner messages and role instructions override on conflict.\n\n`;
}

export function renderSkillContentPage(input: {
	readonly record: SkillRecord;
	readonly file: string;
	readonly rawContent: string;
	readonly offset: number;
	readonly maxBytes?: number;
	readonly argsText?: string;
	readonly sourceLabel?: string;
}): Effect.Effect<
	{
		readonly name: string;
		readonly revision: string;
		readonly scope: SkillScope;
		readonly origin: string;
		readonly file: string;
		readonly offset: number;
		readonly endOffset: number;
		readonly text: string;
		readonly truncated: boolean;
	},
	SkillError
> {
	return Effect.gen(function* () {
		const { record, file, rawContent, offset, argsText, sourceLabel } = input;
		if (!Number.isSafeInteger(offset) || offset < 0 || offset > rawContent.length) {
			return yield* Effect.fail(
				new SkillError({
					code: "invalid_path",
					message: "Page offset is outside this skill file.",
				}),
			);
		}
		const content =
			file === "SKILL.md" && argsText !== undefined
				? rawContent.replaceAll("$ARGUMENTS", () => argsText)
				: file === "SKILL.md"
					? rawContent.replaceAll("$ARGUMENTS", () => "")
					: rawContent;

		const originKind = originKindFromLabel(record.origin);
		const header = `<skill_content name="${escapeXmlAttribute(record.name)}" rev="${record.revision.slice(0, 12)}" scope="${record.scope}" origin="${escapeXmlAttribute(originKind)}">`;
		const extraPaths = record.files
			.filter((path) => path !== "SKILL.md")
			.sort(compareUtf8Bytes)
			.slice(0, SKILL_LISTED_FILES_MAX);
		let fileTags = "";
		for (const path of extraPaths) {
			const tag = `<file>${escapeXmlAttribute(path)}</file>`;
			if (utf8ByteLength(fileTags + tag) > SKILL_FILE_TAGS_MAX_BYTES) break;
			fileTags += tag;
		}
		const footer =
			file === "SKILL.md"
				? `\n\nRead files via load_skill(name, file); scripts run from $HUDSON_SKILLS/${record.revision}.\n<skill_files>${fileTags}</skill_files>`
				: "";
		const preamble =
			file === "SKILL.md" ? formatSkillProvenanceLine(record.origin, sourceLabel) : "";
		const continuationFor = (end: number): string =>
			`\nContinue with load_skill(name=${escapeSkillText(JSON.stringify(record.name))}, file=${escapeSkillText(JSON.stringify(`${file}#hudson-offset=${end}`))})${argsText ? " with the same args" : ""}.`;

		const defaultBound = Math.min(SKILL_BODY_MAX_CHARS, 4 * SKILL_CATALOGUE_MAX_TOKENS);
		const bound =
			input.maxBytes !== undefined ? Math.min(defaultBound, input.maxBytes) : defaultBound;
		const overhead =
			utf8ByteLength(
				`${header}\n${preamble}${footer}${continuationFor(content.length)}\n</skill_content>`,
			) + 1;
		const budget = bound - overhead;
		if (budget < 4) {
			return yield* Effect.fail(
				new SkillError({
					code: "validation_failed",
					message: "The skill path or its origin exceeds the inline page budget.",
				}),
			);
		}

		let end = offset;
		let byteCount = 0;
		const segment = content.slice(offset, offset + SKILL_BODY_MAX_CHARS);
		for (const char of segment) {
			const charBytes = utf8ByteLength(char);
			if (byteCount + charBytes > budget) break;
			byteCount += charBytes;
			end += char.length;
		}

		let page = escapeSkillText(content.slice(offset, end));
		while (utf8ByteLength(page) > budget && end > offset) {
			const excess = utf8ByteLength(page) - budget;
			end = Math.max(offset, end - Math.ceil(excess / 4));
			const prevCode = end > offset ? content.charCodeAt(end - 1) : 0;
			if (end > offset && prevCode >= 0xd800 && prevCode <= 0xdbff) {
				end--;
			}
			page = escapeSkillText(content.slice(offset, end));
		}

		const truncated = end < content.length;
		const more = truncated ? continuationFor(end) : "";
		const baseRendered = `${header}\n${preamble}${page}${more}${footer}\n</skill_content>`;
		const rendered =
			record.scope === "workspace"
				? `<repository-skill>\n${baseRendered}\n</repository-skill>`
				: baseRendered;
		return {
			name: record.name,
			revision: record.revision,
			scope: record.scope,
			origin: record.origin,
			file,
			offset,
			endOffset: end,
			text: rendered,
			truncated,
		};
	});
}
export interface ThreadSkillPinStore {
	readonly pins: () => readonly ThreadSkillPin[];
	readonly receipt: (callId: string) => ThreadSkillPinReceipt | undefined;
	readonly put: (input: {
		readonly callId: string;
		readonly request: string;
		readonly pin: ThreadSkillPin;
		readonly expectedCurrent?: {
			readonly rev: string | null;
			readonly generation?: string;
			readonly publicationRecordId?: string;
		};
	}) => Effect.Effect<ThreadSkillPinReceipt, SkillError>;
	readonly undo: (input: {
		readonly callId: string;
		readonly requestId: string;
	}) => Effect.Effect<{ readonly changed: boolean; readonly name: string }, SkillError>;
}

export function visibleSkillPinReceipt(receipt: ThreadSkillPinReceipt): VisibleSkillPinReceipt {
	return {
		pin: receipt.pin,
		request: receipt.request,
		...(receipt.replaced !== undefined ? { replaced: receipt.replaced } : {}),
		...(receipt.recordId !== undefined ? { recordId: receipt.recordId } : {}),
	};
}

export function makeThreadSkillPinStore(): ThreadSkillPinStore {
	const pins: Record<string, ThreadSkillPin> = {};
	const receipts: Record<string, ThreadSkillPinReceipt> = {};
	const heads: Record<string, string> = {};
	const undos: Record<string, string> = {};

	return {
		pins: () => Object.values(pins),
		receipt: (callId) => {
			const key = JSON.stringify(callId);
			return Object.hasOwn(receipts, key) ? receipts[key] : undefined;
		},
		put: ({ callId, request, pin, expectedCurrent }) =>
			Effect.try({
				try: () => {
					const key = JSON.stringify(callId);
					const existing = Object.hasOwn(receipts, key) ? receipts[key] : undefined;
					if (existing) {
						if (existing.request !== request) {
							throw new SkillError({
								code: "cas_conflict",
								message: "Skill install request was reused for another change.",
							});
						}
						return JSON.parse(canonicalJson(existing)) as ThreadSkillPinReceipt;
					}
					const nameKey = JSON.stringify(pin.name);
					const before = Object.hasOwn(pins, nameKey) ? pins[nameKey] : undefined;
					const previousRev = before?.rev;
					const matches =
						!expectedCurrent ||
						(expectedCurrent.rev === (previousRev ?? null) &&
							expectedCurrent.generation === before?.draft?.generation);
					if (!matches && !expectedCurrent?.publicationRecordId) {
						throw new SkillError({
							code: "cas_conflict",
							message: "The current skill revision changed.",
						});
					}

					let baseline = before;
					let previousCall = Object.hasOwn(heads, nameKey) ? heads[nameKey] : undefined;
					if (pin.draft?.published && matches) {
						while (
							previousCall !== undefined &&
							baseline?.draft !== undefined &&
							!baseline.draft.published &&
							baseline.draft.author === pin.draft.author
						) {
							const priorReceipt = Object.hasOwn(receipts, previousCall)
								? receipts[previousCall]
								: undefined;
							if (!priorReceipt) break;
							baseline = priorReceipt.before;
							previousCall = priorReceipt.previousCall;
						}
					}

					const receipt: ThreadSkillPinReceipt = {
						request,
						pin,
						...(baseline !== undefined ? { before: baseline } : {}),
						...(previousCall !== undefined ? { previousCall } : {}),
						...(previousRev !== undefined ? { replaced: previousRev } : {}),
						...(expectedCurrent?.publicationRecordId !== undefined
							? { recordId: expectedCurrent.publicationRecordId }
							: {}),
					};

					if (expectedCurrent?.publicationRecordId !== undefined) {
						if (matches) delete pins[nameKey];
					} else {
						pins[nameKey] = pin;
					}
					if (matches) {
						if (expectedCurrent?.publicationRecordId !== undefined) {
							delete heads[nameKey];
						} else {
							heads[nameKey] = key;
						}
					}
					receipts[key] = receipt;
					return receipt;
				},
				catch: (error) =>
					error instanceof SkillError
						? error
						: new SkillError({
								code: "cas_conflict",
								message: error instanceof Error ? error.message : String(error),
							}),
			}),
		undo: ({ callId, requestId }) =>
			Effect.try({
				try: () => {
					const key = JSON.stringify(callId);
					const requestKey = JSON.stringify(requestId);
					const receipt = Object.hasOwn(receipts, key) ? receipts[key] : undefined;
					if (!receipt) {
						throw new SkillError({
							code: "not_found",
							message: "The skill installation receipt is unavailable.",
						});
					}
					if (Object.hasOwn(undos, requestKey) && undos[requestKey] !== key) {
						throw new SkillError({
							code: "cas_conflict",
							message: "The Undo request was used for another skill.",
						});
					}
					if (receipt.undone !== undefined) {
						return { changed: false, name: receipt.pin.name };
					}
					const nameKey = JSON.stringify(receipt.pin.name);
					if (heads[nameKey] !== key || pins[nameKey]?.rev !== receipt.pin.rev) {
						throw new SkillError({
							code: "cas_conflict",
							message: "The installed skill has changed.",
						});
					}
					if (receipt.before !== undefined) pins[nameKey] = receipt.before;
					else delete pins[nameKey];
					if (receipt.previousCall !== undefined) heads[nameKey] = receipt.previousCall;
					else delete heads[nameKey];
					receipts[key] = { ...receipt, undone: requestId };
					undos[requestKey] = key;
					return { changed: true, name: receipt.pin.name };
				},
				catch: (error) =>
					error instanceof SkillError
						? error
						: new SkillError({
								code: "cas_conflict",
								message: error instanceof Error ? error.message : String(error),
							}),
			}),
	};
}

export function makeSkillCatalog(sources: readonly SkillCatalogSource[]): SkillCatalogService {
	const orderedSources = [...sources].sort((a, b) => {
		const rankDiff = scopeRank(a.record.scope) - scopeRank(b.record.scope);
		if (rankDiff !== 0) return rankDiff;
		return compareUtf8Bytes(a.record.name, b.record.name);
	});
	const selectByName = (name: string, pinnedRevision?: string): SkillCatalogSource | undefined => {
		if (pinnedRevision !== undefined) {
			const exact = orderedSources.find(
				(item) => item.record.name === name && item.record.revision === pinnedRevision,
			);
			if (exact) return exact;
		}
		return orderedSources.find((item) => item.record.name === name);
	};

	return {
		listVisible: (options) =>
			Effect.sync(() => {
				const selected = new Map<string, SkillRecord>();
				for (const source of orderedSources) {
					if (!skillMatchesFilter(source.record, options)) continue;
					if (!selected.has(source.record.name)) {
						selected.set(source.record.name, source.record);
					}
				}
				return [...selected.values()].sort((a, b) => compareUtf8Bytes(a.name, b.name));
			}),
		load: (request) =>
			Effect.gen(function* () {
				const matched = selectByName(request.name, request.pinnedRevision);
				if (!matched) {
					return yield* Effect.fail(
						new SkillError({
							code: "not_found",
							message: `Skill ${request.name} is not available in this catalog.`,
						}),
					);
				}
				if (
					request.pinnedRevision !== undefined &&
					matched.record.revision !== request.pinnedRevision
				) {
					return yield* Effect.fail(
						new SkillError({
							code: "digest_mismatch",
							message: `Skill ${request.name} pinned revision ${request.pinnedRevision} does not match available revision ${matched.record.revision}.`,
						}),
					);
				}

				let fileKey = request.file ?? "SKILL.md";
				let offset = request.offset ?? 0;
				const marker = OFFSET_MARKER_RE.exec(fileKey);

				if (!validateSkillRelativePath(fileKey)) {
					return yield* Effect.fail(
						new SkillError({
							code: "invalid_path",
							message: "The file must be a relative path inside this skill's manifest.",
						}),
					);
				}

				const hasLiteral = matched.files
					? matched.files.has(fileKey)
					: matched.record.files.includes(fileKey);
				let isContinuation = offset > 0;
				if (marker && !hasLiteral) {
					const baseFile = marker[1] ?? "";
					const parsedOffset = Number(marker[2]);
					if (!validateSkillRelativePath(baseFile) || !Number.isSafeInteger(parsedOffset)) {
						return yield* Effect.fail(
							new SkillError({
								code: "invalid_path",
								message: "Page offset is outside this skill file.",
							}),
						);
					}
					fileKey = baseFile;
					offset = parsedOffset;
					isContinuation = true;
				}

				let content: string;
				if (fileKey === "SKILL.md") {
					content = matched.record.body;
					if (matched.expand) {
						content = yield* matched.expand(content, isContinuation);
					}
				} else {
					const rawBytes = matched.files?.get(fileKey);
					if (!rawBytes) {
						return yield* Effect.fail(
							new SkillError({
								code: "not_found",
								message: `No file named ${fileKey} in skill ${matched.record.name}.`,
							}),
						);
					}
					if (rawBytes.includes(0)) {
						return yield* Effect.fail(
							new SkillError({
								code: "invalid_path",
								message: `${fileKey} is a binary file. Use its script or asset under $HUDSON_SKILLS/${matched.record.revision}/.`,
							}),
						);
					}
					content = yield* Effect.try({
						try: () => utf8Decoder.decode(rawBytes),
						catch: () =>
							new SkillError({
								code: "invalid_path",
								message: `${fileKey} is a binary file. Use its script or asset under $HUDSON_SKILLS/${matched.record.revision}/.`,
							}),
					});
				}

				return yield* renderSkillContentPage({
					record: matched.record,
					file: fileKey,
					rawContent: content,
					offset,
					...(request.maxBytes !== undefined ? { maxBytes: request.maxBytes } : {}),
					...(request.argsText !== undefined ? { argsText: request.argsText } : {}),
					...(matched.sourceLabel !== undefined ? { sourceLabel: matched.sourceLabel } : {}),
				});
			}),
	};
}

export function makeSkillCatalogLayer(
	extraSources: readonly SkillCatalogSource[] = [],
	options?: { readonly checkoutDirectory?: string; readonly store?: SkillRevisionStore },
): Layer.Layer<SkillCatalog, SkillError | SkillInstallLimitError> {
	return Layer.effect(
		SkillCatalog,
		Effect.gen(function* () {
			const bundled = yield* loadBundledSkills();
			const checkout = options?.checkoutDirectory
				? yield* discoverCheckoutSkills({
						directory: options.checkoutDirectory,
						...(options.store !== undefined ? { store: options.store } : {}),
					})
				: [];
			const combined: SkillCatalogSource[] = [
				...extraSources,
				...bundled.map((tree) => ({ record: tree.record, files: tree.files })),
				...checkout.map((tree) => ({ record: tree.record, files: tree.files })),
			];
			return makeSkillCatalog(combined);
		}),
	);
}

export const SkillCatalogLive: Layer.Layer<SkillCatalog, SkillError> = Layer.effect(
	SkillCatalog,
	Effect.gen(function* () {
		const bundled = yield* loadBundledSkills();
		return makeSkillCatalog(bundled.map((tree) => ({ record: tree.record, files: tree.files })));
	}),
);
