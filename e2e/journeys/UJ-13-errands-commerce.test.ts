import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWebApp } from "@hudson/web/build";
import { serveOwnerRoom } from "@hudson/web/owner-room";
import { chromium } from "playwright";
import {
	connectTelegram,
	startChannelHost,
	startTelegramDouble,
	until,
} from "../channels/driver.ts";
import { hudson } from "../edge/cli.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const OWNER_CHAT = 8181;
const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
type Item = { type?: string; role?: string; call_id?: string; output?: unknown; content?: unknown };
type Order = { shop: string; totalMinor: number; last4: string; expiry: string };
type Interaction = {
	id: string;
	status: string;
	revision?: number;
	payload?: Record<string, unknown>;
};

const checkoutHtml = (shop: string, totalMinor: number) => `<!doctype html>
<html lang="en"><head><title>Northwind Outfitters - Checkout</title></head><body>
<div data-merchant="Northwind Outfitters"></div>
<ul class="order-summary"><li data-line-item="waxed-jacket" data-quantity="1" data-price="$${(totalMinor / 100).toFixed(2)}">Waxed trail jacket</li></ul>
<p>Order total: <span id="total" data-checkout-total data-currency="USD">$${(totalMinor / 100).toFixed(2)}</span></p>
<form method="post" action="/shop/${shop}/order">
<input name="number" autocomplete="cc-number" placeholder="Card number">
<input name="month" autocomplete="cc-exp-month" placeholder="MM">
<input name="year" autocomplete="cc-exp-year" placeholder="YY">
<input name="cvc" autocomplete="cc-csc" placeholder="CVC">
<button type="submit" id="place-order">Pay now</button>
</form>
</body></html>`;

const turnOf = (request: Record<string, unknown>) => {
	const input = (request.input ?? []) as Item[];
	const lastUser = input.findLastIndex((item) => item.role === "user");
	const outputs = new Map<string, string>();
	for (const item of input.slice(lastUser + 1)) {
		if (item.type === "function_call_output" && item.call_id)
			outputs.set(item.call_id, JSON.stringify(item.output));
	}
	return { said: JSON.stringify(input[lastUser]?.content ?? ""), outputs };
};

test(
	"UJ-13: errand quote holds for Allow once, preauthorisation persists, and crash mid-checkout reconciles one order without double charge",
	async () => {
		await using clean = new AsyncDisposableStack();
		const assetsRoot = await mkdtemp(join(tmpdir(), "hh-uj13-web-"));
		clean.defer(() => rm(assetsRoot, { recursive: true, force: true }));

		const prices = new Map<string, number>([
			["jacket", 4999],
			["reconcile", 2500],
		]);
		const orders: Order[] = [];
		const held = new Map<string, PromiseWithResolvers<void>>();
		const shopServer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const [, , shop = "", page = ""] = new URL(request.url).pathname.split("/");
				const price = prices.get(shop);
				if (price === undefined) return new Response("Not found", { status: 404 });
				if (page === "checkout")
					return new Response(checkoutHtml(shop, price), {
						headers: { "content-type": "text/html" },
					});
				if (page === "order" && request.method === "POST") {
					const form = await request.formData();
					const number = String(form.get("number") ?? "");
					orders.push({
						shop,
						totalMinor: price,
						last4: number.slice(-4),
						expiry: `${String(form.get("month"))}/${String(form.get("year"))}`,
					});
					const orderId = `NW-${1000 + orders.length}`;
					await held.get(shop)?.promise;
					return new Response(
						`<!doctype html><html lang="en"><head><title>Thank you</title></head><body><div data-confirmation><p>Order <span data-order-id>${orderId}</span> is confirmed.</p></div></body></html>`,
						{ headers: { "content-type": "text/html" } },
					);
				}
				return new Response("Not found", { status: 404 });
			},
		});
		clean.defer(() => shopServer.stop(true));

		const model = startResponses((request) => {
			const { said, outputs } = turnOf(request);
			const shop = /shop\/([a-z]+)\/checkout/u.exec(said)?.[1];
			if (!shop) return "Errand standing by.";
			if (!outputs.has(`open-${shop}`))
				return [
					{
						name: "call_tool",
						id: `open-${shop}`,
						args: {
							name: "browser_navigate",
							arguments: { url: `${shopServer.url.origin}/shop/${shop}/checkout` },
						},
					},
				];
			if (!outputs.has(`pay-${shop}`))
				return [
					{ name: "call_tool", id: `pay-${shop}`, args: { name: "browser_pay", arguments: {} } },
				];
			return `Errand checkout finished: ${outputs.get(`pay-${shop}`)}`;
		});
		clean.defer(() => model.endpoint.stop(true));

		const telegram = startTelegramDouble();
		clean.defer(async () => telegram.stop());

		const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`);
		clean.defer(host.stop);
		await connectTelegram(host, telegram, OWNER_CHAT);

		await host.call("capability.secret.set", {
			name: "personal-visa",
			card: {
				number: "4242424242424242",
				expMonth: "12",
				expYear: "30",
				cvc: "123",
				brand: "Visa",
			},
		});

		const openApproval = (threadId: string) =>
			until(async () => {
				const { interactions } = (await host.call("interaction.list", { threadId })) as {
					interactions: Interaction[];
				};
				return interactions.find(
					(interaction) =>
						interaction.status === "open" && interaction.payload?.kind === "payment.approve",
				);
			}, 60_000);

		const waitFinished = (threadId: string) =>
			until(async () => {
				const entries = JSON.stringify(
					await host
						.call("thread.entries", { thread: threadId, conversation: "active", bodies: "full" })
						.catch(() => undefined),
				);
				return entries?.includes("Errand checkout finished") ? entries : undefined;
			}, 60_000);

		const jacketThread = "thr_01J9MANT000000000000000131";
		await host.call("thread.create", {
			threadId: jacketThread,
			kind: "errand",
			title: "Waxed jacket errand",
			inferenceProfileId: PROFILE,
		});
		const assets = await buildWebApp(assetsRoot);
		const room = await serveOwnerRoom({ assets, threadId: jacketThread, home: host.home });
		clean.defer(room.close);

		const browser = await chromium.launch();
		clean.defer(() => browser.close());
		const page = await browser.newPage();
		await page.goto(room.url, { waitUntil: "domcontentloaded" });
		await page
			.getByRole("textbox", { name: "Message composer" })
			.fill(`Buy the waxed trail jacket at ${shopServer.url.origin}/shop/jacket/checkout`);
		await page.getByRole("button", { name: "Send message" }).click();

		const firstQuote = await openApproval(jacketThread);
		expect(firstQuote.payload).toMatchObject({
			merchant: "Northwind Outfitters",
			totalMinor: 4999,
			currency: "USD",
			rail: "vault_card",
			instrument: "Visa ····4242",
		});
		expect(String(firstQuote.payload?.screenshotSha256)).toMatch(/^[0-9a-f]{64}$/u);
		expect(orders.filter((order) => order.shop === "jacket")).toHaveLength(0);

		const allowed = await hudson(host.home, ["approval", "allow", firstQuote.id, "--json"]);
		expect(allowed.code, allowed.stderr).toBe(0);

		const firstEntries = await waitFinished(jacketThread);
		expect(firstEntries).toContain("Payment completed: order NW-");
		expect(orders.filter((order) => order.shop === "jacket")).toEqual([
			{ shop: "jacket", totalMinor: 4999, last4: "4242", expiry: "12/30" },
		]);
		await page
			.getByText("Payment completed: order NW-", { exact: false })
			.first()
			.waitFor({ timeout: 30_000 });

		const preauthId = "pa_01J9MANT000000000000000131";
		await host.call("preauth.set", {
			preauth: {
				id: preauthId,
				kind: "spend",
				scope: { kind: "account" },
				statement: "Preauthorise Northwind Outfitters errands up to $50 per order.",
				merchants: ["merchant:northwind-outfitters"],
				perAction: { minor: 5000, currency: "USD" },
				source: { kind: "settings" },
				createdAt: new Date().toISOString(),
			},
		});
		const listedPreauth = (await host.call("preauth.list", {})) as {
			preauths: { id: string; kind: string; perAction?: { minor: number; currency: string } }[];
		};
		expect(listedPreauth.preauths).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: preauthId,
					kind: "spend",
					perAction: { minor: 5000, currency: "USD" },
				}),
			]),
		);

		const reconcileThread = "thr_01J9MANT000000000000000132";
		held.set("reconcile", Promise.withResolvers<void>());
		clean.defer(() => held.get("reconcile")?.resolve());
		await host.call("thread.create", {
			threadId: reconcileThread,
			kind: "errand",
			title: "Reconciled errand",
			inferenceProfileId: PROFILE,
		});
		await host.call("thread.submit", {
			threadId: reconcileThread,
			text: `Buy the waxed trail jacket at ${shopServer.url.origin}/shop/reconcile/checkout`,
		});
		const secondQuote = await openApproval(reconcileThread);
		expect(secondQuote.payload).toMatchObject({ totalMinor: 2500, currency: "USD" });

		const allowedSecond = await hudson(host.home, ["approval", "allow", secondQuote.id, "--json"]);
		expect(allowedSecond.code, allowedSecond.stderr).toBe(0);

		await until(
			async () => (orders.some((order) => order.shop === "reconcile") ? true : undefined),
			60_000,
		);
		const activePid = async () =>
			(
				(await host.call("thread.get", { threadId: reconcileThread })).activeRunner as
					| { pid?: number }
					| undefined
			)?.pid;
		const cutPid = await until(activePid);
		process.kill(cutPid, "SIGKILL");
		await until(async () => {
			const pid = await activePid();
			return pid && pid !== cutPid ? pid : undefined;
		}, 60_000);

		held.get("reconcile")?.resolve();
		const reconciledEntries = await waitFinished(reconcileThread);
		expect(reconciledEntries).toContain("Payment completed: order NW-");
		expect(orders.filter((order) => order.shop === "reconcile")).toHaveLength(1);

		await host.notify({
			threadId: reconcileThread,
			noticeId: "ntc-uj13-receipt",
			urgency: "important",
			markdown: "Northwind Outfitters order reconciled without double charge.",
		});
		const receiptNotice = await until(
			() =>
				[...telegram.messages.values()].find((m) =>
					m.text.includes("reconciled without double charge"),
				),
			30_000,
		);
		expect(receiptNotice.chatId).toBe(String(OWNER_CHAT));
	},
	{ timeout: 180_000 },
);
