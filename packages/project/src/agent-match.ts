import type {
	AgentConnection,
	AgentModel,
	TeamRequest,
	TeamStageRequest,
} from "@hudson/protocol/agents";
import {
	compareModelVersionsDesc,
	type HarnessKind,
	inferHarnessForFamily,
	normalizeHarnessAlias,
	parseModelVersionTuple,
} from "@hudson/protocol/harness-models";

const plain = (text: string) =>
	text
		.toLowerCase()
		.replace(/[^a-z0-9.]+/gu, " ")
		.trim();
const words = (text: string) => plain(text).split(" ");

interface NamedAgent {
	readonly harness: HarnessKind | undefined;
	readonly family: string | undefined;
	readonly version: readonly number[];
	readonly text: string;
}

export function readAgentName(raw: string): NamedAgent {
	const text = plain(raw);
	const tokens = words(raw);
	const exactHarness = normalizeHarnessAlias(raw);
	const wordHarness = exactHarness ?? tokens.map(normalizeHarnessAlias).find(Boolean);
	const family = exactHarness ? undefined : tokens.find((word) => inferHarnessForFamily(word));
	const version = /(?:^| )(\d+)(?:\.(\d+))?(?:$| )/u.exec(text);
	return {
		harness: wordHarness ?? (family ? inferHarnessForFamily(family) : undefined),
		family,
		version: version ? version.slice(1).filter(Boolean).map(Number) : [],
		text,
	};
}

const sameVersion = (model: AgentModel, version: readonly number[]) => {
	const offered = parseModelVersionTuple(model.slug);
	return version.every((part, index) => offered[index] === part);
};

export function findModel(
	connection: AgentConnection,
	named: NamedAgent | undefined,
): AgentModel | undefined {
	const standard = () => connection.models.find((model) => model.slug === connection.defaultModel);
	if (!named) return standard();
	const exact = connection.models.find(
		(model) => plain(model.slug) === named.text || plain(model.name) === named.text,
	);
	if (exact) return exact;
	if (named.family)
		return connection.models
			.filter((model) => model.family === named.family && sameVersion(model, named.version))
			.sort((a, b) => compareModelVersionsDesc(a.slug, b.slug))[0];
	return named.harness === connection.harness ? standard() : undefined;
}

export const namesText = (value: string, wanted: string | undefined) =>
	wanted === undefined || plain(value) === plain(wanted);

const TEAM_LINE =
	/^(?<count>\d{1,2})\s+(?<stage>build|review)(?:ers?|s|ing)?\s*:\s*(?<agent>.+?)(?:\s+on\s+(?<on>.+?))?(?:\s+at\s+(?<effort>none|minimal|low|medium|high|xhigh|max))?$/iu;

// invariant(mission-control-09): the count comes only from the front of the line, so the 2 in "Gemini 2.5 Pro" is never read as two workers.
export function readTeamLines(lines: readonly string[]): TeamRequest {
	const stages: TeamStageRequest[] = [];
	let show_first = false;
	for (const line of lines) {
		if (/^show(?: me)? first$/iu.test(line.trim())) {
			show_first = true;
			continue;
		}
		const parts = TEAM_LINE.exec(line.trim())?.groups;
		if (!parts)
			throw new Error(
				`"${line.slice(0, 80)}" is not a team line. Write "4 build: Gemini 2.5 Pro", "2 review: Opus on Work at high" or "show first".`,
			);
		const { agent = "", count, effort, on, stage } = parts;
		stages.push({
			stage: stage?.toLowerCase() === "review" ? "review" : "build",
			count: Number(count) as TeamStageRequest["count"],
			agent,
			...(on ? { on: on.split(/\s+on\s+/iu) } : {}),
			...(effort
				? {
						reasoning_effort: effort.toLowerCase() as NonNullable<
							TeamStageRequest["reasoning_effort"]
						>,
					}
				: {}),
		});
	}
	return { stages, show_first };
}
