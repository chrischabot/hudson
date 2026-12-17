import { expect, test } from "bun:test";
import { crossHarnessTurns, startHarnessHost } from "./driver.ts";
import { expectCrossHarness } from "./expect-cross.ts";

test("UJ-27 a denied bridge call, a SIGKILLed runner and a resumed native session", async () => {
	const host = await startHarnessHost();
	try {
		const result = await crossHarnessTurns(host, "codex", "native", { deny: true });
		expectCrossHarness(result, "codex", "native");
		const tools = (await host.vendor()).filter((e) => e.event === "tool");
		expect(tools).toHaveLength(1);
		expect(tools[0]).toMatchObject({ harness: "codex", ok: false });
		const resumes = (await host.vendor()).filter((e) => e.event === "thread/resume");
		expect(resumes.map((e) => e.session)).toContain(result.session);
		expect(await host.entries(result.thread)).toContain("Hudson native answered.");
	} finally {
		await host.stop();
	}
}, 180000);
