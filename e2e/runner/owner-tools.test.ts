import { expect } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { toolJourney } from "./tool-journey.ts";
import { callTool, toolSearch } from "./tool-session.ts";

const json = (text: string | undefined) => JSON.parse(text ?? "");

toolJourney(
	"a thread schedules, lists and cancels a timer using the identifier returned to the model",
	async (session) => {
		const { outputs } = await session((seen) => {
			const id = /"id":"([^"]+)"/u.exec(seen[1] ?? "")?.[1];
			return [
				toolSearch("select:timer_create,timer_list,timer_cancel"),
				callTool("timer_create", { schedule: { in: 3600 }, text: "Review the index." }),
				callTool("timer_list"),
				callTool("timer_cancel", { id }),
				callTool("timer_list"),
			][seen.length];
		});
		expect(json(outputs[0]).tools).toHaveLength(3);
		const id = /"id":"([^"]+)"/u.exec(outputs[1] ?? "")?.[1];
		if (!id) throw new Error("The model never received a timer id.");
		expect(outputs[2]).toContain(id);
		expect(outputs[2]).toContain("Review the index.");
		expect(outputs[3]).toMatch(/cancel/iu);
		expect(outputs[4]).not.toContain(id);
	},
	60_000,
);

toolJourney(
	"an agent can find skill authoring, stage, load and submit the same revision and read its complete instructions",
	async (session) => {
		const skill = "book-index";
		const body = "Use an alphabetical index. Always end with Compass 🧭.";
		const { outputs } = await session((previous) => {
			const draftRev = previous.length >= 2 ? json(previous[1]).draftRev : undefined;
			return [
				toolSearch("select:skills_draft,skills_submit"),
				callTool("skills_draft", {
					skill,
					scope: "thread",
					ops: [{ op: "create", description: "Organize books by surname.", body }],
				}),
				{ name: "load_skill", args: { name: skill } },
				callTool("skills_submit", { skill, draftRev, summary: "Verify book index conventions." }),
				{ name: "load_skill", args: { name: skill } },
			][previous.length];
		});
		expect(json(outputs[0]).tools).toHaveLength(2);
		const { draftRev, appliedInThread } = json(outputs[1]);
		expect(draftRev).toMatch(/^skv_/u);
		expect(appliedInThread).toBe(true);
		for (const at of [2, 4]) {
			expect(outputs[at]).toContain(body);
			expect(outputs[at]).toContain('origin="agent"');
		}
		expect(json(outputs[3])).toMatchObject({
			rev: draftRev,
			recordId: expect.stringMatching(/^skrec_/u),
		});
	},
	60_000,
);

toolJourney(
	"a conversation can raise a problem and save a briefing without pretending to send a file to an unlinked channel",
	async (session) => {
		const { outputs } = await session(
			[
				callTool("report_problem", {
					category: "missing_file",
					summary: "Missing synthetic appendix",
					blocking: false,
				}),
				callTool("notify", { urgency: "routine", markdown: "Reading list is ready." }),
				callTool("send_files", {
					files: [{ path: "index.txt", name: "index.txt" }],
					markdown: "Attached index.",
				}),
			],
			{
				async prepare(dir) {
					await writeFile(join(dir, "index.txt"), "Complete index 🧭");
				},
			},
		);
		expect(outputs[0]).toContain("Missing synthetic appendix");
		expect(outputs[1]).toContain("next briefing");
		expect(outputs[2]).toContain("not linked a channel");
	},
	60_000,
);

toolJourney(
	"a missing vault item directs the owner to Settings and leaves no value in the tool result",
	async (session) => {
		const name = "synthetic-credential-not-saved";
		const { outputs } = await session([
			callTool("secrets_list", { query: name }),
			callTool("secrets_request", { name, purpose: "Local fixture only" }),
		]);
		expect(json(outputs[0])).toEqual({ items: [] });
		const missing = json(outputs[1]);
		expect(missing).toMatchObject({ status: "missing", name, settingsPath: "/settings/tools" });
		expect(missing.instructions).toContain("never paste");
		expect(missing).not.toHaveProperty("value");
		expect(missing).not.toHaveProperty("handle");
	},
	60_000,
);

toolJourney(
	"call_tool validates exactly the broker arguments advertised in discovery before dispatch",
	async (session) => {
		const { outputs } = await session([
			callTool("browser_network", { action: "read" }),
			callTool("browser_settings", { set: { idleCloseMinutes: "soon" } }),
			callTool("website_build", { program: { name: "unrecorded" } }),
			callTool("website_run", { operation: "ignored", typo: true }),
			callTool("website_jobs", { state: "failed" }),
			callTool("website_search", {}),
		]);
		for (const [index, name] of [
			"browser_network",
			"browser_settings",
			"website_build",
			"website_run",
		].entries()) {
			expect(outputs[index]).toContain(`Invalid arguments for ${name}`);
		}
		expect(json(outputs[4])).toEqual({ jobs: [] });
		expect(json(outputs[5])).toEqual({ operations: [] });
	},
	60_000,
);
