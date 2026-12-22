import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { SkillCatalogueInput, SkillCatalogueItem } from "@hudson/agent/catalogues";
import {
	type BuildLiveNativeWorkLoaderDepsInput,
	buildLiveNativeWorkLoaderDeps,
	CONTEXT_STATE_DOCUMENT_KIND,
	type LiveNativeWorkLoaderDeps,
	type PersistedContextState,
	readThreadInstructionsFile,
	SCRATCHPAD_DOCUMENT_KIND,
	SCRATCHPAD_MAX_BYTES,
	serializePersistedContextState,
	type syncPersistedContextSnapshots,
} from "@hudson/agent/context-snapshot";
import type { ContextSnapshots } from "@hudson/agent/prompts";
import { renderRepositorySkillsSection } from "@hudson/agent/skills-discovery";
import type { SkillRecord } from "@hudson/agent/types";
import type { InferenceMessage } from "@hudson/inference/types";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { ConversationId } from "@hudson/protocol/ids";
import type { JournalOp, ThreadJournalService, ThreadTaskRow } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { mapJournalError, parseJsonObject } from "./scheduler/parsing.ts";
import type { HardCheckpoint, PrefixTool, PromptProvenance } from "./scheduler/types.ts";
import { RunnerError } from "./types.ts";

export {
	type BuildLiveNativeWorkLoaderDepsInput,
	buildLiveNativeWorkLoaderDeps,
	type LiveNativeWorkLoaderDeps,
	readThreadInstructionsFile,
	SCRATCHPAD_DOCUMENT_KIND,
	SCRATCHPAD_MAX_BYTES,
};

const REPO_CONTEXT_DOCUMENT_KIND = "hudson.repo-context";

function canonicalRealpathSync(targetPath: string): string {
	try {
		return realpathSync(targetPath);
	} catch {
		return resolve(targetPath);
	}
}

function resolveCommonRepoRootSync(cwd: string): string | undefined {
	let dir = canonicalRealpathSync(cwd);
	for (;;) {
		const dotGit = join(dir, ".git");
		try {
			const st = lstatSync(dotGit);
			if (st.isDirectory()) {
				return canonicalRealpathSync(dotGit);
			}
			if (st.isFile()) {
				const raw = readFileSync(dotGit, "utf8");
				const match = /^gitdir:\s*(.+)$/mu.exec(raw);
				const gitDirRaw = match?.[1]?.trim();
				if (gitDirRaw) {
					const gitDir = isAbsolute(gitDirRaw) ? gitDirRaw : resolve(dir, gitDirRaw);
					const commonFile = join(gitDir, "commondir");
					if (existsSync(commonFile)) {
						const relCommon = readFileSync(commonFile, "utf8").trim();
						if (relCommon) {
							return canonicalRealpathSync(
								isAbsolute(relCommon) ? relCommon : resolve(gitDir, relCommon),
							);
						}
					}
					return canonicalRealpathSync(gitDir);
				}
			}
		} catch {}
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

export function computePromptCacheKey(input: {
	readonly commonRepoRoot?: string | undefined;
	readonly projectId?: string | null | undefined;
	readonly workspaceRoot?: string | undefined;
	readonly threadId: string;
	readonly hostId: string;
	readonly model: string;
	readonly prefixEpoch: number;
}): string {
	const scope =
		input.commonRepoRoot && input.commonRepoRoot.length > 0
			? `repo:${input.commonRepoRoot}`
			: input.projectId && input.projectId.length > 0
				? `project:${input.projectId}`
				: input.workspaceRoot && input.workspaceRoot.length > 0
					? `workspace:${input.workspaceRoot}`
					: `thread:${input.threadId}`;
	return sha256Hex(canonicalJson([scope, input.hostId, input.model, input.prefixEpoch]));
}

export interface ScratchpadSnapshot {
	readonly text: string;
	readonly revision: number;
}

export function readThreadScratchpad(
	journal: ThreadJournalService,
	conversationId?: number,
): Effect.Effect<ScratchpadSnapshot, RunnerError> {
	return journal
		.read((tx) => {
			const convId = conversationId ?? tx.getMeta().active_conversation_id;
			const doc = tx.getOpenDocument({
				kind: SCRATCHPAD_DOCUMENT_KIND,
				scopeKind: "conversation",
				ownerId: convId,
				isFamily: false,
			});
			if (!doc) return { text: "", revision: 0 };
			const revRow = tx.get<{ readonly seq: number; readonly payload_json: string }>(
				"SELECT seq, payload_json FROM thread_doc_revisions WHERE document_id = ? ORDER BY seq DESC LIMIT 1",
				doc.id,
			);
			if (!revRow) return { text: "", revision: 0 };
			try {
				const parsed = JSON.parse(revRow.payload_json) as { readonly text?: unknown };
				return {
					text: typeof parsed.text === "string" ? parsed.text : "",
					revision: revRow.seq,
				};
			} catch {
				return { text: "", revision: revRow.seq };
			}
		})
		.pipe(
			Effect.mapError((err) => new RunnerError({ code: "storage_failed", message: err.message })),
		);
}

export function writeThreadScratchpadCas(
	journal: ThreadJournalService,
	input: {
		readonly conversationId?: number;
		readonly text: string;
		readonly expectedRevision: number;
	},
): Effect.Effect<ScratchpadSnapshot, RunnerError> {
	return Effect.gen(function* () {
		const byteLen = Buffer.byteLength(input.text, "utf8");
		if (byteLen > SCRATCHPAD_MAX_BYTES) {
			return yield* Effect.fail(
				new RunnerError({
					code: "invalid_boot",
					message: `Scratchpad exceeds ${SCRATCHPAD_MAX_BYTES} byte limit (got ${byteLen} bytes)`,
				}),
			);
		}
		const state = yield* journal
			.read((tx) => {
				const convId = input.conversationId ?? tx.getMeta().active_conversation_id;
				const doc = tx.getOpenDocument({
					kind: SCRATCHPAD_DOCUMENT_KIND,
					scopeKind: "conversation",
					ownerId: convId,
					isFamily: false,
				});
				if (!doc) return { convId, docId: undefined, currentRev: 0 };
				const revRow = tx.get<{ readonly seq: number }>(
					"SELECT seq FROM thread_doc_revisions WHERE document_id = ? ORDER BY seq DESC LIMIT 1",
					doc.id,
				);
				return { convId, docId: doc.id, currentRev: revRow?.seq ?? 0 };
			})
			.pipe(
				Effect.mapError((err) => new RunnerError({ code: "storage_failed", message: err.message })),
			);

		if (state.currentRev !== input.expectedRevision) {
			return yield* Effect.fail(
				new RunnerError({
					code: "busy",
					message: `Scratchpad CAS conflict: expected revision ${input.expectedRevision}, actual ${state.currentRev}`,
				}),
			);
		}

		const payloadJson = JSON.stringify({ v: 1, text: input.text });
		const op =
			state.docId !== undefined
				? ({
						_tag: "WriteDocRevision",
						documentId: state.docId,
						revKind: "base",
						payloadJson,
					} as const)
				: ({
						_tag: "CreateDocument",
						kind: SCRATCHPAD_DOCUMENT_KIND,
						definitionVersion: 1,
						scopeKind: "conversation",
						ownerId: state.convId,
						isFamily: false,
						historyMode: "latest",
						forkMode: "current",
						initialPayloadJson: payloadJson,
					} as const);

		const committed = yield* journal
			.commitBatch([op], (applied) => {
				const out = applied.outcomes[0];
				if (!out) return state.currentRev + 1;
				if (out._tag === "CreateDocument") return out.createdSeq;
				if (out._tag === "WriteDocRevision") return out.seq;
				return state.currentRev + 1;
			})
			.pipe(
				Effect.mapError((err) => new RunnerError({ code: "storage_failed", message: err.message })),
			);

		if (committed._tag === "PartialPrefix") {
			return yield* Effect.fail(
				new RunnerError({ code: "storage_failed", message: committed.reason.message }),
			);
		}
		return { text: input.text, revision: committed.value };
	});
}

export function prepareBootPromptContext(
	journal: ThreadJournalService,
	input: {
		readonly cwd: string;
		readonly userHome?: string;
		readonly instructionsFile?: string;
		readonly scratchpad?: string;
		readonly repositoryInstructions?: string;
		readonly repositorySkills?: string;
		readonly promptContext?: ContextSnapshots;
	},
): Effect.Effect<ContextSnapshots | undefined, RunnerError> {
	return Effect.gen(function* () {
		let nextContext: ContextSnapshots | undefined = input.promptContext;

		if (input.instructionsFile !== undefined) {
			const loaded = yield* readThreadInstructionsFile({
				filePath: input.instructionsFile,
				cwd: input.cwd,
				...(input.userHome !== undefined ? { userHome: input.userHome } : {}),
			}).pipe(
				Effect.mapError((err) => new RunnerError({ code: "invalid_boot", message: err.message })),
			);
			nextContext = {
				...(nextContext ?? {}),
				instructions: { rev: (nextContext?.instructions?.rev ?? 0) + 1, text: loaded.text },
			};
		}

		if (input.scratchpad !== undefined) {
			const current = yield* readThreadScratchpad(journal);
			if (current.text !== input.scratchpad) {
				yield* writeThreadScratchpadCas(journal, {
					text: input.scratchpad,
					expectedRevision: current.revision,
				});
			}
		}

		const commonRepoRoot = resolveCommonRepoRootSync(input.cwd);
		const hasRepoContext =
			(input.repositoryInstructions !== undefined && input.repositoryInstructions.length > 0) ||
			(input.repositorySkills !== undefined && input.repositorySkills.length > 0);
		const workspaceRoot = hasRepoContext ? canonicalRealpathSync(input.cwd) : undefined;

		if (hasRepoContext || commonRepoRoot !== undefined) {
			const existingRepoDoc = yield* journal
				.read((tx) => {
					const convId = tx.getMeta().active_conversation_id;
					const doc = tx.getOpenDocument({
						kind: REPO_CONTEXT_DOCUMENT_KIND,
						scopeKind: "conversation",
						ownerId: convId,
						isFamily: false,
					});
					const payloadJson = doc
						? tx.get<{ readonly payload_json: string }>(
								"SELECT payload_json FROM thread_doc_revisions WHERE document_id = ? ORDER BY seq DESC LIMIT 1",
								doc.id,
							)?.payload_json
						: undefined;
					return { convId, docId: doc?.id, payloadJson };
				})
				.pipe(
					Effect.mapError(
						(err) => new RunnerError({ code: "storage_failed", message: err.message }),
					),
				);

			const nextPayload = JSON.stringify({
				v: 1,
				...(commonRepoRoot !== undefined ? { commonRepoRoot } : {}),
				...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
				...(input.repositoryInstructions !== undefined
					? { repositoryInstructions: input.repositoryInstructions }
					: {}),
				...(input.repositorySkills !== undefined
					? { repositorySkills: input.repositorySkills }
					: {}),
			});
			if (existingRepoDoc.payloadJson !== nextPayload) {
				const op =
					existingRepoDoc.docId !== undefined
						? ({
								_tag: "WriteDocRevision",
								documentId: existingRepoDoc.docId,
								revKind: "base",
								payloadJson: nextPayload,
							} as const)
						: ({
								_tag: "CreateDocument",
								kind: REPO_CONTEXT_DOCUMENT_KIND,
								definitionVersion: 1,
								scopeKind: "conversation",
								ownerId: existingRepoDoc.convId,
								isFamily: false,
								historyMode: "latest",
								forkMode: "initial",
								initialPayloadJson: nextPayload,
							} as const);
				yield* journal
					.commitBatch([op], () => undefined)
					.pipe(
						Effect.mapError(
							(err) => new RunnerError({ code: "storage_failed", message: err.message }),
						),
					);
			}
		}

		return nextContext;
	});
}

export function splitSkillsCatalogue(
	skills: SkillCatalogueInput | readonly SkillCatalogueItem[] | undefined,
): {
	readonly nonRepoSkills: SkillCatalogueInput | undefined;
	readonly repositorySkills: string;
} {
	if (!skills) return { nonRepoSkills: undefined, repositorySkills: "" };
	const items = Array.isArray(skills) ? skills : (skills as SkillCatalogueInput).entries;
	const nonRepo: SkillCatalogueItem[] = [];
	const repoRecords: SkillRecord[] = [];
	for (const item of items) {
		if ("frontmatter" in item && item.scope === "workspace") {
			repoRecords.push(item);
		} else {
			nonRepo.push(item);
		}
	}
	return {
		nonRepoSkills: nonRepo.length > 0 ? { entries: nonRepo } : undefined,
		repositorySkills: renderRepositorySkillsSection(repoRecords, "."),
	};
}

export function readCompactionContextDocs(
	journal: ThreadJournalService,
	conversationId: ConversationId,
): Effect.Effect<{
	readonly stateDocId: number | undefined;
	readonly statePayload: string | undefined;
	readonly repoPayload: string | undefined;
	readonly scratchPayload: string | undefined;
}> {
	return journal
		.read((tx) => {
			const stateDoc = tx.getOpenDocument({
				kind: CONTEXT_STATE_DOCUMENT_KIND,
				scopeKind: "conversation",
				ownerId: conversationId,
				isFamily: false,
			});
			const statePayload = stateDoc
				? tx.get<{ readonly payload_json: string }>(
						"SELECT payload_json FROM thread_doc_revisions WHERE document_id = ? ORDER BY seq DESC LIMIT 1",
						stateDoc.id,
					)?.payload_json
				: undefined;
			const repoDoc = tx.getOpenDocument({
				kind: REPO_CONTEXT_DOCUMENT_KIND,
				scopeKind: "conversation",
				ownerId: conversationId,
				isFamily: false,
			});
			const repoPayload = repoDoc
				? tx.get<{ readonly payload_json: string }>(
						"SELECT payload_json FROM thread_doc_revisions WHERE document_id = ? ORDER BY seq DESC LIMIT 1",
						repoDoc.id,
					)?.payload_json
				: undefined;
			const scratchDoc = tx.getOpenDocument({
				kind: SCRATCHPAD_DOCUMENT_KIND,
				scopeKind: "conversation",
				ownerId: conversationId,
				isFamily: false,
			});
			const scratchPayload = scratchDoc
				? tx.get<{ readonly payload_json: string }>(
						"SELECT payload_json FROM thread_doc_revisions WHERE document_id = ? ORDER BY seq DESC LIMIT 1",
						scratchDoc.id,
					)?.payload_json
				: undefined;
			return {
				stateDocId: stateDoc?.id,
				statePayload,
				repoPayload,
				scratchPayload,
			};
		})
		.pipe(
			Effect.catch(() =>
				Effect.succeed({
					stateDocId: undefined,
					statePayload: undefined,
					repoPayload: undefined,
					scratchPayload: undefined,
				}),
			),
		);
}

export function persistContextSnapshotDelta(input: {
	readonly journal: ThreadJournalService;
	readonly conversationId: ConversationId;
	readonly taskId: number;
	readonly stateDocId: number | undefined;
	readonly persistedContext: PersistedContextState;
	readonly deltaSync: ReturnType<typeof syncPersistedContextSnapshots>;
}): Effect.Effect<
	{
		readonly persistedContext: PersistedContextState;
		readonly appended: readonly { readonly entryId: number; readonly message: InferenceMessage }[];
	},
	RunnerError
> {
	return Effect.gen(function* () {
		const { journal, conversationId, taskId, stateDocId, deltaSync } = input;
		if (!deltaSync.changed && stateDocId !== undefined) {
			return { persistedContext: input.persistedContext, appended: [] };
		}
		const nextPersisted = deltaSync.nextState;
		const nowMs = yield* Clock.currentTimeMillis;
		const serializedState = serializePersistedContextState(nextPersisted);
		const stateOps: JournalOp[] = [
			stateDocId !== undefined
				? {
						_tag: "WriteDocRevision",
						documentId: stateDocId,
						revKind: "base",
						payloadJson: serializedState,
					}
				: {
						_tag: "CreateDocument",
						kind: CONTEXT_STATE_DOCUMENT_KIND,
						definitionVersion: 1,
						scopeKind: "conversation",
						ownerId: conversationId,
						isFamily: false,
						historyMode: "latest",
						forkMode: "as_of",
						initialPayloadJson: serializedState,
					},
			...deltaSync.entries.map((entry) => ({
				_tag: "AppendEntry" as const,
				conversationId,
				kind: "system" as const,
				turnId: taskId,
				byTaskId: taskId,
				createdMs: nowMs,
				payloadJson: JSON.stringify({
					role: entry.role,
					contextSnapshot: true,
					contextKey: entry.contextKey,
					rev: entry.rev,
					text: entry.text,
					...(entry.cacheControl ? { cacheControl: entry.cacheControl } : {}),
				}),
				searchText: "",
			})),
		];
		const committedState = yield* journal
			.commitBatch(stateOps, (applied) => {
				const entryIds: number[] = [];
				for (const out of applied.outcomes) {
					if (out._tag === "AppendEntry") entryIds.push(out.entryId);
				}
				return entryIds;
			})
			.pipe(Effect.mapError(mapJournalError));
		const appended: { readonly entryId: number; readonly message: InferenceMessage }[] = [];
		if (committedState._tag === "Committed") {
			for (let idx = 0; idx < deltaSync.entries.length; idx++) {
				const entry = deltaSync.entries[idx];
				const entryId = committedState.value[idx] ?? 0;
				if (!entry || entryId <= 0) continue;
				appended.push({
					entryId,
					message: {
						role: entry.role,
						content: entry.text,
						...(entry.cacheControl ? { cacheControl: entry.cacheControl } : {}),
					},
				});
			}
		}
		return { persistedContext: nextPersisted, appended };
	});
}

export function maybeEmitStatusMeterMessage(input: {
	readonly journal: ThreadJournalService;
	readonly conversationId: ConversationId;
	readonly task: ThreadTaskRow;
	readonly turnsExecuted: number;
	readonly effectiveMaxTurns: number;
	readonly estimatedLiveTokens: number;
	readonly modelWindow: number;
	readonly liveEntries: readonly { readonly entryId: number }[];
}): Effect.Effect<InferenceMessage | undefined> {
	return Effect.gen(function* () {
		const {
			journal,
			conversationId,
			task,
			turnsExecuted,
			effectiveMaxTurns,
			estimatedLiveTokens,
			modelWindow,
			liveEntries,
		} = input;
		if (turnsExecuted <= 0) return undefined;
		const currentTurn = turnsExecuted + 1;
		const shouldEmitStatusMeter =
			currentTurn >= effectiveMaxTurns ||
			effectiveMaxTurns - currentTurn <= 2 ||
			estimatedLiveTokens >= Math.floor(modelWindow * 0.6) ||
			(currentTurn >= 10 && currentTurn % 5 === 0);
		if (!shouldEmitStatusMeter) return undefined;

		const existingStatus = yield* journal
			.read((tx) =>
				tx.get<{ readonly id: number; readonly payload_json: string }>(
					"SELECT id, payload_json FROM thread_entries WHERE conversation_id = ? AND kind = 'system' AND by_task_id = ? AND json_extract(payload_json, '$.harnessStatus') = 1 AND json_extract(payload_json, '$.turn') = ? ORDER BY id DESC LIMIT 1",
					conversationId,
					task.id,
					currentTurn,
				),
			)
			.pipe(Effect.catch(() => Effect.succeed(undefined)));
		if (existingStatus) {
			if (!liveEntries.some((entry) => entry.entryId === existingStatus.id)) {
				const parsed = parseJsonObject(existingStatus.payload_json);
				if (typeof parsed.text === "string" && parsed.text.length > 0) {
					return { role: "developer", content: parsed.text };
				}
			}
			return undefined;
		}
		const meterNowMs = yield* Clock.currentTimeMillis;
		const usageTotals = yield* journal
			.read((tx) =>
				tx.get<{ readonly inp: number; readonly cached: number; readonly outp: number }>(
					"SELECT COALESCE(SUM(input_tokens), 0) AS inp, COALESCE(SUM(cached_tokens), 0) AS cached, COALESCE(SUM(output_tokens), 0) AS outp FROM thread_usage_attempts WHERE task_id = ?",
					task.id,
				),
			)
			.pipe(Effect.catch(() => Effect.succeed({ inp: 0, cached: 0, outp: 0 })));
		const elapsedSec = Math.max(0, Math.round((meterNowMs - task.created_ms) / 1000));
		const elapsedLabel = elapsedSec >= 60 ? `${(elapsedSec / 60).toFixed(1)}m` : `${elapsedSec}s`;
		const inp = usageTotals?.inp ?? 0;
		const cached = usageTotals?.cached ?? 0;
		const outp = usageTotals?.outp ?? 0;
		const finalTurnNote =
			currentTurn >= effectiveMaxTurns
				? " | final turn before limit — wrap up with current state and blockers"
				: "";
		const statusText = `[harness] turn ${currentTurn}/${effectiveMaxTurns} | context ~${estimatedLiveTokens}/${modelWindow} tokens | total in ${inp} (cached ${cached}) out ${outp} | ${elapsedLabel} elapsed | ${new Date(meterNowMs).toISOString()}${finalTurnNote}`;
		const committedStatus = yield* journal
			.commitBatch(
				[
					{
						_tag: "AppendEntry",
						conversationId,
						kind: "system",
						turnId: task.id,
						byTaskId: task.id,
						createdMs: meterNowMs,
						payloadJson: JSON.stringify({
							role: "developer",
							harnessStatus: true,
							turn: currentTurn,
							text: statusText,
						}),
						searchText: "",
					},
				],
				() => true,
			)
			.pipe(Effect.catch(() => Effect.succeed(undefined)));
		if (committedStatus && committedStatus._tag === "Committed") {
			return { role: "developer", content: statusText };
		}
		return undefined;
	});
}

export function commitPromptEpochAndContextUpdate(input: {
	readonly journal: ThreadJournalService;
	readonly conversationId: ConversationId;
	readonly renderedExists: boolean;
	readonly newCut: boolean;
	readonly previousEpoch: number;
	readonly prefixEpoch: number;
	readonly prefix: {
		readonly environment?: unknown;
		readonly tools: readonly (typeof PrefixTool.Type)[];
	} & Record<string, unknown>;
	readonly resolvedInstructions: string | undefined;
	readonly leadingMessages: readonly InferenceMessage[];
	readonly hardCheckpoint: typeof HardCheckpoint.Type | undefined;
	readonly promptProvenance: PromptProvenance | undefined;
	readonly mountDigest: string;
	readonly audienceDigest: string;
	readonly forgetWatermark: number;
	readonly memoryRevision: number;
	readonly updatedEstRatio: number | undefined;
	readonly updatedCompactedHeadTokens: number | undefined;
	readonly stateDocId: number | undefined;
	readonly persistedContext: PersistedContextState;
}): Effect.Effect<void, RunnerError> {
	return Effect.gen(function* () {
		if (!input.renderedExists || input.newCut) {
			const encoded = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
			const epochOp: JournalOp = {
				_tag: "SavePromptEpoch",
				conversationId: input.conversationId,
				previousEpoch: input.previousEpoch,
				prefixEpoch: input.prefixEpoch,
				environmentBytes: encoded(input.prefix.environment ?? null),
				toolsBytes: encoded(input.prefix.tools),
				prefixBytes: encoded({
					prefix: { ...input.prefix, prefix_epoch: input.prefixEpoch },
					instructions: input.resolvedInstructions,
					leading: input.leadingMessages.map((message) => message.content),
					...(input.hardCheckpoint && input.promptProvenance
						? { checkpointSources: input.promptProvenance.spans }
						: {}),
				}),
				mountDigest: input.mountDigest,
				audienceDigest: input.audienceDigest,
				forgetWatermark: input.forgetWatermark,
				memoryRevision: input.memoryRevision,
				writtenAtIso:
					input.hardCheckpoint?.written_at_iso ??
					new Date(yield* Clock.currentTimeMillis).toISOString(),
				...(input.hardCheckpoint
					? {
							checkpoint: {
								cutEntryId: input.hardCheckpoint.cut_entry_id,
								text: input.hardCheckpoint.checkpoint_text,
								newCut: input.newCut,
							},
						}
					: {}),
			};
			const updateCtxOp: JournalOp = {
				_tag: "UpdateContext",
				conversationId: input.conversationId,
				...(input.updatedEstRatio !== undefined ? { estRatio: input.updatedEstRatio } : {}),
				...(input.updatedCompactedHeadTokens !== undefined
					? { lastCompactedHeadTokens: input.updatedCompactedHeadTokens }
					: {}),
			};
			const committed = yield* input.journal
				.commitBatch([epochOp, updateCtxOp], () => undefined)
				.pipe(Effect.mapError(mapJournalError));
			if (committed._tag === "PartialPrefix") {
				return yield* Effect.fail(
					new RunnerError({ code: "storage_failed", message: committed.reason.message }),
				);
			}
			if (input.updatedCompactedHeadTokens !== undefined && input.stateDocId !== undefined) {
				const nextPersisted: PersistedContextState = {
					...input.persistedContext,
					lastCompactedHeadTokens: input.updatedCompactedHeadTokens,
				};
				yield* input.journal
					.commitBatch(
						[
							{
								_tag: "WriteDocRevision",
								documentId: input.stateDocId,
								revKind: "base",
								payloadJson: serializePersistedContextState(nextPersisted),
							},
						],
						() => undefined,
					)
					.pipe(Effect.catch(() => Effect.void));
			}
		} else if (input.updatedEstRatio !== undefined) {
			yield* input.journal
				.commitBatch(
					[
						{
							_tag: "UpdateContext",
							conversationId: input.conversationId,
							estRatio: input.updatedEstRatio,
						},
					],
					() => undefined,
				)
				.pipe(Effect.catch(() => Effect.void));
		}
	});
}
