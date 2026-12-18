import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { InboxItem } from "@hudson/protocol/ssp/inbox";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { PROJECTS, startMorning } from "./morning.ts";
import { buildDashboard, FIRST, studio } from "./studio.ts";

const { fieldnotes, finance } = PROJECTS;

const pageStore = (home: string) => {
	const file = [...new Bun.Glob("**/*.sqlite").scanSync(home)].find((name) => {
		using db = new Database(join(home, name), { readonly: true });
		return (
			db.query("SELECT 1 FROM sqlite_schema WHERE name='mission_artifacts'").get() !== null &&
			db.query("SELECT 1 FROM mission_artifacts").get() !== null
		);
	});
	if (!file) throw new Error("No computer keeps this page.");
	const path = join(home, file);
	return {
		read: () => {
			using db = new Database(path, { readonly: true });
			const row = db.query<{ bytes: string }, []>("SELECT bytes FROM mission_artifacts").get();
			return Buffer.from(row?.bytes ?? "", "base64").toString();
		},
		write: (page: string) => {
			using db = new Database(path);
			db.exec("PRAGMA busy_timeout=5000");
			db.run("UPDATE mission_artifacts SET bytes=?", [Buffer.from(page).toString("base64")]);
		},
	};
};

test("MC33 A33 a page whose stored bytes are damaged is never shown, the rest of the Inbox keeps working, and it opens once the bytes are back", async () => {
	await using clean = new AsyncDisposableStack();
	const { reply } = studio({ revised: FIRST, results: [] });
	const morning = await startMorning(clean, reply);
	const { ask, host } = morning;
	const { digest, missionId, source } = await buildDashboard(morning);
	await ask("fieldnotes", "move", "Want the team to try the dashboard?", ["Share it", "Not yet"], {
		card: {
			title: "Try the dashboard",
			evidence: [{ label: "Move dashboard", outcome: "passed", artifact: digest }],
		},
	});
	await ask("finance", "quiet", "Can we move Finance today?", ["Wait", "Move"], {
		card: { title: "Finance quiet day" },
	});
	const store = pageStore(host.home);
	const whole = store.read();
	expect(whole).toContain("86%");
	const damaged = {
		wrong: whole.replace("86%", "99%").replace("<title>Move", "<title>Lost"),
		partial: whole.slice(0, whole.length / 2),
	};

	const { page } = await chromeRoom(clean, host, finance.manager);
	await page.setViewportSize({ width: 1440, height: 900 });
	const inbox = new URL("/needs-you", page.url()).href;
	const waiting = async () =>
		(
			(await host.call("inbox.list", {})) as unknown as { readonly items: readonly InboxItem[] }
		).items.map(({ subject }) => subject);
	const openPage = async () => {
		await page.goto(inbox);
		await page.getByRole("button", { name: "Try the dashboard", exact: true }).click();
		await page.getByRole("button", { name: "Open Move dashboard beside this" }).click();
	};
	const frame = page.locator('[data-slot="review-frame"]');
	for (const bytes of [damaged.wrong, damaged.partial]) {
		store.write(bytes);
		expect(
			await host.call("artifact.open", { source, digest }).then(
				() => "opened",
				(error: { message: string }) => error.message,
			),
		).toContain("no longer available");
		const detail = (await host.call("inbox.get", {
			itemId: `mission:${fieldnotes.id}/${missionId}`,
		})) as unknown as { readonly artifacts: readonly { readonly title: string }[] };
		expect(detail.artifacts.map(({ title }) => title)).toEqual(["Move dashboard"]);
		await openPage();
		await page.getByText("This version is no longer available.").waitFor();
		expect(await frame.count()).toBe(0);
	}

	await page.goto(inbox);
	await page.getByRole("button", { name: "Finance quiet day", exact: true }).click();
	await page.getByRole("button", { name: "Wait", exact: true }).click();
	await until(async () => ((await waiting()).length === 1 ? true : undefined));
	expect(await waiting()).toEqual(["Try the dashboard"]);
	await page.goto(`${inbox}?tab=closed`);
	await page.getByRole("button", { name: "Finance quiet day", exact: true }).waitFor();

	store.write(whole);
	await openPage();
	await page.frameLocator('[data-slot="review-frame"]').getByText("86%").waitFor();
}, 240_000);
