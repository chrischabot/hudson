import { expect, test } from "bun:test";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

test("the native agent requests GPT-5.2 Pro by default and respects a thread's explicit model", async () => {
	const { requests, endpoint } = startResponses(
		() => "Ready.",
		["gpt-5.2-codex", "gpt-5-mini", "gpt-5.1-pro", "gpt-5.2-pro"],
	);
	await using clean = new AsyncDisposableStack();
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(() => host.stop());
	for (const [index, modelId] of [undefined, "gpt-5.2-codex"].entries()) {
		const threadId = `thr_01J9MANT00000000000000091${index}`;
		const text = `Check the native model for conversation ${index}.`;
		await host.call("thread.create", {
			threadId,
			title: `Model ${index}`,
			inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
			...(modelId ? { modelId } : {}),
		});
		await host.call("thread.submit", { threadId, text });
		await until(async () => {
			const { entries } = await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			});
			return JSON.stringify(entries).includes("Ready.") || undefined;
		});
		const turns = requests.filter((raw) => raw.includes(text));
		expect(turns).toHaveLength(1);
		const { model, reasoning } = JSON.parse(turns[0] ?? "{}");
		expect({ model, reasoning }).toMatchObject({
			model: modelId ?? "gpt-5.2-pro",
			reasoning: { effort: "medium" },
		});
	}
}, 45000);

test("a new chat works on an account that offers only models Hudson has never heard of", async () => {
	const { requests, endpoint } = startResponses(
		() => "Ready.",
		["gpt-9.1-nova", "gpt-9-nova", "gpt-9-echo", "gpt-8-spark"],
	);
	await using clean = new AsyncDisposableStack();
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(() => host.stop());
	const threadId = "thr_01J9MANT000000000000000930";
	const text = "Which model answers a new chat?";
	await host.call("thread.create", {
		threadId,
		title: "New models",
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});
	await host.call("thread.submit", { threadId, text });
	const asked = await until(async () => requests.find((raw) => raw.includes(text)));
	expect(JSON.parse(asked)).toMatchObject({
		model: "gpt-9.1-nova",
		reasoning: { effort: "medium" },
	});
}, 45000);
