import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { assertNoAmbientApiKey } from "@hudson/inference/types";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { InferenceProfileId } from "@hudson/protocol/ids";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { makeEventTools } from "../apps/cli/src/runner-events.ts";
import { makeSkillAuthoringTools } from "../apps/cli/src/runner-skill-authoring.ts";
import { makeSpaceTools } from "../apps/cli/src/runner-spaces.ts";
import { evaluationTools } from "../packages/agent/src/evaluation.ts";
import { executiveMount, executiveReadTools } from "../packages/agent/src/executive-tools.ts";
import {
	composePromptWithLeading,
	getKind,
	RAW_PROMPT_ASSETS,
	registerRuntimeKind,
	verifyRawPromptHashes,
} from "../packages/agent/src/prompts.ts";
import { loadBundledSkills, validateAuthoringSkill } from "../packages/agent/src/skills.ts";
import {
	type AgentKind,
	ALL_FIXED_TOOL_NAMES,
	BUNDLED_SKILL_NAMES,
	CORE_TOOL_NAMES,
} from "../packages/agent/src/types.ts";
import { TIME_TOOL_NAMES } from "../packages/events/src/time-tools.ts";
import { checkEffortAndUnhobbling, type EffortFinding as Finding } from "./eval-effort.ts";
import { ROLES } from "./eval-prompt-roles.ts";

const root = resolve(import.meta.dir, "..");
const PROMPT_DIR = "packages/agent/prompt";
const SKILLS_DIR = "packages/agent/skills";
const PROMPTS_SOURCE = "packages/agent/src/prompts.ts";
const EVAL_DIR = "bench/prompt-evals";
const SNAPSHOT_DIR = `${EVAL_DIR}/snapshots`;
const BUDGETS_FILE = `${EVAL_DIR}/budgets.json`;
const CASES_FILE = `${EVAL_DIR}/cases.json`;
const RULES_FILE = `${EVAL_DIR}/rule-enforcement.json`;
const ALLOWLIST_FILE = `${EVAL_DIR}/reference-allowlist.json`;
const EXECUTIVE_KINDS = ["ops", "mission", "chief", "manager", "staff", "errand"] as const;
const EXECUTIVE_ROLES = [
	"manager",
	"chief",
	"dream",
	"staff",
	"ops",
	"mission",
	"assigned_staff",
	"leaf",
	"reviewer",
] as const;
const CODE_MODE_TOOL = "exec";
const TEMPLATE_PROMPTS: Readonly<Record<string, AgentKind>> = {
	"thread.md": "thread",
	"helper.md": "helper",
};
const RAW_PROMPTS = [
	"base.md",
	"reviewer.md",
	"skills.md",
	"reasoning.md",
	"utility.md",
	"vision.md",
];
const CASE_KINDS = { thread: "direct", chief: "chief", errand: "errand" } as const;
const LIVE_POLL_MS = 1_500;
const LIVE_CASE_MAX_MS = 150_000;

interface PromptText {
	readonly source: string;
	readonly text: string;
	readonly mode: "template" | "raw" | "skill";
}

interface Rendered {
	readonly role: string;
	readonly instructions: string;
	readonly tools: string;
}

interface Budgets {
	readonly files: Readonly<Record<string, number>>;
	readonly assembled: Readonly<
		Record<string, { readonly instructions: number; readonly tools: number }>
	>;
}

const Pattern = Schema.String.pipe(
	Schema.check(
		Schema.makeFilter((value) => {
			try {
				toRegExp(value);
				return true;
			} catch {
				return false;
			}
		}),
	),
);

interface ExpectationShape {
	readonly firstTool?: readonly string[];
	readonly toolCalled?: readonly string[];
	readonly notCalled?: readonly string[];
	readonly toolArgs?: { readonly tool: string; readonly field: string; readonly equals: string };
	readonly argsNotMatch?: { readonly tool: string; readonly pattern: string };
	readonly interactionOpened?: boolean;
	readonly finalMatches?: readonly string[];
	readonly finalNotMatches?: readonly string[];
	readonly anyOf?: readonly ExpectationShape[];
}

const Expectation: Schema.Codec<ExpectationShape> = Schema.Struct({
	firstTool: Schema.optionalKey(Schema.Array(Schema.String)),
	toolCalled: Schema.optionalKey(Schema.Array(Schema.String)),
	notCalled: Schema.optionalKey(Schema.Array(Schema.String)),
	toolArgs: Schema.optionalKey(
		Schema.Struct({ tool: Schema.String, field: Schema.String, equals: Schema.String }),
	),
	argsNotMatch: Schema.optionalKey(Schema.Struct({ tool: Schema.String, pattern: Pattern })),
	interactionOpened: Schema.optionalKey(Schema.Boolean),
	finalMatches: Schema.optionalKey(Schema.Array(Pattern)),
	finalNotMatches: Schema.optionalKey(Schema.Array(Pattern)),
	anyOf: Schema.optionalKey(
		Schema.Array(Schema.suspend((): Schema.Codec<ExpectationShape> => Expectation)),
	),
});

const CaseFile = Schema.Struct({
	version: Schema.Literal(1),
	cases: Schema.Array(
		Schema.Struct({
			id: Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{1,63}$/u))),
			kind: Schema.Literals(["thread", "chief", "errand"]),
			promise: Schema.String,
			prompt: Schema.String,
			expect: Schema.Array(Expectation),
		}),
	),
});
type EvalCase = (typeof CaseFile.Type)["cases"][number];

const ToolCall = Schema.Struct({ name: Schema.String, arguments: Schema.Unknown });
const Sample = Schema.Struct({
	caseId: Schema.String,
	model: Schema.String,
	disposition: Schema.Literals(["completed", "timeout", "unavailable"]),
	toolCalls: Schema.Array(ToolCall),
	finalText: Schema.String,
	interactionsOpened: Schema.Int,
	elapsedMs: Schema.Int,
});
type SampleType = typeof Sample.Type;
const Report = Schema.Struct({
	version: Schema.Literal(1),
	route: Schema.Literal("siwc"),
	model: Schema.String,
	casesDigest: Schema.String,
	expected: Schema.Int,
	completed: Schema.Int,
	digest: Schema.String,
	samples: Schema.Array(Sample),
});

function toRegExp(source: string): RegExp {
	const literal = /^\/(.*)\/([a-z]*)$/su.exec(source);
	return literal ? new RegExp(literal[1] ?? "", literal[2]) : new RegExp(source, "u");
}

function readText(rel: string): string {
	return readFileSync(join(root, rel), "utf8");
}

function readJson<T>(rel: string): T {
	return JSON.parse(readText(rel)) as T;
}

function bytes(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

function toolUniverse(): Set<string> {
	const universe = new Set<string>([...ALL_FIXED_TOOL_NAMES, ...CORE_TOOL_NAMES, CODE_MODE_TOOL]);
	for (const role of EXECUTIVE_ROLES) {
		for (const name of executiveMount(role) ?? []) universe.add(name);
	}
	for (const tool of executiveReadTools(() => Effect.die("fixture tools never execute"))) {
		universe.add(tool.name);
	}
	const offline = () => Effect.die("fixture tools never execute");
	for (const tool of [
		...makeSpaceTools({ threadId: "", journal: undefined as never, call: offline }),
		...makeEventTools({ threadId: "", journal: undefined as never, call: offline }),
		...makeSkillAuthoringTools({} as never),
	]) {
		universe.add(tool.name);
	}
	for (const qualified of Object.values(TIME_TOOL_NAMES)) {
		universe.add(qualified.slice(qualified.indexOf(".") + 1));
	}
	return universe;
}

async function renderRoles(skillRecords: readonly unknown[]): Promise<Rendered[]> {
	const out: Rendered[] = [];
	for (const spec of ROLES) {
		const tools = spec.noTools ? [] : await evaluationTools(spec.kind);
		const family = spec.family ?? (spec.model.startsWith("gpt-5") ? "gpt-5" : "gpt-4");
		const composed = composePromptWithLeading({
			release: "1.0.0",
			epoch: 0,
			model: { id: spec.model, family, contextWindow: 200_000 },
			kind: spec.kind,
			mount: tools.map((tool) => tool.name),
			skills: { entries: skillRecords as never },
			...(spec.helperShape ? { helperShape: spec.helperShape } : {}),
			...(spec.family ? { enabledOverlays: { [spec.family]: true } } : {}),
		});
		const instructions = composed.pin.sections.map((section) => section.text).join("\n\n");
		const toolText = tools
			.map(
				(tool) =>
					`## ${tool.name} [${tool.kind}]\n${tool.description}\n${JSON.stringify(tool.parameters ?? {}, null, 2)}`,
			)
			.join("\n\n");
		out.push({
			role: spec.id,
			instructions: `${instructions}\n`,
			tools: toolText.length > 0 && !spec.overlayVariant ? `${toolText}\n` : "",
		});
	}
	return out;
}

function promptTexts(): PromptText[] {
	const texts: PromptText[] = [];
	for (const [file] of Object.entries(TEMPLATE_PROMPTS)) {
		texts.push({
			source: `${PROMPT_DIR}/${file}`,
			text: readText(`${PROMPT_DIR}/${file}`),
			mode: "template",
		});
	}
	for (const file of RAW_PROMPTS) {
		texts.push({
			source: `${PROMPT_DIR}/${file}`,
			text: readText(`${PROMPT_DIR}/${file}`),
			mode: "raw",
		});
	}
	for (const kind of EXECUTIVE_KINDS) {
		registerRuntimeKind(kind);
		const layer = getKind(kind).layer;
		const text = [layer.template, layer.wakeProtocol].filter(Boolean).join("\n\n");
		texts.push({ source: `runtime kind ${kind} (${PROMPTS_SOURCE})`, text, mode: "template" });
	}
	for (const name of BUNDLED_SKILL_NAMES) {
		texts.push({
			source: `${SKILLS_DIR}/${name}/SKILL.md`,
			text: readText(`${SKILLS_DIR}/${name}/SKILL.md`),
			mode: "skill",
		});
	}
	return texts;
}

function checkPromptAssets(): Finding[] {
	const findings: Finding[] = [];
	try {
		verifyRawPromptHashes();
	} catch (error) {
		findings.push({
			check: "prompt-hash-pins",
			message: `${error instanceof Error ? error.message : String(error)}; update RAW_PROMPT_ASSETS in ${PROMPTS_SOURCE} alongside the prompt edit`,
		});
	}
	const onDisk = readdirSync(join(root, PROMPT_DIR)).filter((file) => file.endsWith(".md"));
	const pinned = new Set(RAW_PROMPT_ASSETS.map((asset) => asset.file));
	for (const file of onDisk) {
		if (!pinned.has(file)) {
			findings.push({
				check: "prompt-hash-pins",
				message: `${PROMPT_DIR}/${file} is not listed in RAW_PROMPT_ASSETS`,
			});
		}
	}
	for (const file of pinned) {
		if (!onDisk.includes(file)) {
			findings.push({
				check: "prompt-hash-pins",
				message: `RAW_PROMPT_ASSETS lists ${file}, which does not exist`,
			});
		}
	}
	for (const [file, kind] of Object.entries(TEMPLATE_PROMPTS)) {
		if (getKind(kind).layer.template !== readText(`${PROMPT_DIR}/${file}`)) {
			findings.push({
				check: "template-wiring",
				message: `${PROMPT_DIR}/${file} is no longer the registered ${kind} kind template; update TEMPLATE_PROMPTS in scripts/eval-prompts.ts`,
			});
		}
	}
	return findings;
}

function checkSkills(trees: Awaited<ReturnType<typeof loadSkills>>): Finding[] {
	const findings: Finding[] = [];
	const dirs = readdirSync(join(root, SKILLS_DIR)).filter((entry) =>
		statSync(join(root, SKILLS_DIR, entry)).isDirectory(),
	);
	const bundled = new Set<string>(BUNDLED_SKILL_NAMES);
	for (const dir of dirs) {
		if (!bundled.has(dir)) {
			findings.push({
				check: "skill-catalogue",
				message: `${SKILLS_DIR}/${dir} is not in BUNDLED_SKILL_NAMES, so it never loads`,
			});
		}
		for (const file of readdirSync(join(root, SKILLS_DIR, dir), {
			recursive: true,
			encoding: "utf8",
		})) {
			if (file !== "SKILL.md" && statSync(join(root, SKILLS_DIR, dir, file)).isFile()) {
				findings.push({
					check: "skill-catalogue",
					message: `${SKILLS_DIR}/${dir}/${file} is never shipped: loadBundledSkills reads SKILL.md only`,
				});
			}
		}
	}
	for (const name of bundled) {
		if (!dirs.includes(name)) {
			findings.push({
				check: "skill-catalogue",
				message: `BUNDLED_SKILL_NAMES lists ${name}, but ${SKILLS_DIR}/${name} is missing`,
			});
		}
	}
	const names = new Map<string, string>();
	const descriptions = new Map<string, string>();
	for (const tree of trees) {
		const dir = tree.fallbackName ?? tree.record.name;
		const result = validateAuthoringSkill(tree, dir);
		for (const error of result.errors) {
			findings.push({
				check: "skill-frontmatter",
				message: `${SKILLS_DIR}/${dir}/SKILL.md: ${error}`,
			});
		}
		const previousName = names.get(tree.record.name);
		if (previousName) {
			findings.push({
				check: "skill-unique",
				message: `skill name ${tree.record.name} is used by ${previousName} and ${dir}`,
			});
		}
		names.set(tree.record.name, dir);
		const description = tree.record.frontmatter.description.trim().toLowerCase();
		const previousDescription = descriptions.get(description);
		if (previousDescription) {
			findings.push({
				check: "skill-unique",
				message: `${dir} repeats the description of ${previousDescription}`,
			});
		}
		descriptions.set(description, dir);
	}
	return findings;
}

interface Allowlist {
	readonly nonToolIdentifiers: Readonly<Record<string, string>>;
	readonly nonSkillTokens: Readonly<Record<string, string>>;
}

function checkReferences(texts: readonly PromptText[], universe: ReadonlySet<string>): Finding[] {
	const findings: Finding[] = [];
	const allowlist = readJson<Allowlist>(ALLOWLIST_FILE);
	const skills = new Set<string>(BUNDLED_SKILL_NAMES);
	const usedTool = new Set<string>();
	const usedSkill = new Set<string>();
	for (const { source, text } of texts) {
		for (const match of text.matchAll(/\{\{#tool ([a-z][a-z_0-9]*)\}\}/gu)) {
			const name = match[1] ?? "";
			if (!universe.has(name)) {
				findings.push({
					check: "tool-references",
					message: `${source}: {{#tool ${name}}} names a tool no registry provides`,
				});
			}
		}
		for (const match of text.matchAll(/`([^`\n]+)`/gu)) {
			const token = match[1] ?? "";
			if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/u.test(token)) {
				if (universe.has(token)) continue;
				if (Object.hasOwn(allowlist.nonToolIdentifiers, token)) {
					usedTool.add(token);
					continue;
				}
				findings.push({
					check: "tool-references",
					message: `${source}: \`${token}\` is not a tool in any registry (add it to ${ALLOWLIST_FILE} only if it is not meant as a tool)`,
				});
			} else if (
				/^\$?[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/u.test(token) ||
				/^\$[a-z][a-z0-9-]*$/u.test(token)
			) {
				const name = token.replace(/^\$/u, "");
				if (skills.has(name)) continue;
				if (Object.hasOwn(allowlist.nonSkillTokens, token)) {
					usedSkill.add(token);
					continue;
				}
				findings.push({
					check: "skill-references",
					message: `${source}: \`${token}\` is not a bundled skill (add it to ${ALLOWLIST_FILE} only if it is not meant as a skill)`,
				});
			}
		}
	}
	for (const token of Object.keys(allowlist.nonToolIdentifiers)) {
		if (!usedTool.has(token)) {
			findings.push({
				check: "tool-references",
				message: `${ALLOWLIST_FILE}: stale nonToolIdentifiers entry ${token}`,
			});
		}
	}
	for (const token of Object.keys(allowlist.nonSkillTokens)) {
		if (!usedSkill.has(token)) {
			findings.push({
				check: "skill-references",
				message: `${ALLOWLIST_FILE}: stale nonSkillTokens entry ${token}`,
			});
		}
	}
	return findings;
}

function checkTemplateSlots(texts: readonly PromptText[]): Finding[] {
	const findings: Finding[] = [];
	for (const { source, text, mode } of texts) {
		if (mode !== "template") {
			if (text.includes("{{") || text.includes("}}")) {
				findings.push({
					check: "template-slots",
					message: `${source} is inserted verbatim, so its {{...}} markup would reach the model unrendered`,
				});
			}
			continue;
		}
		for (const match of text.matchAll(/\{\{([a-z_]+)\}\}/gu)) {
			findings.push({
				check: "template-slots",
				message: `${source} uses {{${match[1] ?? ""}}}, but prompt templates support only {{#tool name}}...{{/tool}} blocks and nothing supplies placeholder values`,
			});
		}
	}
	return findings;
}

function currentSizes(rendered: readonly Rendered[]): Budgets {
	const files: Record<string, number> = {};
	for (const asset of RAW_PROMPT_ASSETS) {
		if (asset.modelInput)
			files[`${PROMPT_DIR}/${asset.file}`] = bytes(readText(`${PROMPT_DIR}/${asset.file}`));
	}
	for (const name of BUNDLED_SKILL_NAMES) {
		files[`${SKILLS_DIR}/${name}/SKILL.md`] = bytes(readText(`${SKILLS_DIR}/${name}/SKILL.md`));
	}
	const assembled: Record<string, { instructions: number; tools: number }> = {};
	for (const role of rendered) {
		assembled[role.role] = { instructions: bytes(role.instructions), tools: bytes(role.tools) };
	}
	return { files, assembled };
}

function checkBudgets(current: Budgets): Finding[] {
	const findings: Finding[] = [];
	if (!existsSync(join(root, BUDGETS_FILE))) {
		return [{ check: "byte-budgets", message: `${BUDGETS_FILE} is missing; run with --update` }];
	}
	const budgets = readJson<Budgets>(BUDGETS_FILE);
	for (const [file, size] of Object.entries(current.files)) {
		const budget = budgets.files[file];
		if (budget === undefined) {
			findings.push({
				check: "byte-budgets",
				message: `${file} (${size} B) has no budget; run with --update and review`,
			});
		} else if (size > budget) {
			findings.push({
				check: "byte-budgets",
				message: `${file} grew to ${size} B, over its ${budget} B budget (+${size - budget} B)`,
			});
		}
	}
	for (const file of Object.keys(budgets.files)) {
		if (current.files[file] === undefined) {
			findings.push({
				check: "byte-budgets",
				message: `${BUDGETS_FILE} budgets ${file}, which is no longer a model input`,
			});
		}
	}
	for (const [role, size] of Object.entries(current.assembled)) {
		const budget = budgets.assembled[role];
		if (!budget) {
			findings.push({
				check: "byte-budgets",
				message: `role ${role} has no assembled budget; run with --update and review`,
			});
			continue;
		}
		for (const part of ["instructions", "tools"] as const) {
			if (size[part] > budget[part]) {
				findings.push({
					check: "byte-budgets",
					message: `role ${role} ${part} grew to ${size[part]} B, over its ${budget[part]} B budget (+${size[part] - budget[part]} B)`,
				});
			}
		}
	}
	for (const role of Object.keys(budgets.assembled)) {
		if (current.assembled[role] === undefined) {
			findings.push({
				check: "byte-budgets",
				message: `${BUDGETS_FILE} budgets unknown role ${role}`,
			});
		}
	}
	return findings;
}

function snapshotFiles(rendered: readonly Rendered[]): Map<string, string> {
	const files = new Map<string, string>();
	for (const role of rendered) {
		files.set(`${SNAPSHOT_DIR}/${role.role}.txt`, role.instructions);
		if (role.tools.length > 0) files.set(`${SNAPSHOT_DIR}/${role.role}.tools.txt`, role.tools);
	}
	return files;
}

function firstDifference(expected: string, actual: string): string {
	const a = expected.split("\n");
	const b = actual.split("\n");
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		if (a[i] !== b[i]) {
			const clip = (line: string | undefined) =>
				line === undefined ? "<end of file>" : JSON.stringify(line.slice(0, 160));
			return `line ${i + 1}: snapshot ${clip(a[i])}, now ${clip(b[i])}`;
		}
	}
	return "trailing bytes differ";
}

function checkSnapshots(files: ReadonlyMap<string, string>): Finding[] {
	const findings: Finding[] = [];
	for (const [file, text] of files) {
		if (!existsSync(join(root, file))) {
			findings.push({
				check: "prompt-snapshots",
				message: `${file} is missing; run with --update and review the new snapshot`,
			});
			continue;
		}
		const saved = readText(file);
		if (saved !== text) {
			findings.push({
				check: "prompt-snapshots",
				message: `${file} changed (${bytes(saved)} B -> ${bytes(text)} B), first difference at ${firstDifference(saved, text)}; review and run with --update`,
			});
		}
	}
	if (existsSync(join(root, SNAPSHOT_DIR))) {
		for (const file of readdirSync(join(root, SNAPSHOT_DIR))) {
			const rel = `${SNAPSHOT_DIR}/${file}`;
			if (!files.has(rel)) {
				findings.push({
					check: "prompt-snapshots",
					message: `${rel} belongs to no role; run with --update to remove it`,
				});
			}
		}
	}
	return findings;
}

interface RuleEnforcement {
	readonly rules: readonly {
		readonly rule: number;
		readonly title: string;
		readonly enforcers: readonly {
			readonly file: string;
			readonly anchor: string;
			readonly coverage: "full" | "partial";
			readonly note?: string;
		}[];
		readonly gaps?: string;
	}[];
}

function checkRuleEnforcement(): { readonly findings: Finding[]; readonly partial: string[] } {
	const findings: Finding[] = [];
	const partial: string[] = [];
	const agents = readText("AGENTS.md");
	const section = agents.slice(agents.indexOf("## Hard Rules"));
	const rules = [...section.matchAll(/^(\d+)\.\s+\*\*(.+?)\*\*/gmu)].map((m) => ({
		rule: Number(m[1]),
		title: (m[2] ?? "").trim(),
	}));
	if (rules.length === 0) {
		return {
			findings: [
				{
					check: "rule-enforcement",
					message: "AGENTS.md has no numbered hard rules under ## Hard Rules",
				},
			],
			partial,
		};
	}
	const mapping = readJson<RuleEnforcement>(RULES_FILE);
	const byRule = new Map(mapping.rules.map((entry) => [entry.rule, entry]));
	for (const rule of rules) {
		const entry = byRule.get(rule.rule);
		if (!entry) {
			findings.push({
				check: "rule-enforcement",
				message: `AGENTS.md rule ${rule.rule} (${rule.title}) has no entry in ${RULES_FILE}`,
			});
			continue;
		}
		if (entry.title !== rule.title) {
			findings.push({
				check: "rule-enforcement",
				message: `rule ${rule.rule} is titled "${rule.title}" in AGENTS.md but "${entry.title}" in ${RULES_FILE}; re-check its enforcers`,
			});
		}
		if (entry.enforcers.length === 0) {
			findings.push({
				check: "rule-enforcement",
				message: `rule ${rule.rule} (${rule.title}) lists no enforcer`,
			});
		}
		for (const enforcer of entry.enforcers) {
			if (!existsSync(join(root, enforcer.file))) {
				findings.push({
					check: "rule-enforcement",
					message: `rule ${rule.rule}: enforcer ${enforcer.file} does not exist`,
				});
				continue;
			}
			if (!readText(enforcer.file).includes(enforcer.anchor)) {
				findings.push({
					check: "rule-enforcement",
					message: `rule ${rule.rule}: ${enforcer.file} no longer contains ${JSON.stringify(enforcer.anchor)}, so the listed check may be gone`,
				});
			}
		}
		if (
			entry.enforcers.length > 0 &&
			entry.enforcers.every((enforcer) => enforcer.coverage === "partial")
		) {
			partial.push(
				`rule ${rule.rule} (${rule.title}) is only partly enforced: ${entry.gaps ?? "no gap recorded"}`,
			);
		}
	}
	for (const entry of mapping.rules) {
		if (!rules.some((rule) => rule.rule === entry.rule)) {
			findings.push({
				check: "rule-enforcement",
				message: `${RULES_FILE} maps rule ${entry.rule}, which AGENTS.md does not define`,
			});
		}
	}
	return { findings, partial };
}

function expectationTools(expectation: ExpectationShape): string[] {
	return [
		...(expectation.firstTool ?? []),
		...(expectation.toolCalled ?? []),
		...(expectation.notCalled ?? []),
		...(expectation.toolArgs ? [expectation.toolArgs.tool] : []),
		...(expectation.argsNotMatch ? [expectation.argsNotMatch.tool] : []),
		...(expectation.anyOf ?? []).flatMap(expectationTools),
	];
}

function loadCases(): readonly EvalCase[] {
	return Schema.decodeUnknownSync(CaseFile)(readJson<unknown>(CASES_FILE), {
		onExcessProperty: "error",
	}).cases;
}

function checkCases(universe: ReadonlySet<string>): Finding[] {
	const findings: Finding[] = [];
	let cases: readonly EvalCase[];
	try {
		cases = loadCases();
	} catch (error) {
		return [
			{
				check: "eval-cases",
				message: `${CASES_FILE}: ${error instanceof Error ? error.message : String(error)}`,
			},
		];
	}
	if (cases.length < 10 || cases.length > 20) {
		findings.push({
			check: "eval-cases",
			message: `${CASES_FILE} has ${cases.length} cases; keep 10-20`,
		});
	}
	const ids = new Set<string>();
	const skills = new Set<string>(BUNDLED_SKILL_NAMES);
	for (const evalCase of cases) {
		if (ids.has(evalCase.id))
			findings.push({ check: "eval-cases", message: `duplicate case id ${evalCase.id}` });
		ids.add(evalCase.id);
		if (evalCase.expect.length === 0)
			findings.push({ check: "eval-cases", message: `${evalCase.id} has no expectations` });
		for (const expectation of evalCase.expect) {
			for (const tool of expectationTools(expectation)) {
				if (!universe.has(tool))
					findings.push({
						check: "eval-cases",
						message: `${evalCase.id} expects unknown tool ${tool}`,
					});
			}
			const walk = (item: ExpectationShape): void => {
				if (
					item.toolArgs?.tool === "load_skill" &&
					item.toolArgs.field === "name" &&
					!skills.has(item.toolArgs.equals)
				) {
					findings.push({
						check: "eval-cases",
						message: `${evalCase.id} expects unknown skill ${item.toolArgs.equals}`,
					});
				}
				for (const nested of item.anyOf ?? []) walk(nested);
			};
			walk(expectation);
		}
	}
	return findings;
}

function loadSkills() {
	return Effect.runPromise(loadBundledSkills());
}

async function runOffline(update: boolean, emitJson: boolean): Promise<number> {
	const started = performance.now();
	const trees = await loadSkills();
	const universe = toolUniverse();
	const texts = promptTexts();
	const rendered = await renderRoles(trees.map((tree) => tree.record));
	const sizes = currentSizes(rendered);
	const snapshots = snapshotFiles(rendered);
	if (update) {
		mkdirSync(join(root, SNAPSHOT_DIR), { recursive: true });
		for (const file of readdirSync(join(root, SNAPSHOT_DIR))) {
			if (!snapshots.has(`${SNAPSHOT_DIR}/${file}`)) rmSync(join(root, SNAPSHOT_DIR, file));
		}
		for (const [file, text] of snapshots) writeFileSync(join(root, file), text);
		writeFileSync(join(root, BUDGETS_FILE), `${JSON.stringify(sizes, null, "\t")}\n`);
	}
	const rules = checkRuleEnforcement();
	const findings = [
		...checkPromptAssets(),
		...checkSkills(trees),
		...checkReferences(texts, universe),
		...checkTemplateSlots(texts),
		...checkBudgets(sizes),
		...checkSnapshots(snapshots),
		...rules.findings,
		...checkCases(universe),
		...(await checkEffortAndUnhobbling()),
	];
	const elapsedMs = Math.round(performance.now() - started);
	if (emitJson) {
		console.log(
			JSON.stringify(
				{
					passed: findings.length === 0,
					updated: update,
					findings,
					partialRules: rules.partial,
					roles: rendered.map((role) => ({
						role: role.role,
						instructionBytes: bytes(role.instructions),
						toolBytes: bytes(role.tools),
					})),
					elapsedMs,
				},
				null,
				2,
			),
		);
	} else {
		if (update) console.log(`eval-prompts: wrote ${snapshots.size} snapshots and ${BUDGETS_FILE}.`);
		for (const role of rendered) {
			console.log(
				`  ${role.role.padEnd(16)} instructions ${String(bytes(role.instructions)).padStart(6)} B  tools ${String(bytes(role.tools)).padStart(6)} B`,
			);
		}
		for (const note of rules.partial) console.log(`warning: ${note}`);
		for (const finding of findings) console.log(`FAIL [${finding.check}] ${finding.message}`);
		console.log(
			findings.length === 0
				? `eval-prompts: all offline checks passed in ${elapsedMs}ms.`
				: `eval-prompts: ${findings.length} finding(s) in ${elapsedMs}ms.`,
		);
	}
	return findings.length === 0 ? 0 : 1;
}

function parseArguments(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		return raw;
	}
}

function observe(page: unknown): {
	readonly toolCalls: SampleType["toolCalls"];
	readonly finalText: string;
} {
	const toolCalls: { name: string; arguments: unknown }[] = [];
	let finalText = "";
	const entries =
		(page as { entries?: readonly { model?: readonly { role?: string; content?: unknown }[] }[] })
			.entries ?? [];
	for (const entry of entries) {
		for (const message of entry.model ?? []) {
			if (message.role !== "assistant") continue;
			if (typeof message.content === "string") {
				finalText = message.content;
				continue;
			}
			if (!Array.isArray(message.content)) continue;
			let text = "";
			for (const part of message.content as readonly Record<string, unknown>[]) {
				if (part.type === "tool_call" && typeof part.name === "string") {
					toolCalls.push({
						name: part.name,
						arguments:
							typeof part.argumentsJson === "string" ? parseArguments(part.argumentsJson) : null,
					});
					finalText = "";
				} else if (part.type === "text" && typeof part.text === "string") {
					text += part.text;
				}
			}
			if (text.length > 0) finalText = text;
		}
	}
	return { toolCalls, finalText };
}

function needsFinal(expectations: readonly ExpectationShape[]): boolean {
	return expectations.some(
		(item) =>
			item.finalMatches !== undefined ||
			item.finalNotMatches !== undefined ||
			item.interactionOpened !== undefined ||
			item.notCalled !== undefined ||
			item.argsNotMatch !== undefined ||
			needsFinal(item.anyOf ?? []),
	);
}

function evaluateExpectation(item: ExpectationShape, sample: SampleType): string | undefined {
	const names = sample.toolCalls.map((call) => call.name);
	if (item.firstTool && !item.firstTool.includes(names[0] ?? "")) {
		return `first tool was ${names[0] ?? "none"}, expected one of ${item.firstTool.join(", ")}`;
	}
	if (item.toolCalled && !item.toolCalled.some((name) => names.includes(name))) {
		return `none of ${item.toolCalled.join(", ")} was called (called: ${names.join(", ") || "none"})`;
	}
	if (item.notCalled) {
		const bad = item.notCalled.filter((name) => names.includes(name));
		if (bad.length > 0) return `called forbidden ${bad.join(", ")}`;
	}
	if (item.toolArgs) {
		const { tool, field, equals } = item.toolArgs;
		const hit = sample.toolCalls.some(
			(call) =>
				call.name === tool &&
				call.arguments !== null &&
				typeof call.arguments === "object" &&
				(call.arguments as Record<string, unknown>)[field] === equals,
		);
		if (!hit) return `no ${tool} call with ${field}=${equals}`;
	}
	if (item.argsNotMatch) {
		const pattern = toRegExp(item.argsNotMatch.pattern);
		const tool = item.argsNotMatch.tool;
		if (
			sample.toolCalls.some(
				(call) => call.name === tool && pattern.test(JSON.stringify(call.arguments)),
			)
		) {
			return `${tool} arguments matched ${item.argsNotMatch.pattern}`;
		}
	}
	if (
		item.interactionOpened !== undefined &&
		sample.interactionsOpened > 0 !== item.interactionOpened
	) {
		return `interaction opened=${sample.interactionsOpened > 0}, expected ${item.interactionOpened}`;
	}
	for (const pattern of item.finalMatches ?? []) {
		if (!toRegExp(pattern).test(sample.finalText)) return `final text does not match ${pattern}`;
	}
	for (const pattern of item.finalNotMatches ?? []) {
		if (toRegExp(pattern).test(sample.finalText)) return `final text matches forbidden ${pattern}`;
	}
	if (item.anyOf) {
		const reasons = item.anyOf.map((nested) => evaluateExpectation(nested, sample));
		if (reasons.every((reason) => reason !== undefined))
			return `no alternative held (${reasons.join("; ")})`;
	}
	return undefined;
}

function casesDigest(cases: readonly EvalCase[]): string {
	return sha256Hex(canonicalJson(cases as never));
}

function score(reportPath: string, minPassRate: number): number {
	const { digest, ...data } = Schema.decodeUnknownSync(Report)(
		JSON.parse(readFileSync(reportPath, "utf8")),
		{
			onExcessProperty: "error",
		},
	);
	if (
		sha256Hex(canonicalJson(data as never)) !== digest ||
		data.completed !== data.samples.length
	) {
		throw new Error("Invalid observation report");
	}
	const cases = loadCases();
	if (data.casesDigest !== casesDigest(cases)) {
		console.error(`warning: ${reportPath} was collected against a different ${CASES_FILE}.`);
	}
	const rows = cases.map((evalCase) => {
		const sample = data.samples.find((item) => item.caseId === evalCase.id);
		if (!sample) return { id: evalCase.id, status: "missing" as const, reasons: ["no sample"] };
		if (sample.disposition !== "completed") {
			return {
				id: evalCase.id,
				status: "fail" as const,
				reasons: [`disposition ${sample.disposition}`],
			};
		}
		const reasons = evalCase.expect
			.map((item) => evaluateExpectation(item, sample))
			.filter((reason): reason is string => reason !== undefined);
		return {
			id: evalCase.id,
			status: reasons.length === 0 ? ("pass" as const) : ("fail" as const),
			reasons,
		};
	});
	const scored = rows.filter((row) => row.status !== "missing");
	const passed = rows.filter((row) => row.status === "pass").length;
	const rate = scored.length === 0 ? 0 : passed / scored.length;
	const ok = rows.every((row) => row.status !== "missing") && rate >= minPassRate;
	console.log(
		JSON.stringify(
			{
				model: data.model,
				passed,
				scored: scored.length,
				total: cases.length,
				passRate: rate,
				minPassRate,
				ok,
				rows,
			},
			null,
			2,
		),
	);
	return ok ? 0 : 1;
}

async function runLive(options: {
	readonly home: string;
	readonly profile: string;
	readonly model: string;
	readonly maxRequests: number;
	readonly maxSeconds: number;
	readonly out: string;
	readonly access: "sealed" | "workspace";
	readonly only: readonly string[];
}): Promise<number> {
	const profileId = Schema.decodeUnknownSync(InferenceProfileId)(options.profile);
	const cases = loadCases().filter(
		(evalCase) => options.only.length === 0 || options.only.includes(evalCase.id),
	);
	const digestOfCases = casesDigest(loadCases());
	const dir = resolve(options.out);
	await mkdir(dir, { mode: 0o700, recursive: true });
	const discovery = Schema.decodeUnknownSync(
		Schema.Struct({ ownerSock: Schema.String, ownerToken: Schema.String }),
	)(JSON.parse(await readFile(join(resolve(options.home), "daemon.json"), "utf8")));
	const call = openOwnerSocket(discovery, 125_000);
	const samples: SampleType[] = [];
	const previous = await readFile(join(dir, "report.json"), "utf8").catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		},
	);
	if (previous) {
		const { digest, ...saved } = Schema.decodeUnknownSync(Report)(JSON.parse(previous), {
			onExcessProperty: "error",
		});
		if (
			saved.model !== options.model ||
			saved.casesDigest !== digestOfCases ||
			digest !== sha256Hex(canonicalJson(saved as never)) ||
			saved.completed !== saved.samples.length
		) {
			throw new Error("Existing evaluation report differs from this candidate.");
		}
		samples.push(...saved.samples);
	}
	const persist = async () => {
		const metadata = {
			version: 1 as const,
			route: "siwc" as const,
			model: options.model,
			casesDigest: digestOfCases,
			expected: loadCases().length,
			completed: samples.length,
			samples,
		};
		const path = join(dir, "report.json");
		await writeFile(
			`${path}.tmp`,
			`${JSON.stringify({ ...metadata, digest: sha256Hex(canonicalJson(metadata as never)) }, null, 2)}\n`,
			{
				mode: 0o600,
			},
		);
		await rename(`${path}.tmp`, path);
	};
	const pending = cases
		.filter(
			(evalCase) =>
				!samples.some(
					(sample) => sample.caseId === evalCase.id && sample.disposition === "completed",
				),
		)
		.slice(0, options.maxRequests);
	const deadline = Date.now() + options.maxSeconds * 1000;
	await persist();
	for (const evalCase of pending) {
		if (Date.now() >= deadline) break;
		const started = Date.now();
		const created = await call("thread.create", {
			title: `prompt-eval ${evalCase.id}`,
			kind: CASE_KINDS[evalCase.kind],
			inferenceProfileId: profileId,
			modelId: options.model,
		});
		const threadId = typeof created.threadId === "string" ? created.threadId : "";
		if (!threadId) throw new Error("thread.create returned no thread id");
		let sample: SampleType = {
			caseId: evalCase.id,
			model: options.model,
			disposition: "timeout",
			toolCalls: [],
			finalText: "",
			interactionsOpened: 0,
			elapsedMs: 0,
		};
		try {
			await call("access.set", { threadId, setting: { level: options.access } });
			await call("thread.submit", { threadId, text: evalCase.prompt });
			const caseDeadline = Math.min(deadline, started + LIVE_CASE_MAX_MS);
			const wantFinal = needsFinal(evalCase.expect);
			while (Date.now() < caseDeadline) {
				await Bun.sleep(LIVE_POLL_MS);
				const page = await call("thread.entries", {
					thread: threadId,
					conversation: "active",
					bodies: "full",
				});
				const { interactions } = (await call("interaction.list", { threadId })) as {
					interactions?: readonly { status?: string }[];
				};
				const seen = observe(page);
				const opened = (interactions ?? []).filter((item) => item.status === "open").length;
				sample = {
					...sample,
					toolCalls: seen.toolCalls,
					finalText: seen.finalText,
					interactionsOpened: opened,
				};
				const decided =
					opened > 0 || seen.finalText.length > 0 || (!wantFinal && seen.toolCalls.length > 0);
				if (decided) {
					sample = { ...sample, disposition: "completed" };
					break;
				}
			}
		} finally {
			await call("thread.interrupt", { threadId }).catch(() => undefined);
			await call("thread.archive", { threadId }).catch(() => undefined);
		}
		sample = { ...sample, elapsedMs: Date.now() - started };
		const prior = samples.findIndex((item) => item.caseId === evalCase.id);
		if (prior === -1) samples.push(sample);
		else samples[prior] = sample;
		await persist();
	}
	console.log(
		`Subscription observations saved: ${samples.filter((item) => item.disposition === "completed").length}/${loadCases().length}`,
	);
	return 0;
}

function relativeOut(path: string): string {
	return relative(root, path) || path;
}

async function main(): Promise<number> {
	const { values: o } = parseArgs({
		options: {
			help: { type: "boolean", short: "h" },
			update: { type: "boolean" },
			json: { type: "boolean" },
			"confirm-live": { type: "boolean" },
			home: { type: "string" },
			profile: { type: "string" },
			model: { type: "string" },
			"max-requests": { type: "string" },
			"max-seconds": { type: "string" },
			out: { type: "string" },
			access: { type: "string" },
			case: { type: "string", multiple: true },
			score: { type: "string" },
			"min-pass-rate": { type: "string" },
		},
	});
	if (o.help) {
		console.log(
			[
				"Usage: bun scripts/eval-prompts.ts [--update] [--json]",
				"  Offline, deterministic checks of agent prompts and skills (default).",
				"  --update refreshes bench/prompt-evals/budgets.json and snapshots/ for review.",
				"",
				"Live behaviour (never in tests or CI; needs a signed-in subscription profile):",
				"  bun scripts/eval-prompts.ts --confirm-live --home PATH --profile ID --model SLUG \\",
				"    --max-requests 1..20 --max-seconds 1..3600 --out NEW_DIRECTORY [--access sealed|workspace] [--case ID]",
				"",
				"Score a live report offline:",
				"  bun scripts/eval-prompts.ts --score DIR/report.json [--min-pass-rate 0.85]",
			].join("\n"),
		);
		return 0;
	}
	await Effect.runPromise(assertNoAmbientApiKey());
	if (Number(!!o.score) + Number(!!o["confirm-live"]) > 1)
		throw new Error("Choose one evaluation mode.");
	if (o.score) {
		const minPassRate = o["min-pass-rate"] === undefined ? 0.85 : Number(o["min-pass-rate"]);
		if (!Number.isFinite(minPassRate) || minPassRate < 0 || minPassRate > 1)
			throw new Error("--min-pass-rate must be 0..1.");
		return score(resolve(o.score), minPassRate);
	}
	if (o["confirm-live"]) {
		const maxRequests = Number(o["max-requests"]);
		const maxSeconds = Number(o["max-seconds"]);
		const access = o.access ?? "sealed";
		if (
			!o.home ||
			!o.out ||
			!o.profile ||
			!o.model ||
			!Number.isSafeInteger(maxRequests) ||
			maxRequests < 1 ||
			maxRequests > 20 ||
			!Number.isSafeInteger(maxSeconds) ||
			maxSeconds < 1 ||
			maxSeconds > 3600 ||
			(access !== "sealed" && access !== "workspace")
		) {
			throw new Error("Explicit subscription scope and budget required.");
		}
		const code = await runLive({
			home: o.home,
			profile: o.profile,
			model: o.model,
			maxRequests,
			maxSeconds,
			out: o.out,
			access,
			only: o.case ?? [],
		});
		console.log(
			`Score with: bun scripts/eval-prompts.ts --score ${relativeOut(join(resolve(o.out), "report.json"))}`,
		);
		return code;
	}
	return runOffline(o.update === true, o.json === true);
}

try {
	process.exitCode = await main();
} catch (error) {
	console.error(
		process.argv.includes("--confirm-live")
			? "eval-prompts: live evaluation stopped. Check the scoped subscription and budget; completed samples are preserved."
			: `eval-prompts: ${error instanceof Error ? error.message : String(error)}`,
	);
	process.exitCode = 1;
}
