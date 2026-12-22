import { type SspResult, sspMethodTable } from "@hudson/protocol/ssp";
import * as Schema from "effect/Schema";
import { Refused } from "../inbox/refused.ts";
import type { HudsonAppController } from "../shell/types.ts";
import {
	agentChoices,
	type Choice,
	choiceKey,
	HUDSON,
	NO_FILTERS,
	pickerSections,
} from "./choices.ts";
import type { PickerData } from "./model.ts";

type Agents = SspResult<"agents.list">;
const decodeAgents = Schema.decodeUnknownSync(
	sspMethodTable["agents.list"].result as Schema.Decoder<Agents>,
);
const decodeFavorites = Schema.decodeUnknownSync(
	sspMethodTable["agents.favorite"].result as Schema.Decoder<SspResult<"agents.favorite">>,
);

const WIDTH = 420;
const GAP = 6;
const EDGE = 12;
const ROOM = 560;
const LEAST = 320;

const scopeOf = (target: PickerData["target"]) => (target.kind === "stage" ? target.scope : "");

interface Opening {
	readonly latest: () => Pick<PickerData, "target" | "current" | "effort">;
	readonly title: string;
	readonly note: string;
	readonly query: string;
	readonly carriesOver: boolean;
	readonly anchor: string;
}

export function attachAgentPicker(host: {
	readonly win: Window;
	readonly doc: Document;
	readonly controller: HudsonAppController;
	readonly query: (method: string, params: Record<string, unknown>) => Promise<unknown>;
	readonly mutate: (method: string, params: Record<string, unknown>) => Promise<unknown>;
	readonly signal: AbortSignal;
	readonly settings: () => void;
	readonly changed: () => Promise<void>;
}) {
	const { controller, doc, mutate, query, signal, win } = host;
	let anchor = "";
	let latest: Opening["latest"] | undefined;
	let generation = 0;
	let entered = false;
	const seen = new Map<string, Agents>();

	const view = () => controller.getState().workspace.picker;
	const set = (picker: PickerData | null) => {
		if (!signal.aborted) controller.updateWorkspace((prev) => ({ ...prev, picker }));
	};
	const patch = (change: Partial<PickerData>) => {
		const data = view();
		if (data !== null) set({ ...data, ...change });
	};
	const find = (selector: string) => doc.querySelector<HTMLElement>(selector);
	const picker = () => find('[data-slot="agent-picker"]');
	const opener = () =>
		find(`[data-agent-anchor="${CSS.escape(anchor)}"]`) ??
		find('[data-slot="thread-menu-trigger"]');
	const focus = (selector: string): void => {
		win.requestAnimationFrame(() => picker()?.querySelector<HTMLElement>(selector)?.focus());
	};

	const pressFirst = () => {
		const data = view();
		if (data === null || data.query.trim() === "") return;
		const usable = pickerSections(data)
			.flatMap((section) => section.choices)
			.find((choice) => choice.trouble === "");
		if (usable) void handle({ name: "choose", value: usable.key });
	};

	const placeBy = (element: HTMLElement | null): PickerData["place"] => {
		const box = element?.getBoundingClientRect();
		const left = Math.max(EDGE, Math.min(box?.left ?? EDGE, win.innerWidth - WIDTH - EDGE));
		const below = win.innerHeight - (box?.bottom ?? 0) - GAP - EDGE;
		const above = (box?.top ?? 0) - GAP - EDGE;
		if (below >= LEAST || below >= above)
			return { left, top: (box?.bottom ?? 0) + GAP, height: Math.min(ROOM, below) };
		const height = Math.min(ROOM, above);
		return { left, top: (box?.top ?? 0) - GAP - height, height };
	};

	const load = async (fresh: boolean) => {
		const ticket = ++generation;
		const { target } = view() ?? {};
		if (!target) return;
		patch({ status: "loading" });
		try {
			const { accounts, favorites } = decodeAgents(
				await query("agents.list", {
					fresh,
					...(target.kind === "stage" ? { scope: target.scope } : {}),
				}),
			);
			if (ticket !== generation) return;
			seen.set(scopeOf(target), { accounts, favorites });
			patch({ accounts, favorites, status: "ready" });
			win.requestAnimationFrame(() => {
				find('[data-slot="agent-row"][data-on="true"]')?.scrollIntoView({ block: "nearest" });
				if (entered) pressFirst();
				entered = false;
			});
		} catch {
			if (ticket === generation) patch({ status: "failed" });
		}
	};

	const open = (opening: Opening) => {
		({ anchor, latest } = opening);
		entered = false;
		const now = latest();
		set({
			...now,
			title: opening.title,
			note: opening.note,
			carriesOver: opening.carriesOver,
			status: "loading",
			accounts: [],
			favorites: [],
			...seen.get(scopeOf(now.target)),
			query: opening.query,
			filters: NO_FILTERS,
			filtersOpen: false,
			asking: null,
			busy: false,
			message: "",
			place: placeBy(opener()),
		});
		focus("input");
		return load(false);
	};
	const close = () => {
		if (view() === null) return;
		generation += 1;
		set(null);
		win.requestAnimationFrame(() => opener()?.focus());
	};

	const choiceOf = (data: PickerData, key: string | undefined): Choice | undefined =>
		agentChoices(data.accounts, data.favorites)
			.flatMap((group) => group.choices)
			.find((choice) => choice.key === key);

	// invariant(mission-control-12): one press applies the choice. An account this project hasn't used before is asked about once, in place, and nothing is shared until that answer.
	const apply = async (
		data: PickerData,
		choice: Choice | undefined,
		options: { readonly effort?: string; readonly remember?: boolean } = {},
	) => {
		const { target } = data;
		const effort = choice?.efforts.find((level) => level === options.effort);
		const source = choice?.source;
		const agent = source
			? {
					hostId: source.entry.connection.hostId,
					harness: source.entry.connection.harness,
					profileId: source.entry.connection.profileId,
					generation: source.entry.connection.generation,
					model: source.slug,
					...(effort ? { effort } : {}),
				}
			: null;
		patch({ busy: true, message: "" });
		try {
			await (target.kind === "stage"
				? mutate("agents.assign", {
						scope: target.scope,
						missionId: target.missionId,
						stage: target.stage,
						revision: target.revision,
						agent,
						...(options.remember === undefined ? {} : { remember: options.remember }),
					})
				: mutate("agents.use", { threadId: target.threadId, agent }));
			await host.changed();
			close();
		} catch (error) {
			await host.changed();
			patch({
				...latest?.(),
				busy: false,
				asking: null,
				message:
					error instanceof Refused && error.message
						? error.message
						: "That didn’t go through. Nothing was changed.",
			});
			await load(false);
		}
	};

	const star = async (data: PickerData, choice: Choice) => {
		const source = choice.source;
		if (!source) return;
		const { harness, hostId, profileId } = source.entry.connection;
		const favorite = { hostId, harness, profileId, model: source.slug };
		const rest = data.favorites.filter((entry) => choiceKey(entry) !== choice.key);
		patch({ favorites: choice.favorite ? rest : [...rest, favorite] });
		try {
			const saved = decodeFavorites(
				await mutate("agents.favorite", { ...favorite, on: !choice.favorite }),
			);
			patch({ favorites: saved.favorites });
		} catch {
			patch({ favorites: data.favorites, message: "Couldn’t save that favorite." });
		}
	};

	const handle = async (event: { readonly name: string; readonly value?: string }) => {
		if (event.name === "settings") {
			set(null);
			return host.settings();
		}
		const data = view();
		if (data === null) return;
		const { filters } = data;
		const { name, value = "" } = event;
		const choice = choiceOf(data, value);
		switch (name) {
			case "close":
				return close();
			case "query":
				return patch({ query: value, asking: null });
			case "filters":
				return patch({ filtersOpen: !data.filtersOpen });
			case "filter": {
				const [kind, id = ""] = value.split(/:(.*)/su);
				return patch({
					filters:
						kind === "ready"
							? { ...filters, ready: !filters.ready }
							: kind === "host"
								? { ...filters, host: filters.host === id ? null : id }
								: { ...filters, harness: filters.harness === id ? null : id },
				});
			}
			case "clear":
				patch({ query: "", filters: NO_FILTERS });
				return focus("input");
			case "retry":
				return load(true);
			case "star":
				return choice ? star(data, choice) : undefined;
			case "effort":
				return data.busy
					? undefined
					: apply(data, choiceOf(data, data.current ?? ""), { effort: value });
			case "allow":
			case "allow-once":
				return choice && !data.busy
					? apply(data, choice, {
							remember: name === "allow",
							...(value === data.current ? { effort: data.effort } : {}),
						})
					: undefined;
			case "choose": {
				if (data.busy || choice?.trouble) return;
				if (value !== HUDSON && !choice) return;
				if (data.target.kind === "stage" && choice?.source && !choice.source.entry.allowed) {
					patch({ asking: value, message: "" });
					return focus("#agent-consent");
				}
				if (value === data.current) return close();
				return apply(data, choice);
			}
		}
	};

	const choices = () =>
		Array.from(picker()?.querySelectorAll<HTMLElement>('[data-slot="agent-choice"]') ?? []);
	const onKey = (event: KeyboardEvent) => {
		const root = picker();
		const data = view();
		if (root === null || data === null || event.isComposing) return;
		const target = event.target as HTMLElement;
		const stop = () => {
			event.preventDefault();
			event.stopPropagation();
		};
		if (event.key === "Escape") {
			stop();
			if (data.asking === null) return close();
			const asked = data.asking;
			patch({ asking: null });
			win.requestAnimationFrame(() =>
				(
					choices().find((row) => row.closest<HTMLElement>("li")?.dataset.choice === asked) ??
					root.querySelector<HTMLElement>("input")
				)?.focus(),
			);
			return;
		}
		if (event.key === "Tab") {
			const stops = Array.from(
				root.querySelectorAll<HTMLElement>("button:not(:disabled),input,select"),
			);
			const edge = event.shiftKey ? stops[0] : stops.at(-1);
			if (target === edge || !root.contains(target)) {
				stop();
				(event.shiftKey ? stops.at(-1) : stops[0])?.focus();
			}
			return;
		}
		const searching = target.matches("input");
		if (searching && event.key === "Enter") {
			stop();
			if (data.accounts.length > 0) pressFirst();
			else entered = true;
			return;
		}
		if (!searching && !target.matches('[data-slot="agent-choice"],[data-slot="agent-star"]'))
			return;
		const rows = choices();
		const here = rows.findIndex((row) => row.closest("li") === target.closest("li"));
		const next = {
			ArrowDown: here + 1,
			ArrowUp: here - 1,
			...(searching ? {} : { Home: 0, End: rows.length - 1 }),
		}[event.key];
		if (next === undefined) return;
		stop();
		if (next < 0) root.querySelector<HTMLElement>("input")?.focus();
		else rows[Math.min(next, rows.length - 1)]?.focus();
	};
	win.addEventListener("keydown", onKey, { capture: true, signal });
	win.addEventListener("resize", () => patch({ place: placeBy(opener()) }), { signal });

	return { open, close, handle };
}
