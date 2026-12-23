import { expect, test } from "bun:test";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { watchAnswer, writes } from "./answer-stream.ts";
import { installAgents } from "./crew.ts";
import { PERSONAL, PROFILE, startMorning } from "./morning.ts";

const START = "The Nile is the longest river";

const saved = async (
	host: { call: (method: string, params: Record<string, unknown>) => Promise<unknown> },
	thread: string,
) =>
	JSON.stringify(
		await host.call("thread.entries", { thread, conversation: "active", bodies: "full" }),
	);

test("an answer is on the page while it is written, also for somebody who opens it late, and never blank or twice", async () => {
	await using clean = new AsyncDisposableStack();
	const { promise: finish, resolve } = Promise.withResolvers<void>();
	const { host } = await startMorning(clean, () =>
		writes(async (write) => {
			write(`${START} in Africa. `);
			await finish;
			write("It ends in Egypt.");
		}),
	);
	await host.call("thread.create", {
		threadId: PERSONAL,
		title: "Rivers",
		inferenceProfileId: PROFILE,
	});
	const { page, send } = await chromeRoom(clean, host, PERSONAL);
	const watched = await watchAnswer(page, START);
	await send("Which river is longest?");
	await page.getByText(START).waitFor();
	expect(await saved(host, PERSONAL)).not.toContain(START);
	const late = await chromeRoom(clean, host, PERSONAL);
	await late.page.getByText(START).waitFor();
	resolve();
	for (const view of [page, late.page]) {
		await view.getByText("It ends in Egypt.").waitFor();
		await view.locator('[data-row-kind="live-tail"]').waitFor({ state: "detached" });
		expect(await view.getByText(START).count()).toBe(1);
	}
	expect(await saved(host, PERSONAL)).toContain("It ends in Egypt.");
	const { blank, twice, shown } = await watched();
	expect({ blank, twice }).toEqual({ blank: 0, twice: 0 });
	expect(shown.length).toBeGreaterThan(1);
	const live = new URL("/room/live", page.url());
	expect((await fetch(live)).status).toBe(401);
}, 120_000);

test("a click in the thread menu does what it says, also when the answer finishes while the menu is open", async () => {
	await using clean = new AsyncDisposableStack();
	const { promise: finish, resolve } = Promise.withResolvers<void>();
	const { host } = await startMorning(clean, () =>
		writes(async (write) => {
			write(`${START} in Africa. `);
			await finish;
			write("It ends in Egypt.");
		}),
	);
	await host.call("thread.create", {
		threadId: PERSONAL,
		title: "Rivers",
		inferenceProfileId: PROFILE,
	});
	const { page, send } = await chromeRoom(clean, host, PERSONAL);
	await send("Which river is longest?");
	await page.getByText(START).waitFor();
	await page.getByRole("button", { name: "More thread actions" }).click();
	const menu = page.getByRole("group", { name: "Thread actions" });
	const action = (name: string) => menu.getByRole("button", { name, exact: true });
	await until(async () => ((await action("Interrupt").isEnabled()) ? true : undefined));
	const places = () =>
		menu
			.getByRole("button")
			.evaluateAll((items) =>
				items.map((item) => [item.textContent, item.getBoundingClientRect().top]),
			);
	const before = await places();
	const fork = await action("Fork").boundingBox();
	if (!fork) throw new Error("The menu has no Fork.");
	expect(await action("Regenerate").isDisabled()).toBe(true);
	resolve();
	await until(async () => ((await action("Regenerate").isEnabled()) ? true : undefined));
	expect(await action("Interrupt").isDisabled()).toBe(true);
	expect(await places()).toEqual(before);
	const answered = page.waitForResponse((r) => r.url().endsWith("/room/mutate"));
	await page.mouse.click(fork.x + fork.width / 2, fork.y + fork.height / 2);
	expect((await answered).request().postDataJSON().method).toBe("thread.fork");
}, 120_000);

test("Claude, Codex and Antigravity are read while they write", async () => {
	await using clean = new AsyncDisposableStack();
	const agents = await installAgents(clean);
	const { host } = await startMorning(clean, async () => "Fine.", { agents: agents.bin });
	const open = async (harness: string, index: number) => {
		const threadId = `thr_${String(index).padStart(26, "0")}`;
		await host.call("thread.create", { threadId, title: harness, inferenceProfileId: PROFILE });
		await host.call("thread.configure", { threadId, harness });
		const { page, send } = await chromeRoom(clean, host, threadId);
		const watched = await watchAnswer(page, `${harness} is still writing`);
		await send("Take your time [slowly]");
		return { harness, threadId, page, watched };
	};
	const rooms = await Promise.all(["claude", "codex", "antigravity"].map(open));
	for (const { harness, threadId, page } of rooms) {
		await page.getByText(`${harness} is still writing`).waitFor();
		expect(await saved(host, threadId)).not.toContain("is still writing");
	}
	await agents.go();
	for (const { harness, threadId, page, watched } of rooms) {
		await page.getByText(`${harness} is still writing and has finished.`).waitFor();
		await until(async () =>
			(await saved(host, threadId)).includes("and has finished.") ? true : undefined,
		);
		await page.locator('[data-row-kind="live-tail"]').waitFor({ state: "detached" });
		const { blank, twice } = await watched();
		expect({ harness, blank, twice }).toEqual({ harness, blank: 0, twice: 0 });
	}
}, 120_000);
