import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { startHost, until } from "../driver/host.ts";
import { opsThreadId, profileId } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

for (const stage of [
	"beforeRequest",
	"earlyStream",
	"midStream",
	"afterResponse",
	"beforeTool",
	"safeExecute",
	"unsafeExecute",
	"afterSafeTool",
	"afterUnsafeTool",
	"afterTools",
]) {
	test(`supervised RP turn recovers at ${stage}`, async () => {
		await using clean = new AsyncDisposableStack();
		const toolStage = [
			"beforeTool",
			"safeExecute",
			"unsafeExecute",
			"afterSafeTool",
			"afterUnsafeTool",
			"afterTools",
		].includes(stage);
		const unsafe = ["unsafeExecute", "afterUnsafeTool"].includes(stage);
		const final = `Recovery complete ${stage} ${stage === "midStream" ? "x".repeat(5000) : ""}`;
		const { endpoint, requests } = startResponses((body) => {
			if (toolStage && !JSON.stringify(body.input).includes("function_call_output"))
				return [
					{
						name: unsafe ? "write_stdin" : "read",
						args: unsafe ? { session_id: 1, chars: "fixture" } : { path: "absent.txt" },
						id: "tool-cut",
					},
				];
			return final;
		});
		clean.defer(() => endpoint.stop(true));
		const host = await startHost(endpoint.url.origin);
		clean.defer(host.stop);
		await host.call("thread.create", { threadId: opsThreadId, inferenceProfileId: profileId });
		const requestId = Bun.randomUUIDv7();
		await host.armCut(stage);
		await host.call("thread.submit", { thread: opsThreadId, text: `Verify ${stage}` }, requestId);
		const cut = await host.cut(stage);
		expect(cut.daemon).toBe(false);
		expect(cut.runnerInstanceId).toBeTruthy();
		expect(cut.observed).toMatchObject({
			pid: cut.pid,
			runnerInstanceId: cut.runnerInstanceId,
			signal: "SIGKILL",
		});
		expect(cut.requestId).toBe(requestId);
		if (stage === "beforeRequest") expect(requests.length).toBe(0);
		await until(async () => {
			const result = await host
				.call("thread.entries", { thread: opsThreadId, conversation: "active", bodies: "full" })
				.catch((e: Error) => {
					if (e.message.includes("unavailable")) return {};
					throw e;
				});
			return JSON.stringify(result).includes(final) ? true : undefined;
		}, 45000);
		const db = new Database(join(host.home, "threads", opsThreadId, "thread.sqlite"), {
			readonly: true,
		});
		try {
			await until(async () =>
				db.query<{ status: string }, []>("SELECT status FROM thread_submissions").get()?.status ===
				"settled"
					? true
					: undefined,
			);
			expect(db.query("SELECT request_id,status FROM thread_submissions").all()).toEqual([
				{ request_id: requestId, status: "settled" },
			]);
			expect(
				db
					.query(
						"SELECT count(*) AS n FROM thread_entries WHERE kind='assistant' AND json_extract(payload_json,'$.text')=?",
					)
					.get(final),
			).toEqual({ n: 1 });
			if (stage === "midStream")
				expect(
					db
						.query(
							"SELECT json_extract(payload_json,'$.text') AS partial FROM thread_entries WHERE kind='assistant' AND json_extract(payload_json,'$.aborted')=1",
						)
						.all(),
				).toEqual([{ partial: final.slice(0, 4096) }]);
			if (toolStage)
				expect(
					db.query("SELECT count(*) AS n FROM thread_entries WHERE kind='tool_result'").get(),
				).toEqual({ n: 1 });
		} finally {
			db.close();
		}
	}, 80000);
}
