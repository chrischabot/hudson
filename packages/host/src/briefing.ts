import type { SqliteConnection, SqliteReadSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HostCallError } from "./errors.ts";
import type { HostStoreWorkerService } from "./store.ts";

const DAY_MS = 86_400_000;
const MORNING_BRIEFING_HOUR = 8;
const LIMIT = 12;

interface PendingDecision {
	readonly title: string;
	readonly recommendation?: string;
}

interface BriefingSections {
	readonly projectUpdates: readonly { readonly projectName: string; readonly summary: string }[];
	readonly pendingDecisions: readonly PendingDecision[];
	readonly calendarHighlights: readonly string[];
	readonly mailTriageHighlights: readonly string[];
	readonly errandResults: readonly string[];
	readonly safeDreamNotes: readonly string[];
}

export function localParts(nowMs: number, timeZone: string) {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-CA", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			hourCycle: "h23",
		})
			.formatToParts(nowMs)
			.map((part) => [part.type, part.value]),
	);
	return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

function localClock(nowMs: number, timeZone: string) {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-CA", {
			timeZone,
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: "h23",
		})
			.formatToParts(nowMs)
			.map((part) => [part.type, Number(part.value)]),
	);
	const dayStart =
		nowMs - (((parts.hour ?? 0) * 60 + (parts.minute ?? 0)) * 60 + (parts.second ?? 0)) * 1000;
	return { dayStart: dayStart - (dayStart % 1000), dayEnd: dayStart - (dayStart % 1000) + DAY_MS };
}

const clockTime = (ms: number, timeZone: string) =>
	new Intl.DateTimeFormat("en-GB", {
		timeZone,
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).format(ms);

function ownerDecisions(tx: SqliteReadSyncTx, label?: string): PendingDecision[] {
	return tx
		.all<{ readonly question: string; readonly recommendation: string | null }>(
			"SELECT question, recommendation FROM decisions WHERE authority='owner' AND state='open' ORDER BY created_at, id LIMIT ?",
			LIMIT,
		)
		.map((d) => ({
			title: label ? `${label}: ${d.question}` : d.question,
			...(d.recommendation ? { recommendation: d.recommendation } : {}),
		}));
}

function accountSections(tx: SqliteReadSyncTx, since: number, nowMs: number, timeZone: string) {
	const { dayStart, dayEnd } = localClock(nowMs, timeZone);
	const calendarHighlights = tx
		.all<{
			readonly start_ms: number;
			readonly end_ms: number;
			readonly kind: string;
			readonly titles_json: string;
		}>(
			"SELECT start_ms, end_ms, kind, titles_json FROM calendar_windows WHERE end_ms > ? AND start_ms < ? ORDER BY start_ms LIMIT ?",
			dayStart,
			dayEnd,
			LIMIT,
		)
		.map((w) => {
			const titles = (JSON.parse(w.titles_json) as unknown[]).filter(
				(t): t is string => typeof t === "string" && t.length > 0,
			);
			return `${clockTime(w.start_ms, timeZone)}–${clockTime(w.end_ms, timeZone)} ${titles.join(", ") || w.kind}${w.kind === "busy" ? "" : ` (${w.kind})`}`;
		});
	const mailTriageHighlights = tx
		.all<{ readonly subject: string }>(
			"SELECT i.subject FROM ingested_events i JOIN event_sources s ON s.source_id = i.source_id WHERE s.provider = 'email' AND i.received_at > ? AND i.received_at <= ? ORDER BY i.severity DESC, i.seq LIMIT ?",
			since,
			nowMs,
			LIMIT,
		)
		.map((m) => m.subject);
	const safeDreamNotes = tx
		.all<{ readonly subject: string }>(
			`SELECT e.subject FROM mem_undo_delta d JOIN mem_entry e ON e.id = d.entry_id
			 WHERE d.op = 'dream_retire' AND d.forgotten = 0 AND d.created_at > ? AND d.created_at <= ?
			   AND e.privacy = 'normal' AND EXISTS(SELECT 1 FROM json_each(e.audience) a WHERE a.value IN ('*', 'owner'))
			 ORDER BY d.created_at, d.entry_id LIMIT ?`,
			since,
			nowMs,
			LIMIT,
		)
		.map((n) => `Retired a stale note about ${n.subject}.`);
	return {
		projects: tx.all<{
			readonly project_id: string;
			readonly name: string;
			readonly status: string;
			readonly goal: string;
			readonly home_host_id: string;
		}>(
			"SELECT project_id, name, status, goal, home_host_id FROM account_directory WHERE deleted_at IS NULL ORDER BY name",
		),
		errandResults: tx
			.all<{ readonly objective: string; readonly state: string }>(
				"SELECT objective, state FROM chief_errands WHERE updated_at >= ? ORDER BY updated_at",
				since,
			)
			.map((e) => `${e.objective} (${e.state})`),
		pendingDecisions: ownerDecisions(tx),
		calendarHighlights,
		mailTriageHighlights,
		safeDreamNotes,
	};
}

const OPEN_APPROVALS = `SELECT coalesce(nullif(json_extract(i.value, '$.payload.title'), ''), nullif(t.title, ''), 'Approval required') AS title
	FROM threads t JOIN kv ON kv.key = 'interactions:' || t.thread_id, json_each(kv.value_json) i
	WHERE t.account_id = ? AND t.lifecycle != 'deleted' AND json_extract(i.value, '$.status') = 'open'
		AND json_extract(i.value, '$.payload.kind') IN ('approval', 'policy.confirm', 'payment.approve')
	ORDER BY coalesce(json_extract(i.value, '$.createdMs'), 0), i.key LIMIT ${LIMIT}`;

export function collectBriefingSections(input: {
	readonly account: SqliteConnection;
	readonly store: HostStoreWorkerService;
	readonly hostId: string;
	readonly timeZone: string;
	readonly nowMs: number;
	readonly projectConnection: <A, E>(
		scope: string,
		work: (connection: SqliteConnection) => Effect.Effect<A, E>,
	) => Effect.Effect<A, E | HostCallError>;
}): Effect.Effect<BriefingSections & { readonly since: number }, unknown> {
	return Effect.gen(function* () {
		const since = yield* input.account.readQueryOnly(
			(tx) =>
				tx.get<{ readonly at: number | null }>("SELECT max(created_at) AS at FROM chief_briefings")
					?.at ?? input.nowMs - DAY_MS,
		);
		const base = yield* input.account.readQueryOnly((tx) => ({
			...accountSections(tx, since, input.nowMs, input.timeZone),
			accountId: tx.get<{ readonly id: string }>("SELECT account_id AS id FROM account_meta")?.id,
		}));
		const approvals = yield* input.store.read((tx) =>
			tx.all<PendingDecision>(OPEN_APPROVALS, base.accountId ?? null),
		);
		const projectDecisions = yield* Effect.forEach(
			base.projects.filter((p) => p.home_host_id === input.hostId),
			(project) =>
				input
					.projectConnection(project.project_id, (connection) =>
						connection.readQueryOnly((tx) => ownerDecisions(tx, project.name)),
					)
					.pipe(
						Effect.orElseSucceed((): PendingDecision[] => [
							{ title: `${project.name}: its open decisions could not be read` },
						]),
					),
		);
		return {
			since,
			projectUpdates: base.projects.map((p) => ({
				projectName: p.name,
				summary: `${p.status}: ${p.goal}`,
			})),
			pendingDecisions: [
				...base.pendingDecisions,
				...approvals.map((a) => ({ title: `Approve: ${a.title}` })),
				...projectDecisions.flat(),
			],
			calendarHighlights: base.calendarHighlights,
			mailTriageHighlights: base.mailTriageHighlights,
			errandResults: base.errandResults,
			safeDreamNotes: base.safeDreamNotes,
		};
	});
}

export const EDGE_BINDINGS_KEY = "edge_channel_bindings";

export function dispatchEdgeBriefing(input: {
	readonly authorizedFetch: (request: {
		readonly method: "POST";
		readonly path: string;
		readonly body: unknown;
	}) => Effect.Effect<Response, HostCallError>;
	readonly accountId: string;
	readonly bindingIds: readonly string[];
	readonly occurrenceKey: string;
	readonly markdown: string;
	readonly fromThreadId: string;
}): Effect.Effect<string | null, HostCallError> {
	return Effect.gen(function* () {
		for (const bindingId of input.bindingIds) {
			const response = yield* input.authorizedFetch({
				method: "POST",
				path: `/v1/accounts/${encodeURIComponent(input.accountId)}/channels/bindings/${encodeURIComponent(bindingId)}/output`,
				body: {
					threadId: input.fromThreadId,
					requestId: input.occurrenceKey,
					briefing: { occurrenceKey: input.occurrenceKey, markdown: input.markdown },
				},
			});
			const body = yield* Effect.tryPromise(
				() => response.json() as Promise<{ readonly deliveredTo?: unknown }>,
			).pipe(Effect.orElseSucceed(() => ({ deliveredTo: undefined })));
			if (response.ok && typeof body.deliveredTo === "string") return body.deliveredTo;
		}
		return null;
	});
}

export const readEdgeBindingIds = (store: HostStoreWorkerService) =>
	store
		.read((tx) =>
			tx.get<{ readonly value_json: string }>(
				"SELECT value_json FROM kv WHERE key = ?",
				EDGE_BINDINGS_KEY,
			),
		)
		.pipe(
			Effect.flatMap((row) =>
				row
					? Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)))(
							row.value_json,
						)
					: Effect.succeed([]),
			),
			Effect.orElseSucceed((): readonly string[] => []),
		);

const deliveredKey = (occurrenceKey: string) => `briefing_delivered:${occurrenceKey}`;

export const recordBriefingDelivered = (
	store: HostStoreWorkerService,
	occurrenceKey: string,
	deliveredTo: string,
) =>
	store.write((tx, now) =>
		tx.run(
			"INSERT OR IGNORE INTO kv(key, value_json, updated_ms) VALUES(?, ?, ?)",
			deliveredKey(occurrenceKey),
			JSON.stringify(deliveredTo),
			now,
		),
	);

export const briefingDue = (store: HostStoreWorkerService, nowMs: number, timeZone: string) =>
	Effect.gen(function* () {
		const local = localParts(nowMs, timeZone);
		if (local.hour < MORNING_BRIEFING_HOUR) return false;
		const key = deliveredKey(`brief:${local.date}`);
		return !(yield* store
			.read((tx) => !!tx.get("SELECT 1 FROM kv WHERE key = ?", key))
			.pipe(Effect.orElseSucceed(() => true)));
	});
