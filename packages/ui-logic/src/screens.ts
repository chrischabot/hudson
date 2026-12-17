import * as Validation from "@effect/ui/Validation";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { SspMethodName, SspParams } from "@hudson/protocol/ssp";
import { deriveEffectKey } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { DurableIntentInput } from "./receipts.ts";

class ScreenActionError extends Schema.TaggedError<ScreenActionError>()("ScreenActionError", {
	code: Schema.Literals([
		"ineligible",
		"branch_not_ready",
		"thread_running",
		"stale_version",
		"already_answered",
		"unsupported_external_harness",
		"tombstoned_cannot_resurrect",
		"undo_window_expired",
		"read_before_write_required",
		"last_administrator",
		"stale_membership",
		"hold_not_satisfied",
		"invalid_minor_units",
		"validation_failed",
	]),
	message: Schema.String,
	detail: Schema.optionalKey(Schema.String),
}) {}

function parseNonNegativeInt(raw: number | string | undefined): number | null {
	if (typeof raw === "number") {
		return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (!/^\d+$/u.test(trimmed)) return null;
		const parsed = Number(trimmed);
		return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
	}
	return null;
}

function parsePositiveInt(raw: number | string | undefined): number | null {
	const parsed = parseNonNegativeInt(raw);
	return parsed !== null && parsed > 0 ? parsed : null;
}

interface SspPacket<M extends SspMethodName> {
	readonly method: M;
	readonly hostId: string;
	readonly requestId: string;
	readonly params: SspParams<M>;
}

type RegeneratePacket = SspPacket<"thread.rewind">;

export function buildRegeneratePacket(input: {
	readonly hostId: string;
	readonly threadId: string;
	readonly conversationId?: number | string;
	readonly targetOpenerEntryId: number | string;
	readonly branchId?: string;
	readonly turnOpenedByInput: boolean;
	readonly turnSettled: boolean;
	readonly threadRunning: boolean;
	readonly activeBranchReady: boolean;
}): Effect.Effect<RegeneratePacket, ScreenActionError> {
	return Effect.gen(function* () {
		if (input.threadRunning) {
			return yield* Effect.fail(
				new ScreenActionError({
					code: "thread_running",
					message: "Cannot regenerate while thread is running.",
				}),
			);
		}
		if (!input.activeBranchReady) {
			return yield* Effect.fail(
				new ScreenActionError({
					code: "branch_not_ready",
					message: "Active branch switch has not completed yet.",
				}),
			);
		}
		if (!input.turnOpenedByInput || !input.turnSettled) {
			return yield* Effect.fail(
				new ScreenActionError({
					code: "ineligible",
					message: "Regenerate requires a latest settled input-opened turn.",
				}),
			);
		}
		const toEntryId = parseNonNegativeInt(input.targetOpenerEntryId);
		if (toEntryId === null) {
			return yield* Effect.fail(
				new ScreenActionError({
					code: "validation_failed",
					message: "Regenerate requires a non-negative integer entry index.",
				}),
			);
		}
		const conversationId = parsePositiveInt(input.conversationId);
		const requestId = yield* deriveEffectKey(
			"hudson/regenerate-response/v1",
			input.hostId,
			input.threadId,
			String(conversationId ?? input.conversationId ?? ""),
			String(toEntryId),
		).pipe(Effect.orDie);
		return {
			method: "thread.rewind",
			hostId: input.hostId,
			requestId,
			params: {
				threadId: input.threadId,
				toEntryId,
				...(conversationId !== null ? { conversationId } : {}),
				restoreFiles: false,
				mode: "regenerate",
			},
		};
	});
}

type RewindPacket = SspPacket<"thread.rewind">;

export function buildRewindPacket(input: {
	readonly hostId: string;
	readonly threadId: string;
	readonly conversationId?: number | string;
	readonly entryId: number | string;
	readonly checkpointMode: "conversation_only" | "workspace_and_conversation";
	readonly continueFromHere?: true;
	readonly irreversibleEffects?: readonly string[];
	readonly expectedHistoryGeneration: number;
	readonly threadRunning: boolean;
}): Effect.Effect<RewindPacket, ScreenActionError> {
	return Effect.gen(function* () {
		if (input.threadRunning) {
			return yield* Effect.fail(
				new ScreenActionError({
					code: "thread_running",
					message: "Stop the active run before rewinding.",
				}),
			);
		}
		const toEntryId = parseNonNegativeInt(input.entryId);
		if (toEntryId === null) {
			return yield* Effect.fail(
				new ScreenActionError({
					code: "validation_failed",
					message: "Rewind requires a non-negative integer entry index.",
				}),
			);
		}
		const conversationId = parsePositiveInt(input.conversationId);
		const restoreFiles = input.checkpointMode === "workspace_and_conversation";
		const requestId = yield* deriveEffectKey(
			"hudson/thread.rewind/v1",
			input.hostId,
			input.threadId,
			String(conversationId ?? input.conversationId ?? ""),
			String(toEntryId),
			input.checkpointMode,
			String(input.expectedHistoryGeneration),
		).pipe(Effect.orDie);
		return {
			method: "thread.rewind",
			hostId: input.hostId,
			requestId,
			params: {
				threadId: input.threadId,
				toEntryId,
				...(conversationId !== null ? { conversationId } : {}),
				restoreFiles,
				...(input.continueFromHere === true ? { continueFromHere: true as const } : {}),
			},
		};
	});
}

type ForkPacket = SspPacket<"thread.fork">;

export function buildForkPacket(input: {
	readonly hostId: string;
	readonly threadId?: string;
	readonly sourceThreadId?: string;
	readonly conversationId?: number | string;
	readonly entryId: number | string;
	readonly title?: string;
	readonly workspace?: "shared" | "worktree";
	readonly lineage?: readonly string[];
	readonly preservePins?: boolean;
}): Effect.Effect<ForkPacket, ScreenActionError> {
	return Effect.gen(function* () {
		const threadId = input.threadId ?? input.sourceThreadId;
		if (!threadId) {
			return yield* Effect.fail(
				new ScreenActionError({
					code: "validation_failed",
					message: "Fork requires a source threadId.",
				}),
			);
		}
		const atEntryId = parseNonNegativeInt(input.entryId);
		if (atEntryId === null) {
			return yield* Effect.fail(
				new ScreenActionError({
					code: "validation_failed",
					message: "Fork requires a non-negative integer entry index.",
				}),
			);
		}
		const workspace = input.workspace ?? "shared";
		const title = input.title ?? "Forked thread";
		const requestId = yield* deriveEffectKey(
			"hudson/thread.fork/v1",
			input.hostId,
			threadId,
			String(input.conversationId ?? ""),
			String(atEntryId),
			workspace,
		).pipe(Effect.orDie);
		return {
			method: "thread.fork",
			hostId: input.hostId,
			requestId,
			params: {
				threadId,
				atEntryId,
				title,
				workspace,
			},
		};
	});
}

type InterruptPacket = SspPacket<"thread.interrupt">;

export function buildInterruptPacket(input: {
	readonly hostId: string;
	readonly threadId: string;
	readonly runId: string | number;
	readonly queuePolicy: "keep" | "withdraw";
}): Effect.Effect<InterruptPacket> {
	return deriveEffectKey(
		"hudson/thread.interrupt/v1",
		input.hostId,
		input.threadId,
		String(input.runId),
		input.queuePolicy,
	).pipe(
		Effect.orDie,
		Effect.map((requestId) => ({
			method: "thread.interrupt" as const,
			hostId: input.hostId,
			requestId,
			params: {
				thread: input.threadId,
				queue: input.queuePolicy,
			},
		})),
	);
}

type ContinuePacket = SspPacket<"thread.continue">;

export function buildContinuePacket(input: {
	readonly hostId: string;
	readonly threadId: string;
	readonly lastFailedRunId: string;
	readonly stopReason: "length" | "recoverable_failure";
	readonly threadRunning: boolean;
	readonly isNewestRun: boolean;
}): Effect.Effect<ContinuePacket, ScreenActionError> {
	return Effect.gen(function* () {
		if (input.threadRunning || !input.isNewestRun) {
			return yield* Effect.fail(
				new ScreenActionError({
					code: "ineligible",
					message: "Continue targets only the newest idle recoverable failure or length cutoff.",
				}),
			);
		}
		const requestId = yield* deriveEffectKey(
			"hudson/thread.continue/v1",
			input.hostId,
			input.threadId,
			input.lastFailedRunId,
			input.stopReason,
		).pipe(Effect.orDie);
		return {
			method: "thread.continue",
			hostId: input.hostId,
			requestId,
			params: {
				thread: input.threadId,
			},
		};
	});
}

type ToolStopPacket = SspPacket<"thread.tool.stop">;

export function buildToolStopPacket(input: {
	readonly hostId: string;
	readonly threadId: string;
	readonly conversationId?: number | string;
	readonly runId?: string;
	readonly taskId?: number | string;
	readonly callId?: string;
	readonly supportsToolStop: boolean;
	readonly unsupportedReason?: string;
}): Effect.Effect<ToolStopPacket, ScreenActionError> {
	return Effect.gen(function* () {
		if (!input.supportsToolStop) {
			return yield* Effect.fail(
				new ScreenActionError({
					code: "unsupported_external_harness",
					message:
						input.unsupportedReason ??
						"Stopping individual tools is not supported for this external harness.",
				}),
			);
		}
		const conversationId = parsePositiveInt(input.conversationId);
		const taskId = parsePositiveInt(input.taskId);
		const callId = input.callId?.trim() ?? "";
		if (conversationId === null || taskId === null || callId.length === 0) {
			return yield* Effect.fail(
				new ScreenActionError({
					code: "ineligible",
					message: "Tool stop requires positive conversationId, taskId, and non-empty callId.",
				}),
			);
		}
		const requestId = yield* deriveEffectKey(
			"hudson/stop-tool/v1",
			input.hostId,
			input.threadId,
			String(conversationId),
			String(taskId),
			callId,
		).pipe(Effect.orDie);
		return {
			method: "thread.tool.stop",
			hostId: input.hostId,
			requestId,
			params: {
				threadId: input.threadId,
				conversationId,
				taskId,
				callId,
			},
		};
	});
}

type HostHaltPacket = SspPacket<"control.halt">;

export function buildHostHaltPacket(input: {
	readonly hostId: string;
	readonly accountId: string;
	readonly haltCascadeRevision: number;
	readonly ownerSurfaceAuthenticated: boolean;
	readonly scope?: "host" | "account";
	readonly set?: boolean;
	readonly signedAccountHaltProof?: string;
}): Effect.Effect<HostHaltPacket, ScreenActionError> {
	return Effect.gen(function* () {
		if (!input.ownerSurfaceAuthenticated) {
			return yield* Effect.fail(
				new ScreenActionError({
					code: "ineligible",
					message: "Host halt requires an authenticated owner surface.",
				}),
			);
		}
		const scope = input.scope ?? "host";
		const set = input.set ?? true;
		const requestId = yield* deriveEffectKey(
			"hudson/control.halt/v1",
			input.accountId,
			input.hostId,
			scope,
			String(set),
			String(input.haltCascadeRevision),
		).pipe(Effect.orDie);
		return {
			method: "control.halt",
			hostId: input.hostId,
			requestId,
			params: {
				scope,
				set,
			},
		};
	});
}

type InteractionResolutionKind =
	| "allow_once"
	| "allow_always"
	| "deny"
	| "owner_limit_override"
	| "approve"
	| "reject"
	| "request_changes"
	| "answer";

type SspInteractionResolution =
	| {
			readonly kind: "question" | "decision";
			readonly outcome: "answered" | "partial";
			readonly answers: Readonly<
				Record<
					string,
					{
						readonly selected?: readonly string[];
						readonly text?: string;
						readonly note?: string;
						readonly skipped?: true;
					}
				>
			>;
			readonly remember?: "project" | "account";
	  }
	| {
			readonly kind: "question" | "decision";
			readonly outcome: "responded";
			readonly text: string;
	  }
	| {
			readonly kind: "question" | "decision" | "plan_review";
			readonly outcome: "declined";
	  }
	| {
			readonly kind: "approval";
			readonly decision: "allow_once" | "deny" | "allow_always";
			readonly note?: string;
	  }
	| {
			readonly kind: "plan_review";
			readonly outcome: "approve" | "request_changes" | "reject";
			readonly feedback?: string;
			readonly planRevision: number;
	  }
	| {
			readonly kind: "elicitation";
			readonly action: "accept" | "decline" | "cancel";
			readonly content?: Readonly<Record<string, unknown>>;
	  };

function normalizeQuestionAnswers(raw: Readonly<Record<string, unknown>> | undefined): Readonly<
	Record<
		string,
		{
			readonly selected?: readonly string[];
			readonly text?: string;
			readonly note?: string;
			readonly skipped?: true;
		}
	>
> {
	const out: Record<
		string,
		{
			readonly selected?: readonly string[];
			readonly text?: string;
			readonly note?: string;
			readonly skipped?: true;
		}
	> = {};
	if (!raw) return out;
	for (const [key, value] of Object.entries(raw)) {
		if (typeof value === "string") {
			out[key] = { text: value };
		} else if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
			out[key] = { selected: value };
		} else if (value !== null && typeof value === "object") {
			const rec = value as Readonly<Record<string, unknown>>;
			out[key] = {
				...(Array.isArray(rec.selected) && rec.selected.every((item) => typeof item === "string")
					? { selected: rec.selected }
					: {}),
				...(typeof rec.text === "string" ? { text: rec.text } : {}),
				...(typeof rec.note === "string" ? { note: rec.note } : {}),
				...(rec.skipped === true ? { skipped: true as const } : {}),
			};
		}
	}
	return out;
}

function toSspInteractionResolution(
	resolution: InteractionResolutionKind | SspInteractionResolution,
	options: {
		readonly planRevision: number;
		readonly note?: string;
		readonly feedback?: string;
		readonly assumptionEdits?: Readonly<Record<string, string>>;
		readonly answerPayload?: Readonly<Record<string, unknown>>;
	},
): SspInteractionResolution {
	if (typeof resolution !== "string") return resolution;
	switch (resolution) {
		case "allow_once":
		case "allow_always":
		case "deny":
			return {
				kind: "approval",
				decision: resolution,
				...(options.note !== undefined ? { note: options.note } : {}),
			};
		case "owner_limit_override":
			return {
				kind: "approval",
				decision: "allow_once",
				...(options.note !== undefined ? { note: options.note } : {}),
			};
		case "approve":
		case "reject":
		case "request_changes": {
			const feedback =
				options.feedback ??
				(options.assumptionEdits && Object.keys(options.assumptionEdits).length > 0
					? canonicalJson(options.assumptionEdits)
					: undefined);
			return {
				kind: "plan_review",
				outcome: resolution,
				planRevision: options.planRevision,
				...(feedback !== undefined ? { feedback } : {}),
			};
		}
		case "answer":
			return {
				kind: "question",
				outcome: "answered",
				answers: normalizeQuestionAnswers(options.answerPayload),
			};
	}
}

type InteractionAnswerPacket = SspPacket<"interaction.answer">;

export function buildInteractionAnswerPacket(input: {
	readonly hostId: string;
	readonly threadId: string;
	readonly interactionId: string;
	readonly displayedRevision: number;
	readonly currentRevision: number;
	readonly alreadyAnswered: boolean;
	readonly resolution: InteractionResolutionKind | SspInteractionResolution;
	readonly planRevision?: number;
	readonly note?: string;
	readonly feedback?: string;
	readonly delegationMode?: "manager_only" | "delegated";
	readonly grantScope?: string;
	readonly assumptionEdits?: Readonly<Record<string, string>>;
	readonly answerPayload?: Readonly<Record<string, unknown>>;
}): Effect.Effect<InteractionAnswerPacket, ScreenActionError> {
	return Effect.gen(function* () {
		if (input.alreadyAnswered) {
			return yield* Effect.fail(
				new ScreenActionError({
					code: "already_answered",
					message: "Interaction was already answered on another surface.",
				}),
			);
		}
		if (input.displayedRevision !== input.currentRevision) {
			return yield* Effect.fail(
				new ScreenActionError({
					code: "stale_version",
					message: `Displayed interaction revision ${input.displayedRevision} is stale (current ${input.currentRevision}).`,
				}),
			);
		}
		const sspResolution = toSspInteractionResolution(input.resolution, {
			planRevision: input.planRevision ?? input.displayedRevision,
			...(input.note !== undefined ? { note: input.note } : {}),
			...(input.feedback !== undefined ? { feedback: input.feedback } : {}),
			...(input.assumptionEdits !== undefined ? { assumptionEdits: input.assumptionEdits } : {}),
			...(input.answerPayload !== undefined ? { answerPayload: input.answerPayload } : {}),
		});
		const requestId = yield* deriveEffectKey(
			"hudson/interaction.answer/v1",
			input.hostId,
			input.threadId,
			input.interactionId,
			String(input.displayedRevision),
			canonicalJson(sspResolution),
		).pipe(Effect.orDie);
		return {
			method: "interaction.answer",
			hostId: input.hostId,
			requestId,
			params: {
				threadId: input.threadId,
				interactionId: input.interactionId,
				revision: input.displayedRevision,
				resolution: sspResolution,
			},
		};
	});
}

type PaymentAnswerPacket = SspPacket<"interaction.answer">;

export function buildPaymentAnswerPacket(input: {
	readonly hostId: string;
	readonly threadId: string;
	readonly interactionId: string;
	readonly displayedRevision: number;
	readonly decision: "approve" | "deny";
	readonly maskedInstrument: string;
	readonly amountMinorUnits: number;
	readonly currencyCode: string;
	readonly termsDigest: string;
	readonly checkoutEvidenceId: string;
	readonly note?: string;
}): Effect.Effect<PaymentAnswerPacket, ScreenActionError> {
	return Effect.gen(function* () {
		if (!Number.isSafeInteger(input.amountMinorUnits) || input.amountMinorUnits < 0) {
			return yield* Effect.fail(
				new ScreenActionError({
					code: "invalid_minor_units",
					message: "Payment amount must be a non-negative integer in minor currency units.",
				}),
			);
		}
		const decision = input.decision === "approve" ? ("allow_once" as const) : ("deny" as const);
		const requestId = yield* deriveEffectKey(
			"hudson/payment.answer/v1",
			input.hostId,
			input.threadId,
			input.interactionId,
			String(input.displayedRevision),
			decision,
			input.termsDigest,
			input.checkoutEvidenceId,
			String(input.amountMinorUnits),
			input.currencyCode.toUpperCase(),
		).pipe(Effect.orDie);
		return {
			method: "interaction.answer",
			hostId: input.hostId,
			requestId,
			params: {
				threadId: input.threadId,
				interactionId: input.interactionId,
				revision: input.displayedRevision,
				resolution: {
					kind: "approval",
					decision,
					...(input.note !== undefined ? { note: input.note } : {}),
				},
			},
		};
	});
}

type MovePacket =
	| {
			readonly method: "thread.move.plan";
			readonly hostId: string;
			readonly requestId: string;
			readonly params: {
				readonly threadId: string;
				readonly toHostId: string;
				readonly workspaceTarget?: string;
			};
	  }
	| {
			readonly method: "thread.move";
			readonly hostId: string;
			readonly requestId: string;
			readonly params: {
				readonly threadId: string;
				readonly toHostId: string;
				readonly workspaceTarget?: string;
				readonly liveCommands?: "wait" | "stop";
				readonly clientPipe?: boolean;
			};
	  }
	| {
			readonly method: "thread.move.cancel";
			readonly hostId: string;
			readonly requestId: string;
			readonly params: {
				readonly migrationId: string;
			};
	  };

export function buildMovePacket(input: {
	readonly phase: "plan" | "commit" | "cancel";
	readonly threadId: string;
	readonly sourceHostId: string;
	readonly targetHostId: string;
	readonly migrationId: string;
	readonly placementEpoch: number;
	readonly nonce: string;
	readonly workspaceTarget?: string;
	readonly liveCommands?: "wait" | "stop";
	readonly clientPipe?: boolean;
}): Effect.Effect<MovePacket, ScreenActionError> {
	return Effect.gen(function* () {
		if (input.phase !== "cancel" && input.sourceHostId === input.targetHostId) {
			return yield* Effect.fail(
				new ScreenActionError({
					code: "ineligible",
					message: "Source and target hosts for thread move must be distinct.",
				}),
			);
		}
		if (input.phase === "plan") {
			const requestId = yield* deriveEffectKey(
				"hudson/thread.move.plan/v1",
				input.threadId,
				input.sourceHostId,
				input.targetHostId,
				input.migrationId,
				String(input.placementEpoch),
				input.nonce,
			).pipe(Effect.orDie);
			return {
				method: "thread.move.plan",
				hostId: input.sourceHostId,
				requestId,
				params: {
					threadId: input.threadId,
					toHostId: input.targetHostId,
					...(input.workspaceTarget !== undefined
						? { workspaceTarget: input.workspaceTarget }
						: {}),
				},
			};
		}
		if (input.phase === "commit") {
			const requestId = yield* deriveEffectKey(
				"hudson/thread.move/v1",
				input.threadId,
				input.sourceHostId,
				input.targetHostId,
				input.migrationId,
				String(input.placementEpoch),
				input.nonce,
			).pipe(Effect.orDie);
			return {
				method: "thread.move",
				hostId: input.sourceHostId,
				requestId,
				params: {
					threadId: input.threadId,
					toHostId: input.targetHostId,
					...(input.workspaceTarget !== undefined
						? { workspaceTarget: input.workspaceTarget }
						: {}),
					...(input.liveCommands !== undefined ? { liveCommands: input.liveCommands } : {}),
					...(input.clientPipe !== undefined ? { clientPipe: input.clientPipe } : {}),
				},
			};
		}
		const requestId = yield* deriveEffectKey(
			"hudson/thread.move.cancel/v1",
			input.sourceHostId,
			input.migrationId,
			input.nonce,
		).pipe(Effect.orDie);
		return {
			method: "thread.move.cancel",
			hostId: input.sourceHostId,
			requestId,
			params: {
				migrationId: input.migrationId,
			},
		};
	});
}

interface SidebarSelectionState {
	readonly focusedId: string | null;
	readonly anchorId: string | null;
	readonly selectedIds: readonly string[];
}

export function createSidebarSelection(
	initialFocusedId: string | null = null,
): SidebarSelectionState {
	return {
		focusedId: initialFocusedId,
		anchorId: initialFocusedId,
		selectedIds: initialFocusedId ? [initialFocusedId] : [],
	};
}

export function applySidebarRowClick(
	state: SidebarSelectionState,
	visibleIds: readonly string[],
	clickedId: string,
	modifiers: { readonly shiftKey?: boolean; readonly modKey?: boolean },
): SidebarSelectionState {
	if (!visibleIds.includes(clickedId)) return state;
	if (modifiers.shiftKey && state.anchorId && visibleIds.includes(state.anchorId)) {
		const start = visibleIds.indexOf(state.anchorId);
		const end = visibleIds.indexOf(clickedId);
		const lo = Math.min(start, end);
		const hi = Math.max(start, end);
		return {
			focusedId: clickedId,
			anchorId: state.anchorId,
			selectedIds: visibleIds.slice(lo, hi + 1),
		};
	}
	if (modifiers.modKey) {
		const exists = state.selectedIds.includes(clickedId);
		const nextSelected = exists
			? state.selectedIds.filter((id) => id !== clickedId)
			: [...state.selectedIds, clickedId];
		return {
			focusedId: clickedId,
			anchorId: clickedId,
			selectedIds: nextSelected,
		};
	}
	return {
		focusedId: clickedId,
		anchorId: clickedId,
		selectedIds: [clickedId],
	};
}

export function moveSidebarFocus(
	state: SidebarSelectionState,
	visibleIds: readonly string[],
	direction: "up" | "down" | "first" | "last",
	extendSelection = false,
): SidebarSelectionState {
	if (visibleIds.length === 0) {
		return { focusedId: null, anchorId: null, selectedIds: [] };
	}
	const currentIdx = state.focusedId ? visibleIds.indexOf(state.focusedId) : -1;
	let nextIdx: number;
	if (direction === "first") nextIdx = 0;
	else if (direction === "last") nextIdx = visibleIds.length - 1;
	else if (direction === "down") {
		nextIdx = currentIdx < 0 ? 0 : Math.min(visibleIds.length - 1, currentIdx + 1);
	} else {
		nextIdx = currentIdx <= 0 ? 0 : currentIdx - 1;
	}
	const nextId = visibleIds[nextIdx] ?? visibleIds[0] ?? null;
	if (!nextId) return state;
	if (extendSelection) {
		const anchor = state.anchorId && visibleIds.includes(state.anchorId) ? state.anchorId : nextId;
		const aIdx = visibleIds.indexOf(anchor);
		const lo = Math.min(aIdx, nextIdx);
		const hi = Math.max(aIdx, nextIdx);
		return {
			focusedId: nextId,
			anchorId: anchor,
			selectedIds: visibleIds.slice(lo, hi + 1),
		};
	}
	return {
		focusedId: nextId,
		anchorId: nextId,
		selectedIds: state.selectedIds,
	};
}

interface BulkArchiveResult {
	readonly succeededIds: readonly string[];
	readonly failed: readonly { readonly id: string; readonly reason: string }[];
	readonly inverseUndoOrder: readonly string[];
	readonly undo: () => Effect.Effect<readonly string[]>;
}

export function executeBulkArchive(
	threadIds: readonly string[],
	archiveOne: (threadId: string) => Effect.Effect<void, string>,
	unarchiveOne: (threadId: string) => Effect.Effect<void, string>,
): Effect.Effect<BulkArchiveResult> {
	return Effect.gen(function* () {
		const succeededIds: string[] = [];
		const failed: { readonly id: string; readonly reason: string }[] = [];
		for (const id of threadIds) {
			const res = yield* Effect.exit(archiveOne(id));
			if (Exit.isSuccess(res)) {
				succeededIds.push(id);
			} else {
				failed.push({ id, reason: String(res.cause) });
			}
		}
		const inverseUndoOrder = [...succeededIds].reverse();
		return {
			succeededIds,
			failed,
			inverseUndoOrder,
			undo: () =>
				Effect.gen(function* () {
					const restored: string[] = [];
					for (const id of inverseUndoOrder) {
						const res = yield* Effect.exit(unarchiveOne(id));
						if (Exit.isSuccess(res)) restored.push(id);
					}
					return restored;
				}),
		};
	});
}

export function resolveDepartedThreadFallback(
	departedThreadId: string,
	previousOrderedIds: readonly string[],
	survivingIds: ReadonlySet<string>,
	fallbackHref = "/new",
): string {
	const oldIdx = previousOrderedIds.indexOf(departedThreadId);
	if (oldIdx >= 0) {
		for (let i = oldIdx + 1; i < previousOrderedIds.length; i++) {
			const cand = previousOrderedIds[i];
			if (cand && survivingIds.has(cand)) return `/t/${encodeURIComponent(cand)}`;
		}
		for (let i = oldIdx - 1; i >= 0; i--) {
			const cand = previousOrderedIds[i];
			if (cand && survivingIds.has(cand)) return `/t/${encodeURIComponent(cand)}`;
		}
	}
	const firstSurviving = previousOrderedIds.find((id) => survivingIds.has(id));
	return firstSurviving ? `/t/${encodeURIComponent(firstSurviving)}` : fallbackHref;
}

export class MruThreadTracker {
	readonly #maxEntries: number;
	#recent: string[] = [];
	#cycle: string[] = [];
	#destination: string | undefined;

	constructor(maxEntries = 100) {
		this.#maxEntries = Math.max(1, maxEntries);
	}

	visit(threadId: string | undefined): void {
		if (threadId !== this.#destination) {
			this.#cycle = [];
		}
		this.#destination = undefined;
		if (threadId) {
			this.#recent = [threadId, ...this.#recent.filter((prev) => prev !== threadId)].slice(
				0,
				this.#maxEntries,
			);
		}
	}

	step(currentThreadId: string | undefined, direction: 1 | -1): string | undefined {
		if (this.#cycle.length === 0) {
			this.#cycle = [...this.#recent];
		}
		if (this.#cycle.length === 0) return undefined;
		const start = currentThreadId ? this.#cycle.indexOf(currentThreadId) : -1;
		const idx = (Math.max(-1, start) + direction + this.#cycle.length) % this.#cycle.length;
		this.#destination = this.#cycle[idx];
		return this.#destination;
	}

	get recent(): readonly string[] {
		return this.#recent;
	}
}

type StaffOpKind = "staff_hire" | "work_assign" | "seat_pause" | "seat_replace" | "seat_retire";

interface StaffOpPacket {
	readonly method: "project.op";
	readonly op: StaffOpKind;
	readonly projectId: string;
	readonly expectedVersion: number;
	readonly payload: Readonly<Record<string, unknown>>;
	readonly requestId: string;
}

export function buildStaffOpPacket(input: {
	readonly op: StaffOpKind;
	readonly projectId: string;
	readonly expectedVersion: number;
	readonly currentVersion: number;
	readonly payload: Readonly<Record<string, unknown>>;
}): Effect.Effect<StaffOpPacket, ScreenActionError> {
	return Effect.gen(function* () {
		if (input.expectedVersion !== input.currentVersion) {
			return yield* Effect.fail(
				new ScreenActionError({
					code: "stale_version",
					message: `Expected project version ${input.expectedVersion} does not match current version ${input.currentVersion}.`,
				}),
			);
		}
		const requestId = yield* deriveEffectKey(
			"hudson/project.staff/v1",
			input.projectId,
			input.op,
			String(input.expectedVersion),
			canonicalJson(input.payload),
		).pipe(Effect.orDie);
		return {
			method: "project.op",
			op: input.op,
			projectId: input.projectId,
			expectedVersion: input.expectedVersion,
			payload: input.payload,
			requestId,
		};
	});
}

type ReportProofOutcome =
	| "delivered"
	| "stale_acceptance"
	| "already_accepted"
	| "queued"
	| "sending"
	| "failed";

interface ReportProofReceipt {
	readonly requestId: string;
	readonly status: "queued" | "sending" | "delivered" | "applied" | "failed" | "rejected";
}

interface ReportProofPacket {
	readonly method: "work_owner_accept";
	readonly projectId: string;
	readonly workItemId: string;
	readonly shownRevision: number;
	readonly expectedRowVersion: number;
	readonly requestId: string;
}

export function evaluateReportProofAcceptance(input: {
	readonly projectId: string;
	readonly workItemId: string;
	readonly shownRevision: number;
	readonly currentRevision: number;
	readonly expectedRowVersion: number;
	readonly managerClosed: boolean;
	readonly alreadyAccepted: boolean;
	readonly networkState: "connected" | "offline" | "failed";
	readonly receipt?: ReportProofReceipt | null;
}): Effect.Effect<{
	readonly outcome: ReportProofOutcome;
	readonly packet: ReportProofPacket | null;
}> {
	return Effect.gen(function* () {
		if (input.alreadyAccepted) {
			return { outcome: "already_accepted" as const, packet: null };
		}
		if (!input.managerClosed || input.shownRevision !== input.currentRevision) {
			return { outcome: "stale_acceptance" as const, packet: null };
		}
		const requestId = yield* deriveEffectKey(
			"hudson/work_owner_accept/v1",
			input.projectId,
			input.workItemId,
			String(input.shownRevision),
			String(input.expectedRowVersion),
		).pipe(Effect.orDie);
		const packet: ReportProofPacket = {
			method: "work_owner_accept",
			projectId: input.projectId,
			workItemId: input.workItemId,
			shownRevision: input.shownRevision,
			expectedRowVersion: input.expectedRowVersion,
			requestId,
		};
		if (input.receipt && input.receipt.requestId === requestId) {
			if (input.receipt.status === "delivered" || input.receipt.status === "applied") {
				return { outcome: "delivered" as const, packet };
			}
			if (input.receipt.status === "failed" || input.receipt.status === "rejected") {
				return { outcome: "failed" as const, packet };
			}
			if (input.receipt.status === "sending") {
				return { outcome: "sending" as const, packet };
			}
			return { outcome: "queued" as const, packet };
		}
		if (input.networkState === "offline") {
			return { outcome: "queued" as const, packet };
		}
		if (input.networkState === "failed") {
			return { outcome: "failed" as const, packet };
		}
		return { outcome: "sending" as const, packet };
	});
}

export const HUDSON_MIGRATION_PROMPT = `Export everything durable you know about me so I can move my personal context into Hudson.

Reply with a single Markdown document under 2,000 words using only the sections below (skip any section with nothing to add). Write concise bullet points in the form \`- **Topic**: concise fact or preference\`.

Strict exclusions: never include passwords, API keys, tokens, account numbers, payment cards, government IDs, private keys, or one-off chat ephemera.

## Identity
## Profession and work
## Communication preferences
## Recurring people
## Health and dietary
## Interests and hobbies
## Ongoing projects
## Working style and values
## Travel
## Shopping
## Tools and environment
## Anything else durable`;

export const MEMORY_APPLY_UNDO_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export interface MemoryEntry {
	readonly memoryId: string;
	readonly subject: string;
	readonly text: string;
	readonly category: "profile" | "preference" | "knowledge" | "decision" | "lesson";
	readonly privacy: "normal" | "owner_private";
	readonly revision: number;
	readonly tags: readonly string[];
}

interface MemoryApplyUndoRecord {
	readonly undoId: string;
	readonly memoryId: string;
	readonly previousEntry: MemoryEntry | null;
	readonly appliedAt: number;
}

interface MemoryImportLineError {
	readonly lineNumber: number;
	readonly reason: string;
}

interface MemoryControllerState {
	readonly entries: ReadonlyMap<string, MemoryEntry>;
	readonly tombstonedIds: ReadonlySet<string>;
	readonly undoRecords: readonly MemoryApplyUndoRecord[];
	readonly lastImportProvenance: string | null;
}

interface MemoryControllerService {
	readonly state: SubscriptionRef.SubscriptionRef<MemoryControllerState>;
	readonly applyEdit: (input: {
		readonly memoryId: string;
		readonly expectedRevision: number;
		readonly next: Omit<MemoryEntry, "memoryId" | "revision">;
	}) => Effect.Effect<{ readonly entry: MemoryEntry; readonly undoId: string }, ScreenActionError>;
	readonly undoApply: (undoId: string) => Effect.Effect<void, ScreenActionError>;
	readonly importBulk: (input: {
		readonly provenance: string;
		readonly lines: readonly {
			readonly lineNumber: number;
			readonly entry?: Omit<MemoryEntry, "revision">;
			readonly error?: string;
		}[];
	}) => Effect.Effect<{
		readonly importedCount: number;
		readonly skippedTombstoned: readonly string[];
		readonly lineErrors: readonly MemoryImportLineError[];
	}>;
	readonly forgetHard: (
		memoryId: string,
	) => Effect.Effect<{ readonly memoryId: string; readonly tombstoned: true }>;
}

interface MemoryTombstoneStore {
	readonly list: () => Effect.Effect<ReadonlySet<string>>;
	readonly add: (memoryId: string) => Effect.Effect<void>;
	readonly has: (memoryId: string) => Effect.Effect<boolean>;
}

export function createInMemoryTombstoneStore(initialIds?: Iterable<string>): MemoryTombstoneStore {
	const ids = new Set<string>(initialIds);
	return {
		list: () => Effect.sync(() => new Set(ids)),
		add: (memoryId) =>
			Effect.sync(() => {
				ids.add(memoryId);
			}),
		has: (memoryId) => Effect.sync(() => ids.has(memoryId)),
	};
}

const defaultMemoryTombstoneStores = new Map<string, MemoryTombstoneStore>();

function getDefaultMemoryTombstoneStore(scopeKey: string): MemoryTombstoneStore {
	let store = defaultMemoryTombstoneStores.get(scopeKey);
	if (!store) {
		store = createInMemoryTombstoneStore();
		defaultMemoryTombstoneStores.set(scopeKey, store);
	}
	return store;
}

export function createMemoryController(
	initialEntries: readonly MemoryEntry[] = [],
	options?: {
		readonly tombstoneStore?: MemoryTombstoneStore;
		readonly scopeKey?: string;
	},
): Effect.Effect<MemoryControllerService> {
	return Effect.gen(function* () {
		const tombstoneStore =
			options?.tombstoneStore ?? getDefaultMemoryTombstoneStore(options?.scopeKey ?? "default");
		const persistedTombstones = yield* tombstoneStore.list();
		const initialMap = new Map<string, MemoryEntry>();
		for (const entry of initialEntries) {
			if (!persistedTombstones.has(entry.memoryId)) {
				initialMap.set(entry.memoryId, entry);
			}
		}
		const state = yield* SubscriptionRef.make<MemoryControllerState>({
			entries: initialMap,
			tombstonedIds: new Set(persistedTombstones),
			undoRecords: [],
			lastImportProvenance: null,
		});
		const undoSeqRef = yield* Ref.make(0);
		const forgottenUndoIdsRef = yield* Ref.make<ReadonlySet<string>>(new Set());
		const mutationSem = yield* Semaphore.make(1);

		return {
			state,
			applyEdit: (input) =>
				Effect.gen(function* () {
					const preTombstoned = yield* tombstoneStore.has(input.memoryId);
					return yield* mutationSem.withPermit(
						Effect.gen(function* () {
							const cur = yield* SubscriptionRef.get(state);
							const storeTombstoned =
								preTombstoned ||
								cur.tombstonedIds.has(input.memoryId) ||
								(yield* tombstoneStore.has(input.memoryId));
							if (storeTombstoned) {
								return yield* Effect.fail(
									new ScreenActionError({
										code: "tombstoned_cannot_resurrect",
										message: `Memory ${input.memoryId} was permanently forgotten and cannot be edited or resurrected.`,
									}),
								);
							}
							const prev = cur.entries.get(input.memoryId) ?? null;
							const currentRev = prev?.revision ?? 0;
							if (input.expectedRevision !== currentRev) {
								return yield* Effect.fail(
									new ScreenActionError({
										code: "stale_version",
										message: `Expected memory revision ${input.expectedRevision} does not match ${currentRev}.`,
									}),
								);
							}
							const now = yield* Clock.currentTimeMillis;
							const undoSeq = yield* Ref.updateAndGet(undoSeqRef, (n) => n + 1);
							const undoId = `mem-undo-${undoSeq}`;
							const nextEntry: MemoryEntry = {
								memoryId: input.memoryId,
								...input.next,
								revision: currentRev + 1,
							};
							yield* SubscriptionRef.update(state, (s) => {
								const nextEntries = new Map(s.entries);
								nextEntries.set(input.memoryId, nextEntry);
								return {
									...s,
									entries: nextEntries,
									undoRecords: [
										...s.undoRecords,
										{ undoId, memoryId: input.memoryId, previousEntry: prev, appliedAt: now },
									],
								};
							});
							return { entry: nextEntry, undoId };
						}),
					);
				}),
			undoApply: (undoId) =>
				mutationSem.withPermit(
					Effect.gen(function* () {
						const forgottenUndoIds = yield* Ref.get(forgottenUndoIdsRef);
						if (forgottenUndoIds.has(undoId)) {
							return yield* Effect.fail(
								new ScreenActionError({
									code: "tombstoned_cannot_resurrect",
									message: "Memory was hard-forgotten; undo cannot resurrect it.",
								}),
							);
						}
						const cur = yield* SubscriptionRef.get(state);
						const record = cur.undoRecords.find((u) => u.undoId === undoId);
						if (!record) {
							return yield* Effect.fail(
								new ScreenActionError({
									code: "ineligible",
									message: `Unknown memory undo record: ${undoId}`,
								}),
							);
						}
						// invariant(BP05-3.3/AD-29): memory_forget tombstones must never be resurrected by undo or re-import
						if (
							cur.tombstonedIds.has(record.memoryId) ||
							(yield* tombstoneStore.has(record.memoryId))
						) {
							return yield* Effect.fail(
								new ScreenActionError({
									code: "tombstoned_cannot_resurrect",
									message: `Memory ${record.memoryId} was hard-forgotten; undo cannot resurrect it.`,
								}),
							);
						}
						const now = yield* Clock.currentTimeMillis;
						if (now - record.appliedAt > MEMORY_APPLY_UNDO_WINDOW_MS) {
							return yield* Effect.fail(
								new ScreenActionError({
									code: "undo_window_expired",
									message: "30-day memory undo window has expired.",
								}),
							);
						}
						yield* SubscriptionRef.update(state, (s) => {
							const nextEntries = new Map(s.entries);
							if (record.previousEntry) {
								nextEntries.set(record.memoryId, record.previousEntry);
							} else {
								nextEntries.delete(record.memoryId);
							}
							return {
								...s,
								entries: nextEntries,
								undoRecords: s.undoRecords.filter((u) => u.undoId !== undoId),
							};
						});
					}),
				),
			importBulk: (input) =>
				Effect.gen(function* () {
					const preList = yield* tombstoneStore.list();
					const preTombstones = new Set<string>(preList);
					for (const line of input.lines) {
						if (!line.error && line.entry && !preTombstones.has(line.entry.memoryId)) {
							if (yield* tombstoneStore.has(line.entry.memoryId)) {
								preTombstones.add(line.entry.memoryId);
							}
						}
					}
					// invariant(BP05-3.3/AD-29): re-verify tombstones inside mutationSem and merge via update so a concurrent forgetHard can never be overwritten or resurrected
					return yield* mutationSem.withPermit(
						Effect.gen(function* () {
							const cur = yield* SubscriptionRef.get(state);
							const latestTombstones = yield* tombstoneStore.list();
							const mergedTombstones = new Set<string>([
								...cur.tombstonedIds,
								...preTombstones,
								...latestTombstones,
							]);
							const nextEntries = new Map(cur.entries);
							const skippedTombstoned: string[] = [];
							const lineErrors: MemoryImportLineError[] = [];
							let importedCount = 0;

							for (const line of input.lines) {
								if (line.error) {
									lineErrors.push({ lineNumber: line.lineNumber, reason: line.error });
									continue;
								}
								if (!line.entry) continue;
								const isTombstoned =
									mergedTombstones.has(line.entry.memoryId) ||
									(yield* tombstoneStore.has(line.entry.memoryId));
								if (isTombstoned) {
									mergedTombstones.add(line.entry.memoryId);
									nextEntries.delete(line.entry.memoryId);
									skippedTombstoned.push(line.entry.memoryId);
									continue;
								}
								const prevRev = nextEntries.get(line.entry.memoryId)?.revision ?? 0;
								nextEntries.set(line.entry.memoryId, {
									...line.entry,
									revision: prevRev + 1,
								});
								importedCount++;
							}

							for (const id of mergedTombstones) {
								nextEntries.delete(id);
							}

							yield* SubscriptionRef.update(state, (s) => ({
								...s,
								entries: nextEntries,
								tombstonedIds: mergedTombstones,
								undoRecords: s.undoRecords.filter((u) => !mergedTombstones.has(u.memoryId)),
								lastImportProvenance: input.provenance,
							}));
							return { importedCount, skippedTombstoned, lineErrors };
						}),
					);
				}),
			forgetHard: (memoryId) =>
				mutationSem.withPermit(
					Effect.gen(function* () {
						yield* tombstoneStore.add(memoryId);
						const cur = yield* SubscriptionRef.get(state);
						const removedUndoIds = cur.undoRecords
							.filter((u) => u.memoryId === memoryId)
							.map((u) => u.undoId);
						if (removedUndoIds.length > 0) {
							yield* Ref.update(forgottenUndoIdsRef, (set) => {
								const next = new Set(set);
								for (const id of removedUndoIds) next.add(id);
								return next;
							});
						}
						yield* SubscriptionRef.update(state, (s) => {
							const nextEntries = new Map(s.entries);
							nextEntries.delete(memoryId);
							const nextTombstones = new Set(s.tombstonedIds);
							nextTombstones.add(memoryId);
							return {
								...s,
								entries: nextEntries,
								tombstonedIds: nextTombstones,
								undoRecords: s.undoRecords.filter((u) => u.memoryId !== memoryId),
							};
						});
						return { memoryId, tombstoned: true as const };
					}),
				),
		};
	});
}

export function defaultSpaceRefreshPrompt(space: {
	readonly title: string;
	readonly slug: string;
}): string {
	return `Refresh the "${space.title}" Space (${space.slug}) from its latest SQLite rows and update the board.`;
}

export function buildSpaceRefreshSubmission(
	space: { readonly title: string; readonly slug: string },
	ownerEditedPrompt?: string,
): string {
	if (ownerEditedPrompt !== undefined && ownerEditedPrompt.trim().length > 0) {
		return ownerEditedPrompt;
	}
	return defaultSpaceRefreshPrompt(space);
}

interface SpaceSqlTableColumn {
	readonly name: string;
	readonly declaredType: string;
	readonly primaryKey: boolean;
}

interface SpaceSqlRowIdentity {
	readonly hasPrimaryKey: boolean;
	readonly rowKey: string;
	readonly values: Readonly<Record<string, string | number | boolean | null>>;
}

function coerceSpaceSqlValue(raw: unknown, declaredType: string): string | number | boolean | null {
	if (raw === null || raw === undefined) return null;
	const upper = declaredType.toUpperCase();
	if (upper.includes("INT")) {
		const n = typeof raw === "number" ? raw : Number(raw);
		return Number.isSafeInteger(n) ? n : String(raw);
	}
	if (
		upper.includes("REAL") ||
		upper.includes("FLOAT") ||
		upper.includes("DOUBLE") ||
		upper.includes("NUM")
	) {
		const n = typeof raw === "number" ? raw : Number(raw);
		return Number.isFinite(n) ? n : String(raw);
	}
	if (upper.includes("BOOL")) {
		if (typeof raw === "boolean") return raw;
		if (raw === 1 || raw === "1" || raw === "true") return true;
		if (raw === 0 || raw === "0" || raw === "false") return false;
	}
	return String(raw);
}

export function buildSpaceSqlRowIdentity(
	columns: readonly SpaceSqlTableColumn[],
	row: Readonly<Record<string, unknown>>,
	rowIndex: number,
): SpaceSqlRowIdentity {
	const pkCols = columns.filter((c) => c.primaryKey);
	const coerced: Record<string, string | number | boolean | null> = {};
	for (const col of columns) {
		coerced[col.name] = coerceSpaceSqlValue(row[col.name], col.declaredType);
	}
	if (pkCols.length > 0) {
		const pkTuple = pkCols.map((c) => coerced[c.name] ?? null);
		return {
			hasPrimaryKey: true,
			rowKey: `pk:${sha256Hex(canonicalJson(pkTuple))}`,
			values: coerced,
		};
	}
	const rowid = row._rowid_ ?? row.rowid;
	if (typeof rowid === "number" && Number.isSafeInteger(rowid)) {
		return {
			hasPrimaryKey: false,
			rowKey: `rowid:${rowid}`,
			values: coerced,
		};
	}
	return {
		hasPrimaryKey: false,
		rowKey: `tuple:${rowIndex}:${sha256Hex(canonicalJson(coerced))}`,
		values: coerced,
	};
}

interface SpaceSqlMutationRequest {
	readonly hostId: string;
	readonly spaceSlug: string;
	readonly rawSql: string;
	readonly params: readonly (string | number | boolean | null)[];
	readonly mutationFingerprint: string;
	readonly confirmationMatchesExisting: boolean;
}

export function createSpaceSqlMutationRequest(input: {
	readonly hostId: string;
	readonly spaceSlug: string;
	readonly rawSql: string;
	readonly params?: readonly (string | number | boolean | null)[];
	readonly existingFingerprint?: string;
}): SpaceSqlMutationRequest {
	const params = input.params ?? [];
	const mutationFingerprint = sha256Hex(
		canonicalJson({
			hostId: input.hostId,
			spaceSlug: input.spaceSlug,
			rawSql: input.rawSql,
			params,
		}),
	);
	return {
		hostId: input.hostId,
		spaceSlug: input.spaceSlug,
		rawSql: input.rawSql,
		params,
		mutationFingerprint,
		confirmationMatchesExisting:
			input.existingFingerprint !== undefined && input.existingFingerprint === mutationFingerprint,
	};
}

interface QuestionnaireFieldSpec {
	readonly id: string;
	readonly label: string;
	readonly required: boolean;
	readonly kind: "single" | "multi" | "text";
	readonly options?: readonly string[];
}

interface QuestionnaireStepSpec {
	readonly id: string;
	readonly title: string;
	readonly fields: readonly QuestionnaireFieldSpec[];
}

export interface QuestionnaireState {
	readonly interactionId: string;
	readonly hostId: string;
	readonly threadId: string;
	readonly steps: readonly QuestionnaireStepSpec[];
	readonly currentStepIndex: number;
	readonly answers: Readonly<Record<string, string | readonly string[]>>;
	readonly errors: Readonly<Record<string, string>>;
	readonly submittedRequestId: string | null;
}

export function createQuestionnaireState(input: {
	readonly interactionId: string;
	readonly hostId: string;
	readonly threadId: string;
	readonly steps: readonly QuestionnaireStepSpec[];
}): QuestionnaireState {
	return {
		interactionId: input.interactionId,
		hostId: input.hostId,
		threadId: input.threadId,
		steps: input.steps,
		currentStepIndex: 0,
		answers: {},
		errors: {},
		submittedRequestId: null,
	};
}

function validateQuestionnaireStep(
	state: QuestionnaireState,
	stepIndex = state.currentStepIndex,
): { readonly valid: boolean; readonly errors: Readonly<Record<string, string>> } {
	const step = state.steps[stepIndex];
	if (!step) return { valid: true, errors: {} };
	const errors: Record<string, string> = {};
	for (const field of step.fields) {
		const val = state.answers[field.id];
		if (field.required) {
			if (
				val === undefined ||
				(typeof val === "string" && val.trim().length === 0) ||
				(Array.isArray(val) && val.length === 0)
			) {
				errors[field.id] = `${field.label} is required.`;
				continue;
			}
		}
		if (field.options && val !== undefined) {
			if (typeof val === "string" && val.length > 0 && !field.options.includes(val)) {
				errors[field.id] = `Invalid option for ${field.label}.`;
			} else if (Array.isArray(val) && val.some((v) => !field.options?.includes(v))) {
				errors[field.id] = `Invalid option for ${field.label}.`;
			}
		}
	}
	return { valid: Object.keys(errors).length === 0, errors };
}

export function setQuestionnaireAnswer(
	state: QuestionnaireState,
	fieldId: string,
	value: string | readonly string[],
): QuestionnaireState {
	const nextErrors = { ...state.errors };
	delete nextErrors[fieldId];
	return {
		...state,
		answers: { ...state.answers, [fieldId]: value },
		errors: nextErrors,
	};
}

export function advanceQuestionnaireStep(state: QuestionnaireState): QuestionnaireState {
	const check = validateQuestionnaireStep(state);
	if (!check.valid) {
		return { ...state, errors: check.errors };
	}
	return {
		...state,
		currentStepIndex: Math.min(state.steps.length - 1, state.currentStepIndex + 1),
		errors: {},
	};
}

export function buildQuestionnaireSubmitIntent(
	state: QuestionnaireState,
	clientIntentId: string,
): Effect.Effect<DurableIntentInput, ScreenActionError> {
	return Effect.gen(function* () {
		const allErrors: Record<string, string> = {};
		for (let i = 0; i < state.steps.length; i++) {
			const res = validateQuestionnaireStep(state, i);
			Object.assign(allErrors, res.errors);
		}
		if (Object.keys(allErrors).length > 0) {
			return yield* Effect.fail(
				new ScreenActionError({
					code: "validation_failed",
					message: Object.values(allErrors).join(" "),
				}),
			);
		}
		return {
			clientIntentId,
			hostId: state.hostId,
			threadId: state.threadId,
			operationKind: "interaction.answer",
			payload: {
				interactionId: state.interactionId,
				answers: state.answers,
			},
		};
	});
}

export const SETTINGS_SCREEN_IDS = [
	"account",
	"advanced",
	"appearance",
	"browser",
	"channels",
	"general",
	"keyboard",
	"models",
	"notifications",
	"payments",
	"preauthorisations",
	"projects",
	"storage",
	"tools",
	"usage",
] as const;

export type SettingsScreenId = (typeof SETTINGS_SCREEN_IDS)[number];

interface SettingsScreenDescriptor {
	readonly id: SettingsScreenId;
	readonly path: `/settings/${SettingsScreenId}`;
	readonly title: string;
	readonly readAuthority: "device_prefs" | "account" | "host" | "mixed";
	readonly readMethod: string;
	readonly writeMethod: string | null;
	readonly usesRedactedSecrets: boolean;
	readonly probeKinds: readonly SettingsProbeKind[];
}

export const SETTINGS_SCREEN_REGISTRY: Readonly<
	Record<SettingsScreenId, SettingsScreenDescriptor>
> = {
	account: {
		id: "account",
		path: "/settings/account",
		title: "Account",
		readAuthority: "account",
		readMethod: "account.read",
		writeMethod: "account.op",
		usesRedactedSecrets: false,
		probeKinds: [],
	},
	advanced: {
		id: "advanced",
		path: "/settings/advanced",
		title: "Advanced",
		readAuthority: "mixed",
		readMethod: "host.settings.get",
		writeMethod: "host.settings.set",
		usesRedactedSecrets: false,
		probeKinds: ["ReadFacts"],
	},
	appearance: {
		id: "appearance",
		path: "/settings/appearance",
		title: "Appearance",
		readAuthority: "device_prefs",
		readMethod: "device_prefs",
		writeMethod: "device_prefs",
		usesRedactedSecrets: false,
		probeKinds: [],
	},
	browser: {
		id: "browser",
		path: "/settings/browser",
		title: "Browser",
		readAuthority: "host",
		readMethod: "browser.hosts.list",
		writeMethod: "browser.preferences.set",
		usesRedactedSecrets: false,
		probeKinds: [],
	},
	channels: {
		id: "channels",
		path: "/settings/channels",
		title: "Channels",
		readAuthority: "mixed",
		readMethod: "channel.bindings.list",
		writeMethod: "channel.binding.update",
		usesRedactedSecrets: true,
		probeKinds: [],
	},
	general: {
		id: "general",
		path: "/settings/general",
		title: "General",
		readAuthority: "device_prefs",
		readMethod: "device_prefs",
		writeMethod: "device_prefs",
		usesRedactedSecrets: false,
		probeKinds: [],
	},
	keyboard: {
		id: "keyboard",
		path: "/settings/keyboard",
		title: "Keyboard",
		readAuthority: "device_prefs",
		readMethod: "device_prefs",
		writeMethod: "device_prefs",
		usesRedactedSecrets: false,
		probeKinds: [],
	},
	models: {
		id: "models",
		path: "/settings/models",
		title: "Models",
		readAuthority: "host",
		readMethod: "harness.list",
		writeMethod: "host.settings.set",
		usesRedactedSecrets: false,
		probeKinds: [],
	},
	notifications: {
		id: "notifications",
		path: "/settings/notifications",
		title: "Notifications",
		readAuthority: "mixed",
		readMethod: "account.read",
		writeMethod: "account.op",
		usesRedactedSecrets: false,
		probeKinds: [],
	},
	payments: {
		id: "payments",
		path: "/settings/payments",
		title: "Payments",
		readAuthority: "host",
		readMethod: "payments.status",
		writeMethod: "payments.preferences.set",
		usesRedactedSecrets: false,
		probeKinds: [],
	},
	preauthorisations: {
		id: "preauthorisations",
		path: "/settings/preauthorisations",
		title: "Preauthorisations",
		readAuthority: "host",
		readMethod: "preauth.list",
		writeMethod: "preauth.set",
		usesRedactedSecrets: false,
		probeKinds: [],
	},
	projects: {
		id: "projects",
		path: "/settings/projects",
		title: "Projects",
		readAuthority: "account",
		readMethod: "project.read",
		writeMethod: "project.op",
		usesRedactedSecrets: false,
		probeKinds: [],
	},
	storage: {
		id: "storage",
		path: "/settings/storage",
		title: "Storage",
		readAuthority: "mixed",
		readMethod: "host.storage",
		writeMethod: "host.settings.set",
		usesRedactedSecrets: true,
		probeKinds: [],
	},
	tools: {
		id: "tools",
		path: "/settings/tools",
		title: "Tools",
		readAuthority: "host",
		readMethod: "capability.list",
		writeMethod: "capability.secret.set",
		usesRedactedSecrets: true,
		probeKinds: ["ToolServerProbe"],
	},
	usage: {
		id: "usage",
		path: "/settings/usage",
		title: "Usage",
		readAuthority: "mixed",
		readMethod: "inference.usage.query",
		writeMethod: null,
		usesRedactedSecrets: false,
		probeKinds: [],
	},
};

export const GeneralSettingsValidation = Validation.make(
	{
		hubUrl: {
			rules: [
				Validation.Rule.url({ requireProtocol: true, message: "Enter a valid http(s) Hub URL" }),
			],
		},
		notificationFoldThreshold: {
			required: "Fold threshold is required",
			rules: [
				[
					(value) => /^\d+$/u.test(value) && Number(value) >= 1,
					"Fold threshold must be an integer >= 1",
				],
			],
		},
	},
	{ mode: "onChange" },
);

export const PaymentSettingsValidation = Validation.make(
	{
		currencyCode: {
			required: "Currency code is required",
			rules: [
				[
					(value) => /^[A-Z]{3}$/u.test(value.trim().toUpperCase()),
					"Use a 3-letter ISO currency code",
				],
			],
		},
		dailyBudgetMinorUnits: {
			required: "Budget is required",
			rules: [
				[
					(value) =>
						/^\d+$/u.test(value) && Number.isSafeInteger(Number(value)) && Number(value) >= 0,
					"Budget must be a non-negative integer in minor units",
				],
			],
		},
	},
	{ mode: "onChange" },
);

export const KeeperDepositValidation = Validation.make(
	{
		providerId: {
			required: "Provider is required",
			rules: [Validation.Rule.minLength(2, "Provider ID is too short")],
		},
		providerKey: {
			value: Schema.Redacted(Schema.String),
			required: "Provider key is required",
			rules: [
				[
					(value) => {
						const len = Redacted.value(value).length;
						return len >= 1 && len <= 8192;
					},
					"Provider key must be between 1 and 8192 characters",
				],
			],
		},
	},
	{ mode: "onChange" },
);

export const ToolSecretValidation = Validation.make(
	{
		secretName: {
			required: "Secret name is required",
			rules: [
				Validation.Rule.pattern(
					/^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/u,
					"Secret name must start with a letter or underscore",
				),
			],
		},
		secretValue: {
			value: Schema.Redacted(Schema.String),
			required: "Secret value is required",
			rules: [[(value) => Redacted.value(value).length > 0, "Secret value cannot be empty"]],
		},
	},
	{ mode: "onChange" },
);

export function normalizeNullableOverride(
	raw: string | null | undefined,
): string | null | undefined {
	if (raw === undefined) return undefined;
	if (raw === null) return null;
	const trimmed = raw.trim();
	return trimmed.length === 0 ? null : trimmed;
}

const ZERO_DECIMAL_CURRENCIES = new Set([
	"BIF",
	"CLP",
	"DJF",
	"GNF",
	"ISK",
	"JPY",
	"KMF",
	"KRW",
	"PYG",
	"RWF",
	"UGX",
	"UYI",
	"VUV",
	"VND",
	"XAF",
	"XOF",
	"XPF",
]);

const THREE_DECIMAL_CURRENCIES = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);
const FOUR_DECIMAL_CURRENCIES = new Set(["CLF", "UYW"]);
const currencyExponentCache = new Map<string, number>();

export function currencyMinorExponent(currencyCode: string): number {
	const code = currencyCode.trim().toUpperCase();
	const cached = currencyExponentCache.get(code);
	if (cached !== undefined) return cached;
	let exp: number;
	if (ZERO_DECIMAL_CURRENCIES.has(code)) {
		exp = 0;
	} else if (THREE_DECIMAL_CURRENCIES.has(code)) {
		exp = 3;
	} else if (FOUR_DECIMAL_CURRENCIES.has(code)) {
		exp = 4;
	} else if (/^[A-Z]{3}$/u.test(code)) {
		try {
			const resolved = new Intl.NumberFormat("en", {
				style: "currency",
				currency: code,
			}).resolvedOptions().maximumFractionDigits;
			exp =
				typeof resolved === "number" && Number.isInteger(resolved) && resolved >= 0 ? resolved : 2;
		} catch {
			exp = 2;
		}
	} else {
		exp = 2;
	}
	currencyExponentCache.set(code, exp);
	return exp;
}

export function formatMinorUnits(amountMinorUnits: number, currencyCode: string): string {
	const code = currencyCode.trim().toUpperCase();
	const exp = currencyMinorExponent(code);
	const factor = 10 ** exp;
	const major = amountMinorUnits / factor;
	return `${code} ${major.toFixed(exp)}`;
}

export function parseDisplayCurrencyToMinorUnits(
	displayValue: string,
	currencyCode: string,
): Effect.Effect<number, ScreenActionError> {
	const cleaned = displayValue.trim();
	const exp = currencyMinorExponent(currencyCode);
	const re = exp === 0 ? /^\d+$/u : new RegExp(`^\\d+(?:\\.\\d{1,${exp}})?$`, "u");
	if (!re.test(cleaned)) {
		return Effect.fail(
			new ScreenActionError({
				code: "invalid_minor_units",
				message: `Invalid currency amount "${displayValue}" for ${currencyCode.toUpperCase()}.`,
			}),
		);
	}
	const [wholeStr, fracStr = ""] = cleaned.split(".");
	const paddedFrac = exp === 0 ? "" : fracStr.padEnd(exp, "0").slice(0, exp);
	const minor = Number(`${wholeStr}${paddedFrac}`);
	if (!Number.isSafeInteger(minor) || minor < 0) {
		return Effect.fail(
			new ScreenActionError({
				code: "invalid_minor_units",
				message: "Payment budget minor units out of safe integer bounds.",
			}),
		);
	}
	return Effect.succeed(minor);
}

export const READ_PROJECT_BEFORE_WRITE_MESSAGE = "Read this project before changing its settings.";

export function assertProjectReadBeforeWrite(input: {
	readonly hasReadProject: boolean;
	readonly expectedVersion: number;
	readonly currentVersion: number;
}): Effect.Effect<void, ScreenActionError> {
	if (!input.hasReadProject) {
		return Effect.fail(
			new ScreenActionError({
				code: "read_before_write_required",
				message: READ_PROJECT_BEFORE_WRITE_MESSAGE,
			}),
		);
	}
	if (input.expectedVersion !== input.currentVersion) {
		return Effect.fail(
			new ScreenActionError({
				code: "stale_version",
				message: `Project settings version conflict: expected ${input.expectedVersion}, current ${input.currentVersion}.`,
			}),
		);
	}
	return Effect.void;
}

export const SETUP_ERROR_MESSAGES = {
	hostInvitationExpired: "The host invitation expired.",
	offeredKeyMismatch: "The offered signing key does not match the invitation.",
	passkeyWrongControlPlane: "The passkey belongs to a different control plane.",
} as const;

export type SettingsProbeKind = "ToolServerProbe" | "ReadFacts";

interface SettingsProbeState<T = unknown> {
	readonly probeKey: string;
	readonly hostId: string;
	readonly kind: SettingsProbeKind;
	readonly status: "idle" | "probing" | "ready" | "error" | "cancelled";
	readonly result: T | null;
	readonly errorMessage: string | null;
	readonly generation: number;
}

export interface SettingsProbeCoordinatorService {
	readonly state: SubscriptionRef.SubscriptionRef<
		ReadonlyMap<SettingsProbeKind, SettingsProbeState>
	>;
	readonly setActiveHost: (hostId: string) => Effect.Effect<void>;
	readonly runProbe: <T>(options: {
		readonly hostId: string;
		readonly kind: SettingsProbeKind;
		readonly inputs: unknown;
		readonly execute: (signal: AbortSignal) => Effect.Effect<T, unknown>;
	}) => Effect.Effect<SettingsProbeState<T>>;
	readonly invalidateProbe: (kind: SettingsProbeKind) => Effect.Effect<void>;
	readonly invalidateAll: () => Effect.Effect<void>;
}

export class SettingsProbeCoordinator extends Context.Service<
	SettingsProbeCoordinator,
	SettingsProbeCoordinatorService
>()("@hudson/ui-logic/SettingsProbeCoordinator") {}

export function createSettingsProbeCoordinator(
	initialHostId: string,
): Effect.Effect<SettingsProbeCoordinatorService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const activeHostRef = yield* Ref.make(initialHostId);
		const generationRef = yield* Ref.make(0);
		const state = yield* SubscriptionRef.make<ReadonlyMap<SettingsProbeKind, SettingsProbeState>>(
			new Map(),
		);
		const activeProbesRef = yield* Ref.make<
			Map<
				SettingsProbeKind,
				{ readonly controller: AbortController; readonly fiber: Fiber.Fiber<void, never> }
			>
		>(new Map());
		const runScope = yield* Effect.scope;

		const cancelProbe = (kind: SettingsProbeKind) =>
			Effect.gen(function* () {
				const prev = yield* Ref.modify(activeProbesRef, (map) => {
					const found = map.get(kind);
					if (!found) return [null, map] as const;
					const next = new Map(map);
					next.delete(kind);
					return [found, next] as const;
				});
				if (prev) {
					prev.controller.abort(new Error(`probe ${kind} invalidated`));
					yield* Fiber.interrupt(prev.fiber);
				}
			});

		const cancelAll = Effect.gen(function* () {
			const all = yield* Ref.getAndSet(activeProbesRef, new Map());
			for (const entry of all.values()) {
				entry.controller.abort(new Error("all probes invalidated"));
				yield* Fiber.interrupt(entry.fiber);
			}
		});
		yield* Effect.addFinalizer(() => cancelAll);

		return {
			state,
			setActiveHost: (hostId) =>
				Effect.gen(function* () {
					const prevHost = yield* Ref.get(activeHostRef);
					if (prevHost === hostId) return;
					yield* Ref.set(activeHostRef, hostId);
					yield* Ref.update(generationRef, (g) => g + 1);
					yield* cancelAll;
					yield* SubscriptionRef.update(state, (map) => {
						const next = new Map<SettingsProbeKind, SettingsProbeState>();
						for (const [kind, entry] of map) {
							next.set(kind, {
								...entry,
								status: "cancelled",
								result: null,
								errorMessage: null,
							});
						}
						return next;
					});
				}),
			runProbe: <T>(options: {
				readonly hostId: string;
				readonly kind: SettingsProbeKind;
				readonly inputs: unknown;
				readonly execute: (signal: AbortSignal) => Effect.Effect<T, unknown>;
			}) =>
				Effect.gen(function* () {
					yield* cancelProbe(options.kind);
					const gen = yield* Ref.updateAndGet(generationRef, (g) => g + 1);
					const probeKey = `${options.hostId}:${options.kind}:${sha256Hex(canonicalJson(options.inputs ?? null))}`;
					const probingState: SettingsProbeState<T> = {
						probeKey,
						hostId: options.hostId,
						kind: options.kind,
						status: "probing",
						result: null,
						errorMessage: null,
						generation: gen,
					};
					yield* SubscriptionRef.update(state, (map) => {
						const next = new Map(map);
						next.set(options.kind, probingState);
						return next;
					});

					const controller = new AbortController();
					const fiber = yield* Effect.forkIn(
						Effect.gen(function* () {
							const exit = yield* Effect.exit(options.execute(controller.signal));
							const currentHost = yield* Ref.get(activeHostRef);
							const currentEntry = (yield* SubscriptionRef.get(state)).get(options.kind);
							if (
								controller.signal.aborted ||
								currentHost !== options.hostId ||
								currentEntry?.probeKey !== probeKey ||
								currentEntry?.generation !== gen
							) {
								return;
							}
							const settled: SettingsProbeState<T> = Exit.isSuccess(exit)
								? {
										probeKey,
										hostId: options.hostId,
										kind: options.kind,
										status: "ready",
										result: exit.value,
										errorMessage: null,
										generation: gen,
									}
								: {
										probeKey,
										hostId: options.hostId,
										kind: options.kind,
										status: "error",
										result: null,
										errorMessage: String(exit.cause),
										generation: gen,
									};
							yield* SubscriptionRef.update(state, (map) => {
								const next = new Map(map);
								next.set(options.kind, settled);
								return next;
							});
						}),
						runScope,
					);

					yield* Ref.update(activeProbesRef, (map) => {
						const next = new Map(map);
						next.set(options.kind, { controller, fiber });
						return next;
					});
					return probingState;
				}),
			invalidateProbe: (kind) =>
				Effect.gen(function* () {
					yield* Ref.update(generationRef, (g) => g + 1);
					yield* cancelProbe(kind);
					yield* SubscriptionRef.update(state, (map) => {
						const prev = map.get(kind);
						if (!prev) return map;
						const next = new Map(map);
						next.set(kind, { ...prev, status: "cancelled", result: null });
						return next;
					});
				}),
			invalidateAll: () =>
				Effect.gen(function* () {
					yield* Ref.update(generationRef, (g) => g + 1);
					yield* cancelAll;
					yield* SubscriptionRef.set(state, new Map());
				}),
		};
	});
}
