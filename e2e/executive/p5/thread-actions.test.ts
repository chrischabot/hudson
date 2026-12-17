import { expect, test } from "bun:test";
import { executive } from "../driver/executive.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { installFront, profileId } from "../driver/mission.ts";

const errandId = "thr_01J9MANT000000000000000050";

test("J50 the owner stops a long turn from the web shell and the transcript shows it interrupted", async () => {
	await using stack = new AsyncDisposableStack();
	const held = Promise.withResolvers<string>();
	stack.defer(() => held.resolve("Released."));
	const { home, entries } = await executive(stack, {
		script: (request) =>
			JSON.stringify(request.input).includes("Draft the long migration report.")
				? held.promise
				: "Noted.",
	});
	const front = await installFront(home);
	const room = await chromeRoom(stack, home, front);
	const { page } = room;
	await room.send("Draft the long migration report.");
	const stop = page.getByRole("button", { name: "Stop" });
	await stop.waitFor({ timeout: 30000 });
	await stop.click();

	await page
		.locator('[data-row-kind="notice"]')
		.getByText("You stopped this run.")
		.first()
		.waitFor({ timeout: 30000 });
	const ended = await until(async () => {
		const { entries: rows } = (await entries(front)) as {
			entries: { payload?: { kind?: string; outcome?: string } }[];
		};
		return rows.find((row) => row.payload?.kind === "run_end");
	}, 30000);
	expect(ended.payload?.outcome).toBe("interrupted");
	await stop.waitFor({ state: "detached", timeout: 30000 });
}, 120000);

test("J51 the owner approves a held command from the Inbox in the web shell and the command runs", async () => {
	await using stack = new AsyncDisposableStack();
	const ran = (request: Record<string, unknown>) =>
		(request.input as { call_id?: string; output?: string }[]).some(
			(item) => item.call_id === "push-51" && typeof item.output === "string",
		);
	const { home } = await executive(stack, {
		script: (request) => {
			if (!JSON.stringify(request.input).includes("Force push the release branch."))
				return "Noted.";
			if (ran(request)) return "The push finished.";
			return [
				{
					name: "exec_command",
					id: "push-51",
					args: { cmd: "git push --force origin release; true", yield_time_ms: 30000 },
				},
			];
		},
	});
	const front = await installFront(home);
	await home.call("thread.create", {
		threadId: errandId,
		title: "Release branch",
		inferenceProfileId: profileId,
	});
	await home.call("access.set", { threadId: errandId, setting: { level: "full" } });
	const { page } = await chromeRoom(stack, home, front);
	await home.call("thread.submit", { thread: errandId, text: "Force push the release branch." });

	const inbox = page.getByRole("button", { name: /^Inbox 1,/u });
	await inbox.waitFor({ timeout: 30000 });
	await inbox.click();
	const answered = page.waitForResponse(
		async (r) =>
			r.url().endsWith("/room/mutate") &&
			(r.request().postDataJSON() as { method?: string }).method === "interaction.answer",
	);
	const main = page.getByRole("main");
	await main.locator('[data-slot="inbox-subject"]').click();
	await main.getByRole("button", { name: "Review request" }).click();
	await main.getByRole("heading", { name: "Check this before it happens" }).waitFor();
	await main.getByRole("button", { name: "Allow once" }).click();
	expect((await answered).status()).toBe(200);

	await until(async () => {
		const { interactions } = (await home.call("interaction.list", { threadId: errandId })) as {
			interactions: { status: string; resolution?: unknown }[];
		};
		return interactions.find((interaction) => interaction.status !== "open");
	}, 30000).then((interaction) =>
		expect(interaction.resolution).toEqual({ kind: "approval", decision: "allow_once" }),
	);
	await until(async () => {
		const { entries } = (await home.call("thread.entries", {
			thread: errandId,
			conversation: "active",
			bodies: "full",
			limit: 200,
		})) as { entries: { kind: string; payload?: { text?: string } }[] };
		return entries.find((entry) => entry.payload?.text === "The push finished.");
	}, 60000);
	await page.getByRole("button", { name: "Inbox", exact: true }).waitFor({ timeout: 30000 });
}, 180000);

test("J52 a thread's question is answered from the Inbox with its own choices, not Approve or Reject", async () => {
	await using stack = new AsyncDisposableStack();
	const questionThread = "thr_01J9G6QVEST10N000000000052";
	const { home } = await executive(stack, {
		script: (request) => {
			const input = (request.input ?? []) as { call_id?: string; output?: unknown }[];
			if (!JSON.stringify(request.input).includes("Pick a colour with me")) return "Noted.";
			const answered = input.find((item) => item.call_id === "ask-52" && item.output !== undefined);
			if (answered)
				return `You picked ${JSON.stringify(answered.output).includes("Green") ? "Green" : "nothing"}.`;
			return [
				{
					name: "request_user_input",
					id: "ask-52",
					args: {
						questions: [
							{
								id: "color",
								header: "Color",
								question: "Which color should the button be?",
								options: [{ label: "Blue" }, { label: "Green" }],
							},
						],
					},
				},
			];
		},
	});
	const front = await installFront(home);
	await home.call("thread.create", {
		threadId: questionThread,
		title: "Button colour",
		inferenceProfileId: profileId,
	});
	const { page } = await chromeRoom(stack, home, front);
	await home.call("thread.submit", { thread: questionThread, text: "Pick a colour with me" });

	const inbox = page.getByRole("button", { name: /^Inbox 1,/u });
	await inbox.waitFor({ timeout: 60000 });
	await inbox.click();
	const main = page.getByRole("main");
	await main.getByRole("button", { name: "Button colour", exact: true }).click();
	await main.getByRole("group", { name: "Which color should the button be?" }).waitFor();
	expect(await main.getByRole("button", { name: /^(Approve|Reject)$/u }).count()).toBe(0);
	await main.getByRole("radio", { name: "Green" }).check();
	await main.getByRole("button", { name: "Send answer" }).click();
	await until(async () => {
		const { entries } = await home.call("thread.entries", {
			thread: questionThread,
			conversation: "active",
			bodies: "full",
			limit: 200,
		});
		return JSON.stringify(entries).includes("You picked Green.") ? true : undefined;
	}, 30000);
	await page.getByRole("button", { name: "Inbox", exact: true }).waitFor({ timeout: 30000 });
}, 180000);

test("J53 archived threads have a named place under Chats and list plainly, without a stray Activity heading", async () => {
	await using stack = new AsyncDisposableStack();
	const { home } = await executive(stack, { script: () => "Noted." });
	const front = await installFront(home);
	const archived = "thr_01J9MANT000000000000000053";
	await home.call("thread.create", {
		threadId: archived,
		title: "Old vendor notes",
		inferenceProfileId: profileId,
	});
	await home.call("thread.archive", { threadId: archived });
	const { page } = await chromeRoom(stack, home, front);

	await page
		.getByRole("navigation", { name: "Primary navigation" })
		.getByRole("button", { name: "Chats", exact: true })
		.click();
	const main = page.getByRole("main");
	await main.getByRole("button", { name: "Archived threads", exact: true }).click();
	await main.getByRole("heading", { name: "Archived threads", level: 1 }).waitFor();
	await main
		.getByRole("list", { name: "Archived threads" })
		.getByRole("button", { name: /^Old vendor notes,/u })
		.waitFor();
	expect(await main.getByText("Activity", { exact: true }).count()).toBe(0);
	expect(new URL(page.url()).pathname).toBe("/archive");
}, 120000);
