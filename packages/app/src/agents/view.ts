import type * as Html from "@effect/ui/html/Html";
import { HudsonTeamProposalCardView } from "@hudson/elements/ui-spec-view";
import type { HarnessKind, ThinkingLevel } from "@hudson/protocol/harness-models";
import type { TeamProposalCardProps } from "@hudson/shared/ui-catalog";
import { renderIcon } from "@hudson/ui";
import { sourceMark } from "../inbox/rows.ts";
import { agentChoices, type Choice, pickerSections, type Section } from "./choices.ts";
import type { PickerData } from "./model.ts";
import { EFFORTS, HARNESSES } from "./names.ts";

type PickerEmit<Msg> = (event: { readonly name: string; readonly value?: string }) => Msg;

const FRESH = "Starts fresh";
// invariant(02-agent-runner §2.1): Antigravity never receives what was said to another model, so the picker says so before the switch.
const startsFresh = (data: PickerData, harness: string | undefined) =>
	data.carriesOver && harness === "antigravity";

function consent<Msg>(h: Html.H<Msg>, choice: Choice, data: PickerData, emit: PickerEmit<Msg>) {
	const connection = choice.source?.entry.connection;
	const answer = (name: string, label: string) =>
		h.button
			.attrs({
				type: "button",
				"data-slot": name === "allow" ? "agent-yes" : "agent-once",
				...(data.busy ? { disabled: "" } : {}),
			})
			.on("click", () => emit({ name, value: choice.key }))
			.children(label);
	return h.div
		.attrs({ "data-slot": "agent-consent", role: "group", "aria-labelledby": "agent-consent" })
		.children(
			h.strong
				.attrs({ id: "agent-consent", tabindex: "-1" })
				.children(`Can ${choice.account} work on this?`),
			h.p.children(
				[
					"It gets the brief and the files for this step.",
					connection?.isolation === "advisory"
						? `It can also read other files on ${connection.hostName} while it works.`
						: "",
				]
					.filter(Boolean)
					.join(" "),
			),
			h.div.children(
				answer("allow", "Yes, for this project"),
				answer("allow-once", "Just this once"),
			),
		);
}

function choiceRow<Msg>(
	h: Html.H<Msg>,
	choice: Choice,
	section: Section,
	data: PickerData,
	first: boolean,
	emit: PickerEmit<Msg>,
) {
	const on = data.current === choice.key;
	const off = choice.trouble !== "";
	const fresh = startsFresh(data, choice.harness) ? FRESH : "";
	const flat = section.title === "" || section.key === "favorites";
	const below = flat ? [choice.account, choice.trouble, fresh].filter(Boolean).join(" · ") : "";
	return h.li
		.key(`${section.key}:${choice.key}`)
		.attrs({
			"data-slot": "agent-row",
			"data-choice": choice.key,
			"data-on": String(on),
			"data-first": String(first),
		})
		.children(
			h.button
				.attrs({
					type: "button",
					"data-slot": "agent-choice",
					"aria-label": [choice.model, choice.account, choice.trouble, fresh]
						.filter(Boolean)
						.join(", "),
					...(on ? { "aria-current": "true" } : {}),
					...(off || data.busy ? { "aria-disabled": "true" } : {}),
				})
				.on("click", () => emit({ name: "choose", value: choice.key }))
				.children(
					sourceMark(
						h,
						{ kind: "agent", name: choice.model, harness: choice.harness, threadId: null },
						24,
					),
					h.span.children(h.strong.children(choice.model), below ? h.small.children(below) : null),
					on ? renderIcon(h, "check", { size: 16 }) : null,
				),
			choice.source === null
				? null
				: h.button
						.attrs({
							type: "button",
							"data-slot": "agent-star",
							"aria-label": `Favorite ${choice.model}, ${choice.account}`,
							"aria-pressed": choice.favorite ? "true" : "false",
						})
						.on("click", () => emit({ name: "star", value: choice.key }))
						.children(renderIcon(h, "star", { size: 16 })),
			on && choice.efforts.length > 1 && !off
				? h.label.attr("data-slot", "agent-effort").children(
						"Effort",
						h.select
							.key(data.effort)
							.attrs({ "aria-label": `Effort for ${choice.model}` })
							.on("change", ({ value }) => emit({ name: "effort", value }))
							.children(
								(["", ...choice.efforts] as readonly string[]).map((effort) =>
									h.option
										.attrs({ value: effort, ...(effort === data.effort ? { selected: "" } : {}) })
										.children(effort === "" ? "Auto" : (EFFORTS[effort] ?? effort)),
								),
							),
					)
				: null,
			data.asking === choice.key ? consent(h, choice, data, emit) : null,
		);
}

function filterMenu<Msg>(h: Html.H<Msg>, data: PickerData, emit: PickerEmit<Msg>) {
	const { filters } = data;
	const seen = data.accounts
		.map((entry) => entry.connection)
		.filter((connection) => connection.state !== "missing");
	const harnesses = [...new Set(seen.map((connection) => connection.harness))];
	const hosts = new Map(seen.map((connection) => [connection.hostId, connection.hostName]));
	const toggle = (value: string, label: string, on: boolean) =>
		h.button
			.key(value)
			.attrs({ type: "button", "aria-pressed": on ? "true" : "false" })
			.on("click", () => emit({ name: "filter", value }))
			.children(label);
	return h.div
		.attrs({ "data-slot": "agent-filters", role: "group", "aria-label": "Filter" })
		.children(
			toggle("ready", "Ready now", filters.ready),
			harnesses.length > 1
				? harnesses.map((harness) =>
						toggle(
							`harness:${harness}`,
							HARNESSES[harness] ?? harness,
							filters.harness === harness,
						),
					)
				: null,
			hosts.size > 1
				? [...hosts].map(([id, name]) => toggle(`host:${id}`, name, filters.host === id))
				: null,
		);
}

export function AgentPickerView<Msg>(
	h: Html.H<Msg>,
	options: { readonly data: PickerData; readonly emit: PickerEmit<Msg> },
) {
	const { data, emit } = options;
	const sections = pickerSections(data);
	const found = sections.flatMap((section) => section.choices);
	const searching = data.query.trim() !== "";
	const filtered =
		data.filters.ready || data.filters.harness !== null || data.filters.host !== null;
	const usable = found.find((choice) => choice.trouble === "");
	const { height, left, top } = data.place;
	return h.div.attr("data-slot", "agent-layer").children(
		h.div
			.attrs({ "data-slot": "agent-shade", "aria-hidden": "true" })
			.on("click", () => emit({ name: "close" })),
		h.div
			.attrs({
				"data-slot": "agent-picker",
				role: "dialog",
				"aria-modal": "true",
				"aria-labelledby": "agent-picker-title",
				"aria-busy": data.busy ? "true" : "false",
			})
			.style({ "--left": `${left}px`, "--top": `${top}px`, "--height": `${height}px` })
			.children(
				h.header.children(
					h.h2.attr("id", "agent-picker-title").children(data.title),
					h.button
						.attrs({ type: "button", "aria-label": "Close", "data-slot": "agent-close" })
						.on("click", () => emit({ name: "close" }))
						.children(renderIcon(h, "close", { size: 16 })),
					data.note ? h.p.children(data.note) : null,
				),
				h.div.attr("data-slot", "agent-search").children(
					renderIcon(h, "search", { size: 16 }),
					h.input
						.attrs({
							type: "search",
							"aria-label": "Find a model",
							placeholder: "Find a model",
							autocomplete: "off",
							spellcheck: "false",
							"aria-controls": "agent-list",
						})
						.value(data.query)
						.on("input", ({ value }) => emit({ name: "query", value })),
					h.button
						.attrs({
							type: "button",
							"data-slot": "agent-filter-toggle",
							"aria-label": "Filter",
							"aria-expanded": data.filtersOpen ? "true" : "false",
							"data-on": String(filtered),
						})
						.on("click", () => emit({ name: "filters" }))
						.children(renderIcon(h, "sliders", { size: 16 })),
				),
				data.filtersOpen ? filterMenu(h, data, emit) : null,
				h.div.attrs({ "data-slot": "agent-list", id: "agent-list" }).children(
					data.status === "loading" && data.accounts.length === 0
						? h.p.attr("role", "status").children("Checking your agents…")
						: null,
					data.status === "failed"
						? h.p.children(
								"Couldn’t check your agents. ",
								h.button
									.attrs({ type: "button", "data-slot": "agent-link" })
									.on("click", () => emit({ name: "retry" }))
									.children("Try again"),
							)
						: null,
					sections.map((section) =>
						h.section.key(section.key).children(
							section.title
								? h.h3.children(
										section.title,
										section.trouble
											? h.span.children(
													section.trouble,
													section.signIn
														? h.button
																.attrs({
																	type: "button",
																	"data-slot": "agent-link",
																	"aria-label": `Sign in to ${section.title}`,
																})
																.on("click", () => emit({ name: "settings" }))
																.children("Sign in")
														: null,
												)
											: startsFresh(data, section.choices[0]?.harness)
												? h.span.children(FRESH)
												: null,
									)
								: null,
							section.choices.length > 0
								? h.ul.children(
										section.choices.map((choice) =>
											choiceRow(h, choice, section, data, searching && choice === usable, emit),
										),
									)
								: null,
						),
					),
					found.length === 0 && data.status !== "loading" && (searching || filtered)
						? h.p.children(
								"No match. ",
								h.button
									.attrs({ type: "button", "data-slot": "agent-link" })
									.on("click", () => emit({ name: "clear" }))
									.children("Show all"),
							)
						: null,
				),
				h.footer.children(
					h.p.attrs({ role: "alert" }).children(data.message),
					h.button
						.attrs({ type: "button", "data-slot": "agent-link" })
						.on("click", () => emit({ name: "settings" }))
						.children("Add an account"),
				),
				h.p
					.attrs({ role: "status", "data-slot": "agent-count" })
					.children(
						searching && data.status === "ready"
							? `${found.length} ${found.length === 1 ? "match" : "matches"}`
							: "",
					),
			),
	);
}

export interface ProposalAgentSelection {
	readonly roleId: string;
	readonly hostId: string;
	readonly harness: HarnessKind;
	readonly profileId: string;
	readonly generation: number;
	readonly model: string;
	readonly effort?: ThinkingLevel | undefined;
}

export function applyProposalRoleChoice(
	proposal: TeamProposalCardProps,
	roleId: string,
	data: PickerData,
	choiceKeyValue: string,
	effortOverride?: string,
): TeamProposalCardProps {
	const found = agentChoices(data.accounts, data.favorites)
		.flatMap((group) => group.choices)
		.find((c) => c.key === choiceKeyValue);
	const source = found?.source;
	if (!found) return proposal;
	return {
		...proposal,
		roles: proposal.roles.map((role) => {
			if (role.id !== roleId) return role;
			const effort = (
				effortOverride && found.efforts.includes(effortOverride as ThinkingLevel)
					? effortOverride
					: role.effort
			) as ThinkingLevel | undefined;
			if (!source) {
				const { effort: _drop, ...rest } = role;
				return { ...rest, harness: "native", model: "default" };
			}
			return {
				...role,
				harness: source.entry.connection.harness,
				model: source.slug,
				...(effort ? { effort } : {}),
			};
		}),
	};
}

export function TeamProposalCardWithPicker<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly proposal: TeamProposalCardProps;
		readonly activePicker?: { readonly roleId: string; readonly data: PickerData } | undefined;
		readonly onPickAgent: (payload: {
			readonly proposalId: string;
			readonly roleId: string;
			readonly anchor: string;
		}) => Msg;
		readonly onLaunch: (proposal: TeamProposalCardProps) => Msg;
		readonly onPickerEvent: PickerEmit<Msg>;
	},
) {
	return h.div.attr("data-slot", "team-proposal-picker-host").children(
		HudsonTeamProposalCardView(h, {
			key: `team-proposal:${options.proposal.proposalId}`,
			props: { proposal: options.proposal },
			onEmit: {
				PickAgent: (payload) => options.onPickAgent(payload),
				Launch: ({ proposal }) => options.onLaunch(proposal),
			},
		}),
		options.activePicker
			? AgentPickerView(h, {
					data: options.activePicker.data,
					emit: options.onPickerEvent,
				})
			: null,
	);
}
