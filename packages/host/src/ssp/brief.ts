import { canonicalJson } from "@hudson/protocol/canonical";
import {
	type BriefDecisionSubmission,
	type BriefResolvedDecision,
	type BriefSetStateParams,
	type BriefSetStatesParams,
	type BriefSetStatesResult,
	type BriefStateResult,
	type BriefSyncDecisionsParams,
	type BriefSyncDecisionsResult,
	type BriefSyncedNeed,
	briefContracts,
} from "@hudson/protocol/ssp/brief";
import * as Effect from "effect/Effect";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { kvPrefixBounds } from "../store.ts";
import { contracted, type SspCall, type SspDeps, type SspHandlers } from "./context.ts";

interface StoredBriefState {
	readonly read: boolean;
	readonly archived: boolean;
	readonly updatedAtMs: number;
}

interface ParsedOption {
	readonly letter?: string | undefined;
	readonly body: string;
}

function normalizePromptText(text: string): string {
	return text.toLowerCase().replace(/\s+/gu, " ").trim();
}

function parseOptionLabel(raw: string): ParsedOption {
	const cleaned = raw
		.replace(/\(\s*recommended\s*\)/giu, "")
		.replace(/^\s*(?:option\s+)?([A-Za-z0-9]{1,2})\s*[:).—–-]\s+/iu, "$1\0")
		.trim();
	const sepIdx = cleaned.indexOf("\0");
	if (sepIdx > 0) {
		return {
			letter: cleaned.slice(0, sepIdx).toUpperCase(),
			body: normalizePromptText(cleaned.slice(sepIdx + 1)),
		};
	}
	return { body: normalizePromptText(cleaned) };
}

function optionSetsMatchBijectively(a: readonly string[], b: readonly string[]): boolean {
	if (a.length === 0 || a.length !== b.length) return false;
	const parsedA = a.map(parseOptionLabel);
	const parsedB = b.map(parseOptionLabel);
	const used = new Set<number>();
	for (const itemA of parsedA) {
		const idx = parsedB.findIndex(
			(itemB, j) =>
				!used.has(j) &&
				(itemA.body === itemB.body ||
					(itemA.letter !== undefined &&
						itemB.letter !== undefined &&
						itemA.letter === itemB.letter &&
						(itemA.body === "" || itemB.body === "" || itemA.body === itemB.body))),
		);
		if (idx === -1) return false;
		used.add(idx);
	}
	return true;
}

interface OpenInteractionRef {
	readonly kvKey: string;
	readonly threadId: string;
	readonly interactionId: string;
	readonly question: string;
	readonly options: readonly string[];
	readonly status: "open" | "answered" | "dismissed";
	readonly version: number;
	readonly about?: string | undefined;
	readonly rawMap: Record<string, unknown>;
}

function extractOpenInteractions(
	rows: readonly { readonly key: string; readonly value_json: string }[],
): OpenInteractionRef[] {
	const out: OpenInteractionRef[] = [];
	for (const row of rows) {
		const threadId = row.key.slice("interactions:".length);
		let mapObj: Record<string, unknown>;
		try {
			mapObj = asRecord(JSON.parse(row.value_json));
		} catch {
			continue;
		}
		for (const [id, value] of Object.entries(mapObj)) {
			const rec = asRecord(value);
			const payload = asRecord(rec.payload);
			const questions = Array.isArray(payload.questions) ? payload.questions : [];
			if (questions.length > 1) continue;
			const firstQ = questions.length === 1 ? asRecord(questions[0]) : payload;
			const questionText =
				typeof firstQ.question === "string"
					? firstQ.question
					: typeof payload.question === "string"
						? payload.question
						: typeof rec.question === "string"
							? rec.question
							: "";
			const rawOpts = Array.isArray(firstQ.options)
				? firstQ.options
				: Array.isArray(payload.options)
					? payload.options
					: [];
			const options = rawOpts.map((opt) =>
				typeof opt === "string"
					? opt
					: typeof asRecord(opt).label === "string"
						? String(asRecord(opt).label)
						: String(asRecord(opt).value ?? ""),
			);
			const rawStatus =
				rec.status === "answered" ? "answered" : rec.status === "dismissed" ? "dismissed" : "open";
			out.push({
				kvKey: row.key,
				threadId,
				interactionId: id,
				question: questionText,
				options,
				status: rawStatus,
				version: typeof rec.revision === "number" ? rec.revision : 1,
				about: typeof payload.about === "string" ? payload.about : undefined,
				rawMap: mapObj,
			});
		}
	}
	return out;
}

function matchSubmission(
	submission: BriefDecisionSubmission,
	candidates: readonly OpenInteractionRef[],
): OpenInteractionRef | undefined {
	const openCandidates = candidates.filter((c) => c.status === "open");
	const explicitIds = [submission.needId, submission.decisionId, submission.questionId].filter(
		(v): v is string => typeof v === "string" && v.length > 0,
	);
	if (explicitIds.length > 0) {
		const pass1 = openCandidates.find((c) => explicitIds.includes(c.interactionId));
		if (pass1) return pass1;
	}
	if (submission.questionText) {
		const targetNorm = normalizePromptText(submission.questionText);
		if (targetNorm.length > 0) {
			const pass2 = openCandidates.filter((c) => normalizePromptText(c.question) === targetNorm);
			if (pass2.length === 1) return pass2[0];
		}
	}
	const selected = submission.selectedOptions ?? [];
	if (selected.length > 0) {
		const pass3 = openCandidates.filter((c) => optionSetsMatchBijectively(selected, c.options));
		if (pass3.length === 1) return pass3[0];
	}
	if (openCandidates.length === 1 && candidates.length === 1) {
		return openCandidates[0];
	}
	return undefined;
}

export const makeBriefHandlers = (deps: SspDeps): SspHandlers => {
	const viewerOf = (call: SspCall): string => {
		const raw = (call.req as { readonly principalId?: unknown }).principalId;
		return typeof raw === "string" && raw.length > 0 ? raw : deps.identity.principalId;
	};
	const stateKey = (viewer: string, briefId: string) => `brief_state:${viewer}:${briefId}`;

	const applyStateUpdates = (
		viewer: string,
		updates: readonly {
			readonly briefId: string;
			readonly read?: boolean | undefined;
			readonly archived?: boolean | undefined;
		}[],
	): Effect.Effect<readonly BriefStateResult[], ReturnType<typeof mapStoreErr>> =>
		deps.store
			.write((tx, nowMs) => {
				const out: BriefStateResult[] = [];
				for (const item of updates) {
					const key = stateKey(viewer, item.briefId);
					const existing = tx.get<{ readonly value_json: string }>(
						"SELECT value_json FROM kv WHERE key = ?",
						key,
					);
					let prev: StoredBriefState = { read: false, archived: false, updatedAtMs: nowMs };
					if (existing) {
						try {
							const parsed = asRecord(JSON.parse(existing.value_json));
							prev = {
								read: parsed.read === true,
								archived: parsed.archived === true,
								updatedAtMs: typeof parsed.updatedAtMs === "number" ? parsed.updatedAtMs : nowMs,
							};
						} catch {}
					}
					const next: StoredBriefState = {
						read: item.read ?? prev.read,
						archived: item.archived ?? prev.archived,
						updatedAtMs: nowMs,
					};
					tx.run(
						"INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = revision + 1, updated_ms = excluded.updated_ms",
						key,
						canonicalJson(next),
						nowMs,
					);
					out.push({
						briefId: item.briefId,
						read: next.read,
						archived: next.archived,
						updatedAtMs: nowMs,
					});
				}
				return out;
			})
			.pipe(Effect.mapError(mapStoreErr));

	return {
		"brief.setState": contracted(
			(call) => {
				const params = call.params as BriefSetStateParams;
				return applyStateUpdates(viewerOf(call), [params]).pipe(
					Effect.map((results) => results[0] as BriefStateResult),
				);
			},
			deps.store,
			briefContracts["brief.setState"],
		),

		"brief.setStates": contracted(
			(call) => {
				const params = call.params as BriefSetStatesParams;
				return applyStateUpdates(viewerOf(call), params.updates).pipe(
					Effect.map((results): BriefSetStatesResult => ({ results })),
				);
			},
			deps.store,
			briefContracts["brief.setStates"],
		),

		"brief.syncDecisions": contracted(
			(call) =>
				Effect.gen(function* () {
					const params = call.params as BriefSyncDecisionsParams;
					const viewer = viewerOf(call);
					return yield* deps.store
						.write((tx, nowMs): BriefSyncDecisionsResult => {
							const rows = params.threadId
								? tx.all<{ readonly key: string; readonly value_json: string }>(
										"SELECT key, value_json FROM kv WHERE key = ?",
										`interactions:${params.threadId}`,
									)
								: tx.all<{ readonly key: string; readonly value_json: string }>(
										"SELECT key, value_json FROM kv WHERE key >= ? AND key < ?",
										...kvPrefixBounds("interactions:"),
									);
							const allRefs = extractOpenInteractions(rows);
							const scopedRefs = allRefs.filter(
								(ref) =>
									!ref.about ||
									ref.about.includes(params.briefId) ||
									(params.threadId !== undefined && ref.threadId === params.threadId),
							);
							const candidates = scopedRefs.length > 0 ? scopedRefs : allRefs;
							const resolved: BriefResolvedDecision[] = [];

							for (const sub of params.submissions) {
								const explicitIds = [sub.needId, sub.decisionId, sub.questionId].filter(
									(v): v is string => typeof v === "string" && v.length > 0,
								);
								const alreadyClosed = candidates.find(
									(c) => c.status !== "open" && explicitIds.includes(c.interactionId),
								);
								if (alreadyClosed) {
									resolved.push({
										nonce: sub.nonce,
										needId: alreadyClosed.interactionId,
										questionId: sub.questionId,
										status: "stale",
									});
									continue;
								}
								const matched = matchSubmission(sub, candidates);
								if (!matched) {
									resolved.push({
										nonce: sub.nonce,
										needId: null,
										questionId: sub.questionId,
										status: "unmatched",
									});
									continue;
								}
								const existingItem = asRecord(matched.rawMap[matched.interactionId]);
								const updatedItem = {
									...existingItem,
									status: "answered",
									resolvedBy: viewer,
									resolvedAtMs: nowMs,
									resolution: {
										kind: "question",
										answers: [
											{
												selected: sub.selectedOptions ?? [],
												text: sub.text ?? "",
												skipped: sub.skipped === true,
											},
										],
									},
								};
								const nextMap = { ...matched.rawMap, [matched.interactionId]: updatedItem };
								tx.run(
									"INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = revision + 1, updated_ms = excluded.updated_ms",
									matched.kvKey,
									canonicalJson(nextMap),
									nowMs,
								);
								matched.rawMap[matched.interactionId] = updatedItem;
								Object.assign(matched, { status: "answered" as const });
								resolved.push({
									nonce: sub.nonce,
									needId: matched.interactionId,
									questionId: sub.questionId,
									status: "resolved",
								});
							}

							const openNeeds: BriefSyncedNeed[] = candidates.map((ref) => ({
								needId: ref.interactionId,
								version: ref.version,
								question: ref.question,
								options: ref.options,
								status: ref.status,
							}));
							return { resolved, openNeeds };
						})
						.pipe(Effect.mapError(mapStoreErr));
				}),
			deps.store,
			briefContracts["brief.syncDecisions"],
		),
	};
};
