import { expect, test } from "bun:test";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { startHost, until } from "../executive/driver/host.ts";
import { type Machine, peerOf, startMachines } from "./machines.ts";
import { ACCOUNT, asksForDay, CHIEF, PERSONAL, PROFILE, PROJECTS } from "./morning.ts";
import { buildDashboard, studio as dashboardTeam, FIRST } from "./studio.ts";

const { fieldnotes } = PROJECTS;

test("MC29 a decision waiting on the Studio Mac is in the laptop's Inbox, and the answer given there settles it once", async () => {
	await using clean = new AsyncDisposableStack();
	const { askFieldnotes, decide, inbox, laptop, shows, studio } = await startMachines(clean);
	await askFieldnotes("cutoff", "Keep the London cutoff?");
	const itemId = `decision:${fieldnotes.id}/cutoff`;
	expect(await shows(laptop, itemId)).toMatchObject({
		projectName: "Fieldnotes",
		hostId: studio.hostId,
		ask: "Keep the London cutoff?",
		tab: "needs_you",
	});
	expect((await inbox(laptop)).coverage).toMatchObject({ complete: true });
	await decide(laptop, itemId, "Yes");
	expect(await shows(laptop, itemId, "closed")).toMatchObject({ status: "Decided: Yes" });
	expect(await shows(studio, itemId, "closed")).toMatchObject({ status: "Decided: Yes" });
	await expect(decide(laptop, itemId, "No")).rejects.toThrow();
}, 120_000);

test("MC29 a computer that goes offline keeps its last known rows with their age, and an answer to it is refused instead of lost", async () => {
	await using clean = new AsyncDisposableStack();
	const { askFieldnotes, decide, inbox, laptop, shows, studio } = await startMachines(clean);
	const itemId = `decision:${fieldnotes.id}/links`;
	await askFieldnotes("links", "Keep the old links?");
	await shows(laptop, itemId);
	const source = async () =>
		(await inbox(laptop)).coverage.sources.find((s) => s.sourceId === studio.hostId);
	const connected = await until(async () => {
		const found = await source();
		return found?.state === "current" ? found : undefined;
	});
	expect(connected.label).toBe("Studio Mac");
	await studio.crash();
	const gone = await until(async () => {
		const found = await source();
		return found?.state === "unavailable" ? found : undefined;
	});
	expect(gone.asOf).toBeGreaterThan(0);
	expect(await shows(laptop, itemId)).toMatchObject({ projectName: "Fieldnotes" });
	await expect(decide(laptop, itemId, "Yes")).rejects.toThrow();

	await laptop.crash();
	await laptop.restart();
	expect(await shows(laptop, itemId)).toMatchObject({ ask: "Keep the old links?" });
	expect(await source()).toMatchObject({ label: "Studio Mac", state: "unavailable" });

	await studio.restart();
	await until(async () => ((await source())?.state === "current" ? true : undefined), 40_000);
	await decide(laptop, itemId, "Yes");
	await shows(laptop, itemId, "closed");
}, 180_000);

test("MC29 a conversation on the Studio Mac opens on the laptop, takes a message once and shows the reply", async () => {
	await using clean = new AsyncDisposableStack();
	const machines = await startMachines(clean, (request) =>
		JSON.stringify(request.input).includes("And on Friday?")
			? "Friday works too."
			: "Thursday works.",
	);
	const { laptop, studio } = machines;
	const threadId = `thr_${"T1".padStart(26, "0")}`;
	await studio.call("thread.create", {
		threadId,
		title: "Office move",
		inferenceProfileId: PROFILE,
	});
	await studio.call("thread.submit", { thread: threadId, text: "Does Thursday work?" });
	await until(async () =>
		(await machines.inbox(laptop, "in_progress")).coverage.sources.some(
			(s) => s.sourceId === studio.hostId && s.state === "current",
		)
			? true
			: undefined,
	);
	const said = async (host: Machine): Promise<readonly string[]> =>
		(
			(await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			})) as { entries: { kind: string; payload: { text?: string } }[] }
		).entries.flatMap((entry) =>
			["user", "assistant"].includes(entry.kind) ? [entry.payload.text ?? ""] : [],
		);
	await until(async () =>
		(await said(laptop).catch((): readonly string[] => [])).includes("Thursday works.")
			? true
			: undefined,
	);
	const requestId = Bun.randomUUIDv7();
	const message = { thread: threadId, text: "And on Friday?" };
	await laptop.call("thread.submit", message, requestId);
	await laptop.call("thread.submit", message, requestId);
	await until(async () => ((await said(laptop)).includes("Friday works too.") ? true : undefined));
	expect(await said(laptop)).toEqual(await said(studio));
	expect((await said(studio)).filter((text) => text.includes("And on Friday?"))).toHaveLength(1);
	for (const [method, params] of [
		["thread.delete", { threadId }],
		["thread.rename", { threadId, title: "Mine" }],
		["project.op", { projectId: fieldnotes.id, op: "project_init", args: { name: "Mine" } }],
	] as const)
		await expect(laptop.call(method, params)).rejects.toThrow();
	expect((await studio.call("thread.get", { threadId })).thread).toMatchObject({
		title: "Office move",
	});
}, 180_000);

test("MC29 a computer that stops sharing takes its rows with it, and one that was never the account's own is refused", async () => {
	await using clean = new AsyncDisposableStack();
	const { askChief, askFieldnotes, inbox, laptop, shows, studio } = await startMachines(clean);
	const itemId = `decision:${fieldnotes.id}/owner`;
	await askFieldnotes("owner", "Does Robin sign off?");
	await shows(laptop, itemId);
	await askChief("budget", "Raise the budget?");
	expect(await shows(studio, `decision:${ACCOUNT}/budget`)).toMatchObject({
		hostId: laptop.hostId,
		ask: "Raise the budget?",
	});

	const stranger = await startHost("http://127.0.0.1:9");
	clean.defer(() => stranger.stop());
	await studio.call("mission.network.configure", {
		projectId: ACCOUNT,
		profileId: PROFILE,
		homeHostId: stranger.hostId,
		peers: [await peerOf(stranger), await peerOf(laptop)],
	});
	await until(async () =>
		(await inbox(laptop)).items.some((item) => item.itemId === itemId) ? undefined : true,
	);
	expect(
		(await inbox(laptop)).coverage.sources.find((s) => s.sourceId === studio.hostId),
	).toMatchObject({ state: "unavailable", asOf: null });
}, 180_000);

test("MC29 on the laptop a person answers, chats and opens the project of the Studio Mac, and sees when it goes offline", async () => {
	await using clean = new AsyncDisposableStack();
	const { askFieldnotes, laptop, shows, studio } = await startMachines(clean, (request) =>
		JSON.stringify(request.input).includes("And the time?") ? "Nine sharp." : asksForDay(request),
	);
	await studio.call("thread.create", {
		threadId: PERSONAL,
		title: "Phone preview",
		inferenceProfileId: PROFILE,
	});
	await studio.call("thread.submit", { thread: PERSONAL, text: "Fix the date" });
	await askFieldnotes("links", "Keep the old links?");
	await shows(laptop, `decision:${fieldnotes.id}/links`);
	await until(async () =>
		(await laptop.call("inbox.list", {}).then((list) => list.counts as { needsYou: number }))
			.needsYou === 2
			? true
			: undefined,
	);

	const { page } = await chromeRoom(clean, laptop, CHIEF);
	await page.goto(new URL("/needs-you", page.url()).href);
	const inbox = page.getByRole("main");
	await inbox.getByRole("button", { name: "Phone preview", exact: true }).click();
	await inbox.getByRole("radio", { name: "Friday" }).check();
	await inbox.getByRole("button", { name: "Send answer" }).click();
	await until(async () =>
		JSON.stringify(
			await studio.call("thread.entries", {
				thread: PERSONAL,
				conversation: "active",
				bodies: "full",
			}),
		).includes("Thanks, going with that.")
			? true
			: undefined,
	);

	await page.goto(new URL("/needs-you", page.url()).href);
	await inbox
		.getByRole("button", { name: "Open your product manager for Fieldnotes", exact: true })
		.click();
	await page.waitForURL((url) => url.pathname === `/p/${fieldnotes.id}`);
	await page.getByRole("textbox", { name: "Message composer" }).waitFor();
	const back = page.getByRole("navigation", { name: "Back to Inbox" });
	await back.getByRole("button", { name: "Inbox" }).click();

	await page.getByRole("tab", { name: "Closed" }).click();
	await inbox.getByRole("button", { name: "Phone preview", exact: true }).first().click();
	await inbox.getByRole("button", { name: "Open the conversation with Hudson" }).click();
	await page.waitForURL((url) => url.pathname === `/t/${PERSONAL}`);
	await page.getByText("Thanks, going with that.").waitFor();
	const composer = page.getByRole("textbox", { name: "Message composer" });
	await composer.fill("And the time?");
	await page.keyboard.press("Enter");
	await page.getByText("Nine sharp.").waitFor({ timeout: 30_000 });

	await studio.crash();
	await page.goto(new URL("/needs-you", page.url()).href);
	await inbox
		.getByText(/^Studio Mac is offline\. Last update today /u)
		.waitFor({ timeout: 30_000 });
	await inbox.getByText("Keep the old links?").first().waitFor();

	await inbox.getByRole("button", { name: "Keep the old links?" }).click();
	await inbox.getByRole("button", { name: "Yes", exact: true }).click();
	await inbox.getByText(/^Studio Mac isn’t answering\./u).waitFor({ timeout: 30_000 });
	await studio.restart();
	await inbox.getByText("That didn’t go through. You can try again.").waitFor({ timeout: 60_000 });
	await inbox.getByRole("button", { name: "Yes", exact: true }).click();
	await shows(laptop, `decision:${fieldnotes.id}/links`, "closed");
}, 240_000);

test("MC47 a stop asked for while the Studio Mac is away stays pending, survives a restart and ends that run once it is back", async () => {
	await using clean = new AsyncDisposableStack();
	const hold = Promise.withResolvers<void>();
	clean.defer(() => hold.resolve());
	const { inbox, laptop, shows, studio } = await startMachines(clean, async () => {
		await hold.promise;
		return "Finished anyway.";
	});
	await studio.call("thread.create", {
		threadId: PERSONAL,
		title: "Phone preview",
		inferenceProfileId: PROFILE,
	});
	await studio.call("thread.submit", { thread: PERSONAL, text: "Fix the date" });
	const itemId = `thread:${PERSONAL}`;
	await shows(laptop, itemId, "in_progress");
	await studio.crash();
	const ask = { thread: PERSONAL, queue: "keep" };
	expect(await laptop.call("thread.interrupt", ask)).toMatchObject({ status: "queued" });
	const waiting = { status: "Stop requested", ask: "Waiting for Studio Mac to stop it." };
	expect(await shows(laptop, itemId, "in_progress")).toMatchObject(waiting);
	await laptop.crash();
	await laptop.restart();
	expect(await shows(laptop, itemId, "in_progress")).toMatchObject(waiting);
	await studio.restart();
	await until(
		async () =>
			(await inbox(laptop, "in_progress")).items.some((item) => item.itemId === itemId)
				? undefined
				: true,
		60_000,
	);
	const { entries } = (await studio.call("thread.entries", {
		thread: PERSONAL,
		conversation: "active",
		bodies: "full",
	})) as { entries: { kind: string }[] };
	expect(entries.filter((entry) => entry.kind === "assistant")).toHaveLength(0);
}, 200_000);

test("MC29 work placed on the laptop returns a large page to its project on the Studio Mac, and both computers open the same bytes", async () => {
	await using clean = new AsyncDisposableStack();
	const { reply } = dashboardTeam({
		before: { ...FIRST, plan: 150_000 },
		revised: FIRST,
		results: [],
	});
	const { homes, laptop, shows, studio } = await startMachines(clean, reply);
	const page = await buildDashboard({ host: studio, homes }, "fieldnotes", laptop.hostId);
	const itemId = `mission:${fieldnotes.id}/${page.missionId}`;
	const settled = await shows(laptop, itemId, "closed");
	expect(settled).toMatchObject({ hostId: studio.hostId, status: "Finished" });
	const opened = async (host: Machine) =>
		(await host.call("artifact.open", { source: page.source, digest: page.digest })) as unknown as {
			readonly artifact: { readonly bytes: number };
			readonly data: string;
		};
	const [here, there] = await Promise.all([opened(laptop), opened(studio)]);
	expect(here.artifact.bytes).toBeGreaterThan(150_000);
	expect(here).toEqual(there);
	const { team } = (await laptop.call("inbox.get", { itemId })) as unknown as {
		readonly team: readonly { readonly hostId: string; readonly here: boolean }[];
	};
	expect(team.length).toBeGreaterThan(1);
	expect(team.every((member) => member.here)).toBe(true);
}, 180_000);
