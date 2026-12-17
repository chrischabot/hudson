import { expect, test } from "bun:test";
import type { Place } from "@hudson/protocol/ssp/inbox";
import type { Sitting } from "@hudson/protocol/ssp/studio";
import { until } from "../executive/driver/host.ts";
import { type Turn, tool } from "./asks.ts";
import { type Morning, startMorning } from "./morning.ts";
import { firstBrief, openStudio, STUDIO_NAMES, studio, studioScope } from "./village.ts";

const SKETCH =
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 100"><title>A sagging roofline</title><path d="M20 60q30-34 60-20t60 18" fill="none" stroke="#333"/></svg>';
const PIXEL = "UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==";
const GOAL_NOW = "Someone walking past can tell who lives here before they reach the door.";

const pictureReply = (request: Record<string, unknown>) =>
	new Response(
		[
			{ type: "response.created", response: { id: "resp_pic", model: request.model } },
			{
				type: "response.completed",
				response: {
					id: "resp_pic",
					model: request.model,
					output: [
						{ type: "image_generation_call", id: "ig_1", status: "completed", result: PIXEL },
					],
					usage: { input_tokens: 40, output_tokens: 600, total_tokens: 640 },
				},
			},
		]
			.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
			.join(""),
		{ headers: { "Content-Type": "text/event-stream" } },
	);

const board = async (host: Morning["host"], threadId: string) => {
	const { sitting } = (await host.call("studio.board", { threadId })) as unknown as {
		readonly sitting: Sitting | null;
	};
	if (!sitting) throw new Error("There is no board.");
	return sitting;
};
const answersIn = async (host: Morning["host"], thread: string) =>
	(
		(await host.call("thread.entries", { thread, conversation: "active", bodies: "full" })) as {
			readonly entries: readonly { readonly kind: string; readonly payload: { kind?: string } }[];
		}
	).entries;

test("MC51 J74 J75 the owner thinks the cottage through with its designer: nothing they say or draw reaches the team, and a generated picture needs permission", async () => {
	await using clean = new AsyncDisposableStack();
	const pictures: Record<string, unknown>[] = [];
	const heard: { instructions: string; tools: readonly string[]; text: string }[] = [];
	const refs = { now: "" };
	const steps = (turn: Turn) => {
		const { output, text } = turn;
		if (text.includes("Show me a view") && output("make-1") === undefined)
			return tool("picture_make", "make-1", {
				prompt: "The cottage at dusk from the road, light in one window",
				label: "At dusk",
			});
		if (text.includes("Try again now") && output("make-2") === undefined)
			return tool("picture_make", "make-2", { prompt: "The cottage at dusk", label: "At dusk" });
		if (text.includes("And one more") && output("make-3") === undefined)
			return tool("picture_make", "make-3", { prompt: "Another", label: "Another" });
		if (text.includes("Walk me through") && output("look") === undefined)
			return tool("board_read", "look", {});
		if (text.includes("Walk me through") && output("page") === undefined)
			return tool("board_read", "page", { digest: refs.now });
		if (text.includes("Walk me through") && output("draw") === undefined)
			return tool("board_edit", "draw", { sketch: SKETCH, label: "A sagging roofline" });
		if (text.includes("Take my drawing off") && output("take") === undefined)
			return tool("board_edit", "take", {
				remove: /"id\\*":\\*"(roof-line)/u.exec(text)?.[1] ?? "roof-line",
			});
		return text.includes("same chair")
			? "I’d rather not. Then every house would say the same thing."
			: "The roof is what people see first.";
	};
	const morning = await startMorning(
		clean,
		studio({
			front: (turn, role) =>
				role === "manager" && turn.text.includes("Describe it") && !turn.output("tell")
					? tool("brief_update", "tell", told)
					: undefined,
			companion: (turn, request) => {
				const names = (request.tools as readonly { readonly name?: string; type: string }[]).map(
					({ name, type }) => name ?? type,
				);
				if (names.includes("image_generation")) {
					pictures.push(request);
					return pictureReply(request);
				}
				heard.push({ instructions: String(request.instructions), tools: names, text: turn.text });
				return steps(turn);
			},
		}),
		undefined,
		STUDIO_NAMES,
	);
	const { host } = morning;
	const made = await openStudio(morning);
	const { cottage } = firstBrief(made);
	const told = { ...cottage, detail: JSON.stringify(cottage.detail) };
	refs.now = made.files["cottage-now.html"];
	await host.call("thread.submit", {
		thread: "thr_000000000000000000000000F2",
		text: "Describe it",
	});
	const placeId = await until(async () => {
		const { developments } = (await host.call("inbox.recap", {
			scope: studioScope,
		})) as unknown as {
			readonly developments: readonly { readonly place: { readonly placeId: string } | null }[];
		};
		return developments[0]?.place?.placeId;
	}, 60_000);
	const designer = made.people.get("Design the healer’s cottage") ?? "";
	const before = await answersIn(host, designer);
	const ask = { scope: studioScope, placeId, who: "contributor" };
	const { threadId } = (await host.call("studio.open", ask)) as { readonly threadId: string };
	expect((await host.call("studio.open", ask)) as object).toEqual({ threadId });
	expect(threadId).not.toBe(designer);
	expect(await board(host, threadId)).toMatchObject({
		who: { name: "Mira", role: "contributor", remembers: true },
		goal: GOAL_NOW,
		marks: [],
		picturesLeft: 0,
	});

	const ended = async () =>
		(await answersIn(host, threadId)).filter(({ payload }) => payload.kind === "run_end").length;
	const say = async (text: string) => {
		const had = await ended();
		await host.call("thread.submit", { thread: threadId, text });
		await until(async () => ((await ended()) > had ? true : undefined), 60_000);
		return JSON.stringify(
			(await answersIn(host, threadId)).findLast((e) => e.kind === "assistant"),
		);
	};
	const mark = (change: Record<string, unknown>, requestId: string = Bun.randomUUIDv7()) =>
		host.call("studio.mark", { threadId, change }, requestId);

	await mark({
		do: "add",
		markId: "now",
		body: { kind: "picture", digest: refs.now, label: "From the road", picture: "build" },
	});
	await mark({
		do: "add",
		markId: "roof-line",
		body: {
			kind: "line",
			on: "now",
			points: [
				[3900, 5200],
				[4600, 4100],
				[5900, 5200],
			],
		},
	});
	const twice = Bun.randomUUIDv7();
	const note = {
		do: "add",
		markId: "window-note",
		body: {
			kind: "note",
			on: "now",
			detail: "Lit window",
			spot: { x: 4500, y: 5900 },
			text: "Who is having breakfast?",
		},
	};
	await mark(note, twice);
	await mark(note, twice);
	expect((await board(host, threadId)).marks.map(({ markId }) => markId)).toEqual([
		"now",
		"roof-line",
		"window-note",
	]);

	await say("Walk me through what you tried.");
	const [first] = heard;
	expect(first?.tools.toSorted()).toEqual(
		expect.arrayContaining(["board_edit", "board_read", "picture_make"]),
	);
	for (const name of ["apply_patch", "exec_command", "spawn_agent", "send_input", "call_tool"])
		expect(first?.tools).not.toContain(name);
	expect(first?.text).toContain("Design the healer’s cottage");
	const seen = heard.at(-1)?.text ?? "";
	expect(seen).toContain("Who is having breakfast?");
	expect(seen).toContain("Uneven roof");
	const sketched = (await board(host, threadId)).marks.at(-1);
	expect(sketched).toMatchObject({
		mine: false,
		body: { kind: "picture", label: "A sagging roofline", picture: "sketch" },
		artifact: { kind: "image" },
	});

	expect(await say("What if every house had the same chair?")).toContain("I’d rather not");
	await say("Take my drawing off the board.");
	expect((await board(host, threadId)).marks.map(({ markId }) => markId)).toContain("roof-line");
	await mark({ do: "undo" });
	const undone = await board(host, threadId);
	expect(undone.marks.map(({ markId }) => markId)).not.toContain("window-note");
	expect(undone.marks.at(-1)?.body).toMatchObject({ picture: "sketch" });
	expect(undone.canRedo).toBe(true);
	await mark({ do: "redo" });

	await say("Show me a view at dusk.");
	expect(pictures).toHaveLength(0);
	await host.call("studio.allow", { threadId, pictures: 1 });
	await say("Try again now.");
	expect(pictures).toHaveLength(1);
	expect(pictures[0]?.tools).toEqual([
		{ type: "image_generation", model: "gpt-image-2.5-flare", output_format: "webp" },
	]);
	const after = await board(host, threadId);
	expect(after).toMatchObject({
		picturesLeft: 0,
		studies: [{ asked: "The cottage at dusk", state: "ready", tokens: 640 }],
	});
	const dusk = after.marks.at(-1);
	expect(dusk).toMatchObject({ body: { label: "At dusk", picture: "generated" } });
	const file = (await host.call("artifact.open", {
		source: studioScope,
		digest: after.studies[0]?.digest,
	})) as { readonly data: string };
	expect(Buffer.from(file.data, "base64url").toString("base64")).toBe(PIXEL);
	await say("And one more.");
	expect(pictures).toHaveLength(1);

	await host.crash();
	await host.restart();
	expect((await board(host, threadId)).marks).toEqual(after.marks);
	expect((await host.call("studio.open", ask)) as object).toEqual({ threadId });
	expect(await answersIn(host, designer)).toEqual(before);
	const { place } = (await host.call("inbox.place", {
		scope: studioScope,
		placeId,
	})) as unknown as { readonly place: Place };
	expect(place).toMatchObject({ goal: GOAL_NOW, orchestrator: { state: "working" } });
	const { items } = (await host.call("inbox.list", { tab: "needs_you" })) as {
		readonly items: readonly unknown[];
	};
	expect(items).toEqual([]);
}, 240_000);

test("MC51 J74 when the designer’s own conversation is gone, the owner talks to someone with the facts who says they do not remember the work", async () => {
	await using clean = new AsyncDisposableStack();
	let told: Record<string, unknown> = {};
	const heard: string[] = [];
	const morning = await startMorning(
		clean,
		studio({
			front: (turn, role) =>
				role === "manager" && turn.text.includes("Describe it") && !turn.output("tell")
					? tool("brief_update", "tell", told)
					: undefined,
			companion: ({ output, text }) => {
				heard.push(text);
				return output("look") === undefined
					? tool("board_read", "look", {})
					: "I only have the facts.";
			},
		}),
		undefined,
		STUDIO_NAMES,
	);
	const { host } = morning;
	const made = await openStudio(morning);
	const { cottage } = firstBrief(made);
	told = { ...cottage, detail: JSON.stringify(cottage.detail) };
	await host.call("thread.submit", {
		thread: "thr_000000000000000000000000F2",
		text: "Describe it",
	});
	const placeId = await until(async () => {
		const { developments } = (await host.call("inbox.recap", {
			scope: studioScope,
		})) as unknown as {
			readonly developments: readonly { readonly place: { readonly placeId: string } | null }[];
		};
		return developments[0]?.place?.placeId;
	}, 60_000);
	const designer = made.people.get("Design the healer’s cottage") ?? "";
	await host.call("thread.delete", { threadId: designer });
	await until(async () => {
		const now = await host.call("thread.get", { threadId: designer }).catch(() => null);
		const { lifecycle } = (now?.thread ?? { lifecycle: "deleted" }) as { lifecycle: string };
		return ["deleted", "erasing"].includes(lifecycle) ? true : undefined;
	}, 30_000);
	const { threadId } = (await host.call("studio.open", {
		scope: studioScope,
		placeId,
		who: "contributor",
	})) as { readonly threadId: string };
	expect((await board(host, threadId)).who).toMatchObject({ name: "Mira", remembers: false });
	await host.call("thread.submit", { thread: threadId, text: "What were you going for?" });
	await until(async () => (heard.length > 1 ? true : undefined), 60_000);
	expect(heard[0]).not.toContain("Design the healer’s cottage");
	expect(heard[1]).toContain(GOAL_NOW);
	expect(heard[1]).toContain("no memory");
}, 180_000);
