import { derivedKey, hexEncode, sha256 } from "@hudson/protocol/crypto";
import { StoreError } from "@hudson/store/errors";
import { createRedactor, diagnosticText, type RedactorService } from "@hudson/telemetry/redact";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { DeliveryLedgerService } from "./deliveries.ts";
import { HostCallError, HostStoreError } from "./errors.ts";
import type { ChannelPublisherService } from "./session.ts";
import type { HostStoreWorkerService } from "./store.ts";

export const ERROR_ROUTER_DEDUP_WINDOW_MS = 600_000;
const MAX_DEDUP_ENTRIES = 4_096;
const MAX_ACTIVE_NOTICES = 128;

const INTERNAL_WIRE_FAILURE = "Hudson could not complete that. Details are in the host log.";

type ErrorRouterCategory =
	| "delivery"
	| "runner"
	| "scheduler"
	| "storage"
	| "inference"
	| "channel"
	| "config"
	| "problem"
	| "runtime";

interface ThreadFailureInput {
	readonly threadId: string;
	readonly category: ErrorRouterCategory;
	readonly source: string;
	readonly message: string;
	readonly details?: Readonly<Record<string, unknown>>;
}

interface ThreadFailureOutcome {
	readonly delivered: boolean;
	readonly deduplicated: boolean;
	readonly normalizedMessage: string;
	readonly deliveryId?: string;
}

interface ErrorNoticeInput {
	readonly id: string;
	readonly account?: string;
	readonly category: ErrorRouterCategory;
	readonly title: string;
	readonly message: string;
	readonly cta?: {
		readonly label: string;
		readonly target: string;
	};
}

interface ErrorNoticeCard extends ErrorNoticeInput {
	readonly createdAtMs: number;
	readonly updatedAtMs: number;
}

interface ErrorRouterService {
	readonly reportThreadFailure: (input: ThreadFailureInput) => Effect.Effect<ThreadFailureOutcome>;
	readonly sanitizeWireError: (error: unknown) => HostCallError;
	readonly reportNotice: (input: ErrorNoticeInput) => Effect.Effect<ErrorNoticeCard>;
	readonly withdrawNotice: (id: string) => Effect.Effect<boolean>;
	readonly withdrawNoticesForAccount: (account: string) => Effect.Effect<number>;
	readonly activeNotices: () => Effect.Effect<readonly ErrorNoticeCard[]>;
}

const utf8Encoder = new TextEncoder();
const defaultRedactor: Pick<RedactorService, "diagnostic"> = createRedactor();

function scrubDiagnostic(
	text: string,
	redactor: Pick<RedactorService, "diagnostic"> = defaultRedactor,
): string {
	return diagnosticText(text, redactor);
}

const ERRNO_CODES = new Set([
	"EACCES",
	"EAGAIN",
	"EBUSY",
	"ECONNABORTED",
	"ECONNREFUSED",
	"ECONNRESET",
	"EEXIST",
	"EFAULT",
	"EFBIG",
	"EHOSTUNREACH",
	"EINVAL",
	"EIO",
	"EISDIR",
	"ELOOP",
	"EMFILE",
	"ENAMETOOLONG",
	"ENETDOWN",
	"ENETUNREACH",
	"ENFILE",
	"ENOENT",
	"ENOMEM",
	"ENOSPC",
	"ENOTDIR",
	"ENOTEMPTY",
	"ENOTSOCK",
	"EPERM",
	"EPIPE",
	"EROFS",
	"ESPIPE",
	"ETIMEDOUT",
]);

function normalizeFailureText(
	message: string,
	redactor: Pick<RedactorService, "diagnostic"> = defaultRedactor,
): string {
	const scrubbed = scrubDiagnostic(message, redactor);
	return scrubbed
		.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu, "<uuid>")
		.replace(/\b(?:sha256:)?[0-9a-f]{16,}\b/giu, "<hex>")
		.replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gu, "<ts>")
		.replace(/\b1[5-9]\d{8,11}\b/gu, "<epoch>")
		.replace(/\b(127\.0\.0\.1|localhost|\[::1\]):\d{2,5}\b/giu, "$1:<port>")
		.replace(/\bpid[=:\s]+\d+\b/giu, "pid=<pid>")
		.replace(/\s+/gu, " ")
		.trim()
		.toLowerCase()
		.slice(0, 512);
}

function isInternalFailureNode(node: unknown): boolean {
	if (node === null || node === undefined) return false;
	if (node instanceof StoreError || node instanceof HostStoreError || node instanceof SyntaxError) {
		return true;
	}
	if (typeof node === "object") {
		const rec = node as {
			readonly _tag?: unknown;
			readonly name?: unknown;
			readonly code?: unknown;
		};
		if (
			rec._tag === "StoreError" ||
			rec._tag === "HostStoreError" ||
			rec._tag === "PrivatePathError" ||
			rec._tag === "BusyBeforeBeginError" ||
			rec._tag === "CommitOutcomeUnknownError" ||
			rec._tag === "FenceSupersededError"
		) {
			return true;
		}
		if (rec.name === "SQLiteError" || rec.name === "PrivatePathError") {
			return true;
		}
		if (typeof rec.code === "string") {
			if (rec.code.startsWith("SQLITE_") || ERRNO_CODES.has(rec.code)) {
				return true;
			}
			if (rec.code === "inode_changed" || rec.code === "symlink_disallowed") {
				return true;
			}
		}
	}
	return false;
}

function containsRawInternalLeak(message: string): boolean {
	return (
		/\bSQLITE_[A-Z0-9_]+\b/u.test(message) ||
		/\bSyntaxError:/u.test(message) ||
		/\bENOENT\b|\bEACCES\b|\bEPERM\b|\bENOSPC\b|\bEIO\b/u.test(message)
	);
}

export function sanitizeWireError(error: unknown): HostCallError {
	const seen = new Set<unknown>();
	let current: unknown = error;
	for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth++) {
		if (seen.has(current)) break;
		seen.add(current);
		if (isInternalFailureNode(current)) {
			return new HostCallError({
				code: "unavailable",
				message: INTERNAL_WIRE_FAILURE,
			});
		}
		if (typeof current === "object" && "cause" in current) {
			current = (current as { readonly cause?: unknown }).cause;
		} else {
			break;
		}
	}
	if (error instanceof HostCallError) {
		if (containsRawInternalLeak(error.message)) {
			return new HostCallError({
				code: "unavailable",
				message: INTERNAL_WIRE_FAILURE,
			});
		}
		return error;
	}
	const message = error instanceof Error ? error.message : String(error);
	if (containsRawInternalLeak(message)) {
		return new HostCallError({
			code: "unavailable",
			message: INTERNAL_WIRE_FAILURE,
		});
	}
	return new HostCallError({
		code: "unavailable",
		message: INTERNAL_WIRE_FAILURE,
	});
}

export function sanitizeSspBoundary<A, E, R>(
	effect: Effect.Effect<A, E, R>,
	context?: string,
): Effect.Effect<A, HostCallError, R> {
	return effect.pipe(
		Effect.catch((error) =>
			Effect.gen(function* () {
				const sanitized = sanitizeWireError(error);
				if (sanitized !== error) {
					const detail = error instanceof Error ? error.message : String(error);
					yield* Effect.logError(`${context ? `${context}: ` : ""}${scrubDiagnostic(detail)}`);
				}
				return yield* Effect.fail(sanitized);
			}),
		),
	);
}

export function makeErrorRouter(options?: {
	readonly store?: HostStoreWorkerService;
	readonly deliveries?: DeliveryLedgerService;
	readonly publisher?: ChannelPublisherService;
	readonly redactor?: Pick<RedactorService, "diagnostic">;
	readonly dedupWindowMs?: number;
}): Effect.Effect<ErrorRouterService> {
	return Effect.gen(function* () {
		const windowMs = options?.dedupWindowMs ?? ERROR_ROUTER_DEDUP_WINDOW_MS;
		const redactor = options?.redactor ?? defaultRedactor;
		const dedupRef = yield* Ref.make<Map<string, number>>(new Map());
		const noticesRef = yield* Ref.make<Map<string, ErrorNoticeCard>>(new Map());

		const reportThreadFailure: ErrorRouterService["reportThreadFailure"] = (input) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const normalizedMessage = normalizeFailureText(input.message, redactor);
				const scrubbedMessage = scrubDiagnostic(input.message, redactor).slice(0, 1_024);
				const dedupKey = `${input.threadId}\0${input.category}\0${normalizedMessage}`;

				const reserved = yield* Ref.modify(dedupRef, (prev) => {
					const next = new Map(prev);
					for (const [k, ts] of next) {
						if (nowMs - ts >= windowMs) next.delete(k);
					}
					const prior = next.get(dedupKey);
					if (prior !== undefined && nowMs - prior < windowMs) {
						return [false, next] as const;
					}
					while (next.size >= MAX_DEDUP_ENTRIES) {
						const oldestKey = next.keys().next().value;
						if (oldestKey === undefined) break;
						next.delete(oldestKey);
					}
					next.set(dedupKey, nowMs);
					return [true, next] as const;
				});

				if (!reserved) {
					return {
						delivered: false,
						deduplicated: true,
						normalizedMessage,
					};
				}

				const rollbackDedup = Ref.update(dedupRef, (prev) => {
					if (prev.get(dedupKey) !== nowMs) return prev;
					const next = new Map(prev);
					next.delete(dedupKey);
					return next;
				});

				if (!options?.deliveries || !options?.store) {
					options?.publisher?.publish(
						`thread:${input.threadId}`,
						{
							kind: "runtime_failure",
							category: input.category,
							source: input.source,
							message: scrubbedMessage,
						},
						{ nowMs },
					);
					return {
						delivered: true,
						deduplicated: false,
						normalizedMessage,
					};
				}

				const threadRow = yield* options.store
					.read((tx) =>
						tx.get<{ readonly placement_epoch: number }>(
							"SELECT placement_epoch FROM threads WHERE thread_id = ?",
							input.threadId,
						),
					)
					.pipe(Effect.orElseSucceed(() => undefined));

				if (!threadRow) {
					yield* rollbackDedup;
					return {
						delivered: false,
						deduplicated: false,
						normalizedMessage,
					};
				}

				const normalizedHash = hexEncode(sha256(utf8Encoder.encode(normalizedMessage))).slice(
					0,
					16,
				);
				const requestId = `wake_${derivedKey(
					"hudson/error-router/v1",
					input.threadId,
					input.category,
					normalizedHash,
					String(nowMs),
				)}`;

				const admitExit = yield* Effect.exit(
					options.deliveries.admit({
						threadId: input.threadId,
						requestId,
						kind: "wake",
						sender: { type: "service", id: "hudson-runtime" },
						placementEpoch: threadRow.placement_epoch,
						payload: {
							content: [
								{
									type: "text",
									text: `[runtime_failure:${input.category}] ${input.source}: ${scrubbedMessage}`,
								},
							],
							data: {
								kind: "runtime_failure",
								category: input.category,
								source: input.source,
								message: scrubbedMessage,
								normalizedMessage,
								...(input.details !== undefined ? { details: input.details } : {}),
								atMs: nowMs,
							},
							uploads: [],
							whenBusy: "followUp",
						},
					}),
				);

				if (admitExit._tag === "Failure") {
					yield* rollbackDedup;
					return {
						delivered: false,
						deduplicated: false,
						normalizedMessage,
					};
				}

				options.publisher?.publish(
					`thread:${input.threadId}`,
					{
						kind: "runtime_failure",
						category: input.category,
						source: input.source,
						message: scrubbedMessage,
						deliveryId: admitExit.value.delivery.delivery_id,
					},
					{ nowMs },
				);

				return {
					delivered: true,
					deduplicated: false,
					normalizedMessage,
					deliveryId: admitExit.value.delivery.delivery_id,
				};
			});

		const reportNotice: ErrorRouterService["reportNotice"] = (input) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const scrubbed: ErrorNoticeInput = {
					...input,
					title: scrubDiagnostic(input.title, redactor),
					message: scrubDiagnostic(input.message, redactor),
				};
				const card = yield* Ref.modify(noticesRef, (prev) => {
					const next = new Map(prev);
					const existing = next.get(scrubbed.id);
					if (!existing && next.size >= MAX_ACTIVE_NOTICES) {
						const oldestKey = next.keys().next().value;
						if (oldestKey !== undefined) next.delete(oldestKey);
					}
					const updated: ErrorNoticeCard = {
						...scrubbed,
						createdAtMs: existing?.createdAtMs ?? nowMs,
						updatedAtMs: nowMs,
					};
					next.set(scrubbed.id, updated);
					return [updated, next] as const;
				});
				options?.publisher?.publish(
					"host:notices",
					{ kind: "notice.updated", notice: card },
					{ nowMs, replaceable: true, equivalenceKey: card.id },
				);
				return card;
			});

		const withdrawNotice: ErrorRouterService["withdrawNotice"] = (id) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const removed = yield* Ref.modify(noticesRef, (prev) => {
					if (!prev.has(id)) return [false, prev] as const;
					const next = new Map(prev);
					next.delete(id);
					return [true, next] as const;
				});
				if (removed) {
					options?.publisher?.publish(
						"host:notices",
						{ kind: "notice.withdrawn", id },
						{ nowMs, replaceable: true, equivalenceKey: id },
					);
				}
				return removed;
			});

		const withdrawNoticesForAccount: ErrorRouterService["withdrawNoticesForAccount"] = (account) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const removedIds = yield* Ref.modify(noticesRef, (prev) => {
					const next = new Map(prev);
					const ids: string[] = [];
					for (const [id, card] of next) {
						if (card.account === account) {
							next.delete(id);
							ids.push(id);
						}
					}
					return [ids, next] as const;
				});
				for (const id of removedIds) {
					options?.publisher?.publish(
						"host:notices",
						{ kind: "notice.withdrawn", id },
						{ nowMs, replaceable: true, equivalenceKey: id },
					);
				}
				return removedIds.length;
			});

		const activeNotices: ErrorRouterService["activeNotices"] = () =>
			Ref.get(noticesRef).pipe(Effect.map((m) => [...m.values()]));

		return {
			reportThreadFailure,
			sanitizeWireError,
			reportNotice,
			withdrawNotice,
			withdrawNoticesForAccount,
			activeNotices,
		};
	});
}

const storeErrorRouters = new WeakMap<
	HostStoreWorkerService,
	{ readonly router: ErrorRouterService; readonly hasDeliveries: boolean }
>();

export function getErrorRouterForStore(
	store: HostStoreWorkerService,
	options?: {
		readonly deliveries?: DeliveryLedgerService;
		readonly publisher?: ChannelPublisherService;
		readonly dedupWindowMs?: number;
	},
): ErrorRouterService {
	const existing = storeErrorRouters.get(store);
	if (existing && (existing.hasDeliveries || options?.deliveries === undefined)) {
		return existing.router;
	}
	const created = Effect.runSync(
		makeErrorRouter({
			store,
			...(options?.deliveries !== undefined ? { deliveries: options.deliveries } : {}),
			...(options?.publisher !== undefined ? { publisher: options.publisher } : {}),
			...(options?.dedupWindowMs !== undefined ? { dedupWindowMs: options.dedupWindowMs } : {}),
		}),
	);
	storeErrorRouters.set(store, {
		router: created,
		hasDeliveries: options?.deliveries !== undefined,
	});
	return created;
}
