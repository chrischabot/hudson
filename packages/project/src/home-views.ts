import { sha256Hex } from "@hudson/protocol/canonical";
import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
import { missionVisible, ownerVisible } from "./frontstage.ts";
import { readMissionTeam } from "./mission-team.ts";
import type { AudienceScopedRecord } from "./projection.ts";

export const HOME_READ_VIEWS = [
	"overview",
	"missions",
	"mission_team",
	"self",
	"staff",
	"staff_profile",
	"work",
	"work_item",
	"decisions",
	"board",
	"reports",
	"report",
	"usage",
	"metrics",
	"memory",
	"events",
	"ops",
	"tool_failures",
	"documents",
] as const;
export type HomeReadView = (typeof HOME_READ_VIEWS)[number];
export const HOME_ITEM_VIEWS: ReadonlySet<HomeReadView> = new Set([
	"mission_team",
	"staff_profile",
	"work_item",
	"report",
]);

interface HomeViewRequest {
	readonly view: HomeReadView;
	readonly callerAudience: readonly string[];
	readonly id?: string;
	readonly query?: string;
}

type Row = Record<string, unknown>;
const everyone = ["*"];
const owner = ["owner"];
const records = (rows: readonly Row[], key = "id", audience: readonly string[] = everyone) =>
	rows.map((payload) => ({ id: String(payload[key]), audience, payload }));
const scoped = (rows: readonly Row[], key: string, column: string) =>
	rows.map(({ [column]: audience, ...payload }) => ({
		id: String(payload[key]),
		audience: JSON.parse(String(audience)) as readonly string[],
		payload,
	}));
const decisionAudience = (row: Row) =>
	row.authority === "owner" ? ["owner", "manager", "chief"] : everyone;

function watchRows(tx: SqliteReadSyncTx): AudienceScopedRecord[] {
	type Consent = { spec: string; epoch: number; submission: string; revoked: number };
	const consent = (c: Consent, retired: "revoked" | "superseded") => ({
		...(JSON.parse(c.spec) as Row),
		epoch: c.epoch,
		submission: JSON.parse(c.submission) as Row,
		state: c.revoked ? "revoked" : retired,
	});
	const history = tx.all<Consent & { source: string }>(
		"SELECT source,epoch,spec,submission,revoked FROM lecture_consent_history ORDER BY source,epoch",
	);
	return tx
		.all<{
			source: string;
			spec: string;
			status: string;
			health: string;
			version: number;
			next_ms: number;
		}>(
			"SELECT source,spec,status,health,version,next_ms FROM domain_watches WHERE status<>'deleted' ORDER BY source",
		)
		.map((w) => {
			const spec = JSON.parse(w.spec) as { read: { domain: string } } & Row;
			const current = tx.get<Consent>(
				"SELECT spec,epoch,submission,revoked FROM lecture_consents WHERE source=?",
				w.source,
			);
			return {
				id: w.source,
				audience: owner,
				payload: {
					source: w.source,
					domain: spec.read.domain,
					spec,
					status: w.status,
					health: w.health,
					version: w.version,
					nextMs: w.next_ms,
					watchDigest: sha256Hex(w.spec),
					consent: current
						? { ...consent(current, "revoked"), state: current.revoked ? "revoked" : "active" }
						: null,
					consentHistory: history
						.filter((h) => h.source === w.source)
						.map((h) => consent(h, "superseded")),
					hits: tx.all(
						"SELECT item,revision,disposition FROM domain_watch_hits WHERE source=? ORDER BY rowid DESC LIMIT 32",
						w.source,
					),
				},
			};
		});
}

export function homeViewRecords(
	tx: SqliteReadSyncTx,
	scope: string,
	request: HomeViewRequest,
): AudienceScopedRecord[] {
	const account = scope.startsWith("acct_");
	const id = request.id ?? "";
	switch (request.view) {
		case "overview": {
			const counts =
				"(SELECT count(*) FROM decisions WHERE state='open') AS openDecisions,(SELECT count(*) FROM missions WHERE current=1) AS missions,(SELECT count(*) FROM staff_seats WHERE state='active') AS activeStaff";
			return records(
				tx.all(
					account
						? `SELECT account_id AS id,owner_name AS ownerName,timezone,chief_thread_id AS chiefThreadId,chief_host_id AS chiefHostId,home_epoch AS homeEpoch,status,op_seq AS seq,(SELECT count(*) FROM account_directory) AS projects,${counts} FROM account_meta`
						: `SELECT id,account_id AS accountId,name,goal,status,home_epoch AS homeEpoch,op_seq AS seq,created_at AS createdAt,updated_at AS updatedAt,(SELECT count(*) FROM work_items WHERE owner_accepted_revision IS NULL) AS openWork,${counts} FROM project_meta`,
				),
			);
		}
		case "self":
			return [
				{
					id: "owner",
					audience: owner,
					payload: { seat: "owner", scope, audience: request.callerAudience },
				},
			];
		case "staff":
			return [
				...records(
					tx.all(
						"SELECT id,role_id AS role,title,state,generation,thread_id AS threadId,host_id AS hostId,version,updated_at AS updatedAt FROM staff_seats ORDER BY id",
					),
				),
				...scoped(
					tx.all(
						"SELECT seat_id AS id,role,thread_id AS threadId,generation,active,audience FROM executive_principals WHERE scope=? ORDER BY seat_id",
						scope,
					),
					"id",
					"audience",
				),
			];
		case "staff_profile":
			return [
				...records(
					tx.all(
						account
							? "SELECT * FROM staff_seats WHERE id=?"
							: "SELECT s.*,(SELECT json_group_array(json_object('id',r.id,'template',r.template_id,'revision',r.template_revision,'digest',r.digest)) FROM role_instances r WHERE r.seat_id=s.id) AS roles,(SELECT json_group_array(w.id) FROM work_items w WHERE w.assignee_seat_id=s.id AND w.owner_accepted_revision IS NULL) AS openWork FROM staff_seats s WHERE s.id=?",
						id,
					),
				),
				...scoped(
					tx.all(
						"SELECT seat_id AS id,role,thread_id AS threadId,workspace,generation,permissions,active,activated_ms AS activatedMs,audience FROM executive_principals WHERE scope=? AND seat_id=?",
						scope,
						id,
					),
					"id",
					"audience",
				),
			];
		case "work":
			return account
				? records(
						tx.all(
							"SELECT errand_id AS id,objective,state,deadline_at AS deadlineAt,updated_at AS updatedAt FROM chief_errands ORDER BY created_at,errand_id",
						),
					)
				: records(
						tx.all(
							"SELECT * FROM work_items ORDER BY tier ASC, priority ASC, backlog_order ASC, id ASC",
						),
					);
		case "work_item":
			if (account)
				return records(tx.all("SELECT * FROM chief_errands WHERE errand_id=?", id), "errand_id");
			return records(
				tx.all(
					"SELECT w.*,(SELECT json_group_array(json_object('id',e.id,'revision',e.work_revision,'role',e.producer_role,'verified',e.verified,'description',e.description,'digest',e.digest)) FROM work_evidence e WHERE e.work_item_id=w.id) AS evidence,(SELECT json_group_array(json_object('id',r.id,'revision',r.work_revision,'disposition',r.disposition)) FROM work_reviews r WHERE r.work_item_id=w.id) AS reviews,(SELECT json_group_array(p.id) FROM work_reports p WHERE p.work_item_id=w.id) AS reports,(SELECT json_group_array(json_object('actorId',u.actor_id,'runId',u.run_id,'currency',u.currency,'tokensIn',u.tokens_in,'tokensOut',u.tokens_out,'spendMinor',u.spend_minor)) FROM work_usage u WHERE u.work_item_id=w.id) AS usage FROM work_items w WHERE w.id=?",
					id,
				),
			);
		case "decisions":
			return tx
				.all<Row>("SELECT * FROM decisions ORDER BY created_at ASC, id ASC")
				.map((payload) => ({
					id: String(payload.id),
					audience: decisionAudience(payload),
					payload,
				}));
		case "board":
			return account
				? scoped(
						tx.all(
							"SELECT id,class,body,audience,created_ms AS createdMs FROM executive_room_notices ORDER BY created_ms,rowid",
						),
						"id",
						"audience",
					)
				: scoped(
						tx.all(
							"SELECT id,thread_id AS threadId,author_id AS authorId,body,audience_json,created_at AS createdAt FROM board_posts ORDER BY created_at ASC, id ASC",
						),
						"id",
						"audience_json",
					);
		case "reports":
			return account
				? records(
						tx.all(
							"SELECT occurrence_key AS id,local_date AS localDate,channel_id AS channelId,digest,delivered,created_at AS createdAt FROM chief_briefings ORDER BY created_at,occurrence_key",
						),
					)
				: records(
						tx.all(
							"SELECT id,work_item_id AS workItemId,work_revision AS workRevision,author_id AS authorId,kind,headline,fingerprint,created_at AS createdAt FROM work_reports ORDER BY created_at,id",
						),
					);
		case "report":
			return account
				? records(
						tx.all("SELECT * FROM chief_briefings WHERE occurrence_key=?", id),
						"occurrence_key",
					)
				: records(tx.all("SELECT * FROM work_reports WHERE id=?", id));
		case "usage":
			return account
				? []
				: records(
						tx.all(
							"SELECT actor_id||'/'||currency AS id,actor_id AS actorId,currency,count(*) AS runs,sum(tokens_in) AS tokensIn,sum(tokens_out) AS tokensOut,sum(spend_minor) AS spendMinor FROM work_usage GROUP BY actor_id,currency ORDER BY actor_id,currency",
						),
					);
		case "metrics":
			return records(
				tx.all(
					`SELECT kind||'/'||state AS id,kind,state,n FROM (SELECT 'decisions' AS kind,state,count(*) AS n FROM decisions GROUP BY state UNION ALL SELECT 'missions',state,count(*) FROM missions WHERE current=1 GROUP BY state UNION ALL SELECT 'staff',state,count(*) FROM staff_seats GROUP BY state UNION ALL SELECT 'watches',status,count(*) FROM domain_watches GROUP BY status${account ? "" : " UNION ALL SELECT 'work',status,count(*) FROM work_items GROUP BY status"}) ORDER BY kind,state`,
				),
			);
		case "memory": {
			const like = `%${(request.query ?? "").replace(/[\\%_]/gu, "\\$&")}%`;
			return scoped(
				tx.all(
					"SELECT id,category,subject,text,tags,privacy,authority,pinned,revision,updated_at AS updatedAt,audience FROM mem_entry WHERE status='active' AND (subject LIKE ? ESCAPE '\\' OR text LIKE ? ESCAPE '\\') ORDER BY pinned DESC,updated_at DESC,id",
					like,
					like,
				),
				"id",
				"audience",
			);
		}
		case "mission_team": {
			if (account || !request.callerAudience.includes("owner")) return [];
			const mission = tx.get<{
				id: string;
				generation: number;
				revision: number;
				summary: string | null;
			}>(
				`SELECT m.id,m.generation,m.revision,(SELECT json_extract(s.payload_json,'$.outcome_summary') FROM mission_settlements s JOIN mission_outbox o USING(event_key) WHERE o.mission_id=m.id AND o.generation=m.generation AND ${ownerVisible("json_extract(s.payload_json,'$.audience')")} LIMIT 1) AS summary FROM missions m WHERE m.id=? AND ${missionVisible}`,
				id,
			);
			if (!mission) return [];
			return records(
				readMissionTeam(tx, id).map(({ threadId, role, state, task, result, verdict, lastAt }) => ({
					id: threadId,
					missionId: mission.id,
					generation: mission.generation,
					revision: mission.revision,
					role,
					state,
					task,
					result: role === "orchestrator" ? mission.summary : result,
					verdict,
					lastAt,
				})),
				"id",
				owner,
			);
		}
		case "missions":
			return scoped(
				tx.all(
					"SELECT id,generation,revision,state,substr(coalesce(json_extract(brief_json,'$.brief'),json_extract(brief_json,'$')),1,512) AS brief,audience FROM missions WHERE current=1 ORDER BY created_ms,id",
				),
				"id",
				"audience",
			);
		case "events":
			return account
				? tx
						.all<{ event_key: string; payload_json: string }>(
							"SELECT event_key,payload_json FROM mission_settlements ORDER BY rowid",
						)
						.map((row) => {
							const packet = JSON.parse(row.payload_json);
							return {
								id: row.event_key,
								audience: packet.audience,
								payload: { op: "mission_settle", changes: [{ packet }] },
							};
						})
				: tx
						.all<{
							seq: number;
							op: string;
							actor_id: string;
							request_id: string;
							changes_json: string;
							audience_json: string;
							created_at: number;
						}>(
							"SELECT seq,op,actor_id,request_id,changes_json,audience_json,created_at FROM event_log ORDER BY seq ASC",
						)
						.map((r) => ({
							id: String(r.seq),
							audience: JSON.parse(r.audience_json) as readonly string[],
							payload: {
								seq: r.seq,
								op: r.op,
								actorId: r.actor_id,
								requestId: r.request_id,
								changes: JSON.parse(r.changes_json) as unknown,
								createdAt: r.created_at,
							},
						}));
		case "ops":
			return watchRows(tx);
		case "tool_failures":
			return records(
				tx.all(
					"SELECT e.effect_key AS id,e.state,r.thread,r.seat_id AS seat,json_extract(e.result,'$.disposition') AS disposition,r.started_ms AS startedMs FROM executive_effects e JOIN executive_direct_runs r ON r.id=e.run WHERE e.scope=? AND e.state IN ('failed','denied') ORDER BY r.started_ms DESC,e.effect_key",
					scope,
				),
				"id",
				owner,
			);
		case "documents":
			return scoped(
				tx.all(
					"SELECT id,title,media_type AS mediaType,version,digest,size_bytes AS sizeBytes,audience_json FROM living_documents ORDER BY id ASC",
				),
				"id",
				"audience_json",
			);
	}
}
