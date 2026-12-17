import type * as Html from "@effect/ui/html/Html";
import type { InboxActor, InboxItem, InboxPriority } from "@hudson/protocol/ssp/inbox";
import { type IconName, renderIcon } from "@hudson/ui";
import { relativeAge } from "@hudson/ui-logic/inbox";
import { HARNESSES } from "../agents/names.ts";
import type { InboxEvent, InboxViewData } from "./model.ts";

export type Emit<Msg> = (event: InboxEvent) => Msg;

const LEVEL_NAMES = ["Low", "Normal", "High", "Urgent"] as const;
export const levelName = (priority: InboxPriority) => LEVEL_NAMES[priority.level - 1] ?? "Normal";

const MARKS: Readonly<Record<string, { readonly icon?: IconName; readonly letter?: string }>> = {
	codex: { icon: "terminal" },
	claude: { letter: "C" },
	antigravity: { letter: "A" },
	native: { letter: "H" },
};

export function sourceMark<Msg>(h: Html.H<Msg>, actor: InboxActor, size = 25) {
	const mark =
		actor.kind === "manager"
			? { icon: "project" as const }
			: actor.kind === "chief"
				? { icon: "salver" as const }
				: actor.kind === "person"
					? { letter: actor.name.slice(0, 1).toUpperCase() }
					: (MARKS[actor.harness] ?? { letter: actor.name.slice(0, 1).toUpperCase() });
	return h.span
		.attrs({
			"data-slot": "inbox-mark",
			"data-source": actor.kind === "agent" ? actor.harness : actor.kind,
			"aria-hidden": "true",
		})
		.style({ width: `${size}px`, height: `${size}px` })
		.children(
			mark.icon !== undefined ? renderIcon(h, mark.icon, { size: 14 }) : (mark.letter ?? ""),
		);
}

export function priorityBars<Msg>(h: Html.H<Msg>, priority: InboxPriority) {
	return h.svg
		.attrs({
			viewBox: "0 0 20 14",
			width: "20",
			height: "14",
			"data-slot": "inbox-bars",
			"aria-hidden": "true",
		})
		.children(
			[4, 7, 10, 14].map((height, index) =>
				h.rect.attrs({
					x: String(index * 5.5),
					y: String(14 - height),
					width: "3.5",
					height: String(height),
					rx: "1",
					"data-on": index < priority.level ? "true" : "false",
				}),
			),
		);
}

const sourceLabel = (item: InboxItem) =>
	item.actor.kind === "manager"
		? `Open your product manager for ${item.projectName ?? "this project"}`
		: item.actor.kind === "chief"
			? "Open Chief"
			: item.actor.kind === "orchestrator"
				? `See the team working on ${item.subject}`
				: `Chat with ${item.actor.name} about ${item.subject}`;

// invariant(mission-control-09): a team's row carries the agents doing the work. The team itself, and who coordinates it, is one press away.
const workersOf = ({ actor, sources }: InboxItem): InboxActor => {
	const outside = sources.filter((source) => source !== "native");
	const harness = outside.at(-1);
	return actor.kind !== "orchestrator" || harness === undefined
		? actor
		: {
				...actor,
				kind: "agent",
				harness,
				name: outside.map((source) => HARNESSES[source] ?? source).join(", "),
			};
};

function row<Msg>(h: Html.H<Msg>, item: InboxItem, data: InboxViewData, emit: Emit<Msg>) {
	const settled = data.settled.has(item.itemId);
	const who = workersOf(item);
	const unread = item.unseen && !settled;
	const status = settled && item.tab === "needs_you" ? "Already handled" : item.status;
	const age = relativeAge(item.readyAt, data.nowMs);
	const describe = [
		who.name,
		item.ask === item.subject ? "" : item.ask,
		item.projectName ?? "Personal",
		`${levelName(item.priority)} priority. ${item.priority.reason}`,
		status,
		age,
		unread ? "Not read yet" : "",
	]
		.filter(Boolean)
		.map((part) => (/[.?!…]$/u.test(part) ? part : `${part}.`))
		.join(" ");
	return h.li
		.key(item.itemId)
		.attrs({
			"data-slot": "inbox-row",
			"data-item-id": item.itemId,
			"data-unread": unread ? "true" : "false",
			"data-settled": settled ? "true" : "false",
		})
		.children(
			h.span.attrs({ "data-slot": "inbox-dot", "aria-hidden": "true" }),
			h.button
				.attrs({
					type: "button",
					"data-slot": "inbox-source",
					"aria-label": sourceLabel(item),
					title: sourceLabel(item),
				})
				.on("click", () => emit({ kind: "source", id: item.itemId }))
				.children(sourceMark(h, who)),
			h.span.attrs({ "data-slot": "inbox-actor", "aria-hidden": "true" }).children(who.name),
			h.span.attr("data-slot", "inbox-middle").children(
				h.button
					.attrs({
						type: "button",
						"data-slot": "inbox-subject",
						"aria-description": describe,
					})
					.on("click", () => emit({ kind: "open", id: item.itemId }))
					.children(item.subject),
				h.span
					.attrs({ "data-slot": "inbox-preview", "aria-hidden": "true" })
					.children(item.ask === item.subject ? "" : item.ask),
			),
			h.span.attrs({ "data-slot": "inbox-status", "aria-hidden": "true" }).children(status),
			h.span
				.attrs({
					"data-slot": "inbox-priority",
					title: item.priority.reason,
					"aria-hidden": "true",
				})
				.children(item.tab === "needs_you" ? priorityBars(h, item.priority) : null),
			h.time
				.attrs({
					"data-slot": "inbox-age",
					datetime: new Date(item.readyAt).toISOString(),
					title: new Date(item.readyAt).toLocaleString(),
					"aria-hidden": "true",
				})
				.children(age),
		);
}

export const inboxRows = <Msg>(
	h: Html.H<Msg>,
	items: readonly InboxItem[],
	data: InboxViewData,
	emit: Emit<Msg>,
	label: string,
) =>
	h.ul
		.attrs({ "data-slot": "inbox-rows", "aria-label": label })
		.children(items.map((item) => row(h, item, data, emit)));

export function iconButton<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly icon: IconName;
		readonly label: string;
		readonly onPress: Msg;
		readonly disabled?: boolean;
		readonly round?: boolean;
		readonly expanded?: boolean;
		readonly slot?: string;
		readonly focus?: string;
	},
) {
	return h.button
		.attrs({
			type: "button",
			"data-slot": options.slot ?? "inbox-icon-button",
			"data-round": options.round ? "true" : "false",
			"aria-label": options.label,
			title: options.label,
			...(options.focus ? { "data-document-focus": options.focus } : {}),
			...(options.disabled ? { disabled: "" } : {}),
			...(options.expanded !== undefined
				? { "aria-expanded": options.expanded ? "true" : "false" }
				: {}),
		})
		.on("click", () => options.onPress)
		.children(renderIcon(h, options.icon, { size: 17, strokeWidth: 1.6 }));
}

export const historyButtons = <Msg>(h: Html.H<Msg>, data: InboxViewData, emit: Emit<Msg>) => [
	iconButton(h, {
		icon: "chevron-left",
		label: "Back",
		disabled: !data.canBack,
		onPress: emit({ kind: "back" }),
	}),
	iconButton(h, {
		icon: "chevron-right",
		label: "Forward",
		disabled: !data.canForward,
		onPress: emit({ kind: "forward" }),
	}),
];
