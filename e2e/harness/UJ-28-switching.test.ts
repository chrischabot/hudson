import { expect, test } from "bun:test";
import { crossHarnessTurns, startHarnessHost, until } from "./driver.ts";
import { expectCrossHarness } from "./expect-cross.ts";

test("UJ-28 one thread moves through all three vendors from the CLI", async () => {
	const host = await startHarnessHost();
	try {
		const result = await crossHarnessTurns(host, "claude", "antigravity");
		expectCrossHarness(result, "claude", "antigravity");
		const switched = await host.cli("harness", "switch", result.thread, "codex", "--json");
		expect(JSON.parse(switched.stdout).appliesAt).toBe("next_load");
		await host.call("thread.submit", { thread: result.thread, text: "Finish with Codex." });
		await host.answered(result.thread, "codex answered.");
		const codexPrompt = (await host.vendor()).findLast(
			(e) => e.harness === "codex" && e.event === "prompt",
		);
		expect(codexPrompt?.text).toContain("Finish with Codex.");
		const injected = (await host.vendor()).findLast(
			(e) => e.harness === "codex" && e.event === "inject",
		);
		expect(injected?.text).toContain("antigravity answered");
		const providers = await until(async () => {
			const seen = [
				...new Set((await host.usage(result.thread)).map((row) => row.provider)),
			].sort();
			return seen.length === 3 ? seen : undefined;
		});
		expect(providers).toEqual(["anthropic", "google", "openai"]);
	} finally {
		await host.stop();
	}
}, 180000);
