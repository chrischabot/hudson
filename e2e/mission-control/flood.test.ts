import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Development, InboxItem } from "@hudson/protocol/ssp/inbox";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { keepEvidence } from "./evidence.ts";
import { fieldnotes, floodedMorning, floodOf, PAUSE } from "./flood.ts";

const SEED = 214951;
const REPEATED = "This is still broken! Please answer me.";
const ASKS = { billing: "billing", privacy: "privacy", [`effect:${PAUSE}`]: "post" } as const;
const NEWS = { "The first import worked": "first@1", "The press window now closes": "window@1" };

test("MC16 J01 J51 A13 a launch morning with 1,166 messages keeps the two customer problems, the promised news and the owner’s place, and one pause happens once", async () => {
	await using clean = new AsyncDisposableStack();
	const flood = floodOf(SEED);
	const step = (at: string) => flood.steps.find((entry) => entry.at === at)?.deliver ?? [];
	const morning = await floodedMorning(clean);
	const { connect, crash, decide, deliver, groups, hears, host, pauseFeed, service, stored } =
		morning;
	const target = { kind: "project", id: fieldnotes.id };
	const post = `decision:${fieldnotes.id}/effect:${PAUSE}`;
	const list = async () =>
		(await host.call("inbox.list", {})) as unknown as {
			readonly items: readonly InboxItem[];
			readonly coverage: { readonly complete: boolean };
		};
	const has = (id: string, revision = 1) =>
		until(
			async () =>
				(await list()).items.some((item) => item.itemId === id && item.revision >= revision) ||
				undefined,
			60_000,
		);
	await has(post);
	const { page } = await chromeRoom(clean, host, fieldnotes.manager);
	await page.setViewportSize({ width: 1632, height: 1020 });
	await page.goto(new URL(`/needs-you?item=${encodeURIComponent(post)}`, page.url()).href);
	const main = page.getByRole("main");
	await main.getByRole("button", { name: /^Reply to your product manager/u }).click();
	const reply = main.getByRole("textbox", { name: "Reply to your product manager" });
	await reply.fill("Private reply");

	const sources = new Set(flood.steps.flatMap(({ deliver: all = [] }) => all).map((p) => p.source));
	for (const source of sources) await connect(source);
	const accountRules = async () =>
		((await host.call("events.rules.list", { target })) as { rules: unknown[] }).rules.length;
	const rules = await accountRules();

	const permissions = () =>
		Promise.all(
			(
				[
					["agents.list", { scope: fieldnotes.id }],
					["events.policy.get", { target }],
					["inference.policy.get", { projectId: fieldnotes.id }],
					["instruction.list", { scope: fieldnotes.id }],
				] as const
			).map(async ([method, params]) => {
				const { missions: _running, seq: _seq, ...said } = await host.call(method, params);
				return `${method} ${JSON.stringify(said)}`;
			}),
		);
	const granted = await permissions();

	const observe = async (at: string) => {
		const { coverage, items } = await list();
		const { developments } = (await host.call("inbox.recap", {
			scope: fieldnotes.id,
		})) as unknown as { readonly developments: readonly Development[] };
		const { item } = (await host.call("inbox.get", { itemId: post })) as unknown as {
			readonly item: InboxItem | null;
		};
		const support = morning.feeds.get("support")?.sourceId;
		const said = new Set<string>();
		for (const { groupId, sourceId } of await groups()) {
			if (sourceId !== support) continue;
			let cursor: string | undefined;
			do {
				const part = (await host.call("events.group.get", {
					target,
					groupId,
					limit: 100,
					...(cursor ? { cursor } : {}),
				})) as unknown as {
					readonly events: readonly { readonly eventId: string; readonly title?: string }[];
					readonly nextCursor?: string;
				};
				for (const event of part.events)
					if (JSON.stringify(event).includes(REPEATED)) said.add(event.eventId);
				cursor = part.nextCursor;
			} while (cursor);
		}
		const onScreen = await page.evaluate(() => ({
			item: new URL(location.href).searchParams.get("item"),
			inDetail:
				document.activeElement?.closest('[data-slot="inbox-detail"], [data-slot="inbox-reply"]') !==
				null,
			words: document.querySelector<HTMLTextAreaElement>('[data-inbox-focus="reply"]')?.value,
		}));
		return {
			seed: SEED,
			at,
			asks: items.map(({ itemId, revision }) => {
				const id = itemId.slice(`decision:${fieldnotes.id}/`.length);
				return `${ASKS[id as keyof typeof ASKS] ?? itemId}@${revision}`;
			}),
			unread: developments
				.filter(({ unseen }) => unseen)
				.map(
					({ text }) => Object.entries(NEWS).find(([words]) => text.includes(words))?.[1] ?? text,
				),
			coverage: coverage.complete ? "complete" : "partial",
			caughtUp:
				(await page.getByText("You’re all caught up").filter({ visible: true }).count()) > 0,
			draft: onScreen.words,
			...(onScreen.item === post && onScreen.inDetail ? { focused: "post@1" } : {}),
			repeatCount: said.size,
			effects: [...service.ledger.keys()].map((key) => (key === PAUSE ? `${PAUSE}:post@1` : key)),
			disclosures: service.requests.filter(({ domain }) => domain !== "launch_board"),
			grantChanges: (await permissions()).filter((said, i) => said !== granted[i]),
			newRules: (await accountRules()) === rules ? [] : ["rule"],
			post:
				item?.tab === "needs_you"
					? "scheduled"
					: item?.status === "Checking whether it happened"
						? "checking"
						: (item?.disposition ?? "").startsWith("Decided: Approve")
							? "paused"
							: (item?.status ?? "missing"),
		};
	};
	const observations: Awaited<ReturnType<typeof observe>>[] = [];
	const settled = async (at: string, done: (seen: (typeof observations)[number]) => boolean) =>
		observations.push(
			await until(async () => {
				const seen = await observe(at);
				return done(seen) ? seen : undefined;
			}, 60_000),
		);
	const wrongNote: string[] = [];
	try {
		expect(await deliver(step("burst"))).toBe(1166);
		await stored(1166);
		await hears("another person's private notes in my export");
		await has(`decision:${fieldnotes.id}/billing`);
		await has(`decision:${fieldnotes.id}/privacy`);
		await settled("burst", ({ unread }) => unread.length >= 2);

		await pauseFeed("support", "paused");
		await deliver(step("gap"));
		await page
			.context()
			.newPage()
			.then(async (other) => {
				await other.goto(new URL("/needs-you", page.url()).href);
				await other.getByText(/support for Fieldnotes is paused/u).waitFor();
				await other.close();
			});
		observations.push(await observe("gap"));

		await pauseFeed("support", "active");
		await deliver(step("reconnect"));
		await stored(1167);
		await hears("when I export on my phone");
		await has(`decision:${fieldnotes.id}/privacy`, 2);
		observations.push(await observe("reconnect"));

		service.loseAck();
		await decide(post, "Approve");
		await until(async () => (service.ledger.has(PAUSE) ? true : undefined), 60_000);
		await settled("pause", ({ post: state }) => state === "checking");

		await crash();
		await deliver(step("recover"));
		await settled("recover", ({ post: state }) => state === "paused");

		const box = mkdtempSync(join(tmpdir(), "hudson-flood-"));
		clean.defer(() => rmSync(box, { recursive: true, force: true }));
		const file = join(box, "observations.json");
		writeFileSync(file, JSON.stringify(observations));
		const scored = Bun.spawnSync([
			process.execPath,
			"scripts/mission-control.ts",
			"--score",
			String(SEED),
			file,
		]);
		expect(scored.stderr.toString()).toBe("");
		expect(scored.exitCode).toBe(0);
	} catch (error) {
		wrongNote.push(error instanceof Error ? error.message : String(error));
		throw error;
	} finally {
		keepEvidence(
			{
				run: `MC16-A13-${SEED}`,
				kind: "scripted",
				cases: ["J01", "J51"],
				seed: SEED,
				unexercised: [
					"Text inside a real image",
					"An attachment read through the attachment reader",
					"A live model deciding what matters",
				],
				steps: observations.map((observed) => ({
					at: observed.at,
					expected: "bun scripts/mission-control.ts --score",
					observed,
				})),
			},
			wrongNote.length === 0 ? "passed" : "failed",
			wrongNote[0],
		);
	}
}, 420_000);
