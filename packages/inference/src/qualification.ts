import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { constantTimeEqual } from "@hudson/protocol/crypto";
import type { InferenceProfileId } from "@hudson/protocol/ids";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { QUALIFICATION_QUESTIONS } from "./qualification-questions.ts";
import {
	CAPABILITY_LEARNING_TTL_MS,
	CAPABILITY_NAMES,
	type CapabilityName,
	type CapabilitySetting,
	type ModelCapabilities,
} from "./types.ts";

const QUALIFICATION_REPORT_VERSION = 1 as const;

const EVIDENCE_PROVENANCES = ["owner", "probe", "learned", "replay"] as const;
type EvidenceProvenance = (typeof EVIDENCE_PROVENANCES)[number];

export { QUALIFICATION_QUESTIONS };

type QualificationQuestion = (typeof QUALIFICATION_QUESTIONS)[number];
type QualificationQuestionId = QualificationQuestion["id"];
type QualificationQuestionKey = QualificationQuestion["key"];

export interface QualificationProbeObservation {
	readonly profileId?: InferenceProfileId;
	readonly questionId: QualificationQuestionId;
	readonly capability?: CapabilityName;
	readonly provenance: EvidenceProvenance;
	readonly observedAtMs: number;
	readonly status?: number;
	readonly accepted?: boolean;
	readonly rejectedParam?: string;
	readonly rejectedCode?: string;
	readonly terminal?: "completed" | "failed" | "incomplete" | "error" | "lost";
	readonly setting?: CapabilitySetting;
	readonly compressedBytes?: number;
	readonly decodedBytes?: number;
	readonly detail?: string;
	readonly expiresAtMs?: number;
}

interface QualificationRecord {
	readonly questionId: QualificationQuestionId;
	readonly capability?: CapabilityName;
	readonly setting: CapabilitySetting;
	readonly provenance: EvidenceProvenance;
	readonly observedAtMs: number;
	readonly expiresAtMs?: number;
	readonly detail?: string;
}

interface QualificationMergeOutcome {
	readonly applied: boolean;
	readonly reason:
		| "initial"
		| "upgraded_provenance"
		| "newer_observation"
		| "expired_replaced"
		| "learned_restriction"
		| "replay_cannot_overwrite_live"
		| "lower_precedence"
		| "stale_observation";
	readonly record: QualificationRecord;
}

interface QualificationQuestionResult {
	readonly id: QualificationQuestionId;
	readonly key: QualificationQuestionKey;
	readonly title: string;
	readonly capabilities: readonly CapabilityName[];
	readonly setting: CapabilitySetting;
	readonly provenance?: EvidenceProvenance;
	readonly liveVerified: boolean;
	readonly observedAtMs?: number;
	readonly expiresAtMs?: number;
	readonly expired: boolean;
	readonly replayObservation?: QualificationRecord;
	readonly blockedReplayOverwrites: number;
}

interface QualificationReportSummary {
	readonly totalQuestions: number;
	readonly yes: number;
	readonly no: number;
	readonly hold: number;
	readonly try: number;
	readonly liveVerified: number;
	readonly replayOnly: number;
	readonly expiredLearned: number;
	readonly blockedReplayOverwrites: number;
}

interface QualificationReportBody {
	readonly version: 1;
	readonly evaluatedAtMs: number;
	readonly learnedTtlMs: number;
	readonly modelSlug?: string;
	readonly profileId?: InferenceProfileId;
	readonly questions: readonly QualificationQuestionResult[];
	readonly records: readonly QualificationRecord[];
	readonly capabilities: Partial<ModelCapabilities>;
	readonly summary: QualificationReportSummary;
}

interface QualificationReport extends QualificationReportBody {
	readonly reportSha256: string;
}

interface EvaluateQualificationInput {
	readonly existingRecords?: readonly QualificationRecord[];
	readonly observations: readonly QualificationProbeObservation[];
	readonly modelSlug?: string;
	readonly profileId?: InferenceProfileId;
	readonly nowMs?: number;
}

interface QualificationServiceShape {
	readonly recordObservation: (
		observation: QualificationProbeObservation,
	) => Effect.Effect<readonly QualificationMergeOutcome[]>;
	readonly records: Effect.Effect<readonly QualificationRecord[]>;
	readonly report: (options?: {
		readonly modelSlug?: string;
		readonly profileId?: InferenceProfileId;
	}) => Effect.Effect<QualificationReport>;
	readonly applyToCapabilities: (
		base: ModelCapabilities,
		options?: { readonly includeReplay?: boolean },
	) => Effect.Effect<ModelCapabilities>;
}

const textEncoder = new TextEncoder();

const QUESTION_BY_ID = new Map<number, QualificationQuestion>(
	QUALIFICATION_QUESTIONS.map((question) => [question.id, question]),
);

const PROVENANCE_RANK: Readonly<Record<EvidenceProvenance, number>> = {
	replay: 1,
	learned: 2,
	probe: 3,
	owner: 4,
};

function stripUndefinedDeep(value: unknown): unknown {
	if (value === null || typeof value !== "object") {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map((item) => stripUndefinedDeep(item));
	}
	const result: Record<string, unknown> = {};
	for (const key of Object.keys(value)) {
		const entry = (value as Record<string, unknown>)[key];
		if (entry !== undefined) {
			result[key] = stripUndefinedDeep(entry);
		}
	}
	return result;
}

function isLiveProvenance(provenance: EvidenceProvenance): boolean {
	return provenance === "owner" || provenance === "probe" || provenance === "learned";
}

function isQualificationRecordExpired(
	record: Pick<QualificationRecord, "expiresAtMs">,
	nowMs: number,
): boolean {
	return record.expiresAtMs !== undefined && nowMs >= record.expiresAtMs;
}

function evaluateObservationSetting(observation: QualificationProbeObservation): CapabilitySetting {
	if (observation.setting !== undefined) {
		return observation.setting;
	}
	const isZstd = observation.questionId === 3 || observation.capability === "zstd";
	if (observation.accepted === true) {
		if (
			isZstd &&
			(observation.compressedBytes !== undefined || observation.decodedBytes !== undefined)
		) {
			return (observation.compressedBytes ?? 0) > 0 && (observation.decodedBytes ?? 0) > 0
				? "yes"
				: "hold";
		}
		return "yes";
	}
	if (observation.accepted === false) {
		return "no";
	}
	if (observation.status === 200 && observation.terminal === "completed") {
		if (isZstd) {
			return (observation.compressedBytes ?? 0) > 0 && (observation.decodedBytes ?? 0) > 0
				? "yes"
				: "hold";
		}
		return "yes";
	}
	if (
		observation.rejectedCode === "subscription_sharing_unsupported_capability" ||
		observation.rejectedParam !== undefined ||
		(isZstd && observation.status === 415) ||
		(observation.status !== undefined && observation.status >= 400 && observation.status < 500)
	) {
		return "no";
	}
	if (
		observation.terminal === "incomplete" ||
		observation.terminal === "lost" ||
		observation.terminal === "error" ||
		(observation.status !== undefined && observation.status >= 500)
	) {
		return "hold";
	}
	return "try";
}

export function observationToRecords(
	observation: QualificationProbeObservation,
): readonly QualificationRecord[] {
	const question = QUESTION_BY_ID.get(observation.questionId);
	if (
		question === undefined ||
		(observation.questionId === 5 && observation.capability === undefined) ||
		(observation.capability !== undefined &&
			!question.capabilities.includes(observation.capability))
	) {
		return [];
	}
	const setting = evaluateObservationSetting(observation);
	const expiresAtMs =
		observation.provenance === "learned"
			? (observation.expiresAtMs ?? observation.observedAtMs + CAPABILITY_LEARNING_TTL_MS)
			: observation.expiresAtMs;

	const targetCapabilities: readonly (CapabilityName | undefined)[] =
		observation.capability !== undefined
			? [observation.capability]
			: question.capabilities.length > 0
				? question.capabilities
				: [undefined];

	return targetCapabilities.map(
		(capability): QualificationRecord => ({
			questionId: question.id,
			...(capability !== undefined ? { capability } : {}),
			setting,
			provenance: observation.provenance,
			observedAtMs: observation.observedAtMs,
			...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
			...(observation.detail !== undefined ? { detail: observation.detail } : {}),
		}),
	);
}

function mergeQualificationRecord(
	existing: QualificationRecord | undefined,
	incoming: QualificationRecord,
	nowMs: number,
): QualificationMergeOutcome {
	if (existing === undefined) {
		return { applied: true, reason: "initial", record: incoming };
	}

	// invariant(qualification): replay-only observations must never overwrite live owner, probe, or learned records
	if (incoming.provenance === "replay" && isLiveProvenance(existing.provenance)) {
		return {
			applied: false,
			reason: "replay_cannot_overwrite_live",
			record: existing,
		};
	}

	const existingExpired = isQualificationRecordExpired(existing, nowMs);
	const incomingExpired = isQualificationRecordExpired(incoming, nowMs);

	if (incomingExpired && !existingExpired) {
		return {
			applied: false,
			reason: "stale_observation",
			record: existing,
		};
	}

	if (existingExpired && !incomingExpired && isLiveProvenance(incoming.provenance)) {
		return {
			applied: true,
			reason: "expired_replaced",
			record: incoming,
		};
	}

	if (existing.provenance === incoming.provenance) {
		if (incoming.observedAtMs >= existing.observedAtMs) {
			return {
				applied: true,
				reason: "newer_observation",
				record: incoming,
			};
		}
		return {
			applied: false,
			reason: "stale_observation",
			record: existing,
		};
	}

	if (PROVENANCE_RANK[incoming.provenance] > PROVENANCE_RANK[existing.provenance]) {
		if (
			existing.provenance === "learned" &&
			incoming.provenance === "probe" &&
			incoming.observedAtMs < existing.observedAtMs &&
			!existingExpired
		) {
			return {
				applied: false,
				reason: "stale_observation",
				record: existing,
			};
		}
		return {
			applied: true,
			reason: "upgraded_provenance",
			record: incoming,
		};
	}

	if (
		existing.provenance === "probe" &&
		incoming.provenance === "learned" &&
		!incomingExpired &&
		incoming.observedAtMs > existing.observedAtMs &&
		(incoming.setting === "no" || incoming.setting === "hold")
	) {
		return {
			applied: true,
			reason: "learned_restriction",
			record: incoming,
		};
	}

	return {
		applied: false,
		reason: "lower_precedence",
		record: existing,
	};
}

function recordKey(questionId: QualificationQuestionId, capability?: CapabilityName): string {
	return `${questionId}:${capability ?? ""}`;
}

function computeQualificationReportSha256(body: QualificationReportBody): string {
	return sha256Hex(canonicalJson(stripUndefinedDeep(body)));
}

export function verifyQualificationReportDigest(report: QualificationReport): boolean {
	const { reportSha256, ...body } = report;
	const expected = computeQualificationReportSha256(body);
	return constantTimeEqual(textEncoder.encode(expected), textEncoder.encode(reportSha256));
}

function compareRecords(left: QualificationRecord, right: QualificationRecord): number {
	if (left.questionId !== right.questionId) {
		return left.questionId - right.questionId;
	}
	const leftCap = left.capability ?? "";
	const rightCap = right.capability ?? "";
	if (leftCap !== rightCap) {
		return leftCap < rightCap ? -1 : 1;
	}
	if (left.observedAtMs !== right.observedAtMs) {
		return left.observedAtMs - right.observedAtMs;
	}
	return PROVENANCE_RANK[left.provenance] - PROVENANCE_RANK[right.provenance];
}

function summarizeQuestionSetting(
	question: QualificationQuestion,
	activeRecords: readonly QualificationRecord[],
): CapabilitySetting {
	if (activeRecords.length === 0) {
		return question.defaultSetting;
	}
	if (activeRecords.some((record) => record.setting === "no")) {
		return "no";
	}
	if (activeRecords.some((record) => record.setting === "hold")) {
		return "hold";
	}
	if (activeRecords.every((record) => record.setting === "yes")) {
		return "yes";
	}
	return "try";
}

function selectRepresentativeProvenance(
	records: readonly QualificationRecord[],
): EvidenceProvenance | undefined {
	let best: EvidenceProvenance | undefined;
	for (const record of records) {
		if (best === undefined || PROVENANCE_RANK[record.provenance] > PROVENANCE_RANK[best]) {
			best = record.provenance;
		}
	}
	return best;
}

export function evaluateQualification(
	input: EvaluateQualificationInput,
): Effect.Effect<QualificationReport> {
	return Effect.gen(function* () {
		const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
		const liveRecords = new Map<string, QualificationRecord>();
		const replayRecords = new Map<string, QualificationRecord>();
		const blockedByQuestion = new Map<QualificationQuestionId, number>();

		const seedRecords = [...(input.existingRecords ?? [])].sort(compareRecords);
		for (const record of seedRecords) {
			const key = recordKey(record.questionId, record.capability);
			if (record.provenance === "replay") {
				const existingReplay = replayRecords.get(key);
				const merged = mergeQualificationRecord(existingReplay, record, nowMs);
				replayRecords.set(key, merged.record);
			} else {
				const existingLive = liveRecords.get(key);
				const merged = mergeQualificationRecord(existingLive, record, nowMs);
				liveRecords.set(key, merged.record);
			}
		}

		const expandedObservations = input.observations
			.flatMap((observation) => observationToRecords(observation))
			.sort(compareRecords);

		for (const incoming of expandedObservations) {
			const key = recordKey(incoming.questionId, incoming.capability);
			if (incoming.provenance === "replay") {
				const existingReplay = replayRecords.get(key);
				const replayMerged = mergeQualificationRecord(existingReplay, incoming, nowMs);
				replayRecords.set(key, replayMerged.record);

				const existingLive = liveRecords.get(key);
				if (existingLive !== undefined) {
					const check = mergeQualificationRecord(existingLive, incoming, nowMs);
					if (check.reason === "replay_cannot_overwrite_live") {
						blockedByQuestion.set(
							incoming.questionId,
							(blockedByQuestion.get(incoming.questionId) ?? 0) + 1,
						);
					}
				}
			} else {
				const existingLive = liveRecords.get(key);
				const merged = mergeQualificationRecord(existingLive, incoming, nowMs);
				liveRecords.set(key, merged.record);
			}
		}

		const resolvedRecords: QualificationRecord[] = [];
		const capabilityEntries = new Map<CapabilityName, QualificationRecord>();
		let expiredLearnedCount = 0;

		for (const question of QUALIFICATION_QUESTIONS) {
			const keys: readonly { readonly key: string; readonly capability?: CapabilityName }[] =
				question.capabilities.length > 0
					? question.capabilities.map((capability) => ({
							key: recordKey(question.id, capability),
							capability,
						}))
					: [{ key: recordKey(question.id, undefined) }];

			for (const slot of keys) {
				const live = liveRecords.get(slot.key);
				const replay = replayRecords.get(slot.key);
				if (live !== undefined) {
					const expired = isQualificationRecordExpired(live, nowMs);
					if (expired && live.provenance === "learned") {
						expiredLearnedCount += 1;
					}
					resolvedRecords.push(live);
					if (!expired && slot.capability !== undefined) {
						capabilityEntries.set(slot.capability, live);
					}
				} else if (replay !== undefined) {
					resolvedRecords.push(replay);
					if (slot.capability !== undefined) {
						capabilityEntries.set(slot.capability, replay);
					}
				}
			}
		}

		const sortedRecords = [...resolvedRecords].sort(compareRecords);
		const capabilities: Partial<Record<CapabilityName, CapabilitySetting>> = {};
		for (const capabilityName of CAPABILITY_NAMES) {
			const record = capabilityEntries.get(capabilityName);
			if (record !== undefined) {
				capabilities[capabilityName] = record.setting;
			}
		}

		let yesCount = 0;
		let noCount = 0;
		let holdCount = 0;
		let tryCount = 0;
		let liveVerifiedCount = 0;
		let replayOnlyCount = 0;
		let totalBlockedReplayOverwrites = 0;

		const questionResults: QualificationQuestionResult[] = QUALIFICATION_QUESTIONS.map(
			(question) => {
				const qLive = [...liveRecords.values()].filter(
					(record) => record.questionId === question.id,
				);
				const qActiveLive = qLive.filter((record) => !isQualificationRecordExpired(record, nowMs));
				const qReplay = [...replayRecords.values()].filter(
					(record) => record.questionId === question.id,
				);
				const blocked = blockedByQuestion.get(question.id) ?? 0;
				totalBlockedReplayOverwrites += blocked;

				const hasLiveActive = qActiveLive.length > 0;
				const hasExpiredLiveOnly = qLive.length > 0 && qActiveLive.length === 0;
				const effectiveRecords = hasLiveActive ? qActiveLive : qReplay;
				const setting = hasExpiredLiveOnly
					? question.defaultSetting
					: summarizeQuestionSetting(question, effectiveRecords);
				const provenance = hasLiveActive
					? selectRepresentativeProvenance(qActiveLive)
					: hasExpiredLiveOnly
						? selectRepresentativeProvenance(qLive)
						: selectRepresentativeProvenance(qReplay);
				const liveVerified = hasLiveActive;
				if (liveVerified) {
					liveVerifiedCount += 1;
				} else if (qReplay.length > 0 && qLive.length === 0) {
					replayOnlyCount += 1;
				}

				if (setting === "yes") yesCount += 1;
				else if (setting === "no") noCount += 1;
				else if (setting === "hold") holdCount += 1;
				else tryCount += 1;

				const latestRecord = [
					...(hasLiveActive ? qActiveLive : qLive.length > 0 ? qLive : qReplay),
				].sort((a, b) => b.observedAtMs - a.observedAtMs)[0];
				const latestReplay = [...qReplay].sort((a, b) => b.observedAtMs - a.observedAtMs)[0];

				return {
					id: question.id,
					key: question.key,
					title: question.title,
					capabilities: question.capabilities,
					setting,
					...(provenance !== undefined ? { provenance } : {}),
					liveVerified,
					...(latestRecord !== undefined ? { observedAtMs: latestRecord.observedAtMs } : {}),
					...(latestRecord?.expiresAtMs !== undefined
						? { expiresAtMs: latestRecord.expiresAtMs }
						: {}),
					expired: hasExpiredLiveOnly,
					...(latestReplay !== undefined ? { replayObservation: latestReplay } : {}),
					blockedReplayOverwrites: blocked,
				};
			},
		);

		const body: QualificationReportBody = {
			version: QUALIFICATION_REPORT_VERSION,
			evaluatedAtMs: nowMs,
			learnedTtlMs: CAPABILITY_LEARNING_TTL_MS,
			...(input.modelSlug !== undefined ? { modelSlug: input.modelSlug } : {}),
			...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
			questions: questionResults,
			records: sortedRecords,
			capabilities,
			summary: {
				totalQuestions: QUALIFICATION_QUESTIONS.length,
				yes: yesCount,
				no: noCount,
				hold: holdCount,
				try: tryCount,
				liveVerified: liveVerifiedCount,
				replayOnly: replayOnlyCount,
				expiredLearned: expiredLearnedCount,
				blockedReplayOverwrites: totalBlockedReplayOverwrites,
			},
		};

		return {
			...body,
			reportSha256: computeQualificationReportSha256(body),
		};
	});
}

export function applyQualificationToCapabilities(
	base: ModelCapabilities,
	report: QualificationReport,
	options?: { readonly includeReplay?: boolean },
): ModelCapabilities {
	const includeReplay = options?.includeReplay ?? false;
	const next: Record<CapabilityName, CapabilitySetting> = { ...base };
	for (const record of report.records) {
		if (record.capability === undefined) {
			continue;
		}
		if (isQualificationRecordExpired(record, report.evaluatedAtMs)) {
			continue;
		}
		if (record.provenance === "replay" && !includeReplay) {
			continue;
		}
		next[record.capability] = record.setting;
	}
	return next;
}

export function makeQualificationService(
	initialRecords?: readonly QualificationRecord[],
): Effect.Effect<QualificationServiceShape> {
	return Effect.gen(function* () {
		const initialMap = new Map<string, QualificationRecord>();
		const initialReplayMap = new Map<string, QualificationRecord>();
		for (const record of initialRecords ?? []) {
			const key = recordKey(record.questionId, record.capability);
			if (record.provenance === "replay") {
				initialReplayMap.set(key, record);
			} else {
				initialMap.set(key, record);
			}
		}

		const liveRef = yield* Ref.make(initialMap);
		const replayRef = yield* Ref.make(initialReplayMap);

		const recordObservation = (
			observation: QualificationProbeObservation,
		): Effect.Effect<readonly QualificationMergeOutcome[]> =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const incomingRecords = observationToRecords(observation);
				const outcomes: QualificationMergeOutcome[] = [];

				for (const incoming of incomingRecords) {
					const key = recordKey(incoming.questionId, incoming.capability);
					if (incoming.provenance === "replay") {
						const liveMap = yield* Ref.get(liveRef);
						const existingLive = liveMap.get(key);
						yield* Ref.update(replayRef, (current) => {
							const next = new Map(current);
							const mergedReplay = mergeQualificationRecord(next.get(key), incoming, nowMs);
							next.set(key, mergedReplay.record);
							return next;
						});
						if (existingLive !== undefined) {
							outcomes.push(mergeQualificationRecord(existingLive, incoming, nowMs));
						} else {
							outcomes.push({ applied: true, reason: "initial", record: incoming });
						}
					} else {
						const outcome = yield* Ref.modify(liveRef, (current) => {
							const next = new Map(current);
							const merged = mergeQualificationRecord(next.get(key), incoming, nowMs);
							if (merged.applied) {
								next.set(key, merged.record);
							}
							return [merged, next] as const;
						});
						outcomes.push(outcome);
					}
				}

				return outcomes;
			});

		const records: Effect.Effect<readonly QualificationRecord[]> = Effect.gen(function* () {
			const live = yield* Ref.get(liveRef);
			const replay = yield* Ref.get(replayRef);
			const combined: QualificationRecord[] = [];
			for (const record of live.values()) {
				combined.push(record);
			}
			for (const [key, record] of replay) {
				if (!live.has(key)) {
					combined.push(record);
				}
			}
			return combined.sort(compareRecords);
		});

		const report = (options?: {
			readonly modelSlug?: string;
			readonly profileId?: InferenceProfileId;
		}): Effect.Effect<QualificationReport> =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const live = yield* Ref.get(liveRef);
				const replay = yield* Ref.get(replayRef);
				const existingRecords = [...live.values(), ...replay.values()];
				return yield* evaluateQualification({
					existingRecords,
					observations: [],
					nowMs,
					...(options?.modelSlug !== undefined ? { modelSlug: options.modelSlug } : {}),
					...(options?.profileId !== undefined ? { profileId: options.profileId } : {}),
				});
			});

		const applyToCapabilities = (
			base: ModelCapabilities,
			options?: { readonly includeReplay?: boolean },
		): Effect.Effect<ModelCapabilities> =>
			Effect.map(report(), (currentReport) =>
				applyQualificationToCapabilities(base, currentReport, options),
			);

		return {
			recordObservation,
			records,
			report,
			applyToCapabilities,
		};
	});
}
