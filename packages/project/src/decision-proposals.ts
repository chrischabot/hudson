import { DecisionView, OptionNumber } from "@hudson/protocol/decision-view";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { decisionCardOf } from "./decision-cards.ts";
import { decisionFacts, SOURCE_REF, settledAs } from "./decision-sources.ts";
import {
	getDecisionOrThrow,
	openHeldConnectorDecision,
	openOrFoldDecisionSync,
	withdrawDecisionSync,
} from "./decisions.ts";
import type { ApplyRequest } from "./home.ts";
import { activeInstructions, settleByInstruction, untilName } from "./instructions.ts";
import { RefusalSignal } from "./refusals.ts";

const SHAPES = `sources and needs take an artifact SHA-256, or "decision:", "memory:", "mission:", "check:" or "event:" followed by the id, or "plan:" followed by its version.
detail is JSON text. Every key is optional. option is the position in options, from 0.
{"title":"short name, up to 80 characters","context":["what the reader needs first"],"gaps":["what failed or nobody checked"],
"why":"reason for the recommendation","doubt":"best reason against it","waiting":"what it costs to leave this open",
"outcomes":[{"option":0,"result":"what happens","risk":"main uncertainty","needs":["a source that has to hold"]}],
"related":[{"decision":"<decisionId>","reason":"why they belong together","first":true}],
"view":one of the comparisons below}
first: that answer has to come before this one.
To take an ask back, send its decisionId with {"withdraw":"reason"}.
{"kind":"release","build":"<sha256 going out>","tested":"<sha256 the checks ran on>"|null,"reach":[{"option":0,"who":"Support team","people":40}],"back":"how to undo it"|null}
{"kind":"versions","versions":[{"option":0,"digest":"<sha256>","name":"Keep both"}]}
{"kind":"amount","result":"Monthly revenue","currency":"GBP"|null,"per":"month","inputs":[{"id":"users","label":"Eligible people","unit":"count|percent|money","value":100|null,"low":0,"high":500,"basis":"observed|assumed","from":"where it comes from"}],"plans":[{"option":0,"values":{"users":100}}]} Hudson multiplies the inputs.
{"kind":"approach","rows":[{"label":"Cost","cells":["one per option"]}]}
{"kind":"schedule","zones":["Europe/London"],"windows":[{"label":"Support","from":"2026-12-16T09:00","until":"2026-12-16T16:00"}],"plans":[{"option":0,"from":"…","until":"…"}],"quiet":{"label":"No missed file for 24 hours","since":"…","until":"…","seen":"last time it was checked"}}
{"kind":"changes","job":"<change job id>"}
{"kind":"instruction","words":"what to do from now on, in the owner's terms","example":"a case it settles, with the answer","except":"a case you would still ask about","until":{"mission":"<missionId>"}|{"at":"2026-12-20T18:00","zone":"Europe/London"}|null} The first option agrees to it.
An answer the owner already gave as an instruction: add "settledBy":{"instruction":"<id>","option":0,"because":"why it covers this"}. plan_page lists the ids. The question closes with that answer and they can check it. When it isn't clearly covered, ask.
Times are local to the first zone unless they carry an offset.`;

const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

const refuse = (detail: string): never => {
	throw new RefusalSignal("invalid_decision", { detail });
};

const offsetAt = (at: number, zone: string) => {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-CA", {
			timeZone: zone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: "h23",
		})
			.formatToParts(at)
			.map((part) => [part.type, Number(part.value)]),
	);
	const { day = 1, hour = 0, minute = 0, month = 1, second = 0, year = 1970 } = parts;
	return Date.UTC(year, month - 1, day, hour, minute, second) - at;
};

function instant(value: unknown, zone: string): number {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u.test(value))
		return refuse(`Write times like 2026-12-16T15:00.`);
	if (/(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) return Date.parse(value);
	const wall = Date.parse(`${value}Z`);
	const candidates = [-86_400_000, 0, 86_400_000]
		.map((near) => wall - offsetAt(wall + near, zone))
		.filter((at) => at + offsetAt(at, zone) === wall)
		.sort((a, b) => a - b);
	return (
		candidates[0] ??
		refuse(`${value} does not exist in ${zone} because the clocks change. Choose another time.`)
	);
}

const parsed = (value: unknown): unknown => {
	try {
		return JSON.parse(text(value));
	} catch {
		return null;
	}
};

function readView(value: unknown, options: number): DecisionView {
	const raw = value as {
		readonly kind?: unknown;
		readonly zones?: readonly string[];
		readonly windows?: readonly Record<string, unknown>[];
		readonly plans?: readonly Record<string, unknown>[];
		readonly quiet?: Record<string, unknown>;
		readonly until?: { readonly at?: unknown; readonly zone?: string } | null;
	} | null;
	const zone = raw?.zones?.[0];
	const timed = (item: Record<string, unknown>) => ({
		...item,
		from: instant(item.from, zone ?? "UTC"),
		until: instant(item.until, zone ?? "UTC"),
	});
	const known = () => {
		try {
			for (const name of raw?.zones ?? []) new Intl.DateTimeFormat("en", { timeZone: name });
			return true;
		} catch {
			return false;
		}
	};
	const ready =
		raw?.kind === "schedule" && zone !== undefined && known()
			? {
					...raw,
					windows: (raw.windows ?? []).map(timed),
					plans: (raw.plans ?? []).map(timed),
					...(raw.quiet
						? {
								quiet: {
									...raw.quiet,
									since: instant(raw.quiet.since, zone),
									until: instant(raw.quiet.until, zone),
									seen: instant(raw.quiet.seen, zone),
								},
							}
						: {}),
				}
			: raw?.kind === "instruction" && raw.until?.at !== undefined
				? { ...raw, until: { at: instant(raw.until.at, raw.until.zone ?? "UTC") } }
				: raw;
	const view = Option.getOrUndefined(
		Schema.decodeUnknownOption(DecisionView)(ready, { onExcessProperty: "error" }),
	);
	if (view === undefined) return refuse(SHAPES);
	const named =
		view.kind === "release"
			? view.reach
			: view.kind === "versions"
				? view.versions
				: view.kind === "amount" || view.kind === "schedule"
					? view.plans
					: [];
	if (named.some(({ option }) => option >= options))
		refuse("The view names an option that is not in options. Count from 0.");
	if (view.kind === "approach" && view.rows.some(({ cells }) => cells.length !== options))
		refuse("Each approach row needs one cell for every option.");
	if (view.kind === "schedule" && [...view.windows, ...view.plans].some((w) => w.until <= w.from))
		refuse("Each window has to end after it starts.");
	if (view.kind === "amount") {
		const ids = new Set(view.inputs.map((input) => input.id));
		if (view.plans.some(({ values }) => Object.keys(values).some((id) => !ids.has(id))))
			refuse("A plan names an input that is not in inputs.");
	}
	return view;
}

const Detail = Schema.Struct({
	withdraw: Schema.optionalKey(Schema.String),
	title: Schema.optionalKey(Schema.String),
	context: Schema.optionalKey(Schema.Array(Schema.String)),
	gaps: Schema.optionalKey(Schema.Array(Schema.String)),
	why: Schema.optionalKey(Schema.String),
	doubt: Schema.optionalKey(Schema.String),
	waiting: Schema.optionalKey(Schema.String),
	outcomes: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				option: OptionNumber,
				result: Schema.String,
				risk: Schema.optionalKey(Schema.String),
				needs: Schema.optionalKey(Schema.Array(Schema.String)),
			}),
		),
	),
	related: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				decision: Schema.String,
				reason: Schema.String,
				first: Schema.optionalKey(Schema.Boolean),
			}),
		),
	),
	view: Schema.optionalKey(Schema.Unknown),
	settledBy: Schema.optionalKey(
		Schema.Struct({
			instruction: Schema.String,
			option: OptionNumber,
			because: Schema.String,
		}),
	),
});
const decodeDetail = Schema.decodeUnknownOption(Detail);

function readRelated(
	tx: SqliteReadSyncTx,
	scope: string,
	id: string,
	named: NonNullable<(typeof Detail.Type)["related"]>,
) {
	const related = named.map(({ decision, first, reason }) => {
		const was = settledAs(tx, scope, decision);
		return was === "gone"
			? refuse("related names a decision that is not in this project.")
			: { decision, reason, first: first === true, was };
	});
	const reaches = (from: string, seen: ReadonlySet<string>): boolean =>
		from === id ||
		(!seen.has(from) &&
			(decisionCardOf(tx, from)?.related ?? []).some(
				(next) => next.first && reaches(next.decision, new Set([...seen, from])),
			));
	if (related.some((next) => next.first && reaches(next.decision, new Set())))
		refuse("These two questions would wait for each other. Decide which one comes first.");
	return related;
}

const readDetail = (tx: SqliteReadSyncTx, value: unknown, now: number): typeof Detail.Type => {
	if (text(value) === "") return {};
	const detail = Option.getOrUndefined(decodeDetail(parsed(value), { onExcessProperty: "error" }));
	if (detail) return detail;
	const active = activeInstructions(tx, now);
	return refuse(
		active.length === 0 ? SHAPES : `${SHAPES}\nThe owner's instructions: ${JSON.stringify(active)}`,
	);
};

// invariant(mission-control-16): a manager supplies words and references. It can say what failed or what nobody checked, and it can never state that something passed: only Hudson's own records say that.
function proposalCard(
	tx: SqliteReadSyncTx,
	scope: string,
	id: string,
	args: Readonly<Record<string, unknown>>,
	detail: typeof Detail.Type,
): unknown {
	if (args.card !== undefined) refuse("Name what the choice rests on in sources instead.");
	const options = list(args.options).length;
	const sources = list(args.sources).map(text);
	const {
		gaps = [],
		outcomes = [],
		related = [],
		settledBy: _settled,
		view: raw,
		withdraw: _back,
		...words
	} = detail;
	const read = raw === undefined ? undefined : readView(raw, options);
	const ends = read?.kind === "instruction" ? untilName(tx, read) : null;
	const view = read && ends ? { ...read, untilName: ends } : read;
	for (const ref of [...sources, ...outcomes.flatMap((outcome) => outcome.needs ?? [])])
		if (!SOURCE_REF.test(ref))
			refuse(
				'Sources are an artifact SHA-256, or "decision:", "memory:", "mission:", "check:" or "event:" followed by the id.',
			);
	if (outcomes.some(({ option }) => option >= options))
		refuse("Each outcome names an option by its position in options, from 0.");
	return {
		...words,
		...(gaps.length > 0 ? { evidence: gaps.map((label) => ({ label, outcome: "missing" })) } : {}),
		...(outcomes.length > 0 ? { outcomes } : {}),
		...(sources.length > 0 ? { sources } : {}),
		...(view ? { view } : {}),
		...(related.length > 0 ? { related: readRelated(tx, scope, id, related) } : {}),
	};
}

export function openDecisionSync(
	tx: SqliteSyncTx,
	{ args, grant, op }: ApplyRequest,
	nowMs: number,
	authority: "owner" | "manager",
) {
	const id = text(args.decisionId);
	const detail = op === "decision_propose" ? readDetail(tx, args.detail, nowMs) : {};
	if (op === "decision_propose") {
		if (typeof args.heldEffectKey === "string")
			return openHeldConnectorDecision(
				tx,
				grant.projectId,
				args.heldEffectKey,
				grant.actorId,
				nowMs,
			);
		if (detail.withdraw)
			return {
				decision: withdrawDecisionSync(tx, id, grant.actorId, nowMs, detail.withdraw),
				folded: true,
			};
		if (!id) refuse("Give the ask a decisionId so you can correct or withdraw it later.");
	}
	const proposed = op === "decision_propose";
	const opened = openOrFoldDecisionSync(tx, {
		scope: grant.projectId,
		id,
		revise: proposed,
		approval: proposed ? undefined : args.approval,
		...(typeof args.expectedVersion === "number" ? { expectedVersion: args.expectedVersion } : {}),
		foldKey: text(args.foldKey) || (proposed ? id : ""),
		askerId: grant.actorId,
		authority,
		question: String(args.question ?? "").trim(),
		options: list(args.options).map(String),
		...(typeof args.recommendation === "string" ? { recommendation: args.recommendation } : {}),
		card: proposed ? { card: proposalCard(tx, grant.projectId, id, args, detail) } : args,
		...(typeof args.reversibleDefault === "string"
			? { reversibleDefault: args.reversibleDefault }
			: {}),
		...(typeof args.defaultAt === "number" ? { defaultAt: args.defaultAt } : {}),
		nowMs,
	});
	if (!detail.settledBy) return opened;
	const { decision } = opened;
	const facts = decisionFacts(
		tx,
		grant.projectId,
		decision.id,
		decisionCardOf(tx, decision.id),
		nowMs,
	);
	const { option } = detail.settledBy;
	const blocked = facts.held
		? "Another question comes first."
		: facts.blocked.find((entry) => entry.option === option)?.reason;
	const settled = settleByInstruction(tx, decision, detail.settledBy, blocked, nowMs);
	return { decision: getDecisionOrThrow(tx, decision.id), folded: opened.folded, settled };
}

export const proposalReceipt = ({
	decision,
	folded,
	...rest
}: ReturnType<typeof openDecisionSync>) => ({
	decisionId: decision.id,
	folded,
	version: decision.version,
	...("settled" in rest ? { settled: rest.settled } : {}),
});
