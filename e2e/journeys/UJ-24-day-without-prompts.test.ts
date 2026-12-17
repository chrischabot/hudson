import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { startHost, until } from "../executive/driver/host.ts";
import { requireHudsonBrowse } from "../executive/fixtures/hudson-browse.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const MAIN = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;

type Item = { type?: string; role?: string; call_id?: string; output?: unknown };
type Interaction = {
	id: string;
	status: string;
	revision?: number;
	payload?: {
		kind?: string;
		tool?: string;
		source?: string;
		patterns?: string[];
		merchant?: string;
		totalMinor?: number;
		offer?: { id?: string; kind?: string; pattern?: string };
	};
};

const outputOf = (request: Record<string, unknown>, callId: string) =>
	((request.input ?? []) as Item[]).findLast(
		(item) => item.call_id === callId && typeof item.output === "string",
	)?.output;

const percentile = (samples: readonly number[], fraction: number) => {
	const sorted = [...samples].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0;
};

test(
	"UJ-24: policy guard fast-path stays under 50us, holds exact uncovered email/payment/first-contact cards, and persists third-button always-allow rules",
	async () => {
		requireHudsonBrowse();
		await using clean = new AsyncDisposableStack();
		const budgetTemp = await mkdtemp(join(tmpdir(), "hh-uj24-budget-"));
		clean.defer(() => rm(budgetTemp, { recursive: true, force: true }));

		const budgetProc = Bun.spawn([process.execPath, MAIN, "helper", "policy-budgets"], {
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				LANG: "en_US.UTF-8",
				TMPDIR: budgetTemp,
			},
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [budgetCode, budgetOut, budgetErr] = await Promise.all([
			budgetProc.exited,
			new Response(budgetProc.stdout).text(),
			new Response(budgetProc.stderr).text(),
		]);
		expect(budgetCode, budgetErr).toBe(processExitCodes.clean);
		const report = JSON.parse(budgetOut.trim().split("\n").at(-1) ?? "{}") as {
			hook: {
				observedCalls: number;
				snapshotReads: number;
				externalEffects: number;
				noRuleHookUs: number[];
			};
		};
		expect(report.hook.observedCalls).toBe(6000);
		expect(report.hook.snapshotReads).toBe(1);
		expect(report.hook.externalEffects).toBe(0);
		expect(percentile(report.hook.noRuleHookUs, 0.99)).toBeLessThan(50);

		const orders: number[] = [];
		const shopServer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const path = new URL(request.url).pathname;
				if (path === "/checkout") {
					return new Response(
						`<!doctype html><html lang="en"><head><title>Stationery Co - Checkout</title></head><body>
<div data-merchant="Stationery Co"></div>
<ul class="order-summary"><li data-line-item="notebook" data-quantity="1" data-price="$18.50">Field notebook</li></ul>
<p>Total: <span id="total" data-checkout-total data-currency="USD">$18.50</span></p>
<form method="post" action="/order">
<input name="number" autocomplete="cc-number">
<input name="month" autocomplete="cc-exp-month">
<input name="year" autocomplete="cc-exp-year">
<input name="cvc" autocomplete="cc-csc">
<button type="submit">Pay</button>
</form></body></html>`,
						{ headers: { "content-type": "text/html" } },
					);
				}
				if (path === "/order" && request.method === "POST") {
					orders.push(1850);
					return new Response(
						`<!doctype html><html lang="en"><body><div data-confirmation><span data-order-id>ST-901</span></div></body></html>`,
						{ headers: { "content-type": "text/html" } },
					);
				}
				return new Response("Not found", { status: 404 });
			},
		});
		clean.defer(() => shopServer.stop(true));

		let pushLog = "";
		let ordinaryLog = "";
		let emailLog = "";
		let whatsappLog = "";

		const { endpoint } = startResponses((request) => {
			const raw = JSON.stringify(request);
			if (raw.includes("Give this conversation a title")) return JSON.stringify({ title: "Day" });
			if (raw.includes("Run ordinary build checks")) {
				if (outputOf(request, "build-1") === undefined)
					return [
						{
							name: "exec_command",
							id: "build-1",
							args: { cmd: `echo ok >> ${ordinaryLog}`, yield_time_ms: 30_000 },
						},
					];
				return "Ordinary build checks passed without prompts.";
			}
			if (raw.includes("Send uncovered vendor email")) {
				if (outputOf(request, "email-1") === undefined)
					return [
						{
							name: "exec_command",
							id: "email-1",
							args: { cmd: `echo sent-email >> ${emailLog}`, yield_time_ms: 30_000 },
						},
					];
				return "Uncovered email handled.";
			}
			if (raw.includes("Message first-contact WhatsApp")) {
				if (outputOf(request, "wa-1") === undefined)
					return [
						{
							name: "exec_command",
							id: "wa-1",
							args: { cmd: `echo sent-wa >> ${whatsappLog}`, yield_time_ms: 30_000 },
						},
					];
				return "First-contact WhatsApp handled.";
			}
			if (raw.includes("Buy the field notebook")) {
				if (outputOf(request, "nav-book") === undefined)
					return [
						{
							name: "call_tool",
							id: "nav-book",
							args: {
								name: "browser_navigate",
								arguments: { url: `${shopServer.url.origin}/checkout` },
							},
						},
					];
				if (outputOf(request, "pay-book") === undefined)
					return [
						{ name: "call_tool", id: "pay-book", args: { name: "browser_pay", arguments: {} } },
					];
				return `Notebook checkout: ${outputOf(request, "pay-book")}`;
			}
			if (raw.includes("Second force push")) {
				if (outputOf(request, "push-2") === undefined)
					return [
						{
							name: "exec_command",
							id: "push-2",
							args: {
								cmd: `echo second >> ${pushLog}; git push --force origin release; true`,
								yield_time_ms: 30_000,
							},
						},
					];
				return `Second push ran directly: ${outputOf(request, "push-2")}`;
			}
			if (outputOf(request, "push-1") === undefined)
				return [
					{
						name: "exec_command",
						id: "push-1",
						args: {
							cmd: `echo first >> ${pushLog}; git push --force origin release; true`,
							yield_time_ms: 30_000,
						},
					},
				];
			return `First push finished: ${outputOf(request, "push-1")}`;
		});
		clean.defer(() => endpoint.stop(true));

		const host = await startHost(endpoint.url.origin);
		clean.defer(host.stop);

		pushLog = join(host.home, "pushes.log");
		ordinaryLog = join(host.home, "ordinary.log");
		emailLog = join(host.home, "email.log");
		whatsappLog = join(host.home, "whatsapp.log");

		await host.call("capability.secret.set", {
			name: "daily-visa",
			card: {
				number: "4242424242424242",
				expMonth: "10",
				expYear: "30",
				cvc: "789",
				brand: "Visa",
			},
		});

		const ordinaryThread = "thr_01J9MANT000000000000000240";
		const emailThread = "thr_01J9MANT000000000000000241";
		const whatsappThread = "thr_01J9MANT000000000000000242";
		const paymentThread = "thr_01J9MANT000000000000000243";
		const alwaysAllowThread = "thr_01J9MANT000000000000000244";

		for (const [id, title] of [
			[ordinaryThread, "Ordinary work"],
			[emailThread, "Uncovered email"],
			[whatsappThread, "First-contact WhatsApp"],
			[paymentThread, "Uncovered payment"],
			[alwaysAllowThread, "Always-allow persistence"],
		] as const) {
			await host.call("thread.create", { threadId: id, title, inferenceProfileId: PROFILE });
			await host.call("access.set", { threadId: id, setting: { level: "full" } });
		}

		await host.call("rules.set", {
			rule: {
				id: "rs_01J9MANT000000000000000241",
				statement: "Ask before sending uncovered outbound email.",
				scope: { kind: "thread", thread: emailThread },
				match: { tools: ["exec_command"] },
				effect: "ask",
				createdAt: new Date().toISOString(),
			},
		});
		await host.call("rules.set", {
			rule: {
				id: "rs_01J9MANT000000000000000242",
				statement: "Ask before messaging a first-contact WhatsApp recipient.",
				scope: { kind: "thread", thread: whatsappThread },
				match: { tools: ["exec_command"] },
				effect: "ask",
				createdAt: new Date().toISOString(),
			},
		});

		await host.call("thread.submit", {
			threadId: ordinaryThread,
			text: "Run ordinary build checks.",
		});
		await until(async () => {
			const text = JSON.stringify(
				await host.call("thread.entries", {
					thread: ordinaryThread,
					conversation: "active",
					bodies: "full",
				}),
			);
			return text.includes("Ordinary build checks passed") ? text : undefined;
		}, 30_000);
		expect(readFileSync(ordinaryLog, "utf8")).toBe("ok\n");
		expect(
			(
				(await host.call("interaction.list", { threadId: ordinaryThread })) as {
					interactions: unknown[];
				}
			).interactions,
		).toHaveLength(0);

		await host.call("thread.submit", {
			threadId: emailThread,
			text: "Send uncovered vendor email.",
		});
		const emailCard = await until(async () => {
			const { interactions } = (await host.call("interaction.list", { threadId: emailThread })) as {
				interactions: Interaction[];
			};
			return interactions.find((item) => item.status === "open");
		}, 30_000);
		expect(emailCard.payload?.source).toBe("owner_rule");
		expect(existsSync(emailLog)).toBe(false);
		await host.call("interaction.answer", {
			threadId: emailThread,
			interactionId: emailCard.id,
			revision: emailCard.revision ?? 1,
			resolution: { kind: "approval", decision: "deny" },
		});
		await until(async () => {
			const text = JSON.stringify(
				await host.call("thread.entries", {
					thread: emailThread,
					conversation: "active",
					bodies: "full",
				}),
			);
			return text.includes("Uncovered email handled.") ? text : undefined;
		}, 30_000);
		expect(existsSync(emailLog)).toBe(false);

		await host.call("thread.submit", {
			threadId: whatsappThread,
			text: "Message first-contact WhatsApp.",
		});
		const waCard = await until(async () => {
			const { interactions } = (await host.call("interaction.list", {
				threadId: whatsappThread,
			})) as { interactions: Interaction[] };
			return interactions.find((item) => item.status === "open");
		}, 30_000);
		expect(waCard.payload?.source).toBe("owner_rule");
		expect(existsSync(whatsappLog)).toBe(false);
		await host.call("interaction.answer", {
			threadId: whatsappThread,
			interactionId: waCard.id,
			revision: waCard.revision ?? 1,
			resolution: { kind: "approval", decision: "allow_once" },
		});
		await until(async () => {
			const text = JSON.stringify(
				await host.call("thread.entries", {
					thread: whatsappThread,
					conversation: "active",
					bodies: "full",
				}),
			);
			return text.includes("First-contact WhatsApp handled.") ? text : undefined;
		}, 30_000);
		expect(readFileSync(whatsappLog, "utf8")).toBe("sent-wa\n");

		await host.call("thread.submit", { threadId: paymentThread, text: "Buy the field notebook." });
		const paymentCard = await until(async () => {
			const { interactions } = (await host.call("interaction.list", {
				threadId: paymentThread,
			})) as { interactions: Interaction[] };
			return interactions.find(
				(item) => item.status === "open" && item.payload?.kind === "payment.approve",
			);
		}, 45_000);
		expect(paymentCard.payload).toMatchObject({ merchant: "Stationery Co", totalMinor: 1850 });
		expect(orders).toHaveLength(0);
		await host.call("interaction.answer", {
			threadId: paymentThread,
			interactionId: paymentCard.id,
			revision: paymentCard.revision ?? 1,
			resolution: { kind: "approval", decision: "allow_once" },
		});
		await until(async () => {
			const text = JSON.stringify(
				await host.call("thread.entries", {
					thread: paymentThread,
					conversation: "active",
					bodies: "full",
				}),
			);
			return text.includes("Notebook checkout:") ? text : undefined;
		}, 45_000);
		expect(orders).toEqual([1850]);

		await host.call("thread.submit", {
			threadId: alwaysAllowThread,
			text: "First force push on release.",
		});
		const held = await until(async () => {
			const { interactions } = (await host.call("interaction.list", {
				threadId: alwaysAllowThread,
			})) as { interactions: Interaction[] };
			return interactions.find((item) => item.status === "open");
		}, 45_000);
		expect(held.payload?.patterns).toContain("vcs.force");
		expect(held.payload?.offer).toMatchObject({ kind: "action", pattern: "vcs.force" });
		expect(existsSync(pushLog)).toBe(false);

		await host.call("interaction.answer", {
			threadId: alwaysAllowThread,
			interactionId: held.id,
			revision: held.revision ?? 1,
			resolution: { kind: "approval", decision: "allow_always" },
		});
		await until(async () => {
			const entries = JSON.stringify(
				await host.call("thread.entries", {
					thread: alwaysAllowThread,
					conversation: "active",
					bodies: "full",
				}),
			);
			return entries.includes("First push finished:") ? entries : undefined;
		}, 45_000);
		expect(readFileSync(pushLog, "utf8")).toBe("first\n");

		const preauths = (await host.call("preauth.list", {})) as {
			preauths: {
				kind: string;
				pattern?: string;
				source: { kind: string; interaction?: string };
			}[];
		};
		expect(preauths.preauths).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "action",
					pattern: "vcs.force",
					source: { kind: "card", interaction: held.id },
				}),
			]),
		);

		await host.call("thread.submit", {
			threadId: alwaysAllowThread,
			text: "Second force push on release.",
		});
		await until(async () => {
			const entries = JSON.stringify(
				await host.call("thread.entries", {
					thread: alwaysAllowThread,
					conversation: "active",
					bodies: "full",
				}),
			);
			return entries.includes("Second push ran directly:") ? entries : undefined;
		}, 45_000);
		expect(readFileSync(pushLog, "utf8")).toBe("first\nsecond\n");

		const alwaysAllowCards = (await host.call("interaction.list", {
			threadId: alwaysAllowThread,
		})) as { interactions: Interaction[] };
		expect(alwaysAllowCards.interactions).toHaveLength(1);

		const stats = (await host.call("guard.stats", {})) as {
			counters: { confirmations: Record<string, number>; answers: Record<string, number> };
			confirmations: { id: string; outcome?: string }[];
		};
		expect(stats.confirmations).toHaveLength(3);
		expect(stats.counters.answers).toMatchObject({ allow: 2, deny: 1 });
	},
	{ timeout: 240_000 },
);
