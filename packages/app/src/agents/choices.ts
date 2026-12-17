import type { AgentConnection } from "@hudson/protocol/agents";
import type { AgentAccount, AgentFavorite } from "@hudson/protocol/ssp/agents";
import { ACCOUNT_STATES, accountName, HARNESSES } from "./names.ts";

export const HUDSON = "hudson";

export interface PickerFilters {
	readonly harness: string | null;
	readonly host: string | null;
	readonly ready: boolean;
}

export const NO_FILTERS: PickerFilters = { harness: null, host: null, ready: false };

export interface Choice {
	readonly key: string;
	readonly harness: string;
	readonly model: string;
	readonly account: string;
	readonly trouble: string;
	readonly favorite: boolean;
	readonly efforts: AgentConnection["models"][number]["efforts"];
	readonly source: { readonly entry: AgentAccount; readonly slug: string } | null;
}

export interface Section {
	readonly key: string;
	readonly title: string;
	readonly trouble: string;
	readonly signIn: boolean;
	readonly choices: readonly Choice[];
}

export const choiceKey = (choice: AgentFavorite) =>
	`${choice.hostId}/${choice.harness}/${choice.profileId}/${choice.model}`;

const plain = (text: string) =>
	text
		.toLowerCase()
		.replace(/[^a-z0-9.]+/gu, " ")
		.trim();

const HUDSON_CHOICE: Choice = {
	key: HUDSON,
	harness: "native",
	model: "Hudson",
	account: "",
	trouble: "",
	favorite: false,
	efforts: [],
	source: null,
};

const words = ({ account, harness, model, source }: Choice) =>
	plain(
		[model, source?.slug, HARNESSES[harness], account, source?.entry.connection.hostName].join(" "),
	);

export function agentChoices(
	accounts: readonly AgentAccount[],
	favorites: readonly AgentFavorite[],
): readonly { readonly entry: AgentAccount; readonly choices: readonly Choice[] }[] {
	const starred = new Set(favorites.map(choiceKey));
	const seen = accounts.map(({ connection }) => accountName(connection));
	return accounts.map((entry) => {
		const { connection } = entry;
		const twin = seen.filter((name) => name === accountName(connection)).length > 1;
		const account = accountName(connection, !entry.here || twin);
		return {
			entry,
			choices: connection.models.map((model) => {
				const key = choiceKey({ ...connection, model: model.slug });
				return {
					key,
					harness: connection.harness,
					model: model.name,
					account,
					trouble: ACCOUNT_STATES[connection.state],
					favorite: starred.has(key),
					efforts: model.efforts,
					source: { entry, slug: model.slug },
				};
			}),
		};
	});
}

// invariant(mission-control-12): an account that can't be used now stays in view with its reason, and is never swapped for one with a similar name.
export function pickerSections(input: {
	readonly accounts: readonly AgentAccount[];
	readonly favorites: readonly AgentFavorite[];
	readonly query: string;
	readonly filters: PickerFilters;
	readonly current: string | null;
}): readonly Section[] {
	const { filters } = input;
	const groups = agentChoices(input.accounts, input.favorites).filter(
		({ entry: { connection } }) =>
			(filters.harness === null || filters.harness === connection.harness) &&
			(filters.host === null || filters.host === connection.hostId) &&
			(!filters.ready || connection.state === "ready"),
	);
	const hudson = filters.harness === null || filters.harness === "native" ? [HUDSON_CHOICE] : [];
	const terms = plain(input.query).split(" ").filter(Boolean);
	if (terms.length > 0) {
		const wanted = terms.join(" ");
		const score = (choice: Choice) =>
			(plain(choice.model) === wanted || plain(choice.source?.slug ?? "") === wanted ? 0 : 4) +
			(choice.trouble ? 2 : 0) +
			(choice.favorite ? 0 : 1);
		const choices = [...hudson, ...groups.flatMap((group) => group.choices)]
			.filter((choice) => {
				const text = words(choice);
				const joined = text.replaceAll(" ", "");
				return terms.every((term) => text.includes(term) || joined.includes(term));
			})
			.map((choice, index) => ({ choice, index }))
			.sort((a, b) => score(a.choice) - score(b.choice) || a.index - b.index)
			.map(({ choice }) => choice);
		return choices.length === 0
			? []
			: [{ key: "found", title: "", trouble: "", signIn: false, choices }];
	}
	const favorites = groups.flatMap(({ choices }) => choices.filter((choice) => choice.favorite));
	const keep = ({ entry: { connection }, choices }: (typeof groups)[number]) =>
		connection.state !== "missing" || choices.some((choice) => choice.key === input.current);
	return [
		...(favorites.length > 0
			? [{ key: "favorites", title: "Favorites", trouble: "", signIn: false, choices: favorites }]
			: []),
		...(hudson.length > 0
			? [{ key: HUDSON, title: "", trouble: "", signIn: false, choices: hudson }]
			: []),
		...groups.filter(keep).map(({ choices, entry: { connection, here } }) => ({
			key: `${connection.hostId}/${connection.harness}/${connection.profileId}`,
			title: choices[0]?.account ?? accountName(connection, !here),
			trouble: ACCOUNT_STATES[connection.state],
			signIn: connection.state === "sign_in" && here,
			choices:
				connection.state === "ready"
					? choices.filter((choice) => !choice.favorite)
					: choices.filter((choice) => choice.key === input.current),
		})),
	].filter((section) => section.choices.length > 0 || section.trouble !== "");
}
