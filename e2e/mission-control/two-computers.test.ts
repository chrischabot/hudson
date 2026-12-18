import { expect, test } from "bun:test";
import type { DocumentChange, WorkingDocument } from "@hudson/protocol/ssp/document";
import { homeOps } from "../executive/driver/executive.ts";
import { until } from "../executive/driver/host.ts";
import {
	installFront,
	profileId,
	projectId,
	startMissionProject,
} from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import type { Machine } from "./machines.ts";
import { blockWith } from "./writing.ts";

const RUNNING = "01J9MANT000000000000000091";
const WAITING = "01J9MANT000000000000000092";
const CHECK = "Check the first hundred rows.";
const DAY = "Every import can be undone for a day.";
const PLAN = `# Bringing in a list\n\n${DAY}`;
const WEEK = "Every import can be undone for a week.";
const TITLE = "# Bringing in a list";
const ANY = "# Bringing in any list";
const MONTH = "Every import can be undone for a month.";

const documentOn = async (
	host: Machine,
	method: string,
	params: Record<string, unknown> = {},
	requestId?: string,
) => {
	const { document } = (await host.call(
		method,
		{ scope: projectId, ...params },
		requestId,
	)) as unknown as { readonly document: WorkingDocument | null };
	if (!document) throw new Error("There is no document.");
	return document;
};

test("MC28 J49 the owner edits the plan and pauses on one computer, resumes on another, and held work starts there once", async () => {
	await using clean = new AsyncDisposableStack();
	const gate = Promise.withResolvers<void>();
	clean.defer(() => gate.resolve());
	const started: string[] = [];
	const answered: string[] = [];
	const { endpoint } = startResponses(async (request) => {
		const text = JSON.stringify(request.input);
		const mission = String(request.instructions).includes("Execute the assigned mission");
		if (mission && text.includes("Import the list")) {
			if (text.includes('"call_id":"collect"')) return "The list is imported.";
			if (text.includes('"call_id":"check"'))
				return [{ name: "await", id: "collect", args: { mode: "all", timeout_s: 90 } }];
			started.push("import");
			await gate.promise;
			return [{ name: "spawn_agent", id: "check", args: { message: CHECK } }];
		}
		if (mission && text.includes("Write the help page")) {
			started.push("help");
			return "The help page is written.";
		}
		const asked = [...text.matchAll(/Is anything moving on computer \d, after \d+ answers\?/gu)].at(
			-1,
		);
		if (asked) {
			answered.push(asked[0]);
			return "Nothing is moving.";
		}
		if (text.includes("Write the plan down") && !text.includes('"call_id":"plan"'))
			return [{ name: "prd_update", id: "plan", args: { text: PLAN, expectedVersion: 0 } }];
		if (text.includes(CHECK)) {
			started.push("check");
			return "A hundred rows are fine.";
		}
		return "Noted.";
	});
	clean.defer(() => endpoint.stop(true));
	const project = await startMissionProject(clean, endpoint.url.origin, 2);
	const [laptop, studio] = project.hosts;
	if (!laptop || !studio) throw new Error("Expected two computers.");
	const onLaptop = homeOps(laptop);
	const manager = await installFront(laptop);
	await laptop.call("thread.submit", { thread: manager, text: "Write the plan down" });
	await until(async () =>
		(await documentOn(laptop, "document.open")).version === 1 ? true : undefined,
	);
	const chats = [`thr_${"1".padStart(26, "0")}`, `thr_${"2".padStart(26, "0")}`];
	for (const [index, host] of [laptop, studio].entries())
		await host.call("thread.create", { threadId: chats[index], inferenceProfileId: profileId });
	const missionOn = async (host: Machine, id: string) => {
		const { rows } = (await host.call("project.read", { projectId, view: "missions" })) as {
			readonly rows: readonly { readonly id: string; readonly state: string }[];
		};
		return rows.find((row) => row.id === id)?.state;
	};
	const change = (host: Machine, next: DocumentChange) =>
		documentOn(host, "document.change", { change: next });
	const rewrite = async (host: Machine, was: string, text: string) => {
		const { blockId } = blockWith(await documentOn(host, "document.open"), was);
		return change(host, { do: "write", blockId, was, text });
	};

	await project.dispatch(RUNNING, `thr_${RUNNING}`, "Import the list");
	await until(async () => (started.includes("import") ? true : undefined), 60_000);
	await rewrite(laptop, DAY, WEEK);
	await documentOn(laptop, "document.save", { version: 1, why: "A day was too short." });
	expect(await onLaptop.op("project_pause")).toMatchObject({ status: "applied" });
	await project.dispatch(WAITING, `thr_${WAITING}`, "Write the help page", studio.hostId);
	gate.resolve();
	await until(
		async () => ((await project.mission(RUNNING))?.state === "waiting" ? true : undefined),
		60_000,
	);
	const waits = async (home: Machine) => {
		for (const host of [laptop, studio]) await host.advance(20_000);
		for (const [index, host] of [laptop, studio].entries()) {
			const text = `Is anything moving on computer ${index}, after ${answered.length} answers?`;
			await host.call("thread.submit", { thread: chats[index], text });
			await until(async () => (answered.includes(text) ? true : undefined), 60_000);
		}
		expect(started).toEqual(["import"]);
		expect(await missionOn(home, WAITING)).toBe("reserved");
	};
	await waits(laptop);
	await rewrite(laptop, TITLE, ANY);

	await laptop.call("project.move", {
		projectId,
		destination: studio.hostId,
		expectEpoch: 1,
	});
	await waits(studio);
	const carried = await documentOn(studio, "document.open");
	expect(carried).toMatchObject({ version: 2, changed: true });
	expect(carried.blocks.map(({ text }) => text)).toEqual([ANY, WEEK]);
	await expect(rewrite(laptop, WEEK, "Something older.")).rejects.toThrow(
		"moved to another computer",
	);
	await rewrite(studio, WEEK, MONTH);
	const save = Bun.randomUUIDv7();
	const words = { version: 2, why: "A week was too short." };
	const saved = await documentOn(studio, "document.save", words, save);
	expect(await documentOn(studio, "document.save", words, save)).toEqual(saved);
	expect(saved).toMatchObject({ version: 3, changed: false });
	expect(saved.blocks.map(({ text }) => text)).toEqual([ANY, MONTH]);
	await studio.crash();
	await studio.restart();
	await studio.advance(40_000);
	await waits(studio);

	const resume = Bun.randomUUIDv7();
	const onStudio = homeOps(studio);
	expect(await onStudio.op("project_resume", {}, undefined, resume)).toMatchObject({
		status: "applied",
	});
	await onStudio.op("project_resume", {}, undefined, resume);
	for (const mission of [RUNNING, WAITING])
		await until(
			async () => ((await missionOn(studio, mission)) === "settled" ? true : undefined),
			60_000,
		);
	expect(started.toSorted()).toEqual(["check", "help", "import"]);
	expect(await documentOn(studio, "document.open")).toMatchObject({ version: 3, changed: false });
}, 240_000);
