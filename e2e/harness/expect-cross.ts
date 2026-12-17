import { expect } from "bun:test";
import { alive, type crossHarnessTurns } from "./driver.ts";

export const expectCrossHarness = (
	result: Awaited<ReturnType<typeof crossHarnessTurns>>,
	from: string,
	to: string,
) => {
	expect(alive(result.vendorPid)).toBe(false);
	expect(result.resumedSession).toBe(result.session);
	expect(result.afterCrash?.session).toBe(result.session);
	if (to !== "native") {
		expect(result.handoff).toBeDefined();
		if (to === "antigravity") expect(result.carried).not.toContain(`${from} answered`);
		else expect(result.carried).toContain(`${from} answered`);
	}
	expect(result.usage.every((row) => row.state === "completed")).toBe(true);
	expect(result.usage.length).toBeGreaterThanOrEqual(to === "native" ? 2 : 3);
};
