import { expect, test } from "bun:test";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const profile = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

const reply = (text: string, inputTokens: number, cachedTokens: number | undefined) => {
	const response = { id: `resp_${text.length}_${inputTokens}`, model: "gpt-5.2-codex" };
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
					input_tokens_details: { cached_tokens: cachedTokens },
				},
			},
		},
	];
	return new Response(
		events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
		{ headers: { "Content-Type": "text/event-stream" } },
	);
};

test("a turn whose prompt cache missed records a cache break that survives a runner restart", async () => {
	const usage: Record<string, [number, number | undefined]> = {
		First: [100, 0],
		Second: [120, 100],
		Unreported: [130, undefined],
		Third: [140, 0],
		Fourth: [160, 0],
		Fifth: [180, 0],
		Warm: [9000, 180],
		Partial: [9207, 3840],
	};
	const sizes = new Map<string, number>();
	const hosted = new Set<string>();
	const { endpoint } = startResponses((request) => {
		if (JSON.stringify(request).includes("Give this conversation a title"))
			return JSON.stringify({ title: "Cache" });
		const said = JSON.stringify(
			(request.input as { role?: string; content?: unknown }[]).findLast(
				(item) => item.role === "user",
			),
		);
		const turn = Object.keys(usage).find((name) => said.includes(name)) ?? "First";
		sizes.set(turn, Buffer.byteLength(JSON.stringify(request)));
		if (Array.isArray(request.tools) && request.tools.some((tool) => tool.type === "web_search"))
			hosted.add(turn);
		const pair = usage[turn];
		if (!pair) throw new Error(`Missing usage entry for turn ${turn}`);
		const [input, cached] = pair;
		return reply(`${turn} answer.`, input, cached);
	});
	const host = await startHost(endpoint.url.origin, "hosted");
	try {
		const threadId = "thr_01J9MANT000000000000000001";
		await host.call("thread.create", {
			threadId,
			title: "Cache",
			kind: "direct",
			modelId: "gpt-5.2-codex",
			inferenceProfileId: profile,
		});
		const entries = async () =>
			(
				await host.call("thread.entries", {
					thread: threadId,
					conversation: "active",
					bodies: "full",
				})
			).entries as { kind: string; byTaskId: number | null; payload: Record<string, unknown> }[];
		const breaks = async () =>
			(await entries()).filter(
				(entry) => entry.kind === "notice" && entry.payload.kind === "cache_break",
			);
		const ask = async (turn: string) => {
			await host.call("thread.submit", { threadId, text: `${turn} question.` });
			await until(async () =>
				(await entries()).some((entry) => JSON.stringify(entry.payload).includes(`${turn} answer.`))
					? true
					: undefined,
			);
		};
		await ask("First");
		await ask("Second");
		await ask("Unreported");
		expect(await breaks()).toEqual([]);
		await ask("Third");
		const [third] = await breaks();
		expect(third?.payload).toMatchObject({
			inputTokens: 140,
			cachedTokens: 0,
			model: "gpt-5.2-codex",
			bytes: sizes.get("Third"),
			reason: "unexplained",
		});

		const info = await host.call("thread.get", { threadId });
		const pid = (info.activeRunner as { pid?: number } | undefined)?.pid;
		if (!pid) throw new Error("Missing runner before cache recovery");
		process.kill(pid, "SIGKILL");
		await until(async () => {
			const state = await host.call("thread.get", { threadId });
			return (state.activeRunner as { pid?: number } | undefined)?.pid === pid ? undefined : true;
		});
		await ask("Fourth");
		const all = await breaks();
		expect(all).toHaveLength(2);
		expect(all[1]?.payload).toMatchObject({
			inputTokens: 160,
			cachedTokens: 0,
			bytes: sizes.get("Fourth"),
		});
		expect(all[1]?.byTaskId).not.toBe(third?.byTaskId);
		await host.call("host.settings.set", { settings: { "capabilities.web.hosted_search": true } });
		await ask("Fifth");
		expect([...hosted]).toEqual(["Fifth"]);
		expect((await breaks()).at(-1)?.payload).toMatchObject({
			inputTokens: 180,
			cachedTokens: 0,
			bytes: sizes.get("Fifth"),
			reason: "prefix_changed",
			detail: expect.stringMatching(/^tools:/u),
		});
		await ask("Warm");
		expect(await breaks()).toHaveLength(3);
		await ask("Partial");
		const notices = await breaks();
		expect(notices).toHaveLength(4);
		expect(notices.at(-1)?.payload).toMatchObject({
			inputTokens: 9207,
			previousInputTokens: 9000,
			cachedTokens: 3840,
			cacheKeyPresent: true,
			bytes: sizes.get("Partial"),
			reason: "unexplained",
		});
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 120000);
