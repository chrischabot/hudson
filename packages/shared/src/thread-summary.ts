import type { ThreadSummary } from "./conversation.ts";

type Row = Readonly<Record<string, unknown>>;
const asRow = (value: unknown): Row =>
	typeof value === "object" && value !== null ? (value as Row) : {};
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const num = (value: unknown, fallback = 0): number =>
	typeof value === "number" && Number.isFinite(value) ? value : fallback;

const BACKSTAGE_ROLES = new Set([
	"staff",
	"ops",
	"dream",
	"mission",
	"quarantined_reader",
	"investigator",
	"reviewer",
	"helper",
]);

const summaryKind = (row: Row): ThreadSummary["kind"] => {
	if (row.kind === "chief" || row.role === "chief") return "chief";
	if (row.kind === "errand") return "errand";
	if (row.kind === "helper" || BACKSTAGE_ROLES.has(text(row.role))) return "staff";
	if (row.role === "manager" || row.role === "project-manager") return "manager";
	return "thread";
};

const attentionField = (kind: string) =>
	kind.includes("question")
		? "questions"
		: kind.includes("plan")
			? "planReviews"
			: kind.includes("secret") || kind.includes("credential")
				? "secrets"
				: kind.includes("decision")
					? "decisions"
					: "approvals";

const attentionOf = (interactions: readonly Row[]): ThreadSummary["attention"] => {
	const open = [...interactions].sort((a, b) => num(a.updatedAtMs) - num(b.updatedAtMs));
	const attention = {
		approvals: 0,
		questions: 0,
		planReviews: 0,
		secrets: 0,
		decisions: 0,
		oldestPendingAt: open.length ? num(open[0]?.updatedAtMs) : null,
		nextInteractionId: open.length ? text(open[0]?.id) || null : null,
	};
	for (const record of open) attention[attentionField(text(asRow(record.payload).kind))] += 1;
	return attention;
};

function latestRunOf(summary: Row): ThreadSummary["latestRun"] {
	const { requestedAt, startedAt, completedAt, outcome } = asRow(summary.latestRun);
	if (typeof requestedAt !== "number") return null;
	return {
		requestedAt,
		startedAt: typeof startedAt === "number" ? startedAt : null,
		completedAt: typeof completedAt === "number" ? completedAt : null,
		outcome:
			outcome === "answered" ||
			outcome === "failed" ||
			outcome === "interrupted" ||
			outcome === null
				? outcome
				: "unknown",
	};
}

function activityOf(
	summary: Row,
	since: number,
	attention: ThreadSummary["attention"],
): ThreadSummary["activity"] {
	if (Array.isArray(summary.waits)) {
		for (const item of summary.waits) {
			const { signal, reason } = asRow(item);
			if (
				signal === "inference.hold" &&
				(reason === "auth_required" || reason === "budget" || reason === "usage_limit")
			)
				return { kind: "suspended", since, reason };
		}
	}
	const run = asRow(summary.run);
	if (typeof run.conversationId === "number") {
		const flags = asRow(run.flags);
		return {
			kind: "running",
			since,
			flags: {
				streaming: flags.streaming === true,
				tool: flags.tool === true,
				compacting: flags.compacting === true,
				retrying: flags.retrying === true,
				needsUser: attention.oldestPendingAt !== null,
			},
		};
	}
	if (num(summary.queued) > 0) return { kind: "queued", since };
	const failure = asRow(summary.failure);
	if (typeof failure.kind === "string" && typeof failure.at === "number")
		return { kind: "failed", at: failure.at, errorClass: failure.kind };
	return { kind: "idle" };
}

export function threadSummaryFromHostRow(
	raw: unknown,
	hostId: string,
	openInteractions: readonly unknown[] = [],
): ThreadSummary | undefined {
	const row = asRow(raw);
	const threadId = text(row.thread_id);
	if (!threadId) return undefined;
	let summary: Row = {};
	try {
		summary = asRow(JSON.parse(text(row.summary_json) || "{}"));
	} catch {}
	const updatedAt = num(row.updated_ms);
	const lifecycle = text(row.lifecycle);
	const projectId = text(row.project_id);
	const kind = summaryKind(row);
	const attention = attentionOf(openInteractions.map(asRow));
	const latestRun = latestRunOf(summary);
	return {
		threadId,
		hostId: text(row.host_id) || hostId,
		rev: num(row.summary_rev),
		title: text(row.title),
		titleSource:
			row.title_source === "user" || row.title_source === "generated" ? row.title_source : "none",
		kind,
		workKind: "general",
		access: { level: "unknown", additions: [] },
		lifecycle:
			lifecycle === "live" || lifecycle === "active" || lifecycle === "parked"
				? "live"
				: lifecycle === "archived" || lifecycle === "creating" || lifecycle === "deleted"
					? lifecycle
					: "unknown",
		placement: {
			state:
				row.placement_state === "here" ||
				row.placement_state === "migrating_in" ||
				row.placement_state === "migrating_out" ||
				row.placement_state === "released" ||
				row.placement_state === "moved"
					? row.placement_state
					: "unknown",
			arbiter: "settled",
			epoch: num(row.placement_epoch),
			...(text(row.moved_to_host_id) ? { toHostId: text(row.moved_to_host_id) } : {}),
		},
		residency: "unknown",
		activity: activityOf(
			summary,
			latestRun?.startedAt ?? latestRun?.requestedAt ?? updatedAt,
			attention,
		),
		attention,
		container:
			kind === "chief"
				? { kind: "chief", errand: false }
				: projectId
					? { kind: "project", projectId, member: text(row.role) || "unknown" }
					: { kind: "ordinary" },
		createdAt: num(row.created_ms, updatedAt),
		lastInputAt: null,
		lastActivityAt: updatedAt,
		latestRun,
		lastVisitedAt: num(summary.lastVisitedMs),
		queued: num(summary.queued),
		activeConversation: String(row.active_conversation_id ?? 1),
		head: typeof row.last_entry_id === "number" && row.last_entry_id > 0 ? row.last_entry_id : null,
		pinnedAt: row.pinned === 1 ? updatedAt : null,
		pinOrderKey: typeof row.pin_order_key === "string" ? row.pin_order_key : null,
		snoozedUntil: typeof row.snoozed_until === "number" ? row.snoozed_until : null,
		settledAt: typeof row.settled_ms === "number" ? row.settled_ms : null,
	};
}
