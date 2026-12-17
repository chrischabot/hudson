import { afterAll, beforeAll, expect, test } from "bun:test";
import { type SspResult, sspMethodTable } from "@hudson/protocol/ssp";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { openScenarioClient } from "../replay/scenarios.ts";
import { connectRaw, type InProcessDaemon, startInProcessDaemon } from "../replay/session-trace.ts";
import { startSpendHost } from "./fixtures/spend-host.ts";

const profileId = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

let daemon: InProcessDaemon;
let owner: Awaited<ReturnType<typeof openScenarioClient>>;
let member: Awaited<ReturnType<typeof openScenarioClient>>;
const connections: { close: () => void }[] = [];

const open = async (socket: "owner" | "daemon") => {
	const connection = await connectRaw(daemon.socketPath(socket));
	connections.push(connection);
	return openScenarioClient(connection, daemon.tokenFor(socket));
};

beforeAll(async () => {
	daemon = await startInProcessDaemon();
	owner = await open("owner");
	member = await open("daemon");
}, 60_000);

afterAll(async () => {
	for (const connection of connections) connection.close();
	await daemon.stop();
});

const decodesAsLedger = (value: unknown) =>
	Exit.isSuccess(
		Schema.decodeUnknownExit(
			sspMethodTable["ledger.query"].result as Schema.Codec<unknown, unknown, never, never>,
		)(value),
	);

const usageRow = (input: {
	readonly id: string;
	readonly hostId: string;
	readonly threadId?: string;
	readonly purpose: "generation" | "compaction";
	readonly inputTokens: number;
	readonly cachedTokens: number;
	readonly outputTokens: number;
	readonly credits: number;
}) => ({
	id: input.id,
	started_at: Date.now(),
	profile_id: profileId,
	host_id: input.hostId,
	...(input.threadId !== undefined ? { thread_id: input.threadId } : {}),
	agent_kind: "thread",
	purpose: input.purpose,
	trigger: "owner_input",
	lease_class: "interactive",
	route: "siwc",
	model: "gpt-5.2-codex",
	input_tokens: input.inputTokens,
	cached_input_tokens: input.cachedTokens,
	output_tokens: input.outputTokens,
	status: "completed",
	est_credits: input.credits,
});

test("ledger.query serves the host's usage ledger to the owner and refuses members", async () => {
	const identity = await owner.call("host.identity");
	const hostId = (identity.result as { readonly hostId: string }).hostId;
	const created = await owner.call("thread.create", { title: "Ledger subject" });
	const threadId = (created.result as { readonly threadId: string }).threadId;
	const forwarded = await owner.call("usage.forward", {
		rows: [
			usageRow({
				id: "ledger-turn-1",
				hostId,
				threadId,
				purpose: "generation",
				inputTokens: 1200,
				cachedTokens: 600,
				outputTokens: 300,
				credits: 2,
			}),
			usageRow({
				id: "ledger-compaction-1",
				hostId,
				threadId,
				purpose: "compaction",
				inputTokens: 800,
				cachedTokens: 0,
				outputTokens: 100,
				credits: 1,
			}),
			usageRow({
				id: "ledger-hostwide-1",
				hostId,
				purpose: "generation",
				inputTokens: 50,
				cachedTokens: 0,
				outputTokens: 50,
				credits: 0.5,
			}),
		],
	});
	expect(forwarded).toMatchObject({ ok: true, result: { acknowledged: 3 } });

	const window = {
		from: new Date(Date.now() - 3_600_000).toISOString(),
		to: new Date(Date.now() + 3_600_000).toISOString(),
	};
	const today = new Date().toISOString().slice(0, 10);

	const byThread = await owner.call("ledger.query", {
		scope: { kind: "account" },
		...window,
		groupBy: "thread",
	});
	expect(byThread.ok).toBe(true);
	expect(decodesAsLedger(byThread.result)).toBe(true);
	const account = byThread.result as SspResult<"ledger.query">;
	expect(account.usage.requests).toBe(3);
	expect(account.usage.tokenKinds).toEqual({
		input: 2050,
		output: 450,
		cachedInput: 600,
		reasoning: 0,
	});
	expect(account.usage.estimatedCredits).toBeCloseTo(3.5);
	expect(account.usage.money).toEqual([]);
	expect(account.usage.days).toEqual([expect.objectContaining({ date: today, requests: 3 })]);
	expect(
		Object.fromEntries((account.usage.byTrigger ?? []).map((t) => [t.trigger, t.requests])),
	).toEqual({
		turn: 2,
		compaction: 1,
	});
	expect(account.payments.items).toEqual([]);
	expect(account.rows).toEqual([
		{ key: "(unattributed)", money: [], unmeasuredPayments: 0, tokens: 100, credits: 0.5 },
		{ key: threadId, money: [], unmeasuredPayments: 0, tokens: 2400, credits: 3 },
	]);

	const scoped = await owner.call("ledger.query", {
		scope: { kind: "thread", ref: threadId },
		...window,
		groupBy: "purpose",
	});
	expect(scoped.ok).toBe(true);
	const thread = scoped.result as SspResult<"ledger.query">;
	expect(thread.usage.requests).toBe(2);
	expect(thread.rows.map((row) => [row.key, row.tokens])).toEqual([
		["compaction", 900],
		["turn", 1500],
	]);

	const reversed = await owner.call("ledger.query", {
		scope: { kind: "account" },
		from: window.to,
		to: window.from,
		groupBy: "day",
	});
	expect(reversed).toMatchObject({ ok: false, error: { code: "invalid" } });

	expect(
		await member.call("ledger.query", { scope: { kind: "account" }, ...window, groupBy: "day" }),
	).toMatchObject({ ok: false, error: { code: "forbidden" } });
}, 60_000);

test("ledger.query reports spend that the policy recorded for runner payments, by merchant and thread, in pages", async () => {
	const host = await startSpendHost();
	try {
		const merchant = "merchant:northwind-outfitters";
		const preauthId = "pa_01J9SPND000000000000000001";
		const jacketThread = "thr_01J9SPND000000000000000011";
		const bootsThread = "thr_01J9SPND000000000000000012";
		await host.allowSpend({ id: preauthId, merchant, perAction: { minor: 5000, currency: "USD" } });
		const spend = (
			threadId: string,
			effectKey: string,
			what: string,
			minor: number,
			outcome: "done" | "failed",
		) =>
			host.recordSpend({
				threadId,
				effectKey,
				merchant,
				what,
				amount: { minor, currency: "USD" },
				outcome,
			});
		expect(await spend(jacketThread, "order-1", "Trail jacket", 4999, "done")).toEqual({
			covered: preauthId,
		});
		await spend(bootsThread, "order-2", "Boots", 1200, "done");
		await spend(bootsThread, "order-3", "Gaiters", 3000, "failed");

		const window = {
			from: new Date(Date.now() - 3_600_000).toISOString(),
			to: new Date(Date.now() + 3_600_000).toISOString(),
		};
		const today = new Date().toISOString().slice(0, 10);
		const query = async (params: Record<string, unknown>) => {
			const result = await host.owner("ledger.query", { ...window, ...params });
			expect(decodesAsLedger(result)).toBe(true);
			return result as unknown as SspResult<"ledger.query">;
		};

		const byMerchant = await query({ scope: { kind: "account" }, groupBy: "merchant" });
		expect(byMerchant.usage.money).toEqual([{ minor: 6199, currency: "USD" }]);
		expect(byMerchant.usage.unmeasuredPayments).toBe(0);
		expect(byMerchant.usage.days).toEqual([
			expect.objectContaining({ date: today, money: [{ minor: 6199, currency: "USD" }] }),
		]);
		expect(byMerchant.rows).toEqual([
			{ key: merchant, money: [{ minor: 6199, currency: "USD" }], unmeasuredPayments: 0 },
		]);
		expect(
			byMerchant.payments.items.map((item) => [
				item.effectKey,
				item.thread,
				item.state,
				item.amount?.minor,
				item.authorisedBy,
			]),
		).toEqual([
			["order-1", jacketThread, "settled", 4999, preauthId],
			["order-2", bootsThread, "settled", 1200, preauthId],
			["order-3", bootsThread, "failed", 3000, preauthId],
		]);

		const byThread = await query({ scope: { kind: "account" }, groupBy: "thread" });
		expect(byThread.rows.map((row) => [row.key, row.money])).toEqual([
			[jacketThread, [{ minor: 4999, currency: "USD" }]],
			[bootsThread, [{ minor: 1200, currency: "USD" }]],
		]);

		const boots = await query({ scope: { kind: "thread", ref: bootsThread }, groupBy: "day" });
		expect(boots.usage.money).toEqual([{ minor: 1200, currency: "USD" }]);
		expect(boots.payments.items.map((item) => item.effectKey)).toEqual(["order-2", "order-3"]);

		const firstPage = await query({
			scope: { kind: "account" },
			groupBy: "day",
			payments: { limit: 2 },
		});
		expect(firstPage.payments.items.map((item) => item.effectKey)).toEqual(["order-1", "order-2"]);
		expect(firstPage.payments.next?.effectKey).toBe("order-2");
		const secondPage = await query({
			scope: { kind: "account" },
			groupBy: "day",
			payments: {
				limit: 2,
				...(firstPage.payments.next ? { after: firstPage.payments.next } : {}),
			},
		});
		expect(secondPage.payments.items.map((item) => item.effectKey)).toEqual(["order-3"]);
		expect(secondPage.payments.next).toBeUndefined();
	} finally {
		await host.stop();
	}
}, 120_000);
