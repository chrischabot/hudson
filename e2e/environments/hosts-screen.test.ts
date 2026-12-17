import { expect, test } from "bun:test";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { installFront, startMissionProject } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { installDoubles } from "./doubles.ts";

test(
	"From the Hosts screen the owner adds a second computer over SSH, opens its detail and reads its logs",
	async () => {
		await using clean = new AsyncDisposableStack();
		const doubles = await installDoubles(clean);
		const { endpoint } = startResponses(() => "Ready.");
		clean.defer(() => endpoint.stop(true));
		const project = await startMissionProject(clean, endpoint.url.origin, 2);
		const [laptop, server] = project.hosts;
		if (!laptop || !server) throw new Error("Expected two hosts");
		await doubles.sshHost("build-box", server.home);
		const thread = await installFront(laptop);
		const { page } = await chromeRoom(clean, laptop, thread);

		await page.getByRole("button", { name: "Hosts", exact: true }).click();
		const fleet = page.locator('[data-slot="host-fleet"]');
		await fleet.getByRole("cell", { name: "This computer", exact: true }).first().waitFor();
		expect(await fleet.getByRole("cell", { name: "local", exact: true }).count()).toBe(0);

		await fleet.getByRole("button", { name: "Add over SSH" }).click();
		await page
			.getByRole("alert")
			.filter({ hasText: "Give the SSH alias of the computer." })
			.waitFor();
		await fleet.getByRole("textbox", { name: "SSH alias" }).fill("build-box");
		await fleet.getByRole("button", { name: "Add over SSH" }).click();
		await page
			.getByRole("status")
			.filter({ hasText: "build-box added." })
			.waitFor({ timeout: 60000 });
		await fleet.getByRole("cell", { name: "build-box", exact: true }).waitFor();
		expect((await laptop.call("host.list")).hosts).toEqual([
			expect.objectContaining({ name: "local", hostId: laptop.hostId }),
			expect.objectContaining({ name: "build-box", mode: "ssh", hostId: server.hostId }),
		]);

		await fleet.getByRole("button", { name: "Open build-box" }).click();
		const detail = page.locator('[data-slot="host-detail"]');
		await detail.getByRole("heading", { name: "build-box" }).waitFor();
		await detail.getByText("SSH · Ready", { exact: true }).waitFor();
		expect(await detail.textContent()).not.toContain(server.hostId);
		await detail.getByRole("cell", { name: "Hudson version", exact: true }).waitFor();
		await detail.getByRole("cell", { name: "Memory", exact: true }).waitFor();
		expect(await detail.textContent()).not.toMatch(/principalId|memoryBytes|hostClass/);
		const facts = (await laptop.call("host.detail", { host: "build-box" })).facts as Record<
			string,
			unknown
		>;
		await detail
			.getByRole("cell", { name: String(facts.version), exact: true })
			.first()
			.waitFor();
		const logs = detail.locator('[data-slot="host-logs"]');
		await logs.waitFor();
		expect(((await logs.textContent()) ?? "").length).toBeGreaterThan(0);
		const own = (await laptop.call("host.logs", { limit: 200 })).lines as unknown[];
		expect(own.length).toBeGreaterThan(0);
		expect(await page.evaluate(() => location.pathname)).toBe("/hosts/build-box");

		await page.getByRole("button", { name: "Hosts", exact: true }).click();
		await fleet.getByRole("button", { name: "Open This computer" }).click();
		await detail.getByRole("heading", { name: "This computer" }).waitFor();
		await detail.getByRole("cell", { name: "System", exact: true }).waitFor();
		expect(await detail.textContent()).not.toContain(laptop.hostId);

		await page.getByRole("button", { name: "Hosts", exact: true }).click();

		await fleet.getByRole("textbox", { name: "Container name" }).fill("bad name!");
		await fleet
			.getByRole("textbox", { name: "Container image", exact: true })
			.fill("ubuntu:latest");
		await fleet.getByRole("button", { name: "Add container" }).click();
		await page.getByRole("alert").waitFor();
		expect((await laptop.call("host.list")).hosts).toHaveLength(2);

		const check = fleet.getByRole("form", { name: "Check sandbox" });
		await check.getByRole("combobox", { name: "Sandbox provider" }).selectOption("docker");
		await check.getByRole("button", { name: "Check sandbox" }).click();
		await fleet
			.locator('[data-slot="sandbox-preflight"]')
			.filter({ hasText: "Docker on this computer: ready, no running cost." })
			.waitFor();
		const add = fleet.getByRole("form", { name: "Add sandbox" });
		expect(
			await add
				.getByRole("combobox", { name: "Sandbox provider" })
				.locator("option")
				.allTextContents(),
		).toEqual(["Docker on this computer", "Fly Machines"]);
	},
	{ timeout: 180000 },
);
