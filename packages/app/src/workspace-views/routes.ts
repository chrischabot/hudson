import {
	type ParsedHudsonUrl,
	parseHudsonUrl,
	SETTINGS_SCREEN_IDS,
	type SettingsScreenId,
} from "@hudson/ui-logic";
import type { HostScreenTarget, ResolvedWorkspaceScreen, SettingsViewData } from "./types.ts";

const SETTINGS_ID_SET: ReadonlySet<string> = new Set(SETTINGS_SCREEN_IDS);

export function resolveSettingsScreenId(pathname: string): SettingsScreenId {
	if (pathname === "/settings" || pathname === "/settings/") return "general";
	const suffix = pathname.replace(/^\/settings\//u, "").split("/")[0] ?? "general";
	return SETTINGS_ID_SET.has(suffix) ? (suffix as SettingsScreenId) : "general";
}

function safeDecodeSegment(segment: string): string {
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

export function resolveWorkspaceRoute(
	hrefOrParsed: string | ParsedHudsonUrl,
): ResolvedWorkspaceScreen {
	const parsed = typeof hrefOrParsed === "string" ? parseHudsonUrl(hrefOrParsed) : hrefOrParsed;
	const hostThreadMatch = /^\/h\/([^/]+)\/t\/([^/]+)\/?$/u.exec(parsed.pathname);
	if (hostThreadMatch !== null) {
		const [, rawHost, rawThread] = hostThreadMatch;
		return {
			kind: "thread",
			hostId: safeDecodeSegment(rawHost ?? ""),
			threadId: safeDecodeSegment(rawThread ?? ""),
			isNew: false,
		};
	}
	const hostAliasMatch = /^\/h\/([^/]+)\/?$/u.exec(parsed.pathname);
	if (hostAliasMatch !== null) {
		return {
			kind: "hosts",
			hostId: safeDecodeSegment(hostAliasMatch[1] ?? ""),
		};
	}

	const route = parsed.route;
	switch (route._tag) {
		case "New":
			return { kind: "thread", threadId: "_new_", isNew: true };
		case "Thread":
			return { kind: "thread", threadId: route.params.threadId, isNew: false };
		case "StaffThread":
			return {
				kind: "thread",
				threadId: route.params.threadId,
				projectId: route.params.projectId,
				staffId: route.params.staffId,
				isNew: false,
			};
		case "NeedsYou":
			return {
				kind: "needs-you",
				...(parsed.rawSearch.item !== undefined ? { itemId: parsed.rawSearch.item } : {}),
			};
		case "Root":
		case "Today":
			return { kind: "today" };
		case "Prs":
			return { kind: "prs" };
		case "Chats":
			return { kind: "chats" };
		case "Archive":
			return { kind: "archive" };
		case "Projects":
			return { kind: "projects" };
		case "Project":
			return { kind: "projects", projectId: route.params.projectId };
		case "ProjectTab":
			return {
				kind: "projects",
				projectId: route.params.projectId,
				tab: route.params.tab,
			};
		case "ProjectStaff":
			return {
				kind: "projects",
				projectId: route.params.projectId,
				tab: `staff:${route.params.staffId}`,
			};
		case "Chief":
			return {
				kind: "chief",
				...(parsed.rawSearch.title !== undefined ? { shareTitle: parsed.rawSearch.title } : {}),
				...(parsed.rawSearch.text !== undefined ? { shareText: parsed.rawSearch.text } : {}),
			};
		case "Hosts":
			return { kind: "hosts" };
		case "HostDetail":
			return { kind: "hosts", hostId: route.params.hostId };
		case "Spaces":
			return { kind: "spaces" };
		case "SpaceBoard":
			return { kind: "spaces", slug: route.params.slug };
		case "Pair":
			return { kind: "pair" };
		case "Welcome":
			return { kind: "welcome" };
		case "Settings":
		case "SettingsAccount":
		case "SettingsAdvanced":
		case "SettingsAppearance":
		case "SettingsBrowser":
		case "SettingsChannels":
		case "SettingsGeneral":
		case "SettingsKeyboard":
		case "SettingsModels":
		case "SettingsNotifications":
		case "SettingsPayments":
		case "SettingsPrivacy":
		case "SettingsPreauthorisations":
		case "SettingsProjects":
		case "SettingsStorage":
		case "SettingsTools":
		case "SettingsUsage":
			return { kind: "settings", screenId: resolveSettingsScreenId(parsed.pathname) };
		case "Error":
			return {
				kind: "error",
				...(parsed.rawSearch.code !== undefined ? { code: parsed.rawSearch.code } : {}),
				...(parsed.rawSearch.message !== undefined ? { message: parsed.rawSearch.message } : {}),
			};
		case "NotFound":
			return { kind: "not-found", pathname: parsed.pathname };
	}
}

export function hostScreenTarget(
	history: {
		readonly settingsOpen: boolean;
		readonly current: { readonly parsed: ParsedHudsonUrl };
	},
	settings: SettingsViewData,
): HostScreenTarget | undefined {
	const route = resolveWorkspaceRoute(history.current.parsed);
	if (history.settingsOpen && route.kind !== "settings")
		return { kind: "settings", screenId: settings.activeScreen };
	switch (route.kind) {
		case "settings":
			return { kind: "settings", screenId: route.screenId };
		case "hosts":
			return { kind: "hosts", ...(route.hostId ? { hostId: route.hostId } : {}) };
		case "spaces":
			return { kind: "spaces", ...(route.slug ? { slug: route.slug } : {}) };
		case "projects":
			return route.projectId && route.tab === "sources"
				? { kind: "sources", projectId: route.projectId }
				: undefined;
		default:
			return undefined;
	}
}
