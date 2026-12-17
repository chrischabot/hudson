import type * as Html from "@effect/ui/html/Html";
import type { TeamPlan } from "@hudson/protocol/ssp/agents";
import type { InboxCoverage, InboxMember } from "@hudson/protocol/ssp/inbox";
import { clockLabel, relativeAge } from "@hudson/ui-logic/inbox";
import { otherMachine } from "./coverage.ts";
import type { InboxDetail, InboxViewData } from "./model.ts";
import { type Emit, sourceMark } from "./rows.ts";

const ROLE: Readonly<Record<InboxMember["role"], string>> = {
	orchestrator: "Coordinated by Hudson",
	builder: "Builder",
	integrator: "Combines the parts",
	reviewer: "Reviewer",
	specialist: "Specialist",
};
const STATE: Readonly<Record<InboxMember["state"], string>> = {
	waiting: "Waiting to start",
	working: "Working",
	asking: "Waiting for an answer",
	finished: "Finished",
	failed: "Didn’t finish",
	stopped: "Stopped",
};
const VERDICT: Readonly<Record<NonNullable<InboxMember["verdict"]>, string>> = {
	approved: "Approved",
	approved_with_caveats: "Approved, with notes",
	changes_requested: "Sent it back",
};
const QUIET_MS = 2 * 60_000;

const plainText = (text: string) => text.replace(/\b[0-9a-f]{40,}\b/gu, "this version");
const stateOf = ({ here, hold, state, verdict }: InboxMember) =>
	[
		verdict ? VERDICT[verdict] : hold === "queued" ? "Waiting for a free place" : STATE[state],
		here ? "" : "On another machine",
	]
		.filter(Boolean)
		.join(" · ");

function stageLine<Msg>(h: Html.H<Msg>, detail: InboxDetail, plan: TeamPlan, emit: Emit<Msg>) {
	const open = detail.item?.tab !== "closed";
	return [
		h.p.attr("data-slot", "inbox-stages").children(
			...plan.stages.flatMap((stage, index) => {
				const words = `${stage.count} × ${stage.name}`;
				return [
					index > 0 ? h.span.attr("aria-hidden", "true").children("→") : null,
					open
						? h.button
								.key(stage.stage)
								.attrs({
									type: "button",
									"data-slot": "inbox-stage",
									"data-agent-anchor": `team-${stage.stage}`,
									"aria-haspopup": "dialog",
									"aria-label": `${stage.stage === "build" ? "Build" : "Review"} with ${words}. Change`,
								})
								.on("click", () => emit({ kind: "team", id: stage.stage }))
								.children(
									stage.harness === "unknown"
										? null
										: sourceMark(
												h,
												{ kind: "agent", name: stage.name, harness: stage.harness, threadId: null },
												20,
											),
									words,
								)
						: h.span.key(stage.stage).children(words),
				];
			}),
			...(plan.showFirst ? [h.span.attr("aria-hidden", "true").children("→"), "You"] : []),
		),
		open && plan.stages.some(({ hold }) => hold === "offline")
			? h.p
					.attr("data-slot", "inbox-hold")
					.children("A computer in this team is offline. Its part starts when it’s back.")
			: null,
	];
}

function memberRow<Msg>(
	h: Html.H<Msg>,
	member: InboxMember,
	machine: string | undefined,
	emit: Emit<Msg>,
) {
	const state = [stateOf(member), machine].filter(Boolean).join(" · ");
	const lead = member.role === "orchestrator";
	const doing = lead ? ROLE.orchestrator : plainText(member.task) || ROLE[member.role];
	return h.li.key(member.threadId).children(
		h.button
			.attrs({
				type: "button",
				"data-slot": "inbox-member",
				"aria-label": lead
					? `Chat with the coordinator · ${state}`
					: `Chat with ${member.name} · ${ROLE[member.role]} · ${state}`,
				...(member.here ? {} : { disabled: "" }),
			})
			.on("click", () => emit({ kind: "member", id: member.threadId }))
			.children(
				sourceMark(
					h,
					{
						kind: "agent",
						name: member.name,
						harness: member.harness,
						threadId: member.threadId,
					},
					25,
				),
				h.span.children(
					h.strong.children(doing),
					member.result ? h.small.children(plainText(member.result)) : null,
				),
				lead && !machine ? null : h.small.children(lead ? machine : state),
			),
	);
}

function teamView<Msg>(
	h: Html.H<Msg>,
	detail: InboxDetail,
	coverage: InboxCoverage | null,
	emit: Emit<Msg>,
) {
	const { plan, team } = detail;
	if (team.length === 0 && plan === null) return null;
	const tab = detail.item?.tab;
	return h.details
		.key(`team-${tab}`)
		.attrs({ "data-slot": "inbox-team", ...(tab === "in_progress" ? { open: "" } : {}) })
		.children(
			h.summary.children("Team"),
			...(plan ? stageLine(h, detail, plan, emit) : []),
			h.ul.children(
				team.map((member) => memberRow(h, member, otherMachine(coverage, member.hostId), emit)),
			),
		);
}

export function progressView<Msg>(
	h: Html.H<Msg>,
	detail: InboxDetail,
	{ coverage, nowMs }: Pick<InboxViewData, "coverage" | "nowMs">,
	emit: Emit<Msg>,
) {
	if (detail.item?.tab !== "in_progress") return teamView(h, detail, coverage, emit);
	const last = Math.max(
		detail.item.updatedAt,
		...detail.activity.map((line) => line.at),
		...detail.team.map((member) => member.lastAt ?? 0),
	);
	const quiet = nowMs - last > QUIET_MS;
	return [
		detail.activity.length > 0
			? h.ol
					.attrs({ "data-slot": "inbox-activity", "aria-label": "What has happened so far" })
					.children(
						detail.activity.map((line, index) => {
							const first = detail.activity[index - 1]?.threadId !== line.threadId;
							return h.li
								.key(line.key)
								.children(
									first
										? h.small.children(h.span.children(line.who), ` ${clockLabel(line.at, nowMs)}`)
										: null,
									line.text ? h.p.children(line.text) : null,
									line.work.length > 0
										? h.small.children(
												line.work
													.map((part, i) => (i === 0 ? part : part.toLowerCase()))
													.join(", "),
											)
										: null,
								);
						}),
					)
			: null,
		h.p.attrs({ "data-slot": "inbox-working", role: "status" }).children(
			h.span.attrs({
				"data-slot": "inbox-dots",
				"data-quiet": String(quiet),
				"aria-hidden": "true",
			}),
			h.strong.children(quiet ? "No news yet" : "Working"),
			` ${quiet ? "Last update " : ""}${relativeAge(last, nowMs).toLowerCase()}`,
		),
		teamView(h, detail, coverage, emit),
	];
}
