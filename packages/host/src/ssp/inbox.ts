import { randomBytes } from "node:crypto";
import { readPlace } from "@hudson/project/leading";
import { readMissionTeam, readTeamPlan } from "@hudson/project/mission-team";
import { otherTeams } from "@hudson/project/owner-asks";
import { artifactRefs } from "@hudson/project/reviews";
import { canonicalJson } from "@hudson/protocol/canonical";
import type { SspParams } from "@hudson/protocol/ssp";
import {
	type InboxFilters,
	type InboxItem,
	type InboxMember,
	type InboxOrder,
	type InboxTab,
	type InboxUpdate,
	inboxContracts,
	type RecapEntry,
} from "@hudson/protocol/ssp/inbox";
import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { dayLabel, validZone, zoneCity } from "../inbox/calendar.ts";
import { byWeight, placeView } from "../inbox/leading.ts";
import {
	advanceRead,
	changeWatch,
	createWatch,
	type MarkChange,
	publicWatch,
	readThrough,
	writeMark,
} from "../inbox/marks.ts";
import { changePreferences, decodePreferences, viewPreferences } from "../inbox/preferences.ts";
import { harnessName, scopeHref } from "../inbox/projection.ts";
import { orderItems } from "../inbox/rank.ts";
import { recapBounds, recapEntries } from "../inbox/recap.ts";
import { freshness, type InboxEntry, makeInboxReader } from "../inbox/snapshot.ts";
import { contracted, type SspCall, type SspDeps, type SspHandlers } from "./context.ts";

const DEFAULT_LIMIT = 40;
const PAGE_TTL_MS = 10 * 60_000;
const PAGE_CACHE = 32;

const matches = (item: InboxItem, filters: InboxFilters): boolean =>
	(!filters.projects?.length ||
		filters.projects.includes((item.projectId ?? "personal") as "personal")) &&
	(!filters.actors?.length || filters.actors.includes(item.actor.name)) &&
	(!filters.harnesses?.length ||
		[item.actor.harness, ...item.sources].some((source) => filters.harnesses?.includes(source))) &&
	(!filters.kinds?.length || filters.kinds.includes(item.kind)) &&
	(!filters.levels?.length || filters.levels.includes(item.priority.level)) &&
	(filters.unseen !== true || item.unseen);

const wanted = (scope: string, { projects }: InboxFilters): boolean =>
	!projects?.length ||
	projects.some((id) => id === (scope.startsWith("acct_") ? "personal" : scope));

// invariant(mission-control-03): a finished conversation is one row. The questions answered inside it are part of that conversation and never a second row with the same name.
const onePerConversation = (items: readonly InboxItem[]) => {
	const finished = new Set(items.filter((i) => i.tab === "closed").map((i) => i.itemId as string));
	return items.filter(
		(item) =>
			item.tab !== "closed" ||
			item.kind !== "question" ||
			!finished.has(`thread:${item.actor.threadId}`),
	);
};

interface Page<A> {
	readonly binding: string;
	readonly at: number;
	readonly rows: readonly A[];
	readonly head: Readonly<Record<string, unknown>>;
}

// invariant(mission-control-05): a cursor names one frozen snapshot bound to its viewer and filters, so later arrivals never shift a page and a cursor cannot be replayed under another scope.
const makePages = <A>() => {
	const pages = new Map<string, Page<A>>();
	const expired = () =>
		new HostCallError({
			code: "conflict",
			message: "This page is no longer current. Load the list again.",
		});
	return {
		open: (binding: string, at: number, rows: readonly A[], head: Page<A>["head"]) => {
			for (const [id, page] of pages)
				if (at - page.at > PAGE_TTL_MS || pages.size >= PAGE_CACHE) pages.delete(id);
			const id = randomBytes(18).toString("base64url");
			pages.set(id, { binding, at, rows, head });
			return id;
		},
		slice: (id: string, offset: number, limit: number) => {
			const rows = pages.get(id)?.rows ?? [];
			const next = offset + limit;
			return {
				rows: rows.slice(offset, next),
				...(next < rows.length ? { nextCursor: `${id}.${next}` } : {}),
			};
		},
		resume: (cursor: string, binding: string, now: number) => {
			const [id = "", raw = ""] = cursor.split(".");
			const page = pages.get(id);
			const offset = Number(raw);
			return page &&
				page.binding === binding &&
				now - page.at <= PAGE_TTL_MS &&
				Number.isSafeInteger(offset) &&
				offset > 0
				? Effect.succeed({ id, offset, page })
				: Effect.fail(expired());
		},
	};
};

interface Draft {
	readonly text: string;
	readonly scenario?: string;
	readonly updatedAt: number;
}

const { artifacts, plan, team } = inboxContracts["inbox.get"].result.fields;
const decodeDetail = Schema.decodeUnknownOption(Schema.Struct({ artifacts, plan, team }));

const unconfirmed = {
	state: "unknown",
	summary: "Hudson cannot confirm what happened to this yet.",
	answer: null,
	by: null,
	at: null,
	threadId: null,
} as const;

const placed = (tx: SqliteReadSyncTx, scope: string, placeId: string, nowMs: number) => {
	const place = readPlace(tx, scope, placeId, nowMs);
	return { place, others: place ? otherTeams(tx, place.missionId) : [] };
};
const missing = () =>
	new HostCallError({ code: "not_found", message: "This item is no longer available to you." });
const invalid = (message: string) => new HostCallError({ code: "invalid", message });

export const makeInboxHandlers = (deps: SspDeps): SspHandlers => {
	const { identity, inboxPeers, missionHome, publisher, store } = deps;
	const read = makeInboxReader(deps);
	const lists = makePages<InboxItem>();
	const updatePages = makePages<InboxUpdate>();
	const recaps = makePages<RecapEntry>();
	const viewerOf = (call: SspCall) => {
		const principal = (call.req as { readonly principalId?: unknown }).principalId;
		return typeof principal === "string" && principal.length > 0 ? principal : identity.principalId;
	};
	const changed = (nowMs: number) =>
		publisher.publish("host:threads", { kind: "inbox.changed" }, { nowMs });
	const find = (entries: readonly InboxEntry[], itemId: string) => {
		const exact = entries.find((entry) => entry.item.itemId === itemId);
		if (exact) return exact;
		const renamed = entries.find((entry) => entry.draft.aliases?.includes(itemId));
		if (renamed) return renamed;
		const legacy = entries.filter((entry) => entry.draft.legacyId === itemId);
		return legacy.length === 1 ? legacy[0] : undefined;
	};
	const openable = (member: InboxMember): InboxMember => ({
		...member,
		here: member.hostId === identity.hostId || inboxPeers.holds(member.threadId),
	});
	const memberView = (
		{ agent, ...member }: ReturnType<typeof readMissionTeam>[number],
		harnessOf: (threadId: string) => string | undefined,
		name: string | null = null,
	): InboxMember => {
		const harness = agent?.harness ?? harnessOf(member.threadId) ?? "native";
		return openable({
			...member,
			threadId: member.threadId as InboxMember["threadId"],
			hostId: member.hostId as InboxMember["hostId"],
			name: name ?? agent?.name ?? harnessName(harness),
			harness,
			here: false,
		});
	};
	const attached = (
		{ draft, item }: InboxEntry,
		harnessOf: (threadId: string) => string | undefined,
	) => {
		const { scope } = item;
		if (item.hostId !== identity.hostId)
			return Effect.map(inboxPeers.ask(item.hostId, "inbox.get", item.itemId), (raw) => {
				const reply = decodeDetail(raw);
				return reply._tag === "Some"
					? { ...reply.value, team: reply.value.team.map(openable) }
					: { artifacts: [], plan: null, team: [] };
			});
		const missionId = draft.missionId ?? undefined;
		const digests = draft.artifacts ?? [];
		return scope === null || (digests.length === 0 && missionId === undefined)
			? Effect.succeed({ artifacts: [], plan: null, team: [] })
			: missionHome
					.maintenanceConnection(scope, (db) =>
						db.readQueryOnly((tx) => ({
							artifacts: artifactRefs(tx, scope, digests),
							plan: missionId === undefined ? null : readTeamPlan(tx, missionId),
							team: (missionId === undefined ? [] : readMissionTeam(tx, missionId)).map((member) =>
								memberView(member, harnessOf),
							),
						})),
					)
					.pipe(
						Effect.mapError(
							(error) => new HostCallError({ code: "unavailable", message: error.message }),
						),
					);
	};
	const draftKey = (viewer: string, itemId: string) => `inbox_draft:${viewer}:${itemId}`;
	const heldDraft = (viewer: string, itemId: string) =>
		store.getKv(draftKey(viewer, itemId)).pipe(
			Effect.mapError(mapStoreErr),
			Effect.map((draft) => (draft as Draft | undefined) ?? null),
		);
	const preferencesKey = (viewer: string) => `inbox_preferences:${viewer}`;

	return {
		"inbox.list": contracted((call) =>
			Effect.gen(function* () {
				const params = call.params as SspParams<"inbox.list">;
				const viewer = viewerOf(call);
				const tab: InboxTab = params.tab ?? "needs_you";
				const order: InboxOrder = params.order ?? (tab === "needs_you" ? "ranked" : "newest");
				const filters = params.filters ?? {};
				const limit = params.limit ?? DEFAULT_LIMIT;
				const binding = canonicalJson([viewer, tab, order, filters]);
				if (params.cursor !== undefined) {
					const { id, offset, page } = yield* lists.resume(params.cursor, binding, call.nowMs);
					const { rows, nextCursor } = lists.slice(id, offset, limit);
					return {
						...page.head,
						snapshotId: id,
						items: rows,
						...(nextCursor ? { nextCursor } : {}),
					};
				}
				const snapshot = yield* read(viewer, call.nowMs);
				const items = snapshot.entries.map((entry) => entry.item);
				const visible = items.filter((item) =>
					filters.snoozed === true ? item.snoozedUntil !== null : item.snoozedUntil === null,
				);
				const scoped = onePerConversation(visible.filter((item) => matches(item, filters)));
				const count = (candidate: InboxTab) => scoped.filter((i) => i.tab === candidate).length;
				const returns = items.flatMap((item) =>
					item.snoozedUntil === null ? [] : [item.snoozedUntil],
				);
				const unseen = snapshot.updates.filter((update) => update.unseen);
				const fresh = snapshot.developments.filter(
					(entry) => entry.unseen && wanted(entry.scope, filters),
				);
				const waiting = new Set<string>(
					visible.flatMap((item) => (item.tab === "needs_you" ? [item.itemId] : [])),
				);
				const head = {
					asOf: snapshot.asOf,
					tab,
					counts: {
						needsYou: count("needs_you"),
						inProgress: count("in_progress"),
						closed: count("closed"),
					},
					accountNeedsYou: items.filter(
						(item) => item.tab === "needs_you" && item.snoozedUntil === null,
					).length,
					snoozed: returns.length,
					nextSnoozeAt: returns.length > 0 ? Math.min(...returns) : null,
					coverage: snapshot.coverage,
					leadingUpdate: unseen[0] ?? null,
					unseenUpdates: unseen.length,
					leading:
						byWeight(fresh.filter(({ asks }) => !asks.some((ask) => waiting.has(ask))))[0] ?? null,
					developments: fresh.length,
				};
				const ordered = orderItems(
					scoped.filter((item) => item.tab === tab),
					order,
				);
				const id = lists.open(binding, call.nowMs, ordered, head);
				const { rows, nextCursor } = lists.slice(id, 0, limit);
				return { ...head, snapshotId: id, items: rows, ...(nextCursor ? { nextCursor } : {}) };
			}),
		),
		"inbox.updates": contracted((call) =>
			Effect.gen(function* () {
				const params = call.params as SspParams<"inbox.updates">;
				const viewer = viewerOf(call);
				const limit = params.limit ?? DEFAULT_LIMIT;
				const binding = canonicalJson([viewer, params.itemId ?? null, params.unseen ?? false]);
				if (params.cursor !== undefined) {
					const { id, offset, page } = yield* updatePages.resume(
						params.cursor,
						binding,
						call.nowMs,
					);
					const { rows, nextCursor } = updatePages.slice(id, offset, limit);
					return { ...page.head, updates: rows, ...(nextCursor ? { nextCursor } : {}) };
				}
				const snapshot = yield* read(viewer, call.nowMs);
				const rows = snapshot.updates.filter(
					(update) =>
						(params.itemId === undefined || update.itemId === params.itemId) &&
						(params.unseen !== true || update.unseen),
				);
				const head = {
					asOf: snapshot.asOf,
					unseen: snapshot.updates.filter((update) => update.unseen).length,
					coverage: snapshot.coverage,
				};
				const id = updatePages.open(binding, call.nowMs, rows, head);
				const page = updatePages.slice(id, 0, limit);
				return {
					...head,
					updates: page.rows,
					...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
				};
			}),
		),
		"inbox.get": contracted((call) =>
			Effect.gen(function* () {
				const params = call.params as SspParams<"inbox.get">;
				const snapshot = yield* read(viewerOf(call), call.nowMs);
				const entry = find(snapshot.entries, params.itemId);
				if (!entry)
					return {
						state: "unavailable",
						changed: false,
						item: null,
						body: [],
						evidence: [],
						proposal: null,
						instruction: null,
						action: null,
						sourceHref: null,
						managerHref: null,
						watch: null,
						draft: null,
						artifacts: [],
						change: null,
						shared: null,
						plan: null,
						team: [],
					};
				const { draft, item } = entry;
				const watch = snapshot.watches.find(
					(w) => w.itemId === item.itemId && w.state === "watching",
				);
				const { artifacts, plan, team } = yield* attached(entry, snapshot.harnessOf);
				return {
					state: "current",
					artifacts,
					change: draft.change ?? null,
					shared: draft.shared ?? null,
					plan,
					team,
					changed: params.knownRevision !== undefined && params.knownRevision !== item.revision,
					item,
					body: draft.body,
					evidence: draft.evidence,
					proposal: draft.proposal ?? null,
					instruction: draft.instruction ?? null,
					action: draft.action,
					sourceHref: draft.sourceHref,
					managerHref:
						item.actor.kind !== "person" && (item.projectId !== null || snapshot.accountId !== null)
							? scopeHref(item.projectId)
							: null,
					watch: watch ? publicWatch(watch) : null,
					draft: yield* heldDraft(viewerOf(call), item.itemId),
				};
			}),
		),
		"inbox.draft": contracted((call) =>
			Effect.gen(function* () {
				const { itemId, scenario = "", text } = call.params as SspParams<"inbox.draft">;
				const key = draftKey(viewerOf(call), itemId);
				const draft =
					text.trim() === "" && scenario === ""
						? null
						: { text, updatedAt: call.nowMs, ...(scenario === "" ? {} : { scenario }) };
				yield* store
					.write((tx, now) =>
						draft === null
							? tx.run("DELETE FROM kv WHERE key=?", key)
							: tx.run(
									"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=revision+1,updated_ms=excluded.updated_ms",
									key,
									canonicalJson(draft),
									now,
								),
					)
					.pipe(Effect.mapError(mapStoreErr));
				return { itemId, draft };
			}),
		),
		"inbox.mark": contracted((call) =>
			Effect.gen(function* () {
				const params = call.params as SspParams<"inbox.mark">;
				const viewer = viewerOf(call);
				const snapshot = yield* read(viewer, call.nowMs);
				const entry = find(snapshot.entries, params.itemId);
				const update = snapshot.updates.find((u) => u.updateId === params.itemId);
				const revision = entry?.item.revision ?? update?.revision;
				if (revision === undefined) return yield* missing();
				if (params.revision > revision)
					return yield* invalid("This mark names a version that does not exist yet.");
				if (params.mark !== "seen" && !entry)
					return yield* invalid("Only a request can be snoozed or set aside.");
				if ((params.mark === "snooze" || params.mark === "dismiss") && params.revision !== revision)
					return yield* new HostCallError({
						code: "conflict",
						message: "This changed since you opened it. Review the change first.",
					});
				if (params.mark === "snooze" && entry?.item.tab !== "needs_you")
					return yield* invalid("Only a request that needs you can be snoozed.");
				if (params.mark === "dismiss" && entry?.item.kind !== "failure")
					return yield* invalid(
						"This is waiting for an answer. Answer it, decline it or snooze it instead.",
					);
				if (params.mark === "snooze" && (params.until === undefined || params.until <= call.nowMs))
					return yield* invalid("Choose a later time.");
				const change: MarkChange =
					params.mark === "snooze"
						? {
								kind: "snooze",
								revision: params.revision,
								until: params.until ?? call.nowMs,
								deadlineAt: entry?.item.deadlineAt ?? null,
							}
						: params.mark === "wake" || params.mark === "restore"
							? { kind: params.mark }
							: { kind: params.mark, revision: params.revision };
				const itemId = entry?.item.itemId ?? params.itemId;
				const mark = yield* store
					.write((tx, now) =>
						writeMark(tx, viewer, itemId, entry?.draft.legacyId ?? null, change, now),
					)
					.pipe(Effect.mapError(mapStoreErr));
				changed(call.nowMs);
				return {
					itemId,
					seenThrough: Math.max(0, mark.seen),
					snoozedUntil: mark.snoozedUntil,
					dismissed: mark.dismissed !== null,
				};
			}),
		),
		"inbox.watch": contracted((call) =>
			Effect.gen(function* () {
				const params = call.params as SspParams<"inbox.watch">;
				const viewer = viewerOf(call);
				const snapshot = yield* read(viewer, call.nowMs);
				const itemId =
					params.itemId ?? snapshot.watches.find((w) => w.watchId === params.watchId)?.itemId;
				const entry = itemId === undefined ? undefined : find(snapshot.entries, itemId);
				if (params.action === "create") {
					if (!entry) return yield* missing();
					const created = yield* store
						.write((tx, now) =>
							createWatch(
								tx,
								viewer,
								{
									watchId: `w_${call.reqId}`,
									itemId: entry.item.itemId,
									subject: entry.item.subject,
									condition: params.condition ?? "finishes",
									words: params.words ?? "",
									fromRevision: entry.item.revision,
								},
								now,
							),
						)
						.pipe(Effect.mapError(mapStoreErr));
					if (!created) return yield* missing();
					const settled = (yield* read(viewer, call.nowMs)).watches.find(
						(w) => w.watchId === created.watchId,
					);
					changed(call.nowMs);
					return { watch: publicWatch(settled ?? created), coverage: snapshot.coverage };
				}
				const { watchId, expectedRevision } = params;
				if (watchId === undefined || expectedRevision === undefined)
					return yield* invalid("Name the request to change and its current version.");
				const result = yield* store
					.write((tx, now) =>
						changeWatch(
							tx,
							viewer,
							{
								watchId,
								expectedRevision,
								end: params.action === "end",
								...(params.condition !== undefined ? { condition: params.condition } : {}),
								...(params.words !== undefined ? { words: params.words } : {}),
								...(entry ? { fromRevision: entry.item.revision } : {}),
							},
							now,
						),
					)
					.pipe(Effect.mapError(mapStoreErr));
				if (result === "missing") return yield* missing();
				if (result === "stale")
					return yield* new HostCallError({
						code: "conflict",
						message: "This request was changed on another device.",
					});
				changed(call.nowMs);
				return { watch: publicWatch(result), coverage: snapshot.coverage };
			}),
		),
		"inbox.watches": contracted((call) =>
			Effect.map(read(viewerOf(call), call.nowMs), (snapshot) => ({
				watches: snapshot.watches.map(publicWatch),
			})),
		),
		"inbox.place": contracted((call) =>
			Effect.gen(function* () {
				const { placeId, scope } = call.params as SspParams<"inbox.place">;
				const reads = yield* store
					.read((tx) => readThrough(tx, viewerOf(call)))
					.pipe(Effect.mapError(mapStoreErr));
				const { harnessOf } = yield* read(viewerOf(call), call.nowMs);
				const found = yield* missionHome
					.maintenanceConnection(scope, (db) =>
						db.readQueryOnly((tx) => ({
							name: tx.get<{ name: string }>("SELECT name FROM project_meta WHERE id=?", scope)
								?.name,
							...placed(tx, scope, placeId, call.nowMs),
						})),
					)
					.pipe(
						Effect.mapError(
							(error) => new HostCallError({ code: "unavailable", message: error.message }),
						),
					);
				return {
					draft: yield* heldDraft(viewerOf(call), `place:${placeId}`),
					place:
						found.place && found.name
							? placeView(
									scope,
									found.name,
									found.place,
									found.others,
									(who, name) => memberView(who, harnessOf, name),
									(entry) => freshness(reads, entry, call.nowMs),
								)
							: null,
				};
			}),
		),
		"inbox.receipt": contracted((call) =>
			Effect.gen(function* () {
				const params = call.params as SspParams<"inbox.receipt">;
				const snapshot = yield* read(viewerOf(call), call.nowMs);
				const entry = find(snapshot.entries, params.itemId);
				if (!entry) return unconfirmed;
				const { draft, item } = entry;
				if (item.hostId !== identity.hostId) {
					const theirs = yield* inboxPeers.ask(item.hostId, "inbox.receipt", item.itemId);
					// invariant(mission-control-13): only the computer that holds the request knows whether an answer reached it. A last known copy never says that nothing happened.
					return theirs ?? unconfirmed;
				}
				const declined = item.disposition === "Declined";
				return {
					state:
						item.tab === "needs_you"
							? "none"
							: item.tab === "in_progress"
								? "running"
								: declined
									? "declined"
									: item.disposition === "Did not finish"
										? "failed"
										: "accepted",
					summary: item.disposition ?? item.status,
					answer: draft.settled?.answer ?? null,
					by: draft.settled?.by ?? null,
					at: item.tab === "needs_you" ? null : item.updatedAt,
					threadId: draft.threadId,
				};
			}),
		),
		"inbox.preferences.get": contracted((call) =>
			Effect.gen(function* () {
				const { scope } = call.params as SspParams<"inbox.preferences.get">;
				const state = decodePreferences(
					yield* store.getKv(preferencesKey(viewerOf(call))).pipe(Effect.mapError(mapStoreErr)),
				);
				return viewPreferences(state, scope ?? "all");
			}),
		),
		"inbox.preferences.set": contracted((call) =>
			Effect.gen(function* () {
				const params = call.params as SspParams<"inbox.preferences.set">;
				const key = preferencesKey(viewerOf(call));
				const next = yield* store
					.write((tx, now) => {
						const row = tx.get<{ value_json: string }>(
							"SELECT value_json FROM kv WHERE key=?",
							key,
						);
						const state = decodePreferences(row ? JSON.parse(row.value_json) : undefined);
						const changedState = changePreferences(state, params, call.nowMs);
						if (changedState !== state)
							tx.run(
								"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=revision+1,updated_ms=excluded.updated_ms",
								key,
								canonicalJson(changedState),
								now,
							);
						return changedState;
					})
					.pipe(Effect.mapError(mapStoreErr));
				changed(call.nowMs);
				return viewPreferences(next, params.scope);
			}),
		),
		"inbox.read": contracted((call) =>
			Effect.gen(function* () {
				const { scope, through } = call.params as SspParams<"inbox.read">;
				const viewer = viewerOf(call);
				const reached = yield* store
					.write((tx, now) => advanceRead(tx, viewer, scope ?? "all", through, now))
					.pipe(Effect.mapError(mapStoreErr));
				changed(call.nowMs);
				return { through: reached };
			}),
		),
		"inbox.recap": contracted((call) =>
			Effect.gen(function* () {
				const params = call.params as SspParams<"inbox.recap">;
				const viewer = viewerOf(call);
				const limit = params.limit ?? DEFAULT_LIMIT;
				const { cursor: _cursor, limit: _limit, ...query } = params;
				const binding = canonicalJson([viewer, query]);
				if (params.cursor !== undefined) {
					const { id, offset, page } = yield* recaps.resume(params.cursor, binding, call.nowMs);
					const { rows, nextCursor } = recaps.slice(id, offset, limit);
					return { ...page.head, entries: rows, ...(nextCursor ? { nextCursor } : {}) };
				}
				if (params.zone !== undefined && !validZone(params.zone))
					return yield* invalid(`Unknown time zone ${params.zone}.`);
				const snapshot = yield* read(viewer, call.nowMs);
				const zone =
					params.zone ?? snapshot.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
				const zoneSource =
					params.zone !== undefined ? "request" : snapshot.timezone !== null ? "account" : "host";
				const source = params.scope ?? "all";
				const last = yield* store
					.read((tx) => readThrough(tx, viewer).get(source))
					.pipe(Effect.mapError(mapStoreErr));
				const since = params.since ?? { at: last ?? call.nowMs - 86_400_000 };
				const bounds = recapBounds({ since, until: params.until }, call.nowMs, zone);
				if (bounds === "invalid")
					return yield* invalid("Choose a real date range that starts before it ends.");
				const head = {
					basis: params.since ? "interval" : last === undefined ? "first_use" : "since_last_read",
					sinceMs: bounds.sinceMs,
					untilMs: bounds.untilMs,
					zone,
					zoneSource,
					label: params.since
						? bounds.label
						: `Since ${dayLabel(bounds.sinceMs, zone)} · ${zoneCity(zone)}`,
					coverage: snapshot.coverage,
					developments: byWeight(
						snapshot.developments.filter(
							({ occurredAt, scope }) =>
								(params.scope === undefined || scope === params.scope) &&
								occurredAt >= bounds.sinceMs &&
								occurredAt < bounds.untilMs,
						),
					),
				};
				const entries = recapEntries(
					snapshot,
					params.scope,
					bounds.sinceMs,
					bounds.untilMs,
					params.since === undefined,
				);
				const id = recaps.open(binding, call.nowMs, entries, head);
				const { rows, nextCursor } = recaps.slice(id, 0, limit);
				return { ...head, entries: rows, ...(nextCursor ? { nextCursor } : {}) };
			}),
		),
	};
};
