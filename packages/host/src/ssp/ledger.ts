import { ProjectId, ThreadId } from "@hudson/protocol/ids";
import type { SspParams } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "../errors.ts";
import { contracted, type SspDeps, type SspHandler } from "./context.ts";

type LedgerQuery = SspParams<"ledger.query">;

interface Charge {
	readonly key: string;
	readonly currency: string | null;
	readonly minor: number;
	readonly unpriced: number;
}

interface Tally {
	requests: number;
	input: number;
	output: number;
	cached: number;
	reasoning: number;
	credits: number;
}

const UNATTRIBUTED = "(unattributed)";

const SPEND_GROUPS = new Set(["thread", "project", "agent", "staff", "item", "merchant", "day"]);

const USAGE_GROUPS = new Set(["thread", "project", "purpose", "day"]);

const emptyTally = (): Tally => ({
	requests: 0,
	input: 0,
	output: 0,
	cached: 0,
	reasoning: 0,
	credits: 0,
});

const addRow = (tally: Tally, row: Readonly<Record<string, unknown>>) => {
	tally.requests += Number(row.attempts ?? 0);
	tally.input += Number(row.inputTokens ?? 0);
	tally.output += Number(row.outputTokens ?? 0);
	tally.cached += Number(row.cachedTokens ?? 0);
	tally.reasoning += Number(row.reasoningTokens ?? 0);
	tally.credits += Number(row.estimatedPlanCredits ?? 0);
};

const tallyOf = (rows: readonly Readonly<Record<string, unknown>>[]) => {
	const tally = emptyTally();
	for (const row of rows) addRow(tally, row);
	return tally;
};

const tokenKinds = (tally: Tally) => ({
	input: tally.input,
	output: tally.output,
	cachedInput: tally.cached,
	reasoning: tally.reasoning,
});

const cacheRatio = (tally: Tally) =>
	tally.input > 0 ? { cacheReadRatio: Math.min(1, tally.cached / tally.input) } : {};

const usageTotals = (rows: readonly Readonly<Record<string, unknown>>[]) => {
	const tally = tallyOf(rows);
	const byTrigger = new Map<string, Tally>();
	for (const row of rows) {
		const trigger = String(row.purpose ?? "");
		if (!trigger) continue;
		const bucket = byTrigger.get(trigger) ?? emptyTally();
		addRow(bucket, row);
		byTrigger.set(trigger, bucket);
	}
	return {
		requests: tally.requests,
		tokenKinds: tokenKinds(tally),
		estimatedCredits: tally.credits,
		...cacheRatio(tally),
		byTrigger: [...byTrigger].map(([trigger, bucket]) => ({
			trigger,
			requests: bucket.requests,
			tokenKinds: tokenKinds(bucket),
			estimatedCredits: bucket.credits,
			...cacheRatio(bucket),
		})),
	};
};

const moneyOf = (charges: readonly Charge[]) => {
	const totals = new Map<string, number>();
	let unmeasured = 0;
	for (const charge of charges) {
		unmeasured += charge.unpriced;
		if (charge.currency === null) continue;
		totals.set(charge.currency, (totals.get(charge.currency) ?? 0) + charge.minor);
	}
	return {
		money: [...totals]
			.filter(([, minor]) => minor > 0)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([currency, minor]) => ({ minor, currency })),
		unmeasuredPayments: unmeasured,
	};
};

const byKey = <T extends { readonly key: string }>(items: readonly T[]) => {
	const grouped = new Map<string, T[]>();
	for (const item of items) grouped.set(item.key, [...(grouped.get(item.key) ?? []), item]);
	return grouped;
};

const dayOf = (row: Readonly<Record<string, unknown>>) =>
	new Date(Number(row.bucketStartMs ?? 0)).toISOString().slice(0, 10);

const usageKey = (row: Readonly<Record<string, unknown>>, groupBy: string) => {
	if (groupBy === "day") return dayOf(row);
	const value = String(row[groupBy] ?? "");
	return value === "" ? UNATTRIBUTED : value;
};

export const makeLedgerQuery = (deps: SspDeps): SspHandler => {
	const { inference, policy } = deps;
	const spendLedger = (query: LedgerQuery, groupBy: LedgerQuery["groupBy"]) =>
		policy.service.spend
			.queryLedger({
				scope: query.scope.kind === "account" ? { kind: "account" } : query.scope,
				from: query.from,
				to: query.to,
				groupBy: groupBy === "purpose" ? "day" : groupBy,
				...(query.payments?.limit !== undefined ? { limit: query.payments.limit } : {}),
				...(query.payments?.after !== undefined ? { after: query.payments.after } : {}),
			})
			.pipe(policy.fail);
	const usageRows = (
		query: LedgerQuery,
		fromMs: number,
		toMs: number,
		groupBy: "purpose" | "thread" | "project",
		bucket: "raw" | "day",
	) => {
		const scope = query.scope;
		return inference.ledger.rows({
			fromMs,
			toMs,
			bucket,
			groupBy: [groupBy],
			...(scope.kind === "thread"
				? { threadId: Schema.decodeUnknownSync(ThreadId)(scope.ref) }
				: scope.kind === "project"
					? { projectId: Schema.decodeUnknownSync(ProjectId)(scope.ref) }
					: {}),
		});
	};
	return contracted(({ params }) =>
		Effect.gen(function* () {
			const query = params as LedgerQuery;
			const fromMs = Date.parse(query.from);
			const toMs = Date.parse(query.to);
			if (!(Number.isSafeInteger(fromMs) && Number.isSafeInteger(toMs) && toMs > fromMs))
				return yield* new HostCallError({
					code: "invalid",
					message: "The ledger range must end after it starts.",
				});
			const daily = yield* spendLedger(query, "day");
			const grouped: readonly Charge[] =
				query.groupBy === "day"
					? daily.charges
					: SPEND_GROUPS.has(query.groupBy)
						? (yield* spendLedger(query, query.groupBy)).charges
						: daily.charges.map((charge) => ({ ...charge, key: UNATTRIBUTED }));
			const measured = query.scope.kind !== "staff" && query.scope.kind !== "chief";
			const perDay = measured ? yield* usageRows(query, fromMs, toMs, "purpose", "day") : [];
			const perGroup =
				!measured || !USAGE_GROUPS.has(query.groupBy)
					? []
					: query.groupBy === "day" || query.groupBy === "purpose"
						? perDay
						: yield* usageRows(query, fromMs, toMs, query.groupBy as "thread" | "project", "raw");
			const usageByDay = byKey(perDay.map((row) => ({ key: dayOf(row), row })));
			const spendByDay = byKey(daily.charges);
			const days = [...new Set([...usageByDay.keys(), ...spendByDay.keys()])].sort();
			const usageByGroup = byKey(
				perGroup.map((row) => ({ key: usageKey(row, query.groupBy), row })),
			);
			const spendByGroup = byKey(grouped);
			const keys = [...new Set([...spendByGroup.keys(), ...usageByGroup.keys()])].sort();
			return {
				usage: {
					...(measured ? usageTotals(perDay) : {}),
					...moneyOf(daily.charges),
					days: days.map((date) => ({
						date,
						...(measured ? usageTotals((usageByDay.get(date) ?? []).map(({ row }) => row)) : {}),
						...moneyOf(spendByDay.get(date) ?? []),
					})),
				},
				payments: {
					items: daily.payments,
					...(daily.next !== undefined ? { next: daily.next } : {}),
				},
				rows: keys.map((key) => {
					const usage = usageByGroup.get(key);
					const tally = usage ? tallyOf(usage.map(({ row }) => row)) : undefined;
					return {
						key,
						...moneyOf(spendByGroup.get(key) ?? []),
						...(tally ? { tokens: tally.input + tally.output, credits: tally.credits } : {}),
					};
				}),
			};
		}),
	);
};
