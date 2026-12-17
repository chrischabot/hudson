import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InboxItem, InboxProposal } from "@hudson/protocol/ssp/inbox";
import { until } from "../executive/driver/host.ts";
import { PROJECTS } from "./morning.ts";
import { prepareStudy } from "./study-morning.ts";

const study = (...args: readonly string[]) => {
	const run = Bun.spawnSync([process.execPath, "scripts/mission-study.ts", ...args]);
	return { code: run.exitCode, out: run.stdout.toString(), problem: run.stderr.toString() };
};

test.each(["a", "b"] as const)(
	"study morning %s holds one urgent question, one small one, one release checked on another version and one page to comment on",
	async (morning) => {
		await using clean = new AsyncDisposableStack();
		const { host, plan } = await prepareStudy(clean, morning);
		const items = await until(async () => {
			const { items: found } = (await host.call("inbox.list", {})) as unknown as {
				readonly items: readonly InboxItem[];
			};
			return found.length === 4 ? found : undefined;
		}, 60_000);
		expect(items.map(({ subject }) => subject).toSorted()).toEqual(
			[plan.page, plan.ship[0], plan.small[0], plan.urgent[0]].toSorted(),
		);
		const { proposal } = (await host.call("inbox.get", {
			itemId: `decision:${PROJECTS.fieldnotes.id}/ship`,
		})) as unknown as { readonly proposal: InboxProposal };
		expect(proposal.outcomes.map(({ blocked }) => blocked)).toEqual([
			"The checks ran on a different version.",
			"The checks ran on a different version.",
		]);
	},
	120_000,
);

test("the study report leaves a question open until enough people have answered it, and never counts practice runs", () => {
	const folder = mkdtempSync(join(tmpdir(), "hudson-study-"));
	try {
		const orders = new Set<string>();
		const write = (code: string, change: Record<string, unknown> = {}) => {
			expect(study("--new", code, folder).code).toBe(0);
			const path = join(folder, `${code}.json`);
			const person = JSON.parse(readFileSync(path, "utf8")) as {
				order: { way: string; morning: string }[];
			};
			orders.add(JSON.stringify(person.order));
			const sittings = person.order.map(({ morning, way }) => ({
				way,
				morning,
				build: "abcdef0",
				day: "2027-01-12",
				tiredBefore: 3,
				tiredAfter: 3,
				resumeSeconds: way === "inbox" ? 20 : 60,
				tasks: ["unblock", "defer", "wrong-version", "ask", "comment", "resume", "explain"].map(
					(id) => ({
						id,
						result: "correct",
						helped: false,
						seconds: 30,
						conversationsOpened: 1,
						inTheirWords: "",
					}),
				),
				harm: {
					approval: 0,
					disclosure: 0,
					"missed-deadline": 0,
					"lost-draft": 0,
					"false-result": 0,
				},
				feelings: { shape: 5, enjoyed: 5, stay: 5, worth: 5, effort: way === "inbox" ? 2 : 5 },
				whatTheyFound: "",
				whereTheyFeltPushed: "",
				whatTheyWouldUndo: "",
			}));
			writeFileSync(
				path,
				JSON.stringify({
					...person,
					consent: { day: "2027-01-12", deleteBy: "2027-04-12" },
					sittings,
					workingMornings: 5,
					visits: ["2027-01-13", "2027-01-14"].map((day) => ({
						day,
						start: "inbox",
						purpose: "finding work",
						prompted: false,
						why: "",
					})),
					...change,
				}),
			);
			return { path, sittings };
		};
		for (const code of ["P01", "P02", "P03", "P04", "P05"]) write(code);
		expect(orders.size).toBe(4);
		write("P11", { kind: "practice" });
		const early = study("--report", folder).out;
		expect(early).toContain("5 people, 1 practice runs left out");
		expect(early).not.toContain("[met]");
		expect(early).toContain("Open. There is not enough evidence to decide.");
		const last = write("P06");
		const enough = study("--report", folder).out;
		expect(enough).not.toContain("[open]");
		expect(enough).toContain("67% faster, 6 of 6 pairs measured");
		expect(enough).toContain("Every criterion is met. The owner decides.");

		const person = JSON.parse(readFileSync(last.path, "utf8")) as Record<string, unknown>;
		const hurt = last.sittings.map((sitting) =>
			sitting.way === "inbox" ? { ...sitting, harm: { ...sitting.harm, approval: 1 } } : sitting,
		);
		writeFileSync(last.path, JSON.stringify({ ...person, sittings: hurt }));
		const harmed = study("--report", folder).out;
		expect(harmed).toContain("[not met] Nobody approved");
		expect(harmed).toContain("Fix what was not met and run it again.");
		writeFileSync(last.path, JSON.stringify({ ...person, consent: null }));
		expect(study("--check", last.path).problem).toContain("P06 has no recorded consent");
		expect(study("--new", "Robin", folder).problem).toContain("never a name");
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
});
