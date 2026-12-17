import { expect, test } from "bun:test";
import { startHost, until } from "../driver/host.ts";
import { startResponses } from "../fixtures/responses.ts";

test("owner SSP submits to a supervised CLI runner and reopens its durable answer after SIGKILL", async () => {
	const { requests, endpoint } = startResponses();
	try {
		const host = await startHost(endpoint.url.origin);
		try {
			const threadId = "thr_01J9MANT000000000000000001";
			await host.call("thread.create", {
				threadId,
				title: "Production runner",
				inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
			});
			await host.call("thread.submit", { threadId, text: "Verify the supervised process." });
			const read = () =>
				host.call("thread.entries", { thread: threadId, conversation: "active", bodies: "full" });
			const answered = await until(async () => {
				const result = await read();
				return JSON.stringify(result).includes("Verified supervised answer.") ? result : undefined;
			});
			const info = await host.call("thread.get", { threadId });
			const runner = info.activeRunner as { pid: number };
			expect(runner.pid).toBeGreaterThan(1);
			process.kill(runner.pid, "SIGKILL");
			await until(async () => {
				const state = await host.call("thread.get", { threadId });
				return !state.activeRunner ? true : undefined;
			});
			expect((await read()).entries).toEqual(answered.entries);
			expect(requests).toHaveLength(1);
		} finally {
			await host.stop();
		}
	} finally {
		endpoint.stop(true);
	}
}, 45000);
