import {
	PR_FRESHNESS_GUARD_MS,
	PrCheckLogResult,
	PrDashboardResult,
	type PrMergeParams,
	PrMergeResult,
} from "@hudson/protocol/ssp/pr-dashboard";
import * as Schema from "effect/Schema";
import type { MobileFocusItem } from "./focus-mode.ts";

interface SampleWarp {
	readonly id: string;
	readonly name: "Staff" | "Rapids" | "Crash backlog";
	readonly projectId: string;
	readonly summary: string;
}

interface SampleThread {
	readonly threadId: string;
	readonly projectId: string;
	readonly title: string;
	readonly status: "active" | "retired";
	readonly kind:
		| "chief-brief"
		| "worker-tool"
		| "question"
		| "approval"
		| "pr"
		| "plan"
		| "retired";
	readonly summary: string;
	readonly tailLines: readonly string[];
}

interface SamplePlanState {
	readonly threadId: string;
	readonly title: string;
	readonly status: "ready" | "building" | "built";
	readonly steps: readonly string[];
}

export interface SampleHostSession {
	readonly hostId: string;
	readonly label: string;
	readonly networkDisabled: true;
	readonly analyticsDisabled: true;
	readonly pushDisabled: true;
	readonly warps: readonly SampleWarp[];
	readonly getThreads: () => readonly SampleThread[];
	readonly getFocusItems: () => readonly MobileFocusItem[];
	readonly getPlanState: () => SamplePlanState;
	readonly buildPlan: (onUpdate?: (plan: SamplePlanState) => void) => Promise<SamplePlanState>;
	readonly answerQuestion: (itemId: string, answer: string) => void;
	readonly resolveApproval: (itemId: string, approved: boolean) => void;
	readonly getPrDashboard: () => PrDashboardResult;
	readonly getPrCheckLog: (
		prUrl: string,
		checkName: string,
		query?: string,
	) => PrCheckLogResult | null;
	readonly mergePr: (params: PrMergeParams) => PrMergeResult;
	readonly getTailForThread: (threadId: string) => readonly string[];
	readonly dispose: () => void;
}

const SAMPLE_HOST_ID = "host_samplehostaaaaaaaaaaaaaaaa";
const PROJECT_STAFF = "proj_01J00000000000000000000001";
const PROJECT_RAPIDS = "proj_01J00000000000000000000002";
const PROJECT_CRASH = "proj_01J00000000000000000000003";

const THREAD_BRIEF = "thr_01J00000000000000000000001";
const THREAD_MUSIC = "thr_01J00000000000000000000002";
const THREAD_CAPTAIN = "thr_01J00000000000000000000003";
const THREAD_UPLOADS = "thr_01J00000000000000000000004";
const THREAD_PR12 = "thr_01J00000000000000000000005";
const THREAD_PR15 = "thr_01J00000000000000000000006";
const THREAD_PLAN = "thr_01J00000000000000000000007";

const FAILING_PR15_LOGS: readonly string[] = [
	"[00:01] Running integration suite e2e/rapids-worker...",
	"[00:03] Spawning sandbox worker pool (4 shards)",
	"[00:07] PASS storage/chunk-stream.test.ts (18 tests)",
	"[00:11] FAIL worker/upload-retry.test.ts > retries transient 502 with exponential backoff",
	"  Expected status 200 within 1500ms, received 504 after 1504ms",
	"  at RetryQueue.flush (packages/rapids/src/retry-queue.ts:142:17)",
	"[00:12] Summary: 1 failed, 42 passed, exit code 1",
];

type ThreadRow = readonly [
	string,
	string,
	string,
	SampleThread["status"],
	SampleThread["kind"],
	string,
	readonly string[],
];

const RAW_THREADS: readonly ThreadRow[] = [
	[
		THREAD_BRIEF,
		PROJECT_STAFF,
		"Chief morning brief",
		"active",
		"chief-brief",
		"2 items need your call before noon release cut.",
		[
			"Chief: Rapids PR #12 passed all checks and is ready to merge.",
			"Chief: Crash backlog PR #15 failed `ci / e2e-upload-retry` at retry-queue.ts:142.",
		],
	],
	[
		THREAD_MUSIC,
		PROJECT_STAFF,
		"Music",
		"active",
		"worker-tool",
		"Running waveform index batch (tool: analyze_stems).",
		["[tool] analyze_stems --batch 4/8", "Indexed 142 stems in 1.8s, 4 remaining."],
	],
	[
		THREAD_CAPTAIN,
		PROJECT_RAPIDS,
		"Captain: Rapids",
		"active",
		"question",
		"Keep WebRTC relay fallback enabled on cellular switches?",
		[
			"Captain: Cellular handoff dropped 2 frames in direct LAN probe.",
			"Question: Keep hub relay warm on handoff or drop after 5s?",
		],
	],
	[
		THREAD_UPLOADS,
		PROJECT_CRASH,
		"Uploads timeout",
		"active",
		"approval",
		"Approve running `replay-capture --limit 50` on staging logs.",
		[
			"Worker prepared replay filter for 504 upload timeout traces.",
			"Requires owner approval to read staging bucket crash index.",
		],
	],
	[
		THREAD_PR12,
		PROJECT_RAPIDS,
		"PR #12: Frame checkpoints",
		"active",
		"pr",
		"All CI checks green, approved and merge-ready.",
		["CI completed: 2/2 passing.", "Ready for squash merge to main."],
	],
	[
		THREAD_PR15,
		PROJECT_CRASH,
		"PR #15: Upload retry backoff",
		"active",
		"pr",
		"Blocked: `ci / e2e-upload-retry` failed on RetryQueue.flush.",
		FAILING_PR15_LOGS.slice(-3),
	],
	[
		THREAD_PLAN,
		PROJECT_RAPIDS,
		"Make Rapids",
		"active",
		"plan",
		"Draft plan ready — tap Build plan to run simulated turn.",
		["Plan draft covers shard checkpointing, retry backoff, and mobile dock telemetry."],
	],
	[
		"thr_01J00000000000000000000008",
		PROJECT_STAFF,
		"Weekly digest archive",
		"retired",
		"retired",
		"Delivered Sunday brief.",
		["Digest archived."],
	],
	[
		"thr_01J00000000000000000000009",
		PROJECT_RAPIDS,
		"Benchmark baseline #41",
		"retired",
		"retired",
		"Completed within p95 budget.",
		["Benchmark green."],
	],
	[
		"thr_01J0000000000000000000000A",
		PROJECT_CRASH,
		"Leak triage #9",
		"retired",
		"retired",
		"Fixed weak cache eviction.",
		["Verified closed."],
	],
];

const INITIAL_THREADS: readonly SampleThread[] = RAW_THREADS.map(
	([threadId, projectId, title, status, kind, summary, tailLines]) => ({
		threadId,
		projectId,
		title,
		status,
		kind,
		summary,
		tailLines,
	}),
);

const INITIAL_WARPS: readonly SampleWarp[] = [
	{ id: "warp-staff", name: "Staff", projectId: PROJECT_STAFF, summary: "Brief & Music" },
	{
		id: "warp-rapids",
		name: "Rapids",
		projectId: PROJECT_RAPIDS,
		summary: "Captain, PR #12, Make Rapids",
	},
	{
		id: "warp-crash",
		name: "Crash backlog",
		projectId: PROJECT_CRASH,
		summary: "Uploads timeout & PR #15",
	},
];

const buildInitialPrDashboard = (nowMs: number): PrDashboardResult =>
	Schema.decodeUnknownSync(PrDashboardResult)({
		fetchedAtMs: nowMs,
		readyCount: 1,
		blockedCount: 1,
		inFlightCount: 0,
		openThreadCount: 7,
		truncated: false,
		moreHistory: false,
		history: [],
		prs: [
			{
				prUrl: "https://github.com/hudson-demo/rapids/pull/12",
				repo: "hudson-demo/rapids",
				number: 12,
				title: "Add resumable frame checkpoints for stream workers",
				author: "chabotc",
				branch: "feat/frame-checkpoints",
				baseBranch: "main",
				headRefOid: "a12f0012c0de",
				state: "open",
				draft: false,
				conflict: false,
				readiness: "ready",
				reviewDecision: "APPROVED",
				checks: [
					{ name: "ci / typecheck", status: "passing", conclusion: "success", logAvailable: true },
					{
						name: "ci / unit-and-e2e",
						status: "passing",
						conclusion: "success",
						logAvailable: true,
					},
				],
				failedChecksCount: 0,
				pendingChecksCount: 0,
				passingChecksCount: 2,
				threadId: THREAD_PR12,
				hostId: SAMPLE_HOST_ID,
				projectId: PROJECT_RAPIDS,
				updatedAtMs: nowMs - 120_000,
				checkedAtMs: nowMs,
			},
			{
				prUrl: "https://github.com/hudson-demo/rapids/pull/15",
				repo: "hudson-demo/rapids",
				number: 15,
				title: "Tighten backoff ceiling on chunked upload retries",
				author: "chabotc",
				branch: "fix/upload-backoff",
				baseBranch: "main",
				headRefOid: "b15f0015c0de",
				state: "open",
				draft: false,
				conflict: false,
				readiness: "blocked",
				reviewDecision: "REVIEW_REQUIRED",
				checks: [
					{ name: "ci / typecheck", status: "passing", conclusion: "success", logAvailable: true },
					{
						name: "ci / e2e-upload-retry",
						status: "failed",
						conclusion: "failure",
						checkRunId: "90015",
						logAvailable: true,
					},
				],
				failedChecksCount: 1,
				pendingChecksCount: 0,
				passingChecksCount: 1,
				threadId: THREAD_PR15,
				hostId: SAMPLE_HOST_ID,
				projectId: PROJECT_CRASH,
				updatedAtMs: nowMs - 60_000,
				checkedAtMs: nowMs,
			},
		],
	});

export const createSampleHostSession = (): SampleHostSession => {
	let disposed = false;
	let timerHandle: ReturnType<typeof setTimeout> | null = null;
	let dashboard = buildInitialPrDashboard(Date.now());
	const settledFocusIds = new Set<string>();
	let planState: SamplePlanState = {
		threadId: THREAD_PLAN,
		title: "Make Rapids",
		status: "ready",
		steps: [
			"Checkpoint worker shards every 250 frames",
			"Cap retry backoff ceiling at 1500ms",
			"Verify mobile PR workbench against Sample Host",
		],
	};

	const decodeMerge = (input: Record<string, unknown>) =>
		Schema.decodeUnknownSync(PrMergeResult)(input);

	return {
		hostId: SAMPLE_HOST_ID,
		label: "Sample Host (Offline Demo)",
		networkDisabled: true,
		analyticsDisabled: true,
		pushDisabled: true,
		warps: INITIAL_WARPS,
		getThreads: () => INITIAL_THREADS.slice(),
		getFocusItems: () =>
			[
				{
					itemId: "sample-question-captain",
					threadId: THREAD_CAPTAIN,
					title: "Captain: Rapids",
					kind: "Question",
					summary: "Keep WebRTC relay warm on cellular handoff or drop after 5s?",
					primaryActionLabel: "Keep relay warm",
					secondaryActionLabel: "Drop after 5s",
					detailLines: [
						"2 frames dropped during direct LAN -> 5G transition.",
						"Relay warm adds ~4KB/min heartbeat overhead.",
					],
				},
				{
					itemId: "sample-approval-uploads",
					threadId: THREAD_UPLOADS,
					title: "Uploads timeout",
					kind: "Approval",
					summary: "Allow `replay-capture --limit 50` on staging crash index?",
					primaryActionLabel: "Allow once",
					secondaryActionLabel: "Deny",
					detailLines: [
						"Command: replay-capture --bucket staging-crashes --limit 50",
						"Read-only scoped token; writes trace to local cache.",
					],
				},
			].filter((item) => !settledFocusIds.has(item.itemId)),
		getPlanState: () => planState,
		buildPlan: (onUpdate) =>
			new Promise((resolve) => {
				if (disposed) return resolve(planState);
				planState = { ...planState, status: "building" };
				onUpdate?.(planState);
				timerHandle = setTimeout(() => {
					timerHandle = null;
					if (disposed) return resolve(planState);
					planState = {
						...planState,
						status: "built",
						steps: [...planState.steps, "Simulated turn completed in 900ms"],
					};
					onUpdate?.(planState);
					resolve(planState);
				}, 900);
			}),
		answerQuestion: (itemId) => settledFocusIds.add(itemId),
		resolveApproval: (itemId) => settledFocusIds.add(itemId),
		getPrDashboard: () => dashboard,
		getPrCheckLog: (prUrl, checkName, query) => {
			const pr = dashboard.prs.find((entry) => entry.prUrl === prUrl);
			if (!pr) return null;
			const rawLines =
				pr.number === 15 && checkName.includes("e2e-upload-retry")
					? FAILING_PR15_LOGS
					: [`[00:01] ${checkName}: completed cleanly (exit code 0).`];
			const needle = (query ?? "").trim().toLowerCase();
			const filtered = rawLines
				.map((text, idx) => ({
					lineNumber: idx + 1,
					text,
					matched: needle.length > 0 && text.toLowerCase().includes(needle),
				}))
				.filter((line) => (needle.length > 0 ? line.matched : true));
			return Schema.decodeUnknownSync(PrCheckLogResult)({
				prUrl,
				checkName,
				status: pr.number === 15 && checkName.includes("e2e-upload-retry") ? "failed" : "passing",
				totalLines: rawLines.length,
				totalMatches: needle.length > 0 ? filtered.length : rawLines.length,
				truncated: false,
				fetchedAtMs: Date.now(),
				lines: filtered,
			});
		},
		mergePr: (params) => {
			const nowMs = Date.now();
			const target = dashboard.prs.find((entry) => entry.prUrl === params.prUrl);
			if (!target)
				return decodeMerge({
					prUrl: params.prUrl,
					status: "blocked",
					method: params.method,
					message: "Pull request not found in Sample Host",
					checkedAtMs: nowMs,
				});
			if (nowMs - params.lastCheckedAtMs > PR_FRESHNESS_GUARD_MS)
				return decodeMerge({
					prUrl: params.prUrl,
					status: "stale_checks",
					method: params.method,
					message: "Checks older than 10 minutes; refresh before merging.",
					checkedAtMs: target.checkedAtMs,
				});
			if (target.readiness !== "ready")
				return decodeMerge({
					prUrl: params.prUrl,
					status: "blocked",
					method: params.method,
					message: "Failing check `ci / e2e-upload-retry` blocks merge.",
					checkedAtMs: target.checkedAtMs,
				});
			const remainingPrs = dashboard.prs.filter((entry) => entry.prUrl !== params.prUrl);
			dashboard = Schema.decodeUnknownSync(PrDashboardResult)({
				...dashboard,
				readyCount: remainingPrs.filter((entry) => entry.readiness === "ready").length,
				blockedCount: remainingPrs.filter((entry) => entry.readiness === "blocked").length,
				prs: remainingPrs,
				history: [
					{
						prUrl: target.prUrl,
						repo: target.repo,
						number: target.number,
						title: target.title,
						outcome: "merged",
						mergedAtMs: nowMs,
						threadId: target.threadId,
					},
					...dashboard.history,
				],
			});
			return decodeMerge({
				prUrl: params.prUrl,
				status: "merged",
				method: params.method,
				message: `Merged PR #${target.number} in Sample Host`,
				checkedAtMs: target.checkedAtMs,
				mergedAtMs: nowMs,
			});
		},
		getTailForThread: (threadId) =>
			INITIAL_THREADS.find((entry) => entry.threadId === threadId)?.tailLines ?? [],
		dispose: () => {
			disposed = true;
			if (timerHandle !== null) clearTimeout(timerHandle);
			timerHandle = null;
		},
	};
};
