import type { DevicePrefsApi, DirectorySnapshot } from "@hudson/client";
import type { ComposerWhenBusy, McpAppController } from "@hudson/elements";
import type { HostReach, TranscriptRow } from "@hudson/shared/conversation";
import { createMessageScrollerController, type ThemeMode } from "@hudson/ui";
import type * as Effect from "effect/Effect";
import { EMPTY_INBOX } from "../inbox/model.ts";
import {
	type AppWorkspaceData,
	SETTINGS_TEXT_SIZES,
	type ThemePreference,
	type ThreadViewData,
	threadScrollerRows,
} from "../workspace-views.ts";

type DevicePrefs = Effect.Success<ReturnType<DevicePrefsApi["refresh"]>>;

export function resolveTheme(preference: ThemePreference, system: ThemeMode): ThemeMode {
	return preference === "system" ? system : preference;
}

export function settingsFromDevicePrefs(prefs: DevicePrefs, systemTheme: ThemeMode) {
	const size =
		SETTINGS_TEXT_SIZES.find((entry) => entry.textSize === prefs.textSize) ??
		SETTINGS_TEXT_SIZES[1];
	return {
		themePreference: prefs.theme,
		theme: resolveTheme(prefs.theme, systemTheme),
		textSize: size.textSize,
		fontScale: size.fontScale,
		followUp: prefs.followUp,
		notificationsEnabled: prefs.notifications.enabled,
		notificationSound: prefs.notifications.sound,
		productUsage: prefs.productTelemetry?.usage === true,
		productCrashes: prefs.productTelemetry?.crashes === true,
	} as const;
}

export const whenBusyFor = (settings: AppWorkspaceData["settings"]): ComposerWhenBusy =>
	settings.followUp === "queue" ? "followUp" : "steer";

function defaultDirectorySnapshot(): DirectorySnapshot {
	return {
		seq: 0,
		hosts: new Map(),
		threads: new Map(),
		projects: new Map(),
		members: new Map(),
		attention: new Map(),
		chief: null,
		published: new Map(),
		freshness: new Map(),
		more: new Map(),
		staleHosts: new Set(),
		departedThreads: new Map(),
		quiet: false,
	};
}

export function defaultWorkspaceData(scopeKey: string, nowMs: number): AppWorkspaceData {
	return {
		scopeKey,
		nowMs,
		directory: defaultDirectorySnapshot(),
		reachByHost: new Map<string, HostReach>(),
		directoryOrder: "activity",
		selectedThreadIds: new Set<string>(),
		activeThreadId: null,
		threads: {},
		inbox: EMPTY_INBOX,
		review: null,
		picker: null,
		threadAgent: null,
		project: {
			projectId: "",
			projectName: "",
			goal: "",
			instructions: "",
			reports: [],
			memories: [],
			events: [],
		},
		hosts: [],
		settings: {
			activeScreen: "general",
			theme: "dark",
			themePreference: "system",
			textSize: 16,
			fontScale: 1,
			followUp: "steer",
			notificationsEnabled: true,
			notificationSound: true,
			accountId: "",
			hostId: "",
		},
		pair: { link: "" },
		undoAvailable: false,
	};
}

export function createThreadViewData(options: {
	readonly threadId: string;
	readonly hostId?: string;
	readonly conversationId?: string;
	readonly historyGeneration?: number;
	readonly title: string;
	readonly rows: readonly TranscriptRow[];
	readonly running?: boolean;
	readonly composerDraft?: string;
	readonly composerWhenBusy?: ComposerWhenBusy;
	readonly activeViewer?: ThreadViewData["activeViewer"];
	readonly questionnaire?: ThreadViewData["questionnaire"];
	readonly mcpAppControllers?: Readonly<Record<string, McpAppController>>;
	readonly viewportHeightPx?: number;
	readonly containerWidthPx?: number;
	readonly scrollerMode?: "virtual" | "standard";
}): ThreadViewData {
	const scroller = createMessageScrollerController({
		mode: options.scrollerMode ?? "standard",
		rows: threadScrollerRows(options.rows),
		viewportHeightPx: options.viewportHeightPx ?? 600,
		containerWidthPx: options.containerWidthPx ?? 800,
	});
	return {
		threadId: options.threadId,
		hostId: options.hostId ?? "host_local",
		conversationId: options.conversationId ?? "conv_1",
		historyGeneration: options.historyGeneration ?? 0,
		title: options.title,
		running: options.running ?? false,
		rows: options.rows,
		selectedRowKey: null,
		scrollerSnapshot: scroller.snapshot(),
		widthBucket: options.containerWidthPx ?? 800,
		fontScale: 1,
		searchOpen: false,
		searchQuery: "",
		searchHits: [],
		searchActiveIndex: 0,
		composerDraft: options.composerDraft ?? "",
		composerWhenBusy: options.composerWhenBusy ?? "steer",
		composerAttachments: [],
		composerQueuedInputs: [],
		...(options.activeViewer !== undefined ? { activeViewer: options.activeViewer } : {}),
		...(options.questionnaire !== undefined ? { questionnaire: options.questionnaire } : {}),
		...(options.mcpAppControllers !== undefined
			? { mcpAppControllers: options.mcpAppControllers }
			: {}),
	};
}

export function editedSettings(settings: AppWorkspaceData["settings"]) {
	return {
		...settings,
		...(settings.lastSavedScreen === settings.activeScreen
			? { lastSavedScreen: undefined, lastReceiptStatus: undefined }
			: {}),
		errorMessage: undefined,
	};
}
