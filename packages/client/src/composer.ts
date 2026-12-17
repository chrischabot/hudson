import { canonicalJson, createSha256, sha256Hex } from "@hudson/protocol/canonical";
import {
	type ConversationLimits,
	conversationLimits,
	effectiveConversationLimits,
	type HostConversationMaxima,
} from "@hudson/shared/conversation";
import { bytesToHex, deriveEffectKey } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
	ComposerError,
	type OutboxConflictError,
	type PersistenceError,
	UploadError,
} from "./errors.ts";
import type { DurableOutboxService } from "./outbox.ts";
import {
	type AccountScopeKey,
	type ClientPersistenceService,
	makeSyntheticThreadKey,
	type StoredDraftRecord,
	type StoredOutboxRecord,
	type StoredQueueActionRecord,
} from "./persistence.ts";

const DRAFT_WRITE_DEBOUNCE_MS = 300;
const DRAFT_FILE_RECOVERY_CAP_BYTES = 5 * 1024 * 1024;
const UPLOAD_HASH_CHUNK_BYTES = 4 * 1024 * 1024;
export const DRAFT_CONFLICT_MESSAGE =
	"The draft changed in another window. Review it before sending.";

export interface ReviewComment {
	readonly id: string;
	readonly bindingId: string;
	readonly baseSha: string;
	readonly headSha: string;
	readonly patchHash: string;
	readonly scope: string;
	readonly path: string;
	readonly currentPath: string;
	readonly side: "additions" | "deletions";
	readonly startLine: number;
	readonly endLine: number;
	readonly rangeLabel: string;
	readonly excerpt: string;
	readonly text: string;
}

type ReviewFileReader = (
	path: string,
	signal: AbortSignal,
) => Effect.Effect<string | null | undefined, ComposerError>;

function currentLocationDiagnostic(
	comment: ReviewComment,
	contents: string | null | undefined,
): string {
	if (contents === undefined) return "Current range unavailable.";
	const excerpt = comment.excerpt.replace(/\r\n/gu, "\n");
	const lines = contents?.replace(/\r\n/gu, "\n").split("\n");
	if (lines?.at(-1) === "") lines.pop();
	if (
		lines?.slice(comment.startLine - 1, comment.endLine).join("\n") === excerpt &&
		lines.length >= comment.endLine
	) {
		if (comment.currentPath === comment.path) return "";
		return `Code moved to ${comment.currentPath}:${comment.rangeLabel}.`;
	}
	if (lines) {
		const doc = `\n${lines.join("\n")}\n`;
		const needle = `\n${excerpt}\n`;
		const start = doc.indexOf(needle);
		if (start >= 0 && doc.indexOf(needle, start + 1) < 0) {
			const first = doc.slice(0, start + 1).split("\n").length - 1;
			return `Code moved to ${comment.currentPath}:${first}-${first + comment.endLine - comment.startLine}.`;
		}
	}
	return "Code moved or was removed; current range unavailable.";
}

export function reviewMessage(
	message: string,
	comments: readonly ReviewComment[],
	read: ReviewFileReader | undefined,
	signal?: AbortSignal,
): Effect.Effect<string, ComposerError> {
	return Effect.gen(function* () {
		if (comments.length === 0) return message;
		const sources = new Map<string, string | null | undefined>();
		const groups = new Map<string, ReviewComment[]>();
		const effectiveSignal = signal ?? new AbortController().signal;

		for (const comment of comments) {
			if (effectiveSignal.aborted) {
				return yield* Effect.fail(
					new ComposerError({ code: "aborted", message: "Review message assembly aborted" }),
				);
			}
			if (!sources.has(comment.currentPath)) {
				const content = read ? yield* read(comment.currentPath, effectiveSignal) : undefined;
				sources.set(comment.currentPath, content);
			}
			const key = JSON.stringify([
				comment.bindingId,
				comment.baseSha,
				comment.headSha,
				comment.scope,
				comment.patchHash,
			]);
			const group = groups.get(key);
			if (group) group.push(comment);
			else groups.set(key, [comment]);
		}

		const parts: string[] = message ? [message] : [];
		for (const group of groups.values()) {
			const anchor = group[0];
			if (!anchor) continue;
			parts.push(
				`Review comments on your changes (base \`${anchor.baseSha}\`, head \`${anchor.headSha}\`):\nScope: ${anchor.scope}; binding: ${anchor.bindingId}; patch: ${anchor.patchHash}`,
			);
			for (const comment of group) {
				let fenceLen = 3;
				for (const match of comment.excerpt.matchAll(/`+/gu)) {
					fenceLen = Math.max(fenceLen, match[0].length + 1);
				}
				const fence = "`".repeat(fenceLen);
				parts.push(
					[
						`${comment.path}:${comment.rangeLabel} (${comment.side})`,
						fence,
						comment.excerpt,
						fence,
						comment.text,
						currentLocationDiagnostic(comment, sources.get(comment.currentPath)),
					]
						.filter((part, index) => part !== "" || index === 2)
						.join("\n"),
				);
			}
		}
		return parts.join("\n\n");
	});
}

export interface AttachmentCandidate {
	readonly name: string;
	readonly sizeBytes: number;
	readonly mediaType?: string;
	readonly isRasterImage?: boolean;
}

interface AttachmentClassification {
	readonly accepted: boolean;
	readonly kind: "image" | "file";
	readonly mediaType: string;
	readonly recoverableLocally: boolean;
	readonly forcesWhenBusy: "followUp" | null;
	readonly error?: string;
}

const IMAGE_MIME_PREFIXES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

export function classifyAttachment(
	candidate: AttachmentCandidate,
	existing: {
		readonly count: number;
		readonly imageCount: number;
		readonly totalImageBytes: number;
	},
	hostMaxima?: HostConversationMaxima,
): AttachmentClassification {
	const limits: ConversationLimits = hostMaxima
		? effectiveConversationLimits(hostMaxima)
		: conversationLimits;
	const trimmedName = candidate.name.trim();
	const mediaType =
		candidate.mediaType && candidate.mediaType.trim().length > 0
			? candidate.mediaType.trim().toLowerCase()
			: "application/octet-stream";
	const isImage =
		candidate.isRasterImage === true ||
		IMAGE_MIME_PREFIXES.some((prefix) => mediaType.startsWith(prefix));

	const reject = (error: string): AttachmentClassification => ({
		accepted: false,
		kind: isImage ? "image" : "file",
		mediaType,
		recoverableLocally: false,
		forcesWhenBusy: isImage ? "followUp" : null,
		error,
	});

	if (trimmedName.length === 0 || trimmedName.length > limits.maxAttachmentNameChars) {
		return reject(`Attachment name must be 1 to ${limits.maxAttachmentNameChars} characters.`);
	}
	if (existing.count >= limits.maxAttachments) {
		return reject(`At most ${limits.maxAttachments} attachments are allowed.`);
	}
	if (candidate.sizeBytes < limits.minFileBytes) {
		return reject("Attachment cannot be empty.");
	}
	if (isImage) {
		if (candidate.sizeBytes > limits.maxImageBytes) {
			return reject(`Image exceeds ${limits.maxImageBytes} byte limit.`);
		}
		if (existing.imageCount >= limits.maxModelImages) {
			return reject(`At most ${limits.maxModelImages} images are allowed.`);
		}
		if (existing.totalImageBytes + candidate.sizeBytes > limits.maxTotalImageBytes) {
			return reject(`Total image bytes exceed ${limits.maxTotalImageBytes} byte limit.`);
		}
	} else if (candidate.sizeBytes > limits.maxFileBytes) {
		return reject(`File exceeds ${limits.maxFileBytes} byte limit.`);
	}

	return {
		accepted: true,
		kind: isImage ? "image" : "file",
		mediaType,
		recoverableLocally: candidate.sizeBytes <= DRAFT_FILE_RECOVERY_CAP_BYTES,
		forcesWhenBusy: isImage ? "followUp" : null,
	};
}

export function computeDraftConflictSignature(input: {
	readonly revision: number;
	readonly text: string;
	readonly attachments: readonly unknown[];
}): string {
	return sha256Hex(
		canonicalJson({
			rev: input.revision,
			text: input.text,
			attachments: input.attachments,
		}),
	);
}

interface DraftState {
	readonly threadKey: string;
	readonly text: string;
	readonly revision: number;
	readonly persistedRevision: number;
	readonly departureGeneration: number;
	readonly attachments: readonly AttachmentCandidate[];
	readonly reviewComments: readonly ReviewComment[];
	readonly conflictSignature: string;
}

export interface ComposerServiceApi {
	readonly draft: SubscriptionRef.SubscriptionRef<DraftState>;
	readonly setText: (text: string) => Effect.Effect<DraftState>;
	readonly flushDraft: () => Effect.Effect<boolean, PersistenceError>;
	readonly stampDeparture: () => Effect.Effect<DraftState>;
	readonly submit: (options: {
		readonly requestId: string;
		readonly hostId: string;
		readonly threadId: string | null;
		readonly localId?: string | null;
		readonly expectedConflictSignature?: string;
		readonly whenBusy?: "steer" | "followUp";
		readonly volatileConfirm?: () => Effect.Effect<boolean>;
	}) => Effect.Effect<StoredOutboxRecord, ComposerError | OutboxConflictError | PersistenceError>;
}

export class ComposerService extends Context.Service<ComposerService, ComposerServiceApi>()(
	"@hudson/client/ComposerService",
) {}

export function createComposerService(options: {
	readonly scope: AccountScopeKey;
	readonly threadKey: string;
	readonly persistence: ClientPersistenceService;
	readonly outbox: DurableOutboxService;
}): Effect.Effect<ComposerServiceApi, PersistenceError, Scope.Scope> {
	return Effect.gen(function* () {
		const existing = yield* options.persistence.getDraft(options.scope, options.threadKey);
		const initial: DraftState = existing
			? {
					threadKey: existing.threadKey,
					text: existing.text,
					revision: existing.revision,
					persistedRevision: existing.revision,
					departureGeneration: existing.departureGeneration,
					attachments: JSON.parse(existing.attachmentsJson) as AttachmentCandidate[],
					reviewComments: JSON.parse(existing.reviewCommentsJson) as ReviewComment[],
					conflictSignature: existing.conflictSignature,
				}
			: {
					threadKey: options.threadKey,
					text: "",
					revision: 0,
					persistedRevision: 0,
					departureGeneration: 0,
					attachments: [],
					reviewComments: [],
					conflictSignature: computeDraftConflictSignature({
						revision: 0,
						text: "",
						attachments: [],
					}),
				};

		const draft = yield* SubscriptionRef.make(initial);
		const basePersistedRevisionRef = yield* Ref.make<number>(existing ? existing.revision : 0);
		const basePersistedSigRef = yield* Ref.make<string | null>(
			existing ? existing.conflictSignature : null,
		);
		const dirtyRef = yield* Ref.make(false);
		const timerRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
		const runScope = yield* Effect.scope;

		const cancelTimer = Effect.gen(function* () {
			const f = yield* Ref.getAndSet(timerRef, null);
			if (f) yield* Fiber.interrupt(f);
		});

		const flushDraft = (): Effect.Effect<boolean, PersistenceError> =>
			Effect.gen(function* () {
				yield* cancelTimer;
				if (!(yield* Ref.get(dirtyRef))) {
					return true;
				}
				const cur = yield* SubscriptionRef.get(draft);
				const basePersistedRev = yield* Ref.get(basePersistedRevisionRef);
				const nextPersistedRev = basePersistedRev + 1;
				const persistedSig = computeDraftConflictSignature({
					revision: nextPersistedRev,
					text: cur.text,
					attachments: cur.attachments,
				});
				const now = yield* Clock.currentTimeMillis;
				const stored: StoredDraftRecord = {
					accountId: options.scope.accountId,
					principalId: options.scope.principalId,
					threadKey: cur.threadKey,
					text: cur.text,
					revision: nextPersistedRev,
					departureGeneration: cur.departureGeneration,
					attachmentsJson: JSON.stringify(cur.attachments),
					reviewCommentsJson: JSON.stringify(cur.reviewComments),
					conflictSignature: persistedSig,
					updatedAt: now,
				};
				const basePersistedSig = yield* Ref.get(basePersistedSigRef);
				const wrote = yield* options.persistence.putDraft(
					stored,
					basePersistedRev,
					basePersistedRev > 0 && basePersistedSig !== null ? basePersistedSig : undefined,
				);
				if (wrote) {
					yield* Ref.set(basePersistedRevisionRef, nextPersistedRev);
					yield* Ref.set(basePersistedSigRef, persistedSig);
					const stillMatches = yield* SubscriptionRef.modify(draft, (prev) => {
						if (prev.revision === cur.revision) {
							return [
								true,
								{
									...prev,
									persistedRevision: nextPersistedRev,
									conflictSignature: persistedSig,
								},
							] as const;
						}
						return [false, { ...prev, persistedRevision: nextPersistedRev }] as const;
					});
					if (stillMatches) {
						yield* Ref.set(dirtyRef, false);
					}
				}
				return wrote;
			});

		yield* Effect.addFinalizer(() => flushDraft().pipe(Effect.ignore));

		const service: ComposerServiceApi = {
			draft,
			setText: (text) =>
				Effect.gen(function* () {
					const next = yield* SubscriptionRef.modify(draft, (prev) => {
						const nextRev = prev.revision + 1;
						const updated: DraftState = {
							...prev,
							text,
							revision: nextRev,
							conflictSignature: computeDraftConflictSignature({
								revision: nextRev,
								text,
								attachments: prev.attachments,
							}),
						};
						return [updated, updated] as const;
					});
					yield* Ref.set(dirtyRef, true);
					yield* cancelTimer;
					const fiber = yield* Effect.forkIn(
						Effect.sleep(Duration.millis(DRAFT_WRITE_DEBOUNCE_MS)).pipe(
							Effect.flatMap(() => Ref.set(timerRef, null)),
							Effect.flatMap(() => flushDraft().pipe(Effect.ignore)),
						),
						runScope,
					);
					yield* Ref.set(timerRef, fiber);
					return next;
				}),
			flushDraft,
			stampDeparture: () =>
				SubscriptionRef.modify(draft, (prev) => {
					const updated: DraftState = {
						...prev,
						departureGeneration: prev.departureGeneration + 1,
					};
					return [updated, updated] as const;
				}),
			submit: (submitOpts) =>
				Effect.gen(function* () {
					yield* cancelTimer;
					const cur = yield* SubscriptionRef.get(draft);
					const basePersistedRev = yield* Ref.get(basePersistedRevisionRef);
					const basePersistedSig = yield* Ref.get(basePersistedSigRef);
					// invariant(BP05-2.2): verify persisted draft base revision and signature BEFORE flushing or clearing so another window's edit is never silently overwritten or erased
					const storedDraft = yield* options.persistence.getDraft(options.scope, options.threadKey);
					if (
						submitOpts.expectedConflictSignature !== undefined &&
						storedDraft !== null &&
						storedDraft.conflictSignature !== submitOpts.expectedConflictSignature
					) {
						return yield* Effect.fail(
							new ComposerError({
								code: "draft_conflict",
								message: DRAFT_CONFLICT_MESSAGE,
							}),
						);
					}
					if (
						(storedDraft?.revision ?? 0) !== basePersistedRev ||
						(storedDraft !== null && storedDraft.conflictSignature !== basePersistedSig)
					) {
						return yield* Effect.fail(
							new ComposerError({
								code: "draft_conflict",
								message: DRAFT_CONFLICT_MESSAGE,
							}),
						);
					}
					if (yield* Ref.get(dirtyRef)) {
						const flushed = yield* flushDraft();
						if (!flushed) {
							return yield* Effect.fail(
								new ComposerError({
									code: "draft_conflict",
									message: DRAFT_CONFLICT_MESSAGE,
								}),
							);
						}
					}
					const committedPersistedRev = yield* Ref.get(basePersistedRevisionRef);
					const hasImage = cur.attachments.some((a) => a.isRasterImage);
					const effectiveWhenBusy = hasImage ? "followUp" : (submitOpts.whenBusy ?? "steer");
					const isVolatile = options.persistence.mode === "volatile";
					if (isVolatile && submitOpts.volatileConfirm) {
						const confirmed = yield* submitOpts.volatileConfirm();
						if (!confirmed) {
							// invariant(BP05-3.1/B2): volatile mode keeps draft intact if authoritative receiver receipt fails
							return yield* Effect.fail(
								new ComposerError({
									code: "blocked",
									message: "Volatile send did not receive confirmation; draft retained.",
								}),
							);
						}
					}
					const targetKey = makeSyntheticThreadKey(submitOpts.threadId, submitOpts.localId);
					const record = yield* options.outbox.enqueue({
						requestId: submitOpts.requestId,
						hostId: submitOpts.hostId,
						threadId: submitOpts.threadId,
						...(submitOpts.localId !== undefined ? { localId: submitOpts.localId } : {}),
						operationKind: submitOpts.threadId === null ? "thread.create" : "thread.message",
						targetKey,
						hasAttachments: cur.attachments.length > 0,
						payload: {
							text: cur.text,
							whenBusy: effectiveWhenBusy,
							attachments: cur.attachments,
						},
						// invariant(BP05-2.2): atomically clear draft only on matching persisted revision inside outbox enqueue tx
						clearDraftIfRevision: { threadKey: cur.threadKey, revision: committedPersistedRev },
					});
					yield* SubscriptionRef.update(draft, (prev) =>
						prev.revision === cur.revision
							? {
									...prev,
									text: "",
									attachments: [],
									reviewComments: [],
									revision: prev.revision + 1,
									persistedRevision: 0,
									conflictSignature: computeDraftConflictSignature({
										revision: prev.revision + 1,
										text: "",
										attachments: [],
									}),
								}
							: { ...prev, persistedRevision: 0 },
					);
					yield* Ref.set(basePersistedRevisionRef, 0);
					yield* Ref.set(basePersistedSigRef, null);
					yield* Ref.set(dirtyRef, false);
					return record;
				}),
		};
		return service;
	});
}

interface QueueActionRpcPort {
	readonly withdraw: (hostId: string, submissionId: string) => Effect.Effect<void, ComposerError>;
	readonly apply: (
		hostId: string,
		kind: "edit" | "send_now" | "withdraw",
		submissionId: string,
		payload: unknown,
	) => Effect.Effect<void, ComposerError>;
}

interface ComposerQueueActionsService {
	readonly runAction: (params: {
		readonly actionId: string;
		readonly hostId: string;
		readonly threadKey: string;
		readonly submissionId: string;
		readonly kind: "edit" | "send_now" | "withdraw";
		readonly payload: unknown;
	}) => Effect.Effect<StoredQueueActionRecord, ComposerError | PersistenceError>;
	readonly recoverPending: () => Effect.Effect<number, ComposerError | PersistenceError>;
}

export function createComposerQueueActions(
	scope: AccountScopeKey,
	persistence: ClientPersistenceService,
	rpc: QueueActionRpcPort,
): ComposerQueueActionsService {
	const executePersisted = (
		record: StoredQueueActionRecord,
	): Effect.Effect<StoredQueueActionRecord, ComposerError | PersistenceError> =>
		Effect.gen(function* () {
			let current = record;
			if (current.phase === "pending") {
				yield* rpc.withdraw(current.hostId, current.submissionId);
				const now = yield* Clock.currentTimeMillis;
				current = { ...current, phase: "withdrawn", updatedAt: now };
				yield* persistence.putQueueAction(current);
			}
			if (current.phase === "withdrawn") {
				const payload = JSON.parse(current.payloadJson) as unknown;
				yield* rpc.apply(current.hostId, current.kind, current.submissionId, payload);
				const now = yield* Clock.currentTimeMillis;
				current = { ...current, phase: "applied", updatedAt: now };
				yield* persistence.putQueueAction(current);
				yield* persistence.deleteQueueAction(scope, current.actionId);
			}
			return current;
		});

	return {
		runAction: (params) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const initial: StoredQueueActionRecord = {
					accountId: scope.accountId,
					principalId: scope.principalId,
					actionId: params.actionId,
					hostId: params.hostId,
					threadKey: params.threadKey,
					submissionId: params.submissionId,
					kind: params.kind,
					phase: "pending",
					payloadJson: JSON.stringify(params.payload ?? null),
					updatedAt: now,
				};
				yield* persistence.putQueueAction(initial);
				return yield* executePersisted(initial);
			}),
		recoverPending: () =>
			Effect.gen(function* () {
				const pending = yield* persistence.listQueueActions(scope);
				let recovered = 0;
				for (const item of pending) {
					if (item.phase === "pending" || item.phase === "withdrawn") {
						yield* executePersisted(item);
						recovered += 1;
					}
				}
				return recovered;
			}),
	};
}

export interface UploadTransportPort {
	readonly probe: (params: {
		readonly requestId: string;
		readonly sha256: string;
		readonly totalBytes: number;
		readonly generation: number;
	}) => Effect.Effect<{ readonly offset: number; readonly complete: boolean }, UploadError>;
	readonly writeRange: (params: {
		readonly requestId: string;
		readonly offset: number;
		readonly chunk: Uint8Array;
		readonly generation: number;
	}) => Effect.Effect<
		{ readonly acceptedOffset: number; readonly hashMismatch?: boolean },
		UploadError
	>;
	readonly relayUpload?: (params: {
		readonly requestId: string;
		readonly sha256: string;
		readonly bytes: Uint8Array;
	}) => Effect.Effect<{ readonly blobId: string }, UploadError>;
}

export interface UploadResult {
	readonly requestId: string;
	readonly sha256: string;
	readonly totalBytes: number;
	readonly generation: number;
	readonly via: "ssp_range" | "staged_relay";
	readonly restarted: boolean;
}

export function chunkedSha256Hex(
	bytes: Uint8Array,
	chunkSize: number = UPLOAD_HASH_CHUNK_BYTES,
): Effect.Effect<string> {
	return Effect.gen(function* () {
		const step = Math.max(1, chunkSize);
		const hasher = createSha256();
		for (let offset = 0; offset < bytes.byteLength; offset += step) {
			const end = Math.min(bytes.byteLength, offset + step);
			hasher.update(bytes.subarray(offset, end));
			if (end < bytes.byteLength) {
				yield* Effect.yieldNow;
			}
		}
		return bytesToHex(hasher.digest());
	});
}

export function uploadAttachment(options: {
	readonly hostId: string;
	readonly threadKey: string;
	readonly attachmentId: string;
	readonly bytes: Uint8Array | null;
	readonly transport: UploadTransportPort;
	readonly partBytes?: number;
	readonly preferRelay?: boolean;
	readonly signal?: AbortSignal;
}): Effect.Effect<UploadResult, UploadError> {
	return Effect.gen(function* () {
		if (options.signal?.aborted) {
			return yield* Effect.fail(
				new UploadError({
					code: "aborted",
					message: "Upload aborted",
					attachmentId: options.attachmentId,
				}),
			);
		}
		if (options.bytes === null) {
			return yield* Effect.fail(
				new UploadError({
					code: "blob_evicted",
					message: "Attach again: local attachment bytes were evicted before transfer.",
					attachmentId: options.attachmentId,
				}),
			);
		}
		const bytes = options.bytes;
		const sha256 = yield* chunkedSha256Hex(bytes);
		const requestId = yield* deriveEffectKey(
			"hudson/attachment-upload/v1",
			options.hostId,
			options.threadKey,
			options.attachmentId,
			sha256,
		).pipe(Effect.orDie);

		if (options.preferRelay && options.transport.relayUpload) {
			yield* options.transport.relayUpload({
				requestId: `${requestId}:relay:gen1`,
				sha256,
				bytes,
			});
			return {
				requestId,
				sha256,
				totalBytes: bytes.byteLength,
				generation: 1,
				via: "staged_relay",
				restarted: false,
			};
		}

		const partBytes = options.partBytes ?? 60 * 1024;
		let generation = 1;
		let restarted = false;

		while (true) {
			if (options.signal?.aborted) {
				return yield* Effect.fail(
					new UploadError({
						code: "aborted",
						message: "Upload aborted",
						attachmentId: options.attachmentId,
					}),
				);
			}
			const probe = yield* options.transport.probe({
				requestId: `${requestId}:probe:gen${generation}`,
				sha256,
				totalBytes: bytes.byteLength,
				generation,
			});
			if (probe.complete) {
				return {
					requestId,
					sha256,
					totalBytes: bytes.byteLength,
					generation,
					via: "ssp_range",
					restarted,
				};
			}
			let offset = probe.offset;
			let mismatchRestart = false;
			while (offset < bytes.byteLength) {
				if (options.signal?.aborted) {
					return yield* Effect.fail(
						new UploadError({
							code: "aborted",
							message: "Upload aborted",
							attachmentId: options.attachmentId,
						}),
					);
				}
				const end = Math.min(bytes.byteLength, offset + partBytes);
				const chunk = bytes.subarray(offset, end);
				const ack = yield* options.transport.writeRange({
					requestId: `${requestId}:range:gen${generation}:${offset}:${chunk.byteLength}`,
					offset,
					chunk,
					generation,
				});
				if (ack.hashMismatch) {
					if (generation === 1) {
						generation = 2;
						restarted = true;
						mismatchRestart = true;
						break;
					}
					return yield* Effect.fail(
						new UploadError({
							code: "hash_mismatch",
							message: `Upload hash mismatch persisted on generation ${generation}`,
							attachmentId: options.attachmentId,
						}),
					);
				}
				offset = ack.acceptedOffset;
			}
			if (!mismatchRestart) {
				return {
					requestId,
					sha256,
					totalBytes: bytes.byteLength,
					generation,
					via: "ssp_range",
					restarted,
				};
			}
		}
	});
}
