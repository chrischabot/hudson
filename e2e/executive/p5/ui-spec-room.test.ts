import { expect, test } from "bun:test";
import {
	invalidUiSpec,
	uiSpecCorpus,
	uiSpecCorpusTypes,
} from "../../../packages/elements/test/ui-spec-corpus.ts";
import { executive } from "../driver/executive.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { installFront, projectId } from "../driver/mission.ts";

test("The PM renders every catalog component in the room, hears back from its actions and gets a tool error for an invalid spec", async () => {
	await using clean = new AsyncDisposableStack();
	const receipt: Record<string, string> = {};
	const calls: [string, string, Record<string, unknown>][] = [
		[
			"plan",
			"ui_render",
			{ title: "Moving plan", summary: "Every quote so far", spec: JSON.stringify(uiSpecCorpus) },
		],
		[
			"broken",
			"ui_render",
			{ title: "Broken view", summary: "Unsupported", spec: JSON.stringify(invalidUiSpec) },
		],
	];
	const { home, model } = await executive(clean, {
		scope: projectId,
		script: (body) => {
			const input = JSON.stringify(body.input);
			if (input.includes("Book Harbor Freight Lines")) return "Booking Harbor Freight Lines.";
			if (!input.includes("Show the moving plan")) return "NO_REPLY";
			for (const r of body.input as { output?: string; call_id?: string }[])
				if (r.call_id && r.output) receipt[r.call_id] = r.output;
			const call = calls.find(([id]) => !receipt[id]);
			return call ? [{ id: call[0], name: call[1], args: call[2] }] : "Here is the moving plan.";
		},
	});
	const thread = await installFront(home);
	await home.call("thread.submit", { thread, text: "Show the moving plan" });
	await until(async () => (Object.keys(receipt).length === calls.length ? true : undefined));
	expect(receipt.plan).toContain("Presented in the owner room.");
	expect(receipt.broken).toMatch(/Marquee/);
	expect(receipt.broken).not.toContain("Presented in the owner room.");

	const room = await chromeRoom(clean, home, thread);
	const view = room.page.locator('[data-slot="ui-spec-root"]');
	await view.first().waitFor({ timeout: 10000 });
	expect(await view.count()).toBe(1);
	expect(await room.page.locator('[data-slot="room-ui-card"][data-call-id="plan"]').count()).toBe(
		1,
	);
	const toggle = view.getByRole("switch", { name: "Show details" });
	expect(await toggle.getAttribute("aria-checked")).toBe("false");
	expect(await view.getByRole("radio", { name: "Weekly" }).getAttribute("aria-checked")).toBe(
		"true",
	);
	await toggle.click();
	const shown = view.getByText("Lease ends 30 June");
	await shown.waitFor({ timeout: 5000 });
	expect(await toggle.getAttribute("aria-checked")).toBe("true");
	for (const type of uiSpecCorpusTypes)
		await view
			.locator(`[data-slot="ui-spec-element"][data-ui-type="${type}"]`)
			.first()
			.waitFor({ state: "attached", timeout: 5000 });
	await view.getByRole("button", { name: "Pick Harbor Freight Lines" }).click();
	await view.getByText("Picked: Harbor Freight Lines", { exact: true }).waitFor({ timeout: 5000 });
	await until(async () => model.requests.find((r) => r.includes("Book Harbor Freight Lines")));
	await room.page.getByText("Booking Harbor Freight Lines.").first().waitFor({ timeout: 10000 });
	expect(await shown.isVisible()).toBe(true);
	await view.getByText("Picked: Harbor Freight Lines", { exact: true }).waitFor({ timeout: 5000 });
	await toggle.click();
	await shown.waitFor({ state: "detached", timeout: 5000 });
	expect(await toggle.getAttribute("aria-checked")).toBe("false");
}, 60000);
