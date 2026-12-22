import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import type * as View from "@effect/ui/View";
import { renderIcon } from "@hudson/ui";
import * as Effect from "effect/Effect";
import {
	type AppWorkspaceData,
	hostDisplayName,
	type ThreadViewData,
	type ThreadViewerModel,
} from "../workspace-views.ts";

export type InspectorRailTab = "plan" | "team" | "deliverables";

const RAIL_LABELS: Readonly<Record<InspectorRailTab, string>> = {
	plan: "Plan",
	team: "Team",
	deliverables: "Deliverables",
};

export function renderSessionDetails<Msg>(
	h: Html.H<Msg>,
	opts: {
		readonly workspace: AppWorkspaceData;
		readonly currentThread: ThreadViewData | undefined;
		readonly frontstage: boolean;
		readonly boundScope?: string | undefined;
	},
) {
	const { workspace, currentThread, frontstage, boundScope } = opts;
	const environmentName = hostDisplayName(
		workspace,
		currentThread?.hostId ?? workspace.settings.hostId,
	);
	const rawTitle = currentThread?.title.trim();
	const sessionTitle =
		frontstage && boundScope?.startsWith("acct_")
			? "Chief of staff"
			: rawTitle && !rawTitle.startsWith("thr_")
				? rawTitle
				: "Conversation";
	const d = (title: string, ...items: readonly View.Input<Msg>[]) =>
		h.details.attr("open", "").children(h.summary.children(title), ...items);
	return h.div
		.attr("data-slot", "session-details")
		.children(
			d("Environment", h.div.children(renderIcon(h, "host"), environmentName)),
			currentThread !== undefined
				? d(
						"Session",
						h.div.children(renderIcon(h, "thread"), sessionTitle),
						h.div.children(renderIcon(h, "clock"), currentThread.running ? "Running" : "Idle"),
					)
				: null,
		);
}

const InspectorRailMount = Mount.make("HudsonInspectorRail", { args: {} }, (node: HTMLElement) => {
	const a = new AbortController();
	const root = () =>
		node.closest<HTMLElement>('[data-slot="right-rail-tabs"]') ?? node.parentElement;
	const apply = (tab: string) => {
		const r = root();
		if (!r) return;
		r.dataset.activeTab = tab;
		for (const el of r.querySelectorAll<HTMLElement>("[data-rail-tab],[data-rail-panel]"))
			if (el.dataset.railTab) el.setAttribute("aria-selected", String(el.dataset.railTab === tab));
			else {
				el.dataset.slot = "rail-tab-panel";
				el.setAttribute("role", "tabpanel");
				el.hidden = el.dataset.railPanel !== tab;
			}
	};
	return Effect.acquireUseRelease(
		Effect.sync(() => {
			apply(node.dataset.activeTab || root()?.dataset.activeTab || "plan");
			node.addEventListener(
				"click",
				(ev) => {
					const tab =
						ev.target instanceof HTMLElement
							? ev.target.closest<HTMLElement>("[data-rail-tab]")?.dataset.railTab
							: undefined;
					if (tab) apply(tab);
				},
				{ signal: a.signal },
			);
			return () => a.abort();
		}),
		() => Effect.never,
		(cleanup) => Effect.sync(cleanup),
	);
});

export function renderInspectorRailChrome<Msg>(
	h: Html.H<Msg>,
	opts: {
		readonly activeTab: InspectorRailTab;
		readonly workspace: AppWorkspaceData;
		readonly viewer?: ThreadViewerModel | undefined;
		readonly onSelectTab?: ((tab: InspectorRailTab) => Msg) | undefined;
	},
) {
	const { workspace } = opts;
	let runningCount = 0;
	for (const thread of workspace.directory.threads.values()) {
		if (thread.activity.kind === "running") {
			runningCount += 1;
		}
	}
	const hosts = workspace.hosts;
	const diffTitle = opts.viewer?.kind === "diff" ? opts.viewer.fileName || "Diff" : "None";
	const pageTitle = workspace.review?.artifact?.title || workspace.review?.artifact?.name || "None";
	const panel = (tab: InspectorRailTab, ...children: readonly View.Input<Msg>[]) =>
		h.div
			.key(`rail-panel-${tab}`)
			.attrs({
				"data-slot": "rail-tab-panel",
				"data-rail-panel": tab,
				role: "tabpanel",
				...(opts.activeTab === tab ? {} : { hidden: "" }),
			})
			.children(...children);
	const tablist = h.div
		.key("rail-tablist")
		.attrs({
			"data-slot": "right-rail-tablist",
			"data-active-tab": opts.activeTab,
			role: "tablist",
			"aria-label": "Right rail tabs",
		})
		.onMount(InspectorRailMount({}))
		.children(
			...(
				[
					["plan", "Plan"],
					["team", "Team"],
					["deliverables", "Deliverables"],
				] as const
			).map(([tab, label]) => {
				const btn = h.button
					.key(tab)
					.attrs({
						type: "button",
						role: "tab",
						"data-slot": "rail-tab-btn",
						"data-rail-tab": tab,
						"aria-selected": `${opts.activeTab === tab}`,
					})
					.children(label);
				return opts.onSelectTab ? btn.on("click", () => opts.onSelectTab?.(tab)) : btn;
			}),
		);
	const extraPanels = [
		panel(
			"team",
			h.div.children(`Team (${hosts.length})`),
			...hosts.map((host) =>
				h.div
					.key(host.host.hostId)
					.attr("data-slot", "rail-team-host")
					.children(host.host.name ?? host.host.hostId, host.reach),
			),
			h.div.attr("data-slot", "rail-team-running").children(`${runningCount} active`),
		),
		panel(
			"deliverables",
			...(
				[
					["changes", "Changes", diffTitle],
					["prs", "PRs", "None"],
					["pages", "Pages", pageTitle],
				] as const
			).map(([k, title, text]) =>
				h.section
					.key(k)
					.attr("data-slot", `deliverables-${k}`)
					.children(h.strong.children(title), h.p.children(text)),
			),
		),
	] as const;
	return { tablist, extraPanels, title: RAIL_LABELS[opts.activeTab] } as const;
}
