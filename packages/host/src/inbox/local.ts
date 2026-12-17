import { readAccountProjects, readHomeInbox } from "@hudson/project/inbox";
import { AccountId, ProjectId } from "@hudson/protocol/ids";
import type { InboxCoverage } from "@hudson/protocol/ssp/inbox";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { asRecord, mapStoreErr } from "../call-support.ts";
import type { HostIdentityRecord } from "../identity.ts";
import type { GuestReview } from "../shared/guest.ts";
import type { HostMissions } from "../ssp/context.ts";
import { type HostStoreWorkerService, kvPrefixBounds } from "../store.ts";
import { type DraftDevelopment, homeDevelopments } from "./leading.ts";
import {
	type DraftItem,
	type DraftUpdate,
	decisionItems,
	type HomeFacts,
	interactionItems,
	missionItems,
	type ThreadFacts,
	threadItems,
	workItems,
} from "./projection.ts";
import { sharedAskItems, sharedReturnItems } from "./shared-items.ts";
import { homeUpdates } from "./updates.ts";

type Source = InboxCoverage["sources"][number];

interface InboxDirectory {
	readonly timezone: string | null;
	readonly projects: readonly {
		readonly projectId: string;
		readonly name: string;
		readonly hostId: string;
	}[];
}

export interface HostInbox {
	readonly accountId: string | null;
	readonly directory: InboxDirectory | null;
	readonly sources: readonly Source[];
	readonly drafts: readonly DraftItem[];
	readonly updates: readonly DraftUpdate[];
	readonly developments: readonly DraftDevelopment[];
	readonly owned: readonly string[];
	readonly threads: readonly string[];
	readonly scopes: readonly string[];
	readonly harnessOf: (threadId: string) => string | undefined;
}

interface ThreadRow {
	readonly thread_id: string;
	readonly project_id: string | null;
	readonly kind: string;
	readonly role: string;
	readonly harness: string;
	readonly title: string;
	readonly lifecycle: string;
	readonly created_ms: number;
	readonly updated_ms: number;
	readonly summary_json: string;
	readonly interactions_json: string | null;
}

const HIDDEN = new Set(["archived", "deleted", "erasing"]);

const parsedRecord = (json: string | null): Record<string, unknown> => {
	try {
		return asRecord(JSON.parse(json ?? "{}"));
	} catch {
		return {};
	}
};

const threadFacts = (row: ThreadRow): ThreadFacts => ({
	threadId: row.thread_id,
	projectId: row.project_id,
	kind: row.kind,
	role: row.role,
	harness: row.harness,
	title: row.title,
	lifecycle: row.lifecycle,
	createdAt: row.created_ms,
	updatedAt: row.updated_ms,
	summary: parsedRecord(row.summary_json),
	interactions: HIDDEN.has(row.lifecycle)
		? []
		: Object.values(parsedRecord(row.interactions_json)).map(asRecord),
});

const hostAccount = (store: HostStoreWorkerService) =>
	store.getKv("host:account").pipe(
		Effect.mapError(mapStoreErr),
		Effect.map(asRecord),
		Effect.map(({ accountId }) => (Schema.is(AccountId)(accountId) ? accountId : null)),
	);

const LocalHomes = Schema.Struct({
	projectId: Schema.String,
	homeHostId: Schema.String,
});
const localHome = Schema.decodeUnknownOption(LocalHomes);

export const accountOf = (store: HostStoreWorkerService) =>
	Effect.gen(function* () {
		const own = yield* hostAccount(store);
		if (own !== null) return own;
		const rows = yield* store
			.read((tx) =>
				tx.all<{ value_json: string }>(
					"SELECT value_json FROM kv WHERE key >= ? AND key < ?",
					...kvPrefixBounds("mission_network:"),
				),
			)
			.pipe(Effect.mapError(mapStoreErr));
		const homes = rows.flatMap((row) => Option.toArray(localHome(JSON.parse(row.value_json))));
		return homes.map((home) => home.projectId).find(Schema.is(AccountId)) ?? null;
	});

export const makeHostInbox = (deps: {
	readonly identity: HostIdentityRecord;
	readonly store: HostStoreWorkerService;
	readonly missionHome: HostMissions["home"];
}) => {
	const { identity, missionHome, store } = deps;
	const hostId = identity.hostId;

	return (viewer: string, now: number) =>
		Effect.gen(function* () {
			const own = yield* hostAccount(store);
			const host = yield* store
				.read((tx) => ({
					routes: tx
						.all<{ value_json: string }>(
							"SELECT value_json FROM kv WHERE key >= ? AND key < ?",
							...kvPrefixBounds("mission_network:"),
						)
						.flatMap((row) => Option.toArray(localHome(JSON.parse(row.value_json)))),
					projects: parsedRecord(
						tx.get<{ value_json: string }>("SELECT value_json FROM kv WHERE key='host:projects'")
							?.value_json ?? null,
					),
					threads: tx
						.all<ThreadRow>(
							"SELECT t.thread_id,t.project_id,t.kind,t.role,t.harness,t.title,t.lifecycle,t.created_ms,t.updated_ms,t.summary_json,k.value_json AS interactions_json FROM threads t LEFT JOIN kv k ON k.key='interactions:'||t.thread_id WHERE t.lifecycle NOT IN ('deleted','erasing') AND t.placement_state<>'moved' AND (k.value_json IS NOT NULL OR t.updated_ms>?)",
							now - 30 * 86_400_000,
						)
						.map(threadFacts),
					invited: tx
						.all<{ value_json: string }>(
							"SELECT value_json FROM kv WHERE key >= ? AND key < ?",
							...kvPrefixBounds("shared_guest:"),
						)
						.map((row) => JSON.parse(row.value_json) as GuestReview),
					assigned: tx.all<{ thread_id: string }>(
						"SELECT DISTINCT thread_id FROM host_mission_assignments UNION SELECT substr(key,9) FROM kv WHERE key >= 'sitting:' AND key < 'sitting;'",
					),
				}))
				.pipe(Effect.mapError(mapStoreErr));
			const sources: Source[] = [];
			const homes: HomeFacts[] = [];
			const note = (sourceId: string, label: string, detail?: string) =>
				sources.push({
					sourceId,
					label,
					state: detail === undefined ? "current" : "unavailable",
					asOf: detail === undefined ? now : null,
					...(detail === undefined ? {} : { detail }),
				});
			const noteFeeds = ({ feeds, name }: HomeFacts["facts"]) =>
				sources.push(
					...feeds.map(
						({ asOf, detail, label, sourceId }): Source => ({
							sourceId,
							label: `${label} for ${name}`,
							state: "unavailable",
							asOf,
							detail,
						}),
					),
				);
			const accountId =
				own ?? host.routes.map((route) => route.projectId).find(Schema.is(AccountId)) ?? null;
			const homeOf = new Map(host.routes.map((route) => [route.projectId, route.homeHostId]));
			let directory: InboxDirectory | null = null;
			if (accountId !== null && (homeOf.get(accountId) ?? hostId) === hostId) {
				const account = yield* missionHome
					.maintenanceConnection(accountId, (db) =>
						db.readQueryOnly((tx) => ({
							...readAccountProjects(tx),
							facts: readHomeInbox(tx, accountId, viewer, now),
						})),
					)
					.pipe(Effect.option, Effect.map(Option.getOrUndefined));
				if (account) {
					note(accountId, "Chief");
					noteFeeds(account.facts);
					homes.push({ scope: accountId, projectId: null, facts: account.facts });
					directory = {
						timezone: account.timezone,
						projects: account.projects.flatMap((project) =>
							project.status === "deleted"
								? []
								: [
										{
											projectId: project.project_id,
											name: project.name,
											hostId: project.home_host_id,
										},
									],
						),
					};
				} else note(accountId, "Chief and your projects", "The account could not be read.");
			}
			const listed = new Map(
				(directory?.projects ?? []).flatMap((project) =>
					project.hostId === hostId ? [[project.projectId, project.name] as const] : [],
				),
			);
			if (directory === null && accountId !== null)
				for (const { homeHostId, projectId } of host.routes)
					if (homeHostId === hostId && Schema.is(ProjectId)(projectId))
						listed.set(projectId, projectId);
			for (const [projectId, name] of listed) {
				const facts = yield* missionHome
					.maintenanceConnection(projectId, (db) =>
						db.readQueryOnly((tx) => readHomeInbox(tx, projectId, viewer, now)),
					)
					.pipe(Effect.option, Effect.map(Option.getOrUndefined));
				if (facts) {
					note(projectId, facts.name);
					noteFeeds(facts);
					homes.push({ scope: projectId, projectId, facts });
				} else if (directory !== null) note(projectId, name, "This project could not be read.");
			}
			const names = new Map<string, string>([
				...(directory?.projects ?? []).map((p) => [p.projectId, p.name] as const),
				...homes.flatMap((h) =>
					h.projectId === null ? [] : [[h.projectId, h.facts.name] as const],
				),
			]);
			const nameOf = (projectId: string | null) => {
				if (projectId === null) return null;
				const local = asRecord(host.projects[projectId]).name;
				return names.get(projectId) ?? (typeof local === "string" ? local : null);
			};
			const owned = new Set([
				...host.assigned.map((row) => row.thread_id),
				...homes.flatMap((h) => [
					...h.facts.missions.flatMap((m) => [m.threadId, ...m.workerThreads]),
					...h.facts.work.flatMap((w) => (w.threadId ? [w.threadId] : [])),
				]),
			]);
			const harness = new Map(host.threads.map((t) => [t.threadId, t.harness]));
			const harnessOf = (threadId: string) => harness.get(threadId);
			return {
				accountId,
				directory,
				sources,
				drafts: [
					...host.threads.flatMap((thread) => [
						...interactionItems(thread, hostId, nameOf(thread.projectId), now),
						...threadItems(thread, hostId, nameOf(thread.projectId), owned, now),
					]),
					...homes.flatMap((h) => [
						...decisionItems(h, hostId, now),
						...missionItems(h, hostId),
						...workItems(h, hostId, harnessOf),
						...sharedReturnItems(h, hostId),
					]),
					...sharedAskItems(host.invited, hostId, now),
				],
				updates: homes.flatMap(homeUpdates),
				developments: homes.flatMap(homeDevelopments),
				owned: [...owned],
				threads: host.threads.map((t) => t.threadId),
				scopes: homes.map((h) => h.scope),
				harnessOf,
			} satisfies HostInbox;
		});
};
