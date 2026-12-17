import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import type { BindingRecord, CarrierOperation, CarrierResult } from "./algebra.ts";
import { OverlayMap } from "./overlay-map.ts";
import type { ChannelError } from "./profiles.ts";

export const CHANNEL_STATE_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
export const CHANNEL_INTAKE_RECEIPTS_CAP = 50_000;
export const CHANNEL_AMBIENT_OUTBOX_CAP = 50_000;
export const CHANNEL_AUTO_PRUNE_INTERVAL_MS = 60 * 60 * 1_000;

const SECRET_CREDENTIAL_KEYS: ReadonlySet<string> = new Set([
	"botToken",
	"signingSecret",
	"privateKey",
	"webhookSecret",
	"accessToken",
	"installationToken",
	"appToken",
	"apiKey",
	"secret",
	"appSecret",
	"verifyToken",
	"socketForwardingSecret",
]);

export function stripSecretCredentials(
	credentials: Readonly<Record<string, string>>,
): Record<string, string> {
	const sanitized: Record<string, string> = {};
	for (const [key, value] of Object.entries(credentials)) {
		if (!SECRET_CREDENTIAL_KEYS.has(key)) {
			sanitized[key] = value;
		}
	}
	return sanitized;
}

export type PrincipalKind = "owner" | "known_contact";

export interface IdentityRecord {
	readonly bindingId: string;
	readonly platformUserId: string;
	readonly principalKind: PrincipalKind;
	readonly principalId: string;
	readonly display: string | null;
	readonly aliases: readonly string[];
	readonly linkedAt: number;
	readonly linkedBy: string;
}

interface LinkCodeRecord {
	readonly codeHash: string;
	readonly bindingId: string;
	readonly requestId: string | null;
	readonly mintedBy: string;
	readonly expiresAt: number;
	readonly usedAt: number | null;
}

export interface LinkFailureRecord {
	readonly bindingId: string;
	readonly userId: string;
	readonly at: number;
}

interface StrangerRecord {
	readonly bindingId: string;
	readonly platformUserId: string;
	readonly firstSeen: number;
	readonly lastSeen: number;
	readonly count: number;
	readonly pairingCodeHash: string | null;
	readonly pairingExpiresAt: number | null;
	readonly repliedAt: number | null;
}

export type ChannelTarget =
	| { readonly kind: "chief" }
	| { readonly kind: "manager"; readonly projectId: string };

export type RouteMatchKind = "conversation" | "channel" | "binding";
export type BusyMode = "followUp" | "steer";

export interface RouteRecord {
	readonly bindingId: string;
	readonly matchKind: RouteMatchKind;
	readonly matchValue: string;
	readonly targetKind: "chief" | "manager" | "events_only";
	readonly targetId: string | null;
	readonly busyMode: BusyMode;
	readonly observeAmbient: boolean;
}

export interface ConversationRecord {
	readonly conversationId: string;
	readonly bindingId: string;
	readonly firstContactAt: number | null;
	readonly lastInboundAt: number | null;
	readonly lastOutboundAt: number | null;
	readonly pinnedTargetKind: "chief" | "manager" | null;
	readonly pinnedTargetId: string | null;
	readonly pinnedUntil: number | null;
	readonly isDirect: boolean;
}

export interface BurstRecord {
	readonly burstId: string;
	readonly bindingId: string;
	readonly platform: string;
	readonly conversationId: string;
	readonly hostId: string;
	readonly epoch: number;
	readonly targetKind: "chief" | "manager";
	readonly targetId: string | null;
	readonly busyMode: BusyMode;
	readonly profileJson: string;
	readonly openedAt: number;
	readonly dueAt: number;
	readonly parts: number;
	readonly senderId: string | null;
	readonly state: "collecting" | "offered" | "delivered" | "consumed" | "failed";
}

export interface InboxPartRecord {
	readonly inboxId: string;
	readonly bindingId: string;
	readonly platformMessageId: string;
	readonly conversationId: string;
	readonly burstId: string;
	readonly targetKind: "chief" | "manager";
	readonly targetId: string | null;
	readonly hostId: string;
	readonly body: Uint8Array<ArrayBuffer> | null;
	readonly state: "received" | "offered" | "delivered" | "consumed" | "failed";
	readonly receivedAt: number;
	readonly deliveredAt: number | null;
	readonly consumedAt: number | null;
	readonly partOrder: number;
}

interface IntakeReceiptRecord {
	readonly bindingId: string;
	readonly eventKey: string;
	readonly kind: string;
	readonly ref: string | null;
	readonly at: number;
}

export interface IntakeReplyRecord {
	readonly outboundId: string;
	readonly bindingId: string;
	readonly conversationId: string;
	readonly markdown: string;
	readonly receiptKey: string;
	readonly state: "queued" | "sent";
	readonly createdAt: number;
	readonly sentAt: number | null;
}

export interface HomeReceiptRecord {
	readonly burstId: string;
	readonly state: "delivered" | "consumed" | "failed";
	readonly submissionId: string | null;
	readonly updatedAt: number;
}

interface HostStateRecord {
	readonly hostId: string;
	readonly connected: boolean;
	readonly updatedAt: number;
}

export interface MoveRecord {
	readonly targetKey: string;
	readonly hostId: string;
	readonly epoch: number;
	readonly state: "moving" | "settled";
}

export interface AmbientEventOutboxRecord {
	readonly eventKey: string;
	readonly targetId: string;
	readonly draftBytes: Uint8Array<ArrayBuffer>;
	readonly state: "queued" | "sent";
	readonly createdAt: number;
}

export type CardStatus = "open" | "resolved" | "superseded" | "expired";

export interface StoredCardRecord {
	readonly homeScope?: string;
	readonly outboundId: string;
	readonly bindingId: string;
	readonly conversationId: string;
	readonly interactionId: string;
	readonly threadId: string;
	readonly revision: number;
	readonly kind: string;
	readonly shortId: string;
	readonly digest: string;
	readonly status: CardStatus;
	readonly platformMessageId: string | null;
	readonly specSealed: Uint8Array<ArrayBuffer> | null;
	readonly expiresAt: number | null;
	readonly createdAt: number;
}

interface CardRouteRecord {
	readonly threadId: string;
	readonly requestId: string;
	readonly digest: string;
	readonly recipientsJson: string;
}

interface ConfirmationGroupRecord {
	readonly id: string;
	readonly threadId: string;
	readonly bindingId: string;
	readonly room: string;
	readonly platform: string;
	readonly dueAt: number;
	readonly revision: number;
}

interface ConfirmationPartRecord {
	readonly outboundId: string;
	readonly groupId: string;
	readonly digest: string;
	readonly seq: number;
}

interface CardOutcomeRecord {
	readonly threadId: string;
	readonly interactionId: string;
	readonly revision: number;
	readonly bodySealed: Uint8Array<ArrayBuffer>;
}

interface CardEditRecord {
	readonly id: string;
	readonly outboundId: string;
	readonly bodySealed: Uint8Array<ArrayBuffer>;
	readonly createdAt: number;
}

interface CardAnswerJobRecord {
	readonly answerId: string;
	readonly interactionId: string;
	readonly threadId: string;
	readonly revision: number;
	readonly bindingId: string;
	readonly bodySealed: Uint8Array<ArrayBuffer>;
	readonly createdAt: number;
}

export interface CardCopyResolutionRecord {
	readonly key: string;
	readonly outboundId: string;
	readonly threadId: string;
	readonly interactionId: string;
	readonly revision: number;
	readonly bindingId: string;
	readonly room: string;
	readonly platform: string;
	readonly shortId: string;
	readonly groupId: string | null;
	readonly label: string;
	readonly status: "resolved" | "pending_retry";
	readonly lastError: string | null;
	readonly attempts: number;
	readonly updatedAt: number;
}

export interface AuthoritativeInteractionRecord {
	readonly threadId: string;
	readonly interactionId: string;
	readonly revision: number;
	readonly status: "open" | "resolved";
	readonly callDigest: string | null;
	readonly winnerAnswerId: string | null;
	readonly outcome: string | null;
	readonly answeredBy: string | null;
	readonly answeredVia: string | null;
	readonly answeredAt: number | null;
	readonly grantedAlwaysRule: boolean;
}

export type OutboxLedgerState = "queued" | "sending" | "sent" | "abandoned";

export interface OutboxLedgerRecord {
	readonly outboundId: string;
	readonly bindingId: string;
	readonly conversationId: string;
	readonly kind: "reply" | "post" | "confirmation" | "stream";
	readonly fromThreadId: string | null;
	readonly recipient: string | null;
	readonly payloadDigest: string | null;
	readonly bodySealed: Uint8Array<ArrayBuffer> | null;
	readonly state: OutboxLedgerState;
	readonly attempts: number;
	readonly attemptAt: number | null;
	readonly nextAttemptAt: number | null;
	readonly sentAt: number | null;
	readonly lastError: string | null;
	readonly platformMessageIds: readonly string[] | null;
	readonly waMode: string | null;
	readonly waNumber: string | null;
	readonly deliveredBindingId: string | null;
	readonly deliveredConversationId: string | null;
	readonly sendingLeaseOwner: string | null;
	readonly sendingLeaseExpiresAt: number | null;
	readonly createdAt: number;
}

interface DeliveryErrorRecord {
	readonly outboundId: string;
	readonly bindingId: string;
	readonly conversationId: string;
	readonly fromThreadId: string | null;
	readonly createdAt: number;
}

export interface ListenerSendReceiptRecord {
	readonly outboundId: string;
	readonly bindingId: string;
	readonly conversationId: string;
	readonly outcome: "sent" | "failed" | "unknown";
	readonly platformId: string | null;
	readonly updatedAt: number;
}

export interface StreamRecord {
	readonly outboundId: string;
	readonly bindingId: string;
	readonly conversationId: string;
	readonly fromThreadId: string | null;
	readonly kind: "post" | "stream";
	readonly receivedRevision: number;
	readonly appliedRevision: number;
	readonly closed: boolean;
	readonly openDigest: string;
	readonly closeDigest: string | null;
	readonly bodySealed: Uint8Array<ArrayBuffer> | null;
	readonly splitIds: readonly string[];
	readonly sentIds: readonly string[];
	readonly updatedAt: number;
}

interface SuggestedReplyKvRecord {
	readonly key: string;
	readonly value: string;
	readonly expiresAt: number | null;
}

export interface NotifyPrefsRecord {
	readonly rev: number;
	readonly timezone: string;
	readonly quietHours: { readonly start: string; readonly end: string } | null;
	readonly order: readonly string[];
	readonly importantPerHour?: number;
	readonly urgentPerDay?: number;
}

export interface NoticeRecord {
	readonly noticeId: string;
	readonly seq: number;
	readonly at: number;
	readonly urgency: "routine" | "important" | "urgent";
	readonly effectiveUrgency: "routine" | "important" | "urgent";
	readonly markdown: string;
	readonly foldKey: string | null;
	readonly link: string | null;
	readonly fromThreadId: string;
	readonly disposition: "logged" | "sent" | "held" | "folded" | "demoted";
	readonly groupId: string | null;
	readonly bindingId: string | null;
	readonly receivedAt: number;
	readonly payloadDigest: string;
	readonly limitCounted: boolean;
}

export type NoticeChoiceRecord =
	| { readonly bindingId: string; readonly recipient: string }
	| { readonly push: true };

export interface NoticeGroupRecord {
	readonly groupId: string;
	readonly foldKey: string | null;
	readonly foldUntil: number;
	readonly held: boolean;
	readonly dueAt: number | null;
	readonly wanted: number;
	readonly sent: number;
	readonly choices: readonly NoticeChoiceRecord[];
	readonly choiceIndex: number;
	readonly firstBody: string | null;
	readonly firstCount: number | null;
	readonly outboundId: string | null;
	readonly platformIds: readonly string[];
	readonly attempt: number;
	readonly createdAt: number;
}

export interface ListenerQueuedFrameRecord {
	readonly seq: number;
	readonly bindingId: string;
	readonly generation: number;
	readonly eventId: string;
	readonly kind: "event" | "contacts" | "parsed";
	readonly payloadJson: string;
	readonly createdAt: number;
}

export interface ListenerSessionRecord {
	readonly bindingId: string;
	readonly accountId: string;
	readonly hostId: string;
	readonly generation: number;
	readonly live: boolean;
	readonly cursor: string | null;
	readonly activeContactSnapshot: string | null;
	readonly updatedAt: number;
}

interface ContactSnapshotEntry {
	readonly bindingId: string;
	readonly snapshot: string;
	readonly digest: string;
	readonly since: number | null;
}

export interface FallbackRawRecord {
	readonly receipt: string;
	readonly bindingId: string;
	readonly generation: number;
	readonly platform: "slack" | "whatsapp";
	readonly sealedRequest: Uint8Array<ArrayBuffer>;
	readonly receivedAt: number;
	readonly forwardedAt: number | null;
}

export interface FallbackReservationRecord {
	readonly key: string;
	readonly bindingId: string;
	readonly generation: number;
	readonly cause: string;
	readonly operation: CarrierOperation;
	readonly state: "reserved" | "completed" | "failed";
	readonly result: CarrierResult | null;
	readonly createdAt: number;
	readonly updatedAt: number;
}

export interface ChannelStateSnapshot {
	bindings: Map<string, BindingRecord>;
	privateKeys: Map<string, Uint8Array<ArrayBuffer>>;
	identities: Map<string, IdentityRecord>;
	identityAliases: Map<string, string>;
	linkCodes: Map<string, LinkCodeRecord>;
	linkFailures: LinkFailureRecord[];
	strangers: Map<string, StrangerRecord>;
	routes: Map<string, RouteRecord>;
	conversations: Map<string, ConversationRecord>;
	contactPaths: Map<string, Set<string>>;
	bursts: Map<string, BurstRecord>;
	inboxParts: Map<string, InboxPartRecord>;
	intakeReceipts: Map<string, IntakeReceiptRecord>;
	intakeReplies: Map<string, IntakeReplyRecord>;
	homeReceipts: Map<string, HomeReceiptRecord>;
	hosts: Map<string, HostStateRecord>;
	moves: Map<string, MoveRecord>;
	eventSources: Map<string, string>;
	ambientOutbox: Map<string, AmbientEventOutboxRecord>;
	cards: Map<string, StoredCardRecord>;
	cardRoutes: Map<string, CardRouteRecord>;
	confirmationGroups: Map<string, ConfirmationGroupRecord>;
	confirmationParts: Map<string, ConfirmationPartRecord>;
	confirmationPartSeq: number;
	cardOutcomes: Map<string, CardOutcomeRecord>;
	cardEdits: Map<string, CardEditRecord>;
	cardAnswers: Map<string, CardAnswerJobRecord>;
	cardCopyResolutions: Map<string, CardCopyResolutionRecord>;
	interactions: Map<string, AuthoritativeInteractionRecord>;
	grantedAlwaysRules: Set<string>;
	outboxLedger: Map<string, OutboxLedgerRecord>;
	sentPlatformIds: Map<string, string>;
	deliveryErrors: Map<string, DeliveryErrorRecord>;
	listenerSendReceipts: Map<string, ListenerSendReceiptRecord>;
	waUsage: Map<string, number>;
	streams: Map<string, StreamRecord>;
	suggestedReplyKv: Map<string, SuggestedReplyKvRecord>;
	notifyPrefs: NotifyPrefsRecord;
	notices: Map<string, NoticeRecord>;
	noticeSeq: number;
	noticeGroups: Map<string, NoticeGroupRecord>;
	notifySpend: Map<string, number>;
	briefingOccurrences: Map<string, { readonly outboundId: string; readonly dispatchedAt: number }>;
	listenerSessions: Map<string, ListenerSessionRecord>;
	listenerQueue: ListenerQueuedFrameRecord[];
	listenerQueueSeq: number;
	contactSnapshots: Map<string, ContactSnapshotEntry>;
	fallbackRaw: Map<string, FallbackRawRecord>;
	fallbackReservations: Map<string, FallbackReservationRecord>;
	metaHandshakes: Set<string>;
}

export function createEmptyChannelState(): ChannelStateSnapshot {
	return {
		bindings: new Map(),
		privateKeys: new Map(),
		identities: new Map(),
		identityAliases: new Map(),
		linkCodes: new Map(),
		linkFailures: [],
		strangers: new Map(),
		routes: new Map(),
		conversations: new Map(),
		contactPaths: new Map(),
		bursts: new Map(),
		inboxParts: new Map(),
		intakeReceipts: new Map(),
		intakeReplies: new Map(),
		homeReceipts: new Map(),
		hosts: new Map(),
		moves: new Map(),
		eventSources: new Map(),
		ambientOutbox: new Map(),
		cards: new Map(),
		cardRoutes: new Map(),
		confirmationGroups: new Map(),
		confirmationParts: new Map(),
		confirmationPartSeq: 0,
		cardOutcomes: new Map(),
		cardEdits: new Map(),
		cardAnswers: new Map(),
		cardCopyResolutions: new Map(),
		interactions: new Map(),
		grantedAlwaysRules: new Set(),
		outboxLedger: new Map(),
		sentPlatformIds: new Map(),
		deliveryErrors: new Map(),
		listenerSendReceipts: new Map(),
		waUsage: new Map(),
		streams: new Map(),
		suggestedReplyKv: new Map(),
		notifyPrefs: {
			rev: 0,
			timezone: "UTC",
			quietHours: null,
			order: ["recent", "push"],
		},
		notices: new Map(),
		noticeSeq: 0,
		noticeGroups: new Map(),
		notifySpend: new Map(),
		briefingOccurrences: new Map(),
		listenerSessions: new Map(),
		listenerQueue: [],
		listenerQueueSeq: 0,
		contactSnapshots: new Map(),
		fallbackRaw: new Map(),
		fallbackReservations: new Map(),
		metaHandshakes: new Set(),
	};
}

function cloneChannelState(state: ChannelStateSnapshot): ChannelStateSnapshot {
	return structuredClone(state);
}

interface ChannelRetentionLimits {
	readonly maxAgeMs?: number;
	readonly maxIntakeReceipts?: number;
	readonly maxAmbientOutbox?: number;
}

interface ChannelPruneReport {
	readonly total: number;
	readonly intakeReceipts: number;
	readonly ambientOutbox: number;
	readonly inboxParts: number;
	readonly bursts: number;
	readonly homeReceipts: number;
	readonly intakeReplies: number;
}

export function applyBoundedRetentionCap(
	state: ChannelStateSnapshot,
	limits?: ChannelRetentionLimits,
): { readonly intakeReceipts: number; readonly ambientOutbox: number } {
	const maxReceipts = limits?.maxIntakeReceipts ?? CHANNEL_INTAKE_RECEIPTS_CAP;
	const maxAmbient = limits?.maxAmbientOutbox ?? CHANNEL_AMBIENT_OUTBOX_CAP;
	let prunedReceipts = 0;
	let prunedAmbient = 0;

	if (state.intakeReceipts.size > maxReceipts) {
		const excess = state.intakeReceipts.size - maxReceipts;
		const toDelete: string[] = [];
		for (const key of state.intakeReceipts.keys()) {
			toDelete.push(key);
			if (toDelete.length >= excess) break;
		}
		for (const key of toDelete) {
			if (state.intakeReceipts.delete(key)) prunedReceipts += 1;
		}
	}

	if (state.ambientOutbox.size > maxAmbient) {
		const excess = state.ambientOutbox.size - maxAmbient;
		const toDelete: string[] = [];
		for (const [key, row] of state.ambientOutbox) {
			if (row.state === "sent") {
				toDelete.push(key);
				if (toDelete.length >= excess) break;
			}
		}
		for (const key of toDelete) {
			if (state.ambientOutbox.delete(key)) prunedAmbient += 1;
		}
	}

	return { intakeReceipts: prunedReceipts, ambientOutbox: prunedAmbient };
}

export function pruneState(
	state: ChannelStateSnapshot,
	nowMs: number,
	limits?: ChannelRetentionLimits,
): ChannelPruneReport {
	const maxAgeMs = limits?.maxAgeMs ?? CHANNEL_STATE_RETENTION_MS;
	const cutoff = nowMs - maxAgeMs;
	let intakeReceipts = 0;
	let ambientOutbox = 0;
	let inboxParts = 0;
	let bursts = 0;
	let homeReceipts = 0;
	let intakeReplies = 0;

	for (const [key, row] of state.intakeReceipts) {
		if (row.at <= cutoff) {
			state.intakeReceipts.delete(key);
			intakeReceipts += 1;
		}
	}

	for (const [key, row] of state.ambientOutbox) {
		if (row.state === "sent" && row.createdAt <= cutoff) {
			state.ambientOutbox.delete(key);
			ambientOutbox += 1;
		}
	}

	for (const [key, row] of state.inboxParts) {
		if (
			(row.state === "delivered" || row.state === "consumed" || row.state === "failed") &&
			(row.consumedAt ?? row.deliveredAt ?? row.receivedAt) <= cutoff
		) {
			state.inboxParts.delete(key);
			inboxParts += 1;
		}
	}

	for (const [key, row] of state.bursts) {
		if (
			(row.state === "delivered" || row.state === "consumed" || row.state === "failed") &&
			row.openedAt <= cutoff
		) {
			state.bursts.delete(key);
			bursts += 1;
		}
	}

	for (const [key, row] of state.homeReceipts) {
		if (
			(row.state === "delivered" || row.state === "consumed" || row.state === "failed") &&
			row.updatedAt <= cutoff
		) {
			state.homeReceipts.delete(key);
			homeReceipts += 1;
		}
	}

	for (const [key, row] of state.intakeReplies) {
		if (row.state === "sent" && (row.sentAt ?? row.createdAt) <= cutoff) {
			state.intakeReplies.delete(key);
			intakeReplies += 1;
		}
	}

	const capped = applyBoundedRetentionCap(state, limits);
	intakeReceipts += capped.intakeReceipts;
	ambientOutbox += capped.ambientOutbox;

	return {
		total: intakeReceipts + ambientOutbox + inboxParts + bursts + homeReceipts + intakeReplies,
		intakeReceipts,
		ambientOutbox,
		inboxParts,
		bursts,
		homeReceipts,
		intakeReplies,
	};
}

export class OverlaySet<V> implements Set<V> {
	readonly adds = new Set<V>();
	readonly deletes = new Set<V>();
	cleared = false;
	private _size: number;

	constructor(readonly base: ReadonlySet<V>) {
		this._size = base.size;
	}

	get dirty(): boolean {
		return this.cleared || this.adds.size > 0 || this.deletes.size > 0;
	}

	get size(): number {
		return this._size;
	}

	has(value: V): boolean {
		if (this.adds.has(value)) return true;
		if (this.cleared || this.deletes.has(value)) return false;
		return this.base.has(value);
	}

	add(value: V): this {
		if (!this.has(value)) {
			this._size += 1;
			this.deletes.delete(value);
			if (this.cleared || !this.base.has(value)) {
				this.adds.add(value);
			}
		}
		return this;
	}

	delete(value: V): boolean {
		if (!this.has(value)) return false;
		this._size -= 1;
		this.adds.delete(value);
		if (!this.cleared && this.base.has(value)) {
			this.deletes.add(value);
		}
		return true;
	}

	clear(): void {
		if (this._size === 0 && !this.dirty) return;
		this.cleared = true;
		this.adds.clear();
		this.deletes.clear();
		this._size = 0;
	}

	*values(): SetIterator<V> {
		const initialAdds = this.adds.size > 0 ? [...this.adds] : null;
		if (!this.cleared) {
			for (const v of this.base) {
				if (!this.deletes.has(v) && !this.adds.has(v)) {
					yield v;
				}
			}
		}
		if (initialAdds) {
			for (const v of initialAdds) {
				if (this.adds.has(v)) {
					yield v;
				}
			}
		}
	}

	keys(): SetIterator<V> {
		return this.values();
	}

	*entries(): SetIterator<[V, V]> {
		for (const v of this.values()) yield [v, v];
	}

	forEach(callbackfn: (value: V, value2: V, set: Set<V>) => void, thisArg?: unknown): void {
		for (const v of this.values()) {
			callbackfn.call(thisArg, v, v, this);
		}
	}

	union<U>(other: ReadonlySetLike<U>): Set<V | U> {
		const out = new Set<V | U>(this.values());
		const iter = other.keys();
		for (let step = iter.next(); !step.done; step = iter.next()) {
			out.add(step.value);
		}
		return out;
	}

	intersection<U>(other: ReadonlySetLike<U>): Set<V & U> {
		const out = new Set<V & U>();
		const probe: ReadonlySetLike<unknown> = other;
		for (const v of this.values()) {
			if (probe.has(v)) out.add(v as V & U);
		}
		return out;
	}

	difference<U>(other: ReadonlySetLike<U>): Set<V> {
		const out = new Set<V>();
		const probe: ReadonlySetLike<unknown> = other;
		for (const v of this.values()) {
			if (!probe.has(v)) out.add(v);
		}
		return out;
	}

	symmetricDifference<U>(other: ReadonlySetLike<U>): Set<V | U> {
		const out = new Set<V | U>(this.values());
		const iter = other.keys();
		for (let step = iter.next(); !step.done; step = iter.next()) {
			if (out.has(step.value)) out.delete(step.value);
			else out.add(step.value);
		}
		return out;
	}

	isSubsetOf(other: ReadonlySetLike<unknown>): boolean {
		for (const v of this.values()) {
			if (!other.has(v)) return false;
		}
		return true;
	}

	isSupersetOf(other: ReadonlySetLike<unknown>): boolean {
		const iter = other.keys();
		for (let step = iter.next(); !step.done; step = iter.next()) {
			if (!this.has(step.value as V)) return false;
		}
		return true;
	}

	isDisjointFrom(other: ReadonlySetLike<unknown>): boolean {
		for (const v of this.values()) {
			if (other.has(v)) return false;
		}
		return true;
	}

	[Symbol.iterator](): SetIterator<V> {
		return this.values();
	}

	get [Symbol.toStringTag](): string {
		return "Set";
	}

	applyTo(target: Set<V>): void {
		if (this.cleared) {
			target.clear();
		} else {
			for (const v of this.deletes) {
				target.delete(v);
			}
		}
		for (const v of this.adds) {
			target.add(v);
		}
	}
}

export type ChannelMapField = {
	[K in keyof ChannelStateSnapshot]: ChannelStateSnapshot[K] extends Map<string, unknown>
		? K
		: never;
}[keyof ChannelStateSnapshot];

export type ChannelSetField = {
	[K in keyof ChannelStateSnapshot]: ChannelStateSnapshot[K] extends Set<string> ? K : never;
}[keyof ChannelStateSnapshot];

type ChannelArrayField = "linkFailures" | "listenerQueue";
type ChannelScalarField = "confirmationPartSeq" | "noticeSeq" | "listenerQueueSeq" | "notifyPrefs";

const MAP_FIELDS: ReadonlySet<string> = new Set<ChannelMapField>([
	"bindings",
	"privateKeys",
	"identities",
	"identityAliases",
	"linkCodes",
	"strangers",
	"routes",
	"conversations",
	"contactPaths",
	"bursts",
	"inboxParts",
	"intakeReceipts",
	"intakeReplies",
	"homeReceipts",
	"hosts",
	"moves",
	"eventSources",
	"ambientOutbox",
	"cards",
	"cardRoutes",
	"confirmationGroups",
	"confirmationParts",
	"cardOutcomes",
	"cardEdits",
	"cardAnswers",
	"cardCopyResolutions",
	"interactions",
	"outboxLedger",
	"sentPlatformIds",
	"deliveryErrors",
	"listenerSendReceipts",
	"waUsage",
	"streams",
	"suggestedReplyKv",
	"notices",
	"noticeGroups",
	"notifySpend",
	"briefingOccurrences",
	"listenerSessions",
	"contactSnapshots",
	"fallbackRaw",
	"fallbackReservations",
]);

const SET_FIELDS: ReadonlySet<string> = new Set<ChannelSetField>([
	"grantedAlwaysRules",
	"metaHandshakes",
]);

const ARRAY_FIELDS: ReadonlySet<string> = new Set<ChannelArrayField>([
	"linkFailures",
	"listenerQueue",
]);

const SCALAR_FIELDS: ReadonlySet<string> = new Set<ChannelScalarField>([
	"confirmationPartSeq",
	"noticeSeq",
	"listenerQueueSeq",
	"notifyPrefs",
]);

const ARRAY_MUTATORS: ReadonlySet<string | symbol> = new Set([
	"push",
	"pop",
	"shift",
	"unshift",
	"splice",
	"sort",
	"reverse",
	"fill",
	"copyWithin",
]);

export interface TrackedChannelTransaction {
	readonly working: ChannelStateSnapshot;
	readonly mapOverlays: ReadonlyMap<ChannelMapField, OverlayMap<string, unknown>>;
	readonly setOverlays: ReadonlyMap<ChannelSetField, OverlaySet<string>>;
	readonly dirtyArrays: ReadonlyMap<ChannelArrayField, unknown[]>;
	readonly dirtyScalars: ReadonlyMap<ChannelScalarField, unknown>;
	readonly replacedMaps: ReadonlyMap<ChannelMapField, Map<string, unknown>>;
	readonly replacedSets: ReadonlyMap<ChannelSetField, Set<string>>;
	readonly hasChanges: () => boolean;
	readonly workingMapSize: (field: ChannelMapField) => number;
	readonly commitToBase: () => void;
}

function wrapContactPathSet(
	key: string,
	value: Set<string>,
	overlay: OverlayMap<string, Set<string>>,
): Set<string> {
	const copy = new Set(value);
	const origAdd = copy.add.bind(copy);
	const origDelete = copy.delete.bind(copy);
	const origClear = copy.clear.bind(copy);
	copy.add = (item: string) => {
		const res = origAdd(item);
		overlay.set(key, copy);
		return res;
	};
	copy.delete = (item: string) => {
		const res = origDelete(item);
		if (res) overlay.set(key, copy);
		return res;
	};
	copy.clear = () => {
		origClear();
		overlay.set(key, copy);
	};
	return copy;
}

export function beginChannelTransaction(base: ChannelStateSnapshot): TrackedChannelTransaction {
	const mapOverlays = new Map<ChannelMapField, OverlayMap<string, unknown>>();
	const setOverlays = new Map<ChannelSetField, OverlaySet<string>>();
	const dirtyArrays = new Map<ChannelArrayField, unknown[]>();
	const arrayProxies = new Map<ChannelArrayField, unknown[]>();
	const dirtyScalars = new Map<ChannelScalarField, unknown>();
	const replacedMaps = new Map<ChannelMapField, Map<string, unknown>>();
	const replacedSets = new Map<ChannelSetField, Set<string>>();

	const getArrayProxy = (field: ChannelArrayField): unknown[] => {
		const existing = arrayProxies.get(field);
		if (existing) return existing;
		const ensureMutable = (): unknown[] => {
			let copy = dirtyArrays.get(field);
			if (!copy) {
				copy = [...(base[field] as unknown[])];
				dirtyArrays.set(field, copy);
			}
			return copy;
		};
		const proxy = new Proxy(base[field] as unknown[], {
			get(_target, prop, receiver) {
				const active = dirtyArrays.get(field) ?? (base[field] as unknown[]);
				if (ARRAY_MUTATORS.has(prop)) {
					const mutable = ensureMutable();
					const fn = Reflect.get(mutable, prop, mutable) as (...args: unknown[]) => unknown;
					return (...args: unknown[]) => fn.apply(mutable, args);
				}
				const val = Reflect.get(active, prop, active === _target ? receiver : active);
				return typeof val === "function" ? val.bind(active) : val;
			},
			set(_target, prop, value) {
				const mutable = ensureMutable();
				return Reflect.set(mutable, prop, value, mutable);
			},
			deleteProperty(_target, prop) {
				const mutable = ensureMutable();
				return Reflect.deleteProperty(mutable, prop);
			},
		});
		arrayProxies.set(field, proxy);
		return proxy;
	};

	const working = new Proxy(base, {
		get(target, prop) {
			if (typeof prop !== "string") {
				return Reflect.get(target, prop, target);
			}
			if (MAP_FIELDS.has(prop)) {
				const field = prop as ChannelMapField;
				const replaced = replacedMaps.get(field);
				if (replaced) return replaced;
				let overlay = mapOverlays.get(field);
				if (!overlay) {
					if (field === "contactPaths") {
						overlay = new OverlayMap<string, Set<string>>(
							target.contactPaths,
							wrapContactPathSet,
						) as OverlayMap<string, unknown>;
					} else {
						overlay = new OverlayMap<string, unknown>(
							target[field] as ReadonlyMap<string, unknown>,
						);
					}
					mapOverlays.set(field, overlay);
				}
				return overlay;
			}
			if (SET_FIELDS.has(prop)) {
				const field = prop as ChannelSetField;
				const replaced = replacedSets.get(field);
				if (replaced) return replaced;
				let overlay = setOverlays.get(field);
				if (!overlay) {
					overlay = new OverlaySet<string>(target[field] as ReadonlySet<string>);
					setOverlays.set(field, overlay);
				}
				return overlay;
			}
			if (ARRAY_FIELDS.has(prop)) {
				return getArrayProxy(prop as ChannelArrayField);
			}
			if (SCALAR_FIELDS.has(prop)) {
				const field = prop as ChannelScalarField;
				return dirtyScalars.has(field) ? dirtyScalars.get(field) : target[field];
			}
			return Reflect.get(target, prop, target);
		},
		set(target, prop, value) {
			if (typeof prop !== "string") {
				return Reflect.set(target, prop, value, target);
			}
			if (MAP_FIELDS.has(prop)) {
				const field = prop as ChannelMapField;
				mapOverlays.delete(field);
				replacedMaps.set(field, value as Map<string, unknown>);
				return true;
			}
			if (SET_FIELDS.has(prop)) {
				const field = prop as ChannelSetField;
				setOverlays.delete(field);
				replacedSets.set(field, value as Set<string>);
				return true;
			}
			if (ARRAY_FIELDS.has(prop)) {
				const field = prop as ChannelArrayField;
				dirtyArrays.set(field, [...(value as unknown[])]);
				return true;
			}
			if (SCALAR_FIELDS.has(prop)) {
				dirtyScalars.set(prop as ChannelScalarField, value);
				return true;
			}
			return Reflect.set(target, prop, value, target);
		},
	});

	const hasChanges = (): boolean => {
		if (
			dirtyArrays.size > 0 ||
			dirtyScalars.size > 0 ||
			replacedMaps.size > 0 ||
			replacedSets.size > 0
		) {
			return true;
		}
		for (const overlay of mapOverlays.values()) {
			if (overlay.dirty) return true;
		}
		for (const overlay of setOverlays.values()) {
			if (overlay.dirty) return true;
		}
		return false;
	};

	const workingMapSize = (field: ChannelMapField): number => {
		const replaced = replacedMaps.get(field);
		if (replaced) return replaced.size;
		const overlay = mapOverlays.get(field);
		if (overlay) return overlay.size;
		return (base[field] as ReadonlyMap<string, unknown>).size;
	};

	const commitToBase = (): void => {
		for (const [field, map] of replacedMaps) {
			Object.assign(base, { [field]: map });
		}
		for (const [field, overlay] of mapOverlays) {
			if (!overlay.dirty) continue;
			if (field === "contactPaths") {
				(overlay as OverlayMap<string, Set<string>>).applyTo(base.contactPaths, (s) => new Set(s));
			} else {
				overlay.applyTo(base[field] as Map<string, unknown>);
			}
		}
		for (const [field, set] of replacedSets) {
			Object.assign(base, { [field]: set });
		}
		for (const [field, overlay] of setOverlays) {
			if (!overlay.dirty) continue;
			overlay.applyTo(base[field] as Set<string>);
		}
		for (const [field, arr] of dirtyArrays) {
			Object.assign(base, { [field]: arr });
		}
		for (const [field, val] of dirtyScalars) {
			Object.assign(base, { [field]: val });
		}
	};

	return {
		working,
		mapOverlays,
		setOverlays,
		dirtyArrays,
		dirtyScalars,
		replacedMaps,
		replacedSets,
		hasChanges,
		workingMapSize,
		commitToBase,
	};
}

export interface ChannelStorageService {
	readonly transact: <A, E, R>(
		fn: (state: ChannelStateSnapshot) => Effect.Effect<A, E, R>,
	) => Effect.Effect<A, E | ChannelError, R>;
	readonly read: <A, E, R>(
		fn: (state: Readonly<ChannelStateSnapshot>) => Effect.Effect<A, E, R>,
	) => Effect.Effect<A, E | ChannelError, R>;
	readonly prune?: (
		limits?: ChannelRetentionLimits,
	) => Effect.Effect<ChannelPruneReport, ChannelError>;
}

export function makeInMemoryChannelStorage(initial?: ChannelStateSnapshot): ChannelStorageService {
	const current = initial ? cloneChannelState(initial) : createEmptyChannelState();
	const mutex = Semaphore.makeUnsafe(1);
	let lastAutoPruneAt: number | null = null;
	return {
		transact: <A, E, R>(fn: (state: ChannelStateSnapshot) => Effect.Effect<A, E, R>) =>
			// invariant(AD-32): serialize all transactions with Semaphore(1) and apply O(dirty) copy-on-write overlays atomically on commit
			mutex.withPermits(1)(
				Effect.gen(function* () {
					const nowMs = yield* Clock.currentTimeMillis;
					if (lastAutoPruneAt === null) {
						lastAutoPruneAt = nowMs;
					}
					const tx = beginChannelTransaction(current);
					const result = yield* fn(tx.working);
					if (tx.hasChanges()) {
						if (nowMs - lastAutoPruneAt >= CHANNEL_AUTO_PRUNE_INTERVAL_MS) {
							pruneState(tx.working, nowMs);
							lastAutoPruneAt = nowMs;
						} else if (
							tx.workingMapSize("intakeReceipts") > CHANNEL_INTAKE_RECEIPTS_CAP ||
							tx.workingMapSize("ambientOutbox") > CHANNEL_AMBIENT_OUTBOX_CAP
						) {
							applyBoundedRetentionCap(tx.working);
						}
						tx.commitToBase();
					}
					return result;
				}),
			),
		read: <A, E, R>(fn: (state: Readonly<ChannelStateSnapshot>) => Effect.Effect<A, E, R>) =>
			Effect.suspend(() => fn(current)),
		prune: (limits) =>
			mutex.withPermits(1)(
				Effect.gen(function* () {
					const nowMs = yield* Clock.currentTimeMillis;
					const tx = beginChannelTransaction(current);
					const report = pruneState(tx.working, nowMs, limits);
					if (tx.hasChanges()) {
						tx.commitToBase();
					}
					lastAutoPruneAt = nowMs;
					return report;
				}),
			),
	};
}

export const identityKey = (bindingId: string, platformUserId: string): string =>
	`${bindingId}\u001f${platformUserId}`;

export const aliasKey = (bindingId: string, alias: string): string => `${bindingId}\u001f${alias}`;

export const routeKey = (bindingId: string, matchKind: string, matchValue: string): string =>
	`${bindingId}\u001f${matchKind}\u001f${matchValue}`;

export const cardRouteKey = (threadId: string, requestId: string): string =>
	`${threadId}\u001f${requestId}`;

export const interactionKey = (threadId: string, interactionId: string): string =>
	`${threadId}\u001f${interactionId}`;

export const sentPlatformIdKey = (
	bindingId: string,
	conversationId: string,
	platformMessageId: string,
): string => `${bindingId}\u001f${conversationId}\u001f${platformMessageId}`;

export const waUsageKey = (phoneNumberId: string, month: string): string =>
	`${phoneNumberId}\u001f${month}`;

export const contactSnapshotKey = (bindingId: string, snapshot: string, digest: string): string =>
	`${bindingId}\u001f${snapshot}\u001f${digest}`;

export const listenerReceiptKey = (
	outboundId: string,
	bindingId: string,
	conversationId: string,
): string => `${outboundId}\u001f${bindingId}\u001f${conversationId}`;

export const fallbackReservationKey = (
	bindingId: string,
	generation: number,
	cause: string,
): string => `${bindingId}\u001f${generation}\u001f${cause}`;

export const cardCopyResolutionKey = (outboundId: string, revision: number): string =>
	`${outboundId}\u001f${revision}`;
