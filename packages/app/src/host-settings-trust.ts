import type * as Html from "@effect/ui/html/Html";
import type * as View from "@effect/ui/View";
import { Badge, Button, Card, Empty } from "@hudson/ui";
import type { SettingsScreenId } from "@hudson/ui-logic";
import {
	action,
	asRec,
	choose,
	confirmAction,
	form,
	type Live,
	list,
	type Rec,
	sentence,
	str,
	table,
	text,
	when,
} from "./host-screen-fields.ts";

type Node<Msg> = View.Input<Msg>;

const RAILS = [
	["web_stripe_link_vcard", "Virtual card"],
	["owner_chrome_saved", "Saved browser card"],
	["1password_card", "1Password card"],
	["vault_card", "Vault card"],
] as const;
export const OWNED = new Set(["owner", "project", "role"]);
const APPROVAL_KINDS: Readonly<Record<string, string>> = {
	spend: "Spending",
	send: "Sending messages",
	action: "Tool actions",
};
const APPROVAL_SOURCES: Readonly<Record<string, string>> = {
	settings: "Settings",
	hire_notice: "Hire notice",
	suggestion: "Suggestion",
	guard_suggestion: "Suggestion",
	card: "Your answer",
};
const PROVIDERS: Readonly<Record<string, string>> = {
	"1password_desktop": "1Password app",
	"1password_service_account": "1Password service account",
	hudson_vault: "Hudson vault",
};
const SCOPES: Readonly<Record<string, string>> = {
	bundled: "Built in",
	owner: "Yours",
	project: "Project",
	role: "Role",
};

export function railOrder(p: Rec): readonly string[] {
	const saved = Array.isArray(p.railOrder) ? p.railOrder.map((r) => str(r)) : [];
	return [
		...saved.filter((r) => RAILS.some(([id]) => id === r)),
		...RAILS.map(([id]) => id).filter((id) => !saved.includes(id)),
	];
}

export function trustSettingsView<Msg>(
	h: Html.H<Msg>,
	screenId: SettingsScreenId,
	state: Live,
): Node<Msg> {
	const d = state.data;
	switch (screenId) {
		case "payments":
			return paymentsView(h, asRec(d.payments));
		case "preauthorisations":
			return approvalsView(h, d);
		case "projects": {
			const projects = list(asRec(d.projects).projects);
			return Card(h, {
				title: "Projects",
				description: projects.length ? "Projects Hudson is running for you." : undefined,
				children: projects.length
					? table(
							h,
							"Projects",
							["Project", "Status", "Updated", ""],
							projects.map((p) => {
								const name = str(p.name) || "Untitled project";
								return [
									name,
									sentence(str(p.status, "active")),
									when(p.updatedAtMs),
									action(h, "project-open", `Open ${name}`, str(p.projectId), "ghost"),
								];
							}),
							"",
						)
					: Empty(h, {
							icon: "folder",
							title: "No projects yet",
							description: "Start one with New project under Projects in the sidebar.",
						}),
			});
		}
		case "tools":
			return toolsView(h, d, state.confirm);
		default:
			return null;
	}
}

function paymentsView<Msg>(h: Html.H<Msg>, p: Rec) {
	const order = railOrder(p);
	const known = new Map(
		list(p.rails)
			.filter((r) => str(r.state) !== "unknown")
			.map((r) => [str(r.rail), sentence(r.state)] as const),
	);
	return Card(h, {
		title: "Payments",
		description:
			"When Hudson buys something for you, it tries these payment methods in this order.",
		children: [
			h.ol.attrs({ "data-slot": "payment-rail-order", "aria-label": "Payment order" }).children(
				order.map((rail, i) => {
					const label = RAILS.find(([id]) => id === rail)?.[1] ?? sentence(rail);
					const move = (by: -1 | 1, word: "up" | "down") =>
						Button(h, {
							variant: "ghost",
							size: "sm",
							children: word === "up" ? "Up" : "Down",
						}).attrs({
							"data-screen-action": "payments-move",
							"data-screen-value": JSON.stringify({ rail, by }),
							"aria-label": `Move ${label} ${word}`,
						});
					return h.li
						.key(rail)
						.attr("data-rail", rail)
						.children(
							h.span.children(`${i + 1}. ${label}`),
							known.has(rail) ? Badge(h, { variant: "outline", children: known.get(rail) }) : null,
							h.span
								.attr("data-slot", "payment-rail-moves")
								.children(
									i > 0 ? move(-1, "up") : null,
									i < order.length - 1 ? move(1, "down") : null,
								),
						);
				}),
			),
			p.customOrder === true ? action(h, "payments-reset", "Use the default order") : null,
		],
	});
}

function approvalsView<Msg>(h: Html.H<Msg>, d: Live["data"]) {
	const preauths = list(asRec(d.preauths).preauths);
	const notices = list(asRec(d.notices).notices);
	const projects = new Map(
		list(asRec(d.projects).projects).map((p) => [str(p.projectId), str(p.name)] as const),
	);
	const stats = asRec(d.guardStats);
	const counters = asRec(stats.counters);
	const suggestions = list(stats.suggestions);
	const confirmations = list(stats.confirmations);
	const refusals = list(stats.refusals);
	const answers = asRec(counters.answers);
	const totalConfirmations = Object.values(asRec(counters.confirmations)).reduce<number>(
		(sum, count) => sum + Number(count ?? 0),
		0,
	);
	const kindLabel = (kind: unknown) => APPROVAL_KINDS[str(kind)] ?? sentence(kind);
	return h.div.children(
		Card(h, {
			title: "Standing approvals",
			description: "Things Hudson may do without asking you first each time.",
			children: [
				table(
					h,
					"Standing approvals",
					["Approval", "Covers", "Added from", ""],
					preauths.map((p) => [
						str(p.statement),
						kindLabel(p.kind),
						APPROVAL_SOURCES[str(asRec(p.source).kind)] ?? sentence(asRec(p.source).kind),
						action(h, "preauth-remove", "Remove", str(p.id), "ghost").attr(
							"aria-label",
							`Remove ${str(p.statement)}`,
						),
					]),
					"No standing approvals yet. Hudson asks before it spends, sends or acts.",
				),
				h.h4.children("Add an approval"),
				form(
					h,
					"preauth-add",
					"Add approval",
					[
						choose(h, "Covers", "kind", Object.entries(APPROVAL_KINDS), "spend"),
						text(h, "What Hudson may do", "statement", "", {
							placeholder: "Book train tickets up to €80",
						}),
						h.div.attr("data-preauth-fields", "spend").children(
							text(h, "Only at these shops (optional, comma separated)", "merchants", "", {
								placeholder: "ns.nl",
							}),
							text(h, "Most per purchase (optional)", "perAction", "", {
								inputmode: "decimal",
								placeholder: "80",
							}),
							text(h, "Currency", "currency", "EUR", { maxlength: "3", autocomplete: "off" }),
						),
						h.div
							.attr("data-preauth-fields", "send")
							.children(
								text(h, "Only to these people (optional, comma separated)", "recipients"),
								text(h, "Only on this channel (optional)", "channel"),
							),
						h.div.attr("data-preauth-fields", "action").children(
							text(h, "Only these tools (optional)", "pattern", "", {
								placeholder: "calendar.*",
							}),
						),
					],
					"",
					"spend",
				),
			],
		}),
		Card(h, {
			title: "Hire notices",
			description:
				"What new staff asked to be allowed to do when they were hired. Preauthorise one to approve it.",
			children: notices.length
				? notices.map((n) => {
						const role = sentence(n.roleId);
						const project = projects.get(str(n.projectId)) || "a project";
						return h.article
							.key(str(n.noticeId))
							.attrs({
								"aria-label": `Hire notice from ${role} on ${project}`,
								"data-hire-notice": str(n.noticeId),
							})
							.children(
								h.h4.children(`${role} · ${project}`),
								h.ul.children(
									list(n.requests).map((r) =>
										h.li.children(`${kindLabel(r.kind)}: ${str(r.statement)}`),
									),
								),
								n.authorised === true
									? Badge(h, { variant: "secondary", children: "Preauthorised" })
									: action(
											h,
											"hire-notice-approve",
											"Preauthorise",
											{ projectId: n.projectId, staffId: n.staffId, noticeId: n.noticeId },
											"default",
										),
							);
					})
				: Empty(h, {
						icon: "shield",
						title: "No hire notices",
						description: "They appear here when a project hires staff who need your approval.",
					}),
		}),
		Card(h, {
			title: "Suggested approvals",
			description: "Things you keep approving, which you can turn into standing approvals.",
			children: suggestions.length
				? suggestions.map((s) => {
						const preauth = asRec(s.preauth);
						const preauthId = str(preauth.id);
						return h.article
							.key(preauthId)
							.attrs({
								"aria-label": `Suggested approval: ${str(preauth.statement)}`,
								"data-guard-suggestion": preauthId,
							})
							.children(
								h.h4.children(`${kindLabel(preauth.kind)} · approved ${str(s.count, "0")} times`),
								h.p.children(str(preauth.statement)),
								action(h, "suggestion-approve", "Preauthorise", preauth, "default"),
							);
					})
				: Empty(h, { icon: "shield", title: "No suggestions yet" }),
		}),
		Card(h, {
			title: "Recent checks",
			description: `${Number(counters.toolCalls ?? 0)} tool calls · ${totalConfirmations} confirmations (${Number(answers.allow ?? 0)} allowed, ${Number(answers.deny ?? 0)} denied) · ${refusals.length} blocked`,
			children: [
				table(
					h,
					"Recent confirmations",
					["When", "Action", "Asked by", "Answer"],
					confirmations
						.slice(0, 10)
						.map((c) => [
							when(c.at),
							str(c.title),
							sentence(c.source),
							sentence(str(c.outcome) || str(c.status, "pending")),
						]),
					"Nothing has needed your confirmation yet.",
				),
				table(
					h,
					"Blocked actions",
					["When", "Action", "Reason"],
					refusals.slice(0, 10).map((r) => [when(r.at), str(r.title), str(r.reason)]),
					"Nothing has been blocked.",
				),
			],
		}),
	);
}

function toolsView<Msg>(h: Html.H<Msg>, d: Live["data"], confirm: Live["confirm"]) {
	const providers = list(asRec(d.providers).providers);
	const items = list(asRec(d.secrets).items);
	const op = providers.find((p) => str(p.provider).startsWith("1password"));
	const capabilities = list(asRec(d.capabilities).items);
	const servers = capabilities.filter((i) => i.type === "mcp_server");
	const skills = capabilities.filter((i) => i.type === "skill");
	const changes = list(asRec(d.history).changes);
	const toggles = (i: Rec) => {
		if (!OWNED.has(str(i.scope))) return [];
		const ref = {
			type: i.type,
			name: i.name,
			scope: i.scope,
			...(i.scopeRef ? { scopeRef: i.scopeRef } : {}),
		};
		return [
			action(h, "capability-mutate", (i.enabled ? "Disable " : "Enable ") + str(i.name), {
				...ref,
				action: i.enabled ? "disable" : "enable",
			}),
			confirmAction(
				h,
				confirm,
				"capability-mutate",
				"capability-remove-confirm",
				`Remove ${str(i.name)}`,
				`Confirm remove ${str(i.name)}`,
				{ ...ref, action: "remove" },
			),
		];
	};
	return h.div.attr("data-slot", "capabilities").children(
		Card(h, {
			title: "Tool servers",
			description: "Servers (MCP) that give Hudson extra tools.",
			children: [
				table(
					h,
					"Tool servers",
					["Name", "Added by", "State", "Tools", "Actions"],
					servers.map((i) => {
						const server = asRec(i.server);
						return [
							str(i.name),
							SCOPES[str(i.scope)] ?? sentence(i.scope),
							h.span
								.attr("data-server-state", str(i.name))
								.children(
									i.enabled
										? sentence(server.state) +
												(server.stateReason ? ` · ${str(server.stateReason)}` : "")
										: "Disabled",
								),
							String(server.toolCount ?? 0),
							h.div.children(
								i.enabled
									? action(h, "capability-restart", `Restart ${str(i.name)}`, str(i.name))
									: null,
								...toggles(i),
							),
						];
					}),
					"No tool servers installed.",
				),
				h.div.attr("data-slot", "capability-add").children(
					h.h4.children("Add a tool server"),
					form(
						h,
						"capability-server",
						"Test and add server",
						[
							text(h, "Server name", "name"),
							choose(
								h,
								"Connection",
								"transport",
								[
									["stdio", "Local command"],
									["http", "Remote URL"],
								],
								"stdio",
							),
							h.div.attr("data-server-fields", "stdio").children(
								text(h, "Command", "command"),
								h.label.attr("data-slot", "setting-row").children(
									h.span.children("Arguments, one per line"),
									h.textarea.class("hudson-input").attrs({
										name: "args",
										"aria-label": "Arguments, one per line",
										rows: "3",
										spellcheck: "false",
									}),
								),
							),
							h.div
								.attr("data-server-fields", "http")
								.children(text(h, "Server URL", "url", "", { type: "url" })),
						],
						"",
						"stdio",
					),
				),
			],
		}),
		Card(h, {
			title: "Skills",
			description: "Instructions Hudson follows when a task calls for them.",
			children: [
				table(
					h,
					"Skills",
					["Name", "From", "State", "Actions"],
					skills.map((i) => [
						str(i.name),
						str(i.scope) === "bundled"
							? "Built in"
							: str(asRec(i.skill).source) || (SCOPES[str(i.scope)] ?? sentence(i.scope)),
						h.span
							.attr("data-skill-state", str(i.name))
							.children(
								i.enabled
									? i.availableHere
										? "Enabled"
										: sentence(str(i.unavailableReason, "unavailable"))
									: "Disabled",
							),
						h.div.children(...toggles(i)),
					]),
					"No skills installed.",
				),
				h.div
					.attr("data-slot", "capability-add")
					.children(
						h.h4.children("Install a skill"),
						form(h, "capability-skill", "Install skill", [
							text(h, "Skill folder, archive or repository", "source"),
						]),
					),
			],
		}),
		Card(h, {
			title: "Recent tool changes",
			children: table(
				h,
				"Recent tool changes",
				["When", "Change", "Name", "By", ""],
				changes.map((c) => [
					when(c.at),
					sentence(c.action) + (c.diff ? ` (${str(c.diff)})` : ""),
					str(c.name),
					sentence(asRec(c.author).kind),
					asRec(c.undo).source
						? action(h, "capability-undo", `Undo ${str(c.action)} of ${str(c.name)}`, {
								type: c.type,
								scope: c.scope,
								...(c.scopeRef ? { scopeRef: c.scopeRef } : {}),
								source: asRec(c.undo).source,
							})
						: "",
				]),
				"No tool changes yet.",
			),
		}),
		Card(h, {
			title: "Secrets and password managers",
			description: "Where Hudson finds passwords and keys when a task needs one.",
			children: [
				table(
					h,
					"Password managers",
					["Source", "State", "Detail"],
					providers.map((p) => [
						PROVIDERS[str(p.provider)] ?? sentence(p.provider),
						str(p.state) === "unconfigured" ? "Not set up" : sentence(p.state),
						str(p.detail),
					]),
					"No password managers.",
				),
				form(h, "onepassword", "Save 1Password settings", [
					h.label.attr("data-slot", "setting-row").children(
						h.input.key(`desktopEnabled:${String(op?.desktopEnabled === true)}`).attrs({
							type: "checkbox",
							name: "desktopEnabled",
							"aria-label": "Use the 1Password desktop app",
							...(op?.desktopEnabled === true ? { checked: "" } : {}),
						}),
						h.span.children("Use the 1Password desktop app"),
					),
					text(
						h,
						"1Password service account token (kept sealed, never shown)",
						"serviceAccountToken",
						"",
						{
							type: "password",
							autocomplete: "new-password",
						},
					),
					text(
						h,
						"Only these vaults (comma separated, blank for all)",
						"allowedVaults",
						Array.isArray(op?.allowedVaults) ? op.allowedVaults.join(", ") : "",
					),
				]),
				action(h, "onepassword-refresh", "Refresh 1Password items"),
				table(
					h,
					"Secrets Hudson can use",
					["Name", "Source", "Vault", "Category"],
					items.map((i) => [
						str(i.title),
						PROVIDERS[str(i.provider)] ?? sentence(i.provider),
						str(i.vaultName),
						sentence(i.category),
					]),
					"No secrets yet. Values are never shown here, only names.",
				),
			],
		}),
	);
}
