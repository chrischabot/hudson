import type * as Html from "@effect/ui/html/Html";
import type { SetupState } from "@hudson/protocol/frontstage";
import { Badge, renderIcon } from "@hudson/ui";

const ROLE_LABELS: Readonly<Record<string, string>> = {
	chief: "Chief of staff",
	manager: "Project manager",
	ops: "Housekeeping",
	housekeeping: "Housekeeping",
	janitor: "Housekeeping",
	researcher: "Researcher",
	"support-lead": "Support lead",
	reviewer: "Reviewer",
	accountant: "Accountant",
	"backend-engineer": "Backend engineer",
	designer: "Designer",
	planner: "Planner",
	writer: "Writer",
	analyst: "Analyst",
	mission: "Mission",
};
export const roleLabel = (role: string) =>
	ROLE_LABELS[role] ?? role.charAt(0).toUpperCase() + role.slice(1).replaceAll("-", " ");

const INSPECTION_LABELS: Readonly<Record<string, string>> = {
	mission_progress: "mission progress",
	review_evidence: "review evidence",
	backup_proof: "backup proofs",
	support_queue: "the support queue",
	research_sources: "research sources",
	account_reconciliation: "account reconciliations",
};
const SETUP_STATE_LABELS: Readonly<Record<SetupState["state"], string>> = {
	preview: "Draft",
	confirmed: "Starting",
	active: "Active",
};
const CONSENT_LABELS: Readonly<Record<string, string>> = {
	merchant: "Merchant",
	recipients: "Recipients",
	fields: "Shared details",
	body: "Request",
	terms: "Terms",
	currency: "Currency",
	limit: "Seats",
	expiresMs: "Expires",
};

const clock = (minutes: number) =>
	`${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
const cadence = (minutes: number) =>
	minutes === 10080
		? "weekly"
		: minutes === 1440
			? "daily"
			: minutes === 720
				? "twice a day"
				: minutes % 1440 === 0
					? `every ${minutes / 1440} days`
					: minutes === 60
						? "hourly"
						: minutes % 60 === 0
							? `every ${minutes / 60} hours`
							: `every ${minutes} minutes`;
const listing = (items: readonly string[]) =>
	items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

function watchSummary(watch: SetupState["card"]["watches"][number]) {
	const when = watch.timesUtc
		? `daily at ${watch.timesUtc.map(clock).join(" and ")} UTC`
		: cadence(watch.intervalMinutes);
	const filters = watch.filters?.length
		? ` Only items where ${listing(watch.filters.map((f) => `${f.attribute} ${f.test === "eq" ? "is" : f.test === "gte" ? "is at least" : "is at most"} ${f.value}`))}.`
		: "";
	return `Checks ${watch.domain.replaceAll("_", " ")} ${when}, up to ${watch.limit} items each time.${filters}`;
}

export function roomAction<Msg>(
	h: Html.H<Msg>,
	id: string,
	label: string,
	value = "",
	variant: "ghost" | "outline" | "primary" | "destructive" = "outline",
) {
	return h.button
		.attrs({
			type: "button",
			"data-room-action": id,
			"data-room-value": value,
			"data-slot": "room-action-button",
			"data-variant": variant,
		})
		.children(label);
}

function setupCard<Msg>(h: Html.H<Msg>, setup: SetupState) {
	const { card } = setup;
	const meta = (text: string) => h.p.attr("data-slot", "drawer-card-meta").children(text);
	return h.article.attr("data-slot", "setup-card").children(
		h.div.attr("data-slot", "drawer-card-header").children(
			h.h3.children(card.name),
			Badge(h, {
				variant: setup.state === "active" ? "secondary" : "outline",
				children: SETUP_STATE_LABELS[setup.state],
			}),
		),
		h.ul
			.attrs({ "aria-label": "Proposed team", "data-slot": "setup-roles-list" })
			.children(card.roles.map((r) => h.li.children(`${roleLabel(r.role)} · ${r.family}`))),
		card.watches.map((w) => meta(watchSummary(w))),
		meta(
			`Hudson checks running work every ${card.sweepMinutes} minutes and follows up on anything quiet for ${card.idleMinutes} minutes. The team may inspect ${listing(card.inspections.map((i) => INSPECTION_LABELS[i] ?? i.replaceAll("_", " ")))}.`,
		),
		meta(
			"Nothing is preauthorized to spend money. Payments, outbound messages and disclosures wait for your approval.",
		),
		card.lectureConsent
			? h.section
					.attrs({
						"aria-label": "Bounded lecture authorization",
						"data-slot": "drawer-card",
					})
					.children(
						h.h4.children("Free lectures only"),
						...Object.entries(card.lectureConsent).map(([k, v]) =>
							meta(
								`${CONSENT_LABELS[k] ?? k}: ${
									k === "expiresMs"
										? new Date(Number(v)).toUTCString()
										: Array.isArray(v)
											? v.join(", ")
											: String(v)
								}`,
							),
						),
					)
			: null,
		card.omittedAuthority?.map((request) =>
			h.p.attr("data-slot", "setup-note").children(`Authority not granted: ${request}`),
		),
		card.clarifications?.map((question) =>
			h.p.attrs({ role: "status", "data-slot": "setup-note" }).children(question),
		),
		card.clarifications?.length
			? null
			: h.div
					.attr("data-slot", "drawer-row-actions")
					.children(
						setup.state === "active"
							? roomAction(h, "open-project", "Open project", card.id, "primary")
							: roomAction(
									h,
									"activate",
									setup.state === "confirmed" ? "Finish activation" : "Activate project",
									card.id,
									"primary",
								),
					),
	);
}

export function setupModal<Msg>(
	h: Html.H<Msg>,
	data: { readonly setup?: SetupState | null; readonly setupError?: string },
) {
	const { setup } = data;
	return h.div.attrs({ "data-slot": "setup-modal-backdrop" }).children(
		h.div
			.attrs({
				role: "dialog",
				"aria-modal": "true",
				"aria-label": "New project",
				"data-slot": "setup-modal",
			})
			.children(
				h.header.attr("data-slot", "setup-modal-header").children(
					h.h2.children("New project"),
					h.button
						.attrs({
							type: "button",
							"data-slot": "dialog-close",
							"data-room-action": "close-setup",
							"aria-label": "Close new project dialog",
							title: "Close",
						})
						.children(renderIcon(h, "close", { size: 16 })),
				),
				h.div.attr("data-slot", "setup-modal-body").children(
					h.label.attr("data-slot", "setup-field").children(
						h.span
							.attr("data-slot", "setup-field-label")
							.children("Describe the project in one paragraph"),
						h.textarea.attrs({
							maxlength: "2048",
							"data-project-goal": "",
							"data-slot": "setup-textarea",
							"aria-describedby": "setup-goal-hint",
							placeholder: "What do you want to work on, and how often should Hudson check in?",
							rows: "4",
						}),
						h.span
							.attrs({ id: "setup-goal-hint", "data-slot": "drawer-card-meta" })
							.children("You will see the proposed team before anything starts."),
					),
					setup ? setupCard(h, setup) : null,
					data.setupError
						? h.p
								.attrs({ role: "alert", "data-slot": "room-inline-alert" })
								.children(data.setupError)
						: null,
				),
				h.footer
					.attr("data-slot", "setup-modal-footer")
					.children(
						roomAction(
							h,
							"close-setup",
							setup?.state === "active" ? "Close" : "Cancel",
							"",
							"ghost",
						),
						roomAction(h, "preview", "Preview setup", "", setup ? "outline" : "primary"),
					),
			),
	);
}
