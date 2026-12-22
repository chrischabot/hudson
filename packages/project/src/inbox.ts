import type { AgentHold } from "@hudson/protocol/agents";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { DecisionCard } from "@hudson/protocol/decision-card";
import {
	type DisplayedDecision,
	decisionViewRef,
	isUuidv7AskId,
	type RoomSeat,
	type UnifiedAsk,
	type UnifiedAskPriority,
	unifyDecisionToAsk,
} from "@hudson/protocol/decisions-executive";
import type { AccountId, ProjectId } from "@hudson/protocol/ids";
import { formatUuidv7 } from "@hudson/shared/identity";
import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
import {
	type ApprovedEffect,
	approvedEffect,
	type RequestedEffect,
	requestedEffect,
} from "./decision-effects.ts";
import { shownDecision } from "./decision-shown.ts";
import type { DecisionFacts } from "./decision-sources.ts";
import type { DecisionRow } from "./decisions.ts";
import { missionVisible, ownerVisible } from "./frontstage.ts";
import { type InstructionUse, instructionUse } from "./instructions.ts";
import { type HomeDevelopment, readDevelopments } from "./leading.ts";
import { plainSummary } from "./mission-outcomes.ts";
import { readMissionPlan } from "./mission-plan.ts";
import { type MutedFeed, mutedFeeds, type QuietFeed, quietFeeds } from "./quiet-feeds.ts";
import { type MissionChange, missionChanges } from "./reviews.ts";
import { type SharedReturn, sharedReturns } from "./shared-reviews.ts";

const OPEN_LIMIT = 500;
const CLOSED_LIMIT = 200;
const CLOSED_WINDOW_MS = 30 * 86_400_000;

export interface HomeDecision {
	readonly id: string;
	readonly askKey?: string;
	readonly version: number;
	readonly question: string;
	readonly options: readonly string[];
	readonly recommendation: string | null;
	readonly askerId: string;
	readonly askerRole: string | null;
	readonly note: string | null;
	readonly defaultAt: number | null;
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly waiters: number;
	readonly missionId: string | null;
	readonly state: DecisionRow["state"];
	readonly answer: string | null;
	readonly answeredBy: string | null;
	readonly answeredAt: number | null;
	readonly card: DisplayedDecision | null;
	readonly support: DecisionCard | null;
	readonly facts: DecisionFacts;
	readonly digest: string | null;
	readonly instruction: InstructionUse | null;
	readonly effect: ApprovedEffect | null;
	readonly asks: RequestedEffect | null;
	readonly unifiedAsk?: UnifiedAsk;
}

function deriveUnifiedAskUuidv7(timestampMs: number, scope: string, rawId: string): string {
	if (isUuidv7AskId(rawId)) return rawId;
	const ts = BigInt(Math.max(0, Math.min(2 ** 48 - 1, Math.floor(timestampMs))));
	const digest = sha256Hex(canonicalJson(["hudson/unified-ask/v1", scope, rawId]));
	const rand74 = BigInt(`0x${digest.slice(0, 20)}`) >> 6n;
	return formatUuidv7(ts, rand74);
}

function toUnifiedAskFromDecision(
	scope: string,
	decision: Pick<
		HomeDecision,
		| "id"
		| "version"
		| "question"
		| "options"
		| "recommendation"
		| "createdAt"
		| "waiters"
		| "card"
		| "support"
		| "askerId"
	>,
): UnifiedAsk {
	const askId = deriveUnifiedAskUuidv7(decision.createdAt, scope, decision.id);
	const approval = decision.card?.approval ?? null;
	const priority: UnifiedAskPriority =
		approval !== null || decision.waiters >= 2 ? "p1" : decision.waiters > 0 ? "p2" : "p3";
	const threadId =
		approval?.terms.thread ?? (decision.askerId.startsWith("thr_") ? decision.askerId : null);
	return unifyDecisionToAsk({
		askId,
		scope: scope as typeof AccountId.Type | typeof ProjectId.Type,
		threadId,
		version: Math.max(1, decision.version),
		question: decision.question,
		options: decision.options.length > 0 ? decision.options : ["Continue"],
		recommendation: decision.recommendation,
		context: decision.support?.context ?? [],
		blockedOn: decision.support?.waiting ?? null,
		priority,
		approval,
		...(decision.card?.basis !== undefined ? { basis: decision.card.basis } : {}),
		createdAt: decision.createdAt,
	});
}

export interface HomeMission {
	readonly id: string;
	readonly generation: number;
	readonly revision: number;
	readonly state: string;
	readonly brief: string;
	readonly threadId: string;
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly members: number;
	readonly finished: number;
	readonly failed: number;
	readonly questions: number;
	readonly deadlineAt: number | null;
	readonly outcome: string | null;
	readonly summary: string | null;
	readonly risks: readonly string[];
	readonly workerThreads: readonly string[];
	readonly artifacts: readonly string[];
	readonly sources: readonly string[];
	readonly blocked: { readonly hold: AgentHold; readonly harness: string } | null;
	readonly queued: number;
	readonly startsWhen: { readonly name: string; readonly question: string } | null;
}

export interface HomeWork {
	readonly id: string;
	readonly title: string;
	readonly status: string;
	readonly revision: number;
	readonly version: number;
	readonly waitReason: string | null;
	readonly accepted: boolean;
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly threadId: string | null;
	readonly headline: string | null;
	readonly report: string | null;
	readonly evidence: readonly {
		readonly label: string;
		readonly locator: string;
		readonly verified: boolean;
		readonly at: number;
		readonly digest: string | null;
	}[];
	readonly reviews: readonly {
		readonly reviewer: string;
		readonly disposition: string;
		readonly revision: number;
		readonly findings: readonly string[];
		readonly caveats: readonly string[];
		readonly at: number;
	}[];
}

interface HomeNotice {
	readonly id: string;
	readonly class: string;
	readonly body: Readonly<Record<string, unknown>>;
	readonly createdAt: number;
}

export interface HomeInboxFacts {
	readonly name: string;
	readonly status: string;
	readonly seat: typeof RoomSeat.Type | null;
	readonly decisions: readonly HomeDecision[];
	readonly missions: readonly HomeMission[];
	readonly work: readonly HomeWork[];
	readonly notices: readonly HomeNotice[];
	readonly changes: readonly MissionChange[];
	readonly shared: readonly SharedReturn[];
	readonly developments: readonly HomeDevelopment[];
	readonly feeds: readonly QuietFeed[];
	readonly muted: readonly MutedFeed[];
}

const lines = (value: unknown): readonly string[] =>
	Array.isArray(value) ? value.filter((line) => typeof line === "string") : [];

const strings = (json: string | null): readonly string[] => {
	if (!json) return [];
	const value: unknown = JSON.parse(json);
	return Array.isArray(value)
		? value.map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry)))
		: [];
};

const object = (json: string | null): Readonly<Record<string, unknown>> => {
	if (!json) return {};
	const value: unknown = JSON.parse(json);
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Readonly<Record<string, unknown>>)
		: {};
};

function frontSeat(tx: SqliteReadSyncTx, scope: string): typeof RoomSeat.Type | null {
	const row = tx.get<{ thread: string; host: string; epoch: number; generation: number }>(
		"SELECT p.thread_id AS thread,m.host_id AS host,m.epoch,p.generation FROM executive_principals p JOIN mission_placements m ON m.thread_id=p.thread_id WHERE p.scope=? AND p.active=1 AND p.role=? AND NOT EXISTS(SELECT 1 FROM seat_changes c WHERE c.scope=p.scope AND c.seat=p.seat_id) ORDER BY p.generation DESC LIMIT 1",
		scope,
		scope.startsWith("acct_") ? "chief" : "manager",
	);
	return row ? (row as typeof RoomSeat.Type) : null;
}

function decisionsOf(tx: SqliteReadSyncTx, scope: string, now: number): HomeDecision[] {
	return tx
		.all<
			DecisionRow & {
				waiters: number;
				mission_id: string | null;
				asker_role: string | null;
			}
		>(
			`SELECT d.*,
			(SELECT count(DISTINCT w.waiter_id) FROM decision_waiters w WHERE w.decision_id=d.id) AS waiters,
			(SELECT m.id FROM missions m WHERE m.current=1 AND m.mission_thread_id=d.asker_id LIMIT 1) AS mission_id,
			(SELECT p.role FROM executive_principals p WHERE p.thread_id=d.asker_id AND p.scope=? LIMIT 1) AS asker_role
			FROM decisions d WHERE d.authority='owner' AND (d.state='open' OR d.updated_at>?)
			ORDER BY d.state='open' DESC,d.updated_at DESC,d.id LIMIT ?`,
			scope,
			now - CLOSED_WINDOW_MS,
			OPEN_LIMIT,
		)
		.map((row) => {
			const options = strings(row.options_json);
			const { card, facts, support } = shownDecision(tx, scope, row, now);
			const askKey = deriveUnifiedAskUuidv7(row.created_at, scope, row.id);
			const base: HomeDecision = {
				id: row.id,
				askKey,
				version: row.version,
				question: row.question,
				options,
				recommendation: row.recommendation,
				askerId: row.asker_id,
				askerRole: row.asker_role,
				note: row.note,
				defaultAt: row.default_at,
				createdAt: row.created_at,
				updatedAt: row.updated_at,
				waiters: row.waiters,
				missionId: row.mission_id,
				state: row.state,
				answer: row.answered_option,
				answeredBy: row.answered_by,
				answeredAt: row.answered_at,
				card,
				support,
				facts,
				digest: card ? decisionViewRef(scope, card).digest : null,
				instruction: instructionUse(tx, row.id, now),
				effect: approvedEffect(tx, scope, row),
				asks: requestedEffect(row.effect_approval),
			};
			return {
				...base,
				unifiedAsk: toUnifiedAskFromDecision(scope, base),
			};
		});
}

const STUCK = new Set(["missing", "model", "effort"]);
const stuckStage = (tx: SqliteReadSyncTx, missionId: string): HomeMission["blocked"] => {
	const stage = readMissionPlan(tx, missionId)?.stages.find(
		({ hold }) => hold !== null && STUCK.has(hold),
	);
	return stage?.hold ? { hold: stage.hold, harness: stage.asked.agent ?? "The agent" } : null;
};

function missionsOf(tx: SqliteReadSyncTx, now: number): HomeMission[] {
	return tx
		.all<{
			id: string;
			generation: number;
			revision: number;
			state: string;
			brief: string | null;
			thread: string;
			created_ms: number;
			updated_ms: number;
			members: number;
			finished: number;
			failed: number;
			questions: number;
			deadline: number | null;
			settlement: string | null;
			workers: string;
			artifacts: string;
			sources: string;
			blocked: string | null;
			queued: number;
			starts_when: string | null;
		}>(
			`SELECT m.id,m.generation,m.revision,m.state,substr(coalesce(json_extract(m.brief_json,'$.brief'),json_extract(m.brief_json,'$')),1,512) AS brief,m.mission_thread_id AS thread,m.created_ms,m.updated_ms,
			(SELECT count(*) FROM barriers b JOIN barrier_members w ON w.barrier_id=b.id WHERE b.mission_id=m.id AND b.generation=m.generation) AS members,
			(SELECT count(*) FROM barriers b JOIN barrier_members w ON w.barrier_id=b.id WHERE b.mission_id=m.id AND b.generation=m.generation AND w.terminal_state='succeeded') AS finished,
			(SELECT count(*) FROM barriers b JOIN barrier_members w ON w.barrier_id=b.id WHERE b.mission_id=m.id AND b.generation=m.generation AND w.terminal_state IN ('failed','timed_out')) AS failed,
			(SELECT count(*) FROM mission_questions q WHERE q.mission_id=m.id AND q.generation=m.generation AND q.answered=0) AS questions,
			(SELECT min(b.deadline_ms) FROM barriers b WHERE b.mission_id=m.id AND b.generation=m.generation AND b.state='waiting' AND b.deadline_ms>0) AS deadline,
			(SELECT s.payload_json FROM mission_settlements s JOIN mission_outbox o USING(event_key) WHERE o.mission_id=m.id AND o.generation=m.generation LIMIT 1) AS settlement,
			(SELECT json_group_array(w.child_thread_id) FROM barriers b JOIN barrier_members w ON w.barrier_id=b.id WHERE b.mission_id=m.id AND b.generation=m.generation) AS workers,
			(SELECT json_group_array(a.digest) FROM mission_artifacts a WHERE a.mission=m.id AND a.generation=m.generation) AS artifacts,
			(SELECT json_group_array(DISTINCT coalesce(json_extract(w.contract_json,'$.agent.harness'),'native')) FROM barriers b JOIN barrier_members w ON w.barrier_id=b.id WHERE b.mission_id=m.id AND b.generation=m.generation) AS sources,
			(SELECT json_object('hold',h.code,'harness',coalesce(json_extract(w.contract_json,'$.agent.harness'),'native')) FROM barriers b JOIN barrier_members w ON w.barrier_id=b.id JOIN mission_member_holds h USING(barrier_id,child_thread_id,child_run_id) WHERE b.mission_id=m.id AND b.generation=m.generation AND w.terminal_state IS NULL AND h.code IN ('sign_in','limited','missing','model','effort') ORDER BY h.since_ms LIMIT 1) AS blocked,
			(SELECT count(*) FROM barriers b JOIN barrier_members w ON w.barrier_id=b.id JOIN mission_member_holds h USING(barrier_id,child_thread_id,child_run_id) WHERE b.mission_id=m.id AND b.generation=m.generation AND w.terminal_state IS NULL AND h.code='queued') AS queued,
			(SELECT json_object('name',a.mission_name,'question',a.question) FROM work_asks a WHERE a.starts=m.id AND a.state='open' LIMIT 1) AS starts_when
			FROM missions m WHERE ${missionVisible} AND (m.state IN ('reserved','running','waiting') OR m.updated_ms>?)
			ORDER BY m.updated_ms DESC,m.id LIMIT ?`,
			now - CLOSED_WINDOW_MS,
			OPEN_LIMIT,
		)
		.map((row) => {
			const settlement = object(row.settlement);
			const { metrics_delta: counted, outcome_summary: told, risks_and_stalls: risks } = settlement;
			return {
				id: row.id,
				generation: row.generation,
				revision: row.revision,
				state: row.state,
				brief: row.brief ?? "Mission",
				threadId: row.thread,
				createdAt: row.created_ms,
				updatedAt: row.updated_ms,
				members: row.members,
				finished: row.finished,
				failed: row.failed,
				questions: row.questions,
				deadlineAt: row.deadline,
				outcome: typeof settlement.outcome === "string" ? settlement.outcome : null,
				summary: typeof told === "string" ? plainSummary(told) : null,
				risks: lines(risks)
					.filter((risk) => ![told, ...lines(counted)].includes(risk))
					.map((risk) => plainSummary(risk)),
				workerThreads: [...new Set(strings(row.workers))],
				artifacts: [...new Set(strings(row.artifacts))],
				sources: strings(row.sources).toSorted(),
				blocked: row.blocked
					? (JSON.parse(row.blocked) as HomeMission["blocked"])
					: stuckStage(tx, row.id),
				queued: row.queued,
				startsWhen: row.starts_when
					? (JSON.parse(row.starts_when) as HomeMission["startsWhen"])
					: null,
			};
		});
}

function workOf(tx: SqliteReadSyncTx, now: number): HomeWork[] {
	const rows = tx.all<{
		id: string;
		title: string;
		status: string;
		revision: number;
		version: number;
		wait_reason: string | null;
		owner_accepted_revision: number | null;
		created_at: number;
		updated_at: number;
		thread: string | null;
		headline: string | null;
		report: string | null;
	}>(
		`SELECT w.id,w.title,w.status,w.revision,w.version,w.wait_reason,w.owner_accepted_revision,w.created_at,w.updated_at,
		(SELECT s.thread_id FROM staff_seats s WHERE s.id=w.assignee_seat_id) AS thread,
		(SELECT r.headline FROM work_reports r WHERE r.work_item_id=w.id ORDER BY r.created_at DESC LIMIT 1) AS headline,
		(SELECT r.body FROM work_reports r WHERE r.work_item_id=w.id ORDER BY r.created_at DESC LIMIT 1) AS report
		FROM work_items w WHERE w.status NOT IN ('closed','accepted','cancelled') OR w.updated_at>?
		ORDER BY w.updated_at DESC,w.id LIMIT ?`,
		now - CLOSED_WINDOW_MS,
		OPEN_LIMIT,
	);
	return rows.map((row) => ({
		id: row.id,
		title: row.title,
		status: row.status,
		revision: row.revision,
		version: row.version,
		waitReason: row.wait_reason,
		accepted: row.owner_accepted_revision === row.revision,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		threadId: row.thread,
		headline: row.headline,
		report: row.report,
		evidence: tx
			.all<{
				description: string;
				locator: string;
				verified: number;
				created_at: number;
				digest: string | null;
			}>(
				`SELECT description,locator,verified,created_at,digest FROM work_evidence WHERE work_item_id=? AND work_revision=? AND ${ownerVisible("audience_json")} ORDER BY created_at DESC,id LIMIT 8`,
				row.id,
				row.revision,
			)
			.map((e) => ({
				label: e.description,
				locator: e.locator,
				verified: e.verified === 1,
				at: e.created_at,
				digest: e.digest,
			})),
		reviews: tx
			.all<{
				reviewer_seat_id: string;
				disposition: string;
				work_revision: number;
				findings_json: string;
				caveats_json: string;
				updated_at: number;
			}>(
				"SELECT reviewer_seat_id,disposition,work_revision,findings_json,caveats_json,updated_at FROM work_reviews WHERE work_item_id=? ORDER BY updated_at DESC,id LIMIT 8",
				row.id,
			)
			.map((r) => ({
				reviewer: r.reviewer_seat_id,
				disposition: r.disposition,
				revision: r.work_revision,
				findings: strings(r.findings_json),
				caveats: strings(r.caveats_json),
				at: r.updated_at,
			})),
	}));
}

// invariant(mission-control-05): this reads committed Home facts directly, so typing presence and the question window, which only defer chat delivery, can never hide an Inbox item.
export function readHomeInbox(
	tx: SqliteReadSyncTx,
	scope: string,
	owner: string,
	now: number,
): HomeInboxFacts {
	const meta = scope.startsWith("acct_")
		? { name: "Chief", status: "active" }
		: tx.get<{ name: string; status: string }>(
				"SELECT name,status FROM project_meta WHERE id=?",
				scope,
			);
	return {
		name: meta?.name ?? scope,
		status: meta?.status ?? "unknown",
		seat: frontSeat(tx, scope),
		decisions: decisionsOf(tx, scope, now),
		missions: missionsOf(tx, now),
		changes: missionChanges(tx, owner),
		shared: sharedReturns(tx, now - CLOSED_WINDOW_MS),
		developments: readDevelopments(tx, scope, now),
		feeds: quietFeeds(tx, now),
		muted: mutedFeeds(tx, now),
		work: scope.startsWith("acct_") ? [] : workOf(tx, now),
		notices: tx
			.all<{ id: string; class: string; body: string; created_ms: number }>(
				`SELECT id,class,body,created_ms FROM executive_room_notices WHERE ${ownerVisible("audience")} AND created_ms>? ORDER BY created_ms DESC,rowid DESC LIMIT ?`,
				now - CLOSED_WINDOW_MS,
				CLOSED_LIMIT,
			)
			.map((row) => ({
				id: row.id,
				class: row.class,
				body: object(row.body),
				createdAt: row.created_ms,
			})),
	};
}

export function readAccountProjects(tx: SqliteReadSyncTx) {
	return {
		accountId: tx.get<{ id: string }>("SELECT account_id AS id FROM account_meta")?.id ?? null,
		timezone:
			tx.get<{ zone: string | null }>("SELECT timezone AS zone FROM account_meta")?.zone ?? null,
		projects: tx.all<{
			readonly project_id: string;
			readonly name: string;
			readonly status: string;
			readonly home_host_id: string;
			readonly updated_at: number;
		}>(
			"SELECT project_id,name,status,home_host_id,updated_at FROM account_directory WHERE deleted_at IS NULL ORDER BY name,project_id",
		),
	};
}
