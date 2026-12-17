import { expect, test } from "bun:test";
import { join } from "node:path";
import type { AgentAccount } from "@hudson/protocol/ssp/agents";
import { until } from "../executive/driver/host.ts";
import { openRoom, startDaemon } from "./room.ts";

test(
	"Advanced settings refuse a bad value in plain words, save the computer name and run limit, and keep them after a reload",
	async () => {
		await using stack = new AsyncDisposableStack();
		const daemon = await startDaemon(stack);
		const before = await daemon.call("host.settings.get");
		const room = await openRoom(stack, daemon);
		await room.settings("Advanced");
		const screen = room.page.locator('[data-slot="host-screen"]');
		expect(await screen.textContent()).not.toMatch(/revision/iu);
		const slots = screen.getByRole("textbox", {
			name: "Threads that can run at once (blank for no limit)",
		});
		const save = screen.getByRole("button", { name: "Save advanced settings" });
		await slots.fill("2.5");
		await save.click();
		await screen
			.getByRole("alert")
			.filter({
				hasText: "Threads that can run at once must be a whole number above zero, or blank.",
			})
			.waitFor();
		const origin = screen.getByRole("textbox", {
			name: "Telemetry server (nothing is sent until this is set)",
		});
		await slots.fill("2");
		await origin.fill("not a web address");
		await save.click();
		await screen
			.getByRole("alert")
			.filter({ hasText: "Give the telemetry server as a web address" })
			.waitFor();
		expect((await daemon.call("host.settings.get")).settingsRevision).toBe(before.settingsRevision);
		await origin.fill("");
		await screen.getByRole("textbox", { name: "Computer name" }).fill("Scene host");
		await save.click();
		await screen.getByRole("status").filter({ hasText: "Saved on the host." }).waitFor();
		const after = await daemon.call("host.settings.get");
		expect(after.settings).toMatchObject({ name: "Scene host", "runSlots.limit": 2 });

		await room.page.reload({ waitUntil: "domcontentloaded" });
		await room.page.locator('[data-hydrated="true"]').waitFor();
		await room.settings("Advanced");
		expect(await screen.getByRole("textbox", { name: "Computer name" }).inputValue()).toBe(
			"Scene host",
		);
		expect(await slots.inputValue()).toBe("2");
		await screen.getByRole("textbox", { name: "Computer name" }).fill(" ");
		await save.click();
		await screen.getByRole("alert").filter({ hasText: "Give this computer a name." }).waitFor();
		await screen.getByRole("button", { name: "Show version" }).click();
		const facts = await daemon.call("host.facts");
		await screen
			.locator('[data-probe-result="ReadFacts"]')
			.filter({ hasText: `Hudson ${facts.version} on Scene host` })
			.waitFor();
	},
	{ timeout: 180000 },
);

test(
	"Account settings show the owner's name and time zone from the account Home and change both",
	async () => {
		await using stack = new AsyncDisposableStack();
		const daemon = await startDaemon(stack);
		const room = await openRoom(stack, daemon);
		await room.settings("Account");
		const screen = room.page.locator('[data-slot="host-screen"]');
		expect(await screen.getByRole("textbox", { name: "Your name" }).inputValue()).toBe("Ada");
		expect(await screen.getByRole("combobox", { name: "Time zone" }).inputValue()).toBe(
			"Europe/Amsterdam",
		);
		expect(await screen.textContent()).not.toMatch(/acct_/u);
		await screen.getByRole("textbox", { name: "Your name" }).fill(" ");
		await screen.getByRole("button", { name: "Save account" }).click();
		await screen.getByRole("alert").filter({ hasText: "Give your name." }).waitFor();
		await screen.getByRole("combobox", { name: "Time zone" }).fill("Mars/Olympus");
		await screen.getByRole("textbox", { name: "Your name" }).fill("Ada");
		await screen.getByRole("button", { name: "Save account" }).click();
		await screen
			.getByRole("alert")
			.filter({ hasText: "Unknown time zone Mars/Olympus." })
			.waitFor();
		await screen.getByRole("textbox", { name: "Your name" }).fill("Grace");
		await screen.getByRole("combobox", { name: "Time zone" }).fill("Asia/Tokyo");
		await screen.getByRole("button", { name: "Save account" }).click();
		await screen.getByRole("status").filter({ hasText: "Account updated." }).waitFor();
		const [row] = (await daemon.call("account.read", { view: "overview" })).rows;
		expect(row).toMatchObject({ ownerName: "Grace", timezone: "Asia/Tokyo" });
		await screen.getByRole("combobox", { name: "Time zone" }).fill("Europe/Amsterdam");
		await screen.getByRole("button", { name: "Save account" }).click();
		await screen.getByRole("status").filter({ hasText: "Account updated." }).waitFor();
		expect((await daemon.call("account.read", { view: "overview" })).rows[0]).toMatchObject({
			timezone: "Europe/Amsterdam",
		});
	},
	{ timeout: 180000 },
);

test(
	"Deleting the account from settings erases it on the host and returns the signed receipt",
	async () => {
		await using stack = new AsyncDisposableStack();
		const daemon = await startDaemon(stack);
		const [{ chiefThreadId }] = (await daemon.call("account.read", { view: "overview" })).rows;
		const room = await openRoom(stack, daemon);
		await room.settings("Account");
		const danger = room.page.locator('[data-slot="settings-danger-zone"]');
		const confirm = danger.getByRole("textbox", { name: 'Type "erase" to confirm' });
		await confirm.fill("delete");
		await danger.getByRole("button", { name: "Erase account" }).click();
		await room.page
			.getByRole("alert")
			.filter({ hasText: 'Type "erase" to confirm erasing the account.' })
			.waitFor();
		expect((await daemon.call("account.read", { view: "overview" })).rows).toHaveLength(1);
		await confirm.fill("Erase");
		await danger.getByRole("button", { name: "Erase account" }).click();
		const done = room.page.getByRole("status").filter({ hasText: "Account erased." });
		await done.waitFor();
		expect(await done.textContent()).toMatch(/Account erased\. [1-9]\d* threads removed\./u);
		const { threads } = await daemon.call("thread.list", { limit: 200 });
		const listed = threads.map((t: { threadId: string }) => t.threadId);
		expect(listed).not.toContain(chiefThreadId);
		expect(listed).toContain(daemon.threadId);
	},
	{ timeout: 180000 },
);

test(
	"Storage shows disk use by area and thread title and imports an uploaded thread archive",
	async () => {
		await using stack = new AsyncDisposableStack();
		const daemon = await startDaemon(stack);
		const archive = join(daemon.home, "scene.hudson-archive");
		expect(daemon.cli("thread", "send", daemon.threadId, "Keep this thread").exitCode).toBe(0);
		await until(async () =>
			daemon.cli("thread", "export", daemon.threadId, "--out", archive).exitCode === 0
				? true
				: undefined,
		);
		const room = await openRoom(stack, daemon);
		await room.settings("Storage");
		const screen = room.page.locator('[data-slot="host-screen"]');
		await screen.getByRole("table", { name: "Space by area" }).waitFor();
		for (const area of ["Threads", "Files and attachments", "Trash", "Logs", "Databases"])
			await screen.getByRole("cell", { name: area, exact: true }).waitFor();
		await screen
			.getByRole("table", { name: "Largest threads" })
			.getByRole("cell", { name: "Settings scene", exact: true })
			.waitFor();
		expect(await screen.textContent()).not.toMatch(/thr_/u);
		await screen.getByLabel("Archive file").setInputFiles(archive);
		await screen.getByRole("textbox", { name: "Title (optional)" }).fill("Imported scene");
		await screen.getByRole("button", { name: "Import archive" }).click();
		await screen
			.getByRole("status")
			.filter({ hasText: "Imported “Imported scene” as a new thread." })
			.waitFor({ timeout: 60000 });
		const { threads } = await daemon.call("thread.list", { limit: 200 });
		expect(threads.filter((t: { title?: string }) => t.title === "Imported scene").length).toBe(1);
		await screen.getByLabel("Archive file").setInputFiles({
			name: "notes.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("not an archive"),
		});
		await screen.getByRole("button", { name: "Import archive" }).click();
		await screen
			.getByRole("alert")
			.filter({ hasText: "That file is not a thread archive." })
			.waitFor();
	},
	{ timeout: 180000 },
);

test(
	"Models, channels, browser, payments, projects, usage and quiet hours each load from the host in plain words",
	async () => {
		await using stack = new AsyncDisposableStack();
		const daemon = await startDaemon(stack);
		const room = await openRoom(stack, daemon);
		const screen = room.page.locator('[data-slot="host-screen"]');
		const plain = async () =>
			expect(await screen.textContent()).not.toMatch(
				/\b(?:host_|thr_|acct_|proj_)[0-9a-z]|auth_required|unauthenticated|web_stripe|inference|[Rr]evision \d/u,
			);

		await room.settings("Models");
		await screen.getByRole("heading", { name: "Coding agents" }).waitFor();
		const { accounts } = await daemon.call("agents.list");
		const installed = accounts.filter(
			(entry: AgentAccount) => entry.connection.state !== "missing",
		);
		if (installed.length === 0)
			await screen
				.getByText("Install Codex, Claude Code or Antigravity and it shows up here.")
				.waitFor();
		else
			expect(
				await screen.getByRole("group", { name: "Your accounts" }).locator("details").count(),
			).toBe(installed.length);
		await screen.getByRole("button", { name: "Sign in with OpenAI" }).waitFor();
		await plain();

		await room.settings("Channels");
		await screen.getByText("No channels connected").waitFor();
		const connect = screen.getByRole("form", { name: "Connect" });
		await connect.getByRole("button", { name: "Connect" }).click();
		await screen.getByRole("alert").filter({ hasText: "Give the channel a name" }).waitFor();
		await connect.getByRole("textbox", { name: "Channel name" }).fill("My phone");
		await connect.getByRole("button", { name: "Connect" }).click();
		await screen
			.getByRole("alert")
			.filter({ hasText: "Paste the bot token from Telegram." })
			.waitFor();
		expect(await connect.getByRole("textbox", { name: "App-level token" }).isVisible()).toBe(false);
		await connect.getByRole("combobox", { name: "App" }).selectOption("slack");
		await connect.getByRole("textbox", { name: "App-level token" }).waitFor();
		await connect.getByRole("combobox", { name: "App" }).selectOption("imessage");
		expect(await connect.getByRole("textbox", { name: "Bot token" }).isVisible()).toBe(false);
		expect((await daemon.call("channel.bindings.list")).bindings).toEqual([]);

		const browsers = await daemon.call("browser.hosts.list", { hostId: daemon.hostId });
		await room.settings("Browser");
		await screen
			.getByRole("table", { name: "Computers with Chrome" })
			.or(screen.getByText("No computers with Chrome yet."))
			.waitFor();
		expect(
			await screen.getByRole("table", { name: "Computers with Chrome" }).getByRole("row").count(),
		).toBe(browsers.hosts.length ? browsers.hosts.length + 1 : 0);
		await plain();

		await room.settings("Payments");
		const order = screen.getByRole("list", { name: "Payment order" });
		expect(await order.getByRole("listitem").allTextContents()).toEqual([
			expect.stringContaining("1. Virtual card"),
			expect.stringContaining("2. Saved browser card"),
			expect.stringContaining("3. 1Password card"),
			expect.stringContaining("4. Vault card"),
		]);
		expect(await screen.getByRole("button", { name: "Use the default order" }).count()).toBe(0);
		await order.getByRole("button", { name: "Move Vault card up" }).click();
		await screen.getByRole("status").filter({ hasText: "Payment order saved." }).waitFor();
		await order.getByRole("button", { name: "Move Vault card up" }).click();
		await order.getByText("2. Vault card").waitFor();
		expect((await daemon.call("payments.status", { hostId: daemon.hostId })).railOrder).toEqual([
			"web_stripe_link_vcard",
			"vault_card",
			"owner_chrome_saved",
			"1password_card",
		]);
		await plain();
		await screen.getByRole("button", { name: "Use the default order" }).click();
		await screen
			.getByRole("status")
			.filter({ hasText: "Default payment order restored." })
			.waitFor();
		expect((await daemon.call("payments.status", { hostId: daemon.hostId })).customOrder).toBe(
			false,
		);

		await room.settings("Projects");
		await screen.getByText("No projects yet").waitFor();
		await screen.getByText("Start one with New project under Projects in the sidebar.").waitFor();

		await room.settings("Usage");
		await screen.getByText("No model use in the last 30 days.").waitFor();
		await plain();

		await room.settings("Notifications");
		const from = screen.getByLabel("Quiet from");
		expect(await from.getAttribute("type")).toBe("time");
		await from.fill("22:00");
		await screen.getByRole("button", { name: "Save quiet hours" }).click();
		await screen
			.getByRole("alert")
			.filter({ hasText: "Give both a start and end time for quiet hours" })
			.waitFor();
		await screen.getByLabel("Quiet until").fill("07:00");
		await screen.getByRole("button", { name: "Save quiet hours" }).click();
		await screen.getByRole("status").filter({ hasText: "Quiet from 22:00 until 07:00." }).waitFor();
		const savedPrefs = await daemon.call("channel.notify.preferences.get");
		expect(savedPrefs.quietHours).toEqual({ start: "22:00", end: "07:00" });
		expect(savedPrefs.revision).toBeGreaterThan(0);
		await plain();
	},
	{ timeout: 180000 },
);

test(
	"Preauthorisations add and remove a standing approval on the host",
	async () => {
		await using stack = new AsyncDisposableStack();
		const daemon = await startDaemon(stack);
		const room = await openRoom(stack, daemon);
		await room.settings("Preauthorisations");
		const screen = room.page.locator('[data-slot="host-screen"]');
		await screen.getByText("No hire notices").waitFor();
		expect(await screen.textContent()).not.toMatch(/[Rr]evision \d/u);
		const recipients = screen.getByRole("textbox", {
			name: "Only to these people (optional, comma separated)",
		});
		expect(await recipients.isVisible()).toBe(false);
		await screen.getByRole("combobox", { name: "Covers" }).selectOption("send");
		await recipients.waitFor();
		await screen.getByRole("combobox", { name: "Covers" }).selectOption("spend");
		await screen.getByRole("button", { name: "Add approval" }).click();
		await screen
			.getByRole("alert")
			.filter({ hasText: "Describe what the approval allows." })
			.waitFor();
		await screen
			.getByRole("textbox", { name: "What Hudson may do" })
			.fill("Book train tickets up to €80");
		await screen
			.getByRole("textbox", { name: "Only at these shops (optional, comma separated)" })
			.fill("ns.nl");
		const most = screen.getByRole("textbox", { name: "Most per purchase (optional)" });
		await most.fill("eighty");
		await screen.getByRole("button", { name: "Add approval" }).click();
		await screen
			.getByRole("alert")
			.filter({ hasText: "Give the most per purchase as an amount, such as 80 or 12.50." })
			.waitFor();
		await most.fill("80");
		await screen.getByRole("textbox", { name: "Currency" }).fill("€");
		await screen.getByRole("button", { name: "Add approval" }).click();
		await screen
			.getByRole("alert")
			.filter({ hasText: "Give the currency as a three-letter code" })
			.waitFor();
		await screen.getByRole("textbox", { name: "Currency" }).fill("eur");
		await screen.getByRole("button", { name: "Add approval" }).click();
		await screen.getByRole("status").filter({ hasText: "Approval added." }).waitFor();
		const { preauths } = await daemon.call("preauth.list");
		expect(preauths).toEqual([
			expect.objectContaining({
				kind: "spend",
				statement: "Book train tickets up to €80",
				merchants: ["ns.nl"],
				perAction: { minor: 8000, currency: "EUR" },
				source: { kind: "settings" },
			}),
		]);
		await screen.getByRole("cell", { name: "Book train tickets up to €80", exact: true }).waitFor();
		await screen.getByRole("cell", { name: "Settings", exact: true }).waitFor();
		await screen.getByRole("button", { name: "Remove Book train tickets up to €80" }).click();
		await screen.getByRole("status").filter({ hasText: "Approval removed." }).waitFor();
		expect((await daemon.call("preauth.list")).preauths).toEqual([]);
	},
	{ timeout: 180000 },
);

test(
	"A tool secret needs a name, and once saved it appears in the list straight away with its value never shown",
	async () => {
		await using stack = new AsyncDisposableStack();
		const daemon = await startDaemon(stack);
		const room = await openRoom(stack, daemon);
		const page = room.page;
		await room.settings("Tools");
		const tools = page.locator('[data-slot="tools-settings"]');
		const name = tools.getByRole("textbox", { name: "Secret name" });
		const value = tools.getByRole("textbox", { name: "Secret value" });
		await name.fill("");
		await value.fill("s3cret-value-123");
		await tools.getByRole("button", { name: "Save secret" }).click();
		await tools.getByText("Give the secret a name, such as GITHUB_TOKEN.").waitFor();
		expect((await daemon.call("secrets.list")).items).toEqual([]);
		expect(await value.inputValue()).toBe("s3cret-value-123");

		await name.fill("DEPLOY_TOKEN");
		await tools.getByRole("button", { name: "Save secret" }).click();
		await tools
			.getByRole("table", { name: "Secrets Hudson can use" })
			.getByRole("cell", { name: "DEPLOY_TOKEN", exact: true })
			.waitFor();
		expect(await value.inputValue()).toBe("");
		expect(await page.content()).not.toContain("s3cret-value-123");
		expect((await daemon.call("secrets.list")).items).toEqual([
			expect.objectContaining({ title: "DEPLOY_TOKEN" }),
		]);
	},
	{ timeout: 180000 },
);
