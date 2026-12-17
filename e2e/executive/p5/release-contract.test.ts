import { expect, test } from "bun:test";
import { planRelease, releaseJourneys } from "./release-cases.ts";

test("Release preflight refuses an omitted Ops restart contract before selecting executable cases", () => {
	const j28 = releaseJourneys.J28;
	if (!j28) throw new Error("Missing J28 release contract");
	const missingOps = {
		...releaseJourneys,
		J28: j28.filter(([name]) => name !== "P0-budget-ops"),
	};
	expect(() => planRelease(missingOps)).toThrow("Missing release contract for P0-budget-ops");
	expect(planRelease().filter((c) => c.name === "P0-budget-ops")).toMatchObject([
		{ id: "J28", receipt: "ops-checkpoint" },
	]);
});
