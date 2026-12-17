import * as BrowserHost from "@effect/ui/html/BrowserHost";
import * as Html from "@effect/ui/html/Html";
import * as HtmlServer from "@effect/ui/html/HtmlServer";
import * as Query from "@effect/ui/Query";
import * as UiSchema from "@effect/ui/UiSchema";
import {
	type AppWorkspaceData,
	applySettingsFieldChange,
	type B1LeakageAuditResult,
	type CreateHudsonAppControllerOptions,
	createHudsonAppController,
	createThreadViewData,
	DirectoryListView,
	type HudsonAppController,
	HudsonAppShell,
	type HudsonAppShellProps,
	resolveTheme,
	type ShellViewerPlacement,
	type ThreadActionKind,
	type ThreadViewData,
} from "@hudson/app";
import { EMPTY_INBOX, type InboxViewData } from "@hudson/app/inbox/model";
import { loadInboxScreen } from "@hudson/app/inbox/screen";
import type { DirectorySnapshot, HostRecord, TranscriptEntry } from "@hudson/client";
import { formatMinorUnits as formatDisplayMinorUnits } from "@hudson/elements";
import type { HostReach, ThreadSummary, TranscriptRow } from "@hudson/shared/conversation";
import {
	Badge,
	Banner,
	Button,
	Card,
	Empty,
	IdleCupState,
	type ThemeMode,
	ToastService,
	UiEmailPreview,
	UiKeyValueList,
	UiMetric,
	UiStack,
	UiText,
} from "@hudson/ui";
import { DEFAULT_UI_SPEC_INTERACTIVE_STATE, UI_SPEC_CASES } from "@hudson/ui/ui-spec-showcase";
import {
	currencyMinorExponent,
	evaluateShellLayout,
	type HostViewportFacts,
	type SettingsScreenId,
} from "@hudson/ui-logic";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

type WorkbenchRouteKind = "ui-spec" | "m3-34" | "app" | "bench" | "b1-audit";
export type WorkbenchShellTarget = "desktop" | "web" | "phone";
type WorkbenchDataMode = "demo" | "worst-case";

interface Iso4217CurrencyFixture {
	readonly currency: string;
	readonly decimals: number;
	readonly minorUnits: number;
	readonly displayInput: string;
	readonly formattedDisplay: string;
}

interface BreakUiDataset {
	readonly ultraLongUnbreakableName: string;
	readonly ultraLongUrl: string;
	readonly ultraLongEmail: string;
	readonly oneLetterNames: readonly string[];
	readonly hugeCount: number;
	readonly zeroCount: number;
	readonly multilingualRtlEmojiCombining: string;
	readonly currencies: readonly Iso4217CurrencyFixture[];
	readonly emptyNoticeTitle: string;
}

export const BREAK_UI_FIXTURES: BreakUiDataset = {
	ultraLongUnbreakableName:
		"supercalifragilisticexpialidocious_unbreakable_workspace_thread_identifier_with_zero_spaces_0123456789abcdef0123456789abcdef",
	ultraLongUrl:
		"https://deployments.internal.hudson.example.com/org/super-long-unbreakable-path-segment-without-hyphens-abcdefghijklmnopqrstuvwxyz0123456789?ref=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
	ultraLongEmail:
		"very.long.unbreakable.owner.email.address.for.overflow.stress.testing@sub.enterprise-domain-without-breaks.example.org",
	oneLetterNames: ["A", "X", "Z"],
	hugeCount: 999_999,
	zeroCount: 0,
	multilingualRtlEmojiCombining:
		"日本語テスト · 中文项目 · 한국어 스레드 · مرحبا بالعالم · 👨‍👩‍👧‍👦🚀🔥 · e\u0301\u0302\u0303\u0304",
	currencies: [
		{
			currency: "JPY",
			decimals: currencyMinorExponent("JPY"),
			minorUnits: 999_999_999,
			displayInput: "999999999",
			formattedDisplay: formatDisplayMinorUnits(999_999_999, "JPY"),
		},
		{
			currency: "USD",
			decimals: currencyMinorExponent("USD"),
			minorUnits: 123_456_789,
			displayInput: "1234567.89",
			formattedDisplay: formatDisplayMinorUnits(123_456_789, "USD"),
		},
		{
			currency: "KWD",
			decimals: currencyMinorExponent("KWD"),
			minorUnits: 9_876_543,
			displayInput: "9876.543",
			formattedDisplay: formatDisplayMinorUnits(9_876_543, "KWD"),
		},
		{
			currency: "LYD",
			decimals: currencyMinorExponent("LYD"),
			minorUnits: 4_321_000,
			displayInput: "4321.000",
			formattedDisplay: formatDisplayMinorUnits(4_321_000, "LYD"),
		},
		{
			currency: "CLF",
			decimals: currencyMinorExponent("CLF"),
			minorUnits: 5_000_000,
			displayInput: "500.0000",
			formattedDisplay: formatDisplayMinorUnits(5_000_000, "CLF"),
		},
	],
	emptyNoticeTitle: "All clear",
};

interface MixedTranscriptGenerationOptions {
	readonly entryCount?: number;
	readonly targetPayloadBytes?: number;
	readonly startTimestampMs?: number;
	readonly lastVisitedAt?: number;
}

interface GeneratedMixedTranscript {
	readonly entries: readonly TranscriptEntry[];
	readonly totalPayloadBytes: number;
	readonly lastVisitedAt: number;
	readonly crossWindowCallIds: readonly string[];
	readonly crossWindowOpenerIds: readonly number[];
	readonly planRevisions: readonly number[];
}

const utf8Encoder = new TextEncoder();

export function estimateTranscriptEntryBytes(entry: TranscriptEntry): number {
	switch (entry.kind) {
		case "user":
		case "assistant":
			return utf8Encoder.encode(entry.text).byteLength;
		case "tool_call":
			return utf8Encoder.encode(`${entry.callId}:${entry.toolName}:${JSON.stringify(entry.input)}`)
				.byteLength;
		case "tool_result":
			return utf8Encoder.encode(`${entry.summary}:${entry.output}`).byteLength;
		case "update_plan":
			return utf8Encoder.encode(`${entry.title}:${entry.summary}`).byteLength;
		case "wake":
			return utf8Encoder.encode(`${entry.title}:${entry.body}`).byteLength;
		case "interaction_notice":
			return utf8Encoder.encode(entry.label).byteLength;
		case "compaction":
			return utf8Encoder.encode(entry.label).byteLength;
		case "reset":
			return utf8Encoder.encode(entry.reason).byteLength;
		case "hudson.run_end":
			return 64;
	}
}

export function generateMixedHeightTranscript(
	options: MixedTranscriptGenerationOptions = {},
): GeneratedMixedTranscript {
	const entryCount = Math.max(100, options.entryCount ?? 2_500);
	const targetPayloadBytes = Math.max(64 * 1024, options.targetPayloadBytes ?? 2 * 1024 * 1024);
	const startTimestampMs = options.startTimestampMs ?? 1_700_000_000_000;
	const perEntryTargetBytes = Math.max(120, Math.ceil((targetPayloadBytes * 1.15) / entryCount));

	const entries: TranscriptEntry[] = [];
	const crossWindowCallIds: string[] = [];
	const crossWindowOpenerIds: number[] = [];
	const planRevisions: number[] = [];

	const pendingToolCalls: { readonly callId: string; readonly resolveAt: number }[] = [];
	const pendingRunEnds: {
		readonly openerEntryId: number;
		readonly taskId: number;
		readonly resolveAt: number;
		readonly filesChanged: number;
	}[] = [];

	let activeOpenerEntryId = 1;
	let planRev = 0;
	let totalPayloadBytes = 0;

	const makePadding = (seed: number, targetLen: number): string => {
		const block = `segment-${seed}-alpha-beta-gamma-delta-epsilon-zeta-eta-theta-iota-kappa-lambda-mu `;
		const repeats = Math.max(1, Math.ceil(targetLen / block.length));
		return block.repeat(repeats).slice(0, targetLen);
	};

	let entryId = 1;
	while (entries.length < entryCount) {
		const idx = entries.length;
		const dayOffsetMs = Math.floor(idx / 420) * 86_400_000;
		const createdAt = startTimestampMs + dayOffsetMs + (idx % 420) * 15_000;

		const dueToolIdx = pendingToolCalls.findIndex((p) => p.resolveAt <= entryId);
		if (dueToolIdx >= 0) {
			const due = pendingToolCalls.splice(dueToolIdx, 1)[0];
			if (due !== undefined) {
				const ok = entryId % 9 !== 0;
				const resultEntry: TranscriptEntry = {
					entryId,
					kind: "tool_result",
					createdAt,
					callId: due.callId,
					ok,
					summary: ok ? `Completed ${due.callId}` : `Failed ${due.callId}`,
					output: makePadding(entryId, perEntryTargetBytes),
				};
				entries.push(resultEntry);
				totalPayloadBytes += estimateTranscriptEntryBytes(resultEntry);
				entryId += 1;
				continue;
			}
		}

		const dueRunIdx = pendingRunEnds.findIndex((p) => p.resolveAt <= entryId);
		if (dueRunIdx >= 0) {
			const due = pendingRunEnds.splice(dueRunIdx, 1)[0];
			if (due !== undefined) {
				const runEndEntry: TranscriptEntry = {
					entryId,
					kind: "hudson.run_end",
					createdAt,
					openerEntryId: due.openerEntryId,
					outcome: entryId % 17 === 0 ? "interrupted" : "answered",
					filesChanged: due.filesChanged,
					taskId: due.taskId,
				};
				entries.push(runEndEntry);
				totalPayloadBytes += estimateTranscriptEntryBytes(runEndEntry);
				entryId += 1;
				continue;
			}
		}

		const slot = idx % 15;
		let entry: TranscriptEntry;
		if (slot === 0) {
			activeOpenerEntryId = entryId;
			const isLongSpan = idx % 90 === 0;
			const resolveSpan = isLongSpan ? 160 : 14;
			if (isLongSpan) {
				crossWindowOpenerIds.push(entryId);
			}
			pendingRunEnds.push({
				openerEntryId: entryId,
				taskId: entryId * 10,
				resolveAt: Math.min(entryCount - 1, entryId + resolveSpan),
				filesChanged: (idx % 4) + 1,
			});
			entry = {
				entryId,
				kind: "user",
				createdAt,
				text:
					idx % 45 === 0
						? `Investigate ${BREAK_UI_FIXTURES.multilingualRtlEmojiCombining} (${entryId})\n${makePadding(entryId, Math.floor(perEntryTargetBytes * 0.7))}`
						: `Turn ${entryId}: ${makePadding(entryId, Math.floor(perEntryTargetBytes * 0.6))}`,
				authorName: idx % 2 === 0 ? "Studio Mac" : "Phone",
			};
		} else if (slot === 3 || slot === 8) {
			const callId = `call_${entryId}`;
			const longDelay = idx % 60 === 3;
			const resolveSpan = longDelay ? 140 : 4;
			if (longDelay) {
				crossWindowCallIds.push(callId);
			}
			pendingToolCalls.push({
				callId,
				resolveAt: Math.min(entryCount - 2, entryId + resolveSpan),
			});
			entry = {
				entryId,
				kind: "tool_call",
				createdAt,
				callId,
				toolName: slot === 3 ? "shell_exec" : "workspace_read",
				input: {
					cmd: `bun test --filter case-${entryId}`,
					detail: makePadding(entryId, Math.floor(perEntryTargetBytes * 0.4)),
				},
				openerEntryId: activeOpenerEntryId,
				taskId: activeOpenerEntryId * 10,
			};
		} else if (slot === 6) {
			planRev += 1;
			planRevisions.push(planRev);
			entry = {
				entryId,
				kind: "update_plan",
				createdAt,
				planRevision: planRev,
				title: `Execution plan rev ${planRev}`,
				summary: makePadding(entryId, Math.floor(perEntryTargetBytes * 0.5)),
			};
		} else if (slot === 10) {
			entry = {
				entryId,
				kind: "interaction_notice",
				createdAt,
				interactionId: `int_${entryId}`,
				outcome: entryId % 3 === 0 ? "answered" : entryId % 3 === 1 ? "declined" : "expired",
				label: `Owner decision #${entryId}`,
			};
		} else if (slot === 12 && idx % 150 === 12) {
			entry = {
				entryId,
				kind: "compaction",
				createdAt,
				label: `Compacted prior context through entry ${entryId}`,
				inFlight: false,
			};
		} else if (slot === 13 && idx % 300 === 13) {
			entry = {
				entryId,
				kind: "wake",
				createdAt,
				title: `Event wake #${entryId}`,
				body: makePadding(entryId, Math.floor(perEntryTargetBytes * 0.5)),
			};
		} else if (slot === 14 && idx % 600 === 14) {
			entry = {
				entryId,
				kind: "reset",
				createdAt,
				reason: `Branch reset checkpoint at ${entryId}`,
			};
		} else {
			const codeFence =
				slot === 2 || slot === 9
					? `\n\n\`\`\`ts\nexport function step_${entryId}(x: number): number {\n\treturn x + ${entryId};\n}\n\`\`\`\n\n`
					: "\n\n";
			const heading = slot === 1 ? `## Analysis ${entryId}\n\n` : "";
			const bodyBudget = Math.max(
				80,
				Math.floor(perEntryTargetBytes * 1.35) - heading.length - codeFence.length,
			);
			entry = {
				entryId,
				kind: "assistant",
				createdAt,
				text: `${heading}${makePadding(entryId, bodyBudget)}${codeFence}- bullet ${entryId}\n- status verified`,
				streaming: false,
				openerEntryId: activeOpenerEntryId,
			};
		}

		entries.push(entry);
		totalPayloadBytes += estimateTranscriptEntryBytes(entry);
		entryId += 1;
	}

	const midpoint = entries[Math.floor(entries.length * 0.72)];
	const lastVisitedAt = options.lastVisitedAt ?? (midpoint?.createdAt ?? startTimestampMs) - 1;

	return {
		entries,
		totalPayloadBytes,
		lastVisitedAt,
		crossWindowCallIds,
		crossWindowOpenerIds,
		planRevisions,
	};
}

export function makeFixtureThreadSummary(
	overrides: Partial<ThreadSummary> & { readonly threadId: string; readonly hostId: string },
): ThreadSummary {
	return {
		threadId: overrides.threadId,
		hostId: overrides.hostId,
		rev: overrides.rev ?? 1,
		title: overrides.title ?? "Thread",
		titleSource: overrides.titleSource ?? "user",
		kind: overrides.kind ?? "thread",
		workKind: overrides.workKind ?? "coding",
		access: overrides.access ?? { level: "workspace", additions: [] },
		lifecycle: overrides.lifecycle ?? "live",
		placement: overrides.placement ?? { state: "here", arbiter: "settled", epoch: 1 },
		residency: overrides.residency ?? "loaded",
		activity: overrides.activity ?? { kind: "idle" },
		attention: overrides.attention ?? {
			approvals: 0,
			questions: 0,
			planReviews: 0,
			secrets: 0,
			decisions: 0,
			oldestPendingAt: null,
			nextInteractionId: null,
		},
		container: overrides.container ?? { kind: "ordinary" },
		createdAt: overrides.createdAt ?? 1_700_000_000_000,
		lastInputAt: overrides.lastInputAt ?? null,
		lastActivityAt: overrides.lastActivityAt ?? 1_700_000_000_000,
		latestRun: overrides.latestRun ?? null,
		lastVisitedAt: overrides.lastVisitedAt ?? 0,
		queued: overrides.queued ?? 0,
		activeConversation: overrides.activeConversation ?? "conv_1",
		head: overrides.head ?? 1,
		pinnedAt: overrides.pinnedAt ?? null,
		pinOrderKey: overrides.pinOrderKey ?? null,
		snoozedUntil: overrides.snoozedUntil ?? null,
		settledAt: overrides.settledAt ?? null,
		...(overrides.projectId !== undefined ? { projectId: overrides.projectId } : {}),
		...(overrides.workspace !== undefined ? { workspace: overrides.workspace } : {}),
	};
}

interface M334ShellViewportSpec {
	readonly shell: WorkbenchShellTarget;
	readonly facts: HostViewportFacts;
}

export const M3_34_SHELL_VIEWPORTS: Readonly<Record<WorkbenchShellTarget, M334ShellViewportSpec>> =
	{
		desktop: {
			shell: "desktop",
			facts: {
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
		},
		web: {
			shell: "web",
			facts: {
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
		},
		phone: {
			shell: "phone",
			facts: {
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
		},
	};

interface M334ExpectedRowProjection {
	readonly threadId: string;
	readonly status: string;
	readonly label: string;
	readonly unread: boolean;
	readonly pinned: boolean;
	readonly accessibleName: string;
}

interface M334ExpectedShellLayout {
	readonly widthClass: "wide" | "medium" | "compact";
	readonly sidebarMode: "reserved-track" | "overlay" | "compact-sheet";
	readonly inspectorPlacement: "docked" | "sheet-side" | "sheet-full";
	readonly bottomPlacement: "docked" | "sheet-bottom";
}

export const M3_34_EXPECTED_SHELL_LAYOUTS: Readonly<
	Record<WorkbenchShellTarget, M334ExpectedShellLayout>
> = {
	desktop: {
		widthClass: "wide",
		sidebarMode: "reserved-track",
		inspectorPlacement: "docked",
		bottomPlacement: "docked",
	},
	web: {
		widthClass: "medium",
		sidebarMode: "reserved-track",
		inspectorPlacement: "sheet-side",
		bottomPlacement: "docked",
	},
	phone: {
		widthClass: "compact",
		sidebarMode: "compact-sheet",
		inspectorPlacement: "sheet-full",
		bottomPlacement: "sheet-bottom",
	},
};

// invariant(05-M3.34): independent hardcoded oracle table so directory ordering, statuses, unread flags, and accessible names are never derived from buildDirectoryList
const M3_34_EXPECTED_PINNED_ORDER: readonly string[] = ["m334_pinned_approval"];

const M3_34_EXPECTED_ACTIVITY_ORDER: readonly string[] = [
	"m334_failed_unread",
	"m334_limited_budget",
	"m334_moving",
	"m334_running",
	"m334_done_unread",
	"m334_offline",
	"m334_stored",
	"m334_waiting_sleep",
];

export const M3_34_EXPECTED_VISIBLE_ORDER: readonly string[] = [
	...M3_34_EXPECTED_PINNED_ORDER,
	...M3_34_EXPECTED_ACTIVITY_ORDER,
];

const M3_34_EXPECTED_HOST_GROUP_IDS: readonly string[] = [
	"host:host_mac",
	"host:host_ctr",
	"host:host_linux",
];

const M3_34_EXPECTED_ROWS_DEMO: Readonly<Record<string, M334ExpectedRowProjection>> = {
	m334_pinned_approval: {
		threadId: "m334_pinned_approval",
		status: "input",
		label: "Confirm",
		unread: false,
		pinned: true,
		accessibleName: "Release sign-off, Confirm, Studio Mac",
	},
	m334_running: {
		threadId: "m334_running",
		status: "running",
		label: "Working",
		unread: false,
		pinned: false,
		accessibleName: "Active build, Working, Studio Mac",
	},
	m334_done_unread: {
		threadId: "m334_done_unread",
		status: "done",
		label: "Done",
		unread: true,
		pinned: false,
		accessibleName: "Compiler verification, Done, Build Container",
	},
	m334_failed_unread: {
		threadId: "m334_failed_unread",
		status: "failed",
		label: "Failed",
		unread: false,
		pinned: false,
		accessibleName: "Failing integration, Failed, Studio Mac",
	},
	m334_limited_budget: {
		threadId: "m334_limited_budget",
		status: "limited",
		label: "Budget reached",
		unread: false,
		pinned: false,
		accessibleName: "Commerce run, Budget reached, Build Container",
	},
	m334_moving: {
		threadId: "m334_moving",
		status: "starting",
		label: "Moving",
		unread: false,
		pinned: false,
		accessibleName: "Teleport handoff, Moving, Studio Mac",
	},
	m334_waiting_sleep: {
		threadId: "m334_waiting_sleep",
		status: "waiting",
		label: "Sleeping until 23:23",
		unread: false,
		pinned: false,
		accessibleName: "Scheduled digest, Sleeping until 23:23, Studio Mac",
	},
	m334_stored: {
		threadId: "m334_stored",
		status: "suspended",
		label: "Stored",
		unread: false,
		pinned: false,
		accessibleName: "Cold archive draft, Stored, Build Container",
	},
	m334_offline: {
		threadId: "m334_offline",
		status: "unreachable",
		label: "Offline",
		unread: false,
		pinned: false,
		accessibleName: "Remote host thread, Offline, Linux Dev",
	},
};

export const M3_34_EXPECTED_ROWS_WORST_CASE: Readonly<Record<string, M334ExpectedRowProjection>> = {
	...M3_34_EXPECTED_ROWS_DEMO,
	m334_pinned_approval: {
		threadId: "m334_pinned_approval",
		status: "input",
		label: "Confirm",
		unread: false,
		pinned: true,
		accessibleName: `${BREAK_UI_FIXTURES.ultraLongUnbreakableName}, Confirm, Studio Mac`,
	},
	m334_running: {
		threadId: "m334_running",
		status: "running",
		label: "Working",
		unread: false,
		pinned: false,
		accessibleName: `${BREAK_UI_FIXTURES.multilingualRtlEmojiCombining}, Working, Studio Mac`,
	},
	m334_done_unread: {
		threadId: "m334_done_unread",
		status: "done",
		label: "Done",
		unread: true,
		pinned: false,
		accessibleName: "A, Done, Build Container",
	},
};

interface M334FixtureTable {
	readonly nowMs: number;
	readonly directory: DirectorySnapshot;
	readonly reachByHost: ReadonlyMap<string, HostReach>;
	readonly expectedActivityOrder: readonly string[];
	readonly expectedPinnedOrder: readonly string[];
	readonly expectedHostGroupIds: readonly string[];
	readonly expectedRowsById: Readonly<Record<string, M334ExpectedRowProjection>>;
}

export function createM334FixtureTable(mode: WorkbenchDataMode = "demo"): M334FixtureTable {
	const nowMs = 1_700_000_600_000;
	const hostLocal: HostRecord = {
		hostId: "host_mac",
		rev: 1,
		name: "Studio Mac",
		kind: "this-device",
		version: "1.0.0",
		hubOnline: true,
		lastSeenAt: nowMs,
	};
	const hostContainer: HostRecord = {
		hostId: "host_ctr",
		rev: 1,
		name: "Build Container",
		kind: "container",
		version: "1.0.0",
		hubOnline: true,
		lastSeenAt: nowMs,
		container: { parentHostId: "host_mac", state: "running" },
	};
	const hostOffline: HostRecord = {
		hostId: "host_linux",
		rev: 1,
		name: "Linux Dev",
		kind: "linux",
		version: "1.0.0",
		hubOnline: false,
		lastSeenAt: nowMs - 120_000,
	};

	const threadsList: ThreadSummary[] = [
		makeFixtureThreadSummary({
			threadId: "m334_pinned_approval",
			hostId: "host_mac",
			title:
				mode === "worst-case" ? BREAK_UI_FIXTURES.ultraLongUnbreakableName : "Release sign-off",
			pinnedAt: 100,
			pinOrderKey: "b",
			lastActivityAt: nowMs - 60_000,
			lastVisitedAt: nowMs - 60_000,
			attention: {
				approvals: mode === "worst-case" ? BREAK_UI_FIXTURES.hugeCount : 1,
				questions: 0,
				planReviews: 0,
				secrets: 0,
				decisions: 0,
				oldestPendingAt: nowMs - 90_000,
				nextInteractionId: "int_approve_1",
			},
		}),
		makeFixtureThreadSummary({
			threadId: "m334_running",
			hostId: "host_mac",
			title:
				mode === "worst-case" ? BREAK_UI_FIXTURES.multilingualRtlEmojiCombining : "Active build",
			activity: {
				kind: "running",
				since: nowMs - 45_000,
				flags: {
					streaming: true,
					tool: false,
					compacting: false,
					retrying: false,
					needsUser: false,
				},
			},
			lastActivityAt: nowMs - 5_000,
			lastVisitedAt: nowMs - 5_000,
		}),
		makeFixtureThreadSummary({
			threadId: "m334_done_unread",
			hostId: "host_ctr",
			title: mode === "worst-case" ? "A" : "Compiler verification",
			lastActivityAt: nowMs - 10_000,
			lastVisitedAt: nowMs - 100_000,
			latestRun: {
				requestedAt: nowMs - 50_000,
				startedAt: nowMs - 40_000,
				completedAt: nowMs - 10_000,
				outcome: "answered",
			},
		}),
		makeFixtureThreadSummary({
			threadId: "m334_failed_unread",
			hostId: "host_mac",
			title: "Failing integration",
			activity: { kind: "failed", at: nowMs - 20_000 },
			lastActivityAt: nowMs - 20_000,
			lastVisitedAt: nowMs - 80_000,
		}),
		makeFixtureThreadSummary({
			threadId: "m334_limited_budget",
			hostId: "host_ctr",
			title: "Commerce run",
			activity: { kind: "suspended", reason: "budget", since: nowMs - 30_000 },
			lastActivityAt: nowMs - 30_000,
			lastVisitedAt: nowMs - 30_000,
		}),
		makeFixtureThreadSummary({
			threadId: "m334_moving",
			hostId: "host_mac",
			title: "Teleport handoff",
			placement: { state: "here", arbiter: "migrating", epoch: 2 },
			lastActivityAt: nowMs - 15_000,
			lastVisitedAt: nowMs - 15_000,
		}),
		makeFixtureThreadSummary({
			threadId: "m334_waiting_sleep",
			hostId: "host_mac",
			title: "Scheduled digest",
			activity: { kind: "sleeping", until: nowMs + 3_600_000 },
			lastActivityAt: nowMs - 120_000,
			lastVisitedAt: nowMs - 120_000,
		}),
		makeFixtureThreadSummary({
			threadId: "m334_stored",
			hostId: "host_ctr",
			title: "Cold archive draft",
			placement: { state: "here", arbiter: "stored", epoch: 1 },
			lastActivityAt: nowMs - 240_000,
			lastVisitedAt: nowMs - 240_000,
		}),
		makeFixtureThreadSummary({
			threadId: "m334_offline",
			hostId: "host_linux",
			title: "Remote host thread",
			lastActivityAt: nowMs - 300_000,
			lastVisitedAt: nowMs - 300_000,
		}),
		makeFixtureThreadSummary({
			threadId: "m334_archived",
			hostId: "host_mac",
			title: "Old archived work",
			lifecycle: "archived",
			lastActivityAt: nowMs - 500_000,
			lastVisitedAt: nowMs - 500_000,
		}),
	];

	const threads = new Map<string, ThreadSummary>(threadsList.map((t) => [t.threadId, t]));
	const hosts = new Map<string, HostRecord>([
		[hostLocal.hostId, hostLocal],
		[hostContainer.hostId, hostContainer],
		[hostOffline.hostId, hostOffline],
	]);
	const reachByHost = new Map<string, HostReach>([
		["host_mac", "reachable"],
		["host_ctr", "reachable"],
		["host_linux", "unreachable"],
	]);

	const directory: DirectorySnapshot = {
		seq: 10,
		threads,
		hosts,
		projects: new Map(),
		members: new Map(),
		attention: new Map(),
		chief: null,
		published: new Map(),
		freshness: new Map([
			["host_mac", "live"],
			["host_ctr", "live"],
			["host_linux", "cached"],
		]),
		more: new Map(),
		staleHosts: new Set(),
		departedThreads: new Map(),
		quiet: false,
	};

	return {
		nowMs,
		directory,
		reachByHost,
		expectedPinnedOrder: M3_34_EXPECTED_PINNED_ORDER,
		expectedActivityOrder: M3_34_EXPECTED_ACTIVITY_ORDER,
		expectedHostGroupIds: M3_34_EXPECTED_HOST_GROUP_IDS,
		expectedRowsById:
			mode === "worst-case" ? M3_34_EXPECTED_ROWS_WORST_CASE : M3_34_EXPECTED_ROWS_DEMO,
	};
}

export function createBreakUiWorkspaceData(
	mode: WorkbenchDataMode = "worst-case",
): AppWorkspaceData {
	const m334 = createM334FixtureTable(mode);
	const isWorst = mode === "worst-case";
	const inboxItems: InboxViewData["shown"] = isWorst
		? [
				{
					itemId: "decision:break/1",
					revision: 1,
					tab: "needs_you",
					kind: "decision",
					actor: {
						kind: "agent",
						name: BREAK_UI_FIXTURES.ultraLongUnbreakableName,
						harness: "codex",
						threadId: null,
					},
					...{ sources: ["codex"], subject: BREAK_UI_FIXTURES.ultraLongUnbreakableName },
					ask: BREAK_UI_FIXTURES.multilingualRtlEmojiCombining,
					status: "Decision needed",
					priority: { level: 4, reason: BREAK_UI_FIXTURES.multilingualRtlEmojiCombining },
					scope: null,
					projectId: null,
					projectName: BREAK_UI_FIXTURES.ultraLongUnbreakableName,
					hostId: "host_break" as never,
					readyAt: m334.nowMs - 60_000,
					updatedAt: m334.nowMs - 60_000,
					deadlineAt: null,
					blocks: BREAK_UI_FIXTURES.hugeCount,
					unseen: true,
					snoozedUntil: null,
					disposition: null,
				},
			]
		: [];

	const sampleRows: TranscriptRow[] = [
		{
			kind: "user",
			key: "user:1",
			turn: "user:1",
			entryId: 1,
			at: m334.nowMs - 10_000,
			author: { kind: "owner", deviceId: "dev-1", deviceName: isWorst ? "A" : "Studio Mac" },
			text: isWorst
				? `${BREAK_UI_FIXTURES.ultraLongUrl}\n${BREAK_UI_FIXTURES.ultraLongEmail}\n${BREAK_UI_FIXTURES.multilingualRtlEmojiCombining}`
				: "Summarize current release readiness.",
			attachments: [],
			status: "placed",
			delivery: "start",
			anchor: true,
		},
		{
			kind: "response",
			key: "resp:2",
			turn: "user:1",
			entryId: 2,
			at: m334.nowMs - 5_000,
			model: "standard",
			streaming: false,
			final: true,
			blocks: [
				{
					kind: "text",
					key: "text:2",
					markdown: isWorst
						? `## ${BREAK_UI_FIXTURES.ultraLongUnbreakableName}\n\n${BREAK_UI_FIXTURES.currencies.map((c) => `- **${c.currency}**: ${c.formattedDisplay}`).join("\n")}`
						: "All Ring 5 invariants are green across desktop, web, and phone viewports.",
					state: "done",
					citations: [],
				},
			],
		},
	];
	return {
		scopeKey: "acct_workbench:prin_owner",
		nowMs: m334.nowMs,
		directory: m334.directory,
		reachByHost: m334.reachByHost,
		directoryOrder: "activity",
		selectedThreadIds: new Set<string>(),
		activeThreadId: "m334_pinned_approval",
		threads: {
			m334_pinned_approval: createThreadViewData({
				threadId: "m334_pinned_approval",
				title: isWorst ? BREAK_UI_FIXTURES.ultraLongUnbreakableName : "Release sign-off",
				rows: sampleRows,
			}),
		},
		review: null,
		picker: null,
		threadAgent: null,
		inbox: {
			...EMPTY_INBOX,
			connected: true,
			status: "ready",
			nowMs: m334.nowMs,
			shown: inboxItems,
			counts: { needsYou: inboxItems.length, inProgress: 0, closed: 0 },
			accountNeedsYou: isWorst ? BREAK_UI_FIXTURES.hugeCount : 0,
			snoozed: isWorst ? BREAK_UI_FIXTURES.hugeCount : 0,
		},
		project: {
			projectId: "proj_wb",
			projectName: isWorst ? BREAK_UI_FIXTURES.ultraLongUnbreakableName : "Hudson Workbench",
			goal: isWorst ? BREAK_UI_FIXTURES.multilingualRtlEmojiCombining : "Verify every surface.",
			instructions: "Keep every component React-free and deterministic.",
			reports: [],
			memories: [],
			events: [],
		},
		hosts: Array.from(m334.directory.hosts.values()).map((host) => ({
			host,
			reach: m334.reachByHost.get(host.hostId) ?? "reachable",
			directCarrier: host.hubOnline ? "unix" : null,
			halted: false,
		})),
		settings: {
			activeScreen: "payments",
			theme: "dark",
			themePreference: "dark",
			textSize: 16,
			fontScale: 1,
			followUp: "steer",
			notificationsEnabled: true,
			notificationSound: true,
			accountId: "acct_workbench",
			hostId: "host_mac",
		},
		pair: { link: "" },
		undoAvailable: false,
	};
}

interface WorkbenchBenchPreview {
	readonly w2P95Ms?: number;
	readonly w2SettledRerenders?: number;
	readonly w3OracleMismatches?: number;
	readonly w3SwitchCount?: number;
	readonly w7LeakCount?: number;
}

interface WorkbenchShellProps<Msg> {
	readonly route: WorkbenchRouteKind;
	readonly dataMode: WorkbenchDataMode;
	readonly shellTarget: WorkbenchShellTarget;
	readonly theme: ThemeMode;
	readonly appController?: HudsonAppController | undefined;
	readonly appCallbacks?: HudsonAppShellProps<Msg>["callbacks"] | undefined;
	readonly benchPreview?: WorkbenchBenchPreview | undefined;
	readonly b1Audit?: B1LeakageAuditResult | undefined;
	readonly onNavigateRoute: (route: WorkbenchRouteKind) => Msg;
	readonly onToggleDataMode: (mode: WorkbenchDataMode) => Msg;
	readonly onSelectShellTarget: (shell: WorkbenchShellTarget) => Msg;
	readonly onNoop: () => Msg;
}

function splitPathnameAndSuffix(rawHref: string): {
	readonly pathname: string;
	readonly suffix: string;
} {
	const trimmed = rawHref.trim();
	const qIdx = trimmed.indexOf("?");
	const hIdx = trimmed.indexOf("#");
	let cut = -1;
	if (qIdx >= 0 && hIdx >= 0) cut = Math.min(qIdx, hIdx);
	else if (qIdx >= 0) cut = qIdx;
	else if (hIdx >= 0) cut = hIdx;
	const rawPath = cut >= 0 ? trimmed.slice(0, cut) : trimmed;
	const suffix = cut >= 0 ? trimmed.slice(cut) : "";
	const normalized = rawPath.replace(/\/+$/u, "") || "/";
	return { pathname: normalized, suffix };
}

function resolveWorkbenchRoute(pathname: string): WorkbenchRouteKind {
	const { pathname: clean } = splitPathnameAndSuffix(pathname || "/ui-spec");
	if (clean === "/m3-34") return "m3-34";
	if (clean === "/app" || clean.startsWith("/app/")) return "app";
	if (clean === "/bench") return "bench";
	if (clean === "/b1-audit") return "b1-audit";
	return "ui-spec";
}

function resolveWorkbenchInitialMode(pathname: string): WorkbenchDataMode {
	const { pathname: clean } = splitPathnameAndSuffix(pathname || "/ui-spec");
	return clean === "/worst-case" ? "worst-case" : "demo";
}

function resolveWorkbenchPathname(
	route: WorkbenchRouteKind,
	mode: WorkbenchDataMode,
	appHref?: string,
): string {
	if (route === "ui-spec") return mode === "worst-case" ? "/worst-case" : "/ui-spec";
	if (route === "m3-34") return "/m3-34";
	if (route === "bench") return "/bench";
	if (route === "b1-audit") return "/b1-audit";
	const sub = appHref?.startsWith("/") ? appHref : "/today";
	return `/app${sub}`;
}

export function resolveWorkbenchAppInitialHref(pathname: string): string {
	const { pathname: clean, suffix } = splitPathnameAndSuffix(pathname || "/app");
	if (clean === "/app") {
		return `/today${suffix}`;
	}
	if (clean.startsWith("/app/")) {
		const sub = clean.slice("/app".length);
		return `${sub.length > 0 ? sub : "/today"}${suffix}`;
	}
	return "/today";
}

function withDeepLinkedThreadWorkspace(
	base: AppWorkspaceData,
	initialHref: string,
): AppWorkspaceData {
	const { pathname } = splitPathnameAndSuffix(initialHref);
	if (!pathname.startsWith("/t/")) {
		return base;
	}
	const rawThreadId = pathname.slice(3).split("/")[0] ?? "";
	if (rawThreadId.length === 0) {
		return base;
	}
	let threadId = rawThreadId;
	try {
		threadId = decodeURIComponent(rawThreadId);
	} catch {}
	const existing = base.threads[threadId];
	if (existing !== undefined) {
		return { ...base, activeThreadId: threadId };
	}
	const dirSummary = base.directory.threads.get(threadId);
	return {
		...base,
		activeThreadId: threadId,
		threads: {
			...base.threads,
			[threadId]: createThreadViewData({
				threadId,
				hostId: dirSummary?.hostId ?? "host_mac",
				title: dirSummary?.title ?? `Thread ${threadId}`,
				rows: [],
			}),
		},
	};
}

function renderBreakUiStressPanel<Msg>(h: Html.H<Msg>) {
	return h.section
		.attrs({
			"data-slot": "break-ui-worst-case-panel",
			"data-mode": "worst-case",
		})
		.children(
			UiStack(h, {
				direction: "vertical",
				gap: "md",
				children: [
					Banner(h, {
						tone: "warning",
						title: BREAK_UI_FIXTURES.ultraLongUnbreakableName,
						description: BREAK_UI_FIXTURES.ultraLongUrl,
					}),
					UiMetric(h, {
						label: BREAK_UI_FIXTURES.multilingualRtlEmojiCombining,
						value: BREAK_UI_FIXTURES.hugeCount,
						delta: `+${BREAK_UI_FIXTURES.hugeCount}`,
						trend: "up",
						detail: BREAK_UI_FIXTURES.oneLetterNames.join(" / "),
					}),
					UiKeyValueList(h, {
						items: BREAK_UI_FIXTURES.currencies.map((entry) => ({
							label: `${entry.currency} (${entry.decimals} dec)`,
							value: entry.formattedDisplay,
							mono: true,
							badge: String(entry.minorUnits),
						})),
					}),
					UiEmailPreview(h, {
						from: BREAK_UI_FIXTURES.ultraLongEmail,
						to: [BREAK_UI_FIXTURES.ultraLongEmail, "A"],
						subject: BREAK_UI_FIXTURES.multilingualRtlEmojiCombining,
						body: BREAK_UI_FIXTURES.ultraLongUrl,
						state: "draft",
					}),
					Card(h, {
						title: "Zero items (idle_cup)",
						children: IdleCupState(h, {
							title: BREAK_UI_FIXTURES.emptyNoticeTitle,
							description: "Zero pending items verified.",
						}),
					}),
					Empty(h, {
						title: "Empty list edge case",
						description: "Zero rows, missing optional fields.",
					}),
				],
			}),
		);
}

function makeNoopAppCallbacks<Msg>(noop: () => Msg): HudsonAppShellProps<Msg>["callbacks"] {
	return {
		onNavigate: () => noop(),
		onOpenSettings: () => noop(),
		onCloseSettings: () => noop(),
		onCloseCompactPanel: () => noop(),
		onToggleSidebar: () => noop(),
		onSidebarResizeKey: () => noop(),
		onInspectorSplitKey: () => noop(),
		onBottomSplitKey: () => noop(),
		onOpenPalette: () => noop(),
		onClosePalette: () => noop(),
		onPaletteInput: () => noop(),
		onPaletteSelect: () => noop(),
		onPaletteRetry: () => noop(),
		onConfirmDeploymentReload: () => noop(),
		onDismissToast: () => noop(),
		onSelectDirectoryRow: () => noop(),
		onBulkArchive: () => noop(),
		onUndoArchive: () => noop(),
		onThreadAction: () => noop(),
		onThreadRename: () => noop(),
		onThreadApproval: () => noop(),
		onThreadActionConfirm: () => noop(),
		onComposerChange: () => noop(),
		onComposerSubmit: () => noop(),
		onComposerStop: () => noop(),
		onComposerWhenBusy: () => noop(),
		onThreadSearchChange: () => noop(),
		onThreadSearchStep: () => noop(),
		onThreadSearchClose: () => noop(),
		onScrollerInterrupt: () => noop(),
		onScrollerScroll: () => noop(),
		onJumpToBottom: () => noop(),
		onQuestionnaireSingle: () => noop(),
		onQuestionnaireMulti: () => noop(),
		onQuestionnaireText: () => noop(),
		onQuestionnaireStep: () => noop(),
		onQuestionnaireSubmit: () => noop(),
		onDirectorySearch: () => noop(),
		onInbox: () => noop(),
		onHostHalt: () => noop(),
		onMemoryCorrect: () => noop(),
		onMemoryForget: () => noop(),
		onSpaceSqlChange: () => noop(),
		onSpaceRefresh: () => noop(),
		onEventToggle: () => noop(),
		onPairLinkChange: () => noop(),
		onPairSubmit: () => noop(),
		onSettingsThemeChange: () => noop(),
		onSettingsFieldChange: () => noop(),
		onSettingsSave: () => noop(),
		onViewerPlacement: () => noop(),
		onViewerClose: () => noop(),
		onReportAccept: () => noop(),
		onPlanDecision: () => noop(),
	};
}

function WorkbenchShell<Msg>(h: Html.H<Msg>, props: WorkbenchShellProps<Msg>) {
	const m334 = createM334FixtureTable(props.dataMode);
	const shellViewport = M3_34_SHELL_VIEWPORTS[props.shellTarget];
	const shellLayoutSnap = evaluateShellLayout(shellViewport.facts, null, {
		sidebarOpen: props.shellTarget !== "phone",
		sidebarPreferredWidthPx: 274,
	});

	const navRoutes: readonly { readonly id: WorkbenchRouteKind; readonly label: string }[] = [
		{ id: "ui-spec", label: "/ui-spec (30 widgets)" },
		{ id: "m3-34", label: "/m3-34 (Rendered List)" },
		{ id: "app", label: "/app/* (Live App)" },
		{ id: "bench", label: "/bench (W2/W3/W7)" },
		{ id: "b1-audit", label: "/b1-audit (B1 Privacy)" },
	];

	const renderBody = () => {
		if (props.route === "ui-spec") {
			return h.section
				.attrs({
					"data-slot": "workbench-ui-spec",
					"data-mode": props.dataMode,
					"data-widget-count": String(UI_SPEC_CASES.length),
				})
				.children(
					h.div.attr("data-slot", "workbench-mode-toggle").children(
						Button(h, {
							variant: props.dataMode === "demo" ? "default" : "outline",
							size: "sm",
							onPress: props.onToggleDataMode("demo"),
							children: "Demo data",
						}),
						Button(h, {
							variant: props.dataMode === "worst-case" ? "default" : "outline",
							size: "sm",
							onPress: props.onToggleDataMode("worst-case"),
							children: "Worst case",
						}),
					),
					props.dataMode === "worst-case" ? renderBreakUiStressPanel(h) : null,
					UI_SPEC_CASES.map((specCase) =>
						h.article
							.key(specCase.id)
							.attrs({
								"data-slot": "workbench-ui-spec-case",
								"data-case-id": specCase.id,
								"data-category": specCase.category,
							})
							.children(
								h.header.children(
									h.h2.children(specCase.title),
									Badge(h, { variant: "outline", children: specCase.id }),
								),
								specCase.render(h, () => props.onNoop(), DEFAULT_UI_SPEC_INTERACTIVE_STATE),
							),
					),
				);
		}
		if (props.route === "m3-34") {
			return h.section
				.attrs({
					"data-slot": "workbench-m3-34",
					"data-shell": props.shellTarget,
					"data-viewport-width": String(shellViewport.facts.viewportWidthPx),
					"data-width-class": shellLayoutSnap.widthClass,
					"data-sidebar-mode": shellLayoutSnap.sidebar.mode,
					"data-inspector-placement": shellLayoutSnap.inspectorPlacement,
					"data-bottom-placement": shellLayoutSnap.bottomPlacement,
					"data-mode": props.dataMode,
				})
				.children(
					h.div.attr("data-slot", "m3-34-shell-switcher").children(
						(["desktop", "web", "phone"] as const).map((shell) =>
							Button(h, {
								variant: props.shellTarget === shell ? "default" : "outline",
								size: "sm",
								onPress: props.onSelectShellTarget(shell),
								children: `${shell} (${M3_34_SHELL_VIEWPORTS[shell].facts.viewportWidthPx}px)`,
							}),
						),
					),
					DirectoryListView(h, {
						directory: m334.directory,
						reachByHost: m334.reachByHost,
						order: "activity",
						archived: false,
						nowMs: m334.nowMs,
						activeThreadId: "m334_pinned_approval",
						selectedThreadIds: new Set(["m334_running"]),
						hydrated: true,
						onSelectRow: () => props.onNoop(),
						onNavigateThread: () => props.onNoop(),
					}),
				);
		}
		if (props.route === "app") {
			if (props.appController !== undefined) {
				const snap = props.appController.getState();
				const callbacks = props.appCallbacks ?? makeNoopAppCallbacks(props.onNoop);
				return h.section.attr("data-slot", "workbench-live-app").children(
					HudsonAppShell(h, {
						layout: snap.layout,
						sidebarState: snap.sidebarState,
						inspectorSplit: snap.inspectorSplit,
						bottomSplit: snap.bottomSplit,
						history: snap.history,
						workspace: snap.workspace,
						theme: snap.theme,
						hydrated: snap.hydrated,
						paletteState: snap.paletteState,
						deploymentNotice: snap.deploymentNotice,
						viewerHost: props.appController.viewerHost,
						connectedViewers: snap.connectedViewers,
						instrumentation: props.appController.instrumentation,
						callbacks,
					}),
				);
			}
			return h.section
				.attr("data-slot", "workbench-live-app-empty")
				.children(UiText(h, { text: "Live @hudson/app controller not attached." }));
		}
		if (props.route === "bench") {
			const bp = props.benchPreview;
			if (bp === undefined) {
				return h.section
					.attrs({
						"data-slot": "workbench-bench",
						"data-bench-state": "unrun",
					})
					.children(
						Banner(h, {
							tone: "info",
							title: "Benchmarks not run yet",
							description:
								"Pending measurement. Run W2, W3, and W7 benchmarks to report measured latency and leak counts.",
						}),
						UiKeyValueList(h, {
							items: [
								{ label: "W2 streaming p95 (ms)", value: "Not run yet", mono: true },
								{ label: "W2 settled-row re-renders", value: "Pending measurement", mono: true },
								{
									label: "W3 TwoSidedDepIndex oracle mismatches",
									value: "Pending measurement",
									mono: true,
								},
								{
									label: "W3 thread switch retention check",
									value: "Pending measurement",
									mono: true,
								},
								{ label: "W7 50x viewer teardown leaks", value: "Pending measurement", mono: true },
							],
						}),
					);
			}
			return h.section
				.attrs({
					"data-slot": "workbench-bench",
					"data-bench-state": "measured",
				})
				.children(
					UiKeyValueList(h, {
						items: [
							{
								label: "W2 streaming p95 (ms)",
								value: bp.w2P95Ms !== undefined ? bp.w2P95Ms.toFixed(3) : "Not run yet",
								mono: true,
							},
							{
								label: "W2 settled-row re-renders",
								value:
									bp.w2SettledRerenders !== undefined
										? String(bp.w2SettledRerenders)
										: "Pending measurement",
								mono: true,
							},
							{
								label: "W3 TwoSidedDepIndex oracle mismatches",
								value:
									bp.w3OracleMismatches !== undefined
										? String(bp.w3OracleMismatches)
										: "Pending measurement",
								mono: true,
							},
							{
								label: "W3 thread switch retention check",
								value:
									bp.w3SwitchCount !== undefined ? String(bp.w3SwitchCount) : "Pending measurement",
								mono: true,
							},
							{
								label: "W7 50x viewer teardown leaks",
								value:
									bp.w7LeakCount !== undefined ? String(bp.w7LeakCount) : "Pending measurement",
								mono: true,
							},
						],
					}),
				);
		}
		if (props.b1Audit === undefined) {
			return h.section
				.attrs({
					"data-slot": "workbench-b1-audit",
					"data-b1-state": "unrun",
					"data-b1-clean": "pending",
					"data-b1-findings": "pending",
				})
				.children(
					Banner(h, {
						tone: "info",
						title: "B1 privacy audit not run yet",
						description:
							"Pending measurement. Run the B1 privacy audit suite to inspect SSR HTML, serialized state, and raw window.history.state.",
					}),
				);
		}
		const audit = props.b1Audit;
		return h.section
			.attrs({
				"data-slot": "workbench-b1-audit",
				"data-b1-state": "measured",
				"data-b1-clean": audit.clean ? "true" : "false",
				"data-b1-findings": String(audit.findings.length),
			})
			.children(
				Banner(h, {
					tone: audit.clean ? "info" : "destructive",
					title: audit.clean
						? "B1 SSR & history.state privacy boundary clean"
						: `B1 leakage detected (${audit.findings.length})`,
					description: audit.clean
						? "Measured audit reported zero planted-secret leaks across SSR HTML, serialized state, and raw window.history.state."
						: `Measured audit found ${audit.findings.length} planted-secret leak(s).`,
				}),
			);
	};

	return h.div
		.attrs({
			"data-slot": "hudson-workbench",
			"data-route": props.route,
			"data-mode": props.dataMode,
			"data-shell": props.shellTarget,
			"data-theme": props.theme,
		})
		.children(
			h.nav.attrs({ "aria-label": "Workbench routes", "data-slot": "workbench-nav" }).children(
				navRoutes.map((item) =>
					Button(h, {
						variant: props.route === item.id ? "default" : "ghost",
						size: "sm",
						onPress: props.onNavigateRoute(item.id),
						children: item.label,
					}),
				),
			),
			h.main.attr("data-slot", "workbench-main").children(renderBody()),
		);
}

const WorkbenchMsg = UiSchema.TaggedEnum({
	Refresh: {},
	Navigate: { route: Schema.Literals(["ui-spec", "m3-34", "app", "bench", "b1-audit"]) },
	SetMode: { mode: Schema.Literals(["demo", "worst-case"]) },
	SetShell: { shell: Schema.Literals(["desktop", "web", "phone"]) },
	AppNavigate: { href: Schema.String },
	AppOpenSettings: { screenId: Schema.String, triggerId: Schema.optional(Schema.String) },
	AppCloseSettings: {},
	AppCloseCompactPanel: {},
	AppToggleSidebar: { open: Schema.Boolean },
	AppSidebarResizeKey: { key: Schema.String },
	AppSplitDrag: {
		region: Schema.Literals(["inspector", "bottom"]),
		size: Schema.Number,
		container: Schema.Number,
	},
	AppSplitKey: { region: Schema.Literals(["inspector", "bottom"]), key: Schema.String },
	AppOpenPalette: {},
	AppClosePalette: {},
	AppPaletteInput: { input: Schema.String },
	AppPaletteRetry: { sourceName: Schema.String },
	AppSelectDirectoryRow: { threadId: Schema.String },
	AppBulkArchive: { threadIds: Schema.Array(Schema.String) },
	AppUndoArchive: {},
	AppThreadAction: { threadId: Schema.String, action: Schema.String },
	AppComposerChange: { threadId: Schema.String, value: Schema.String },
	AppComposerSubmit: {
		threadId: Schema.String,
		whenBusy: Schema.Literals(["steer", "followUp"]),
	},
	AppComposerStop: { threadId: Schema.String },
	AppComposerWhenBusy: {
		threadId: Schema.String,
		mode: Schema.Literals(["steer", "followUp"]),
	},
	AppThreadSearchChange: { threadId: Schema.String, query: Schema.String },
	AppThreadSearchStep: { threadId: Schema.String, direction: Schema.Literals(["next", "prev"]) },
	AppThreadSearchClose: { threadId: Schema.String },
	AppQuestionnaireSingle: {
		interactionId: Schema.String,
		questionId: Schema.String,
		value: Schema.String,
	},
	AppQuestionnaireMulti: {
		interactionId: Schema.String,
		questionId: Schema.String,
		values: Schema.Array(Schema.String),
	},
	AppQuestionnaireText: {
		interactionId: Schema.String,
		questionId: Schema.String,
		value: Schema.String,
	},
	AppQuestionnaireStep: { interactionId: Schema.String, delta: Schema.Number },
	AppQuestionnaireSubmit: { interactionId: Schema.String },
	AppHostHalt: { hostId: Schema.String },
	AppMemoryForget: { memoryId: Schema.String },
	AppSpaceSqlChange: { sql: Schema.String },
	AppEventToggle: { ruleId: Schema.String, enabled: Schema.Boolean },
	AppPairLinkChange: { link: Schema.String },
	AppPairSubmit: { link: Schema.String },
	AppSettingsTheme: { theme: Schema.Literals(["light", "dark", "system"]) },
	AppSettingsFieldChange: {
		field: Schema.String,
		value: Schema.Union([Schema.String, Schema.Boolean, Schema.Number]),
	},
	AppSettingsSave: { screenId: Schema.String },
	AppViewerPlacement: {
		viewerId: Schema.String,
		placement: Schema.Literals(["inline", "dock", "parked", "maximised", "sheet"]),
	},
	AppViewerClose: { viewerId: Schema.String },
	AppReportAccept: { reportId: Schema.String },
	AppPlanDecision: {
		planId: Schema.String,
		revision: Schema.Number,
		decision: Schema.Literals(["approve", "request_changes", "reject"]),
	},
	Noop: {},
});

interface WorkbenchRuntimeEntry {
	readonly appController?: HudsonAppController | undefined;
	readonly benchPreview?: WorkbenchBenchPreview | undefined;
	readonly b1Audit?: B1LeakageAuditResult | undefined;
	readonly onPathnameChange?: ((pathname: string) => void) | undefined;
}

const workbenchRegistry = new Map<string, WorkbenchRuntimeEntry>();
const workbenchPendingEffects = new Map<string, Set<Promise<void>>>();
let nextWorkbenchId = 0;

function runWorkbenchControllerEffect<A, E>(workbenchId: string, eff: Effect.Effect<A, E>): void {
	let pending = workbenchPendingEffects.get(workbenchId);
	if (pending === undefined) {
		pending = new Set();
		workbenchPendingEffects.set(workbenchId, pending);
	}
	const wrapped = Effect.runPromise(eff).then(
		() => {
			pending?.delete(wrapped);
		},
		() => {
			pending?.delete(wrapped);
		},
	);
	pending.add(wrapped);
}

async function waitForWorkbenchIdle(workbenchId: string): Promise<void> {
	for (let pass = 0; pass < 8; pass += 1) {
		const pending = workbenchPendingEffects.get(workbenchId);
		if (pending === undefined || pending.size === 0) {
			await Promise.resolve();
			const recheck = workbenchPendingEffects.get(workbenchId);
			if (recheck === undefined || recheck.size === 0) break;
		} else {
			await Promise.all(Array.from(pending));
		}
	}
}

const WorkbenchRoot = Html.component({
	name: "HudsonWorkbenchRoot",
	props: Schema.Struct({
		workbenchId: Schema.String,
		initialRoute: Schema.Literals(["ui-spec", "m3-34", "app", "bench", "b1-audit"]),
		initialMode: Schema.Literals(["demo", "worst-case"]),
		initialShell: Schema.Literals(["desktop", "web", "phone"]),
		theme: Schema.Literals(["light", "dark"]),
	}),
	model: Schema.Struct({
		revision: Schema.Int,
		route: Schema.Literals(["ui-spec", "m3-34", "app", "bench", "b1-audit"]),
		dataMode: Schema.Literals(["demo", "worst-case"]),
		shellTarget: Schema.Literals(["desktop", "web", "phone"]),
	}),
	message: WorkbenchMsg,
}).make({
	init: ($) => ({
		revision: 0,
		route: $.props.initialRoute,
		dataMode: $.props.initialMode,
		shellTarget: $.props.initialShell,
	}),
	update: {
		Refresh: ($) => $.evolve({ revision: $.model.revision + 1 }),
		Navigate: ($, { route }) => {
			const entry = workbenchRegistry.get($.props.workbenchId);
			entry?.onPathnameChange?.(
				resolveWorkbenchPathname(
					route,
					$.model.dataMode,
					entry.appController?.getState().history.current.parsed.pathname,
				),
			);
			return $.evolve({ route });
		},
		SetMode: ($, { mode }) => {
			const entry = workbenchRegistry.get($.props.workbenchId);
			if ($.model.route === "ui-spec") {
				entry?.onPathnameChange?.(resolveWorkbenchPathname("ui-spec", mode));
			}
			return $.evolve({ dataMode: mode });
		},
		SetShell: ($, { shell }) => {
			const ctrl = workbenchRegistry.get($.props.workbenchId)?.appController;
			if (ctrl !== undefined) {
				runWorkbenchControllerEffect(
					$.props.workbenchId,
					ctrl.setViewport(M3_34_SHELL_VIEWPORTS[shell].facts),
				);
			}
			return $.evolve({ shellTarget: shell, revision: $.model.revision + 1 });
		},
		AppNavigate: ($, { href }) => {
			const entry = workbenchRegistry.get($.props.workbenchId);
			const ctrl = entry?.appController;
			if (ctrl !== undefined)
				runWorkbenchControllerEffect($.props.workbenchId, ctrl.navigate(href));
			entry?.onPathnameChange?.(resolveWorkbenchPathname("app", $.model.dataMode, href));
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppOpenSettings: ($, { screenId, triggerId }) => {
			const entry = workbenchRegistry.get($.props.workbenchId);
			const ctrl = entry?.appController;
			if (ctrl !== undefined) {
				runWorkbenchControllerEffect($.props.workbenchId, ctrl.openSettings(screenId, triggerId));
			}
			entry?.onPathnameChange?.(
				resolveWorkbenchPathname("app", $.model.dataMode, `/settings/${screenId}`),
			);
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppCloseSettings: ($) => {
			const entry = workbenchRegistry.get($.props.workbenchId);
			const ctrl = entry?.appController;
			if (ctrl !== undefined)
				runWorkbenchControllerEffect($.props.workbenchId, ctrl.closeSettings());
			entry?.onPathnameChange?.(
				resolveWorkbenchPathname(
					"app",
					$.model.dataMode,
					ctrl?.getState().history.current.parsed.pathname,
				),
			);
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppCloseCompactPanel: ($) => {
			const ctrl = workbenchRegistry.get($.props.workbenchId)?.appController;
			if (ctrl !== undefined) {
				runWorkbenchControllerEffect($.props.workbenchId, ctrl.closeCompactPanel());
			}
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppToggleSidebar: ($, { open }) => {
			const ctrl = workbenchRegistry.get($.props.workbenchId)?.appController;
			if (ctrl !== undefined) {
				runWorkbenchControllerEffect($.props.workbenchId, ctrl.setSidebarOpen(open));
			}
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppSidebarResizeKey: ($, { key }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.handleSidebarResizeKey(key);
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppSplitDrag: ($, { region, size, container }) => {
			workbenchRegistry
				.get($.props.workbenchId)
				?.appController?.resizeSplit(region, size, container);
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppSplitKey: ($, { region, key }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.handleSplitKey(region, key);
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppOpenPalette: ($) => {
			const ctrl = workbenchRegistry.get($.props.workbenchId)?.appController;
			if (ctrl !== undefined) {
				runWorkbenchControllerEffect($.props.workbenchId, ctrl.openCommandPalette());
			}
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppClosePalette: ($) => {
			const ctrl = workbenchRegistry.get($.props.workbenchId)?.appController;
			if (ctrl !== undefined) {
				runWorkbenchControllerEffect($.props.workbenchId, ctrl.closeCommandPalette());
			}
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppPaletteInput: ($, { input }) => {
			const ctrl = workbenchRegistry.get($.props.workbenchId)?.appController;
			if (ctrl !== undefined) {
				runWorkbenchControllerEffect($.props.workbenchId, ctrl.setPaletteInput(input));
			}
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppPaletteRetry: ($, { sourceName }) => {
			const ctrl = workbenchRegistry.get($.props.workbenchId)?.appController;
			if (ctrl !== undefined) {
				runWorkbenchControllerEffect($.props.workbenchId, ctrl.retryPaletteSource(sourceName));
			}
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppSelectDirectoryRow: ($, { threadId }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.updateWorkspace((prev) => {
				const next = new Set(prev.selectedThreadIds);
				if (next.has(threadId)) next.delete(threadId);
				else next.add(threadId);
				return { ...prev, selectedThreadIds: next };
			});
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppBulkArchive: ($, { threadIds }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.updateWorkspace((prev) => {
				const nextThreads = new Map(prev.directory.threads);
				for (const id of threadIds) {
					const existing = nextThreads.get(id);
					if (existing !== undefined) {
						nextThreads.set(id, { ...existing, lifecycle: "archived" });
					}
				}
				return {
					...prev,
					directory: { ...prev.directory, threads: nextThreads },
					selectedThreadIds: new Set(),
					undoAvailable: true,
				};
			});
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppUndoArchive: ($) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.updateWorkspace((prev) => {
				const nextThreads = new Map(prev.directory.threads);
				for (const [id, thread] of nextThreads.entries()) {
					if (thread.lifecycle === "archived") {
						nextThreads.set(id, { ...thread, lifecycle: "live" });
					}
				}
				return {
					...prev,
					directory: { ...prev.directory, threads: nextThreads },
					undoAvailable: false,
				};
			});
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppThreadAction: ($, { threadId, action }) => {
			const ctrl = workbenchRegistry.get($.props.workbenchId)?.appController;
			if (ctrl !== undefined) {
				runWorkbenchControllerEffect(
					$.props.workbenchId,
					ctrl.runThreadAction(threadId, action as ThreadActionKind),
				);
			}
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppComposerChange: ($, { threadId, value }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.updateWorkspace((prev) => {
				const existing =
					prev.threads[threadId] ??
					createThreadViewData({
						threadId,
						hostId: prev.settings.hostId,
						title: threadId === "_new_" ? "Start a new thread" : `Thread ${threadId}`,
						rows: [],
					});
				return {
					...prev,
					threads: {
						...prev.threads,
						[threadId]: { ...existing, composerDraft: value },
					},
				};
			});
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppComposerSubmit: ($, { threadId, whenBusy }) => {
			const ctrl = workbenchRegistry.get($.props.workbenchId)?.appController;
			if (ctrl !== undefined) {
				runWorkbenchControllerEffect($.props.workbenchId, ctrl.submitComposer(threadId, whenBusy));
			}
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppComposerStop: ($, { threadId }) => {
			const ctrl = workbenchRegistry.get($.props.workbenchId)?.appController;
			if (ctrl !== undefined) {
				runWorkbenchControllerEffect(
					$.props.workbenchId,
					ctrl.runThreadAction(threadId, "interrupt"),
				);
			}
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppComposerWhenBusy: ($, { threadId, mode }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.updateWorkspace((prev) => {
				const existing = prev.threads[threadId];
				if (existing === undefined) return prev;
				return {
					...prev,
					threads: {
						...prev.threads,
						[threadId]: { ...existing, composerWhenBusy: mode },
					},
				};
			});
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppThreadSearchChange: ($, { threadId, query }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.updateWorkspace((prev) => {
				const existing = prev.threads[threadId];
				if (existing === undefined) return prev;
				const q = query.trim().toLowerCase();
				const hits =
					q.length === 0
						? []
						: existing.rows
								.filter((row) => JSON.stringify(row).toLowerCase().includes(q))
								.map((row, idx) => ({
									id: `${row.key}:${idx}`,
									entryId: "entryId" in row && typeof row.entryId === "number" ? row.entryId : idx,
									rowKey: row.key,
									snippet: query,
									mounted: true,
								}));
				return {
					...prev,
					threads: {
						...prev.threads,
						[threadId]: {
							...existing,
							searchOpen: true,
							searchQuery: query,
							searchHits: hits,
							searchActiveIndex: 0,
						},
					},
				};
			});
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppThreadSearchStep: ($, { threadId, direction }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.updateWorkspace((prev) => {
				const existing = prev.threads[threadId];
				if (existing === undefined || existing.searchHits.length === 0) return prev;
				const len = existing.searchHits.length;
				const nextIdx =
					direction === "next"
						? (existing.searchActiveIndex + 1) % len
						: (existing.searchActiveIndex - 1 + len) % len;
				return {
					...prev,
					threads: {
						...prev.threads,
						[threadId]: { ...existing, searchActiveIndex: nextIdx },
					},
				};
			});
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppThreadSearchClose: ($, { threadId }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.updateWorkspace((prev) => {
				const existing = prev.threads[threadId];
				if (existing === undefined) return prev;
				return {
					...prev,
					threads: {
						...prev.threads,
						[threadId]: { ...existing, searchOpen: false, searchQuery: "", searchHits: [] },
					},
				};
			});
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppQuestionnaireSingle: ($, { interactionId, questionId, value }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.updateWorkspace((prev) => {
				let changed = false;
				const nextThreads: Record<string, ThreadViewData> = { ...prev.threads };
				for (const [tid, thread] of Object.entries(prev.threads)) {
					if (thread.questionnaire?.interactionId === interactionId) {
						changed = true;
						nextThreads[tid] = {
							...thread,
							questionnaire: {
								...thread.questionnaire,
								error: undefined,
								answers: {
									...thread.questionnaire.answers,
									[questionId]: {
										...thread.questionnaire.answers[questionId],
										single: value,
									},
								},
							},
						};
					}
				}
				return changed ? { ...prev, threads: nextThreads } : prev;
			});
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppQuestionnaireMulti: ($, { interactionId, questionId, values }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.updateWorkspace((prev) => {
				let changed = false;
				const nextThreads: Record<string, ThreadViewData> = { ...prev.threads };
				for (const [tid, thread] of Object.entries(prev.threads)) {
					if (thread.questionnaire?.interactionId === interactionId) {
						changed = true;
						nextThreads[tid] = {
							...thread,
							questionnaire: {
								...thread.questionnaire,
								error: undefined,
								answers: {
									...thread.questionnaire.answers,
									[questionId]: {
										...thread.questionnaire.answers[questionId],
										multi: [...values],
									},
								},
							},
						};
					}
				}
				return changed ? { ...prev, threads: nextThreads } : prev;
			});
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppQuestionnaireText: ($, { interactionId, questionId, value }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.updateWorkspace((prev) => {
				let changed = false;
				const nextThreads: Record<string, ThreadViewData> = { ...prev.threads };
				for (const [tid, thread] of Object.entries(prev.threads)) {
					if (thread.questionnaire?.interactionId === interactionId) {
						changed = true;
						nextThreads[tid] = {
							...thread,
							questionnaire: {
								...thread.questionnaire,
								error: undefined,
								answers: {
									...thread.questionnaire.answers,
									[questionId]: {
										...thread.questionnaire.answers[questionId],
										text: value,
									},
								},
							},
						};
					}
				}
				return changed ? { ...prev, threads: nextThreads } : prev;
			});
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppQuestionnaireStep: ($, { interactionId, delta }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.updateWorkspace((prev) => {
				let changed = false;
				const nextThreads: Record<string, ThreadViewData> = { ...prev.threads };
				for (const [tid, thread] of Object.entries(prev.threads)) {
					if (thread.questionnaire?.interactionId === interactionId) {
						changed = true;
						const maxIdx = Math.max(0, thread.questionnaire.questions.length - 1);
						const nextStep = Math.max(0, Math.min(maxIdx, thread.questionnaire.stepIndex + delta));
						nextThreads[tid] = {
							...thread,
							questionnaire: { ...thread.questionnaire, stepIndex: nextStep },
						};
					}
				}
				return changed ? { ...prev, threads: nextThreads } : prev;
			});
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppQuestionnaireSubmit: ($, { interactionId }) => {
			const ctrl = workbenchRegistry.get($.props.workbenchId)?.appController;
			if (ctrl !== undefined) {
				runWorkbenchControllerEffect(
					$.props.workbenchId,
					ctrl.submitThreadQuestionnaire(interactionId),
				);
			}
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppHostHalt: ($, { hostId }) => {
			const ctrl = workbenchRegistry.get($.props.workbenchId)?.appController;
			if (ctrl !== undefined) {
				runWorkbenchControllerEffect($.props.workbenchId, ctrl.haltHost(hostId));
			}
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppMemoryForget: ($, { memoryId }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.updateWorkspace((prev) => ({
				...prev,
				project: {
					...prev.project,
					memories: prev.project.memories.filter((m) => m.memoryId !== memoryId),
				},
			}));
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppSpaceSqlChange: ($, { sql }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.updateWorkspace((prev) =>
				prev.project.space !== undefined
					? {
							...prev,
							project: {
								...prev.project,
								space: { ...prev.project.space, sqlQuery: sql },
							},
						}
					: prev,
			);
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppEventToggle: ($, { ruleId, enabled }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.updateWorkspace((prev) => ({
				...prev,
				project: {
					...prev.project,
					events: prev.project.events.map((ev) => (ev.ruleId === ruleId ? { ...ev, enabled } : ev)),
				},
			}));
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppPairLinkChange: ($, { link }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.updateWorkspace((prev) => ({
				...prev,
				pair: { link },
			}));
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppPairSubmit: ($, { link }) => {
			const ctrl = workbenchRegistry.get($.props.workbenchId)?.appController;
			if (ctrl !== undefined) {
				runWorkbenchControllerEffect($.props.workbenchId, ctrl.openPairingLink(link));
			}
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppSettingsTheme: ($, { theme }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.updateWorkspace((prev) => ({
				...prev,
				settings: {
					...prev.settings,
					themePreference: theme,
					theme: resolveTheme(theme, prev.settings.theme),
				},
			}));
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppSettingsFieldChange: ($, { field, value }) => {
			workbenchRegistry
				.get($.props.workbenchId)
				?.appController?.updateWorkspace((prev) => applySettingsFieldChange(prev, field, value));
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppSettingsSave: ($, { screenId }) => {
			const ctrl = workbenchRegistry.get($.props.workbenchId)?.appController;
			if (ctrl !== undefined) {
				runWorkbenchControllerEffect(
					$.props.workbenchId,
					ctrl.saveSettingsScreen(screenId as SettingsScreenId),
				);
			}
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppViewerPlacement: ($, { viewerId, placement }) => {
			workbenchRegistry
				.get($.props.workbenchId)
				?.appController?.setViewerPlacement(viewerId, placement as ShellViewerPlacement);
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppViewerClose: ($, { viewerId }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.closeViewer(viewerId);
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppReportAccept: ($, { reportId }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.updateWorkspace((prev) => ({
				...prev,
				project: {
					...prev.project,
					reports: prev.project.reports.map((report) =>
						report.reportId === reportId
							? { ...report, acceptanceStatus: "delivered" as const }
							: report,
					),
				},
			}));
			return $.evolve({ revision: $.model.revision + 1 });
		},
		AppPlanDecision: ($, { decision }) => {
			workbenchRegistry.get($.props.workbenchId)?.appController?.updateWorkspace((prev) =>
				prev.project.plan !== undefined
					? {
							...prev,
							project: {
								...prev.project,
								plan: { ...prev.project.plan, feedback: `Decision: ${decision}` },
							},
						}
					: prev,
			);
			return $.evolve({ revision: $.model.revision + 1 });
		},
		Noop: ($) => $.model,
	},
	view: (h, model) => {
		const entry = workbenchRegistry.get(h.props.workbenchId);
		const noopMsg = WorkbenchMsg.Noop();
		return WorkbenchShell(h, {
			route: model.route,
			dataMode: model.dataMode,
			shellTarget: model.shellTarget,
			theme: h.props.theme,
			appController: entry?.appController,
			appCallbacks: {
				...makeNoopAppCallbacks(() => noopMsg),
				onNavigate: (href) => WorkbenchMsg.AppNavigate({ href }),
				onOpenSettings: (screenId, triggerId) =>
					WorkbenchMsg.AppOpenSettings({
						screenId,
						...(triggerId !== undefined ? { triggerId } : {}),
					}),
				onCloseSettings: () => WorkbenchMsg.AppCloseSettings(),
				onCloseCompactPanel: () => WorkbenchMsg.AppCloseCompactPanel(),
				onToggleSidebar: (open) => WorkbenchMsg.AppToggleSidebar({ open }),
				onSidebarResizeKey: (key) => WorkbenchMsg.AppSidebarResizeKey({ key }),
				onSplitDrag: (region, size, container) =>
					WorkbenchMsg.AppSplitDrag({ region, size, container }),
				onInspectorSplitKey: (key) => WorkbenchMsg.AppSplitKey({ region: "inspector", key }),
				onBottomSplitKey: (key) => WorkbenchMsg.AppSplitKey({ region: "bottom", key }),
				onOpenPalette: () => WorkbenchMsg.AppOpenPalette(),
				onClosePalette: () => WorkbenchMsg.AppClosePalette(),
				onPaletteInput: (input) => WorkbenchMsg.AppPaletteInput({ input }),
				onPaletteSelect: () => WorkbenchMsg.AppClosePalette(),
				onPaletteRetry: (sourceName) => WorkbenchMsg.AppPaletteRetry({ sourceName }),
				onSelectDirectoryRow: (threadId) => WorkbenchMsg.AppSelectDirectoryRow({ threadId }),
				onBulkArchive: (threadIds) => WorkbenchMsg.AppBulkArchive({ threadIds: [...threadIds] }),
				onUndoArchive: () => WorkbenchMsg.AppUndoArchive(),
				onThreadAction: (threadId, action) => WorkbenchMsg.AppThreadAction({ threadId, action }),
				onComposerChange: (threadId, value) => WorkbenchMsg.AppComposerChange({ threadId, value }),
				onComposerSubmit: (threadId, whenBusy) =>
					WorkbenchMsg.AppComposerSubmit({ threadId, whenBusy }),
				onComposerStop: (threadId) => WorkbenchMsg.AppComposerStop({ threadId }),
				onComposerWhenBusy: (threadId, mode) =>
					WorkbenchMsg.AppComposerWhenBusy({ threadId, mode }),
				onThreadSearchChange: (threadId, query) =>
					WorkbenchMsg.AppThreadSearchChange({ threadId, query }),
				onThreadSearchStep: (threadId, direction) =>
					WorkbenchMsg.AppThreadSearchStep({ threadId, direction }),
				onThreadSearchClose: (threadId) => WorkbenchMsg.AppThreadSearchClose({ threadId }),
				onQuestionnaireSingle: (interactionId, questionId, value) =>
					WorkbenchMsg.AppQuestionnaireSingle({ interactionId, questionId, value }),
				onQuestionnaireMulti: (interactionId, questionId, values) =>
					WorkbenchMsg.AppQuestionnaireMulti({ interactionId, questionId, values: [...values] }),
				onQuestionnaireText: (interactionId, questionId, value) =>
					WorkbenchMsg.AppQuestionnaireText({ interactionId, questionId, value }),
				onQuestionnaireStep: (interactionId, delta) =>
					WorkbenchMsg.AppQuestionnaireStep({ interactionId, delta }),
				onQuestionnaireSubmit: (interactionId) =>
					WorkbenchMsg.AppQuestionnaireSubmit({ interactionId }),
				onDirectorySearch: () => WorkbenchMsg.Refresh(),
				onInbox: () => WorkbenchMsg.Refresh(),
				onHostHalt: (hostId) => WorkbenchMsg.AppHostHalt({ hostId }),
				onMemoryForget: (memoryId) => WorkbenchMsg.AppMemoryForget({ memoryId }),
				onSpaceSqlChange: (sql) => WorkbenchMsg.AppSpaceSqlChange({ sql }),
				onEventToggle: (ruleId, enabled) => WorkbenchMsg.AppEventToggle({ ruleId, enabled }),
				onPairLinkChange: (link) => WorkbenchMsg.AppPairLinkChange({ link }),
				onPairSubmit: (link) => WorkbenchMsg.AppPairSubmit({ link }),
				onSettingsThemeChange: (theme) => WorkbenchMsg.AppSettingsTheme({ theme }),
				onSettingsFieldChange: (field, value) =>
					WorkbenchMsg.AppSettingsFieldChange({ field, value }),
				onSettingsSave: (screenId) => WorkbenchMsg.AppSettingsSave({ screenId }),
				onViewerPlacement: (viewerId, placement) =>
					WorkbenchMsg.AppViewerPlacement({ viewerId, placement }),
				onViewerClose: (viewerId) => WorkbenchMsg.AppViewerClose({ viewerId }),
				onReportAccept: (reportId) => WorkbenchMsg.AppReportAccept({ reportId }),
				onPlanDecision: (planId, revision, decision) =>
					WorkbenchMsg.AppPlanDecision({ planId, revision, decision }),
			},
			benchPreview: entry?.benchPreview,
			b1Audit: entry?.b1Audit,
			onNavigateRoute: (route) => WorkbenchMsg.Navigate({ route }),
			onToggleDataMode: (mode) => WorkbenchMsg.SetMode({ mode }),
			onSelectShellTarget: (shell) => WorkbenchMsg.SetShell({ shell }),
			onNoop: () => noopMsg,
		});
	},
});

interface WorkbenchMountOptions {
	readonly initialPathname?: string;
	readonly initialMode?: WorkbenchDataMode;
	readonly initialShell?: WorkbenchShellTarget;
	readonly theme?: ThemeMode;
	readonly appOptions?: CreateHudsonAppControllerOptions;
	readonly benchPreview?: WorkbenchBenchPreview;
	readonly b1Audit?: B1LeakageAuditResult;
	readonly onPathnameChange?: (pathname: string) => void;
}

interface MountedWorkbench {
	readonly workbenchId: string;
	readonly appController: HudsonAppController;
	readonly navigate: (route: WorkbenchRouteKind) => void;
	readonly navigateHref: (pathname: string) => void;
	readonly setMode: (mode: WorkbenchDataMode) => void;
	readonly setShell: (shell: WorkbenchShellTarget) => void;
	readonly whenIdle: () => Promise<void>;
	readonly dispose: () => Effect.Effect<void>;
}

export function mountWorkbench(
	container: HTMLElement,
	options: WorkbenchMountOptions = {},
): Effect.Effect<MountedWorkbench> {
	return Effect.gen(function* () {
		const workbenchId = `wb-${++nextWorkbenchId}`;
		loadInboxScreen(container.ownerDocument);
		const rawPathname = options.initialPathname ?? "/ui-spec";
		const initialRoute = resolveWorkbenchRoute(rawPathname);
		const initialMode = options.initialMode ?? resolveWorkbenchInitialMode(rawPathname);
		const initialShell = options.initialShell ?? "desktop";
		const theme = options.theme ?? "dark";
		const resolvedAppHref =
			options.appOptions?.initialHref ?? resolveWorkbenchAppInitialHref(rawPathname);
		const baseWorkspace = withDeepLinkedThreadWorkspace(
			createBreakUiWorkspaceData(initialMode),
			resolvedAppHref,
		);
		const appController = yield* createHudsonAppController({
			initialHref: resolvedAppHref,
			ssrMode: false,
			rootDocument: container.ownerDocument,
			viewportFacts: M3_34_SHELL_VIEWPORTS[initialShell].facts,
			workspace: baseWorkspace,
			syncBrowserHistory: options.onPathnameChange === undefined,
			...options.appOptions,
		});
		workbenchRegistry.set(workbenchId, {
			appController,
			benchPreview: options.benchPreview,
			b1Audit: options.b1Audit,
			onPathnameChange: options.onPathnameChange,
		});
		const mountScope = yield* Scope.make();
		const envLayer = Layer.mergeAll(
			Layer.succeed(AtomRegistry.AtomRegistry, appController.atomRegistry),
			Query.layer(),
			ToastService.layer,
		);
		const root = yield* BrowserHost.mountEffect(
			WorkbenchRoot,
			{
				workbenchId,
				initialRoute,
				initialMode,
				initialShell,
				theme,
			},
			container,
		).pipe(Effect.provide(envLayer), Effect.provideService(Scope.Scope, mountScope));

		const unsubscribeApp = appController.subscribe(() => {
			root.send(WorkbenchMsg.Refresh());
		});

		return {
			workbenchId,
			appController,
			navigate: (route) => {
				root.send(WorkbenchMsg.Navigate({ route }));
			},
			navigateHref: (pathname) => {
				const nextRoute = resolveWorkbenchRoute(pathname);
				const nextMode = resolveWorkbenchInitialMode(pathname);
				root.send(WorkbenchMsg.SetMode({ mode: nextMode }));
				root.send(WorkbenchMsg.Navigate({ route: nextRoute }));
				if (nextRoute === "app") {
					const nextAppHref = resolveWorkbenchAppInitialHref(pathname);
					appController.updateWorkspace((prev) => withDeepLinkedThreadWorkspace(prev, nextAppHref));
					runWorkbenchControllerEffect(workbenchId, appController.navigate(nextAppHref));
				}
			},
			setMode: (mode) => {
				root.send(WorkbenchMsg.SetMode({ mode }));
			},
			setShell: (shell) => {
				root.send(WorkbenchMsg.SetShell({ shell }));
			},
			whenIdle: async () => {
				await waitForWorkbenchIdle(workbenchId);
				await Effect.runPromise(appController.whenIdle());
			},
			dispose: () =>
				Effect.gen(function* () {
					unsubscribeApp();
					yield* Scope.close(mountScope, Exit.void);
					workbenchRegistry.delete(workbenchId);
					workbenchPendingEffects.delete(workbenchId);
					yield* appController.dispose();
				}),
		};
	});
}

interface WorkbenchSsrResult {
	readonly route: WorkbenchRouteKind;
	readonly appInitialHref: string;
	readonly html: string;
	readonly serializedState: string;
	readonly failures: readonly unknown[];
}

export function renderWorkbenchSsr(
	options: WorkbenchMountOptions = {},
): Effect.Effect<WorkbenchSsrResult> {
	return Effect.gen(function* () {
		const workbenchId = `wb-ssr-${++nextWorkbenchId}`;
		const rawPathname = options.initialPathname ?? "/ui-spec";
		const initialRoute = resolveWorkbenchRoute(rawPathname);
		const initialMode = options.initialMode ?? resolveWorkbenchInitialMode(rawPathname);
		const initialShell = options.initialShell ?? "desktop";
		const theme = options.theme ?? "dark";
		const resolvedAppHref =
			options.appOptions?.initialHref ?? resolveWorkbenchAppInitialHref(rawPathname);
		const baseWorkspace = withDeepLinkedThreadWorkspace(
			createBreakUiWorkspaceData(initialMode),
			resolvedAppHref,
		);
		const appController = yield* createHudsonAppController({
			initialHref: resolvedAppHref,
			ssrMode: true,
			viewportFacts: M3_34_SHELL_VIEWPORTS[initialShell].facts,
			workspace: baseWorkspace,
			...options.appOptions,
		});
		workbenchRegistry.set(workbenchId, {
			appController,
			benchPreview: options.benchPreview,
			b1Audit: options.b1Audit,
			onPathnameChange: options.onPathnameChange,
		});
		const envLayer = Layer.mergeAll(
			Layer.succeed(AtomRegistry.AtomRegistry, appController.atomRegistry),
			Query.layer(),
			ToastService.layer,
		);
		const rendered = yield* HtmlServer.renderToHtml(WorkbenchRoot, {
			workbenchId,
			initialRoute,
			initialMode,
			initialShell,
			theme,
		}).pipe(Effect.provide(envLayer));
		const serializedState = HtmlServer.serializeState(rendered.state);
		workbenchRegistry.delete(workbenchId);
		yield* appController.dispose();
		return {
			route: initialRoute,
			appInitialHref: resolvedAppHref,
			html: rendered.html,
			serializedState,
			failures: rendered.failures,
		};
	});
}
