import { expect, test } from "bun:test";
import type { InboxUpdate } from "@hudson/protocol/ssp/inbox";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { type Turn, tool } from "./asks.ts";
import { fieldnotes, floodedMorning } from "./flood.ts";

const NAME = "Alex Kim";
const CRASH = "Export crashed: cannot read collection";
const LOST = "The export lost two of my notes";
const SPAM = "Buy ten thousand followers";

const heldIn = (texts: readonly string[], words: string) =>
	texts.flatMap((text) =>
		[...text.matchAll(new RegExp(`[^{}]*${words}[^{}]*`, "gu"))].map(([hit]) => hit),
	);

test("MC13 MC17 A05 A06 one critic who shares a name with a spammer is muted by mistake, the owner takes it back, and what they said in between arrives once with its own sender and build", async () => {
	await using clean = new AsyncDisposableStack();
	let support = "";
	const heard: string[] = [];
	const mistaken = (turn: Turn, role: string) => {
		if (role !== "manager") return undefined;
		heard.push(turn.text);
		if (!turn.text.includes(SPAM)) return undefined;
		for (const sender of ["user-10", "user-3"]) {
			const id = `mute-${sender}`;
			if (turn.output(`${id}-search`) === undefined)
				return tool("tool_search", `${id}-search`, { query: "events mute" });
			if (turn.output(id) === undefined)
				return tool("events_mute", id, {
					source_id: support,
					match: { sender },
					reason: "The same advertisement again and again.",
				});
		}
		return undefined;
	};
	const morning = await floodedMorning(clean, mistaken);
	const { connect, deliver, feeds, groups, hears, host, stored } = morning;
	const packet = (id: string, user: number, body: string, extra: { build?: string } = {}) => ({
		id,
		source: "support",
		body,
		topic: "export",
		revision: 1,
		from: { sender: `user-${user}`, senderName: NAME },
		...extra,
	});
	const updates = async () =>
		((await host.call("inbox.updates", {})) as unknown as { updates: readonly InboxUpdate[] })
			.updates;
	await connect("support");
	support = feeds.get("support")?.sourceId ?? "";

	const first = [
		...Array.from({ length: 9 }, (_, i) =>
			packet(`note-${i}`, i + 1, `Exports are slow, ${i + 1}`),
		),
		...Array.from({ length: 20 }, (_, i) => packet(`spam-${i}`, 10, SPAM)),
		packet("crash-1", 1, CRASH, { build: "4.2" }),
		packet("crash-2", 2, CRASH, { build: "4.3" }),
		packet("crash-3", 4, CRASH, { build: "4.3" }),
	];
	expect(await deliver(first)).toBe(32);
	expect(await deliver([packet("crash-1", 1, CRASH, { build: "4.2" })])).toBe(1);
	await stored(32);
	await hears(SPAM);
	const crashes = heldIn(heard, CRASH).join("\n").replaceAll("\\", "");
	expect(crashes).toContain('"build":"4.2"');
	expect(crashes).toContain('"build":"4.3"');
	expect(crashes).toMatch(/"people":2|"people": 2/u);

	const mutedOf = async (sender: string) =>
		(await updates()).find(({ subject }) => subject.includes(`(${sender})`));
	const critic = await until(async () => mutedOf("user-3"), 60_000);
	expect(critic).toMatchObject({
		subject: `Your product manager muted ${NAME} (user-3) in support for 7 days`,
		consequence: "The same advertisement again and again.",
	});

	await deliver([
		packet("lost", 3, LOST, { build: "4.3" }),
		packet("spam-21", 10, `${SPAM} today`),
		packet("kind", 5, "The new covers are lovely"),
	]);
	await stored(35);
	await hears("The new covers are lovely");
	expect(heard.join("")).not.toContain(LOST);

	const { page } = await chromeRoom(clean, host, fieldnotes.manager);
	await page.goto(new URL("/needs-you", page.url()).href, { waitUntil: "domcontentloaded" });
	await page.getByRole("button", { name: /^See all updates/u }).click();
	const row = page.getByRole("listitem").filter({ hasText: "(user-3)" });
	await row.getByRole("button", { name: "Unmute" }).click();
	await row.waitFor({ state: "detached" });
	await page.getByRole("listitem").filter({ hasText: "(user-10)" }).waitFor();

	await hears(LOST);
	await host.crash();
	await host.restart();
	await hears(`${SPAM} never`);
	const thread = JSON.parse(heard.at(-1) ?? "[]") as readonly { readonly role?: string }[];
	const told = thread.filter(
		(entry) => entry.role === "user" && JSON.stringify(entry).includes(LOST),
	);
	expect(told).toHaveLength(1);
	expect(JSON.stringify(told).replaceAll("\\", "")).toContain('"build":"4.3","sender":"user-3"');
	expect(heard.join("")).not.toContain(`${SPAM} today`);
	expect((await groups()).reduce((sum, { count }) => sum + count, 0)).toBe(35);
	expect(await mutedOf("user-10")).toBeDefined();
}, 240_000);
