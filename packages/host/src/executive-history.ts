import { existsSync } from "node:fs";
import { join } from "node:path";
import { admitPrincipal } from "@hudson/project/executive-grants";
import type { ProjectGrantClaims } from "@hudson/project/home";
import {
	assertDreamReadContext,
	hasForgottenSpan,
	type MemoryOriginProof,
	recordDreamReads,
} from "@hudson/project/memory-commands";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { OwnerSubmissionRef, SourceSpan } from "@hudson/protocol/executive";
import type { LogPlacement } from "@hudson/protocol/frontstage";
import { EntryId, NonNegativeInt, PositiveInt, ThreadId } from "@hudson/protocol/ids";
import {
	escapeExternalXml,
	frameExternalTeamContext,
	neutralizeLocalMentions,
} from "@hudson/protocol/team-sharing";
import type { HistoryReply, HistoryScope } from "@hudson/store/history";
import { makeIsolatedReaderService } from "@hudson/store/reader-child";
import type { SqliteConnection, SqliteReadSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "./errors.ts";
import type { HostStoreWorkerService } from "./store.ts";

const deny = () =>
	new HostCallError({ code: "forbidden", message: "The current grant cannot access this source." });
const SourceQuery = Schema.Struct({
	beforeEntryId: Schema.optionalKey(EntryId),
	sinceMs: Schema.optionalKey(NonNegativeInt),
	untilMs: Schema.optionalKey(NonNegativeInt),
	roomRequest: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(256))),
	threadId: ThreadId,
	entryId: Schema.optionalKey(EntryId),
	start: Schema.optionalKey(NonNegativeInt),
	end: Schema.optionalKey(PositiveInt),
	query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
	limit: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(12))),
});
const forgetGlob = (scope: string, thread: string) =>
	`executive_forget:${sha256Hex(canonicalJson([scope, thread]))}:`;
const storeRead = <A>(store: HostStoreWorkerService, f: (tx: SqliteReadSyncTx) => A) =>
	store.read(f).pipe(Effect.mapError(deny));
export function verifyHome(tx: SqliteReadSyncTx, grant: ProjectGrantClaims, op: string) {
	const live = tx.get(
		grant.projectId.startsWith("acct_")
			? "SELECT 1 FROM account_meta WHERE account_id=? AND chief_host_id=? AND home_epoch=? AND status='active'"
			: "SELECT 1 FROM project_meta WHERE id=? AND home_host_id=? AND home_epoch=? AND status NOT IN ('migrating','moved','released','deleted')",
		grant.projectId,
		grant.hostId,
		grant.homeEpoch,
	);
	if (!live || !grant.allowedOps.includes(op)) throw deny();
	if (grant.seat !== "owner") admitPrincipal(tx, grant, op);
}

export type SourceTransport = (
	scope: typeof HistoryScope.Type,
	homeEpoch: number,
) => Effect.Effect<typeof HistoryReply.Type, HostCallError>;
export const ForgetBatch = Schema.Array(
	Schema.Struct({ threadId: ThreadId, entryId: EntryId, start: NonNegativeInt, end: PositiveInt }),
).check(Schema.isMinLength(1), Schema.isMaxLength(32));
export function receiveForgetBatch(
	store: HostStoreWorkerService,
	scope: string,
	rows: typeof ForgetBatch.Type,
) {
	return store
		.write((tx, now) => {
			for (const row of rows) {
				if (row.end <= row.start) throw deny();
				tx.run(
					"INSERT OR IGNORE INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?)",
					forgetGlob(scope, row.threadId) +
						sha256Hex(canonicalJson([row.entryId, row.start, row.end])),
					canonicalJson({ entryId: row.entryId, start: row.start, end: row.end }),
					now,
				);
			}
			return { digest: sha256Hex(canonicalJson(rows)) };
		})
		.pipe(Effect.mapError(deny));
}
export function readPlacedSource(store: HostStoreWorkerService, scope: typeof HistoryScope.Type) {
	return Effect.gen(function* () {
		const placed = yield* storeRead(store, (tx) => ({
			known: tx
				.all<{ value_json: string }>(
					"SELECT value_json FROM kv WHERE key GLOB ? ORDER BY key",
					`${forgetGlob(scope.scope, scope.threadId)}*`,
				)
				.map((r) =>
					Schema.decodeUnknownSync(
						Schema.Struct({ entryId: EntryId, start: NonNegativeInt, end: PositiveInt }),
					)(JSON.parse(r.value_json)),
				),
			loc: tx.get<{ directory_path: string }>(
				"SELECT directory_path FROM threads WHERE thread_id=? AND host_id=? AND placement_epoch=? AND COALESCE(project_id,account_id)=? AND placement_state='here' AND lifecycle IN ('active','live','parked','archived')",
				scope.threadId,
				scope.hostId,
				scope.epoch,
				scope.scope,
			),
		}));
		if (!placed.loc) return yield* deny();
		const res = yield* makeIsolatedReaderService()
			.run({
				operation: "scoped_history",
				databasePath: join(placed.loc.directory_path, "thread.sqlite"),
				scope: { ...scope, tombstones: [...scope.tombstones, ...placed.known] },
				timeoutMs: 5000,
			})
			.pipe(Effect.mapError(deny));
		if (res.operation !== "scoped_history") return yield* deny();
		return res.result;
	});
}
function readPlacedSourceBatch(
	store: HostStoreWorkerService,
	scopes: readonly (typeof HistoryScope.Type)[],
) {
	return Effect.gen(function* () {
		const primary = scopes[0];
		if (!primary) return [] as (typeof HistoryReply.Type)[];
		const placed = yield* storeRead(store, (tx) => ({
			known: tx
				.all<{ value_json: string }>(
					"SELECT value_json FROM kv WHERE key GLOB ? ORDER BY key",
					`${forgetGlob(primary.scope, primary.threadId)}*`,
				)
				.map((r) =>
					Schema.decodeUnknownSync(
						Schema.Struct({ entryId: EntryId, start: NonNegativeInt, end: PositiveInt }),
					)(JSON.parse(r.value_json)),
				),
			loc: tx.get<{ directory_path: string }>(
				"SELECT directory_path FROM threads WHERE thread_id=? AND host_id=? AND placement_epoch=? AND COALESCE(project_id,account_id)=? AND placement_state='here' AND lifecycle IN ('active','live','parked','archived')",
				primary.threadId,
				primary.hostId,
				primary.epoch,
				primary.scope,
			),
		}));
		if (!placed.loc) return yield* deny();
		const res = yield* makeIsolatedReaderService()
			.run({
				operation: "scoped_history_batch",
				databasePath: join(placed.loc.directory_path, "thread.sqlite"),
				scopes: scopes.map((scope) => ({
					...scope,
					tombstones: [...scope.tombstones, ...placed.known],
				})),
				timeoutMs: 5000,
			})
			.pipe(Effect.mapError(deny));
		if (res.operation !== "scoped_history_batch") return yield* deny();
		return res.result;
	});
}
const EventQuery = Schema.Struct({
	events: Schema.Literal(true),
	threadId: ThreadId,
	query: Schema.String.check(Schema.isMaxLength(256)),
	sinceMs: Schema.optionalKey(NonNegativeInt),
	untilMs: Schema.optionalKey(NonNegativeInt),
	beforeEntryId: Schema.optionalKey(PositiveInt),
	limit: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(12))),
});

export function decodeEventQuery(input: unknown) {
	return Schema.decodeUnknownEffect(EventQuery)(input, { onExcessProperty: "error" }).pipe(
		Effect.mapError(
			() => new HostCallError({ code: "invalid", message: "Invalid event history query." }),
		),
		Effect.flatMap((args) =>
			args.sinceMs !== undefined && args.untilMs !== undefined && args.sinceMs >= args.untilMs
				? Effect.fail(
						new HostCallError({ code: "invalid", message: "sinceMs must precede untilMs." }),
					)
				: Effect.succeed(args),
		),
	);
}

export function scopedEventHistory(
	tx: SqliteReadSyncTx,
	grant: ProjectGrantClaims,
	args: typeof EventQuery.Type,
) {
	const account = grant.projectId.startsWith("acct_");
	if (
		grant.seat !== (account ? "chief" : "manager") ||
		grant.threadId !== args.threadId ||
		grant.generation === undefined
	)
		throw deny();
	const rows = tx.all<{
		eventId: string;
		groupId: string;
		receivedMs: number;
		sequence: number;
		snippet: string;
	}>(
		`SELECT e.event_id AS eventId,e.group_id AS groupId,e.received_at AS receivedMs,e.seq AS sequence,e.subject AS snippet
		FROM ingested_events e JOIN executive_offer_routes r ON e.event_id=r.event_id
		WHERE e.target_id=? AND r.thread=? AND r.generation=?
		AND e.received_at>=? AND e.received_at<? AND e.seq<?
		AND instr(lower(e.subject),lower(?))>0
		AND NOT EXISTS (SELECT 1 FROM signal_occurrences s WHERE s.id=e.event_id)
		ORDER BY e.seq DESC LIMIT ?`,
		account ? "account" : grant.projectId,
		grant.threadId,
		grant.generation,
		args.sinceMs ?? 0,
		args.untilMs ?? Number.MAX_SAFE_INTEGER,
		args.beforeEntryId ?? Number.MAX_SAFE_INTEGER,
		args.query,
		args.limit ?? 8,
	);
	return rows.map((row) => ({
		...row,
		snippet: row.snippet.slice(0, 512).replace(/[\ud800-\udbff]$/u, ""),
	}));
}

const isExternalTeamAudience = (audience: readonly string[]): boolean =>
	audience.some(
		(entry) =>
			entry === "external_team" || entry.startsWith("team_peer:") || entry.startsWith("peer:"),
	);

function frameBoundedExternalSnippet(hit: (typeof HistoryReply.Type)[number]): string {
	const peer =
		hit.audience.find((entry) => entry.startsWith("team_peer:") || entry.startsWith("peer:")) ??
		"external_team";
	const share = hit.span.sourceHome;
	const wrapped = frameExternalTeamContext({
		kind: "history_hit",
		peer,
		share,
		body: hit.snippet,
	});
	if (wrapped.length <= 512) return wrapped;
	const openTagEnd = wrapped.indexOf("\n");
	const closeTag = "\n</external-team-context>";
	if (openTagEnd < 0) return escapeExternalXml(neutralizeLocalMentions(hit.snippet)).slice(0, 512);
	const header = wrapped.slice(0, openTagEnd + 1);
	const bodyBudget = Math.max(0, 512 - header.length - closeTag.length);
	const trimmedBody = wrapped
		.slice(openTagEnd + 1, wrapped.length - closeTag.length)
		.slice(0, bodyBudget)
		.replace(/[\ud800-\udbff]$/u, "")
		.replace(/&(?:[a-z]+|#\d+)?$/u, "");
	return `${header}${trimmedBody}${closeTag}`;
}

export function scopedSourceQuery(
	store: HostStoreWorkerService,
	db: SqliteConnection,
	grant: ProjectGrantClaims,
	op: string,
	input: unknown,
	remote: SourceTransport,
	authorize: (tx: SqliteReadSyncTx) => void = (tx) => verifyHome(tx, grant, op),
) {
	return Effect.gen(function* () {
		if (typeof input === "object" && input !== null && "events" in input && input.events !== false)
			return yield* deny();
		const args = yield* Schema.decodeUnknownEffect(SourceQuery)(input).pipe(
			Effect.mapError(
				(error) =>
					new HostCallError({
						code: "invalid",
						message: `${op} needs a literal thread id such as thr_…, a query of at most 256 characters and a limit of at most 12: ${error.message.slice(0, 300)}`,
					}),
			),
		);
		if (args.sinceMs !== undefined && args.untilMs !== undefined && args.sinceMs >= args.untilMs)
			return yield* new HostCallError({
				code: "invalid",
				message: "sinceMs must precede untilMs.",
			});
		const binding = yield* db
			.readQueryOnly((tx) => {
				authorize(tx);
				assertDreamReadContext(tx, grant);
				return {
					placement: tx.get<{ host_id: string; epoch: number }>(
						"SELECT host_id,epoch FROM mission_placements WHERE thread_id=?",
						args.threadId,
					),
					specialist: tx.get<{ audience: string }>(
						"SELECT m.audience FROM barrier_members bm JOIN barriers b ON b.id=bm.barrier_id JOIN missions m ON m.id=b.mission_id AND m.generation=b.generation WHERE bm.child_thread_id=? AND json_extract(bm.contract_json,'$.role')='staff' AND json_type(bm.contract_json,'$.standingSeat') IS NULL AND (SELECT count(*) FROM barrier_members WHERE child_thread_id=bm.child_thread_id)=1",
						args.threadId,
					),
					tombstones: tx.all<{ entryId: typeof EntryId.Type; start: number; end: number }>(
						"SELECT entry_id AS entryId,start_byte AS start,end_byte AS end FROM mem_source_tombstones WHERE source_home=? AND thread_id=?",
						grant.projectId,
						args.threadId,
					),
				};
			})
			.pipe(Effect.mapError(deny));
		const placement =
			binding.placement ??
			(yield* storeRead(store, (tx) =>
				tx.get<{ host_id: string; epoch: number }>(
					"SELECT host_id,placement_epoch AS epoch FROM threads WHERE thread_id=? AND COALESCE(project_id,account_id)=? AND placement_state='here'",
					args.threadId,
					grant.projectId,
				),
			));
		if (!placement) return [];
		const scope = {
			...args,
			query: args.query ?? "",
			limit: args.limit ?? 8,
			scope: grant.projectId,
			hostId: placement.host_id,
			epoch: placement.epoch,
			recipients: grant.audience,
			...(binding.specialist
				? { specialistAudience: [args.threadId, ...JSON.parse(binding.specialist.audience)] }
				: {}),
			owner: grant.seat === "owner",
			chief: grant.seat === "chief" && grant.projectId.startsWith("acct_"),
			tombstones: binding.tombstones,
		};
		const hits = yield* placement.host_id === grant.hostId
			? readPlacedSource(store, scope)
			: remote(scope, grant.homeEpoch);
		const filterVisible = (tx: SqliteReadSyncTx) => {
			authorize(tx);
			assertDreamReadContext(tx, grant);
			return hits
				.filter(
					(hit) =>
						hit.span.sourceHome === grant.projectId &&
						hit.span.threadId === args.threadId &&
						(args.sinceMs === undefined ||
							(hit.writtenMs !== undefined && hit.writtenMs >= args.sinceMs)) &&
						(args.untilMs === undefined ||
							(hit.writtenMs !== undefined && hit.writtenMs < args.untilMs)) &&
						!hasForgottenSpan(tx, hit.span),
				)
				.map((hit) =>
					isExternalTeamAudience(hit.audience)
						? { ...hit, snippet: frameBoundedExternalSnippet(hit) }
						: hit,
				);
		};
		if (grant.seat !== "dream" || hits.length === 0)
			return yield* db.readQueryOnly(filterVisible).pipe(Effect.mapError(deny));
		return yield* db
			.writeImmediate((tx) => {
				const visible = filterVisible(tx);
				recordDreamReads(tx, grant, visible);
				return visible;
			})
			.pipe(Effect.mapError(deny));
	});
}
export function attestMemoryChange(
	store: HostStoreWorkerService,
	db: SqliteConnection,
	grant: ProjectGrantClaims,
	args: Record<string, unknown>,
	remote: SourceTransport,
) {
	return Effect.gen(function* () {
		if (
			grant.seat === "owner" &&
			[
				"age",
				"undo",
				"working_notes",
				"revoke_scope",
				"promote",
				"revert",
				"supersede",
				"waiting_proposals",
			].includes(String(args.action))
		)
			return grant;
		const spans = yield* Schema.decodeUnknownEffect(
			Schema.Array(SourceSpan).check(Schema.isMaxLength(16)),
		)(args.source_spans).pipe(Effect.mapError(deny));
		const needsRef =
			args.action === "forget" || (args.action === "edit" && Boolean(args.owner_submission_ref));
		const ref = needsRef
			? yield* Schema.decodeUnknownEffect(OwnerSubmissionRef)(args.owner_submission_ref).pipe(
					Effect.mapError(deny),
				)
			: undefined;
		if (needsRef && grant.seat !== "owner") return yield* deny();
		const rawQueries: unknown[] = ref ? [...spans, ref] : [...spans];
		if (rawQueries.length === 0) return { ...grant, memoryOrigins: [] as MemoryOriginProof[] };
		const decodedQueries = yield* Effect.forEach(rawQueries, (item) =>
			Schema.decodeUnknownEffect(SourceQuery)(item).pipe(Effect.mapError(deny)),
		);
		const uniqueThreads = [...new Set(decodedQueries.map((q) => q.threadId))];
		const bindings = yield* db
			.readQueryOnly((tx) => {
				verifyHome(tx, grant, "memory_write");
				assertDreamReadContext(tx, grant);
				const map = new Map<
					string,
					{
						placement: { host_id: string; epoch: number } | undefined;
						specialist: { audience: string } | undefined;
						tombstones: { entryId: typeof EntryId.Type; start: number; end: number }[];
					}
				>();
				for (const threadId of uniqueThreads) {
					map.set(threadId, {
						placement: tx.get<{ host_id: string; epoch: number }>(
							"SELECT host_id,epoch FROM mission_placements WHERE thread_id=?",
							threadId,
						),
						specialist: tx.get<{ audience: string }>(
							"SELECT m.audience FROM barrier_members bm JOIN barriers b ON b.id=bm.barrier_id JOIN missions m ON m.id=b.mission_id AND m.generation=b.generation WHERE bm.child_thread_id=? AND json_extract(bm.contract_json,'$.role')='staff' AND json_type(bm.contract_json,'$.standingSeat') IS NULL AND (SELECT count(*) FROM barrier_members WHERE child_thread_id=bm.child_thread_id)=1",
							threadId,
						),
						tombstones: tx.all<{ entryId: typeof EntryId.Type; start: number; end: number }>(
							"SELECT entry_id AS entryId,start_byte AS start,end_byte AS end FROM mem_source_tombstones WHERE source_home=? AND thread_id=?",
							grant.projectId,
							threadId,
						),
					});
				}
				return map;
			})
			.pipe(Effect.mapError(deny));
		const placements = new Map<string, { host_id: string; epoch: number }>();
		for (const threadId of uniqueThreads) {
			const binding = bindings.get(threadId);
			if (!binding) return yield* deny();
			const placement =
				binding.placement ??
				(yield* storeRead(store, (tx) =>
					tx.get<{ host_id: string; epoch: number }>(
						"SELECT host_id,placement_epoch AS epoch FROM threads WHERE thread_id=? AND COALESCE(project_id,account_id)=? AND placement_state='here'",
						threadId,
						grant.projectId,
					),
				));
			if (!placement) return yield* deny();
			placements.set(threadId, placement);
		}
		const groups = new Map<string, number[]>();
		for (const [i, query] of decodedQueries.entries()) {
			const threadId = query.threadId;
			const list = groups.get(threadId) ?? [];
			list.push(i);
			groups.set(threadId, list);
		}
		const rawHits: (typeof HistoryReply.Type)[] = Array.from({ length: decodedQueries.length });
		for (const [threadId, indices] of groups) {
			const binding = bindings.get(threadId);
			const placement = placements.get(threadId);
			if (!binding || !placement) return yield* deny();
			const scopes: (typeof HistoryScope.Type)[] = [];
			for (const idx of indices) {
				const q = decodedQueries[idx];
				if (!q) return yield* deny();
				scopes.push({
					...q,
					query: q.query ?? "",
					limit: q.limit ?? 8,
					scope: grant.projectId,
					hostId: placement.host_id,
					epoch: placement.epoch,
					recipients: grant.audience,
					...(binding.specialist
						? { specialistAudience: [q.threadId, ...JSON.parse(binding.specialist.audience)] }
						: {}),
					owner: grant.seat === "owner",
					chief: grant.seat === "chief" && grant.projectId.startsWith("acct_"),
					tombstones: binding.tombstones,
				});
			}
			if (placement.host_id === grant.hostId) {
				if (scopes.length === 1) {
					const firstIndex = indices[0];
					const firstScope = scopes[0];
					if (firstIndex === undefined || !firstScope) return yield* deny();
					rawHits[firstIndex] = yield* readPlacedSource(store, firstScope);
				} else {
					const batchHits = yield* readPlacedSourceBatch(store, scopes);
					for (const [j, idx] of indices.entries()) {
						rawHits[idx] = batchHits[j] ?? [];
					}
				}
			} else {
				for (const [j, idx] of indices.entries()) {
					const scope = scopes[j];
					if (!scope) return yield* deny();
					rawHits[idx] = yield* remote(scope, grant.homeEpoch);
				}
			}
		}
		const hasAnyHits = rawHits.some((hits) => hits.length > 0);
		const filterAll = (tx: SqliteReadSyncTx) => {
			verifyHome(tx, grant, "memory_write");
			assertDreamReadContext(tx, grant);
			return rawHits.map((hits, idx) => {
				const q = decodedQueries[idx];
				if (!q) throw deny();
				return hits.filter(
					(hit) =>
						hit.span.sourceHome === grant.projectId &&
						hit.span.threadId === q.threadId &&
						!hasForgottenSpan(tx, hit.span),
				);
			});
		};
		const visibleByQuery =
			grant.seat !== "dream" || !hasAnyHits
				? yield* db.readQueryOnly(filterAll).pipe(Effect.mapError(deny))
				: yield* db
						.writeImmediate((tx) => {
							const visible = filterAll(tx);
							recordDreamReads(tx, grant, visible.flat());
							return visible;
						})
						.pipe(Effect.mapError(deny));
		const memoryOrigins: MemoryOriginProof[] = [];
		for (const [i, span] of spans.entries()) {
			const [hit] = visibleByQuery[i] ?? [];
			if (
				!hit ||
				(grant.investigation && Buffer.byteLength(hit.snippet) !== span.end - span.start) ||
				canonicalJson(hit.span) !== canonicalJson(span)
			)
				return yield* deny();
			memoryOrigins.push({
				span: hit.span,
				...(grant.seat === "dream" && grant.investigation ? { excerpt: hit.snippet } : {}),
				audience: hit.audience,
				...(hit.writtenMs !== undefined && hit.objective
					? { ownerDecision: { ...hit.objective, writtenMs: hit.writtenMs } }
					: {}),
			});
		}
		if (!ref) return { ...grant, memoryOrigins };
		const [refHit] = visibleByQuery[spans.length] ?? [];
		if (
			!refHit?.objective ||
			!refHit.submission ||
			canonicalJson(ref) !== canonicalJson(refHit.submission)
		)
			return yield* deny();
		return {
			...grant,
			memoryOrigins,
			ownerObjective: { ...refHit.objective, submission: refHit.submission },
		};
	});
}
export function readPlacedLog(store: HostStoreWorkerService, p: LogPlacement) {
	return Effect.gen(function* () {
		const loc = yield* storeRead(store, (tx) =>
			tx.get<{ directory_path: string; last_entry_id: number; writer_epoch: number }>(
				"SELECT directory_path,last_entry_id,writer_epoch FROM threads WHERE thread_id=? AND coalesce(project_id,account_id)=? AND host_id=? AND placement_epoch=? AND placement_state='here' AND lifecycle IN ('active','live','parked','archived') AND NOT EXISTS(SELECT 1 FROM kv WHERE key GLOB ?)",
				p.thread,
				p.scope,
				p.host,
				p.epoch,
				`${forgetGlob(p.scope, p.thread)}*`,
			),
		);
		if (!loc) return yield* deny();
		const databasePath = join(loc.directory_path, "thread.sqlite");
		if (!loc.last_entry_id && loc.writer_epoch === 0 && !existsSync(databasePath))
			return { title: "Activity log", text: "", next: null };
		const res = yield* makeIsolatedReaderService()
			.run({ operation: "owner_log", placement: p, databasePath, timeoutMs: 5000 })
			.pipe(Effect.mapError(deny));
		if (res.operation !== "owner_log") return yield* deny();
		return res.result;
	});
}
