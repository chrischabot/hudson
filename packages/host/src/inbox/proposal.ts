import type { DecisionSource } from "@hudson/project/decision-sources";
import type { HomeDecision } from "@hudson/project/inbox";
import type { InboxEvidence, InboxProposal } from "@hudson/protocol/ssp/inbox";

export const decisionItemId = (scope: string, id: string) => `decision:${scope}/${id}`;

export function proposalOf(
	scope: string,
	{ facts, options, support }: HomeDecision,
): InboxProposal | undefined {
	if (support === null && facts.related.length === 0) return undefined;
	const reasons = new Map(facts.blocked.map(({ option, reason }) => [option, reason]));
	const outcomes = new Map(support?.outcomes?.map((outcome) => [outcome.option, outcome]));
	const proposal: InboxProposal = {
		why: support?.why ?? null,
		doubt: support?.doubt ?? null,
		waiting: support?.waiting ?? null,
		outcomes: options.flatMap((_, option) => {
			const outcome = outcomes.get(option);
			const blocked = reasons.get(option) ?? null;
			return outcome || blocked
				? [{ option, result: outcome?.result ?? "", risk: outcome?.risk ?? null, blocked }]
				: [];
		}),
		view: support?.view ?? null,
		related: facts.related.map(({ answer, first, id, reason, state, title }) => ({
			itemId: decisionItemId(scope, id) as InboxProposal["related"][number]["itemId"],
			title,
			reason,
			first,
			state,
			answer,
		})),
	};
	return proposal.why ||
		proposal.doubt ||
		proposal.waiting ||
		proposal.view ||
		proposal.outcomes.length + proposal.related.length > 0
		? proposal
		: undefined;
}

export const evidenceOf = (sources: readonly DecisionSource[]): readonly InboxEvidence[] =>
	sources.map(({ at, detail, digest, kind, label, ref, state }) => ({
		kind: state === "failed" ? "exception" : kind,
		label,
		detail,
		state,
		at,
		source: ref || null,
		...(digest ? { digest } : {}),
	}));

export const viewArtifacts = ({ support }: HomeDecision): readonly string[] =>
	support?.view?.kind === "versions"
		? support.view.versions.map(({ digest }) => digest)
		: support?.view?.kind === "release"
			? [support.view.build]
			: [];
