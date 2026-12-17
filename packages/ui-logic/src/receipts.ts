import { DRAFT_CONFLICT_MESSAGE } from "@hudson/client/composer";
import type { OutboxConflictError, PersistenceError } from "@hudson/client/errors";
import type {
	DirectSecretPort,
	DurableOutboxService,
	OutboxOperationKind,
} from "@hudson/client/outbox";
import {
	type AccountScopeKey,
	type ClientPersistenceService,
	makeSyntheticThreadKey,
	type OutboxRecordStatus,
	type PendingWipeRecord,
	type StoredOutboxRecord,
	type StoredUiReceiptRecord,
} from "@hudson/client/persistence";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { deriveEffectKey } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";

export const ATTACH_AGAIN_LABEL = "Attach again";

export class ReceiptCoordinatorError extends Schema.TaggedError<ReceiptCoordinatorError>()(
	"ReceiptCoordinatorError",
	{
		code: Schema.Literals([
			"duplicate_tap",
			"missing_upload_blob",
			"draft_conflict",
			"secret_reentry_required",
			"volatile_unconfirmed",
			"erased",
		]),
		message: Schema.String,
		missingAttachmentIds: Schema.optionalKey(Schema.Array(Schema.String)),
		requestId: Schema.optionalKey(Schema.String),
	},
) {}

export interface DurableIntentInput {
	readonly clientIntentId: string;
	readonly hostId: string;
	readonly threadId: string | null;
	readonly localId?: string | null;
	readonly lane?: "thread" | "visit";
	readonly operationKind: OutboxOperationKind;
	readonly targetKey?: string;
	readonly payload: unknown;
	readonly hasAttachments?: boolean;
	readonly clearDraftIfRevision?: { readonly threadKey: string; readonly revision: number };
	readonly requestIdOverride?: string;
}

export interface DurableIntentCommitResult {
	readonly deduplicated: boolean;
	readonly requestId: string;
	readonly signature: string;
	readonly record: StoredOutboxRecord;
	readonly receipt: StoredUiReceiptRecord;
}

export interface ModalReceiptProjection {
	readonly operationKind: string;
	readonly targetKey: string;
	readonly requestId: string;
	readonly status: OutboxRecordStatus;
	readonly busy: boolean;
	readonly completed: boolean;
	readonly retryable: boolean;
	readonly errorMessage: string | null;
	readonly createdId: string | null;
	readonly revision: number;
}

interface DirectSecretSubmitResult {
	readonly kind: "submitted" | "reentry_required";
	readonly credentialHandle?: string;
	readonly requestId?: string;
	readonly message: string;
}

interface VolatileSubmitResult {
	readonly kind: "confirmed" | "failed_draft_preserved";
	readonly requestId: string;
	readonly createdThreadId?: string;
	readonly reason?: string;
}

interface AttachmentBlobRef {
	readonly attachmentId: string;
	readonly name: string;
	readonly blobHash: string;
}

type AttachmentBlobCheckResult =
	| { readonly ok: true }
	| {
			readonly ok: false;
			readonly status: "attach_again";
			readonly label: typeof ATTACH_AGAIN_LABEL;
			readonly missingAttachmentIds: readonly string[];
	  };

export interface ForegroundContextToken {
	readonly windowId: string;
	readonly routeHref: string;
	readonly draftRevision: number;
}

export type ForegroundNavDecision =
	| { readonly action: "navigate"; readonly href: string; readonly createdId: string }
	| { readonly action: "background_complete"; readonly createdId: string }
	| { readonly action: "rollback"; readonly restoreHref: string; readonly reason: string }
	| { readonly action: "noop" };

export interface FirstThreadSubmitInput {
	readonly clientIntentId: string;
	readonly hostId: string;
	readonly localId: string;
	readonly draftThreadKey: string;
	readonly draftRevision: number;
	readonly expectedConflictSignature: string;
	readonly payload: unknown;
	readonly attachments?: readonly AttachmentBlobRef[];
	readonly foreground: ForegroundContextToken;
	readonly optimisticNavHref?: string;
}

export interface TrackedForegroundSubmission {
	readonly requestId: string;
	readonly originating: ForegroundContextToken;
	readonly optimisticNavHref: string | null;
}

function canonicalIntentSignature(input: {
	readonly hostId: string;
	readonly threadId: string | null;
	readonly operationKind: string;
	readonly targetKey: string;
	readonly payload: unknown;
}): string {
	return sha256Hex(
		canonicalJson({
			hostId: input.hostId,
			threadId: input.threadId,
			operationKind: input.operationKind,
			targetKey: input.targetKey,
			payload: input.payload,
		}),
	);
}

export function projectReceiptForModal(receipt: StoredUiReceiptRecord): ModalReceiptProjection {
	const busy = receipt.status === "queued" || receipt.status === "sending";
	const completed = receipt.status === "applied";
	const retryable =
		receipt.status === "failed" ||
		receipt.status === "rejected" ||
		receipt.status === "uncertain" ||
		receipt.status === "conflict";
	let errorMessage: string | null = null;
	if (receipt.detailJson) {
		try {
			const parsed = JSON.parse(receipt.detailJson) as { readonly reason?: unknown };
			if (typeof parsed.reason === "string") errorMessage = parsed.reason;
		} catch {}
	}
	return {
		operationKind: receipt.operationKind,
		targetKey: receipt.targetKey,
		requestId: receipt.requestId,
		status: receipt.status,
		busy,
		completed,
		retryable,
		errorMessage,
		createdId: receipt.createdId,
		revision: receipt.revision,
	};
}

export function evaluateForegroundNavigation(options: {
	readonly tracked: TrackedForegroundSubmission;
	readonly currentForeground: ForegroundContextToken;
	readonly receipt: StoredUiReceiptRecord;
}): ForegroundNavDecision {
	if (options.receipt.requestId !== options.tracked.requestId) {
		return { action: "noop" };
	}

	const stillOwnsForeground =
		options.tracked.originating.windowId === options.currentForeground.windowId &&
		(options.tracked.originating.routeHref === options.currentForeground.routeHref ||
			(options.tracked.optimisticNavHref !== null &&
				options.tracked.optimisticNavHref === options.currentForeground.routeHref)) &&
		options.tracked.originating.draftRevision === options.currentForeground.draftRevision;

	if (options.receipt.status === "applied" && options.receipt.createdId) {
		if (stillOwnsForeground) {
			return {
				action: "navigate",
				href: `/t/${encodeURIComponent(options.receipt.createdId)}`,
				createdId: options.receipt.createdId,
			};
		}
		return {
			action: "background_complete",
			createdId: options.receipt.createdId,
		};
	}

	if (
		options.receipt.status === "rejected" ||
		options.receipt.status === "failed" ||
		options.receipt.status === "conflict"
	) {
		if (stillOwnsForeground && options.tracked.optimisticNavHref !== null) {
			return {
				action: "rollback",
				restoreHref: options.tracked.originating.routeHref,
				reason: options.receipt.detailJson ?? options.receipt.status,
			};
		}
	}

	return { action: "noop" };
}

export interface DurableReceiptCoordinatorService {
	readonly foreground: SubscriptionRef.SubscriptionRef<ForegroundContextToken>;
	readonly setForeground: (token: ForegroundContextToken) => Effect.Effect<void>;
	readonly submitDurableIntent: (
		input: DurableIntentInput,
	) => Effect.Effect<
		DurableIntentCommitResult,
		OutboxConflictError | PersistenceError | ReceiptCoordinatorError
	>;
	readonly rehydrateModalReceipts: (
		operationKind: string,
		targetKey: string,
	) => Effect.Effect<readonly ModalReceiptProjection[], PersistenceError>;
	readonly getModalReceipt: (
		operationKind: string,
		targetKey: string,
		requestId: string,
	) => Effect.Effect<ModalReceiptProjection | null, PersistenceError>;
	readonly submitDirectSecret: (options: {
		readonly hostId: string;
		readonly threadId: string;
		readonly interactionId: string;
		readonly secret: Redacted.Redacted<string>;
		readonly secretPort: DirectSecretPort;
	}) => Effect.Effect<DirectSecretSubmitResult, OutboxConflictError | PersistenceError>;
	readonly submitVolatile: (options: {
		readonly hostId: string;
		readonly threadId: string | null;
		readonly operationKind: OutboxOperationKind;
		readonly payload: unknown;
		readonly sendAuthoritative: (
			requestId: string,
		) => Effect.Effect<
			| { readonly ok: true; readonly createdThreadId?: string }
			| { readonly ok: false; readonly reason: string }
		>;
	}) => Effect.Effect<VolatileSubmitResult>;
	readonly initiateDeviceOrAccountErase: (
		reason: string,
	) => Effect.Effect<PendingWipeRecord, PersistenceError>;
	readonly getPendingErase: () => Effect.Effect<PendingWipeRecord | null, PersistenceError>;
	readonly finishDeviceOrAccountErase: () => Effect.Effect<boolean, PersistenceError>;
	readonly checkAttachmentBlobs: (
		attachments: readonly AttachmentBlobRef[],
		hasBlob: (blobHash: string) => Effect.Effect<boolean>,
	) => Effect.Effect<AttachmentBlobCheckResult>;
	readonly submitFirstThreadDraft: (
		input: FirstThreadSubmitInput,
		hasBlob?: (blobHash: string) => Effect.Effect<boolean>,
	) => Effect.Effect<
		{
			readonly commit: DurableIntentCommitResult;
			readonly tracked: TrackedForegroundSubmission;
		},
		OutboxConflictError | PersistenceError | ReceiptCoordinatorError
	>;
	readonly resolveFirstThreadOutcome: (
		tracked: TrackedForegroundSubmission,
		receipt: StoredUiReceiptRecord,
	) => Effect.Effect<ForegroundNavDecision>;
}

export class DurableReceiptCoordinator extends Context.Service<
	DurableReceiptCoordinator,
	DurableReceiptCoordinatorService
>()("@hudson/ui-logic/DurableReceiptCoordinator") {}

function isInFlightOutboxStatus(status: OutboxRecordStatus): boolean {
	return status === "queued" || status === "sending" || status === "uncertain";
}

function attachReferencesToPayload(
	payload: unknown,
	attachments: readonly AttachmentBlobRef[] | undefined,
): unknown {
	if (!attachments || attachments.length === 0) return payload;
	const serializedAttachments = attachments.map((att) => ({
		attachmentId: att.attachmentId,
		name: att.name,
		blobHash: att.blobHash,
	}));
	if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
		return {
			...(payload as Readonly<Record<string, unknown>>),
			attachments: serializedAttachments,
		};
	}
	return {
		body: payload,
		attachments: serializedAttachments,
	};
}

export function createDurableReceiptCoordinator(options: {
	readonly scope: AccountScopeKey;
	readonly persistence: ClientPersistenceService;
	readonly outbox: DurableOutboxService;
	readonly initialForeground?: ForegroundContextToken;
}): Effect.Effect<DurableReceiptCoordinatorService> {
	return Effect.gen(function* () {
		const { scope, persistence, outbox } = options;
		type IntentDeferred = Deferred.Deferred<
			DurableIntentCommitResult,
			OutboxConflictError | PersistenceError | ReceiptCoordinatorError
		>;
		interface InFlightIntentGroup {
			readonly deferred: IntentDeferred;
			readonly intentIds: ReadonlySet<string>;
		}
		interface IntentAliasRecord {
			readonly requestId: string;
			readonly targetKey: string;
			readonly operationKind: string;
			readonly signature: string;
		}
		interface ActiveSignatureRecord {
			readonly requestId: string;
			readonly targetKey: string;
			readonly operationKind: string;
		}
		interface IntentGateState {
			readonly byIntentId: ReadonlyMap<string, IntentAliasRecord>;
			readonly inFlightByIntentId: ReadonlyMap<string, IntentDeferred>;
			readonly inFlightBySignature: ReadonlyMap<string, InFlightIntentGroup>;
			readonly activeBySignature: ReadonlyMap<string, ActiveSignatureRecord>;
		}
		const gateStateRef = yield* Ref.make<IntentGateState>({
			byIntentId: new Map(),
			inFlightByIntentId: new Map(),
			inFlightBySignature: new Map(),
			activeBySignature: new Map(),
		});
		const foreground = yield* SubscriptionRef.make<ForegroundContextToken>(
			options.initialForeground ?? {
				windowId: "win-1",
				routeHref: "/",
				draftRevision: 0,
			},
		);

		const checkBlobsImpl = (
			attachments: readonly AttachmentBlobRef[],
			hasBlob: (blobHash: string) => Effect.Effect<boolean>,
		): Effect.Effect<AttachmentBlobCheckResult> =>
			Effect.gen(function* () {
				const missing: string[] = [];
				for (const att of attachments) {
					const present = yield* hasBlob(att.blobHash);
					if (!present) missing.push(att.attachmentId);
				}
				if (missing.length > 0) {
					return {
						ok: false,
						status: "attach_again",
						label: ATTACH_AGAIN_LABEL,
						missingAttachmentIds: missing,
					};
				}
				return { ok: true };
			});

		const reconcileWithOutbox = (
			receipt: StoredUiReceiptRecord,
		): Effect.Effect<StoredUiReceiptRecord, PersistenceError> =>
			Effect.gen(function* () {
				const outboxRow = yield* persistence.getOutbox(scope, receipt.requestId);
				if (!outboxRow) return receipt;
				const threadReceipt = yield* persistence.getUiReceipt(
					scope,
					receipt.operationKind,
					outboxRow.threadKey,
					receipt.requestId,
				);
				if (threadReceipt && threadReceipt.revision >= receipt.revision) {
					return {
						...threadReceipt,
						targetKey: receipt.targetKey,
					};
				}
				if (outboxRow.revision >= receipt.revision && outboxRow.status !== receipt.status) {
					return {
						...receipt,
						status: outboxRow.status,
						revision: outboxRow.revision,
						createdId: outboxRow.createdThreadId ?? receipt.createdId,
						detailJson: outboxRow.receiptJson ?? outboxRow.errorMessage ?? receipt.detailJson,
						updatedAt: outboxRow.updatedAt,
					};
				}
				return receipt;
			});

		const resolveReceiptForRecord = (
			record: StoredOutboxRecord,
			operationKind: string,
			targetKey: string,
		): Effect.Effect<StoredUiReceiptRecord, PersistenceError> =>
			Effect.gen(function* () {
				const existing = yield* persistence.getUiReceipt(
					scope,
					operationKind,
					targetKey,
					record.requestId,
				);
				if (existing) {
					return yield* reconcileWithOutbox(existing);
				}
				const now = yield* Clock.currentTimeMillis;
				return {
					accountId: scope.accountId,
					principalId: scope.principalId,
					operationKind,
					targetKey,
					requestId: record.requestId,
					status: record.status,
					revision: record.revision,
					createdId: record.createdThreadId,
					detailJson: record.receiptJson ?? record.errorMessage ?? null,
					updatedAt: record.updatedAt ?? now,
				};
			});

		const INTENT_ALIAS_OPERATION_KIND = "__hudson_intent_alias__";
		const INTENT_ALIAS_TARGET_KEY = "intent";

		const makeIntentAliasKey = (clientIntentId: string, signature: string): string =>
			`${clientIntentId}\u0000${signature}`;

		const loadPersistedIntentAlias = (
			clientIntentId: string,
			signature: string,
		): Effect.Effect<IntentAliasRecord | null, PersistenceError> =>
			persistence
				.getUiReceipt(
					scope,
					INTENT_ALIAS_OPERATION_KIND,
					INTENT_ALIAS_TARGET_KEY,
					makeIntentAliasKey(clientIntentId, signature),
				)
				.pipe(
					Effect.map((stored) => {
						if (!stored?.detailJson) return null;
						try {
							const parsed = JSON.parse(stored.detailJson) as Partial<IntentAliasRecord>;
							if (
								typeof parsed.requestId === "string" &&
								typeof parsed.targetKey === "string" &&
								typeof parsed.operationKind === "string" &&
								parsed.signature === signature
							) {
								return {
									requestId: parsed.requestId,
									targetKey: parsed.targetKey,
									operationKind: parsed.operationKind,
									signature: parsed.signature,
								};
							}
							return null;
						} catch {
							return null;
						}
					}),
				);

		const savePersistedIntentAlias = (
			clientIntentId: string,
			alias: IntentAliasRecord,
		): Effect.Effect<void, PersistenceError> =>
			Clock.currentTimeMillis.pipe(
				Effect.flatMap((now) =>
					persistence.putUiReceipt({
						accountId: scope.accountId,
						principalId: scope.principalId,
						operationKind: INTENT_ALIAS_OPERATION_KIND,
						targetKey: INTENT_ALIAS_TARGET_KEY,
						requestId: makeIntentAliasKey(clientIntentId, alias.signature),
						status: "applied",
						revision: 1,
						createdId: alias.requestId,
						detailJson: JSON.stringify(alias),
						updatedAt: now,
					}),
				),
			);

		const resolveAliasedIntent = (
			alias: IntentAliasRecord,
		): Effect.Effect<DurableIntentCommitResult | null, PersistenceError> =>
			Effect.gen(function* () {
				const existingRecord = yield* persistence.getOutbox(scope, alias.requestId);
				if (!existingRecord) return null;
				const receipt = yield* resolveReceiptForRecord(
					existingRecord,
					alias.operationKind,
					alias.targetKey,
				);
				return {
					deduplicated: true,
					requestId: alias.requestId,
					signature: alias.signature,
					record: existingRecord,
					receipt,
				};
			});

		const submitDurableIntentImpl = (
			input: DurableIntentInput,
		): Effect.Effect<
			DurableIntentCommitResult,
			OutboxConflictError | PersistenceError | ReceiptCoordinatorError
		> =>
			Effect.gen(function* () {
				if (yield* persistence.isErased(scope)) {
					return yield* Effect.fail(
						new ReceiptCoordinatorError({
							code: "erased",
							message: "Account storage is erased",
						}),
					);
				}
				const targetKey = input.targetKey ?? makeSyntheticThreadKey(input.threadId, input.localId);
				const signature = canonicalIntentSignature({
					hostId: input.hostId,
					threadId: input.threadId,
					operationKind: input.operationKind,
					targetKey,
					payload: input.payload,
				});

				const intentAliasKey = makeIntentAliasKey(input.clientIntentId, signature);

				// invariant(BP05-3.1/B2): check known (clientIntentId, signature) before inFlightBySignature so replays return their own receipt without matching unrelated payloads
				const initialState = yield* Ref.get(gateStateRef);
				const initialAlias =
					initialState.byIntentId.get(intentAliasKey) ??
					(yield* loadPersistedIntentAlias(input.clientIntentId, signature));
				if (initialAlias) {
					yield* Ref.update(gateStateRef, (state) => {
						if (state.byIntentId.has(intentAliasKey)) return state;
						const nextByIntentId = new Map(state.byIntentId);
						nextByIntentId.set(intentAliasKey, initialAlias);
						return { ...state, byIntentId: nextByIntentId };
					});
					const aliased = yield* resolveAliasedIntent(initialAlias);
					if (aliased) return aliased;
				}
				const initialInFlightIntent = initialState.inFlightByIntentId.get(intentAliasKey);
				if (initialInFlightIntent) {
					const leader = yield* Deferred.await(initialInFlightIntent);
					return {
						...leader,
						deduplicated: true,
					};
				}

				const requestId =
					input.requestIdOverride ??
					(yield* deriveEffectKey(
						"hudson/ui-intent/v1",
						scope.accountId,
						scope.principalId,
						input.operationKind,
						targetKey,
						input.clientIntentId,
						signature,
					).pipe(Effect.orDie));

				const existingOwnRecord = yield* persistence.getOutbox(scope, requestId);
				if (existingOwnRecord) {
					const receipt = yield* resolveReceiptForRecord(
						existingOwnRecord,
						input.operationKind,
						targetKey,
					);
					yield* Ref.update(gateStateRef, (state) => {
						const nextByIntentId = new Map(state.byIntentId);
						nextByIntentId.set(intentAliasKey, {
							requestId,
							targetKey,
							operationKind: input.operationKind,
							signature,
						});
						const nextActive = new Map(state.activeBySignature);
						if (
							isInFlightOutboxStatus(existingOwnRecord.status) &&
							isInFlightOutboxStatus(receipt.status)
						) {
							nextActive.set(signature, {
								requestId,
								targetKey,
								operationKind: input.operationKind,
							});
						}
						return {
							...state,
							byIntentId: nextByIntentId,
							activeBySignature: nextActive,
						};
					});
					return {
						deduplicated: true,
						requestId,
						signature,
						record: existingOwnRecord,
						receipt,
					};
				}

				const freshDeferred = yield* Deferred.make<
					DurableIntentCommitResult,
					OutboxConflictError | PersistenceError | ReceiptCoordinatorError
				>();
				type GateClaim =
					| { readonly kind: "alias"; readonly alias: IntentAliasRecord }
					| { readonly kind: "join"; readonly deferred: IntentDeferred }
					| { readonly kind: "owner"; readonly deferred: IntentDeferred };

				const claim = yield* Ref.modify(
					gateStateRef,
					(state): readonly [GateClaim, IntentGateState] => {
						const alias = state.byIntentId.get(intentAliasKey);
						if (alias) {
							return [{ kind: "alias", alias }, state] as const;
						}
						const inFlightIntent = state.inFlightByIntentId.get(intentAliasKey);
						if (inFlightIntent) {
							return [{ kind: "join", deferred: inFlightIntent }, state] as const;
						}
						const existingGroup = state.inFlightBySignature.get(signature);
						if (existingGroup) {
							const nextIntentIds = new Set(existingGroup.intentIds);
							nextIntentIds.add(input.clientIntentId);
							const nextInFlightBySig = new Map(state.inFlightBySignature);
							nextInFlightBySig.set(signature, {
								deferred: existingGroup.deferred,
								intentIds: nextIntentIds,
							});
							const nextInFlightByIntent = new Map(state.inFlightByIntentId);
							nextInFlightByIntent.set(intentAliasKey, existingGroup.deferred);
							return [
								{ kind: "join", deferred: existingGroup.deferred },
								{
									...state,
									inFlightByIntentId: nextInFlightByIntent,
									inFlightBySignature: nextInFlightBySig,
								},
							] as const;
						}
						const nextInFlightBySig = new Map(state.inFlightBySignature);
						nextInFlightBySig.set(signature, {
							deferred: freshDeferred,
							intentIds: new Set([input.clientIntentId]),
						});
						const nextInFlightByIntent = new Map(state.inFlightByIntentId);
						nextInFlightByIntent.set(intentAliasKey, freshDeferred);
						return [
							{ kind: "owner", deferred: freshDeferred },
							{
								...state,
								inFlightByIntentId: nextInFlightByIntent,
								inFlightBySignature: nextInFlightBySig,
							},
						] as const;
					},
				);

				if (claim.kind === "alias") {
					const aliased = yield* resolveAliasedIntent(claim.alias);
					if (aliased) return aliased;
					return yield* Effect.fail(
						new ReceiptCoordinatorError({
							code: "duplicate_tap",
							message: `Intent ${input.clientIntentId} was already mapped to ${claim.alias.requestId}.`,
							requestId: claim.alias.requestId,
						}),
					);
				}

				if (claim.kind === "join") {
					const leader = yield* Deferred.await(claim.deferred);
					return {
						...leader,
						deduplicated: true,
					};
				}

				const finalizeGate = (
					exit: Exit.Exit<
						DurableIntentCommitResult,
						OutboxConflictError | PersistenceError | ReceiptCoordinatorError
					>,
				) =>
					Ref.modify(gateStateRef, (state): readonly [readonly string[], IntentGateState] => {
						const group = state.inFlightBySignature.get(signature);
						const intentIds =
							group && group.deferred === claim.deferred
								? group.intentIds
								: new Set([input.clientIntentId]);
						const nextInFlightBySig = new Map(state.inFlightBySignature);
						if (group && group.deferred === claim.deferred) {
							nextInFlightBySig.delete(signature);
						}
						const nextInFlightByIntent = new Map(state.inFlightByIntentId);
						for (const id of intentIds) {
							const idKey = makeIntentAliasKey(id, signature);
							if (nextInFlightByIntent.get(idKey) === claim.deferred) {
								nextInFlightByIntent.delete(idKey);
							}
						}
						const nextByIntentId = new Map(state.byIntentId);
						const nextActive = new Map(state.activeBySignature);
						if (Exit.isSuccess(exit)) {
							const committed = exit.value;
							for (const id of intentIds) {
								nextByIntentId.set(makeIntentAliasKey(id, committed.signature), {
									requestId: committed.requestId,
									targetKey: committed.receipt.targetKey,
									operationKind: committed.receipt.operationKind,
									signature: committed.signature,
								});
							}
							if (
								isInFlightOutboxStatus(committed.record.status) &&
								isInFlightOutboxStatus(committed.receipt.status)
							) {
								nextActive.set(signature, {
									requestId: committed.requestId,
									targetKey: committed.receipt.targetKey,
									operationKind: committed.receipt.operationKind,
								});
							} else if (nextActive.get(signature)?.requestId === committed.requestId) {
								nextActive.delete(signature);
							}
						}
						return [
							Array.from(intentIds),
							{
								byIntentId: nextByIntentId,
								inFlightByIntentId: nextInFlightByIntent,
								inFlightBySignature: nextInFlightBySig,
								activeBySignature: nextActive,
							},
						] as const;
					}).pipe(
						Effect.flatMap((committedIntentIds) => {
							if (!Exit.isSuccess(exit)) {
								return Effect.void;
							}
							const committed = exit.value;
							const alias: IntentAliasRecord = {
								requestId: committed.requestId,
								targetKey: committed.receipt.targetKey,
								operationKind: committed.receipt.operationKind,
								signature: committed.signature,
							};
							return Effect.forEach(committedIntentIds, (id) =>
								savePersistedIntentAlias(id, alias).pipe(Effect.ignore),
							).pipe(Effect.asVoid);
						}),
						Effect.flatMap(() => Deferred.done(claim.deferred, exit)),
						Effect.asVoid,
					);

				return yield* Effect.onExit(
					Effect.gen(function* () {
						const existingEntry = (yield* Ref.get(gateStateRef)).activeBySignature.get(signature);
						if (existingEntry) {
							const existingRecord = yield* persistence.getOutbox(scope, existingEntry.requestId);
							if (existingRecord) {
								const reconciledReceipt = yield* resolveReceiptForRecord(
									existingRecord,
									existingEntry.operationKind,
									existingEntry.targetKey,
								);
								if (
									isInFlightOutboxStatus(existingRecord.status) &&
									isInFlightOutboxStatus(reconciledReceipt.status)
								) {
									return {
										deduplicated: true,
										requestId: existingEntry.requestId,
										signature,
										record: existingRecord,
										receipt: reconciledReceipt,
									};
								}
							}
							yield* Ref.update(gateStateRef, (state) => {
								if (!state.activeBySignature.has(signature)) return state;
								const nextActive = new Map(state.activeBySignature);
								nextActive.delete(signature);
								return { ...state, activeBySignature: nextActive };
							});
						}

						const existingByRequestId = yield* persistence.getOutbox(scope, requestId);
						if (existingByRequestId) {
							const receipt = yield* resolveReceiptForRecord(
								existingByRequestId,
								input.operationKind,
								targetKey,
							);
							return {
								deduplicated: true,
								requestId,
								signature,
								record: existingByRequestId,
								receipt,
							};
						}

						const record = yield* outbox.enqueue({
							requestId,
							hostId: input.hostId,
							threadId: input.threadId,
							...(input.localId !== undefined ? { localId: input.localId } : {}),
							...(input.lane !== undefined ? { lane: input.lane } : {}),
							operationKind: input.operationKind,
							targetKey,
							payload: input.payload,
							...(input.hasAttachments !== undefined
								? { hasAttachments: input.hasAttachments }
								: {}),
							...(input.clearDraftIfRevision !== undefined
								? { clearDraftIfRevision: input.clearDraftIfRevision }
								: {}),
						});

						const persistedReceipt = yield* resolveReceiptForRecord(
							record,
							input.operationKind,
							targetKey,
						);

						return {
							deduplicated: false,
							requestId,
							signature,
							record,
							receipt: persistedReceipt,
						};
					}),
					finalizeGate,
				);
			});

		return {
			foreground,
			setForeground: (token) => SubscriptionRef.set(foreground, token),
			submitDurableIntent: submitDurableIntentImpl,
			rehydrateModalReceipts: (operationKind, targetKey) =>
				persistence.listUiReceipts(scope, operationKind, targetKey).pipe(
					Effect.flatMap((list) => Effect.forEach(list, reconcileWithOutbox)),
					Effect.map((list) => list.map(projectReceiptForModal)),
				),
			getModalReceipt: (operationKind, targetKey, requestId) =>
				persistence.getUiReceipt(scope, operationKind, targetKey, requestId).pipe(
					Effect.flatMap((r) => (r ? reconcileWithOutbox(r) : Effect.succeed(null))),
					Effect.map((r) => (r ? projectReceiptForModal(r) : null)),
				),
			submitDirectSecret: (opts) =>
				Effect.gen(function* () {
					// invariant(BP05-3.1/B2): direct interaction.secrets.put NEVER persists raw secret bytes in hudson-user
					const rawBytes = new TextEncoder().encode(Redacted.value(opts.secret));
					const attempt = yield* Effect.exit(
						opts.secretPort.putSecretDirect(opts.hostId, opts.interactionId, rawBytes),
					);
					rawBytes.fill(0);
					if (Exit.isFailure(attempt)) {
						return {
							kind: "reentry_required",
							message:
								"Connection interrupted before secret handoff completed. Re-enter the secret to continue.",
						};
					}
					const handle = attempt.value.credentialHandle;
					const requestId = yield* deriveEffectKey(
						"hudson/interaction-secret-handle/v1",
						opts.hostId,
						opts.threadId,
						opts.interactionId,
						handle,
					).pipe(Effect.orDie);
					yield* outbox.enqueue({
						requestId,
						hostId: opts.hostId,
						threadId: opts.threadId,
						operationKind: "interaction.answer",
						targetKey: makeSyntheticThreadKey(opts.threadId),
						payload: {
							interactionId: opts.interactionId,
							credentialHandle: handle,
						},
					});
					return {
						kind: "submitted",
						credentialHandle: handle,
						requestId,
						message: "Secret delivered directly.",
					};
				}),
			submitVolatile: (opts) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					const requestId = yield* deriveEffectKey(
						"hudson/volatile-send/v1",
						scope.accountId,
						opts.hostId,
						opts.threadId ?? "new",
						opts.operationKind,
						canonicalJson(opts.payload),
						String(now),
					).pipe(Effect.orDie);
					const res = yield* opts.sendAuthoritative(requestId);
					if (res.ok) {
						return {
							kind: "confirmed",
							requestId,
							...(res.createdThreadId !== undefined
								? { createdThreadId: res.createdThreadId }
								: {}),
						};
					}
					return {
						kind: "failed_draft_preserved",
						requestId,
						reason: res.reason,
					};
				}),
			initiateDeviceOrAccountErase: (reason) =>
				// invariant(BP05-3.1/B2): device/account erasure uses pending_wipe marker, never an outbox row inside deleted store
				persistence.beginDeviceErase(scope, reason),
			getPendingErase: () => persistence.getPendingWipe(scope),
			finishDeviceOrAccountErase: () => persistence.finishDeviceErase(scope),
			checkAttachmentBlobs: checkBlobsImpl,
			submitFirstThreadDraft: (input, hasBlob) =>
				Effect.gen(function* () {
					if (input.attachments && input.attachments.length > 0 && hasBlob) {
						const check = yield* checkBlobsImpl(input.attachments, hasBlob);
						if (!check.ok) {
							return yield* Effect.fail(
								new ReceiptCoordinatorError({
									code: "missing_upload_blob",
									message: `${check.label}: one or more local attachment blobs were evicted before transfer.`,
									missingAttachmentIds: [...check.missingAttachmentIds],
								}),
							);
						}
					}
					const storedDraft = yield* persistence.getDraft(scope, input.draftThreadKey);
					if (storedDraft && storedDraft.conflictSignature !== input.expectedConflictSignature) {
						return yield* Effect.fail(
							new ReceiptCoordinatorError({
								code: "draft_conflict",
								message: DRAFT_CONFLICT_MESSAGE,
							}),
						);
					}
					const durablePayload = attachReferencesToPayload(input.payload, input.attachments);
					const commit = yield* submitDurableIntentImpl({
						clientIntentId: input.clientIntentId,
						hostId: input.hostId,
						threadId: null,
						localId: input.localId,
						operationKind: "thread.create",
						targetKey: makeSyntheticThreadKey(null, input.localId),
						payload: durablePayload,
						hasAttachments: (input.attachments?.length ?? 0) > 0,
						clearDraftIfRevision: {
							threadKey: input.draftThreadKey,
							revision: input.draftRevision,
						},
					});
					return {
						commit,
						tracked: {
							requestId: commit.requestId,
							originating: input.foreground,
							optimisticNavHref: input.optimisticNavHref ?? null,
						},
					};
				}),
			resolveFirstThreadOutcome: (tracked, receipt) =>
				SubscriptionRef.get(foreground).pipe(
					Effect.map((currentForeground) =>
						evaluateForegroundNavigation({ tracked, currentForeground, receipt }),
					),
				),
		};
	});
}
