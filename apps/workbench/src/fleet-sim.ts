import type { DirectorySnapshot, HostRecord } from "@hudson/client";
import type { HostReach, ThreadSummary } from "@hudson/shared/conversation";

type ProjectSummary =
	DirectorySnapshot["projects"] extends ReadonlyMap<string, infer V> ? V : never;

export interface FleetSimStats {
	readonly tick: number;
	readonly threadCount: number;
	readonly hostCount: number;
	readonly projectCount: number;
	readonly runningCount: number;
	readonly waitingCount: number;
	readonly unreadCount: number;
	readonly failedCount: number;
	readonly sleepingCount: number;
	readonly archivedCount: number;
	readonly offlineHostCount: number;
	readonly tokensPerSec: number;
}

export interface FleetSimulator {
	readonly snapshot: () => {
		readonly nowMs: number;
		readonly directory: DirectorySnapshot;
		readonly reachByHost: ReadonlyMap<string, HostReach>;
		readonly stats: FleetSimStats;
	};
	readonly step: (deltaMs?: number) => FleetSimStats;
	readonly reset: () => FleetSimStats;
}

interface HostSpec {
	readonly hostId: string;
	readonly name: string;
	readonly kind: HostRecord["kind"];
}

const DEFAULT_HOST_SPEC: HostSpec = {
	hostId: "host_mac",
	name: "Studio Mac",
	kind: "this-device",
};

const HOST_SPECS: readonly HostSpec[] = [
	DEFAULT_HOST_SPEC,
	{ hostId: "host_linux", name: "Build Linux", kind: "linux" },
	{ hostId: "host_cloud", name: "Cloud Runner", kind: "host" },
	{ hostId: "host_ctr", name: "Build Container", kind: "container" },
	{ hostId: "host_arm", name: "ARM Edge", kind: "linux" },
	{ hostId: "host_sandbox", name: "Sandbox Node", kind: "sandbox" },
];

const DEFAULT_PROJECT_SPEC = { projectId: "proj_alpha", name: "River Core" } as const;

const PROJECT_SPECS: readonly { readonly projectId: string; readonly name: string }[] = [
	DEFAULT_PROJECT_SPEC,
	{ projectId: "proj_beta", name: "Transport Mesh" },
	{ projectId: "proj_gamma", name: "Release Pipeline" },
	{ projectId: "proj_delta", name: "Mobile Relay" },
	{ projectId: "proj_epsilon", name: "Security Audit" },
	{ projectId: "proj_zeta", name: "Effect UI Kit" },
	{ projectId: "proj_eta", name: "Inference Lease" },
	{ projectId: "proj_theta", name: "Workbench Lab" },
];

const WORK_KINDS: readonly ThreadSummary["workKind"][] = [
	"coding",
	"general",
	"review",
	"research",
	"ops",
	"writing",
];

function nextPrng(state: number): number {
	let t = (state + 0x6d2b79f5) | 0;
	t = Math.imul(t ^ (t >>> 15), t | 1);
	t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

export function createFleetSimulator(options?: {
	readonly threadCount?: number;
	readonly hostCount?: number;
	readonly seed?: number;
	readonly startNowMs?: number;
}): FleetSimulator {
	const threadCount = Math.max(100, options?.threadCount ?? 120);
	const hostCount = Math.max(
		1,
		Math.min(HOST_SPECS.length, options?.hostCount ?? HOST_SPECS.length),
	);
	const baseSeed = options?.seed ?? 42;
	const startNowMs = options?.startNowMs ?? 1_760_000_000_000;

	let tick = 0;
	let nowMs = startNowMs;
	let prngState = baseSeed;
	let seq = 1;
	let hosts = new Map<string, HostRecord>();
	let reachByHost = new Map<string, HostReach>();
	let projects = new Map<string, ProjectSummary>();
	let threads = new Map<string, ThreadSummary>();

	const rand = () => {
		prngState = (Math.imul(prngState, 1664525) + 1013904223) >>> 0;
		return nextPrng(prngState);
	};

	const buildInitial = () => {
		tick = 0;
		nowMs = startNowMs;
		prngState = baseSeed;
		seq = 1;
		hosts = new Map();
		reachByHost = new Map();
		projects = new Map();
		threads = new Map();

		for (let i = 0; i < hostCount; i += 1) {
			const spec = HOST_SPECS[i] ?? DEFAULT_HOST_SPEC;
			const offline = i === hostCount - 1;
			const record: HostRecord = {
				hostId: spec.hostId,
				rev: 1,
				name: spec.name,
				kind: spec.kind,
				version: "1.4.0",
				hubOnline: !offline,
				lastSeenAt: offline ? nowMs - 180_000 : nowMs,
				...(spec.kind === "container"
					? { container: { parentHostId: "host_mac", state: "running" as const } }
					: {}),
			};
			hosts.set(spec.hostId, record);
			reachByHost.set(spec.hostId, offline ? "unreachable" : "reachable");
		}

		for (let i = 0; i < PROJECT_SPECS.length; i += 1) {
			const p = PROJECT_SPECS[i] ?? DEFAULT_PROJECT_SPEC;
			const rec: ProjectSummary = {
				projectId: p.projectId,
				rev: 1,
				homeHostId: "host_mac",
				name: p.name,
				order: String(i).padStart(2, "0"),
				managerThreadId: `thr_fleet_${String(i + 1).padStart(3, "0")}`,
				status: "active",
				updatedAt: nowMs - 86_400_000,
			};
			projects.set(p.projectId, rec);
		}

		for (let i = 0; i < threadCount; i += 1) {
			const threadId = `thr_fleet_${String(i + 1).padStart(3, "0")}`;
			const hostSpec = HOST_SPECS[i % hostCount] ?? DEFAULT_HOST_SPEC;
			const proj = PROJECT_SPECS[i % PROJECT_SPECS.length] ?? DEFAULT_PROJECT_SPEC;
			const workKind = WORK_KINDS[i % WORK_KINDS.length] ?? "coding";
			const ageMs = Math.floor(rand() * 14_400_000);
			const lastActivityAt = nowMs - ageMs;
			const mod = i % 10;
			const isArchived = i >= threadCount - 12;
			const isPinned = i < 3;
			const isUnread = !isArchived && (mod === 2 || mod === 5);
			const activity: ThreadSummary["activity"] = isArchived
				? { kind: "idle" }
				: mod === 0 || mod === 1
					? {
							kind: "running",
							since: lastActivityAt,
							flags: {
								streaming: mod === 0,
								tool: mod === 1,
								compacting: false,
								retrying: false,
								needsUser: false,
							},
						}
					: mod === 3
						? { kind: "failed", at: lastActivityAt }
						: mod === 4
							? { kind: "sleeping", until: nowMs + 3_600_000 }
							: mod === 6
								? { kind: "suspended", reason: "budget", since: lastActivityAt }
								: { kind: "idle" };

			const summary: ThreadSummary = {
				threadId,
				hostId: hostSpec.hostId,
				rev: 1,
				title: `${proj.name} task #${i + 1}`,
				titleSource: "user",
				kind: "thread",
				workKind,
				access: { level: "workspace", additions: [] },
				lifecycle: isArchived ? "archived" : "live",
				placement: { state: "here", arbiter: "settled", epoch: 1 },
				residency: "loaded",
				activity,
				attention: {
					approvals: mod === 7 && !isArchived ? 1 : 0,
					questions: mod === 8 && !isArchived ? 1 : 0,
					planReviews: 0,
					secrets: 0,
					decisions: 0,
					oldestPendingAt: mod === 7 || mod === 8 ? lastActivityAt : null,
					nextInteractionId: mod === 7 ? `int_${i}` : null,
				},
				container:
					i % 9 === 0
						? { kind: "project", projectId: proj.projectId, member: "manager" }
						: i % 11 === 0 && i > 0
							? { kind: "project", projectId: proj.projectId, member: "staff" }
							: { kind: "ordinary" },
				workspace: { label: proj.name, path: `/workspace/${proj.projectId}` },
				createdAt: lastActivityAt - 60_000,
				lastInputAt: lastActivityAt - 5_000,
				lastActivityAt,
				latestRun:
					activity.kind === "idle"
						? {
								requestedAt: lastActivityAt - 30_000,
								startedAt: lastActivityAt - 20_000,
								completedAt: lastActivityAt,
								outcome: "answered",
							}
						: null,
				lastVisitedAt: isUnread ? lastActivityAt - 120_000 : lastActivityAt,
				queued: mod === 0 ? 1 : 0,
				activeConversation: "conv_1",
				head: null,
				pinnedAt: isPinned ? startNowMs - i * 1_000 : null,
				pinOrderKey: isPinned ? String(i) : null,
				snoozedUntil: null,
				settledAt: null,
			};
			threads.set(threadId, summary);
		}
	};

	const computeStats = (): FleetSimStats => {
		let runningCount = 0;
		let waitingCount = 0;
		let unreadCount = 0;
		let failedCount = 0;
		let sleepingCount = 0;
		let archivedCount = 0;
		for (const t of threads.values()) {
			if (t.lifecycle === "archived") {
				archivedCount += 1;
				continue;
			}
			if (t.activity.kind === "running") runningCount += 1;
			if (t.activity.kind === "failed") failedCount += 1;
			if (t.activity.kind === "sleeping") sleepingCount += 1;
			if (t.attention.approvals + t.attention.questions + t.attention.decisions > 0) {
				waitingCount += 1;
			}
			if (t.lastVisitedAt < t.lastActivityAt) unreadCount += 1;
		}
		let offlineHostCount = 0;
		for (const r of reachByHost.values()) {
			if (r === "unreachable") offlineHostCount += 1;
		}
		return {
			tick,
			threadCount: threads.size,
			hostCount: hosts.size,
			projectCount: projects.size,
			runningCount,
			waitingCount,
			unreadCount,
			failedCount,
			sleepingCount,
			archivedCount,
			offlineHostCount,
			tokensPerSec: runningCount * 42,
		};
	};

	buildInitial();

	return {
		snapshot: () => ({
			nowMs,
			directory: {
				seq,
				threads: new Map(threads),
				hosts: new Map(hosts),
				projects: new Map(projects),
				members: new Map(),
				attention: new Map(),
				chief: null,
				published: new Map(),
				freshness: new Map(
					Array.from(reachByHost.entries(), ([id, r]) => [
						id,
						r === "reachable" ? "live" : "cached",
					]),
				),
				more: new Map(),
				staleHosts: new Set(),
				departedThreads: new Map(),
				quiet: false,
			},
			reachByHost: new Map(reachByHost),
			stats: computeStats(),
		}),
		step: (deltaMs = 1_000) => {
			tick += 1;
			nowMs += deltaMs;
			seq += 1;
			const keys = Array.from(threads.keys());
			const mutations = Math.min(8, keys.length);
			for (let m = 0; m < mutations; m += 1) {
				const idx = Math.floor(rand() * keys.length);
				const tid = keys[idx];
				if (!tid) continue;
				const current = threads.get(tid);
				if (!current || current.lifecycle === "archived") continue;
				const roll = rand();
				const nextActivity: ThreadSummary["activity"] =
					roll < 0.35
						? {
								kind: "running",
								since: nowMs,
								flags: {
									streaming: true,
									tool: roll < 0.15,
									compacting: false,
									retrying: false,
									needsUser: false,
								},
							}
						: roll < 0.42
							? { kind: "failed", at: nowMs }
							: { kind: "idle" };
				threads.set(tid, {
					...current,
					rev: current.rev + 1,
					activity: nextActivity,
					lastActivityAt: nowMs,
					...(nextActivity.kind === "idle"
						? {
								latestRun: {
									requestedAt: nowMs - 2_000,
									startedAt: nowMs - 1_500,
									completedAt: nowMs,
									outcome: "answered" as const,
								},
							}
						: {}),
				});
			}
			return computeStats();
		},
		reset: () => {
			buildInitial();
			return computeStats();
		},
	};
}
