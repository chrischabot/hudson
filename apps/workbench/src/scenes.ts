import { type AppWorkspaceData, createThreadViewData, type ThreadViewData } from "@hudson/app";
import type { SupportedLocale } from "@hudson/app/i18n";
import { EMPTY_INBOX, type InboxViewData } from "@hudson/app/inbox/model";
import type { DirectorySnapshot, HostRecord } from "@hudson/client";
import { formatMinorUnits } from "@hudson/elements";
import type { HostReach, ThreadSummary, TranscriptRow } from "@hudson/shared/conversation";
import type { ThemeMode } from "@hudson/ui";
import type { HostViewportFacts } from "@hudson/ui-logic";
import { createFleetSimulator } from "./fleet-sim.ts";

type ProjectSummary =
	DirectorySnapshot["projects"] extends ReadonlyMap<string, infer V> ? V : never;

export type LabSceneCategory =
	| "core"
	| "threads"
	| "settings"
	| "projects"
	| "mobile"
	| "torture"
	| "fleet";

type LabViewportPreset = "desktop" | "web" | "mobile";

type LabThreadState =
	| "idle"
	| "streaming"
	| "approval"
	| "questionnaire"
	| "failed"
	| "sleeping"
	| "archived"
	| "compacted"
	| "tool-run"
	| "diff-viewer"
	| "terminal-viewer";

export interface LabScenePreset {
	readonly id: string;
	readonly title: string;
	readonly category: LabSceneCategory;
	readonly href: string;
	readonly viewport: LabViewportPreset;
	readonly theme: ThemeMode;
	readonly locale: SupportedLocale;
	readonly fontScale?: number;
	readonly rtl?: boolean;
	readonly worstCase?: boolean;
	readonly fleet?: boolean;
	readonly empty?: boolean;
	readonly offline?: boolean;
	readonly threadState?: LabThreadState;
	readonly openSortie?: boolean;
}

const VIEWPORT_FACTS_MAP: Readonly<Record<LabViewportPreset, HostViewportFacts>> = {
	desktop: {
		viewportWidthPx: 1440,
		viewportHeightPx: 900,
		mainWidthPx: 1166,
		coarsePointer: false,
		safeAreaTopPx: 0,
		safeAreaBottomPx: 0,
		safeAreaLeftPx: 0,
		safeAreaRightPx: 0,
		keyboardInsetPx: 0,
		reducedMotion: false,
	},
	web: {
		viewportWidthPx: 1024,
		viewportHeightPx: 768,
		mainWidthPx: 750,
		coarsePointer: false,
		safeAreaTopPx: 0,
		safeAreaBottomPx: 0,
		safeAreaLeftPx: 0,
		safeAreaRightPx: 0,
		keyboardInsetPx: 0,
		reducedMotion: false,
	},
	mobile: {
		viewportWidthPx: 390,
		viewportHeightPx: 844,
		mainWidthPx: 390,
		coarsePointer: true,
		safeAreaTopPx: 47,
		safeAreaBottomPx: 34,
		safeAreaLeftPx: 0,
		safeAreaRightPx: 0,
		keyboardInsetPx: 0,
		reducedMotion: false,
	},
};

export function viewportFactsForPreset(preset: LabViewportPreset): HostViewportFacts {
	return VIEWPORT_FACTS_MAP[preset];
}

const TORTURE_NAME =
	"supercalifragilisticexpialidocious_unbreakable_workspace_thread_identifier_0123456789abcdef0123456789abcdef";
const TORTURE_URL =
	"https://deployments.internal.hudson.example.com/org/super-long-unbreakable-path-segment-abcdefghijklmnopqrstuvwxyz0123456789";
const TORTURE_EMAIL =
	"very.long.unbreakable.owner.email.address.for.overflow.stress@sub.enterprise-domain.example.org";
const TORTURE_RTL =
	"مرحبا بالعالم · שלום עולם · 日本語テスト · 中文项目 · 한국어 · 👨‍👩‍👧‍👦🚀🔥 · e\u0301\u0302";

const scene = (
	id: string,
	title: string,
	category: LabSceneCategory,
	href: string,
	extra: Partial<Omit<LabScenePreset, "id" | "title" | "category" | "href">> = {},
): LabScenePreset => ({
	id,
	title,
	category,
	href,
	viewport: extra.viewport ?? "desktop",
	theme: extra.theme ?? "dark",
	locale: extra.locale ?? "en",
	...extra,
});

const CORE_SCENES: readonly LabScenePreset[] = [
	scene("today-desktop-dark", "Today (Desktop Dark)", "core", "/today"),
	scene("today-desktop-light", "Today (Desktop Light)", "core", "/today", { theme: "light" }),
	scene("chief-desktop-dark", "Chief of Staff (Dark)", "core", "/chief"),
	scene("chief-desktop-light", "Chief of Staff (Light)", "core", "/chief", { theme: "light" }),
	scene("needs-you-queue", "Needs You Queue", "core", "/needs-you"),
	scene("needs-you-light", "Needs You (Light)", "core", "/needs-you", { theme: "light" }),
	scene("chats-directory", "Chats Directory", "core", "/chats"),
	scene("archive-directory", "Retired Archive", "core", "/archive"),
	scene("hosts-matrix", "Hosts Topology", "core", "/hosts"),
	scene("pair-device", "Device Pairing", "core", "/pair"),
	scene("welcome-onboarding", "Onboarding Welcome", "core", "/welcome"),
	scene("new-thread-composer", "New Thread Starters", "core", "/new"),
	scene("spaces-board", "Spaces SQL Board", "core", "/spaces"),
	scene("web-1024-split", "Web 1024px Medium Shell", "core", "/t/thr_lab_idle", {
		viewport: "web",
	}),
];

const THREAD_SCENES: readonly LabScenePreset[] = [
	scene("thread-idle-dark", "Thread Idle (Dark)", "threads", "/t/thr_lab_idle", {
		threadState: "idle",
	}),
	scene("thread-idle-light", "Thread Idle (Light)", "threads", "/t/thr_lab_idle", {
		theme: "light",
		threadState: "idle",
	}),
	scene("thread-streaming", "Thread Active Streaming", "threads", "/t/thr_lab_streaming", {
		threadState: "streaming",
	}),
	scene("thread-approval-gate", "Thread Pending Approval", "threads", "/t/thr_lab_approval", {
		threadState: "approval",
	}),
	scene("thread-questionnaire", "Thread Questionnaire", "threads", "/t/thr_lab_question", {
		threadState: "questionnaire",
	}),
	scene("thread-failed", "Thread Failed Turn", "threads", "/t/thr_lab_failed", {
		threadState: "failed",
	}),
	scene("thread-sleeping", "Thread Sleeping", "threads", "/t/thr_lab_sleeping", {
		threadState: "sleeping",
	}),
	scene("thread-archived", "Thread Retired Read-Only", "threads", "/t/thr_lab_archived", {
		threadState: "archived",
	}),
	scene("thread-compacted", "Thread Compacted History", "threads", "/t/thr_lab_compacted", {
		threadState: "compacted",
	}),
	scene("thread-tool-run", "Thread WorkRun Trace", "threads", "/t/thr_lab_tools", {
		threadState: "tool-run",
	}),
	scene("thread-diff-viewer", "Thread Diff Dock", "threads", "/t/thr_lab_diff", {
		threadState: "diff-viewer",
	}),
	scene("thread-terminal-viewer", "Thread Terminal Dock", "threads", "/t/thr_lab_term", {
		threadState: "terminal-viewer",
	}),
];

const SETTINGS_SCENES: readonly LabScenePreset[] = (
	[
		["general", "Settings: General"],
		["appearance", "Settings: Appearance"],
		["account", "Settings: Account"],
		["models", "Settings: Models"],
		["tools", "Settings: Tools"],
		["channels", "Settings: Channels"],
		["notifications", "Settings: Notifications"],
		["privacy", "Settings: Privacy"],
		["keyboard", "Settings: Keyboard"],
		["payments", "Settings: Payments"],
		["usage", "Settings: Usage"],
		["projects", "Settings: Projects"],
		["storage", "Settings: Storage"],
		["browser", "Settings: Browser"],
		["preauthorisations", "Settings: Preauthorisations"],
		["advanced", "Settings: Advanced"],
	] as const
).map(([id, title]) => scene(`settings-${id}`, title, "settings", `/settings/${id}`));

const PROJECT_SCENES: readonly LabScenePreset[] = (
	[
		["overview", "Project Overview", "/projects/proj_alpha"],
		["memory", "Project Memory Inspector", "/projects/proj_alpha/memory"],
		["events", "Project Event Rules", "/projects/proj_alpha/events"],
		["plans", "Project Plans", "/projects/proj_alpha/plans"],
		["reports", "Project Reports", "/projects/proj_alpha/reports"],
		["sources", "Project Sources", "/projects/proj_alpha/sources"],
	] as const
).map(([id, title, href]) => scene(`project-${id}`, title, "projects", href));

const MOBILE_SCENES: readonly LabScenePreset[] = [
	scene("mobile-today-dark", "Mobile Today (390px Dark)", "mobile", "/today", {
		viewport: "mobile",
	}),
	scene("mobile-today-light", "Mobile Today (390px Light)", "mobile", "/today", {
		viewport: "mobile",
		theme: "light",
	}),
	scene("mobile-chief", "Mobile Chief (390px)", "mobile", "/chief", { viewport: "mobile" }),
	scene("mobile-needs-you", "Mobile Needs You (390px)", "mobile", "/needs-you", {
		viewport: "mobile",
	}),
	scene("mobile-thread-streaming", "Mobile Streaming Thread", "mobile", "/t/thr_lab_streaming", {
		viewport: "mobile",
		threadState: "streaming",
	}),
	scene("mobile-thread-approval", "Mobile Approval Thread", "mobile", "/t/thr_lab_approval", {
		viewport: "mobile",
		threadState: "approval",
	}),
	scene("mobile-hosts", "Mobile Hosts", "mobile", "/hosts", { viewport: "mobile" }),
	scene("mobile-settings-general", "Mobile Settings General", "mobile", "/settings/general", {
		viewport: "mobile",
	}),
	scene("mobile-pair", "Mobile Pair Device", "mobile", "/pair", { viewport: "mobile" }),
	scene("mobile-zh-cn", "Mobile zh-CN Locale", "mobile", "/today", {
		viewport: "mobile",
		locale: "zh-CN",
	}),
];

const TORTURE_AND_FLEET_SCENES: readonly LabScenePreset[] = [
	scene(
		"torture-worst-case-desktop",
		"Torture: Worst-Case Overflow",
		"torture",
		"/t/thr_lab_torture",
		{
			worstCase: true,
		},
	),
	scene("torture-worst-case-mobile", "Torture: Worst-Case Mobile", "torture", "/needs-you", {
		viewport: "mobile",
		theme: "light",
		worstCase: true,
	}),
	scene("torture-rtl-bidi", "Torture: RTL & BiDi Mixed", "torture", "/t/thr_lab_rtl", {
		rtl: true,
		worstCase: true,
	}),
	scene("torture-zh-cn-desktop", "Locale: zh-CN Desktop", "torture", "/settings/appearance", {
		locale: "zh-CN",
	}),
	scene("torture-zoom-200", "Torture: 200% Font Zoom", "torture", "/t/thr_lab_idle", {
		fontScale: 2,
	}),
	scene("torture-empty-workspace", "Torture: Zero Items Empty", "torture", "/today", {
		theme: "light",
		empty: true,
	}),
	scene("torture-all-hosts-offline", "Torture: Offline Degraded Hosts", "torture", "/hosts", {
		offline: true,
	}),
	scene("fleet-120-threads-desktop", "Fleet Sim: 120 Threads (Desktop)", "fleet", "/chats", {
		fleet: true,
	}),
	scene("fleet-120-threads-mobile", "Fleet Sim: 120 Threads (Mobile)", "fleet", "/chats", {
		viewport: "mobile",
		fleet: true,
	}),
	scene("sortie-full-palette", "Sortie Telemetry (Full 11 Hz)", "fleet", "/hosts", {
		fleet: true,
		openSortie: true,
	}),
];

export const LAB_SCENES: readonly LabScenePreset[] = [
	...CORE_SCENES,
	...THREAD_SCENES,
	...SETTINGS_SCENES,
	...PROJECT_SCENES,
	...MOBILE_SCENES,
	...TORTURE_AND_FLEET_SCENES,
];

const DEFAULT_LAB_SCENE: LabScenePreset = scene(
	"today-desktop-dark",
	"Today (Desktop Dark)",
	"core",
	"/today",
);

export function getLabScene(sceneId: string): LabScenePreset {
	return LAB_SCENES.find((s) => s.id === sceneId) ?? CORE_SCENES[0] ?? DEFAULT_LAB_SCENE;
}

export function listLabScenes(category?: LabSceneCategory): readonly LabScenePreset[] {
	return category ? LAB_SCENES.filter((s) => s.category === category) : LAB_SCENES;
}

function makeThreadSummary(
	threadId: string,
	hostId: string,
	title: string,
	nowMs: number,
	state: LabThreadState = "idle",
): ThreadSummary {
	return {
		threadId,
		hostId,
		rev: 1,
		title,
		titleSource: "user",
		kind: "thread",
		workKind: "coding",
		access: { level: "workspace", additions: [] },
		lifecycle: state === "archived" ? "archived" : "live",
		placement: { state: "here", arbiter: "settled", epoch: 1 },
		residency: "loaded",
		activity:
			state === "streaming" || state === "tool-run"
				? {
						kind: "running",
						since: nowMs - 12_000,
						flags: {
							streaming: state === "streaming",
							tool: state === "tool-run",
							compacting: false,
							retrying: false,
							needsUser: false,
						},
					}
				: state === "failed"
					? { kind: "failed", at: nowMs - 5_000 }
					: state === "sleeping"
						? { kind: "sleeping", until: nowMs + 3_600_000 }
						: { kind: "idle" },
		attention: {
			approvals: state === "approval" ? 1 : 0,
			questions: state === "questionnaire" ? 1 : 0,
			planReviews: 0,
			secrets: 0,
			decisions: 0,
			oldestPendingAt: state === "approval" || state === "questionnaire" ? nowMs - 20_000 : null,
			nextInteractionId: state === "approval" ? "int_lab_1" : null,
		},
		container: { kind: "project", projectId: "proj_alpha", member: "manager" },
		workspace: { label: "River Core", path: "/workspace/proj_alpha" },
		createdAt: nowMs - 120_000,
		lastInputAt: nowMs - 15_000,
		lastActivityAt: nowMs - 2_000,
		latestRun:
			state === "idle"
				? {
						requestedAt: nowMs - 25_000,
						startedAt: nowMs - 20_000,
						completedAt: nowMs - 2_000,
						outcome: "answered",
					}
				: null,
		lastVisitedAt: nowMs - 2_000,
		queued: state === "streaming" ? 1 : 0,
		activeConversation: "conv_1",
		head: null,
		pinnedAt: state === "approval" ? nowMs : null,
		pinOrderKey: state === "approval" ? "0" : null,
		snoozedUntil: null,
		settledAt: null,
	};
}

function makeSampleRows(s: LabScenePreset, nowMs: number): readonly TranscriptRow[] {
	const textPrefix = s.worstCase
		? `${TORTURE_NAME}\n${TORTURE_URL}\n${TORTURE_EMAIL}\n${TORTURE_RTL}`
		: "Verify deterministic carrier failover and zero-frame-drop streaming.";
	const rows: TranscriptRow[] = [
		{
			kind: "user",
			key: "user:1",
			turn: "user:1",
			entryId: 1,
			at: nowMs - 15_000,
			author: { kind: "owner", deviceId: "dev_1", deviceName: s.worstCase ? "X" : "Studio Mac" },
			text: textPrefix,
			attachments: [],
			status: "placed",
			delivery: "start",
			anchor: true,
		},
	];
	if (s.threadState === "compacted") {
		rows.push({
			kind: "compaction",
			key: "compact:1",
			turn: null,
			entryId: 2,
			at: nowMs - 10_000,
			state: "done",
			summary: "Compacted 42 earlier turns into summary",
		});
	}
	rows.push({
		kind: "response",
		key: "resp:2",
		turn: "user:1",
		entryId: 3,
		at: nowMs - 3_000,
		model: "standard",
		streaming: s.threadState === "streaming",
		final: s.threadState !== "streaming",
		blocks: [
			{
				kind: "text",
				key: "text:2",
				markdown: s.worstCase
					? `## ${TORTURE_NAME}\n\n- JPY: ${formatMinorUnits(999_999_999, "JPY")}\n- KWD: ${formatMinorUnits(9_876_543, "KWD")}`
					: s.threadState === "streaming"
						? "Streaming incremental HAST paragraph delta across two-lane channel…"
						: "Verification matrix completed with zero uncommitted WAL regressions.",
				state: s.threadState === "streaming" ? "streaming" : "done",
				citations: [],
			},
		],
	});
	return rows;
}

export function buildLabSceneWorkspace(preset: LabScenePreset): AppWorkspaceData {
	const nowMs = 1_760_000_000_000;
	if (preset.empty) {
		const emptyDir: DirectorySnapshot = {
			seq: 1,
			threads: new Map(),
			hosts: new Map(),
			projects: new Map(),
			members: new Map(),
			attention: new Map(),
			chief: null,
			published: new Map(),
			freshness: new Map(),
			more: new Map(),
			staleHosts: new Set(),
			departedThreads: new Map(),
			quiet: true,
		};
		return {
			scopeKey: "acct_lab:prin_owner",
			nowMs,
			directory: emptyDir,
			reachByHost: new Map(),
			directoryOrder: "activity",
			selectedThreadIds: new Set(),
			activeThreadId: null,
			threads: {},
			inbox: { ...EMPTY_INBOX, connected: true, status: "ready", nowMs },
			review: null,
			picker: null,
			threadAgent: null,
			project: {
				projectId: "proj_empty",
				projectName: "Empty Project",
				goal: "",
				instructions: "",
				reports: [],
				memories: [],
				events: [],
			},
			hosts: [],
			settings: {
				activeScreen: "general",
				theme: preset.theme,
				themePreference: preset.theme,
				textSize: 16,
				fontScale: preset.fontScale ?? 1,
				followUp: "steer",
				notificationsEnabled: true,
				notificationSound: false,
				accountId: "acct_lab",
				hostId: "host_mac",
			},
			pair: { link: "" },
			undoAvailable: false,
		};
	}

	const fleet = preset.fleet
		? createFleetSimulator({ threadCount: 120, seed: 42, startNowMs: nowMs }).snapshot()
		: null;

	const hosts = new Map<string, HostRecord>(
		fleet
			? fleet.directory.hosts
			: [
					[
						"host_mac",
						{
							hostId: "host_mac",
							rev: 1,
							name: "Studio Mac",
							kind: "this-device",
							version: "1.4.0",
							hubOnline: !preset.offline,
							lastSeenAt: nowMs,
						},
					],
					[
						"host_linux",
						{
							hostId: "host_linux",
							rev: 1,
							name: "Build Linux",
							kind: "linux",
							version: "1.4.0",
							hubOnline: false,
							lastSeenAt: nowMs - 90_000,
						},
					],
				],
	);

	const reachByHost = new Map<string, HostReach>(
		fleet
			? fleet.reachByHost
			: [
					["host_mac", preset.offline ? "unreachable" : "reachable"],
					["host_linux", "unreachable"],
				],
	);

	const threadsMap = new Map<string, ThreadSummary>(fleet ? fleet.directory.threads : []);
	const projectsMap = new Map<string, ProjectSummary>(
		fleet
			? fleet.directory.projects
			: [
					[
						"proj_alpha",
						{
							projectId: "proj_alpha",
							rev: 1,
							homeHostId: "host_mac",
							name: preset.worstCase ? TORTURE_NAME : "River Core",
							order: "00",
							managerThreadId: "thr_lab_idle",
							status: "active",
							updatedAt: nowMs - 86_400_000,
						},
					],
				],
	);

	const threadStates: ReadonlyArray<readonly [string, LabThreadState, string]> = [
		["thr_lab_idle", "idle", preset.worstCase ? TORTURE_NAME : "Release sign-off"],
		["thr_lab_streaming", "streaming", "Live token streaming"],
		["thr_lab_approval", "approval", "Confirm network policy"],
		["thr_lab_question", "questionnaire", "Select rollout cohort"],
		["thr_lab_failed", "failed", "Failing integration check"],
		["thr_lab_sleeping", "sleeping", "Morning briefing wake"],
		["thr_lab_archived", "archived", "Retired refactor branch"],
		["thr_lab_compacted", "compacted", "Long multi-day session"],
		["thr_lab_tools", "tool-run", "Running cargo + bun gates"],
		["thr_lab_diff", "diff-viewer", "Inspect diff patches"],
		["thr_lab_term", "terminal-viewer", "Tail daemon PTY"],
		["thr_lab_torture", "idle", TORTURE_NAME],
		["thr_lab_rtl", "idle", TORTURE_RTL],
	];

	const threads: Record<string, ThreadViewData> = {};
	for (const [id, st, title] of threadStates) {
		threadsMap.set(id, makeThreadSummary(id, "host_mac", title, nowMs, st));
		const base = createThreadViewData({
			threadId: id,
			hostId: "host_mac",
			title,
			rows: makeSampleRows(preset, nowMs),
			running: st === "streaming" || st === "tool-run",
		});
		threads[id] = {
			...base,
			...(st === "approval"
				? {
						approval: {
							interactionId: "int_lab_1",
							revision: 1,
							tool: "shell_exec",
							title: "Approve sandboxed git push?",
							detail: "git push origin main --dry-run",
						},
					}
				: {}),
			...(st === "diff-viewer"
				? {
						activeViewer: {
							kind: "diff",
							viewerId: "viewer_diff_1",
							fileName: "packages/app/src/sortie/view.ts",
							before: "export const mode = 'calm';\n",
							after: "export const mode = 'full';\n",
							mode: "split",
						},
					}
				: {}),
			...(st === "terminal-viewer"
				? {
						activeViewer: {
							kind: "terminal",
							viewerId: "viewer_term_1",
							title: "daemon-pty",
							ptyId: "pty_1",
						},
					}
				: {}),
		};
	}

	const inboxItems: InboxViewData["shown"] = [
		{
			itemId: "decision:lab_1",
			revision: 1,
			tab: "needs_you",
			kind: "decision",
			actor: {
				kind: "agent",
				name: preset.worstCase ? TORTURE_NAME : "Chief of Staff",
				harness: "codex",
				threadId: "thr_lab_approval",
			},
			sources: ["codex"],
			subject: preset.worstCase ? TORTURE_NAME : "Approve N-1 release cut",
			ask: preset.worstCase ? TORTURE_RTL : "Confirm cutover to 1.4.0 after healer check passes.",
			status: "Needs input",
			priority: { level: 3, reason: "Release gate" },
			scope: null,
			projectId: "proj_alpha",
			projectName: "River Core",
			hostId: "host_mac" as never,
			readyAt: nowMs - 10_000,
			updatedAt: nowMs - 5_000,
			deadlineAt: null,
			blocks: preset.worstCase ? 999_999 : 2,
			unseen: true,
			snoozedUntil: null,
			disposition: null,
		},
	];

	const activeThreadId = preset.href.startsWith("/t/") ? preset.href.slice(3) : "thr_lab_idle";

	return {
		scopeKey: "acct_lab:prin_owner",
		nowMs,
		directory: {
			seq: fleet?.directory.seq ?? 12,
			threads: threadsMap,
			hosts,
			projects: projectsMap,
			members: new Map(),
			attention: new Map(),
			chief: null,
			published: new Map(),
			freshness: new Map(
				Array.from(reachByHost.entries(), ([id, r]) => [id, r === "reachable" ? "live" : "cached"]),
			),
			more: new Map(),
			staleHosts: new Set(),
			departedThreads: new Map(),
			quiet: false,
		},
		reachByHost,
		directoryOrder: "activity",
		selectedThreadIds: new Set(),
		activeThreadId,
		threads,
		inbox: {
			...EMPTY_INBOX,
			connected: !preset.offline,
			status: "ready",
			nowMs,
			shown: inboxItems,
			counts: { needsYou: inboxItems.length, inProgress: 2, closed: 4 },
		},
		review: null,
		picker: null,
		threadAgent: null,
		project: {
			projectId: "proj_alpha",
			projectName: preset.worstCase ? TORTURE_NAME : "River Core",
			goal: preset.rtl ? TORTURE_RTL : "Ship 100% deterministic offline UI lab.",
			instructions: "Keep every frame inside 16ms.",
			reports: [
				{
					reportId: "rep_lab_1",
					title: "W2/W3 Frame Budget Report",
					summary: "All 68 scenes verified offline.",
					verificationStatus: "verified",
					acceptanceStatus: "delivered",
					evidence: [],
				},
			],
			memories: [
				{
					memoryId: "mem_lab_1",
					subject: "SSR Privacy",
					text: "Never leak secrets into SSR or history.state.",
					category: "decision",
					privacy: "owner_private",
					revision: 1,
					tags: ["ssr", "b1"],
				},
			],
			events: [
				{
					ruleId: "evt_lab_1",
					name: "Nightly NAT Smoke",
					trigger: "cron:0 3 * * *",
					prompt: "Verify bwrap NAT roaming matrix.",
					enabled: true,
				},
			],
		},
		hosts: Array.from(hosts.values()).map((host) => ({
			host,
			reach: reachByHost.get(host.hostId) ?? "reachable",
			directCarrier: reachByHost.get(host.hostId) === "reachable" ? "unix" : null,
			halted: false,
		})),
		settings: {
			activeScreen: preset.href.startsWith("/settings/")
				? (preset.href.slice("/settings/".length) as AppWorkspaceData["settings"]["activeScreen"])
				: "general",
			theme: preset.theme,
			themePreference: preset.theme,
			textSize: 16,
			fontScale: preset.fontScale ?? 1,
			followUp: "steer",
			notificationsEnabled: true,
			notificationSound: false,
			accountId: "acct_lab",
			hostId: "host_mac",
		},
		pair: { link: "" },
		undoAvailable: false,
	};
}
