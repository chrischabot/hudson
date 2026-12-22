import type { HudsonAppShellProps } from "@hudson/app";
import { provideCompactDock } from "@hudson/app/shell/view";
import type { ResolvedWorkspaceScreen } from "@hudson/app/workspace-views/types";
import { type Button, renderIcon } from "@hudson/ui";

type MobileHtml<Msg> = Parameters<typeof Button<Msg>>[0];

type MobileDockTabId = "inbox" | "brief" | "projects" | "prs";

interface MobileDockTab {
	readonly id: MobileDockTabId;
	readonly label: string;
	readonly href: string;
	readonly icon: "inbox" | "file" | "folder" | "git-branch";
}

export const MOBILE_DOCK_TABS: readonly MobileDockTab[] = [
	{ id: "inbox", label: "Inbox", href: "/needs-you", icon: "inbox" },
	{ id: "brief", label: "Brief", href: "/today", icon: "file" },
	{ id: "projects", label: "Projects", href: "/projects", icon: "folder" },
	{ id: "prs", label: "PRs", href: "/prs", icon: "git-branch" },
];

export function activeMobileDockTab(
	screen: ResolvedWorkspaceScreen,
	overrideTab?: MobileDockTabId,
): MobileDockTabId {
	if (overrideTab !== undefined) return overrideTab;
	switch (screen.kind) {
		case "needs-you":
			return "inbox";
		case "today":
		case "chats":
		case "archive":
			return "brief";
		case "projects":
			return "projects";
		default:
			return "inbox";
	}
}

interface MobileDockOptions<Msg> {
	readonly activeTab?: MobileDockTabId | undefined;
	readonly onSelectTab?: ((tab: MobileDockTab) => Msg) | undefined;
	readonly onOpenNew?: (() => Msg) | undefined;
	readonly onOpenChief?: (() => Msg) | undefined;
	readonly onOpenNeedsYou?: (() => Msg) | undefined;
	readonly onOpenSettings?: (() => Msg) | undefined;
	readonly prBlockedCount?: number | undefined;
	readonly hostOnline?: boolean | undefined;
}

function renderMobileThumbDock<Msg>(
	h: MobileHtml<Msg>,
	props: HudsonAppShellProps<Msg>,
	screen: ResolvedWorkspaceScreen,
	options: MobileDockOptions<Msg> = {},
) {
	const needsYou = props.hydrated ? props.workspace.inbox.accountNeedsYou : 0;
	const activeTab = activeMobileDockTab(screen, options.activeTab);
	const showNeedsPill = needsYou > 0 && activeTab !== "inbox";
	const chiefRunning = Array.from(props.workspace.directory.threads.values()).some(
		(t) => t.container.kind === "chief" && t.activity.kind === "running",
	);
	const hostOnline =
		options.hostOnline ?? props.workspace.hosts.some((item) => item.reach === "reachable");

	return h.div.attr("data-slot", "mobile-dock-layer").children(
		h.div
			.attrs({ "data-slot": "mobile-header-chrome", role: "region", "aria-label": "Mobile status" })
			.children(
				h.button
					.attrs({
						type: "button",
						"data-slot": "mobile-chief-chip",
						"data-running": chiefRunning ? "true" : "false",
						"aria-label": "Open Chief of staff",
					})
					.on("click", () =>
						options.onOpenChief ? options.onOpenChief() : props.callbacks.onNavigate("/chief"),
					)
					.children(
						renderIcon(h, "salver", { size: 14 }),
						h.span.children("Chief"),
						h.span
							.attrs({
								"data-slot": "mobile-chief-dot",
								"aria-hidden": "true",
							})
							.children(chiefRunning ? "●" : ""),
					),
				h.div.attr("data-slot", "mobile-header-right").children(
					h.span
						.attrs({
							"data-slot": "mobile-host-pill",
							"data-online": hostOnline ? "true" : "false",
							"aria-label": hostOnline ? "Host online" : "Host offline",
						})
						.children(hostOnline ? "Online" : "Offline"),
					h.button
						.attrs({
							type: "button",
							"data-slot": "mobile-settings-btn",
							"aria-label": "Settings",
						})
						.on("click", () =>
							options.onOpenSettings
								? options.onOpenSettings()
								: props.callbacks.onOpenSettings("general", "mobile-settings-trigger"),
						)
						.children(renderIcon(h, "settings", { size: 16 })),
				),
			),
		showNeedsPill
			? h.button
					.attrs({
						type: "button",
						"data-slot": "mobile-needs-pill",
						"aria-label": `${needsYou} items need you`,
					})
					.on("click", () =>
						options.onOpenNeedsYou
							? options.onOpenNeedsYou()
							: props.callbacks.onNavigate("/needs-you"),
					)
					.children(
						renderIcon(h, "inbox", { size: 14 }),
						h.span.children("Needs you"),
						h.span
							.attr("data-slot", "mobile-needs-pill-count")
							.children(needsYou > 99 ? "99+" : String(needsYou)),
					)
			: null,
		h.div.attr("data-slot", "mobile-thumb-bar").children(
			h.nav.attrs({ "data-slot": "mobile-thumb-dock", "aria-label": "Mobile navigation" }).children(
				MOBILE_DOCK_TABS.map((tab) => {
					const active = activeTab === tab.id;
					const badge =
						tab.id === "inbox" && needsYou > 0
							? needsYou > 99
								? "99+"
								: String(needsYou)
							: tab.id === "prs" && (options.prBlockedCount ?? 0) > 0
								? String(options.prBlockedCount)
								: null;
					return h.button
						.key(tab.id)
						.attrs({
							type: "button",
							"data-slot": "mobile-dock-tab",
							"data-tab": tab.id,
							...(active ? { "aria-current": "page" } : {}),
						})
						.on("click", () =>
							options.onSelectTab ? options.onSelectTab(tab) : props.callbacks.onNavigate(tab.href),
						)
						.children(
							renderIcon(h, tab.icon, { size: 18 }),
							h.span.attr("data-slot", "mobile-dock-label").children(tab.label),
							badge !== null ? h.span.attr("data-slot", "mobile-dock-badge").children(badge) : null,
						);
				}),
			),
			h.button
				.attrs({
					type: "button",
					"data-slot": "mobile-dock-fab",
					"aria-label": "New thread",
				})
				.on("click", () =>
					options.onOpenNew ? options.onOpenNew() : props.callbacks.onNavigate("/new"),
				)
				.children(renderIcon(h, "compose", { size: 20 })),
		),
	);
}

export function registerMobileCompactDock<Msg>(options: MobileDockOptions<Msg> = {}): void {
	provideCompactDock<Msg>((h, props, screen) => renderMobileThumbDock(h, props, screen, options));
}

interface ForegroundResumeOutcome {
	readonly winner: "ping" | "dial";
}

interface ForegroundResumeHandlers {
	readonly pingExisting: () => Promise<boolean>;
	readonly dialFresh: () => Promise<boolean>;
}

export async function raceForegroundResume(
	handlers: ForegroundResumeHandlers,
): Promise<ForegroundResumeOutcome> {
	return new Promise((resolve) => {
		let settled = false;
		let pending = 2;
		const finish = (winner: "ping" | "dial", ok: boolean) => {
			if (settled) return;
			if (ok) {
				settled = true;
				resolve({ winner });
				return;
			}
			pending -= 1;
			if (pending <= 0) {
				settled = true;
				resolve({ winner: "dial" });
			}
		};
		void handlers.pingExisting().then(
			(ok) => finish("ping", ok),
			() => finish("ping", false),
		);
		void handlers.dialFresh().then(
			(ok) => finish("dial", ok),
			() => finish("dial", false),
		);
	});
}

export function resolveDirectLanCandidates(
	cachedLanAddresses: readonly string[],
	hubEndpoints: readonly string[],
): readonly string[] {
	const seen = new Set<string>();
	const ordered: string[] = [];
	for (const addr of cachedLanAddresses) {
		const normalized = addr.trim();
		if (normalized.length > 0 && !seen.has(normalized)) {
			seen.add(normalized);
			ordered.push(normalized);
		}
	}
	for (const endpoint of hubEndpoints) {
		const normalized = endpoint.trim();
		if (normalized.length > 0 && !seen.has(normalized)) {
			seen.add(normalized);
			ordered.push(normalized);
		}
	}
	return ordered;
}

export function triggerForegroundResumeRace(
	payload: unknown,
	hasSampleHost: boolean,
	hasExistingLink: boolean,
	cachedLanAddresses: readonly string[],
	hubEndpoints: readonly string[],
	onOutcome?: (winner: "ping" | "dial") => void,
): void {
	const isActive =
		typeof payload === "object" &&
		payload !== null &&
		"isActive" in payload &&
		(payload as { readonly isActive?: unknown }).isActive === true;
	if (!isActive || hasSampleHost) return;
	void raceForegroundResume({
		pingExisting: async () => hasExistingLink,
		dialFresh: async () => resolveDirectLanCandidates(cachedLanAddresses, hubEndpoints).length > 0,
	}).then((outcome) => onOutcome?.(outcome.winner));
}
