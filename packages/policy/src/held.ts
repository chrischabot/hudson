import type { Database } from "bun:sqlite";
import { BpBrowserRunParams, BpPageFact } from "@hudson/protocol/bp";
import {
	canonicalBytes,
	canonicalJson,
	type JsonValue,
	sha256Hex,
} from "@hudson/protocol/canonical";
import {
	type InteractionId,
	NonNegativeInt,
	type PreauthorisationId,
	ProjectId,
	StaffId,
} from "@hudson/protocol/ids";
import { stored } from "@hudson/protocol/schema";
import type { PurchaseView } from "@hudson/shared/conversation";
import { encodeUlidAt } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { computeActionDigest } from "./classify.ts";
import { derivePolicyEffectKey, type EffectReplay } from "./effect.ts";
import type { PaymentTerms } from "./spend.ts";
import {
	type MoneyAmount,
	MoneyAmountSchema,
	type PolicyRule,
	type Preauthorisation,
	PreauthorisationSchema,
	type Preview,
	type Refusal,
	type SpendTotal,
	SpendTotalSchema,
} from "./types.ts";

const HELD_DEFAULT_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const OPEN_PAGE_SIZE = 200;

const HELD_STATUSES = ["open", "allowed", "denied", "expired", "cancelled"] as const;
type HeldStatus = (typeof HELD_STATUSES)[number];
const HELD_DECISIONS = ["allow_once", "allow_always", "deny"] as const;
type HeldDecisionKind = (typeof HELD_DECISIONS)[number];
const HeldDecisionKindSchema = Schema.Literals(HELD_DECISIONS);

const ROLE_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/u;
const RoleNameSchema = Schema.String.pipe(Schema.check(Schema.isPattern(ROLE_NAME_RE)));

type HeldConfirmationWhy =
	| "owner_rule"
	| "payment"
	| "new_contact"
	| "email"
	| "risky"
	| "unchecked";

export interface HeldConfirmCard extends Pick<Preview, "title" | "fields"> {
	readonly why: HeldConfirmationWhy;
	readonly reason: string;
	readonly text?: string;
	readonly purchase?: PurchaseView;
	readonly rule?: { readonly id: string; readonly name: string };
	readonly allowAlways?: { readonly label: string; readonly preauth: Preauthorisation };
}

export interface HeldApprovalSource {
	readonly authorisedBy: InteractionId;
	readonly answeredBy: string;
	readonly answeredVia: string;
	readonly answeredAt: number;
}

export interface HeldCall {
	readonly thread: string;
	readonly agent: string;
	readonly tool: string;
	readonly args: JsonValue;
	readonly normalised: JsonValue;
	readonly digest: string;
	readonly effectKey: string;
	readonly confirmation?: InteractionId;
	readonly approval?: HeldApprovalSource;
	readonly purchase?: PurchaseView;
	readonly payment?: PaymentTerms;
	readonly replay: EffectReplay;
	readonly caller?: "model" | "tool";
	readonly callId: string;
	readonly conversation: number;
	readonly task: number;
}

interface HeldActor {
	readonly by: string;
	readonly via: string;
}

interface HeldAnswerInput {
	readonly id: InteractionId;
	readonly revision: number;
	readonly requestId: string;
	readonly answer: HeldDecisionKind;
	readonly note?: string;
}

interface HeldApprovalResolution {
	readonly kind: "approval";
	readonly decision: HeldDecisionKind;
	readonly note?: string;
}

interface HeldSpendReservation {
	readonly effectKey: string;
	readonly reservationToken: string;
}

export interface HeldRecord {
	readonly id: InteractionId;
	readonly threadId: string;
	readonly conversationId: number;
	readonly taskId: number;
	readonly toolCallId: string;
	readonly status: HeldStatus;
	readonly revision: number;
	readonly call: HeldCall;
	readonly card: HeldConfirmCard;
	readonly payloadDigest: string;
	readonly questionDigest: string;
	readonly createdMs: number;
	readonly expiresMs: number;
	readonly preauth?: Preauthorisation;
	readonly spendEffectKey?: string;
	readonly reservationToken?: string;
	readonly resolution?: HeldApprovalResolution;
	readonly cancelReason?: string;
	readonly resolvedBy?: string;
	readonly resolvedVia?: string;
	readonly resolvedMs?: number;
	readonly answerId?: string;
	readonly deliveredMs?: number;
}

type HeldResolveOutcome =
	| {
			readonly applied: true;
			readonly duplicate: boolean;
			readonly status: HeldStatus;
			readonly revision: number;
			readonly record: HeldRecord;
			readonly grantedPreauth?: Preauthorisation;
	  }
	| {
			readonly applied: false;
			readonly reason: "stale" | "already_resolved" | "not_found" | "unavailable_preauth";
			readonly status?: HeldStatus;
			readonly revision?: number;
			readonly record?: HeldRecord;
	  };

export type HeldWaitResult =
	| {
			readonly status: "allowed";
			readonly decision: "allow_once" | "allow_always";
			readonly record: HeldRecord;
			readonly grantedPreauth?: Preauthorisation;
	  }
	| {
			readonly status: "denied" | "expired" | "cancelled";
			readonly note?: string;
			readonly record: HeldRecord;
	  };

export class HeldError extends Schema.TaggedError<HeldError>()("HeldError", {
	code: Schema.Literals([
		"invalid_call",
		"invalid_decision",
		"invalid_actor",
		"digest_mismatch",
		"payload_tampered",
		"not_found",
		"unavailable_standing_auth",
		"aborted",
		"storage_error",
		"shutdown",
	]),
	message: Schema.String,
}) {}

type QuotedRule = Pick<PolicyRule, "id" | "statement">;
type ApprovalRefusalPayload = {
	readonly confirmation: InteractionId;
	readonly rule?: QuotedRule;
	readonly note?: string;
};

type PolicyResultInput =
	| { readonly code: "guard_never"; readonly rule: string }
	| { readonly code: "owner_rule"; readonly rule: QuotedRule }
	| ({ readonly code: "approval_declined" } & ApprovalRefusalPayload)
	| ({ readonly code: "approval_expired" } & ApprovalRefusalPayload)
	| { readonly code: "access_fixed" }
	| { readonly code: "owner_only" }
	| { readonly code: "secret_unavailable" }
	| { readonly code: "held"; readonly confirmation: InteractionId };

interface RenderedPolicyResult {
	readonly output: readonly { readonly type: "text"; readonly text: string }[];
	readonly isError: boolean;
	readonly details:
		| (Refusal & { readonly confirmation?: InteractionId })
		| { readonly applied: false; readonly code: "access_fixed" | "owner_only" }
		| { readonly ok: false; readonly code: "secret_unavailable" }
		| { readonly held: { readonly confirmation: InteractionId } }
		| { readonly cancelled: { readonly confirmation: InteractionId; readonly note?: string } };
}

function endQuote(text: string): string {
	return /[.!?…]$/u.test(text.trimEnd()) ? `“${text}”` : `“${text}”.`;
}

export function renderPolicyResult(result: PolicyResultInput): RenderedPolicyResult {
	const textOut = (text: string) => [{ type: "text" as const, text }];
	switch (result.code) {
		case "guard_never": {
			const hint = "Owner can run it directly.";
			const details: Refusal = {
				ok: false,
				code: result.code,
				rule: result.rule,
				message: `Blocked by never list. ${hint}`,
				hint,
			};
			return { output: textOut(details.message), isError: true, details };
		}
		case "owner_rule": {
			const hint = "Owner can remove this rule in settings or chat.";
			const details: Refusal = {
				ok: false,
				code: result.code,
				rule: result.rule.id,
				message: `Blocked by owner rule ${endQuote(result.rule.statement)} ${hint}`,
				hint,
			};
			return { output: textOut(details.message), isError: true, details };
		}
		case "approval_declined":
		case "approval_expired": {
			const summary =
				result.code === "approval_declined"
					? "Owner declined this call."
					: "Confirmation expired after 7 days.";
			const quote = result.note
				? `Note: ${endQuote(result.note)}`
				: result.rule
					? `Rule: ${endQuote(result.rule.statement)}`
					: undefined;
			const message = quote !== undefined ? `${summary} ${quote}` : summary;
			const details: Refusal & { readonly confirmation: InteractionId } = {
				ok: false,
				code: result.code,
				...(result.rule !== undefined ? { rule: result.rule.id } : {}),
				message,
				hint: "Continue other work.",
				confirmation: result.confirmation,
			};
			return { output: textOut(message), isError: true, details };
		}
		case "access_fixed":
		case "owner_only":
			return {
				output: textOut(
					result.code === "access_fixed"
						? "Access level is fixed; only the owner can change it."
						: "Requires explicit owner request.",
				),
				isError: true,
				details: { applied: false, code: result.code },
			};
		case "secret_unavailable":
			return {
				output: textOut("Secret unavailable in this host's vault."),
				isError: true,
				details: { ok: false, code: result.code },
			};
		case "held":
			return {
				output: textOut("Awaiting owner confirmation; continue other work until resolved."),
				isError: false,
				details: { held: { confirmation: result.confirmation } },
			};
	}
}

export function renderCancelledHoldResult(
	confirmation: InteractionId,
	note?: string,
): RenderedPolicyResult {
	const message = note
		? `The held confirmation was cancelled: ${note}`
		: "The held confirmation was cancelled.";
	return {
		output: [{ type: "text", text: message }],
		isError: true,
		details: {
			cancelled: {
				confirmation,
				...(note !== undefined ? { note } : {}),
			},
		},
	};
}

const HireNoticeSelectionSchema = stored({
	projectId: ProjectId,
	staffId: StaffId,
	noticeId: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
	indices: Schema.optionalKey(Schema.Array(NonNegativeInt)),
});
export type HireNoticeSelection = Schema.Schema.Type<typeof HireNoticeSelectionSchema>;

const HireRequestTermSchema = Schema.Union([
	stored({
		kind: Schema.Literal("spend"),
		statement: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
		merchants: Schema.optionalKey(Schema.Array(Schema.String)),
		perAction: Schema.optionalKey(MoneyAmountSchema),
		total: Schema.optionalKey(SpendTotalSchema),
	}),
	stored({
		kind: Schema.Literal("send"),
		statement: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
		channel: Schema.optionalKey(Schema.String),
		recipients: Schema.optionalKey(Schema.Array(Schema.String)),
	}),
]);

const HireRecordSchema = stored({
	source: stored({
		kind: Schema.Literal("hire_notice"),
		projectId: ProjectId,
		staffId: StaffId,
		noticeId: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
	}),
	scope: stored({
		kind: Schema.Literal("role"),
		project: ProjectId,
		role: RoleNameSchema,
	}),
	requests: Schema.Array(HireRequestTermSchema).pipe(Schema.check(Schema.isMinLength(1))),
});

export type HireGrantTerm =
	| {
			readonly kind: "spend";
			readonly statement: string;
			readonly scope: {
				readonly kind: "role";
				readonly project: typeof ProjectId.Type;
				readonly role: string;
			};
			readonly source: {
				readonly kind: "hire_notice";
				readonly projectId: typeof ProjectId.Type;
				readonly staffId: typeof StaffId.Type;
				readonly noticeId: string;
			};
			readonly merchants?: readonly string[];
			readonly perAction?: MoneyAmount;
			readonly total?: SpendTotal;
	  }
	| {
			readonly kind: "send";
			readonly statement: string;
			readonly scope: {
				readonly kind: "role";
				readonly project: typeof ProjectId.Type;
				readonly role: string;
			};
			readonly source: {
				readonly kind: "hire_notice";
				readonly projectId: typeof ProjectId.Type;
				readonly staffId: typeof StaffId.Type;
				readonly noticeId: string;
			};
			readonly channel?: string;
			readonly recipients?: readonly string[];
	  };

export function hireGrantTerms(
	ref: HireNoticeSelection,
	value: unknown,
): readonly HireGrantTerm[] | undefined {
	let record: Schema.Schema.Type<typeof HireRecordSchema>;
	try {
		record = Schema.decodeUnknownSync(HireRecordSchema)(value);
	} catch {
		return undefined;
	}
	const { source, scope, requests } = record;
	if (
		source.projectId !== ref.projectId ||
		source.staffId !== ref.staffId ||
		source.noticeId !== ref.noticeId ||
		scope.project !== ref.projectId
	) {
		return undefined;
	}
	if (ref.indices?.some((index) => index >= requests.length)) return undefined;
	const selected = ref.indices !== undefined ? new Set(ref.indices) : undefined;
	return requests
		.filter((_req, index) => selected === undefined || selected.has(index))
		.map((req): HireGrantTerm => {
			if (req.kind === "spend") {
				return {
					kind: "spend",
					statement: req.statement,
					scope,
					source,
					...(req.merchants !== undefined ? { merchants: req.merchants } : {}),
					...(req.perAction !== undefined ? { perAction: req.perAction } : {}),
					...(req.total !== undefined ? { total: req.total } : {}),
				};
			}
			return {
				kind: "send",
				statement: req.statement,
				scope,
				source,
				...(req.channel !== undefined ? { channel: req.channel } : {}),
				...(req.recipients !== undefined ? { recipients: req.recipients } : {}),
			};
		});
}

function mintPrefixedUlid(prefix: string, timestampMs: number): string {
	return `${prefix}${encodeUlidAt(timestampMs)}`;
}

export function authoriseHireRequests(
	existing: readonly Preauthorisation[],
	terms: readonly HireGrantTerm[],
	nowMs: number,
): readonly Preauthorisation[] {
	const present = new Set(
		existing
			.filter((grant) => grant.source.kind === "hire_notice")
			.map(({ id: _id, createdAt: _createdAt, ...rest }) => canonicalJson(rest)),
	);
	const createdAt = new Date(nowMs).toISOString();
	const grants: Preauthorisation[] = [...existing];
	for (const item of terms) {
		const key = canonicalJson(item);
		if (present.has(key)) continue;
		grants.push({
			...item,
			id: mintPrefixedUlid("pa_", nowMs) as PreauthorisationId,
			createdAt,
		});
		present.add(key);
	}
	return grants;
}

const BrowserBoundarySchema = Schema.Struct({
	request: BpBrowserRunParams,
	index: NonNegativeInt,
	sessionId: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
	fact: BpPageFact,
});

function advancesBrowserBatch(previous: HeldCall, next: HeldCall): boolean {
	if (previous.tool !== "browser" || next.tool !== "browser") return false;
	let before: Schema.Schema.Type<typeof BrowserBoundarySchema>;
	let after: Schema.Schema.Type<typeof BrowserBoundarySchema>;
	try {
		before = Schema.decodeUnknownSync(BrowserBoundarySchema)(previous.normalised);
		after = Schema.decodeUnknownSync(BrowserBoundarySchema)(next.normalised);
	} catch {
		return false;
	}
	return (
		before.sessionId === after.sessionId &&
		before.request.threadId === next.thread &&
		before.request.resumeAfter === undefined &&
		before.index < after.index &&
		after.index < after.request.commands.length &&
		canonicalJson(before.request) === canonicalJson(after.request)
	);
}

function storedApprovalResolution(raw: string | null): HeldApprovalResolution | undefined {
	if (raw === null) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (record.kind === "cancel") return undefined;
	const decision = "decision" in record ? record.decision : record.answer;
	if (decision !== "allow_once" && decision !== "allow_always" && decision !== "deny") {
		return undefined;
	}
	const note = typeof record.note === "string" ? record.note : undefined;
	return {
		kind: "approval",
		decision,
		...(note !== undefined ? { note } : {}),
	};
}

function storedCancelReason(raw: string | null): string | undefined {
	if (raw === null) return undefined;
	try {
		const value: unknown = JSON.parse(raw);
		if (value !== null && typeof value === "object" && !Array.isArray(value)) {
			const record = value as Record<string, unknown>;
			if (record.kind === "cancel" && typeof record.note === "string") {
				return record.note;
			}
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function verifyHeldCallIdentity(call: HeldCall): void {
	const expectedDigest = computeActionDigest(call.tool, call.normalised, {
		thread: call.thread,
		conversation: String(call.conversation),
		agent: call.agent,
	}).digest;
	const expectedEffectKey = derivePolicyEffectKey(call.thread, String(call.task), expectedDigest);
	if (call.digest !== expectedDigest || call.effectKey !== expectedEffectKey) {
		throw new HeldError({
			code: "digest_mismatch",
			message: "Held action identity does not match its original call.",
		});
	}
}

const HELD_SQL_SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS policy_held_calls (
	id TEXT PRIMARY KEY NOT NULL,
	thread_id TEXT NOT NULL,
	conversation_id INTEGER NOT NULL,
	task_id INTEGER NOT NULL,
	tool_call_id TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('open', 'allowed', 'denied', 'expired', 'cancelled')),
	revision INTEGER NOT NULL CHECK (revision >= 1),
	call_json TEXT NOT NULL,
	payload_json TEXT NOT NULL,
	payload_digest TEXT NOT NULL,
	question_digest TEXT NOT NULL,
	preauth_json TEXT,
	spend_effect_key TEXT,
	reservation_token TEXT,
	created_ms INTEGER NOT NULL,
	expires_ms INTEGER NOT NULL,
	resolution_json TEXT,
	resolved_by TEXT,
	resolved_via TEXT,
	resolved_ms INTEGER,
	answer_id TEXT,
	delivered_ms INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS idx_policy_held_calls_open
	ON policy_held_calls (status, expires_ms);

CREATE INDEX IF NOT EXISTS idx_policy_held_calls_call
	ON policy_held_calls (thread_id, conversation_id, task_id, tool_call_id, created_ms DESC);

CREATE INDEX IF NOT EXISTS idx_policy_held_calls_thread
	ON policy_held_calls (thread_id, status, created_ms ASC);
`;

export function ensureHeldSchema(db: Database): void {
	db.exec(HELD_SQL_SCHEMA_V1);
}

interface HeldRow {
	readonly id: string;
	readonly thread_id: string;
	readonly conversation_id: number;
	readonly task_id: number;
	readonly tool_call_id: string;
	readonly status: HeldStatus;
	readonly revision: number;
	readonly call_json: string;
	readonly payload_json: string;
	readonly payload_digest: string;
	readonly question_digest: string;
	readonly preauth_json: string | null;
	readonly spend_effect_key: string | null;
	readonly reservation_token: string | null;
	readonly created_ms: number;
	readonly expires_ms: number;
	readonly resolution_json: string | null;
	readonly resolved_by: string | null;
	readonly resolved_via: string | null;
	readonly resolved_ms: number | null;
	readonly answer_id: string | null;
	readonly delivered_ms: number | null;
}

function decodeAndVerifyHeldRow(row: HeldRow, verifyIntegrity: boolean): HeldRecord {
	if (verifyIntegrity) {
		const expectedPayloadDigest = sha256Hex(canonicalBytes(row.payload_json));
		if (expectedPayloadDigest !== row.payload_digest) {
			throw new HeldError({
				code: "payload_tampered",
				message: "Stored approval card digest mismatch.",
			});
		}
	}
	let call: HeldCall;
	let parsedPayload:
		| {
				readonly confirm?: HeldConfirmCard;
				readonly suggestedPreauth?: unknown;
				readonly payment?: {
					readonly effectKey: string;
					readonly terms: PaymentTerms;
				};
		  }
		| HeldConfirmCard;
	try {
		call = JSON.parse(row.call_json) as HeldCall;
		parsedPayload = JSON.parse(row.payload_json) as
			| {
					readonly confirm?: HeldConfirmCard;
					readonly suggestedPreauth?: unknown;
					readonly payment?: {
						readonly effectKey: string;
						readonly terms: PaymentTerms;
					};
			  }
			| HeldConfirmCard;
	} catch {
		throw new HeldError({
			code: "payload_tampered",
			message: "Stored held call contains corrupt JSON.",
		});
	}
	if (verifyIntegrity) {
		if (call.digest !== row.question_digest) {
			throw new HeldError({
				code: "payload_tampered",
				message: "Stored held call digest disagrees with question_digest.",
			});
		}
		verifyHeldCallIdentity(call);
		// invariant(L2-B3): call_json payment terms must match the digest-covered payload_json payment terms
		const payloadPayment = "payment" in parsedPayload ? parsedPayload.payment : undefined;
		if (call.payment !== undefined) {
			if (
				payloadPayment === undefined ||
				payloadPayment.effectKey !== call.effectKey ||
				canonicalJson(payloadPayment.terms) !== canonicalJson(call.payment)
			) {
				throw new HeldError({
					code: "payload_tampered",
					message: "Stored held call payment disagrees with digest-covered payload.",
				});
			}
		} else if (payloadPayment !== undefined) {
			throw new HeldError({
				code: "payload_tampered",
				message: "Digest-covered payment present without matching held call payment.",
			});
		}
	}
	const card: HeldConfirmCard =
		"confirm" in parsedPayload && parsedPayload.confirm !== undefined
			? parsedPayload.confirm
			: (parsedPayload as HeldConfirmCard);

	let preauth: Preauthorisation | undefined;
	const suggestedRaw =
		"suggestedPreauth" in parsedPayload ? parsedPayload.suggestedPreauth : undefined;
	if (suggestedRaw !== undefined) {
		preauth = Schema.decodeUnknownSync(PreauthorisationSchema)(suggestedRaw) as Preauthorisation;
		if (verifyIntegrity) {
			if (preauth.source.kind !== "card" || preauth.source.interaction !== row.id) {
				throw new HeldError({
					code: "payload_tampered",
					message: "Stored standing grant provenance does not match interaction.",
				});
			}
			if (row.preauth_json !== null && canonicalJson(preauth) !== row.preauth_json) {
				throw new HeldError({
					code: "payload_tampered",
					message: "Stored preauth_json disagrees with digest-covered payload.",
				});
			}
		}
	} else if (row.preauth_json !== null) {
		if (verifyIntegrity) {
			throw new HeldError({
				code: "payload_tampered",
				message: "Uncovered preauth_json present without digest-covered suggestedPreauth.",
			});
		}
		preauth = Schema.decodeUnknownSync(PreauthorisationSchema)(
			JSON.parse(row.preauth_json),
		) as Preauthorisation;
	}

	const resolution = storedApprovalResolution(row.resolution_json);
	const cancelReason = storedCancelReason(row.resolution_json);
	return {
		id: row.id as InteractionId,
		threadId: row.thread_id,
		conversationId: row.conversation_id,
		taskId: row.task_id,
		toolCallId: row.tool_call_id,
		status: row.status,
		revision: row.revision,
		call,
		card,
		payloadDigest: row.payload_digest,
		questionDigest: row.question_digest,
		createdMs: row.created_ms,
		expiresMs: row.expires_ms,
		...(preauth !== undefined ? { preauth } : {}),
		...(row.spend_effect_key !== null ? { spendEffectKey: row.spend_effect_key } : {}),
		...(row.reservation_token !== null ? { reservationToken: row.reservation_token } : {}),
		...(resolution !== undefined ? { resolution } : {}),
		...(cancelReason !== undefined ? { cancelReason } : {}),
		...(row.resolved_by !== null ? { resolvedBy: row.resolved_by } : {}),
		...(row.resolved_via !== null ? { resolvedVia: row.resolved_via } : {}),
		...(row.resolved_ms !== null ? { resolvedMs: row.resolved_ms } : {}),
		...(row.answer_id !== null ? { answerId: row.answer_id } : {}),
		...(row.delivered_ms !== null ? { deliveredMs: row.delivered_ms } : {}),
	};
}

export function verifyHeldRowInTx(db: Database, id: InteractionId): HeldRecord | undefined {
	const row = db.query<HeldRow, [string]>("SELECT * FROM policy_held_calls WHERE id = ?").get(id);
	if (!row) return undefined;
	return decodeAndVerifyHeldRow(row, true);
}

function recordToWaitResult(record: HeldRecord, grantedPreauth?: Preauthorisation): HeldWaitResult {
	if (record.status === "open") {
		throw new HeldError({
			code: "storage_error",
			message: `Cannot build wait result for open held call ${record.id}.`,
		});
	}
	if (record.status === "allowed") {
		const decision = record.resolution?.decision === "allow_always" ? "allow_always" : "allow_once";
		return {
			status: "allowed",
			decision,
			record,
			...(grantedPreauth !== undefined
				? { grantedPreauth }
				: record.preauth !== undefined && decision === "allow_always"
					? { grantedPreauth: record.preauth }
					: {}),
		};
	}
	const note = record.resolution?.note ?? record.cancelReason;
	return {
		status: record.status,
		...(note !== undefined ? { note } : {}),
		record,
	};
}

export interface PolicyHeldService {
	readonly createHold: (
		call: HeldCall,
		card: HeldConfirmCard,
		options?: {
			readonly expiresMs?: number;
			readonly spendReservation?: HeldSpendReservation;
		},
	) => Effect.Effect<
		{ readonly record: HeldRecord; readonly result: RenderedPolicyResult },
		HeldError
	>;
	readonly holdAndWait: (
		call: HeldCall,
		card: HeldConfirmCard,
		options?: {
			readonly expiresMs?: number;
			readonly signal?: AbortSignal;
			readonly spendReservation?: HeldSpendReservation;
		},
	) => Effect.Effect<HeldWaitResult, HeldError>;
	readonly waitFor: (
		id: InteractionId,
		signal?: AbortSignal,
	) => Effect.Effect<HeldWaitResult, HeldError>;
	readonly answer: (
		input: HeldAnswerInput,
		actor: HeldActor,
	) => Effect.Effect<HeldResolveOutcome, HeldError>;
	readonly expire: (
		id: InteractionId,
		revision?: number,
	) => Effect.Effect<HeldResolveOutcome, HeldError>;
	readonly expireDue: () => Effect.Effect<readonly HeldRecord[], HeldError>;
	readonly cancel: (
		id: InteractionId,
		reason?: string,
	) => Effect.Effect<HeldResolveOutcome, HeldError>;
	readonly markDelivered: (
		id: InteractionId,
		revision: number,
	) => Effect.Effect<boolean, HeldError>;
	readonly get: (id: InteractionId) => Effect.Effect<Option.Option<HeldRecord>, HeldError>;
	readonly listOpen: (threadId?: string) => Effect.Effect<readonly HeldRecord[], HeldError>;
	readonly nextExpiryMs: Effect.Effect<Option.Option<number>, HeldError>;
	readonly dispose: Effect.Effect<void>;
}

interface PolicyHeldConfig {
	readonly db: Database;
	readonly defaultExpiryMs?: number;
	readonly onOpenHoldChanged?: () => void;
	readonly onHoldResolvedInTx?: (db: Database, record: HeldRecord) => void;
	readonly onReleaseUnadoptedSpendInTx?: (db: Database, reservation: HeldSpendReservation) => void;
	readonly onHoldResolved?: (record: HeldRecord) => Effect.Effect<void, HeldError>;
	readonly onStandingGrantInTx?: (
		db: Database,
		grant: Preauthorisation,
		cause: InteractionId,
		nowMs: number,
	) => void;
	readonly onStandingGrant?: (
		grant: Preauthorisation,
		cause: InteractionId,
	) => Effect.Effect<void, HeldError>;
}

export function makePolicyHeldService(config: PolicyHeldConfig): Effect.Effect<PolicyHeldService> {
	return Effect.gen(function* () {
		const { db } = config;
		ensureHeldSchema(db);
		const defaultExpiryMs = config.defaultExpiryMs ?? HELD_DEFAULT_EXPIRY_MS;

		const selectByIdStmt = db.prepare<HeldRow, [string]>(
			"SELECT * FROM policy_held_calls WHERE id = ?",
		);
		const selectAllForCallStmt = db.prepare<HeldRow, [string, number, number, string]>(
			"SELECT * FROM policy_held_calls WHERE thread_id = ? AND conversation_id = ? AND task_id = ? AND tool_call_id = ? ORDER BY created_ms DESC, id DESC",
		);
		const insertHoldStmt = db.prepare<
			unknown,
			[
				string,
				string,
				number,
				number,
				string,
				string,
				string,
				string,
				string,
				string | null,
				string | null,
				string | null,
				number,
				number,
			]
		>(
			"INSERT INTO policy_held_calls (id, thread_id, conversation_id, task_id, tool_call_id, status, revision, call_json, payload_json, payload_digest, question_digest, preauth_json, spend_effect_key, reservation_token, created_ms, expires_ms) VALUES (?, ?, ?, ?, ?, 'open', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		);
		const updateReservationStmt = db.prepare<unknown, [string, string, string]>(
			"UPDATE policy_held_calls SET spend_effect_key = ?, reservation_token = ? WHERE id = ? AND status = 'open'",
		);
		const casResolveStmt = db.prepare<
			unknown,
			[HeldStatus, string | null, string, string, number, string, number | null, string, number]
		>(
			"UPDATE policy_held_calls SET status = ?, revision = revision + 1, resolution_json = ?, resolved_by = ?, resolved_via = ?, resolved_ms = ?, answer_id = ?, delivered_ms = ? WHERE id = ? AND revision = ? AND status = 'open'",
		);
		const markDeliveredStmt = db.prepare<unknown, [number, string, number]>(
			"UPDATE policy_held_calls SET delivered_ms = ? WHERE id = ? AND revision = ? AND status = 'allowed' AND delivered_ms IS NULL",
		);
		const listOpenPageStmt = db.prepare<
			{ id: string; created_ms: number },
			[number, number, string, number]
		>(
			"SELECT id, created_ms FROM policy_held_calls WHERE status = 'open' AND (created_ms > ? OR (created_ms = ? AND id > ?)) ORDER BY created_ms ASC, id ASC LIMIT ?",
		);
		const listOpenAllStmt = db.prepare<HeldRow, []>(
			"SELECT * FROM policy_held_calls WHERE status = 'open' ORDER BY created_ms ASC, id ASC",
		);
		const listOpenThreadStmt = db.prepare<HeldRow, [string]>(
			"SELECT * FROM policy_held_calls WHERE status = 'open' AND thread_id = ? ORDER BY created_ms ASC, id ASC",
		);
		const selectNextExpiryStmt = db.prepare<{ min_exp: number | null }, []>(
			"SELECT MIN(expires_ms) AS min_exp FROM policy_held_calls WHERE status = 'open'",
		);
		const listDueStmt = db.prepare<HeldRow, [number]>(
			"SELECT * FROM policy_held_calls WHERE status = 'open' AND expires_ms <= ? ORDER BY expires_ms ASC, id ASC",
		);

		const waiters = new Map<InteractionId, Deferred.Deferred<HeldWaitResult, HeldError>>();
		let disposed = false;

		let cursorCreated = -1;
		let cursorId = "";
		for (;;) {
			const page = listOpenPageStmt.all(cursorCreated, cursorCreated, cursorId, OPEN_PAGE_SIZE);
			if (page.length === 0) break;
			for (const row of page) {
				const deferred = yield* Deferred.make<HeldWaitResult, HeldError>();
				waiters.set(row.id as InteractionId, deferred);
				cursorCreated = row.created_ms;
				cursorId = row.id;
			}
			if (page.length < OPEN_PAGE_SIZE) break;
		}

		const ensureWaiter = (
			id: InteractionId,
		): Effect.Effect<Deferred.Deferred<HeldWaitResult, HeldError>, HeldError> =>
			Effect.gen(function* () {
				if (disposed) {
					return yield* new HeldError({
						code: "shutdown",
						message: "Policy held store shutting down",
					});
				}
				const existing = waiters.get(id);
				if (existing !== undefined) return existing;
				const created = yield* Deferred.make<HeldWaitResult, HeldError>();
				waiters.set(id, created);
				return created;
			});

		const wakeWaiter = (id: InteractionId, result: HeldWaitResult): Effect.Effect<void> =>
			Effect.uninterruptible(
				Effect.gen(function* () {
					const deferred = waiters.get(id);
					if (deferred !== undefined) {
						yield* Deferred.succeed(deferred, result);
						waiters.delete(id);
					}
				}),
			);

		const createHold: PolicyHeldService["createHold"] = (call, card, options) =>
			Effect.gen(function* () {
				if (disposed) {
					return yield* new HeldError({
						code: "shutdown",
						message: "Policy held store shutting down",
					});
				}
				yield* Effect.try({
					try: () => verifyHeldCallIdentity(call),
					catch: (error) =>
						error instanceof HeldError
							? error
							: new HeldError({
									code: "invalid_call",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
				const nowMs = yield* Clock.currentTimeMillis;

				const created = yield* Effect.try({
					try: () =>
						db
							.transaction(
								(): { readonly record: HeldRecord; readonly result: RenderedPolicyResult } => {
									const existingRows = selectAllForCallStmt.all(
										call.thread,
										call.conversation,
										call.task,
										call.callId,
									);
									let existing: HeldRow | undefined;
									if (call.tool === "browser" && existingRows.length > 0) {
										existing = existingRows.find((r) => r.question_digest === call.digest);
										if (existing === undefined) {
											for (const row of existingRows) {
												const prev = decodeAndVerifyHeldRow(row, true);
												if (
													prev.status !== "allowed" ||
													prev.call.digest !== row.question_digest ||
													!advancesBrowserBatch(prev.call, call)
												) {
													throw new HeldError({
														code: "digest_mismatch",
														message: "Original call changed on retry.",
													});
												}
											}
										}
									} else {
										existing = existingRows[0];
									}

									if (existing !== undefined) {
										if (existing.question_digest !== call.digest) {
											throw new HeldError({
												code: "digest_mismatch",
												message: "Original call changed on retry.",
											});
										}
										let currentRow = existing;
										if (options?.spendReservation !== undefined) {
											if (currentRow.status === "open") {
												if (currentRow.reservation_token === null) {
													updateReservationStmt.run(
														options.spendReservation.effectKey,
														options.spendReservation.reservationToken,
														currentRow.id,
													);
													currentRow = selectByIdStmt.get(currentRow.id) ?? currentRow;
												} else if (
													currentRow.spend_effect_key !== options.spendReservation.effectKey ||
													currentRow.reservation_token !== options.spendReservation.reservationToken
												) {
													// invariant(R1-C/R1-F): keep the open hold's original reservation token and release the duplicate caller token inside the same transaction
													config.onReleaseUnadoptedSpendInTx?.(db, options.spendReservation);
												}
											} else if (
												currentRow.status === "denied" ||
												currentRow.status === "expired" ||
												currentRow.status === "cancelled"
											) {
												config.onReleaseUnadoptedSpendInTx?.(db, options.spendReservation);
											}
										}
										const decoded = decodeAndVerifyHeldRow(currentRow, true);
										if (decoded.status === "denied" || decoded.status === "expired") {
											return {
												record: decoded,
												result: renderPolicyResult({
													code:
														decoded.status === "denied" ? "approval_declined" : "approval_expired",
													confirmation: decoded.id,
													...(decoded.resolution?.note !== undefined
														? { note: decoded.resolution.note }
														: {}),
												}),
											};
										}
										if (decoded.status === "cancelled") {
											return {
												record: decoded,
												result: renderCancelledHoldResult(decoded.id, decoded.cancelReason),
											};
										}
										return {
											record: decoded,
											result: renderPolicyResult({ code: "held", confirmation: decoded.id }),
										};
									}

									const id = mintPrefixedUlid("int_", nowMs) as InteractionId;
									const { allowAlways, ...cardRest } = card;
									const preauth: Preauthorisation | undefined =
										allowAlways !== undefined
											? {
													...allowAlways.preauth,
													source: { kind: "card", interaction: id },
												}
											: undefined;
									const payloadBody = canonicalJson({
										title: cardRest.title,
										...(call.payment !== undefined
											? { payment: { effectKey: call.effectKey, terms: call.payment } }
											: {}),
										...(preauth !== undefined ? { suggestedPreauth: preauth } : {}),
										confirm: {
											...cardRest,
											...(allowAlways !== undefined
												? { allowAlways: { label: allowAlways.label } }
												: {}),
										},
									});
									const payloadDigest = sha256Hex(canonicalBytes(payloadBody));
									const expiresMs = options?.expiresMs ?? nowMs + defaultExpiryMs;
									const callCopy: HeldCall = { ...structuredClone(call), confirmation: id };

									insertHoldStmt.run(
										id,
										callCopy.thread,
										callCopy.conversation,
										callCopy.task,
										callCopy.callId,
										canonicalJson(callCopy),
										payloadBody,
										payloadDigest,
										callCopy.digest,
										preauth !== undefined ? canonicalJson(preauth) : null,
										options?.spendReservation?.effectKey ?? null,
										options?.spendReservation?.reservationToken ?? null,
										nowMs,
										expiresMs,
									);
									const inserted = selectByIdStmt.get(id);
									if (!inserted) {
										throw new HeldError({
											code: "storage_error",
											message: "Failed to persist held call",
										});
									}
									return {
										record: decodeAndVerifyHeldRow(inserted, true),
										result: renderPolicyResult({ code: "held", confirmation: id }),
									};
								},
							)
							.immediate(),
					catch: (error) =>
						error instanceof HeldError
							? error
							: new HeldError({
									code: "storage_error",
									message: error instanceof Error ? error.message : String(error),
								}),
				});

				if (created.record.status === "open") {
					yield* ensureWaiter(created.record.id);
					config.onOpenHoldChanged?.();
				}
				return created;
			});

		const resolveInternal = (
			input: {
				readonly id: InteractionId;
				readonly revision?: number;
				readonly requestId: string;
				readonly mode: HeldDecisionKind | "expire" | "cancel";
				readonly note?: string;
			},
			actor: HeldActor,
		): Effect.Effect<HeldResolveOutcome, HeldError> =>
			Effect.uninterruptible(
				Effect.gen(function* () {
					const nowMs = yield* Clock.currentTimeMillis;

					const outcome = yield* Effect.try({
						try: () =>
							db
								.transaction((): HeldResolveOutcome => {
									const row = selectByIdStmt.get(input.id);
									if (!row) {
										return { applied: false, reason: "not_found" };
									}
									const decoded = decodeAndVerifyHeldRow(row, true);

									const effectiveMode: HeldDecisionKind | "expire" | "cancel" =
										row.status === "open" && nowMs >= row.expires_ms && input.mode !== "cancel"
											? "expire"
											: input.mode;
									let targetStatus: HeldStatus;
									if (effectiveMode === "expire") {
										targetStatus = "expired";
									} else if (effectiveMode === "cancel") {
										targetStatus = "cancelled";
									} else if (effectiveMode === "deny") {
										targetStatus = "denied";
									} else if (effectiveMode === "allow_once" || effectiveMode === "allow_always") {
										targetStatus = "allowed";
									} else {
										throw new HeldError({
											code: "invalid_decision",
											message: `Unsupported held decision: ${String(effectiveMode)}`,
										});
									}

									const resolvedBy =
										effectiveMode === "expire"
											? "scheduler"
											: effectiveMode === "cancel"
												? actor.by || "system"
												: actor.by;
									const resolvedVia =
										effectiveMode === "expire"
											? "lapsed"
											: effectiveMode === "cancel"
												? actor.via || "cancelled"
												: actor.via;
									const note =
										effectiveMode === "deny" || effectiveMode === "cancel" ? input.note : undefined;
									const resolutionJson =
										effectiveMode === "expire"
											? null
											: effectiveMode === "cancel"
												? canonicalJson({
														kind: "cancel",
														...(note !== undefined ? { note } : {}),
													})
												: canonicalJson({
														kind: "approval",
														decision: effectiveMode,
														...(note !== undefined ? { note } : {}),
													});
									const answerId = effectiveMode === "expire" ? `lapse:${row.id}` : input.requestId;
									const expectedRev = input.revision ?? row.revision;

									if (
										row.status !== "open" ||
										row.revision !== expectedRev ||
										(effectiveMode === "expire" && nowMs < row.expires_ms)
									) {
										const isDuplicate =
											row.answer_id === answerId &&
											row.revision === expectedRev + 1 &&
											row.resolved_by === resolvedBy &&
											row.resolved_via === resolvedVia &&
											(row.resolution_json === resolutionJson ||
												(resolutionJson !== null &&
													canonicalJson(storedApprovalResolution(row.resolution_json) ?? null) ===
														resolutionJson));
										if (isDuplicate) {
											return {
												applied: true,
												duplicate: true,
												status: decoded.status,
												revision: decoded.revision,
												record: decoded,
												...(effectiveMode === "allow_always" && decoded.preauth !== undefined
													? { grantedPreauth: decoded.preauth }
													: {}),
											};
										}
										return {
											applied: false,
											reason: row.status === "open" ? "stale" : "already_resolved",
											status: decoded.status,
											revision: decoded.revision,
											record: decoded,
										};
									}

									let grantedPreauth: Preauthorisation | undefined;
									if (effectiveMode === "allow_always") {
										const hasGrantSink =
											config.onStandingGrantInTx !== undefined ||
											config.onStandingGrant !== undefined;
										if (decoded.preauth === undefined || !hasGrantSink) {
											return {
												applied: false,
												reason: "unavailable_preauth",
												status: decoded.status,
												revision: decoded.revision,
												record: decoded,
											};
										}
										grantedPreauth = {
											...decoded.preauth,
											source: { kind: "card", interaction: decoded.id },
										};
									}

									// invariant(AD-23): atomic compare-and-swap on (id, revision, status='open') guarantees single-resolution
									const info = casResolveStmt.run(
										targetStatus,
										resolutionJson,
										resolvedBy,
										resolvedVia,
										nowMs,
										answerId,
										targetStatus === "allowed" ? null : nowMs,
										row.id,
										row.revision,
									);
									if (info.changes !== 1) {
										const latest = selectByIdStmt.get(row.id);
										const latestDecoded = latest ? decodeAndVerifyHeldRow(latest, true) : decoded;
										return {
											applied: false,
											reason: latestDecoded.status === "open" ? "stale" : "already_resolved",
											status: latestDecoded.status,
											revision: latestDecoded.revision,
											record: latestDecoded,
										};
									}
									if (grantedPreauth !== undefined && config.onStandingGrantInTx !== undefined) {
										config.onStandingGrantInTx(db, grantedPreauth, decoded.id, nowMs);
									}
									const updated = selectByIdStmt.get(row.id);
									if (!updated) {
										throw new HeldError({
											code: "storage_error",
											message: "Resolved held call vanished",
										});
									}
									const updatedRecord = decodeAndVerifyHeldRow(updated, true);
									if (config.onHoldResolvedInTx !== undefined) {
										// invariant(R1-F): run hold-resolution side effects such as spend release inside the same BEGIN IMMEDIATE CAS transaction
										config.onHoldResolvedInTx(db, updatedRecord);
									}
									const appliedRequested = effectiveMode === input.mode;
									if (!appliedRequested) {
										return {
											applied: false,
											reason: "already_resolved",
											status: updatedRecord.status,
											revision: updatedRecord.revision,
											record: updatedRecord,
										};
									}
									return {
										applied: true,
										duplicate: false,
										status: updatedRecord.status,
										revision: updatedRecord.revision,
										record: updatedRecord,
										...(grantedPreauth !== undefined ? { grantedPreauth } : {}),
									};
								})
								.immediate(),
						catch: (error) =>
							error instanceof HeldError
								? error
								: new HeldError({
										code: "storage_error",
										message: error instanceof Error ? error.message : String(error),
									}),
					});

					if (outcome.applied) {
						const waitResult = recordToWaitResult(outcome.record, outcome.grantedPreauth);
						const postTx = Effect.gen(function* () {
							if (config.onHoldResolved !== undefined) {
								yield* config.onHoldResolved(outcome.record);
							}
							if (outcome.grantedPreauth !== undefined && config.onStandingGrant !== undefined) {
								yield* config.onStandingGrant(outcome.grantedPreauth, outcome.record.id);
							}
						});
						// invariant(M1): waiter must always wake after CAS commit even if post-tx sink fails
						yield* postTx.pipe(Effect.ensuring(wakeWaiter(outcome.record.id, waitResult)));
					} else if (outcome.record !== undefined && outcome.record.status !== "open") {
						const waitResult = recordToWaitResult(outcome.record);
						const postTx =
							config.onHoldResolved !== undefined
								? config.onHoldResolved(outcome.record)
								: Effect.void;
						yield* postTx.pipe(Effect.ensuring(wakeWaiter(outcome.record.id, waitResult)));
					}

					return outcome;
				}),
			);

		const answer: PolicyHeldService["answer"] = (input, actor) =>
			Effect.gen(function* () {
				try {
					Schema.decodeUnknownSync(HeldDecisionKindSchema)(input.answer);
				} catch {
					return yield* new HeldError({
						code: "invalid_decision",
						message: `Invalid approval decision: ${String(input.answer)}`,
					});
				}
				if (typeof input.requestId !== "string" || input.requestId.trim().length === 0) {
					return yield* new HeldError({
						code: "invalid_decision",
						message: "Approval answer requires a non-empty requestId.",
					});
				}
				if (!Number.isSafeInteger(input.revision) || input.revision < 1) {
					return yield* new HeldError({
						code: "invalid_decision",
						message: "Approval answer requires a positive integer revision.",
					});
				}
				if (
					typeof actor.by !== "string" ||
					actor.by.trim().length === 0 ||
					typeof actor.via !== "string" ||
					actor.via.trim().length === 0
				) {
					return yield* new HeldError({
						code: "invalid_actor",
						message: "Approval answer requires authenticated actor 'by' and 'via'.",
					});
				}
				return yield* resolveInternal(
					{
						id: input.id,
						revision: input.revision,
						requestId: input.requestId,
						mode: input.answer,
						...(input.note !== undefined ? { note: input.note } : {}),
					},
					actor,
				);
			});

		const waitFor: PolicyHeldService["waitFor"] = (id, signal) =>
			Effect.gen(function* () {
				if (disposed) {
					return yield* new HeldError({
						code: "shutdown",
						message: "Policy held store shutting down",
					});
				}
				if (signal?.aborted) {
					return yield* new HeldError({ code: "aborted", message: "Wait for held call aborted" });
				}
				// invariant(H6): register waiter before reading DB so concurrent resolution cannot lose the wakeup
				const deferred = yield* ensureWaiter(id);
				const currentRow = yield* Effect.try({
					try: () => selectByIdStmt.get(id),
					catch: (error) =>
						new HeldError({
							code: "storage_error",
							message: error instanceof Error ? error.message : String(error),
						}),
				});
				if (!currentRow) {
					waiters.delete(id);
					return yield* new HeldError({ code: "not_found", message: `Unknown held call ${id}` });
				}
				const decoded = yield* Effect.try({
					try: () => decodeAndVerifyHeldRow(currentRow, true),
					catch: (error) =>
						error instanceof HeldError
							? error
							: new HeldError({
									code: "payload_tampered",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
				if (decoded.status !== "open") {
					const result = recordToWaitResult(decoded);
					yield* wakeWaiter(id, result);
					return result;
				}
				const nowMs = yield* Clock.currentTimeMillis;
				const remainingMs = decoded.expiresMs - nowMs;
				if (remainingMs <= 0) {
					const expired = yield* resolveInternal(
						{ id, revision: decoded.revision, requestId: `lapse:${id}`, mode: "expire" },
						{ by: "scheduler", via: "lapsed" },
					);
					if (expired.record !== undefined && expired.record.status !== "open") {
						return recordToWaitResult(expired.record);
					}
				}

				const deadlineEffect: Effect.Effect<HeldWaitResult, HeldError> = Effect.gen(function* () {
					// invariant(H6): loop on wall-clock remaining time so early timer wakeup never reports an open hold as cancelled
					for (;;) {
						const currentNow = yield* Clock.currentTimeMillis;
						const waitMs = decoded.expiresMs - currentNow;
						if (waitMs > 0) {
							yield* Effect.sleep(Duration.millis(waitMs));
							continue;
						}
						const expired = yield* resolveInternal(
							{ id, revision: decoded.revision, requestId: `lapse:${id}`, mode: "expire" },
							{ by: "scheduler", via: "lapsed" },
						);
						if (expired.record !== undefined && expired.record.status !== "open") {
							return recordToWaitResult(expired.record);
						}
						const latestRow = yield* Effect.try({
							try: () => selectByIdStmt.get(id),
							catch: (error) =>
								new HeldError({
									code: "storage_error",
									message: error instanceof Error ? error.message : String(error),
								}),
						});
						if (latestRow !== null) {
							const latest = yield* Effect.try({
								try: () => decodeAndVerifyHeldRow(latestRow, true),
								catch: (error) =>
									error instanceof HeldError
										? error
										: new HeldError({
												code: "payload_tampered",
												message: error instanceof Error ? error.message : String(error),
											}),
							});
							if (latest.status !== "open") {
								return recordToWaitResult(latest);
							}
						}
						yield* Effect.sleep(Duration.millis(10));
					}
				});

				const waitWithDeadline = Effect.raceFirst(Deferred.await(deferred), deadlineEffect);
				if (signal === undefined) {
					return yield* waitWithDeadline;
				}
				const abortDeferred = yield* Deferred.make<never, HeldError>();
				const onAbort = () => {
					Deferred.doneUnsafe(
						abortDeferred,
						Exit.fail(new HeldError({ code: "aborted", message: "Wait for held call aborted" })),
					);
				};
				signal.addEventListener("abort", onAbort, { once: true });
				return yield* Effect.raceFirst(waitWithDeadline, Deferred.await(abortDeferred)).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							signal.removeEventListener("abort", onAbort);
						}),
					),
				);
			});

		const holdAndWait: PolicyHeldService["holdAndWait"] = (call, card, options) =>
			Effect.gen(function* () {
				const created = yield* createHold(call, card, options);
				if (created.record.status !== "open") {
					return recordToWaitResult(created.record);
				}
				return yield* waitFor(created.record.id, options?.signal);
			});

		const expireDue: PolicyHeldService["expireDue"] = () =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const dueRows = yield* Effect.try({
					try: () => listDueStmt.all(nowMs),
					catch: (error) =>
						new HeldError({
							code: "storage_error",
							message: error instanceof Error ? error.message : String(error),
						}),
				});
				const expiredRecords: HeldRecord[] = [];
				for (const row of dueRows) {
					const res = yield* Effect.result(
						resolveInternal(
							{
								id: row.id as InteractionId,
								revision: row.revision,
								requestId: `lapse:${row.id}`,
								mode: "expire",
							},
							{ by: "scheduler", via: "lapsed" },
						),
					);
					if (res._tag === "Failure") {
						if (
							res.failure.code === "payload_tampered" ||
							res.failure.code === "digest_mismatch" ||
							res.failure.code === "invalid_call"
						) {
							continue;
						}
						return yield* res.failure;
					}
					if (res.success.applied && res.success.record.status === "expired") {
						expiredRecords.push(res.success.record);
					}
				}
				return expiredRecords;
			});

		const markDelivered: PolicyHeldService["markDelivered"] = (id, revision) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* Effect.try({
					try: () => markDeliveredStmt.run(nowMs, id, revision).changes === 1,
					catch: (error) =>
						new HeldError({
							code: "storage_error",
							message: error instanceof Error ? error.message : String(error),
						}),
				});
			});

		const get: PolicyHeldService["get"] = (id) =>
			Effect.try({
				try: () => {
					const row = selectByIdStmt.get(id);
					return row ? Option.some(decodeAndVerifyHeldRow(row, true)) : Option.none();
				},
				catch: (error) =>
					error instanceof HeldError
						? error
						: new HeldError({
								code: "storage_error",
								message: error instanceof Error ? error.message : String(error),
							}),
			});

		const listOpen: PolicyHeldService["listOpen"] = (threadId) =>
			Effect.try({
				try: () => {
					const rows =
						threadId !== undefined ? listOpenThreadStmt.all(threadId) : listOpenAllStmt.all();
					const decoded: HeldRecord[] = [];
					for (const row of rows) {
						try {
							decoded.push(decodeAndVerifyHeldRow(row, true));
						} catch (error) {
							if (
								error instanceof HeldError &&
								(error.code === "payload_tampered" ||
									error.code === "digest_mismatch" ||
									error.code === "invalid_call")
							) {
								continue;
							}
							throw error;
						}
					}
					return decoded;
				},
				catch: (error) =>
					error instanceof HeldError
						? error
						: new HeldError({
								code: "storage_error",
								message: error instanceof Error ? error.message : String(error),
							}),
			});

		const nextExpiryMs: PolicyHeldService["nextExpiryMs"] = Effect.try({
			try: () => {
				const row = selectNextExpiryStmt.get();
				return row?.min_exp !== null && row?.min_exp !== undefined
					? Option.some(row.min_exp)
					: Option.none();
			},
			catch: (error) =>
				new HeldError({
					code: "storage_error",
					message: error instanceof Error ? error.message : String(error),
				}),
		});

		const dispose: Effect.Effect<void> = Effect.uninterruptible(
			Effect.gen(function* () {
				disposed = true;
				const pending = Array.from(waiters.values());
				waiters.clear();
				for (const deferred of pending) {
					yield* Deferred.fail(
						deferred,
						new HeldError({ code: "shutdown", message: "Policy held store shutting down" }),
					);
				}
			}),
		);

		return {
			createHold,
			holdAndWait,
			waitFor,
			answer,
			expire: (id, revision) =>
				resolveInternal(
					{
						id,
						...(revision !== undefined ? { revision } : {}),
						requestId: `lapse:${id}`,
						mode: "expire",
					},
					{ by: "scheduler", via: "lapsed" },
				),
			expireDue,
			cancel: (id, reason) =>
				resolveInternal(
					{
						id,
						requestId: `cancel:${id}`,
						mode: "cancel",
						...(reason !== undefined ? { note: reason } : {}),
					},
					{ by: "system", via: "cancelled" },
				),
			markDelivered,
			get,
			listOpen,
			nextExpiryMs,
			dispose,
		};
	});
}
