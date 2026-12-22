import { utf8ByteLength } from "@hudson/protocol/codec";
import { compareUtf8Bytes } from "@hudson/shared/discovery";
import skillsPreamble from "../prompt/skills.md" with { type: "text" };
import {
	BUILTIN_NAMESPACE_PRIORITY,
	CAPABILITY_CATALOGUE_MAX_BYTES,
	PromptError,
	SKILL_CATALOGUE_FULL_LIST_THRESHOLD,
	SKILL_CATALOGUE_MAX_TOKENS,
	SKILL_CATALOGUE_WINDOW_FRACTION,
	type SkillRecord,
} from "./types.ts";

const BYTES_PER_ESTIMATED_TOKEN = 4;
const TOKEN_CALIBRATION_MIN = 1;
const TOKEN_CALIBRATION_MAX = 2.5;
const CAPABILITY_NAMESPACE_SUMMARY_MAX_CHARS = 250;
const CAPABILITY_MCP_CLIPPED_SUMMARY_CHARS = 80;
const SKILL_CLIPPED_DESCRIPTION_CHARS = 80;

const RESERVED_TAG_RE =
	/<(?=\/?(?:hudson_|(?:source|skill_content|skills_reloaded|capabilities_update|capabilities|repository-skills?|repository-instructions)(?=[\s/>]|$)))/giu;

const VALID_TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/u;

const utf8Encoder = new TextEncoder();

const BUILTIN_PRIORITY = new Map<string, number>(
	BUILTIN_NAMESPACE_PRIORITY.map((name, index) => [name, index]),
);

const RAW_SKILLS_PREAMBLE = skillsPreamble;

export function escapeReservedTags(text: string): string {
	return text.replace(RESERVED_TAG_RE, "&lt;");
}

export function escapeXmlAttr(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

export function estimatedTokens(text: string, calibration = 1): number {
	if (
		!Number.isFinite(calibration) ||
		calibration < TOKEN_CALIBRATION_MIN ||
		calibration > TOKEN_CALIBRATION_MAX
	) {
		throw new RangeError("Invalid token calibration");
	}
	return Math.ceil((utf8ByteLength(text) / BYTES_PER_ESTIMATED_TOKEN) * calibration);
}

function compareUtf8Strings(left: string, right: string): number {
	return compareUtf8Bytes(utf8Encoder.encode(left), utf8Encoder.encode(right));
}

function sanitizeCatalogueText(text: string): string {
	return text
		.normalize("NFKC")
		.replace(/\s+/gu, " ")
		.replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}<>`]/gu, "")
		.replace(/ +/gu, " ")
		.trim();
}

function cleanSkillField(text: string): string {
	return text
		.normalize("NFKC")
		.replace(/[\p{Cc}\p{Cf}<>`]/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
}

interface CapabilityNamespaceSummary {
	readonly name: string;
	readonly summary: string;
	readonly tools: readonly string[];
	readonly mcp?: boolean;
	readonly needsSignIn?: boolean;
}

export interface CapabilityCatalogueInput {
	readonly namespaces: readonly CapabilityNamespaceSummary[];
	readonly team?: boolean;
}

interface RenderedCapabilityNamespace {
	readonly name: string;
	readonly needsSignIn: boolean;
	readonly tools: readonly string[];
	readonly line: string;
}

interface CapabilityCatalogueResult {
	readonly text: string;
	readonly namespaces: readonly RenderedCapabilityNamespace[];
	readonly tools: readonly string[];
}

interface MutableCapabilityRow {
	readonly name: string;
	summary: string;
	readonly names: readonly string[];
	readonly cumulativeBytes: readonly number[];
	shown: number;
	readonly mcp: boolean;
	readonly needsSignIn: boolean;
}

export function renderCapabilityCatalogue(
	input: CapabilityCatalogueInput,
): CapabilityCatalogueResult {
	const rows: MutableCapabilityRow[] = input.namespaces
		.map((ns): MutableCapabilityRow => {
			const names = ns.tools
				.map(sanitizeCatalogueText)
				.filter((name) => VALID_TOOL_NAME_RE.test(name))
				.sort(compareUtf8Strings);
			const cumulativeBytes: number[] = [0];
			for (const name of names) {
				const previous = cumulativeBytes[cumulativeBytes.length - 1] ?? 0;
				cumulativeBytes.push(previous + utf8ByteLength(name));
			}
			return {
				name: sanitizeCatalogueText(ns.name),
				summary: Array.from(sanitizeCatalogueText(ns.summary))
					.slice(0, CAPABILITY_NAMESPACE_SUMMARY_MAX_CHARS)
					.join(""),
				names,
				cumulativeBytes,
				shown: names.length,
				mcp: ns.mcp === true,
				needsSignIn: ns.needsSignIn === true,
			};
		})
		.sort(
			(a, b) =>
				Number(a.mcp) - Number(b.mcp) ||
				(!a.mcp && !b.mcp
					? (BUILTIN_PRIORITY.get(a.name) ?? BUILTIN_NAMESPACE_PRIORITY.length) -
						(BUILTIN_PRIORITY.get(b.name) ?? BUILTIN_NAMESPACE_PRIORITY.length)
					: 0) ||
				compareUtf8Strings(a.name, b.name),
		);

	const beginning = [
		"<capabilities>",
		'Search unloaded tools/skills/team via tool_search ("select:<name>" or keywords).',
		"Namespaces:",
	];
	const end = [
		...(input.team ? ["Team: search staff and hireable roles by name or area."] : []),
		"</capabilities>",
	];

	const prefixFor = (row: MutableCapabilityRow): string => {
		const source = row.mcp
			? row.needsSignIn
				? " (MCP server, needs sign-in)"
				: " (MCP server)"
			: "";
		return `- ${row.name}${source}: ${row.summary}${row.names.length > 0 ? " Tools: " : ""}`;
	};

	const moreFor = (row: MutableCapabilityRow): string =>
		row.shown === row.names.length ? "" : `… ${row.names.length - row.shown} more`;

	const toolBytesFor = (row: MutableCapabilityRow): number => {
		const extra = moreFor(row);
		const nameBytes = row.cumulativeBytes[row.shown] ?? 0;
		const separatorCount = Math.max(0, row.shown + (extra.length > 0 ? 1 : 0) - 1);
		return nameBytes + separatorCount * 2 + utf8ByteLength(extra);
	};

	let bytes =
		utf8ByteLength([...beginning, ...end].join("\n")) +
		rows.reduce((sum, row) => sum + 1 + utf8ByteLength(prefixFor(row)) + toolBytesFor(row), 0);

	while (bytes > CAPABILITY_CATALOGUE_MAX_BYTES) {
		let largest: MutableCapabilityRow | undefined;
		for (const row of rows) {
			if (row.shown > (largest?.shown ?? 0)) {
				largest = row;
			}
		}
		if (!largest) break;
		const oldBytes = toolBytesFor(largest);
		largest.shown -= 1;
		bytes += toolBytesFor(largest) - oldBytes;
	}

	if (bytes > CAPABILITY_CATALOGUE_MAX_BYTES) {
		for (const row of rows) {
			if (row.mcp) {
				row.summary = Array.from(row.summary)
					.slice(0, CAPABILITY_MCP_CLIPPED_SUMMARY_CHARS)
					.join("");
			}
		}
	}

	const namespaces: RenderedCapabilityNamespace[] = rows.map((row) => {
		const extra = moreFor(row);
		const parts = [...row.names.slice(0, row.shown), ...(extra ? [extra] : [])];
		return {
			name: row.name,
			needsSignIn: row.needsSignIn,
			tools: row.names,
			line: prefixFor(row) + parts.join(", "),
		};
	});

	const text =
		rows.length > 0 || input.team
			? [...beginning, ...namespaces.map((row) => row.line), ...end].join("\n")
			: "";

	if (utf8ByteLength(text) > CAPABILITY_CATALOGUE_MAX_BYTES) {
		throw new PromptError({
			code: "catalogue_overflow",
			message: "Namespace list exceeds the capability section budget",
		});
	}

	return {
		text,
		namespaces,
		tools: namespaces.flatMap((row) => row.tools),
	};
}

interface SkillCatalogueEntry {
	readonly name: string;
	readonly description: string;
	readonly scope: string;
	readonly core?: boolean;
	readonly implicit?: boolean;
	readonly loads30d?: number;
}

export type SkillCatalogueItem = SkillCatalogueEntry | (SkillRecord & { readonly core?: boolean });

export interface SkillCatalogueInput {
	readonly entries: readonly SkillCatalogueItem[];
}

interface NormalizedSkillEntry {
	readonly name: string;
	description: string;
	readonly scope: string;
	readonly core: boolean;
	readonly loads30d: number;
}

function isSkillRecord(
	item: SkillCatalogueItem,
): item is SkillRecord & { readonly core?: boolean } {
	return "frontmatter" in item;
}

function isSkillCatalogueInput(
	skills: SkillCatalogueInput | readonly SkillCatalogueItem[],
): skills is SkillCatalogueInput {
	return !Array.isArray(skills);
}

function normalizeSkillItems(
	skills: SkillCatalogueInput | readonly SkillCatalogueItem[],
): NormalizedSkillEntry[] {
	const raw: readonly SkillCatalogueItem[] = isSkillCatalogueInput(skills)
		? skills.entries
		: skills;
	const entries: NormalizedSkillEntry[] = [];
	for (const item of raw) {
		if (isSkillRecord(item)) {
			if (item.sidecar?.implicit === false) continue;
			entries.push({
				name: cleanSkillField(item.name),
				description: item.frontmatter.description,
				scope: cleanSkillField(item.scope),
				core: item.core === true,
				loads30d: item.loads30d ?? 0,
			});
		} else {
			if (item.implicit === false) continue;
			entries.push({
				name: cleanSkillField(item.name),
				description: item.description,
				scope: cleanSkillField(item.scope),
				core: item.core === true,
				loads30d: item.loads30d ?? 0,
			});
		}
	}
	entries.sort((a, b) => compareUtf8Strings(a.name, b.name));
	return entries;
}

export function renderSkillCatalogue(
	skills: SkillCatalogueInput | readonly SkillCatalogueItem[],
	modelWindow: number,
	calibration = 1,
): string {
	const entries = normalizeSkillItems(skills);
	if (entries.length === 0) return "";

	const limit = Math.min(
		SKILL_CATALOGUE_MAX_TOKENS,
		Math.floor(modelWindow * SKILL_CATALOGUE_WINDOW_FRACTION),
	);
	const preamble = RAW_SKILLS_PREAMBLE.trimEnd();

	const renderList = (selected: readonly NormalizedSkillEntry[], more: boolean): string =>
		[
			preamble,
			...selected.map((entry) => {
				const scopeTag =
					entry.scope === "owner" || entry.scope === "bundled" ? "" : ` [${entry.scope}]`;
				return `- ${entry.name}${scopeTag}: ${escapeReservedTags(entry.description)}`;
			}),
			...(more ? ["More skills exist; search for them with `tool_search`."] : []),
		].join("\n");

	const fitDescriptions = (
		selected: readonly NormalizedSkillEntry[],
		more: boolean,
	): string | undefined => {
		const fits = (candidate: string): boolean => estimatedTokens(candidate, calibration) <= limit;
		let rendered = renderList(selected, more);
		if (fits(rendered)) return rendered;

		const cohorts = new Map<number, NormalizedSkillEntry[]>();
		for (const entry of selected) {
			const group = cohorts.get(entry.loads30d);
			if (group) group.push(entry);
			else cohorts.set(entry.loads30d, [entry]);
		}

		const sortedCounts = [...cohorts.keys()].sort((a, b) => a - b);
		for (const count of sortedCounts) {
			const group = cohorts.get(count);
			if (!group) continue;
			const originals = group.map((entry) => ({
				entry,
				chars: Array.from(entry.description),
			}));
			const longest = originals.reduce(
				(maximum, row) => Math.max(maximum, row.chars.length),
				SKILL_CLIPPED_DESCRIPTION_CHARS,
			);
			const shorten = (cap: number): string => {
				for (const { entry, chars } of originals) {
					entry.description = chars.slice(0, cap).join("");
				}
				return renderList(selected, more);
			};

			rendered = shorten(SKILL_CLIPPED_DESCRIPTION_CHARS);
			if (!fits(rendered)) continue;

			let low = SKILL_CLIPPED_DESCRIPTION_CHARS;
			let high = longest;
			while (low < high) {
				const mid = Math.ceil((low + high) / 2);
				if (fits(shorten(mid))) low = mid;
				else high = mid - 1;
			}
			return shorten(low);
		}
		return undefined;
	};

	if (entries.length <= SKILL_CATALOGUE_FULL_LIST_THRESHOLD) {
		const fullFit = fitDescriptions(
			entries.map((entry) => ({ ...entry })),
			false,
		);
		if (fullFit !== undefined) return fullFit;
	}

	const frequent = new Set(
		[...entries]
			.sort((a, b) => b.loads30d - a.loads30d || compareUtf8Strings(a.name, b.name))
			.slice(0, 5),
	);
	const selected = entries
		.filter((entry) => entry.core || frequent.has(entry))
		.map((entry) => ({ ...entry }));
	const reduced = fitDescriptions(selected, true);
	if (reduced === undefined) {
		throw new PromptError({
			code: "catalogue_overflow",
			message: "Core skill list exceeds the prompt budget",
		});
	}
	return reduced;
}
