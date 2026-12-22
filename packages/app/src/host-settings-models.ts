import type * as Html from "@effect/ui/html/Html";
import type { SspResult } from "@hudson/protocol/ssp";
import { minifyCss } from "@hudson/shared/css";
import { Banner, Card } from "@hudson/ui";
import * as Match from "effect/Match";
import { EFFORTS } from "./agents/names.ts";
import { codingAgentsCard } from "./agents/settings.ts";
import { action, asRec, type Live, list, type Rec, sentence, str } from "./host-screen-fields.ts";
import modelsCss from "./host-settings-models.css" with { type: "text" };

const STYLE = "data-hudson-models";
export function installModelStyles(doc: Document) {
	if (doc.querySelector(`style[${STYLE}]`) !== null) return;
	const style = doc.createElement("style");
	style.setAttribute(STYLE, "1");
	style.textContent = minifyCss(modelsCss);
	doc.head.append(style);
}

type Policy = SspResult<"inference.policy.get">;
type Role = Policy["roles"][number];
type Option = readonly [value: string, label: string];

const ROLES: Readonly<Record<Role["role"], readonly [name: string, example: string]>> = {
	conversation: ["Conversation", "“Can we still move Finance on Thursday?”"],
	work: ["Work", "“Build it, check it and bring it back.”"],
	browser: ["Browser", "“What does Marketing see on a phone?”"],
};
const when = (at: number) =>
	new Date(at).toLocaleString(undefined, { weekday: "long", hour: "numeric", minute: "2-digit" });

const describeAccountTrouble = (account: Policy["account"] | undefined): string => {
	if (!account) return "";
	return Match.value(account).pipe(
		Match.tagsExhaustive({
			Ready: () => "",
			Reconnect: () => "Sign in again to keep going",
			Limited: ({ retryAt }) =>
				retryAt !== undefined
					? `Your plan has reached its limit for now. Hudson tries again ${when(retryAt)}`
					: "Your plan has reached its limit for now",
			NotEligible: () => "This plan can’t be used here",
		}),
	);
};
const SPEEDS: readonly Option[] = [
	["standard", "Standard"],
	["conversation", "Fast when we’re talking"],
	["all", "Fast for everything"],
];
const TITLES: readonly Option[] = [
	["local", "From your first message"],
	["pro", "Pro, if that can’t be read"],
	["mini", "Mini, if that can’t be read"],
];

const pick = <Msg>(
	h: Html.H<Msg>,
	label: string,
	change: Rec,
	options: readonly Option[],
	selected: string,
) =>
	h.label.attr("data-slot", "model-choice").children(
		h.span.children(label),
		h.select
			.key(`${JSON.stringify(change)}:${selected}`)
			.attrs({
				"aria-label": label,
				"data-screen-choice": "model-policy",
				"data-screen-value": JSON.stringify(change),
			})
			.children(
				options.map(([value, text]) =>
					h.option.attrs({ value, ...(value === selected ? { selected: "" } : {}) }).children(text),
				),
			),
	);

const roleRow = <Msg>(h: Html.H<Msg>, role: Role, policy: Policy) => {
	const [name, example] = ROLES[role.role];
	return h.details
		.key(role.role)
		.attr("data-slot", "model-role")
		.children(
			h.summary.children(
				h.strong.children(name),
				h.span.children(
					role.available
						? `${role.model.name} · ${EFFORTS[role.effort]}`
						: `${role.model.name} isn’t on this account`,
				),
			),
			h.div.children(
				h.p.children(example),
				pick(
					h,
					"Model",
					{ role: role.role, field: "model" },
					[
						...(role.available ? [] : [[role.model.slug, role.model.name] as const]),
						...policy.models.map((model) => [model.slug, model.name] as const),
					],
					role.model.slug,
				),
				pick(
					h,
					"Effort",
					{ role: role.role, field: "effort" },
					[
						["", `Auto (${(EFFORTS[role.autoEffort] ?? "").toLowerCase()})`],
						...role.efforts.map((effort) => [effort, EFFORTS[effort] ?? effort] as const),
					],
					role.effort === role.autoEffort && !role.changed ? "" : role.effort,
				),
				role.changed
					? action(
							h,
							"model-policy",
							"Restore default",
							{ role: role.role, field: "reset" },
							"ghost",
						)
					: null,
			),
		);
};

const speedRows = <Msg>(h: Html.H<Msg>, { speed }: Policy) =>
	speed.available
		? [
				pick(h, "Speed", { field: "speed" }, SPEEDS, speed.choice),
				speed.choice === "standard"
					? h.p.children("Fast may use your plan faster.")
					: speed.limitHolds
						? pick(
								h,
								"Fast replies a day",
								{ field: "fastPerDay" },
								[
									["", "No limit"],
									...[10, 25, 50, 100]
										.concat(speed.perDay ?? [])
										.filter((n, i, all) => all.indexOf(n) === i)
										.sort((a, b) => a - b)
										.map((n) => [String(n), String(n)] as const),
								],
								speed.perDay === null ? "" : String(speed.perDay),
							)
						: null,
				speed.perDay !== null && speed.choice !== "standard"
					? h.p.children(
							`${speed.used} used. Starts again ${new Date(speed.resetsAt).toLocaleString(undefined, { weekday: "long", hour: "numeric", minute: "2-digit", timeZone: speed.zone, timeZoneName: "short" })}.`,
						)
					: null,
			]
		: [];

export function modelsView<Msg>(h: Html.H<Msg>, d: Live["data"]) {
	const profiles = list(asRec(d.profiles).profiles);
	const pending = asRec(d.pendingSignIn);
	const authUrl = str(pending.authUrl);
	const policy = d.policy as Policy | undefined;
	const account = policy?.account;
	const accountTrouble = describeAccountTrouble(account);
	return h.div.children(
		d.profiles === undefined
			? null
			: Card(h, {
					title: "Hudson",
					...(profiles.length === 0
						? { description: "Runs on your ChatGPT plan. Sign in so Hudson can reply." }
						: {}),
					children: [
						authUrl
							? Banner(h, {
									tone: "info",
									title: "Finish signing in with OpenAI in your browser",
									description:
										"Hudson continues automatically once your browser finishes signing in.",
									action: h.div.children(
										h.a
											.attrs({ href: authUrl, target: "_blank", rel: "noopener noreferrer" })
											.children("Open OpenAI sign-in"),
										action(h, "inference-signin-cancel", "Cancel", str(pending.attemptId)),
									),
								})
							: null,
						...profiles.map((profile) => {
							const connected =
								profile.connection === "connected" && profile.planUsage === "enabled";
							const trouble =
								account?.profileId === profile.profileId
									? accountTrouble
									: connected
										? ""
										: sentence(profile.connection);
							return h.div
								.key(str(profile.profileId))
								.attr("data-slot", "model-account")
								.children(
									h.span.children(
										h.strong.children(str(profile.email, str(profile.label, "OpenAI account"))),
										h.small.children(trouble || "ChatGPT plan"),
									),
									connected
										? [
												h.a
													.attrs({
														href: "https://chatgpt.com/settings/usage",
														target: "_blank",
														rel: "noopener noreferrer",
													})
													.children("Manage usage"),
												action(h, "inference-signout", "Sign out", str(profile.profileId), "ghost"),
											]
										: null,
								);
						}),
						...(profiles.length > 0 && policy
							? [
									h.div
										.attrs({
											"data-slot": "model-roles",
											role: "group",
											"aria-label": "How Hudson uses models",
										})
										.children(policy.roles.map((role) => roleRow(h, role, policy))),
									h.div
										.attr("data-slot", "model-extras")
										.children(
											...speedRows(h, policy),
											pick(h, "Thread titles", { field: "titles" }, TITLES, policy.titles),
										),
								]
							: []),
						authUrl
							? null
							: action(
									h,
									"inference-signin",
									profiles.length ? "Add an OpenAI account" : "Sign in with OpenAI",
									"",
									profiles.length ? "outline" : "default",
								),
					],
				}),
		codingAgentsCard(h, d),
	);
}

export const modelPolicyChange = (policy: unknown, encoded: string): Rec => {
	const { field, role, value } = JSON.parse(encoded) as {
		readonly field: string;
		readonly role?: string;
		readonly value?: string;
	};
	const revision = Number(asRec(policy).revision ?? 0);
	if (field === "reset") return { revision, role: { role, model: null, effort: null } };
	const next = value || null;
	if (role) return { revision, role: { role, [field]: next } };
	return { revision, [field]: field === "fastPerDay" && next ? Number(next) : next };
};
