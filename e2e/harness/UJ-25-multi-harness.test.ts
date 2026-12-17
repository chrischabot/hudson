import { expect, test } from "bun:test";
import { crossHarnessTurns, startHarnessHost } from "./driver.ts";
import { expectCrossHarness } from "./expect-cross.ts";

test("UJ-25 every external driver runs held bridge tools, survives a runner kill and hands off", async () => {
	const host = await startHarnessHost();
	try {
		const listed = await host.cli("harness", "list", "--json");
		const harnesses = JSON.parse(listed.stdout).harnesses as {
			harness: string;
			status: string;
			version: string | null;
			auth: { status: string };
		}[];
		expect(harnesses.map((h) => [h.harness, h.status])).toEqual([
			["native", "ready"],
			["codex", "ready"],
			["claude", "ready"],
			["antigravity", "ready"],
		]);
		expect(harnesses.find((h) => h.harness === "antigravity")?.version).toBe("1.6.0");
		const probe = JSON.parse((await host.cli("harness", "probe", "claude", "--json")).stdout);
		expect(probe.availability.auth).toMatchObject({
			status: "authenticated",
			accountLabel: "owner@fixture.test",
		});

		for (const [from, to] of [
			["codex", "claude"],
			["claude", "codex"],
			["antigravity", "claude"],
		] as const) {
			const result = await crossHarnessTurns(host, from, to);
			expectCrossHarness(result, from, to);
		}
	} finally {
		await host.stop();
	}
}, 240000);
