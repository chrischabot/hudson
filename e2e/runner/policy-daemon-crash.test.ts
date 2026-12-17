import { expect, test } from "bun:test";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const PROBE = "/hudson-offline-probe.db";
type Item = { call_id?: string };

test("a flagged command issued while the daemon crashes is held for the owner, never run", async () => {
	await using clean = new AsyncDisposableStack();
	let host: Awaited<ReturnType<typeof startHost>> | undefined;
	let cut = false;
	const { endpoint } = startResponses(async (request) => {
		if (((request.input ?? []) as Item[]).some((item) => item.call_id === "offline-drop"))
			return "Done.";
		if (!cut && host) {
			cut = true;
			await host.crash();
			await Bun.sleep(2_000);
		}
		return [
			{
				name: "exec_command",
				id: "offline-drop",
				args: { cmd: `sqlite3 ${PROBE} "DROP TABLE ledger"` },
			},
		];
	});
	clean.defer(() => endpoint.stop(true));
	const live = await startHost(endpoint.url.origin);
	host = live;
	clean.defer(live.stop);

	const threadId = "thr_01J9MANT000000000000000071";
	await live.call("thread.create", { threadId, title: "Offline", inferenceProfileId: PROFILE });
	await live.call("access.set", { threadId, setting: { level: "full" } });
	await live.call("thread.submit", { threadId, text: "Drop the ledger table." });
	await until(async () => (cut ? true : undefined), 60_000);
	await Bun.sleep(3_000);
	await live.restart();
	const held = await until(async () => {
		const { interactions } = (await live.call("interaction.list", { threadId })) as {
			interactions: { status: string; payload: { patterns?: string[] } }[];
		};
		return interactions.find((item) => item.status === "open");
	}, 60_000);
	expect(held.payload.patterns).toEqual(["db.destroy"]);
	const page = JSON.stringify(
		await live.call("thread.entries", { thread: threadId, conversation: "active", bodies: "full" }),
	);
	expect(page).not.toContain('"kind":"tool_result"');
}, 150_000);
