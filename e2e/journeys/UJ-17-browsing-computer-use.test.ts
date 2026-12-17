import { expect, test } from "bun:test";
import { hudson } from "../edge/cli.ts";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
type Item = { type?: string; role?: string; call_id?: string; output?: unknown; content?: unknown };
type Interaction = { id: string; status: string; payload?: Record<string, unknown> };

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
	"UJ-17: deferred browser/JS tools run through the broker, checkout holds for approval, and runner SIGKILL during unrepeatable execution reports unknown without replay",
	async () => {
		await using clean = new AsyncDisposableStack();

		const formSubmissions: { customer: string; note: string }[] = [];
		const orders: { totalMinor: number; last4: string }[] = [];
		let unrepeatableFires = 0;
		const fired = Promise.withResolvers<void>();
		const releaseFire = Promise.withResolvers<void>();
		clean.defer(() => releaseFire.resolve());

		const site = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const url = new URL(request.url);
				if (url.pathname === "/form") {
					return new Response(
						`<!doctype html><html lang="en"><head><title>Booking Form</title></head><body>
<form id="booking" method="post" action="/form/submit">
<input id="customer" name="customer" value="">
<input id="note" name="note" value="">
<button id="submit-btn" type="submit">Submit</button>
</form></body></html>`,
						{ headers: { "content-type": "text/html" } },
					);
				}
				if (url.pathname === "/form/submit" && request.method === "POST") {
					const form = await request.formData();
					formSubmissions.push({
						customer: String(form.get("customer") ?? ""),
						note: String(form.get("note") ?? ""),
					});
					return new Response(
						`<!doctype html><html lang="en"><body><p id="form-result">Submitted for ${String(form.get("customer"))}</p></body></html>`,
						{ headers: { "content-type": "text/html" } },
					);
				}
				if (url.pathname === "/checkout") {
					return new Response(
						`<!doctype html><html lang="en"><head><title>Harbour Books - Checkout</title></head><body>
<div data-merchant="Harbour Books"></div>
<ul class="order-summary"><li data-line-item="atlas" data-quantity="1" data-price="$34.00">Maritime Atlas</li></ul>
<p>Total: <span id="total" data-checkout-total data-currency="USD">$34.00</span></p>
<form method="post" action="/checkout/order">
<input name="number" autocomplete="cc-number">
<input name="month" autocomplete="cc-exp-month">
<input name="year" autocomplete="cc-exp-year">
<input name="cvc" autocomplete="cc-csc">
<button type="submit">Pay</button>
</form></body></html>`,
						{ headers: { "content-type": "text/html" } },
					);
				}
				if (url.pathname === "/checkout/order" && request.method === "POST") {
					const form = await request.formData();
					orders.push({ totalMinor: 3400, last4: String(form.get("number") ?? "").slice(-4) });
					return new Response(
						`<!doctype html><html lang="en"><body><div data-confirmation><span data-order-id>HB-2001</span></div></body></html>`,
						{ headers: { "content-type": "text/html" } },
					);
				}
				if (url.pathname === "/unrepeatable") {
					return new Response(
						`<!doctype html><html lang="en"><head><title>Wire Transfer</title></head><body><p id="status">Ready</p></body></html>`,
						{ headers: { "content-type": "text/html" } },
					);
				}
				if (url.pathname === "/unrepeatable/fire" && request.method === "POST") {
					unrepeatableFires += 1;
					fired.resolve();
					await releaseFire.promise;
					return Response.json({ ok: true, fire: unrepeatableFires });
				}
				return new Response("Not found", { status: 404 });
			},
		});
		clean.defer(() => site.stop(true));

		const { requests, endpoint } = startResponses((request) => {
			const { said, outputs } = turnOf(request);
			if (said.includes("Fill the booking form")) {
				if (!outputs.has("search-browser"))
					return [
						{
							name: "tool_search",
							id: "search-browser",
							args: { query: "browser navigate execute pay" },
						},
					];
				if (!outputs.has("nav-form"))
					return [
						{
							name: "call_tool",
							id: "nav-form",
							args: { name: "browser_navigate", arguments: { url: `${site.url.origin}/form` } },
						},
					];
				if (!outputs.has("exec-form"))
					return [
						{
							name: "call_tool",
							id: "exec-form",
							args: {
								name: "browser_execute",
								arguments: {
									code: `
await page.fill("#customer", "Ada Lovelace");
await page.fill("#note", "Window seat");
await page.click("#submit-btn");
return "form-dispatched";
`,
								},
							},
						},
					];
				return `Form workflow done: ${outputs.get("exec-form")}`;
			}
			if (said.includes("Buy the Maritime Atlas")) {
				if (!outputs.has("nav-checkout"))
					return [
						{
							name: "call_tool",
							id: "nav-checkout",
							args: { name: "browser_navigate", arguments: { url: `${site.url.origin}/checkout` } },
						},
					];
				if (!outputs.has("pay-atlas"))
					return [
						{ name: "call_tool", id: "pay-atlas", args: { name: "browser_pay", arguments: {} } },
					];
				return `Checkout complete: ${outputs.get("pay-atlas")}`;
			}
			if (said.includes("Run the unrepeatable JS transfer")) {
				if (!outputs.has("nav-unrep"))
					return [
						{
							name: "call_tool",
							id: "nav-unrep",
							args: {
								name: "browser_navigate",
								arguments: { url: `${site.url.origin}/unrepeatable` },
							},
						},
					];
				const outcome = outputs.get("js-unrep");
				if (outcome === undefined)
					return [
						{
							name: "call_tool",
							id: "js-unrep",
							args: {
								name: "browser_execute",
								arguments: {
									code: `return await page.evaluate(async (u) => await fetch(u, { method: "POST" }).then((r) => r.text()), "${site.url.origin}/unrepeatable/fire");`,
								},
							},
						},
					];
				return `Unrepeatable outcome reported: ${outcome}`;
			}
			return "Ready.";
		});
		clean.defer(() => endpoint.stop(true));

		const host = await startHost(endpoint.url.origin);
		clean.defer(host.stop);

		await host.call("capability.secret.set", {
			name: "harbour-visa",
			card: {
				number: "4242424242424242",
				expMonth: "11",
				expYear: "29",
				cvc: "456",
				brand: "Visa",
			},
		});

		const threadId = "thr_01J9MANT000000000000000171";
		await host.call("thread.create", {
			threadId,
			title: "Browsing and JS",
			inferenceProfileId: PROFILE,
		});

		await host.call("thread.submit", {
			threadId,
			text: "Fill the booking form using deferred browser tools.",
		});
		const formDone = await until(async () => {
			const entries = JSON.stringify(
				await host.call("thread.entries", {
					thread: threadId,
					conversation: "active",
					bodies: "full",
				}),
			);
			return entries.includes("Form workflow done:") ? entries : undefined;
		}, 60_000);
		expect(formDone).toContain("form-dispatched");
		await until(async () => (formSubmissions.length === 1 ? true : undefined), 15_000);
		expect(formSubmissions).toEqual([{ customer: "Ada Lovelace", note: "Window seat" }]);

		const firstModelReq = JSON.parse(requests[0] ?? "{}") as {
			tools?: { type?: string; name?: string }[];
		};
		const residentNames = (firstModelReq.tools ?? [])
			.filter((tool) => tool.type === "function")
			.map((tool) => tool.name);
		expect(residentNames.filter((name) => name?.startsWith("browser_"))).toEqual([]);

		await host.call("thread.submit", { threadId, text: "Buy the Maritime Atlas at checkout." });
		const approval = await until(async () => {
			const { interactions } = (await host.call("interaction.list", { threadId })) as {
				interactions: Interaction[];
			};
			return interactions.find(
				(item) => item.status === "open" && item.payload?.kind === "payment.approve",
			);
		}, 60_000);
		expect(approval.payload).toMatchObject({
			merchant: "Harbour Books",
			totalMinor: 3400,
			currency: "USD",
		});
		expect(orders).toHaveLength(0);

		const allowRes = await hudson(host.home, ["approval", "allow", approval.id, "--json"]);
		expect(allowRes.code, allowRes.stderr).toBe(0);
		const paidEntries = await until(async () => {
			const entries = JSON.stringify(
				await host.call("thread.entries", {
					thread: threadId,
					conversation: "active",
					bodies: "full",
				}),
			);
			return entries.includes("Checkout complete:") ? entries : undefined;
		}, 60_000);
		expect(paidEntries).toContain("Payment completed: order HB-2001");
		expect(orders).toEqual([{ totalMinor: 3400, last4: "4242" }]);

		await host.call("thread.submit", {
			threadId,
			text: "Run the unrepeatable JS transfer.",
		});
		await fired.promise;
		expect(unrepeatableFires).toBe(1);

		const activePid = async () =>
			((await host.call("thread.get", { threadId })).activeRunner as { pid?: number } | undefined)
				?.pid;
		const cutPid = await until(activePid);
		process.kill(cutPid, "SIGKILL");
		await until(async () => {
			const pid = await activePid();
			return pid !== cutPid ? true : undefined;
		}, 45_000);
		releaseFire.resolve();

		const afterCrash = await until(async () => {
			const entries = JSON.stringify(
				await host.call("thread.entries", {
					thread: threadId,
					conversation: "active",
					bodies: "full",
				}),
			);
			return entries.includes("Unrepeatable outcome reported:") ? entries : undefined;
		}, 60_000);
		expect(unrepeatableFires).toBe(1);
		expect(afterCrash).toContain('"replayClass":"unrepeatable"');
		expect(afterCrash).toContain('"interrupted":true');
		expect(afterCrash).toContain("will not be blindly re-executed");
	},
	{ timeout: 180_000 },
);
