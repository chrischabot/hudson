import { expect, test } from "bun:test";
import type { InboxAction, InboxItem, InboxMember } from "@hudson/protocol/ssp/inbox";
import type { NoteAnchor, ReviewJob, ReviewNote } from "@hudson/protocol/ssp/review";
import { until } from "../executive/driver/host.ts";
import { type Morning, startMorning } from "./morning.ts";
import { buildDashboard, FIRST, type Result, studio } from "./studio.ts";

interface Detail {
	readonly item: InboxItem | null;
	readonly action: InboxAction | null;
	readonly change: ReviewJob | null;
	readonly team: readonly InboxMember[];
	readonly artifacts: readonly { readonly digest: string; readonly title: string }[];
}

const REVISED = {
	time: "THU",
	note: "Done Thursday at 4pm",
	flags: { Finance: "Next", Marketing: "Behind" },
};
const NOTES = [
	["n1", "Show the finish day, not days left", "Time left", "#time-left"],
	["n2", "Say which team moves next", "Teams", "#teams"],
	["n3", "Make the late teams stand out", "Marketing", "#marketing"],
] as const;
const DONE: readonly Result[] = [
	{ number: 1, outcome: "applied", detail: "Shows THU, done Thursday at 4pm." },
	{ number: 2, outcome: "applied", detail: "Finance is marked Next." },
	{ number: 3, outcome: "applied", detail: "Marketing is marked Behind." },
];

const anchor = (label: string, target: string): NoteAnchor => ({
	label,
	target,
	quote: label,
	x: 5_000,
	y: 5_000,
	route: "",
	viewport: "desktop",
});

type Subject = Awaited<ReturnType<typeof buildDashboard>>;

const addNotes = async ({ host }: Morning, { digest, source }: Subject) => {
	const sent: { noteId: string; revision: number }[] = [];
	for (const [noteId, text, label, target] of NOTES) {
		const { note } = (await host.call("review.note", {
			source,
			digest,
			noteId,
			expectedRevision: 0,
			state: "staged",
			text,
			anchor: anchor(label, target),
		})) as { note: ReviewNote };
		sent.push({ noteId, revision: note.revision });
	}
	return sent;
};

const detailOf = async ({ host }: Morning, itemId: string) =>
	(await host.call("inbox.get", { itemId })) as unknown as Detail;

const changeItem = (morning: Morning, jobId: string, tab: InboxItem["tab"]) =>
	until(async () => {
		const { items } = (await morning.host.call("inbox.list", { tab })) as {
			items: readonly InboxItem[];
		};
		for (const { itemId } of items) {
			const detail = await detailOf(morning, itemId);
			if (detail.change?.jobId === jobId) return detail;
		}
		return undefined;
	}, 60_000);

test("MC34 private notes become one change request, and the new version comes back as one question", async () => {
	await using clean = new AsyncDisposableStack();
	const paused = Promise.withResolvers<void>();
	const { briefs, reply } = studio({
		revised: REVISED,
		results: DONE,
		onChange: () => paused.promise,
	});
	clean.defer(() => paused.resolve());
	const morning = await startMorning(clean, reply);
	const { host } = morning;
	const page = await buildDashboard(morning);
	const subject = { source: page.source, digest: page.digest };
	const notes = await addNotes(morning, page);

	const requestId = Bun.randomUUIDv7();
	const send = () => host.call("review.apply", { ...subject, notes }, requestId);
	const [first, again] = await Promise.all([send(), send()]);
	const { job } = first as { job: ReviewJob };
	expect((again as { job: ReviewJob }).job.jobId).toBe(job.jobId);
	expect(job.changes.map((change) => change.text)).toEqual(NOTES.map(([, text]) => text));

	const sent = await changeItem(morning, job.jobId, "in_progress");
	const itemId = sent.item?.itemId ?? "";
	expect(sent.item?.subject).toBe("Move dashboard");
	await until(async () => {
		const { item, team } = await detailOf(morning, itemId);
		return item?.ask === "Making the 3 changes you asked for." &&
			team.some((member) => member.role === "builder" && member.state === "working")
			? true
			: undefined;
	});
	const held = (await host.call("review.get", subject)) as { held: string | null };
	expect(held.held).toContain("still changing this version");
	await expect(
		host.call("review.note", {
			...subject,
			noteId: "n1",
			expectedRevision: 2,
			state: "staged",
			text: "Something else",
			anchor: null,
		}),
	).rejects.toThrow("already sent");
	paused.resolve();

	const back = await changeItem(morning, job.jobId, "needs_you");
	expect(back.item?.ask).toBe("All 3 changes are in. Does it look right?");
	expect(back.item?.itemId).toBe(itemId);
	expect(back.change?.changes.map((change) => change.outcome)).toEqual([
		"applied",
		"applied",
		"applied",
	]);
	const output = back.change?.output ?? "";
	expect(output).toMatch(/^[0-9a-f]{64}$/u);
	expect(output).not.toBe(page.digest);
	const opened = (await host.call("artifact.open", { source: page.source, digest: output })) as {
		data: string;
		artifact: { title: string };
	};
	const html = Buffer.from(opened.data, "base64url").toString();
	expect(html).toContain("Done Thursday at 4pm");
	expect(opened.artifact.title).toBe("Move dashboard");
	expect(briefs).toHaveLength(1);
	for (const [, text, label] of NOTES) {
		expect(briefs[0]).toContain(text);
		expect(briefs[0]).toContain(label);
	}
	expect(briefs[0]).toContain("approves nothing else, including a release");

	const stale = (await host.call("review.get", subject)) as {
		held: string | null;
		versions: readonly { digest: string }[];
	};
	expect(stale.held).toContain("newer version");
	expect(stale.versions.map((version) => version.digest)).toEqual([page.digest, output]);

	await expect(
		host.call("review.resolve", {
			source: page.source,
			jobId: job.jobId,
			output: page.digest,
			verdict: "accepted",
		}),
	).rejects.toThrow("changed since you opened it");
	await host.call("review.resolve", {
		source: page.source,
		jobId: job.jobId,
		output,
		verdict: "accepted",
	});
	const closed = await changeItem(morning, job.jobId, "closed");
	expect(closed.item?.disposition).toBe("You accepted the new version");
}, 120_000);

test("MC34 a change that did not land is named, and the rest can be sent again from the new version", async () => {
	await using clean = new AsyncDisposableStack();
	const { reply } = studio({
		before: { ...FIRST, plan: 150_000 },
		revised: { ...REVISED, flags: { Finance: "Next" }, plan: 150_000 },
		outcome: "partial",
		results: [
			DONE[0],
			DONE[1],
			{ number: 3, outcome: "blocked", detail: "No rule says when a team is late." },
		] as Result[],
	});
	const morning = await startMorning(clean, reply);
	const { host } = morning;
	const page = await buildDashboard(morning);
	const sent = (await host.call("artifact.open", {
		source: page.source,
		digest: page.digest,
	})) as unknown as { artifact: { bytes: number } };
	expect(sent.artifact.bytes).toBeGreaterThan(150_000);
	const notes = await addNotes(morning, page);
	const { job } = (await host.call(
		"review.apply",
		{ source: page.source, digest: page.digest, notes },
		Bun.randomUUIDv7(),
	)) as { job: ReviewJob };
	const back = await changeItem(morning, job.jobId, "needs_you");
	expect(back.item?.ask).toBe("2 of 3 changes are in. See what’s left?");
	expect(back.change?.changes[2]).toMatchObject({
		outcome: "blocked",
		detail: "No rule says when a team is late.",
	});
}, 120_000);

test("MC34 stopping the host while changes are being made loses nothing and starts nothing twice", async () => {
	await using clean = new AsyncDisposableStack();
	const reached = Promise.withResolvers<void>();
	let held = true;
	const { briefs, reply } = studio({
		revised: REVISED,
		results: DONE,
		onChange: async () => {
			reached.resolve();
			while (held) await Bun.sleep(50);
		},
	});
	const morning = await startMorning(clean, reply);
	clean.defer(() => {
		held = false;
	});
	const page = await buildDashboard(morning);
	const notes = await addNotes(morning, page);
	const requestId = Bun.randomUUIDv7();
	const terms = { source: page.source, digest: page.digest, notes };
	const { job } = (await morning.host.call("review.apply", terms, requestId)) as {
		job: ReviewJob;
	};
	await reached.promise;
	await morning.host.crash();
	await morning.host.restart();
	held = false;
	const repeated = (await morning.host.call("review.apply", terms, requestId)) as {
		job: ReviewJob;
	};
	expect(repeated.job.jobId).toBe(job.jobId);
	const back = await changeItem(morning, job.jobId, "needs_you");
	expect(back.item?.ask).toBe("All 3 changes are in. Does it look right?");
	const missions = (await morning.host.call("project.read", {
		projectId: page.source,
		view: "missions",
	})) as { rows: readonly unknown[] };
	expect(missions.rows).toHaveLength(2);
	expect(briefs.length).toBeGreaterThan(0);
}, 150_000);
