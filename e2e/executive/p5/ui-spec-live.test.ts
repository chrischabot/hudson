import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { uiSpecCorpus } from "../../../packages/elements/test/ui-spec-corpus.ts";
import { writesCall } from "../../mission-control/answer-stream.ts";
import { executive } from "../driver/executive.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { installFront, projectId } from "../driver/mission.ts";

const spec = (last: string) => ({
	root: "page",
	state: { boxes: false },
	elements: {
		page: { type: "Stack", children: ["intro", "boxes", "packed", "book", "last"] },
		intro: { type: "Heading", props: { text: "Move on Friday" } },
		boxes: { type: "Switch", props: { label: "Boxes are packed", bindPath: "/boxes" } },
		packed: {
			type: "Text",
			props: { text: "Nothing left to pack" },
			visible: { $state: "/boxes" },
		},
		book: {
			type: "Button",
			props: { label: "Book the van" },
			on: { press: { action: "sendMessage", params: { text: "Book the van now" } } },
		},
		last: { type: last, props: { text: "Keys go to the porter" } },
	},
});
const args = (last = "Text") => {
	const text = JSON.stringify({
		title: "Moving day",
		summary: "The van and the keys",
		spec: spec(last),
	});
	const cut = text.indexOf('"last":{');
	return [text.slice(0, cut), text.slice(cut)] as const;
};
const card = (page: Page) => page.locator('[data-slot="room-ui-card"][data-call-id="move"]');
const ASK = "Show me moving day";
const markup = (page: Page) =>
	card(page)
		.locator('[data-slot="ui-spec-root"]')
		.evaluate((root) =>
			[root, ...root.querySelectorAll("*")].map((element) => [
				element.tagName,
				[...element.attributes].map(({ name, value }) => `${name}=${value}`).toSorted(),
				[...element.childNodes].map((node) => (node.nodeType === 3 ? node.nodeValue : "<>")),
			]),
		);

async function movingDay(
	clean: AsyncDisposableStack,
	write: (attempt: number, write: (delta: string) => void) => Promise<void>,
) {
	let attempts = 0;
	const outputs: string[] = [];
	const engine = await executive(clean, {
		scope: projectId,
		script: (body) => {
			const input = JSON.stringify(body.input);
			if (!input.includes(ASK)) return "NO_REPLY";
			for (const item of body.input as { output?: string; call_id?: string }[])
				if (item.call_id === "move" && item.output) outputs.push(item.output);
			if (outputs.length > 0) return "That is the whole day.";
			attempts += 1;
			const attempt = attempts;
			return writesCall({ id: "move", name: "ui_render" }, (delta) => write(attempt, delta));
		},
	});
	const thread = await installFront(engine.home);
	const room = await chromeRoom(clean, engine.home, thread);
	return { ...engine, thread, room, outputs };
}

test("a view is on the page and usable while it is written, and finishing it changes nothing the owner did", async () => {
	await using clean = new AsyncDisposableStack();
	const finish = Promise.withResolvers<void>();
	const [start, rest] = args();
	const { home, thread, room, outputs, model } = await movingDay(clean, async (_, write) => {
		for (let at = 0; at < start.length; at += 17) write(start.slice(at, at + 17));
		await finish.promise;
		write(rest);
	});
	await room.send(ASK);
	const view = card(room.page);
	await view.getByText("Move on Friday").waitFor();
	expect(outputs).toEqual([]);
	const root = view.locator('[data-slot="ui-spec-root"]');
	expect(await root.getAttribute("aria-busy")).toBe("true");
	const book = view.getByRole("button", { name: "Book the van" });
	expect(await book.isDisabled()).toBe(true);
	const boxes = view.getByRole("switch", { name: "Boxes are packed" });
	await boxes.click();
	await view.getByText("Nothing left to pack").waitFor();
	await root.evaluate((element) => element.setAttribute("data-same-element", "yes"));

	const late = await chromeRoom(clean, home, thread);
	await card(late.page).getByText("Move on Friday").waitFor();
	await card(late.page)
		.locator('[data-slot="ui-spec-pending-element"]')
		.waitFor({ state: "attached" });

	finish.resolve();
	for (const page of [room.page, late.page]) {
		await card(page).getByText("Keys go to the porter").waitFor();
		await card(page).locator('[aria-busy="true"]').waitFor({ state: "detached" });
		expect(await card(page).count()).toBe(1);
		expect(await card(page).locator('[data-slot="ui-spec-pending-element"]').count()).toBe(0);
	}
	expect(await root.getAttribute("data-same-element")).toBe("yes");
	expect(await boxes.getAttribute("aria-checked")).toBe("true");
	expect(await view.getByText("Nothing left to pack").isVisible()).toBe(true);
	await book.click();
	const asked = () =>
		model.requests.some((request) =>
			(JSON.parse(request) as { input: { role?: string }[] }).input.some(
				(item) => item.role === "user" && JSON.stringify(item).includes("Book the van now"),
			),
		);
	await until(async () => asked() || undefined);
}, 90_000);

test("a view that turns out to be wrong leaves the page, and the agent hears why", async () => {
	await using clean = new AsyncDisposableStack();
	const finish = Promise.withResolvers<void>();
	const [start, rest] = args("Marquee");
	const { room, outputs } = await movingDay(clean, async (_, write) => {
		write(start);
		await finish.promise;
		write(rest);
	});
	await room.send(ASK);
	await card(room.page).getByText("Move on Friday").waitFor();
	finish.resolve();
	await room.page.getByText("That is the whole day.").first().waitFor();
	expect(outputs[0]).toMatch(/Marquee/);
	await card(room.page).waitFor({ state: "detached" });
}, 90_000);

test("a view cut off by a crash is written again from the start", async () => {
	await using clean = new AsyncDisposableStack();
	const [start, rest] = args();
	const { home, thread, room } = await movingDay(clean, async (attempt, write) => {
		write(start);
		if (attempt === 1) await new Promise(() => undefined);
		write(rest);
	});
	await room.send(ASK);
	await card(room.page).getByText("Move on Friday").waitFor();
	const { activeRunner } = (await home.call("thread.get", { threadId: thread })) as {
		activeRunner: { pid: number };
	};
	process.kill(activeRunner.pid, "SIGKILL");
	await card(room.page).getByText("Keys go to the porter").waitFor({ timeout: 45_000 });
	await card(room.page).locator('[aria-busy="true"]').waitFor({ state: "detached" });
	expect(await card(room.page).count()).toBe(1);
}, 120_000);

test("a view that was watched while it was written is the same page as one opened when it was done", async () => {
	await using clean = new AsyncDisposableStack();
	const finish = Promise.withResolvers<void>();
	const text = JSON.stringify({ title: "Plan", summary: "Every component", spec: uiSpecCorpus });
	const { home, thread, room } = await movingDay(clean, async (_, write) => {
		for (let at = 0; at < text.length; at += 40) {
			write(text.slice(at, at + 40));
			if (at > text.length / 2) await finish.promise;
		}
	});
	await room.send(ASK);
	const settle = (page: Page) =>
		card(page).locator('[data-slot="ui-spec-root"]:not([aria-busy])').waitFor();
	await card(room.page).locator('[aria-busy="true"]').waitFor();
	const details = (page: Page) => card(page).getByRole("switch", { name: "Show details" });
	await details(room.page).click();
	finish.resolve();
	await settle(room.page);
	await room.page.getByText("That is the whole day.").first().waitFor();
	const { page } = await chromeRoom(clean, home, thread);
	await settle(page);
	await details(page).click();
	for (const view of [room.page, page]) {
		await card(view).getByText("Lease ends 30 June").waitFor();
		await card(view).getByRole("textbox", { name: "Reviewer" }).fill("Dana");
		await card(view).getByRole("button", { name: "Pick Harbor Freight Lines" }).click();
		await card(view).getByText("Picked: Harbor Freight Lines", { exact: true }).waitFor();
		await card(view).getByText("Reviewer: Dana").waitFor();
	}
	expect(await markup(room.page)).toEqual(await markup(page));
}, 90_000);
