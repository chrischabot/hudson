import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	brokerFault,
	connectBrokerDuplex,
	deterministicUlid,
	issueBrokerSessionTicket,
	makeBrokerRuntime,
	makeInMemoryDuplexPair,
	makeInMemorySidecarDriver,
	makeInMemoryStripeLinkWallet,
	makePurchaseEnvelopeId,
} from "@hudson/broker";
import * as Effect from "effect/Effect";
import { startHost, until } from "../executive/driver/host.ts";
import { requireHudsonBrowse } from "../executive/fixtures/hudson-browse.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const profile = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const TEST_PAN = "4242424242424242";
const FIXED_TEST_NUMERIC_LITERALS = [
	"4999",
	"5999",
	"2500",
	"3499",
	"4242",
	...Array.from({ length: 20 }, (_, i) => String(1001 + i)),
	...Array.from({ length: 10 }, (_, i) => String(2026 + i)),
];

const pickTestCvc = (avoid: readonly string[]): string => {
	const blocked = [...FIXED_TEST_NUMERIC_LITERALS, ...avoid];
	for (let offset = 0; offset < 9000; offset++) {
		const candidate = String(1000 + ((8479 - 1000 + offset) % 9000));
		if (blocked.every((token) => !token.includes(candidate))) return candidate;
	}
	throw new Error("No collision-free 4-digit CVC candidate found");
};
type Item = { type?: string; role?: string; call_id?: string; output?: unknown; content?: unknown };
type Order = { shop: string; totalMinor: number; last4: string; expiry: string };
type Interaction = { id: string; status: string; payload?: Record<string, unknown> };

const checkoutPage = (
	shop: string,
	totalMinor: number,
	currency: string,
	escalation?: "three_d_secure" | "captcha",
) => {
	const symbol = currency === "EUR" ? "€" : "$";
	const challengeFrame =
		escalation === "three_d_secure"
			? '<iframe title="3DS Challenge" src="about:blank"></iframe>'
			: escalation === "captcha"
				? '<iframe title="hCaptcha" src="about:blank"></iframe>'
				: "";
	return `<!doctype html>
<html lang="en"><head><title>Northwind Outfitters - Checkout</title></head><body>
<div data-merchant="Northwind Outfitters"></div>
<ul class="order-summary"><li data-line-item="trail-jacket" data-quantity="1" data-price="$${(totalMinor / 100).toFixed(2)}">Trail jacket</li></ul>
<p>Order total: <span id="total" data-checkout-total data-currency="${currency}">${symbol}${(totalMinor / 100).toFixed(2)}</span></p>
${challengeFrame}
<form method="post" action="/shop/${shop}/order">
<input name="number" autocomplete="cc-number" placeholder="Card number">
<input name="month" autocomplete="cc-exp-month" placeholder="MM">
<input name="year" autocomplete="cc-exp-year" placeholder="YY">
<input name="cvc" autocomplete="cc-csc" placeholder="CVC">
<button type="submit" id="place-order">Pay now</button>
</form>
<script>
fetch("/shop/${shop}/quote-update")
  .then((r) => r.json())
  .then((quote) => {
    const sym = quote.currency === "EUR" ? "€" : "$";
    const text = sym + (quote.minor / 100).toFixed(2);
    const total = document.getElementById("total");
    if (total.getAttribute("data-currency") !== quote.currency) total.setAttribute("data-currency", quote.currency);
    if (total.textContent !== text) total.textContent = text;
    return fetch("/shop/${shop}/quote-applied", { method: "POST" });
  })
  .catch(() => {});
</script>
</body></html>`;
};

const turnOf = (request: Record<string, unknown>) => {
	const input = (request.input ?? []) as Item[];
	const lastUser = input.findLastIndex((item) => item.role === "user");
	const outputs = new Map<string, string>();
	for (const item of input.slice(lastUser + 1))
		if (item.type === "function_call_output" && item.call_id)
			outputs.set(item.call_id, JSON.stringify(item.output));
	return { said: JSON.stringify(input[lastUser]?.content ?? ""), outputs };
};

const stripBenignCvcCollisions = (
	text: string,
	extraNumericTokens: readonly number[] = [],
): string => {
	let stripped = text
		.replace(/(?:\[::1\]|127\.0\.0\.1|localhost):\d{1,5}/g, " ")
		.replace(/(?<!\d)\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, " ")
		.replace(/[0-9a-f]{64}/gi, " ")
		.replace(/\b[0-9a-f]{32}\b/gi, " ")
		.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, " ")
		.replace(/(?<!\d)0?1\d{12}(?!\d)/g, " ")
		.replace(
			/\b(?:thr|ev|int|pe|sh|rnr|brw|ses|ar|proj|cmd|ws|sbx|dmn|st|ri|wi|dec|upd|kpr|att|cl|pl|ntf|hk|src|rl|sch|bnd|inb|out|cat|ccr|er|ol|rs|pa|cap|app|rev)_[0-7][0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{25}\b/g,
			" ",
		)
		.replace(/\b(?:run|ev|req)_[0-9a-f]{64}\b/gi, " ")
		.replace(/\b(?:acct|host|hst|prof|msg|eg|eb|p|item|proj)_[a-z2-7]{20,26}\b/g, " ")
		.replace(/\b[0-7][0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{25}\b/g, " ");
	for (const token of extraNumericTokens) {
		if (!Number.isSafeInteger(token) || token < 10000) continue;
		stripped = stripped.replace(new RegExp(`(?<!\\d)${token}(?!\\d)`, "g"), " ");
	}
	return stripped;
};

const decodeSqliteValue = (value: unknown): unknown => {
	if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
	if (Array.isArray(value)) return value.map(decodeSqliteValue);
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) out[key] = decodeSqliteValue(item);
		return out;
	}
	return value;
};

const assertNoCardSecretsPersisted = async (
	currentHost: Awaited<ReturnType<typeof startHost>>,
	threadId: string,
	cvc: string,
	benignPorts: readonly number[] = [],
) => {
	const dbPath = join(currentHost.home, "threads", threadId, "thread.sqlite");
	const rawSnapshots: string[] = [];
	for (const candidate of [dbPath, `${dbPath}-wal`]) {
		if (!existsSync(candidate)) continue;
		const raw = await readFile(candidate);
		expect(raw.includes(TEST_PAN)).toBe(false);
		rawSnapshots.push(raw.toString("utf8"));
	}
	const db = new Database(dbPath, { readonly: true });
	let nonFtsText = "";
	try {
		const tables = db
			.query(
				"SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name NOT LIKE 'thread_fts%' AND name NOT LIKE 'mem_%fts%'",
			)
			.all() as { name: string }[];
		const tableRows = tables.map(({ name }) => ({
			name,
			rows: db
				.query(`SELECT * FROM "${name.replaceAll('"', '""')}"`)
				.all()
				.map(decodeSqliteValue),
		}));
		nonFtsText = JSON.stringify(tableRows);
	} finally {
		db.close();
	}
	const intentNonces = nonFtsText.match(/(?<="intent_nonce":")[0-9a-f]{32}(?=")/gu) ?? [];
	const interactionIds =
		nonFtsText.match(/(?<="id":")int_[0-7][0-9A-HJKMNP-TV-Z]{25}(?=")/gu) ?? [];
	const observedTabIds: number[] = [];
	for (const match of nonFtsText.matchAll(/\\?"tab\\?":\s*(\d{7,})/g)) {
		const tabId = Number(match[1]);
		if (Number.isSafeInteger(tabId) && tabId >= 1_000_000) observedTabIds.push(tabId);
	}
	const extraNumericTokens = [
		...new Set([...benignPorts.filter((port) => port >= 10000), ...observedTabIds]),
	];
	const packedKeys = new Set([threadId, ...intentNonces, ...interactionIds]);
	for (const tabId of observedTabIds) {
		const ftsSuffix = String(tabId).slice(1);
		packedKeys.add(String.fromCharCode(ftsSuffix.length) + ftsSuffix);
	}
	const reference = `Order reference ${threadId.slice(-4)}`;
	const checkText = (surface: string, text: string) => {
		const checked = stripBenignCvcCollisions(text, extraNumericTokens);
		expect({
			surface,
			hasPan: text.includes(TEST_PAN),
			hasCvc: checked.includes(cvc),
		}).toEqual({ surface, hasPan: false, hasCvc: false });
		return checked;
	};
	const checkedSnapshots = rawSnapshots.map((snapshot) => {
		let contents = snapshot;
		for (const key of packedKeys) contents = contents.replaceAll(key, " ");
		return checkText("thread store", contents);
	});
	expect(intentNonces.length).toBeGreaterThan(0);
	expect(checkedSnapshots.some((text) => intentNonces.some((nonce) => text.includes(nonce)))).toBe(
		false,
	);
	expect(checkedSnapshots.some((text) => text.includes(reference))).toBe(true);
	expect(checkText("decoded tables", nonFtsText).includes(reference)).toBe(true);

	const entries = await currentHost.call("thread.entries", {
		thread: threadId,
		conversation: "active",
		bodies: "full",
	});
	const transcriptText = JSON.stringify(entries);
	expect(checkText("owner transcript", transcriptText).includes(reference)).toBe(true);

	const threadAudit = await currentHost.call("audit.query", { thread: threadId, limit: 500 });
	const threadAuditText = JSON.stringify(threadAudit);
	checkText("thread audit", threadAuditText);

	const globalAudit = await currentHost.call("audit.query", { limit: 500 });
	const globalAuditText = JSON.stringify(globalAudit);
	checkText("global audit", globalAuditText);

	await expectNoPanOrCvcLeaked(currentHost.home, cvc, extraNumericTokens);
};

const collectFilesRecursive = async (dir: string): Promise<readonly string[]> => {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	const entries = await readdir(dir, { withFileTypes: true });
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...(await collectFilesRecursive(full)));
		} else if (entry.isFile()) {
			out.push(full);
		}
	}
	return out;
};

const expectNoPanOrCvcLeaked = async (
	home: string,
	cvc: string,
	extraNumericTokens: readonly number[] = [],
) => {
	const targets: string[] = [
		join(home, "host.sqlite"),
		join(home, "host.sqlite-wal"),
		join(home, "host.sqlite-shm"),
		join(home, "logs", "daemon.out.log"),
		join(home, "logs", "daemon.err.log"),
	];
	const auditDir = join(home, "audit");
	if (existsSync(auditDir)) {
		const auditEntries = await readdir(auditDir, { withFileTypes: true });
		for (const entry of auditEntries) {
			if (entry.isFile() && /\.sqlite/u.test(entry.name)) {
				targets.push(join(auditDir, entry.name));
			}
		}
	}
	targets.push(...(await collectFilesRecursive(join(home, "blobs"))));

	let sweptCount = 0;
	for (const candidate of targets) {
		if (!existsSync(candidate)) continue;
		const raw = await readFile(candidate);
		sweptCount += 1;
		expect({ file: candidate, hasPan: raw.includes(TEST_PAN) }).toEqual({
			file: candidate,
			hasPan: false,
		});
		if (!raw.includes(cvc)) continue;
		const text = raw.toString("utf8");
		expect({
			file: candidate,
			hasCvc: stripBenignCvcCollisions(text, extraNumericTokens).includes(cvc),
		}).toEqual({
			file: candidate,
			hasCvc: false,
		});
	}
	expect(sweptCount).toBeGreaterThan(0);
};

describe("browser_pay host E2E", () => {
	const prices = new Map<string, number>();
	const currencies = new Map<string, string>();
	const escalations = new Map<string, "three_d_secure" | "captcha">();
	const declines = new Map<string, string>();
	const ambiguous = new Set<string>();
	const quoteGates = new Map<string, PromiseWithResolvers<void>>();
	const quoteApplied = new Map<string, PromiseWithResolvers<void>>();
	const orders: Order[] = [];
	const held = new Map<string, PromiseWithResolvers<void>>();

	let shopServer: ReturnType<typeof Bun.serve> | undefined;
	let endpoint: ReturnType<typeof startResponses>["endpoint"] | undefined;
	let host: Awaited<ReturnType<typeof startHost>> | undefined;
	let testCvc: string | undefined;

	const currentHost = () => {
		if (!host) throw new Error("Host not started");
		return host;
	};

	const currentShopOrigin = () => {
		if (!shopServer) throw new Error("Shop server not started");
		return shopServer.url.origin;
	};

	const currentTestCvc = () => {
		if (!testCvc) throw new Error("Test CVC not initialized");
		return testCvc;
	};

	const activePorts = () =>
		[shopServer?.port, endpoint?.port].filter((port): port is number => typeof port === "number");

	beforeAll(async () => {
		requireHudsonBrowse();
		shopServer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const [, , shop = "", page = ""] = new URL(request.url).pathname.split("/");
				const price = prices.get(shop);
				if (price === undefined) return new Response("Not found", { status: 404 });
				const currency = currencies.get(shop) ?? "USD";
				if (page === "price") return new Response(String(price));
				if (page === "quote-update") {
					const gate = quoteGates.get(shop);
					if (gate) await gate.promise;
					return Response.json({
						minor: prices.get(shop) ?? price,
						currency: currencies.get(shop) ?? "USD",
					});
				}
				if (page === "quote-applied" && request.method === "POST") {
					quoteApplied.get(shop)?.resolve();
					return new Response(null, { status: 204 });
				}
				if (page === "checkout")
					return new Response(checkoutPage(shop, price, currency, escalations.get(shop)), {
						headers: { "content-type": "text/html; charset=utf-8" },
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
					if (ambiguous.has(shop)) {
						return new Response(
							`<!doctype html><html lang="en"><head><title>Northwind Outfitters - Processing</title></head><body>
<div data-processing><h1>Order received</h1><p>Please check your email for status.</p></div>
</body></html>`,
							{ headers: { "content-type": "text/html" } },
						);
					}
					const declineMessage = declines.get(shop);
					if (declineMessage !== undefined) {
						return new Response(
							`<!doctype html><html lang="en"><head><title>Northwind Outfitters - Declined</title></head><body>
<div data-payment-declined>${declineMessage}</div>
</body></html>`,
							{ headers: { "content-type": "text/html" } },
						);
					}
					return new Response(
						`<!doctype html><html lang="en"><head><title>Northwind Outfitters - Thank you</title></head><body>
<div data-confirmation><h1>Thank you</h1><p>Order <span data-order-id>${orderId}</span> is confirmed.</p></div>
</body></html>`,
						{ headers: { "content-type": "text/html" } },
					);
				}
				return new Response("Not found", { status: 404 });
			},
		});

		endpoint = startResponses((request) => {
			const { said, outputs } = turnOf(request);
			const shop = /shop\/([a-z]+)\/checkout/u.exec(said)?.[1];
			if (!shop) return "Ready.";
			if (!outputs.has(`open-${shop}`))
				return [
					{
						name: "call_tool",
						id: `open-${shop}`,
						args: {
							name: "browser_navigate",
							arguments: { url: `${currentShopOrigin()}/shop/${shop}/checkout` },
						},
					},
				];
			if (!outputs.has(`pay-${shop}`))
				return [
					{ name: "call_tool", id: `pay-${shop}`, args: { name: "browser_pay", arguments: {} } },
				];
			const payOutput = outputs.get(`pay-${shop}`) ?? "";
			if (payOutput.includes("browser_handoff") && !outputs.has(`handoff-${shop}`))
				return [
					{
						name: "call_tool",
						id: `handoff-${shop}`,
						args: {
							name: "browser_handoff",
							arguments: {
								reason: "two_factor",
								instructions: "Review the bank challenge in the checkout tab.",
								timeoutSeconds: 1,
							},
						},
					},
				];
			const handoffSuffix = outputs.has(`handoff-${shop}`)
				? ` | ${outputs.get(`handoff-${shop}`)}`
				: "";
			return `Checkout finished: ${payOutput}${handoffSuffix}`;
		}).endpoint;

		const avoidPorts = [shopServer.port, endpoint.port]
			.filter((port): port is number => typeof port === "number")
			.map(String);
		host = await startHost(endpoint.url.origin);
		testCvc = pickTestCvc([...avoidPorts, String(process.pid), host.home]);
		await host.call("capability.secret.set", {
			name: "personal-visa",
			card: { number: TEST_PAN, expMonth: "12", expYear: "30", cvc: testCvc, brand: "Visa" },
		});
	}, 60000);

	afterAll(async () => {
		for (const gate of quoteGates.values()) gate.resolve();
		for (const applied of quoteApplied.values()) applied.resolve();
		for (const h of held.values()) h.resolve();
		await host?.stop();
		endpoint?.stop(true);
		shopServer?.stop(true);
	});

	const startCheckout = async (
		shop: string,
		threadId: string,
		totalMinor: number,
		kind: "direct" | "errand" = "direct",
	) => {
		prices.set(shop, totalMinor);
		await currentHost().call("thread.create", {
			threadId,
			kind,
			title: `Buy ${shop}`,
			inferenceProfileId: profile,
		});
		await currentHost().call("thread.submit", {
			threadId,
			text: `Order reference ${threadId.slice(-4)}. Buy the trail jacket at ${currentShopOrigin()}/shop/${shop}/checkout`,
		});
	};

	const openApproval = (threadId: string, attempt = 1) =>
		until(async () => {
			const { interactions } = (await currentHost().call("interaction.list", { threadId })) as {
				interactions: Interaction[];
			};
			return interactions.find(
				(interaction) =>
					interaction.status === "open" &&
					interaction.payload?.kind === "payment.approve" &&
					interaction.payload.attempt === attempt,
			);
		}, 60000);

	const finished = (threadId: string) =>
		until(async () => {
			const entries = JSON.stringify(
				await currentHost()
					.call("thread.entries", { thread: threadId, conversation: "active", bodies: "full" })
					.catch(() => undefined),
			);
			return entries?.includes("Checkout finished") ? entries : undefined;
		}, 60000);

	const activePid = async (threadId: string) =>
		(
			(await currentHost().call("thread.get", { threadId })).activeRunner as
				| { pid?: number }
				| undefined
		)?.pid;

	const checkApproval = async (kind: "direct" | "errand") => {
		const threadId =
			kind === "direct" ? "thr_01J9PAY0000000000000000001" : "thr_01J9PAY0000000000000000091";
		const shop = `approve${kind}`;
		await startCheckout(shop, threadId, 4999, kind);
		const approval = await openApproval(threadId);
		expect(approval.payload).toMatchObject({
			merchant: "Northwind Outfitters",
			totalMinor: 4999,
			currency: "USD",
			rail: "vault_card",
			instrument: "Visa ····4242",
			items: [{ title: "Trail jacket", quantity: 1 }],
		});
		expect(String(approval.payload?.screenshotSha256)).toMatch(/^[0-9a-f]{64}$/u);
		expect(orders.filter((order) => order.shop === shop)).toHaveLength(0);

		await currentHost().call("interaction.answer", {
			threadId,
			interactionId: approval.id,
			revision: 1,
			resolution: { kind: "approval", decision: "allow_once" },
		});
		const entries = await finished(threadId);
		expect(entries).toContain("Payment completed: order NW-");
		expect(orders.filter((order) => order.shop === shop)).toEqual([
			{ shop, totalMinor: 4999, last4: "4242", expiry: "12/30" },
		]);
		await assertNoCardSecretsPersisted(currentHost(), threadId, currentTestCvc(), activePorts());
	};
	test.each(["direct", "errand"] as const)(
		"[%s] a thread pays for a checkout only after the owner approves the quoted total",
		checkApproval,
		120000,
	);

	test("a runner killed right after the order is placed reconciles the payment instead of paying twice", async () => {
		const threadId = "thr_01J9PAY0000000000000000002";
		held.set("crash", Promise.withResolvers<void>());
		await startCheckout("crash", threadId, 2500);
		const approval = await openApproval(threadId);
		await currentHost().call("interaction.answer", {
			threadId,
			interactionId: approval.id,
			revision: 1,
			resolution: { kind: "approval", decision: "allow_once" },
		});
		await until(
			async () => (orders.some((order) => order.shop === "crash") ? true : undefined),
			60000,
		);
		const cut = await until(() => activePid(threadId));
		process.kill(cut, "SIGKILL");
		await until(async () => {
			const pid = await activePid(threadId);
			return pid && pid !== cut ? pid : undefined;
		}, 60000);
		held.get("crash")?.resolve();
		const entries = await finished(threadId);
		expect(entries).toContain("Payment completed: order NW-");
		expect(orders.filter((order) => order.shop === "crash")).toHaveLength(1);
		await assertNoCardSecretsPersisted(currentHost(), threadId, currentTestCvc(), activePorts());
	}, 180000);

	test("a total that changes after approval charges nothing and asks the owner again", async () => {
		const threadId = "thr_01J9PAY0000000000000000003";
		quoteGates.set("drift", Promise.withResolvers<void>());
		quoteApplied.set("drift", Promise.withResolvers<void>());
		await startCheckout("drift", threadId, 4999);
		const first = await openApproval(threadId);
		expect(first.payload?.totalMinor).toBe(4999);
		prices.set("drift", 5999);
		quoteGates.get("drift")?.resolve();
		await quoteApplied.get("drift")?.promise;
		await currentHost().call("interaction.answer", {
			threadId,
			interactionId: first.id,
			revision: 1,
			resolution: { kind: "approval", decision: "allow_once" },
		});
		const second = await openApproval(threadId, 2);
		expect(second.payload).toMatchObject({
			totalMinor: 5999,
			currency: "USD",
			previous: { totalMinor: 4999, currency: "USD" },
		});
		expect(orders.filter((order) => order.shop === "drift")).toHaveLength(0);

		await currentHost().call("interaction.answer", {
			threadId,
			interactionId: second.id,
			revision: 1,
			resolution: { kind: "approval", decision: "deny" },
		});
		await finished(threadId);
		expect(orders.filter((order) => order.shop === "drift")).toHaveLength(0);
		await assertNoCardSecretsPersisted(currentHost(), threadId, currentTestCvc(), activePorts());
	}, 120000);

	test("a currency change after approval charges nothing and re-quotes the owner", async () => {
		const threadId = "thr_01J9PAY0000000000000000004";
		currencies.set("eurdrift", "USD");
		quoteGates.set("eurdrift", Promise.withResolvers<void>());
		quoteApplied.set("eurdrift", Promise.withResolvers<void>());
		await startCheckout("eurdrift", threadId, 4999);
		const first = await openApproval(threadId);
		expect(first.payload).toMatchObject({ totalMinor: 4999, currency: "USD" });
		currencies.set("eurdrift", "EUR");
		quoteGates.get("eurdrift")?.resolve();
		await quoteApplied.get("eurdrift")?.promise;
		await currentHost().call("interaction.answer", {
			threadId,
			interactionId: first.id,
			revision: 1,
			resolution: { kind: "approval", decision: "allow_once" },
		});
		const second = await openApproval(threadId, 2);
		expect(second.payload).toMatchObject({
			totalMinor: 4999,
			currency: "EUR",
			previous: { totalMinor: 4999, currency: "USD" },
		});
		expect(orders.filter((order) => order.shop === "eurdrift")).toHaveLength(0);

		await currentHost().call("interaction.answer", {
			threadId,
			interactionId: second.id,
			revision: 1,
			resolution: { kind: "approval", decision: "deny" },
		});
		await finished(threadId);
		expect(orders.filter((order) => order.shop === "eurdrift")).toHaveLength(0);
		await assertNoCardSecretsPersisted(currentHost(), threadId, currentTestCvc(), activePorts());
	}, 120000);

	test("a 3DS challenge refuses automatic charge and escalates to browser_handoff", async () => {
		const threadId = "thr_01J9PAY0000000000000000005";
		escalations.set("threeds", "three_d_secure");
		await startCheckout("threeds", threadId, 4999);
		const entries = await finished(threadId);
		expect(entries).toContain("cannot be paid automatically (three_d_secure)");
		expect(entries).toContain("liveView");
		expect(entries).toContain("timeout");
		expect(entries).not.toContain("Invalid arguments");
		expect(orders.filter((order) => order.shop === "threeds")).toHaveLength(0);
		const { interactions } = (await currentHost().call("interaction.list", { threadId })) as {
			interactions: Interaction[];
		};
		expect(interactions.filter((item) => item.payload?.kind === "payment.approve")).toHaveLength(0);
		await assertNoCardSecretsPersisted(currentHost(), threadId, currentTestCvc(), activePorts());
	}, 120000);

	test("a merchant decline returns declined outcome cleanly without a retry loop", async () => {
		const threadId = "thr_01J9PAY0000000000000000006";
		declines.set("decline", "Card declined by issuer");
		await startCheckout("decline", threadId, 4999);
		const approval = await openApproval(threadId);
		await currentHost().call("interaction.answer", {
			threadId,
			interactionId: approval.id,
			revision: 1,
			resolution: { kind: "approval", decision: "allow_once" },
		});
		const entries = await finished(threadId);
		expect(entries).toContain("The payment was declined: Card declined by issuer");
		expect(orders.filter((order) => order.shop === "decline")).toHaveLength(1);
		await assertNoCardSecretsPersisted(currentHost(), threadId, currentTestCvc(), activePorts());
	}, 120000);

	test("an ambiguous unknown post-click outcome does not re-submit payment on runner recovery", async () => {
		const threadId = "thr_01J9PAY0000000000000000007";
		ambiguous.add("unknown");
		held.set("unknown", Promise.withResolvers<void>());
		await startCheckout("unknown", threadId, 3499);
		const approval = await openApproval(threadId);
		await currentHost().call("interaction.answer", {
			threadId,
			interactionId: approval.id,
			revision: 1,
			resolution: { kind: "approval", decision: "allow_once" },
		});
		await until(
			async () => (orders.some((order) => order.shop === "unknown") ? true : undefined),
			60000,
		);
		const cut = await until(() => activePid(threadId));
		process.kill(cut, "SIGKILL");
		await until(async () => {
			const pid = await activePid(threadId);
			return pid && pid !== cut ? pid : undefined;
		}, 60000);
		held.get("unknown")?.resolve();
		const entries = await finished(threadId);
		expect(entries).toContain("will not be retried until it is reconciled");
		expect(entries).toContain('"status":"unknown"');
		expect(orders.filter((order) => order.shop === "unknown")).toHaveLength(1);
		await assertNoCardSecretsPersisted(currentHost(), threadId, currentTestCvc(), activePorts());
	}, 180000);

	test("GAP-039: expectNoPanOrCvcLeaked sweeps raw host.sqlite, audit/*.sqlite*, logs/daemon.{out,err}.log, and blobs/** after checkouts", async () => {
		const home = currentHost().home;
		expect(existsSync(join(home, "host.sqlite"))).toBe(true);
		await expectNoPanOrCvcLeaked(home, currentTestCvc(), activePorts());
	}, 60000);
});

interface StubCheckoutPage {
	readonly origin: string;
	readonly href: string;
	readonly lang: string;
	readonly merchant: string | null;
	readonly total: string | null;
	readonly currency: string | null;
	readonly subtotal: string | null;
	readonly shipping: string | null;
	readonly tax: string | null;
	readonly items: readonly {
		readonly id: string | null;
		readonly title: string;
		readonly quantity: number;
		readonly price: string | null;
	}[];
	readonly cardForm: boolean;
	readonly processor: "stripe" | "braintree" | "adyen" | "native" | "none";
	readonly paymentFrames: number;
	readonly captcha: boolean;
	readonly threeDs: boolean;
	readonly savedCard: { readonly brand: string | null; readonly last4: string | null } | null;
	readonly orderId: string | null;
	readonly confirmation: string | null;
	readonly declined: string | null;
	readonly control: string | null;
}

const makeStubCheckoutPage = (overrides?: Partial<StubCheckoutPage>): StubCheckoutPage => ({
	origin: "https://shop.example",
	href: "https://shop.example/checkout",
	lang: "en-US",
	merchant: "Northwind",
	total: "$49.99",
	currency: "USD",
	subtotal: "$49.99",
	shipping: null,
	tax: null,
	items: [{ id: "jacket", title: "Trail jacket", quantity: 1, price: "$49.99" }],
	cardForm: true,
	processor: "native",
	paymentFrames: 0,
	captcha: false,
	threeDs: false,
	savedCard: null,
	orderId: null,
	confirmation: null,
	declined: null,
	control: "#place-order",
	...overrides,
});

const runBpCheckoutScenario = async <T>(
	label: string,
	options: {
		readonly onEval: () => StubCheckoutPage;
		readonly onClick: (args: Readonly<Record<string, unknown>>) => {
			readonly output: unknown;
			readonly isError?: boolean;
		};
	},
	fn: (ctx: {
		readonly threadId: string;
		readonly tabId: string;
		readonly callPay: (
			params: Record<string, unknown>,
		) => Effect.Effect<{ readonly result: Record<string, unknown> }, unknown>;
	}) => Effect.Effect<T, unknown>,
): Promise<T> => {
	const dir = await mkdtemp(join(tmpdir(), `hh-pay-e2e-${label}-`));
	try {
		return await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const sidecar = makeInMemorySidecarDriver({
						onToolCall: (tool, _tabId, args) => {
							if (tool === "eval") {
								const page = options.onEval();
								return {
									output: {
										content: [{ type: "text", text: JSON.stringify(page) }],
										structuredContent: { value: page },
										isError: false,
									},
								};
							}
							if (tool === "click") {
								return options.onClick(args);
							}
							return undefined;
						},
					});
					const runtime = yield* makeBrokerRuntime({
						dataDir: dir,
						brokerEpoch: 1,
						browser: { sidecar },
						commerce: {
							stripeLink: makeInMemoryStripeLinkWallet(),
							ownerRailOrderOverride: ["web_stripe_link_vcard"],
						},
					});
					const pair = makeInMemoryDuplexPair();
					yield* runtime.server.attachDuplex(pair.server);
					const client = yield* connectBrokerDuplex(pair.client);
					const threadId = `thr_${deterministicUlid("pay-e2e-thread", label)}`;
					const runnerInstanceId = `rnr_${deterministicUlid("pay-e2e-runner", label)}`;
					yield* client.hello({
						ticket: issueBrokerSessionTicket(runtime.ticketKey, 1, threadId, runnerInstanceId),
						threadId,
						runnerInstanceId,
					});
					const opened = yield* client.call("browser.tabs", {
						threadId,
						callId: `open_${label}`,
						action: "new",
						target: "isolated",
						url: "https://shop.example/checkout",
					});
					const tabId = (opened.result as { structured: { tab: string } }).structured.tab;
					return yield* fn({
						threadId,
						tabId,
						callPay: (params) =>
							client.call("browser.pay", {
								threadId,
								tab: tabId,
								...params,
							}) as unknown as Effect.Effect<{ readonly result: Record<string, unknown> }, unknown>,
					});
				}),
			),
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
};

test("pre-submit guard rejects canonical object total mismatch without resuming click", async () => {
	const clickArgs: Readonly<Record<string, unknown>>[] = [];
	const outcome = await runBpCheckoutScenario(
		"guard-mismatch",
		{
			onEval: () => makeStubCheckoutPage(),
			onClick: (args) => {
				clickArgs.push(args);
				return {
					output: {
						content: [{ type: "text", text: "guard" }],
						structuredContent: {
							state: "guard",
							fact: {
								kind: "checkout",
								merchant: "Northwind",
								total: { minor: 5099, currency: "USD" },
							},
							resumeToken: "tok_mismatch_1",
						},
						isError: false,
					},
				};
			},
		},
		({ callPay, threadId }) =>
			callPay({
				callId: "pay_guard_mismatch",
				phase: "submit",
				envelopeId: makePurchaseEnvelopeId(threadId, "guard-mismatch"),
				expectedTotalMinor: 4999,
				expectedCurrency: "USD",
				expectedMerchant: "Northwind",
			}),
	);

	expect(clickArgs).toHaveLength(1);
	expect(clickArgs[0]?.resumeToken).toBeUndefined();
	expect(outcome.result.state).toBe("completed");
	const structured = outcome.result.structured as { status: string; message: string };
	expect(structured.status).toBe("not_placed");
	expect(structured.message).toContain("5099 USD");
	expect(structured.message).not.toContain("[object Object]");
});

test("pre-submit guard fails closed when total, currency, conflict, or resumeToken is missing or invalid", async () => {
	const clickArgs: Readonly<Record<string, unknown>>[] = [];
	let currentFact: Record<string, unknown> = { kind: "checkout", currency: "USD" };
	let currentToken = "tok_missing_total";

	const results = await runBpCheckoutScenario(
		"guard-missing",
		{
			onEval: () => makeStubCheckoutPage(),
			onClick: (args) => {
				clickArgs.push(args);
				return {
					output: {
						structuredContent: {
							state: "guard",
							fact: currentFact,
							resumeToken: currentToken,
						},
						isError: false,
					},
				};
			},
		},
		({ callPay, threadId }) =>
			Effect.gen(function* () {
				const missingTotal = yield* callPay({
					callId: "pay_missing_total",
					phase: "submit",
					envelopeId: makePurchaseEnvelopeId(threadId, "missing-total"),
					expectedTotalMinor: 4999,
					expectedCurrency: "USD",
					expectedMerchant: "Northwind",
				});

				currentFact = { kind: "checkout", total: { minor: 4999 } };
				currentToken = "tok_missing_currency";
				const missingCurrency = yield* callPay({
					callId: "pay_missing_currency",
					phase: "submit",
					envelopeId: makePurchaseEnvelopeId(threadId, "missing-currency"),
					expectedTotalMinor: 4999,
					expectedCurrency: "USD",
					expectedMerchant: "Northwind",
				});

				currentFact = {
					kind: "checkout",
					total: { minor: 4999, currency: "USD" },
					currency: "EUR",
				};
				currentToken = "tok_conflict";
				const currencyConflict = yield* callPay({
					callId: "pay_currency_conflict",
					phase: "submit",
					envelopeId: makePurchaseEnvelopeId(threadId, "currency-conflict"),
					expectedTotalMinor: 4999,
					expectedCurrency: "USD",
					expectedMerchant: "Northwind",
				});

				currentFact = { kind: "checkout", total: { minor: 4999, currency: "USD" } };
				currentToken = "   ";
				const emptyToken = yield* callPay({
					callId: "pay_empty_token",
					phase: "submit",
					envelopeId: makePurchaseEnvelopeId(threadId, "empty-token"),
					expectedTotalMinor: 4999,
					expectedCurrency: "USD",
					expectedMerchant: "Northwind",
				});

				return [missingTotal, missingCurrency, currencyConflict, emptyToken];
			}),
	);

	expect(clickArgs).toHaveLength(4);
	for (const args of clickArgs) {
		expect(args.resumeToken).toBeUndefined();
	}
	for (const item of results) {
		expect(item.result.state).toBe("completed");
		expect((item.result.structured as { status: string }).status).toBe("not_placed");
	}
});

test("lowercase currency in checkout and canonical guard normalizes to uppercase and succeeds", async () => {
	const clickArgs: Readonly<Record<string, unknown>>[] = [];
	let placed = false;

	const outcome = await runBpCheckoutScenario(
		"lowercase-usd",
		{
			onEval: () =>
				makeStubCheckoutPage({
					currency: "usd",
					...(placed ? { orderId: "ORD-USD-1", confirmation: "Confirmed ORD-USD-1" } : {}),
				}),
			onClick: (args) => {
				clickArgs.push(args);
				if (args.resumeToken === "tok_usd_ok") {
					placed = true;
					return { output: { structuredContent: { ok: true }, isError: false } };
				}
				return {
					output: {
						structuredContent: {
							state: "guard",
							fact: {
								kind: "checkout",
								merchant: "Northwind",
								total: { minor: 4999, currency: "usd" },
							},
							resumeToken: "tok_usd_ok",
						},
						isError: false,
					},
				};
			},
		},
		({ callPay, threadId }) =>
			callPay({
				callId: "pay_lowercase_usd",
				phase: "submit",
				envelopeId: makePurchaseEnvelopeId(threadId, "lowercase-usd"),
				expectedTotalMinor: 4999,
				expectedCurrency: "USD",
				expectedMerchant: "Northwind",
			}),
	);

	expect(clickArgs).toHaveLength(2);
	expect(clickArgs[1]?.resumeToken).toBe("tok_usd_ok");
	expect(outcome.result.state).toBe("completed");
	expect(outcome.result.structured).toMatchObject({
		status: "completed",
		orderId: "ORD-USD-1",
	});
});

test("post-effect unavailable failure on initial click triggers readback and prevents duplicate submit", async () => {
	let clickCount = 0;
	let evalMode: "pre_click" | "readback_completed" | "readback_down" | "reconcile_completed" =
		"pre_click";

	const settledOnReadback = await runBpCheckoutScenario(
		"lost-click-readback",
		{
			onEval: () =>
				makeStubCheckoutPage(
					evalMode === "readback_completed"
						? { orderId: "ORD-RB-1", confirmation: "Confirmed ORD-RB-1" }
						: undefined,
				),
			onClick: () => {
				clickCount++;
				evalMode = "readback_completed";
				throw brokerFault(
					"unavailable",
					{ reason: "sidecar_crashed" },
					{ message: "Sidecar dropped after click", preEffect: false },
				);
			},
		},
		({ callPay, threadId }) =>
			callPay({
				callId: "pay_lost_click_rb",
				phase: "submit",
				envelopeId: makePurchaseEnvelopeId(threadId, "lost-click-rb"),
				expectedTotalMinor: 4999,
				expectedCurrency: "USD",
				expectedMerchant: "Northwind",
			}),
	);

	expect(clickCount).toBe(1);
	expect(settledOnReadback.result.state).toBe("completed");
	expect(settledOnReadback.result.structured).toMatchObject({
		status: "completed",
		orderId: "ORD-RB-1",
	});

	let unknownClickCount = 0;
	let evalCallsSinceClick = 0;
	evalMode = "pre_click";
	const unknownThenReconciled = await runBpCheckoutScenario(
		"lost-click-unknown",
		{
			onEval: () => {
				if (evalMode === "readback_down") {
					evalCallsSinceClick++;
					if (evalCallsSinceClick <= 1) {
						throw brokerFault(
							"unavailable",
							{ reason: "sidecar_down" },
							{ message: "Sidecar still unreachable", preEffect: false },
						);
					}
					evalMode = "reconcile_completed";
				}
				return makeStubCheckoutPage(
					evalMode === "reconcile_completed"
						? { orderId: "ORD-REC-1", confirmation: "Confirmed ORD-REC-1" }
						: undefined,
				);
			},
			onClick: () => {
				unknownClickCount++;
				evalMode = "readback_down";
				throw brokerFault(
					"unavailable",
					{ reason: "sidecar_crashed" },
					{ message: "Sidecar dropped after click", preEffect: false },
				);
			},
		},
		({ callPay, threadId }) =>
			Effect.gen(function* () {
				const envelopeId = makePurchaseEnvelopeId(threadId, "lost-click-unknown");
				const first = yield* callPay({
					callId: "pay_lost_unknown_1",
					phase: "submit",
					envelopeId,
					expectedTotalMinor: 4999,
					expectedCurrency: "USD",
					expectedMerchant: "Northwind",
				});
				const duplicate = yield* callPay({
					callId: "pay_lost_unknown_dup",
					phase: "submit",
					envelopeId,
					expectedTotalMinor: 4999,
					expectedCurrency: "USD",
					expectedMerchant: "Northwind",
				});
				const reconciled = yield* callPay({
					callId: "pay_lost_unknown_rec",
					phase: "reconcile",
					envelopeId,
				});
				return { first, duplicate, reconciled };
			}),
	);

	expect(unknownClickCount).toBe(1);
	expect(unknownThenReconciled.first.result.state).toBe("unknown");
	expect(unknownThenReconciled.duplicate.result.state).toBe("unknown");
	expect(unknownThenReconciled.reconciled.result.state).toBe("completed");
	expect(unknownThenReconciled.reconciled.result.structured).toMatchObject({
		status: "completed",
		orderId: "ORD-REC-1",
	});
});

test("zeroCostCommitment is false when paymentFrames > 0 or savedCard is present on a $0.00 checkout", async () => {
	let currentPage = makeStubCheckoutPage({
		total: "$0.00",
		subtotal: "$0.00",
		cardForm: false,
		processor: "stripe",
		paymentFrames: 1,
		savedCard: null,
	});

	const quotes = await runBpCheckoutScenario(
		"zero-cost-guard",
		{
			onEval: () => currentPage,
			onClick: () => ({ output: { isError: false } }),
		},
		({ callPay }) =>
			Effect.gen(function* () {
				const withFrame = yield* callPay({ callId: "quote_frame", phase: "quote" });
				currentPage = makeStubCheckoutPage({
					total: "$0.00",
					subtotal: "$0.00",
					cardForm: false,
					processor: "none",
					paymentFrames: 0,
					savedCard: { brand: "Visa", last4: "4242" },
				});
				const withSaved = yield* callPay({ callId: "quote_saved", phase: "quote" });
				currentPage = makeStubCheckoutPage({
					total: "$0.00",
					subtotal: "$0.00",
					cardForm: false,
					processor: "none",
					paymentFrames: 0,
					savedCard: null,
				});
				const free = yield* callPay({ callId: "quote_free", phase: "quote" });
				return { withFrame, withSaved, free };
			}),
	);

	expect(
		(quotes.withFrame.result.structured as { checkout: { zeroCostCommitment: boolean } }).checkout
			.zeroCostCommitment,
	).toBe(false);
	expect(
		(quotes.withSaved.result.structured as { checkout: { zeroCostCommitment: boolean } }).checkout
			.zeroCostCommitment,
	).toBe(false);
	expect(
		(quotes.free.result.structured as { checkout: { zeroCostCommitment: boolean } }).checkout
			.zeroCostCommitment,
	).toBe(true);
});

test("phase submit returns handed_off without clicking when 3DS or CAPTCHA escalation is detected", async () => {
	let threeDsClicks = 0;
	const threeDsOutcome = await runBpCheckoutScenario(
		"submit-3ds-handoff",
		{
			onEval: () => makeStubCheckoutPage({ threeDs: true }),
			onClick: () => {
				threeDsClicks++;
				return { output: { isError: false } };
			},
		},
		({ callPay, threadId }) =>
			callPay({
				callId: "pay_submit_3ds",
				phase: "submit",
				envelopeId: makePurchaseEnvelopeId(threadId, "submit-3ds"),
				expectedTotalMinor: 4999,
				expectedCurrency: "USD",
				expectedMerchant: "Northwind",
			}),
	);
	expect(threeDsClicks).toBe(0);
	expect(threeDsOutcome.result.state).toBe("completed");
	expect(threeDsOutcome.result.structured).toMatchObject({
		status: "handed_off",
		reason: "three_d_secure",
	});

	let captchaClicks = 0;
	const captchaOutcome = await runBpCheckoutScenario(
		"submit-captcha-handoff",
		{
			onEval: () => makeStubCheckoutPage({ captcha: true }),
			onClick: () => {
				captchaClicks++;
				return { output: { isError: false } };
			},
		},
		({ callPay, threadId }) =>
			callPay({
				callId: "pay_submit_captcha",
				phase: "submit",
				envelopeId: makePurchaseEnvelopeId(threadId, "submit-captcha"),
				expectedTotalMinor: 4999,
				expectedCurrency: "USD",
				expectedMerchant: "Northwind",
			}),
	);
	expect(captchaClicks).toBe(0);
	expect(captchaOutcome.result.state).toBe("completed");
	expect(captchaOutcome.result.structured).toMatchObject({
		status: "handed_off",
		reason: "captcha",
	});
});
