import type * as Html from "@effect/ui/html/Html";
import { buildDirectoryList, type DirectorySnapshot, rowName } from "@hudson/client";
import {
	computeUnreadState,
	type HostReach,
	type ThreadSummary,
} from "@hudson/shared/conversation";
import { Badge, Banner, Button, Empty, renderIcon } from "@hudson/ui";
import { renderB1Placeholder } from "./placeholder.ts";

const HIDDEN_SIDEBAR_WORK_KINDS = new Set([
	"dream",
	"ops",
	"mission",
	"quarantined_reader",
	"investigator",
	"helper",
	"reviewer",
	"staff",
]);

const RECENT_LIMIT = 5;
const HIDDEN_SIDEBAR_KINDS = new Set(["chief", "staff", "manager"]);

interface DirectoryListCacheEntry {
	readonly threads: DirectorySnapshot["threads"];
	readonly hosts: DirectorySnapshot["hosts"];
	readonly projects: DirectorySnapshot["projects"];
	readonly more: DirectorySnapshot["more"];
	readonly order: "activity" | "host";
	readonly archived: boolean;
	readonly reachByHost: ReadonlyMap<string, HostReach>;
	readonly nowMs: number;
	readonly filteredDirectory: DirectorySnapshot;
	readonly model: ReturnType<typeof buildDirectoryList>["model"];
	readonly statusByThread: ReturnType<typeof buildDirectoryList>["statusByThread"];
	readonly groups: ReturnType<typeof buildDirectoryList>["model"]["groups"];
}

const directoryListCache = new Map<string, DirectoryListCacheEntry>();

const roleOf = (thread: ThreadSummary & { readonly role?: unknown }) =>
	String(thread.role ?? thread.workKind ?? "");

const hasSeat = ({ container }: ThreadSummary) =>
	container.kind === "chief" ||
	(container.kind === "project" && container.member === "project-manager");

const isConversation = (thread: ThreadSummary) =>
	(thread.container.kind === "ordinary" &&
		thread.titleSource === "user" &&
		thread.title.trim().length > 0) ||
	(thread.container.kind !== "chief" &&
		!HIDDEN_SIDEBAR_KINDS.has(thread.kind) &&
		![roleOf(thread), thread.kind].some((role) => HIDDEN_SIDEBAR_WORK_KINDS.has(role)));

const recentThreads = (entries: readonly (readonly [string, ThreadSummary])[]) =>
	new Map([
		...entries.filter(([, thread]) => thread.pinnedAt !== null),
		...entries
			.filter(([, thread]) => thread.pinnedAt === null && thread.lifecycle !== "archived")
			.sort(
				([, a], [, b]) =>
					Math.max(b.lastVisitedAt, b.createdAt) - Math.max(a.lastVisitedAt, a.createdAt),
			)
			.slice(0, RECENT_LIMIT),
	]);

export function DirectoryListView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly directory: DirectorySnapshot;
		readonly reachByHost: ReadonlyMap<string, HostReach>;
		readonly order: "activity" | "host";
		readonly archived: boolean;
		readonly heading?: string;
		readonly sidebar?: boolean;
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
) {
	if (!options.hydrated) {
		return renderB1Placeholder(h, options.archived ? "archive" : "directory");
	}
	const variantKey = `${options.sidebar === true}:${options.search !== undefined}:${options.archived}`;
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
		Object.is(cached.more, options.directory.more) &&
		Object.is(cached.order, options.order) &&
		Object.is(cached.archived, options.archived) &&
		Object.is(cached.reachByHost, options.reachByHost) &&
		Object.is(cached.nowMs, options.nowMs)
	) {
		({ filteredDirectory, model, statusByThread, groups } = cached);
	} else {
		const scoped = options.sidebar === true || options.search !== undefined;
		const entries = Array.from(options.directory.threads);
		filteredDirectory = scoped
			? {
					...options.directory,
					threads:
						options.sidebar === true
							? recentThreads(entries.filter(([, t]) => isConversation(t)))
							: new Map(entries.filter(([, t]) => isConversation(t) || hasSeat(t))),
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
			more: options.directory.more,
			order: options.order,
			archived: options.archived,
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

	const titleOf = (thread: ThreadSummary) => {
		if (thread.title.trim()) return thread.title.trim();
		if (thread.container.kind === "chief") return "Chief";
		const project =
			thread.container.kind === "project" && thread.container.member === "project-manager"
				? projects.get(thread.container.projectId)?.name
				: undefined;
		return project ? `${project} \u00b7 Product manager` : "Untitled thread";
	};
	const renderRow = (threadId: string) => {
		const thread = filteredDirectory.threads.get(threadId);
		if (thread === undefined) return null;
		const displayTitle = titleOf(thread);
		const status = statusByThread.get(threadId);
		const hostName = hosts.get(thread.hostId)?.name ?? "";
		const projectName =
			thread.projectId !== null ? projects.get(String(thread.projectId))?.name : undefined;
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
						renderIcon(h, pinned ? "pin" : "code", { size: 15 }),
						h.span.attr("data-slot", "directory-row-title").children(displayTitle),
						status && status.status !== "idle"
							? Badge(h, {
									variant:
										status?.status === "input" || status?.status === "failed"
											? "warning"
											: status?.status === "unreachable"
												? "destructive"
												: "secondary",
									children: status.label,
								}).attr("title", status.label)
							: null,
						unread ? h.span.attrs({ "data-slot": "unread-dot", title: "Unread" }) : null,
					),
				options.sidebar !== true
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
	};

	const { search } = options;
	const words = search?.query.trim().toLocaleLowerCase() ?? "";
	const matches = (threadId: string) => {
		const thread = filteredDirectory.threads.get(threadId);
		if (words === "" || thread === undefined) return words === "";
		const project =
			thread.projectId !== null ? projects.get(String(thread.projectId))?.name : undefined;
		return `${titleOf(thread)} ${project ?? ""} ${hosts.get(thread.hostId)?.name ?? ""}`
			.toLocaleLowerCase()
			.includes(words);
	};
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
			model.pinned.length > 0
				? h.div
						.attr("data-slot", "directory-pinned-group")
						.children(
							h.h3.attr("data-slot", "directory-group-heading").children("Pinned"),
							h.ul
								.attrs({ "aria-label": "Pinned threads" })
								.children(model.pinned.filter(matches).map((id) => renderRow(id))),
						)
				: null,
			groups
				.filter((group) => group.rows.length > 0)
				.map((group) => {
					const recent = options.sidebar === true;
					const flat = group.kind === "activity" && !recent;
					const label = recent ? "Recent" : group.label;
					const list = h.ul
						.attrs({
							"aria-label": flat ? (options.archived ? "Archived threads" : "Threads") : label,
						})
						.children(group.rows.filter(matches).map(renderRow));
					if (flat)
						return h.div
							.key(group.id)
							.attrs({ "data-slot": "directory-group", "data-group-id": group.id })
							.children(list);
					const container = recent
						? h.details
								.attr("open", "")
								.children(
									h.summary.attr("data-slot", "directory-group-heading").children(label),
									list,
								)
						: h.div.children(
								h.h3.attr("data-slot", "directory-group-heading").children(label),
								list,
							);
					return container.key(group.id).attrs({
						"data-slot": "directory-group",
						"data-group-id": group.id,
						"data-group-mark": group.mark?.status ?? "none",
					});
				}),
		);
}
