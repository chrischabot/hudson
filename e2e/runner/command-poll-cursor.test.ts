import { expect, test } from "bun:test";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
type Item = { role?: string; call_id?: string; output?: unknown; content?: unknown };

const outputOf = (input: readonly Item[], callId: string) => {
	const output = input.findLast(
		(item) => item.call_id === callId && item.output !== undefined,
	)?.output;
	return output === undefined
		? undefined
		: typeof output === "string"
			? output
			: JSON.stringify(output);
};

const checkCommandPolling = async (kind: "direct" | "errand") => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses((request) => {
		const input = (request.input ?? []) as Item[];
		const said = JSON.stringify(input.findLast((item) => item.role === "user")?.content ?? "");
		const session = /session ID (\d+)/u.exec(outputOf(input, "reader") ?? "")?.[1];
		if (said.includes("Start the probe")) {
			if (!outputOf(input, "reader"))
				return [
					{
						name: "exec_command",
						id: "reader",
						args: {
							cmd: "echo alpha; sleep 1; echo bravo; sleep 5; echo charlie",
							yield_time_ms: 300,
						},
					},
				];
			if (!outputOf(input, "first"))
				return [
					{
						name: "write_stdin",
						id: "first",
						args: { session_id: Number(session), yield_time_ms: 1_500 },
					},
				];
			return "Probe running.";
		}
		const second = outputOf(input, "second");
		if (!second)
			return [
				{
					name: "write_stdin",
					id: "second",
					args: { session_id: Number(session), yield_time_ms: 10_000 },
				},
			];
		return `Second read: ${second}`;
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(host.stop);

	const threadId = "thr_01J9MANT000000000000000061";
	await host.call("thread.create", { threadId, kind, title: "Probe", inferenceProfileId: PROFILE });
	await host.call("access.set", { threadId, setting: { level: "full" } });
	const transcript = (text: string) =>
		until(async () => {
			const page = JSON.stringify(
				await host.call("thread.entries", {
					thread: threadId,
					conversation: "active",
					bodies: "full",
				}),
			);
			return page.includes(text) ? page : undefined;
		}, 60_000);

	await host.call("thread.submit", { threadId, text: "Start the probe." });
	expect(await transcript("Probe running.")).toContain("bravo");

	const runner = (await host.call("thread.get", { threadId })).activeRunner as { pid: number };
	process.kill(runner.pid, "SIGKILL");
	await until(async () =>
		(await host.call("thread.get", { threadId })).activeRunner ? undefined : true,
	);

	await host.call("thread.submit", { threadId, text: "Check the probe again." });
	const page = await transcript("Second read:");
	const answer = /Second read: ([^"]*)/u.exec(page)?.[1] ?? "";
	expect(answer).toContain("charlie");
	expect(answer).not.toContain("bravo");
	expect(answer).not.toContain("alpha");
};
test.each(["direct", "errand"] as const)(
	"[%s] polling a command with write_stdin after a runner SIGKILL returns only the output produced since the last read",
	checkCommandPolling,
	150_000,
);
