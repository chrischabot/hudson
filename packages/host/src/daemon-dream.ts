import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
	DreamCoordinatorService,
	DreamTickInput,
	DreamTickReport,
} from "@hudson/project/memory-dream";
import { openSqliteDatabase } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { asRecord } from "./call-support.ts";
import type { HostIdentityRecord } from "./identity.ts";
import type { HostInference } from "./inference.ts";
import type { HostStoreWorkerService } from "./store.ts";

type DreamRawEntry = Effect.Success<ReturnType<DreamTickInput["loadEntries"]>>[number];
type DreamCandidate = Effect.Success<ReturnType<DreamTickInput["listCandidates"]>>[number];

const entryTextFromPayload = (payload: Record<string, unknown>): string => {
	if (typeof payload.text === "string") return payload.text;
	if (typeof payload.markdown === "string") return payload.markdown;
	if (Array.isArray(payload.content)) {
		const parts: string[] = [];
		for (const item of payload.content) {
			const rec = asRecord(item);
			if (typeof rec.text === "string") parts.push(rec.text);
		}
		return parts.join("\n");
	}
	return "";
};

const toDreamEntryKind = (kind: string): DreamRawEntry["kind"] =>
	kind === "user" ||
	kind === "assistant" ||
	kind === "tool_result" ||
	kind === "notice" ||
	kind === "system"
		? kind
		: "other";

export function runHostDreamSweep(deps: {
	readonly store: HostStoreWorkerService;
	readonly identity: HostIdentityRecord;
	readonly dreamCoordinator: DreamCoordinatorService;
	readonly inference?: HostInference | undefined;
}): Effect.Effect<void> {
	return Effect.gen(function* () {
		const scopeRows = yield* deps.store
			.read((tx) =>
				tx.all<{ readonly project_id: string }>(
					"SELECT DISTINCT project_id FROM threads WHERE project_id IS NOT NULL AND placement_state = 'here' AND lifecycle <> 'deleted' LIMIT 8",
				),
			)
			.pipe(Effect.orElseSucceed(() => []));

		for (const { project_id: scope } of scopeRows) {
			const tickInput: DreamTickInput = {
				scope,
				hostId: deps.identity.hostId,
				isEnabled: () =>
					deps.store
						.read((tx) => {
							const hostRaw = tx.get<{ readonly value_json: string }>(
								"SELECT value_json FROM kv WHERE key = ?",
								"host:settings",
							);
							const scopeRaw = tx.get<{ readonly value_json: string }>(
								"SELECT value_json FROM kv WHERE key = ?",
								`memory_dream:enabled:${scope}`,
							);
							let hostEnabled = true;
							let scopeEnabled = true;
							if (hostRaw) {
								try {
									const parsed = asRecord(JSON.parse(hostRaw.value_json));
									if (parsed.memoryDreaming === false || parsed.dreamEnabled === false) {
										hostEnabled = false;
									}
								} catch {}
							}
							if (scopeRaw) {
								try {
									if (JSON.parse(scopeRaw.value_json) === false) scopeEnabled = false;
								} catch {}
							}
							return hostEnabled && scopeEnabled;
						})
						.pipe(Effect.orElseSucceed(() => true)),
				listCandidates: (batchOffset, batchSize) =>
					Effect.gen(function* () {
						const nowMs = yield* Clock.currentTimeMillis;
						const rows = yield* deps.store
							.read((tx) =>
								tx.all<{
									readonly thread_id: string;
									readonly updated_ms: number;
									readonly last_entry_id: number;
									readonly is_running: number;
								}>(
									`SELECT t.thread_id, t.updated_ms, t.last_entry_id,
									 EXISTS(SELECT 1 FROM runners r WHERE r.thread_id = t.thread_id AND r.state = 'connected') AS is_running
									 FROM threads t
									 WHERE t.project_id = ? AND t.placement_state = 'here' AND t.lifecycle <> 'deleted' AND t.last_entry_id > 0
									 ORDER BY t.updated_ms DESC LIMIT ? OFFSET ?`,
									scope,
									batchSize,
									batchOffset,
								),
							)
							.pipe(Effect.orElseSucceed(() => []));
						return rows.map(
							(r): DreamCandidate => ({
								threadId: r.thread_id,
								latestSeq: r.last_entry_id,
								runningMinSeq: r.is_running ? r.last_entry_id : null,
								typedCount: r.last_entry_id,
								waitedMs: Math.max(0, nowMs - r.updated_ms),
							}),
						);
					}),
				loadEntries: (threadId, afterSeq, maxSeq, limit) =>
					Effect.gen(function* () {
						const row = yield* deps.store
							.read((tx) =>
								tx.get<{ readonly directory_path: string }>(
									"SELECT directory_path FROM threads WHERE thread_id = ? AND placement_state = 'here' AND lifecycle <> 'deleted'",
									threadId,
								),
							)
							.pipe(Effect.orElseSucceed(() => undefined));
						if (!row) return [];
						const dbPath = join(row.directory_path, "thread.sqlite");
						if (!existsSync(dbPath)) return [];
						const entryRows = yield* Effect.scoped(
							openSqliteDatabase(dbPath, "safe", { create: false }).pipe(
								Effect.flatMap((conn) =>
									conn
										.readQueryOnly((tx) =>
											tx.all<{
												readonly id: number;
												readonly kind: string;
												readonly created_ms: number;
												readonly payload_json: string;
											}>(
												"SELECT id, kind, created_ms, payload_json FROM thread_entries WHERE id > ? AND id <= ? ORDER BY id ASC LIMIT ?",
												afterSeq,
												maxSeq,
												limit,
											),
										)
										.pipe(Effect.tap(() => conn.close)),
								),
							),
						).pipe(Effect.orElseSucceed(() => []));
						return entryRows.map((entry): DreamRawEntry => {
							let payload: Record<string, unknown> = {};
							try {
								payload = asRecord(JSON.parse(entry.payload_json));
							} catch {}
							const toolName =
								typeof payload.toolName === "string"
									? payload.toolName
									: typeof payload.name === "string"
										? payload.name
										: undefined;
							const toolOutput = typeof payload.output === "string" ? payload.output : undefined;
							return {
								seq: entry.id,
								kind: toDreamEntryKind(entry.kind),
								typed: entry.kind === "user",
								createdMs: entry.created_ms,
								text: entryTextFromPayload(payload),
								...(toolName !== undefined ? { toolName } : {}),
								...(payload.arguments !== undefined ? { toolArguments: payload.arguments } : {}),
								...(toolOutput !== undefined ? { toolOutput } : {}),
							};
						});
					}),
				runAnalyst: (request) =>
					Effect.gen(function* () {
						if (!deps.inference || request.validSeqs.length === 0) {
							return { summary: "", memories: [], learned: [] };
						}
						const profiles = yield* deps.inference.readProfiles.pipe(
							Effect.orElseSucceed(() => []),
						);
						if (!profiles.some((p) => p.connection === "connected")) {
							return { summary: "", memories: [], learned: [] };
						}
						const excerptInput = request.sliceText.slice(0, 8_000);
						const result = yield* deps.inference
							.decide({
								type: "dream_memory",
								purpose: "memory",
								threadId: request.threadId,
								input: excerptInput,
								questions: [
									{
										type: "predicate",
										name: "has_durable_memory",
										instructions:
											"Determine whether this thread excerpt contains durable preferences, decisions, or facts.",
									},
								],
							})
							.pipe(Effect.orElseSucceed(() => undefined));
						const answer = result?.answers[0];
						const worthy = answer?.type === "predicate" && answer.probability >= 0.7;
						const firstSeq = request.validSeqs[0];
						if (!worthy || firstSeq === undefined) {
							return { summary: "", memories: [], learned: [] };
						}
						const excerpt = request.sliceText.split("\n")[0]?.slice(0, 200) ?? "Thread note";
						return {
							summary: `Reviewed ${request.validSeqs.length} thread entries`,
							memories: [
								{
									category: "lesson" as const,
									subject: `Thread ${request.threadId}`,
									text: excerpt,
									citedSeqs: [firstSeq],
									confidence: answer.probability,
								},
							],
							learned: [],
						};
					}),
			};
			const report: DreamTickReport = yield* deps.dreamCoordinator.runDreamTick(tickInput);
			void report;
		}
	}).pipe(Effect.ignore);
}
