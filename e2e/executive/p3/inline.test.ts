import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@hudson/protocol/canonical";
import { buildWebApp } from "@hudson/web/build";
import { serveOwnerRoom } from "@hudson/web/owner-room";
import { direct } from "../driver/direct.ts";
import { effectDestination } from "../driver/executive.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { frontThreadId, installFront, opsThreadId, projectId } from "../driver/mission.ts";
import { pairedEdge } from "../driver/paired-edge.ts";

async function openRoom(stack: AsyncDisposableStack, edge?: Parameters<typeof direct>[1]) {
	const d = await direct(stack, edge),
		dir = await mkdtemp(join(tmpdir(), "hh-inline-"));
	stack.defer(() => rm(dir, { force: true, recursive: true }));
	await installFront(d.home);
	const room = await serveOwnerRoom({
		assets: await buildWebApp(dir),
		home: d.home.home,
		threadId: frontThreadId,
	});
	stack.defer(room.close);
	const url = new URL(room.url),
		origin = url.origin;
	const open = await fetch(`${origin}/room/open`, {
		method: "POST",
		headers: { origin, authorization: `Bearer ${url.hash.slice(6)}` },
	});
	expect(open.status).toBe(200);
	const authorization = `Bearer ${(await open.json()).session}`;
	const state = async () =>
		(await (await fetch(`${origin}/room/state`, { headers: { authorization } })).json()) as {
			cards: { id: string; version: number; digest: string; expired: boolean }[];
		};
	const refs = async () =>
		(await state()).cards.map(({ id, version, digest }) => ({ id, version, digest }));
	const reply = async (
		text: string,
		displayed: Awaited<ReturnType<typeof refs>>,
		selectedId?: string,
	) => {
		const r = await fetch(`${origin}/room/submit`, {
			method: "POST",
			headers: { origin, authorization, "content-type": "application/json" },
			body: JSON.stringify({
				thread: frontThreadId,
				requestId: crypto.randomUUID(),
				whenBusy: "queue",
				content: [{ type: "text", text }],
				decision: { displayed, selectedId },
			}),
		});
		expect(r.status).toBe(200);
		return r.json() as Promise<{ kind: string }>;
	};
	const ask = (args: Record<string, unknown>) =>
		d.home.call("project.op", { projectId, op: "decision_open", args });
	return { d, state, refs, reply, ask };
}

test("J10 web and channel race on the displayed spend decision and the executor enforces 50,000 USD minor units", async () => {
	await using stack = new AsyncDisposableStack();
	const edge = pairedEdge(stack);
	const { d, refs, reply, ask } = await openRoom(stack, edge.config);
	const carrier = await edge.attach(d.home);
	const run = await d.open(),
		recipient = "purchasing";
	const { ledger, blob } = await effectDestination(stack, d.home.home, [
		{ operation: "spend", recipient },
	]);
	const hash = await blob("Order 12 verified components.");
	const action = { op: "spend", recipient, amountMinor: 50000, currency: "USD", orderDigest: hash },
		effectKey = "purchase-components";
	const approval = {
		option: "Order",
		terms: {
			thread: opsThreadId,
			generation: 1,
			effectKey,
			action,
			expiresMs: Date.now() + 120000,
		},
	};
	const previous = { ...approval, terms: { ...approval.terms, expiresMs: Date.now() + 10000 } };
	const originalRoom = await chromeRoom(stack, d.home, frontThreadId);
	await ask({
		decisionId: "order",
		foldKey: "order",
		question: "Original order?",
		authority: "owner",
		options: ["Decline", "Order"],
		approval: previous,
	});
	await originalRoom.page.getByRole("button", { name: "Order", exact: true }).click();
	await until(async () => ((await refs()).length === 0 ? true : undefined));
	await d.home.advance(11000);
	expect(await d.step(run, effectKey, action)).toMatchObject({ state: "held" });
	expect(ledger).toHaveLength(0);
	expect(
		await ask({
			expectedVersion: 2,
			decisionId: "order",
			foldKey: "order",
			question: "Order again?",
			authority: "owner",
			options: ["Order", "Order"],
			approval,
		}),
	).toMatchObject({ status: "refused", code: "invalid_decision" });
	expect(
		await ask({
			expectedVersion: 2,
			decisionId: "order",
			foldKey: "order",
			question: "Order the components?",
			authority: "owner",
			options: ["Decline", "Order"],
			approval,
		}),
	).toMatchObject({ status: "needs_owner" });
	expect(await d.step(run, effectKey, action)).toMatchObject({ state: "held" });
	const displayed = await refs();
	for (const [text, kind] of [
		["Option B, cap spend at £500", "currency_mismatch"],
		["Option B and cap marketing spend at 499.99 USD", "cap_below_price"],
		["Option B, cap spend at $500.001", "clarify"],
	] as const) {
		expect(await reply(text, displayed)).toMatchObject({ kind });
	}
	const text = "Option B and cap marketing spend at $1,000";
	const post = await carrier.post("Order the components?");
	expect(JSON.stringify(post)).toContain("Approving option: Order");
	expect(JSON.stringify(post)).toContain("50000");
	const browser = await chromeRoom(stack, d.home, frontThreadId);
	await browser.page.getByText("Order the components?", { exact: true }).waitFor();
	const prose = "Option B looks good, but why?";
	const ordinary = browser.page.waitForRequest((req) => req.url().endsWith("/room/submit"));
	await browser.send(prose);
	expect((await ordinary).postDataJSON().decision).toBeUndefined();
	expect(await refs()).toEqual(displayed);
	await browser.composer.fill(text);
	const response = browser.page.waitForResponse(
		(res) =>
			res.url().endsWith("/room/submit") &&
			res.request().postDataJSON()?.content?.[0]?.text === text,
	);
	await Promise.all([
		browser.page.getByRole("button", { name: "Send message" }).click(),
		carrier.choose(1, 1001, post),
	]);
	const web = await (await response).json();
	await until(async () => (edge.acks.length > 0 ? true : undefined));
	expect(["refresh", "answered"]).toContain(web.kind);
	expect(Number(web.kind === "answered") + Number(edge.acks[0] !== "refresh")).toBe(1);
	expect(await refs()).toEqual([]);
	expect(await d.step(run, effectKey, { ...action, amountMinor: 50001 })).toMatchObject({
		state: "denied",
	});
	expect(ledger).toHaveLength(0);
	await d.runTurn(run, effectKey, action);
	expect(await d.step(run, effectKey, action)).toMatchObject({ state: "committed" });
	expect(ledger).toHaveLength(1);
}, 45000);

test("J27 ambiguous Yes clarifies and an expired card cannot approve its fresh revision", async () => {
	await using stack = new AsyncDisposableStack();
	const { d, ask, reply, refs, state } = await openRoom(stack);
	const args = {
		decisionId: "pay",
		foldKey: "pay",
		question: "Pay the invoice?",
		authority: "owner",
		options: ["Yes", "No"],
		approval: {
			option: "Yes",
			terms: {
				thread: opsThreadId,
				generation: 1,
				effectKey: "invoice",
				action: {
					op: "spend",
					recipient: "vendor",
					amountMinor: 100,
					currency: "USD",
					orderDigest: sha256Hex("invoice"),
				},
				expiresMs: Date.now() + 30000,
			},
		},
	};
	await ask(args);
	await ask({
		decisionId: "release",
		foldKey: "release",
		question: "Release?",
		authority: "owner",
		options: ["Yes", "No"],
	});
	const shown = await refs();
	const browser = await chromeRoom(stack, d.home, frontThreadId);
	await browser.page.getByText("Pay the invoice?", { exact: true }).waitFor();
	await browser.send("Yes");
	await browser.page
		.getByText("Which decision did you mean? Select its option below.", { exact: true })
		.first()
		.waitFor();
	expect((await refs()).length).toBe(2);
	await browser.page
		.locator("[data-decision-view]")
		.filter({ has: browser.page.getByText("Release?", { exact: true }) })
		.getByRole("button", { name: "Yes", exact: true })
		.click();
	await until(async () => ((await refs()).length === 1 ? true : undefined));
	await d.home.advance(31000);
	expect((await state()).cards).toMatchObject([{ id: "pay", expired: true }]);
	expect(await reply("Yes", shown, "pay")).toMatchObject({ kind: "refresh" });
	expect(
		await ask({
			...args,
			expectedVersion: 1,
			approval: {
				...args.approval,
				terms: { ...args.approval.terms, expiresMs: Date.now() + 120000 },
			},
		}),
	).toMatchObject({ status: "needs_owner" });
	expect(await reply("Yes", shown, "pay")).toMatchObject({ kind: "refresh" });
	expect(await reply("Yes", await refs(), "pay")).toMatchObject({ kind: "answered" });
	expect(await refs()).toEqual([]);
}, 45000);

test("J10 returning from five project rooms to Chief cannot spend against a different room's displayed card", async () => {
	await using resources = new AsyncDisposableStack();
	const { d, refs } = await openRoom(resources);
	const scopes = [
		...Array.from({ length: 4 }, (_, i) => projectId.slice(0, -2) + String(31 + i)),
		`acct_${"d".repeat(26)}`,
	];
	for (const scope of scopes) {
		const account = scope.startsWith("acct_");
		const op = (op: string, args: Record<string, unknown> = {}) =>
			d.home.call("project.op", { projectId: scope, op, args }).catch((e) => {
				throw Error(`${op} ${scope}`, { cause: e });
			});

		await op(
			account ? "account_init" : "project_init",
			account
				? { chiefThreadId: "thr_01J9MANT000000000000000097", ownerName: "Owner", timezone: "UTC" }
				: { name: `Client ${scope}`, goal: "Keep receipts in the client room" },
		);
		await op("decision_open", {
			decisionId: "budget",
			foldKey: "budget",
			question: `${account ? "Chief private" : `Project ${scope}`} budget?`,
			options: ["Yes", "No"],
			authority: "owner",
		});
	}
	const op = (scope: string, op: string, args: Record<string, unknown> = {}) =>
		d.home.call("project.op", { projectId: scope, op, args }).catch((e) => {
			throw Error(`${op} ${scope}`, { cause: e });
		});
	await op(projectId, "decision_open", {
		decisionId: "budget",
		foldKey: "budget",
		question: "Local budget?",
		options: ["Yes", "No"],
		authority: "owner",
	});
	const chief = scopes.at(-1);
	if (!chief) throw new Error("Missing chief scope");
	const record = (await op(chief, "room_state")).result as {
		cards: { id: string; version: number; digest: string; question: string }[];
	};
	expect(record.cards.map((x) => x.question)).toEqual(["Chief private budget?"]);
	const [foreign] = await refs();
	expect(
		(await op(chief, "room_match", { displayed: [foreign], text: "Yes", selectedId: "budget" }))
			.result,
	).toMatchObject({ kind: "refresh" });
	const firstCard = record.cards[0];
	if (!firstCard) throw new Error("Missing chief card");
	const { id, version, digest } = firstCard;
	for (const scope of [projectId, ...scopes.slice(0, -1)]) {
		expect(JSON.stringify((await op(scope, "room_state")).result)).not.toContain("Chief private");
		expect(
			(
				await op(scope, "room_match", {
					displayed: [{ id, version, digest }],
					selectedId: id,
					text: "Yes",
				})
			).result,
		).toMatchObject({ kind: "refresh" });
	}
}, 45000);
