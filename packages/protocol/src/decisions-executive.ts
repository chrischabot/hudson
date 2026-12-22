import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { canonicalJson, sha256Hex } from "./canonical.ts";
import { OwnerSubmissionRef } from "./executive.ts";
import { Field, Sha256Digest } from "./executive-connectors.ts";
import { DecisionApproval, EffectApproval } from "./executive-effects.ts";
import { AccountId, HostId, NonNegativeInt, PositiveInt, ProjectId, ThreadId } from "./ids.ts";

export const distinctDecisionOptions = (labels: readonly string[]) =>
	new Set(labels.map((label) => label.trim().toLowerCase())).size === labels.length;
export const DisplayedDecision = Schema.Struct({
	id: Field,
	version: PositiveInt,
	question: Field,
	options: Schema.Array(Field).check(
		Schema.isMinLength(1),
		Schema.isMaxLength(32),
		Schema.makeFilter(distinctDecisionOptions),
	),
	approval: Schema.NullOr(DecisionApproval),
	basis: Schema.optionalKey(Sha256Digest),
});
export type DisplayedDecision = typeof DisplayedDecision.Type;
const DecisionViewRef = Schema.Struct({ id: Field, version: PositiveInt, digest: Sha256Digest });
export const InlineAnswerOutcome = Schema.Literals([
	"answered",
	"refresh",
	"clarify",
	"cap_below_price",
	"currency_mismatch",
]);
export const InlineDecisionReply = Schema.Struct({
	text: Field,
	displayed: Schema.Array(DecisionViewRef).check(Schema.isMaxLength(64)),
	selectedId: Schema.optionalKey(Field),
	optionIndex: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 31 }))),
});
export const RoomSeat = Schema.Struct({
	thread: ThreadId,
	host: HostId,
	epoch: PositiveInt,
	generation: PositiveInt,
});
export const PublishedDecision = Schema.Struct({
	scope: Schema.Union([AccountId, ProjectId]),
	seat: RoomSeat,
	card: DisplayedDecision,
	createdAt: PositiveInt,
});
export const RoutedDecision = Schema.Struct({
	...PublishedDecision.fields,
	room: Schema.Struct({
		port: Schema.Int.check(Schema.isBetween({ minimum: 1024, maximum: 65535 })),
		binding: Sha256Digest,
	}),
});
export type PublishedDecision = typeof PublishedDecision.Type;
export const ExecutiveAnswer = Schema.Struct({
	scope: Schema.Union([AccountId, ProjectId]),
	seat: RoomSeat,
	thread: ThreadId,
	reply: InlineDecisionReply,
});
export type ExecutiveAnswer = typeof ExecutiveAnswer.Type;
export function decisionViewRef(scope: string, card: DisplayedDecision) {
	return { id: card.id, version: card.version, digest: sha256Hex(canonicalJson([scope, card])) };
}
export const SpendCeiling = Schema.Struct({
	currency: Schema.Literals(["USD", "EUR", "GBP"]),
	amountMinor: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type SpendCeiling = typeof SpendCeiling.Type;
const cappedChoice = /^(.+?)(?:,\s*|\s+and\s+)cap (?:marketing )?spend at (.+)$/iu;
const money =
	/^(?:(USD|EUR|GBP) |([$£€]))?((?:[1-9]\d{0,2}(?:,\d{3})+|0|[1-9]\d*))(?:\.(\d{1,2}))?(?: (USD|EUR|GBP))?$/iu;
export function inlineAnswerIntent(text: string, options: readonly string[]) {
	const choice = cappedChoice.exec(text.trim())?.[1]?.trim() ?? text.trim();
	return (
		/^option [a-z]$/iu.test(choice) ||
		options.some((o) => [text.trim(), choice].some((v) => o.toLowerCase() === v.toLowerCase()))
	);
}
export function inlineChoices(text: string, options: readonly string[]) {
	const exact = options
		.filter((o) => o.toLowerCase() === text.trim().toLowerCase())
		.map((option) => ({ option, cap: undefined as SpendCeiling | undefined }));
	const parts = cappedChoice.exec(text.trim());
	const label = (parts?.[1] ?? text).trim();
	let cap: SpendCeiling | undefined;
	if (parts) {
		const m = money.exec((parts[2] ?? "").trim());
		if (!m || Number(!!m[1]) + Number(!!m[2]) + Number(!!m[5]) !== 1) return exact;
		const currency = (
			m[1] ??
			m[5] ??
			(m[2] === "$" ? "USD" : m[2] === "£" ? "GBP" : "EUR")
		).toUpperCase();
		const amountMinor =
			Number((m[3] ?? "").replaceAll(",", "")) * 100 + Number((m[4] ?? "").padEnd(2, "0"));
		if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return exact;
		cap = {
			currency: Schema.decodeUnknownSync(SpendCeiling.fields.currency)(currency),
			amountMinor,
		};
	}
	const ordinal = /^option ([a-z])$/iu.exec(label);
	const byOrdinal = ordinal
		? options[(ordinal[1] ?? "").toUpperCase().charCodeAt(0) - 65]
		: undefined;
	for (const option of options.filter(
		(o) => o === byOrdinal || o.toLowerCase() === label.toLowerCase(),
	))
		if (cap || !exact.some((c) => c.option === option)) exact.push({ option, cap });
	return exact;
}
export function parseInlineDecision(text: string, options: readonly string[]) {
	const choices = inlineChoices(text, options);
	return choices.length === 1 ? choices[0] : undefined;
}
export const requestsAllChangesCommit = (brief: string) =>
	/^commit all git changes[.!]?$/iu.test(brief.trim());
export const OwnerRoomControl = Schema.Literals([
	"mission_steer",
	"mission_cancel",
	"lecture_consent",
	"lecture_revoke",
	"domain_reject",
	"guest_tracker",
	"signal_ledger",
	"domain_watch",
	"signal_profile",
	"investigator_schedule",
	"investigator_status",
]);
export function composerObjective(scope: string, host: string, text: string) {
	const audience = ["owner", scope.startsWith("acct_") ? "chief" : "manager"];
	const command = <T>(operation: string, target: string, terms: T, to = audience) => ({
		terms,
		audience: to,
		objective: { operation, target, payloadDigest: sha256Hex(canonicalJson({ scope, terms })) },
	});
	const control = /^\/(\w+)(?:\s+([\s\S]+))?$/u.exec(text.trim());
	if (control && Schema.is(OwnerRoomControl)(control[1])) {
		const terms = Schema.decodeUnknownSync(
			Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
		)(control[2] ?? "{}");
		const target =
			control[1] === "lecture_consent"
				? terms.thread
				: (terms.missionId ?? terms.source ?? terms.id ?? scope);
		return command(control[1], String(target), terms, ["owner"]);
	}
	const direct =
		/^\/direct\s+([\s\S]+)$/u.exec(text.trim())?.[1] ??
		(requestsAllChangesCommit(text) ? text.trim() : undefined);
	if (direct && direct.length <= 1024)
		return command("fast_path_open", scope, { brief: direct, durationMs: 120000 });
	const effect = /^\/(effect_authorize|effect_revoke)\s+([\s\S]+)$/u.exec(text.trim());
	if (effect) {
		const terms = Schema.decodeUnknownSync(Schema.fromJsonString(EffectApproval))(effect[2] ?? "", {
			onExcessProperty: "error",
		});
		if (
			terms.action.op === "force_push" ||
			(terms.action.op === "delete_resource" && !terms.action.connector)
		)
			throw new Error("This operation has no executor.");
		return command(effect[1] ?? "", terms.thread, terms);
	}
	const dispatch = /^\/dispatch\s+(?:@(host_[a-z2-7]{26})\s+)?([\s\S]+)$/u.exec(text.trim());
	if (dispatch)
		return command("mission_dispatch", scope, {
			brief: (dispatch[2] ?? "").trim(),
			audience,
			targetHostId: dispatch[1] ?? host,
		});
	const briefing =
		/^\/briefing\s+([0-7][0-9A-HJKMNP-TV-Z]{25})\s+([1-9][0-9]{0,8})\s+(.{1,128})$/u.exec(
			text.trim(),
		);
	if (briefing)
		return command("requested_briefing", briefing[3] ?? "", {
			subject: briefing[3] ?? "",
			missionId: briefing[1] ?? "",
			generation: Number(briefing[2]),
		});
}
export const ExecutiveRoomState = Schema.Struct({
	answered: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				id: Schema.String,
				version: Schema.Int,
				question: Schema.String,
				answer: Schema.String,
			}),
		),
	),
	activity: Schema.optionalKey(Schema.Struct({ missions: Schema.Int, specialists: Schema.Int })),
	cards: Schema.Array(
		Schema.Struct({
			...DisplayedDecision.fields,
			...DecisionViewRef.fields,
			expired: Schema.Boolean,
			title: Schema.optionalKey(Schema.String),
			deeper: Schema.optionalKey(Schema.Boolean),
		}),
	),
	notices: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			class: Schema.String,
			body: Schema.Record(Schema.String, Schema.Json),
		}),
	),
});
export type ExecutiveRoomState = typeof ExecutiveRoomState.Type;

const UUIDV7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export const isUuidv7AskId = (value: string): boolean => UUIDV7_PATTERN.test(value);

export const UnifiedAskPriority = Schema.Literals(["p0", "p1", "p2", "p3"]);
export type UnifiedAskPriority = typeof UnifiedAskPriority.Type;

const UnifiedAskKind = Schema.Literals(["question", "decision", "approval", "pr_approval"]);
type UnifiedAskKind = typeof UnifiedAskKind.Type;

const UnifiedAskOption = Schema.Struct({
	label: Field,
	description: Schema.optionalKey(Schema.String),
});

const UnifiedAskQuestion = Schema.Struct({
	id: Field,
	header: Field,
	question: Field,
	multiSelect: Schema.optionalKey(Schema.Boolean),
	allowFreeform: Schema.optionalKey(Schema.Boolean),
	placeholder: Schema.optionalKey(Schema.String),
	options: Schema.optionalKey(Schema.Array(UnifiedAskOption)),
});

export const UnifiedAsk = Schema.Struct({
	askId: Field,
	supersedesDecisionId: Schema.NullOr(Field),
	kind: UnifiedAskKind,
	scope: Schema.NullOr(Schema.Union([AccountId, ProjectId])),
	threadId: Schema.NullOr(ThreadId),
	version: PositiveInt,
	question: Field,
	blockedOn: Schema.NullOr(Schema.String),
	context: Schema.Array(Schema.String),
	priority: UnifiedAskPriority,
	options: Schema.Array(Field),
	recommendedIndex: Schema.NullOr(NonNegativeInt),
	questions: Schema.Array(UnifiedAskQuestion),
	wait: Schema.Boolean,
	urgency: Schema.Literals(["blocking", "soon", "whenever"]),
	about: Schema.NullOr(Schema.String),
	approval: Schema.NullOr(DecisionApproval),
	basis: Schema.optionalKey(Sha256Digest),
	createdAt: NonNegativeInt,
});
export type UnifiedAsk = typeof UnifiedAsk.Type;

const SubmissionEnvelope = Schema.Struct({
	submission: Schema.optionalKey(OwnerSubmissionRef),
	entryId: Schema.optionalKey(PositiveInt),
	submissionDigest: Schema.optionalKey(Sha256Digest),
});

export function extractSynchronousSubmitReceipt(
	value: unknown,
	threadId: string,
): typeof OwnerSubmissionRef.Type | null {
	const decoded = Schema.decodeUnknownOption(SubmissionEnvelope)(value);
	if (decoded._tag === "None") return null;
	if (decoded.value.submission !== undefined) {
		return decoded.value.submission.threadId === threadId ? decoded.value.submission : null;
	}
	if (decoded.value.entryId !== undefined && decoded.value.submissionDigest !== undefined) {
		const candidate = Schema.decodeUnknownOption(OwnerSubmissionRef)({
			threadId,
			entryId: decoded.value.entryId,
			submissionDigest: decoded.value.submissionDigest,
		});
		return Option.getOrNull(candidate);
	}
	return null;
}

export function unifyDecisionToAsk(input: {
	readonly askId: string;
	readonly supersedesDecisionId?: string | null;
	readonly scope: typeof AccountId.Type | typeof ProjectId.Type;
	readonly threadId: string | null;
	readonly version: number;
	readonly question: string;
	readonly options: readonly string[];
	readonly recommendation: string | null;
	readonly context?: readonly string[];
	readonly blockedOn?: string | null;
	readonly priority?: UnifiedAskPriority;
	readonly about?: string | null;
	readonly approval: typeof DecisionApproval.Type | null;
	readonly basis?: string;
	readonly createdAt: number;
	readonly kind?: UnifiedAskKind;
}): UnifiedAsk {
	const recIdx = input.recommendation === null ? -1 : input.options.indexOf(input.recommendation);
	const kind: UnifiedAskKind = input.kind ?? (input.approval !== null ? "approval" : "decision");
	return {
		askId: input.askId,
		supersedesDecisionId: input.supersedesDecisionId ?? null,
		kind,
		scope: input.scope,
		threadId: input.threadId as typeof ThreadId.Type | null,
		version: Math.max(1, input.version),
		question: input.question,
		blockedOn: input.blockedOn ?? null,
		context: [...(input.context ?? [])],
		priority: input.priority ?? (input.approval !== null ? "p1" : "p2"),
		options: [...input.options],
		recommendedIndex: recIdx >= 0 ? recIdx : null,
		questions: [
			{
				id: input.askId,
				header: input.question.slice(0, 64),
				question: input.question,
				options: input.options.map((label) => ({ label })),
			},
		],
		wait: true,
		urgency: input.approval !== null ? "blocking" : "soon",
		about: input.about ?? (input.threadId ? `thread:${input.threadId}` : null),
		approval: input.approval,
		...(input.basis !== undefined ? { basis: input.basis } : {}),
		createdAt: input.createdAt,
	};
}
