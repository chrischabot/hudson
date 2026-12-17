import { derivedKey } from "@hudson/protocol/crypto";
import {
	CapabilityConfigurationId,
	InferenceProfileId,
	InteractionId,
	PrincipalId,
} from "@hudson/protocol/ids";
import {
	type AuditUpdateAttempt,
	AuditUpdateAttemptSchema,
	SemVerSchema,
} from "@hudson/protocol/release";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ACTION_PREVIEW_MAX_CODE_POINTS, type RedactorService } from "../redact.ts";
import type {
	AuditAction,
	AuditCapabilityUndo,
	AuditComputerAction,
	AuditContext,
	AuditDraft,
	AuditGuard,
	AuditGuardAnswer,
	AuditGuardVerdict,
	AuditInference,
	AuditInput,
	AuditKind,
	AuditOutcome,
	AuditProfileSettingField,
	AuditRecord,
	AuditSpend,
	DaemonUpdateAuditInput,
	SourceActionInput,
} from "./types.ts";

const isInferenceProfileId = Schema.is(InferenceProfileId);
const isPrincipalId = Schema.is(PrincipalId);
const isInteractionId = Schema.is(InteractionId);
const isCapabilityConfigId = Schema.is(CapabilityConfigurationId);
const decodeAuditUpdateAttempt = Schema.decodeUnknownSync(AuditUpdateAttemptSchema);
const decodeSemVer = Schema.decodeUnknownSync(SemVerSchema);

const SKILL_RECORD_SOURCE_PREFIX = "hudson:skill-record/";
const SKILL_REMOVE_SOURCE_PREFIX = "hudson:skill-remove/";
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;

const EXTERNAL_ACTION_CLASSES = new Set(["C1", "C2", "D", "E", "F"]);

const AUDIT_KINDS = new Set<AuditKind>([
	"action",
	"approval",
	"guard",
	"rule",
	"access",
	"secret_use",
	"spend",
	"ingress",
	"capability",
	"halt",
	"resume",
	"cap",
	"move",
	"export",
	"delete",
	"diagnostics",
	"update",
	"checkpoint",
]);

const SPEND_STATES = new Set<AuditSpend["state"]>(["settled", "failed", "unknown"]);
const BY_KINDS = new Set<"owner_device" | "owner_channel" | "agent">([
	"owner_device",
	"owner_channel",
	"agent",
]);

const PROFILE_SETTING_FIELDS: readonly AuditProfileSettingField[] = [
	"label",
	"planTier",
	"maxConcurrentRuns",
	"pacing",
	"defaultProfile",
];

const GuardAnswerSchema = Schema.Struct({
	interaction: InteractionId,
	answer: Schema.Literals(["allow", "pre-authorise", "deny", "lapsed"]),
	source: Schema.Literals(["money", "message", "judge", "unjudged", "owner_rule"]),
	by: Schema.NonEmptyString,
	via: Schema.NonEmptyString,
	at: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
});

const GuardFactSchema = Schema.Struct({
	pattern: Schema.NonEmptyString,
	path: Schema.Literals(["preauth", "rule", "judge", "unjudged"]),
	verdict: Schema.optionalKey(
		Schema.Struct({
			asked: Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
			scopeFit: Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
			regret: Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 3 }))),
			messageRegret: Schema.optionalKey(
				Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
			),
			asWritten: Schema.optionalKey(
				Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
			),
			ms: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
		}),
	),
});

const decodeGuardAnswer = Schema.decodeUnknownSync(GuardAnswerSchema);
const decodeGuardFactOption = Schema.decodeUnknownOption(GuardFactSchema);

function normalizeAuditOutcome(value: string): AuditOutcome {
	if (value === "never") return "failed";
	if (value === "held") return "asked";
	if (
		value === "done" ||
		value === "failed" ||
		value === "unknown" ||
		value === "denied_by_rule" ||
		value === "asked" ||
		value === "approved" ||
		value === "declined"
	) {
		return value;
	}
	throw new TypeError(`Unknown audit action outcome: ${value}`);
}

function isValidSkillRemovalSource(source: string): boolean {
	if (!source.startsWith(SKILL_REMOVE_SOURCE_PREFIX)) return false;
	const rest = source.slice(SKILL_REMOVE_SOURCE_PREFIX.length);
	const slash = rest.indexOf("/");
	if (slash < 0) return false;
	const idPart = rest.slice(0, slash);
	if (!isCapabilityConfigId(idPart)) return false;
	try {
		const decoded: unknown = JSON.parse(decodeURIComponent(rest.slice(slash + 1)));
		if (typeof decoded !== "string" || decoded.length === 0) return false;
		const canonical = `${SKILL_REMOVE_SOURCE_PREFIX}${idPart}/${encodeURIComponent(JSON.stringify(decoded))}`;
		return canonical === source;
	} catch {
		return false;
	}
}

function validateCapabilityUndo(
	input: AuditCapabilityUndo,
	redact: (value: string) => string,
): AuditCapabilityUndo {
	if (input.method !== "capability.skill.install") {
		throw new TypeError("Invalid capability undo method");
	}
	const { source, scope, scopeRef } = input.params;
	const validSource =
		isValidSkillRemovalSource(source) ||
		(source.startsWith(SKILL_RECORD_SOURCE_PREFIX) &&
			isCapabilityConfigId(source.slice(SKILL_RECORD_SOURCE_PREFIX.length)));
	if (!validSource) {
		throw new TypeError("Invalid capability undo source");
	}
	if (scope !== "owner" && scope !== "project" && scope !== "role") {
		throw new TypeError("Invalid capability undo scope");
	}
	if (scope === "owner" ? scopeRef !== undefined : !scopeRef) {
		throw new TypeError("Scoped capabilities must identify their scope");
	}
	return {
		method: "capability.skill.install",
		params: {
			source: redact(source),
			scope,
			...(scopeRef !== undefined ? { scopeRef: redact(scopeRef) } : {}),
		},
	};
}

function sanitizeInference(
	input: AuditInference,
	redact: (value: string) => string,
): AuditInference {
	if (!isInferenceProfileId(input.profileId)) {
		throw new TypeError("Invalid inference audit profile");
	}
	let deviceKeyId: string | undefined;
	if (input.deviceKeyId !== undefined) {
		if (
			typeof input.deviceKeyId !== "string" ||
			!/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u.test(input.deviceKeyId)
		) {
			throw new TypeError("Invalid inference audit device thumbprint");
		}
		deviceKeyId = redact(input.deviceKeyId);
	}
	let textVersion: number | undefined;
	if (input.textVersion !== undefined) {
		if (!Number.isSafeInteger(input.textVersion) || input.textVersion < 1) {
			throw new TypeError("Invalid inference consent version");
		}
		textVersion = input.textVersion;
	}
	let changedFields: AuditProfileSettingField[] | undefined;
	if (input.changedFields !== undefined) {
		if (
			!Array.isArray(input.changedFields) ||
			!input.changedFields.every((field) => PROFILE_SETTING_FIELDS.includes(field))
		) {
			throw new TypeError("Invalid inference profile setting field");
		}
		changedFields = [...input.changedFields];
	}
	let lessee: string | undefined;
	if (input.lessee !== undefined) {
		if (!isPrincipalId(input.lessee)) {
			throw new TypeError("Invalid inference audit lessee");
		}
		lessee = redact(input.lessee);
	}
	return {
		profileId: redact(input.profileId),
		...(deviceKeyId !== undefined ? { deviceKeyId } : {}),
		...(textVersion !== undefined ? { textVersion } : {}),
		...(changedFields !== undefined ? { changedFields } : {}),
		...(lessee !== undefined ? { lessee } : {}),
	};
}

function validateMoneyAmount(
	amount: { readonly minor: number; readonly currency: string },
	label: string,
): { readonly minor: number; readonly currency: string } {
	if (
		!amount ||
		typeof amount !== "object" ||
		!Number.isSafeInteger(amount.minor) ||
		amount.minor < 0 ||
		typeof amount.currency !== "string" ||
		!/^[A-Z]{3}$/u.test(amount.currency)
	) {
		throw new TypeError(`Invalid ${label}`);
	}
	return { minor: amount.minor, currency: amount.currency };
}

function validateFiniteRange(value: unknown, min: number, max: number, label: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
		throw new TypeError(`Invalid ${label}`);
	}
	return value;
}

function truncateCodePoints(
	text: string,
	max = ACTION_PREVIEW_MAX_CODE_POINTS,
): {
	readonly value: string;
	readonly truncated: boolean;
} {
	const points = Array.from(text);
	if (points.length <= max) {
		return { value: text, truncated: false };
	}
	return { value: points.slice(0, max).join(""), truncated: true };
}

function extractComputerAction(source: SourceActionInput): AuditComputerAction | undefined {
	const { fields, payload } = source.preview;
	if (
		source.class ||
		source.unclassified ||
		payload?.kind !== "script" ||
		!fields?.some((field) => field.label === "Route" && field.value === "computer")
	) {
		return undefined;
	}
	const scriptHash = fields.find((field) => field.label === "Script SHA-256")?.value;
	if (!scriptHash || !/^[0-9a-f]{64}$/u.test(scriptHash)) return undefined;
	return {
		route: "computer",
		scriptHash,
		script: payload.body,
		truncated: payload.truncated,
	};
}

export function auditAction(
	source: SourceActionInput,
	context: AuditContext,
	redactor: Pick<RedactorService, "diagnostic">,
): AuditDraft | undefined {
	const computer = extractComputerAction(source);
	if (
		!(
			computer ||
			source.unclassified ||
			source.rule ||
			source.guard ||
			source.guardAnswer ||
			(source.matches !== undefined && source.matches.length > 0) ||
			source.hookError ||
			source.effectKey ||
			source.receipt?.amount ||
			source.descriptor?.route ||
			(source.class !== undefined && EXTERNAL_ACTION_CLASSES.has(source.class))
		)
	) {
		return undefined;
	}
	const desc = source.descriptor;
	const preview = truncateCodePoints(
		redactor.diagnostic(source.preview.title.toWellFormed()),
	).value;
	return {
		...(typeof source.conversation === "string" ? { conversation: source.conversation } : {}),
		...(typeof source.run === "string" ? { run: source.run } : {}),
		...(source.agent ? { agent: source.agent } : {}),
		...(source.project ? { project: source.project } : {}),
		...(source.cause
			? {
					cause: {
						originClass: source.cause.originClass,
						...(source.cause.originPrincipal !== undefined
							? { originPrincipal: source.cause.originPrincipal }
							: {}),
					},
				}
			: {}),
		...context,
		kind: "action",
		entry: source.entry,
		...(source.hookError
			? { hookError: redactor.diagnostic(source.hookError.toWellFormed()) }
			: {}),
		outcome: normalizeAuditOutcome(source.outcome),
		...(source.effectKey ? { effectKey: source.effectKey } : {}),
		...(source.rule ? { rule: source.rule } : {}),
		...(source.receipt ? { receipt: source.receipt } : {}),
		action: {
			tool: source.tool,
			...(computer ? { computer } : {}),
			argsDigest: source.argsDigest,
			preview,
			...(source.class ? { class: source.class } : {}),
			...(desc?.reversible ? { reversible: desc.reversible } : {}),
			...(desc?.route ? { route: desc.route } : {}),
			...(source.unclassified ? { unclassified: true } : {}),
			...(desc ? { audience: desc.audience, principal: desc.principal } : {}),
			...(desc?.destination
				? { destination: redactor.diagnostic(desc.destination.toWellFormed()) }
				: {}),
			...(desc?.amount?.known ? { amount: desc.amount.minor, currency: desc.amount.currency } : {}),
		},
	};
}

export function auditGuards(source: SourceActionInput, action: AuditDraft): AuditDraft[] {
	if (source.guardAnswer) {
		const decision = source.guardAnswer;
		return [
			{
				...action,
				at: new Date(decision.at).toISOString(),
				kind: "guard",
				guardAnswer: decision,
				...(source.agent ? { agent: source.agent } : {}),
				...(decision.answer === "lapsed"
					? { cause: { originClass: "scheduler" } }
					: {
							by: {
								kind: decision.via === "device" ? "owner_device" : "owner_channel",
								id: decision.by,
							},
						}),
			},
		];
	}
	const factOpt = decodeGuardFactOption(source.guard);
	const fact = Option.isSome(factOpt) ? factOpt.value : undefined;
	const patterns = new Set(source.matches ?? []);
	if (fact) patterns.add(fact.pattern);
	return [...patterns].map((pattern) => ({
		...action,
		kind: "guard",
		guard: {
			pattern,
			...(pattern === fact?.pattern
				? {
						path: fact.path,
						...(fact.verdict ? { verdict: fact.verdict } : {}),
					}
				: {}),
		},
	}));
}

export function safeAuditDraft(
	input: AuditDraft,
	redactor: Pick<RedactorService, "diagnostic">,
): AuditDraft {
	if (!input || typeof input !== "object") {
		throw new TypeError("Invalid audit draft");
	}
	if (!AUDIT_KINDS.has(input.kind)) {
		throw new TypeError(`Invalid audit kind: ${String(input.kind)}`);
	}
	if (
		typeof input.at !== "string" ||
		!ISO_DATETIME_RE.test(input.at) ||
		!Number.isFinite(Date.parse(input.at))
	) {
		throw new TypeError("Invalid audit ISO-8601 timestamp");
	}
	// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): normalize lone UTF-16 surrogates via toWellFormed, validate every enum/numeric bound, copy only allowlisted fields, and scrub all strings through Redactor.
	const str = (value: unknown, label: string): string => {
		if (typeof value !== "string") {
			throw new TypeError(`Expected string for audit field ${label}`);
		}
		return redactor.diagnostic(value.toWellFormed()).toWellFormed();
	};
	const out: {
		kind: AuditKind;
		at: string;
		undo?: AuditCapabilityUndo;
		update?: AuditUpdateAttempt;
		guardAnswer?: AuditGuardAnswer;
		inference?: AuditInference;
		thread?: string;
		conversation?: string;
		agent?: string;
		agentKind?: string;
		project?: string;
		run?: string;
		entry?: string;
		rule?: string;
		reason?: string;
		hookError?: string;
		effectKey?: string;
		outcome?: AuditOutcome;
		guard?: AuditGuard;
		spend?: AuditSpend;
		receipt?: {
			readonly digest: string;
			readonly amount?: { readonly minor: number; readonly currency: string };
		};
		cause?: { readonly originClass: string; readonly originPrincipal?: string };
		by?: { readonly kind: "owner_device" | "owner_channel" | "agent"; readonly id: string };
		action?: AuditAction;
	} = {
		kind: input.kind,
		at: input.at.toWellFormed(),
	};

	if (input.kind === "capability" && input.undo !== undefined) {
		out.undo = validateCapabilityUndo(input.undo, (v) => str(v, "undo"));
	}
	if (input.update !== undefined && input.kind === "update") {
		const parsed = decodeAuditUpdateAttempt(input.update);
		out.update = {
			id: str(parsed.id, "update.id"),
			targetVersion: parsed.targetVersion,
			...(parsed.fromVersion !== undefined ? { fromVersion: parsed.fromVersion } : {}),
			...(parsed.outcome !== undefined ? { outcome: parsed.outcome } : {}),
		};
	}
	if (input.guardAnswer !== undefined) {
		const parsed = decodeGuardAnswer(input.guardAnswer);
		if (!isInteractionId(parsed.interaction)) {
			throw new TypeError("Invalid guardAnswer interaction ID");
		}
		out.guardAnswer = {
			interaction: parsed.interaction,
			answer: parsed.answer,
			source: parsed.source,
			by: str(parsed.by, "guardAnswer.by"),
			via: str(parsed.via, "guardAnswer.via"),
			at: parsed.at,
		};
	}
	if (input.inference !== undefined) {
		out.inference = sanitizeInference(input.inference, (v) => str(v, "inference"));
	}
	for (const key of [
		"thread",
		"conversation",
		"agent",
		"agentKind",
		"project",
		"run",
		"entry",
		"rule",
		"reason",
		"hookError",
		"effectKey",
	] as const) {
		const value = input[key];
		if (value !== undefined) {
			out[key] = str(value, key);
		}
	}
	if (input.outcome !== undefined) {
		out.outcome = normalizeAuditOutcome(input.outcome);
	}
	if (input.guard !== undefined) {
		if (!input.guard || typeof input.guard !== "object") {
			throw new TypeError("Invalid audit guard");
		}
		const { pattern, path, verdict } = input.guard;
		let checkedVerdict: AuditGuardVerdict | undefined;
		if (verdict !== undefined) {
			if (!verdict || typeof verdict !== "object") {
				throw new TypeError("Invalid audit guard verdict");
			}
			checkedVerdict = {
				asked: validateFiniteRange(verdict.asked, 0, 1, "guard.verdict.asked"),
				regret: validateFiniteRange(verdict.regret, 0, 3, "guard.verdict.regret"),
				scopeFit: validateFiniteRange(verdict.scopeFit, 0, 1, "guard.verdict.scopeFit"),
				ms: validateFiniteRange(verdict.ms, 0, Number.MAX_SAFE_INTEGER, "guard.verdict.ms"),
				...(verdict.messageRegret !== undefined
					? {
							messageRegret: validateFiniteRange(
								verdict.messageRegret,
								0,
								1,
								"guard.verdict.messageRegret",
							),
						}
					: {}),
				...(verdict.asWritten !== undefined
					? {
							asWritten: validateFiniteRange(verdict.asWritten, 0, 1, "guard.verdict.asWritten"),
						}
					: {}),
			};
		}
		out.guard = {
			pattern: str(pattern, "guard.pattern"),
			...(path !== undefined ? { path: str(path, "guard.path") } : {}),
			...(checkedVerdict !== undefined ? { verdict: checkedVerdict } : {}),
		};
	}
	if (input.spend !== undefined && input.kind === "spend") {
		if (!input.spend || typeof input.spend !== "object" || !SPEND_STATES.has(input.spend.state)) {
			throw new TypeError("Invalid spend audit state");
		}
		const { state, merchant, what, amount, instrument, authorisedBy, receiptDigest } = input.spend;
		const checkedAmount = amount ? validateMoneyAmount(amount, "spend audit amount") : undefined;
		out.spend = {
			state,
			...(merchant !== undefined ? { merchant: str(merchant, "spend.merchant") } : {}),
			...(what !== undefined ? { what: str(what, "spend.what") } : {}),
			...(checkedAmount !== undefined ? { amount: checkedAmount } : {}),
			...(instrument !== undefined ? { instrument: str(instrument, "spend.instrument") } : {}),
			...(authorisedBy !== undefined
				? { authorisedBy: str(authorisedBy, "spend.authorisedBy") }
				: {}),
			...(receiptDigest !== undefined
				? { receiptDigest: str(receiptDigest, "spend.receiptDigest") }
				: {}),
		};
	}
	if (input.receipt !== undefined) {
		if (!input.receipt || typeof input.receipt !== "object") {
			throw new TypeError("Invalid audit receipt");
		}
		const checkedAmount = input.receipt.amount
			? validateMoneyAmount(input.receipt.amount, "metered receipt amount")
			: undefined;
		out.receipt = {
			digest: str(input.receipt.digest, "receipt.digest"),
			...(checkedAmount !== undefined ? { amount: checkedAmount } : {}),
		};
	}
	if (input.cause !== undefined) {
		if (!input.cause || typeof input.cause !== "object") {
			throw new TypeError("Invalid audit cause");
		}
		out.cause = {
			originClass: str(input.cause.originClass, "cause.originClass"),
			...(input.cause.originPrincipal !== undefined && input.cause.originPrincipal.length > 0
				? { originPrincipal: str(input.cause.originPrincipal, "cause.originPrincipal") }
				: {}),
		};
	}
	if (input.by !== undefined) {
		if (
			!input.by ||
			typeof input.by !== "object" ||
			!BY_KINDS.has(input.by.kind) ||
			typeof input.by.id !== "string" ||
			input.by.id.length === 0
		) {
			throw new TypeError("Invalid audit actor");
		}
		out.by = { kind: input.by.kind, id: str(input.by.id, "by.id") };
	}
	if (input.action !== undefined) {
		if (!input.action || typeof input.action !== "object") {
			throw new TypeError("Invalid audit action");
		}
		const a = input.action;
		const preview = truncateCodePoints(str(a.preview, "action.preview")).value;
		let computer: AuditComputerAction | undefined;
		if (a.computer !== undefined) {
			const scriptTrunc = truncateCodePoints(str(a.computer.script, "action.computer.script"));
			computer = {
				route: "computer",
				scriptHash: str(a.computer.scriptHash, "action.computer.scriptHash"),
				script: scriptTrunc.value,
				truncated: Boolean(a.computer.truncated) || scriptTrunc.truncated,
			};
		}
		let checkedAmount: number | undefined;
		if (a.amount !== undefined) {
			if (typeof a.amount !== "number" || !Number.isSafeInteger(a.amount) || a.amount < 0) {
				throw new TypeError("Invalid action amount");
			}
			checkedAmount = a.amount;
		}
		out.action = {
			tool: str(a.tool, "action.tool"),
			argsDigest: str(a.argsDigest, "action.argsDigest"),
			preview,
			...(a.class !== undefined ? { class: str(a.class, "action.class") } : {}),
			...(a.audience !== undefined ? { audience: str(a.audience, "action.audience") } : {}),
			...(a.principal !== undefined ? { principal: str(a.principal, "action.principal") } : {}),
			...(a.destination !== undefined
				? { destination: str(a.destination, "action.destination") }
				: {}),
			...(a.currency !== undefined ? { currency: str(a.currency, "action.currency") } : {}),
			...(a.route !== undefined ? { route: str(a.route, "action.route") } : {}),
			...(a.reversible === "yes" || a.reversible === "with_effort" || a.reversible === "no"
				? { reversible: a.reversible }
				: {}),
			...(computer !== undefined ? { computer } : {}),
			...(checkedAmount !== undefined ? { amount: checkedAmount } : {}),
			...(a.unclassified ? { unclassified: true } : {}),
		};
	}
	return out;
}

const EXPLAIN_SUBJECTS: Readonly<Record<AuditKind, string>> = {
	action: "The tool action",
	approval: "The approval request",
	guard: "The guardrail decision",
	rule: "The rule change",
	access: "The access change",
	secret_use: "The use of a stored secret",
	spend: "The payment",
	ingress: "The incoming event",
	capability: "The capability change",
	halt: "The stop or pause",
	resume: "The request to resume",
	cap: "The budget change",
	move: "The thread move",
	export: "The export",
	delete: "The deletion",
	diagnostics: "The diagnostics bundle",
	update: "The update",
	checkpoint: "The audit checkpoint",
};

const EXPLAIN_OUTCOMES: Readonly<Record<AuditOutcome, string>> = {
	done: "completed",
	failed: "failed",
	unknown: "has an unknown outcome",
	denied_by_rule: "was denied by a rule",
	asked: "required confirmation",
	approved: "was approved",
	declined: "was declined",
};

export function explainAuditRecord(record: AuditRecord): string {
	const action = record.action;
	const by = record.by;
	const actors = new Set<string>();
	if (record.agent) actors.add(`agent ${record.agent}`);
	if (by) {
		const actorKind =
			by.kind === "owner_device"
				? "owner device"
				: by.kind === "owner_channel"
					? "owner channel"
					: "agent";
		actors.add(`${actorKind} ${by.id}`);
	}
	const cause = record.cause;
	const parts: string[] = [
		Object.hasOwn(EXPLAIN_SUBJECTS, record.kind)
			? EXPLAIN_SUBJECTS[record.kind]
			: `The ${record.kind} event`,
	];
	if (action) {
		parts.push(`using ${action.tool}${action.destination ? ` for ${action.destination}` : ""}`);
	}
	if (actors.size > 0) {
		parts.push(`by ${[...actors].join(" and ")}`);
	}
	if (cause) {
		parts.push(
			`in response to ${cause.originClass}${cause.originPrincipal ? ` from ${cause.originPrincipal}` : ""}`,
		);
	}
	parts.push(
		record.outcome && Object.hasOwn(EXPLAIN_OUTCOMES, record.outcome)
			? EXPLAIN_OUTCOMES[record.outcome]
			: "was recorded",
	);
	const detail = action?.preview || record.reason;
	if (detail) {
		parts.push(`(${detail})`);
	}
	return `${parts.join(" ")}.`;
}

export function daemonUpdateAudit(
	host: string,
	activeVersion: string,
	update: DaemonUpdateAuditInput,
	observedAt: number,
): AuditInput[] {
	if (update.phase !== "committed" && update.phase !== "rolled_back") return [];
	const previous = decodeSemVer(update.fromVersion);
	const next = decodeSemVer(update.toVersion);
	if (!update.id || (update.phase === "committed" ? next : previous) !== activeVersion) {
		throw new Error("The recorded update and active daemon version disagree");
	}
	if (previous === next) return [];
	const makeInput = (
		phase: "committed" | "rolled_back",
		at: number,
		reason: string,
	): AuditInput => ({
		requestId: derivedKey("daemon.update", host, update.id, phase),
		record: {
			kind: "update",
			update: {
				id: update.id,
				targetVersion: next,
				fromVersion: previous,
				outcome: phase === "committed" ? "applied" : "rolled_back",
			},
			at: new Date(at).toISOString(),
			reason,
			outcome: phase === "committed" ? "done" : "failed",
			cause: { originClass: "system" },
		},
	});
	const records: AuditInput[] = [];
	if (update.committedAt !== undefined) {
		records.push(
			makeInput("committed", update.committedAt, `Daemon changed from ${previous} to ${next}`),
		);
	} else if (update.phase === "committed") {
		throw new Error("Committed daemon version has no commit timestamp");
	}
	if (update.phase === "rolled_back") {
		const reason =
			update.committedAt === undefined
				? `Update to ${next} rolled back before activation. Daemon remains at ${previous}`
				: `Daemon rolled back from ${next} to ${previous}`;
		records.push(makeInput("rolled_back", observedAt, reason));
	}
	return records;
}
