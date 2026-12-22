import type { StageKind } from "@hudson/protocol/agents";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { RoomSeat } from "@hudson/protocol/decisions-executive";
import {
	SetupCard,
	SetupLectureConsent,
	SetupProposal,
	SetupProposalV2,
	type SetupProposalV2Stage,
} from "@hudson/protocol/frontstage";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { type MemoryEntryRecord, memoryScopeRevoked } from "./memory.ts";
import { latestMemoryUndo } from "./memory-dream.ts";
import { RefusalSignal } from "./refusals.ts";
import { AUTHORED_ROLE_PROFILES, resolveRoleProfile } from "./roles.ts";
import { verifyEvidenceBytes } from "./work.ts";

export const ownerVisible = (column: string) =>
	`EXISTS(SELECT 1 FROM json_each(${column}) WHERE value IN ('owner','*'))`;
export const missionVisible = `m.current=1 AND ${ownerVisible("m.audience")}`;
export const roomIdle =
	"NOT EXISTS(SELECT 1 FROM executive_presence WHERE expires_ms>?) AND NOT EXISTS(SELECT 1 FROM executive_question_window WHERE id=1 AND started_ms+(SELECT question_ms FROM executive_room_settings WHERE id=1)>?)";
const liveMission = `${missionVisible} AND m.state IN ('reserved','running','waiting')`;
export function activity(tx: SqliteSyncTx, scope: string) {
	const row = tx.get<{ missions: number; specialists: number }>(
		`SELECT (SELECT count(*) FROM missions m WHERE ${liveMission}) AS missions,(SELECT count(*) FROM (SELECT s.thread_id FROM staff_seats s WHERE ${ownerStaff(scope)} UNION SELECT w.child_thread_id FROM missions m JOIN barriers b ON b.mission_id=m.id AND b.generation=m.generation JOIN barrier_members w ON w.barrier_id=b.id AND w.terminal_state IS NULL WHERE ${liveMission})) AS specialists`,
	);
	if (!row) throw new Error("Activity count query returned no row");
	return row;
}
export function ownerStaff(scope: string) {
	const approvedSetup = scope.startsWith("acct_")
		? "0"
		: "EXISTS(SELECT 1 FROM project_meta pm,json_each(pm.settings_json,'$.executiveSetup.roles') r WHERE json_extract(r.value,'$.thread')=s.thread_id)";
	return `s.state='active' AND s.thread_id IS NOT NULL AND (EXISTS(SELECT 1 FROM json_each(s.proposal_json,'$.audience') WHERE value IN ('owner','*')) OR (json_type(s.proposal_json,'$.audience') IS NULL AND ${approvedSetup}))`;
}
export function readBackstage(tx: SqliteReadSyncTx, scope: string, now: number, page: number) {
	const missions = tx.all(
		`SELECT m.id,m.generation,CASE WHEN m.state='settled' THEN coalesce((SELECT json_extract(s.payload_json,'$.outcome') FROM mission_settlements s JOIN mission_outbox o USING(event_key) WHERE o.mission_id=m.id AND o.generation=m.generation AND json_extract(s.payload_json,'$.outcome') IN ('failed','cancelled')),m.state) ELSE m.state END AS state,substr(coalesce(json_extract(brief_json,'$.brief'),json_extract(brief_json,'$')),1,512) AS brief,mission_thread_id AS thread FROM missions m WHERE ${missionVisible} ORDER BY updated_ms DESC,id LIMIT 25 OFFSET ?`,
		page * 24,
	);
	const roster = tx.all(
		`SELECT thread_id AS thread,role,'active' AS state,NULL AS title,NULL AS charter FROM executive_principals WHERE active=1 AND scope=? AND role IN ('manager','ops','chief') AND ${ownerVisible("audience")} UNION SELECT s.thread_id,s.role_id,s.state,json_extract(s.proposal_json,'$.title'),substr(json_extract(s.proposal_json,'$.charter'),1,2048) FROM staff_seats s WHERE ${ownerStaff(scope)} UNION SELECT w.child_thread_id,'specialist',coalesce(w.terminal_state,'assigned'),NULL,NULL FROM barrier_members w JOIN barriers b ON b.id=w.barrier_id JOIN missions m ON m.id=b.mission_id AND m.generation=b.generation WHERE ${missionVisible} ORDER BY state,thread LIMIT 65 OFFSET ?`,
		scope,
		page * 64,
	);
	const revoked = memoryScopeRevoked(tx, scope);
	const memory = revoked
		? []
		: tx
				.all<
					Pick<
						MemoryEntryRecord,
						"id" | "revision" | "status" | "source_spans" | "subject" | "text"
					> & { page: string | null }
				>(
					`SELECT e.id,e.subject,substr(e.text,1,2048) AS text,e.revision,e.status,e.source_spans,p.slug AS page FROM mem_entry e LEFT JOIN mem_page p ON p.id=e.page_id AND p.scope=e.scope WHERE e.scope=? AND e.status<>'forgotten' AND ${ownerVisible("e.audience")} ORDER BY e.updated_at DESC,e.id LIMIT 33 OFFSET ?`,
					scope,
					page * 32,
				)
				.map((e) => ({
					id: e.id,
					subject: e.subject,
					text: e.text,
					page: e.page,
					revision: e.revision,
					canUndo: Number(latestMemoryUndo(tx, scope, e, now)),
				}));
	let redactions = 0;
	if (!revoked) {
		const row = tx.get<{ n: number }>(
			`SELECT count(*) AS n FROM mem_entry WHERE scope=? AND status='forgotten' AND ${ownerVisible("audience")}`,
			scope,
		);
		if (!row) throw new Error("Redactions count query returned no row");
		redactions = row.n;
	}
	const evidence = scope.startsWith("acct_")
		? []
		: tx.all(
				`SELECT id,description AS title,producer_thread_id AS thread,digest FROM work_evidence WHERE verified=1 AND digest IS NOT NULL AND ${ownerVisible("audience_json")} ORDER BY created_at DESC,id LIMIT 33 OFFSET ?`,
				page * 32,
			);
	const documents = tx
		.all<{ id: string; version: number; text: string; truncated: number; updatedMs: number }>(
			`SELECT id,version,substr(CAST(content AS TEXT),1,4096) AS text,length(CAST(content AS TEXT))>4096 AS truncated,updated_at AS updatedMs FROM living_documents WHERE id IN ('goal','prd','checklist') AND ${ownerVisible("audience_json")} ORDER BY CASE id WHEN 'goal' THEN 0 WHEN 'prd' THEN 1 ELSE 2 END`,
		)
		.map((d) => ({ ...d, truncated: d.truncated === 1 }));
	let pendingMirrors = 0;
	if (!revoked) {
		const row = tx.get<{ n: number }>(
			"SELECT count(*) AS n FROM mirror_redactions WHERE scope=?",
			scope,
		);
		if (!row) throw new Error("Pending mirrors count query returned no row");
		pendingMirrors = row.n;
	}
	return {
		page,
		hasMore:
			missions.length > 24 || roster.length > 64 || memory.length > 32 || evidence.length > 32,
		missions: missions.slice(0, 24),
		roster: roster.slice(0, 64),
		memory: memory.slice(0, 32),
		documents,
		redactions,
		pendingMirrors,
		evidence: evidence.slice(0, 32),
	};
}
export function readWiki(tx: SqliteReadSyncTx, scope: string, entry: string, offset: number) {
	if (memoryScopeRevoked(tx, scope)) throw new RefusalSignal("scope_unavailable");
	const row = tx.get<{ title: string; text: string; more: number }>(
		`WITH visible_page AS (
            SELECT p.title,CASE WHEN EXISTS (SELECT 1 FROM mem_entry other WHERE other.page_id=p.id AND other.status='active' AND NOT ${ownerVisible("other.audience")})
              THEN e.text ELSE p.compiled END AS body
            FROM mem_entry e JOIN mem_page p ON p.id=e.page_id AND p.scope=e.scope
            WHERE e.scope=? AND e.id=? AND e.status='active' AND ${ownerVisible("e.audience")}
        ) SELECT title,substr(body,?+1,4096) AS text,length(body)>?+4096 AS more FROM visible_page`,
		scope,
		entry,
		offset,
		offset,
	);
	if (!row) throw new RefusalSignal("not_found");
	return { title: row.title, text: row.text, next: row.more ? offset + 4096 : null };
}
export function readProof(tx: SqliteReadSyncTx, id: string, offset: number) {
	const row = tx.get<{ title: string; text: string | null; digest: string }>(
		`SELECT e.description AS title,c.bytes AS text,e.digest FROM work_evidence e LEFT JOIN work_artifact_contents c ON c.evidence=e.id WHERE e.id=? AND e.verified=1 AND e.digest IS NOT NULL AND ${ownerVisible("e.audience_json")}`,
		id,
	);
	if (!row) throw new RefusalSignal("not_found");
	if (row.text === null)
		return { title: row.title, text: `Verified evidence digest: ${row.digest}`, next: null };
	verifyEvidenceBytes(row.text, row.digest);
	const bytes = Buffer.from(row.text, "base64url");
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return { title: row.title, text: `Binary artifact · ${bytes.length} bytes`, next: null };
	}
	if (
		offset === 0 &&
		text.length <= 16384 &&
		/^(?:diff --git |--- )/u.test(text) &&
		/^@@ /mu.test(text)
	) {
		const before: string[] = [],
			after: string[] = [];
		let inHunk = false;
		for (const line of text.split("\n")) {
			if (line.startsWith("diff --git ") || line.startsWith("@@")) {
				inHunk = line.startsWith("@@");
				continue;
			}
			if (!inHunk) continue;
			if (line.startsWith("-") || line.startsWith(" ")) before.push(line.slice(1));
			if (line.startsWith("+") || line.startsWith(" ")) after.push(line.slice(1));
		}
		return {
			title: row.title,
			text: "",
			next: null,
			diff: { id, before: before.join("\n"), after: after.join("\n") },
		};
	}
	return {
		title: row.title,
		text: text.slice(offset, offset + 4096),
		next: text.length > offset + 4096 ? offset + 4096 : null,
	};
}
export function readProjectSetup(
	tx: SqliteReadSyncTx,
	scope: string,
	args: Record<string, unknown>,
) {
	const accountId = scope.startsWith("acct_")
		? scope
		: tx.get<{ account_id: string }>("SELECT account_id FROM project_meta WHERE id=?", scope)
				?.account_id;
	if (!accountId) throw new RefusalSignal("invalid_grant");
	const setupId = typeof args.id === "string" ? args.id : null;
	const binding = "json_extract(card,'$.accountId')=? AND json_extract(card,'$.issuerScope')=?";
	const directory = tx.all<{ id: string; projectId: string; name: string; state: string }>(
		`SELECT id,json_extract(card,'$.projectId') AS projectId,json_extract(card,'$.name') AS name,state FROM executive_setups WHERE ${binding} AND state IN ('active','confirmed') ORDER BY created_ms DESC,id`,
		accountId,
		scope,
	);
	const row = tx.get<{ card: string; state: string; created_ms: number }>(
		`SELECT card,state,created_ms FROM executive_setups WHERE ${binding} AND (? IS NULL OR id=?) ORDER BY created_ms DESC,rowid DESC LIMIT 1`,
		accountId,
		scope,
		setupId,
		setupId,
	);
	if (!row) return { setup: null, directory };
	const card = Schema.decodeUnknownSync(SetupCard)(JSON.parse(row.card));
	const digest = sha256Hex(row.card);
	return { directory, setup: { card, createdMs: row.created_ms, digest, state: row.state } };
}
function topologicalStageOrder(
	stages: readonly Pick<SetupProposalV2Stage, "stage" | "dependsOn">[],
): readonly StageKind[] {
	const stageSet = new Set(stages.map((s) => s.stage));
	if (stageSet.size !== stages.length)
		throw new RefusalSignal("invalid_args", { detail: "Duplicate stage in proposal DAG." });
	const inDegree = new Map<StageKind, number>(stages.map((s) => [s.stage, 0]));
	const dependents = new Map<StageKind, StageKind[]>(stages.map((s) => [s.stage, []]));
	for (const s of stages) {
		for (const dep of s.dependsOn) {
			if (!stageSet.has(dep) || dep === s.stage)
				throw new RefusalSignal("invalid_args", {
					detail: `Invalid dependency '${dep}' on stage '${s.stage}'.`,
				});
			dependents.get(dep)?.push(s.stage);
			inDegree.set(s.stage, (inDegree.get(s.stage) ?? 0) + 1);
		}
	}
	const queue = stages.filter((s) => (inDegree.get(s.stage) ?? 0) === 0).map((s) => s.stage);
	const ordered: StageKind[] = [];
	for (const current of queue) {
		ordered.push(current);
		for (const next of dependents.get(current) ?? []) {
			const remaining = (inDegree.get(next) ?? 0) - 1;
			inDegree.set(next, remaining);
			if (remaining === 0) queue.push(next);
		}
	}
	if (ordered.length !== stages.length)
		throw new RefusalSignal("invalid_args", { detail: "Stage dependsOn graph contains a cycle." });
	return ordered;
}

export function validateStageDag(
	stages: readonly Pick<SetupProposalV2Stage, "stage" | "dependsOn">[],
): void {
	topologicalStageOrder(stages);
}

function ownedPathsOverlap(a: readonly string[], b: readonly string[]): boolean {
	return a.some((p) =>
		b.some(
			(q) => p === "" || q === "" || p === q || p.startsWith(`${q}/`) || q.startsWith(`${p}/`),
		),
	);
}

export function validateSetupProposalV2(raw: unknown): SetupProposalV2 {
	const decoded = Schema.decodeUnknownOption(SetupProposalV2)(raw, { onExcessProperty: "error" });
	if (decoded._tag === "None") {
		throw new RefusalSignal("invalid_args", { detail: "Invalid SetupProposal v2 payload." });
	}
	const proposal = decoded.value;
	validateStageDag(proposal.stages);
	const stageKinds = new Set(proposal.stages.map((s) => s.stage));
	const seenRoleIds = new Set<string>();
	const writerOwnership: { readonly id: string; readonly paths: readonly string[] }[] = [];
	for (const role of proposal.roles) {
		if (seenRoleIds.has(role.id)) {
			throw new RefusalSignal("invalid_args", {
				detail: `Duplicate proposal role id '${role.id}'.`,
			});
		}
		seenRoleIds.add(role.id);
		if (
			role.roleId !== "manager" &&
			role.roleId !== "ops" &&
			!resolveRoleProfile(role.roleId, role.title !== undefined ? { title: role.title } : undefined)
		) {
			throw new RefusalSignal("invalid_role", { detail: `Unknown role '${role.roleId}'.` });
		}
		if (!stageKinds.has(role.stage)) {
			throw new RefusalSignal("invalid_args", {
				detail: `Role '${role.id}' references stage '${role.stage}' absent from stages.`,
			});
		}
		const paths = role.ownedPaths ?? [];
		const isReviewer = role.roleId === "reviewer" || role.stage === "review";
		if ((isReviewer || role.readOnly === true) && paths.length > 0) {
			throw new RefusalSignal("invalid_grant", {
				detail: `Read-only role '${role.id}' cannot claim ownedPaths.`,
			});
		}
		if (!isReviewer && role.readOnly !== true && paths.length > 0) {
			for (const peer of writerOwnership) {
				if (ownedPathsOverlap(paths, peer.paths)) {
					throw new RefusalSignal("area_conflict", {
						detail: `Role '${role.id}' ownedPaths overlap with '${peer.id}'.`,
					});
				}
			}
			writerOwnership.push({ id: role.id, paths });
		}
	}
	return proposal;
}

const ROLE_INSPECTION_MAP: Readonly<Record<string, SetupCard["inspections"][number]>> = {
	"support-lead": "support_queue",
	reviewer: "review_evidence",
	researcher: "research_sources",
	accountant: "account_reconciliation",
};

const ROLE_STAGE_DEFAULT: Readonly<Record<string, StageKind>> = {
	researcher: "research",
	"product-manager": "plan",
	designer: "design",
	"backend-engineer": "build",
	"frontend-engineer": "build",
	"full-stack-engineer": "build",
	"content-writer": "write",
	"marketing-lead": "write",
	"social-media-manager": "write",
	accountant: "analyze",
	"business-operations": "ops",
	"support-lead": "ops",
	"e-commerce-manager": "ops",
	"website-manager": "ops",
	"project-manager": "plan",
	"chief-of-staff": "plan",
	reviewer: "review",
};

function matchRequestedAuthoredRoles(
	positive: readonly string[],
	prohibited: readonly string[],
): string[] {
	const allowed = (pattern: RegExp) => !prohibited.some((part) => pattern.test(part));
	const positiveText = positive.join("\n");
	const matched: Array<{ readonly id: string; readonly index: number }> = [];
	for (const profile of AUTHORED_ROLE_PROFILES) {
		if (profile.kind === "chief" || profile.kind === "manager") continue;
		const terms = [profile.id.replaceAll("-", " "), profile.title, ...profile.synonyms];
		if (profile.id === "support-lead") terms.push("support", "customer service");
		if (profile.id === "reviewer") terms.push("verify", "backup", "audit");
		if (profile.id === "researcher") terms.push("investigate", "survey");
		if (profile.id === "accountant")
			terms.push("accounting", "reconcile", "expenses", "bookkeeping");
		if (profile.id === "backend-engineer") terms.push("implement", "backend", "software");
		if (profile.id === "designer") terms.push("prototype", "mockup");
		if (profile.id === "content-writer") terms.push("copy", "docs", "documentation");
		const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
		const re = new RegExp(`\\b(?:${escaped.join("|")})\\b`, "iu");
		const hit = allowed(re)
			? positive.map((part) => re.exec(part)).find((m): m is RegExpExecArray => m !== null)
			: undefined;
		if (hit) {
			const idx = re.exec(positiveText)?.index ?? 0;
			matched.push({ id: profile.id, index: idx });
		}
	}
	return matched.sort((a, b) => a.index - b.index).map((m) => m.id);
}

function setupName(goal: string) {
	const sentence = Array.from((goal.split(/[.!?\n]/u)[0] || goal).trim());
	if (sentence.length <= 80) return sentence.join("");
	const head = sentence.slice(0, 79).join("");
	const cut = head.search(/\s+\S*$/u);
	return `${(cut > 0 ? head.slice(0, cut) : head).replace(/[\s,;:–—-]+$/u, "")}…`;
}
export function projectSetup(
	tx: SqliteSyncTx,
	scope: string,
	seat: typeof RoomSeat.Type,
	op: string,
	args: Record<string, unknown>,
	now: number,
) {
	if (op !== "room_setup_preview" && op !== "room_setup_confirm" && op !== "room_setup_complete")
		return readProjectSetup(tx, scope, args);
	const accountId = scope.startsWith("acct_")
		? scope
		: tx.get<{ account_id: string }>("SELECT account_id FROM project_meta WHERE id=?", scope)
				?.account_id;
	if (!accountId) throw new RefusalSignal("invalid_grant");
	if (op === "room_setup_preview") {
		const { goal, models, profile, lectureConsent, baseBranch } = Schema.decodeUnknownSync(
			Schema.Struct({
				lectureConsent: Schema.optionalKey(SetupLectureConsent),
				goal: Schema.NonEmptyString.check(Schema.isMaxLength(4096)),
				profile: SetupCard.fields.profile,
				baseBranch: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(160))),
				models: Schema.Struct({
					manager: Schema.NonEmptyString,
					ops: Schema.NonEmptyString,
					specialist: Schema.optionalKey(Schema.NonEmptyString),
				}),
			}),
		)(args);
		const text = goal.trim();
		if (!text) throw new RefusalSignal("invalid_args");
		const key = sha256Hex(
			canonicalJson([
				accountId,
				scope,
				text,
				models,
				profile,
				...(baseBranch ? [baseBranch] : []),
				...(lectureConsent ? [lectureConsent] : []),
			]),
		);
		const id = (role: string) =>
			"0" +
			sha256Hex(canonicalJson([key, role]))
				.slice(0, 25)
				.toUpperCase();
		const proposalV2 = Schema.decodeUnknownOption(SetupProposalV2)(args.proposal);
		const proposalV1 =
			proposalV2._tag === "None"
				? Schema.decodeUnknownOption(SetupProposal)(args.proposal)
				: ({ _tag: "None" } as const);
		const segments = text.split(/[.!?;\n]+|\s+but\s+|,\s*(?=(?:never|do not|don't)\b)/iu);
		const prohibited = segments.filter((part) =>
			/\b(?:do not|don't|never|without|no)\b/iu.test(part),
		);
		const positive = segments.filter((part) => !prohibited.includes(part));
		const allowed = (pattern: RegExp) => !prohibited.some((part) => pattern.test(part));
		const requestedIds =
			proposalV2._tag === "Some"
				? validateSetupProposalV2(proposalV2.value).roles.map((r) => r.roleId)
				: matchRequestedAuthoredRoles(positive, prohibited);
		const clarifications = new Set<string>();
		const omittedAuthority = positive.flatMap((sentence) =>
			/\b(?:auto[- ]?rsvp|authorize|preauthorize|purchase|spend|budget|pay|reserve)\b|[$£€]\d/iu.test(
				sentence,
			)
				? [sentence.trim()]
				: [],
		);
		const words: Record<string, number> = {
			one: 1,
			two: 2,
			three: 3,
			four: 4,
			five: 5,
			six: 6,
			seven: 7,
			eight: 8,
			nine: 9,
			ten: 10,
			twelve: 12,
			twenty: 20,
			thirty: 30,
		};
		const topics = [
			["backup_proof", /\bbackups?\b/iu],
			["ferrite_metrics", /\bmetrics\b/iu],
			["launch_board", /\blaunch\s+board\b/iu],
			["sentiment", /\bsentiment\b/iu],
			["inventory", /\b(?:inventory|stock|discounts?)\b/iu],
			["lectures", /\blectures?\b/iu],
			["vacancies", /\b(?:vacancies|job search)\b/iu],
			["venues", /\bvenues?\b/iu],
			["weather", /\bweather\b/iu],
			["transport", /\b(?:rail|transport)\b/iu],
			["calendar", /\bcalendar\b/iu],
			["email", /\b(?:email|inbox)\b/iu],
			["stores", /\bstores?\b/iu],
			["dhl", /\bdhl\b/iu],
			["returns", /\breturns\b/iu],
		] as const;
		const watches: Array<SetupCard["watches"][number]> = [];
		const unitMinutes: Record<string, number> = { minute: 1, hour: 60, day: 1440 };
		const namedMinutes: Record<string, number> = { hourly: 60, weekly: 10080, daily: 1440 };
		const cadence = (clause: string) => {
			const values = Array.from(
				clause
					.toLowerCase()
					.matchAll(
						/\bevery\s+(\d+|[a-z]+)\s*(minute|hour|day)s?\b|\b(twice (?:a day|daily)|daily|hourly|weekly)\b/giu,
					),
				([, amount, unit, named]) => {
					if (amount !== undefined && unit !== undefined) {
						const multiplier = unitMinutes[unit];
						if (multiplier === undefined) throw new Error(`Unexpected cadence unit: ${unit}`);
						return (words[amount] ?? Number(amount)) * multiplier;
					}
					return (named !== undefined ? namedMinutes[named] : undefined) ?? 720;
				},
			);
			if (
				new Set(values).size > 1 ||
				values.some((v) => !Number.isSafeInteger(v) || v < 1 || v > 10080)
			)
				return null;
			return values[0];
		};
		for (const sentence of positive) {
			const clauses = sentence.split(
				/\s+(?:and|then)\s+(?=(?:check|read|watch|verify|monitor|review|inspect|track)\b)/iu,
			);
			for (const clause of clauses.flatMap((part) => {
				const groups: string[] = [];
				for (const phrase of part.split(/\s+and\s+/iu)) {
					const previous = groups.at(-1);
					if (
						previous === undefined ||
						(cadence(previous) !== undefined && topics.some(([, pattern]) => pattern.test(phrase)))
					)
						groups.push(phrase);
					else groups[groups.length - 1] = `${previous} and ${phrase}`;
				}
				return groups;
			})) {
				const times = [
					...new Set(
						Array.from(
							clause.matchAll(/\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(am|pm)\b/giu),
							([, hours, minutes, meridiem]) =>
								((Number(hours) % 12) + (meridiem?.toLowerCase() === "pm" ? 12 : 0)) * 60 +
								Number(minutes ?? 0),
						),
					),
				].sort((a, b) => a - b);
				const cadenceMinutes = cadence(clause);
				const intervalMinutes =
					times.length && cadenceMinutes === undefined ? 1440 : cadenceMinutes;
				const limits = Array.from(
					clause.matchAll(/\b(?:at most|up to)\s+(\d+)\s+(?:records|results|items)\b/giu),
					(m) => Number(m[1]),
				);
				const limit = limits[0] ?? 8;
				if (new Set(limits).size > 1 || limit < 1 || limit > 16)
					throw new RefusalSignal("invalid_args");
				for (const [domain, pattern] of topics) {
					const cited =
						proposalV1._tag === "Some" &&
						proposalV1.value.watches.find(
							(w) => w.domain === domain && clause.includes(w.source) && w.source.trim().length > 0,
						);
					const grounded =
						cited &&
						!prohibited.length &&
						/\b(?:check|read|watch|verify|monitor|review|inspect|track)\b/iu.test(clause) &&
						!topics.some(([other, re]) => other !== domain && re.test(cited.source));
					if (!allowed(pattern) || !(pattern.test(clause) || grounded)) continue;
					if (
						!intervalMinutes ||
						(times.length && cadenceMinutes !== undefined && cadenceMinutes !== 1440)
					) {
						clarifications.add(
							"How often should Home check " +
								domain.replaceAll("_", " ") +
								"? Specify an interval or daily clock times in UTC.",
						);
						continue;
					}
					const existing = watches.find((w) => w.domain === domain);
					if (
						existing &&
						(existing.intervalMinutes !== intervalMinutes || existing.limit !== limit)
					)
						clarifications.add(`Please give one schedule for ${domain.replaceAll("_", " ")}.`);
					if (!existing) {
						const filters: Array<{
							attribute: string;
							test: "eq" | "lte";
							value: string | number;
						}> = [];
						for (const attribute of ["size", "taste"]) {
							const value = new RegExp(`\\b${attribute}\\s+([a-z0-9-]{1,32})`, "iu").exec(
								clause,
							)?.[1];
							if (value) filters.push({ attribute, test: "eq", value });
						}
						const budget =
							/\b(?:under|budget(?: of)?|up to)\s*([$£€])([0-9]+(?:\.[0-9]{1,2})?)/u.exec(clause);
						if (budget)
							filters.push(
								{
									attribute: domain === "venues" ? "deposit" : "price",
									test: "lte",
									value: Math.round(Number(budget[2]) * 100),
								},
								{
									attribute: "currency",
									test: "eq",
									value: budget[1] === "$" ? "USD" : budget[1] === "£" ? "GBP" : "EUR",
								},
							);
						watches.push({
							domain,
							...(times.length ? { timesUtc: times } : {}),
							intervalMinutes,
							limit,
							...(filters.length ? { filters } : {}),
						});
					}
				}
			}
		}
		const validatedProposal =
			proposalV1._tag === "Some" &&
			text.includes(proposalV1.value.name) &&
			proposalV1.value.watches.length === watches.length &&
			watches.every((w) =>
				proposalV1.value.watches.some(
					(candidate) =>
						candidate.domain === w.domain &&
						candidate.intervalMinutes === w.intervalMinutes &&
						positive.some((part) => part.includes(candidate.source)) &&
						(!prohibited.length ||
							topics.some(([domain, re]) => domain === w.domain && re.test(candidate.source))),
				),
			)
				? proposalV1.value
				: undefined;
		if (
			lectureConsent &&
			(!watches.some((w) => w.domain === "lectures") ||
				lectureConsent.expiresMs <= now ||
				prohibited.some((part) => /rsvp|reserve|register|book/iu.test(part)))
		)
			throw new RefusalSignal("invalid_grant");
		const v2 = proposalV2._tag === "Some" ? validateSetupProposalV2(proposalV2.value) : undefined;
		const effectiveRoles = v2
			? [
					...(v2.roles.some((r) => r.roleId === "manager" || r.roleId === "project-manager")
						? []
						: [
								{
									role: "manager" as const,
									idSeed: "manager",
									stage: "plan" as const,
									readOnly: false,
									ownedPaths: [] as string[],
								},
							]),
					{
						role: "ops" as const,
						idSeed: "ops",
						stage: "ops" as const,
						readOnly: false,
						ownedPaths: [] as string[],
					},
					...v2.roles.map((r) => ({
						role: r.roleId,
						idSeed: r.id,
						stage: r.stage,
						readOnly: r.readOnly ?? (r.roleId === "reviewer" || r.stage === "review"),
						ownedPaths: r.ownedPaths ?? [],
						model: r.model,
						harness: r.harness,
					})),
				]
			: (["manager", "ops", ...requestedIds] as const).map((role) => ({
					role,
					idSeed: role,
					stage: (ROLE_STAGE_DEFAULT[role] ?? "build") as StageKind,
					readOnly: role === "reviewer",
					ownedPaths: [] as string[],
				}));
		const effectiveBaseBranch = v2?.baseBranch ?? baseBranch;
		const preview = Schema.decodeUnknownSync(SetupCard)({
			...(lectureConsent ? { lectureConsent } : {}),
			...(clarifications.size ? { clarifications: [...clarifications] } : {}),
			...(omittedAuthority.length ? { omittedAuthority } : {}),
			...(effectiveBaseBranch ? { baseBranch: effectiveBaseBranch } : {}),
			...(v2 ? { stages: v2.stages } : {}),
			watches: validatedProposal
				? validatedProposal.watches.map((c) => watches.find((w) => w.domain === c.domain))
				: watches,
			id: key,
			projectId: Schema.decodeUnknownSync(SetupCard.fields.projectId)(`proj_${id("project")}`),
			name: v2?.name ?? validatedProposal?.name ?? setupName(text),
			accountId,
			issuerScope: scope,
			goal: text,
			inspections: [
				...new Set([
					"mission_progress",
					...requestedIds.map((r) => ROLE_INSPECTION_MAP[r] ?? "review_evidence"),
					...(watches.some((w) => w.domain === "backup_proof") ? ["backup_proof"] : []),
				]),
			],
			host: seat.host,
			profile,
			roles: effectiveRoles.map((entry) => ({
				role: entry.role,
				thread: `thr_${id(entry.idSeed)}`,
				family:
					("model" in entry && entry.model) ||
					(entry.role === "manager" || entry.role === "ops"
						? models[entry.role]
						: (models.specialist ?? models.manager)),
				stage: entry.stage,
				...("harness" in entry && entry.harness ? { harness: entry.harness } : {}),
				...(entry.ownedPaths.length > 0 ? { ownedPaths: entry.ownedPaths } : {}),
				...(entry.readOnly ? { readOnly: true } : {}),
				...(effectiveBaseBranch ? { baseBranch: effectiveBaseBranch } : {}),
			})),
			sweepMinutes: 5,
			idleMinutes: 45,
			spendMinor: 0,
			externalActions: "owner_approval",
		});
		tx.run(
			"INSERT OR IGNORE INTO executive_setups(id,seat,card,state,created_ms) VALUES(?,?,?,'preview',?)",
			key,
			canonicalJson(seat),
			canonicalJson(preview),
			now,
		);
		args = { id: key };
	}
	const setupId = typeof args.id === "string" ? args.id : null;
	const binding = "json_extract(card,'$.accountId')=? AND json_extract(card,'$.issuerScope')=?";
	const directory = tx.all<{ id: string; projectId: string; name: string; state: string }>(
		`SELECT id,json_extract(card,'$.projectId') AS projectId,json_extract(card,'$.name') AS name,state FROM executive_setups WHERE ${binding} AND state IN ('active','confirmed') ORDER BY created_ms DESC,id`,
		accountId,
		scope,
	);
	const row = tx.get<{ card: string; state: string; created_ms: number }>(
		`SELECT card,state,created_ms FROM executive_setups WHERE ${binding} AND (? IS NULL OR id=?) ORDER BY created_ms DESC,rowid DESC LIMIT 1`,
		accountId,
		scope,
		setupId,
		setupId,
	);
	if (!row) return { setup: null, directory };
	const card = Schema.decodeUnknownSync(SetupCard)(JSON.parse(row.card));
	const digest = sha256Hex(row.card);
	if (op !== "room_setup_confirm" && op !== "room_setup_complete")
		return { directory, setup: { card, createdMs: row.created_ms, digest, state: row.state } };
	if (card.clarifications?.length) throw new RefusalSignal("invalid_args");
	if (args.id !== card.id || args.digest !== digest) throw new RefusalSignal("stale_version");
	if (op === "room_setup_complete" && row.state === "preview")
		throw new RefusalSignal("stale_state");
	const state = op === "room_setup_complete" || row.state === "active" ? "active" : "confirmed";
	tx.run("UPDATE executive_setups SET state=? WHERE id=?", state, card.id);
	return { setup: { card, createdMs: row.created_ms, digest, state } };
}
