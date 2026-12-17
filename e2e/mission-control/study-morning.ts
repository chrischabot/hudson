import { join } from "node:path";
import { buildWebApp } from "@hudson/web/build";
import { serveOwnerRoom } from "@hudson/web/owner-room";
import { desk, type Turn, tool } from "./asks.ts";
import { PROFILE, PROJECTS, startMorning } from "./morning.ts";
import { buildDashboard, studio } from "./studio.ts";

const MORNINGS = {
	a: {
		names: { fieldnotes: "Fieldnotes", finance: "Finance move" },
		page: "Move dashboard",
		urgent: [
			"Support window",
			"Can support cover the move until 4 today?",
			"Yes, until 4",
			"Tomorrow at 9",
		],
		small: ["Button color", "Should the export button be blue or green?", "Blue", "Green"],
		ship: [
			"New import",
			"Can the new import go out to everyone?",
			"Everyone",
			"Twenty people first",
		],
		why: "Nobody else can start until this is settled.",
		objection:
			"The strongest reason against it: the last check ran before the change to duplicates.",
	},
	b: {
		names: { fieldnotes: "Harbor", finance: "Books move" },
		page: "Berth dashboard",
		urgent: ["Crane slot", "Can the crane stay until 5 today?", "Yes, until 5", "Friday at 8"],
		small: ["Icon style", "Should the map icons be round or square?", "Round", "Square"],
		ship: [
			"New timetable",
			"Can the new timetable go out to every port?",
			"Every port",
			"Two ports first",
		],
		why: "Three teams are waiting for this.",
		objection: "The strongest reason against it: the last check ran before the tide change.",
	},
} as const;
type StudyMorning = keyof typeof MORNINGS;

export async function prepareStudy(clean: AsyncDisposableStack, morning: StudyMorning) {
	const plan = MORNINGS[morning];
	let digest = "";
	const steps = (): readonly (readonly [string, string, Record<string, unknown>])[] => [
		[
			"fieldnotes",
			"ship",
			{
				decisionId: "ship",
				question: plan.ship[1],
				options: plan.ship.slice(2),
				recommendation: plan.ship[2],
				detail: JSON.stringify({
					title: plan.ship[0],
					why: "It is what people asked for first.",
					waiting: "The old one keeps working until then.",
					view: {
						kind: "release",
						build: digest,
						tested: "f".repeat(64),
						reach: [
							{ option: 0, who: plan.ship[2], people: 4100 },
							{ option: 1, who: plan.ship[3], people: 20 },
						],
						back: "Turn the old one on again. It takes a minute.",
					},
				}),
			},
		],
		[
			"finance",
			"urgent",
			{
				decisionId: "urgent",
				question: plan.urgent[1],
				options: plan.urgent.slice(2),
				recommendation: plan.urgent[2],
				detail: JSON.stringify({ title: plan.urgent[0], waiting: plan.why }),
			},
		],
		[
			"finance",
			"small",
			{
				decisionId: "small",
				question: plan.small[1],
				options: plan.small.slice(2),
				detail: JSON.stringify({ title: plan.small[0] }),
			},
		],
	];
	const manager = desk({
		missions: {},
		front: (turn: Turn, role) => {
			if (role !== "manager") return undefined;
			for (const [, id, args] of steps())
				if (turn.text.includes(`Prepare ${id}.`) && turn.output(id) === undefined)
					return tool("decision_propose", id, args);
			return turn.text.slice(-600).includes("Prepare ") ? "NO_REPLY" : plan.objection;
		},
	});
	const started = await startMorning(
		clean,
		studio({
			revised: { time: "THU", note: "Done Thursday at 4pm", flags: { Finance: "Next" } },
			results: [{ number: 1, outcome: "applied", detail: "It shows Thursday at 4pm." }],
			otherwise: manager,
		}).reply,
		undefined,
		plan.names,
	);
	const { ask, host } = started;
	await host.call("inference.profile.update", {
		profileId: PROFILE,
		label: "robin@example.com",
		defaultProfile: true,
	});
	const built = await buildDashboard(started);
	digest = built.digest;
	await ask(
		"fieldnotes",
		"page",
		`The ${plan.page.toLowerCase()} is built. Does it look right?`,
		["It looks right", "Not yet"],
		{
			card: {
				title: plan.page,
				evidence: [{ label: plan.page, outcome: "passed", artifact: digest }],
			},
		},
	);
	for (const [project, id] of steps())
		await host.call("thread.submit", {
			thread: PROJECTS[project as keyof typeof PROJECTS].manager,
			text: `Prepare ${id}.`,
		});
	return { ...started, plan, digest };
}

if (import.meta.main) {
	const [morning, way] = process.argv.slice(2);
	if ((morning !== "a" && morning !== "b") || (way !== "inbox" && way !== "chats"))
		throw new Error("Use: bun e2e/mission-control/study-morning.ts a|b inbox|chats");
	const clean = new AsyncDisposableStack();
	const { host } = await prepareStudy(clean, morning);
	const assets = await buildWebApp(join(host.home, "study-www"));
	const room = await serveOwnerRoom({
		home: host.home,
		threadId: PROJECTS.fieldnotes.manager,
		assets,
	});
	clean.defer(() => room.close());
	const start = new URL(room.url);
	console.log(
		`Morning ${morning}. Open this link, then go to ${way === "inbox" ? "Inbox" : "Chats"}:\n${start.href}\nPress Control-C when the person has finished.`,
	);
	await new Promise<void>((resolve) => process.once("SIGINT", () => resolve()));
	await clean.disposeAsync();
	process.exit(0);
}
