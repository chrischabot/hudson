import type { InboxUpdate } from "@hudson/protocol/ssp/inbox";
import { asRecord } from "../call-support.ts";
import { count, type DraftUpdate, firstLine, type HomeFacts, text } from "./projection.ts";

const muteLength = (ms: number | null) => {
	if (ms === null) return "until you unmute it";
	const hours = Math.max(1, Math.round(ms / 3_600_000));
	const days = Math.round(hours / 24);
	if (hours < 48) return `for ${hours} ${hours === 1 ? "hour" : "hours"}`;
	return `for ${days} days`;
};

export function homeUpdates(home: HomeFacts): readonly DraftUpdate[] {
	const scope = home.scope as InboxUpdate["scope"];
	const projectName = home.projectId === null ? null : home.facts.name;
	const decisions = new Set(home.facts.decisions.map((d) => d.id));
	const seat = (home.facts.seat?.thread ?? null) as InboxUpdate["threadId"];
	const notices = home.facts.notices.flatMap((notice): DraftUpdate[] => {
		const base = {
			revision: notice.createdAt,
			scope,
			projectName,
			threadId: seat,
			occurredAt: null,
			receivedAt: notice.createdAt,
			source: home.facts.name,
		};
		if (notice.class === "escalation") {
			if (decisions.has(notice.id)) return [];
			const summary = text(notice.body.summary);
			return summary
				? [
						{
							...base,
							updateId: `notice:${home.scope}/${notice.id}`,
							subject: firstLine(summary),
							consequence: text(notice.body.recommendation),
							reason: "escalation",
							itemId: null,
						},
					]
				: [];
		}
		if (notice.class === "alert" || notice.class === "digest") {
			const groups = Array.isArray(notice.body.groups) ? notice.body.groups.map(asRecord) : [];
			return groups
				.filter((group) => notice.class === "alert" || count(group.severity, 0) >= 4)
				.flatMap((group, index): DraftUpdate[] => {
					const subject = text(group.subject);
					if (!subject) return [];
					const repeated = count(group.count, 1);
					const messages = Array.isArray(group.messages) ? group.messages.map(asRecord) : [];
					const others = messages
						.map((entry) => text(entry.text))
						.filter((said) => said !== subject);
					const excerpt = text(asRecord(group.latest).excerpt);
					return [
						{
							...base,
							updateId: `notice:${home.scope}/${notice.id}/${index}`,
							subject: firstLine(subject),
							consequence: [
								...(others.length > 0
									? others.slice(0, 3)
									: excerpt.startsWith("{")
										? []
										: [excerpt]),
								...(repeated > 1 ? [`Reported ${repeated} times.`] : []),
							]
								.filter(Boolean)
								.join(" "),
							reason: "exception",
							itemId: null,
							source: text(group.from) || home.facts.name,
						},
					];
				});
		}
		const headline = text(notice.body.headline) || text(notice.body.subject);
		if (!headline) return [];
		const missionId = text(notice.body.missionId);
		return [
			{
				...base,
				updateId: `notice:${home.scope}/${notice.id}`,
				subject: firstLine(headline, 240),
				consequence: text(notice.body.prose) || text(notice.body.summary),
				reason: notice.class === "requested_briefing" ? "requested" : "changed",
				itemId: missionId ? `mission:${home.scope}/${missionId}` : null,
			},
		];
	});
	const failures = home.facts.missions.flatMap((mission): DraftUpdate[] =>
		mission.outcome === "failed"
			? [
					{
						updateId: `mission-failed:${home.scope}/${mission.id}/${mission.generation}`,
						revision: mission.revision,
						subject: firstLine(mission.brief),
						consequence: mission.summary ?? "The team could not finish this.",
						reason: "exception",
						scope,
						projectName,
						itemId: `mission:${home.scope}/${mission.id}`,
						threadId: mission.threadId as InboxUpdate["threadId"],
						source: "Hudson",
						occurredAt: mission.updatedAt,
						receivedAt: mission.updatedAt,
					},
				]
			: [],
	);
	const who = home.projectId === null ? "Your chief of staff" : "Your product manager";
	const muted = home.facts.muted.map(
		({ forMs, label, mutedAt, reason, ruleId }): DraftUpdate => ({
			updateId: `muted:${home.scope}/${ruleId}`,
			revision: mutedAt,
			subject: `${who} muted ${label} ${muteLength(forMs)}`,
			consequence: reason,
			reason: "exception",
			scope,
			projectName,
			itemId: null,
			threadId: seat,
			source: home.facts.name,
			occurredAt: mutedAt,
			receivedAt: mutedAt,
			muted: ruleId as NonNullable<InboxUpdate["muted"]>,
		}),
	);
	return [...muted, ...notices, ...failures];
}
