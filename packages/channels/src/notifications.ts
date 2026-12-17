import { calibrateNotificationTier } from "@hudson/events/triage";
import { dailyHours, nextLocalMidnight } from "@hudson/events/wake-hours";
import { canonicalBytes, canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import type { DecideEffect } from "@hudson/shared/decisions";
import { computeRetryDelayMs, type RetryPolicy } from "@hudson/shared/timing";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { ChannelError, encodeUlidAt } from "./profiles.ts";
import {
	type ChannelStateSnapshot,
	type ChannelStorageService,
	identityKey,
	type NoticeChoiceRecord,
	type NoticeGroupRecord,
	type NoticeRecord,
	type NotifyPrefsRecord,
} from "./storage.ts";

const NOTICE_FOLD_WINDOW_MS = 10 * 60 * 1_000;
const NOTICE_IMPORTANT_HOUR_MS = 60 * 60 * 1_000;

const NOTICE_RETRY_POLICY: RetryPolicy = {
	kind: "steps",
	steps: [30_000, 120_000, 600_000],
	jitter: "none",
	capMs: 600_000,
	maxAttempts: Number.MAX_SAFE_INTEGER,
};

export interface AgentNoticeInput {
	readonly noticeId: string;
	readonly at: number;
	readonly urgency: "routine" | "important" | "urgent";
	readonly markdown: string;
	readonly foldKey?: string;
	readonly link?: string;
	readonly fromThreadId: string;
}

export interface NoticePreferencesInput {
	readonly rev: number;
	readonly prefs: {
		readonly timezone: string;
		readonly quietHours: { readonly start: string; readonly end: string } | null;
		readonly order: readonly string[];
		readonly importantPerHour?: number;
		readonly urgentPerDay?: number;
	};
}

interface NoticeDispatchRequest {
	readonly groupId: string;
	readonly urgency: "important" | "urgent";
	readonly outboundId: string;
	readonly choice: NoticeChoiceRecord;
	readonly markdown: string;
	readonly count: number;
	readonly platformIds: readonly string[];
}

type NoticeDispatchResult =
	| { readonly kind: "sent"; readonly platformIds: readonly string[] }
	| { readonly kind: "unavailable" }
	| { readonly kind: "retry"; readonly at?: number };

export type NoticeDispatcher<E = never, R = never> = (
	request: NoticeDispatchRequest,
) => Effect.Effect<NoticeDispatchResult, E, R>;

interface MorningBriefingInput {
	readonly occurrenceKey: string;
	readonly markdown: string;
	readonly fromThreadId: string;
	readonly chosenBindingId?: string;
	readonly urgency?: "important" | "urgent";
}

export interface MorningBriefingDispatchResult {
	readonly occurrenceKey: string;
	readonly outboundId: string;
	readonly replayed: boolean;
	readonly deliveredTo: NoticeChoiceRecord | null;
	readonly platformIds: readonly string[];
}

function pairedOwnersInState(
	state: Readonly<ChannelStateSnapshot>,
	excludedBindingId?: string,
): readonly { readonly bindingId: string; readonly recipient: string }[] {
	const list: {
		readonly bindingId: string;
		readonly recipient: string;
		readonly recentAt: number;
		readonly linkedAt: number;
	}[] = [];

	for (const ident of state.identities.values()) {
		if (ident.principalKind !== "owner") continue;
		if (excludedBindingId && ident.bindingId === excludedBindingId) continue;
		const binding = state.bindings.get(ident.bindingId);
		if (binding?.status !== "active") continue;
		let recentAt = 0;
		const convIds = state.contactPaths.get(identityKey(ident.bindingId, ident.platformUserId));
		if (convIds) {
			for (const cid of convIds) {
				const conv = state.conversations.get(cid);
				if (!conv) continue;
				recentAt = Math.max(recentAt, conv.lastInboundAt ?? 0, conv.lastOutboundAt ?? 0);
			}
		}
		list.push({
			bindingId: ident.bindingId,
			recipient: ident.platformUserId,
			recentAt,
			linkedAt: ident.linkedAt,
		});
	}

	list.sort(
		(a, b) =>
			b.recentAt - a.recentAt ||
			b.linkedAt - a.linkedAt ||
			a.bindingId.localeCompare(b.bindingId) ||
			a.recipient.localeCompare(b.recipient),
	);
	return list.map(({ bindingId, recipient }) => ({ bindingId, recipient }));
}

function ownerDestinationsInState(
	state: Readonly<ChannelStateSnapshot>,
	prefs: NotifyPrefsRecord,
	excludedBindingId?: string,
): readonly NoticeChoiceRecord[] {
	const owners = pairedOwnersInState(state, excludedBindingId);
	const choices = new Map<string, NoticeChoiceRecord>();
	for (const key of prefs.order) {
		if (key === "push") {
			choices.set("push", { push: true });
			continue;
		}
		const selected = key === "recent" ? owners[0] : owners.find((o) => o.bindingId === key);
		if (selected && !choices.has(selected.bindingId)) {
			choices.set(selected.bindingId, selected);
		}
	}
	return [...choices.values()];
}

function renderNoticeGroupInState(
	state: Readonly<ChannelStateSnapshot>,
	group: NoticeGroupRecord,
): string {
	const groupNotices = [...state.notices.values()]
		.filter((n) => n.groupId === group.groupId)
		.sort((a, b) => a.receivedAt - b.receivedAt || a.seq - b.seq);

	let rows = group.held ? groupNotices : groupNotices.slice(-1);
	// invariant(AD-32): quiet-end single summary preserves receipt order while keeping only the latest recurring status per status_update key
	if (group.held && groupNotices.some((r) => r.foldKey?.startsWith("status_update/"))) {
		const latestStatus = new Map<string, NoticeRecord>();
		for (const row of groupNotices) {
			if (row.foldKey?.startsWith("status_update/")) {
				latestStatus.set(row.foldKey, row);
			}
		}
		const emitted = new Set<string>();
		const deduped: NoticeRecord[] = [];
		for (const row of groupNotices) {
			if (row.foldKey?.startsWith("status_update/")) {
				if (emitted.has(row.foldKey)) continue;
				emitted.add(row.foldKey);
				const latest = latestStatus.get(row.foldKey);
				if (latest) deduped.push(latest);
			} else {
				deduped.push(row);
			}
		}
		rows = deduped;
	}

	const first = rows[0] ?? state.notices.get(group.groupId);
	if (!first) return "";

	const formatBody = (row: NoticeRecord) =>
		row.link ? `${row.markdown}\n${row.link}` : row.markdown;

	if (group.held) {
		if (rows.length === 1) return formatBody(first);
		return `${rows.length} notices\n\n${rows.map(formatBody).join("\n\n")}`;
	}
	if (group.wanted === 1) return formatBody(first);
	if (group.foldKey?.startsWith("status_update/")) return formatBody(first);
	return `${formatBody(first)}\n\n×${group.wanted}`;
}

export interface ChannelNotificationsService {
	readonly projectPreferences: (
		input: NoticePreferencesInput,
	) => Effect.Effect<
		{ readonly applied: boolean; readonly rescheduledGroups: readonly string[] },
		ChannelError
	>;
	readonly currentPreferences: () => Effect.Effect<NotifyPrefsRecord, ChannelError>;
	readonly recordNotice: <E = never, R = never>(
		input: AgentNoticeInput,
		options?: {
			readonly decide?: DecideEffect<E, R>;
			readonly ownerPreferences?: readonly string[];
		},
	) => Effect.Effect<
		{
			readonly noticeId: string;
			readonly disposition: NoticeRecord["disposition"];
			readonly effectiveUrgency: NoticeRecord["effectiveUrgency"];
			readonly groupId: string | null;
			readonly dueAt: number | null;
		},
		ChannelError | E,
		R
	>;
	readonly drainGroup: <E = never, R = never>(
		groupId: string,
		send: NoticeDispatcher<E, R>,
	) => Effect.Effect<
		{
			readonly delivered: boolean;
			readonly choice?: NoticeChoiceRecord;
			readonly markdown?: string;
			readonly platformIds?: readonly string[];
			readonly rescheduledAt?: number;
		},
		ChannelError | E,
		R
	>;
	readonly dispatchMorningBriefing: <E = never, R = never>(
		input: MorningBriefingInput,
		send: NoticeDispatcher<E, R>,
	) => Effect.Effect<MorningBriefingDispatchResult, ChannelError | E, R>;
}

export function makeChannelNotifications(
	storage: ChannelStorageService,
): ChannelNotificationsService {
	const currentPreferences: ChannelNotificationsService["currentPreferences"] = () =>
		storage.read((state) => Effect.succeed(state.notifyPrefs));

	const projectPreferences: ChannelNotificationsService["projectPreferences"] = (input) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			try {
				Intl.DateTimeFormat("en", { timeZone: input.prefs.timezone }).resolvedOptions();
			} catch {
				return yield* Effect.fail(
					new ChannelError({
						code: "invalid_argument",
						message: `Invalid timezone: ${input.prefs.timezone}`,
					}),
				);
			}

			const quiet = input.prefs.quietHours
				? dailyHours(now, input.prefs.timezone, input.prefs.quietHours)
				: null;
			const encodedNew = canonicalJson(input.prefs);

			return yield* storage.transact((state) =>
				Effect.gen(function* () {
					const before = state.notifyPrefs;
					if (input.rev <= before.rev) {
						const encodedBefore = canonicalJson({
							timezone: before.timezone,
							quietHours: before.quietHours,
							order: before.order,
							...(before.importantPerHour !== undefined
								? { importantPerHour: before.importantPerHour }
								: {}),
							...(before.urgentPerDay !== undefined ? { urgentPerDay: before.urgentPerDay } : {}),
						});
						if (input.rev === before.rev && encodedBefore !== encodedNew) {
							return yield* Effect.fail(
								new ChannelError({
									code: "idempotency_conflict",
									message: "Conflicting notification preference revision",
								}),
							);
						}
						return { applied: false, rescheduledGroups: [] as readonly string[] };
					}

					state.notifyPrefs = {
						rev: input.rev,
						timezone: input.prefs.timezone,
						quietHours: input.prefs.quietHours,
						order: [...input.prefs.order],
						...(input.prefs.importantPerHour !== undefined
							? { importantPerHour: input.prefs.importantPerHour }
							: {}),
						...(input.prefs.urgentPerDay !== undefined
							? { urgentPerDay: input.prefs.urgentPerDay }
							: {}),
					};

					const due = quiet?.inside ? quiet.nextChangeAt : now;
					const rescheduledGroups: string[] = [];
					for (const [gid, group] of state.noticeGroups) {
						if (group.held && group.sent === 0 && group.firstBody === null) {
							state.noticeGroups.set(gid, {
								...group,
								dueAt: due,
								foldUntil: due,
							});
							rescheduledGroups.push(gid);
						}
					}
					return { applied: true, rescheduledGroups };
				}),
			);
		});

	const recordNotice: ChannelNotificationsService["recordNotice"] = (input, options) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const digest = hexEncode(sha256(canonicalBytes(input)));

			const existing = yield* storage.read((state) =>
				Effect.succeed(state.notices.get(input.noticeId)),
			);
			if (existing) {
				if (existing.payloadDigest !== digest) {
					return yield* Effect.fail(
						new ChannelError({
							code: "idempotency_conflict",
							message: `Notice ID ${input.noticeId} reused with different content`,
						}),
					);
				}
				const group = existing.groupId
					? yield* storage.read((state) =>
							Effect.succeed(state.noticeGroups.get(existing.groupId ?? "")),
						)
					: undefined;
				return {
					noticeId: existing.noticeId,
					disposition: existing.disposition,
					effectiveUrgency: existing.effectiveUrgency,
					groupId: existing.groupId,
					dueAt: group?.dueAt ?? null,
				};
			}

			let noticeUrgency = input.urgency;
			let allowQuietInterrupt = false;
			const explicitNonDefault = input.urgency === "urgent" || input.urgency === "important";

			if (options?.decide) {
				const snapshotPrefs = yield* currentPreferences();
				const quietNow = snapshotPrefs.quietHours
					? dailyHours(now, snapshotPrefs.timezone, snapshotPrefs.quietHours).inside
					: false;
				const derivedPrefs = [
					...(options.ownerPreferences ?? []),
					...(snapshotPrefs.quietHours
						? [
								`Quiet hours: ${snapshotPrefs.quietHours.start}-${snapshotPrefs.quietHours.end} (${snapshotPrefs.timezone})`,
							]
						: []),
					...(snapshotPrefs.importantPerHour !== undefined
						? [`Important limit: ${snapshotPrefs.importantPerHour}/hour`]
						: []),
					...(snapshotPrefs.urgentPerDay !== undefined
						? [`Urgent limit: ${snapshotPrefs.urgentPerDay}/day`]
						: []),
				];
				const firstLine = input.markdown
					.split("\n")
					.map((line) => line.replace(/^#+\s*/u, "").trim())
					.find((line) => line.length > 0);
				const title = (firstLine ?? input.foldKey ?? "notification").slice(0, 140);
				const calibrated = yield* calibrateNotificationTier(
					options.decide,
					{
						title,
						body: input.markdown,
						source: input.fromThreadId,
					},
					derivedPrefs,
					quietNow,
				);
				if (!calibrated.refused && !explicitNonDefault) {
					noticeUrgency =
						calibrated.tier === "silent" || calibrated.tier === "routine"
							? "routine"
							: calibrated.tier;
				}
				allowQuietInterrupt =
					calibrated.interruptQuietHours ||
					(explicitNonDefault && noticeUrgency === "urgent" && !quietNow);
			}

			return yield* storage.transact((state) =>
				Effect.gen(function* () {
					const race = state.notices.get(input.noticeId);
					if (race) {
						if (race.payloadDigest !== digest) {
							return yield* Effect.fail(
								new ChannelError({
									code: "idempotency_conflict",
									message: `Notice ID ${input.noticeId} reused with different content`,
								}),
							);
						}
						const g = race.groupId ? state.noticeGroups.get(race.groupId) : undefined;
						return {
							noticeId: race.noticeId,
							disposition: race.disposition,
							effectiveUrgency: race.effectiveUrgency,
							groupId: race.groupId,
							dueAt: g?.dueAt ?? null,
						};
					}

					const prefs = state.notifyPrefs;
					const isStatusUpdate = input.foldKey?.startsWith("status_update/") === true;
					const existingStatusGroup = isStatusUpdate
						? [...state.noticeGroups.values()]
								.filter((g) => g.foldKey === input.foldKey)
								.sort((a, b) => b.createdAt - a.createdAt)[0]
						: undefined;

					let effective: "routine" | "important" | "urgent" = noticeUrgency;
					if (
						effective === "important" &&
						prefs.importantPerHour !== undefined &&
						!existingStatusGroup
					) {
						let counted = 0;
						for (const n of state.notices.values()) {
							if (
								n.effectiveUrgency === "important" &&
								n.limitCounted &&
								n.receivedAt > now - NOTICE_IMPORTANT_HOUR_MS
							) {
								counted += 1;
							}
						}
						if (counted >= prefs.importantPerHour) {
							effective = "routine";
						}
					}

					if (effective === "urgent" && prefs.urgentPerDay !== undefined) {
						// invariant(AD-32): urgent daily budget uses next-local-midnight bucket in owner's IANA timezone
						const bucketKey = `urgent/${nextLocalMidnight(now, prefs.timezone)}`;
						const used = state.notifySpend.get(bucketKey) ?? 0;
						if (used >= prefs.urgentPerDay) {
							effective = "important";
						}
					}

					if (effective === "urgent" && prefs.urgentPerDay !== undefined) {
						const bucketKey = `urgent/${nextLocalMidnight(now, prefs.timezone)}`;
						state.notifySpend.set(bucketKey, (state.notifySpend.get(bucketKey) ?? 0) + 1);
					}

					const quiet =
						effective === "important" && prefs.quietHours && !allowQuietInterrupt
							? dailyHours(now, prefs.timezone, prefs.quietHours)
							: null;
					const held = quiet?.inside === true;
					const due = held ? quiet.nextChangeAt : now;
					const fold = held ? "quiet-hours" : (input.foldKey ?? null);

					let groupId: string | null = null;
					let disposition: NoticeRecord["disposition"] = "logged";

					if (effective !== "routine") {
						let found: NoticeGroupRecord | undefined;
						if (fold) {
							if (isStatusUpdate && !held) {
								found = [...state.noticeGroups.values()]
									.filter((g) => g.foldKey === fold && !g.held)
									.sort((a, b) => b.createdAt - a.createdAt)[0];
							} else {
								found = [...state.noticeGroups.values()]
									.filter((g) => g.foldKey === fold && g.held === held && g.foldUntil > now)
									.sort((a, b) => b.createdAt - a.createdAt)[0];
							}
						}
						groupId = found?.groupId ?? input.noticeId;
						disposition = held ? "held" : found ? "folded" : "logged";

						if (found) {
							state.noticeGroups.set(groupId, {
								...found,
								wanted: found.wanted + 1,
								dueAt: found.dueAt ?? due,
								firstBody:
									found.sent === 0 && found.foldKey?.startsWith("status_update/")
										? null
										: found.firstBody,
							});
						} else {
							state.noticeGroups.set(groupId, {
								groupId,
								foldKey: fold,
								foldUntil: held ? due : now + NOTICE_FOLD_WINDOW_MS,
								held,
								dueAt: due,
								wanted: 1,
								sent: 0,
								choices: ownerDestinationsInState(state, prefs),
								choiceIndex: 0,
								firstBody: null,
								firstCount: null,
								outboundId: null,
								platformIds: [],
								attempt: 0,
								createdAt: now,
							});
						}
					}

					if (effective !== noticeUrgency) {
						disposition = "demoted";
					}

					state.noticeSeq += 1;
					state.notices.set(input.noticeId, {
						noticeId: input.noticeId,
						seq: state.noticeSeq,
						at: input.at,
						urgency: noticeUrgency,
						effectiveUrgency: effective,
						markdown: input.markdown,
						foldKey: input.foldKey ?? null,
						link: input.link ?? null,
						fromThreadId: input.fromThreadId,
						disposition,
						groupId,
						bindingId: null,
						receivedAt: now,
						payloadDigest: digest,
						limitCounted:
							effective === "important" &&
							prefs.importantPerHour !== undefined &&
							!existingStatusGroup,
					});

					return {
						noticeId: input.noticeId,
						disposition,
						effectiveUrgency: effective,
						groupId,
						dueAt: effective === "routine" ? null : due,
					};
				}),
			);
		});

	const drainGroup: ChannelNotificationsService["drainGroup"] = (groupId, send) =>
		Effect.gen(function* () {
			for (;;) {
				const now = yield* Clock.currentTimeMillis;
				const call = yield* storage.transact((state) =>
					Effect.sync(() => {
						const row = state.noticeGroups.get(groupId);
						if (!row || row.dueAt === null || row.dueAt > now || row.wanted <= row.sent) {
							return null;
						}
						let choices = row.choices;
						if (row.held && row.firstBody === null) {
							choices = ownerDestinationsInState(state, state.notifyPrefs);
						}
						const choice = choices[row.choiceIndex];
						if (!choice) {
							state.noticeGroups.set(groupId, { ...row, dueAt: null });
							return null;
						}
						// invariant(AD-32): revalidate linked owner binding before dispatching a frozen choice
						if ("bindingId" in choice) {
							const binding = state.bindings.get(choice.bindingId);
							const ownerIdent = state.identities.get(
								identityKey(choice.bindingId, choice.recipient),
							);
							if (binding?.status !== "active" || ownerIdent?.principalKind !== "owner") {
								state.noticeGroups.set(groupId, {
									...row,
									choices,
									choiceIndex: row.choiceIndex + 1,
									outboundId: null,
									platformIds: [],
									firstBody: null,
									firstCount: null,
									sent: 0,
									attempt: 0,
								});
								return { kind: "advance" as const };
							}
						}

						// invariant(AD-32): freeze chosen destination, body, count, and outboundId before provider send
						const body =
							row.sent === 0 && row.firstBody !== null
								? row.firstBody
								: renderNoticeGroupInState(state, row);
						const count = row.sent === 0 && row.firstCount !== null ? row.firstCount : row.wanted;
						const outboundId = row.outboundId ?? `out_${encodeUlidAt(now)}`;
						state.noticeGroups.set(groupId, {
							...row,
							choices,
							firstBody: row.firstBody ?? body,
							firstCount: row.firstCount ?? count,
							outboundId,
						});
						const isUrgent = [...state.notices.values()].some(
							(n) => n.groupId === groupId && n.effectiveUrgency === "urgent",
						);
						return {
							kind: "dispatch" as const,
							request: {
								groupId,
								urgency: isUrgent ? ("urgent" as const) : ("important" as const),
								outboundId,
								choice,
								markdown: body,
								count,
								platformIds: row.platformIds,
							} satisfies NoticeDispatchRequest,
						};
					}),
				);

				if (!call) {
					return { delivered: false };
				}
				if (call.kind === "advance") {
					continue;
				}

				const result = yield* send(call.request);
				const afterNow = yield* Clock.currentTimeMillis;

				const nextAction = yield* storage.transact((state) =>
					Effect.sync(() => {
						const row = state.noticeGroups.get(groupId);
						if (
							!row ||
							row.outboundId !== call.request.outboundId ||
							row.sent >= call.request.count
						) {
							return { done: true as const, delivered: false };
						}
						if (result.kind === "sent") {
							const hasMore = row.wanted > call.request.count;
							state.noticeGroups.set(groupId, {
								...row,
								sent: call.request.count,
								platformIds: [...result.platformIds],
								attempt: 0,
								dueAt: hasMore ? afterNow : null,
							});
							for (const [nid, n] of state.notices) {
								if (n.groupId !== groupId) continue;
								state.notices.set(nid, {
									...n,
									bindingId:
										"bindingId" in call.request.choice ? call.request.choice.bindingId : null,
									disposition: n.disposition === "logged" ? "sent" : n.disposition,
								});
							}
							if (hasMore) {
								return { done: false as const };
							}
							return {
								done: true as const,
								delivered: true,
								choice: call.request.choice,
								markdown: call.request.markdown,
								platformIds: result.platformIds,
							};
						}
						if (result.kind === "unavailable") {
							state.noticeGroups.set(groupId, {
								...row,
								choiceIndex: row.choiceIndex + 1,
								outboundId: null,
								platformIds: [],
								firstBody: null,
								firstCount: null,
								sent: 0,
								attempt: 0,
							});
							return { done: false as const };
						}
						const delay =
							result.at !== undefined
								? Math.max(1, result.at - afterNow)
								: (computeRetryDelayMs(NOTICE_RETRY_POLICY, { attempt: row.attempt + 1 }) ??
									600_000);
						const at = afterNow + delay;
						state.noticeGroups.set(groupId, {
							...row,
							dueAt: at,
							attempt: row.attempt + 1,
						});
						return { done: true as const, delivered: false, rescheduledAt: at };
					}),
				);

				if (nextAction.done) {
					return {
						delivered: nextAction.delivered,
						...(nextAction.choice ? { choice: nextAction.choice } : {}),
						...(nextAction.markdown !== undefined ? { markdown: nextAction.markdown } : {}),
						...(nextAction.platformIds ? { platformIds: nextAction.platformIds } : {}),
						...(nextAction.rescheduledAt !== undefined
							? { rescheduledAt: nextAction.rescheduledAt }
							: {}),
					};
				}
			}
		});

	const dispatchMorningBriefing: ChannelNotificationsService["dispatchMorningBriefing"] = (
		input,
		send,
	) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const existing = yield* storage.read((state) =>
				Effect.succeed(state.briefingOccurrences.get(input.occurrenceKey)),
			);
			if (existing) {
				const group = yield* storage.read((state) =>
					Effect.succeed(state.noticeGroups.get(`briefing:${input.occurrenceKey}`)),
				);
				return {
					occurrenceKey: input.occurrenceKey,
					outboundId: existing.outboundId,
					replayed: true,
					deliveredTo: group?.choices[group.choiceIndex] ?? null,
					platformIds: group?.platformIds ?? [],
				};
			}

			const outboundId = `out_${encodeUlidAt(now)}`;
			const groupId = `briefing:${input.occurrenceKey}`;
			const choices = yield* storage.read((state) => {
				const prefs = state.notifyPrefs;
				const defaultChoices = ownerDestinationsInState(state, prefs);
				if (input.chosenBindingId) {
					const owners = pairedOwnersInState(state);
					const chosen = owners.find((o) => o.bindingId === input.chosenBindingId);
					if (chosen) {
						return Effect.succeed<readonly NoticeChoiceRecord[]>([
							chosen,
							...defaultChoices.filter(
								(c) => !("bindingId" in c && c.bindingId === chosen.bindingId),
							),
						]);
					}
				}
				return Effect.succeed(defaultChoices);
			});

			yield* storage.transact((state) =>
				Effect.sync(() => {
					if (!state.noticeGroups.has(groupId)) {
						state.noticeGroups.set(groupId, {
							groupId,
							foldKey: null,
							foldUntil: now,
							held: false,
							dueAt: now,
							wanted: 1,
							sent: 0,
							choices,
							choiceIndex: 0,
							firstBody: input.markdown,
							firstCount: 1,
							outboundId,
							platformIds: [],
							attempt: 0,
							createdAt: now,
						});
						state.noticeSeq += 1;
						state.notices.set(groupId, {
							noticeId: groupId,
							seq: state.noticeSeq,
							at: now,
							urgency: input.urgency ?? "important",
							effectiveUrgency: input.urgency ?? "important",
							markdown: input.markdown,
							foldKey: null,
							link: null,
							fromThreadId: input.fromThreadId,
							disposition: "logged",
							groupId,
							bindingId: null,
							receivedAt: now,
							payloadDigest: hexEncode(sha256(canonicalBytes(input))),
							limitCounted: false,
						});
					}
				}),
			);

			const drained = yield* drainGroup(groupId, send);
			if (drained.delivered) {
				yield* storage.transact((state) =>
					Effect.sync(() => {
						state.briefingOccurrences.set(input.occurrenceKey, {
							outboundId,
							dispatchedAt: now,
						});
					}),
				);
			}

			return {
				occurrenceKey: input.occurrenceKey,
				outboundId,
				replayed: false,
				deliveredTo: drained.choice ?? null,
				platformIds: drained.platformIds ?? [],
			};
		});

	return {
		projectPreferences,
		currentPreferences,
		recordNotice,
		drainGroup,
		dispatchMorningBriefing,
	};
}
