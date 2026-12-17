import { expect, test } from "bun:test";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

const cli = async (home: string, args: readonly string[]) => {
	const proc = Bun.spawn(
		[process.execPath, new URL("../../apps/cli/src/main.ts", import.meta.url).pathname, ...args],
		{ env: { PATH: process.env.PATH, HUDSON_HOME: home }, stdout: "pipe", stderr: "pipe" },
	);
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) throw new Error(`hudson ${args.join(" ")} exited ${code}: ${stderr}`);
	return JSON.parse(stdout) as Record<string, unknown>;
};

type Entry = { id: number; kind: string; payload: { text?: string } };

test("rewind, regenerate, fork and title regeneration act on the runner journal across reopens", async () => {
	let answers = 0;
	const { endpoint } = startResponses((request) => {
		const raw = JSON.stringify(request);
		if (raw.includes("Give this conversation a title"))
			return JSON.stringify({ title: "Questions about rivers" });
		answers += 1;
		return `Answer number ${answers}.`;
	});
	const host = await startHost(endpoint.url.origin);
	const entries = async (thread: string) =>
		(
			(await host.call("thread.entries", {
				thread,
				conversation: "active",
				bodies: "full",
			})) as { entries: Entry[] }
		).entries;
	const texts = async (thread: string) =>
		(await entries(thread)).map((entry) => `${entry.kind}:${entry.payload.text ?? ""}`);
	const answered = (thread: string, count: number) =>
		until(async () => {
			const list = await entries(thread);
			return list.filter((entry) => entry.kind === "assistant").length >= count ? list : undefined;
		}, 30000);
	try {
		const threadId = "thr_01J9MANT000000000000000201";
		await host.call("thread.create", { threadId, title: "Rivers", inferenceProfileId: PROFILE });
		await host.call("thread.submit", { threadId, text: "Which river is longest?" });
		await answered(threadId, 1);
		await host.call("thread.submit", { threadId, text: "And the widest?" });
		const before = await answered(threadId, 2);
		const second = before.find((entry) => entry.payload.text === "And the widest?");
		const firstAnswer = before.find((entry) => entry.kind === "assistant");
		expect(second).toBeDefined();
		expect(firstAnswer).toBeDefined();
		if (!second || !firstAnswer) {
			throw new Error("Expected second user entry and first assistant entry");
		}

		await host.crash();
		await host.restart();

		const preview = await host.call("thread.rewind.preview", {
			threadId,
			toEntryId: second.id,
		});
		expect(preview.text).toBe("And the widest?");
		expect(Number(preview.entriesLeft)).toBeGreaterThanOrEqual(2);

		const regenerated = await host.call("thread.rewind", {
			threadId,
			toEntryId: second.id,
			mode: "regenerate",
			restoreFiles: false,
		});
		expect(typeof regenerated.task).toBe("string");
		const branch = await until(async () => {
			const list = await texts(threadId);
			return list.includes("assistant:Answer number 3.") ? list : undefined;
		}, 30000);
		expect(branch).toContain("user:And the widest?");
		expect(branch).not.toContain("assistant:Answer number 2.");

		await host.crash();
		await host.restart();
		expect(await texts(threadId)).toContain("assistant:Answer number 3.");

		const forked = await host.call("thread.fork", {
			threadId,
			atEntryId: firstAnswer.id,
			title: "Rivers, again",
			workspace: "shared",
		});
		const forkId = String(forked.thread);
		expect(forkId).not.toBe(threadId);
		const forkTexts = await texts(forkId);
		expect(forkTexts).toContain("user:Which river is longest?");
		expect(forkTexts).toContain("assistant:Answer number 1.");
		expect(forkTexts).not.toContain("user:And the widest?");
		await host.call("thread.submit", { threadId: forkId, text: "What about lakes?" });
		const forkAfter = await answered(forkId, 2);
		expect(forkAfter.map((entry) => entry.payload.text)).toContain("What about lakes?");
		expect((await host.call("thread.get", { threadId: forkId })).thread).toMatchObject({
			title: "Rivers, again",
		});

		const rewound = await host.call("thread.rewind", {
			threadId,
			toEntryId: second.id,
			restoreFiles: false,
		});
		expect(rewound.text).toBe("And the widest?");
		const afterRewind = await texts(threadId);
		expect(afterRewind).toContain("assistant:Answer number 1.");
		expect(afterRewind).not.toContain("user:And the widest?");

		const cliFork = await cli(host.home, [
			"thread",
			"fork",
			threadId,
			"--entry",
			String(firstAnswer.id),
			"--title",
			"From the command line",
			"--json",
		]);
		const cliForkId = String(cliFork.thread);
		expect(await texts(cliForkId)).toContain("assistant:Answer number 1.");
		await cli(host.home, [
			"thread",
			"rewind",
			cliForkId,
			"--entry",
			String(
				(await entries(cliForkId)).find((entry) => entry.payload.text === "Which river is longest?")
					?.id,
			),
			"--json",
		]);
		expect(await texts(cliForkId)).not.toContain("user:Which river is longest?");

		await host.call("thread.title.regenerate", { threadId });
		expect((await host.call("thread.get", { threadId })).thread).toMatchObject({
			title: "Questions about rivers",
			title_source: "generated",
		});
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 120000);
