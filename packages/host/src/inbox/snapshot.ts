import type {
	Development,
	InboxCoverage,
	InboxItem,
	InboxUpdate,
} from "@hudson/protocol/ssp/inbox";
import * as Effect from "effect/Effect";
import { mapStoreErr } from "../call-support.ts";
import type { SspDeps } from "../ssp/context.ts";
import type { DraftDevelopment } from "./leading.ts";
import { makeHostInbox } from "./local.ts";
import {
	type Mark,
	readMarks,
	readThrough,
	readWatches,
	type StoredWatch,
	settleWatch,
	snoozeHolds,
	UNMARKED,
} from "./marks.ts";
import type { PeerHost } from "./peers.ts";
import { type DraftItem, type DraftUpdate, prioritised } from "./projection.ts";
import { readPeerRows } from "./wire.ts";

export interface InboxEntry {
	readonly item: InboxItem;
	readonly draft: DraftItem;
	readonly mark: Mark;
}

export interface InboxSnapshot {
	readonly asOf: number;
	readonly accountId: string | null;
	readonly timezone: string | null;
	readonly entries: readonly InboxEntry[];
	readonly updates: readonly InboxUpdate[];
	readonly developments: readonly Development[];
	readonly coverage: InboxCoverage;
	readonly watches: readonly StoredWatch[];
	readonly harnessOf: (threadId: string) => string | undefined;
}

function watchMatch(watch: StoredWatch, draft: DraftItem | undefined) {
	if (watch.state !== "watching" || !draft) return undefined;
	const finished = draft.tab === "closed" || draft.kind === "review";
	const failed = draft.kind === "failure" || draft.disposition === "Did not finish";
	const met =
		watch.condition === "finishes"
			? finished || failed
			: watch.condition === "fails"
				? failed
				: draft.revision > watch.fromRevision;
	return met
		? {
				consequence: failed
					? `It stopped. ${draft.ask}`
					: finished
						? draft.ask === draft.disposition
							? "It finished."
							: draft.ask
						: draft.ask,
				occurredAt: draft.updatedAt,
				source: draft.actor.name,
				threadId: draft.threadId,
				scope: draft.scope,
				projectName: draft.projectName,
			}
		: undefined;
}

// invariant(mission-control-14): something is new until the owner marks an interval as read. Before the first time, only the last day counts.
export const freshness = (
	reads: ReadonlyMap<string, number>,
	entry: DraftDevelopment,
	now: number,
): Development => ({
	...entry,
	unseen:
		entry.occurredAt > Math.max(reads.get("all") ?? now - 86_400_000, reads.get(entry.scope) ?? 0),
});

const stopRequested = (
	draft: DraftItem,
	stopping: ReadonlyMap<string, string>,
	peers: readonly PeerHost[],
) => {
	const hostId = draft.tab === "in_progress" && stopping.get(draft.threadId ?? "");
	if (!hostId) return {};
	const machine = peers.find((peer) => peer.hostId === hostId)?.label ?? "the other computer";
	return { status: "Stop requested", ask: `Waiting for ${machine} to stop it.` };
};

export const makeInboxReader = (deps: SspDeps) => {
	const { identity, inboxPeers, missionHome, store } = deps;
	const local = makeHostInbox({ identity, missionHome, store });

	return (viewer: string, now: number) =>
		Effect.gen(function* () {
			const own = yield* local(viewer, now);
			const peers = yield* inboxPeers.read(now);
			const stopping = new Map(
				(yield* inboxPeers.stopping).map((stop) => [stop.threadId, stop.hostId]),
			);
			const host = yield* store
				.read((tx) => ({
					marks: readMarks(tx, viewer),
					watches: readWatches(tx, viewer),
					reads: readThrough(tx, viewer),
				}))
				.pipe(Effect.mapError(mapStoreErr));
			const inboxes = peers.flatMap((peer) => (peer.inbox ? [peer.inbox] : []));
			const directory = own.directory ?? inboxes.find((inbox) => inbox.directory)?.directory;
			const owned = new Set([...own.owned, ...inboxes.flatMap((inbox) => inbox.owned)]);
			const names = new Map(directory?.projects.map((p) => [p.projectId, p.name]));
			const read = inboxes.map((inbox) => ({ label: inbox.label, ...readPeerRows(inbox) }));
			const drafts = [
				...new Map(
					[...read.flatMap((rows) => rows.drafts), ...own.drafts].map((draft) => [
						draft.itemId,
						{
							...draft,
							projectName: (draft.projectId && names.get(draft.projectId)) || draft.projectName,
							...stopRequested(draft, stopping, peers),
						},
					]),
				).values(),
			].filter((draft) => !(draft.itemId.startsWith("thread:") && owned.has(draft.threadId ?? "")));
			const news = [
				...new Map(
					[...read.flatMap((rows) => rows.updates), ...own.updates].map((update) => [
						update.updateId,
						update,
					]),
				).values(),
			];
			const told = new Map(
				[...read.flatMap((rows) => rows.developments), ...own.developments].map((entry) => [
					entry.developmentId,
					entry,
				]),
			);
			const byId = new Map(drafts.map((draft) => [draft.itemId, draft]));
			const due = host.watches.flatMap((watch) => {
				const match = watchMatch(watch, byId.get(watch.itemId));
				return match ? [{ watch, match }] : [];
			});
			const watches =
				due.length === 0
					? host.watches
					: yield* store
							.write((tx) => {
								for (const { watch, match } of due) settleWatch(tx, watch, match, now);
								return readWatches(tx, viewer);
							})
							.pipe(Effect.mapError(mapStoreErr));
			const markOf = (draft: { itemId: string; legacyId: string | null }): Mark => {
				const own = host.marks.get(draft.itemId) ?? UNMARKED;
				const legacy = draft.legacyId === null ? undefined : host.marks.get(draft.legacyId);
				return own.snoozedUntil === null && legacy
					? { ...own, snoozedUntil: legacy.snoozedUntil, snoozedRevision: legacy.snoozedRevision }
					: own;
			};
			const entries = drafts.map((draft): InboxEntry => {
				const mark = markOf(draft);
				const dismissed = mark.dismissed !== null && mark.dismissed >= draft.revision;
				const snoozed = draft.tab === "needs_you" && snoozeHolds(mark, draft, now);
				const closed = dismissed && draft.kind === "failure";
				const {
					rank: _rank,
					legacyId: _legacy,
					body: _body,
					evidence: _evidence,
					action: _action,
					sourceHref: _href,
					threadId: _thread,
					artifacts: _artifacts,
					missionId: _mission,
					change: _change,
					shared: _shared,
					proposal: _proposal,
					settled: _settled,
					...fields
				} = draft;
				return {
					draft,
					mark,
					item: {
						...fields,
						...(closed
							? { tab: "closed" as const, disposition: "Set aside", status: "Set aside" }
							: {}),
						priority: prioritised(draft, now),
						unseen: mark.seen < draft.revision,
						snoozedUntil: snoozed ? mark.snoozedUntil : null,
					},
				};
			});
			const matched = watches.flatMap((watch): DraftUpdate[] =>
				watch.state === "matched" && watch.match
					? [
							{
								updateId: `watch:${watch.watchId}`,
								revision: watch.revision,
								subject: watch.subject,
								consequence: watch.match.consequence,
								reason: "watch",
								scope: watch.match.scope as InboxUpdate["scope"],
								projectName: watch.match.projectName,
								itemId: watch.itemId,
								threadId: watch.match.threadId as InboxUpdate["threadId"],
								source: watch.match.source,
								occurredAt: watch.match.occurredAt,
								receivedAt: watch.matchedAt ?? watch.createdAt,
							},
						]
					: [],
			);
			const watched = new Set(matched.map((update) => update.itemId));
			const updates = [
				...matched,
				...news.filter((u) => !(u.updateId.startsWith("mission-failed:") && watched.has(u.itemId))),
			]
				.map(
					(update): InboxUpdate => ({
						...update,
						unseen: (host.marks.get(update.updateId)?.seen ?? -1) < update.revision,
					}),
				)
				.sort(
					(a, b) =>
						Number(b.unseen) - Number(a.unseen) ||
						b.receivedAt - a.receivedAt ||
						(a.updateId < b.updateId ? -1 : 1),
				);
			const covered = new Set([...own.scopes, ...inboxes.flatMap((inbox) => inbox.scopes)]);
			const sources = [
				{
					sourceId: identity.hostId as string,
					label: "Conversations on this machine",
					state: "current" as const,
					asOf: now as number | null,
				},
				...own.sources,
				...(deps.edgeUplink?.arriving(now)
					? [
							{
								sourceId: "messages",
								label: "New messages",
								state: "unavailable" as const,
								asOf: now,
								detail: "are still coming in",
							},
						]
					: []),
				...peers.flatMap((peer) => [
					{ sourceId: peer.hostId, label: peer.label, state: peer.state, asOf: peer.at },
					...(peer.inbox?.sources ?? []),
				]),
				...read.flatMap((rows) =>
					rows.unread > 0
						? [
								{
									sourceId: `version:${rows.label}`,
									label: `${rows.unread} items on ${rows.label}, which runs a different version`,
									state: "unavailable" as const,
									asOf: null,
								},
							]
						: [],
				),
				...(directory?.projects ?? []).flatMap((project) =>
					covered.has(project.projectId) ||
					own.sources.some((s) => s.sourceId === project.projectId)
						? []
						: [
								{
									sourceId: project.projectId,
									label: project.name,
									state: "unavailable" as const,
									asOf: null,
									detail: "This project lives on another machine.",
								},
							],
				),
			];
			return {
				asOf: now,
				accountId: own.accountId,
				timezone: directory?.timezone ?? null,
				entries,
				updates,
				developments: [...told.values()].map((entry) => freshness(host.reads, entry, now)),
				coverage: {
					complete: sources.every((s) => s.state === "current"),
					sources: [...new Map(sources.map((source) => [source.sourceId, source])).values()],
				},
				watches,
				harnessOf: own.harnessOf,
			} satisfies InboxSnapshot;
		});
};
