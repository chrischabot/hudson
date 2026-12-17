import { dailyHours } from "@hudson/events/wake-hours";
import { base64UrlEncode, randomBytes } from "@hudson/protocol/crypto";
import { hubLimits } from "@hudson/protocol/hub";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { type HubError, hubError } from "./errors.ts";
import {
	type DurableStoragePort,
	execRun,
	fromSqlBlob,
	queryAll,
	queryOne,
	runTx,
	toSqlBlob,
} from "./storage.ts";

type PushTransportKind = "webpush" | "apns" | "fcm";
export type PushUrgency = "urgent" | "normal" | "low";

export interface PushEndpointPolicy {
	readonly allowedWebPushHosts?: readonly string[];
	readonly allowedTestOrigins?: readonly string[];
}

interface PushSubscriptionRecord {
	readonly subId: string;
	readonly principalId: string;
	readonly transport: PushTransportKind;
	readonly endpoint: string;
	readonly keys: Readonly<Record<string, string>>;
	readonly disabled: boolean;
	readonly disabledReason?: string;
}

interface QuietHoursConfig {
	readonly start: string;
	readonly end: string;
	readonly timezone: string;
	readonly urgentGraceMs?: number;
}

interface PushPreferences {
	readonly timezone: string;
	readonly quietHours: { readonly start: string; readonly end: string } | null;
	readonly focus: { readonly threads: readonly string[]; readonly until: number } | null;
	readonly revision: number;
	readonly updatedAt: number;
}

interface PushAdmissionInput {
	readonly notificationId: string;
	readonly hostId?: string;
	readonly threadId?: string;
	readonly kind: "agent" | "system_attention";
	readonly urgency: PushUrgency;
	readonly collapseTag?: string;
	readonly title: string;
	readonly body: string;
	readonly sealed?: Uint8Array;
	readonly wraps?: Readonly<Record<string, string>>;
	readonly ttlSeconds?: number;
	readonly focusedThreads?: ReadonlySet<string>;
	readonly quietHours?: QuietHoursConfig;
	readonly plan?: "free" | "paid";
}

interface PushAdmissionDecision {
	readonly jobId: string;
	readonly notificationId: string;
	readonly disposition:
		| "deliver_inline"
		| "deferred_quiet"
		| "deferred_free"
		| "suppressed_focus"
		| "collapsed"
		| "duplicate";
	readonly badge: number;
	readonly foldCount: number;
	readonly deliverAfter: number;
}

export interface PushTransportPayload {
	readonly jobId: string;
	readonly notificationId: string;
	readonly transport: PushTransportKind;
	readonly endpoint: string;
	readonly keys: Readonly<Record<string, string>>;
	readonly title: string;
	readonly body: string;
	readonly badge: number;
	readonly urgency: PushUrgency;
	readonly collapseTag?: string;
	readonly threadId?: string;
	readonly ttlSeconds: number;
	readonly sealedBase64Url?: string;
	readonly wrap?: string;
}

interface PushReceiptRecord {
	readonly subId: string;
	readonly principalId: string;
	readonly transport: PushTransportKind;
	readonly status: "sending" | "sent" | "retrying" | "failed" | "disabled";
	readonly providerStatus: number | null;
	readonly attempt: number;
	readonly updatedAt: number;
}

interface PushNotificationStatus {
	readonly notificationId: string;
	readonly jobId: string;
	readonly state: string;
	readonly urgency: PushUrgency;
	readonly badge: number;
	readonly foldCount: number;
	readonly deliverAfter: number;
	readonly receipts: readonly PushReceiptRecord[];
}

export interface PushTransportPort {
	readonly send: (
		payload: PushTransportPayload,
	) => Effect.Effect<{ readonly status: number; readonly disabled?: boolean }, HubError>;
}

export interface PushServiceApi {
	readonly preferences: () => Effect.Effect<PushPreferences, HubError>;
	readonly setPreferences: (params: {
		readonly timezone: string;
		readonly quietHours: { readonly start: string; readonly end: string } | null;
		readonly focus: { readonly threads: readonly string[]; readonly until: number } | null;
	}) => Effect.Effect<PushPreferences, HubError>;
	readonly upsertSubscription: (params: {
		readonly subId: string;
		readonly principalId: string;
		readonly transport: PushTransportKind;
		readonly endpoint: string;
		readonly keys: Readonly<Record<string, string>>;
	}) => Effect.Effect<PushSubscriptionRecord, HubError>;
	readonly listActiveSubscriptions: () => Effect.Effect<
		readonly PushSubscriptionRecord[],
		HubError
	>;
	readonly listActiveSubscriptionsForPrincipal: (
		principalId: string,
	) => Effect.Effect<readonly PushSubscriptionRecord[], HubError>;
	readonly disableSubscriptionsForPrincipal: (
		principalId: string,
		reason: string,
	) => Effect.Effect<number, HubError>;
	readonly admitNotification: (
		input: PushAdmissionInput,
	) => Effect.Effect<PushAdmissionDecision, HubError>;
	readonly deliverDueJobs: (
		transport: PushTransportPort,
	) => Effect.Effect<
		{ readonly delivered: number; readonly failed: number; readonly disabledSubs: number },
		HubError
	>;
	readonly resolveNotification: (
		notificationId: string,
	) => Effect.Effect<{ readonly resolved: boolean }, HubError>;
	readonly notificationStatus: (
		notificationId: string,
	) => Effect.Effect<PushNotificationStatus | undefined, HubError>;
	readonly nextDeliveryDueAt: (nowMs: number) => number | undefined;
}

interface PushSubRow extends Record<string, unknown> {
	readonly sub_id: string;
	readonly principal_id: string;
	readonly transport: string;
	readonly endpoint: string;
	readonly keys_json: string;
	readonly disabled: number;
	readonly disabled_reason: string | null;
}

interface PushJobRow extends Record<string, unknown> {
	readonly job_id: string;
	readonly notification_id: string;
	readonly host_id: string | null;
	readonly thread_id: string | null;
	readonly kind: string;
	readonly urgency: string;
	readonly collapse_tag: string | null;
	readonly badge: number;
	readonly title: string;
	readonly body: string;
	readonly sealed_blob: unknown;
	readonly wraps_json: string | null;
	readonly state: string;
	readonly fold_count: number;
	readonly deliver_after: number;
	readonly expires_at: number;
}

interface ReceiptRow extends Record<string, unknown> {
	readonly sub_id: string;
	readonly status: string;
	readonly attempt: number;
}

interface ReceiptJoinRow extends Record<string, unknown> {
	readonly sub_id: string;
	readonly status: string;
	readonly provider_status: number | null;
	readonly attempt: number;
	readonly updated_at: number;
	readonly principal_id: string;
	readonly transport: string;
}

const PUSH_MAX_ATTEMPTS = 5;
const PUSH_RETRY_BASE_MS = 5_000;
const PUSH_RETRY_MAX_MS = 300_000;
const MAX_PUSH_SUB_ID_LENGTH = 256;
const MAX_PUSH_ENDPOINT_LENGTH = 2048;

export function isValidPushTransport(value: unknown): value is PushTransportKind {
	return value === "webpush" || value === "apns" || value === "fcm";
}

export function isValidPushKeys(value: unknown): value is Readonly<Record<string, string>> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	return Object.values(value).every((entry) => typeof entry === "string");
}

function isDisallowedWebPushHost(host: string): boolean {
	if (!host.includes(".")) return true;
	if (host.startsWith("[") || host.includes(":")) return true;
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal") ||
		host.endsWith(".arpa") ||
		host === "metadata" ||
		host === "metadata.google.internal" ||
		host === "instance-data"
	) {
		return true;
	}
	const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
	if (ipv4Match) {
		const a = Number(ipv4Match[1]);
		const b = Number(ipv4Match[2]);
		if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
		if (a === 100 && b >= 64 && b <= 127) return true;
		if (a === 169 && b === 254) return true;
		if (a === 172 && b >= 16 && b <= 31) return true;
		if (a === 192 && b === 168) return true;
		return true;
	}
	const labels = host.split(".");
	return labels.every((label) => /^(?:\d+|0x[0-9a-f]+)$/iu.test(label));
}

export function validateWebPushEndpoint(
	endpoint: string,
	policy?: PushEndpointPolicy,
): Effect.Effect<URL, HubError> {
	if (
		typeof endpoint !== "string" ||
		endpoint.length === 0 ||
		endpoint.length > MAX_PUSH_ENDPOINT_LENGTH ||
		// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control bytes in URLs
		/[\u0000-\u001f\u007f]/u.test(endpoint) ||
		!URL.canParse(endpoint)
	) {
		return Effect.fail(hubError("invalid_request", 400, "Invalid WebPush endpoint URL"));
	}
	const url = new URL(endpoint);
	if (
		url.protocol === "http:" &&
		url.username === "" &&
		url.password === "" &&
		(url.hostname === "127.0.0.1" || url.hostname === "localhost") &&
		policy?.allowedTestOrigins?.includes(url.origin)
	) {
		return Effect.succeed(url);
	}
	if (url.protocol !== "https:") {
		return Effect.fail(hubError("invalid_request", 400, "WebPush endpoint must use https:"));
	}
	if (url.username !== "" || url.password !== "") {
		return Effect.fail(
			hubError("invalid_request", 400, "WebPush endpoint must not include userinfo"),
		);
	}
	if (url.port !== "" && url.port !== "443") {
		return Effect.fail(
			hubError("invalid_request", 400, "WebPush endpoint must use default port 443"),
		);
	}
	const host = url.hostname.toLowerCase().replace(/\.+$/u, "");
	if (isDisallowedWebPushHost(host)) {
		return Effect.fail(hubError("invalid_request", 400, "WebPush endpoint host is not allowed"));
	}
	if (policy?.allowedWebPushHosts && policy.allowedWebPushHosts.length > 0) {
		const allowed = policy.allowedWebPushHosts.some((entry) => {
			const normalized = entry.toLowerCase().replace(/^\.+/u, "").replace(/\.+$/u, "");
			return normalized.length > 0 && (host === normalized || host.endsWith(`.${normalized}`));
		});
		if (!allowed) {
			return Effect.fail(hubError("invalid_request", 400, "WebPush endpoint host is not allowed"));
		}
	}
	return Effect.succeed(url);
}

function quietUntil(nowMs: number, quiet?: QuietHoursConfig): number | undefined {
	if (!quiet || quiet.start === quiet.end) return undefined;
	const hours = dailyHours(nowMs, quiet.timezone, { start: quiet.start, end: quiet.end });
	return hours.inside ? hours.nextChangeAt : undefined;
}

function rowToSub(row: PushSubRow): PushSubscriptionRecord {
	return {
		subId: row.sub_id,
		principalId: row.principal_id,
		transport: row.transport as PushTransportKind,
		endpoint: row.endpoint,
		keys: JSON.parse(row.keys_json) as Readonly<Record<string, string>>,
		disabled: row.disabled === 1,
		...(row.disabled_reason !== null ? { disabledReason: row.disabled_reason } : {}),
	};
}

type PushPreferencesRow = {
	readonly timezone: string;
	readonly quiet_start: string | null;
	readonly quiet_end: string | null;
	readonly focus_threads_json: string | null;
	readonly focus_until: number | null;
	readonly revision: number;
	readonly updated_at: number;
};

const readPreferences = (storage: DurableStoragePort): PushPreferences => {
	const row = queryOne<PushPreferencesRow>(
		storage.sql,
		"SELECT * FROM push_preferences WHERE id = 1",
	);
	if (!row) return { timezone: "UTC", quietHours: null, focus: null, revision: 0, updatedAt: 0 };
	return {
		timezone: row.timezone,
		quietHours:
			row.quiet_start !== null && row.quiet_end !== null
				? { start: row.quiet_start, end: row.quiet_end }
				: null,
		focus:
			row.focus_threads_json !== null && row.focus_until !== null
				? {
						threads: JSON.parse(row.focus_threads_json) as readonly string[],
						until: row.focus_until,
					}
				: null,
		revision: row.revision,
		updatedAt: row.updated_at,
	};
};

export function makePushService(
	storage: DurableStoragePort,
	policy?: PushEndpointPolicy,
): PushServiceApi {
	return {
		preferences: () => Effect.sync(() => readPreferences(storage)),
		setPreferences: (params) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					const revision = readPreferences(storage).revision + 1;
					execRun(
						storage.sql,
						`INSERT OR REPLACE INTO push_preferences (
							id, timezone, quiet_start, quiet_end, focus_threads_json, focus_until, revision, updated_at
						) VALUES (1, ?, ?, ?, ?, ?, ?, ?)`,
						params.timezone,
						params.quietHours?.start ?? null,
						params.quietHours?.end ?? null,
						params.focus ? JSON.stringify(params.focus.threads) : null,
						params.focus?.until ?? null,
						revision,
						nowMs,
					);
					return readPreferences(storage);
				});
			}),
		upsertSubscription(params) {
			return Effect.gen(function* () {
				if (
					typeof params.subId !== "string" ||
					params.subId.length === 0 ||
					params.subId.length > MAX_PUSH_SUB_ID_LENGTH
				) {
					return yield* Effect.fail(
						hubError("invalid_request", 400, "Invalid push subscription subId"),
					);
				}
				if (!isValidPushTransport(params.transport)) {
					return yield* Effect.fail(hubError("invalid_request", 400, "Invalid push transport"));
				}
				if (
					typeof params.endpoint !== "string" ||
					params.endpoint.length === 0 ||
					params.endpoint.length > MAX_PUSH_ENDPOINT_LENGTH
				) {
					return yield* Effect.fail(hubError("invalid_request", 400, "Invalid push endpoint"));
				}
				if (!isValidPushKeys(params.keys)) {
					return yield* Effect.fail(
						hubError("invalid_request", 400, "Invalid push subscription keys"),
					);
				}
				if (params.transport === "webpush") {
					yield* validateWebPushEndpoint(params.endpoint, policy);
				}
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					const existing = queryOne<{ readonly principal_id: string; readonly created_at: number }>(
						storage.sql,
						`SELECT principal_id, created_at FROM push_subscriptions WHERE sub_id = ?`,
						params.subId,
					);
					if (existing && existing.principal_id !== params.principalId) {
						throw hubError("forbidden", 403, "Subscription belongs to another principal");
					}
					const createdAt = existing?.created_at ?? nowMs;
					execRun(
						storage.sql,
						`INSERT OR REPLACE INTO push_subscriptions (
							sub_id, principal_id, transport, endpoint, keys_json, disabled, disabled_reason, created_at, updated_at
						) VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
						params.subId,
						params.principalId,
						params.transport,
						params.endpoint,
						JSON.stringify(params.keys),
						createdAt,
						nowMs,
					);
					return {
						subId: params.subId,
						principalId: params.principalId,
						transport: params.transport,
						endpoint: params.endpoint,
						keys: params.keys,
						disabled: false,
					};
				});
			});
		},

		listActiveSubscriptions() {
			return runTx(storage, () => {
				const rows = queryAll<PushSubRow>(
					storage.sql,
					`SELECT * FROM push_subscriptions WHERE disabled = 0 ORDER BY created_at ASC`,
				);
				return rows.map(rowToSub);
			});
		},

		listActiveSubscriptionsForPrincipal(principalId) {
			return runTx(storage, () => {
				const rows = queryAll<PushSubRow>(
					storage.sql,
					`SELECT * FROM push_subscriptions WHERE principal_id = ? AND disabled = 0 ORDER BY created_at ASC`,
					principalId,
				);
				return rows.map(rowToSub);
			});
		},

		disableSubscriptionsForPrincipal(principalId, reason) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () =>
					execRun(
						storage.sql,
						`UPDATE push_subscriptions
						 SET disabled = 1, disabled_reason = ?, updated_at = ?
						 WHERE principal_id = ? AND disabled = 0`,
						reason,
						nowMs,
						principalId,
					),
				);
			});
		},

		admitNotification(input) {
			return Effect.gen(function* () {
				if (input.sealed && input.sealed.byteLength > hubLimits.maxPushBody) {
					return yield* Effect.fail(
						hubError(
							"payload_too_large",
							413,
							`Sealed push body exceeds ${hubLimits.maxPushBody} bytes`,
						),
					);
				}
				if (input.kind === "agent" && !input.sealed) {
					return yield* Effect.fail(
						hubError("invalid_request", 400, "Host agent push requires sealed bytes"),
					);
				}
				const nowMs = yield* Clock.currentTimeMillis;
				const ttlSeconds = Math.max(60, Math.min(input.ttlSeconds ?? 86_400, 7 * 86_400));
				const expiresAt = nowMs + ttlSeconds * 1000;
				const title = input.title.slice(0, hubLimits.maxPushCharacters);
				const body = input.body.slice(0, hubLimits.maxPushCharacters);
				const wrapsJson = input.wraps !== undefined ? JSON.stringify(input.wraps) : null;

				return yield* runTx(storage, () => {
					const duplicate = queryOne<PushJobRow>(
						storage.sql,
						`SELECT * FROM push_jobs WHERE notification_id = ?`,
						input.notificationId,
					);
					if (duplicate) {
						return {
							jobId: duplicate.job_id,
							notificationId: duplicate.notification_id,
							disposition: "duplicate" as const,
							badge: duplicate.badge,
							foldCount: duplicate.fold_count,
							deliverAfter: duplicate.deliver_after,
						};
					}

					const unreadRow = queryOne<{ count: number }>(
						storage.sql,
						`SELECT COUNT(*) AS count FROM push_jobs WHERE state NOT IN ('resolved', 'suppressed')`,
					);
					const badge = (unreadRow?.count ?? 0) + 1;

					if (
						input.threadId !== undefined &&
						input.focusedThreads?.has(input.threadId) &&
						input.urgency !== "urgent"
					) {
						const jobId = `pj_${base64UrlEncode(randomBytes(12))}`;
						execRun(
							storage.sql,
							`INSERT INTO push_jobs (
								job_id, notification_id, host_id, thread_id, kind, urgency, collapse_tag,
								badge, title, body, sealed_blob, wraps_json, state, fold_count, deliver_after, expires_at, created_at, updated_at
							) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'suppressed', 1, ?, ?, ?, ?)`,
							jobId,
							input.notificationId,
							input.hostId ?? null,
							input.threadId,
							input.kind,
							input.urgency,
							input.collapseTag ?? null,
							badge - 1,
							title,
							body,
							input.sealed ? toSqlBlob(input.sealed) : null,
							wrapsJson,
							nowMs,
							expiresAt,
							nowMs,
							nowMs,
						);
						return {
							jobId,
							notificationId: input.notificationId,
							disposition: "suppressed_focus" as const,
							badge: badge - 1,
							foldCount: 1,
							deliverAfter: nowMs,
						};
					}

					if (input.collapseTag !== undefined) {
						const existingCollapse = queryOne<PushJobRow>(
							storage.sql,
							`SELECT * FROM push_jobs
							 WHERE collapse_tag = ? AND state IN ('pending', 'quiet_queued')
							 ORDER BY created_at DESC LIMIT 1`,
							input.collapseTag,
						);
						if (existingCollapse) {
							const nextFold = existingCollapse.fold_count + 1;
							const nextUrgency =
								existingCollapse.urgency === "urgent" || input.urgency === "urgent"
									? "urgent"
									: input.urgency;
							const deliverAfter =
								nextUrgency === "urgent" ? nowMs : existingCollapse.deliver_after;
							const nextState = nextUrgency === "urgent" ? "pending" : existingCollapse.state;
							execRun(
								storage.sql,
								`UPDATE push_jobs
								 SET fold_count = ?, urgency = ?, title = ?, body = ?,
								     sealed_blob = COALESCE(?, sealed_blob), wraps_json = COALESCE(?, wraps_json),
								     badge = ?, state = ?,
								     deliver_after = ?, updated_at = ?
								 WHERE job_id = ?`,
								nextFold,
								nextUrgency,
								title,
								`${body} (${nextFold} updates)`,
								input.sealed ? toSqlBlob(input.sealed) : null,
								wrapsJson,
								badge,
								nextState,
								deliverAfter,
								nowMs,
								existingCollapse.job_id,
							);
							return {
								jobId: existingCollapse.job_id,
								notificationId: existingCollapse.notification_id,
								disposition: "collapsed" as const,
								badge,
								foldCount: nextFold,
								deliverAfter,
							};
						}
					}

					const quietEnd = quietUntil(nowMs, input.quietHours);
					let state = "pending";
					let deliverAfter = nowMs;
					let disposition: PushAdmissionDecision["disposition"] = "deliver_inline";

					if (quietEnd !== undefined && input.urgency !== "urgent") {
						state = "quiet_queued";
						deliverAfter = quietEnd;
						disposition = "deferred_quiet";
					} else if (quietEnd !== undefined && input.quietHours?.urgentGraceMs) {
						deliverAfter = nowMs + input.quietHours.urgentGraceMs;
						disposition = "deliver_inline";
					} else if (input.plan === "free" && input.urgency !== "urgent") {
						deliverAfter = nowMs + 5_000;
						disposition = "deferred_free";
					}

					const jobId = `pj_${base64UrlEncode(randomBytes(12))}`;
					execRun(
						storage.sql,
						`INSERT INTO push_jobs (
							job_id, notification_id, host_id, thread_id, kind, urgency, collapse_tag,
							badge, title, body, sealed_blob, wraps_json, state, fold_count, deliver_after, expires_at, created_at, updated_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
						jobId,
						input.notificationId,
						input.hostId ?? null,
						input.threadId ?? null,
						input.kind,
						input.urgency,
						input.collapseTag ?? null,
						badge,
						title,
						body,
						input.sealed ? toSqlBlob(input.sealed) : null,
						wrapsJson,
						state,
						deliverAfter,
						expiresAt,
						nowMs,
						nowMs,
					);
					return {
						jobId,
						notificationId: input.notificationId,
						disposition,
						badge,
						foldCount: 1,
						deliverAfter,
					};
				});
			});
		},

		deliverDueJobs(transport) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const { jobs, subs } = yield* runTx(storage, () => {
					execRun(
						storage.sql,
						`UPDATE push_jobs SET state = 'expired', updated_at = ?
						 WHERE state IN ('pending', 'quiet_queued') AND expires_at <= ?`,
						nowMs,
						nowMs,
					);
					const dueJobs = queryAll<PushJobRow>(
						storage.sql,
						`SELECT * FROM push_jobs
						 WHERE state IN ('pending', 'quiet_queued') AND deliver_after <= ? AND expires_at > ?
						 ORDER BY deliver_after ASC
						 LIMIT 64`,
						nowMs,
						nowMs,
					);
					const activeSubs = queryAll<PushSubRow>(
						storage.sql,
						`SELECT * FROM push_subscriptions WHERE disabled = 0 ORDER BY created_at ASC`,
					);
					return { jobs: dueJobs, subs: activeSubs.map(rowToSub) };
				});

				let delivered = 0;
				let failed = 0;
				let disabledSubs = 0;

				for (const job of jobs) {
					const sealedBase64Url =
						job.sealed_blob !== null ? base64UrlEncode(fromSqlBlob(job.sealed_blob)) : undefined;
					const wraps =
						job.wraps_json !== null
							? (JSON.parse(job.wraps_json) as Readonly<Record<string, string>>)
							: undefined;
					const ttlSeconds = Math.max(1, Math.floor((job.expires_at - nowMs) / 1000));
					const targets = yield* runTx(storage, () => {
						const prior = new Map(
							queryAll<ReceiptRow>(
								storage.sql,
								`SELECT sub_id, status, attempt FROM push_receipts WHERE job_id = ?`,
								job.job_id,
							).map((row) => [row.sub_id, row]),
						);
						const pending = subs
							.filter((sub) => {
								const status = prior.get(sub.subId)?.status;
								return status !== "sent" && status !== "disabled" && status !== "failed";
							})
							.map((sub) => ({ sub, attempt: (prior.get(sub.subId)?.attempt ?? 0) + 1 }));
						for (const target of pending) {
							execRun(
								storage.sql,
								`INSERT OR REPLACE INTO push_receipts
									(job_id, sub_id, status, provider_status, attempt, updated_at)
								 VALUES (?, ?, 'sending', NULL, ?, ?)`,
								job.job_id,
								target.sub.subId,
								target.attempt,
								nowMs,
							);
						}
						return pending;
					});

					let retryAttempt = 0;
					for (const { sub, attempt } of targets) {
						const wrap = sealedBase64Url !== undefined ? wraps?.[sub.principalId] : undefined;
						const payload: PushTransportPayload = {
							jobId: job.job_id,
							notificationId: job.notification_id,
							transport: sub.transport,
							endpoint: sub.endpoint,
							keys: sub.keys,
							title: job.title,
							body: job.body,
							badge: job.badge,
							urgency: job.urgency as PushUrgency,
							...(job.collapse_tag !== null ? { collapseTag: job.collapse_tag } : {}),
							...(job.thread_id !== null ? { threadId: job.thread_id } : {}),
							ttlSeconds,
							...(sealedBase64Url !== undefined && (wraps === undefined || wrap !== undefined)
								? { sealedBase64Url }
								: {}),
							...(wrap !== undefined ? { wrap } : {}),
						};

						const outcome = yield* transport.send(payload).pipe(Effect.result);
						const status = outcome._tag === "Success" ? outcome.success.status : 503;
						const sent = outcome._tag === "Success" && status >= 200 && status < 300;
						const shouldDisable =
							!sent &&
							((outcome._tag === "Success" && outcome.success.disabled === true) ||
								status === 404 ||
								status === 410);
						const retryable =
							!sent &&
							!shouldDisable &&
							(status === 429 || status >= 500) &&
							attempt < PUSH_MAX_ATTEMPTS;
						const receiptStatus = sent
							? "sent"
							: shouldDisable
								? "disabled"
								: retryable
									? "retrying"
									: "failed";
						if (sent) delivered++;
						else failed++;
						if (shouldDisable) disabledSubs++;
						if (retryable) retryAttempt = Math.max(retryAttempt, attempt);
						yield* runTx(storage, () => {
							execRun(
								storage.sql,
								`INSERT OR REPLACE INTO push_receipts
									(job_id, sub_id, status, provider_status, attempt, updated_at)
								 VALUES (?, ?, ?, ?, ?, ?)`,
								job.job_id,
								sub.subId,
								receiptStatus,
								status,
								attempt,
								nowMs,
							);
							if (shouldDisable) {
								execRun(
									storage.sql,
									`UPDATE push_subscriptions
									 SET disabled = 1, disabled_reason = ?, updated_at = ?
									 WHERE sub_id = ?`,
									`provider_http_${status}`,
									nowMs,
									sub.subId,
								);
							}
						});
					}

					yield* runTx(storage, () => {
						if (retryAttempt > 0) {
							execRun(
								storage.sql,
								`UPDATE push_jobs SET state = 'pending', deliver_after = ?, updated_at = ?
								 WHERE job_id = ? AND state IN ('pending', 'quiet_queued')`,
								nowMs + Math.min(PUSH_RETRY_BASE_MS * 2 ** (retryAttempt - 1), PUSH_RETRY_MAX_MS),
								nowMs,
								job.job_id,
							);
							return;
						}
						const sentRow = queryOne<{ count: number }>(
							storage.sql,
							`SELECT COUNT(*) AS count FROM push_receipts WHERE job_id = ? AND status = 'sent'`,
							job.job_id,
						);
						execRun(
							storage.sql,
							`UPDATE push_jobs SET state = ?, updated_at = ?
							 WHERE job_id = ? AND state IN ('pending', 'quiet_queued')`,
							(sentRow?.count ?? 0) > 0 || subs.length === 0 ? "delivered" : "failed",
							nowMs,
							job.job_id,
						);
					});
				}

				return { delivered, failed, disabledSubs };
			});
		},

		notificationStatus(notificationId) {
			return runTx(storage, () => {
				const job = queryOne<PushJobRow>(
					storage.sql,
					`SELECT * FROM push_jobs WHERE notification_id = ?`,
					notificationId,
				);
				if (!job) return undefined;
				const receipts = queryAll<ReceiptJoinRow>(
					storage.sql,
					`SELECT r.sub_id, r.status, r.provider_status, r.attempt, r.updated_at,
					        s.principal_id, s.transport
					 FROM push_receipts r JOIN push_subscriptions s ON s.sub_id = r.sub_id
					 WHERE r.job_id = ?
					 ORDER BY s.created_at ASC`,
					job.job_id,
				);
				return {
					notificationId: job.notification_id,
					jobId: job.job_id,
					state: job.state,
					urgency: job.urgency as PushUrgency,
					badge: job.badge,
					foldCount: job.fold_count,
					deliverAfter: job.deliver_after,
					receipts: receipts.map(
						(row): PushReceiptRecord => ({
							subId: row.sub_id,
							principalId: row.principal_id,
							transport: row.transport as PushTransportKind,
							status: row.status as PushReceiptRecord["status"],
							providerStatus: row.provider_status,
							attempt: row.attempt,
							updatedAt: row.updated_at,
						}),
					),
				};
			});
		},

		nextDeliveryDueAt(nowMs) {
			const row = queryOne<{ due: number | null }>(
				storage.sql,
				`SELECT MIN(deliver_after) AS due FROM push_jobs
				 WHERE state IN ('pending', 'quiet_queued') AND expires_at > ?`,
				nowMs,
			);
			return row?.due ?? undefined;
		},

		resolveNotification(notificationId) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					const changed = execRun(
						storage.sql,
						`UPDATE push_jobs SET state = 'resolved', updated_at = ?
						 WHERE notification_id = ? AND state != 'resolved'`,
						nowMs,
						notificationId,
					);
					return { resolved: changed > 0 };
				});
			});
		},
	};
}
