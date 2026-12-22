import type * as Html from "@effect/ui/html/Html";
import type * as View from "@effect/ui/View";
import { buildDirectoryList, type DirectorySnapshot, rowName } from "@hudson/client";
import {
	computeUnreadState,
	type HostReach,
	type ThreadStatus,
	type ThreadSummary,
} from "@hudson/shared/conversation";
import { Badge, Banner, Button, Empty } from "@hudson/ui";
import { resolveThreadIndicator, ThreadIndicator } from "@hudson/ui/thread-indicator";
import { renderB1Placeholder } from "./placeholder.ts";

const FOLD_IDLE_MS = 60 * 60 * 1000;
const FOLD_AFTER = 4;

type HarnessGlyphKind = "native" | "codex" | "claude" | "antigravity";

export interface DeliverableChip {
	readonly id: string;
	readonly kind: "pr" | "deliverable" | "artifact";
	readonly label: string;
	readonly href?: string | undefined;
	readonly status?: string | undefined;
}

type ThreadTreeRole = "mission" | "lead" | "worker" | "integrator" | "reviewer" | "thread";

interface DirectoryTreeItem {
	readonly thread: ThreadSummary;
	readonly depth: 0 | 1 | 2 | 3;
	readonly role: ThreadTreeRole;
	readonly familyId: string;
	readonly harness: HarnessGlyphKind;
	readonly deliverables: readonly DeliverableChip[];
}

const HARNESS_GLYPHS: Readonly<
	Record<HarnessGlyphKind, { readonly code: string; readonly label: string }>
> = {
	native: { code: "H", label: "Hudson native" },
	codex: { code: "Cx", label: "Codex" },
	claude: { code: "Cl", label: "Claude" },
	antigravity: { code: "Ag", label: "Antigravity" },
};

interface DirectoryListCacheEntry {
	readonly threads: DirectorySnapshot["threads"];
	readonly hosts: DirectorySnapshot["hosts"];
	readonly projects: DirectorySnapshot["projects"];
	readonly published: DirectorySnapshot["published"];
	readonly more: DirectorySnapshot["more"];
	readonly order: "activity" | "host";
	readonly archived: boolean;
	readonly excludeKey: string;
	readonly reachByHost: ReadonlyMap<string, HostReach>;
	readonly nowMs: number;
	readonly filteredDirectory: DirectorySnapshot;
	readonly model: ReturnType<typeof buildDirectoryList>["model"];
	readonly statusByThread: ReturnType<typeof buildDirectoryList>["statusByThread"];
	readonly groups: ReturnType<typeof buildDirectoryList>["model"]["groups"];
}

const directoryListCache = new Map<string, DirectoryListCacheEntry>();

function lastUsedAtMs(thread: ThreadSummary): number {
	return Math.max(
		thread.lastActivityAt,
		thread.lastVisitedAt,
		thread.lastInputAt ?? 0,
		thread.latestRun?.completedAt ?? 0,
		thread.latestRun?.startedAt ?? 0,
		thread.createdAt,
	);
}

function harnessOfThread(thread: ThreadSummary): HarnessGlyphKind {
	switch (thread.harness?.harness) {
		case "codex":
			return "codex";
		case "claude":
			return "claude";
		case "antigravity":
			return "antigravity";
		default:
			return "native";
	}
}

function treeRoleOfThread(thread: ThreadSummary): ThreadTreeRole {
	if (thread.kind === "errand") return "mission";
	if (thread.container.kind === "project") {
		const member = thread.container.member;
		const roleTitle = thread.container.roleTitle?.toLowerCase() ?? "";
		if (member === "manager" || member === "project-manager" || thread.kind === "manager") {
			return "lead";
		}
		if (member === "mission") return "mission";
		if (member === "reviewer" || roleTitle.includes("review")) return "reviewer";
		if (member === "integrator" || roleTitle.includes("integrat")) return "integrator";
		if (member === "staff" || member === "side" || thread.kind === "staff") return "worker";
	}
	if (thread.kind === "manager") return "lead";
	if (thread.kind === "staff") return "worker";
	return "thread";
}

function deliverablesForThread(
	thread: ThreadSummary,
	directory: DirectorySnapshot,
	deliverablesByThread?: ReadonlyMap<string, readonly DeliverableChip[]>,
): readonly DeliverableChip[] {
	const explicit = deliverablesByThread?.get(thread.threadId) ?? [];
	const derived: DeliverableChip[] = [];
	const pub = directory.published.get(thread.threadId);
	if (pub !== undefined) {
		const rec = pub.record;
		if (typeof rec.prNumber === "number") {
			derived.push({
				id: `pr:${thread.threadId}:${rec.prNumber}`,
				kind: "pr",
				label: `PR #${rec.prNumber}`,
				...(typeof rec.prUrl === "string" ? { href: rec.prUrl } : {}),
				...(typeof rec.prStatus === "string" ? { status: rec.prStatus } : {}),
			});
		}
		if (Array.isArray(rec?.deliverables)) {
			for (const entry of rec.deliverables) {
				if (!entry || typeof entry !== "object" || !("label" in entry)) continue;
				const item = entry as Record<string, unknown>;
				if (typeof item.label !== "string" || item.label.length === 0) continue;
				derived.push({
					id: typeof item.id === "string" ? item.id : `del:${thread.threadId}:${item.label}`,
					kind: item.kind === "pr" || item.kind === "artifact" ? item.kind : "deliverable",
					label: item.label,
					...(typeof item.href === "string" ? { href: item.href } : {}),
					...(typeof item.status === "string" ? { status: item.status } : {}),
				});
			}
		}
	}
	if (explicit.length === 0) return derived;
	if (derived.length === 0) return explicit;
	const seen = new Set(explicit.map((c) => c.id));
	return [...explicit, ...derived.filter((c) => !seen.has(c.id))];
}

function sameScopeContainer(a: ThreadSummary, b: ThreadSummary): boolean {
	if (a.container.kind === "project" && b.container.kind === "project") {
		return a.container.projectId === b.container.projectId;
	}
	return a.container.kind === b.container.kind;
}

export function buildDirectoryTreeItems(
	threads: readonly ThreadSummary[],
	directory: DirectorySnapshot,
	options?: {
		readonly deliverablesByThread?: ReadonlyMap<string, readonly DeliverableChip[]> | undefined;
	},
): readonly DirectoryTreeItem[] {
	if (threads.length === 0) return [];
	const byId = new Map(threads.map((t) => [t.threadId, t]));
	const roles = new Map(threads.map((t) => [t.threadId, treeRoleOfThread(t)]));
	const parentOf = new Map<string, string>();

	const projectMissions = new Map<string, string>();
	const projectLeads = new Map<string, string>();
	const projectWorkers = new Map<string, string>();
	for (const thread of threads) {
		if (thread.container.kind !== "project") continue;
		const pid = thread.container.projectId;
		const role = roles.get(thread.threadId);
		if (role === "mission" && !projectMissions.has(pid)) projectMissions.set(pid, thread.threadId);
		else if (role === "lead" && !projectLeads.has(pid)) projectLeads.set(pid, thread.threadId);
		else if ((role === "worker" || role === "integrator") && !projectWorkers.has(pid)) {
			projectWorkers.set(pid, thread.threadId);
		}
	}

	for (const thread of threads) {
		if (thread.parentThreadId !== undefined) {
			const parent = byId.get(thread.parentThreadId);
			if (
				parent !== undefined &&
				parent.threadId !== thread.threadId &&
				sameScopeContainer(thread, parent)
			) {
				parentOf.set(thread.threadId, parent.threadId);
				continue;
			}
		}
		if (thread.container.kind === "project") {
			const pid = thread.container.projectId;
			const role = roles.get(thread.threadId);
			const missionId = projectMissions.get(pid);
			const leadId = projectLeads.get(pid);
			const workerId = projectWorkers.get(pid);
			if (role === "lead" && missionId && missionId !== thread.threadId) {
				parentOf.set(thread.threadId, missionId);
			} else if (role === "worker" || role === "integrator") {
				const target = leadId ?? missionId;
				if (target && target !== thread.threadId) parentOf.set(thread.threadId, target);
			} else if (role === "reviewer") {
				const forkParent =
					thread.forkedFrom && byId.has(thread.forkedFrom.threadId)
						? thread.forkedFrom.threadId
						: undefined;
				const target = forkParent ?? workerId ?? leadId ?? missionId;
				if (target && target !== thread.threadId) parentOf.set(thread.threadId, target);
			}
		}
	}

	const childrenByParent = new Map<string, ThreadSummary[]>();
	const roots: ThreadSummary[] = [];
	for (const thread of threads) {
		const pid = parentOf.get(thread.threadId);
		if (pid !== undefined && byId.has(pid)) {
			const list = childrenByParent.get(pid) ?? [];
			list.push(thread);
			childrenByParent.set(pid, list);
		} else {
			roots.push(thread);
		}
	}

	const roleOrder: Readonly<Record<ThreadTreeRole, number>> = {
		mission: 0,
		lead: 1,
		worker: 2,
		integrator: 3,
		reviewer: 4,
		thread: 5,
	};

	const clampDepth = (d: number): 0 | 1 | 2 | 3 => (d <= 0 ? 0 : d === 1 ? 1 : d === 2 ? 2 : 3);

	const result: DirectoryTreeItem[] = [];
	const visited = new Set<string>();
	const walk = (thread: ThreadSummary, depth: number, familyId: string) => {
		if (visited.has(thread.threadId)) return;
		visited.add(thread.threadId);
		const role = roles.get(thread.threadId) ?? "thread";
		result.push({
			thread,
			depth: clampDepth(depth),
			role,
			familyId,
			harness: harnessOfThread(thread),
			deliverables: deliverablesForThread(thread, directory, options?.deliverablesByThread),
		});
		const children = [...(childrenByParent.get(thread.threadId) ?? [])].sort(
			(a, b) =>
				(roleOrder[roles.get(a.threadId) ?? "thread"] ?? 5) -
				(roleOrder[roles.get(b.threadId) ?? "thread"] ?? 5),
		);
		for (const child of children) {
			walk(child, depth + 1, familyId);
		}
	};

	for (const root of roots) {
		walk(root, 0, root.threadId);
	}
	for (const thread of threads) {
		if (!visited.has(thread.threadId)) {
			walk(thread, 0, thread.threadId);
		}
	}
	return result;
}

export function partitionQuietFamilies(
	items: readonly DirectoryTreeItem[],
	statusByThread: ReadonlyMap<string, ThreadStatus>,
	nowMs: number,
	activeThreadId: string | null,
): {
	readonly visible: readonly DirectoryTreeItem[];
	readonly folded: readonly DirectoryTreeItem[];
	readonly quietFamilyCount: number;
	readonly quietIds: ReadonlySet<string>;
} {
	const families = new Map<string, DirectoryTreeItem[]>();
	const familyOrder: string[] = [];
	for (const item of items) {
		let bucket = families.get(item.familyId);
		if (!bucket) {
			bucket = [];
			families.set(item.familyId, bucket);
			familyOrder.push(item.familyId);
		}
		bucket.push(item);
	}

	const quietFamilyIds = new Set<string>();
	const quietIds = new Set<string>();
	for (const familyId of familyOrder) {
		const members = families.get(familyId) ?? [];
		const allQuiet = members.every(({ thread }) => {
			const st = statusByThread.get(thread.threadId);
			const unread = computeUnreadState(thread).unread;
			return (
				(st?.status ?? "idle") === "idle" &&
				!unread &&
				thread.pinnedAt === null &&
				thread.threadId !== activeThreadId &&
				nowMs - lastUsedAtMs(thread) > FOLD_IDLE_MS
			);
		});
		if (allQuiet) {
			quietFamilyIds.add(familyId);
			for (const member of members) quietIds.add(member.thread.threadId);
		}
	}

	const shouldFold = quietFamilyIds.size > FOLD_AFTER && quietFamilyIds.size < familyOrder.length;
	if (!shouldFold) {
		return {
			visible: items,
			folded: [],
			quietFamilyCount: quietFamilyIds.size,
			quietIds,
		};
	}

	const visible: DirectoryTreeItem[] = [];
	const folded: DirectoryTreeItem[] = [];
	for (const item of items) {
		if (quietFamilyIds.has(item.familyId)) folded.push(item);
		else visible.push(item);
	}
	return { visible, folded, quietFamilyCount: quietFamilyIds.size, quietIds };
}

function threadDisplayTitle(
	thread: ThreadSummary,
	projects: DirectorySnapshot["projects"],
): string {
	if (thread.title.trim()) return thread.title.trim();
	if (thread.container.kind === "chief") return "Chief";
	if (thread.container.kind === "project") {
		if (thread.container.roleTitle?.trim()) return thread.container.roleTitle.trim();
		if (thread.container.member === "project-manager" || thread.container.member === "manager") {
			const project = projects.get(thread.container.projectId)?.name;
			return project ? `${project} · Project manager` : "Project manager";
		}
	}
	return "Untitled thread";
}

export function DirectoryRowItemView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly item: DirectoryTreeItem;
		readonly directory: DirectorySnapshot;
		readonly status: ThreadStatus | undefined;
		readonly reach: HostReach | undefined;
		readonly quiet: boolean;
		readonly sidebar: boolean;
		readonly activeThreadId: string | null;
		readonly selectedThreadIds: ReadonlySet<string>;
		readonly onSelectRow: (threadId: string) => Msg;
		readonly onNavigateThread: (threadId: string) => Msg;
		readonly onOpenDeliverable?: ((chip: DeliverableChip, threadId: string) => Msg) | undefined;
		readonly onNavigateHref?: ((href: string) => Msg) | undefined;
	},
): View.Content<Msg, never> {
	const { item, directory, status } = options;
	const { thread } = item;
	const threadId = thread.threadId;
	const displayTitle = threadDisplayTitle(thread, directory.projects);
	const hostName = directory.hosts.get(thread.hostId)?.name ?? "";
	const projectName =
		thread.container.kind === "project"
			? directory.projects.get(thread.container.projectId)?.name
			: undefined;
	const accessibleLabel = rowName(
		{ ...thread, title: displayTitle },
		{ label: status?.label ?? "Idle" },
		hostName,
		projectName,
	);
	const unread = computeUnreadState(thread).unread;
	const pinned = thread.pinnedAt !== null;
	const selected = options.selectedThreadIds.has(threadId);
	const active = options.activeThreadId === threadId;
	const indicator = resolveThreadIndicator({
		status: status?.status,
		activity: thread.activity,
		attention: thread.attention,
		reach: options.reach,
		unread,
		staticOnly: false,
	});
	const showHarness =
		item.harness !== "native" ||
		item.depth > 0 ||
		thread.container.kind === "project" ||
		thread.kind !== "thread";
	const glyph = HARNESS_GLYPHS[item.harness];

	return h.li
		.key(threadId)
		.attrs({
			"data-slot": "directory-row",
			"data-thread-id": threadId,
			"data-status": status?.status ?? "idle",
			"data-unread": unread ? "true" : "false",
			"data-pinned": pinned ? "true" : "false",
			"data-selected": selected ? "true" : "false",
			"data-active": active ? "true" : "false",
			"data-depth": String(item.depth),
			"data-role": item.role,
			"data-quiet": options.quiet ? "true" : "false",
			"aria-label": accessibleLabel,
		})
		.children(
			h.button
				.attrs({
					type: "button",
					"data-slot": "directory-row-button",
					"aria-label": accessibleLabel,
					title: displayTitle,
				})
				.on("click", () => options.onNavigateThread(threadId))
				.children(
					ThreadIndicator(h, {
						shape: indicator.shape,
						tone: indicator.tone,
						unread: indicator.unread,
						spinning: indicator.spinning,
						size: 16,
					}),
					h.span.attr("data-slot", "directory-row-title").children(displayTitle),
					showHarness
						? h.span
								.attrs({
									"data-slot": "harness-glyph",
									"data-harness": item.harness,
									title: glyph.label,
									"aria-label": glyph.label,
								})
								.children(glyph.code)
						: null,
					status && status.status !== "idle"
						? Badge(h, {
								variant:
									status.status === "input" || status.status === "failed"
										? "warning"
										: status.status === "unreachable"
											? "destructive"
											: "secondary",
								children: status.label,
							}).attr("title", status.label)
						: null,
				),
			item.deliverables.length > 0
				? h.span.attr("data-slot", "directory-deliverable-chips").children(
						item.deliverables.slice(0, 3).map((chip) => {
							const pressMsg = options.onOpenDeliverable
								? options.onOpenDeliverable(chip, threadId)
								: chip.href && options.onNavigateHref
									? options.onNavigateHref(chip.href)
									: options.onNavigateThread(threadId);
							return h.button
								.key(chip.id)
								.attrs({
									type: "button",
									"data-slot": "deliverable-chip",
									"data-chip-kind": chip.kind,
									...(chip.status ? { "data-chip-status": chip.status } : {}),
									title: chip.label,
								})
								.on("click", () => pressMsg)
								.children(chip.label);
						}),
					)
				: null,
			!options.sidebar
				? Button(h, {
						variant: "ghost",
						size: "sm",
						ariaLabel: `Select ${displayTitle}`,
						onPress: options.onSelectRow(threadId),
						icon: selected ? "check-circle" : "check",
						className: "directory-select",
					}).attr("aria-pressed", selected ? "true" : "false")
				: null,
		);
}

export function DirectoryListView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly directory: DirectorySnapshot;
		readonly reachByHost: ReadonlyMap<string, HostReach>;
		readonly order: "activity" | "host";
		readonly archived: boolean;
		readonly heading?: string;
		readonly sidebar?: boolean;
		readonly excludeProjectIds?: ReadonlySet<string> | undefined;
		readonly deliverablesByThread?: ReadonlyMap<string, readonly DeliverableChip[]> | undefined;
		readonly onOpenDeliverable?: ((chip: DeliverableChip, threadId: string) => Msg) | undefined;
		readonly onNavigateHref?: ((href: string) => Msg) | undefined;
		readonly onNew?: Msg;
		readonly search?: {
			readonly query: string;
			readonly onQuery: (query: string) => Msg;
			readonly onArchived: Msg;
		};
		readonly nowMs: number;
		readonly activeThreadId: string | null;
		readonly selectedThreadIds: ReadonlySet<string>;
		readonly hydrated: boolean;
		readonly onSelectRow: (threadId: string) => Msg;
		readonly onNavigateThread: (threadId: string) => Msg;
		readonly onBulkArchive?: (threadIds: readonly string[]) => Msg;
		readonly onUndoArchive?: () => Msg;
		readonly undoAvailable?: boolean;
	},
): View.Content<Msg, never> {
	if (!options.hydrated) {
		return renderB1Placeholder(h, options.archived ? "archive" : "directory");
	}
	const excludeKey = options.excludeProjectIds
		? Array.from(options.excludeProjectIds).sort().join(",")
		: "";
	const variantKey = `${options.sidebar === true}:${options.search !== undefined}:${options.archived}:${excludeKey}`;
	const cached = directoryListCache.get(variantKey);
	let filteredDirectory: DirectorySnapshot;
	let model: ReturnType<typeof buildDirectoryList>["model"];
	let statusByThread: ReturnType<typeof buildDirectoryList>["statusByThread"];
	let groups: ReturnType<typeof buildDirectoryList>["model"]["groups"];
	if (
		cached !== undefined &&
		Object.is(cached.threads, options.directory.threads) &&
		Object.is(cached.hosts, options.directory.hosts) &&
		Object.is(cached.projects, options.directory.projects) &&
		Object.is(cached.published, options.directory.published) &&
		Object.is(cached.more, options.directory.more) &&
		Object.is(cached.order, options.order) &&
		Object.is(cached.archived, options.archived) &&
		cached.excludeKey === excludeKey &&
		Object.is(cached.reachByHost, options.reachByHost) &&
		Object.is(cached.nowMs, options.nowMs)
	) {
		({ filteredDirectory, model, statusByThread, groups } = cached);
	} else {
		const excluded = options.excludeProjectIds;
		filteredDirectory =
			excluded && excluded.size > 0
				? {
						...options.directory,
						threads: new Map(
							Array.from(options.directory.threads).filter(
								([, thread]) =>
									thread.container.kind !== "project" || !excluded.has(thread.container.projectId),
							),
						),
					}
				: options.directory;
		const built = buildDirectoryList(filteredDirectory, {
			order: options.order,
			workspace: null,
			archived: options.archived,
			reachByHost: options.reachByHost,
			nowMs: options.nowMs,
		});
		model = built.model;
		statusByThread = built.statusByThread;
		groups = model.groups;
		if (directoryListCache.size >= 16) directoryListCache.clear();
		directoryListCache.set(variantKey, {
			threads: options.directory.threads,
			hosts: options.directory.hosts,
			projects: options.directory.projects,
			published: options.directory.published,
			more: options.directory.more,
			order: options.order,
			archived: options.archived,
			excludeKey,
			reachByHost: options.reachByHost,
			nowMs: options.nowMs,
			filteredDirectory,
			model,
			statusByThread,
			groups,
		});
	}

	const hosts = filteredDirectory.hosts;
	const projects = filteredDirectory.projects;
	const { search } = options;
	const words = search?.query.trim().toLocaleLowerCase() ?? "";
	const matches = (threadId: string) => {
		const thread = filteredDirectory.threads.get(threadId);
		if (words === "" || thread === undefined) return words === "";
		const project =
			thread.container.kind === "project"
				? projects.get(thread.container.projectId)?.name
				: undefined;
		return `${threadDisplayTitle(thread, projects)} ${project ?? ""} ${hosts.get(thread.hostId)?.name ?? ""}`
			.toLocaleLowerCase()
			.includes(words);
	};

	const renderRowItem = (item: DirectoryTreeItem, quiet: boolean) =>
		DirectoryRowItemView(h, {
			item,
			directory: filteredDirectory,
			status: statusByThread.get(item.thread.threadId),
			reach: options.reachByHost.get(item.thread.hostId),
			quiet,
			sidebar: options.sidebar === true,
			activeThreadId: options.activeThreadId,
			selectedThreadIds: options.selectedThreadIds,
			onSelectRow: options.onSelectRow,
			onNavigateThread: options.onNavigateThread,
			onOpenDeliverable: options.onOpenDeliverable,
			onNavigateHref: options.onNavigateHref,
		});

	const pinnedItems = buildDirectoryTreeItems(
		model.pinned.filter(matches).flatMap((id) => {
			const t = filteredDirectory.threads.get(id);
			return t ? [t] : [];
		}),
		filteredDirectory,
		{ deliverablesByThread: options.deliverablesByThread },
	);

	const selectedIds = Array.from(options.selectedThreadIds);
	return h.section
		.attrs({
			"data-slot": "directory-list",
			"data-archived": options.archived ? "true" : "false",
			"data-order": options.order,
		})
		.children(
			options.heading
				? h.header.attr("data-slot", "index-header").children(
						h.h1.children(options.heading),
						options.onNew !== undefined
							? Button(h, {
									size: "sm",
									icon: "plus",
									children: "New thread",
									onPress: options.onNew,
								})
							: null,
					)
				: null,
			search !== undefined
				? h.div.attr("data-slot", "directory-search").children(
						h.input
							.attrs({
								type: "search",
								"aria-label": "Search chats",
								placeholder: "Search chats",
							})
							.value(search.query)
							.on("input", ({ value }) => search.onQuery(value)),
						Button(h, {
							variant: "ghost",
							size: "sm",
							icon: "inbox",
							children: "Archived threads",
							onPress: search.onArchived,
						}),
					)
				: null,
			words !== "" && ![...model.pinned, ...groups.flatMap((g) => g.rows)].some(matches)
				? Empty(h, { icon: "search", title: "No chats match", description: "Try another word." })
				: null,
			options.heading &&
				model.groups.every((group) => group.rows.length === 0) &&
				model.pinned.length === 0
				? Empty(h, {
						icon: options.archived ? "inbox" : "thread",
						title: options.archived ? "No archived threads" : "No threads yet",
						description: options.archived
							? "Archived threads appear here."
							: "Start a thread to work with Hudson.",
					})
				: null,
			selectedIds.length > 0 && options.onBulkArchive !== undefined
				? h.div.attr("data-slot", "directory-bulk-bar").children(
						h.span.children(`${selectedIds.length} selected`),
						Button(h, {
							variant: "secondary",
							size: "sm",
							onPress: options.onBulkArchive(selectedIds),
							children: "Archive selected",
						}),
					)
				: null,
			options.undoAvailable === true && options.onUndoArchive !== undefined
				? Banner(h, {
						tone: "info",
						title: "Threads archived.",
						action: Button(h, {
							variant: "outline",
							size: "sm",
							onPress: options.onUndoArchive(),
							children: "Undo",
						}),
					})
				: null,
			pinnedItems.length > 0
				? h.div
						.attr("data-slot", "directory-pinned-group")
						.children(
							h.h3.attr("data-slot", "directory-group-heading").children("Pinned"),
							h.ul
								.attrs({ "aria-label": "Pinned threads" })
								.children(pinnedItems.map((item) => renderRowItem(item, false))),
						)
				: null,
			groups
				.filter((group) => group.rows.length > 0)
				.map((group): View.Content<Msg, never> => {
					const isSidebar = options.sidebar === true;
					const flat = group.kind === "activity" && !isSidebar;
					const label = isSidebar && group.kind === "activity" ? "Threads" : group.label;
					const groupThreads = group.rows.filter(matches).flatMap((id) => {
						const t = filteredDirectory.threads.get(id);
						return t ? [t] : [];
					});
					const treeItems = buildDirectoryTreeItems(groupThreads, filteredDirectory, {
						deliverablesByThread: options.deliverablesByThread,
					});
					const { visible, folded, quietFamilyCount, quietIds } = isSidebar
						? partitionQuietFamilies(
								treeItems,
								statusByThread,
								options.nowMs,
								options.activeThreadId,
							)
						: {
								visible: treeItems,
								folded: [] as DirectoryTreeItem[],
								quietFamilyCount: 0,
								quietIds: new Set<string>(),
							};
					const list = h.ul
						.attrs({
							"aria-label": flat ? (options.archived ? "Archived threads" : "Threads") : label,
						})
						.children(
							visible.map((item) => renderRowItem(item, quietIds.has(item.thread.threadId))),
						);
					const quietFold =
						folded.length > 0
							? h.details
									.attr("data-slot", "directory-quiet-fold")
									.children(
										h.summary
											.attr("data-slot", "directory-quiet-toggle")
											.children(`${quietFamilyCount} idle`),
										h.ul
											.attrs({ "aria-label": `${quietFamilyCount} idle threads` })
											.children(folded.map((item) => renderRowItem(item, true))),
									)
							: null;
					if (flat) {
						return h.div
							.key(group.id)
							.attrs({ "data-slot": "directory-group", "data-group-id": group.id })
							.children(list);
					}
					const groupAttrs = {
						"data-slot": "directory-group",
						"data-group-id": group.id,
						"data-group-mark": group.mark?.status ?? "none",
					} as const;
					return isSidebar
						? h.details
								.key(group.id)
								.attrs({ ...groupAttrs, open: "" })
								.children(
									h.summary.attr("data-slot", "directory-group-heading").children(label),
									list,
									quietFold,
								)
						: h.div
								.key(group.id)
								.attrs(groupAttrs)
								.children(
									h.h3.attr("data-slot", "directory-group-heading").children(label),
									list,
									quietFold,
								);
				}),
		);
}
