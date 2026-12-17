import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { profileId } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const stream = (events: readonly Record<string, unknown>[]) =>
	new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});

const patch = {
	type: "custom_tool_call",
	id: "item_patch",
	call_id: "write_label",
	name: "apply_patch",
	input: "*** Begin Patch\n*** Add File: label.txt\n+Halley\n*** End Patch",
};

async function chat(host: Awaited<ReturnType<typeof startHost>>) {
	const { threadId } = await host.call("thread.create", {
		title: "Response delivery",
		kind: "direct",
		inferenceProfileId: profileId,
	});
	if (typeof threadId !== "string") throw new Error("Missing direct chat");
	await host.call("access.set", { threadId, setting: { level: "full" } });
	const workspace = join(host.home, "threads", threadId, "workspace");
	await mkdir(workspace, { recursive: true });
	const send = async (text: string, turn = 1) => {
		await host.call("thread.submit", { threadId, text });
		return until(async () => {
			const { entries } = await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			});
			if (!Array.isArray(entries)) return;
			const runs = entries.filter((row) => row.payload?.kind === "run_end");
			if (runs.length < turn) return;
			return {
				run: runs.at(-1).payload,
				replies: entries.filter((row) => row.kind === "assistant").map((row) => row.payload),
				results: entries.filter((row) => row.kind === "tool_result"),
			};
		});
	};
	return { send, workspace, label: Bun.file(join(workspace, "label.txt")) };
}

for (const [reason, stopReason] of [
	["max_output_tokens", "length"],
	["content_filter", "content_filter"],
	["unknown", "incomplete"],
	["unfinished_item", "incomplete"],
	["unconfirmed_delta", "incomplete"],
	["conflicting_call", "incomplete"],
] as const) {
	test(`a direct chat retains partial text and never applies an unfinished edit after ${reason}`, async () => {
		await using cleanup = new AsyncDisposableStack();
		let round = 0;
		const { endpoint, requests } = startResponses(() => {
			if (++round > 1) return "Recovered.";
			const response = { id: "resp_short" };
			const item = { ...patch, status: reason === "unfinished_item" ? "incomplete" : "completed" };
			const cut =
				reason === "max_output_tokens" || reason === "content_filter" || reason === "unknown";
			return stream([
				{ type: "response.created", response },
				{ type: "response.output_text.delta", output_index: 0, delta: "Begi" },
				{ type: "response.output_text.done", output_index: 0, text: "Beginning an edit." },
				{
					type: "response.output_item.added",
					output_index: 1,
					item: { ...item, input: "", status: "in_progress" },
				},
				{
					type: "response.custom_tool_call_input.delta",
					output_index: 1,
					item_id: item.id,
					delta: patch.input,
				},
				...(reason === "unconfirmed_delta"
					? []
					: [{ type: "response.output_item.done", output_index: 1, item }]),
				{
					type: cut ? "response.incomplete" : "response.completed",
					response: {
						...response,
						output:
							reason === "unconfirmed_delta" || reason === "unknown"
								? []
								: [
										{
											type: "message",
											content: [{ type: "output_text", text: "Beginning an edit." }],
										},
										reason === "conflicting_call" ? { ...item, call_id: "another_patch" } : item,
									],
						...(cut ? { incomplete_details: { reason } } : {}),
					},
				},
			]);
		});
		cleanup.defer(() => endpoint.stop(true));
		const host = await startHost(endpoint.url.origin);
		cleanup.defer(host.stop);
		const { send, label } = await chat(host);
		const interrupted = await send("Start the label.");
		expect(await label.exists()).toBe(false);
		expect(interrupted.results).toHaveLength(0);
		expect(interrupted.run).toMatchObject({ outcome: "model_error", reason: stopReason });
		expect(interrupted.replies).toEqual([
			expect.objectContaining({ text: "Beginning an edit.", stopReason, toolCalls: [] }),
		]);
		expect(requests).toHaveLength(1);
		const recovered = await send("Just acknowledge.", 2);
		expect(recovered.run.outcome).toBe("done");
		expect(recovered.replies.at(-1).text).toBe("Recovered.");
		expect(requests).toHaveLength(2);
		expect(requests[1]).not.toContain(patch.call_id);
		expect(await label.exists()).toBe(false);
	}, 45000);
}

test("a missing stream item does not drop, duplicate or reorder the final patch and file read", async () => {
	await using cleanup = new AsyncDisposableStack();
	const read = {
		type: "function_call",
		id: "item_source",
		call_id: "read_source",
		name: "read",
		arguments: JSON.stringify({ path: "source.txt" }),
	};
	let round = 0;
	const { endpoint, requests } = startResponses(() => {
		const response = { id: `resp_mixed_${++round}` };
		if (round === 1)
			return stream([
				{ type: "response.created", response },
				{ type: "response.output_item.added", output_index: 1, item: { ...read, arguments: "" } },
				{
					type: "response.function_call_arguments.done",
					output_index: 1,
					item_id: read.id,
					arguments: read.arguments,
				},
				{ type: "response.output_item.done", output_index: 1, item: read },
				{ type: "response.completed", response: { ...response, output: [patch, read] } },
			]);
		return stream([
			{ type: "response.created", response },
			{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Re" },
			{
				type: "response.output_text.done",
				output_index: 0,
				content_index: 0,
				text: "Read Swift. ",
			},
			{
				type: "response.output_text.done",
				output_index: 0,
				content_index: 1,
				text: "Wrote Halley.",
			},
			{ type: "response.completed", response: { ...response, output: [] } },
		]);
	});
	cleanup.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	cleanup.defer(host.stop);
	const { send, label, workspace } = await chat(host);
	await writeFile(join(workspace, "source.txt"), "Swift\n");
	const { run, replies, results } = await send("Write Halley in label.txt and read source.txt.");
	expect(run.outcome).toBe("done");
	expect(results).toHaveLength(2);
	expect((await label.text()).trim()).toBe("Halley");
	expect(replies[0].toolCalls).toEqual([
		expect.objectContaining({
			name: "apply_patch",
			callId: patch.call_id,
			toolKind: "custom",
			argumentsJson: patch.input,
		}),
		expect.objectContaining({ name: "read", callId: read.call_id, argumentsJson: read.arguments }),
	]);
	expect(replies[1].text).toBe("Read Swift. Wrote Halley.");
	expect(requests).toHaveLength(2);
	const returned = JSON.parse(requests[1] ?? "{}").input.filter((item: { type: string }) =>
		item.type.endsWith("_output"),
	);
	expect(returned).toEqual([
		expect.objectContaining({ type: "custom_tool_call_output", call_id: patch.call_id }),
		expect.objectContaining({
			type: "function_call_output",
			call_id: read.call_id,
			output: expect.stringContaining("Swift"),
		}),
	]);
}, 45000);

const changedPatch = { ...patch, input: patch.input.replace("Halley", "Swift") };
const readLabel = {
	type: "function_call",
	id: "item_read",
	call_id: "read_label",
	name: "read",
	arguments: JSON.stringify({ path: "label.txt" }),
};
const itemDone = (item: Record<string, unknown>, output_index = 1) => ({
	type: "response.output_item.done",
	output_index,
	item,
});
const donePatch = itemDone(patch);
const argumentDone = {
	type: "response.custom_tool_call_input.done",
	output_index: 1,
	item_id: patch.id,
	input: patch.input,
};

for (const [reason, frames, final] of [
	["two completed inputs disagree", [donePatch], [changedPatch]],
	["distinct output items share a call ID", [donePatch], [patch, { ...changedPatch, id: "other" }]],
	[
		"the tool changes kind",
		[donePatch],
		[{ ...patch, type: "function_call", arguments: JSON.stringify({ input: changedPatch.input }) }],
	],
	["the tool changes name", [donePatch], [{ ...patch, name: "read" }]],
	["the call ID is missing", [itemDone({ ...patch, call_id: undefined })], []],
	[
		"the last input event contradicts an earlier one",
		[
			{ type: "response.output_item.added", output_index: 1, item: { ...patch, input: "" } },
			argumentDone,
			{ ...argumentDone, input: changedPatch.input },
		],
		[],
	],
	[
		"the second call changes its arguments",
		[donePatch, itemDone(readLabel, 2)],
		[patch, { ...readLabel, arguments: JSON.stringify({ path: "other.txt" }) }],
	],
] as const) {
	test(`a direct chat cancels the whole edit when ${reason}`, async () => {
		await using cleanup = new AsyncDisposableStack();
		let initial = true;
		const { endpoint, requests } = startResponses(() => {
			if (!initial) return "Recovered.";
			initial = false;
			const response = { id: "resp_conflict" };
			const note = {
				type: "message",
				content: [{ type: "output_text", text: "Preparing the edit." }],
			};
			return stream([
				{ type: "response.created", response },
				itemDone(note, 0),
				...frames,
				{
					type: "response.completed",
					response: { ...response, output: final.length ? [note, ...final] : [] },
				},
			]);
		});
		cleanup.defer(() => endpoint.stop(true));
		const host = await startHost(endpoint.url.origin);
		cleanup.defer(host.stop);
		const { send, label } = await chat(host);
		const interrupted = await send("Write the label, then check it.");
		expect(await label.exists()).toBe(false);
		expect(interrupted.results).toHaveLength(0);
		expect(interrupted.run).toMatchObject({ outcome: "model_error", reason: "incomplete" });
		expect(interrupted.replies).toEqual([
			expect.objectContaining({
				text: "Preparing the edit.",
				stopReason: "incomplete",
				toolCalls: [],
			}),
		]);
		const next = await send("Just acknowledge.", 2);
		expect(next.run.outcome).toBe("done");
		expect(next.replies.at(-1).text).toBe("Recovered.");
		expect(requests).toHaveLength(2);
		expect(requests[1]).not.toContain(patch.call_id);
		expect(await label.exists()).toBe(false);
	}, 45000);
}

test("identical retransmissions and equivalent JSON execute the edit and read exactly once", async () => {
	await using cleanup = new AsyncDisposableStack();
	let first = true;
	const { endpoint, requests } = startResponses(() => {
		if (!first) return "I read Halley.";
		first = false;
		const response = { id: "resp_repeat" };
		return stream([
			{ type: "response.created", response },
			itemDone(patch, 0),
			itemDone(patch, 0),
			itemDone(readLabel),
			{
				type: "response.completed",
				response: {
					...response,
					output: [patch, { ...readLabel, arguments: '{ "path": "label.txt" }' }],
				},
			},
		]);
	});
	cleanup.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	cleanup.defer(host.stop);
	const { send, label } = await chat(host);
	const { run, replies, results } = await send("Write and check the label.");
	expect(run.outcome).toBe("done");
	expect((await label.text()).trim()).toBe("Halley");
	expect(results).toHaveLength(2);
	expect(replies[1].text).toBe("I read Halley.");
	expect(requests).toHaveLength(2);
	const outputs = JSON.parse(requests[1] ?? "{}").input.filter((item: { type: string }) =>
		item.type.endsWith("_output"),
	);
	expect(outputs).toEqual([
		expect.objectContaining({ type: "custom_tool_call_output", call_id: patch.call_id }),
		expect.objectContaining({
			type: "function_call_output",
			call_id: readLabel.call_id,
			output: expect.stringContaining("Halley"),
		}),
	]);
}, 45000);
