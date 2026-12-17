import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { until } from "../executive/driver/host.ts";
import { openRoom, startDaemon } from "./room.ts";

const LEDGER_SERVER = resolve(import.meta.dir, "../broker/fixtures/ledger-mcp-server.ts");

test(
	"Tools settings test and add an MCP server, restart it, turn it off and undo the change",
	async () => {
		await using stack = new AsyncDisposableStack();
		const daemon = await startDaemon(stack);
		const ledger = join(daemon.home, "ledger-state");
		await mkdir(ledger);
		const room = await openRoom(stack, daemon);
		await room.settings("Tools");
		const tools = room.page.locator('[data-slot="capabilities"]');
		await tools.getByText("No tool servers installed.").waitFor();

		const add = tools.getByRole("form", { name: "Test and add server" });
		await add.getByRole("textbox", { name: "Server name" }).fill("ledger");
		await add
			.getByRole("textbox", { name: "Command", exact: true })
			.fill(join(daemon.home, "missing-binary"));
		await add.getByRole("button", { name: "Test and add server" }).click();
		await room.page
			.getByRole("alert")
			.filter({ hasText: "ledger did not answer (connect)" })
			.waitFor();
		expect((await daemon.call("capability.list", { type: "mcp_server" })).items).toEqual([]);

		await add.getByRole("textbox", { name: "Command", exact: true }).fill(process.execPath);
		await add
			.getByRole("textbox", { name: "Arguments, one per line" })
			.fill(`${LEDGER_SERVER}\n${ledger}`);
		await add.getByRole("button", { name: "Test and add server" }).click();
		await room.page.getByRole("status").filter({ hasText: "ledger added with 1 tools." }).waitFor();
		const [saved] = (await daemon.call("capability.list", { type: "mcp_server" })).items;
		expect(saved).toMatchObject({
			name: "ledger",
			scope: "owner",
			enabled: true,
			server: {
				state: "ready",
				toolCount: 1,
				entry: {
					transport: { type: "stdio", command: process.execPath, args: [LEDGER_SERVER, ledger] },
				},
			},
		});
		await tools.locator('[data-server-state="ledger"]').filter({ hasText: "ready" }).waitFor();

		await room.page.getByRole("button", { name: "Test tool servers" }).click();
		await room.page
			.locator('[data-probe-result="ToolServerProbe"]')
			.filter({ hasText: "ledger answered with 1 tools" })
			.waitFor();

		await tools.getByRole("button", { name: "Restart ledger" }).click();
		await room.page.getByRole("status").filter({ hasText: "ledger restarted: ready." }).waitFor();

		await tools.getByRole("button", { name: "Disable ledger" }).click();
		await room.page.getByRole("status").filter({ hasText: "ledger disabled." }).waitFor();
		await tools.locator('[data-server-state="ledger"]').filter({ hasText: "disabled" }).waitFor();
		expect((await daemon.call("capability.list", { type: "mcp_server" })).items[0].enabled).toBe(
			false,
		);

		await tools.getByRole("button", { name: "Undo disable of ledger" }).click();
		await room.page.getByRole("status").filter({ hasText: "Change undone." }).waitFor();
		await until(
			async () =>
				(await daemon.call("capability.list", { type: "mcp_server" })).items[0]?.enabled === true,
		);
		await tools.locator('[data-server-state="ledger"]').filter({ hasText: "ready" }).waitFor();
		const [latest] = (await daemon.call("capability.history", { limit: 1 })).changes;
		expect(latest).toMatchObject({ name: "ledger", action: "undo" });

		let sawDialog = false;
		room.page.on("dialog", (dialog) => {
			sawDialog = true;
			void dialog.dismiss();
		});
		await tools.getByRole("button", { name: "Remove ledger" }).click();
		await tools.getByRole("button", { name: "Cancel" }).click();
		expect((await daemon.call("capability.list", { type: "mcp_server" })).items).toHaveLength(1);
		await tools.getByRole("button", { name: "Remove ledger" }).click();
		await tools.getByRole("button", { name: "Confirm remove ledger" }).click();
		await room.page.getByRole("status").filter({ hasText: "ledger removed." }).waitFor();
		expect(sawDialog).toBe(false);
		expect((await daemon.call("capability.list", { type: "mcp_server" })).items).toEqual([]);
	},
	{ timeout: 180000 },
);

test(
	"Tools settings install a skill from a folder, disable it and restore it from the history",
	async () => {
		await using stack = new AsyncDisposableStack();
		const daemon = await startDaemon(stack);
		const dir = join(daemon.home, "release-notes");
		await mkdir(dir);
		await writeFile(
			join(dir, "SKILL.md"),
			"---\nname: release-notes\ndescription: Drafts release notes from merged changes.\n---\n# Release notes\n\nLead with what users notice.\n",
		);
		const room = await openRoom(stack, daemon);
		await room.settings("Tools");
		const tools = room.page.locator('[data-slot="capabilities"]');
		const install = tools.getByRole("form", { name: "Install skill" });

		await install.getByRole("button", { name: "Install skill" }).click();
		await room.page
			.getByRole("alert")
			.filter({ hasText: "Give the folder, archive or repository" })
			.waitFor();

		await install.getByRole("textbox", { name: "Skill folder, archive or repository" }).fill(dir);
		await install.getByRole("button", { name: "Install skill" }).click();
		await room.page
			.getByRole("status")
			.filter({ hasText: "Skill release-notes installed." })
			.waitFor();
		await tools
			.locator('[data-skill-state="release-notes"]')
			.filter({ hasText: "enabled" })
			.waitFor();
		await tools.getByRole("cell", { name: dir, exact: true }).waitFor();
		const skill = async () =>
			(await daemon.call("capability.list", { type: "skill" })).items.find(
				(i: { name: string }) => i.name === "release-notes",
			);
		expect(await skill()).toMatchObject({ scope: "owner", enabled: true, skill: { source: dir } });
		expect(await tools.getByRole("button", { name: "Disable hudson-guide" }).count()).toBe(0);

		await tools.getByRole("button", { name: "Disable release-notes" }).click();
		await room.page.getByRole("status").filter({ hasText: "release-notes disabled." }).waitFor();
		expect(await skill()).toMatchObject({
			enabled: false,
			unavailableReason: "Disabled by the owner.",
		});

		await tools.getByRole("button", { name: "Undo disable of release-notes" }).click();
		await room.page.getByRole("status").filter({ hasText: "Change undone." }).waitFor();
		expect(await skill()).toMatchObject({ enabled: true, availableHere: true });
		await tools
			.locator('[data-skill-state="release-notes"]')
			.filter({ hasText: "enabled" })
			.waitFor();
	},
	{ timeout: 180000 },
);
