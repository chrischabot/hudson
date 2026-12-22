import { expect, test } from "bun:test";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

test("a requested context refresh survives a restart and the next turn rides the checkpoint", async () => {
	const turns: string[] = [];
	let checkpoints = 0;
	const { endpoint } = startResponses((request) => {
		const raw = JSON.stringify(request);
		if (raw.includes("<hudson_compaction")) {
			checkpoints += 1;
			return "CHECKPOINT: the owner is cataloguing rivers; the Nile came first.";
		}
		turns.push(raw);
		return `Noted turn ${turns.length}.`;
	});
	const host = await startHost(endpoint.url.origin);
	const answers = (thread: string, count: number) =>
		until(async () => {
			const page = (await host.call("thread.entries", {
				thread,
				conversation: "active",
				bodies: "full",
			})) as { entries: { kind: string }[] };
			return page.entries.filter((entry) => entry.kind === "assistant").length >= count
				? page
				: undefined;
		}, 30000);
	try {
		const threadId = "thr_01J9MANT000000000000000301";
		await host.call("thread.create", { threadId, title: "Catalogue", inferenceProfileId: PROFILE });
		for (const [index, text] of [
			"Start a catalogue of rivers with the Nile.",
			"Add the Amazon.",
			"Add the Yangtze.",
		].entries()) {
			await host.call("thread.submit", { threadId, text });
			await answers(threadId, index + 1);
		}

		const compacted = await host.call("thread.compact", { threadId, mode: "refresh" });
		expect(compacted.status).toBe("queued");
		await until(async () => (checkpoints >= 1 ? true : undefined), 30000);

		await host.crash();
		await host.restart();

		await host.call("thread.submit", { threadId, text: "Which river came first?" });
		await answers(threadId, 4);
		const last = turns.at(-1) ?? "";
		expect(last).toContain("CHECKPOINT: the owner is cataloguing rivers");
		expect(last).toContain("Which river came first?");
		expect(last).not.toContain("Noted turn 1.");
		expect(checkpoints).toBe(1);

		const busy = await host.call("thread.compact", { threadId });
		expect(["queued", "busy"]).toContain(String(busy.status));
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 120000);

const largeContextAnswer = (text: string, inputTokens: number) => {
	const encoder = new TextEncoder();
	const response = { id: `resp_${inputTokens}`, model: "gpt-5.2-codex" };
	const events = [
		{ type: "response.created", response },
		{ type: "response.output_text.delta", output_index: 0, delta: text },
		{
			type: "response.completed",
			response: {
				...response,
				output: [{ type: "message", content: [{ type: "output_text", text }] }],
				usage: {
					input_tokens: inputTokens,
					output_tokens: 8,
					total_tokens: inputTokens + 8,
					input_tokens_details: { cached_tokens: 0 },
				},
			},
		},
	];
	return new Response(
		encoder.encode(
			events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
		),
		{ headers: { "Content-Type": "text/event-stream" } },
	);
};

test("an idle thread compacts on its own before the prompt cache goes cold and the next turn rides the checkpoint", async () => {
	const turns: string[] = [];
	let checkpoints = 0;
	const { endpoint } = startResponses((request) => {
		const raw = JSON.stringify(request);
		if (raw.includes("<hudson_compaction")) {
			checkpoints += 1;
			return "CHECKPOINT: the owner is mapping lighthouses; Fastnet came first.";
		}
		turns.push(raw);
		const notes =
			turns.length === 1
				? ` ${Array.from({ length: 2400 }, (_, i) => `Lighthouse ${i} stands off Cape Clear at bearing ${(i * 17) % 360} sector ${(i * 31) % 997}.`).join(" ")}`
				: turns.length === 2
					? ` ${Array.from({ length: 1100 }, (_, i) => `Beacon ${i} guards Bishop Rock on watch ${(i * 19) % 360} sector ${(i * 29) % 991}.`).join(" ")}`
					: "";
		return largeContextAnswer(`Logged lighthouse ${turns.length}.${notes}`, 100_000);
	});
	const host = await startHost(endpoint.url.origin);
	const answers = (thread: string, count: number) =>
		until(async () => {
			const page = (await host.call("thread.entries", {
				thread,
				conversation: "active",
				bodies: "preview",
			})) as { entries: { kind: string }[] };
			return page.entries.filter((entry) => entry.kind === "assistant").length >= count
				? page
				: undefined;
		}, 30000);
	try {
		const threadId = "thr_01J9MANT000000000000000302";
		await host.call("thread.create", {
			threadId,
			title: "Lighthouses",
			inferenceProfileId: PROFILE,
		});
		await host.call("thread.submit", {
			threadId,
			text: "Start a map of lighthouses with Fastnet.",
		});
		await answers(threadId, 1);
		await host.call("thread.submit", { threadId, text: "Add the Bishop Rock light." });
		await answers(threadId, 2);

		await host.advance(10 * 60_000);
		await host.advanceRunners(10 * 60_000);
		await Bun.sleep(200);
		expect(checkpoints).toBe(0);

		await host.advance(11 * 60_000);
		await host.advanceRunners(11 * 60_000);
		await until(async () => (checkpoints >= 1 ? true : undefined), 30000);
		await Bun.sleep(200);
		expect(checkpoints).toBe(1);

		await host.crash();
		await host.restart();

		await host.call("thread.submit", { threadId, text: "Which lighthouse came first?" });
		await answers(threadId, 3);
		const last = turns.at(-1) ?? "";
		expect(last).toContain("CHECKPOINT: the owner is mapping lighthouses");
		expect(last).toContain("Which lighthouse came first?");
		expect(last).not.toContain("Lighthouse 0 stands off Cape Clear");
		expect(checkpoints).toBe(1);
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 120000);
