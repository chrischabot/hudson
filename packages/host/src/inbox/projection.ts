import type { HomeDecision, HomeInboxFacts, HomeMission, HomeWork } from "@hudson/project/inbox";
import type { AgentHold } from "@hudson/protocol/agents";
import type {
	InboxAction,
	InboxActor,
	InboxEvidence,
	InboxItem,
	InboxItem as InboxItemSchema,
	InboxKind,
	InboxProposal,
	InboxUpdate as InboxUpdateSchema,
} from "@hudson/protocol/ssp/inbox";
import { asRecord } from "../call-support.ts";
import { approvalWords, effectEvidence } from "./approvals.ts";
import { changeItem } from "./changes.ts";
import { decisionItemId, evidenceOf, proposalOf, viewArtifacts } from "./proposal.ts";
import { type RankFacts, rankOf } from "./rank.ts";

const HARNESS_NAMES: Readonly<Record<string, string>> = {
	native: "Hudson",
	codex: "Codex",
	claude: "Claude Code",
	antigravity: "Antigravity",
};
const BACKSTAGE = new Set([
	"ops",
	"dream",
	"mission",
	"quarantined_reader",
	"investigator",
	"reviewer",
	"helper",
	"staff",
]);
const FRONT = new Set(["chief", "manager", "project-manager"]);
const CLOSED_WINDOW_MS = 30 * 86_400_000;

export interface ThreadFacts {
	readonly threadId: string;
	readonly projectId: string | null;
	readonly kind: string;
	readonly role: string;
	readonly harness: string;
	readonly title: string;
	readonly lifecycle: string;
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly summary: Readonly<Record<string, unknown>>;
	readonly interactions: readonly Readonly<Record<string, unknown>>[];
}

export interface HomeFacts {
	readonly scope: string;
	readonly projectId: string | null;
	readonly facts: HomeInboxFacts;
}

type Declared<F extends Readonly<Record<string, { readonly Type: unknown }>>> = {
	readonly [K in keyof F]: F[K]["Type"];
};

export type DraftItem = Omit<
	Declared<typeof InboxItemSchema.fields>,
	"unseen" | "snoozedUntil" | "priority"
> & {
	readonly rank: RankFacts;
	readonly legacyId: string | null;
	readonly body: readonly string[];
	readonly evidence: readonly InboxEvidence[];
	readonly action: InboxAction | null;
	readonly sourceHref: string | null;
	readonly threadId: string | null;
	readonly artifacts?: readonly string[];
	readonly missionId?: string | null;
	readonly change?: HomeInboxFacts["changes"][number]["job"];
	readonly shared?: HomeInboxFacts["shared"][number]["view"];
	readonly proposal?: InboxProposal;
	readonly instruction?: NonNullable<HomeDecision["instruction"]>;
	readonly aliases?: readonly string[];
	readonly settled?: { readonly answer: string | null; readonly by: string | null };
};

export type DraftUpdate = Omit<Declared<typeof InboxUpdateSchema.fields>, "muted" | "unseen"> &
	Pick<InboxUpdateSchema, "muted">;

export const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
export const count = (value: unknown, fallback: number): number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
const paragraphs = (value: string): readonly string[] =>
	value
		.split(/\n{2,}/u)
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
export const firstLine = (value: string, limit = 120): string => {
	const line = value.split("\n", 1)[0]?.trim() ?? "";
	return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
};

const plain = (value: string) =>
	value
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
export const harnessName = (harness: string): string => HARNESS_NAMES[harness] ?? harness;

const threadActor = (thread: ThreadFacts): InboxActor => ({
	kind: FRONT.has(thread.role)
		? thread.role === "chief"
			? "chief"
			: "manager"
		: thread.role === "mission" || thread.role === "ops"
			? "orchestrator"
			: "agent",
	name: FRONT.has(thread.role)
		? thread.role === "chief"
			? "Chief"
			: "Product manager"
		: harnessName(thread.harness),
	harness: thread.harness,
	threadId: thread.threadId as InboxActor["threadId"],
});

const seatActor = (home: HomeFacts): InboxActor => ({
	kind: home.projectId === null ? "chief" : "manager",
	name: home.projectId === null ? "Chief" : "Product manager",
	harness: "native",
	threadId: (home.facts.seat?.thread ?? null) as InboxActor["threadId"],
});

const FORMS: Readonly<
	Record<
		string,
		{
			readonly kind: InboxKind;
			readonly form: "question" | "approval" | "payment" | "plan_review" | "secret" | "form";
		}
	>
> = {
	question: { kind: "question", form: "question" },
	decision: { kind: "question", form: "question" },
	approval: { kind: "approval", form: "approval" },
	"policy.confirm": { kind: "approval", form: "approval" },
	"payment.approve": { kind: "payment", form: "payment" },
	plan_review: { kind: "plan_review", form: "plan_review" },
	elicitation: { kind: "form", form: "form" },
	"mcp.elicitation": { kind: "form", form: "form" },
};

const STATUS: Readonly<Record<InboxKind, string>> = {
	question: "Question for you",
	approval: "Approval needed",
	payment: "Payment to approve",
	plan_review: "Plan to review",
	secret: "Needs a secret",
	form: "Needs details",
	decision: "Decision needed",
	failure: "Stopped",
	mission: "In progress",
	work: "In progress",
	thread: "In progress",
	review: "Ready to review",
};

const threadHref = (threadId: string, interactionId?: string) =>
	`/t/${encodeURIComponent(threadId)}${interactionId ? `?i=${encodeURIComponent(interactionId)}` : ""}`;
export const scopeHref = (projectId: string | null) =>
	projectId === null ? "/chief" : `/p/${encodeURIComponent(projectId)}`;

const outcomeText: Readonly<Record<string, string>> = {
	allow_once: "Approved once",
	allow_always: "Approved, and from now on",
	deny: "Declined",
	owner_limit_override: "Approved above your limit",
};

function interactionOutcome(record: Readonly<Record<string, unknown>>): string {
	if (record.status === "expired") return "Expired before an answer";
	if (record.status === "cancelled") return "No longer needed";
	const resolution = asRecord(record.resolution);
	return outcomeText[text(resolution.decision)] ?? "Answered";
}

export function interactionItems(
	thread: ThreadFacts,
	hostId: string,
	projectName: string | null,
	now: number,
): readonly DraftItem[] {
	return thread.interactions.flatMap((record): DraftItem[] => {
		const id = text(record.id);
		if (!id) return [];
		const payload = asRecord(record.payload);
		const rawKind = text(payload.kind);
		const form =
			FORMS[rawKind] ??
			(rawKind.includes("secret") || rawKind.includes("credential")
				? { kind: "secret" as const, form: "secret" as const }
				: { kind: "approval" as const, form: "approval" as const });
		const open = record.status === "open";
		const updatedAt = count(record.updatedAtMs, thread.updatedAt);
		const settledAt = count(record.resolvedAtMs, updatedAt);
		if (!open && settledAt < now - CLOSED_WINDOW_MS) return [];
		const readyAt = count(record.createdMs, updatedAt);
		const patterns = Array.isArray(payload.patterns)
			? payload.patterns.filter((p): p is string => typeof p === "string")
			: [];
		const title = text(payload.title) || patterns.join(", ");
		const name = text(thread.title) || projectName || "Untitled conversation";
		const expiresAt = typeof payload.expiresAt === "number" ? payload.expiresAt : null;
		const preview = asRecord(asRecord(payload.preview).payload);
		const reason = text(payload.reason);
		const body = [...paragraphs(text(payload.body)), ...(reason ? [reason] : [])];
		const consequential = form.form !== "question" && form.form !== "form";
		return [
			{
				itemId: id,
				legacyId: id,
				revision: open ? updatedAt : settledAt,
				tab: open ? "needs_you" : "closed",
				kind: form.kind,
				actor: threadActor(thread),
				sources: [thread.harness],
				subject: firstLine(name),
				ask: title || "This request arrived without a question.",
				status: open ? STATUS[form.kind] : interactionOutcome(record),
				scope: (thread.projectId ?? null) as InboxItem["scope"],
				projectId: thread.projectId as InboxItem["projectId"],
				projectName,
				hostId: hostId as InboxItem["hostId"],
				readyAt,
				updatedAt: open ? updatedAt : settledAt,
				deadlineAt: open ? expiresAt : null,
				blocks: payload.wait === false ? 0 : 1,
				disposition: open ? null : interactionOutcome(record),
				rank: {
					actionable: open,
					optional: payload.urgency === "whenever",
					harm: false,
					reviewAssigned: form.kind === "plan_review",
					blocks: payload.wait === false ? 0 : 1,
					deadlineAt: expiresAt,
					waitingSince: readyAt,
				},
				body,
				evidence:
					text(preview.body).length > 0
						? [
								{
									kind: "source",
									label: text(payload.tool) || "What it wants to run",
									detail: text(preview.body),
									state: "reported",
									at: readyAt,
									source: id,
								},
							]
						: [],
				action: open
					? {
							kind: "interaction",
							threadId: thread.threadId,
							interactionId: id,
							revision: count(record.revision, 1),
							form: form.form,
							payload: payload as Extract<InboxAction, { kind: "interaction" }>["payload"],
							consequential,
						}
					: null,
				sourceHref: threadHref(thread.threadId, id),
				threadId: thread.threadId,
			},
		];
	});
}

const DECISION_OUTCOME: Readonly<Record<HomeDecision["state"], string>> = {
	open: "Decision needed",
	answered: "Decided",
	defaulted: "Decided by default",
	withdrawn: "No longer needed",
	escalated: "Passed on",
};

const requestId = ({ asks, id }: HomeDecision) => (asks === null ? id : `effect:${asks.key}`);

// invariant(mission-control-05): an approval is issued again when the work that needs it moves from a quick run to a mission. For the person it stays the same request, with its place, its age and their draft.
function sameRequests(decisions: readonly HomeDecision[]) {
	const requests = new Map<string, HomeDecision[]>();
	for (const decision of decisions.toSorted((a, b) => b.createdAt - a.createdAt)) {
		const id = requestId(decision);
		requests.set(id, [...(requests.get(id) ?? []), decision]);
	}
	const latest = new Map(
		[...requests.values()].map(([decision, ...earlier]) => [decision, earlier]),
	);
	return decisions.flatMap((decision) => {
		const earlier = latest.get(decision);
		return earlier ? [{ decision, earlier }] : [];
	});
}

const UNDERWAY: Partial<Record<NonNullable<HomeDecision["effect"]>["state"], string>> = {
	waiting: "Approved. Waiting to happen",
	checking: "Checking whether it happened",
};
const settledHow = ({ instruction, state }: HomeDecision) =>
	instruction === null
		? DECISION_OUTCOME[state]
		: instruction.refused
			? "Not covered by your instruction"
			: "Settled by your instruction";

export function decisionItems(home: HomeFacts, hostId: string, now: number): readonly DraftItem[] {
	return sameRequests(home.facts.decisions).map(({ decision, earlier }): DraftItem => {
		const expiry = decision.card?.approval?.terms.expiresMs ?? null;
		const expired = expiry !== null && expiry <= now;
		const open = decision.state === "open" && !expired;
		const { held } = decision.facts;
		const asking = open && held === null;
		const recommended =
			decision.recommendation === null ? -1 : decision.options.indexOf(decision.recommendation);
		const mission = home.facts.missions.find((m) => m.id === decision.missionId);
		const effect = decision.effect;
		const pending = effect ? UNDERWAY[effect.state] : undefined;
		const outcome = expired
			? "Expired before an answer"
			: decision.answer
				? `${settledHow(decision)}: ${decision.answer}${effect?.state === "failed" ? ". It didn’t happen" : ""}`
				: DECISION_OUTCOME[decision.state];
		const { support } = decision;
		const said = new Set([decision.question, support?.title ?? "", ...decision.options].map(plain));
		const shown = [
			...new Set([
				...viewArtifacts(decision),
				...(support?.evidence ?? []).flatMap((proof) => proof.artifact ?? []),
				...decision.facts.sources.flatMap((source) => source.digest ?? []),
			]),
		];
		const proposal = proposalOf(home.scope, decision);
		const terms = approvalWords(decision);
		const body = [
			...(terms?.body ?? []),
			...(held
				? [`“${held.title}” was settled${held.answer ? `: ${held.answer}` : ""}. ${held.reason}`]
				: []),
			...(support?.context ?? []).filter((part) => !said.has(plain(part))),
			...(decision.recommendation && recommended < 0 ? paragraphs(decision.recommendation) : []),
			...(decision.note ? paragraphs(decision.note) : []),
		];
		const deadlineAt = expiry ?? decision.defaultAt;
		const action: InboxAction | null =
			asking && decision.card && decision.digest && home.facts.seat
				? {
						kind: "decision",
						scope: home.scope,
						seat: home.facts.seat,
						card: decision.card,
						digest: decision.digest,
						recommended: recommended >= 0 ? recommended : null,
						consequential: decision.card.approval !== null,
					}
				: asking
					? {
							kind: "open",
							href: scopeHref(home.projectId),
							label: "Open the conversation",
						}
					: null;
		return {
			itemId: decisionItemId(home.scope, requestId(decision)),
			legacyId: `decision:${decision.id}`,
			revision: earlier
				.filter(({ asks }) => asks?.action !== decision.asks?.action)
				.reduce((sum, { version }) => sum + version, decision.version),
			tab: asking ? "needs_you" : open || pending ? "in_progress" : "closed",
			kind: "decision",
			actor: seatActor(home),
			sources: mission?.sources ?? [],
			subject:
				support?.title ??
				terms?.subject ??
				(firstLine(mission?.brief ?? "") || firstLine(decision.question)),
			ask: terms?.ask ?? decision.question,
			status: asking ? "Decision needed" : open ? "Being updated" : (pending ?? outcome),
			scope: home.scope as InboxItem["scope"],
			projectId: home.projectId as InboxItem["projectId"],
			projectName: home.projectId === null ? null : home.facts.name,
			hostId: hostId as InboxItem["hostId"],
			readyAt: Math.min(decision.createdAt, ...earlier.map(({ createdAt }) => createdAt)),
			updatedAt: decision.updatedAt,
			deadlineAt: open ? deadlineAt : null,
			blocks: decision.waiters,
			disposition: open || pending ? null : outcome,
			rank: {
				actionable: asking,
				optional: false,
				harm: false,
				reviewAssigned: false,
				blocks: decision.waiters,
				deadlineAt,
				waitingSince: decision.createdAt,
			},
			body,
			evidence: [
				...(support?.evidence ?? []).map(
					(proof): InboxEvidence => ({
						kind: ["passed", "reported"].includes(proof.outcome) ? "result" : "exception",
						label: proof.label,
						detail: proof.detail ?? "",
						state: proof.outcome === "passed" ? "reported" : proof.outcome,
						at: proof.observedAtMs ?? null,
						source: decision.askerId,
						...(proof.artifact ? { digest: proof.artifact } : {}),
					}),
				),
				...evidenceOf(decision.facts.sources),
				...effectEvidence(decision),
				...(mission ? missionEvidence(mission) : []),
			],
			action,
			sourceHref: scopeHref(home.projectId),
			threadId: home.facts.seat?.thread ?? null,
			artifacts: shown.length > 0 ? shown : (mission?.artifacts ?? []),
			missionId: decision.missionId,
			...(decision.asks === null
				? {}
				: { aliases: [decision, ...earlier].map(({ id }) => decisionItemId(home.scope, id)) }),
			...(proposal ? { proposal } : {}),
			...(decision.instruction ? { instruction: decision.instruction } : {}),
			settled: { answer: decision.answer, by: decision.answeredBy },
		};
	});
}

const missionEvidence = (mission: HomeMission): readonly InboxEvidence[] =>
	mission.failed === 0
		? []
		: [
				{
					kind: "exception",
					label: `${mission.failed} of ${mission.members} pieces did not finish`,
					detail: "",
					state: "failed",
					at: mission.updatedAt,
					source: mission.id,
				},
			];

const BLOCKED: Readonly<
	Partial<Record<AgentHold, (agent: string) => { readonly ask: string; readonly status: string }>>
> = {
	sign_in: (agent) => ({
		ask: `${agent} needs you to sign in before it can start.`,
		status: "Sign-in needed",
	}),
	limited: (agent) => ({
		ask: `${agent} has used up its plan for now. Wait for it, or choose another agent.`,
		status: "Plan limit reached",
	}),
	missing: (agent) => ({
		ask: `${agent} isn’t available on the computer this needs.`,
		status: "Agent not available",
	}),
	model: (agent) => ({
		ask: `${agent} doesn’t offer the model you asked for.`,
		status: "Model not available",
	}),
	effort: (agent) => ({
		ask: `${agent} doesn’t offer the effort you asked for.`,
		status: "Effort not available",
	}),
};

const missionLive = (state: string) => ["reserved", "running", "waiting"].includes(state);

export function missionItems(home: HomeFacts, hostId: string): readonly DraftItem[] {
	const open = home.facts.decisions.filter((decision) => decision.state === "open");
	const asking = new Set(open.map((decision) => decision.missionId));
	const changes = new Map(home.facts.changes.map(({ job, missionId }) => [missionId, job]));
	return home.facts.missions.flatMap((mission): DraftItem[] => {
		if (mission.state === "superseded" || asking.has(mission.id)) return [];
		const change = changes.get(mission.id);
		const live = missionLive(mission.state);
		const blocked = live && !change ? mission.blocked : null;
		const held = live ? mission.startsWhen : null;
		const problem = blocked && BLOCKED[blocked.hold]?.(harnessName(blocked.harness));
		const failed = mission.outcome === "failed";
		const outcome =
			mission.state === "cancelled" || mission.outcome === "cancelled"
				? "Stopped"
				: failed
					? "Did not finish"
					: mission.outcome === "partial"
						? "Partly finished"
						: "Finished";
		const progress =
			mission.members > 0
				? `${mission.finished} of ${mission.members} ready`
				: held
					? "Not started"
					: "Getting started";
		const item: DraftItem = {
			itemId: `mission:${home.scope}/${mission.id}`,
			legacyId: null,
			revision: mission.revision,
			tab: problem ? "needs_you" : live ? "in_progress" : "closed",
			kind: "mission",
			actor: {
				kind: "orchestrator",
				name: "Hudson",
				harness: "native",
				threadId: mission.threadId as InboxActor["threadId"],
			},
			sources: mission.sources,
			subject: firstLine(mission.brief),
			ask:
				problem?.ask ??
				(live
					? held
						? `Starts when ${held.name ? `“${held.name}”` : "other work"} confirms: ${firstLine(held.question, 200)}`
						: mission.questions > 0
							? "A worker asked Hudson a question."
							: mission.state === "waiting"
								? "The team is working."
								: "Hudson is working on this."
					: firstLine(mission.summary ?? outcome, 240)),
			status: problem?.status ?? (live ? progress : outcome),
			scope: home.scope as InboxItem["scope"],
			projectId: home.projectId as InboxItem["projectId"],
			projectName: home.projectId === null ? null : home.facts.name,
			hostId: hostId as InboxItem["hostId"],
			readyAt: mission.createdAt,
			updatedAt: mission.updatedAt,
			deadlineAt: live ? mission.deadlineAt : null,
			blocks: 0,
			disposition: live ? null : outcome,
			rank: { ...idle(mission.createdAt), actionable: Boolean(problem) },
			body: [
				...paragraphs(mission.summary || mission.brief).filter(
					(part) => plain(part) !== plain(firstLine(mission.brief)),
				),
				...mission.risks.map((risk) => `Risk: ${risk}`),
			],
			evidence: missionEvidence(mission),
			action:
				blocked?.hold === "sign_in"
					? { kind: "open", href: "/settings/models", label: "Sign in" }
					: null,
			sourceHref: threadHref(mission.threadId),
			threadId: mission.threadId,
			artifacts: mission.artifacts,
			missionId: mission.id,
		};
		return [change ? changeItem(home, mission, change, item) : item];
	});
}

const WORK_STATUS: Readonly<Record<string, string>> = {
	queued: "Waiting to start",
	in_progress: "In progress",
	in_review: "In review",
	closed: "Finished",
	accepted: "Accepted",
	cancelled: "Stopped",
};
const workDone = (status: string) => ["closed", "accepted", "cancelled"].includes(status);

function workEvidence(work: HomeWork): readonly InboxEvidence[] {
	return [
		...work.reviews.map((review): InboxEvidence => {
			const stale = review.revision !== work.revision;
			const rejected = review.disposition === "changes_requested";
			const caveated = review.disposition === "approved_with_caveats";
			return {
				kind: (rejected || caveated) && !stale ? "exception" : "review",
				label: stale
					? "A review of an earlier version"
					: rejected
						? "A reviewer disagreed"
						: caveated
							? "Approved, with a caveat"
							: "Independently reviewed",
				detail: [...review.findings, ...review.caveats].join("\n"),
				state: stale ? "stale" : rejected ? "failed" : "observed",
				at: review.at,
				source: review.reviewer,
			};
		}),
		...work.evidence.map(
			(entry): InboxEvidence => ({
				kind: "result",
				label: entry.label,
				detail: entry.locator,
				state: entry.verified ? "observed" : "reported",
				at: entry.at,
				source: entry.locator,
				...(entry.digest ? { digest: entry.digest } : {}),
			}),
		),
	].sort((a, b) => Number(b.kind === "exception") - Number(a.kind === "exception"));
}

export function workItems(
	home: HomeFacts,
	hostId: string,
	harnessOf: (threadId: string) => string | undefined,
): readonly DraftItem[] {
	return home.facts.work.map((work): DraftItem => {
		const done = workDone(work.status);
		const harness = (work.threadId && harnessOf(work.threadId)) || "native";
		const status = WORK_STATUS[work.status] ?? "In progress";
		return {
			itemId: `work:${home.scope}/${work.id}`,
			legacyId: null,
			revision: work.version,
			tab: done ? "closed" : "in_progress",
			kind: "work",
			actor: {
				kind: "agent",
				name: harnessName(harness),
				harness,
				threadId: work.threadId as InboxActor["threadId"],
			},
			sources: [harness],
			subject: firstLine(work.title),
			ask: firstLine(work.headline ?? work.waitReason ?? status, 240),
			status,
			scope: home.scope as InboxItem["scope"],
			projectId: home.projectId as InboxItem["projectId"],
			projectName: home.facts.name,
			hostId: hostId as InboxItem["hostId"],
			readyAt: work.createdAt,
			updatedAt: work.updatedAt,
			deadlineAt: null,
			blocks: 0,
			disposition: done ? status : null,
			rank: idle(work.createdAt),
			body: work.report ? paragraphs(work.report) : [],
			evidence: workEvidence(work),
			action: null,
			sourceHref: work.threadId ? threadHref(work.threadId) : scopeHref(home.projectId),
			threadId: work.threadId,
		};
	});
}

const idle = (since: number): RankFacts => ({
	actionable: false,
	optional: false,
	harm: false,
	reviewAssigned: false,
	blocks: 0,
	deadlineAt: null,
	waitingSince: since,
});

const HOLDS: Readonly<Record<string, string>> = {
	auth_required: "It needs you to sign in again before it can continue.",
	budget: "It reached the spending limit you set.",
	usage_limit: "The account it uses has reached its usage limit.",
};

function stoppedReason(summary: Readonly<Record<string, unknown>>) {
	for (const wait of Array.isArray(summary.waits) ? summary.waits : []) {
		const { signal, reason } = asRecord(wait);
		if (signal === "inference.hold" && typeof reason === "string" && HOLDS[reason])
			return { key: reason, words: HOLDS[reason] };
	}
	const failure = asRecord(summary.failure);
	return typeof failure.kind === "string" && typeof failure.at === "number"
		? { key: failure.kind, words: "It stopped before it finished.", at: failure.at }
		: undefined;
}

// invariant(mission-control-03): a thread that belongs to a mission, or that already asks something, is represented by that one item and never by a second row.
export function threadItems(
	thread: ThreadFacts,
	hostId: string,
	projectName: string | null,
	owned: ReadonlySet<string>,
	now: number,
): readonly DraftItem[] {
	if (
		owned.has(thread.threadId) ||
		FRONT.has(thread.role) ||
		BACKSTAGE.has(thread.role) ||
		thread.kind === "helper" ||
		thread.kind === "chief" ||
		["archived", "deleted", "erasing"].includes(thread.lifecycle) ||
		thread.interactions.some((i) => i.status === "open")
	)
		return [];
	const run = asRecord(thread.summary.run);
	const latest = asRecord(thread.summary.latestRun);
	const running = typeof run.conversationId === "number";
	const queued = count(thread.summary.queued, 0) > 0;
	const stopped = running ? undefined : stoppedReason(thread.summary);
	const startedAt = count(latest.startedAt, count(latest.requestedAt, thread.updatedAt));
	const completedAt = typeof latest.completedAt === "number" ? latest.completedAt : null;
	const base = {
		itemId: `thread:${thread.threadId}`,
		legacyId: null,
		actor: threadActor(thread),
		sources: [thread.harness],
		subject: firstLine(text(thread.title) || "Untitled conversation"),
		scope: thread.projectId as InboxItem["scope"],
		projectId: thread.projectId as InboxItem["projectId"],
		projectName,
		hostId: hostId as InboxItem["hostId"],
		deadlineAt: null,
		blocks: 0,
		evidence: [],
		sourceHref: threadHref(thread.threadId),
		threadId: thread.threadId,
	};
	if (stopped) {
		const at = stopped.at ?? thread.updatedAt;
		return [
			{
				...base,
				revision: at,
				tab: "needs_you",
				kind: "failure",
				ask: stopped.words,
				status: STATUS.failure,
				readyAt: at,
				updatedAt: at,
				disposition: null,
				rank: { ...idle(at), actionable: true },
				body: [],
				action: {
					kind: "open",
					href: threadHref(thread.threadId),
					label: stopped.key === "auth_required" ? "Open and sign in" : "Open and continue",
				},
			},
		];
	}
	if (running || queued)
		return [
			{
				...base,
				revision: startedAt,
				tab: "in_progress",
				kind: "thread",
				ask: running ? "Working on it." : "Waiting for its turn to start.",
				status: running ? "In progress" : "Waiting to start",
				readyAt: startedAt,
				updatedAt: startedAt,
				disposition: null,
				rank: idle(startedAt),
				body: [],
				action: null,
			},
		];
	if (completedAt === null || completedAt < now - CLOSED_WINDOW_MS) return [];
	const outcome =
		latest.outcome === "interrupted"
			? "Stopped"
			: latest.outcome === "failed"
				? "Did not finish"
				: "Finished";
	return [
		{
			...base,
			revision: completedAt,
			tab: "closed",
			kind: "thread",
			ask: outcome,
			status: outcome,
			readyAt: startedAt,
			updatedAt: completedAt,
			disposition: outcome,
			rank: idle(startedAt),
			body: [],
			action: null,
		},
	];
}

export const prioritised = (item: DraftItem, now: number) => rankOf(item.rank, now);
