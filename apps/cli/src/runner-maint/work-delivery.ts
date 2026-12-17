import { evaluateIdleAction } from "@hudson/agent/compaction";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { COMPACTION_ROLE_BUDGETS, type CompactionRole } from "@hudson/protocol/harness-models";
import { ConversationId, InteractionId } from "@hudson/protocol/ids";
import type { RpDeliverItem, RpDeliverResult, RpRunnerSummary } from "@hudson/protocol/rp";
import type { DaemonSessionService } from "@hudson/runner/rp";
import type { RunnerError, ThreadEngineService } from "@hudson/runner/types";
import type { BlobStoreService } from "@hudson/store/blobs";
import type { StorageFailure } from "@hudson/store/errors";
import type { ThreadJournalService, ThreadMetaRow, ThreadReadTx } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { externalWorkEngine } from "../external-work.ts";
import { nextChangeWatchDue } from "../runner-change-watch.ts";
import { nextTimerDue } from "../runner-timers.ts";
import { commitOrFail, wakeOf } from "./helpers.ts";
import { SENDER_KINDS } from "./types.ts";

export function acceptWorkDelivery(
	journal: ThreadJournalService,
	engine: Pick<ThreadEngineService, "deliver" | "interrupt">,
	blobs: Pick<BlobStoreService, "adopt">,
	item: RpDeliverItem,
): Effect.Effect<RpDeliverResult, RunnerError | StorageFailure> {
	return Effect.gen(function* () {
		switch (item.kind) {
			case "input":
			case "message":
			case "wake": {
				const { payload, sender } = item;
				const { missionId, generation, kind } = payload.data as Record<string, unknown>;
				const content =
					sender.type === "service" &&
					kind === "settlement" &&
					typeof missionId === "string" &&
					typeof generation === "number"
						? [
								{
									type: "text" as const,
									text: canonicalJson({ missionId, generation, disposition: "settled" }),
								},
							]
						: payload.content;
				const conv = payload.conversationId;
				if (conv !== undefined && !Schema.is(ConversationId)(conv))
					return { result: "invalid", detail: "Invalid conversation ID" };
				for (const upload of payload.uploads) yield* blobs.adopt(upload);
				const attachments = [
					...payload.uploads.map(({ uploadPath: _, ...attachment }) => attachment),
					...content.flatMap((part) =>
						part.type === "image" ? [{ sha256: part.sha256, mediaType: part.mediaType }] : [],
					),
				];
				const receipt = yield* engine.deliver({
					requestId: item.requestId,
					kind: item.kind === "wake" ? "wake" : "input",
					...(conv !== undefined ? { conversationId: conv } : {}),
					text: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
					data: { ...payload.data, content, settlementReceipt: item.receipt === "settled" },
					...(attachments.length ? { attachments } : {}),
					...(payload.onAbort ? { onAbort: payload.onAbort } : {}),
					whenBusy: payload.whenBusy === "steer" ? "steer" : "follow_up",
					sender: {
						id: sender.id,
						kind:
							sender.type === "device" && sender.localOwner
								? "owner_device"
								: (SENDER_KINDS[sender.type] ?? "service"),
						humanVerified: sender.localOwner === true || sender.ownerChannelVerified === true,
						...(sender.mission ? { mission: sender.mission } : {}),
					},
				});
				if (receipt.placed === "closed") return { result: "closed" };
				if (receipt.submissionId === undefined || receipt.placed === "rejected")
					return { result: "invalid", detail: receipt.refusalCode ?? "Submission rejected" };
				return {
					result: receipt.duplicate ? "duplicate" : "applied",
					kind: item.kind,
					submissionId: String(receipt.submissionId),
					placed:
						receipt.placed === "follow_up"
							? "followUp"
							: receipt.placed === "steer"
								? "steer"
								: "run",
					...(receipt.reviewId ? { reviewHeld: true, reviewId: receipt.reviewId } : {}),
				};
			}
			case "answer": {
				const p = item.payload;
				if (!Schema.is(InteractionId)(p.interactionId))
					return { result: "invalid", detail: "Invalid interaction ID" };
				const { answerInteractionCas } = yield* Effect.promise(
					() => import("@hudson/runner/tool-runner"),
				);
				const answer = yield* answerInteractionCas(journal, {
					expectedRevision: p.revision,
					id: p.interactionId,
					answerId: p.answerId,
					resolution: p.resolution,
					by: p.resolvedBy,
					via: p.resolvedVia,
				});
				if (!answer.applied && !answer.duplicate)
					return { result: "closed", detail: "Interaction already resolved" };
				return {
					result: answer.duplicate ? "duplicate" : "applied",
					kind: "answer",
					answer: { ...answer },
				};
			}
			case "abort": {
				const p = item.payload;
				if (p.run !== undefined)
					return { result: "invalid", detail: "Named interrupts require a matching run" };
				if (p.conversationId !== undefined && !Schema.is(ConversationId)(p.conversationId))
					return { result: "invalid", detail: "Invalid conversation ID" };
				const interrupted = yield* engine.interrupt({
					requestId: item.requestId,
					actor: p.by.id,
					queuePolicy: p.queue,
					...(p.conversationId !== undefined ? { conversationId: p.conversationId } : {}),
				});
				return {
					result: "applied",
					kind: "abort",
					interrupt: interrupted.interruptedTasks ? "interrupted" : "not_current",
				};
			}
			default:
				return { result: "invalid", detail: `Unsupported native work delivery: ${item.kind}` };
		}
	});
}

export function publishMissionTerminals(
	journal: ThreadJournalService,
	session: DaemonSessionService,
) {
	return Effect.gen(function* () {
		const rows = yield* journal.read((tx) =>
			tx.all<{
				id: number;
				created_ms: number;
				payload_json: string;
				mission_id: string;
				run_id: string | null;
				generation: number;
				summary: string | null;
				thread_id: string;
			}>(
				`SELECT e.id,e.created_ms,e.payload_json,json_extract(s.payload_json,'$.data.missionId') AS mission_id,json_extract(s.payload_json,'$.data.generation') AS generation,json_extract(s.payload_json,'$.data.runId') AS run_id,coalesce(json_extract(answer.payload_json,'$.text'),(SELECT group_concat(json_extract(part.value,'$.text'),char(10)) FROM json_each(answer.payload_json,'$.model[0].content') part WHERE json_extract(part.value,'$.type')='text')) AS summary,meta.thread_id FROM thread_entries e JOIN thread_tasks t ON e.by_task_id=t.id JOIN thread_meta meta JOIN thread_submissions s ON s.id=(SELECT s0.id FROM thread_submissions s0 WHERE s0.conversation_id=e.conversation_id AND s0.created_ms<=t.created_ms AND json_extract(s0.payload_json,'$.data.kind') IN ('launch','dispatch') ORDER BY s0.id DESC LIMIT 1) LEFT JOIN thread_entries answer ON answer.id=json_extract(e.payload_json,'$.answerEntryId') WHERE e.kind='notice' AND json_extract(e.payload_json,'$.kind') IN ('run_end','hudson.run_end') AND NOT EXISTS(SELECT 1 FROM thread_entries asked WHERE asked.by_task_id=e.by_task_id AND asked.kind='notice' AND json_extract(asked.payload_json,'$.kind')='hudson.mission_question') AND NOT EXISTS(SELECT 1 FROM thread_requests q WHERE q.request_id='mission-end:'||e.id) ORDER BY e.id`,
			),
		);
		if (rows.length === 0) return;
		const { deriveUuidv7ForCause } = yield* Effect.promise(() => import("@hudson/shared/identity"));
		for (const r of rows) {
			const proof = JSON.parse(r.payload_json);
			const external = proof.kind === "hudson.run_end";
			const full: string = r.summary ?? proof.reason ?? proof.detail ?? proof.outcome;
			const text = external && full.length > 1024 ? `${full.slice(0, 1020)}…` : full;
			const oversized = text.length > 1024;
			const evidenceDigest = sha256Hex(canonicalJson([r.thread_id, r.id, proof, r.summary]));
			yield* session.call("mission.terminal", {
				requestId: yield* deriveUuidv7ForCause(
					r.created_ms,
					"hudson/mission/terminal",
					r.thread_id,
					String(r.id),
				),
				missionId: r.mission_id,
				generation: r.generation,
				...(r.run_id ? { runId: r.run_id } : {}),
				outcome: oversized
					? "failed"
					: proof.outcome === "done" || (external && proof.outcome === "answered")
						? "succeeded"
						: proof.outcome === "interrupted" || proof.outcome === "aborted"
							? "cancelled"
							: "failed",
				summary: oversized ? "Terminal summary exceeds 1,024 characters." : text,
				evidenceDigest,
			});
			yield* commitOrFail(journal, [
				{
					_tag: "RecordRequest",
					requestId: `mission-end:${r.id}`,
					digest: evidenceDigest,
					state: "committed",
				},
			]);
		}
	});
}

export function publishSettlementReceipts(
	journal: ThreadJournalService,
	session: DaemonSessionService,
) {
	return Effect.gen(function* () {
		const receipts = yield* journal.read((tx) =>
			tx.all<{
				id: number;
				request_id: string;
				status: "settled" | "aborted" | "rejected";
				acted: number;
				investigating: number;
			}>(
				`SELECT id, request_id, status, settled_answer_entry_id IS NOT NULL AS acted, (json_extract(payload_json,'$.sender.kind')='service' AND json_extract(payload_json,'$.sender.id')='investigator' AND json_extract(payload_json,'$.data.kind')='investigation') AS investigating FROM thread_submissions
            WHERE status IN ('settled','aborted','rejected') AND notified_ms IS NULL
              AND json_extract(payload_json, '$.data.settlementReceipt') = 1 ORDER BY id`,
			),
		);
		for (const receipt of receipts) {
			if (receipt.investigating)
				yield* session.call("mission.tool", {
					tool: "investigator_receipt",
					requestId: receipt.request_id,
					completed: receipt.status === "settled" && receipt.acted === 1,
				});
			yield* session.notify("submission.settled", {
				requestId: receipt.request_id,
				status: receipt.status,
				acted: receipt.acted === 1,
			});
			yield* commitOrFail(journal, [
				{
					_tag: "SettleSubmissions",
					submissionIds: [receipt.id],
					status: receipt.status,
					notifiedMs: yield* Clock.currentTimeMillis,
				},
			]);
		}
	});
}

function nextTurnDeadline(journal: ThreadJournalService) {
	return journal.read(
		(tx) =>
			tx.get<{ at: number | null }>(
				"SELECT MIN(wake_at_ms) AS at FROM thread_tasks WHERE kind = 'hudson.turn' AND status = 'sleeping' AND wake_at_ms IS NOT NULL",
			)?.at ?? null,
	);
}

function compactionRoleOf(meta: ThreadMetaRow): CompactionRole {
	return meta.role === "ops" || meta.work_kind === "ops"
		? "ops"
		: meta.role === "mission" || meta.work_kind === "mission"
			? "mission"
			: meta.role === "leaf" || meta.role === "reviewer"
				? "errand"
				: meta.staff_id
					? "staff"
					: meta.kind === "project"
						? "manager"
						: meta.kind === "chief" || meta.kind === "errand"
							? meta.kind
							: "staff";
}

export function idleCompactionAt(journal: ThreadJournalService) {
	return Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis;
		return yield* journal.read((tx) => {
			const meta = tx.getMeta();
			const conversationId = meta.active_conversation_id;
			const context = tx.getContext(conversationId);
			if (!context?.last_request_ms) return null;
			const checkpointAt = tx.get<{ at: string | null }>(
				"SELECT MAX(written_at_iso) AS at FROM thread_compaction_checkpoints WHERE conversation_id = ?",
				conversationId,
			)?.at;
			if (checkpointAt && Date.parse(checkpointAt) >= context.last_request_ms) return null;
			const attempted =
				tx.get(
					"SELECT 1 FROM thread_tasks WHERE conversation_id = ? AND kind = 'hudson.turn' AND json_extract(input_json, '$.compact') = 'idle' AND created_ms >= ? LIMIT 1",
					conversationId,
					context.last_request_ms,
				) !== undefined;
			if (attempted) return null;
			const busy =
				tx.get(
					"SELECT 1 FROM thread_tasks WHERE conversation_id = ? AND kind = 'hudson.turn' AND status IN ('queued','running','sleeping','parked') LIMIT 1",
					conversationId,
				) !== undefined ||
				tx.get(
					"SELECT 1 FROM thread_submissions WHERE conversation_id = ? AND status = 'queued' LIMIT 1",
					conversationId,
				) !== undefined;
			const state = {
				role: compactionRoleOf(meta),
				tokens: context.last_input_tokens ?? 0,
				lastRequestAtMs: context.last_request_ms,
				nowMs,
				idle: !busy,
			};
			const scheduled = evaluateIdleAction(state, "run_ended");
			if (scheduled.action !== "schedule") return null;
			return evaluateIdleAction({ ...state, nowMs: scheduled.atMs }, "timer_fired").action ===
				"compact"
				? scheduled.atMs
				: null;
		});
	});
}

export function nextWakeDeadline(journal: ThreadJournalService) {
	return Effect.gen(function* () {
		const turn = yield* nextTurnDeadline(journal);
		const idle = yield* idleCompactionAt(journal);
		const timer = yield* nextTimerDue(journal);
		const watch = yield* nextChangeWatchDue(journal);
		const due = [turn, idle, timer, watch].filter((at): at is number => at !== null);
		return due.length === 0 ? null : Math.min(...due);
	});
}

function runSummary(
	tx: ThreadReadTx,
	conversationId: number,
	head: number,
	active: number | undefined,
): Pick<RpRunnerSummary, "latestRun" | "waits" | "failure"> {
	if (active !== undefined) {
		const turn = tx.get<{ requested: number; reason: string | null; until: number | null }>(
			`SELECT created_ms AS requested, wake_at_ms AS until,
				CASE WHEN status = 'sleeping' AND phase = 'retry'
					THEN json_extract(checkpoint_json, '$.inferenceHold') END AS reason
			 FROM thread_tasks WHERE id = ? AND kind = 'hudson.turn' AND conversation_id = ?`,
			active,
			conversationId,
		);
		const reason = turn?.reason;
		return {
			latestRun: turn
				? { requestedAt: turn.requested, startedAt: null, completedAt: null, outcome: null }
				: null,
			failure: null,
			waits:
				turn &&
				turn.until !== null &&
				(reason === "auth_required" || reason === "budget" || reason === "usage_limit")
					? [
							{
								taskId: active,
								signal: "inference.hold",
								audience: reason === "auth_required" ? "user" : "external",
								reason,
								until: turn.until,
							},
						]
					: [],
		};
	}
	const end = tx.get<{
		requested: number;
		completed: number;
		outcome: string;
		reason: string | null;
		answer: number | null;
	}>(
		`SELECT t.created_ms AS requested, e.created_ms AS completed,
			json_extract(e.payload_json, '$.outcome') AS outcome,
			json_extract(e.payload_json, '$.reason') AS reason,
			json_extract(e.payload_json, '$.answerEntryId') AS answer
		 FROM thread_entries e JOIN thread_tasks t ON e.by_task_id = t.id
		 WHERE e.id = ? AND e.conversation_id = ? AND e.kind = 'notice'
		   AND json_extract(e.payload_json, '$.kind') = 'run_end'`,
		head,
		conversationId,
	);
	if (!end || end.outcome === "nothing_to_answer")
		return { latestRun: null, failure: null, waits: [] };
	const outcome =
		end.outcome === "done"
			? end.answer === null
				? "unknown"
				: "answered"
			: ["aborted", "interrupted", "reset"].includes(end.outcome)
				? "interrupted"
				: "failed";
	const kind =
		end.reason === "auth_required"
			? "auth_required"
			: end.reason === "plan_limited"
				? "usage_limit"
				: end.reason === "budget_paused"
					? "budget"
					: end.outcome === "model_error"
						? "model_error"
						: "run_failed";
	return {
		latestRun: { requestedAt: end.requested, startedAt: null, completedAt: end.completed, outcome },
		failure:
			outcome === "failed"
				? {
						kind,
						message: kind === "auth_required" ? "Sign in to try again." : "The run failed.",
						at: end.completed,
					}
				: null,
		waits: [],
	};
}

export function nativeWorkSummary(
	journal: ThreadJournalService,
	engine:
		| Pick<ThreadEngineService, "getLiveState">
		| Effect.Success<ReturnType<typeof externalWorkEngine>>,
) {
	return Effect.gen(function* () {
		const state = yield* engine.getLiveState();
		const deadline = yield* nextWakeDeadline(journal);
		return yield* journal.read((tx): RpRunnerSummary => {
			const meta = tx.getMeta();
			const context = tx.getContext(state.conversationId);
			const groups = tx.all<{ kind: string; n: number }>(
				"SELECT kind, COUNT(*) n FROM thread_interactions WHERE status='open' GROUP BY kind",
			);
			const count = (kind: string) => groups.find((g) => g.kind === kind)?.n ?? 0;
			const budget = COMPACTION_ROLE_BUDGETS[compactionRoleOf(meta)];
			return {
				writerEpoch: journal.writerEpoch,
				placementEpoch: meta.placement_epoch,
				activeConversationId: meta.active_conversation_id,
				lastEntryId: state.cursor.head,
				title: meta.title ?? "",
				titleSource:
					meta.title_source === "owner" ? "user" : meta.title_source ? "generated" : "none",
				lifecycle: meta.lifecycle === "archived" ? "archived" : "live",
				wake: wakeOf(deadline),
				shortSleep: false,
				run: state.activeRunTaskId
					? {
							conversationId: state.conversationId,
							flags: {
								streaming: state.streaming,
								tool: state.activeToolCount > 0,
								compacting: state.compacting,
								retrying: state.retrying,
							},
						}
					: null,
				...runSummary(tx, state.conversationId, state.cursor.head, state.activeRunTaskId),
				queued: state.queuedCount,
				context: {
					conversationId: state.conversationId,
					tokens: context?.last_input_tokens ?? 0,
					soft: budget.soft,
					hard: budget.hard,
					cachedShare:
						(context?.last_cached_tokens ?? 0) / Math.max(1, context?.last_input_tokens ?? 1),
				},
				commands: [],
				pausedFor: null,
				restore: null,
				pin: meta.pinned ? { at: meta.updated_ms, orderKey: meta.pin_order_key ?? "" } : null,
				lastVisitedMs: meta.last_visited_ms,
				lastInputMs: null,
				attention: {
					approvals: count("approval"),
					questions: count("question"),
					planReviews: count("plan_review"),
					secrets: count("secret"),
					decisions: count("decision"),
					oldestPendingAt: null,
					nextInteractionId: null,
				},
				model: null,
				inferenceProfileId: meta.inference_profile_id,
				usage: tx.get<{ inputTokens: number; cachedTokens: number; outputTokens: number }>(
					"SELECT COALESCE(SUM(input_tokens),0) inputTokens, COALESCE(SUM(cached_tokens),0) cachedTokens, COALESCE(SUM(output_tokens),0) outputTokens FROM thread_usage_attempts",
				) ?? { inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
			};
		});
	});
}
