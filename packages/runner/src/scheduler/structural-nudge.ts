import { existsSync, lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { ConversationId } from "@hudson/protocol/ids";
import type { JournalOp, ThreadJournalService, ThreadReadTx } from "@hudson/store/journal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type { RunnerError } from "../types.ts";
import { mapJournalError, parseJsonObject } from "./parsing.ts";
import type { TurnSchedulerContext } from "./types.ts";

const MAX_STRUCTURAL_NUDGES = 3;
const STRUCTURAL_NUDGE_DOCUMENT_KIND = "hudson.structural-nudge";

type StructuralSignal =
	| {
			readonly kind: "unfinished_merge";
			readonly gitDir: string;
			readonly marker: "MERGE_HEAD" | "REBASE_HEAD" | "CHERRY_PICK_HEAD";
	  }
	| {
			readonly kind: "open_pr_checks";
			readonly prRef: string;
			readonly detail: string;
	  }
	| {
			readonly kind: "in_progress_plan_step";
			readonly step: string;
	  }
	| {
			readonly kind: "missing_deliverable";
			readonly deliverableKind: string;
			readonly detail: string;
	  };

interface StructuralProbeInput {
	readonly conversationId: ConversationId;
	readonly taskId: number;
	readonly cwd?: string;
}

interface StructuralNudgeProbeService {
	readonly probe: (input: StructuralProbeInput) => Effect.Effect<readonly StructuralSignal[]>;
}

export class StructuralNudgeProbe extends Context.Service<
	StructuralNudgeProbe,
	StructuralNudgeProbeService
>()("@hudson/runner/StructuralNudgeProbe") {}

type CompletionVerifier = (
	input: StructuralProbeInput,
) => Effect.Effect<readonly StructuralSignal[]>;

interface CompletionVerifierRegistryService {
	readonly register: (id: string, verifier: CompletionVerifier) => Effect.Effect<void>;
	readonly unregister: (id: string) => Effect.Effect<void>;
	readonly verifyAll: (input: StructuralProbeInput) => Effect.Effect<readonly StructuralSignal[]>;
}

export class CompletionVerifierRegistry extends Context.Service<
	CompletionVerifierRegistry,
	CompletionVerifierRegistryService
>()("@hudson/runner/CompletionVerifierRegistry") {}

function makeCompletionVerifierRegistry(
	initial?: Readonly<Record<string, CompletionVerifier>>,
): Effect.Effect<CompletionVerifierRegistryService> {
	return Effect.map(
		Ref.make(new Map<string, CompletionVerifier>(Object.entries(initial ?? {}))),
		(ref) => ({
			register: (id, verifier) =>
				Ref.update(ref, (map) => {
					const next = new Map(map);
					next.set(id, verifier);
					return next;
				}),
			unregister: (id) =>
				Ref.update(ref, (map) => {
					const next = new Map(map);
					next.delete(id);
					return next;
				}),
			verifyAll: (input) =>
				Ref.get(ref).pipe(
					Effect.flatMap((map) =>
						Effect.forEach([...map.values()], (fn) => fn(input), { concurrency: 4 }).pipe(
							Effect.map((lists) => lists.flat()),
						),
					),
				),
		}),
	);
}

export const CompletionVerifierRegistryLive = Layer.effect(
	CompletionVerifierRegistry,
	makeCompletionVerifierRegistry(),
);

function resolveGitDirSync(cwd: string): string | undefined {
	const dotGit = join(cwd, ".git");
	const st = lstatSync(dotGit, { throwIfNoEntry: false });
	if (!st) return undefined;
	if (st.isDirectory()) return dotGit;
	if (!st.isFile()) return undefined;
	try {
		const raw = readFileSync(dotGit, "utf8");
		const match = /^gitdir:\s*(.+)$/mu.exec(raw);
		const target = match?.[1]?.trim();
		if (!target) return undefined;
		return isAbsolute(target) ? target : resolve(cwd, target);
	} catch {
		return undefined;
	}
}

function detectUnfinishedGitMergeSync(cwd: string): readonly StructuralSignal[] {
	const gitDir = resolveGitDirSync(cwd);
	if (!gitDir) return [];
	const signals: StructuralSignal[] = [];
	for (const marker of ["MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD"] as const) {
		if (existsSync(join(gitDir, marker))) {
			signals.push({ kind: "unfinished_merge", gitDir, marker });
		}
	}
	return signals;
}

function detectInProgressPlanSteps(
	tx: ThreadReadTx,
	conversationId: ConversationId,
): readonly StructuralSignal[] {
	const row = tx.get<{ readonly payload_json: string }>(
		`SELECT r.payload_json
		 FROM thread_documents d
		 JOIN thread_doc_revisions r ON r.document_id = d.id
		 WHERE d.kind = 'hudson.plan'
		   AND d.scope_kind = 'conversation'
		   AND d.owner_id = ?
		   AND d.retired_seq IS NULL
		 ORDER BY r.seq DESC LIMIT 1`,
		conversationId,
	);
	if (!row) return [];
	const payload = parseJsonObject(row.payload_json);
	const plan = Array.isArray(payload.plan)
		? payload.plan
		: Array.isArray(payload.steps)
			? payload.steps
			: [];
	const signals: StructuralSignal[] = [];
	for (const item of plan) {
		if (!item || typeof item !== "object") continue;
		const rec = item as { readonly step?: unknown; readonly status?: unknown };
		if (rec.status === "in_progress" && typeof rec.step === "string" && rec.step.trim()) {
			signals.push({ kind: "in_progress_plan_step", step: rec.step });
		}
	}
	return signals;
}

function readNudgeStateSync(
	tx: ThreadReadTx,
	conversationId: ConversationId,
): {
	readonly documentId: number | undefined;
	readonly count: number;
	readonly escalated: boolean;
} {
	const row = tx.get<{ readonly id: number; readonly payload_json: string }>(
		`SELECT d.id AS id, r.payload_json
		 FROM thread_documents d
		 JOIN thread_doc_revisions r ON r.document_id = d.id
		 WHERE d.kind = ?
		   AND d.scope_kind = 'conversation'
		   AND d.owner_id = ?
		   AND d.retired_seq IS NULL
		 ORDER BY r.seq DESC LIMIT 1`,
		STRUCTURAL_NUDGE_DOCUMENT_KIND,
		conversationId,
	);
	if (!row) return { documentId: undefined, count: 0, escalated: false };
	const parsed = parseJsonObject(row.payload_json);
	const count =
		typeof parsed.count === "number" && Number.isSafeInteger(parsed.count) ? parsed.count : 0;
	return { documentId: row.id, count, escalated: parsed.escalated === true };
}

function buildNudgeDocOp(
	conversationId: ConversationId,
	documentId: number | undefined,
	payload: Record<string, unknown>,
): JournalOp {
	const json = JSON.stringify(payload);
	if (documentId === undefined) {
		return {
			_tag: "CreateDocument",
			kind: STRUCTURAL_NUDGE_DOCUMENT_KIND,
			definitionVersion: 1,
			scopeKind: "conversation",
			ownerId: conversationId,
			isFamily: false,
			historyMode: "latest",
			forkMode: "initial",
			initialPayloadJson: json,
		};
	}
	return {
		_tag: "WriteDocRevision",
		documentId,
		definitionVersion: 1,
		revKind: "base",
		payloadJson: json,
	};
}
function extractCwdFromEnvironmentText(text: string | undefined): string | undefined {
	if (!text) return undefined;
	const match = /^Working directory:\s*(.+?)\.\s*Shell:/mu.exec(text);
	return match?.[1]?.trim() || undefined;
}

export function makeStructuralNudgeProbeLayer(input: {
	readonly journal?: ThreadJournalService;
	readonly checkOpenPrs?: (
		probe: StructuralProbeInput,
	) => Effect.Effect<readonly StructuralSignal[]>;
}): Layer.Layer<StructuralNudgeProbe, never, never> {
	return Layer.effect(
		StructuralNudgeProbe,
		Effect.gen(function* () {
			const registryOpt = yield* Effect.serviceOption(CompletionVerifierRegistry);
			return {
				probe: (probeInput) =>
					Effect.gen(function* () {
						const signals: StructuralSignal[] = [];
						if (probeInput.cwd) {
							signals.push(...detectUnfinishedGitMergeSync(probeInput.cwd));
						}
						if (input.journal) {
							const planSignals = yield* input.journal
								.read((tx) => detectInProgressPlanSteps(tx, probeInput.conversationId))
								.pipe(Effect.orElseSucceed(() => []));
							signals.push(...planSignals);
						}
						if (input.checkOpenPrs) {
							signals.push(...(yield* input.checkOpenPrs(probeInput)));
						}
						if (Option.isSome(registryOpt)) {
							signals.push(...(yield* registryOpt.value.verifyAll(probeInput)));
						}
						return signals;
					}),
			};
		}),
	);
}

function formatSignalLine(signal: StructuralSignal): string {
	switch (signal.kind) {
		case "unfinished_merge":
			return `Unfinished git operation (${signal.marker} present in ${signal.gitDir}). Finish or abort it cleanly before concluding.`;
		case "open_pr_checks":
			return `Open PR ${signal.prRef}: ${signal.detail}`;
		case "in_progress_plan_step":
			return `Plan step still in_progress: "${signal.step}". Mark it completed or explain why it is blocked.`;
		case "missing_deliverable":
			return `Missing deliverable (${signal.deliverableKind}): ${signal.detail}`;
	}
}

type StructuralNudgeDecision =
	| { readonly action: "none" }
	| {
			readonly action: "nudge";
			readonly count: number;
			readonly signals: readonly StructuralSignal[];
			readonly ops: readonly JournalOp[];
	  }
	| {
			readonly action: "escalate_blocker";
			readonly count: number;
			readonly signals: readonly StructuralSignal[];
			readonly ops: readonly JournalOp[];
	  };

export function evaluateStructuralNudgeAtYield(
	ctx: TurnSchedulerContext,
	input: {
		readonly conversationId: ConversationId;
		readonly taskId: number;
		readonly nowMs: number;
		readonly cwd?: string;
	},
): Effect.Effect<StructuralNudgeDecision, RunnerError> {
	return Effect.gen(function* () {
		const { deps } = ctx;
		const envText = deps.promptContext?.environment?.text ?? deps.renderEnvironment?.(input.nowMs);
		const cwd = input.cwd ?? extractCwdFromEnvironmentText(envText);
		const probeInput: StructuralProbeInput = {
			conversationId: input.conversationId,
			taskId: input.taskId,
			...(cwd ? { cwd } : {}),
		};

		const probeOpt = yield* Effect.serviceOption(StructuralNudgeProbe);
		const registryOpt = yield* Effect.serviceOption(CompletionVerifierRegistry);

		const signals: StructuralSignal[] = [];
		if (Option.isSome(probeOpt)) {
			signals.push(...(yield* probeOpt.value.probe(probeInput)));
		} else {
			if (cwd) signals.push(...detectUnfinishedGitMergeSync(cwd));
			const planSignals = yield* deps.journal
				.read((tx) => detectInProgressPlanSteps(tx, input.conversationId))
				.pipe(Effect.mapError(mapJournalError));
			signals.push(...planSignals);
		}
		if (Option.isSome(registryOpt) && Option.isNone(probeOpt)) {
			signals.push(...(yield* registryOpt.value.verifyAll(probeInput)));
		}

		if (signals.length === 0) return { action: "none" };

		const state = yield* deps.journal
			.read((tx) => readNudgeStateSync(tx, input.conversationId))
			.pipe(Effect.mapError(mapJournalError));

		if (state.count < MAX_STRUCTURAL_NUDGES) {
			const nextCount = state.count + 1;
			const nudgeText = [
				`Structural completion check (${nextCount}/${MAX_STRUCTURAL_NUDGES}) found unfinished work:`,
				...signals.map((s) => `- ${formatSignalLine(s)}`),
			].join("\n");
			const ops: JournalOp[] = [
				buildNudgeDocOp(input.conversationId, state.documentId, {
					v: 1,
					count: nextCount,
					escalated: false,
					signals,
					updatedMs: input.nowMs,
				}),
				{
					_tag: "AppendEntry",
					conversationId: input.conversationId,
					kind: "user",
					turnId: input.taskId,
					byTaskId: input.taskId,
					createdMs: input.nowMs,
					payloadJson: JSON.stringify({
						v: 1,
						kind: "user",
						structuralNudge: true,
						nudgeCount: nextCount,
						text: nudgeText,
					}),
					searchText: nudgeText,
				},
			];
			return { action: "nudge", count: nextCount, signals, ops };
		}

		const blockerText = [
			`Structural blocker escalated after ${MAX_STRUCTURAL_NUDGES} nudges:`,
			...signals.map((s) => `- ${formatSignalLine(s)}`),
		].join("\n");
		const ops: JournalOp[] = [
			buildNudgeDocOp(input.conversationId, state.documentId, {
				v: 1,
				count: state.count,
				escalated: true,
				signals,
				updatedMs: input.nowMs,
			}),
			{
				_tag: "AppendEntry",
				conversationId: input.conversationId,
				kind: "notice",
				turnId: input.taskId,
				byTaskId: input.taskId,
				createdMs: input.nowMs,
				payloadJson: JSON.stringify({
					v: 1,
					kind: "structural_blocker_escalated",
					count: state.count,
					signals,
					text: blockerText,
				}),
				searchText: blockerText,
			},
		];
		return { action: "escalate_blocker", count: state.count, signals, ops };
	});
}
